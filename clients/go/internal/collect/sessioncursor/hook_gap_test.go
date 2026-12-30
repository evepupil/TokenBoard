package sessioncursor

// Wave G2 hand-off items: the hook entries must actually surface the scan gap on the
// run's stderr sink, and the incompleteness marker has to fail closed.

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// The provider wires collect.Options.Stderr down into HookInput.Stderr (see
// providers/claudecode/native.go and providers/codex/provider.go). The scan has to
// hand the gap to that sink, or a machine that silently loses 104 directories per
// run never says so anywhere an operator looks.
func TestHookIncrementalPrintsTheScanGapOnStderr(t *testing.T) {
	root := t.TempDir()
	stateDir := t.TempDir()
	sessionsDir := filepath.Join(root, "sessions")
	writeSessionFile(t, sessionsDir, "shallow.jsonl", `{"type":"session"}`)
	writeSessionFile(t, sessionsDir, "deep.jsonl", `{"type":"session"}`)
	moveUnderTooDeepTree(t, sessionsDir, "deep.jsonl", 9)

	var lines []string
	input := hookInput(root, stateDir)
	input.Stderr = func(line string) { lines = append(lines, line) }
	result, err := CollectHookIncremental(input)
	if err != nil {
		t.Fatalf("a pruned subtree must not fail the hook run: %v", err)
	}
	if len(result.ChangedDates) == 0 && len(result.CachedSnapshots) == 0 {
		// Not an assertion about usage, just a guard that the fixture ran the scan.
		t.Log("hook result empty; still expecting the gap line below")
	}
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "skipped 1 directory") {
		t.Fatalf("stderr = %q, want the scan-gap diagnostic", lines)
	}
	if !strings.Contains(joined, "-mindepth 9 -type d") {
		t.Fatalf("stderr = %q, want the executable locating hint", lines)
	}
	if !strings.Contains(joined, string(contract.SourceClaudeCode)+":") {
		t.Fatalf("stderr = %q, want the line tagged with the source", lines)
	}
}

// The Claude routing entry is the one the hook actually runs; it builds its own
// ScanInput, so the wiring has to be present there too and not only in the shared
// half.
func TestHookRoutingIncrementalPrintsTheScanGapOnStderr(t *testing.T) {
	root := t.TempDir()
	stateDir := t.TempDir()
	sessionsDir := filepath.Join(root, "sessions")
	writeSessionFile(t, sessionsDir, "shallow.jsonl", `{"type":"session"}`)
	writeSessionFile(t, sessionsDir, "deep.jsonl", `{"type":"session"}`)
	moveUnderTooDeepTree(t, sessionsDir, "deep.jsonl", 9)

	var lines []string
	input := hookInput(root, stateDir)
	input.Stderr = func(line string) { lines = append(lines, line) }
	handle, err := CollectHookRoutingIncremental(input)
	if err != nil {
		t.Fatalf("a pruned subtree must not fail the routing hook run: %v", err)
	}
	handle.Close()
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "skipped 1 directory") {
		t.Fatalf("stderr = %q, want the scan-gap diagnostic from the routing entry", lines)
	}
}
