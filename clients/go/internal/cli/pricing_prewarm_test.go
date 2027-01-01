package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// The pricing catalogue refresh (pricing.Prepare -> LoadCatalogue pagination)
// must run before collector-run.lock is taken: the lock wait is only 35s and a
// healthy refresh already spends ~25s of that window, so paginating inside the
// withRunLock body turns a concurrent hook into a lock timeout. This drives a
// real sync through the CLI and records, from the catalogue endpoint itself,
// whether collector-run.lock existed while the request was served. The prewarm
// step runs ahead of withRunLock, so at that moment the lock file must not
// exist, and the in-lock provider Prepare must be served from the prepare
// memo rather than hitting the endpoint a second time.
func TestSyncPrewarmsPricingCatalogueBeforeCollectorLock(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	requests := 0
	lockHeldAtRequest := []bool{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/model-pricing" {
			_, lockErr := os.Stat(filepath.Join(stateDir, "collector-run.lock"))
			mu.Lock()
			requests++
			lockHeldAtRequest = append(lockHeldAtRequest, lockErr == nil)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"models": []any{map[string]any{
					"provider":                 "openai",
					"modelId":                  "gpt-6-astra",
					"inputCostPerMillion":      5,
					"outputCostPerMillion":     30,
					"cacheReadCostPerMillion":  nil,
					"cacheWriteCostPerMillion": nil,
					"contextWindow":            1_050_000,
					"maxInputTokens":           1_050_000,
					"pricing":                  map[string]any{},
				}},
				"nextCursor": nil,
			})
			return
		}
		if strings.HasSuffix(r.URL.Path, "/check") {
			_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"upserted": 1})
	}))
	defer server.Close()

	code, stdout, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_DSH_HOME":     dshHomeFixture(t),
	}, "sync", "--source", "deepseek-harness")
	if code != ExitOK {
		t.Fatalf("code = %d, stdout=%q stderr=%q", code, stdout, stderr)
	}
	mu.Lock()
	defer mu.Unlock()
	if requests != 1 {
		t.Fatalf("model-pricing requests = %d, want 1 (the prewarm fetches once; the in-lock provider prepare must hit the memo); stderr=%q", requests, stderr)
	}
	if lockHeldAtRequest[0] {
		t.Fatalf("collector-run.lock existed while the catalogue was being fetched; the pricing refresh must run before the lock is taken; stderr=%q", stderr)
	}
}

// The prewarm is gated on the selected sources: only the four providers that
// call pricing.Prepare consume the catalogue (claude-code, codex,
// deepseek-harness, the ccusage tool family). A grok-build-only run never read
// the pricing catalogue before the prewarm existed and must not start doing
// so: no /api/v1/model-pricing request, no ~25s pagination ahead of the lock,
// no extra stderr narration. The handler counts any catalogue request so a
// regression here shows up as requests != 0 rather than as a silent slow run.
func TestSyncSkipsPricingPrewarmForNonPricingSources(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	requests := 0
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/model-pricing" {
			mu.Lock()
			requests++
			mu.Unlock()
			http.Error(w, "not expected", http.StatusInternalServerError)
			return
		}
		if strings.HasSuffix(r.URL.Path, "/check") {
			_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"upserted": 1})
	}))
	defer server.Close()

	code, stdout, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitOK {
		t.Fatalf("code = %d, stdout=%q stderr=%q", code, stdout, stderr)
	}
	mu.Lock()
	defer mu.Unlock()
	if requests != 0 {
		t.Fatalf("model-pricing requests = %d, want 0 (grok-build does not consume the pricing catalogue, so the prewarm must skip it); stderr=%q", requests, stderr)
	}
}

// sourcesConsumePricing must match exactly the providers that call
// pricing.Prepare inside Collect: claude-code, codex, deepseek-harness and the
// twelve ccusage tool sources (contract.CcusageToolSources). Everything else
// (the antigravity family, opencode, pi, grok-build) reads no catalogue.
func TestSourcesConsumePricingMatchesThePricingProviders(t *testing.T) {
	pricingSources := map[contract.Source]bool{
		contract.SourceClaudeCode:      true,
		contract.SourceCodex:           true,
		contract.SourceDeepSeekHarness: true,
	}
	for _, tool := range contract.CcusageToolSources() {
		pricingSources[tool] = true
	}
	for _, source := range contract.AllSources() {
		got := sourcesConsumePricing([]contract.Source{source})
		if got != pricingSources[source] {
			t.Errorf("sourcesConsumePricing([%s]) = %v, want %v", source, got, pricingSources[source])
		}
	}
	// The mixed lists the CLI actually hands over: "all" (every source) and the
	// hook-mode "all" (claude-code + codex) both consume pricing; a run that is
	// only non-pricing sources does not, and one mixed list with a single
	// pricing source does.
	if !sourcesConsumePricing(contract.AllSources()) {
		t.Error("sourcesConsumePricing(all) = false, want true")
	}
	if !sourcesConsumePricing(expandSources("all", true)) {
		t.Error("sourcesConsumePricing(hook all) = false, want true")
	}
	if sourcesConsumePricing([]contract.Source{contract.SourceGrokBuild, contract.SourcePi}) {
		t.Error("sourcesConsumePricing([grok-build pi]) = true, want false")
	}
	if !sourcesConsumePricing([]contract.Source{contract.SourceGrokBuild, contract.SourceCodex}) {
		t.Error("sourcesConsumePricing([grok-build codex]) = false, want true")
	}
}
