package pricing

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// One `--source all` run prepares the dynamic pricing config fifteen times
// (claude 1, codex 1, DSH 1, twelve tools 12). Every prepare re-read the 2.94 MB
// cache file, decoded it, re-normalized ~9,909 rows, re-parsed the catalogue
// rules and rebuilt the merged config. Prepare is now memoized in-process, keyed
// by everything the result depends on; these tests pin the memo and, just as
// importantly, its invalidation.

// countingCacheReads wraps the readPricingCache seam and restores it on
// cleanup. The pricing package runs its tests without t.Parallel — the seam and
// the prepare memo are process-global — so every seam helper also resets the
// memo (review round 1, P3-3).
func countingCacheReads(t *testing.T) *int {
	t.Helper()
	resetPrepareMemo(t)
	reads := 0
	original := readPricingCache
	readPricingCache = func(path, endpointOrigin string, stderr func(string)) (Catalogue, bool) {
		reads++
		return original(path, endpointOrigin, stderr)
	}
	t.Cleanup(func() { readPricingCache = original })
	return &reads
}

// resetPrepareMemo clears the process-scoped prepare memo before the test and
// again on cleanup, so a test never observes (or leaves behind) entries built
// under an earlier test's seam.
func resetPrepareMemo(t *testing.T) {
	t.Helper()
	clearPrepareMemo()
	t.Cleanup(clearPrepareMemo)
}

func clearPrepareMemo() {
	prepareMemoMu.Lock()
	defer prepareMemoMu.Unlock()
	clear(prepareMemo)
}

// freshCacheFile writes a valid cache whose fetchedAt equals now.
func freshCacheFile(t *testing.T, stateDir, origin string, now string, models []map[string]any) string {
	t.Helper()
	path := filepath.Join(stateDir, CacheFileName)
	writeJSONFile(t, path, map[string]any{
		"schemaVersion":  CacheSchemaVersion,
		"endpointOrigin": origin,
		"fetchedAt":      now,
		"etag":           "etag-memo",
		"models":         models,
	})
	return path
}

// TestPrepareMemoizesRepeatedBuildsInOneProcess is the F4 red test: a second
// Prepare with the same inputs must not read the cache file again. Before the
// memo each prepare re-read the whole cache and rebuilt every layer.
func TestPrepareMemoizesRepeatedBuildsInOneProcess(t *testing.T) {
	stateDir := t.TempDir()
	now := mustTime(t, "2026-09-10T00:00:00.000Z")
	freshCacheFile(t, stateDir, "https://tokenboard.example", "2026-09-10T00:00:00.000Z",
		[]map[string]any{modelRow("gpt-6-astra", nil)})
	reads := countingCacheReads(t)
	fetcher := func(*http.Request) (*http.Response, error) {
		t.Errorf("a fresh cache must not trigger a network refresh")
		return nil, errors.New("network must not be used")
	}
	input := PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      now,
		Fetcher:  fetcher,
	}

	first := mustPrepare(t, input)
	if *reads != 1 {
		t.Fatalf("cache reads after the first prepare = %d, want 1", *reads)
	}
	second := mustPrepare(t, input)
	if *reads != 1 {
		t.Fatalf("cache reads after the second prepare = %d, want 1 (the memo must serve it)", *reads)
	}
	if second.ConfigPath != first.ConfigPath {
		t.Fatalf("config path = %q, want the first prepare's %q", second.ConfigPath, first.ConfigPath)
	}
	if got, want := catalogueModelIDs(second.Catalogue.Models), []string{"gpt-6-astra"}; !slices.Equal(got, want) {
		t.Fatalf("memoized models = %v, want %v", got, want)
	}
}

// TestPrepareMemoServesTheRefreshItPerformedInProcess pins the transition where
// the first prepare FETCHES and writes the cache: the file's mtime/size changes
// under the memo, and the following prepares must still be served without
// re-reading or re-fetching.
func TestPrepareMemoServesTheRefreshItPerformedInProcess(t *testing.T) {
	stateDir := t.TempDir()
	now := mustTime(t, "2026-09-10T00:00:00.000Z")
	// Stale cache forces the network on the first prepare.
	writeStaleCacheWithETag(t, stateDir)
	reads := countingCacheReads(t)
	fetches := 0
	fetcher := func(*http.Request) (*http.Response, error) {
		fetches++
		return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
	}
	input := PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      now,
		Fetcher:  fetcher,
	}

	first := mustPrepare(t, input)
	if first.Catalogue.Source != "network" {
		t.Fatalf("source = %q, want network", first.Catalogue.Source)
	}
	if reads, fetches := *reads, fetches; reads != 1 || fetches != 1 {
		t.Fatalf("after the refreshing prepare: reads=%d fetches=%d, want 1/1", reads, fetches)
	}
	second := mustPrepare(t, input)
	if *reads != 1 || fetches != 1 {
		t.Fatalf("after the memoized prepare: reads=%d fetches=%d, want 1/1", *reads, fetches)
	}
	if second.Catalogue.Source != "network" || !slices.Equal(catalogueModelIDs(second.Catalogue.Models), []string{"gpt-6-astra"}) {
		t.Fatalf("memoized result = source %q models %v, want the refresh's view",
			second.Catalogue.Source, catalogueModelIDs(second.Catalogue.Models))
	}
}

// TestHookModeAndSyncModeNeverShareAMemoEntry pins key dimension 2: a hook-mode
// prepare (offline, static when there is no cache) must not be served to the
// sync prepare that has to consult the network.
func TestHookModeAndSyncModeNeverShareAMemoEntry(t *testing.T) {
	resetPrepareMemo(t)
	stateDir := t.TempDir()
	now := mustTime(t, "2026-09-10T00:00:00.000Z")
	fetches := 0
	fetcher := func(*http.Request) (*http.Response, error) {
		fetches++
		return jsonResponse(t, cataloguePage([]map[string]any{modelRow("gpt-6-astra", nil)}, nil), nil), nil
	}
	hook := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		HookMode: true,
		Now:      now,
		Fetcher:  fetcher,
	})
	if hook.Catalogue.Source != "static" {
		t.Fatalf("hook prepare source = %q, want static (no cache)", hook.Catalogue.Source)
	}
	if fetches != 0 {
		t.Fatalf("fetches = %d, want the hook prepare to stay offline", fetches)
	}
	sync := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      now,
		Fetcher:  fetcher,
	})
	if fetches != 1 {
		t.Fatalf("fetches = %d, want the sync prepare to refresh instead of reusing the hook entry", fetches)
	}
	if sync.Catalogue.Source != "network" {
		t.Fatalf("sync prepare source = %q, want network", sync.Catalogue.Source)
	}
}

// TestPrepareMemoInvalidatesWhenTheCacheFileMoves pins key dimension 1: an
// external cache update (different bytes -> different mtime/size) must force a
// rebuild. The stale rewrite additionally makes the rebuild observable through
// the fetcher.
func TestPrepareMemoInvalidatesWhenTheCacheFileMoves(t *testing.T) {
	stateDir := t.TempDir()
	now := mustTime(t, "2026-09-10T00:00:00.000Z")
	cachePath := freshCacheFile(t, stateDir, "https://tokenboard.example", "2026-09-10T00:00:00.000Z",
		[]map[string]any{modelRow("gpt-6-astra", nil)})
	reads := countingCacheReads(t)
	fetches := 0
	fetcher := func(*http.Request) (*http.Response, error) {
		fetches++
		return jsonResponse(t, cataloguePage([]map[string]any{modelRow("grok-4.6", nil)}, nil), nil), nil
	}
	input := PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      now,
		Fetcher:  fetcher,
	}
	mustPrepare(t, input)
	if *reads != 1 || fetches != 0 {
		t.Fatalf("first prepare: reads=%d fetches=%d, want 1/0", *reads, fetches)
	}

	// Simulate an external writer: same path, different bytes, moved date.
	freshCacheFile(t, stateDir, "https://tokenboard.example", "2026-09-01T00:00:00.000Z",
		[]map[string]any{modelRow("gpt-6-astra", nil), modelRow("extra-model", nil)})
	if stat, err := os.Stat(cachePath); err == nil {
		_ = os.Chtimes(cachePath, stat.ModTime().Add(time.Hour), stat.ModTime().Add(time.Hour))
	}

	second := mustPrepare(t, input)
	if *reads != 2 {
		t.Fatalf("cache reads = %d, want the moved cache to invalidate the memo", *reads)
	}
	if fetches != 1 {
		t.Fatalf("fetches = %d, want the now-stale cache to refresh exactly once", fetches)
	}
	if second.Catalogue.Source != "network" {
		t.Fatalf("source = %q, want network after the invalidation", second.Catalogue.Source)
	}
}

// TestPrepareDoesNotMemoizeADegradedWriteFailure pins the review-round-1 P2-2:
// when a state directory briefly refuses the config write, Prepare returns a
// degraded success (no catalogue layer, error == nil). Serving that from the
// memo would freeze one transient failure across the whole run — worse than the
// pre-memo behaviour, where every later prepare retried the write and could
// self-heal.
func TestPrepareDoesNotMemoizeADegradedWriteFailure(t *testing.T) {
	stateDir := t.TempDir()
	now := mustTime(t, "2026-09-10T00:00:00.000Z")
	freshCacheFile(t, stateDir, "https://tokenboard.example", "2026-09-10T00:00:00.000Z",
		[]map[string]any{modelRow("gpt-6-astra", nil)})
	resetPrepareMemo(t)
	input := PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      now,
		Fetcher: func(*http.Request) (*http.Response, error) {
			t.Errorf("fresh cache: no network expected")
			return nil, errors.New("unexpected network")
		},
	}
	// First prepare: the directory admits reads but not writes, so the
	// dynamic config write fails and the fallback view comes back with
	// error == nil.
	if err := os.Chmod(stateDir, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(stateDir, 0o700) })
	first := mustPrepare(t, input)
	if first.ConfigPath != "" {
		t.Fatalf("degraded prepare config path = %q, want the empty fallback", first.ConfigPath)
	}

	// The write recovers. The next prepare must REBUILD (and write the real
	// config), not serve the degraded view from the memo.
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	second := mustPrepare(t, input)
	if want := filepath.Join(stateDir, DynamicConfigFileName); second.ConfigPath != want {
		t.Fatalf("config path after recovery = %q, want %s (a degraded result must not be memoized)", second.ConfigPath, want)
	}
	if _, err := os.Stat(second.ConfigPath); err != nil {
		t.Fatalf("recovered config file missing: %v", err)
	}
}

// TestPrepareMemoHitsWithoutAnInjectedNow pins the production shape (review
// round 1, P3-2): the providers call Prepare with Now left zero, so the memo
// must hit on that — a key that silently splits on zero-time noise would
// regress F4 to per-source rebuilds while every Now-passing test stayed green.
func TestPrepareMemoHitsWithoutAnInjectedNow(t *testing.T) {
	stateDir := t.TempDir()
	// No injected Now: freshness is measured against the real clock, so the
	// cache must carry a current fetchedAt.
	freshCacheFile(t, stateDir, "https://tokenboard.example",
		time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
		[]map[string]any{modelRow("gpt-6-astra", nil)})
	reads := countingCacheReads(t)
	fetcher := func(*http.Request) (*http.Response, error) {
		t.Errorf("fresh cache: no network expected")
		return nil, errors.New("unexpected network")
	}
	input := PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Fetcher:  fetcher,
	}
	mustPrepare(t, input)
	mustPrepare(t, input)
	if *reads != 1 {
		t.Fatalf("cache reads = %d, want 1 for two prepares without an injected Now", *reads)
	}
}

// TestPrepareMemoKeysTheExplicitConfig pins key dimension: a prepare with the
// user's explicit ccusage config must not be served an entry built without it
// (and vice versa).
func TestPrepareMemoKeysTheExplicitConfig(t *testing.T) {
	resetPrepareMemo(t)
	stateDir := t.TempDir()
	now := mustTime(t, "2026-09-10T00:00:00.000Z")
	freshCacheFile(t, stateDir, "https://tokenboard.example", "2026-09-10T00:00:00.000Z",
		[]map[string]any{modelRow("gpt-6-astra", nil)})
	explicitPath := filepath.Join(t.TempDir(), "ccusage.explicit.json")
	writeJSONFile(t, explicitPath, map[string]any{
		"defaults": map[string]any{
			"pricingOverrides": map[string]any{
				"my-own-model": map[string]any{
					"inputCostPerToken":  0.000001,
					"outputCostPerToken": 0.000002,
				},
			},
		},
	})
	fetcher := func(*http.Request) (*http.Response, error) {
		t.Errorf("fresh cache: no network expected")
		return nil, errors.New("network must not be used")
	}

	plain := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example", StateDir: stateDir, Now: now, Fetcher: fetcher,
	})
	if plain.ExplicitOverrideModelIDs["my-own-model"] {
		t.Fatalf("prepare without an explicit config already saw the explicit key")
	}
	withExplicit := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example", StateDir: stateDir, Now: now,
		ExplicitConfig: explicitPath, Fetcher: fetcher,
	})
	if !withExplicit.ExplicitOverrideModelIDs["my-own-model"] {
		t.Fatalf("explicit keys = %v, want my-own-model present (the memo must not serve the entry built without it)",
			withExplicit.ExplicitOverrideModelIDs)
	}
}
