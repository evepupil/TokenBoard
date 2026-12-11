// Package sessionwalk ports session-file-walk.ts and the root-resolution half
// of codex-symlink-policy.ts: bounded enumeration of the JSONL files under an
// AI tool's session tree.
//
// The tree belongs to another program, so the walk carries the same ceilings
// its sibling scanners use: depth 8, 10k entries per directory, and no
// symlinks anywhere inside. A symlink would either escape the tree or form a
// cycle; both are refused rather than followed.
package sessionwalk

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// MaxWalkDepth caps recursion below the root (the root itself is depth 0).
const MaxWalkDepth = 8

// MaxWalkEntries caps one directory listing.
const MaxWalkEntries = 10_000

// Options mirrors SessionJsonlResolutionOptions.
type Options struct {
	// RejectRootSymlink refuses a root that is itself a symlink unless it
	// resolves inside one of AllowedRootSymlinks.
	RejectRootSymlink bool
	// RootBoundary, when set, is a path the resolved root must stay inside.
	RootBoundary string
	// AllowedRootSymlinks are absolute targets a symlinked root may resolve to.
	AllowedRootSymlinks []string
	MaxDepth            int
	MaxEntries          int
}

// SymlinkRootsHint is the TS symlinkRootsConfigHint, printed with every
// symlink refusal so an operator knows which variable fixes it.
const SymlinkRootsHint = "Set TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON to a JSON array of absolute allowed target paths"

// Files is a resolved session tree.
type Files struct {
	RootDir string
	// Paths yields root-relative paths with forward slashes, in the TS walk's
	// sorted order (directories sort as `name/`).
	Paths []string
}

// Resolve enumerates the .jsonl files under rootDir. A missing root yields
// (Files{}, false, nil): the tool is simply not installed.
func Resolve(rootDir string, options Options) (Files, bool, error) {
	resolvedRoot, ok, err := resolveRoot(rootDir, options)
	if err != nil || !ok {
		return Files{}, false, err
	}
	maxDepth := options.MaxDepth
	if maxDepth == 0 {
		maxDepth = MaxWalkDepth
	}
	maxEntries := options.MaxEntries
	if maxEntries == 0 {
		maxEntries = MaxWalkEntries
	}
	paths := []string{}
	if err := walkDirectory(resolvedRoot, resolvedRoot, options, maxDepth, maxEntries, 0, &paths); err != nil {
		return Files{}, false, err
	}
	return Files{RootDir: resolvedRoot, Paths: paths}, true, nil
}

// ResolveRoot exposes the root half of Resolve without walking the tree. The
// Codex legacy-cursor migration needs the resolved root alone: it addresses one
// known relative path under it rather than enumerating.
func ResolveRoot(rootDir string, options Options) (string, bool, error) {
	return resolveRoot(rootDir, options)
}

func resolveRoot(rootPath string, options Options) (string, bool, error) {
	details, err := os.Lstat(rootPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("Unable to inspect session directory %s: %s", rootPath, errorText(err))
	}
	isRootSymlink := details.Mode()&os.ModeSymlink != 0
	// A Windows junction or volume mount point carries no ModeSymlink bit through
	// Lstat (Go reports reparse points that are not symlinks as ModeIrregular), and
	// it is not a directory either, so the plain file check below would refuse it
	// as "not a directory" before the link policies ever ran. The TS collector sees
	// the same root through libuv, which reports a junction as a link, and accepts
	// it — so an irregular entry whose target resolves to a directory is treated as
	// a link root: the RejectRootSymlink / AllowedRootSymlinks policy applies to it
	// exactly as it does to a symlink.
	if !isRootSymlink && !details.IsDir() && details.Mode()&os.ModeIrregular != 0 {
		if target, statErr := os.Stat(rootPath); statErr == nil && target.IsDir() {
			isRootSymlink = true
		} else if errors.Is(statErr, fs.ErrNotExist) {
			// The reparse link outlived its target. Treat it as a link root so the
			// refusal names the missing link target (and the RejectRootSymlink
			// policy runs first) instead of misreporting "not a directory" — the
			// TS side sees the same state as a dangling link.
			isRootSymlink = true
		}
	}
	if isRootSymlink && options.RejectRootSymlink && len(options.AllowedRootSymlinks) == 0 {
		return "", false, fmt.Errorf(
			"Unable to inspect session directory %s: symbolic links are not supported. %s",
			rootPath, SymlinkRootsHint)
	}
	if !details.IsDir() && !isRootSymlink {
		return "", false, fmt.Errorf("Unable to inspect session directory %s: path is not a directory", rootPath)
	}

	resolved, err := resolveRootLinks(rootPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && !isRootSymlink {
			return "", false, nil
		}
		if errors.Is(err, fs.ErrNotExist) && isRootSymlink {
			return "", false, fmt.Errorf(
				"Unable to resolve session directory %s: configured symbolic link target does not exist", rootPath)
		}
		return "", false, fmt.Errorf("Unable to resolve session directory %s: %s", rootPath, errorText(err))
	}
	resolvedDetails, err := os.Stat(resolved)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && !isRootSymlink {
			return "", false, nil
		}
		return "", false, fmt.Errorf("Unable to inspect resolved session directory %s: %s", resolved, errorText(err))
	}
	if !resolvedDetails.IsDir() {
		return "", false, fmt.Errorf("Unable to inspect session directory %s: resolved path is not a directory", rootPath)
	}

	if isRootSymlink && options.RejectRootSymlink {
		allowedTargets := make([]string, 0, len(options.AllowedRootSymlinks))
		for _, allowedRoot := range options.AllowedRootSymlinks {
			// resolveRootLinks, not filepath.EvalSymlinks: an allowlisted target can be a
			// junction too, and EvalSymlinks leaves those in place — the comparison
			// below would then compare the root's real target against the junction
			// itself and refuse a root the policy allows.
			resolvedAllowed, err := resolveRootLinks(allowedRoot)
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return "", false, fmt.Errorf("Configured Codex symlink root does not exist: %s", allowedRoot)
				}
				return "", false, fmt.Errorf("Unable to resolve configured Codex symlink root %s: %s", allowedRoot, errorText(err))
			}
			allowedTargets = append(allowedTargets, resolvedAllowed)
		}
		allowed := false
		for _, target := range allowedTargets {
			if isPathInside(target, resolved) {
				allowed = true
				break
			}
		}
		if !allowed {
			return "", false, fmt.Errorf(
				"Unable to inspect session directory %s: symlink target is outside configured Codex symlink roots. %s",
				rootPath, SymlinkRootsHint)
		}
		return resolved, true, nil
	}

	if options.RootBoundary != "" {
		boundary, err := resolveRootLinks(options.RootBoundary)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return "", false, fmt.Errorf(
					"Unable to resolve session root boundary %s: configured boundary does not exist", options.RootBoundary)
			}
			return "", false, fmt.Errorf("Unable to resolve session root boundary %s: %s", options.RootBoundary, errorText(err))
		}
		if !isPathInside(boundary, resolved) {
			return "", false, fmt.Errorf(
				"Unable to inspect session directory %s: resolved path escapes its configured boundary", rootPath)
		}
	}
	return resolved, true, nil
}

// isLinkLikeEntry reports whether the entry must be handled like a symbolic
// link. Every Windows reparse point is refused: libuv 1.49.2+ (the version
// shipped by the supported Node 22.23.4/24.22.1) classifies any entry with
// FILE_ATTRIBUTE_REPARSE_POINT as UV__DT_LINK in both fs__scandir and
// fs__opendir (the reparse check short-circuits the directory check), so the
// TS walker sees symlinks, junctions, volume mount points and cloud
// placeholders (OneDrive/Dropbox Files On-Demand) all as links and refuses
// every one of them; this walker keeps the same rule so a shadow comparison
// cannot diverge on such a tree. Go maps the reparse entries this walker
// cares about to a mode this predicate catches: symlinks carry ModeSymlink; junctions and
// cloud file placeholders carry ModeIrregular; a cloud directory placeholder
// carries ModeDir|ModeIrregular (the directory attribute survives because a
// cloud tag is not a name surrogate, and the unknown tag still adds
// ModeIrregular), so the test must not require the directory bit to be
// absent. On Unix the irregular branch is effectively unreachable: Lstat
// sets it only for mode bits the platform does not classify.
func isLinkLikeEntry(mode os.FileMode) bool {
	return mode&os.ModeSymlink != 0 || mode&os.ModeIrregular != 0
}

// resolveRootLinks resolves the root through symlinks and Windows junctions
// alike, component by component. filepath.EvalSymlinks cannot do this job on
// Windows: it only follows ModeSymlink components, and a junction is
// ModeIrregular with IsDir() false, so a junction in the middle of the path
// makes EvalSymlinks fail with ENOTDIR — which Windows maps to
// ERROR_PATH_NOT_FOUND, i.e. fs.ErrNotExist — and a layout as ordinary as a
// `~/.codex` junction would surface as "tool is not installed" instead of a
// resolved root (upstream golang/go#82447). os.Readlink returns the target of
// any reparse point, so every reparse component is expanded in place until no
// component is one; the cap mirrors the kernel's own ELOOP bound.
func resolveRootLinks(rootPath string) (string, error) {
	current, err := filepath.Abs(rootPath)
	if err != nil {
		return "", err
	}
	for hop := 0; hop < 32; hop++ {
		expanded, found, err := expandFirstReparseComponent(current)
		if err != nil {
			return "", err
		}
		if !found {
			// Canonicalize with EvalSymlinks now that no junction component is
			// left: on Windows it is a handle-level realpath that also expands
			// 8.3 short names (C:\Users\RUNNER~1 -> C:\Users\runneradmin),
			// and callers compare resolved roots against configured paths that
			// may be spelled either way. A path whose remaining components are
			// unreadable to EvalSymlinks (a cloud directory placeholder in the
			// middle) keeps the expanded form instead of failing: the caller's
			// Stat decides what it is.
			if canonical, evalErr := filepath.EvalSymlinks(current); evalErr == nil {
				return canonical, nil
			}
			return current, nil
		}
		current = expanded
	}
	return "", errors.New("too many links while resolving the session directory")
}

// expandFirstReparseComponent walks the components of an absolute path from
// the volume root and expands the first one that is a reparse point (a
// symlink, a junction, or a volume mount point) into its Readlink target,
// restarting the scan afterwards because the target may itself pass through
// reparse components. found=false means the path holds no reparse component
// and is returned as the resolved form. A component os.Readlink cannot read
// (a cloud directory placeholder, say) is left in place rather than refused:
// it is not a path alias, and the caller's Stat decides what it is.
func expandFirstReparseComponent(path string) (string, bool, error) {
	volume := filepath.VolumeName(path)
	remainder := strings.TrimPrefix(path, volume)
	if remainder == "" {
		return path, false, nil
	}
	separator := string(filepath.Separator)
	prefix := volume + separator
	parts := strings.Split(strings.TrimPrefix(remainder, separator), separator)
	for index, part := range parts {
		if part == "" || part == "." {
			continue
		}
		prefix = filepath.Join(prefix, part)
		info, err := os.Lstat(prefix)
		if err != nil {
			return "", false, err
		}
		if info.Mode()&os.ModeSymlink == 0 && info.Mode()&os.ModeIrregular == 0 {
			continue
		}
		target, err := os.Readlink(prefix)
		if err != nil {
			// Not a resolvable link (a cloud placeholder, DEDUP tag, ...):
			// leave the component alone and keep scanning below it.
			continue
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(prefix), target)
		}
		// Replace the expanded component inside the full path: everything
		// after it still belongs to the root being resolved.
		expanded := target
		for _, rest := range parts[index+1:] {
			if rest == "" || rest == "." {
				continue
			}
			expanded = filepath.Join(expanded, rest)
		}
		return filepath.Clean(expanded), true, nil
	}
	return path, false, nil
}

func isPathInside(parent, child string) bool {
	relative, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	return !filepath.IsAbs(relative) && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

type directoryEntry struct {
	name  string
	isDir bool
}

func walkDirectory(
	rootDir, currentDir string,
	options Options,
	maxDepth, maxEntries, depth int,
	paths *[]string,
) error {
	if depth > maxDepth {
		return fmt.Errorf("Session directory %s exceeds the %d-level scan depth limit", currentDir, maxDepth)
	}
	ok, err := assertSessionDirectory(currentDir)
	if err != nil || !ok {
		return err
	}
	entries, ok, err := readDirectoryEntries(currentDir, maxEntries)
	if err != nil || !ok {
		return err
	}
	sort.SliceStable(entries, func(i, j int) bool {
		return entrySortPath(rootDir, currentDir, entries[i]) < entrySortPath(rootDir, currentDir, entries[j])
	})
	for _, entry := range entries {
		entryPath := filepath.Join(currentDir, entry.name)
		info, err := os.Lstat(entryPath)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return fmt.Errorf("Unable to inspect session entry %s: %s", entryPath, errorText(err))
		}
		if isLinkLikeEntry(info.Mode()) {
			return fmt.Errorf("Unable to read session entry %s: symbolic links are not supported", entryPath)
		}
		if entry.isDir {
			if err := walkDirectory(rootDir, entryPath, options, maxDepth, maxEntries, depth+1, paths); err != nil {
				return err
			}
			continue
		}
		if strings.HasSuffix(entry.name, ".jsonl") {
			relative, err := filepath.Rel(rootDir, entryPath)
			if err != nil {
				return err
			}
			*paths = append(*paths, NormalizeRelativePath(relative))
		}
	}
	return nil
}

func assertSessionDirectory(path string) (bool, error) {
	details, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("Unable to inspect session directory %s: %s", path, errorText(err))
	}
	if details.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("Unable to inspect session directory %s: symbolic links are not supported", path)
	}
	if !details.IsDir() {
		return false, fmt.Errorf("Unable to inspect session directory %s: path is not a directory", path)
	}
	return true, nil
}

// readDirectoryEntries lists a directory in bounded batches. Reading it whole
// first (`os.ReadDir`) would allocate one entry per dirent before the caller's
// entry cap could refuse the directory, which is the situation the cap exists
// for — a session tree that picked up a directory with millions of children.
func readDirectoryEntries(currentDir string, maxEntries int) ([]directoryEntry, bool, error) {
	directory, err := os.Open(currentDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, fmt.Errorf("Unable to read session directory %s: %s", currentDir, errorText(err))
	}
	defer directory.Close()

	result := []directoryEntry{}
	for {
		batch, readErr := directory.ReadDir(256)
		for _, entry := range batch {
			isDir := entry.IsDir()
			if entry.Type()&os.ModeSymlink != 0 {
				// Keep the dirent classification but let the lstat below
				// surface the symlink refusal with the entry's full path.
				isDir = false
			}
			result = append(result, directoryEntry{name: entry.Name(), isDir: isDir})
		}
		if maxEntries > 0 && len(result) > maxEntries {
			return nil, false, fmt.Errorf("Session directory %s exceeds the %d-entry scan limit", currentDir, maxEntries)
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			if errors.Is(readErr, fs.ErrNotExist) {
				return nil, false, nil
			}
			return nil, false, fmt.Errorf("Unable to read session directory %s: %s", currentDir, errorText(readErr))
		}
	}
	if maxEntries > 0 && len(result) > maxEntries {
		return nil, false, fmt.Errorf("Session directory %s exceeds the %d-entry scan limit", currentDir, maxEntries)
	}
	return result, true, nil
}

func entrySortPath(rootDir, currentDir string, entry directoryEntry) string {
	relative, err := filepath.Rel(rootDir, filepath.Join(currentDir, entry.name))
	if err != nil {
		relative = entry.name
	}
	normalized := NormalizeRelativePath(relative)
	if entry.isDir {
		return normalized + "/"
	}
	return normalized
}

// NormalizeRelativePath converts the platform separator to "/" so cursor keys
// are identical on every platform, the way the TS normalizeSessionRelativePath
// does on Windows.
func NormalizeRelativePath(value string) string {
	if filepath.Separator == '\\' {
		return strings.ReplaceAll(value, "\\", "/")
	}
	return value
}

func errorText(err error) string {
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		return pathErr.Err.Error()
	}
	return err.Error()
}
