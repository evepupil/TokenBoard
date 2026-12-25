package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// The stage-1 detection pass must price with the directory the round is billed
// from. The claude provider resolves that directory with
// pricing.Prepare + ResolveScope, which applies the bundled static layer, the
// dynamic catalogue layer and the user's own TOKENBOARD_CCUSAGE_CONFIG. A
// detection pass that reads only the catalogue layer reports subscription
// members the user priced by hand as unpriced, and priced-to-unpriced /
// top-unpriced are exactly the numbers that gate turning stage 2 on.

const (
	routingPricedByConfigOnly = "tb-config-only-member-2026"
	routingUnpricedAlias      = "tb-unpriced-alias-2026"
)

// routingExplicitConfigPath writes an explicit ccusage config that prices a
// model neither the bundled layer nor the catalogue prices, plus an explicit
// cost mode, and returns its path.
func routingExplicitConfigPath(t *testing.T, model string) string {
	t.Helper()
	document := map[string]any{
		"defaults": map[string]any{
			"mode": "calculate",
			"pricingOverrides": map[string]any{
				model: map[string]any{
					"inputCostPerToken":  0.000003,
					"outputCostPerToken": 0.000009,
				},
			},
		},
	}
	encoded, err := json.Marshal(document)
	if err != nil {
		t.Fatalf("marshal explicit config: %v", err)
	}
	path := filepath.Join(t.TempDir(), "ccusage.json")
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatalf("write explicit config: %v", err)
	}
	return path
}

// routingMagpieLedger writes one magpie row that renames the alias to the
// configured member id onto the platform's first candidate root (derived from
// MagpieRootCandidates through magpieLedgerRoot), returning the ledger
// directory and the candidate name so assertions read the root label from the
// same table instead of a second hardcoded truth.
func routingMagpieLedger(t *testing.T, home string, env func(string) string, now time.Time, messageID, model string) (string, string) {
	t.Helper()
	dir, name := magpieLedgerRoot(t, home, env)
	row := map[string]any{
		"t":           now.Add(-time.Hour).Format(time.RFC3339Nano),
		"agent":       "claude",
		"provider":    "uplink",
		"model":       model,
		"served":      "",
		"response_id": messageID,
		"req":         routingUnpricedAlias,
		"in":          1000,
		"out":         200,
		"cache_read":  4000,
		"cache_write": 500,
		"status":      200,
	}
	encoded, err := json.Marshal(row)
	if err != nil {
		t.Fatalf("marshal magpie row: %v", err)
	}
	path := filepath.Join(dir, "usage.jsonl")
	if err := os.WriteFile(path, []byte(string(encoded)+"\n"), 0o600); err != nil {
		t.Fatalf("write magpie ledger: %v", err)
	}
	return dir, name
}

// TestDetectRoutingPricingUsesTheRoundsPreparedDirectory pins the round's
// prepared view for detection: the explicit config's rates and the resolved
// cost mode reach the detection corpus, and building it leaves the state
// directory untouched (routing-status may not write anything).
func TestDetectRoutingPricingUsesTheRoundsPreparedDirectory(t *testing.T) {
	ctx := context.Background()
	now := time.Now()
	configPath := routingExplicitConfigPath(t, routingPricedByConfigOnly)
	home := t.TempDir()
	stateDir := filepath.Join(t.TempDir(), "state")
	env := routingLedgerEnvMap(home, "", stateDir)
	env["TOKENBOARD_CCUSAGE_CONFIG"] = configPath
	lookup := func(key string) string { return env[key] }
	routingMagpieLedger(t, home, lookup, now, "msg_explicit", routingPricedByConfigOnly)

	prepared, err := detectRoutingPricing(Options{}, lookup, stateDir, now)
	if err != nil {
		t.Fatalf("detectRoutingPricing error = %v", err)
	}
	if _, ok := prepared.corpus.FindAt(routingPricedByConfigOnly, now.UnixMilli()); !ok {
		t.Fatalf("detection corpus does not price %q, which the round's explicit config prices", routingPricedByConfigOnly)
	}
	if prepared.mode != nativepricing.ModeCalculate {
		t.Fatalf("detection cost mode = %v, want ModeCalculate from the resolved scope", prepared.mode)
	}

	// The behavioural consequence: the member id is priced, so the rename is a
	// gain and the member never lands on the top-unpriced list.
	diag, _, err := routing.Detect(ctx, routing.DetectOptions{
		LoadOptions: routing.LoadOptions{
			HomeDir: home,
			Env:     lookup,
			Now:     now,
		},
		Entries: []routing.DetectEntry{{
			MessageID:   "msg_explicit",
			Model:       routingUnpricedAlias,
			UsageDate:   now.Format("2006-01-02"),
			TimestampMs: now.Add(-time.Hour).UnixMilli(),
		}},
		Corpus: prepared.corpus,
	})
	if err != nil {
		t.Fatalf("routing.Detect error = %v", err)
	}
	if got := diag.Counts[routing.CounterUnpricedToPriced]; got != 1 {
		t.Fatalf("unpriced-to-priced = %d, want 1 (all counters: %v)", got, diag.Counts)
	}
	if got := diag.Counts[routing.CounterPricedToUnpriced]; got != 0 {
		t.Fatalf("priced-to-unpriced = %d, want 0 (all counters: %v)", got, diag.Counts)
	}
	if len(diag.TopModels) != 0 {
		t.Fatalf("top-unpriced models = %v, want none: the round's config prices the member", diag.TopModels)
	}

	if _, statErr := os.Stat(stateDir); !errors.Is(statErr, fs.ErrNotExist) {
		t.Fatalf("building the detection directory created %s (stat error %v); routing detection is read-only", stateDir, statErr)
	}
}

// TestRoutingStatusLeavesTheStateDirectoryUntouched pins the command contract:
// `tokenboard routing-status` prints the block and writes nothing, not even the
// state directory itself.
func TestRoutingStatusLeavesTheStateDirectoryUntouched(t *testing.T) {
	home := t.TempDir()
	xdg := t.TempDir()
	claudeDir := filepath.Join(home, "claude-config")
	if err := os.MkdirAll(filepath.Join(claudeDir, "projects"), 0o700); err != nil {
		t.Fatalf("mkdir claude projects: %v", err)
	}
	stateDir := filepath.Join(t.TempDir(), "state")
	code, stdout, stderr := run(t, map[string]string{
		"HOME":                 home,
		"XDG_CONFIG_HOME":      xdg,
		"CLAUDE_CONFIG_DIR":    claudeDir,
		"TOKENBOARD_STATE_DIR": stateDir,
		// Windows refuses to guess a timezone (fallbackTimezone fails closed),
		// so any command run through RunWithEnv needs the zone stated. The
		// assertions here are date-free; UTC is only the shared fixture caliber.
		"TOKENBOARD_TIMEZONE": "UTC",
	}, "routing-status")
	if code != ExitOK {
		t.Fatalf("routing-status exit = %d, want %d (stderr: %s)", code, ExitOK, stderr)
	}
	if !strings.Contains(stdout, "magpie=") {
		t.Fatalf("routing-status stdout does not carry the detection block: %q", stdout)
	}
	if _, err := os.Stat(stateDir); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("routing-status created %s (stat error %v); it is a read-only command", stateDir, err)
	}
	if strings.Contains(stderr, "routing status failed") {
		t.Fatalf("routing-status reported a failure: %s", stderr)
	}
}
