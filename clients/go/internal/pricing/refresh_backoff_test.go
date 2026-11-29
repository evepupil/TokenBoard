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
