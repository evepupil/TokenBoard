package sessioncursor

// Wave G2 hand-off item 2: the incompleteness marker is the only durable record that a
// scan did not read the whole tree, so both of its failure directions have to be closed -
// a corrupt value must not be readable as "complete", and a marker transition must reach
// the disk.

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// The marker is the record of a short scan. A malformed value must not be readable as
// "complete", because that reading is what unlocks reclamation and the watermark.
func TestReadRejectsACorruptScanGapMarker(t *testing.T) {
	stateDir := t.TempDir()
	cursorPath := filepath.Join(stateDir, FileName(contract.SourceClaudeCode, ""))
	for _, shape := range []string{"false", "\"true\"", "0", "null", "[1]"} {
		document := `{"version":1,"source":"claude-code","lastScanIncomplete":` + shape +
			`,"files":{}}`
		if err := os.WriteFile(cursorPath, []byte(document), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := Read(cursorPath, string(contract.SourceClaudeCode)); err == nil {
			t.Errorf("lastScanIncomplete = %s accepted, want the cursor rejected", shape)
		}
	}
	if err := os.WriteFile(cursorPath,
		[]byte(`{"version":1,"source":"claude-code","lastScanIncomplete":true,"files":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(cursorPath, string(contract.SourceClaudeCode)); err != nil {
		t.Fatalf("the true shape must read: %v", err)
	}
}

// And the failure is the loud kind: a cursor carrying a bad marker cannot be scanned
// at all, so no entry is reclaimed and no watermark moves.
func TestScanWithACorruptGapMarkerChangesNothing(t *testing.T) {
	root := t.TempDir()
	sessionsDir := filepath.Join(root, "sessions")
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cursorPath := filepath.Join(stateDir, FileName(contract.SourceClaudeCode, ""))
	writeSessionFile(t, sessionsDir, "shallow.jsonl", `{"type":"session"}`)
	document := `{"version":1,"source":"claude-code","lastScanIncomplete":false,"lastScanHighWaterMs":1764590400000,` +
		`"files":{"gone.jsonl":{"size":18,"mtimeMs":1764590400000,` +
		`"sha256":"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",` +
		`"contentHashAlgo":"v2-lines","snapshots":[],"missingCost":false,` +
		`"updatedAt":"2026-12-01T12:00:00.000Z"}}}`
	if err := os.WriteFile(cursorPath, []byte(document), 0o600); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(cursorPath)
	if err != nil {
		t.Fatal(err)
	}

	// `gone.jsonl` no longer exists, which is exactly the state a complete scan would
	// reclaim. With an unreadable marker the run has to stop instead.
	input := ScanInput{Source: contract.SourceClaudeCode, SessionsDir: sessionsDir, CursorPath: cursorPath}
	scan, err := CollectChangedSessionFiles(input)
	if err == nil {
		t.Fatal("a cursor whose gap marker is corrupt must fail the scan, not be trusted as complete")
	}
	if scan != nil {
		t.Fatal("no scan result may be handed back for an unreadable cursor")
	}
	after, err := os.ReadFile(cursorPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(before) {
		t.Fatal("the failed scan changed the cursor; entries or the watermark moved")
	}
}

// The read side fails toward "the tree was cut" even for a value that never came from
// this writer, so the direction cannot be undone by a future code path.
func TestScanGapMarkerFailsTowardReportingAGap(t *testing.T) {
	for _, shape := range []any{false, "true", 0, nil, []int{1}} {
		state := NewState(string(contract.SourceClaudeCode))
		if err := state.SetExtra(incompleteKey, shape); err != nil {
			t.Fatal(err)
		}
		if !scanGapMarker(state) {
			t.Errorf("marker %#v read as complete, want the conservative gap answer", shape)
		}
	}
	if scanGapMarker(NewState(string(contract.SourceClaudeCode))) {
		t.Fatal("an absent marker means the scan covered the tree")
	}
}

// A marker written by the previous run has to survive the comparison gate in both
// directions: opening a gap and closing one are both state changes.
func TestGapMarkerTransitionAlwaysReachesTheDisk(t *testing.T) {
	root := t.TempDir()
	sessionsDir := filepath.Join(root, "sessions")
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cursorPath := filepath.Join(stateDir, FileName(contract.SourceClaudeCode, ""))
	writeSessionFile(t, sessionsDir, "shallow.jsonl", `{"type":"session"}`)

	input := ScanInput{Source: contract.SourceClaudeCode, SessionsDir: sessionsDir, CursorPath: cursorPath}
	first, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("first scan: %v", err)
	}
	drainScanFiles(t, first)
	if err := first.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	// Open the gap and let only the marker change.
	moveUnderTooDeepTree(t, sessionsDir, "shallow.jsonl", 9)
	second, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("second scan: %v", err)
	}
	drainScanFiles(t, second)
	if err := second.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	if !scanGapMarker(readCursorFile(t, cursorPath)) {
		t.Fatal("the opened gap did not reach the cursor file")
	}
	if _, err := os.Stat(filepath.Join(sessionsDir, "d1")); err != nil {
		t.Fatal(err)
	}
	// Close it again with nothing else moving.
	if err := os.RemoveAll(filepath.Join(sessionsDir, "d1")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionsDir, "shallow.jsonl"), []byte("{\"type\":\"session\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	third, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("third scan: %v", err)
	}
	drainScanFiles(t, third)
	if err := third.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	if scanGapMarker(readCursorFile(t, cursorPath)) {
		t.Fatal("the closed gap did not reach the cursor file")
	}
}

// The shape the warm guard misses: a hook round that cut a subtree freezes the
// watermark and leaves lastScanIncomplete in the cursor. Once the obstacle is deleted
// the tree looks complete to a fresh probe, so a warm that only asks "is the tree cut
// right now?" advances the mark over a region this cursor has never read - and if those
// sessions are now older than the full collection's window, nothing reads them again.
func TestWarmDoesNotAdvanceACursorLeftIncompleteByAnEarlierScan(t *testing.T) {
	root := t.TempDir()
	sessionsDir := filepath.Join(root, "sessions")
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cursorPath := filepath.Join(stateDir, FileName(contract.SourceClaudeCode, ""))
	base := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	shallow := writeSessionFile(t, sessionsDir, "shallow.jsonl", `{"type":"session"}`)
	if err := os.Chtimes(shallow, base, base); err != nil {
		t.Fatal(err)
	}
	buried := writeSessionFile(t, sessionsDir, "buried.jsonl", `{"type":"session"}`)
	if err := os.Chtimes(buried, base.Add(time.Hour), base.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	moveUnderTooDeepTree(t, sessionsDir, "buried.jsonl", 9)

	input := ScanInput{Source: contract.SourceClaudeCode, SessionsDir: sessionsDir, CursorPath: cursorPath}
	scan, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("pruned scan: %v", err)
	}
	drainScanFiles(t, scan)
	if err := scan.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	frozen := highWater(readCursorFile(t, cursorPath))
	if !scanGapMarker(readCursorFile(t, cursorPath)) {
		t.Fatal("fixture must leave the cursor declaring an unread region")
	}

	// The obstacle goes away. Nothing has ever read `buried.jsonl`.
	if err := os.RemoveAll(filepath.Join(sessionsDir, "d1")); err != nil {
		t.Fatal(err)
	}
	startedAt := time.Date(2026, 12, 2, 4, 0, 0, 0, time.UTC)
	reason := ""
	if err := WarmHookCursorHighWater(WarmInput{
		StateDir:    stateDir,
		Source:      contract.SourceClaudeCode,
		HighWaterMs: float64(startedAt.UnixMilli()),
		OnSkip:      func(text string) { reason = text },
	}); err != nil {
		t.Fatalf("warm: %v", err)
	}
	if reason == "" {
		t.Fatal("declining to warm has to say why; a silent skip is the failure mode this whole wave is about")
	}
	if after := highWater(readCursorFile(t, cursorPath)); after != frozen {
		t.Fatalf("warm moved the mark from %v to %v across the region this cursor never read", frozen, after)
	}
}
