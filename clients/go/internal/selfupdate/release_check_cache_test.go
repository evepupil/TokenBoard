package selfupdate

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// The release feed's `/releases/latest` is resolved on every self-update, and a
// scheduled sync runs one each time. The lookup is cached for six hours so a
// machine that is already current stops asking the feed between releases.

func failingTransport(t *testing.T) http.RoundTripper {
	t.Helper()
	return roundTripFunc(func(request *http.Request) (*http.Response, error) {
		t.Fatalf("unexpected network request to %s", request.URL)
		return nil, nil
	})
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) { return f(request) }

// writeLookupCache seeds the on-disk record directly, the way an earlier run
// would have left it.
func writeLookupCache(t *testing.T, configDir string, record map[string]any) {
	t.Helper()
	writeJSONRecord(t, filepath.Join(configDir, releaseCheckFileName), record)
}

func writeJSONRecord(t *testing.T, path string, record map[string]any) {
	t.Helper()
	payload, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestLatestLookupIsCachedForSixHours(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("0.0.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("0.0.1")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	fake := fakeRelease{tag: "v1.2.3", platform: "darwin_arm64", tarball: buildTarball(t, "tokenboard", stubBinary("1.2.3"))}
	lookups := &atomic.Int32{}
	fake.lookups = lookups
	server := fake.server(t)
	configDir := t.TempDir()

	if _, err := runAgainstWithConfigDir(t, server, target, "", configDir); err != nil {
		t.Fatalf("first Run: %v", err)
	}
	if lookups.Load() != 1 {
		t.Fatalf("lookups after the first run = %d, want 1", lookups.Load())
	}

	// Second run within the window: a fresh process after the update reports
	// the new version, and the cached lookup must answer without touching the
	// feed at all.
	SetCurrentVersion("1.2.3")
	second, err := Run(Input{
		Repo:     "evepupil/TokenBoard",
		Target:   target,
		Platform: "darwin",
		Arch:     "arm64",
		// Any request through this client fails the test.
		HTTPClient: &http.Client{Transport: failingTransport(t)},
		Env: func(key string) string {
			switch key {
			case "TOKENBOARD_RELEASE_BASE_URL":
				return server.URL
			case "TOKENBOARD_CONFIG_DIR":
				return configDir
			}
			return ""
		},
		Stderr: func(string) {},
	})
	if err != nil {
		t.Fatalf("second Run: %v", err)
	}
	if second.Updated || second.Version != "1.2.3" {
		t.Fatalf("second result %+v, want an up-to-date no-op", second)
	}
	if lookups.Load() != 1 {
		t.Fatalf("lookups after the cached run = %d, want still 1", lookups.Load())
	}
}

func TestExpiredOrForeignLookupCacheIsRefreshed(t *testing.T) {
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	cases := map[string]map[string]any{
		"expired": {
			"version": 1, "repo": "evepupil/TokenBoard", "baseUrl": "PLACEHOLDER",
			"tag": "v0.0.9", "checkedAt": now.Add(-releaseCheckTTL - time.Minute).Format(time.RFC3339),
		},
		"future": {
			"version": 1, "repo": "evepupil/TokenBoard", "baseUrl": "PLACEHOLDER",
			"tag": "v0.0.9", "checkedAt": now.Add(time.Hour).Format(time.RFC3339),
		},
		"other feed": {
			"version": 1, "repo": "evepupil/TokenBoard", "baseUrl": "https://elsewhere.example",
			"tag": "v0.0.9", "checkedAt": now.Format(time.RFC3339),
		},
		"wrong repo": {
			"version": 1, "repo": "someone/else", "baseUrl": "PLACEHOLDER",
			"tag": "v0.0.9", "checkedAt": now.Format(time.RFC3339),
		},
		"empty tag": {
			"version": 1, "repo": "evepupil/TokenBoard", "baseUrl": "PLACEHOLDER",
			"tag": "", "checkedAt": now.Format(time.RFC3339),
		},
	}
	for name, record := range cases {
		dir := t.TempDir()
		target := filepath.Join(dir, "tokenboard")
		if err := os.WriteFile(target, stubBinary("1.2.3"), 0o755); err != nil {
			t.Fatal(err)
		}
		SetCurrentVersion("1.2.3")
		fake := fakeRelease{tag: "v1.2.3", platform: "darwin_arm64", tarball: buildTarball(t, "tokenboard", stubBinary("1.2.3"))}
		lookups := &atomic.Int32{}
		fake.lookups = lookups
		server := fake.server(t)
		configDir := t.TempDir()
		if record["baseUrl"] == "PLACEHOLDER" {
			record["baseUrl"] = server.URL
		}
		writeLookupCache(t, configDir, record)

		if _, err := Run(Input{
			Repo:       "evepupil/TokenBoard",
			Target:     target,
			Platform:   "darwin",
			Arch:       "arm64",
			HTTPClient: server.Client(),
			Now:        func() time.Time { return now },
			Env: func(key string) string {
				switch key {
				case "TOKENBOARD_RELEASE_BASE_URL":
					return server.URL
				case "TOKENBOARD_CONFIG_DIR":
					return configDir
				}
				return ""
			},
			Stderr: func(string) {},
		}); err != nil {
			t.Fatalf("%s: Run: %v", name, err)
		}
		if lookups.Load() != 1 {
			t.Fatalf("%s: lookups = %d, want the stale cache to be refreshed", name, lookups.Load())
		}
	}
}

func TestPinnedTagBypassesTheLookupCache(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("1.2.3"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	fake := fakeRelease{tag: "v1.2.3", platform: "darwin_arm64", tarball: buildTarball(t, "tokenboard", stubBinary("1.2.3"))}
	server := fake.server(t)
	configDir := t.TempDir()

	// A fresh cache naming another tag must not win over an explicit pin.
	writeLookupCache(t, configDir, map[string]any{
		"version": 1, "repo": "evepupil/TokenBoard", "baseUrl": server.URL,
		"tag": "v9.9.9", "checkedAt": time.Now().UTC().Format(time.RFC3339),
	})
	result, err := runAgainstWithConfigDir(t, server, target, "v1.2.3", configDir)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if result.Updated || result.Version != "1.2.3" {
		t.Fatalf("result %+v, want the pinned tag to be a no-op", result)
	}
}

func TestLookupFailureIsNotCached(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("1.2.3"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	mux := http.NewServeMux()
	mux.HandleFunc("/evepupil/TokenBoard/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	configDir := t.TempDir()

	if _, err := runAgainstWithConfigDir(t, server, target, "", configDir); err == nil {
		t.Fatal("want a lookup failure")
	}
	if _, err := os.Stat(filepath.Join(configDir, releaseCheckFileName)); !os.IsNotExist(err) {
		t.Fatalf("a failed lookup was cached: %v", err)
	}
}

func TestMalformedLookupCacheIsIgnored(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("1.2.3"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	fake := fakeRelease{tag: "v1.2.3", platform: "darwin_arm64", tarball: buildTarball(t, "tokenboard", stubBinary("1.2.3"))}
	lookups := &atomic.Int32{}
	fake.lookups = lookups
	server := fake.server(t)
	configDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(configDir, releaseCheckFileName), []byte(`{"version":1,`), 0o600); err != nil {
		t.Fatal(err)
	}

	if _, err := runAgainstWithConfigDir(t, server, target, "", configDir); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if lookups.Load() != 1 {
		t.Fatalf("lookups = %d, want the garbage cache to fall through to the feed", lookups.Load())
	}
}
