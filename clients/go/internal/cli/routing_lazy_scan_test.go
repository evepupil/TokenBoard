package cli

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
)

// TestDetectRoutingSkipsEntryScanWhenNoGatewayLedger is C2's tooth at the CLI
// seam: on a both-absent machine the entry-collection step (and with it the
// pricing prepare) must not run at all. The fixture carries one joinable-shaped
// claude row, so the old eager order counted it in `scanned` - 0 here means the
// corpus was never touched, while presence and ledger-absent keep reporting.
// (The closure-not-called proof proper lives with the package seam:
// TestDetectLazyEntriesSkippedWhenBothAbsent counts the calls.)
func TestDetectRoutingSkipsEntryScanWhenNoGatewayLedger(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, "claude-config")
	xdg := filepath.Join(home, "xdg")
	stateDir := filepath.Join(home, "state")
	project := filepath.Join(claudeHome, "projects", "project-a")
	for _, dir := range []string{project, xdg, stateDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	row, err := json.Marshal(map[string]any{
		"type":      "assistant",
		"timestamp": "2026-05-22T02:00:00.000Z",
		"message": map[string]any{
			"id":    "msg_gate_no_ledger",
			"model": "tba-alias-x",
			"usage": map[string]any{"input_tokens": 10, "output_tokens": 2},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, "session.jsonl"), append(row, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	env := routingLedgerEnv(home, claudeHome, xdg, stateDir)

	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	options := Options{Timezone: "UTC", Since: "2026-05-22", Until: "2026-05-22", Endpoint: "https://tokenboard.example"}
	diag, term, err := detectRouting(context.Background(), options, env, stateDir, now, true)
	if err != nil {
		t.Fatalf("a bare machine must still report, not fail: %v", err)
	}
	if diag.Presence[routing.LedgerMagpie] != routing.PresenceAbsent || diag.Presence[routing.LedgerCCSwitch] != routing.PresenceAbsent {
		t.Fatalf("presence = %v, want both absent", diag.Presence)
	}
	if got := diag.Counts[routing.CounterLedgerAbsent]; got != 2 {
		t.Errorf("ledger-absent = %d, want 2 (all: %v)", got, diag.Counts)
	}
	if got := diag.Counts[routing.CounterScanned]; got != 0 {
		t.Errorf("scanned = %d, want 0: with no ledger the corpus must not be rescanned (all: %v)", got, diag.Counts)
	}
	if got := diag.Counts[routing.CounterJoinHit]; got != 0 {
		t.Errorf("join-hit = %d, want 0", got)
	}
	if !strings.Contains(term.Format(), "magpie=absent") || !strings.Contains(term.Format(), "cc-switch=absent") {
		t.Errorf("terminal block lost the absent shapes:\n%s", term.Format())
	}
	if !strings.Contains(term.Format(), "claude scanned 0") {
		t.Errorf("terminal must show the honest zero for a skipped corpus:\n%s", term.Format())
	}
}
