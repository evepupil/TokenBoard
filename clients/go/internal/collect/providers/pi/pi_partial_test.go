package pi

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// G6 follow-up (sessionscan sources): `sessionscan` reports a past-depth subtree as
// `Skipping <Label> session path (max-depth): <path>`, which `sync.mjs` cannot attribute per source
// and which carries a path. The compact `Partial pi source: …` line is the reportable form, and it
// counts only depth cuts.

func collectLines(t *testing.T, mutate func(*Options)) []string {
	t.Helper()
	var lines []string
	options := Options{
		AgentDir:    t.TempDir(),
		Timezone:    fixtureTZ,
		CollectedAt: fixtureAt,
		Since:       "all",
		Stderr:      func(line string) { lines = append(lines, line) },
	}
	if mutate != nil {
		mutate(&options)
	}
	if _, err := Collect(options); err != nil {
		t.Fatalf("collect: %v", err)
	}
	return lines
}

func partialLines(lines []string) []string {
	found := []string{}
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") {
			found = append(found, line)
		}
	}
	return found
}

func nestAndWrite(t *testing.T, root string, levels int, name string) string {
	t.Helper()
	chain := root
	for i := 1; i <= levels; i++ {
		chain = filepath.Join(chain, "d"+string(rune('a'+i)))
	}
	if err := os.MkdirAll(chain, 0o700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(chain, name)
	if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestCollectReportsPrunedDepthAsPartialLine(t *testing.T) {
	var agentDir string
	lines := func() []string {
		return collectLines(t, func(o *Options) { o.AgentDir = agentDir })
	}
	agentDir = t.TempDir()
	sessions := filepath.Join(agentDir, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	// A shallow session has to survive the cut: with nothing readable at all, Pi fails the source
	// outright ("No Pi sessions found"), which is loud and needs no partial marker. The case this
	// line exists for is the mixed one - most of the tree read, a region cut.
	nestAndWrite(t, sessions, 1, "keep.jsonl")
	nestAndWrite(t, sessions, 10, "deep.jsonl")

	got := partialLines(lines())
	if len(got) != 1 {
		t.Fatalf("Partial lines = %q, want exactly one", got)
	}
	if !strings.HasPrefix(got[0], "Partial pi source: scan gap (") || !strings.HasSuffix(got[0], "pruned: depth)") {
		t.Fatalf("line = %q, want the compact depth form with the pi slug", got[0])
	}
	if strings.Contains(got[0], agentDir) || strings.Contains(got[0], "deep.jsonl") || strings.Contains(got[0], "sessions") {
		t.Fatalf("line leaked a path or name: %q", got[0])
	}
}

func TestCollectDoesNotCallASymlinkSkipAPartial(t *testing.T) {
	agentDir := t.TempDir()
	sessions := filepath.Join(agentDir, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	nestAndWrite(t, outside, 1, "elsewhere.jsonl")
	// A real session file has to exist, or the provider fails before the walk reports anything.
	nestAndWrite(t, sessions, 1, "keep.jsonl")
	if err := os.Symlink(outside, filepath.Join(sessions, "linked")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	lines := collectLines(t, func(o *Options) { o.AgentDir = agentDir })
	if len(partialLines(lines)) != 0 {
		t.Fatalf("a symlinked directory is a policy skip, not a pruned subtree: %q", partialLines(lines))
	}
}

func TestCollectPrintsNothingPartialForAWholeTree(t *testing.T) {
	agentDir := t.TempDir()
	sessions := filepath.Join(agentDir, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	nestAndWrite(t, sessions, 2, "shallow.jsonl")

	if got := partialLines(collectLines(t, func(o *Options) { o.AgentDir = agentDir })); len(got) != 0 {
		t.Fatalf("a walk that read everything prints no Partial line, got %q", got)
	}
}

// The placement of the emit is load-bearing: a round that fails outright must not also print a
// partial marker, or the report reads "collected some" next to "this source failed".
func TestFailedRoundPrintsNoPartialLine(t *testing.T) {
	agentDir := t.TempDir()
	sessions := filepath.Join(agentDir, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	nestAndWrite(t, sessions, 10, "only-deep.jsonl")

	var lines []string
	_, err := runCollectWithStderr(t, agentDir, &lines)
	if err == nil {
		t.Fatal("an all-cut Pi tree must fail the source rather than deliver zero usage")
	}
	if got := partialLines(lines); len(got) != 0 {
		t.Fatalf("a failing round must not claim partial success: %q", got)
	}
}

func runCollectWithStderr(t *testing.T, agentDir string, sink *[]string) ([]interface{}, error) {
	t.Helper()
	options := Options{
		AgentDir:    agentDir,
		Timezone:    fixtureTZ,
		CollectedAt: fixtureAt,
		Since:       "all",
		Stderr:      func(line string) { *sink = append(*sink, line) },
	}
	snapshots, err := Collect(options)
	_ = snapshots
	return nil, err
}
