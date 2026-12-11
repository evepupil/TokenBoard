package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/release"
	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
)

// SkillsArchiveName is the checksummed release asset carrying the skill's
// Node orchestration layer. The binary release and the skill release share a
// tag: the Go client updates its own executable first, then installs the
// skill tree from the same tag so the orchestration scripts never lag behind
// the collector they spawn. GoReleaser publishes the asset through `files`.
func SkillsArchiveName() string {
	return "tokenboard_skills.tar.gz"
}

// skillArchiveRoot is the single top-level directory every member of a valid
// skills tarball sits under. A member outside it is refused: extracting it
// would write arbitrary paths under the user's skill directory.
const skillArchiveRoot = "tokenboard/"

func (i Input) stderr() func(string) {
	if i.Stderr == nil {
		return func(string) {}
	}
	return i.Stderr
}

// SelfUpdateSkill installs the skill tree from the same release the binary
// self-update just reached. It deliberately reuses Run's tag resolution,
// release lookup, checksum verification and package-manager refusal rather
// than maintaining a second fetch path that could drift from the binary's.
//
// target is the running (or explicitly named) executable: its classification
// decides whether this install is package-manager owned; the binary itself is
// untouched. skillDir is the directory to replace. On success the previous
// tree is kept beside it as a rollback, named like the binary backup.
func SelfUpdateSkill(input Input, skillDir string) (Result, error) {
	return selfUpdateSkill(input, skillDir, false)
}

// SelfUpdateSkillRepair is the explicit `self-update skill` variant: it skips
// the binary-version equality gate so an operator can rebuild a missing or
// damaged skill tree at the version the binary already runs. The automatic
// caller never uses it — there, equality really does mean "nothing to do".
//
// Unlike the Node upgrade path's assertReplaceableSkillDir, the swap here
// deliberately does not require the existing directory to look like a
// TokenBoard tree (empty or holding SKILL.md): this command is the repair
// channel for exactly the damaged trees that check would refuse, and the swap
// keeps the previous directory as a backup instead of deleting it, so even a
// wrong target stays recoverable.
func SelfUpdateSkillRepair(input Input, skillDir string) (Result, error) {
	return selfUpdateSkill(input, skillDir, true)
}

func selfUpdateSkill(input Input, skillDir string, repair bool) (Result, error) {
	if strings.TrimSpace(skillDir) == "" {
		return Result{}, fmt.Errorf("TokenBoard skill directory is empty")
	}
	// A package-manager install owns both the binary and the skill tree:
	// replacing the scripts behind its back recreates the double-headed
	// update the managed guard exists to prevent. Answer before any network
	// call, exactly as Run does.
	current, err := targetPath(input.Target)
	if err != nil {
		return Result{}, err
	}
	if manager := packageManagerForPath(current); manager != "" {
		return Result{Version: release.Version(CurrentVersion()), ManagedBy: manager}, nil
	}

	goos := input.Platform
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := input.Arch
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	if _, ok := release.Platform(goos, goarch); !ok {
		return Result{}, fmt.Errorf("TokenBoard has no release for %s/%s", goos, goarch)
	}
	repo, err := release.Repo(input.Repo)
	if err != nil {
		return Result{}, err
	}
	client := input.HTTPClient
	check := newReleaseCheck(input, repo)
	assets, fromCache, err := resolveAssets(input, check, goos, goarch, client)
	finished := false
	defer func() {
		switch {
		case pinned(input.Tag):
		case !finished && fromCache:
			check.drop(input.stderr())
		case finished && !fromCache:
			check.record(assets.Tag, input.stderr())
		}
	}()
	if err != nil {
		return Result{}, err
	}
	version := release.Version(assets.Tag)
	if version == "" {
		return Result{}, fmt.Errorf("TokenBoard release %s has no usable version", assets.Tag)
	}
	if release.Version(CurrentVersion()) == version && !pinned(input.Tag) && !repair {
		finished = true
		return Result{Version: version}, nil
	}
	if !pinned(input.Tag) && compareReleaseVersions(version, release.Version(CurrentVersion())) < 0 {
		finished = true
		return Result{Version: release.Version(CurrentVersion())}, nil
	}
	// Two differently-suffixed pre-releases of one core cannot be ordered
	// (compareReleaseVersions answers 0), so an unpinned refresh must leave the
	// installed tree alone rather than let the feed walk it between them — the
	// same rule Run applies to the binary swap. A pinned --tag stays the
	// operator's explicit choice.
	if !pinned(input.Tag) && ambiguousSameCoreRelease(version, release.Version(CurrentVersion())) {
		input.stderr()(fmt.Sprintf(
			"TokenBoard %s and the released skill %s share a version core and cannot be ordered; leaving the installed skill tree in place",
			release.Version(CurrentVersion()), version))
		finished = true
		return Result{Version: release.Version(CurrentVersion())}, nil
	}

	skillsAsset := release.Asset{
		Name: SkillsArchiveName(),
		URL:  strings.TrimSuffix(assets.Archive.URL, assets.Archive.Name) + SkillsArchiveName(),
	}
	archiveData, err := release.Download(client, skillsAsset)
	if err != nil {
		return Result{}, err
	}
	checksumData, err := release.Download(client, assets.Checksums)
	if err != nil {
		return Result{}, err
	}
	checksums, err := release.Checksums(checksumData)
	if err != nil {
		return Result{}, err
	}
	if err := release.Verify(archiveData, skillsAsset.Name, checksums); err != nil {
		return Result{}, err
	}
	files, err := readSkillArchive(bytes.NewReader(archiveData))
	if err != nil {
		return Result{}, err
	}
	if _, ok := files["SKILL.md"]; !ok {
		return Result{}, fmt.Errorf("TokenBoard skills asset has no %sSKILL.md", skillArchiveRoot)
	}

	staged := skillStagedDir(skillDir)
	defer func() { _ = os.RemoveAll(staged) }()
	if err := os.RemoveAll(staged); err != nil {
		return Result{}, err
	}
	for name, body := range files {
		path := filepath.Join(staged, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return Result{}, err
		}
		mode := os.FileMode(0o644)
		if strings.HasPrefix(name, "scripts/") {
			mode = 0o755
		}
		if err := writeFileSynced(path, body, mode); err != nil {
			return Result{}, err
		}
	}
	// Persist the staged tree's directory entries before the swap renames it into
	// place: each file's contents are already synced, but a directory entry that
	// never reached the disk could leave the installed tree missing a file after
	// a power loss.
	if err := syncStagedDirs(staged); err != nil {
		return Result{}, err
	}
	backup := skillBackupDir(skillDir, input.Now)
	if err := skillSwap(staged, skillDir, backup); err != nil {
		return Result{}, err
	}
	// Persist the directory entry swap before anything treats the new tree as
	// installed: a power loss right after the renames would otherwise be free
	// to leave the old name pointing at nothing.
	syncDir(filepath.Dir(skillDir))
	pruneSkillBackups(skillDir, backup)
	finished = true
	return Result{Version: version, Updated: true, BackupPath: backup}, nil
}

// syncStagedDirs flushes the staged tree's directory entries, deepest first so
// a child directory is durable before the one naming it. syncDir is a no-op on
// Windows, where the rename itself is the persistence boundary the platform
// offers.
func syncStagedDirs(root string) error {
	var dirs []string
	err := filepath.WalkDir(root, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			dirs = append(dirs, path)
		}
		return nil
	})
	if err != nil {
		return err
	}
	sort.Slice(dirs, func(left, right int) bool { return len(dirs[left]) > len(dirs[right]) })
	for _, dir := range dirs {
		if err := syncDir(dir); err != nil {
			return err
		}
	}
	return nil
}

// writeFileSynced persists a staged skill file's contents before the swap
// renames the tree into place. An unsynced close lets a power loss leave the
// script present but truncated, and the launcher's health check only asks
// that it exists.
func writeFileSynced(path string, body []byte, mode os.FileMode) error {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
	if err != nil {
		return err
	}
	if _, err := file.Write(body); err != nil {
		file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	return file.Close()
}

// maxSkillArchiveExpandedBytes bounds the total decompressed bytes
// readSkillArchive holds in memory at once.
var maxSkillArchiveExpandedBytes int64 = 256 * 1024 * 1024

// readSkillArchive returns the files under the single root directory. Both
// the root prefix and traversal segments are checked: a path like
// "tokenboard/../outside/SKILL.md" must never be written under the skill dir.
func readSkillArchive(reader io.Reader) (map[string][]byte, error) {
	gz, err := gzip.NewReader(reader)
	if err != nil {
		return nil, fmt.Errorf("invalid TokenBoard skills tarball: %w", err)
	}
	defer gz.Close()
	files := make(map[string][]byte)
	archive := tar.NewReader(gz)
	entries := 0
	expanded := int64(0)
	for ; entries < maxTarballEntries; entries++ {
		header, err := archive.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, fmt.Errorf("invalid TokenBoard skills tarball: %w", err)
		}
		if header.Typeflag != tar.TypeReg && header.Typeflag != tar.TypeRegA {
			continue
		}
		name := strings.ReplaceAll(header.Name, `\`, "/")
		if !strings.HasPrefix(name, skillArchiveRoot) {
			return nil, fmt.Errorf("TokenBoard skills tarball entry %s is outside %s", header.Name, skillArchiveRoot)
		}
		relative := strings.TrimPrefix(name, skillArchiveRoot)
		if relative == "" || strings.Contains(relative, "..") || strings.HasPrefix(relative, "/") {
			return nil, fmt.Errorf("TokenBoard skills tarball entry %s escapes the skill root", header.Name)
		}
		if header.Size > maxBinaryBytes {
			return nil, fmt.Errorf("TokenBoard skill file %s exceeds %d bytes", header.Name, maxBinaryBytes)
		}
		body, err := io.ReadAll(io.LimitReader(archive, header.Size))
		if err != nil {
			return nil, err
		}
		// The per-file and entry-count limits alone multiply out to terabytes;
		// the cumulative bound is what makes a compression bomb (or a
		// compromised release) fail before the swap instead of an OOM.
		expanded += int64(len(body))
		if expanded > maxSkillArchiveExpandedBytes {
			return nil, fmt.Errorf("TokenBoard skills tarball expands beyond %d bytes", maxSkillArchiveExpandedBytes)
		}
		files[relative] = body
	}
	if entries >= maxTarballEntries {
		// An archive holding exactly the cap ran out of loop budget without
		// reaching EOF; one more step tells that shape apart from an archive
		// that really carries more members.
		if _, err := archive.Next(); err == io.EOF {
			return files, nil
		} else if err != nil {
			return nil, fmt.Errorf("invalid TokenBoard skills tarball: %w", err)
		}
		return nil, fmt.Errorf("TokenBoard skills tarball has more than %d entries", maxTarballEntries)
	}
	return files, nil
}

func skillStagedDir(skillDir string) string {
	return skillDir + ".tokenboard-skill-new-" + fmt.Sprint(os.Getpid())
}

func skillBackupDir(skillDir string, now func() time.Time) string {
	stamp := time.Now().UTC().Format("20060102T150405Z")
	if now != nil {
		stamp = now().UTC().Format("20060102T150405Z")
	}
	// A second update in the same second (a repair right after an automatic
	// refresh) would collide on the timestamp alone; rename over an existing
	// directory fails. Probe for a free suffix instead of trusting the clock.
	base := fmt.Sprintf("%s.tokenboard-skill-backup-%s-%d", skillDir, stamp, os.Getpid())
	candidate := base
	for seq := 2; pathExists(candidate); seq++ {
		candidate = fmt.Sprintf("%s-%d", base, seq)
	}
	return candidate
}

func skillSwap(staged, current, backup string) error {
	return skillSwapWith(staged, current, backup, renameatomic.Rename)
}

// skillSwapWith carries the swap over an injectable rename so the failure
// paths stay testable; the production caller passes the same retrying rename
// the binary swap uses (a directory rename on Windows can hit the transient
// busy-handle window Defender, OneDrive and backup tools create).
//
// This swap does NOT take the skill's skill-swap.lock (the launcher's recovery
// and the TS upgrade use it). The two writers each carry their own rollback, so
// an unlucky overlap loses the newer tree to a rerun, never the only copy;
// serialising against that lock is a known gap.
func skillSwapWith(staged, current, backup string, rename func(from, to string) error) error {
	// A first install has nothing to move aside: the skill directory may not
	// exist yet, and asking rename for a missing source would fail the whole
	// install.
	haveCurrent := pathExists(current)
	if haveCurrent {
		if err := rename(current, backup); err != nil {
			return fmt.Errorf("cannot move the installed skill aside: %w", err)
		}
	}
	if err := rename(staged, current); err != nil {
		// Restore the live tree first: a failed promotion must not leave the
		// machine with no skill at all.
		if haveCurrent {
			if restoreErr := rename(backup, current); restoreErr != nil {
				return fmt.Errorf("cannot install the new skill (%v) or restore the old one (%w)", err, restoreErr)
			}
		}
		return fmt.Errorf("cannot install the new skill: %w", err)
	}
	return nil
}

// pathExists reports any filesystem entry (file or directory) at path.
// fileExists is deliberately regular-file-only for the binary probes; the
// skill tree is a directory.
func pathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// pruneSkillBackups keeps only the backup this update just made. Older trees
// are full copies of the scripts; leaving one per release accumulates forever
// beside the install (and inside the checkout directory on legacy installs).
func pruneSkillBackups(skillDir, keep string) {
	parent := filepath.Dir(skillDir)
	base := filepath.Base(skillDir) + "."
	backupPrefix := base + "tokenboard-skill-backup-"
	// A staging tree is debris once its swap finished (it was renamed into
	// place) or failed (the live tree is untouched); a killed process can
	// leave one behind, and a page of scripts per release accumulates forever.
	stagingPrefix := base + "tokenboard-skill-new-"
	entries, err := os.ReadDir(parent)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		switch {
		case strings.HasPrefix(name, backupPrefix):
			path := filepath.Join(parent, name)
			if samePath(path, keep) {
				continue
			}
			_ = os.RemoveAll(path)
		case strings.HasPrefix(name, stagingPrefix):
			_ = os.RemoveAll(filepath.Join(parent, name))
		}
	}
}
