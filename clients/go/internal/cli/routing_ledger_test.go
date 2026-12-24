package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
)

// The stage-1 mount is a read-only bypass, so it has no upload, no write point and no
// counter that a resumed round changes: every row a resume skips is a row that could not
// have been counted anyway (a date at or before the bound, or outside the window, produces
// no join and no position). What a resume does change is which bytes are opened, and the
// one path-free fact that reveals it is damage that sits in front of a recorded start: the
// line is still in the file, and only a round that did not read it stays silent about it.

// routingLedgerFixture lays out a home whose magpie ledger has a stale day, a line that is
// not JSON at all, and one joinable row on the day the window asks for.
func routingLedgerFixture(t *testing.T) (home, claudeHome, xdg, ledger string) {
	t.Helper()
	home = t.TempDir()
	claudeHome = filepath.Join(home, "claude-config")
	xdg = filepath.Join(home, "xdg")
	ledger = filepath.Join(xdg, "magpie")
	for _, dir := range []string{filepath.Join(claudeHome, "projects", "project-a"), ledger} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	row, err := json.Marshal(map[string]any{
		"type":      "assistant",
		"timestamp": "2026-05-22T02:00:00.000Z",
		"message": map[string]any{
			"id":    "msg_ledger_resume",
			"model": "tba-alias-x",
			"usage": map[string]any{"input_tokens": 10, "output_tokens": 2},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(claudeHome, "projects", "project-a", "session.jsonl"),
		append(row, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}

	var body strings.Builder
	for index := 0; index < 4000; index++ {
		body.WriteString(fmt.Sprintf(
			`{"t":"2026-05-20T10:00:00Z","agent":"claude","provider":"uplink","req":"alias/f",`+
				`"model":"model-f","served":"served-f","response_id":"msg_filler_%d","in":1000,`+
				`"out":200,"status":200}`+"\n", index))
	}
	body.WriteString("this line is not a ledger object\n")
	body.WriteString(`{"t":"2026-05-22T02:00:00Z","agent":"claude","provider":"uplink",` +
		`"req":"tba-alias-x","model":"tba-member-y","served":"tba-member-y",` +
		`"response_id":"msg_ledger_resume","in":1000,"out":200,"status":200}` + "\n")
	if err := os.WriteFile(filepath.Join(ledger, "usage.jsonl"), []byte(body.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	return home, claudeHome, xdg, ledger
}

func routingLedgerEnv(home, claudeHome, xdg, stateDir string) func(string) string {
	env := map[string]string{
		"HOME":                 home,
		"CLAUDE_CONFIG_DIR":    claudeHome,
		"XDG_CONFIG_HOME":      xdg,
		"TOKENBOARD_STATE_DIR": stateDir,
		"TOKENBOARD_TIMEZONE":  "UTC",
		"TOKENBOARD_ENDPOINT":  "https://tokenboard.example",
	}
	return func(key string) string { return env[key] }
}

// TestDetectRoutingConsumesPersistedLedgerPositions is the read-only mount's half of spec
// L267: routing detection reads the row starts routing.json already holds, so it stops
// paying for days it cannot rename, and it does that without writing anything back.
func TestDetectRoutingConsumesPersistedLedgerPositions(t *testing.T) {
	home, claudeHome, xdg, ledger := routingLedgerFixture(t)
	stateDir := filepath.Join(home, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	options := Options{Timezone: "UTC", Since: "2026-05-22", Until: "2026-05-22", Endpoint: "https://tokenboard.example"}
	env := routingLedgerEnv(home, claudeHome, xdg, stateDir)

	// First mount, no state file yet: the whole active file is read, so the damaged line
	// inside it is reported. That is the shape the second half of this test must change.
	fresh, _, err := detectRouting(context.Background(), options, env, stateDir, now, true)
	if err != nil {
		t.Fatalf("detectRouting with no state: %v", err)
	}
	if !detectRoutingReportsDamage(fresh) {
		t.Fatalf("the positionless mount should have read the damaged line: %v", fresh.Errors)
	}

	// File the positions a scan had on the whole ledger, the way a sync round would.
	full, loadErr := routing.LoadMagpie(routing.LoadOptions{
		HomeDir:      home,
		Env:          env,
		Now:          now,
		Since:        time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC),
		LedgerBudget: time.Minute,
	})
	if loadErr == nil {
		t.Fatal("the reference scan should report the damaged line")
	}
	start, ok := full.State.Position("2026-05-22")
	if !ok || start.Offset <= 0 {
		t.Fatalf("the joinable date needs a start behind the stale day: %+v ok=%v", start, ok)
	}
	state := routing.State{
		Version:             routing.StateVersion,
		DeliveredByEndpoint: map[string]map[string]routing.DeliveredDay{"https://tokenboard.example": {}},
		DecisionsByEndpoint: map[string]map[string]map[string]routing.Decision{"https://tokenboard.example": {}},
		LedgerState:         full.State,
	}
	if _, writeErr := routing.WriteStateAtomic(stateDir, state, nil); writeErr != nil {
		t.Fatal(writeErr)
	}
	raw, readErr := os.ReadFile(filepath.Join(stateDir, routing.StateFileName))
	if readErr != nil {
		t.Fatal(readErr)
	}

	consumed, term, err := detectRouting(context.Background(), options, env, stateDir, now, true)
	if err != nil {
		t.Fatalf("detectRouting with positions: %v", err)
	}
	if detectRoutingReportsDamage(consumed) {
		t.Errorf("the mount re-read bytes in front of the recorded start: %v", consumed.Errors)
	}
	if got := consumed.Counts[routing.CounterJoinHit]; got != 1 {
		t.Errorf("join-hit = %d, want 1 (resuming must not lose the join): %v", got, consumed.Counts)
	}
	if got := consumed.Counts[routing.CounterLedgerBudget]; got != 0 {
		t.Errorf("ledger-budget = %d, want 0", got)
	}
	if !strings.Contains(term.Format(), "ledger-budget 0") {
		t.Errorf("terminal block does not show the budget counter:\n%s", term.Format())
	}

	// Read-only, still: the mount may consult routing.json but never change it, and it
	// must not create the marker or the diagnostics file.
	after, afterErr := os.ReadFile(filepath.Join(stateDir, routing.StateFileName))
	if afterErr != nil {
		t.Fatal(afterErr)
	}
	if string(after) != string(raw) {
		t.Errorf("routing-detection changed routing.json")
	}
	for _, name := range []string{routing.MarkerFileName, "routing-diagnostics.json"} {
		if _, statErr := os.Stat(filepath.Join(stateDir, name)); !os.IsNotExist(statErr) {
			t.Errorf("routing-detection left %s behind", name)
		}
	}
	if _, statErr := os.Stat(filepath.Join(ledger, "usage.jsonl")); statErr != nil {
		t.Fatalf("the ledger disappeared: %v", statErr)
	}
}

// TestDetectRoutingDamagedStateHasNoPositions proves the degradation direction: a state
// file that will not parse must read as "no recorded start" - detection keeps working and
// says nothing about damage it did not cause.
func TestDetectRoutingDamagedStateHasNoPositions(t *testing.T) {
	home, claudeHome, xdg, _ := routingLedgerFixture(t)
	stateDir := filepath.Join(home, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(stateDir, routing.StateFileName),
		[]byte("{ not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	diag, _, err := detectRouting(context.Background(), Options{
		Timezone: "UTC", Since: "2026-05-22", Until: "2026-05-22",
		Endpoint: "https://tokenboard.example",
	}, routingLedgerEnv(home, claudeHome, xdg, stateDir), stateDir, now, false)
	if err != nil {
		t.Fatalf("a damaged routing state must not fail detection: %v", err)
	}
	if got := diag.Counts[routing.CounterJoinHit]; got != 1 {
		t.Errorf("join-hit = %d, want 1 (the ledger is read in full here): %v", got, diag.Counts)
	}
}

// detectRoutingReportsDamage answers the question both tests above ask: did this mount
// parse a line it could not read as an object?
func detectRoutingReportsDamage(diag routing.Diagnostics) bool {
	for _, failure := range diag.Errors {
		if strings.Contains(failure.Error(), "could not be parsed") {
			return true
		}
	}
	return false
}
