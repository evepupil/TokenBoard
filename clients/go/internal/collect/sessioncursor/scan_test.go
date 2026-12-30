package sessioncursor

// Wave G2, part 2: what a pruned subtree means for cursor state. The walker now
// returns the files it could reach instead of failing the source, so the scan has
// to keep its own two promises: an entry this run could not see is not evidence of
// a deleted file, and a run that did not read the whole tree does not claim to have
// covered it.

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionfile"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// moveUnderTooDeepTree nests `name` under a chain of directories deeper than the
// walk is allowed to follow, which is how a session that was scanned last round
// stops being visible this round without being deleted.
func moveUnderTooDeepTree(t *testing.T, root, name string, levels int) string {
	t.Helper()
	chain := root
	for level := 1; level <= levels; level++ {
		chain = filepath.Join(chain, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(chain, 0o700); err != nil {
			t.Fatalf("create cut chain: %v", err)
		}
	}
	destination := filepath.Join(chain, name)
	if err := os.Rename(filepath.Join(root, name), destination); err != nil {
		t.Fatalf("move %s past the depth cap: %v", name, err)
	}
	return destination
}

func drainScanFiles(t *testing.T, scan *ScanResult) {
	t.Helper()
	for _, file := range scan.Files {
		if err := file.ReadLines(func(sessionfile.Line) error { return nil }); err != nil {
			t.Fatalf("read %s: %v", file.RelativePath, err)
		}
	}
}

func readCursorFile(t *testing.T, cursorPath string) State {
	t.Helper()
	cursor, err := Read(cursorPath, string(contract.SourceClaudeCode))
	if err != nil {
		t.Fatalf("read cursor back: %v", err)
	}
	return cursor
}

// cursorTopLevel returns the persisted cursor document's top-level keys, so a test
// can assert on what actually reached the disk rather than on an in-memory value.
func cursorTopLevel(t *testing.T, cursorPath string) map[string]json.RawMessage {
	t.Helper()
	data, err := os.ReadFile(cursorPath)
	if err != nil {
		t.Fatalf("read persisted cursor: %v", err)
	}
	document := map[string]json.RawMessage{}
	if err := json.Unmarshal(data, &document); err != nil {
		t.Fatalf("persisted cursor is not JSON: %v", err)
	}
	return document
}

// The reclaim invariant, seen from the pruning side: a file the walk was not
// allowed to reach is still on disk, so dropping its entry would drop a file the
// next round then has to re-read and re-upload from scratch.
func TestScanKeepsCursorEntriesForFilesHiddenByAPrune(t *testing.T) {
	root := t.TempDir()
	sessionsDir := filepath.Join(root, "sessions")
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cursorPath := filepath.Join(stateDir, FileName(contract.SourceClaudeCode, ""))
	writeSessionFile(t, sessionsDir, "shallow.jsonl", `{"type":"session"}`)
	writeSessionFile(t, sessionsDir, "project.jsonl", `{"type":"session"}`)

	input := ScanInput{Source: contract.SourceClaudeCode, SessionsDir: sessionsDir, CursorPath: cursorPath}
	first, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("first scan: %v", err)
	}
	drainScanFiles(t, first)
	if err := first.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	if len(first.Cursor.Files) != 2 {
		t.Fatalf("initial entries = %d, want 2", len(first.Cursor.Files))
	}

	// The project session moves under a subtree this walk will not enter, and a
	// second session appears where the walk still reaches.
	moveUnderTooDeepTree(t, sessionsDir, "project.jsonl", 9)
	writeSessionFile(t, sessionsDir, "fresh.jsonl", `{"type":"session"}`)

	second, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("a pruned subtree must not fail the source: %v", err)
	}
	if _, ok := second.Cursor.Files["project.jsonl"]; !ok {
		t.Fatalf("entries = %d, want the hidden file's entry preserved: it was pruned, not deleted",
			len(second.Cursor.Files))
	}
	if len(second.Cursor.Files) != 3 {
		t.Fatalf("entries = %d, want the two earlier files plus the new one", len(second.Cursor.Files))
	}
	if second.HasCursorCleanup {
		t.Fatal("a subtree the walk refused to read is not cursor cleanup")
	}
	// The rest of the tree still has to be collected, which is the whole point of
	// pruning instead of failing.
	found := false
	for _, file := range second.Files {
		if file.RelativePath == "fresh.jsonl" {
			found = true
		}
	}
	if !found {
		t.Fatalf("changed files = %v, want the shallow session still collected", second.Files)
	}
}

// A pending entry with snapshots carries usage the server never acknowledged. The
// prune must not lose it, and it must not be reported as a vanished file whose
// snapshots should now ride along as if that were the only way to reach them.
func TestScanKeepsPendingEntriesAcrossAPrune(t *testing.T) {
	root := t.TempDir()
	sessionsDir := filepath.Join(root, "sessions")
	stateDir := filepath.Join(root, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	cursorPath := filepath.Join(stateDir, FileName(contract.SourceClaudeCode, ""))
	// Seed a cursor the previous round wrote: one settled file and one pending file
	// that already carries a snapshot.
	seed := `{"version":1,"source":"claude-code","files":{
	  "shallow.jsonl":{"size":18,"mtimeMs":1764590400000,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","contentHashAlgo":"v2-lines","snapshots":[],"missingCost":false,"updatedAt":"2026-12-01T12:00:00.000Z"},
	  "project.jsonl":{"size":18,"mtimeMs":1764590400000,"sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","contentHashAlgo":"v2-lines","snapshots":[{"source":"claude-code","usageDate":"2026-12-01","timezone":"Asia/Shanghai","model":"claude-sonnet-4-6","inputTokens":10,"outputTokens":1,"cacheCreationTokens":0,"cacheReadTokens":0,"totalTokens":11,"costUsd":0,"sessionCount":1}],"missingCost":false,"pendingUpload":true,"updatedAt":"2026-12-01T12:00:00.000Z"}}}`
	if err := os.WriteFile(cursorPath, []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}
	writeSessionFile(t, sessionsDir, "shallow.jsonl", `{"type":"session"}`)
	hidden := writeSessionFile(t, sessionsDir, "project.jsonl", `{"type":"session"}`)
	if err := os.Chtimes(hidden, time.UnixMilli(1764590400000), time.UnixMilli(1764590400000)); err != nil {
		t.Fatal(err)
	}
	moveUnderTooDeepTree(t, sessionsDir, "project.jsonl", 9)

	input := ScanInput{Source: contract.SourceClaudeCode, SessionsDir: sessionsDir, CursorPath: cursorPath}
	scan, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("a pruned subtree must not fail the source: %v", err)
	}
	entry, ok := scan.Cursor.Files["project.jsonl"]
	if !ok {
		t.Fatal("the pending entry was reclaimed even though only the walk's reach changed")
	}
	if entry.PendingUpload == nil || !*entry.PendingUpload {
		t.Fatal("a file the scan could not read must not have its pending flag cleared")
	}
	if len(entry.Snapshots) != 1 {
		t.Fatalf("snapshots = %d, want the carried usage intact", len(entry.Snapshots))
	}
	if scan.HasCursorCleanup {
		t.Fatal("a subtree the walk refused to read is not cursor cleanup")
	}
}

// The stored high-water mark is the cutoff the next scan starts from. Moving it
// forward on a run that skipped a subtree tells the next run the skipped part was
// covered, and a file that only becomes reachable later is then below the window
// for good.
func TestScanDoesNotAdvanceTheWatermarkOverAPrunedSubtree(t *testing.T) {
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

	input := ScanInput{Source: contract.SourceClaudeCode, SessionsDir: sessionsDir, CursorPath: cursorPath}
	first, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("first scan: %v", err)
	}
	drainScanFiles(t, first)
	if err := first.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	watermark := highWater(readCursorFile(t, cursorPath))
	if watermark != float64(base.UnixMilli()) {
		t.Fatalf("watermark = %v, want the shallow file's mtime %v", watermark, float64(base.UnixMilli()))
	}

	// Round two moves ordinary work forward — a fresh session the walk does reach —
	// while a second file sits past the depth cap. A run that reads part of the tree
	// cannot report progress through the whole of it.
	later := base.Add(2 * time.Hour)
	fresh := writeSessionFile(t, sessionsDir, "fresh.jsonl", `{"type":"session"}`)
	if err := os.Chtimes(fresh, later, later); err != nil {
		t.Fatal(err)
	}
	// A file newer than the mark, filed where this walk cannot reach it.
	deep := writeSessionFile(t, sessionsDir, "deep.jsonl", `{"type":"session"}`)
	if err := os.Chtimes(deep, later, later); err != nil {
		t.Fatal(err)
	}
	moveUnderTooDeepTree(t, sessionsDir, "deep.jsonl", 9)

	second, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("a pruned subtree must not fail the source: %v", err)
	}
	drainScanFiles(t, second)
	if err := second.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	if after := highWater(readCursorFile(t, cursorPath)); after != watermark {
		t.Fatalf("watermark moved from %v to %v over a scan that did not read the whole tree", watermark, after)
	}
}

// A cursor written by an incomplete scan has to say so on disk. Otherwise the write
// short-circuit sees an unchanged state, skips the write, and nothing records that
// the last run was short.
func TestScanPersistsThatTheLastScanWasIncomplete(t *testing.T) {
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
	if _, ok := cursorTopLevel(t, cursorPath)["lastScanIncomplete"]; ok {
		t.Fatal("a complete scan must not leave an incompleteness marker behind")
	}

	// Nothing else about the tree changes: only a subtree the walk will cut.
	deep := writeSessionFile(t, sessionsDir, "deep.jsonl", `{"type":"session"}`)
	moveUnderTooDeepTree(t, filepath.Dir(deep), "deep.jsonl", 9)

	second, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("a pruned subtree must not fail the source: %v", err)
	}
	drainScanFiles(t, second)
	if !second.HasScanGap {
		t.Fatal("the scan result must tell the caller the tree was cut")
	}
	if len(second.Gaps) != 1 {
		t.Fatalf("gaps = %d, want one report for the one root", len(second.Gaps))
	}
	if !strings.Contains(second.ScanGapDiagnostic(contract.SourceClaudeCode), "-mindepth 9 -type d") {
		t.Fatalf("diagnostic = %q, want the executable locating hint", second.ScanGapDiagnostic(contract.SourceClaudeCode))
	}
	if err := second.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	marker, ok := cursorTopLevel(t, cursorPath)["lastScanIncomplete"]
	if !ok {
		t.Fatal("the gap must be recorded on disk so a later reader can see the last run was short")
	}
	if string(marker) != "true" {
		t.Fatalf("marker = %s, want the true-only shape", marker)
	}

	// Clearing the subtree clears the marker, and taking the claim back is itself a
	// state change worth writing.
	if err := os.RemoveAll(filepath.Join(sessionsDir, "d1")); err != nil {
		t.Fatal(err)
	}
	third, err := CollectChangedSessionFiles(input)
	if err != nil {
		t.Fatalf("scan after the gap closed: %v", err)
	}
	drainScanFiles(t, third)
	if third.HasScanGap {
		t.Fatal("a walk that read the whole tree must not report a gap")
	}
	if err := third.Commit(contract.SourceClaudeCode); err != nil {
		t.Fatal(err)
	}
	if _, ok := cursorTopLevel(t, cursorPath)["lastScanIncomplete"]; ok {
		t.Fatal("the marker must be dropped once a scan covers the tree again")
	}
}
