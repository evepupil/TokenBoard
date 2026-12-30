package pricing

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// A server-side catalogue generation change (the daily models.dev sync) expires
// every live cursor mid-pagination: the endpoint answers a later page with 400
// BAD_REQUEST ("cursor has expired; restart pagination") or 503. FetchCatalogue
// must restart the whole pass once from page 0, without the cached ETag, and
// only record the backoff marker if that restart also fails. Without the restart
// the entire run's other prepares fall back to the stale cache for ~24h.

// assertFetchBounded (round-3 P3-5) guards the documented obligation that
// every catalogue request carries the pass deadline: if fetchCataloguePass
// ever stopped attaching PaginationBudget to its requests, fetchers that
// observe request.Context() would wait forever and the budget would be a
// silent no-op. Test fetchers call this on every request.
func assertFetchBounded(t *testing.T, request *http.Request) {
	t.Helper()
	deadline, ok := request.Context().Deadline()
	if !ok {
		t.Errorf("catalogue request for %q arrived without a deadline", request.URL.Query().Get("cursor"))
		return
	}
	if remaining := time.Until(deadline); remaining > PaginationBudget+time.Second {
		t.Errorf("request deadline leaves %s, want at most PaginationBudget (%s) + slack", remaining, PaginationBudget)
	}
}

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
		assertFetchBounded(t, request)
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
		assertFetchBounded(t, request)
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

// TestUnpromptedNotModifiedFailsTheRestartPass pins round-1 P3-7: the restart
// pass never sends If-None-Match, so a 304 there is not a conditional answer.
// Accepting it would let LoadCatalogue stamp the STALE cache with a fresh
// fetchedAt (success is then trusted for the next 24h), laundering exactly the
// staleness F3 exists to recover from.
func TestUnpromptedNotModifiedFailsTheRestartPass(t *testing.T) {
	stateDir := t.TempDir()
	writeStaleCacheWithETag(t, stateDir)
	fetcher := func(request *http.Request) (*http.Response, error) {
		assertFetchBounded(t, request)
		cursor := request.URL.Query().Get("cursor")
		switch cursor {
		case "":
			if request.Header.Get("if-none-match") != "" {
				// First pass page 0: a normal first page under the old etag.
				return jsonResponse(t, cataloguePage([]map[string]any{modelRow("page1-a", nil)}, "c1"), nil), nil
			}
			// Restart pass page 0: no conditional request went out, yet the
			// intermediary answers 304.
			return rawResponse(nil, http.StatusNotModified, nil), nil
		default:
			// First pass page 1: generation changed under the cursor.
			return expiredCursorResponse(), nil
		}
	}
	log := &diagnosticLog{}
	result := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  fetcher,
		Stderr:   log.write,
	})
	if result.Source != "cache" {
		t.Fatalf("source = %q, want the cache fallback", result.Source)
	}
	requireContains(t, log.text(), "refresh failed")
	cache := readJSONFile(t, filepath.Join(stateDir, CacheFileName))
	if cache["fetchedAt"] != "2026-09-01T00:00:00.000Z" {
		t.Fatalf("stale cache was re-stamped with fetchedAt = %v; an unprompted 304 must not count as a refresh", cache["fetchedAt"])
	}
}

// TestPaginationPassStopsAtTheWallBudget pins round-2 P2-2: a degraded
// endpoint that stalls every page must not be able to hold the round open
// past the pass budget. Without the deadline the same fixture runs four
// ~2s pages and COMPLETES after ~6s (old code: no request context at all).
func TestPaginationPassStopsAtTheWallBudget(t *testing.T) {
	original := PaginationBudget
	PaginationBudget = 250 * time.Millisecond
	t.Cleanup(func() { PaginationBudget = original })

	pages := 0
	fetcher := func(request *http.Request) (*http.Response, error) {
		assertFetchBounded(t, request)
		pages++
		if request.URL.Query().Get("cursor") == "c3" {
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("late-model", nil)}, nil), nil), nil
		}
		select {
		case <-time.After(2 * time.Second):
			return jsonResponse(t, cataloguePage([]map[string]any{
				modelRow("model-"+request.URL.Query().Get("cursor"), nil),
			}, fmt.Sprintf("c%d", pages)), nil), nil
		case <-request.Context().Done():
			return nil, request.Context().Err()
		}
	}
	start := time.Now()
	_, err := FetchCatalogue("https://tokenboard.example", Catalogue{}, false,
		mustTime(t, "2026-09-10T00:00:00.000Z"), fetcher)
	elapsed := time.Since(start)
	if err == nil || !strings.Contains(err.Error(), "deadline exceeded") {
		t.Fatalf("error = %v, want the pass stopped at the wall budget (elapsed %s)", err, elapsed)
	}
	if pages != 1 {
		t.Fatalf("pages = %d, want the pass to stop at the first stalled page", pages)
	}
	if elapsed > 5*time.Second {
		t.Fatalf("elapsed = %s, want the round bounded near the budget", elapsed)
	}
}

// TestWallTimeoutRecordsAShortBackoffNotTheFailureWindow pins round-3 P2-1:
// the wall budget firing is NOT evidence of a broken endpoint — a merely slow
// link (or a growing catalogue) trips it while the endpoint is fine. Recording
// the standard 10-minute marker would burn 90s of traffic per attempt and
// then block retries for ten minutes, freezing the catalogue on exactly the
// tool-source-only machines F1 set out to un-freeze. A timeout records a
// short window instead, and the next prepare after it retries. A real failure
// (503) keeps the long window.
func TestWallTimeoutRecordsAShortBackoffNotTheFailureWindow(t *testing.T) {
	original := PaginationBudget
	PaginationBudget = 50 * time.Millisecond
	t.Cleanup(func() { PaginationBudget = original })

	stateDir := t.TempDir()
	writeStaleCacheWithETag(t, stateDir)
	fetches := 0
	slow := func(request *http.Request) (*http.Response, error) {
		assertFetchBounded(t, request)
		fetches++
		select {
		case <-time.After(300 * time.Millisecond):
			return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
		case <-request.Context().Done():
			return nil, request.Context().Err()
		}
	}
	log := &diagnosticLog{}
	first := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  slow,
		Stderr:   log.write,
	})
	if first.Source != "cache" {
		t.Fatalf("source = %q, want the cache fallback after the timeout", first.Source)
	}
	requireContains(t, log.text(), "refresh failed (context deadline exceeded)")
	marker := readJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName))
	window := testNumber(t, marker["backoffSeconds"])
	if window != 60 {
		t.Fatalf("marker backoffSeconds = %v, want 60: a wall timeout must not claim the 10-minute endpoint-failure window", window)
	}
	if fetches != 1 {
		t.Fatalf("fetches = %d, want 1", fetches)
	}

	// Two minutes later (past the short window, deep inside the ten-minute
	// one) the next prepare must hit the network again.
	second := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:02:00.000Z"),
		Fetcher:  slow,
		Stderr:   log.write,
	})
	if second.Source != "cache" {
		t.Fatalf("source = %q, want the cache fallback again", second.Source)
	}
	if fetches != 2 {
		t.Fatalf("fetches = %d, want 2: the short timeout window must expire and allow a retry", fetches)
	}
}

// TestEndpointFailureKeepsTheLongBackoffWindow pins the other side: a real
// failure response keeps the standard 10-minute suppression so the
// run-level backoff stays intact.
func TestEndpointFailureKeepsTheLongBackoffWindow(t *testing.T) {
	stateDir := t.TempDir()
	writeStaleCacheWithETag(t, stateDir)
	fetches := 0
	failing := func(request *http.Request) (*http.Response, error) {
		assertFetchBounded(t, request)
		fetches++
		return unavailableResponse(), nil
	}
	mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  failing,
	})
	marker := readJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName))
	if window := testNumber(t, marker["backoffSeconds"]); window != 600 {
		t.Fatalf("marker backoffSeconds = %v, want 600 for an endpoint failure", window)
	}
	// +2 minutes: still suppressed (well inside the long window).
	log := &diagnosticLog{}
	result := mustLoadCatalogue(t, LoadInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:02:00.000Z"),
		Fetcher:  failing,
		Stderr:   log.write,
	})
	if fetches != 1 {
		t.Fatalf("fetches = %d, want 1: a genuine failure keeps the ten-minute suppression", fetches)
	}
	requireContains(t, log.text(), "not retrying for another")
	if result.Source != "cache" {
		t.Fatalf("source = %q, want cache", result.Source)
	}
}

func TestPageZeroFailureDoesNotTriggerARestart(t *testing.T) {
	calls := 0
	fetcher := func(request *http.Request) (*http.Response, error) {
		assertFetchBounded(t, request)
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
			assertFetchBounded(t, request)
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
