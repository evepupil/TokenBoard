package ccusagetool

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/pricing"
)

// The catalogue layer stamps the keys it publishes as exact-only when the
// catalogue says the id has no version and no tier suffix ("auto"). Such a key
// may answer its own id and nothing else: ccusage's fuzzy scan matches an
// override key by containment, so an ungated "auto" key answers
// "group/auto-dfmodel" and bills one model at another's rate.
//
// Every tool source shares this runner's pricing, so the stamp has to ride
// into the corpus here or the fix misses all twelve tool sources.
func TestToolPricingAppliesTheCatalogueExactOnlySet(t *testing.T) {
	runner := newNativeToolRunner(preparedWithStubCatalogue(t), "", nil, nil)

	resolved, err := runner.pricingFor(nativeToolCall{command: "amp", report: "daily"})
	if err != nil {
		t.Fatalf("pricingFor: %v", err)
	}
	if _, ok := resolved.corpus.Find("group/auto-dfmodel"); ok {
		t.Fatal("the exact-only auto key answered a fuzzy lookup")
	}
	priced, ok := resolved.corpus.Find("auto")
	if !ok {
		t.Fatal("the exact-only auto key must still answer its exact id")
	}
	if priced.Input <= 0 {
		t.Fatalf("auto input rate = %v, want the catalogue rate", priced.Input)
	}
}

// preparedWithStubCatalogue prepares pricing from a stubbed catalogue page so a
// provider test can drive the override layer without a server.
func preparedWithStubCatalogue(t *testing.T) pricing.PreparedConfig {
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
	prepared, err := pricing.Prepare(pricing.PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: t.TempDir(),
		Stderr:   func(string) {},
		Fetcher: func(*http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": {"application/json"}},
				Body:       io.NopCloser(bytes.NewReader(body)),
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("prepare pricing: %v", err)
	}
	return prepared
}
