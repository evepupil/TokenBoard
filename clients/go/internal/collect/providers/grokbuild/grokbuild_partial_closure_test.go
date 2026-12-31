package grokbuild

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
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

// grokCollect runs the provider and hands back both the stderr lines and the error, so a case can
// assert what a failing round reports instead of only what a passing one reports.
func grokCollect(t *testing.T, home string) ([]string, error) {
	t.Helper()
	var lines []string
	_, err := Collect(Options{
		GrokHome:    home,
		Timezone:    fixtureTZ,
		CollectedAt: fixtureAt,
		Since:       "all",
		Stderr:      func(line string) { lines = append(lines, line) },
	})
	return lines, err
}

func grokPartialOf(lines []string) []string {
	found := []string{}
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") {
			found = append(found, line)
		}
	}
	return found
}

// TestGrokBuildUsesTheSharedPartialRule is grok-build's half of item 3. The mapping used to be a
// byte-identical copy in each provider, and a mutation that cut `max-entries` and `unreadable` out of
// this package's copy left both packages green; with the rule in `sessionscan.PartialTally` any change
// has to show up here as well as in providers/pi. No filesystem, so it runs on every platform.
func TestGrokBuildUsesTheSharedPartialRule(t *testing.T) {
	for reason, want := range map[string]string{
		"unreadable":  "entries",
		"max-entries": "entries",
		"max-depth":   "depth",
		"symlink":     "",
		"max-size":    "",
		"vanished":    "",
	} {
		if got := sessionscan.PartialCategoryForReason(reason); got != want {
			t.Fatalf("PartialCategoryForReason(%q) = %q, want %q", reason, got, want)
		}
	}
	tally := sessionscan.NewPartialTally()
	tally.Skip("unreadable")
	tally.Skip("max-depth")
	tally.Skip("max-size")
	tally.Skip("symlink")
	if tally.Items() != 2 {
		t.Fatalf("Items = %d, want 2: the excluded reasons must add neither item nor category", tally.Items())
	}
	if line := tally.Line("grok-build"); line != "Partial grok-build source: scan gap (2 item(s) pruned: depth|entries)" {
		t.Fatalf("line = %q, want both categories in canonical order", line)
	}
}

// TestGrokBuildFailedSnapshotRoundPrintsNoPartialLine is item 1 for this provider: the emit used to
// run before `aggregate.Snapshots()`, so a round whose row the contract refuses printed a partial
// marker and failed at the same time. The scan here succeeds and cuts a subtree; only the aggregate
// fails, which is the shape the older cases could not reach.
func TestGrokBuildFailedSnapshotRoundPrintsNoPartialLine(t *testing.T) {
	home := grokHome(t, map[string][]string{
		"sessions/enc-cwd/sid/" + usageFileName: {turnEvent(counters(map[string]any{
			"inputTokens": 1e15, "totalTokens": 1e15,
		}), fixtureDate)},
	})
	sessions := filepath.Join(home, "sessions")
	deep := sessions
	for level := 1; level <= 10; level++ {
		deep = filepath.Join(deep, "d1")
	}
	grokWriteSession(t, deep, usageFileName)

	lines, err := grokCollect(t, home)
	if err == nil {
		t.Fatal("the oversized row has to fail the aggregate, or this case proves nothing")
	}
	if strings.Contains(err.Error(), "No Grok Build sessions found") {
		t.Fatalf("the fixture failed the empty-tree path instead of the aggregate: %v", err)
	}
	if got := grokPartialOf(lines); len(got) != 0 {
		t.Fatalf("a round that delivers nothing must not claim partial success: %q", got)
	}
	sawCut := false
	for _, line := range lines {
		if strings.Contains(line, "(max-depth)") {
			sawCut = true
		}
	}
	if !sawCut {
		t.Fatalf("the fixture produced no counted cut, so the placement is not being tested: %q", lines)
	}
}
