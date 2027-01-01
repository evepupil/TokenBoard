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
