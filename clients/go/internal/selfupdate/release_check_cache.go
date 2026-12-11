package selfupdate

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/release"
	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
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
	Version int    `json:"version"`
	Repo    string `json:"repo"`
	// The feed URL can carry `user:token@host` userinfo (the credential
	// scrubber lists TOKENBOARD_RELEASE_BASE_URL for exactly that reason), and
	// this record outlives the run on disk. The cache only ever compares the
	// URL for identity, so it stores a digest instead of the URL itself; a
	// record from an older binary still carries the plaintext under the old
	// `baseUrl` key, matches no hash and is treated as a cache miss.
	BaseURLHash string `json:"baseUrlHash"`
	Tag         string `json:"tag"`
	CheckedAt   string `json:"checkedAt"`
}

func hashBaseURL(baseURL string) string {
	sum := sha256.Sum256([]byte(baseURL))
	return hex.EncodeToString(sum[:])
}

// releaseCheckStateDir resolves the state directory exactly the way the
// self-update lock does (state.ResolveDir): the cache lives beside the lock, so
// two different resolutions could never disagree about where it is. The home
// fallback mirrors the CLI's, quirk included: os.UserHomeDir, and its failure
// value, so a Windows box without HOME lands in a relative
// ".tokenboard/.tokenboard" exactly where the CLI's lock would.
//
// A nil env means "no environment" (Input.Env's contract), not "read the
// process environment": the cache's base URL is also read through Input.Env,
// and half the identity must not come from a source the other half ignores.
func releaseCheckStateDir(env func(string) string) string {
	home, err := os.UserHomeDir()
	if err != nil {
		home = ".tokenboard"
	}
	if env == nil {
		env = func(string) string { return "" }
	}
	return state.ResolveDir(env, home)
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
	if record.Version != releaseCheckVersion || record.Repo != repo || record.BaseURLHash != hashBaseURL(baseURL) {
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
		Version:     releaseCheckVersion,
		Repo:        repo,
		BaseURLHash: hashBaseURL(baseURL),
		Tag:         tag,
		CheckedAt:   now.UTC().Format(time.RFC3339Nano),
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
		_ = os.Remove(tmp)
		return err
	}
	if err := renameatomic.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// releaseCheck is the cache's identity for one run: where it lives, which feed
// it belongs to, and the clock that stamps it. Run resolves the assets through
// it and then keeps it for the finalizer, so one computation serves the lookup,
// the record and the drop.
type releaseCheck struct {
	stateDir string
	repo     string
	baseURL  string
	now      func() time.Time
}

func newReleaseCheck(input Input, repo string) releaseCheck {
	nowFn := input.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	return releaseCheck{
		stateDir: releaseCheckStateDir(input.Env),
		repo:     repo,
		baseURL:  effectiveReleaseBaseURL(envValue(input.Env, "TOKENBOARD_RELEASE_BASE_URL")),
		now:      nowFn,
	}
}

func (c releaseCheck) lookup() (string, bool) {
	return readReleaseCheck(c.stateDir, c.repo, c.baseURL, c.now())
}

// record stores a live lookup's tag. A failure to write is reported and
// otherwise ignored: the update it describes has already succeeded, and the
// cost of the miss is one extra feed request on the next run.
func (c releaseCheck) record(tag string, stderr func(string)) {
	if err := writeReleaseCheck(c.stateDir, c.repo, c.baseURL, tag, c.now()); err != nil {
		stderr(fmt.Sprintf(
			"TokenBoard release check could not be recorded (%s); the next run will ask the feed again",
			err.Error()))
	}
}

// drop removes the cached lookup. It is used when the tag it named could not
// be installed: a release yanked inside the six-hour window must not keep
// failing every run until the TTL expires while the feed has already moved on.
func (c releaseCheck) drop(stderr func(string)) {
	err := os.Remove(filepath.Join(c.stateDir, releaseCheckFileName))
	if err != nil && !os.IsNotExist(err) {
		stderr(fmt.Sprintf(
			"TokenBoard release check could not be discarded (%s); the next run may repeat the failure",
			err.Error()))
	}
}

// resolveAssets resolves the release to install, serving the latest-tag lookup
// from the cache when possible. A pinned tag bypasses the cache on both sides:
// it needs no lookup, and caching it would only pin the machine's next unpinned
// run to an operator's one-off choice.
//
// The result reports whether the tag came from the cache; nothing is written
// here. The caller only records a lookup once the run that used it ended
// successfully, and drops a cached entry when the install it named could not
// be completed.
func resolveAssets(input Input, check releaseCheck, goos, goarch string, client *http.Client) (release.Assets, bool, error) {
	options := release.Options{
		Repo:       check.repo,
		Tag:        input.Tag,
		Platform:   goos,
		Arch:       goarch,
		HTTPClient: client,
		BaseURL:    envValue(input.Env, "TOKENBOARD_RELEASE_BASE_URL"),
	}
	if pinned(input.Tag) {
		assets, err := release.Resolve(options)
		return assets, false, err
	}
	if tag, ok := check.lookup(); ok {
		options.Tag = tag
		assets, err := release.Resolve(options)
		return assets, true, err
	}
	assets, err := release.Resolve(options)
	if err != nil {
		return release.Assets{}, false, err
	}
	return assets, false, nil
}

func randomCheckSuffix() string {
	var buf [4]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return fmt.Sprintf("%x", buf)
}
