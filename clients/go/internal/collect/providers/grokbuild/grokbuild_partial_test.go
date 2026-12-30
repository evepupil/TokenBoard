package grokbuild

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// G6 follow-up: the sessionscan sources (grok-build, pi, deepseek-harness) report a past-depth
// subtree as `Skipping <Label> session path (max-depth): <path>`. That line cannot be attributed per
// source by `sync.mjs` and it carries a path, so the round still reports complete. This is the
// compact sibling, counting depth cuts only.

func TestCollectReportsPrunedDepthAsPartialLine(t *testing.T) {
	home := t.TempDir()
	sessions := filepath.Join(home, "sessions")
	chain := sessions
	for level := 1; level <= 10; level++ {
		chain = filepath.Join(chain, "d1")
	}
	if err := os.MkdirAll(chain, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(chain, usageFileName), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(sessions, "enc-cwd", "sid"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessions, "enc-cwd", "sid", usageFileName), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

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

	got := []string{}
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") {
			got = append(got, line)
		}
	}
	if len(got) != 1 {
		t.Fatalf("Partial lines = %q, want exactly one", got)
	}
	if !strings.HasPrefix(got[0], "Partial grok-build source: scan gap (") || !strings.HasSuffix(got[0], "pruned: depth)") {
		t.Fatalf("line = %q, want the compact depth form with the grok-build slug", got[0])
	}
	for _, leak := range []string{home, "sessions", "enc-cwd", "d1"} {
		if strings.Contains(got[0], leak) {
			t.Fatalf("line leaked %q: %q", leak, got[0])
		}
	}
}
