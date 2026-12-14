package selfupdate

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/release"
)

// skillsReleaseServer serves the checksummed skills asset an updated client
// installs beside the binary. It intentionally does not serve the binary
// tarball: this channel is independent of the binary's own self-update.
func skillsReleaseServer(t *testing.T, tag string, asset []byte, checksums string) *httptest.Server {
	return skillsReleaseServerWithBinary(t, tag, asset, checksums, buildTarball(t, "tokenboard", stubBinary("9.9.9")))
}

func skillsReleaseServerWithBinary(t *testing.T, tag string, asset []byte, checksums string, binary []byte) *httptest.Server {
	t.Helper()
	return skillsReleaseServerWithBinaryLatest(t, tag, asset, checksums, binary, nil)
}

// skillsReleaseServerWithBinaryLatest is skillsReleaseServerWithBinary with an
// optional /releases/latest handler; nil serves the standard redirect.
func skillsReleaseServerWithBinaryLatest(
	t *testing.T,
	tag string,
	asset []byte,
	checksums string,
	binary []byte,
	latest http.HandlerFunc,
) *httptest.Server {
	t.Helper()
	sums := checksums
	if sums == "" {
		sums = skillsChecksums(asset)
	}
	if binary == nil {
		binary = buildTarball(t, "tokenboard", stubBinary("9.9.9"))
	}
	binarySum := sha256.Sum256(binary)
	sums += fmt.Sprintf("%x  %s\n", binarySum, release.ArchiveName("darwin_arm64"))
	if latest == nil {
		latest = func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "/evepupil/TokenBoard/releases/tag/"+tag, http.StatusFound)
		}
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/evepupil/TokenBoard/releases/latest", latest)
	mux.HandleFunc("/evepupil/TokenBoard/releases/tag/"+tag, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("<html>release " + tag + "</html>"))
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/"+tag+"/"+SkillsArchiveName(),
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(asset) })
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/"+tag+"/"+release.ArchiveName("darwin_arm64"),
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(binary) })
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/"+tag+"/"+release.ChecksumsName(),
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(sums)) })
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func skillsChecksums(asset []byte) string {
	sum := sha256.Sum256(asset)
	return fmt.Sprintf("%s  %s\n", hex.EncodeToString(sum[:]), SkillsArchiveName())
}

func skillsFixture(t *testing.T) []byte {
	t.Helper()
	return buildTarballWithFiles(t, map[string][]byte{
		"tokenboard/SKILL.md":         []byte("# TokenBoard skill\n"),
		"tokenboard/scripts/sync.mjs": []byte("export const version = 2\n"),
	})
}

func skillsInput(server *httptest.Server, target string) Input {
	return Input{
		Repo:       "evepupil/TokenBoard",
		Target:     target,
		Platform:   "darwin",
		Arch:       "arm64",
		HTTPClient: server.Client(),
		Env: func(key string) string {
			if key == "TOKENBOARD_RELEASE_BASE_URL" {
				return server.URL
			}
			return ""
		},
	}
}

func TestSelfUpdateSkillReplacesTheDirectoryAndKeepsABackup(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	old := filepath.Join(dir, "old-skill")
	if err := os.MkdirAll(filepath.Join(old, "scripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))

	result, err := SelfUpdateSkill(skillsInput(server, target), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkill: %v", err)
	}
	if result.Version != "1.2.3" || !result.Updated {
		t.Fatalf("result = %+v, want updated 1.2.3", result)
	}
	installed, err := os.ReadFile(filepath.Join(old, "scripts", "sync.mjs"))
	if err != nil || !strings.Contains(string(installed), "version = 2") {
		t.Fatalf("new skill tree missing: %q, %v", installed, err)
	}
	if _, err := os.Stat(result.BackupPath); err != nil {
		t.Fatalf("backup missing at %s: %v", result.BackupPath, err)
	}
	previous, err := os.ReadFile(filepath.Join(result.BackupPath, "SKILL.md"))
	if err != nil || string(previous) != "old\n" {
		t.Fatalf("backup does not hold the previous skill: %q, %v", previous, err)
	}
}

func TestSelfUpdateSkillNoOpsWhenTheTagMatches(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := SelfUpdateSkill(skillsInput(server, target), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkill: %v", err)
	}
	if result.Updated {
		t.Fatal("same-version skill update must be a no-op")
	}
}

func TestSelfUpdateSkillRefusesBadChecksumsAndMalformedAssets(t *testing.T) {
	asset := skillsFixture(t)
	badAsset := buildTarballWithFiles(t, map[string][]byte{
		"tokenboard/README.md": []byte("no SKILL.md here\n"),
	})
	cases := []struct {
		name string
		body []byte
		sums string
	}{
		{"mismatched checksum", asset, fmt.Sprintf("%s  %s\n", strings.Repeat("0", 64), SkillsArchiveName())},
		{"malformed skill tree", badAsset, skillsChecksums(badAsset)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			old := filepath.Join(dir, "skill")
			if err := os.MkdirAll(old, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			server := skillsReleaseServer(t, "v1.2.3", tc.body, tc.sums)
			if _, err := SelfUpdateSkill(skillsInput(server, filepath.Join(dir, "tokenboard")), old); err == nil {
				t.Fatal("a release that fails verification or has no SKILL.md must be refused")
			}
			previous, err := os.ReadFile(filepath.Join(old, "SKILL.md"))
			if err != nil || string(previous) != "old\n" {
				t.Fatalf("failed update damaged the installed skill: %q, %v", previous, err)
			}
		})
	}
}

func TestSelfUpdateSkillRefusesAMissingAsset(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/evepupil/TokenBoard/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/evepupil/TokenBoard/releases/tag/v1.2.3", http.StatusFound)
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/tag/v1.2.3", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("tag page"))
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/v1.2.3/"+SkillsArchiveName(), func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	if _, err := SelfUpdateSkill(skillsInput(server, filepath.Join(dir, "tokenboard")), old); err == nil {
		t.Fatal("a release without the skills asset must be refused, not leave the skill untouched silently")
	}
}

func TestSelfUpdateSkillRefusesAManagedTarget(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "Cellar", "tokenboard", "1.2.3", "bin", "tokenboard")
	server := skillsReleaseServer(t, "v1.9.9", skillsFixture(t), "")

	result, err := SelfUpdateSkill(skillsInput(server, target), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkill: %v", err)
	}
	if result.ManagedBy != PackageManagerHomebrew || result.Updated {
		t.Fatalf("managed target must be refused: %+v", result)
	}
}

func TestReadSkillArchiveRejectsTraversal(t *testing.T) {
	cases := []string{
		// Escapes the single root directory.
		"outside/SKILL.md",
		// `..` inside the root.
		"tokenboard/../outside/SKILL.md",
		// Absolute-looking remainder after the root prefix is trimmed.
		"tokenboard//etc/passwd",
		// The root itself as a traversal segment.
		"tokenboard/..",
	}
	for _, name := range cases {
		asset := buildTarballWithFiles(t, map[string][]byte{name: []byte("bad\n")})
		if _, err := readSkillArchive(bytes.NewReader(asset)); err == nil {
			t.Fatalf("entry %q must be refused", name)
		}
	}
}

// An archive holding exactly the cap is complete, not oversized: the extra
// Next() past the loop budget must find EOF, and every member must survive.
func TestReadSkillArchiveAcceptsExactlyTheEntryCap(t *testing.T) {
	previous := maxTarballEntries
	maxTarballEntries = 4
	t.Cleanup(func() { maxTarballEntries = previous })
	files := map[string][]byte{}
	for index := 0; index < maxTarballEntries; index += 1 {
		files["tokenboard/f"+string(rune('a'+index))] = []byte("x")
	}
	asset := buildTarballWithFiles(t, files)
	got, err := readSkillArchive(bytes.NewReader(asset))
	if err != nil {
		t.Fatalf("an archive holding exactly %d entries must be accepted: %v", maxTarballEntries, err)
	}
	if len(got) != maxTarballEntries {
		t.Fatalf("read %d files, want %d", len(got), maxTarballEntries)
	}
}

func TestReadSkillArchiveRefusesTooManyEntries(t *testing.T) {
	previous := maxTarballEntries
	maxTarballEntries = 4
	t.Cleanup(func() { maxTarballEntries = previous })
	files := map[string][]byte{}
	for index := 0; index < maxTarballEntries+1; index += 1 {
		files["tokenboard/f"+string(rune('a'+index))] = []byte("x")
	}
	asset := buildTarballWithFiles(t, files)
	if _, err := readSkillArchive(bytes.NewReader(asset)); err == nil || !strings.Contains(err.Error(), "more than") {
		t.Fatalf("oversized entry count must be refused, got %v", err)
	}
}

// An automatic refresh must not swap a skill directory that belongs to a git
// checkout: that checkout is the operator's rollback, and a wholesale replace
// would leave it dirty with deleted/untracked files.
func TestReadSkillArchiveRefusesExcessiveExpandedSize(t *testing.T) {
	previous := maxSkillArchiveExpandedBytes
	maxSkillArchiveExpandedBytes = 4
	t.Cleanup(func() { maxSkillArchiveExpandedBytes = previous })
	files := map[string][]byte{
		"tokenboard/a": []byte("ab"),
		"tokenboard/b": []byte("cd"),
		"tokenboard/c": []byte("ef"),
	}
	asset := buildTarballWithFiles(t, files)
	if _, err := readSkillArchive(bytes.NewReader(asset)); err == nil || !strings.Contains(err.Error(), "expands beyond") {
		t.Fatalf("cumulative expansion must be refused, got %v", err)
	}
}

func TestSyncSkillAfterBinaryUpdateRefusesAGitCheckout(t *testing.T) {
	dir := t.TempDir()
	checkout := filepath.Join(dir, "TokenBoard")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var warnings []string
	syncSkillAfterBinaryUpdate(Input{
		Env: func(key string) string {
			if key == "TOKENBOARD_SKILL_DIR" {
				return skillDir
			}
			return ""
		},
	}, "9.9.9", "v9.9.9", func(line string) { warnings = append(warnings, line) })
	if len(warnings) != 1 || !strings.Contains(warnings[0], "git checkout") {
		t.Fatalf("warnings = %q, want the checkout refusal", warnings)
	}
	installed, err := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
	if err != nil || string(installed) != "old\n" {
		t.Fatalf("skill tree changed despite the refusal: %q, %v", installed, err)
	}
}

// TOKENBOARD_SKILL_DIR is read with the same TrimSpace the CLI applies: a
// value pasted with stray whitespace must still resolve to the installed
// tree, or the automatic refresh silently skips this machine forever.
func TestSyncSkillAfterBinaryUpdateTrimsTheSkillDirOverride(t *testing.T) {
	dir := t.TempDir()
	checkout := filepath.Join(dir, "TokenBoard")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var warnings []string
	syncSkillAfterBinaryUpdate(Input{
		Env: func(key string) string {
			if key == "TOKENBOARD_SKILL_DIR" {
				return "  " + skillDir + "\n"
			}
			return ""
		},
	}, "9.9.9", "v9.9.9", func(line string) { warnings = append(warnings, line) })
	// Reaching the checkout refusal proves the padded value was trimmed to the
	// installed tree; an untrimmed path would miss SKILL.md and return early.
	if len(warnings) != 1 || !strings.Contains(warnings[0], "git checkout") {
		t.Fatalf("warnings = %q, want the checkout refusal from the trimmed path", warnings)
	}
}

func TestInsideGitWorktree(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "a", "b")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if insideGitWorktree(nested) {
		t.Fatal("a plain directory tree is not a git checkout")
	}
	if err := os.MkdirAll(filepath.Join(root, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !insideGitWorktree(nested) {
		t.Fatal("a nested directory inside a checkout must be detected")
	}
}

// An operator repairing a failed automatic refresh pins the tag explicitly:
// the equality gate is for unpinned runs, so a pinned run must still install
// the skill tree at the same binary version.
func TestSelfUpdateSkillPinnedRepairAtTheSameVersion(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })
	input := skillsInput(server, filepath.Join(dir, "tokenboard"))

	result, err := SelfUpdateSkill(input, old)
	if err != nil || result.Updated {
		t.Fatalf("unpinned same-version run should no-op: %+v, %v", result, err)
	}
	input.Tag = "v1.2.3"
	result, err = SelfUpdateSkill(input, old)
	if err != nil || !result.Updated {
		t.Fatalf("pinned repair should reinstall: %+v, %v", result, err)
	}
}

// A first install has no tree to move aside: the skill directory may not
// exist at all, and the swap must create it rather than fail on a missing
// source rename.
func TestSelfUpdateSkillInstallsIntoAMissingDirectory(t *testing.T) {
	dir := t.TempDir()
	missing := filepath.Join(dir, "not-yet-installed")
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))

	result, err := SelfUpdateSkillRepair(skillsInput(server, filepath.Join(dir, "tokenboard")), missing)
	if err != nil {
		t.Fatalf("SelfUpdateSkillRepair: %v", err)
	}
	if !result.Updated {
		t.Fatalf("result = %+v, want updated", result)
	}
	installed, err := os.ReadFile(filepath.Join(missing, "SKILL.md"))
	if err != nil || !strings.Contains(string(installed), "TokenBoard") {
		t.Fatalf("skill tree missing after first install: %q, %v", installed, err)
	}
}

// The repair variant exists for one case: the binary already runs the latest
// version but the skill tree is missing or damaged. It must reinstall then,
// and must still refuse to walk the feed backwards.
func TestSelfUpdateSkillRepairSameVersionReinstalls(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := SelfUpdateSkillRepair(skillsInput(server, filepath.Join(dir, "tokenboard")), old)
	if err != nil || !result.Updated {
		t.Fatalf("repair at the current version must reinstall: %+v, %v", result, err)
	}
	installed, err := os.ReadFile(filepath.Join(old, "SKILL.md"))
	if err != nil || !strings.Contains(string(installed), "TokenBoard") {
		t.Fatalf("skill tree not replaced: %q, %v", installed, err)
	}
}

func TestSelfUpdateSkillRepairStillRefusesADowngrade(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("newer\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))
	SetCurrentVersion("2.0.0")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := SelfUpdateSkillRepair(skillsInput(server, filepath.Join(dir, "tokenboard")), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkillRepair: %v", err)
	}
	if result.Updated {
		t.Fatal("repair must not install an older release over a newer binary")
	}
	installed, err := os.ReadFile(filepath.Join(old, "SKILL.md"))
	if err != nil || string(installed) != "newer\n" {
		t.Fatalf("a refused downgrade must leave the tree alone: %q, %v", installed, err)
	}
}

// Two differently-suffixed pre-releases of one core cannot be ordered; an
// unpinned automatic refresh must leave the installed tree alone rather than
// let the feed walk it back and forth (1.2.3-rc2 → 1.2.3-rc1). Same rule the
// binary swap applies.
func TestSelfUpdateSkillRefusesAmbiguousSameCoreRelease(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("rc2\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3-rc1", asset, skillsChecksums(asset))
	SetCurrentVersion("1.2.3-rc2")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := SelfUpdateSkill(skillsInput(server, filepath.Join(dir, "tokenboard")), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkill: %v", err)
	}
	if result.Updated || result.Version != "1.2.3-rc2" {
		t.Fatalf("an unordered pre-release must be ignored, got %+v", result)
	}
	installed, err := os.ReadFile(filepath.Join(old, "SKILL.md"))
	if err != nil || string(installed) != "rc2\n" {
		t.Fatalf("the tree must be left alone: %q, %v", installed, err)
	}
}

// Backups are full directory copies: keeping one per update piles up forever
// beside the install. Only the newest survives.
func TestSelfUpdateSkillPrunesOlderBackups(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "skill")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	makeServer := func(tag string, body string) *httptest.Server {
		asset := buildTarballWithFiles(t, map[string][]byte{
			"tokenboard/SKILL.md": []byte(body),
		})
		return skillsReleaseServer(t, tag, asset, skillsChecksums(asset))
	}
	first := makeServer("v1.2.3", "v2\n")
	input := skillsInput(first, filepath.Join(dir, "tokenboard"))
	input.Tag = "v1.2.3"
	if _, err := SelfUpdateSkill(input, skillDir); err != nil {
		t.Fatalf("first update: %v", err)
	}
	second := makeServer("v1.2.4", "v3\n")
	input = skillsInput(second, filepath.Join(dir, "tokenboard"))
	input.Tag = "v1.2.4"
	if _, err := SelfUpdateSkillRepair(input, skillDir); err != nil {
		t.Fatalf("second update: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var backups []string
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "skill.tokenboard-skill-backup-") {
			backups = append(backups, entry.Name())
		}
	}
	if len(backups) != 1 {
		t.Fatalf("backups after two updates = %v, want exactly one", backups)
	}
}

// Two updates at the same instant (same clock stamp) must still get distinct
// backup directories; the second rename would otherwise land on the first.
func TestSkillBackupDirProbesForAFreeName(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "skill")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fixed := func() time.Time { return time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC) }
	first := skillBackupDir(skillDir, fixed)
	if err := os.MkdirAll(first, 0o755); err != nil {
		t.Fatal(err)
	}
	second := skillBackupDir(skillDir, fixed)
	if second == first {
		t.Fatalf("second backup name %q collides with the first", second)
	}
	if !strings.HasSuffix(second, "-2") {
		t.Fatalf("second backup name = %q, want a -2 suffix", second)
	}
}

// The swap carries a restore path for a failed promotion; the seam makes it
// reachable in a test. Without the restore, a transient rename failure would
// leave the machine with no skill tree at all.
func TestSkillSwapRestoresTheOldTreeWhenPromotionFails(t *testing.T) {
	root := t.TempDir()
	staged := filepath.Join(root, "new")
	current := filepath.Join(root, "skill")
	backup := filepath.Join(root, "skill.backup")
	for _, dir := range []string{staged, current} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(current, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	rename := func(from, to string) error {
		if from == staged {
			return errors.New("EPERM: operation not permitted")
		}
		return os.Rename(from, to)
	}
	err := skillSwapWith(staged, current, backup, rename)
	if err == nil || !strings.Contains(err.Error(), "cannot install the new skill") {
		t.Fatalf("err = %v, want the promotion failure", err)
	}
	restored, readErr := os.ReadFile(filepath.Join(current, "SKILL.md"))
	if readErr != nil || string(restored) != "old\n" {
		t.Fatalf("the old tree was not restored: %q, %v", restored, readErr)
	}
	if _, statErr := os.Lstat(backup); !os.IsNotExist(statErr) {
		t.Fatalf("the backup should have been renamed back, not copied")
	}
}

func TestSkillSwapReportsBothFailures(t *testing.T) {
	root := t.TempDir()
	staged := filepath.Join(root, "new")
	current := filepath.Join(root, "skill")
	backup := filepath.Join(root, "skill.backup")
	for _, dir := range []string{staged, current} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	rename := func(from, to string) error {
		if from == staged || from == backup {
			return errors.New("EPERM")
		}
		return os.Rename(from, to)
	}
	err := skillSwapWith(staged, current, backup, rename)
	if err == nil || !strings.Contains(err.Error(), "restore the old one") {
		t.Fatalf("err = %v, want both failures named", err)
	}
}

// Staging trees from a killed process are debris: the swap either renamed them
// into place or never started. Left alone they accumulate one page of scripts
// per interrupted attempt.
func TestPruneSkillBackupsRemovesStaleStagings(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "skill")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	staleStaging := skillDir + ".tokenboard-skill-new-999"
	keepBackup := skillDir + ".tokenboard-skill-backup-20260101T000000Z-1"
	oldBackup := skillDir + ".tokenboard-skill-backup-20250101T000000Z-2"
	for _, path := range []string{staleStaging, keepBackup, oldBackup} {
		if err := os.MkdirAll(path, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	pruneSkillBackups(skillDir, keepBackup)
	if _, err := os.Lstat(staleStaging); !os.IsNotExist(err) {
		t.Errorf("stale staging was not removed")
	}
	if _, err := os.Lstat(oldBackup); !os.IsNotExist(err) {
		t.Errorf("older backup was not removed")
	}
	if _, err := os.Lstat(keepBackup); err != nil {
		t.Errorf("the just-made backup must survive: %v", err)
	}
}

// A sync outside the standard layout must never pull some other repository the
// skill directory merely sits inside (a dotfiles $HOME is the realistic case).
func TestPullTokenBoardCheckoutRefusesAForeignRepository(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	repo := filepath.Join(root, "dotfiles")
	gitInit(t, repo)
	gitCommitFile(t, repo, "README.md", "home\n")
	skillDir := filepath.Join(repo, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	input := Input{Env: configDirEnv(configDir)}
	err := pullTokenBoardCheckout(input, skillDir)
	if err == nil || !strings.Contains(err.Error(), "not the TokenBoard checkout") {
		t.Fatalf("err = %v, want the foreign-repository refusal", err)
	}
}

// The bootstrap channel: a skill tree inside the standard checkout is
// fast-forwarded so the scripts follow the repository after the binary moved.
func TestPullTokenBoardCheckoutFastForwardsTheStandardCheckout(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	gitCommitFile(t, origin, "two.txt", "two\n")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir); err != nil {
		t.Fatalf("pull: %v", err)
	}
	if _, err := os.Stat(filepath.Join(checkout, "two.txt")); err != nil {
		t.Fatalf("the checkout was not fast-forwarded: %v", err)
	}
}

// A dirty checkout is the operator's working tree (on the documented install
// it is also the development repository, and dirtiness is what keeps the Node
// automatic upgrade from firing): the pull must refuse rather than move HEAD
// underneath uncommitted work.
func TestPullTokenBoardCheckoutRefusesADirtyCheckout(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	if err := os.WriteFile(filepath.Join(checkout, "local.txt"), []byte("work\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir)
	if err == nil || !strings.Contains(err.Error(), "uncommitted changes") {
		t.Fatalf("err = %v, want the dirty-checkout refusal", err)
	}
}

// Automatic refresh must not chase a feature branch: the skill scripts would
// then run code that no release pins.
func TestPullTokenBoardCheckoutRefusesANonDefaultBranch(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	gitRun(t, checkout, "checkout", "-b", "feature/experiment")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir)
	if err == nil || !strings.Contains(err.Error(), "not the origin default branch") {
		t.Fatalf("err = %v, want the non-default-branch refusal", err)
	}
}

func TestPullTokenBoardCheckoutRefusesADetachedHead(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	gitRun(t, checkout, "checkout", "--detach")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir)
	if err == nil || !strings.Contains(err.Error(), "HEAD is detached") {
		t.Fatalf("err = %v, want the detached-head refusal", err)
	}
}

func TestInsideGitWorktreeResolvesSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs privileges on Windows")
	}
	root := t.TempDir()
	checkout := filepath.Join(root, "checkout")
	if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(root, "elsewhere")
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "skill-link")
	if err := os.Symlink(filepath.Join(checkout, "skills", "tokenboard"), link); err != nil {
		if os.IsPermission(err) {
			t.Skipf("symlink not permitted: %v", err)
		}
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(checkout, "skills", "tokenboard"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !insideGitWorktree(link) {
		t.Fatal("a symlink into a checkout must be detected as inside it")
	}
}

// The launcher may run with a state directory that differs from the config
// directory (a split install), and it records where the checkout lives in
// config.json. The pull guard must discover the same checkout the launcher
// does instead of assuming <stateDir>/TokenBoard.
func TestPullTokenBoardCheckoutHonorsTheRecordedCollectorDir(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	stateDir := filepath.Join(root, "state")
	for _, dir := range []string{configDir, stateDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	gitCommitFile(t, origin, "two.txt", "two\n")
	configBody, err := json.Marshal(map[string]string{
		"collectorDir": checkout,
		// A recorded secret the pull guard must ignore and never surface.
		"uploadToken": "tb_secret_fixture",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configDir, "config.json"), configBody, 0o600); err != nil {
		t.Fatal(err)
	}
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	env := func(key string) string {
		switch key {
		case "TOKENBOARD_CONFIG_DIR":
			return configDir
		case "TOKENBOARD_STATE_DIR":
			return stateDir
		case "TOKENBOARD_COLLECTOR_DIR":
			// The launcher resolves config.collectorDir before the environment
			// override; a stray override must not redirect the guard elsewhere.
			return filepath.Join(root, "elsewhere")
		}
		return ""
	}
	if err := pullTokenBoardCheckout(Input{Env: env}, skillDir); err != nil {
		t.Fatalf("pull: %v", err)
	}
	if _, err := os.Stat(filepath.Join(checkout, "two.txt")); err != nil {
		t.Fatalf("the checkout was not fast-forwarded: %v", err)
	}
}

// The Node config normalization drops profile-scoped root keys once an active
// server profile exists. A hand-written config can therefore record the
// checkout (and ref) only inside the profile; the pull guard must resolve the
// same value the launcher and sync see, not a root copy the normalization
// ignores.
func TestResolveCollectorCheckoutFollowsTheActiveServerProfile(t *testing.T) {
	root := t.TempDir()
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	const origin = "https://tokenboard.example.com"
	profileCheckout := filepath.Join(root, "profile-checkout")
	configBody, err := json.Marshal(map[string]any{
		"collectorDir": filepath.Join(root, "root-checkout"),
		"repoRef":      "master",
		"activeServer": origin,
		"servers": map[string]any{
			origin: map[string]any{
				"collectorDir": profileCheckout,
				"repoRef":      "release/main",
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(configDir, "config.json"), configBody, 0o600); err != nil {
		t.Fatal(err)
	}
	env := func(key string) string {
		if key == "TOKENBOARD_CONFIG_DIR" {
			return configDir
		}
		return ""
	}
	checkout, ref := resolveCollectorCheckout(env)
	if checkout != profileCheckout {
		t.Fatalf("checkout = %q, want the active profile's %q", checkout, profileCheckout)
	}
	if ref != "release/main" {
		t.Fatalf("ref = %q, want the active profile's release/main", ref)
	}
}

// The Node normalization only treats a profile as active when servers and the
// selected profile are objects; malformed containers leave the root values in
// place, while an object profile without the key clears the profile-scoped root
// value. The Go guard models the same shapes instead of failing the whole file
// and falling back to zero values.
func TestResolveCollectorCheckoutHandlesMalformedProfileShapes(t *testing.T) {
	const origin = "https://tokenboard.example.com"
	cases := []struct {
		name string
		body string
		want string
		ref  string
	}{
		{
			name: "servers array keeps root",
			body: `{"collectorDir":"/root","repoRef":"master","servers":[]}`,
			want: "/root",
			ref:  "master",
		},
		{
			name: "servers string keeps root",
			body: `{"collectorDir":"/root","repoRef":"master","servers":"x"}`,
			want: "/root",
			ref:  "master",
		},
		{
			name: "non-string activeServer keeps root",
			body: `{"collectorDir":"/root","repoRef":"master","activeServer":5,"servers":{"x":{"collectorDir":"/p"}}}`,
			want: "/root",
			ref:  "master",
		},
		{
			name: "array profile keeps root",
			body: `{"collectorDir":"/root","repoRef":"master","activeServer":"` + origin + `","servers":{"` + origin + `":[]}}`,
			want: "/root",
			ref:  "master",
		},
		{
			name: "null profile keeps root",
			body: `{"collectorDir":"/root","repoRef":"master","activeServer":"` + origin + `","servers":{"` + origin + `":null}}`,
			want: "/root",
			ref:  "master",
		},
		{
			name: "object profile without the key clears root",
			body: `{"collectorDir":"/root","repoRef":"master","activeServer":"` + origin + `","servers":{"` + origin + `":{}}}`,
			want: "",
			ref:  "",
		},
		{
			name: "non-string profile collectorDir clears root",
			body: `{"collectorDir":"/root","repoRef":"master","activeServer":"` + origin + `","servers":{"` + origin + `":{"collectorDir":5}}}`,
			want: "",
			ref:  "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			configDir := filepath.Join(root, "config")
			if err := os.MkdirAll(configDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(configDir, "config.json"), []byte(tc.body), 0o600); err != nil {
				t.Fatal(err)
			}
			env := func(key string) string {
				if key == "TOKENBOARD_CONFIG_DIR" {
					return configDir
				}
				return ""
			}
			checkout, ref := resolveCollectorCheckout(env)
			wantCheckout := tc.want
			if wantCheckout == "" {
				wantCheckout = filepath.Join(configDir, "TokenBoard")
			}
			if checkout != wantCheckout {
				t.Fatalf("checkout = %q, want %q", checkout, wantCheckout)
			}
			if ref != tc.ref {
				t.Fatalf("ref = %q, want %q", ref, tc.ref)
			}
		})
	}
}

// Node strips a UTF-8 BOM before parsing; the guard must read the same file.
func TestResolveCollectorCheckoutAcceptsAUTF8BOM(t *testing.T) {
	root := t.TempDir()
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	body := append([]byte{0xef, 0xbb, 0xbf}, []byte(`{"collectorDir":"/bom-checkout"}`)...)
	if err := os.WriteFile(filepath.Join(configDir, "config.json"), body, 0o600); err != nil {
		t.Fatal(err)
	}
	env := func(key string) string {
		if key == "TOKENBOARD_CONFIG_DIR" {
			return configDir
		}
		return ""
	}
	checkout, _ := resolveCollectorCheckout(env)
	if checkout != "/bom-checkout" {
		t.Fatalf("checkout = %q, want /bom-checkout", checkout)
	}
}

// A recorded repoRef names the branch the automatic pull may target (the Node
// automatic upgrade refuses to leave it, so the Go pull must not guess a
// different branch either): a branch ref keeps the pull working when
// origin/HEAD cannot be resolved, and a tag-shaped pin disables the pull.
func TestPullTokenBoardCheckoutHonorsTheRecordedRepoRef(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	branch := strings.TrimSpace(gitRun(t, checkout, "symbolic-ref", "--short", "HEAD"))
	gitCommitFile(t, origin, "two.txt", "two\n")
	// Without origin/HEAD only the recorded ref can name the pull target.
	gitRun(t, checkout, "symbolic-ref", "--delete", "refs/remotes/origin/HEAD")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeConfig := func(repoRef string) {
		t.Helper()
		body, err := json.Marshal(map[string]string{"repoRef": repoRef})
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(configDir, "config.json"), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	writeConfig(branch)
	if err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir); err != nil {
		t.Fatalf("pull with a recorded branch: %v", err)
	}
	if _, err := os.Stat(filepath.Join(checkout, "two.txt")); err != nil {
		t.Fatalf("the checkout was not fast-forwarded: %v", err)
	}

	writeConfig("refs/tags/v9.9.9")
	err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir)
	if err == nil || !strings.Contains(err.Error(), "not a branch") {
		t.Fatalf("err = %v, want the tag-pin refusal", err)
	}

	// The environment pin outranks the recorded one (resolveRepoRef in the
	// Node automatic upgrade does the same): a tag-shaped env pin disables the
	// automatic pull even while config.json records a branch.
	writeConfig(branch)
	envWithPin := func(key string) string {
		switch key {
		case "TOKENBOARD_CONFIG_DIR":
			return configDir
		case "TOKENBOARD_REPO_REF":
			return "refs/tags/v9.9.9"
		}
		return ""
	}
	err = pullTokenBoardCheckout(Input{Env: envWithPin}, skillDir)
	if err == nil || !strings.Contains(err.Error(), "not a branch") {
		t.Fatalf("env pin err = %v, want the tag-pin refusal", err)
	}
}

// A dangling origin/HEAD symref (the stored target ref is gone) makes
// rev-parse fail while symbolic-ref still names the branch; the Node side
// reads it with symbolic-ref and the following pull repairs the ref, so the
// Go guard must resolve the same way instead of skipping the pull forever.
func TestPullTokenBoardCheckoutSurvivesADanglingOriginHead(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	branch := strings.TrimSpace(gitRun(t, checkout, "symbolic-ref", "--short", "HEAD"))
	// Delete the remote-tracking ref the origin/HEAD symref points at, leaving
	// the symref itself dangling, then advance the origin.
	gitRun(t, checkout, "update-ref", "-d", "refs/remotes/origin/"+branch)
	gitCommitFile(t, origin, "two.txt", "two\n")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir); err != nil {
		t.Fatalf("pull with a dangling origin/HEAD: %v", err)
	}
	if _, err := os.Stat(filepath.Join(checkout, "two.txt")); err != nil {
		t.Fatalf("the checkout was not fast-forwarded: %v", err)
	}
}

func TestPullTokenBoardCheckoutRefusesANonOriginDefaultHead(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	branch := strings.TrimSpace(gitRun(t, checkout, "symbolic-ref", "--short", "HEAD"))
	// Point origin/HEAD at a local branch ref: symbolic-ref still succeeds, but
	// the value no longer names an origin branch, and the Node launcher treats
	// that as unresolvable rather than pulling it.
	gitRun(t, checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/"+branch)
	gitCommitFile(t, origin, "two.txt", "two\n")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir)
	if err == nil || !strings.Contains(err.Error(), "does not name an origin branch") {
		t.Fatalf("pull with a non-origin origin/HEAD = %v, want the refusal", err)
	}
}

// A local branch literally named `origin/<topic>` abbreviates to the same
// string a remote-tracking branch would under `symbolic-ref --short`. Reading
// the full ref must still refuse it: only refs/remotes/origin/... may name the
// automatic pull target.
func TestPullTokenBoardCheckoutRefusesALocalOriginNamedBranch(t *testing.T) {
	requireGit(t)
	root := t.TempDir()
	origin := filepath.Join(root, "origin")
	gitInit(t, origin)
	gitCommitFile(t, origin, "one.txt", "one\n")
	configDir := filepath.Join(root, "config")
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(configDir, "TokenBoard")
	gitRun(t, root, "clone", origin, checkout)
	branch := strings.TrimSpace(gitRun(t, checkout, "symbolic-ref", "--short", "HEAD"))
	localMimic := "origin/" + branch
	gitRun(t, checkout, "branch", localMimic)
	gitRun(t, checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/"+localMimic)
	if short := strings.TrimSpace(gitRun(t, checkout, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")); short != localMimic {
		t.Fatalf("precondition: --short = %q, want %q", short, localMimic)
	}
	gitCommitFile(t, origin, "two.txt", "two\n")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	err := pullTokenBoardCheckout(Input{Env: configDirEnv(configDir)}, skillDir)
	if err == nil || !strings.Contains(err.Error(), "does not name an origin branch") {
		t.Fatalf("pull with a local origin/... HEAD = %v, want the refusal", err)
	}
}

func configDirEnv(configDir string) func(string) string {
	return func(key string) string {
		if key == "TOKENBOARD_CONFIG_DIR" {
			return configDir
		}
		return ""
	}
}

func requireGit(t *testing.T) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
}

func gitRun(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.invalid",
		"GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.invalid",
		"GIT_CONFIG_NOSYSTEM=1",
	)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return string(out)
}

func gitInit(t *testing.T, dir string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// -b is not trusted on ancient git; the default branch name is irrelevant
	// to the test.
	gitRun(t, dir, "init", "--quiet")
}

func gitCommitFile(t *testing.T, dir, name, body string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	gitRun(t, dir, "add", "--", name)
	gitRun(t, dir, "commit", "--quiet", "-m", "commit "+name)
}

// The automatic path's whole purpose: the release carries both the binary and
// the skill tree, and a Run that swaps the binary must also refresh the
// scripts. A regression that drops the call leaves new binaries running old
// scripts with nothing visible.
func TestRunRefreshesTheSkillTreeFromTheSameRelease(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("0.0.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("0.0.1")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	configDir := t.TempDir()
	skillDir := filepath.Join(configDir, "TokenBoard", "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	asset := skillsFixture(t)
	binaryTarball := buildTarball(t, "tokenboard", stubBinary("1.2.3"))
	server := skillsReleaseServerWithBinary(t, "v1.2.3", asset, "", binaryTarball)

	result, err := runAgainstWithConfigDir(t, server, target, "", configDir)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if !result.Updated || result.Version != "1.2.3" {
		t.Fatalf("result = %+v, want an update to 1.2.3", result)
	}
	installed, readErr := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
	if readErr != nil || string(installed) != "# TokenBoard skill\n" {
		t.Fatalf("skill tree not refreshed by the binary update: %q, %v", installed, readErr)
	}
}

// The skill sync must install the tag the binary update just resolved instead
// of calling /releases/latest a second time: a release published between the
// two lookups would pair the new binary with scripts built for a newer tag,
// and a transient lookup failure would skip a refresh whose tag is already
// known. The latest endpoint here fails after the first request, so a second
// lookup would leave the old tree in place.
func TestRunPinsTheSkillSyncToTheResolvedTag(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("0.0.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("0.0.1")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	configDir := t.TempDir()
	skillDir := filepath.Join(configDir, "TokenBoard", "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	var lookups atomic.Int32
	latest := func(w http.ResponseWriter, r *http.Request) {
		if lookups.Add(1) == 1 {
			http.Redirect(w, r, "/evepupil/TokenBoard/releases/tag/v1.2.3", http.StatusFound)
			return
		}
		http.Error(w, "latest is down", http.StatusInternalServerError)
	}
	asset := skillsFixture(t)
	binaryTarball := buildTarball(t, "tokenboard", stubBinary("1.2.3"))
	server := skillsReleaseServerWithBinaryLatest(t, "v1.2.3", asset, "", binaryTarball, latest)

	result, err := runAgainstWithConfigDir(t, server, target, "", configDir)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if !result.Updated || result.Version != "1.2.3" {
		t.Fatalf("result = %+v, want an update to 1.2.3", result)
	}
	if got := lookups.Load(); got != 1 {
		t.Fatalf("/releases/latest requests = %d, want 1 (the skill sync must reuse the resolved tag)", got)
	}
	installed, readErr := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
	if readErr != nil || string(installed) != "# TokenBoard skill\n" {
		t.Fatalf("skill tree not refreshed after the pinned-tag sync: %q, %v", installed, readErr)
	}
}
