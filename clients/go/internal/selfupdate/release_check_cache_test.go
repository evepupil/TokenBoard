package selfupdate

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/release"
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
	before, err := os.ReadFile(filepath.Join(configDir, releaseCheckFileName))
	if err != nil {
		t.Fatalf("the first run did not record its lookup: %v", err)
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
	// A success served from the cache must not refresh checkedAt: sliding the
	// TTL forward on every no-op would keep a new release undiscovered forever.
	after, err := os.ReadFile(filepath.Join(configDir, releaseCheckFileName))
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(before) {
		t.Fatalf("the cached no-op rewrote the lookup record: %s", after)
	}
}

func TestExpiredOrForeignLookupCacheIsRefreshed(t *testing.T) {
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	cases := map[string]map[string]any{
		"expired": {
			"version": 1, "repo": "evepupil/TokenBoard", "baseUrlHash": "PLACEHOLDER",
			"tag": "v0.0.9", "checkedAt": now.Add(-releaseCheckTTL - time.Minute).Format(time.RFC3339),
		},
		"future": {
			"version": 1, "repo": "evepupil/TokenBoard", "baseUrlHash": "PLACEHOLDER",
			"tag": "v0.0.9", "checkedAt": now.Add(time.Hour).Format(time.RFC3339),
		},
		"other feed": {
			"version": 1, "repo": "evepupil/TokenBoard", "baseUrlHash": "https://elsewhere.example",
			"tag": "v0.0.9", "checkedAt": now.Format(time.RFC3339),
		},
		"wrong repo": {
			"version": 1, "repo": "someone/else", "baseUrlHash": "PLACEHOLDER",
			"tag": "v0.0.9", "checkedAt": now.Format(time.RFC3339),
		},
		"empty tag": {
			"version": 1, "repo": "evepupil/TokenBoard", "baseUrlHash": "PLACEHOLDER",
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
		if record["baseUrlHash"] == "PLACEHOLDER" {
			record["baseUrlHash"] = hashBaseURL(server.URL)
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
		"version": 1, "repo": "evepupil/TokenBoard", "baseUrlHash": hashBaseURL(server.URL),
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

// Older clients stored the release base URL verbatim in the lookup cache —
// and that URL can carry credentials. A record in the old shape has no
// baseUrlHash, so it must read as a miss (exactly one feed lookup), and the
// successful run that follows must rewrite the file without the plaintext.
func TestLegacyPlaintextBaseURLCacheIsAMissAndIsScrubbed(t *testing.T) {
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
	writeLookupCache(t, configDir, map[string]any{
		"version":   1,
		"repo":      "evepupil/TokenBoard",
		"baseUrl":   server.URL,
		"tag":       "v1.2.3",
		"checkedAt": time.Now().UTC().Format(time.RFC3339),
	})

	if _, err := runAgainstWithConfigDir(t, server, target, "", configDir); err != nil {
		t.Fatalf("Run: %v", err)
	}
	if lookups.Load() != 1 {
		t.Fatalf("lookups = %d, want the legacy record to fall through to the feed", lookups.Load())
	}
	raw, err := os.ReadFile(filepath.Join(configDir, releaseCheckFileName))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), server.URL) {
		t.Fatalf("the rewrite kept the legacy plaintext base URL: %s", raw)
	}
	if !strings.Contains(string(raw), hashBaseURL(server.URL)) {
		t.Fatalf("the rewrite did not store the hashed base URL: %s", raw)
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

// A cached lookup is only worth keeping while the release it names still
// installs. A release yanked (or a download that keeps failing its checksum)
// inside the six-hour window must cost one failed run, not every run until the
// TTL lapses.
func TestCachedLookupIsDroppedWhenTheInstallFails(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("0.0.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("0.0.1")
	t.Cleanup(func() { SetCurrentVersion("dev") })
	configDir := t.TempDir()

	broken := fakeRelease{
		tag: "v1.2.3", platform: "darwin_arm64",
		tarball:     buildTarball(t, "tokenboard", stubBinary("1.2.3")),
		badChecksum: true,
	}
	brokenLookups := &atomic.Int32{}
	broken.lookups = brokenLookups
	brokenServer := broken.server(t)
	writeLookupCache(t, configDir, map[string]any{
		"version": 1, "repo": "evepupil/TokenBoard", "baseUrlHash": hashBaseURL(brokenServer.URL),
		"tag": "v1.2.3", "checkedAt": time.Now().UTC().Format(time.RFC3339),
	})
	if _, err := runAgainstWithConfigDir(t, brokenServer, target, "", configDir); err == nil {
		t.Fatal("want the checksum failure")
	}
	if brokenLookups.Load() != 0 {
		t.Fatalf("the cache-hit run asked the feed %d times, want 0", brokenLookups.Load())
	}
	if _, err := os.Stat(filepath.Join(configDir, releaseCheckFileName)); !os.IsNotExist(err) {
		t.Fatalf("the lookup that named a broken install survived: %v", err)
	}

	// Against the same feed, the next run must ask /releases/latest again rather
	// than reuse the dropped entry — otherwise the counter stays at 0.
	if _, err := runAgainstWithConfigDir(t, brokenServer, target, "", configDir); err == nil {
		t.Fatal("want the checksum failure again")
	}
	if brokenLookups.Load() != 1 {
		t.Fatalf("the run after the drop asked the feed %d times, want 1", brokenLookups.Load())
	}

	// A feed that now serves a good release records the fresh lookup.
	healthy := fakeRelease{tag: "v1.2.3", platform: "darwin_arm64", tarball: buildTarball(t, "tokenboard", stubBinary("1.2.3"))}
	lookups := &atomic.Int32{}
	healthy.lookups = lookups
	healthyServer := healthy.server(t)
	if _, err := runAgainstWithConfigDir(t, healthyServer, target, "", configDir); err != nil {
		t.Fatalf("recovery run: %v", err)
	}
	if lookups.Load() != 1 {
		t.Fatalf("lookups on the recovery run = %d, want 1", lookups.Load())
	}
	raw, err := os.ReadFile(filepath.Join(configDir, releaseCheckFileName))
	if err != nil {
		t.Fatalf("the successful run did not record its lookup: %v", err)
	}
	var record releaseCheckRecord
	if json.Unmarshal(raw, &record) != nil || record.Tag != "v1.2.3" || record.BaseURLHash != hashBaseURL(healthyServer.URL) {
		t.Fatalf("recorded lookup %s", raw)
	}
	// The feed URL can carry `user:token@host` userinfo; the on-disk record must not.
	if strings.Contains(string(raw), healthyServer.URL) {
		t.Fatalf("the recorded lookup stores the feed URL verbatim: %s", raw)
	}
}

// A pinned tag writes nothing: caching an operator's one-off choice would pin
// the machine's next unpinned run to it.
func TestPinnedRunNeverWritesTheLookupCache(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("1.2.3"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	fake := fakeRelease{tag: "v1.2.3", platform: "darwin_arm64", tarball: buildTarball(t, "tokenboard", stubBinary("1.2.3"))}
	server := fake.server(t)

	// An existing cache from an earlier unpinned run must be left byte-for-byte
	// alone — neither refreshed nor dropped.
	seeded := t.TempDir()
	writeLookupCache(t, seeded, map[string]any{
		"version": 1, "repo": "evepupil/TokenBoard", "baseUrlHash": hashBaseURL(server.URL),
		"tag": "v9.9.9", "checkedAt": "2026-11-29T09:00:00Z",
	})
	before, err := os.ReadFile(filepath.Join(seeded, releaseCheckFileName))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := runAgainstWithConfigDir(t, server, target, "v1.2.3", seeded); err != nil {
		t.Fatalf("pinned run: %v", err)
	}
	after, err := os.ReadFile(filepath.Join(seeded, releaseCheckFileName))
	if err != nil || string(after) != string(before) {
		t.Fatalf("the pinned run rewrote the cache: %s (err %v)", after, err)
	}

	// And with no cache at all, a pinned run still leaves none behind.
	empty := t.TempDir()
	if _, err := runAgainstWithConfigDir(t, server, target, "v1.2.3", empty); err != nil {
		t.Fatalf("pinned run without a cache: %v", err)
	}
	if _, err := os.Stat(filepath.Join(empty, releaseCheckFileName)); !os.IsNotExist(err) {
		t.Fatalf("the pinned run wrote a cache: %v", err)
	}
}

func TestReadReleaseCheckTtlBoundary(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	if err := writeReleaseCheck(dir, "evepupil/TokenBoard", release.DefaultBaseURL, "v1.2.3", now); err != nil {
		t.Fatal(err)
	}
	if tag, ok := readReleaseCheck(dir, "evepupil/TokenBoard", release.DefaultBaseURL, now); !ok || tag != "v1.2.3" {
		t.Fatalf("a fresh record did not read back: %q %v", tag, ok)
	}
	if _, ok := readReleaseCheck(dir, "evepupil/TokenBoard", release.DefaultBaseURL, now.Add(releaseCheckTTL-time.Nanosecond)); !ok {
		t.Fatal("a record one nanosecond inside the TTL was rejected")
	}
	if _, ok := readReleaseCheck(dir, "evepupil/TokenBoard", release.DefaultBaseURL, now.Add(releaseCheckTTL)); ok {
		t.Fatal("a record exactly at the TTL was accepted")
	}
}

func TestEffectiveReleaseBaseURL(t *testing.T) {
	cases := map[string]string{
		"":                          release.DefaultBaseURL,
		"   ":                       release.DefaultBaseURL,
		"https://mirror.example":    "https://mirror.example",
		" https://mirror.example/ ": "https://mirror.example",
	}
	for input, want := range cases {
		if got := effectiveReleaseBaseURL(input); got != want {
			t.Fatalf("effectiveReleaseBaseURL(%q) = %q, want %q", input, got, want)
		}
	}
}

func TestReleaseCheckStateDirPrefersTheSameDirectoryAsTheLock(t *testing.T) {
	env := func(values map[string]string) func(string) string {
		return func(key string) string { return values[key] }
	}
	if got := releaseCheckStateDir(env(map[string]string{
		"TOKENBOARD_STATE_DIR":  "/state",
		"TOKENBOARD_CONFIG_DIR": "/config",
	})); got != "/state" {
		t.Fatalf("STATE_DIR lost to CONFIG_DIR: %q", got)
	}
	if got := releaseCheckStateDir(env(map[string]string{"TOKENBOARD_CONFIG_DIR": "/config"})); got != "/config" {
		t.Fatalf("CONFIG_DIR not used: %q", got)
	}
	home, err := os.UserHomeDir()
	if err != nil {
		t.Skip("no home directory to compare against")
	}
	if got := releaseCheckStateDir(env(nil)); got != filepath.Join(home, ".tokenboard") {
		t.Fatalf("home fallback = %q", got)
	}
	// Input.Env's nil means "no environment": the process environment must not
	// leak into one half of the cache identity while the other half ignores it.
	t.Setenv("TOKENBOARD_STATE_DIR", "/from-process")
	if got := releaseCheckStateDir(nil); got != filepath.Join(home, ".tokenboard") {
		t.Fatalf("a nil env read the process environment: %q", got)
	}
}

// The downgrade guard is a finished run: the feed resolved its latest tag, and
// the decision not to install it leaves that lookup just as valid as a no-op.
func TestDowngradeGuardRecordsTheLookup(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("2.0.0"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("2.0.0")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	fake := fakeRelease{tag: "v1.9.0", platform: "darwin_arm64", tarball: buildTarball(t, "tokenboard", stubBinary("1.9.0"))}
	lookups := &atomic.Int32{}
	fake.lookups = lookups
	server := fake.server(t)
	configDir := t.TempDir()
	result, err := runAgainstWithConfigDir(t, server, target, "", configDir)
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if result.Updated {
		t.Fatal("a downgrade was installed")
	}
	raw, err := os.ReadFile(filepath.Join(configDir, releaseCheckFileName))
	if err != nil {
		t.Fatalf("the downgrade guard did not record the lookup: %v", err)
	}
	var record releaseCheckRecord
	if json.Unmarshal(raw, &record) != nil || record.Tag != "v1.9.0" {
		t.Fatalf("recorded lookup %s", raw)
	}
}

// The lookup that named a broken install must not be recorded in the first
// place: a live resolve followed by a failed install has nothing worth caching.
func TestFailedInstallIsNotCached(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	if err := os.WriteFile(target, stubBinary("0.0.1"), 0o755); err != nil {
		t.Fatal(err)
	}
	SetCurrentVersion("0.0.1")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	fake := fakeRelease{
		tag: "v1.2.3", platform: "darwin_arm64",
		tarball:     buildTarball(t, "tokenboard", stubBinary("1.2.3")),
		badChecksum: true,
	}
	server := fake.server(t)
	configDir := t.TempDir()
	if _, err := runAgainstWithConfigDir(t, server, target, "", configDir); err == nil {
		t.Fatal("want the checksum failure")
	}
	if _, err := os.Stat(filepath.Join(configDir, releaseCheckFileName)); !os.IsNotExist(err) {
		t.Fatalf("a failed install recorded its lookup: %v", err)
	}
}

// The cache identity treats a trailing slash as the same feed: an operator's
// TOKENBOARD_RELEASE_BASE_URL with and without the slash must hit one entry.
func TestTrailingSlashBaseURLHitsTheSameCacheEntry(t *testing.T) {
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
	writeLookupCache(t, configDir, map[string]any{
		"version": 1, "repo": "evepupil/TokenBoard", "baseUrlHash": hashBaseURL(server.URL),
		"tag": "v1.2.3", "checkedAt": time.Now().UTC().Format(time.RFC3339),
	})
	result, err := Run(Input{
		Repo:     "evepupil/TokenBoard",
		Target:   target,
		Platform: "darwin",
		Arch:     "arm64",
		// A cache hit resolves the pinned tag without touching the network; any
		// request fails the test.
		HTTPClient: &http.Client{Transport: failingTransport(t)},
		Env: func(key string) string {
			switch key {
			case "TOKENBOARD_RELEASE_BASE_URL":
				return server.URL + "/"
			case "TOKENBOARD_CONFIG_DIR":
				return configDir
			}
			return ""
		},
		Stderr: func(string) {},
	})
	if err != nil {
		t.Fatalf("Run: %v", err)
	}
	if result.Updated || result.Version != "1.2.3" {
		t.Fatalf("result %+v, want a cached no-op", result)
	}
}
