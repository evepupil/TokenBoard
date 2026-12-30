package sessioncursor

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionwalk"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// G6 step 1: the scan already knows it was cut (`HasScanGap`), and it already prints a long
// operator-facing diagnostic, but nothing in the client prints a line `sync.mjs` can attribute to a
// source without also leaking a path into a report people paste into issues. These tests pin the
// compact sibling: one line per source, closed-set category words only, no path in it.

func TestPartialDiagnosticShape(t *testing.T) {
	cases := []struct {
		name string
		gaps []*sessionwalk.Gap
		want string
	}{
		{
			name: "depth cut only",
			gaps: []*sessionwalk.Gap{{CutDirs: 3, DepthCuts: 3}},
			want: "Partial claude-code source: scan gap (3 subtree(s) pruned: depth)",
		},
		{
			// #117's new classification: the root's own listing tripped the cap, so `rootcut`
			// has to be visible next to `entries` rather than collapsing into it.
			name: "entries cut at the root",
			gaps: []*sessionwalk.Gap{{CutDirs: 1, EntryCuts: 1, RootCut: true}},
			want: "Partial codex source: scan gap (1 subtree(s) pruned: entries|rootcut)",
		},
		{
			name: "several roots sum and union in a fixed order",
			gaps: []*sessionwalk.Gap{
				{CutDirs: 2, EntryCuts: 2, RootCut: true, ConfiguredRoot: "/Users/someone/.codex/sessions"},
				{CutDirs: 5, DepthCuts: 5},
			},
			want: "Partial codex source: scan gap (7 subtree(s) pruned: depth|entries|rootcut)",
		},
		{name: "no gap means no line", gaps: nil, want: ""},
		{name: "empty gap list means no line", gaps: []*sessionwalk.Gap{}, want: ""},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			result := &ScanResult{Gaps: tc.gaps, HasScanGap: len(tc.gaps) > 0}
			got := result.PartialDiagnostic(contract.SourceCodex)
			if tc.name == "depth cut only" {
				got = result.PartialDiagnostic(contract.SourceClaudeCode)
			}
			if got != tc.want {
				t.Fatalf("PartialDiagnostic()\n got %q\nwant %q", got, tc.want)
			}
			if got == "" {
				return
			}
			for _, leak := range []string{"/Users", "\\", ".codex", "someone", "sessions"} {
				if strings.Contains(got, leak) {
					t.Fatalf("the compact line must carry no path fragment %q: %q", leak, got)
				}
			}
		})
	}
}

func TestPartialDiagnosticNilResult(t *testing.T) {
	var result *ScanResult
	if got := result.PartialDiagnostic(contract.SourceClaudeCode); got != "" {
		t.Fatalf("a nil result must render nothing, got %q", got)
	}
}

// The renderer is only half of it: the scan has to *say* the line, once per source per scan, and not
// when the walk read everything. The long per-root diagnostic keeps printing alongside this; the
// point of the count below is that the compact line never duplicates per root.
func TestCollectChangedSessionFilesPrintsOnePartialLinePerScan(t *testing.T) {
	root := t.TempDir()
	sessionsDir := filepath.Join(root, "sessions")
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cursorPath := filepath.Join(stateDir, FileName(contract.SourceClaudeCode, ""))
	writeSessionFile(t, sessionsDir, "shallow.jsonl", `{"type":"session"}`)
	writeSessionFile(t, sessionsDir, "deep.jsonl", `{"type":"session"}`)
	moveUnderTooDeepTree(t, sessionsDir, "deep.jsonl", 9)

	var lines []string
	input := ScanInput{
		Source:      contract.SourceClaudeCode,
		SessionsDir: sessionsDir,
		CursorPath:  cursorPath,
		Stderr:      func(line string) { lines = append(lines, line) },
	}

	scan, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("a pruned subtree must not fail the source: %v", err)
	}
	drainScanFiles(t, scan)
	if !scan.HasScanGap {
		t.Fatal("the fixture must actually produce a gap")
	}

	partial := partialLines(lines)
	if len(partial) != 1 {
		t.Fatalf("want exactly one Partial line per source, got %d in %q", len(partial), lines)
	}
	if !strings.HasPrefix(partial[0], "Partial claude-code source: scan gap (") {
		t.Fatalf("unexpected line shape: %q", partial[0])
	}
	for _, leak := range []string{root, sessionsDir, "d9", "shallow", "deep"} {
		if strings.Contains(partial[0], leak) {
			t.Fatalf("the compact line leaked %q: %q", leak, partial[0])
		}
	}

	// Same tree, gap cleared: a walk that reads everything must print nothing new.
	if err := os.RemoveAll(filepath.Join(sessionsDir, "d1")); err != nil {
		t.Fatal(err)
	}
	after := len(partialLines(lines))
	clean, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("scan after clearing the cut chain: %v", err)
	}
	drainScanFiles(t, clean)
	if clean.HasScanGap {
		t.Fatal("the gap should be gone")
	}
	if got := len(partialLines(lines)) - after; got != 0 {
		t.Fatalf("a complete scan must print no Partial line, got %d", got)
	}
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
