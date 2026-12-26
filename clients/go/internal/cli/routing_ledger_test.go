package cli

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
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

// routingLedgerEnvMap is the closed env the routing fixtures run under. It points
// every magpie candidate root the loader can probe at a subdirectory of the
// fixture home; where the ledger actually lives is then derived from the
// loader's own table (magpieLedgerRoot), never hardcoded per platform: on
// Windows MagpieRootCandidates skips XDG_CONFIG_HOME entirely (round 38 round 6),
// so a fixture pinned to the XDG layout reads as ledger-absent there.
func routingLedgerEnvMap(home, claudeHome, stateDir string) map[string]string {
	env := map[string]string{
		"HOME":                home,
		"USERPROFILE":         home,
		"XDG_CONFIG_HOME":     filepath.Join(home, "xdg"),
		"APPDATA":             filepath.Join(home, "appdata"),
		"LOCALAPPDATA":        filepath.Join(home, "localappdata"),
		"TOKENBOARD_TIMEZONE": "UTC",
		"TOKENBOARD_ENDPOINT": "https://tokenboard.example",
		// The detect mount cannot carry an injected LedgerBudget field (cli.go sets
		// only env/state), so without this the fixtures all run on the 2s wall-clock
		// default. Under `-race` with a loaded machine the mount loses that budget
		// before reaching the last fixture line and the damage assertions flake
		// (observed in the full suite at load ~600, invisible when the package runs
		// alone). The budget semantics themselves are pinned by the routing
		// package's own tests; these fixtures only require that a generous
		// budget is never consumed (the ledger-budget counter assertion), which
		// the override preserves - it removes real-time sensitivity, not coverage.
		"TOKENBOARD_ROUTING_LEDGER_BUDGET_MS": "30000",
	}
	if claudeHome != "" {
		env["CLAUDE_CONFIG_DIR"] = claudeHome
	}
	if stateDir != "" {
		env["TOKENBOARD_STATE_DIR"] = stateDir
	}
	return env
}

// magpieLedgerRoot returns the FIRST root routing.MagpieRootCandidates probes
// for this platform and creates its directory. Fixtures write their ledger
// there and tests assert the returned candidate name, so no test hand-writes a
// second truth about which root the loader sees.
func magpieLedgerRoot(t *testing.T, home string, env func(string) string) (dir, name string) {
	t.Helper()
	candidates := routing.MagpieRootCandidates(runtime.GOOS, home, env)
	if len(candidates) == 0 {
		t.Fatalf("no magpie candidate root for goos=%s", runtime.GOOS)
	}
	first := candidates[0]
	if err := os.MkdirAll(first.Dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return first.Dir, first.Name
}

// routingLedgerFixture lays out a home whose magpie ledger has a stale day, a line that is
// not JSON at all, and one joinable row on the day the window asks for. The ledger
// sits on the platform's first candidate root.
func routingLedgerFixture(t *testing.T) (home, claudeHome, ledger string) {
	t.Helper()
	home = t.TempDir()
	claudeHome = filepath.Join(home, "claude-config")
	if err := os.MkdirAll(filepath.Join(claudeHome, "projects", "project-a"), 0o700); err != nil {
		t.Fatal(err)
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
	ledger, _ = magpieLedgerRoot(t, home, func(key string) string { return routingLedgerEnvMap(home, claudeHome, "")[key] })
	if err := os.WriteFile(filepath.Join(ledger, "usage.jsonl"), []byte(body.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	return home, claudeHome, ledger
}

func routingLedgerEnv(home, claudeHome, stateDir string) func(string) string {
	env := routingLedgerEnvMap(home, claudeHome, stateDir)
	return func(key string) string { return env[key] }
}

// TestDetectRoutingConsumesPersistedLedgerPositions is the read-only mount's half of spec
// L267: routing detection reads the row starts routing.json already holds, so it stops
// paying for days it cannot rename, and it does that without writing anything back.
func TestDetectRoutingConsumesPersistedLedgerPositions(t *testing.T) {
	home, claudeHome, ledger := routingLedgerFixture(t)
	stateDir := filepath.Join(home, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	options := Options{Timezone: "UTC", Since: "2026-05-22", Until: "2026-05-22", Endpoint: "https://tokenboard.example"}
	env := routingLedgerEnv(home, claudeHome, stateDir)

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
	home, claudeHome, _ := routingLedgerFixture(t)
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
	}, routingLedgerEnv(home, claudeHome, stateDir), stateDir, now, false)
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
