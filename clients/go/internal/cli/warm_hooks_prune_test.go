package cli

// Wave G2 hand-off item 4: the Codex warm must not claim coverage the bounded walker
// did not earn. A warm writes "everything up to here was covered" into the hook cursor,
// and after a full collection that cut a subtree that sentence is false - a session that
// only becomes reachable later would then sit below the hook's scan window for good.

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
)

// buildCodexHomeWithPrunedSessions lays out one Codex home: a session the walk reaches
// and a second one filed under nine directories, which is past its depth ceiling.
func buildCodexHomeWithPrunedSessions(t *testing.T, home string, deep bool) string {
	t.Helper()
	sessions := filepath.Join(home, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessions, "rollout-visible.jsonl"),
		[]byte("{\"type\":\"session_meta\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !deep {
		return sessions
	}
	current := sessions
	for level := 1; level <= 9; level++ {
		current = filepath.Join(current, "d"+string(rune('0'+level)))
		if err := os.Mkdir(current, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(current, "rollout-hidden.jsonl"),
		[]byte("{\"type\":\"session_meta\"}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return sessions
}

func codexWarmHighWater(t *testing.T, stateDir string) (float64, bool) {
	t.Helper()
	cursor, err := sessioncursor.Read(filepath.Join(stateDir, "codex-cursor.json"), "codex")
	if err != nil {
		t.Fatalf("read the warmed cursor: %v", err)
	}
	raw, ok := cursor.ExtraValue("lastScanHighWaterMs")
	if !ok {
		return 0, false
	}
	var value float64
	if err := json.Unmarshal(raw, &value); err != nil {
		t.Fatalf("high-water is not a number: %s", raw)
	}
	return value, true
}

func TestWarmHookCursorsDoNotAdvanceTheCodexMarkOverAPrunedTree(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	home := filepath.Join(root, "codex")
	buildCodexHomeWithPrunedSessions(t, home, true)
	startedAt := time.Date(2026, 5, 22, 1, 0, 0, 0, time.UTC)
	env := func(key string) string {
		if key == "CODEX_HOME" {
			return home
		}
		return ""
	}

	var stderr bytes.Buffer
	if err := warmHookCursors([]string{"codex"}, stateDir, startedAt, Options{}, env, "all", "", &stderr); err != nil {
		t.Fatalf("a pruned tree must not fail the sync: %v", err)
	}
	if _, ok := codexWarmHighWater(t, stateDir); ok {
		t.Fatal("the warm advanced the mark over a tree the scan cut: the cursor now claims coverage nothing earned")
	}
	if stderr.Len() == 0 {
		t.Fatal("skipping a warm has to be said, not swallowed")
	}
	// Several Codex profiles warm one cursor each, so a skip that does not name its
	// profile cannot be acted on.
	if !strings.Contains(stderr.String(), "profile "+filepath.Base(home)) {
		t.Errorf("stderr = %q, want the skipped warm to name the profile", stderr.String())
	}
}

// Control: without the cut subtree the same warm does advance. Without this half the
// first assertion would pass on a warm that never writes anything.
func TestWarmHookCursorsAdvanceTheCodexMarkForAWholeTree(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	home := filepath.Join(root, "codex")
	buildCodexHomeWithPrunedSessions(t, home, false)
	startedAt := time.Date(2026, 5, 22, 1, 0, 0, 0, time.UTC)
	env := func(key string) string {
		if key == "CODEX_HOME" {
			return home
		}
		return ""
	}

	var stderr bytes.Buffer
	if err := warmHookCursors([]string{"codex"}, stateDir, startedAt, Options{}, env, "all", "", &stderr); err != nil {
		t.Fatal(err)
	}
	value, ok := codexWarmHighWater(t, stateDir)
	if !ok {
		t.Fatal("a whole tree must still warm; the guard is not a blanket refusal")
	}
	if value != float64(startedAt.UnixMilli()) {
		t.Errorf("high-water = %v, want %v", value, float64(startedAt.UnixMilli()))
	}
}

// The same protection one level up, through the CLI entry and for the branch that has
// no tree probe at all: a cursor that still declares an unread region must not get its
// mark moved just because today's obstacle happens to be gone.
func TestWarmHookCursorsDoNotAdvanceACursorDeclaringAnUnreadRegion(t *testing.T) {
	stateDir := t.TempDir()
	cursorPath := filepath.Join(stateDir, "claude-code-cursor.json")
	seed := `{"version":1,"source":"claude-code","lastScanIncomplete":true,"lastScanHighWaterMs":1000,` +
		`"files":{}}`
	if err := os.WriteFile(cursorPath, []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}
	env := func(string) string { return "" }
	var stderr bytes.Buffer
	if err := warmHookCursors([]string{"claude-code"}, stateDir,
		time.Date(2026, 12, 2, 4, 0, 0, 0, time.UTC), Options{}, env, "all", "", &stderr); err != nil {
		t.Fatal(err)
	}
	cursor, err := sessioncursor.Read(cursorPath, "claude-code")
	if err != nil {
		t.Fatal(err)
	}
	raw, ok := cursor.ExtraValue("lastScanHighWaterMs")
	if !ok {
		t.Fatal("fixture must carry a mark to protect")
	}
	var value float64
	if err := json.Unmarshal(raw, &value); err != nil {
		t.Fatal(err)
	}
	if value != 1000 {
		t.Fatalf("high-water moved to %v over a cursor that declares an unread region", value)
	}
	if !strings.Contains(stderr.String(), "warm skipped") {
		t.Errorf("stderr = %q, want the declined warm reported", stderr.String())
	}
}
