package sessionwalk

// Ports packages/collector/src/providers/session-file-walk.test.ts. The walker
// enumerates a tree another program owns, so the tests pin the same three
// properties the TS suite pins: the stable relative ordering, the ceilings
// (depth and per-directory entries), and the symlink refusals.

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
)

func writeFixtureFile(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatalf("create fixture directory: %v", err)
	}
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatalf("write fixture file: %v", err)
	}
}

func requirePaths(t *testing.T, got []string, want ...string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("paths = %q, want %q", got, want)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("paths = %q, want %q", got, want)
		}
	}
}

func TestResolveReturnsNoFilesWhenTheRootDirectoryDisappears(t *testing.T) {
	root := t.TempDir()
	if err := os.RemoveAll(root); err != nil {
		t.Fatalf("remove root: %v", err)
	}

	files, ok, err := Resolve(root, Options{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if ok {
		t.Fatal("a missing root must report the source as unavailable")
	}
	if len(files.Paths) != 0 {
		t.Fatalf("paths = %q, want none", files.Paths)
	}
}

func TestResolveWalksNestedJSONLPathsInStableRelativeOrder(t *testing.T) {
	root := t.TempDir()
	// Written in reverse order so the result cannot come from the directory
	// listing's own order.
	writeFixtureFile(t, filepath.Join(root, "b.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "a.jsonl"))

	files, ok, err := Resolve(root, Options{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !ok {
		t.Fatal("root must resolve")
	}
	requirePaths(t, files.Paths, "a.jsonl", "b.jsonl")
}

func TestResolvePreservesLiteralBackslashesInPOSIXSessionFileNames(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows treats a backslash as a path separator, so this file name cannot exist there")
	}
	root := t.TempDir()
	writeFixtureFile(t, filepath.Join(root, `literal\name.jsonl`))

	files, ok, err := Resolve(root, Options{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !ok {
		t.Fatal("root must resolve")
	}
	requirePaths(t, files.Paths, `literal\name.jsonl`)
}

func TestResolveOrdersNestedAndSiblingJSONLPathsByCompleteRelativePath(t *testing.T) {
	root := t.TempDir()
	writeFixtureFile(t, filepath.Join(root, "a", "nested.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "a.jsonl"))

	files, ok, err := Resolve(root, Options{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !ok {
		t.Fatal("root must resolve")
	}
	// "a.jsonl" sorts before the directory's "a/" sort key.
	requirePaths(t, files.Paths, "a.jsonl", "a/nested.jsonl")
}

func TestResolveRecursesIntoDirectoriesWhoseNamesEndWithJSONL(t *testing.T) {
	root := t.TempDir()
	writeFixtureFile(t, filepath.Join(root, "sessions.jsonl", "nested.jsonl"))

	files, ok, err := Resolve(root, Options{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !ok {
		t.Fatal("root must resolve")
	}
	requirePaths(t, files.Paths, "sessions.jsonl/nested.jsonl")
}

func TestResolveAllowsACallerSuppliedSymbolicLinkRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating a symlink on Windows needs developer mode or an elevated process")
	}
	root := t.TempDir()
	outside := filepath.Join(root, "outside")
	linkedRoot := filepath.Join(root, "linked-root")
	writeFixtureFile(t, filepath.Join(outside, "outside.jsonl"))
	if err := os.Symlink(outside, linkedRoot); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	files, ok, err := Resolve(linkedRoot, Options{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !ok {
		t.Fatal("a caller-supplied symlinked root must resolve")
	}
	requirePaths(t, files.Paths, "outside.jsonl")
}

func TestResolveRejectsSymbolicLinkEntriesBelowASessionRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating a symlink on Windows needs developer mode or an elevated process")
	}
	root := t.TempDir()
	outside := filepath.Join(root, "outside")
	writeFixtureFile(t, filepath.Join(outside, "outside.jsonl"))
	if err := os.Symlink(filepath.Join(outside, "outside.jsonl"), filepath.Join(root, "linked.jsonl")); err != nil {
		t.Fatalf("create symlink: %v", err)
	}

	_, _, err := Resolve(root, Options{})
	if err == nil {
		t.Fatal("a symlink below the session root must be refused")
	}
	if !regexp.MustCompile(`(?i)session entry.*symbolic links`).MatchString(err.Error()) {
		t.Fatalf("error = %q, want the session-entry symlink refusal", err.Error())
	}
}

// The codex/claude session tree lives outside TokenBoard's control, and every
// sibling scanner caps what it will walk (bounded-session-scan: depth 8 and
// 10k entries, reported as skips; this walker used to refuse the whole source,
// which turned one over-deep subtree into a collection outage). The cap still
// holds: what changes is that a tree past it costs that subtree, not the run.
func TestResolveYieldsNothingPastTheDepthCap(t *testing.T) {
	root := t.TempDir()
	// Depth 9: the cap is 8 levels below the root, so the ninth directory is cut
	// and the file under it must not be reported as scanned.
	current := root
	for level := 1; level <= 9; level++ {
		current = filepath.Join(current, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(current, 0o700); err != nil {
			t.Fatalf("create depth fixture: %v", err)
		}
	}
	writeFixtureFile(t, filepath.Join(current, "deep.jsonl"))

	files, _, err := Resolve(root, Options{MaxDepth: 8})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	for _, path := range files.Paths {
		if strings.Contains(path, "deep.jsonl") {
			t.Fatalf("paths = %q, want nothing from the cut subtree", files.Paths)
		}
	}
	if files.Gap == nil {
		t.Fatal("cutting the subtree has to be visible to the caller")
	}
}

func TestResolveYieldsFilesExactlyAtTheDepthCap(t *testing.T) {
	root := t.TempDir()
	current := root
	for level := 1; level <= 8; level++ {
		current = filepath.Join(current, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(current, 0o700); err != nil {
			t.Fatalf("create depth fixture: %v", err)
		}
	}
	writeFixtureFile(t, filepath.Join(current, "at-cap.jsonl"))

	files, ok, err := Resolve(root, Options{MaxDepth: 8})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !ok {
		t.Fatal("root must resolve")
	}
	requirePaths(t, files.Paths, "d1/d2/d3/d4/d5/d6/d7/d8/at-cap.jsonl")
	if files.Gap != nil {
		t.Fatalf("Pruned = %+v, want a tree read exactly to the cap reported as complete", files.Gap)
	}
}

func TestResolveCutsTheDirectoryWhoseListingExceedsTheEntryCap(t *testing.T) {
	root := t.TempDir()
	writeFixtureFile(t, filepath.Join(root, "a.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "b.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "c.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "extra", "d.jsonl"))

	// The root listing holds four entries; a cap of three cuts the root itself, so
	// nothing is reported as scanned and the gap is loud instead of a silent
	// truncation. The cap is per directory, so a cap of four admits both the root
	// listing and the smaller nested one.
	pruned, ok, err := Resolve(root, Options{MaxEntries: 3})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !ok {
		t.Fatal("a root that exists must resolve even when its listing is too wide")
	}
	requirePaths(t, pruned.Paths)
	if pruned.Gap == nil || pruned.Gap.EntryCuts != 1 {
		t.Fatalf("Pruned = %+v, want the root listing reported as cut", pruned.Gap)
	}
	if pruned.Gap.DeepestCutDepth != 0 {
		t.Errorf("DeepestCutDepth = %d, want 0 (the root itself is the cut directory)", pruned.Gap.DeepestCutDepth)
	}

	files, ok, err := Resolve(root, Options{MaxEntries: 4})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if !ok {
		t.Fatal("root must resolve")
	}
	requirePaths(t, files.Paths, "a.jsonl", "b.jsonl", "c.jsonl", "extra/d.jsonl")
	if files.Gap != nil {
		t.Fatalf("Pruned = %+v, want a listing at the cap reported as complete", files.Gap)
	}
}

// Wave G2: a tree that trips a ceiling must cost the walk that subtree, not the
// whole source. The shape is the field one: `~/.claude/projects/<slug>/` holding
// a repository copy somebody dropped there, nesting far past the depth cap while
// the real sessions sit at depth 1. Refusing to walk at all (the old behaviour)
// stopped the hook path from uploading anything for 41 hours.
func TestResolvePrunesPastTheDepthCapAndKeepsTheRestOfTheTree(t *testing.T) {
	root := t.TempDir()
	deep := root
	for level := 1; level <= 9; level++ {
		deep = filepath.Join(deep, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(deep, 0o700); err != nil {
			t.Fatalf("create depth fixture: %v", err)
		}
	}
	writeFixtureFile(t, filepath.Join(deep, "deep.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "shallow.jsonl"))

	files, ok, err := Resolve(root, Options{MaxDepth: 8})
	if err != nil {
		t.Fatalf("an over-deep subtree must be pruned, not fail the walk: %v", err)
	}
	if !ok {
		t.Fatal("a root that exists must still resolve when part of it is too deep")
	}
	requirePaths(t, files.Paths, "shallow.jsonl")
}

func TestResolvePrunesAnOverWideDirectoryAndKeepsTheRest(t *testing.T) {
	root := t.TempDir()
	writeFixtureFile(t, filepath.Join(root, "a.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "big", "b1.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "big", "b2.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "big", "b3.jsonl"))

	// The root listing holds two entries and passes; `big/` holds three and is
	// cut. Its files cannot be reported either way, because a truncated listing
	// proves nothing about what else lives there.
	files, ok, err := Resolve(root, Options{MaxEntries: 2})
	if err != nil {
		t.Fatalf("an over-wide directory must be pruned, not fail the walk: %v", err)
	}
	if !ok {
		t.Fatal("a root that exists must still resolve when part of it is too wide")
	}
	requirePaths(t, files.Paths, "a.jsonl")
}
