package pricing

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The endpoint's refresh is a network call; when it fails, neither the cache nor any
// state marks that, so the next provider prepare in the same run — and every later run
// that day — retries it. These pin the short failure backoff that records one failed
// refresh and skips the network until the window passes.

func failingFetcher(calls *int) func(*http.Request) (*http.Response, error) {
	return func(*http.Request) (*http.Response, error) {
		*calls++
		return rawResponse(nil, http.StatusBadGateway, nil), nil
	}
}

func succeedingFetcher(t *testing.T, calls *int) func(*http.Request) (*http.Response, error) {
	t.Helper()
	return func(*http.Request) (*http.Response, error) {
		*calls++
		return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-5", nil)}, nil), nil), nil
	}
}

const backoffEndpoint = "https://tokenboard.example.com"

func TestRefreshFailureRecordsBackoffAndSkipsTheNextAttempt(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	calls := 0
	first := mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		Now:      now,
		Fetcher:  failingFetcher(&calls),
	})
	if first.Source != "static" {
		t.Fatalf("first source %q, want static", first.Source)
	}
	marker := readJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName))
	if marker["endpointOrigin"] != backoffEndpoint {
		t.Fatalf("marker origin %v", marker["endpointOrigin"])
	}
	if _, err := time.Parse(time.RFC3339, marker["failedAt"].(string)); err != nil {
		t.Fatalf("failedAt %v: %v", marker["failedAt"], err)
	}

	var log diagnosticLog
	second := mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		Now:      now.Add(time.Minute),
		Fetcher:  failingFetcher(&calls),
		Stderr:   log.write,
	})
	if second.Source != "static" {
		t.Fatalf("second source %q, want static", second.Source)
	}
	if calls != 1 {
		t.Fatalf("network calls = %d, want 1 (the second load must skip the network)", calls)
	}
	if !strings.Contains(log.text(), "refresh failed recently") {
		t.Fatalf("diagnostic %q lacks the backoff notice", log.text())
	}
}

func TestRefreshRetriesAfterTheBackoffWindowAndClearsTheMarker(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	calls := 0
	mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		Now:      now,
		Fetcher:  failingFetcher(&calls),
	})
	retried := mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		Now:      now.Add(RefreshFailureBackoff + time.Second),
		Fetcher:  succeedingFetcher(t, &calls),
	})
	if retried.Source != "network" {
		t.Fatalf("source %q after the window, want network", retried.Source)
	}
	if calls != 2 {
		t.Fatalf("network calls = %d, want 2", calls)
	}
	if _, err := os.Stat(filepath.Join(stateDir, RefreshMarkerFileName)); !os.IsNotExist(err) {
		t.Fatalf("marker still present after a successful refresh: %v", err)
	}
}

func TestRefreshSuccessClearsAnExistingMarker(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	writeJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName), map[string]any{
		"version":        1,
		"endpointOrigin": backoffEndpoint,
		// Outside the window, so this load reaches the network; the success must still
		// clear the stale record.
		"failedAt": now.Add(-(2 * RefreshFailureBackoff)).Format(time.RFC3339),
	})
	calls := 0
	loaded := mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		Now:      now,
		Fetcher:  succeedingFetcher(t, &calls),
	})
	if loaded.Source != "network" || calls != 1 {
		t.Fatalf("source %q calls %d, want a single network load", loaded.Source, calls)
	}
	if _, err := os.Stat(filepath.Join(stateDir, RefreshMarkerFileName)); !os.IsNotExist(err) {
		t.Fatalf("marker still present: %v", err)
	}
}

func TestBackoffMarkerForAnotherEndpointIsIgnored(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	writeJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName), map[string]any{
		"version":        1,
		"endpointOrigin": "https://other.example.com",
		"failedAt":       now.Format(time.RFC3339),
	})
	calls := 0
	loaded := mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		Now:      now,
		Fetcher:  succeedingFetcher(t, &calls),
	})
	if loaded.Source != "network" || calls != 1 {
		t.Fatalf("source %q calls %d, want the other endpoint's marker to be ignored", loaded.Source, calls)
	}
}

func TestMalformedBackoffMarkerIsIgnoredAndOverwritten(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	writeFile(t, filepath.Join(stateDir, RefreshMarkerFileName), `{"version":1,`)
	calls := 0
	mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		Now:      now,
		Fetcher:  failingFetcher(&calls),
	})
	if calls != 1 {
		t.Fatalf("network calls = %d, want the garbage marker not to suppress the attempt", calls)
	}
	marker := readJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName))
	if marker["endpointOrigin"] != backoffEndpoint {
		t.Fatalf("marker not overwritten: %v", marker)
	}
}

func TestBackoffIsTimedFromTheFailureNotTheRequestStart(t *testing.T) {
	stateDir := t.TempDir()
	start := time.Now()
	slowFailure := func(*http.Request) (*http.Response, error) {
		time.Sleep(60 * time.Millisecond)
		return rawResponse(nil, http.StatusBadGateway, nil), nil
	}
	// No injected clock: the marker must carry the wall time at failure, which is after
	// the request start by at least the fetch's own latency.
	mustLoadCatalogue(t, LoadInput{Endpoint: backoffEndpoint, StateDir: stateDir, Fetcher: slowFailure})
	marker := readJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName))
	failedAt, err := time.Parse(time.RFC3339, marker["failedAt"].(string))
	if err != nil {
		t.Fatalf("failedAt %v: %v", marker["failedAt"], err)
	}
	if failedAt.Before(start.Add(50 * time.Millisecond)) {
		t.Fatalf("failedAt %s was taken at request start, not at the failure", failedAt)
	}
}

func TestInWindowMarkerWithStaleCacheServesTheCacheWithoutNetwork(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	// A stale cache: written 2 days ago, so the TTL alone would trigger a refresh.
	writeJSONFile(t, filepath.Join(stateDir, CacheFileName), map[string]any{
		"schemaVersion":  CacheSchemaVersion,
		"endpointOrigin": backoffEndpoint,
		"fetchedAt":      now.Add(-48 * time.Hour).Format("2006-01-02T15:04:05.000Z"),
		"etag":           nil,
		"models": []any{map[string]any{
			"provider": "openai", "modelId": "gpt-5",
			"inputCostPerMillion": 5, "outputCostPerMillion": 30,
			"cacheReadCostPerMillion": nil, "cacheWriteCostPerMillion": nil,
			"contextWindow": 1_050_000, "maxInputTokens": 1_050_000,
			"pricing": map[string]any{},
		}},
	})
	writeJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName), map[string]any{
		"version":        1,
		"endpointOrigin": backoffEndpoint,
		"failedAt":       now.Add(-time.Minute).Format(time.RFC3339),
	})
	calls := 0
	loaded := mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		Now:      now,
		Fetcher:  failingFetcher(&calls),
	})
	if loaded.Source != "cache" || calls != 0 {
		t.Fatalf("source %q calls %d, want the stale cache with no network", loaded.Source, calls)
	}
	if len(loaded.Models) != 1 || loaded.Models[0].ModelID != "gpt-5" {
		t.Fatalf("cache models %+v", loaded.Models)
	}
}

func TestWrongMarkerVersionAndFutureInstantsAreIgnored(t *testing.T) {
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	for name, marker := range map[string]map[string]any{
		"wrong version":  {"version": 2, "endpointOrigin": backoffEndpoint, "failedAt": now.Format(time.RFC3339)},
		"future instant": {"version": 1, "endpointOrigin": backoffEndpoint, "failedAt": now.Add(time.Hour).Format(time.RFC3339)},
	} {
		stateDir := t.TempDir()
		writeJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName), marker)
		calls := 0
		loaded := mustLoadCatalogue(t, LoadInput{
			Endpoint: backoffEndpoint,
			StateDir: stateDir,
			Now:      now,
			Fetcher:  succeedingFetcher(t, &calls),
		})
		if loaded.Source != "network" || calls != 1 {
			t.Fatalf("%s: source %q calls %d, want the marker ignored", name, loaded.Source, calls)
		}
	}
}

func TestHookModeNeverRecordsABackoffMarker(t *testing.T) {
	stateDir := t.TempDir()
	loaded := mustLoadCatalogue(t, LoadInput{
		Endpoint: backoffEndpoint,
		StateDir: stateDir,
		HookMode: true,
		Now:      time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC),
		Fetcher: func(*http.Request) (*http.Response, error) {
			t.Fatal("hook mode must not reach the network")
			return nil, nil
		},
	})
	if loaded.Source != "static" {
		t.Fatalf("source %q", loaded.Source)
	}
	if _, err := os.Stat(filepath.Join(stateDir, RefreshMarkerFileName)); !os.IsNotExist(err) {
		t.Fatalf("hook mode wrote a marker: %v", err)
	}
}

// TestMarkerWindowIsClampedNeverExtended (round-4 N2): the read side treats
// backoffSeconds only as a SHORTENER of RefreshFailureBackoff. A tampered or
// corrupted marker claiming one day must not suppress refreshes beyond the
// standard ten-minute window — the marker is a suppression, never a license
// to extend one. The remaining-time assertion pins the clamp directly: a
// twenty-minutes-old day-marker must read "8m0s" left (600 - 20min elapsed
// is already past the clamp, so the next case), while a two-minutes-old one
// suppresses for exactly the clamped remainder.
func TestMarkerWindowIsClampedNeverExtended(t *testing.T) {
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name           string
		backoffSeconds any
		failedAgo      time.Duration
		wantAttempt    bool
		wantRemaining  string // substring of the suppression line, if not attempting
	}{
		{"day marker past the clamped window retries", 86400, 20 * time.Minute, true, ""},
		{"day marker inside the clamped window suppresses only the clamp", 86400, 2 * time.Minute, false, "not retrying for another 8m0s"},
		{"absent field keeps the ten-minute default", nil, 2 * time.Minute, false, "not retrying for another 8m0s"},
		{"short timeout window suppresses inside it", 60, 2 * time.Second, false, "not retrying for another 58s"},
		{"short timeout window recovers after expiry", 60, 2 * time.Minute, true, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir := t.TempDir()
			marker := map[string]any{
				"version":        CacheSchemaVersion,
				"endpointOrigin": backoffEndpoint,
				"failedAt":       now.Add(-tc.failedAgo).Format(time.RFC3339),
			}
			if tc.backoffSeconds != nil {
				marker["backoffSeconds"] = tc.backoffSeconds
			}
			writeJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName), marker)
			calls := 0
			log := &diagnosticLog{}
			loaded := mustLoadCatalogue(t, LoadInput{
				Endpoint: backoffEndpoint,
				StateDir: stateDir,
				Now:      now,
				Fetcher:  succeedingFetcher(t, &calls),
				Stderr:   log.write,
			})
			if tc.wantAttempt {
				if calls != 1 || loaded.Source != "network" {
					t.Fatalf("%s: calls = %d source = %q, want the attempt to proceed", tc.name, calls, loaded.Source)
				}
				return
			}
			if calls != 0 || loaded.Source != "static" {
				t.Fatalf("%s: calls = %d source = %q, want suppression", tc.name, calls, loaded.Source)
			}
			requireContains(t, log.text(), tc.wantRemaining)
		})
	}
}

// TestSubSecondWindowSurvivesSerialization (round-4 N2, second half): the
// window is serialized as whole seconds behind omitempty — truncating a
// sub-second window to zero would OMIT the field, and the reader interprets
// an absent field as an old marker: the ten-minute default, the opposite of
// the intent. Writers clamp to one second so the short window always lands
// on disk.
func TestSubSecondWindowSurvivesSerialization(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	path := filepath.Join(stateDir, RefreshMarkerFileName)
	if err := writeRefreshFailure(path, backoffEndpoint, now, 500*time.Millisecond); err != nil {
		t.Fatalf("write marker: %v", err)
	}
	marker := readJSONFile(t, path)
	window := testNumber(t, marker["backoffSeconds"])
	if window < 1 {
		t.Fatalf("backoffSeconds = %v, want at least 1: a truncated zero serializes as absent and reads back as the ten-minute default", window)
	}
	if remaining, recent := recentRefreshFailure(path, backoffEndpoint, now.Add(2*time.Second)); recent {
		t.Fatalf("sub-second window still suppresses after 2s (remaining %s)", remaining)
	}
}

// TestMarkerRecordsTheLatestFailureWindow pins the write-side semantics (both
// directions): the marker describes the MOST RECENT failure, independent of
// whatever window the previous failure recorded. A timeout after an
// endpoint-failure marker shortens it to the timeout window (the endpoint
// answered, so the ten-minute claim is stale); an endpoint failure after a
// timeout marker legitimately extends back to the full window (a genuine
// outage deserves the full suppression).
func TestMarkerRecordsTheLatestFailureWindow(t *testing.T) {
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)

	t.Run("timeout shortens a stored failure window", func(t *testing.T) {
		stateDir := t.TempDir()
		writeJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName), map[string]any{
			"version":        CacheSchemaVersion,
			"endpointOrigin": backoffEndpoint,
			"failedAt":       now.Add(-30 * time.Minute).Format(time.RFC3339),
			"backoffSeconds": 600,
		})
		budget := PaginationBudget
		PaginationBudget = 50 * time.Millisecond
		t.Cleanup(func() { PaginationBudget = budget })
		mustLoadCatalogue(t, LoadInput{
			Endpoint: backoffEndpoint,
			StateDir: stateDir,
			Now:      now,
			Fetcher: func(request *http.Request) (*http.Response, error) {
				select {
				case <-time.After(300 * time.Millisecond):
					return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-5", nil)}, nil), nil), nil
				case <-request.Context().Done():
					return nil, request.Context().Err()
				}
			},
			Stderr: func(string) {},
		})
		marker := readJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName))
		if window := testNumber(t, marker["backoffSeconds"]); window != 60 {
			t.Fatalf("backoffSeconds = %v, want 60: the timeout's own window replaces the stored ten-minute one", window)
		}
	})

	t.Run("endpoint failure extends a stored timeout window", func(t *testing.T) {
		stateDir := t.TempDir()
		writeJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName), map[string]any{
			"version":        CacheSchemaVersion,
			"endpointOrigin": backoffEndpoint,
			"failedAt":       now.Add(-5 * time.Minute).Format(time.RFC3339),
			"backoffSeconds": 60,
		})
		calls := 0
		mustLoadCatalogue(t, LoadInput{
			Endpoint: backoffEndpoint,
			StateDir: stateDir,
			Now:      now,
			Fetcher:  failingFetcher(&calls),
			Stderr:   func(string) {},
		})
		marker := readJSONFile(t, filepath.Join(stateDir, RefreshMarkerFileName))
		if window := testNumber(t, marker["backoffSeconds"]); window != 600 {
			t.Fatalf("backoffSeconds = %v, want 600: a genuine endpoint failure re-claims the full window (last failure wins)", window)
		}
		if calls != 1 {
			t.Fatalf("calls = %d, want the stored timeout window to have expired after five minutes", calls)
		}
	})
}
