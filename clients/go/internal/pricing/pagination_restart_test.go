package pricing

import (
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
)

// A server-side catalogue generation change (the daily models.dev sync) expires
// every live cursor mid-pagination: the endpoint answers a later page with 400
// BAD_REQUEST ("cursor has expired; restart pagination") or 503. FetchCatalogue
// must restart the whole pass once from page 0, without the cached ETag, and
// only record the backoff marker if that restart also fails. Without the restart
// the entire run's other prepares fall back to the stale cache for ~24h.

func expiredCursorResponse() *http.Response {
	return rawResponse(
		[]byte(`{"error":{"code":"BAD_REQUEST","message":"Model pricing cursor has expired; restart pagination"}}`),
		http.StatusBadRequest,
		nil,
	)
}

func unavailableResponse() *http.Response {
	return rawResponse([]byte(`{"error":{"code":"INTERNAL_SERVER_ERROR","message":"upstream unavailable"}}`),
		http.StatusServiceUnavailable, nil)
}

func writeStaleCacheWithETag(t *testing.T, stateDir string) {
	t.Helper()
	writeJSONFile(t, filepath.Join(stateDir, CacheFileName), map[string]any{
		"schemaVersion":  CacheSchemaVersion,
		"endpointOrigin": "https://tokenboard.example",
		"fetchedAt":      "2026-09-01T00:00:00.000Z",
		"etag":           "etag-1",
		"models":         []any{modelRow("old-model", nil)},
	})
}

func markerPresent(stateDir string) bool {
	_, err := os.Stat(filepath.Join(stateDir, RefreshMarkerFileName))
	return err == nil
}

func TestRestartsPaginationOnceWhenALaterPageExpires(t *testing.T) {
	stateDir := t.TempDir()
	writeStaleCacheWithETag(t, stateDir)

	type call struct {
		cursor      string
		ifNoneMatch string
	}
	var calls []call
	fetcher := func(request *http.Request) (*http.Response, error) {
		cursor := request.URL.Query().Get("cursor")
		calls = append(calls, call{cursor: cursor, ifNoneMatch: request.Header.Get("if-none-match")})
		switch len(calls) {
		case 1:
			// First pass, page 0: serves the cached ETag, returns page one.
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("page1-a", nil)}, "c1"),
				map[string]string{"ETag": "etag-2"}), nil
		case 2:
			// First pass, page 1: server generation changed under the cursor.
			return expiredCursorResponse(), nil
		case 3:
			// Restart pass, page 0: must NOT send If-None-Match.
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("fresh-a", nil)}, "c2"),
				map[string]string{"ETag": "etag-3"}), nil
		case 4:
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("fresh-b", nil)}, nil), nil), nil
		}
		t.Fatalf("unexpected extra request: cursor=%q", cursor)
		return nil, nil
	}

	result := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  fetcher,
	})

	if result.Source != "network" {
		t.Fatalf("source = %q, want network (the restart must fully succeed)", result.Source)
	}
	if got, want := catalogueModelIDs(result.Models), []string{"fresh-a", "fresh-b"}; !slices.Equal(got, want) {
		t.Fatalf("model ids = %v, want %v", got, want)
	}
	if len(calls) != 4 {
		t.Fatalf("calls = %d, want 4 (two pages, then a two-page restart)", len(calls))
	}
	if calls[0].ifNoneMatch != "etag-1" {
		t.Fatalf("first pass page 0 if-none-match = %q, want the cached etag-1", calls[0].ifNoneMatch)
	}
	if calls[2].ifNoneMatch != "" {
		t.Fatalf("restart pass page 0 if-none-match = %q, want none", calls[2].ifNoneMatch)
	}
	if markerPresent(stateDir) {
		t.Fatalf("a successful restart must not write the refresh-failure marker")
	}
}

func TestRecordsMarkerWhenTheRestartAlsoFails(t *testing.T) {
	stateDir := t.TempDir()
	writeStaleCacheWithETag(t, stateDir)

	calls := 0
	fetcher := func(request *http.Request) (*http.Response, error) {
		calls++
		switch calls {
		case 1:
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("page1-a", nil)}, "c1"), nil), nil
		case 2:
			return unavailableResponse(), nil
		case 3:
			// Restart pass page 0 fails too: no more retries.
			return expiredCursorResponse(), nil
		}
		t.Fatalf("restart must be attempted exactly once, got a %dth request", calls)
		return nil, nil
	}

	result := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  fetcher,
	})

	if result.Source != "cache" {
		t.Fatalf("source = %q, want cache fallback", result.Source)
	}
	if calls != 3 {
		t.Fatalf("calls = %d, want 3", calls)
	}
	if !markerPresent(stateDir) {
		t.Fatalf("the second consecutive failure must record the backoff marker")
	}
}

func TestPageZeroFailureDoesNotTriggerARestart(t *testing.T) {
	calls := 0
	fetcher := func(*http.Request) (*http.Response, error) {
		calls++
		return expiredCursorResponse(), nil
	}
	_, err := FetchCatalogue(
		"https://tokenboard.example",
		Catalogue{},
		false,
		mustTime(t, "2026-09-10T00:00:00.000Z"),
		fetcher,
	)
	requireErrorContains(t, err, "HTTP 400")
	if calls != 1 {
		t.Fatalf("calls = %d, want 1: a page-0 failure is terminal, not a restart", calls)
	}
}

// The 100-page ceiling returns an error and does not restart (it is not a
// server-generation signal). Loaded through LoadCatalogue this surfaces in the
// failure diagnostic and falls back to the cache.
func TestPaginationLimitReturnsErrorWithoutRestarting(t *testing.T) {
	// A fresh cursor space per phase: the second pass starts from page 0 again.
	newLimitFetcher := func(calls *int) func(*http.Request) (*http.Response, error) {
		seen := map[string]bool{}
		return func(request *http.Request) (*http.Response, error) {
			*calls++
			cursor := request.URL.Query().Get("cursor")
			if seen[cursor] {
				t.Fatalf("a repeated cursor should have tripped the loop guard, not the limit")
			}
			seen[cursor] = true
			next := cursor
			if next == "" {
				next = "c"
			} else {
				next = next + "x"
			}
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("model-"+next, nil)}, next), nil), nil
		}
	}
	directCalls := 0
	_, err := FetchCatalogue(
		"https://tokenboard.example",
		Catalogue{},
		false,
		mustTime(t, "2026-09-10T00:00:00.000Z"),
		newLimitFetcher(&directCalls),
	)
	requireErrorContains(t, err, "exceeded the pagination limit")
	if directCalls != 100 {
		t.Fatalf("requests = %d, want the 100-page ceiling", directCalls)
	}

	stateDir := t.TempDir()
	writeStaleCacheWithETag(t, stateDir)
	log := &diagnosticLog{}
	loadedCalls := 0
	result := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  newLimitFetcher(&loadedCalls),
		Stderr:   log.write,
	})
	if result.Source != "cache" {
		t.Fatalf("source = %q, want cache fallback on the limit error", result.Source)
	}
	if loadedCalls != 100 {
		t.Fatalf("requests = %d, want one bounded pass: a limit error must not restart pagination", loadedCalls)
	}
	requireContains(t, log.text(), "exceeded the pagination limit")
}
