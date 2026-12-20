package claudecode

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"path/filepath"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/pricing"
)

// The catalogue layer stamps the keys it publishes as exact-only when the
// catalogue says the id has no version and no tier suffix ("auto"). Such a key
// may answer its own id and nothing else: ccusage's fuzzy scan matches an
// override key by containment, so an ungated "auto" key answers
// "group/auto-dfmodel" and bills one model at another's rate.
//
// This drives the whole provider: the catalogue is fetched from a stub, the
// stamp has to survive Prepare -> Options.ExactOnlyOverrides -> the adapter's
// corpus, and the transcript prices one model at the catalogue rate while the
// other stays unpriced.
func TestNativePricingAppliesTheCatalogueExactOnlySet(t *testing.T) {
	root := t.TempDir()
	claudeHome := filepath.Join(root, "claude")
	writeNativeSession(t, claudeHome,
		`{"type":"assistant","timestamp":"2026-03-02T10:00:00.000Z",`+
			`"message":{"model":"auto",`+
			`"usage":{"input_tokens":1000000,"output_tokens":1}}}`,
		// A different day on purpose: the normalizer prorates an unpriced
		// breakdown row against the day's total cost (ccusage
		// readCostUsd's parent fallback), so sharing a day with the priced
		// auto row would hand this row a share of that cost whatever the
		// lookup did. Alone on its day, an unpriced row costs exactly zero.
		`{"type":"assistant","timestamp":"2026-03-03T10:00:00.000Z",`+
			`"message":{"model":"group/auto-dfmodel",`+
			`"usage":{"input_tokens":1000000,"output_tokens":1}}}`)

	// The endpoint is what makes the provider fetch the catalogue; without it
	// Prepare falls back to the bundled static prices and this test would never
	// reach the override layer at all.
	env := testEnv(map[string]string{
		"CLAUDE_CONFIG_DIR":   claudeHome,
		"TOKENBOARD_ENDPOINT": "https://tokenboard.example",
	})
	snapshots, err := nativeCollect(context.Background(), nativeInput{
		options: Options{
			StateDir:       t.TempDir(),
			PricingFetcher: stubCatalogueFetcher(t),
		},
		env:         env,
		stderr:      func(string) {},
		timezone:    "UTC",
		collectedAt: nativeCollectedAt,
	})
	if err != nil {
		t.Fatalf("nativeCollect: %v", err)
	}

	costs := map[string]float64{}
	for _, snapshot := range snapshots {
		costs[snapshot.Model] = snapshot.CostUSD
	}
	if _, ok := costs["auto"]; !ok {
		t.Fatalf("snapshots = %+v, want an auto row", snapshots)
	}
	// 1,000,000 input tokens at 0.85/M plus one output token at 1.55/M.
	if want := 0.85 + 1.55e-6; math.Abs(costs["auto"]-want) > 1e-9 {
		t.Fatalf("auto cost = %v, want %v", costs["auto"], want)
	}
	if cost, ok := costs["group/auto-dfmodel"]; ok && cost != 0 {
		t.Fatalf("group/auto-dfmodel cost = %v, want unpriced (the exact-only auto key must not fuzzy-answer)", cost)
	}
}

// stubCatalogueFetcher serves one catalogue page with the morph "auto" row.
func stubCatalogueFetcher(t *testing.T) func(*http.Request) (*http.Response, error) {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"models": []any{map[string]any{
			"provider":                 "morph",
			"modelId":                  "auto",
			"inputCostPerMillion":      0.85,
			"outputCostPerMillion":     1.55,
			"cacheReadCostPerMillion":  nil,
			"cacheWriteCostPerMillion": nil,
			"contextWindow":            200000,
			"maxInputTokens":           200000,
			"pricing":                  map[string]any{},
		}},
		"nextCursor": nil,
	})
	if err != nil {
		t.Fatalf("marshal catalogue: %v", err)
	}
	return func(*http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(bytes.NewReader(body)),
		}, nil
	}
}

// The hook path resolves pricing through the same Prepare call but hands the
// adapter a different input struct; an exact-only set dropped from that struct
// re-opens the fuzzy match on hook runs only.
//
// Hook mode never fetches: it prices from the catalogue cache a previous run
// left behind, so the test warms that cache first. Without a warm cache the
// hook path prices from the bundled static table, where the override layer
// never runs and this test would pass whatever the plumbing does.
func TestNativeHookPricingAppliesTheCatalogueExactOnlySet(t *testing.T) {
	root := t.TempDir()
	claudeHome := filepath.Join(root, "claude")
	writeNativeSession(t, claudeHome,
		`{"type":"assistant","timestamp":"2026-03-02T10:00:00.000Z",`+
			`"message":{"model":"group/auto-dfmodel",`+
			`"usage":{"input_tokens":1000000,"output_tokens":1}}}`)

	stateDir := t.TempDir()
	if _, err := pricing.Prepare(pricing.PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Fetcher:  stubCatalogueFetcher(t),
		Stderr:   func(string) {},
	}); err != nil {
		t.Fatalf("warm the catalogue cache: %v", err)
	}

	env := testEnv(map[string]string{
		"CLAUDE_CONFIG_DIR":    claudeHome,
		"TOKENBOARD_ENDPOINT":  "https://tokenboard.example",
		"TOKENBOARD_HOOK_MODE": "1",
	})
	snapshots, err := nativeCollect(context.Background(), nativeInput{
		options: Options{
			StateDir: stateDir,
			PricingFetcher: func(*http.Request) (*http.Response, error) {
				t.Error("hook mode must not fetch the catalogue")
				return nil, errors.New("network access is not expected in hook mode")
			},
		},
		env:         env,
		stderr:      func(string) {},
		timezone:    "UTC",
		collectedAt: nativeCollectedAt,
	})
	if err != nil {
		t.Fatalf("nativeCollect: %v", err)
	}
	if len(snapshots) != 1 {
		t.Fatalf("snapshots = %+v, want one row", snapshots)
	}
	if snapshots[0].Model != "group/auto-dfmodel" || snapshots[0].CostUSD != 0 {
		t.Fatalf("hook-mode row = %+v, want an unpriced group/auto-dfmodel", snapshots[0])
	}
}
