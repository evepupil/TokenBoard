package deepseekharness

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// G6 follow-up, the exception that proves the rule. DeepSeek Harness does not prune silently:
// `deepseekharness.go:248-252` turns a scanner-level truncation into a source failure, so the round is
// recorded `failed` and `status.mjs` already sees it. This test pins two things at once - that the
// fail-loud behaviour still holds, and that no `Partial` line is added on top of it (double-reporting
// a failure as a partial success would understate it).
func TestTruncatedScanFailsTheSourceAndIsNotReportedAsPartial(t *testing.T) {
	root := t.TempDir()
	sessions := filepath.Join(root, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	shallow := filepath.Join(sessions, "a")
	if err := os.MkdirAll(shallow, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(shallow, "session.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	chain := sessions
	for level := 1; level <= 10; level++ {
		chain = filepath.Join(chain, "d1")
	}
	if err := os.MkdirAll(chain, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(chain, "session.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var lines []string
	_, err := Collect(Options{
		SessionRoot: sessions,
		Timezone:    fixtureTZ,
		CollectedAt: fixtureAt,
		Since:       "all",
		HomeDir:     root,
		StateDir:    filepath.Join(root, "state"),
		Stderr:      func(line string) { lines = append(lines, line) },
	})
	if err == nil {
		t.Fatal("a truncated DSH scan must fail the source, not deliver a lower total")
	}
	if !strings.Contains(err.Error(), "truncated (max-depth)") {
		t.Fatalf("error = %v, want the max-depth truncation to be named", err)
	}
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") {
			t.Fatalf("a failing round must not also claim partial success: %q", line)
		}
	}
}
