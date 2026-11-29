package selfupdate

import (
	"crypto/rand"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/release"
	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
)

// The release feed's `/releases/latest` lookup is cached here between runs. A
// scheduled sync runs one self-update each time, and a machine that is already
// current would otherwise ask the feed for its latest tag on every tick: four
// requests a day between releases, each one a redirect chain. Six hours keeps a
// new release discoverable by the next scheduled run while skipping the lookup
// in between.
const (
	releaseCheckFileName = "self-update-check.json"
	releaseCheckTTL      = 6 * time.Hour
	releaseCheckVersion  = 1
)

type releaseCheckRecord struct {
	Version   int    `json:"version"`
	Repo      string `json:"repo"`
	BaseURL   string `json:"baseUrl"`
	Tag       string `json:"tag"`
	CheckedAt string `json:"checkedAt"`
}

// releaseCheckStateDir mirrors state.ResolveDir: STATE_DIR, then CONFIG_DIR,
// then ~/.tokenboard. The lock and the other client state live in the same
// directory, so the cache is written where the next run will find it.
func releaseCheckStateDir(env func(string) string) string {
	if env != nil {
		if dir := strings.TrimSpace(env("TOKENBOARD_STATE_DIR")); dir != "" {
			return dir
		}
		if dir := strings.TrimSpace(env("TOKENBOARD_CONFIG_DIR")); dir != "" {
			return dir
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".tokenboard"
	}
	return filepath.Join(home, ".tokenboard")
}

// effectiveReleaseBaseURL repeats release.Options.baseURL for the cache's
// identity: a trailing-slash difference is not a different feed.
func effectiveReleaseBaseURL(value string) string {
	value = strings.TrimSpace(value)
	if value == "" {
		return release.DefaultBaseURL
	}
	return strings.TrimSuffix(value, "/")
}

// readReleaseCheck returns the cached tag when the record belongs to this feed
// and is younger than the TTL. Everything else — a missing file, another repo
// or base URL, an unparseable record, a future instant — is no cache, which
// falls back to asking the feed, the pre-cache behaviour.
func readReleaseCheck(stateDir, repo, baseURL string, now time.Time) (string, bool) {
	raw, err := os.ReadFile(filepath.Join(stateDir, releaseCheckFileName))
	if err != nil {
		return "", false
	}
	var record releaseCheckRecord
	if json.Unmarshal(raw, &record) != nil {
		return "", false
	}
	if record.Version != releaseCheckVersion || record.Repo != repo || record.BaseURL != baseURL {
		return "", false
	}
	if strings.TrimSpace(record.Tag) == "" {
		return "", false
	}
	checkedAt, err := time.Parse(time.RFC3339Nano, record.CheckedAt)
	if err != nil {
		return "", false
	}
	age := now.Sub(checkedAt)
	if age < 0 || age >= releaseCheckTTL {
		return "", false
	}
	return record.Tag, true
}

func writeReleaseCheck(stateDir, repo, baseURL, tag string, now time.Time) error {
	record := releaseCheckRecord{
		Version:   releaseCheckVersion,
		Repo:      repo,
		BaseURL:   baseURL,
		Tag:       tag,
		CheckedAt: now.UTC().Format(time.RFC3339Nano),
	}
	payload, err := json.Marshal(record)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	target := filepath.Join(stateDir, releaseCheckFileName)
	tmp := fmt.Sprintf("%s.tmp-%d-%s", target, os.Getpid(), randomCheckSuffix())
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	if err := renameatomic.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// resolveAssets resolves the release to install, serving the latest-tag lookup
// from the cache when possible. A pinned tag bypasses the cache on both sides:
// it needs no lookup, and caching it would only pin the machine's next unpinned
// run to an operator's one-off choice.
func resolveAssets(input Input, repo, goos, goarch string, client *http.Client, stderr func(string)) (release.Assets, error) {
	options := release.Options{
		Repo:       repo,
		Tag:        input.Tag,
		Platform:   goos,
		Arch:       goarch,
		HTTPClient: client,
		BaseURL:    envValue(input.Env, "TOKENBOARD_RELEASE_BASE_URL"),
	}
	if pinned(input.Tag) {
		return release.Resolve(options)
	}
	nowFn := input.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	stateDir := releaseCheckStateDir(input.Env)
	baseURL := effectiveReleaseBaseURL(envValue(input.Env, "TOKENBOARD_RELEASE_BASE_URL"))
	if tag, ok := readReleaseCheck(stateDir, repo, baseURL, nowFn()); ok {
		options.Tag = tag
		return release.Resolve(options)
	}
	assets, err := release.Resolve(options)
	if err != nil {
		return release.Assets{}, err
	}
	if writeErr := writeReleaseCheck(stateDir, repo, baseURL, assets.Tag, nowFn()); writeErr != nil {
		stderr(fmt.Sprintf(
			"TokenBoard release check could not be recorded (%s); the next run will ask the feed again",
			writeErr.Error()))
	}
	return assets, nil
}

func randomCheckSuffix() string {
	var buf [4]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return fmt.Sprintf("%x", buf)
}
