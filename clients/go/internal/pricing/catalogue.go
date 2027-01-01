// Package pricing ports model-pricing.ts: the collector-side model catalogue
// (network, cache, bundled static fallback), the ccusage pricing overrides it
// generates, and the dynamic ccusage config written into the state directory.
//
// Hook mode is offline: the catalogue is served from the cache or the bundled
// static file, never the network, and every diagnostic the TS side prints is
// reproduced so the scheduled log reads the same from either implementation.
package pricing

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
	"github.com/MisonL/TokenBoard/clients/go/internal/urlorigin"
)

// CacheSchemaVersion is the model pricing cache format version.
const CacheSchemaVersion = 1

// CacheTTL is how long a fetched catalogue is served without a network call.
const CacheTTL = 24 * time.Hour

// PageSize is the catalogue page size requested from the server.
const PageSize = 1_000

// RequestTimeout bounds one catalogue request.
const RequestTimeout = 20 * time.Second

// MaxResponseBytes bounds one catalogue response.
const MaxResponseBytes = 16 * 1024 * 1024

// CacheFileName is the pricing cache file inside the state directory.
const CacheFileName = "model-pricing-cache.json"

// RefreshMarkerFileName records the last failed catalogue refresh. The cache file only
// records successes, so without this marker a failing endpoint is retried by every
// provider prepare in the run and by every later run. The marker is Go-only state: the
// TS collector keeps its own behaviour, and the shared input is still the cache file.
const RefreshMarkerFileName = "model-pricing-refresh.json"

// RefreshFailureBackoff is how long a failed refresh suppresses the next network attempt.
// Short enough that a recovered endpoint is picked up by the next scheduled run, long
// enough that a run's second provider prepare and back-to-back runs do not re-hit it.
const RefreshFailureBackoff = 10 * time.Minute

// TimeoutBackoff is the window recorded when a refresh failed on a context
// DEADLINE — which the current error chain cannot attribute precisely
// (round-4 N1, comment-only ruling): it covers the pagination wall budget
// firing (the intended slow-link case), but http.Client.Timeout on the
// per-request 20s cap surfaces errors that also satisfy
// errors.Is(err, context.DeadlineExceeded) (measured: a connected-but-never-
// answering endpoint trips this branch at 20.009s). A truly wedged endpoint
// therefore also gets the short window, so each non-hook process pays at most
// one ~20s attempt per minute instead of trusting a ten-minute suppression
// built on a misclassification. The classification deliberately keys on the
// error alone (no net.Error / url.Error unwrapping): those shapes are tied to
// a specific Go runtime's timeout wrapping (verified on go1.27.5) and would
// rot on upgrade. A dead endpoint keeps costing attempts; every process still
// fetches at most once (the failed core is not memoized, but neither is it
// retried within the process beyond the short window).
// Short enough that a slow link retries next round, long enough that a whole
// run's remaining prepares do not each re-pay the ~90s attempt.
const TimeoutBackoff = 60 * time.Second

// DynamicConfigFileName is the generated ccusage config inside the state
// directory.
const DynamicConfigFileName = "ccusage.dynamic.json"

// bundledConfig is the ccusage config shipped with the client. This copy is
// the only shipped one since the TypeScript collector's v0.7.0 deletion: it
// became authoritative on 2026-12-12, and the byte-identity CI gate that held
// it against packages/collector/ccusage.json went away with that file.
// There is no bundled_test.go.
//
//go:embed ccusage.json
var bundledConfig []byte

var (
	providerIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	controlCharacters = regexp.MustCompile(`[\p{Cc}\p{Cf}\p{Cs}]`)
	// modelIDLineTerminators is the set JS's `.` (with the u flag, no s flag)
	// refuses to match.
	modelIDLineTerminators = regexp.MustCompile("[\n\r\u2028\u2029]")
)

// isValidModelID ports the TS /^(?![.]{1,2}$).{1,512}$/u check: 1–512 UTF-16
// code units that are not a line terminator, and not "." or "..".
func isValidModelID(modelID string) bool {
	if modelID == "." || modelID == ".." {
		return false
	}
	if modelIDLineTerminators.MatchString(modelID) {
		return false
	}
	units := 0
	for _, r := range modelID {
		if r > 0xFFFF {
			units += 2
			continue
		}
		units++
	}
	return units >= 1 && units <= 512
}

// Model is one catalogue row.
type Model struct {
	Provider                 string
	ModelID                  string
	InputCostPerMillion      float64
	OutputCostPerMillion     float64
	CacheReadCostPerMillion  *float64
	CacheWriteCostPerMillion *float64
	ContextWindow            float64
	MaxInputTokens           *float64
	Pricing                  map[string]any
}

// Catalogue is a resolved pricing source.
type Catalogue struct {
	Models         []Model
	Source         string // "network", "cache" or "static"
	EndpointOrigin string
	FetchedAt      string
	ETag           string
	HasETag        bool
}

// LoadInput configures one catalogue resolution.
type LoadInput struct {
	Endpoint string
	StateDir string
	HookMode bool
	Now      time.Time
	// Fetcher replaces the HTTP client; tests use it to answer without network.
	// Injected fetchers receive requests carrying the PaginationBudget context
	// and must observe request.Context() cancellation, or the budget only
	// bounds the real client.
	Fetcher func(*http.Request) (*http.Response, error)
	Stderr  func(line string)
}

// EndpointOriginFromEndpoint mirrors endpointOriginFromEndpoint: the URL
// origin, or "" when the endpoint is absent, not http(s), or has a host the
// TS URL parser would reject.
//
// The origin is the pricing cache's identity, and both clients share one
// state directory, so it must match the TS `new URL(endpoint).origin` exactly;
// urlorigin.Origin holds that normalization for this and the cursor scope.
func EndpointOriginFromEndpoint(endpoint string) string {
	if strings.TrimSpace(endpoint) == "" {
		return ""
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return ""
	}
	origin, err := urlorigin.Origin(parsed)
	if err != nil {
		return ""
	}
	return origin
}

// ModelPricingURL builds one catalogue page URL.
func ModelPricingURL(endpointOrigin, cursor string) string {
	values := url.Values{}
	values.Set("limit", strconv.Itoa(PageSize))
	if cursor != "" {
		values.Set("cursor", cursor)
	}
	return endpointOrigin + "/api/v1/model-pricing?" + values.Encode()
}

// LoadCatalogue ports loadModelPricingCatalogue.
func LoadCatalogue(input LoadInput) (Catalogue, error) {
	now := input.Now
	if now.IsZero() {
		now = time.Now()
	}
	stderr := input.Stderr
	if stderr == nil {
		stderr = func(string) {}
	}
	endpointOrigin := EndpointOriginFromEndpoint(input.Endpoint)
	stateDir := strings.TrimSpace(input.StateDir)
	if stateDir == "" {
		stateDir = defaultStateDir()
	}
	cachePath := filepath.Join(stateDir, CacheFileName)
	cached, hasCached := readPricingCache(cachePath, endpointOrigin, stderr)

	if hasCached && isCacheFresh(cached, now) {
		stderr(fmt.Sprintf("TokenBoard model pricing: using cached catalogue (%d models)", len(cached.Models)))
		cached.Source = "cache"
		return cached, nil
	}

	if input.HookMode {
		if hasCached {
			stderr(fmt.Sprintf(
				"TokenBoard model pricing: hook mode is offline; using cached catalogue (%d models)", len(cached.Models)))
			cached.Source = "cache"
			return cached, nil
		}
		stderr("TokenBoard model pricing: hook mode has no usable cache; using bundled static pricing")
		return StaticCatalogue(now)
	}

	if endpointOrigin == "" {
		// Distinguish "not set" from "set but unusable": both end at the same
		// fallback, but the operator needs to know which one to fix.
		problem := "is not configured"
		if strings.TrimSpace(input.Endpoint) != "" {
			problem = "is invalid"
		}
		if hasCached {
			stderr(fmt.Sprintf(
				"TokenBoard model pricing: TOKENBOARD_ENDPOINT %s; using last successful cache (%d models)",
				problem, len(cached.Models)))
			cached.Source = "cache"
			return cached, nil
		}
		stderr(fmt.Sprintf("TokenBoard model pricing: TOKENBOARD_ENDPOINT %s; using bundled static pricing", problem))
		return StaticCatalogue(now)
	}

	// A refresh that failed recently is not retried yet: the cache (or the bundled
	// fallback) is what the failed attempt would have finished with anyway.
	if remaining, recent := recentRefreshFailure(filepath.Join(stateDir, RefreshMarkerFileName), endpointOrigin, now); recent {
		if hasCached {
			stderr(fmt.Sprintf(
				"TokenBoard model pricing: refresh failed recently; not retrying for another %s; using last successful cache (%d models)",
				remaining.Round(time.Second), len(cached.Models)))
			cached.Source = "cache"
			return cached, nil
		}
		stderr(fmt.Sprintf(
			"TokenBoard model pricing: refresh failed recently; not retrying for another %s; using bundled static pricing",
			remaining.Round(time.Second)))
		return StaticCatalogue(now)
	}

	fetched, err := FetchCatalogue(endpointOrigin, cached, hasCached, now, input.Fetcher)
	if err != nil {
		detail := err.Error()
		// Time the window from the failure, not the request start: a refresh that spent
		// minutes paging before failing must not record a marker that is already expired.
		// An injected clock (tests) stays authoritative.
		failureTime := time.Now()
		if !input.Now.IsZero() {
			failureTime = input.Now
		}
		if markerErr := writeRefreshFailure(filepath.Join(stateDir, RefreshMarkerFileName), endpointOrigin,
			failureTime, refreshFailureWindow(err)); markerErr != nil {
			stderr(fmt.Sprintf(
				"TokenBoard model pricing: refresh backoff could not be recorded (%s)", markerErr.Error()))
		}
		if hasCached {
			stderr(fmt.Sprintf(
				"TokenBoard model pricing: refresh failed (%s); using last successful cache (%d models)",
				detail, len(cached.Models)))
			cached.Source = "cache"
			return cached, nil
		}
		stderr(fmt.Sprintf(
			"TokenBoard model pricing: refresh failed (%s); using bundled static pricing", detail))
		return StaticCatalogue(now)
	}

	// A success clears the marker before anything else can serve a stale fallback.
	if err := os.Remove(filepath.Join(stateDir, RefreshMarkerFileName)); err != nil && !os.IsNotExist(err) {
		stderr(fmt.Sprintf(
			"TokenBoard model pricing: refresh backoff could not be cleared (%s)", err.Error()))
	}

	if err := writePricingCache(cachePath, fetched); err != nil {
		stderr(fmt.Sprintf(
			"TokenBoard model pricing: cache write failed (%s); using fetched catalogue (%d models)",
			err.Error(), len(fetched.Models)))
	}
	stderr(fmt.Sprintf("TokenBoard model pricing: refreshed catalogue (%d models)", len(fetched.Models)))
	fetched.Source = "network"
	return fetched, nil
}

// refreshMarker is the on-disk shape of the failed-refresh record.
type refreshMarker struct {
	Version        int    `json:"version"`
	EndpointOrigin string `json:"endpointOrigin"`
	FailedAt       string `json:"failedAt"`
	// BackoffSeconds overrides the default RefreshFailureBackoff for this
	// failure (a wall timeout records TimeoutBackoff). Optional and capped on
	// read: a marker written by an older client has no field and keeps the
	// ten-minute window, and a field larger than the default is clamped to it
	// (the marker is a suppression, never a license to extend one).
	BackoffSeconds int `json:"backoffSeconds,omitempty"`
}

// recentRefreshFailure reports the remaining backoff window when the marker records a
// failure for this endpoint inside the window. Anything unreadable, malformed, for
// another endpoint, or outside the window counts as no marker — the refresh attempt
// proceeds, which is the pre-marker behaviour.
func recentRefreshFailure(path, endpointOrigin string, now time.Time) (time.Duration, bool) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return 0, false
	}
	var marker refreshMarker
	if err := json.Unmarshal(raw, &marker); err != nil {
		return 0, false
	}
	if marker.Version != CacheSchemaVersion || marker.EndpointOrigin != endpointOrigin {
		return 0, false
	}
	failedAt, err := time.Parse(time.RFC3339, marker.FailedAt)
	if err != nil {
		return 0, false
	}
	window := RefreshFailureBackoff
	// A recorded shorter window (wall timeout) is honored; a longer or absent
	// value keeps the standard failure window.
	if marker.BackoffSeconds > 0 {
		if short := time.Duration(marker.BackoffSeconds) * time.Second; short < window {
			window = short
		}
	}
	elapsed := now.Sub(failedAt)
	if elapsed < 0 || elapsed >= window {
		return 0, false
	}
	return window - elapsed, true
}

func writeRefreshFailure(path, endpointOrigin string, now time.Time, window time.Duration) error {
	marker := refreshMarker{
		Version:        CacheSchemaVersion,
		EndpointOrigin: endpointOrigin,
		FailedAt:       now.UTC().Format(time.RFC3339Nano),
	}
	// The window always describes the LATEST failure, whatever the stored
	// marker claimed (round-4 N2, both directions pinned by
	// TestMarkerRecordsTheLatestFailureWindow): a timeout after a failure
	// marker shortens it (the endpoint answered), an endpoint failure after a
	// timeout marker re-claims the full window. The field is whole seconds;
	// a sub-second window clamps to 1s rather than serializing as absent and
	// reading back as the ten-minute default.
	if window > 0 {
		seconds := int(window / time.Second)
		if seconds < 1 {
			seconds = 1
		}
		marker.BackoffSeconds = seconds
	}
	return writeJSONAtomically(path, marker, 0o600)
}

// refreshFailureWindow picks the suppression window from the failure cause.
// Any error whose chain satisfies context.DeadlineExceeded — the pass wall
// budget AND the per-request client timeout alike (see TimeoutBackoff for
// why the two are deliberately not separated, round-4 N1) — is treated as
// slowness, not endpoint failure: a ten-minute freeze on a merely slow link
// would re-freeze the catalogue on exactly the tool-source-only machines F1
// set out to unfreeze (round-3 P2-1).
func refreshFailureWindow(err error) time.Duration {
	if errors.Is(err, context.DeadlineExceeded) {
		return TimeoutBackoff
	}
	return RefreshFailureBackoff
}

func isCacheFresh(catalogue Catalogue, now time.Time) bool {
	fetchedAt, err := time.Parse(time.RFC3339Nano, catalogue.FetchedAt)
	if err != nil {
		return false
	}
	delta := now.Sub(fetchedAt)
	return delta >= 0 && delta <= CacheTTL
}

// FetchCatalogue reads every catalogue page. The first page carries the cached
// ETag; a 304 refreshes the timestamp instead of the models.
//
// A server-side catalogue generation change (the daily models.dev sync) expires
// live cursors: the endpoint answers a cursored page with 400 "cursor has
// expired; restart pagination" or 503 (model-pricing/repository.ts). Failing
// the whole run for that is what made the user-visible window systematic — the
// marker pushed every later prepare in the run back to the stale cache for
// ~24h. One page already fetched under the old generation cannot be stitched
// onto pages under the new one, so restart the whole pass from page 0 — without
// the cached ETag, which describes the expired generation — and only report the
// failure (which writes the backoff marker) if the restart also fails.
//
// Cost bound (round-2 P2-2): every pass carries PaginationBudget as a wall
// deadline; the worst case per Prepare is two passes plus fresh budgets, with
// no other way to hold the round open.
func FetchCatalogue(
	endpointOrigin string,
	cached Catalogue,
	hasCached bool,
	now time.Time,
	fetcher func(*http.Request) (*http.Response, error),
) (Catalogue, error) {
	catalogue, restartable, err := fetchCataloguePass(endpointOrigin, cached, hasCached, now, fetcher, true)
	if err == nil || !restartable {
		return catalogue, err
	}
	restarted, _, err := fetchCataloguePass(endpointOrigin, cached, hasCached, now, fetcher, false)
	return restarted, err
}

// PaginationBudget bounds ONE catalogue pagination pass end to end.
//
// Sizing, measured (round-3 review, 2026-12-30, against the real production
// endpoint over the exact ModelPricingURL shape the client uses): the live
// catalogue is 11 pages / 10,436 rows / 7.09 MB; a full pass took 24.17s and
// 25.05s on two runs, 1.17–3.83s per page. 90s is therefore ~3.6x a healthy
// pass. The implied per-page tolerance is 90s / 11 pages ≈ 8.2s: a link three
// to four times slower than healthy trips the budget — which is why such a
// trip backs off for only TimeoutBackoff (P2-1) instead of the ten-minute
// failure window.
//
// What this budget does NOT claim: respect for the collector run lock by
// itself. That lock (cli.go withRunLock) waits only 35s before a hook times
// out or yields, and even the HEALTHY ~25s pass would spend ~71% of that
// window, with F3's restart putting ~50s on the table for a merely unlucky
// first pass. Shrinking this budget below a healthy refresh is not the fix
// (that would turn normal syncs into mass timeouts); the refresh was instead
// moved OUT of the withRunLock critical section for the CLI's sync and preview
// paths. cli.go's prewarmPricing runs pricing.Prepare with the same
// PrepareInput the pricing providers pass, before withRunLock acquires
// collector-run.lock; the provider prepare inside the lock then finds that
// core in the prepare memo (Prepare) and skips LoadCatalogue, so no pagination
// runs while the lock is held on that path. A prewarm failure is ignored and
// the provider's own prepare reports or falls back as it did before. This
// bound still caps every pagination pass, including one a non-CLI caller (or a
// path the prewarm did not cover) triggers.
//
// Per-source ordering (round-4 N5(c), stated precisely): claude-code builds
// its scan budget BEFORE preparing, so its ~180s worst case is INSIDE the
// 2×900s scan allowance; ccusage tools and codex prepare first and only then
// apply their per-source budget, so the same worst case is ADDED to the
// 900s, not contained in it. Both orderings keep 180s ≪ 900s, which is the
// magnitude claim. A test may shrink the budget; production never does.
var PaginationBudget = 90 * time.Second

// fetchCataloguePass runs one bounded pagination pass under its own
// PaginationBudget deadline. sendETag controls whether
// the first page offers the cached ETag (the restart pass must not). The second
// result reports a failure that a from-page-0 restart can recover: a 400/503 on
// a page beyond the first — a first-page failure means the restart would issue
// the same request again.
func fetchCataloguePass(
	endpointOrigin string,
	cached Catalogue,
	hasCached bool,
	now time.Time,
	fetcher func(*http.Request) (*http.Response, error),
	sendETag bool,
) (Catalogue, bool, error) {
	ctx, cancel := context.WithTimeout(context.Background(), PaginationBudget)
	defer cancel()
	models := []Model{}
	seen := map[string]bool{}
	cursor := ""
	etag := cached.ETag
	hasETag := hasCached && cached.HasETag && sendETag
	seenCursors := map[string]bool{}
	for page := 0; page < 100; page++ {
		requestURL := ModelPricingURL(endpointOrigin, cursor)
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL, nil)
		if err != nil {
			return Catalogue{}, false, err
		}
		request.Header.Set("accept", "application/json")
		sentConditional := false
		if page == 0 && hasETag {
			request.Header.Set("if-none-match", etag)
			sentConditional = true
		}
		response, err := doRequest(fetcher, request)
		if err != nil {
			return Catalogue{}, false, err
		}
		body, status, responseETag, readErr := readResponse(response)
		if status == http.StatusNotModified {
			if !sentConditional {
				// A 304 that was never asked for — an intermediating box on the
				// restart pass — is not a conditional answer. Accepting it
				// would re-stamp the stale cache as freshly fetched.
				return Catalogue{}, false, errors.New("Model pricing source returned 304 without a conditional request")
			}
			if !hasCached {
				return Catalogue{}, false, errors.New("Model pricing source returned 304 without a cache")
			}
			refreshed := cached
			refreshed.FetchedAt = now.UTC().Format("2006-01-02T15:04:05.000Z")
			return refreshed, false, nil
		}
		if readErr != nil {
			return Catalogue{}, false, readErr
		}
		if status >= 300 && status < 400 {
			return Catalogue{}, false, fmt.Errorf("Model pricing source returned an unexpected redirect HTTP %d", status)
		}
		if status < 200 || status >= 300 {
			restartable := page > 0 && (status == http.StatusBadRequest || status == http.StatusServiceUnavailable)
			return Catalogue{}, restartable, fmt.Errorf("Model pricing source returned HTTP %d", status)
		}
		parsed, err := ValidateResponse(body)
		if err != nil {
			return Catalogue{}, false, err
		}
		if page == 0 && responseETag != "" {
			etag = responseETag
			hasETag = true
		}
		for _, model := range parsed.Models {
			key := model.Provider + "\x00" + model.ModelID
			if seen[key] {
				return Catalogue{}, false, fmt.Errorf("Model pricing response returned duplicate model %s", key)
			}
			seen[key] = true
			models = append(models, model)
		}
		if parsed.NextCursor == "" {
			cursor = ""
			break
		}
		if seenCursors[parsed.NextCursor] {
			return Catalogue{}, false, errors.New("Model pricing response returned a cursor loop")
		}
		seenCursors[parsed.NextCursor] = true
		cursor = parsed.NextCursor
	}
	if cursor != "" {
		return Catalogue{}, false, errors.New("Model pricing response exceeded the pagination limit")
	}
	if len(models) == 0 {
		return Catalogue{}, false, errors.New("Model pricing response did not contain any models")
	}
	if err := assertUniqueModels(models); err != nil {
		return Catalogue{}, false, err
	}
	return Catalogue{
		Models:         models,
		Source:         "network",
		EndpointOrigin: endpointOrigin,
		FetchedAt:      now.UTC().Format("2006-01-02T15:04:05.000Z"),
		ETag:           etag,
		HasETag:        hasETag,
	}, false, nil
}

// doRequest applies the catalogue's timeout and refuses redirects: a redirect
// would carry the request to a host the operator never configured.
func doRequest(fetcher func(*http.Request) (*http.Response, error), request *http.Request) (*http.Response, error) {
	if fetcher == nil {
		client := &http.Client{
			Timeout: RequestTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		}
		return client.Do(request)
	}
	return fetcher(request)
}

// readResponse enforces the size cap and UTF-8 validity, then returns the body
// bytes with the status and ETag.
func readResponse(response *http.Response) ([]byte, int, string, error) {
	if response.Body != nil {
		defer response.Body.Close()
	}
	if contentLength := response.Header.Get("content-length"); contentLength != "" {
		parsed, err := strconv.Atoi(contentLength)
		if err != nil || parsed < 0 {
			return nil, response.StatusCode, "", errors.New("Model pricing response has invalid length")
		}
		if parsed > MaxResponseBytes {
			return nil, response.StatusCode, "", errors.New("Model pricing response is too large")
		}
	}
	var body []byte
	if response.Body != nil {
		limited := io.LimitReader(response.Body, MaxResponseBytes+1)
		var err error
		body, err = io.ReadAll(limited)
		if err != nil {
			return nil, response.StatusCode, "", fmt.Errorf("Model pricing request failed: %w", err)
		}
	}
	if len(body) > MaxResponseBytes {
		return nil, response.StatusCode, "", errors.New("Model pricing response is too large")
	}
	if response.StatusCode == http.StatusNotModified {
		return nil, response.StatusCode, "", nil
	}
	if !utf8.Valid(body) {
		return nil, response.StatusCode, "", errors.New("Model pricing response is not valid UTF-8")
	}
	return body, response.StatusCode, response.Header.Get("etag"), nil
}

// ResponsePayload is the validated shape of one catalogue page.
type ResponsePayload struct {
	Models     []Model
	NextCursor string
}

// ValidateResponse ports validateModelPricingResponse.
func ValidateResponse(body []byte) (ResponsePayload, error) {
	var root map[string]any
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.UseNumber()
	if err := decoder.Decode(&root); err != nil {
		return ResponsePayload{}, fmt.Errorf("Model pricing response returned invalid JSON: %v", err)
	}
	if root == nil {
		return ResponsePayload{}, errors.New("Model pricing pricing response must be an object")
	}
	rawModels, ok := root["models"].([]any)
	if !ok {
		return ResponsePayload{}, errors.New("Model pricing response is missing models")
	}
	models := make([]Model, 0, len(rawModels))
	for index, value := range rawModels {
		model, err := normalizeCatalogueModel(value, fmt.Sprintf("models[%d]", index))
		if err != nil {
			return ResponsePayload{}, err
		}
		models = append(models, model)
	}
	nextCursor := ""
	if value, ok := root["nextCursor"]; ok && value != nil {
		text, ok := value.(string)
		if !ok || text == "" {
			return ResponsePayload{}, errors.New("Model pricing response returned an invalid nextCursor")
		}
		nextCursor = text
	}
	return ResponsePayload{Models: models, NextCursor: nextCursor}, nil
}

// normalizeCachedCatalogue validates a cache file.
func normalizeCachedCatalogue(value any, endpointOrigin string) (Catalogue, error) {
	root, ok := value.(map[string]any)
	if !ok || root == nil {
		return Catalogue{}, errors.New("Model pricing model pricing cache must be an object")
	}
	if schemaVersion, _ := asNumber(root["schemaVersion"]); schemaVersion != CacheSchemaVersion {
		return Catalogue{}, errors.New("Unsupported model pricing cache version")
	}
	cachedOrigin, ok := root["endpointOrigin"].(string)
	if !ok || cachedOrigin == "" {
		return Catalogue{}, errors.New("Model pricing cache endpointOrigin must be a string")
	}
	if EndpointOriginFromEndpoint(cachedOrigin) != cachedOrigin {
		return Catalogue{}, errors.New("Model pricing cache endpoint is invalid")
	}
	if endpointOrigin != "" && cachedOrigin != endpointOrigin {
		return Catalogue{}, errors.New("Model pricing cache endpoint does not match")
	}
	fetchedAt, ok := root["fetchedAt"].(string)
	if !ok || fetchedAt == "" {
		return Catalogue{}, errors.New("Model pricing cache fetchedAt must be a string")
	}
	if _, err := time.Parse(time.RFC3339Nano, fetchedAt); err != nil {
		return Catalogue{}, errors.New("Model pricing cache fetchedAt must be an ISO timestamp")
	}
	etag := ""
	hasETag := false
	if value, ok := root["etag"]; ok && value != nil {
		text, ok := value.(string)
		if !ok || text == "" {
			return Catalogue{}, errors.New("Model pricing cache etag must be a string")
		}
		etag = text
		hasETag = true
	}
	rawModels, ok := root["models"].([]any)
	if !ok {
		return Catalogue{}, errors.New("Model pricing cache is missing models")
	}
	models := make([]Model, 0, len(rawModels))
	for index, value := range rawModels {
		model, err := normalizeCatalogueModel(value, fmt.Sprintf("cache.models[%d]", index))
		if err != nil {
			return Catalogue{}, err
		}
		models = append(models, model)
	}
	if len(models) == 0 {
		return Catalogue{}, errors.New("Model pricing cache did not contain any models")
	}
	if err := assertUniqueModels(models); err != nil {
		return Catalogue{}, err
	}
	return Catalogue{
		Models:         models,
		Source:         "cache",
		EndpointOrigin: cachedOrigin,
		FetchedAt:      fetchedAt,
		ETag:           etag,
		HasETag:        hasETag,
	}, nil
}

// readPricingCache is the disk seam for the catalogue cache. It is a var so the
// memoization tests can count the cache reads a prepare performs; production
// code never replaces it. Swapping a process-global (the tests' wrapping) and
// the prepare memo together assume the pricing package's tests stay
// sequential — the package uses no t.Parallel today. Enabling it must FIRST
// make these three objects per-test (the registered precondition, owned by
// whoever turns t.Parallel on, cost about one test file's refactor):
// readPricingCache (resetPrepareMemo only covers the memo, not the seam
// swap), prepareMemo itself, and PaginationBudget (tests shrink it and restore
// it plainly — round-4 P3-3). A parallel test racing on any of them produces
// cross-test flake, not a caught bug.
var readPricingCache = readPricingCacheFromDisk

func readPricingCacheFromDisk(path, endpointOrigin string, stderr func(string)) (Catalogue, bool) {
	if _, err := os.Stat(path); err != nil {
		return Catalogue{}, false
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		stderr(fmt.Sprintf("TokenBoard model pricing: ignoring invalid cache (%s)", err.Error()))
		return Catalogue{}, false
	}
	var decoded any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&decoded); err != nil {
		stderr(fmt.Sprintf("TokenBoard model pricing: ignoring invalid cache (%s)", err.Error()))
		return Catalogue{}, false
	}
	catalogue, err := normalizeCachedCatalogue(decoded, endpointOrigin)
	if err != nil {
		stderr(fmt.Sprintf("TokenBoard model pricing: ignoring invalid cache (%s)", err.Error()))
		return Catalogue{}, false
	}
	return catalogue, true
}

func writePricingCache(path string, catalogue Catalogue) error {
	models := make([]any, 0, len(catalogue.Models))
	for _, model := range catalogue.Models {
		models = append(models, modelToJSON(model))
	}
	document := map[string]any{
		"schemaVersion":  CacheSchemaVersion,
		"endpointOrigin": catalogue.EndpointOrigin,
		"fetchedAt":      catalogue.FetchedAt,
		"etag":           nil,
		"models":         models,
	}
	if catalogue.HasETag {
		document["etag"] = catalogue.ETag
	}
	return writeJSONAtomically(path, document, 0o600)
}

// StaticCatalogue ports staticModelPricingCatalogue: the bundled overrides
// become the catalogue rows when no network or cache source is usable.
func StaticCatalogue(now time.Time) (Catalogue, error) {
	if now.IsZero() {
		now = time.Now()
	}
	bundled, err := readBundledConfig()
	if err != nil {
		return Catalogue{Source: "static", FetchedAt: now.UTC().Format("2006-01-02T15:04:05.000Z")}, nil
	}
	overrides := readPricingOverrides(bundled)
	models := []Model{}
	for modelID, value := range overrides {
		override, ok := value.(map[string]any)
		if !ok {
			continue
		}
		input, inputOK := finiteNonNegative(override["inputCostPerToken"])
		output, outputOK := finiteNonNegative(override["outputCostPerToken"])
		if !inputOK || !outputOK {
			continue
		}
		cacheRead, hasCacheRead := nullableFiniteNonNegative(override["cacheReadInputTokenCost"])
		cacheWrite, hasCacheWrite := nullableFiniteNonNegative(override["cacheCreationInputTokenCost"])
		contextWindow := 0.0
		if value, ok := safeNonNegativeInteger(override["maxInputTokens"]); ok {
			contextWindow = value
		}
		model := Model{
			Provider:             "static",
			ModelID:              modelID,
			InputCostPerMillion:  input * 1_000_000,
			OutputCostPerMillion: output * 1_000_000,
			ContextWindow:        contextWindow,
			Pricing:              override,
		}
		if hasCacheRead {
			scaled := cacheRead * 1_000_000
			model.CacheReadCostPerMillion = &scaled
		}
		if hasCacheWrite {
			scaled := cacheWrite * 1_000_000
			model.CacheWriteCostPerMillion = &scaled
		}
		if contextWindow > 0 {
			model.MaxInputTokens = &contextWindow
		}
		models = append(models, model)
	}
	return Catalogue{
		Models:    models,
		Source:    "static",
		FetchedAt: now.UTC().Format("2006-01-02T15:04:05.000Z"),
	}, nil
}

func normalizeCatalogueModel(value any, path string) (Model, error) {
	row, ok := value.(map[string]any)
	if !ok || row == nil {
		return Model{}, fmt.Errorf("Model pricing %s must be an object", path)
	}
	provider, ok := row["provider"].(string)
	if !ok || provider == "" {
		return Model{}, fmt.Errorf("Model pricing %s.provider must be a string", path)
	}
	if !providerIDPattern.MatchString(provider) {
		return Model{}, fmt.Errorf("Invalid model pricing provider: %s", provider)
	}
	modelID, ok := row["modelId"].(string)
	if !ok || modelID == "" {
		return Model{}, fmt.Errorf("Model pricing %s.modelId must be a string", path)
	}
	if !isValidModelID(modelID) || controlCharacters.MatchString(modelID) {
		return Model{}, fmt.Errorf("Invalid model pricing model id: %s", strconv.Quote(modelID))
	}
	inputCost, ok := finiteNonNegative(row["inputCostPerMillion"])
	if !ok {
		return Model{}, fmt.Errorf("Model pricing %s.inputCostPerMillion must be a finite non-negative number", path)
	}
	outputCost, ok := finiteNonNegative(row["outputCostPerMillion"])
	if !ok {
		return Model{}, fmt.Errorf("Model pricing %s.outputCostPerMillion must be a finite non-negative number", path)
	}
	cacheRead, hasCacheRead := nullableFiniteNonNegative(row["cacheReadCostPerMillion"])
	if !hasCacheRead && row["cacheReadCostPerMillion"] != nil {
		return Model{}, fmt.Errorf("Model pricing %s.cacheReadCostPerMillion must be a finite non-negative number", path)
	}
	cacheWrite, hasCacheWrite := nullableFiniteNonNegative(row["cacheWriteCostPerMillion"])
	if !hasCacheWrite && row["cacheWriteCostPerMillion"] != nil {
		return Model{}, fmt.Errorf("Model pricing %s.cacheWriteCostPerMillion must be a finite non-negative number", path)
	}
	contextWindow, ok := safeNonNegativeInteger(row["contextWindow"])
	if !ok {
		return Model{}, fmt.Errorf("Model pricing %s.contextWindow must be a non-negative integer", path)
	}
	maxInputTokens, hasMaxInput := nullableSafeNonNegativeInteger(row["maxInputTokens"])
	if !hasMaxInput && row["maxInputTokens"] != nil {
		return Model{}, fmt.Errorf("Model pricing %s.maxInputTokens must be a non-negative integer", path)
	}
	pricingValue := row["pricing"]
	if pricingValue == nil {
		if text, ok := row["pricingJson"].(string); ok {
			var decoded any
			decoder := json.NewDecoder(strings.NewReader(text))
			decoder.UseNumber()
			if err := decoder.Decode(&decoded); err != nil {
				return Model{}, fmt.Errorf("Invalid model pricing pricingJson for %s/%s", provider, modelID)
			}
			pricingValue = decoded
		}
	}
	pricing, ok := pricingValue.(map[string]any)
	if !ok || pricing == nil {
		return Model{}, fmt.Errorf("Missing model pricing object for %s/%s", provider, modelID)
	}
	if err := validateContextPricing(pricing, provider+"/"+modelID); err != nil {
		return Model{}, err
	}
	model := Model{
		Provider:             provider,
		ModelID:              modelID,
		InputCostPerMillion:  inputCost,
		OutputCostPerMillion: outputCost,
		ContextWindow:        contextWindow,
		Pricing:              pricing,
	}
	if hasCacheRead {
		model.CacheReadCostPerMillion = &cacheRead
	}
	if hasCacheWrite {
		model.CacheWriteCostPerMillion = &cacheWrite
	}
	if hasMaxInput {
		model.MaxInputTokens = &maxInputTokens
	}
	return model, nil
}

func assertUniqueModels(models []Model) error {
	seen := map[string]bool{}
	for _, model := range models {
		key := model.Provider + "\x00" + model.ModelID
		if seen[key] {
			return fmt.Errorf("Duplicate model pricing row: %s", key)
		}
		seen[key] = true
	}
	return nil
}

func defaultStateDir() string {
	if dir := strings.TrimSpace(os.Getenv("TOKENBOARD_STATE_DIR")); dir != "" {
		return dir
	}
	if dir := strings.TrimSpace(os.Getenv("TOKENBOARD_CONFIG_DIR")); dir != "" {
		return dir
	}
	if home, err := os.UserHomeDir(); err == nil {
		return filepath.Join(home, ".tokenboard")
	}
	return ".tokenboard"
}

func readBundledConfig() (map[string]any, error) {
	var value any
	decoder := json.NewDecoder(bytes.NewReader(bundledConfig))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	record, ok := value.(map[string]any)
	if !ok || record == nil {
		return nil, errors.New("Model pricing bundled ccusage config must be an object")
	}
	return record, nil
}

// writeJSONAtomically writes compact JSON plus a newline through a temp file
// and an atomic rename, the TS writeJsonAtomically shape.
func writeJSONAtomically(path string, value any, mode os.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	payload, err := json.Marshal(value)
	if err != nil {
		return err
	}
	// The generated config is a pure function of the catalogue, so an unchanged
	// catalogue produces byte-identical output. Rewriting it anyway costs a write plus
	// a rename on every hook run (this file is ~450 KB) and makes the mtime useless as
	// a "did the catalogue move" signal. Skip the write when the bytes already match.
	if existing, err := os.ReadFile(path); err == nil && bytes.Equal(existing, append(payload, '\n')) {
		return nil
	}
	tmp := fmt.Sprintf("%s.tmp-%d-%s", path, os.Getpid(), randomSuffix())
	if err := os.WriteFile(tmp, append(payload, '\n'), mode); err != nil {
		return err
	}
	if err := renameatomic.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func modelToJSON(model Model) map[string]any {
	document := map[string]any{
		"provider":                 model.Provider,
		"modelId":                  model.ModelID,
		"inputCostPerMillion":      model.InputCostPerMillion,
		"outputCostPerMillion":     model.OutputCostPerMillion,
		"cacheReadCostPerMillion":  nil,
		"cacheWriteCostPerMillion": nil,
		"contextWindow":            model.ContextWindow,
		"maxInputTokens":           nil,
		"pricing":                  model.Pricing,
	}
	if model.CacheReadCostPerMillion != nil {
		document["cacheReadCostPerMillion"] = *model.CacheReadCostPerMillion
	}
	if model.CacheWriteCostPerMillion != nil {
		document["cacheWriteCostPerMillion"] = *model.CacheWriteCostPerMillion
	}
	if model.MaxInputTokens != nil {
		document["maxInputTokens"] = *model.MaxInputTokens
	}
	return document
}
