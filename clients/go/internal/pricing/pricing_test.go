package pricing

// Port of packages/collector/src/model-pricing.test.ts.
//
// The TS suite injects a fetcher and asserts on the catalogue it returns; this
// suite drives LoadCatalogue/Prepare the same way. Three shapes differ and are
// adapted mechanically at the call site:
//   - endpointOriginFromEndpoint returns "" instead of null,
//   - validateModelPricingResponse takes JSON bytes,
//   - url.Values.Encode sorts query keys, so the URL assertions compare parsed
//     parameters instead of the raw query strings.
//
// The TS result carried contextPricingRules built by buildCodexContextPricingRules
// (packages/collector/src/providers/codex-context-pricing.ts, deleted with the
// collector in v0.7.0), which lives in the codex provider package here. PreparedConfig therefore carries the models those
// rules may widen the static table with (ContextPricingModels), and the assertions
// below check that list — the codex provider turns it into the same rule set.

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// diagnosticLog records the stderr lines a load or prepare emits, mirroring the
// string[] collectors the TS tests use.
type diagnosticLog struct {
	lines []string
}

func (log *diagnosticLog) write(line string) { log.lines = append(log.lines, line) }
func (log *diagnosticLog) text() string      { return strings.Join(log.lines, "\n") }

// perMillion is the TS `n / 1_000_000` conversion. A bare literal division in
// Go is untyped integer division and folds to 0, so every per-token expectation
// goes through this helper.
func perMillion(value float64) float64 { return value / 1_000_000 }

// catalogueOverrides builds the catalogue override layer and fails the test on
// a rules artifact error, so each test reads the override block directly.
func catalogueOverrides(t *testing.T, models []Model) map[string]any {
	t.Helper()
	built, err := CreateCcusagePricingOverrides(models)
	if err != nil {
		t.Fatalf("CreateCcusagePricingOverrides: %v", err)
	}
	return built.Overrides
}

// embeddedRules loads the rules artifact the selection ranks rows with.
func embeddedRules(t *testing.T) nativepricing.CatalogRules {
	t.Helper()
	rules, err := nativepricing.LoadEmbeddedCatalogRules()
	if err != nil {
		t.Fatalf("LoadEmbeddedCatalogRules: %v", err)
	}
	return rules
}

func mustTime(t *testing.T, value string) time.Time {
	t.Helper()
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		t.Fatalf("parse time %q: %v", value, err)
	}
	return parsed
}

// jsonResponse answers a catalogue request with a JSON body, the TS
// jsonResponse helper.
func jsonResponse(t *testing.T, body any, headers map[string]string) *http.Response {
	t.Helper()
	payload, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal response body: %v", err)
	}
	return rawResponse(payload, http.StatusOK, headers)
}

func rawResponse(body []byte, status int, headers map[string]string) *http.Response {
	header := http.Header{"Content-Type": {"application/json"}}
	for key, value := range headers {
		header.Set(key, value)
	}
	return &http.Response{
		StatusCode: status,
		Status:     http.StatusText(status),
		Header:     header,
		Body:       io.NopCloser(bytes.NewReader(body)),
	}
}

// modelRow is the TS `model()` fixture: the catalogue row a server returns,
// with per-field overrides layered on top.
func modelRow(modelID string, overrides map[string]any) map[string]any {
	row := map[string]any{
		"provider":                 "openai",
		"modelId":                  modelID,
		"inputCostPerMillion":      5,
		"outputCostPerMillion":     30,
		"cacheReadCostPerMillion":  nil,
		"cacheWriteCostPerMillion": nil,
		"contextWindow":            1_050_000,
		"maxInputTokens":           1_050_000,
		"pricing":                  map[string]any{},
	}
	for key, value := range overrides {
		row[key] = value
	}
	return row
}

// testModel is the same fixture as a Go Model, for the override builder that
// takes []Model directly.
func testModel(modelID string, mutate func(*Model)) Model {
	contextWindow := 1_050_000.0
	model := Model{
		Provider:             "openai",
		ModelID:              modelID,
		InputCostPerMillion:  5,
		OutputCostPerMillion: 30,
		ContextWindow:        contextWindow,
		MaxInputTokens:       &contextWindow,
		Pricing:              map[string]any{},
	}
	if mutate != nil {
		mutate(&model)
	}
	return model
}

// cataloguePage wraps rows in the response envelope.
func cataloguePage(models []map[string]any, nextCursor any) map[string]any {
	rows := make([]any, 0, len(models))
	for _, model := range models {
		rows = append(rows, model)
	}
	return map[string]any{"models": rows, "nextCursor": nextCursor}
}

func mustLoadCatalogue(t *testing.T, input LoadInput) Catalogue {
	t.Helper()
	catalogue, err := LoadCatalogue(input)
	if err != nil {
		t.Fatalf("LoadCatalogue: %v", err)
	}
	return catalogue
}

func mustPrepare(t *testing.T, input PrepareInput) PreparedConfig {
	t.Helper()
	prepared, err := Prepare(input)
	if err != nil {
		t.Fatalf("Prepare: %v", err)
	}
	return prepared
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func writeJSONFile(t *testing.T, path string, value any) {
	t.Helper()
	payload, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal %s: %v", path, err)
	}
	writeFile(t, path, string(payload))
}

func readJSONFile(t *testing.T, path string) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	var value map[string]any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		t.Fatalf("decode %s: %v", path, err)
	}
	return value
}

func pricingOverridesOf(t *testing.T, config map[string]any) map[string]any {
	t.Helper()
	defaults, ok := config["defaults"].(map[string]any)
	if !ok {
		t.Fatalf("config.defaults is %T, want an object", config["defaults"])
	}
	overrides, ok := defaults["pricingOverrides"].(map[string]any)
	if !ok {
		t.Fatalf("config.defaults.pricingOverrides is %T, want an object", defaults["pricingOverrides"])
	}
	return overrides
}

func overrideOf(t *testing.T, overrides map[string]any, modelID string) map[string]any {
	t.Helper()
	override, ok := overrides[modelID].(map[string]any)
	if !ok {
		t.Fatalf("pricingOverrides[%q] is %T, want an object", modelID, overrides[modelID])
	}
	return override
}

func testNumber(t *testing.T, value any) float64 {
	t.Helper()
	switch typed := value.(type) {
	case json.Number:
		parsed, err := typed.Float64()
		if err != nil {
			t.Fatalf("parse number %q: %v", typed, err)
		}
		return parsed
	case float64:
		return typed
	case int:
		return float64(typed)
	}
	t.Fatalf("value %v (%T) is not a number", value, value)
	return 0
}

func requireNumber(t *testing.T, record map[string]any, key string, want float64) {
	t.Helper()
	value, ok := record[key]
	if !ok {
		t.Fatalf("%s is missing from %v", key, record)
	}
	if got := testNumber(t, value); got != want {
		t.Fatalf("%s = %v, want %v", key, got, want)
	}
}

func requireContains(t *testing.T, text, substring string) {
	t.Helper()
	if !strings.Contains(text, substring) {
		t.Fatalf("%q does not contain %q", text, substring)
	}
}

func requireNotContains(t *testing.T, text, substring string) {
	t.Helper()
	if strings.Contains(text, substring) {
		t.Fatalf("%q contains %q", text, substring)
	}
}

func requireErrorContains(t *testing.T, err error, substring string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected an error containing %q, got nil", substring)
	}
	if !strings.Contains(err.Error(), substring) {
		t.Fatalf("error %q does not contain %q", err.Error(), substring)
	}
}

func catalogueModelIDs(models []Model) []string {
	ids := make([]string, 0, len(models))
	for _, model := range models {
		ids = append(ids, model.ModelID)
	}
	return ids
}

func hasCatalogueModel(models []Model, modelID string) bool {
	for _, model := range models {
		if model.ModelID == modelID {
			return true
		}
	}
	return false
}

func TestDerivesEndpointOriginAndBuildsCursorURLsWithoutRetainingEndpointPaths(t *testing.T) {
	if got := EndpointOriginFromEndpoint("https://tokenboard.example/api/v1/ingest"); got != "https://tokenboard.example" {
		t.Fatalf("EndpointOriginFromEndpoint = %q, want https://tokenboard.example", got)
	}
	// The TS helper returns null for an unusable endpoint; Go spells it "".
	if got := EndpointOriginFromEndpoint("not a URL"); got != "" {
		t.Fatalf("EndpointOriginFromEndpoint(\"not a URL\") = %q, want the unset value", got)
	}
	// TS returns `new URL(endpoint).origin`, which lowercases the host and
	// drops the scheme's default port. The origin is the pricing cache's
	// identity, and the two clients share one state directory, so an origin
	// spelled differently here would invalidate a cache the other side wrote.
	for endpoint, want := range map[string]string{
		"https://Example.COM:443/api/v1/ingest": "https://example.com",
		"http://Example.COM:80/x":               "http://example.com",
		"https://example.com:8443/x":            "https://example.com:8443",
		"https://[::1]:8443/x":                  "https://[::1]:8443",
		"https://[::1]/x":                       "https://[::1]",
		// TS punycodes a non-ASCII host (UTS #46, non-transitional); outputs pinned from Node.
		"https://\u00fcnicode.example":          "https://xn--nicode-2ya.example",
		"https://\u4f8b\u5b50.\u6d4b\u8bd5/api": "https://xn--fsqu00a.xn--0zwm56d",
		"https://B\u00fccher.EXAMPLE:443/x":     "https://xn--bcher-kva.example",
		"https://\u00c9COLE.fr:8443":            "https://xn--cole-9oa.fr:8443",
		"https://fa\u00df.de":                   "https://xn--fa-hia.de",
		"https://\uff21\uff22\uff23.example":    "https://abc.example",
		// Node's URL parser throws on a host UTS #46 rejects, so TS reports no origin.
		"https://\u200d.example": "",
	} {
		if got := EndpointOriginFromEndpoint(endpoint); got != want {
			t.Errorf("EndpointOriginFromEndpoint(%q) = %q, want %q", endpoint, got, want)
		}
	}

	pageURL, err := url.Parse(ModelPricingURL("https://tokenboard.example", "opaque cursor"))
	if err != nil {
		t.Fatalf("parse catalogue URL: %v", err)
	}
	if origin := pageURL.Scheme + "://" + pageURL.Host; origin != "https://tokenboard.example" {
		t.Fatalf("catalogue URL origin = %q", origin)
	}
	if pageURL.Path != "/api/v1/model-pricing" {
		t.Fatalf("catalogue URL path = %q, want /api/v1/model-pricing", pageURL.Path)
	}
	// TS pins the raw "?limit=1000&cursor=opaque+cursor"; Go's url.Values.Encode
	// sorts keys, so the port asserts the parsed parameters instead.
	query := pageURL.Query()
	if got := query.Get("limit"); got != "1000" {
		t.Fatalf("limit = %q, want 1000", got)
	}
	if got := query.Get("cursor"); got != "opaque cursor" {
		t.Fatalf("cursor = %q, want %q", got, "opaque cursor")
	}
}

func TestDistinguishesInvalidEndpointFromUnsetInFallbackDiagnostic(t *testing.T) {
	unsetLog := &diagnosticLog{}
	mustLoadCatalogue(t, LoadInput{
		StateDir: t.TempDir(),
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Stderr:   unsetLog.write,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return nil, errors.New("network should not be used without an endpoint")
		},
	})
	requireContains(t, unsetLog.text(), "TOKENBOARD_ENDPOINT is not configured")

	invalidLog := &diagnosticLog{}
	mustLoadCatalogue(t, LoadInput{
		Endpoint: "not-a-url",
		StateDir: t.TempDir(),
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Stderr:   invalidLog.write,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return nil, errors.New("network should not be used with an invalid endpoint")
		},
	})
	requireContains(t, invalidLog.text(), "TOKENBOARD_ENDPOINT is invalid")
	requireNotContains(t, invalidLog.text(), "is not configured")
}

func TestReadsEveryCataloguePageAndRejectsCursorLoop(t *testing.T) {
	stateDir := t.TempDir()
	var requests []*url.URL
	fetcher := func(request *http.Request) (*http.Response, error) {
		requests = append(requests, request.URL)
		if request.URL.Query().Get("cursor") == "" {
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, "page-2"), nil), nil
		}
		return jsonResponse(t, cataloguePage([]map[string]any{modelRow("grok-4.6", nil)}, nil), nil), nil
	}

	result := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example/api/v1/ingest",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  fetcher,
	})

	if result.Source != "network" {
		t.Fatalf("source = %q, want network", result.Source)
	}
	if got, want := catalogueModelIDs(result.Models), []string{"gpt-6-astra", "grok-4.6"}; !slices.Equal(got, want) {
		t.Fatalf("model ids = %v, want %v", got, want)
	}
	if len(requests) != 2 {
		t.Fatalf("requests = %d, want 2", len(requests))
	}
	// TS pins the raw URL strings; Go sorts the query keys, so the port asserts
	// the same pages through the parsed parameters.
	first := requests[0].Query()
	if requests[0].Path != "/api/v1/model-pricing" || first.Get("limit") != "1000" || first.Get("cursor") != "" {
		t.Fatalf("first request = %s, want the uncursored first page", requests[0])
	}
	second := requests[1].Query()
	if second.Get("limit") != "1000" || second.Get("cursor") != "page-2" {
		t.Fatalf("second request = %s, want cursor page-2", requests[1])
	}

	_, err := FetchCatalogue(
		"https://loop.example",
		Catalogue{},
		false,
		mustTime(t, "2026-09-10T00:00:00.000Z"),
		func(request *http.Request) (*http.Response, error) {
			modelID := "looped"
			if request.URL.Query().Get("cursor") != "" {
				modelID = "looped-2"
			}
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow(modelID, nil)}, "same"), nil), nil
		},
	)
	requireErrorContains(t, err, "cursor loop")
}

func TestUsesFreshCacheWithoutNetworkAndRefreshesExpiredCacheWithETag(t *testing.T) {
	stateDir := t.TempDir()
	var firstIfNoneMatch []string
	first := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher: func(request *http.Request) (*http.Response, error) {
			firstIfNoneMatch = append(firstIfNoneMatch, request.Header.Get("if-none-match"))
			return jsonResponse(
				t,
				cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil),
				map[string]string{"ETag": `"catalogue-v1"`},
			), nil
		},
	})
	if first.Source != "network" {
		t.Fatalf("source = %q, want network", first.Source)
	}

	freshCalls := 0
	fresh := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T12:00:00.000Z"),
		Fetcher: func(*http.Request) (*http.Response, error) {
			freshCalls++
			return nil, errors.New("network should not be used for a fresh cache")
		},
	})
	if fresh.Source != "cache" {
		t.Fatalf("source = %q, want cache", fresh.Source)
	}
	if freshCalls != 0 {
		t.Fatalf("fetcher calls = %d, want 0", freshCalls)
	}

	var expiredIfNoneMatch []string
	refreshed := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-11T00:00:01.000Z"),
		Fetcher: func(request *http.Request) (*http.Response, error) {
			expiredIfNoneMatch = append(expiredIfNoneMatch, request.Header.Get("if-none-match"))
			return rawResponse(nil, http.StatusNotModified, nil), nil
		},
	})
	if refreshed.Source != "network" {
		t.Fatalf("source = %q, want network", refreshed.Source)
	}
	if refreshed.FetchedAt != "2026-09-11T00:00:01.000Z" {
		t.Fatalf("fetchedAt = %q, want 2026-09-11T00:00:01.000Z", refreshed.FetchedAt)
	}
	if len(firstIfNoneMatch) != 1 || firstIfNoneMatch[0] != "" {
		t.Fatalf("first if-none-match = %v, want one empty header", firstIfNoneMatch)
	}
	if len(expiredIfNoneMatch) != 1 || expiredIfNoneMatch[0] != `"catalogue-v1"` {
		t.Fatalf("expired if-none-match = %v, want the cached ETag", expiredIfNoneMatch)
	}
}

func TestFallsBackFromNetworkToStaleCacheThenBundledStaticAndKeepsHookModeOffline(t *testing.T) {
	stateDir := t.TempDir()
	mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-01T00:00:00.000Z"),
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
		},
	})

	freshWithoutEndpoint := mustLoadCatalogue(t, LoadInput{
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-01T12:00:00.000Z"),
		Fetcher: func(*http.Request) (*http.Response, error) {
			return nil, errors.New("network should not be used without an endpoint")
		},
	})
	if freshWithoutEndpoint.Source != "cache" {
		t.Fatalf("source = %q, want cache", freshWithoutEndpoint.Source)
	}
	if freshWithoutEndpoint.EndpointOrigin != "https://tokenboard.example" {
		t.Fatalf("endpointOrigin = %q, want https://tokenboard.example", freshWithoutEndpoint.EndpointOrigin)
	}

	staleWithoutEndpointLog := &diagnosticLog{}
	staleWithoutEndpoint := mustLoadCatalogue(t, LoadInput{
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-03T00:00:00.000Z"),
		Stderr:   staleWithoutEndpointLog.write,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return nil, errors.New("network should not be used without an endpoint")
		},
	})
	if staleWithoutEndpoint.Source != "cache" {
		t.Fatalf("source = %q, want cache", staleWithoutEndpoint.Source)
	}
	requireContains(t, staleWithoutEndpointLog.text(), "using last successful cache")

	staleLog := &diagnosticLog{}
	stale := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-03T00:00:00.000Z"),
		Stderr:   staleLog.write,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return nil, errors.New("offline")
		},
	})
	if stale.Source != "cache" {
		t.Fatalf("source = %q, want cache", stale.Source)
	}
	if len(stale.Models) == 0 || stale.Models[0].ModelID != "gpt-6-astra" {
		t.Fatalf("models = %v, want gpt-6-astra first", catalogueModelIDs(stale.Models))
	}
	requireContains(t, staleLog.text(), "using last successful cache")

	hookRequests := 0
	hook := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		HookMode: true,
		Now:      mustTime(t, "2026-09-04T00:00:00.000Z"),
		Fetcher: func(*http.Request) (*http.Response, error) {
			hookRequests++
			return nil, errors.New("hook must not reach the network")
		},
	})
	if hook.Source != "cache" {
		t.Fatalf("source = %q, want cache", hook.Source)
	}
	if hookRequests != 0 {
		t.Fatalf("hook fetcher calls = %d, want 0", hookRequests)
	}

	staticFallback := mustLoadCatalogue(t, LoadInput{
		StateDir: t.TempDir(),
		Fetcher: func(*http.Request) (*http.Response, error) {
			return nil, errors.New("endpoint is unavailable")
		},
	})
	if staticFallback.Source != "static" {
		t.Fatalf("source = %q, want static", staticFallback.Source)
	}
	if !hasCatalogueModel(staticFallback.Models, "grok-4.5") {
		t.Fatalf("static catalogue does not contain grok-4.5")
	}

	preparedDir := t.TempDir()
	preparedStatic := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: preparedDir,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return nil, errors.New("offline")
		},
	})
	// ccusage used to be pointed at packages/collector/ccusage.json on the TS
	// side (deleted with the collector in v0.7.0). The Go client has no repo
	// checkout, so it materializes the embedded bundled config into the state
	// directory (config.go:100-124) and returns that path instead.
	bundledPath := filepath.Join(preparedDir, "ccusage.bundled.json")
	if preparedStatic.ConfigPath != bundledPath {
		t.Fatalf("configPath = %q, want %q", preparedStatic.ConfigPath, bundledPath)
	}
	materialized, err := os.ReadFile(bundledPath)
	if err != nil {
		t.Fatalf("read materialized bundled config: %v", err)
	}
	if !bytes.Equal(materialized, bundledConfig) {
		t.Fatalf("materialized bundled config differs from the embedded copy")
	}
}

func TestFallsBackToUsableCcusageConfigWhenDynamicConfigDirectoryNotWritable(t *testing.T) {
	parent := t.TempDir()
	stateFile := filepath.Join(parent, "state-file")
	writeFile(t, stateFile, "not a directory")
	explicitPath := filepath.Join(parent, "explicit.json")
	writeJSONFile(t, explicitPath, map[string]any{
		"defaults": map[string]any{"pricingOverrides": map[string]any{
			"gpt-6-astra": map[string]any{"inputCostPerToken": 7},
		}},
	})
	log := &diagnosticLog{}

	result := mustPrepare(t, PrepareInput{
		Endpoint:       "https://tokenboard.example",
		StateDir:       stateFile,
		ExplicitConfig: explicitPath,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
		},
		Stderr: log.write,
	})

	if result.ConfigPath != explicitPath {
		t.Fatalf("configPath = %q, want %q", result.ConfigPath, explicitPath)
	}
	if !result.CoveredModelIDs["gpt-6-astra"] {
		t.Fatalf("coveredModelIds does not contain gpt-6-astra")
	}
	// TS asserts no context pricing rule covers gpt-6-astra
	// (result.contextPricingRules). PreparedConfig carries the models the rules may
	// widen the static table with rather than the rules themselves, because the
	// rules live in the codex provider package and pricing cannot import it; an
	// empty list is the same statement, and the codex provider turns it into the
	// static-only rule set TS builds.
	if len(result.ContextPricingModels) != 0 {
		t.Fatalf("ContextPricingModels = %d rows, want none on the write-failure fallback", len(result.ContextPricingModels))
	}
	requireContains(t, log.text(), "dynamic ccusage config write failed")
	requireContains(t, log.text(), "using explicit config "+explicitPath)
}

func TestRejectsMalformedModelRowsPricesAndContextTiers(t *testing.T) {
	validate := func(payload map[string]any) error {
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload: %v", err)
		}
		_, err = ValidateResponse(body)
		return err
	}

	requireErrorContains(t,
		validate(cataloguePage([]map[string]any{modelRow("\x00bad", nil)}, nil)),
		"Invalid model pricing model id")
	requireErrorContains(t,
		validate(cataloguePage([]map[string]any{
			modelRow("negative", map[string]any{"inputCostPerMillion": -1}),
		}, nil)),
		"inputCostPerMillion")

	// TS passes `outputCostPerMillion: undefined`, which JSON.stringify drops.
	missingOutput := modelRow("missing-output", nil)
	delete(missingOutput, "outputCostPerMillion")
	requireErrorContains(t,
		validate(cataloguePage([]map[string]any{missingOutput}, nil)),
		"outputCostPerMillion")

	badTier := modelRow("bad-tier", map[string]any{
		"pricing": map[string]any{"tiers": []any{map[string]any{
			"tier":   map[string]any{"type": "context", "size": 272_001},
			"input":  -1,
			"output": 2,
		}}},
	})
	requireErrorContains(t,
		validate(cataloguePage([]map[string]any{badTier}, nil)),
		"context pricing input")

	requireErrorContains(t,
		validate(map[string]any{"models": []any{modelRow("bad-cursor", nil)}, "nextCursor": ""}),
		"nextCursor")

	badMultiplier := modelRow("bad-multiplier", map[string]any{
		"pricing": map[string]any{"fast_multiplier": -2},
	})
	requireErrorContains(t,
		validate(cataloguePage([]map[string]any{badMultiplier}, nil)),
		"fast_multiplier")

	body, err := json.Marshal(cataloguePage([]map[string]any{modelRow("omitted-cursor", nil)}, nil))
	if err != nil {
		t.Fatalf("marshal omitted-cursor payload: %v", err)
	}
	payload, err := ValidateResponse(body)
	if err != nil {
		t.Fatalf("ValidateResponse: %v", err)
	}
	// TS expects null; the Go payload spells an absent cursor as "".
	if payload.NextCursor != "" {
		t.Fatalf("nextCursor = %q, want the absent-cursor value", payload.NextCursor)
	}
}

func TestRejectsInvalidUTF8AndIgnoresCorruptedCacheBeforeStaticPricing(t *testing.T) {
	stateDir := t.TempDir()
	writeFile(t, filepath.Join(stateDir, CacheFileName), "{not-json")
	log := &diagnosticLog{}

	result := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Stderr:   log.write,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return rawResponse([]byte{0xff, 0xfe}, http.StatusOK, nil), nil
		},
	})

	if result.Source != "static" {
		t.Fatalf("source = %q, want static", result.Source)
	}
	requireContains(t, log.text(), "ignoring invalid cache")
	requireContains(t, log.text(), "not valid UTF-8")
}

func TestKeepsFetchedCatalogueWhenCacheCannotBeWritten(t *testing.T) {
	root := t.TempDir()
	statePath := filepath.Join(root, "state-file")
	writeFile(t, statePath, "state directory path is unavailable")
	log := &diagnosticLog{}

	result := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: statePath,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Stderr:   log.write,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
		},
	})

	if result.Source != "network" {
		t.Fatalf("source = %q, want network", result.Source)
	}
	if got, want := catalogueModelIDs(result.Models), []string{"gpt-6-astra"}; !slices.Equal(got, want) {
		t.Fatalf("model ids = %v, want %v", got, want)
	}
	requireContains(t, log.text(), "cache write failed")
}

func TestWritesCacheAtomicallyAndCreatesDynamicOverridesWithExplicitConfigPrecedence(t *testing.T) {
	stateDir := t.TempDir()
	explicitPath := filepath.Join(stateDir, "explicit.json")
	writeJSONFile(t, explicitPath, map[string]any{
		"defaults": map[string]any{"pricingOverrides": map[string]any{
			"gpt-6-astra": map[string]any{"inputCostPerToken": 99, "outputCostPerToken": 98},
		}},
	})

	result := mustPrepare(t, PrepareInput{
		Endpoint:       "https://tokenboard.example",
		StateDir:       stateDir,
		ExplicitConfig: explicitPath,
		Now:            mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{
				modelRow("gpt-6-astra", map[string]any{
					"inputCostPerMillion":      1,
					"outputCostPerMillion":     2,
					"cacheReadCostPerMillion":  0.5,
					"cacheWriteCostPerMillion": 1,
					"contextWindow":            1_050_000,
					"pricing": map[string]any{
						"tiers": []any{map[string]any{
							"tier":        map[string]any{"type": "context", "size": 272_000},
							"input":       3,
							"output":      4,
							"cache_read":  0.5,
							"cache_write": 1,
						}},
						"priority_multiplier": 3,
						"context_over_200k":   map[string]any{"input": 99, "output": 99},
					},
				}),
				modelRow("grok-4.6", map[string]any{
					"inputCostPerMillion":      2,
					"outputCostPerMillion":     6,
					"cacheReadCostPerMillion":  0.6,
					"cacheWriteCostPerMillion": 0,
					"pricing": map[string]any{"tiers": []any{map[string]any{
						"tier":       map[string]any{"type": "context", "size": 200_000},
						"input":      4,
						"output":     12,
						"cache_read": 0.6,
					}}},
				}),
				modelRow("claude-fable-5-1", map[string]any{"inputCostPerMillion": 5, "outputCostPerMillion": 25}),
			}, nil), nil), nil
		},
	})

	if want := filepath.Join(stateDir, DynamicConfigFileName); result.ConfigPath != want {
		t.Fatalf("configPath = %q, want %q", result.ConfigPath, want)
	}
	overrides := pricingOverridesOf(t, readJSONFile(t, result.ConfigPath))
	gpt := overrideOf(t, overrides, "gpt-6-astra")
	requireNumber(t, gpt, "inputCostPerToken", 99)
	requireNumber(t, gpt, "outputCostPerToken", 98)
	grok := overrideOf(t, overrides, "grok-4.6")
	requireNumber(t, grok, "inputCostPerToken", perMillion(2))
	requireNumber(t, grok, "outputCostPerToken", perMillion(6))
	requireNumber(t, grok, "inputCostPerTokenAbove200kTokens", perMillion(4))
	requireNumber(t, grok, "outputCostPerTokenAbove200kTokens", perMillion(12))
	if _, ok := gpt["inputCostPerTokenAbove200kTokens"]; ok {
		t.Fatalf("gpt-6-astra carries a 200k override")
	}
	// TS also asserts result.contextPricingRules has no rule for gpt-6-astra and a
	// grok-4.6 rule with threshold 200000. Those rules are built in the codex
	// provider, which this package cannot import; what this layer decides is that
	// the whole catalogue reaches it on a successful write, so the tier filtering
	// happens in one place rather than two.
	if len(result.ContextPricingModels) != len(result.Catalogue.Models) {
		t.Fatalf("ContextPricingModels = %d rows, want the full catalogue (%d)",
			len(result.ContextPricingModels), len(result.Catalogue.Models))
	}

	entries, err := os.ReadDir(stateDir)
	if err != nil {
		t.Fatalf("read state directory: %v", err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), CacheFileName+".tmp-") ||
			strings.HasPrefix(entry.Name(), DynamicConfigFileName+".tmp-") {
			t.Fatalf("temporary file left behind: %s", entry.Name())
		}
	}
}

func TestDoesNotRepriceContextModelWithExplicitCcusageOverride(t *testing.T) {
	stateDir := t.TempDir()
	explicitPath := filepath.Join(stateDir, "explicit.json")
	writeJSONFile(t, explicitPath, map[string]any{
		"defaults": map[string]any{"pricingOverrides": map[string]any{
			"gpt-6-astra": map[string]any{
				"inputCostPerToken":  perMillion(77.0),
				"outputCostPerToken": perMillion(88.0),
			},
		}},
	})

	result := mustPrepare(t, PrepareInput{
		Endpoint:       "https://tokenboard.example",
		StateDir:       stateDir,
		ExplicitConfig: explicitPath,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{
				modelRow("gpt-6-astra", map[string]any{
					"cacheReadCostPerMillion":  0.5,
					"cacheWriteCostPerMillion": 6,
					"pricing": map[string]any{"tiers": []any{map[string]any{
						"tier":        map[string]any{"type": "context", "size": 272_000},
						"input":       10,
						"output":      45,
						"cache_read":  1,
						"cache_write": 12,
					}}},
				}),
			}, nil), nil), nil
		},
	})

	// NOT PORTED: TS asserts result.contextPricingRules has no rule covering
	// gpt-6-astra. The Go pricing package has no rules layer, so the port asserts
	// the config-layer half of the same guarantee: the explicit per-token prices
	// survive and the dynamic row contributes no long-context keys.
	gpt := overrideOf(t, pricingOverridesOf(t, readJSONFile(t, result.ConfigPath)), "gpt-6-astra")
	requireNumber(t, gpt, "inputCostPerToken", perMillion(77))
	requireNumber(t, gpt, "outputCostPerToken", perMillion(88))
	for _, key := range longContextOverrideKeys {
		if _, ok := gpt[key]; ok {
			t.Fatalf("%s should not be set when an explicit override owns the model", key)
		}
	}
}

func TestDoesNotRepriceDatedModelAliasWithExplicitCcusageOverride(t *testing.T) {
	stateDir := t.TempDir()
	explicitPath := filepath.Join(stateDir, "explicit.json")
	writeJSONFile(t, explicitPath, map[string]any{
		"defaults": map[string]any{"pricingOverrides": map[string]any{
			"gpt-5.6-sol-20260901": map[string]any{
				"inputCostPerToken":  perMillion(77.0),
				"outputCostPerToken": perMillion(88.0),
			},
		}},
	})

	result := mustPrepare(t, PrepareInput{
		Endpoint:       "https://tokenboard.example",
		StateDir:       stateDir,
		ExplicitConfig: explicitPath,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{
				modelRow("gpt-5.6-sol-20260901", map[string]any{
					"cacheReadCostPerMillion":  0.5,
					"cacheWriteCostPerMillion": 6,
					"pricing": map[string]any{"tiers": []any{map[string]any{
						"tier":        map[string]any{"type": "context", "size": 272_000},
						"input":       10,
						"output":      45,
						"cache_read":  1,
						"cache_write": 12,
					}}},
				}),
			}, nil), nil), nil
		},
	})

	// NOT PORTED: TS asserts no context pricing rule carries the undated alias
	// 'gpt-5.6-sol'. The config-layer analogue is that the dated row keeps the
	// explicit prices and the bundled alias keeps its own, so the dated row's
	// tier never leaks onto the alias.
	overrides := pricingOverridesOf(t, readJSONFile(t, result.ConfigPath))
	dated := overrideOf(t, overrides, "gpt-5.6-sol-20260901")
	requireNumber(t, dated, "inputCostPerToken", perMillion(77))
	requireNumber(t, dated, "outputCostPerToken", perMillion(88))
	alias := overrideOf(t, overrides, "gpt-5.6-sol")
	requireNumber(t, alias, "inputCostPerToken", perMillion(4))
	requireNumber(t, alias, "outputCostPerToken", perMillion(20))
}

func TestTreatsBlankStateDirectoryAsUnset(t *testing.T) {
	stateDir := t.TempDir()
	t.Setenv("TOKENBOARD_STATE_DIR", stateDir)
	t.Setenv("TOKENBOARD_CONFIG_DIR", "")

	result := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: "   ",
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
		},
	})

	if want := filepath.Join(stateDir, DynamicConfigFileName); result.ConfigPath != want {
		t.Fatalf("configPath = %q, want %q", result.ConfigPath, want)
	}
}

func TestTrimsBlankStateAndConfigDirectoryEnvironmentValues(t *testing.T) {
	stateDir := t.TempDir()
	t.Setenv("TOKENBOARD_STATE_DIR", "   ")
	t.Setenv("TOKENBOARD_CONFIG_DIR", stateDir)

	result := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
		},
	})

	if want := filepath.Join(stateDir, DynamicConfigFileName); result.ConfigPath != want {
		t.Fatalf("configPath = %q, want %q", result.ConfigPath, want)
	}
}

func TestPricesAnIDFromItsMostTrustedProviderRow(t *testing.T) {
	shared := func(provider string, inputCostPerMillion float64) Model {
		model := testModel("provider-collision", nil)
		model.Provider = provider
		model.InputCostPerMillion = inputCostPerMillion
		model.Pricing = map[string]any{"tiers": []any{map[string]any{
			"tier":   map[string]any{"type": "context", "size": float64(200_000)},
			"input":  inputCostPerMillion,
			"output": float64(2),
		}}}
		return model
	}
	overrides := catalogueOverrides(t, []Model{
		shared("reseller", 0.5),
		shared("azure", 99),
		shared("openai", 1),
		testModel("provider-unique", func(model *Model) {
			model.Provider = "openai"
			model.InputCostPerMillion = 7
		}),
	})

	// Rows disagree; the authoring provider outranks the platform, which
	// outranks the reseller.
	requireNumber(t, overrideOf(t, overrides, "provider-collision"), "inputCostPerToken", perMillion(1))
	requireNumber(t, overrideOf(t, overrides, "provider-unique"), "inputCostPerToken", perMillion(7))

	sharedRow := func(provider string, inputCostPerMillion float64) map[string]any {
		return modelRow("provider-collision", map[string]any{
			"provider":            provider,
			"inputCostPerMillion": inputCostPerMillion,
			"pricing": map[string]any{"tiers": []any{map[string]any{
				"tier":   map[string]any{"type": "context", "size": 200_000},
				"input":  inputCostPerMillion,
				"output": 2,
			}}},
		})
	}
	result := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: t.TempDir(),
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{
				sharedRow("reseller", 0.5),
				sharedRow("azure", 99),
				sharedRow("openai", 1),
				modelRow("provider-unique", nil),
			}, nil), nil), nil
		},
	})
	if !result.CoveredModelIDs["provider-collision"] {
		t.Fatalf("coveredModelIds does not contain provider-collision")
	}
	requireNumber(t, overrideOf(t, result.MergedPricingOverrides, "provider-collision"), "inputCostPerToken", perMillion(1))
}

// Every priceable catalogue id gets an exact override key of its own, chosen
// from the provider rows that publish it, so a variant key from the same
// catalogue can never answer for the base id: ccusage's fuzzy scan matches an
// override key against an observed model name by containment, and before this
// rule an id whose rows disagreed had no key at all — one machine billed
// mimo-v2.6-flash at 3.6x its official rate this way and deepseek-v4.1-flash
// at a reseller's -uncensored variant rate.
func TestPricesTheBaseModelFromItsAuthoringRowNotTheVariantKey(t *testing.T) {
	base := func(provider string, inputCostPerMillion float64) Model {
		return testModel("mimo-v2.6-flash", func(model *Model) {
			model.Provider = provider
			model.InputCostPerMillion = inputCostPerMillion
			model.OutputCostPerMillion = 0.28
		})
	}
	variant := testModel("xiaomi/mimo-v2.6-flash-uncensored", func(model *Model) {
		model.Provider = "xiaomi"
		model.InputCostPerMillion = 0.5
		model.OutputCostPerMillion = 1.5
	})

	selected := selectCanonicalDynamicPricingModels([]Model{
		base("xiaomi", 0.14),
		base("reseller-a", 0.12),
	}, embeddedRules(t))
	if len(selected) != 1 || selected[0].Provider != "xiaomi" {
		t.Fatalf("selected = %+v, want the xiaomi row", selected)
	}

	overrides := catalogueOverrides(t, []Model{base("xiaomi", 0.14), base("reseller-a", 0.12), variant})

	requireNumber(t, overrideOf(t, overrides, "mimo-v2.6-flash"), "inputCostPerToken", perMillion(0.14))
	overrideOf(t, overrides, "xiaomi/mimo-v2.6-flash-uncensored")
}

// Without a row from an authoring provider the ranking falls back the way
// upstream's compaction does: the alphabetically first provider wins, not
// whichever row the catalogue listed first.
func TestPricesADisagreeingIDFromTheAlphabeticallyFirstResellerWhenNoTrustedRowExists(t *testing.T) {
	base := func(provider string, inputCostPerMillion float64) Model {
		return testModel("deepseek-v4.1-flash", func(model *Model) {
			model.Provider = provider
			model.InputCostPerMillion = inputCostPerMillion
			model.OutputCostPerMillion = 0.12
		})
	}
	variant := testModel("deepseek/deepseek-v4.1-flash-uncensored", func(model *Model) {
		model.Provider = "deepseek"
		model.InputCostPerMillion = 0.33
		model.OutputCostPerMillion = 1.32
	})

	overrides := catalogueOverrides(t, []Model{base("reseller-b", 0.672), base("reseller-a", 0.03), variant})

	requireNumber(t, overrideOf(t, overrides, "deepseek-v4.1-flash"), "inputCostPerToken", perMillion(0.03))
}

func TestTreatsBundledConfigAsBaselineSoDynamicPricesOverrideIt(t *testing.T) {
	stateDir := t.TempDir()
	explicitPath := filepath.Join(stateDir, "explicit.json")
	if err := os.WriteFile(explicitPath, bundledConfig, 0o600); err != nil {
		t.Fatalf("write bundled explicit config: %v", err)
	}

	result := mustPrepare(t, PrepareInput{
		Endpoint:       "https://tokenboard.example",
		StateDir:       stateDir,
		ExplicitConfig: explicitPath,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{
				modelRow("gpt-5.6-luna", map[string]any{
					"inputCostPerMillion":      11,
					"outputCostPerMillion":     33,
					"cacheReadCostPerMillion":  2,
					"cacheWriteCostPerMillion": 7,
				}),
			}, nil), nil), nil
		},
	})

	luna := overrideOf(t, pricingOverridesOf(t, readJSONFile(t, result.ConfigPath)), "gpt-5.6-luna")
	requireNumber(t, luna, "inputCostPerToken", perMillion(11))
	requireNumber(t, luna, "outputCostPerToken", perMillion(33))
	requireNumber(t, luna, "cacheReadInputTokenCost", perMillion(2))
	requireNumber(t, luna, "cacheCreationInputTokenCost", perMillion(7))
}

func TestRetainsBundledCachePricesWhenDynamicRowOmitsThem(t *testing.T) {
	stateDir := t.TempDir()
	result := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{
				modelRow("gpt-5.6-luna", map[string]any{
					"inputCostPerMillion":      11,
					"outputCostPerMillion":     33,
					"cacheReadCostPerMillion":  nil,
					"cacheWriteCostPerMillion": nil,
				}),
			}, nil), nil), nil
		},
	})

	luna := overrideOf(t, pricingOverridesOf(t, readJSONFile(t, result.ConfigPath)), "gpt-5.6-luna")
	requireNumber(t, luna, "inputCostPerToken", perMillion(11))
	requireNumber(t, luna, "outputCostPerToken", perMillion(33))
	requireNumber(t, luna, "cacheReadInputTokenCost", perMillion(0.02))
	requireNumber(t, luna, "cacheCreationInputTokenCost", perMillion(0.25))
}

func TestRemovesBundled200kFieldsWhenDynamicTierIs272k(t *testing.T) {
	stateDir := t.TempDir()
	result := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{
				modelRow("grok-4.5", map[string]any{
					"inputCostPerMillion":      7,
					"outputCostPerMillion":     21,
					"cacheReadCostPerMillion":  nil,
					"cacheWriteCostPerMillion": nil,
					"pricing": map[string]any{"tiers": []any{map[string]any{
						"tier":   map[string]any{"type": "context", "size": 272_000},
						"input":  14,
						"output": 42,
					}}},
				}),
			}, nil), nil), nil
		},
	})

	grok := overrideOf(t, pricingOverridesOf(t, readJSONFile(t, result.ConfigPath)), "grok-4.5")
	for _, key := range []string{"inputCostPerTokenAbove200kTokens", "outputCostPerTokenAbove200kTokens"} {
		if _, ok := grok[key]; ok {
			t.Fatalf("%s should be removed for a 272k tier", key)
		}
	}
}

func TestDoesNotMapChangingLaterContextTierToCcusage200kPricing(t *testing.T) {
	stateDir := t.TempDir()
	result := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return jsonResponse(t, cataloguePage([]map[string]any{
				modelRow("grok-4.5", map[string]any{
					"inputCostPerMillion":      2,
					"outputCostPerMillion":     6,
					"cacheReadCostPerMillion":  0.3,
					"cacheWriteCostPerMillion": nil,
					"pricing": map[string]any{"tiers": []any{
						map[string]any{
							"tier":       map[string]any{"type": "context", "size": 200_000},
							"input":      4,
							"output":     12,
							"cache_read": 0.6,
						},
						map[string]any{
							"tier":       map[string]any{"type": "context", "size": 1_000_000},
							"input":      8,
							"output":     24,
							"cache_read": 1.2,
						},
					}},
				}),
			}, nil), nil), nil
		},
	})

	grok := overrideOf(t, pricingOverridesOf(t, readJSONFile(t, result.ConfigPath)), "grok-4.5")
	requireNumber(t, grok, "inputCostPerToken", perMillion(2))
	requireNumber(t, grok, "outputCostPerToken", perMillion(6))
	_, hasInput := grok["inputCostPerTokenAbove200kTokens"]
	_, hasOutput := grok["outputCostPerTokenAbove200kTokens"]
	if hasInput && hasOutput {
		t.Fatalf("changing later tiers were mapped to 200k pricing: %v", grok)
	}
}

func TestPreservesBundledLongContextFieldsWhenStaticFallbackWritesMergedConfig(t *testing.T) {
	stateDir := t.TempDir()
	explicitPath := filepath.Join(stateDir, "explicit.json")
	writeJSONFile(t, explicitPath, map[string]any{
		"defaults": map[string]any{"pricingOverrides": map[string]any{}},
	})

	result := mustPrepare(t, PrepareInput{
		Endpoint:       "https://tokenboard.example",
		StateDir:       stateDir,
		ExplicitConfig: explicitPath,
		Fetcher: func(*http.Request) (*http.Response, error) {
			return nil, errors.New("offline")
		},
	})

	grok := overrideOf(t, pricingOverridesOf(t, readJSONFile(t, result.ConfigPath)), "grok-4.5")
	requireNumber(t, grok, "inputCostPerTokenAbove200kTokens", perMillion(4))
	requireNumber(t, grok, "outputCostPerTokenAbove200kTokens", perMillion(12))
	requireNumber(t, grok, "cacheReadInputTokenCostAbove200kTokens", perMillion(0.6))
}

// The non-representable verdict is a property of the row that prices the id, not
// of every row that shares its spelling. Scanning all rows lets a losing reseller
// variant with a 272k tier strip the bundled layer's long-context keys for an
// owner row that publishes a representable 200k tier — the model then loses
// prices the catalogue never asked it to lose.
func TestNonRepresentableContextPricingFollowsTheSelectedRow(t *testing.T) {
	rules := embeddedRules(t)
	overrides := map[string]any{"grok-4.5": map[string]any{"inputCostPerToken": 2e-6}}
	ownerRow := func(tierSize float64) Model {
		return Model{
			Provider:             "xai",
			ModelID:              "grok-4.5",
			InputCostPerMillion:  2,
			OutputCostPerMillion: 6,
			Pricing: map[string]any{"tiers": []any{map[string]any{
				"tier":   map[string]any{"type": "context", "size": tierSize},
				"input":  4,
				"output": 12,
			}}},
		}
	}
	resellerRow := func(tierSize float64) Model {
		return Model{
			Provider:             "openrouter",
			ModelID:              "grok-4.5",
			InputCostPerMillion:  3,
			OutputCostPerMillion: 9,
			Pricing: map[string]any{"tiers": []any{map[string]any{
				"tier":   map[string]any{"type": "context", "size": tierSize},
				"input":  6,
				"output": 18,
			}}},
		}
	}

	// The owner row outranks the reseller row, and its 200k tier is
	// representable, so the bundled long-context keys must survive. The
	// winning row comes first in both cases: a selection that took the last
	// row instead of the ranked one would pick the reseller row here and
	// mark the id.
	if got := nonRepresentableContextPricingModelIDs(
		[]Model{ownerRow(200_000), resellerRow(272_000)}, overrides, rules); got["grok-4.5"] {
		t.Fatalf("a losing reseller row marked the id non-representable: %v", got)
	}

	// The same pair, inverted: the winning row is the one that cannot be
	// represented, so the id is marked.
	if got := nonRepresentableContextPricingModelIDs(
		[]Model{ownerRow(272_000), resellerRow(200_000)}, overrides, rules); !got["grok-4.5"] {
		t.Fatalf("the selected owner row was not marked non-representable: %v", got)
	}
}

// The agreement check compares only positive-priced rows, so the representative
// must come from that same group. When an official vendor row is a $0
// placeholder and a reseller row carries the real price, picking the
// representative from all rows silently prices the model as free — the exact
// failure mode the zero-row isolation exists to prevent. The TypeScript side
// fixed this in d15b5fa; this is the Go port of that fix, pinned by the same
// shape of test.
func TestZeroPricedOfficialRowDoesNotRepresentAPricedGroup(t *testing.T) {
	models := []Model{
		testModel("step-5-preview", func(model *Model) {
			model.Provider = "nvidia"
			model.InputCostPerMillion = 0
			model.OutputCostPerMillion = 0
		}),
		testModel("step-5-preview", func(model *Model) {
			model.Provider = "reseller"
			model.InputCostPerMillion = 1
			model.OutputCostPerMillion = 2.7
		}),
	}

	selected := selectCanonicalDynamicPricingModels(models, embeddedRules(t))
	if len(selected) != 1 {
		t.Fatalf("selectCanonicalDynamicPricingModels returned %d rows, want 1", len(selected))
	}
	if selected[0].Provider != "reseller" {
		t.Fatalf("selected provider = %q, want %q", selected[0].Provider, "reseller")
	}
	overrides := catalogueOverrides(t, models)
	requireNumber(t, overrideOf(t, overrides, "step-5-preview"), "inputCostPerToken", perMillion(1))
}

// The official vendor row still wins when it carries the real price: the fix
// only drops $0 placeholders from the pick, it does not stop preferring the
// vendor.
func TestOfficialVendorRowStillRepresentsAnAgreeingGroup(t *testing.T) {
	models := []Model{
		testModel("gpt", func(model *Model) {
			model.Provider = "reseller"
			model.InputCostPerMillion = 2
			model.OutputCostPerMillion = 8
		}),
		testModel("gpt", func(model *Model) {
			model.Provider = "openai"
			model.InputCostPerMillion = 2
			model.OutputCostPerMillion = 8
		}),
	}
	selected := selectCanonicalDynamicPricingModels(models, embeddedRules(t))
	if len(selected) != 1 || selected[0].Provider != "openai" {
		t.Fatalf("selected = %+v, want the openai row", selected)
	}
}

// ccusage matches an override key case-sensitively, and the catalogue publishes
// several spellings of the same id. Every published spelling has to carry the
// collapsed price, or machines whose logs use the other spelling stay unpriced.
func TestEmitsOverrideUnderEveryCatalogueSpellingOfAModelID(t *testing.T) {
	models := []Model{
		testModel("glm-5.3-flash", func(model *Model) {
			model.Provider = "zai"
			model.InputCostPerMillion = 0.15
			model.OutputCostPerMillion = 0.5
		}),
		testModel("GLM-5.3-Flash", func(model *Model) {
			model.Provider = "amd"
			model.InputCostPerMillion = 0
			model.OutputCostPerMillion = 0
		}),
	}

	overrides := catalogueOverrides(t, models)
	lower := overrideOf(t, overrides, "glm-5.3-flash")
	requireNumber(t, lower, "inputCostPerToken", perMillion(0.15))
	if got := overrides["GLM-5.3-Flash"]; !reflect.DeepEqual(got, lower) {
		t.Fatalf("GLM-5.3-Flash override = %v, want %v", got, lower)
	}
}

// The alias set is the catalogue's own spellings, never a generated variant.
func TestDoesNotInventACatalogueSpelling(t *testing.T) {
	overrides := catalogueOverrides(t, []Model{
		testModel("gpt-6", func(model *Model) {
			model.Provider = "openai"
			model.InputCostPerMillion = 1
			model.OutputCostPerMillion = 2
		}),
	})

	if _, ok := overrides["gpt-6"]; !ok {
		t.Fatalf("gpt-6 has no override: %v", overrides)
	}
	if _, ok := overrides["GPT-6"]; ok {
		t.Fatalf("GPT-6 override was invented: %v", overrides)
	}
}

// A canonical base id is emitted under the winning row's spelling; the other
// published spellings of the same catalogue id have to follow it.
func TestAliasesACanonicalBaseIDToTheOtherCatalogueSpellings(t *testing.T) {
	models := []Model{
		testModel("mimo-v2.6-flash", func(model *Model) {
			model.Provider = "xiaomi"
			model.InputCostPerMillion = 0.14
			model.OutputCostPerMillion = 0.28
		}),
		testModel("mimo-v2.6-flash", func(model *Model) {
			model.Provider = "reseller-a"
			model.InputCostPerMillion = 0.12
			model.OutputCostPerMillion = 0.25
		}),
		testModel("MiMo-V2.6-Flash", func(model *Model) {
			model.Provider = "reseller-b"
			model.InputCostPerMillion = 0.2
			model.OutputCostPerMillion = 0.4
		}),
		testModel("xiaomi/mimo-v2.6-flash-uncensored", func(model *Model) {
			model.Provider = "xiaomi"
			model.InputCostPerMillion = 0.5
			model.OutputCostPerMillion = 1.5
		}),
	}

	overrides := catalogueOverrides(t, models)
	base := overrideOf(t, overrides, "mimo-v2.6-flash")
	requireNumber(t, base, "inputCostPerToken", perMillion(0.14))
	if got := overrides["MiMo-V2.6-Flash"]; !reflect.DeepEqual(got, base) {
		t.Fatalf("MiMo-V2.6-Flash override = %v, want %v", got, base)
	}
}

// Two authoring vendors price one id differently (international and domestic
// endpoints). The ranking must not let arrival order decide the price: that
// order comes from the server's ORDER BY, and a change there would silently
// move what every collector bills.
// Each rung of the upstream comparator (compact.ts
// compareModelsDevPricingCandidates) is pinned by its own pair of rows that
// agree on every earlier rung, with the rung-favoured row second in provider
// order so the alphabetical tie-break would pick the other one: drop or reorder
// any rung and one of these pairs flips.
func TestCanonicalRowComparatorRanksEachRungInOrder(t *testing.T) {
	rules := nativepricing.NewCatalogRules([]string{"openai"}, []string{"azure"}, nil)
	row := func(provider string, mutate func(*Model)) Model {
		model := Model{
			Provider:             provider,
			ModelID:              "rung-model-1",
			InputCostPerMillion:  1,
			OutputCostPerMillion: 2,
		}
		if mutate != nil {
			mutate(&model)
		}
		return model
	}
	withTier := func(model *Model) {
		model.Pricing = map[string]any{"tiers": []any{map[string]any{
			"tier":   map[string]any{"type": "context", "size": 200_000},
			"input":  5,
			"output": 6,
		}}}
	}
	withCacheRead := func(rate float64) func(*Model) {
		return func(model *Model) {
			value := rate
			model.CacheReadCostPerMillion = &value
		}
	}
	withCacheWrite := func(rate float64) func(*Model) {
		return func(model *Model) {
			value := rate
			model.CacheWriteCostPerMillion = &value
		}
	}

	cases := []struct {
		name    string
		rows    []Model
		known   string
		knownID string
	}{
		{
			name: "long-context tier beats cache read and provider order",
			rows: []Model{
				row("aaa-reseller", withCacheRead(0.1)),
				row("zzz-reseller", withTier),
			},
			known: "zzz-reseller",
		},
		{
			name: "explicit cache read beats absence",
			rows: []Model{
				row("aaa-reseller", nil),
				row("zzz-reseller", withCacheRead(0.1)),
			},
			known: "zzz-reseller",
		},
		{
			name: "explicit cache write breaks a cache-read tie",
			rows: []Model{
				row("aaa-reseller", withCacheRead(0.1)),
				row("zzz-reseller", func(model *Model) {
					withCacheRead(0.2)(model)
					withCacheWrite(0.3)(model)
				}),
			},
			known: "zzz-reseller",
		},
		{
			name: "cache read is asked before cache write",
			rows: []Model{
				row("aaa-reseller", withCacheWrite(0.3)),
				row("zzz-reseller", withCacheRead(0.1)),
			},
			known: "zzz-reseller",
		},
		{
			name: "context window beats provider order",
			rows: []Model{
				row("aaa-reseller", func(model *Model) { model.ContextWindow = 0 }),
				row("zzz-reseller", func(model *Model) { model.ContextWindow = 128_000 }),
			},
			known: "zzz-reseller",
		},
		{
			name: "provider order settles a tie",
			rows: []Model{
				row("zzz-reseller", nil),
				row("aaa-reseller", nil),
			},
			known: "aaa-reseller",
		},
		{
			name: "platform trust beats a reseller with every bonus",
			rows: []Model{
				row("aaa-reseller", func(model *Model) {
					withTier(model)
					withCacheRead(0.1)(model)
					withCacheWrite(0.2)(model)
					model.ContextWindow = 128_000
				}),
				row("azure", nil),
			},
			known: "azure",
		},
		{
			name: "owner trust beats a platform with a tier",
			rows: []Model{
				row("azure", withTier),
				row("openai", nil),
			},
			known: "openai",
		},
		{
			name: "model id settles a provider tie",
			rows: []Model{
				{Provider: "reseller", ModelID: "rung.5-model", InputCostPerMillion: 1, OutputCostPerMillion: 2},
				{Provider: "reseller", ModelID: "rung-5-model", InputCostPerMillion: 1, OutputCostPerMillion: 2},
			},
			known:   "reseller",
			knownID: "rung-5-model",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			winner, ok := pickCanonicalDynamicPricingRow(tc.rows, rules)
			if !ok {
				t.Fatalf("no row selected")
			}
			if winner.Provider != tc.known {
				t.Fatalf("winner = %q, want %q", winner.Provider, tc.known)
			}
			if tc.knownID != "" && winner.ModelID != tc.knownID {
				t.Fatalf("winner model id = %q, want %q", winner.ModelID, tc.knownID)
			}
		})
	}
}

func TestCanonicalSelectionPicksTheAlphabeticallyFirstTrustedProvider(t *testing.T) {
	models := []Model{
		testModel("glm-9-flash", func(model *Model) {
			model.Provider = "zhipuai"
			model.InputCostPerMillion = 0.12
			model.OutputCostPerMillion = 0.42
		}),
		testModel("glm-9-flash", func(model *Model) {
			model.Provider = "zai"
			model.InputCostPerMillion = 0.15
			model.OutputCostPerMillion = 0.5
		}),
		testModel("vendor/glm-9-flash-uncensored", func(model *Model) {
			model.Provider = "vendor"
			model.InputCostPerMillion = 5
			model.OutputCostPerMillion = 10
		}),
	}

	overrides := catalogueOverrides(t, models)
	requireNumber(t, overrideOf(t, overrides, "glm-9-flash"), "inputCostPerToken", perMillion(0.15))
}

// The pick must not depend on arrival order: reversing the input rows has to
// yield the same overrides, or a server-side ORDER BY change would move prices.
func TestCanonicalPickIsIndependentOfRowOrder(t *testing.T) {
	rows := []Model{
		testModel("glm-9-flash", func(model *Model) {
			model.Provider = "zhipuai"
			model.InputCostPerMillion = 0.12
			model.OutputCostPerMillion = 0.42
		}),
		testModel("glm-9-flash", func(model *Model) {
			model.Provider = "zai"
			model.InputCostPerMillion = 0.15
			model.OutputCostPerMillion = 0.5
		}),
		testModel("vendor/glm-9-flash-uncensored", func(model *Model) {
			model.Provider = "vendor"
			model.InputCostPerMillion = 5
			model.OutputCostPerMillion = 10
		}),
	}
	reversed := []Model{rows[2], rows[1], rows[0]}

	builtForward, err := CreateCcusagePricingOverrides(rows)
	if err != nil {
		t.Fatalf("CreateCcusagePricingOverrides(rows): %v", err)
	}
	builtBackward, err := CreateCcusagePricingOverrides(reversed)
	if err != nil {
		t.Fatalf("CreateCcusagePricingOverrides(reversed): %v", err)
	}
	if !reflect.DeepEqual(builtForward, builtBackward) {
		t.Fatalf("override set depends on row order: %v vs %v",
			builtForward.Overrides["glm-9-flash"], builtBackward.Overrides["glm-9-flash"])
	}
}

// Rows that agree on price can still disagree on context window, and the
// winning row carries its own into maxInputTokens. The pick must not depend
// on arrival order, which comes from the catalogue's ORDER BY.
func TestCanonicalRepresentativeIsIndependentOfRowOrder(t *testing.T) {
	rows := []Model{
		testModel("gpt-9-chat", func(model *Model) {
			model.Provider = "zeta"
			model.ContextWindow = 128_000
			model.MaxInputTokens = nil
		}),
		testModel("gpt-9-chat", func(model *Model) {
			model.Provider = "alpha"
			model.ContextWindow = 400_000
			model.MaxInputTokens = nil
		}),
	}

	forward := catalogueOverrides(t, rows)
	backward := catalogueOverrides(t, []Model{rows[1], rows[0]})
	if !reflect.DeepEqual(forward, backward) {
		t.Fatalf("override depends on row order: forward=%v backward=%v", forward["gpt-9-chat"], backward["gpt-9-chat"])
	}
	requireNumber(t, overrideOf(t, forward, "gpt-9-chat"), "maxInputTokens", 400_000)
}

// An id the catalogue only ever prices at $0 is free, and the override layer
// still gives it an exact key of its own at $0. Dropping it — which is what
// skipping unpriceable rows alone would do — leaves the id without a key, so a
// priced variant key from the same catalogue fuzzy-matches its name and bills a
// free model. The rows are still never a candidate for an id that has a priced
// row: see TestZeroPricedOfficialRowDoesNotRepresentAPricedGroup.
func TestEmitsAZeroOverrideForAModelTheCatalogueOnlyPricesAtZero(t *testing.T) {
	zeroRow := func(provider string) Model {
		return testModel("free-model", func(model *Model) {
			model.Provider = provider
			model.InputCostPerMillion = 0
			model.OutputCostPerMillion = 0
		})
	}
	variant := testModel("vendor/free-model-pro", func(model *Model) {
		model.Provider = "vendor"
		model.InputCostPerMillion = 9
		model.OutputCostPerMillion = 19
	})

	built, err := CreateCcusagePricingOverrides([]Model{zeroRow("local"), zeroRow("local-2"), variant})
	if err != nil {
		t.Fatalf("CreateCcusagePricingOverrides: %v", err)
	}
	free := overrideOf(t, built.Overrides, "free-model")
	requireNumber(t, free, "inputCostPerToken", 0)
	requireNumber(t, free, "outputCostPerToken", 0)
	if !built.ExactOnlyModelIDs["free-model"] {
		t.Fatalf("free-model exact-only = %v, want true", built.ExactOnlyModelIDs["free-model"])
	}
}

// TestPrepareExposesTheMergedOverrideBlock pins the difference between the two
// override views Prepare returns:
//
//   - Overrides is the bundled or catalogue layer only, which is what the
//     Codex context-pricing rules widen from;
//   - MergedPricingOverrides is exactly the defaults.pricingOverrides block the
//     merged ccusage config carries, explicit config included, which is what an
//     in-process pricer must use. Reading Overrides there would silently drop
//     the user's own rates the moment the native path replaces the subprocess.
func TestPrepareExposesTheMergedOverrideBlock(t *testing.T) {
	explicit := map[string]any{
		"defaults": map[string]any{"pricingOverrides": map[string]any{
			"claude-merged-only": map[string]any{"inputCostPerToken": 0.001},
		}},
	}

	t.Run("static without an explicit config", func(t *testing.T) {
		prepared := mustPrepare(t, PrepareInput{StateDir: t.TempDir()})
		if len(prepared.MergedPricingOverrides) == 0 {
			t.Fatal("MergedPricingOverrides is empty for the bundled static config")
		}
		if !reflect.DeepEqual(prepared.MergedPricingOverrides, prepared.Overrides) {
			t.Fatalf("MergedPricingOverrides and Overrides differ without an explicit config")
		}
		if len(prepared.CatalogueExactOnlyModelIDs) != 0 {
			t.Fatalf("CatalogueExactOnlyModelIDs carries catalogue ids on the static fallback: %v", prepared.CatalogueExactOnlyModelIDs)
		}
	})

	t.Run("static with an explicit config", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "explicit.json")
		writeJSONFile(t, path, explicit)
		prepared := mustPrepare(t, PrepareInput{StateDir: t.TempDir(), ExplicitConfig: path})

		entry, ok := prepared.MergedPricingOverrides["claude-merged-only"].(map[string]any)
		if !ok {
			t.Fatalf("MergedPricingOverrides has no claude-merged-only: %v", prepared.MergedPricingOverrides)
		}
		// The config loader keeps JSON numbers as json.Number (UseNumber), so
		// compare through the textual value.
		if rate := fmt.Sprint(entry["inputCostPerToken"]); rate != "0.001" {
			t.Fatalf("explicit inputCostPerToken = %v, want 0.001", entry["inputCostPerToken"])
		}
		if _, present := prepared.Overrides["claude-merged-only"]; present {
			t.Fatal("Overrides must keep its bundled-only meaning; the explicit rate belongs to MergedPricingOverrides")
		}
		// The bundled layer is still there: the merged view is a superset, not a
		// replacement.
		if _, present := prepared.MergedPricingOverrides["claude-sonnet-4-5"]; !present {
			t.Fatal("MergedPricingOverrides dropped the bundled overrides")
		}
	})

	t.Run("dynamic with an explicit config", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "explicit.json")
		writeJSONFile(t, path, explicit)
		prepared := mustPrepare(t, PrepareInput{
			Endpoint:       "https://tokenboard.example",
			StateDir:       t.TempDir(),
			ExplicitConfig: path,
			Fetcher: func(*http.Request) (*http.Response, error) {
				return jsonResponse(t, cataloguePage([]map[string]any{
					modelRow("gpt-6-astra", nil),
					modelRow("router-auto", nil),
				}, nil), nil), nil
			},
		})
		if _, present := prepared.MergedPricingOverrides["gpt-6-astra"]; !present {
			t.Fatal("MergedPricingOverrides dropped the catalogue override")
		}
		if _, present := prepared.MergedPricingOverrides["claude-merged-only"]; !present {
			t.Fatal("MergedPricingOverrides dropped the explicit override")
		}
		if _, present := prepared.Overrides["claude-merged-only"]; present {
			t.Fatal("Overrides must not grow the explicit entries")
		}
		// router-auto has no version digit, so the catalogue marks it exact-only.
		// The set names keys of the merged layer and nothing else: a consumer
		// pairing it with MergedPricingOverrides must find every id there.
		if !prepared.CatalogueExactOnlyModelIDs["router-auto"] {
			t.Fatalf("CatalogueExactOnlyModelIDs = %v, want router-auto", prepared.CatalogueExactOnlyModelIDs)
		}
		for modelID := range prepared.CatalogueExactOnlyModelIDs {
			if _, present := prepared.MergedPricingOverrides[modelID]; !present {
				t.Fatalf("CatalogueExactOnlyModelIDs names %q, which is not in MergedPricingOverrides", modelID)
			}
		}
	})

	t.Run("write-failure fallback", func(t *testing.T) {
		parent := t.TempDir()
		stateFile := filepath.Join(parent, "state-file")
		writeFile(t, stateFile, "not a directory")
		path := filepath.Join(parent, "explicit.json")
		writeJSONFile(t, path, explicit)

		prepared := mustPrepare(t, PrepareInput{
			Endpoint:       "https://tokenboard.example",
			StateDir:       stateFile,
			ExplicitConfig: path,
			Fetcher: func(*http.Request) (*http.Response, error) {
				return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
			},
			Stderr: func(string) {},
		})
		if _, present := prepared.MergedPricingOverrides["claude-merged-only"]; !present {
			t.Fatal("the write-failure fallback must still expose the explicit overrides in MergedPricingOverrides")
		}
		// The catalogue layer never reached disk, so ccusage reads the explicit
		// file alone. The exact-only set belongs to the catalogue keys, and an
		// in-process pricer must not gate names the catalogue does not price
		// here - so the set stays empty on this path.
		if len(prepared.CatalogueExactOnlyModelIDs) != 0 {
			t.Fatalf("CatalogueExactOnlyModelIDs carries catalogue ids on the write-failure fallback: %v", prepared.CatalogueExactOnlyModelIDs)
		}
	})
}

// TestPrepareFallbackExposesOnlyTheOverridesCcusageReads pins M1: on the two
// write-failure fallbacks the merged ccusage config never reaches disk, so
// ccusage is pointed at the explicit file (or at nothing) and reads ONLY that
// file's pricingOverrides. MergedPricingOverrides must therefore collapse to
// the explicit layer there: keeping the bundled/dynamic rows would make an
// in-process pricer bill from a layer ccusage never loaded.
func TestPrepareFallbackExposesOnlyTheOverridesCcusageReads(t *testing.T) {
	explicit := map[string]any{
		"defaults": map[string]any{"pricingOverrides": map[string]any{
			"claude-fallback-only": map[string]any{"inputCostPerToken": 0.002},
		}},
	}

	t.Run("dynamic write failure with an explicit config", func(t *testing.T) {
		parent := t.TempDir()
		stateFile := filepath.Join(parent, "state-file")
		writeFile(t, stateFile, "not a directory")
		path := filepath.Join(parent, "explicit.json")
		writeJSONFile(t, path, explicit)

		prepared := mustPrepare(t, PrepareInput{
			Endpoint:       "https://tokenboard.example",
			StateDir:       stateFile,
			ExplicitConfig: path,
			Fetcher: func(*http.Request) (*http.Response, error) {
				return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
			},
			Stderr: func(string) {},
		})
		if prepared.ConfigPath != path {
			t.Fatalf("configPath = %q, want the explicit file %q", prepared.ConfigPath, path)
		}
		if len(prepared.MergedPricingOverrides) != 1 {
			t.Fatalf("MergedPricingOverrides = %d rows, want only the explicit layer",
				len(prepared.MergedPricingOverrides))
		}
		if _, present := prepared.MergedPricingOverrides["claude-fallback-only"]; !present {
			t.Fatalf("MergedPricingOverrides = %v, want claude-fallback-only", prepared.MergedPricingOverrides)
		}
		// These two would only be visible through a merged file ccusage never got.
		for _, dropped := range []string{"claude-sonnet-4-5", "gpt-6-astra"} {
			if _, present := prepared.MergedPricingOverrides[dropped]; present {
				t.Fatalf("MergedPricingOverrides carries %q, which ccusage cannot read on this fallback", dropped)
			}
		}
	})

	t.Run("bundled write failure without an explicit config", func(t *testing.T) {
		parent := t.TempDir()
		stateFile := filepath.Join(parent, "state-file")
		writeFile(t, stateFile, "not a directory")

		prepared := mustPrepare(t, PrepareInput{
			StateDir: stateFile,
			Stderr:   func(string) {},
		})
		if prepared.ConfigPath != "" {
			t.Fatalf("configPath = %q, want none", prepared.ConfigPath)
		}
		if len(prepared.MergedPricingOverrides) != 0 {
			t.Fatalf("MergedPricingOverrides = %d rows, want none: ccusage reads no config here",
				len(prepared.MergedPricingOverrides))
		}
	})
}
