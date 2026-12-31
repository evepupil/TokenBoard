package grokbuild

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// G6 closure 8(a): the two negative cases pi has (symlink policy skip, max-size single file) were
// missing on grok-build, so counting those as partial cuts there would have gone unnoticed.

func grokPartialLines(t *testing.T, home string) []string {
	t.Helper()
	var lines []string
	if _, err := Collect(Options{
		GrokHome:    home,
		Timezone:    fixtureTZ,
		CollectedAt: fixtureAt,
		Since:       "all",
		Stderr:      func(line string) { lines = append(lines, line) },
	}); err != nil {
		t.Fatalf("collect: %v", err)
	}
	found := []string{}
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") {
			found = append(found, line)
		}
	}
	return found
}

func grokWriteSession(t *testing.T, dir, name string) {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestGrokBuildDoesNotCallASymlinkSkipAPartial(t *testing.T) {
	home := t.TempDir()
	sessions := filepath.Join(home, "sessions")
	grokWriteSession(t, filepath.Join(sessions, "enc-cwd", "sid"), usageFileName)
	outside := t.TempDir()
	grokWriteSession(t, outside, usageFileName)
	if err := os.Symlink(outside, filepath.Join(sessions, "linked")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if got := grokPartialLines(t, home); len(got) != 0 {
		t.Fatalf("a symlinked directory is a policy skip, not a pruned subtree: %q", got)
	}
}

func TestGrokBuildDoesNotCallAMaxSizeFileAPartial(t *testing.T) {
	home := t.TempDir()
	sessions := filepath.Join(home, "sessions")
	grokWriteSession(t, filepath.Join(sessions, "enc-cwd", "sid"), usageFileName)
	// An oversized single file is skipped via max-size; it is not a directory the walk lost.
	big := filepath.Join(sessions, "enc-cwd", "sid", "oversized.jsonl")
	if err := os.WriteFile(big, []byte(strings.Repeat("x", 20*1024*1024)), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := grokPartialLines(t, home); len(got) != 0 {
		t.Fatalf("a single oversized file must not be reported as pruned subtrees: %q", got)
	}
}

// G6 closure item 1 (completeness): pi has the failing-round case, grok-build did not. A tree whose
// only sessions sit past the depth ceiling fails the source outright (zero snapshots), so the round
// must not also claim "partial success" - the two reports would contradict each other, and the
// skill would fold a lost source into its pruned column.
func TestGrokBuildFailedRoundPrintsNoPartialLine(t *testing.T) {
	home := t.TempDir()
	deep := filepath.Join(home, "sessions", "a", "b", "c", "d", "e", "f", "g", "h", "i", "j")
	grokWriteSession(t, deep, usageFileName)

	var lines []string
	_, err := Collect(Options{
		GrokHome:    home,
		Timezone:    fixtureTZ,
		CollectedAt: fixtureAt,
		Since:       "all",
		Stderr:      func(line string) { lines = append(lines, line) },
	})
	if err == nil {
		t.Fatal("an all-too-deep Grok Build tree must fail the source rather than deliver zero usage")
	}
	sawSkip := false
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") {
			t.Fatalf("a failing round must not claim partial success: %q", lines)
		}
		if strings.Contains(line, "(max-depth)") {
			sawSkip = true
		}
	}
	if !sawSkip {
		t.Fatalf("the fixture never produced a depth cut, so the case is vacuous: %q", lines)
	}
}
