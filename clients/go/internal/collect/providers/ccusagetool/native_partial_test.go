package ccusagetool

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"

	"github.com/MisonL/TokenBoard/clients/go/internal/ccusage"
)

// ampWalkDepthCeiling is one directory below the discovery walk's recursion ceiling
// (`tools.maxWalkDepth` = 16, pinned in the adapter package). A file under it exists on
// disk and is never read, which is the whole reason the walk now reports a gap.
const ampWalkDepthCeiling = 17

// ampDeepThread writes one thread file `ampWalkDepthCeiling` levels below root/threads and
// returns that directory.
func ampDeepThread(t *testing.T, root string) string {
	t.Helper()
	deep := filepath.Join(root, "threads")
	for level := 0; level < ampWalkDepthCeiling; level++ {
		deep = filepath.Join(deep, "nest")
		if err := os.MkdirAll(deep, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	thread := `{"id":"thread-deep","messages":[{"role":"assistant","timestamp":"2026-01-03T04:05:06.000Z",
		"model":"gpt-5.5","usage":{"inputTokens":2000,"outputTokens":1000}}]}`
	if err := os.WriteFile(filepath.Join(deep, "T-deep.json"), []byte(thread), 0o600); err != nil {
		t.Fatal(err)
	}
	return deep
}

func gapLines(lines []string) []string {
	got := []string{}
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") && strings.Contains(line, " source: scan gap (") {
			got = append(got, line)
		}
	}
	return got
}

// TestNativeToolRunnerReportsAToolGapOncePerCollect is the other half of the signal: the
// adapter may count every pruned directory, and if nothing prints it the operator still
// cannot tell an under-collected tool source from a healthy one.
//
// Once, not twice: one Collect runs the daily report and then the session report over the
// same tree, and `sync.mjs` *sums* the `<n>` of every line it sees for a source, so a
// duplicated line would report a gap twice as large as the one that happened.
func TestNativeToolRunnerReportsAToolGapOncePerCollect(t *testing.T) {
	root, env := ampFixtureHome(t)
	ampDeepThread(t, root)

	lines := []string{}
	runner := newNativeToolRunner(preparedForTest(t), "", env, func(line string) { lines = append(lines, line) })
	for _, report := range []string{"daily", "session"} {
		if _, err := runner.Run(context.Background(), "ccusage",
			[]string{"amp", report, "--json", "--timezone", "UTC"}, ccusage.CommandOptions{TimeoutMs: 30000}); err != nil {
			t.Fatalf("%s report: %v", report, err)
		}
	}

	got := gapLines(lines)
	if len(got) != 1 {
		t.Fatalf("gap lines = %q, want exactly one across both reports", got)
	}
	if want := "Partial amp source: scan gap (1 item(s) pruned: depth)"; got[0] != want {
		t.Fatalf("gap line = %q, want %q", got[0], want)
	}
	// The run's stderr is pasted into issues, so the gap line may not name the tree.
	if strings.Contains(got[0], root) || strings.Contains(got[0], "nest") {
		t.Fatalf("gap line %q leaks a path", got[0])
	}
}

// TestNativeToolRunnerReportsNoGapLineOnAFailedRound keeps the rule the session providers
// already hold: a round the caller records as `failed` must not also claim partial success.
// The deep tree guarantees the walk would have had something to report had it run.
func TestNativeToolRunnerReportsNoGapLineOnAFailedRound(t *testing.T) {
	root, env := ampFixtureHome(t)
	ampDeepThread(t, root)

	lines := []string{}
	runner := newNativeToolRunner(preparedForTest(t), "", env, func(line string) { lines = append(lines, line) })
	cancelled, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := runner.Run(cancelled, "ccusage",
		[]string{"amp", "daily", "--json", "--timezone", "UTC"}, ccusage.CommandOptions{TimeoutMs: 30000}); err == nil {
		t.Fatal("a cancelled budget collected, so this no longer exercises the failed-round path")
	}
	if got := gapLines(lines); len(got) != 0 {
		t.Fatalf("gap lines = %q, want none for a round that delivered nothing", got)
	}
}

// TestGapSourceForCommandUsesTheContractSlug pins the one place the line could be built with a
// name the skill cannot attribute. The subcommand and the source differ for exactly one tool
// (`gemini` is the subcommand, `gemini-cli` the source), and an off-set slug is not merely ugly -
// `RenderPartialLine` refuses it and `sync.mjs` would count the line as unattributable.
func TestGapSourceForCommandUsesTheContractSlug(t *testing.T) {
	if got, ok := gapSourceForCommand("gemini"); !ok || got != contract.SourceGeminiCLI {
		t.Fatalf("gapSourceForCommand(\"gemini\") = %q, %v, want %s", got, ok, contract.SourceGeminiCLI)
	}
	for _, source := range contract.CcusageToolSources() {
		command, ok := contract.CcusageToolCommand(source)
		if !ok {
			t.Fatalf("CcusageToolCommand(%s) not found", source)
		}
		if got, ok := gapSourceForCommand(command); !ok || got != source {
			t.Fatalf("gapSourceForCommand(%q) = %q, %v, want %s", command, got, ok, source)
		}
	}
	for _, command := range []string{"claude-code", "codex", "", "ccusage"} {
		if got, ok := gapSourceForCommand(command); ok {
			t.Fatalf("gapSourceForCommand(%q) = %q, want no source: it is not a tool command", command, got)
		}
	}
}

// TestNativeToolRunnerReportsNoGapLineOnACleanTree is the quiet-side guard: the common case
// must stay silent, or the line stops meaning anything.
func TestNativeToolRunnerReportsNoGapLineOnACleanTree(t *testing.T) {
	root, env := ampFixtureHome(t)
	if _, err := os.Stat(filepath.Join(root, "threads")); err != nil {
		t.Fatal(err)
	}

	lines := []string{}
	runner := newNativeToolRunner(preparedForTest(t), "", env, func(line string) { lines = append(lines, line) })
	for _, report := range []string{"daily", "session"} {
		if _, err := runner.Run(context.Background(), "ccusage",
			[]string{"amp", report, "--json", "--timezone", "UTC"}, ccusage.CommandOptions{TimeoutMs: 30000}); err != nil {
			t.Fatalf("%s report: %v", report, err)
		}
	}
	if got := gapLines(lines); len(got) != 0 {
		t.Fatalf("gap lines = %q, want none: nothing was pruned", got)
	}
}
