// The tool sources must consume TOKENBOARD_ENDPOINT like the claude-code and
// codex providers do: a machine that only has ccusage-tool sources installed
// still refreshes the pricing catalogue, and the pricing diagnostics follow the
// same "narrate only when a server is configured" gate (a tool-source-only
// machine with the endpoint configured used to print
// "TOKENBOARD_ENDPOINT is not configured" on every prepare — a diagnosis that
// contradicted the machine's own configuration).

package ccusagetool

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/pricing"
)

// responseWithBody wraps a status + body as one catalogue HTTP answer.
func responseWithBody(body []byte, status int) *http.Response {
	return &http.Response{
		StatusCode: status,
		Status:     http.StatusText(status),
		Header:     http.Header{"Content-Type": {"application/json"}},
		Body:       io.NopCloser(bytes.NewReader(body)),
	}
}

// cataloguePageJSON builds one valid single-page catalogue response.
func cataloguePageJSON(t *testing.T) []byte {
	t.Helper()
	page := map[string]any{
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
	}
	payload, err := json.Marshal(page)
	if err != nil {
		t.Fatalf("marshal catalogue page: %v", err)
	}
	return payload
}

// TestRefreshesTheCatalogueWithTheConfiguredEndpoint drives one tool source's
// Collect with TOKENBOARD_ENDPOINT set and a counting PricingFetcher, and
// asserts the catalogue request actually goes out. Before the fix the provider
// never read the env and never threaded a fetcher, so no request happened and
// the refreshed-catalogue diagnostic never printed.
func TestRefreshesTheCatalogueWithTheConfiguredEndpoint(t *testing.T) {
	var paths []string
	fetcher := func(request *http.Request) (*http.Response, error) {
		paths = append(paths, request.URL.Path)
		return responseWithBody(cataloguePageJSON(t), http.StatusOK), nil
	}

	envValues := map[string]string{
		"TOKENBOARD_ENDPOINT": "https://tokenboard.example/api/v1/ingest",
	}
	var lines []string
	stderr := func(line string) { lines = append(lines, line) }
	runner := &testRunner{t: t, responses: map[string]any{
		"amp daily --json --timezone Asia/Shanghai": ordered(t, `{"daily": []}`),
	}}
	_, err := Collect(context.Background(), contract.SourceAmp, Options{
		Timezone:       testTimezone,
		CollectedAt:    testCollectedAt,
		StateDir:       t.TempDir(),
		Env:            envFunc(envValues),
		Stderr:         stderr,
		Runner:         runner.run,
		HomeDir:        t.TempDir(),
		PricingFetcher: fetcher,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}

	found := false
	for _, path := range paths {
		if path == "/api/v1/model-pricing" {
			found = true
		}
	}
	if !found {
		t.Fatalf("catalogue requests = %v, want a request to /api/v1/model-pricing", paths)
	}
	joined := strings.Join(lines, "\n")
	if !strings.Contains(joined, "TokenBoard model pricing: refreshed catalogue") {
		t.Fatalf("stderr = %q, want the refreshed-catalogue diagnostic", joined)
	}
	// The misleading fallback line must be gone: the machine HAS an endpoint.
	if strings.Contains(joined, "TOKENBOARD_ENDPOINT is not configured") {
		t.Fatalf("stderr = %q, want no not-configured fallback line", joined)
	}
}

// TestStaysSilentOnPricingWithoutAnEndpoint pins the diagnostics gate: with no
// endpoint configured the tool sources drop the pricing narration entirely,
// exactly like the claude-code provider's pricingStderr rule. Before the fix
// every tool prepare printed "TOKENBOARD_ENDPOINT is not configured" to the
// scheduled log.
func TestStaysSilentOnPricingWithoutAnEndpoint(t *testing.T) {
	var lines []string
	stderr := func(line string) { lines = append(lines, line) }
	envValues := map[string]string{}
	runner := &testRunner{t: t, responses: map[string]any{
		"gemini daily --json --timezone Asia/Shanghai": ordered(t, `{"daily": []}`),
	}}
	_, err := Collect(context.Background(), contract.SourceGeminiCLI, Options{
		Timezone:    testTimezone,
		CollectedAt: testCollectedAt,
		StateDir:    t.TempDir(),
		Env:         envFunc(envValues),
		Stderr:      stderr,
		Runner:      runner.run,
		HomeDir:     t.TempDir(),
		PricingFetcher: func(*http.Request) (*http.Response, error) {
			t.Errorf("no catalogue request may go out without an endpoint")
			return responseWithBody([]byte("{}"), http.StatusOK), nil
		},
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	joined := strings.Join(lines, "\n")
	if strings.Contains(joined, "TokenBoard model pricing") {
		t.Fatalf("stderr = %q, want no pricing diagnostics without an endpoint", joined)
	}
}

// TestStateDirResolvesThroughTheInjectedEnvironment pins the provider half of
// the P2-1 fix: an empty Options.StateDir must resolve via the injected env
// and HomeDir like the claude-code/codex/DSH providers do, never fall through
// to pricing.defaultStateDir()'s process-environment lookup — which wrote the
// prepare artifacts into the developer's real home state directory even when
// the test supplied everything through fakes.
func TestStateDirResolvesThroughTheInjectedEnvironment(t *testing.T) {
	isolatedHome := t.TempDir()
	// HOME alone only isolates os.UserHomeDir() on Unix — on Windows it reads
	// USERPROFILE, so the pollution assert below would pass vacuously on the
	// windows-latest CI leg. Pin both spellings (round-2 P3-2).
	t.Setenv("HOME", isolatedHome)
	t.Setenv("USERPROFILE", isolatedHome)
	t.Setenv("TOKENBOARD_STATE_DIR", "")
	t.Setenv("TOKENBOARD_CONFIG_DIR", "")
	stateDir := t.TempDir()
	envValues := map[string]string{
		"TOKENBOARD_STATE_DIR": stateDir,
		"TOKENBOARD_ENDPOINT":  "https://tokenboard.example",
	}
	fetcher := func(*http.Request) (*http.Response, error) {
		return responseWithBody(cataloguePageJSON(t), http.StatusOK), nil
	}
	runner := &testRunner{t: t, responses: map[string]any{
		"goose daily --json --timezone Asia/Shanghai": ordered(t, `{"daily": []}`),
	}}
	_, err := Collect(context.Background(), contract.SourceGoose, Options{
		Timezone:       testTimezone,
		CollectedAt:    testCollectedAt,
		Env:            envFunc(envValues),
		Runner:         runner.run,
		HomeDir:        t.TempDir(),
		PricingFetcher: fetcher,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	if _, err := os.Stat(filepath.Join(isolatedHome, ".tokenboard")); !os.IsNotExist(err) {
		t.Fatalf("isolated HOME gained a .tokenboard directory (stat err = %v): the prepare used the process-default state dir", err)
	}
	if _, err := os.Stat(filepath.Join(stateDir, pricing.CacheFileName)); err != nil {
		t.Fatalf("injected TOKENBOARD_STATE_DIR must receive the refresh: %v", err)
	}
}

// TestNamesTheExplicitConfigWhenThePrepareFails mirrors the claude-code and
// DeepSeek Harness providers: a broken user ccusage config must be named in
// the error, not left as a bare JSON parse message.
func TestNamesTheExplicitConfigWhenThePrepareFails(t *testing.T) {
	broken := filepath.Join(t.TempDir(), "broken-ccusage.json")
	if err := os.WriteFile(broken, []byte(`{"defaults": `), 0o600); err != nil {
		t.Fatal(err)
	}
	envValues := map[string]string{"TOKENBOARD_CCUSAGE_CONFIG": broken}
	runner := &testRunner{t: t, responses: map[string]any{}}
	_, err := Collect(context.Background(), contract.SourceAmp, Options{
		Timezone:    testTimezone,
		CollectedAt: testCollectedAt,
		StateDir:    t.TempDir(),
		Env:         envFunc(envValues),
		Runner:      runner.run,
		HomeDir:     t.TempDir(),
	})
	if err == nil {
		t.Fatal("Collect: want the prepare failure")
	}
	if !strings.Contains(err.Error(), broken) {
		t.Fatalf("error = %v, want it to name %s", err, broken)
	}
}

// TestKeepsTheCatalogueOfflineInHookMode passes TOKENBOARD_HOOK_MODE through to
// the pricing prepare: a hook run must not reach the network even with an
// endpoint configured (same rule as the other providers).
func TestKeepsTheCatalogueOfflineInHookMode(t *testing.T) {
	envValues := map[string]string{
		"TOKENBOARD_ENDPOINT":  "https://tokenboard.example",
		"TOKENBOARD_HOOK_MODE": "1",
	}
	runner := &testRunner{t: t, responses: map[string]any{
		"kimi daily --json --timezone Asia/Shanghai": ordered(t, `{"daily": []}`),
	}}
	_, err := Collect(context.Background(), contract.SourceKimi, Options{
		Timezone:    testTimezone,
		CollectedAt: testCollectedAt,
		StateDir:    t.TempDir(),
		Env:         envFunc(envValues),
		Runner:      runner.run,
		HomeDir:     t.TempDir(),
		PricingFetcher: func(*http.Request) (*http.Response, error) {
			t.Errorf("hook mode must not fetch the catalogue")
			return responseWithBody([]byte("{}"), http.StatusOK), nil
		},
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
}
