// Package upload mirrors packages/collector/src/upload.ts: the ingest/check
// protocol, batch size 200, transient retry with Retry-After, response
// validation, and the consecutive-failure pause from upload-backoff.ts.
package upload

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
)

const (
	// snapshotBatchSize is 200 per request (batch C3, mirroring the TS collector). The
	// server accepts up to 500 and re-chunks internally at 30 records per D1 transaction,
	// so this only changes round-trip count; 200-row batches were measured on the private
	// Worker (all-changed 1.7 s, all-identical 1.1 s, 100-mixed 2.1 s wall, far below the
	// 30 s timeout).
	snapshotBatchSize       = 200
	transientFetchAttempts  = 3
	defaultRetryDelayMs     = 250
	maxRetryDelayMs         = 5_000
	defaultRequestTimeoutMs = 30_000
	maxRequestTimeoutMs     = 120_000
	// defaultRateLimitDeferral is the floor a rate-limited response without a
	// Retry-After still implies: the server's own ingest limiter advertises a
	// window, so this is the quota case the retry chain must back off from.
	defaultRateLimitDeferral = time.Minute
	// maxDeferralRetryAfter caps the carried floor. The value rides in a state
	// file the scheduler honours; anything past a day is a broken server clock,
	// not an instruction. Mirrors maxDeferralRetryAfterMs in the TS collector.
	maxDeferralRetryAfter = 24 * time.Hour
)

// Config carries what upload needs from the collector configuration.
type Config struct {
	Endpoint    string
	UploadToken string
	// RetryDelayMs overrides the default backoff base (tests set 1). Zero
	// means default.
	RetryDelayMs int
	// RequestTimeoutMs overrides the per-request deadline. Zero means default.
	RequestTimeoutMs int
	// Client nil means http.DefaultClient.
	Client *http.Client
	// Now overrides the clock used for the upload-date window. Zero means the
	// wall clock; tests set it so a fixture date stays inside the window.
	Now time.Time
	// SkipSnapshotCheck posts every row without the /check pre-filter and takes
	// the already-present count from the ingest response's `counts.same`. Opt-in:
	// off until the server's row outcomes have a week of delivery evidence.
	SkipSnapshotCheck bool
	// ClientVersion is the binary's own version, sent with every request so the
	// server can show the installed version per device. Empty means omit.
	ClientVersion string
	// ClientType is the install channel ("binary" or "git") the skill recorded.
	// Empty means omit.
	ClientType string
}

// ExistingSnapshotHash is one row of the /check response.
type ExistingSnapshotHash struct {
	Source       contract.Source `json:"source"`
	UsageDate    string          `json:"usageDate"`
	Model        string          `json:"model"`
	SnapshotHash string          `json:"snapshotHash"`
}

// ServerClock is the server's own time at the moment it answered, paired with
// the local time at that same moment, plus how long the exchange took. It
// exists solely to explain a `stale` verdict: without the server's time there
// is no way to tell a clock fault from a measurement the server already holds
// from another run.
//
// The pairing's error is one-signed. `Date` is truncated to the whole second,
// and the local sample is taken only after the response has travelled the
// return path, so the measured local-minus-server skew is inflated, never
// deflated. Verdict carries that asymmetry: a "behind" reading proves a fault
// without any latency allowance, while "ahead" is claimed only once the skew
// exceeds everything the exchange itself can add.
type ServerClock struct {
	Server time.Time
	Local  time.Time
	// RoundTrip is the measured exchange duration on the local clock, from
	// just before the request was sent to response-header arrival. It bounds
	// the one-way latency the reading is inflated by.
	RoundTrip time.Duration
	Known     bool
}

// ClockVerdict classifies a ServerClock pairing for the stale report.
type ClockVerdict int

const (
	// ClockInBand: the skew is inside what the Date header's truncation and
	// the exchange itself can manufacture; the pairing excludes no fault
	// smaller than Resolution(). A zero or Unknown clock reads in-band: there
	// is nothing to measure.
	ClockInBand ClockVerdict = iota
	// ClockLocalBehind: this machine's clock reads behind the server's by more
	// than the band. This is the one direction that yields a stale verdict — a
	// collectedAt stamped behind the true time looks old to the server — and
	// because the reading's error only inflates the skew, a negative reading
	// can only understate the fault, never invent one.
	ClockLocalBehind
	// ClockLocalAhead: this machine's clock reads ahead of the server's even
	// after allowing for the measured round trip and the Date truncation. A
	// fast clock cannot produce a stale verdict — the server clamps a future
	// collectedAt down to its own receipt time — so this direction discredits
	// the clock as the explanation.
	ClockLocalAhead
)

const (
	// clockBand is the base resolution of the pairing, wider than the Date
	// header's own second because one-way latency also sits between the two
	// samples.
	clockBand = 2 * time.Second
	// clockDateFloor is the worst-case amount the Date header's truncation can
	// inflate the measured skew.
	clockDateFloor = time.Second
)

// Verdict classifies the skew between the paired readings.
func (c ServerClock) Verdict() ClockVerdict {
	skew := c.Local.Sub(c.Server)
	if skew < -clockBand {
		return ClockLocalBehind
	}
	// The reading's error is positive, so a slow response inflates the skew
	// toward "ahead"; require the skew to exceed the band plus every source of
	// that error before blaming a fast local clock.
	if skew > clockBand+clockDateFloor+c.RoundTrip {
		return ClockLocalAhead
	}
	return ClockInBand
}

// Resolution is the size of clock fault the pairing can exclude: the base
// band, the Date header's second of truncation, and the measured round trip,
// which bounds the response-path latency that inflates the reading.
func (c ServerClock) Resolution() time.Duration {
	return clockBand + clockDateFloor + c.RoundTrip
}

// clockFromResponse reads the server's Date header and pairs it with the local
// clock at the moment the response HEADERS arrived. http.TimeFormat is RFC1123
// GMT, which net/http parses; a missing or malformed header is an absent
// reading, never a zero time.
//
// The local sample must come from header arrival, not from after the body has
// been read: a body that takes seconds to arrive would otherwise look like a
// local clock running seconds ahead of the server's. sentAt is sampled just
// before the request is sent; arrivedAt - sentAt is the RoundTrip that bounds
// the one-way latency inflating the reading.
func clockFromResponse(response *http.Response, sentAt, arrivedAt time.Time) ServerClock {
	if response == nil {
		return ServerClock{}
	}
	raw := response.Header.Get("Date")
	if raw == "" {
		return ServerClock{}
	}
	server, err := http.ParseTime(raw)
	if err != nil {
		return ServerClock{}
	}
	roundTrip := arrivedAt.Sub(sentAt)
	if roundTrip < 0 {
		roundTrip = 0
	}
	return ServerClock{Server: server, Local: arrivedAt, RoundTrip: roundTrip, Known: true}
}

// Result reports what one UploadSnapshots call did.
type Result struct {
	Upserted int
	Skipped  int
	// RejectedUsageDates counts snapshots dropped before upload because their
	// usageDate falls outside the server's accepted window.
	RejectedUsageDates int
	// Rejected names the dropped snapshots so the CLI can report which rows
	// went missing, the way the TS uploader does.
	Rejected []RejectedSnapshot
	// Delivered is the set the server accepted or already held (the uploadable
	// rows, minus nothing). The cursor acknowledgement must use this list, not
	// the collection: a row dropped here never reached the server, and
	// acknowledging it would clear its pending entry so it is never retried.
	Delivered []contract.Snapshot
	// Blocked names rows the server rejected with a validation detail. They are
	// neither delivered nor permanently rejected: they stay pending, out of the
	// acknowledgement set, until a later run gets them through.
	Blocked []BlockedSnapshot
	// Withheld names rows that reached the server but were not written without
	// being already present (the `stale`/`unknown`/future outcomes of the
	// response's `outcomes`). Like Blocked they stay pending and must never be
	// acknowledged: a `stale` row means the server holds a *newer* measurement
	// for the key (a clock that ran backwards), and `unknown` means nothing on
	// the row explains the skip — acking either would discard real data.
	Withheld []WithheldSnapshot
}

// WithheldSnapshot is one snapshot the server reported but did not write, with
// the outcome status it gave (mirrors the TS collector's WithheldUploadSnapshot).
type WithheldSnapshot struct {
	Snapshot contract.Snapshot
	Status   string
	// Clock is the server-time measurement from the response that reported
	// this row. Each batch carries its own reading: batches can be seconds or
	// minutes apart and must not borrow one another's clock.
	Clock ServerClock
}

// RejectedSnapshot is one snapshot the upload path dropped because the server
// would reject any batch containing it.
type RejectedSnapshot struct {
	Snapshot contract.Snapshot
	Issue    string
}

// BlockedSnapshot is one snapshot the server rejected with a named validation
// detail (the `error.details` entries of a 400). Unlike Rejected it is not
// permanently unuploadable — the condition may clear (a clock catching up, a
// server-side fix) — so it stays pending in the cursor and must never be
// acknowledged.
type BlockedSnapshot struct {
	Snapshot contract.Snapshot
	Code     string
}

// maxServerNamedRejects mirrors the server's maxIngestErrorDetails: one 400 names
// at most 32 rows (apps/web/app/features/ingest/error-details.ts, one entry per
// bad row). maxIsolationRounds is derived from it so one full batch's worth of
// named rejects can always be drained: ceil(200/32) rounds. A batch that would
// still have named rows after that budget is a misbehaving server, and failing
// (as before) is better than looping; draining matters because a throw aborts
// every later batch in the run — other sources' data — and feeds the 24h pause.
const (
	maxServerNamedRejects = 32
	maxIsolationRounds    = (snapshotBatchSize + maxServerNamedRejects - 1) / maxServerNamedRejects
)

// maxValidationBodyBytes mirrors the TS reader's cap. A 400 body larger than
// this is not one of ours and is treated as having no details.
const maxValidationBodyBytes = 64 * 1024

// validationIssue is one parsed `error.details` entry.
type validationIssue struct {
	Index int
	Code  string
}

// ValidationError is a 400 whose body named the rows it rejected. Callers use
// it to isolate those rows and deliver the rest of the batch.
type ValidationError struct {
	// Kind is "Upload" or "Snapshot check", keeping the pre-existing failure
	// wording: callers and tests classify failures by these strings.
	Kind      string
	Status    int
	Snapshots []validationIssue
	Keys      []validationIssue
}

func (e *ValidationError) Error() string {
	return fmt.Sprintf("%s failed with status %d", e.Kind, e.Status)
}

// parseValidationDetailPath accepts exactly the paths the server's whitelist
// emits: `<root>.<n>` or `<root>.<n>.<field>`, root being snapshots or keys.
func parseValidationDetailPath(path string) (root string, index int, ok bool) {
	parts := strings.Split(path, ".")
	if len(parts) != 2 && len(parts) != 3 {
		return "", 0, false
	}
	if parts[0] != "snapshots" && parts[0] != "keys" {
		return "", 0, false
	}
	parsed, err := strconv.Atoi(parts[1])
	if err != nil || parsed < 0 {
		return "", 0, false
	}
	return parts[0], parsed, true
}

// parseValidationError reads a bounded 400 body and turns it into a
// ValidationError, or returns the plain status error when the body carries no
// usable details (an old server, a proxy, a non-JSON body).
func parseValidationError(response *http.Response, kind string) error {
	plain := fmt.Errorf("%s failed with status %d", kind, response.StatusCode)
	body, err := io.ReadAll(io.LimitReader(response.Body, maxValidationBodyBytes+1))
	if err != nil || len(body) > maxValidationBodyBytes {
		return plain
	}
	var payload struct {
		Error struct {
			Details []struct {
				Path string `json:"path"`
				Code string `json:"code"`
			} `json:"details"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return plain
	}
	validation := &ValidationError{Kind: kind, Status: response.StatusCode}
	seenSnapshots := map[int]bool{}
	seenKeys := map[int]bool{}
	for _, detail := range payload.Error.Details {
		root, index, ok := parseValidationDetailPath(detail.Path)
		if !ok {
			continue
		}
		code := detail.Code
		if code == "" {
			code = "invalid-value"
		}
		switch root {
		case "snapshots":
			if seenSnapshots[index] {
				continue
			}
			seenSnapshots[index] = true
			validation.Snapshots = append(validation.Snapshots, validationIssue{Index: index, Code: code})
		case "keys":
			if seenKeys[index] {
				continue
			}
			seenKeys[index] = true
			validation.Keys = append(validation.Keys, validationIssue{Index: index, Code: code})
		}
	}
	if len(validation.Snapshots) == 0 && len(validation.Keys) == 0 {
		return plain
	}
	return validation
}

// SnapshotHash is the dedup identity the server stores and compares:
// SHA-256 over Snapshot.HashPayload's exact bytes.
func SnapshotHash(snapshot contract.Snapshot) string {
	sum := sha256.Sum256([]byte(snapshot.HashPayload()))
	return hex.EncodeToString(sum[:])
}

// UploadSnapshots filters snapshots through /check (when the server supports
// it) and posts the changed ones in batches of 200. An empty input still
// posts one empty ingest batch, matching the TS collector's keep-alive
// semantics; if every batch came back unchanged, one empty batch is posted
// too.
func UploadSnapshots(ctx context.Context, config Config, snapshots []contract.Snapshot, client *http.Client) (Result, error) {
	if client == nil {
		client = config.Client
	}
	if client == nil {
		client = http.DefaultClient
	}
	if len(snapshots) == 0 {
		batch, err := uploadBatch(ctx, config, nil, client)
		if err != nil {
			return Result{}, err
		}
		return Result{Upserted: batch.upserted, Withheld: batch.withheld}, nil
	}

	// The server rejects a whole batch when any snapshot's usageDate falls outside
	// [MinUploadIsoDate, today+1], and the client cannot retry its way out of that: the
	// date is a property of the row, not of the request. Left in, one such row fails the
	// batch it lands in on every run, and five consecutive non-transient failures pause
	// uploads for 24 hours — a single bad date taking the whole machine offline.
	//
	// Dropping it here is not a silent downgrade: the count comes back on Result, and a
	// snapshot the server can never accept is not data this run could have delivered.
	now := config.Now
	if now.IsZero() {
		now = time.Now()
	}
	uploadable := make([]contract.Snapshot, 0, len(snapshots))
	rejected := 0
	rejectedDetails := make([]RejectedSnapshot, 0)
	for _, snapshot := range snapshots {
		if issue := contract.UploadIsoDateIssue(snapshot.UsageDate, now); issue != "" {
			rejected++
			rejectedDetails = append(rejectedDetails, RejectedSnapshot{Snapshot: snapshot, Issue: issue})
			continue
		}
		uploadable = append(uploadable, snapshot)
	}

	var result Result
	result.RejectedUsageDates = rejected
	result.Rejected = rejectedDetails
	if len(uploadable) == 0 {
		// Nothing left to send. The empty batch is not posted: unlike the no-snapshots
		// case above, this run did have rows and the server has nothing to say about
		// them that the count does not already.
		result.Delivered = uploadable
		return result, nil
	}

	blocked := make(map[contract.Snapshot]bool)
	withheldSet := make(map[contract.Snapshot]bool)
	uploaded := false
	for _, batch := range chunk(uploadable, snapshotBatchSize) {
		// /check is a pre-filter, not part of the delivery contract: with
		// SkipSnapshotCheck the whole batch is posted and the ingest response's
		// `same` count keeps the skipped reporting identical.
		checked := filterResult{snapshots: batch}
		if !config.SkipSnapshotCheck {
			var err error
			checked, err = filterChanged(ctx, config, batch, client)
			if err != nil {
				return Result{}, err
			}
		}
		result.Skipped += checked.skipped
		if len(checked.snapshots) == 0 {
			continue
		}
		batchResult, blockedRows, withheldRows, err := uploadBatchWithIsolation(ctx, config, checked.snapshots, client)
		if err != nil {
			return Result{}, err
		}
		result.Upserted += batchResult.upserted
		result.Skipped += batchResult.same
		for _, row := range blockedRows {
			blocked[row.Snapshot] = true
			result.Blocked = append(result.Blocked, row)
		}
		for _, row := range withheldRows {
			withheldSet[row.Snapshot] = true
			result.Withheld = append(result.Withheld, row)
		}
		uploaded = true
	}
	if !uploaded {
		batch, err := uploadBatch(ctx, config, nil, client)
		if err != nil {
			return Result{}, err
		}
		result.Upserted += batch.upserted
		result.Withheld = append(result.Withheld, batch.withheld...)
	}
	// Every uploadable row reached the server or already sat there — except the
	// ones the server named as rejected (blocked) and the ones it reported but did
	// not write without explaining they are already present (withheld). Both stay
	// pending and unacknowledged.
	result.Delivered = make([]contract.Snapshot, 0, len(uploadable))
	for _, snapshot := range uploadable {
		if blocked[snapshot] || withheldSet[snapshot] {
			continue
		}
		result.Delivered = append(result.Delivered, snapshot)
	}
	return result, nil
}

// uploadBatchWithIsolation posts one batch, and on a 400 that names rows,
// removes exactly those rows and re-sends the rest — at most
// maxIsolationRounds times. Rows the server named come back as Blocked; rows it
// reported but did not write (stale/unknown/future outcomes) come back as
// Withheld. Any other error (no usable details, a non-validation failure,
// rounds exhausted) fails the upload as it would have before.
func uploadBatchWithIsolation(
	ctx context.Context, config Config, snapshots []contract.Snapshot, client *http.Client,
) (batchOutcome, []BlockedSnapshot, []WithheldSnapshot, error) {
	send := snapshots
	blocked := make([]BlockedSnapshot, 0)
	withheld := make([]WithheldSnapshot, 0)
	for round := 0; ; round++ {
		batch, err := uploadBatch(ctx, config, send, client)
		if err == nil {
			return batch, blocked, append(withheld, batch.withheld...), nil
		}
		var validation *ValidationError
		if !errors.As(err, &validation) || round >= maxIsolationRounds {
			return batchOutcome{}, blocked, withheld, err
		}
		removed := map[int]bool{}
		for _, issue := range validation.Snapshots {
			if issue.Index < len(send) {
				removed[issue.Index] = true
				blocked = append(blocked, BlockedSnapshot{Snapshot: send[issue.Index], Code: issue.Code})
			}
		}
		if len(removed) == 0 {
			return batchOutcome{}, blocked, withheld, err
		}
		kept := make([]contract.Snapshot, 0, len(send)-len(removed))
		for index, snapshot := range send {
			if !removed[index] {
				kept = append(kept, snapshot)
			}
		}
		if len(kept) == 0 {
			return batchOutcome{}, blocked, withheld, nil
		}
		send = kept
	}
}

// batchOutcome is what one posted batch reports back: rows written, rows the
// server already held (`counts.same`, zero from a server without counts), and
// the rows it did not write without explaining them as present.
type batchOutcome struct {
	upserted int
	same     int
	withheld []WithheldSnapshot
}

type filterResult struct {
	snapshots []contract.Snapshot
	skipped   int
}

func filterChanged(ctx context.Context, config Config, snapshots []contract.Snapshot, client *http.Client) (filterResult, error) {
	// The check keys are parallel to the snapshots; when the server rejects a
	// key, only that key is dropped and re-checked around. A dropped key simply
	// does not appear in `existing`, so its snapshot stays in the changed set —
	// the ingest isolation decides whether it is blocked.
	keys := make([]map[string]string, 0, len(snapshots))
	for _, snapshot := range snapshots {
		keys = append(keys, map[string]string{
			"source":    string(snapshot.Source),
			"usageDate": snapshot.UsageDate,
			"model":     snapshot.Model,
		})
	}
	var existing []ExistingSnapshotHash
	for round := 0; ; round++ {
		var unsupported bool
		var err error
		existing, unsupported, err = fetchExistingHashes(ctx, config, keys, client)
		if err == nil {
			if unsupported {
				return filterResult{snapshots: snapshots}, nil
			}
			break
		}
		var validation *ValidationError
		if !errors.As(err, &validation) || round == maxIsolationRounds {
			return filterResult{}, err
		}
		removed := map[int]bool{}
		for _, issue := range validation.Keys {
			if issue.Index < len(keys) {
				removed[issue.Index] = true
			}
		}
		if len(removed) == 0 {
			return filterResult{}, err
		}
		kept := make([]map[string]string, 0, len(keys)-len(removed))
		for index, key := range keys {
			if !removed[index] {
				kept = append(kept, key)
			}
		}
		keys = kept
		if len(keys) == 0 {
			return filterResult{snapshots: snapshots}, nil
		}
	}
	hashes := make(map[string]string, len(existing))
	for _, row := range existing {
		hashes[contract.SnapshotKey(row.Source, row.UsageDate, row.Model)] = row.SnapshotHash
	}
	var changed []contract.Snapshot
	result := filterResult{}
	for _, snapshot := range snapshots {
		if hashes[contract.SnapshotKey(snapshot.Source, snapshot.UsageDate, snapshot.Model)] == SnapshotHash(snapshot) {
			result.skipped++
			continue
		}
		changed = append(changed, snapshot)
	}
	result.snapshots = changed
	return result, nil
}

// fetchExistingHashes returns unsupported=true for 404/405/501, which the TS
// collector treats as "server predates /check; upload everything".
func fetchExistingHashes(ctx context.Context, config Config, keys []map[string]string, client *http.Client) ([]ExistingSnapshotHash, bool, error) {
	if len(keys) == 0 {
		return nil, false, nil
	}
	body, err := json.Marshal(map[string]any{"keys": keys})
	if err != nil {
		return nil, false, err
	}
	response, err := postWithRetries(ctx, config, config.Endpoint+"/check", body, client, parseCheckResponse)
	if err != nil {
		return nil, false, err
	}
	if response.unsupported {
		return nil, true, nil
	}
	return response.existing, false, nil
}

func uploadBatch(
	ctx context.Context, config Config, snapshots []contract.Snapshot, client *http.Client,
) (batchOutcome, error) {
	// A nil slice would marshal as `null`, but the server (and the TS
	// collector) expect `[]` for the empty keep-alive batch.
	if snapshots == nil {
		snapshots = []contract.Snapshot{}
	}
	body, err := json.Marshal(map[string]any{"snapshots": snapshots})
	if err != nil {
		return batchOutcome{}, err
	}
	response, err := postWithRetries(ctx, config, config.Endpoint, body, client, parseUploadResponse)
	if err != nil {
		return batchOutcome{}, err
	}
	if !response.outcomesPresent {
		// An old server writes at most one row per posted one; a larger count cannot
		// have happened, and this path acknowledges every row.
		if response.upserted > len(snapshots) {
			return batchOutcome{}, fmt.Errorf("Upload returned invalid response")
		}
		same, err := validateCountsWithoutOutcomes(response, len(snapshots))
		if err != nil {
			return batchOutcome{}, err
		}
		return batchOutcome{upserted: response.upserted, same: same}, nil
	}
	// The outcomes array names every row this batch did not write, so every posted
	// row is accounted for exactly once. Enforcing that closes the one path where a
	// contradictory response could ack a row nobody vouched for: an in-range outcome
	// for one row plus a bogus index for another.
	if response.upserted+len(response.outcomes) != len(snapshots) {
		return batchOutcome{}, fmt.Errorf("Upload returned invalid response")
	}
	same, err := validateCounts(response, len(snapshots), response.outcomes)
	if err != nil {
		return batchOutcome{}, err
	}
	seen := make(map[int]bool, len(response.outcomes))
	withheld := make([]WithheldSnapshot, 0, len(response.outcomes))
	for _, outcome := range response.outcomes {
		// The outcome indexes the array this batch posted; an index outside it or a
		// repeat of one is a contract breakage, and withholding (or acknowledging)
		// an unnamed row would be a guess.
		if outcome.Index >= len(snapshots) || seen[outcome.Index] {
			return batchOutcome{}, fmt.Errorf("Upload returned invalid response")
		}
		seen[outcome.Index] = true
		if deliveredOutcomeStatuses[outcome.Status] {
			continue
		}
		withheld = append(withheld, WithheldSnapshot{Snapshot: snapshots[outcome.Index], Status: outcome.Status, Clock: response.clock})
	}
	return batchOutcome{upserted: response.upserted, same: same, withheld: withheld}, nil
}

// validateCountsWithoutOutcomes checks counts from a response that named no rows.
// Written/same/protected rows are deliverable, but a stale/unknown tally cannot be
// withheld precisely -- no outcome names the row -- so acknowledging it would discard
// that measurement; refusing the response keeps the batch pending instead. The sum
// identity stays strict here for the same reason: a shortfall, whether from a known
// withheld status or one this client does not know, means rows this response cannot
// name. The TS collector applies the same rule.
func validateCountsWithoutOutcomes(response parsedResponse, posted int) (int, error) {
	if !response.countsPresent {
		return 0, nil
	}
	counts := response.counts
	if counts.received != posted ||
		counts.written != response.upserted ||
		counts.written+counts.same+counts.protected+counts.stale+counts.unknown != counts.received ||
		counts.stale > 0 ||
		counts.unknown > 0 {
		return 0, fmt.Errorf("Upload returned invalid response")
	}
	return counts.same, nil
}

// validateCounts checks the optional per-status tallies against the batch it
// describes. A contradictory tally is as untrustworthy as a contradictory
// outcome; an absent one is an old server and reports zero already-present rows.
// The known statuses may sum to less than `received` when a newer server reports
// a status this client does not know yet: those rows are still named by the
// outcomes, withheld by the caller, and retried, so only an over-count is
// contradictory here. (validateCountsWithoutOutcomes stays strict: without
// outcomes no row can be named, so any unaccounted tally must refuse the
// response.)
func validateCounts(response parsedResponse, posted int, outcomes []rowOutcome) (int, error) {
	if !response.countsPresent {
		return 0, nil
	}
	counts := response.counts
	if counts.received != posted ||
		counts.written != response.upserted ||
		counts.written+counts.same+counts.protected+counts.stale+counts.unknown > counts.received {
		return 0, fmt.Errorf("Upload returned invalid response")
	}
	// The tallies must name the same statuses the row-level outcomes do. A tally that
	// is internally consistent but disagrees with them would let one row count both as
	// withheld and as already present.
	tallies := map[string]int{}
	for _, outcome := range outcomes {
		tallies[outcome.Status]++
	}
	if counts.same != tallies["same"] ||
		counts.protected != tallies["protected"] ||
		counts.stale != tallies["stale"] ||
		counts.unknown != tallies["unknown"] {
		return 0, fmt.Errorf("Upload returned invalid response")
	}
	return counts.same, nil
}

type parsedResponse struct {
	upserted int
	outcomes []rowOutcome
	// clock is the server's own time at response time, captured from the Date
	// header. Diagnostic only.
	clock ServerClock
	// outcomesPresent distinguishes an old server that omits `outcomes` from one that
	// emitted it: the absent field means "deliver everything", while an emitted array
	// must account for every posted row.
	outcomesPresent bool
	existing        []ExistingSnapshotHash
	unsupported     bool
	// counts and countsPresent carry the per-status tallies; absent from old
	// servers, whose response the client accepts as before.
	counts        uploadCounts
	countsPresent bool
}

type uploadCounts struct {
	received, written, same, protected, stale, unknown int
}

// rowOutcome is one entry of the ingest response's `outcomes` array, addressed by
// its index in the array that batch posted.
type rowOutcome struct {
	Index  int
	Status string
}

// deliveredOutcomeStatuses mirrors the server's classifier (`repository/outcomes.ts`
// `IngestRowStatus`): the outcomes that mean "the server holds this measurement".
// Anything else — stale, unknown, or a status added by a newer server — withholds the
// row, because acknowledging a row the server did not write discards it for good.
// TestOutcomeStatusesMirrorTheServer checks this set against the TS source.
var deliveredOutcomeStatuses = map[string]bool{"same": true, "protected": true}

type responseParser func(*http.Response) (parsedResponse, error)

// decodeExactlyOne decodes a single JSON value and requires the body to end
// there. json.Decoder.Decode stops after the first value and reports success
// with anything trailing it, so `{"upserted":1}garbage` would pass here while
// the TS side's JSON.parse rejects it — a body the server never produced, or a
// proxy injecting one, would be booked as a successful upload. The token after
// the value must be io.EOF for the body to count as one document.
func decodeExactlyOne(decoder *json.Decoder, payload any) error {
	if err := decoder.Decode(payload); err != nil {
		return err
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		if err == nil {
			return errors.New("unexpected trailing content after the JSON response")
		}
		return err
	}
	return nil
}

func parseCheckResponse(response *http.Response) (parsedResponse, error) {
	if response.StatusCode == 404 || response.StatusCode == 405 || response.StatusCode == 501 {
		return parsedResponse{unsupported: true}, nil
	}
	if response.StatusCode == http.StatusBadRequest {
		return parsedResponse{}, parseValidationError(response, "Snapshot check")
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return parsedResponse{}, fmt.Errorf("Snapshot check failed with status %d", response.StatusCode)
	}
	var payload struct {
		Existing []ExistingSnapshotHash `json:"existing"`
	}
	if err := decodeExactlyOne(json.NewDecoder(response.Body), &payload); err != nil {
		// The cause is preserved (%w): a body read the per-attempt deadline
		// cut short must stay recognizable as a timeout so it classifies as
		// transient instead of masquerading as a contract breakage.
		return parsedResponse{}, fmt.Errorf("Snapshot check returned invalid response: %w", err)
	}
	// The TS validator requires Array.isArray(value.existing); a missing key
	// is a contract breakage, not an empty history — treating it as empty
	// would silently re-upload everything.
	if payload.Existing == nil {
		return parsedResponse{}, fmt.Errorf("Snapshot check returned invalid response")
	}
	for _, row := range payload.Existing {
		// The bound is in UTF-16 units, like the snapshot schema and TS's
		// `value.length`; a byte count would reject a valid CJK id that is
		// inside the limit.
		if !contract.IsValidIsoDate(row.UsageDate) || row.Model == "" ||
			contract.UTF16Length(row.Model) > contract.MaxUsageModelNameLength || !snapshotHashPattern.MatchString(row.SnapshotHash) ||
			!contract.IsValidSource(string(row.Source)) {
			return parsedResponse{}, fmt.Errorf("Snapshot check returned invalid response")
		}
	}
	return parsedResponse{existing: payload.Existing}, nil
}

func parseUploadResponse(response *http.Response) (parsedResponse, error) {
	if response.StatusCode == http.StatusBadRequest {
		// A validation 400 names the rejected rows; the caller isolates them and
		// re-sends the rest instead of failing the whole batch.
		return parsedResponse{}, parseValidationError(response, "Upload")
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return parsedResponse{}, fmt.Errorf("Upload failed with status %d", response.StatusCode)
	}
	// Decoded through a map, not a struct: encoding/json matches struct fields
	// case-insensitively, so `{"outcomes":null,"Outcomes":[]}` would resolve last-wins
	// in a struct and hide the null. Keys are read exactly, and a case variant of a
	// field this parser reads is a contract breakage (the TS parser sees two distinct
	// keys there and rejects the null).
	var payload map[string]json.RawMessage
	if err := decodeExactlyOne(json.NewDecoder(response.Body), &payload); err != nil {
		return parsedResponse{}, fmt.Errorf("Upload returned invalid response: %w", err)
	}
	if err := rejectCaseAliasedKeys(payload, "upserted", "outcomes", "counts"); err != nil {
		return parsedResponse{}, err
	}
	var upserted *int
	if raw, ok := payload["upserted"]; ok {
		if err := json.Unmarshal(raw, &upserted); err != nil {
			return parsedResponse{}, fmt.Errorf("Upload returned invalid response")
		}
	}
	if upserted == nil || *upserted < 0 {
		return parsedResponse{}, fmt.Errorf("Upload returned invalid response")
	}
	outcomes := make([]rowOutcome, 0)
	// The absent field means "old server, deliver everything"; an emitted value —
	// including `null` — must carry a well-formed array.
	rawOutcomes, outcomesPresent := payload["outcomes"]
	if outcomesPresent {
		var rawEntries []json.RawMessage
		if err := json.Unmarshal(rawOutcomes, &rawEntries); err != nil || rawEntries == nil {
			return parsedResponse{}, fmt.Errorf("Upload returned invalid response")
		}
		for _, rawEntry := range rawEntries {
			var entry map[string]json.RawMessage
			if err := json.Unmarshal(rawEntry, &entry); err != nil {
				return parsedResponse{}, fmt.Errorf("Upload returned invalid response")
			}
			if err := rejectCaseAliasedKeys(entry, "index", "status"); err != nil {
				return parsedResponse{}, err
			}
			var index *int
			if raw, ok := entry["index"]; ok {
				if err := json.Unmarshal(raw, &index); err != nil {
					return parsedResponse{}, fmt.Errorf("Upload returned invalid response")
				}
			}
			var status *string
			if raw, ok := entry["status"]; ok {
				if err := json.Unmarshal(raw, &status); err != nil {
					return parsedResponse{}, fmt.Errorf("Upload returned invalid response")
				}
			}
			if index == nil || *index < 0 || status == nil || *status == "" {
				return parsedResponse{}, fmt.Errorf("Upload returned invalid response")
			}
			outcomes = append(outcomes, rowOutcome{Index: *index, Status: *status})
		}
	}
	rawCounts, countsPresent := payload["counts"]
	counts, countsPresent, err := parseUploadCounts(rawCounts, countsPresent)
	if err != nil {
		return parsedResponse{}, err
	}
	return parsedResponse{
		upserted:        *upserted,
		outcomes:        outcomes,
		outcomesPresent: outcomesPresent,
		counts:          counts,
		countsPresent:   countsPresent,
	}, nil
}

// parseUploadCounts reads the optional tallies. Every field must be a
// non-negative integer and no case variant of a field name may appear.
func parseUploadCounts(raw json.RawMessage, present bool) (uploadCounts, bool, error) {
	if !present {
		return uploadCounts{}, false, nil
	}
	var payload map[string]json.RawMessage
	if err := json.Unmarshal(raw, &payload); err != nil || payload == nil {
		return uploadCounts{}, false, fmt.Errorf("Upload returned invalid response")
	}
	names := []string{"received", "written", "same", "protected", "stale", "unknown"}
	if err := rejectCaseAliasedKeys(payload, names...); err != nil {
		return uploadCounts{}, false, err
	}
	read := func(name string) (int, error) {
		rawValue, ok := payload[name]
		if !ok {
			return 0, fmt.Errorf("Upload returned invalid response")
		}
		var value *int
		if err := json.Unmarshal(rawValue, &value); err != nil || value == nil || *value < 0 {
			return 0, fmt.Errorf("Upload returned invalid response")
		}
		return *value, nil
	}
	var counts uploadCounts
	for _, field := range []struct {
		name string
		dest *int
	}{
		{"received", &counts.received},
		{"written", &counts.written},
		{"same", &counts.same},
		{"protected", &counts.protected},
		{"stale", &counts.stale},
		{"unknown", &counts.unknown},
	} {
		value, err := read(field.name)
		if err != nil {
			return uploadCounts{}, false, err
		}
		*field.dest = value
	}
	return counts, true, nil
}

// rejectCaseAliasedKeys refuses a key that differs from one of the exact names only by
// case: a struct or case-insensitive lookup could otherwise let the alias win and
// conceal what the exact key said.
func rejectCaseAliasedKeys(payload map[string]json.RawMessage, names ...string) error {
	for key := range payload {
		for _, name := range names {
			if key != name && strings.EqualFold(key, name) {
				return fmt.Errorf("Upload returned invalid response")
			}
		}
	}
	return nil
}

var snapshotHashPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)

// postWithRetries mirrors fetchWithRetries: up to three attempts, retrying
// transport errors and the transient statuses (408/429/5xx), honoring
// Retry-After capped at 5s. The per-attempt deadline covers body consumption
// too, matching the TS deadline around fetch plus consumeResponse.
func postWithRetries(ctx context.Context, config Config, url string, body []byte, client *http.Client, parse responseParser) (parsedResponse, error) {
	var lastErr error
	// The server's own floor, kept across attempts (the strictest, i.e. largest,
	// report wins) and carried out on the final failure so the CLI can persist it.
	var resumeAfter time.Duration
	for attempt := 0; attempt < transientFetchAttempts; attempt++ {
		// sentAt pairs with arrivedAt below: the span is the measured round
		// trip that bounds the one-way latency inflating the clock reading.
		sentAt := time.Now()
		response, cancel, err := postOnce(ctx, config, url, body, client)
		if err != nil {
			lastErr = err
			if attempt < transientFetchAttempts-1 {
				sleepWithContext(ctx, retryDelay(nil, attempt, config.RetryDelayMs))
			}
			continue
		}
		// `Do` returns once the response HEADERS are read, so this is the local
		// instant that pairs with the response's Date header. Sampling it here
		// (rather than after the body is parsed) keeps a slow body off the
		// clock comparison.
		arrivedAt := time.Now()
		if isRetryableStatus(response.StatusCode) {
			if floor := retryAfterFloor(response, time.Now()); floor > resumeAfter {
				resumeAfter = floor
			}
			drainAndClose(response)
			cancel()
			if attempt == transientFetchAttempts-1 {
				return parsedResponse{}, statusError(url, response.StatusCode, resumeAfter)
			}
			sleepWithContext(ctx, retryDelay(response, attempt, config.RetryDelayMs))
			continue
		}
		parsed, err := consumeParsed(response, cancel, parse, sentAt, arrivedAt)
		if err != nil {
			// A body read the deadline cut short is a timeout — a transport
			// failure the TS side retries, not a contract breakage. It is
			// reported in the TS RequestTimeoutError shape so it classifies
			// as transient (exit 75).
			if timedOut := requestDeadlineExceeded(ctx, config, err); timedOut != nil {
				lastErr = timedOut
				if attempt < transientFetchAttempts-1 {
					sleepWithContext(ctx, retryDelay(nil, attempt, config.RetryDelayMs))
				}
				continue
			}
			// A well-formed response with an unexpected body is a contract
			// breakage, not a transient condition: no retry, like the TS
			// ResponseParsingError path.
			return parsedResponse{}, err
		}
		return parsed, nil
	}
	if lastErr != nil {
		// A run that ended on a transport error still learned a floor from an earlier
		// rate-limited attempt; dropping it would let the scheduled chain retry before
		// the server asked. The message and unwrapping stay the transport error's, so
		// transient classification is unchanged.
		if resumeAfter > 0 {
			return parsedResponse{}, &floorCarrier{err: lastErr, retryAfter: resumeAfter}
		}
		return parsedResponse{}, lastErr
	}
	return parsedResponse{}, errors.New("upload: retries exhausted")
}

// consumeParsed runs the parser and drains the body inside the per-attempt
// deadline. cancel must only fire after the body is fully consumed: a cancel
// before the read would surface large or slow responses as spurious
// canceled-read parse failures instead of timeouts.
func consumeParsed(response *http.Response, cancel context.CancelFunc, parse responseParser, sentAt, arrivedAt time.Time) (parsedResponse, error) {
	defer cancel()
	parsed, err := parse(response)
	// The Date header is the server's own clock at the moment it answered, and
	// `arrivedAt` is the local clock at the moment its headers arrived. Pairing
	// them is what lets the CLI tell a clock fault from a measurement the
	// server already holds; sentAt makes the exchange duration measurable so
	// the verdict can allow for the latency inflating the reading.
	parsed.clock = clockFromResponse(response, sentAt, arrivedAt)
	drainAndClose(response)
	return parsed, err
}

// requestDeadlineExceeded reports the TS-shaped timeout error when err was
// caused by the per-attempt deadline (and not the caller's context). The
// wording matches RequestTimeoutError so IsTransientNetworkError's
// "request timed out" pattern sees it and the scheduled runner retries.
func requestDeadlineExceeded(parent context.Context, config Config, err error) error {
	if !errors.Is(err, context.DeadlineExceeded) || parent.Err() != nil {
		return nil
	}
	return fmt.Errorf("TokenBoard request timed out after %dms", requestTimeoutMs(config))
}

// clientMetadataPlatform maps GOOS onto the Node spelling the device page labels
// (windows → win32); every other value passes through unchanged.
func clientMetadataPlatform(goos string) string {
	if goos == "windows" {
		return "win32"
	}
	return goos
}

func setClientMetadataHeaders(request *http.Request, config Config) {
	if config.ClientVersion != "" {
		request.Header.Set("x-tokenboard-client-version", config.ClientVersion)
	}
	request.Header.Set("x-tokenboard-client-platform", clientMetadataPlatform(runtime.GOOS))
	request.Header.Set("x-tokenboard-client-arch", runtime.GOARCH)
	if config.ClientType != "" {
		request.Header.Set("x-tokenboard-client-type", config.ClientType)
	}
}

func postOnce(ctx context.Context, config Config, url string, body []byte, client *http.Client) (*http.Response, context.CancelFunc, error) {
	timeoutMs := requestTimeoutMs(config)
	requestCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	request, err := http.NewRequestWithContext(requestCtx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		cancel()
		return nil, nil, err
	}
	request.Header.Set("authorization", "Bearer "+config.UploadToken)
	request.Header.Set("content-type", "application/json")
	// The client's own account of what it runs on. Advisory metadata: the server stores
	// what it recognises and ignores the rest, so nothing here can fail an upload. The
	// platform uses Node's spelling because the device page maps that form to a label.
	setClientMetadataHeaders(request, config)
	// The upload carries the bearer token, and Go's redirect policy only drops the
	// Authorization header when the *host* changes — a same-host redirect to another port
	// keeps it, which hands the credential to whatever is listening there. The pricing
	// fetcher already refuses redirects outright; upload does the same. The client is
	// cloned so a caller's own transport and settings survive.
	redirectClient := *client
	redirectClient.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	response, err := redirectClient.Do(request)
	if err != nil {
		cancel()
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
			return nil, nil, fmt.Errorf("TokenBoard request timed out after %dms", timeoutMs)
		}
		return nil, nil, err
	}
	return response, cancel, nil
}

// requestTimeoutMs resolves the per-request deadline: the Config override
// first, then TOKENBOARD_FETCH_TIMEOUT_MS (strictly positive digits, like
// the TS env check), capped at two minutes, else the 30s default.
var positiveDigitsPattern = regexp.MustCompile(`^[1-9]\d*$`)

// maxSafeInteger is JavaScript's Number.MAX_SAFE_INTEGER. TS rejects a larger
// timeout value outright (Number.isSafeInteger), so a value past it falls back
// to the default instead of being capped; parsing it here would silently pick
// a different deadline for the same input.
const maxSafeInteger = 1<<53 - 1

func requestTimeoutMs(config Config) int {
	if config.RequestTimeoutMs > 0 {
		return min(config.RequestTimeoutMs, maxRequestTimeoutMs)
	}
	if raw := strings.TrimSpace(os.Getenv("TOKENBOARD_FETCH_TIMEOUT_MS")); raw != "" && positiveDigitsPattern.MatchString(raw) {
		if parsed, err := strconv.Atoi(raw); err == nil && int64(parsed) <= maxSafeInteger {
			return min(parsed, maxRequestTimeoutMs)
		}
	}
	return defaultRequestTimeoutMs
}

func isRetryableStatus(status int) bool {
	switch status {
	case http.StatusRequestTimeout, http.StatusTooManyRequests,
		http.StatusInternalServerError, http.StatusBadGateway,
		http.StatusServiceUnavailable, http.StatusGatewayTimeout:
		return true
	}
	return false
}

// StatusError is the transient status failure ("Upload failed with status 429"). It
// carries the server's own retry floor: the in-process retry only sleeps up to
// maxRetryDelayMs of it, so the CLI persists the rest for the scheduled runner.
type StatusError struct {
	message    string
	RetryAfter time.Duration
}

func (e *StatusError) Error() string { return e.message }

// floorCarrier attaches an earlier attempt's server floor to the transport error that
// ended the run. It wraps rather than replaces: the message and the error chain stay
// the transport error's.
type floorCarrier struct {
	err        error
	retryAfter time.Duration
}

func (e *floorCarrier) Error() string { return e.err.Error() }
func (e *floorCarrier) Unwrap() error { return e.err }

// ReadRetryAfter reports the server floor carried by a retryable-status failure, or by
// a transport failure that ended a run which saw one earlier.
func ReadRetryAfter(err error) (time.Duration, bool) {
	var status *StatusError
	if errors.As(err, &status) && status.RetryAfter > 0 {
		return status.RetryAfter, true
	}
	var carrier *floorCarrier
	if errors.As(err, &carrier) && carrier.retryAfter > 0 {
		return carrier.retryAfter, true
	}
	return 0, false
}

func statusError(url string, status int, retryAfter time.Duration) error {
	message := fmt.Sprintf("Upload failed with status %d", status)
	if strings.HasSuffix(url, "/check") {
		message = fmt.Sprintf("Snapshot check failed with status %d", status)
	}
	return &StatusError{message: message, RetryAfter: retryAfter}
}

// retryAfterNumberPrefix matches the leading number Number.parseFloat reads,
// which is how the TS collector parses Retry-After. A value like "120s" means
// 120 seconds there; rejecting the suffix here would fall back to a shorter
// window than the server asked for.
var retryAfterNumberPrefix = regexp.MustCompile(`^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`)

func parseRetryAfterNumber(value string) (float64, bool) {
	prefix := retryAfterNumberPrefix.FindString(strings.TrimSpace(value))
	if prefix == "" {
		return 0, false
	}
	seconds, err := strconv.ParseFloat(prefix, 64)
	if err != nil || math.IsNaN(seconds) || math.IsInf(seconds, 0) {
		return 0, false
	}
	return seconds, true
}

// retryAfterFloor parses Retry-After uncapped (within the one-day sanity cap): what the
// server asked for, not what the in-process retry is willing to sleep. A bare 429 gets
// the rate-window default; other retryable statuses without the header get no floor.
func retryAfterFloor(response *http.Response, now time.Time) time.Duration {
	if response != nil {
		header := strings.TrimSpace(response.Header.Get("Retry-After"))
		if header != "" {
			if seconds, ok := parseRetryAfterNumber(header); ok && seconds >= 0 {
				if maxSeconds := float64(maxDeferralRetryAfter) / float64(time.Second); seconds >= maxSeconds {
					return maxDeferralRetryAfter
				}
				return time.Duration(seconds * float64(time.Second))
			}
			if until, err := http.ParseTime(header); err == nil {
				delay := until.Sub(now)
				if delay < 0 {
					delay = 0
				}
				return min(delay, maxDeferralRetryAfter)
			}
		}
		if response.StatusCode == http.StatusTooManyRequests {
			return defaultRateLimitDeferral
		}
	}
	return 0
}

func retryDelay(response *http.Response, attempt, configuredMs int) time.Duration {
	if response != nil {
		if header := response.Header.Get("Retry-After"); header != "" {
			// Numeric seconds parse like the TS side's Number.parseFloat: a
			// leading number wins even with a trailing unit ("120s"), so both
			// clients honour the same server window. Dates the server sends in
			// any other form still fall back to http.ParseTime; unlike the TS
			// side's Date.parse, an unrecognized form drops to the default
			// backoff instead.
			if seconds, ok := parseRetryAfterNumber(header); ok && seconds >= 0 {
				// Clamp the seconds before converting: `seconds * 1e9` as a
				// float past ~9.2e9 seconds overflows time.Duration's int64 and
				// wraps negative, and the min() below would then sleep for an
				// already-negative duration — an immediate retry on the one
				// header value that asked for the longest wait. The cap is 5s,
				// so anything at or past it takes the cap verbatim.
				if maxSeconds := float64(maxRetryDelayMs) / 1000; seconds >= maxSeconds {
					return maxRetryDelayMs * time.Millisecond
				}
				return time.Duration(seconds * float64(time.Second))
			}
			if until, err := http.ParseTime(header); err == nil {
				delay := time.Until(until)
				if delay < 0 {
					delay = 0
				}
				return min(delay, maxRetryDelayMs*time.Millisecond)
			}
		}
	}
	base := defaultRetryDelayMs
	if configuredMs >= 0 && configuredMs != 0 {
		base = configuredMs
	}
	if configuredMs == 0 {
		if parsed, ok := contract.ParseInt(os.Getenv("TOKENBOARD_FETCH_RETRY_DELAY_MS")); ok && parsed >= 0 {
			base = parsed
		}
	}
	// Clamp before shifting: the result is capped below anyway, and an
	// oversized base would overflow base<<attempt into a negative duration,
	// turning the backoff into an immediate retry.
	if base > maxRetryDelayMs {
		base = maxRetryDelayMs
	}
	delay := base << attempt
	return min(time.Duration(delay)*time.Millisecond, maxRetryDelayMs*time.Millisecond)
}

func sleepWithContext(ctx context.Context, d time.Duration) {
	if d <= 0 {
		return
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

func chunk(snapshots []contract.Snapshot, size int) [][]contract.Snapshot {
	var batches [][]contract.Snapshot
	for start := 0; start < len(snapshots); start += size {
		end := min(start+size, len(snapshots))
		batches = append(batches, snapshots[start:end])
	}
	return batches
}

func drainAndClose(response *http.Response) {
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
}

// Backoff pause state, mirroring upload-backoff.ts.

const (
	uploadFailurePauseThreshold = 5
	uploadFailurePauseMs        = 24 * time.Hour
	backoffFileName             = "upload-backoff.json"
)

// BackoffState is one source's persisted consecutive-failure record (a v2
// `sources.<name>` entry).
type BackoffState struct {
	ConsecutiveFailures int    `json:"consecutiveFailures"`
	LastErrorSummary    string `json:"lastErrorSummary"`
	PausedUntil         string `json:"pausedUntil,omitempty"`
}

// backoffFile is the on-disk shape: versioned per-source entries, plus the
// pre-v2 flat fields that are still honoured until their pause expires.
type backoffFile struct {
	Version int                     `json:"version,omitempty"`
	Sources map[string]backoffEntry `json:"sources,omitempty"`
	// Legacy v1 fields. They carry no source attribution, so they are never
	// migrated onto a source: they keep pausing every source until their
	// pause expires, then a later write drops them.
	LegacyFailures *float64 `json:"consecutiveFailures,omitempty"`
	LegacySummary  *string  `json:"lastErrorSummary,omitempty"`
	LegacyPaused   string   `json:"pausedUntil,omitempty"`
}

// backoffEntry mirrors BackoffState with the loader's float gate so a
// hostile `consecutiveFailures` cannot wrap negative through int conversion.
type backoffEntry struct {
	ConsecutiveFailures *float64 `json:"consecutiveFailures"`
	LastErrorSummary    *string  `json:"lastErrorSummary"`
	PausedUntil         string   `json:"pausedUntil"`
}

func (entry backoffEntry) state() BackoffState {
	state := BackoffState{LastErrorSummary: "", PausedUntil: entry.PausedUntil}
	if entry.LastErrorSummary != nil {
		state.LastErrorSummary = *entry.LastErrorSummary
	}
	if entry.ConsecutiveFailures != nil {
		state.ConsecutiveFailures = clampFailureCount(*entry.ConsecutiveFailures)
	}
	return state
}

// clampFailureCount guards the int conversion: int(1e30) is
// implementation-defined and wraps to a negative on amd64/arm64, which would
// silently stop the pause from ever engaging again. Every value at or past
// the threshold pauses alike, so the exact count beyond it does not matter.
func clampFailureCount(failures float64) int {
	if failures < 0 || math.IsNaN(failures) {
		return 0
	}
	if failures > uploadFailurePauseThreshold {
		return uploadFailurePauseThreshold
	}
	return int(failures)
}

// loadBackoffFile reads the state file; any read or parse problem yields nil
// (absent state), matching the TS loader's fail-open behaviour.
func loadBackoffFile(stateDir string) *backoffFile {
	data, err := os.ReadFile(filepath.Join(stateDir, backoffFileName))
	if err != nil {
		return nil
	}
	var file backoffFile
	if json.Unmarshal(data, &file) != nil {
		return nil
	}
	return &file
}

func parsePausedUntil(value string, now time.Time) (string, bool) {
	if value == "" {
		return "", false
	}
	until, err := time.Parse(time.RFC3339, value)
	if err != nil || !until.After(now) {
		return "", false
	}
	return value, true
}

// pauseLaterThan compares two valid pause timestamps. String order is not
// enough: Go writes RFC3339Nano (fractional part variable-length) and the TS
// collector writes toISOString (always .000Z), so equal instants can spell
// differently and mixed files must still order correctly.
func pauseLaterThan(left, right string) bool {
	leftTime, leftErr := time.Parse(time.RFC3339, left)
	rightTime, rightErr := time.Parse(time.RFC3339, right)
	if leftErr != nil {
		return false
	}
	if rightErr != nil {
		return true
	}
	return leftTime.After(rightTime)
}

// LoadBackoff reads the legacy (pre-v2) flat pause record; nil when the file
// has no complete flat record. Kept for the v1 compatibility tests and the
// status surface; per-source state goes through IsPaused.
func LoadBackoff(stateDir string) *BackoffState {
	file := loadBackoffFile(stateDir)
	if file == nil || file.LegacyFailures == nil || file.LegacySummary == nil {
		return nil
	}
	return &BackoffState{
		ConsecutiveFailures: clampFailureCount(*file.LegacyFailures),
		LastErrorSummary:    *file.LegacySummary,
		PausedUntil:         file.LegacyPaused,
	}
}

// IsPaused reports an active pause window for the source, or false when
// uploads may proceed. A legacy flat pause still covers every source (that is
// what it did before the split); a v2 pause covers only its own source.
func IsPaused(stateDir string, source string, now time.Time) (string, bool) {
	file := loadBackoffFile(stateDir)
	if file == nil {
		return "", false
	}
	pausedUntil, paused := "", false
	if entry, exists := file.Sources[source]; exists {
		pausedUntil, paused = parsePausedUntil(entry.PausedUntil, now)
	}
	if legacy, ok := parsePausedUntil(file.LegacyPaused, now); ok {
		if !paused || pauseLaterThan(legacy, pausedUntil) {
			pausedUntil, paused = legacy, true
		}
	}
	return pausedUntil, paused
}

// RecordFailure counts one non-transient upload failure for the source and
// pauses that source for a day once five accumulate. Pending snapshots stay in
// the cursor, so pausing loses nothing. A failed write is returned, not
// swallowed: the caller reports it the way the TS collector does, and a silent
// failure would leave the run claiming a pause that was never persisted.
func RecordFailure(stateDir string, source string, uploadErr error, now time.Time) (BackoffState, error) {
	file := loadBackoffFile(stateDir)
	if file == nil {
		file = &backoffFile{}
	}
	if file.Sources == nil {
		file.Sources = map[string]backoffEntry{}
	}
	previous := 0
	if entry, exists := file.Sources[source]; exists {
		// A v2 entry is the only thing that carries over. The legacy count is
		// deliberately not inherited: it cannot be attributed to this source,
		// and inheriting it could pause a healthy source on its first failure.
		previous = clampFailureCount(valueOrZero(entry.ConsecutiveFailures))
	}
	state := BackoffState{
		ConsecutiveFailures: previous + 1,
		LastErrorSummary:    Summarize(uploadErr),
	}
	if state.ConsecutiveFailures >= uploadFailurePauseThreshold {
		state.PausedUntil = now.Add(uploadFailurePauseMs).UTC().Format(time.RFC3339Nano)
	}
	file.Sources[source] = backoffEntry{
		ConsecutiveFailures: float64Ptr(float64(state.ConsecutiveFailures)),
		LastErrorSummary:    &state.LastErrorSummary,
		PausedUntil:         state.PausedUntil,
	}
	file.Version = 2
	dropExpiredLegacy(file, now)
	return state, writeBackoffFile(stateDir, file)
}

// RecordSuccess clears the source's entry. The legacy flat fields go only once
// their pause has expired; while it is active they still pause every source,
// and dropping them early would lift a machine-wide pause nobody asked to lift.
//
// The removal goes through renameatomic.Remove, whose bounded retry covers a
// transient Windows sharing violation. A failure that survives the retries is
// returned rather than swallowed: the stale count would otherwise trip the
// 24-hour pause on the next non-transient failure even though this upload
// succeeded, and nothing would have said so.
func RecordSuccess(stateDir string, source string) error {
	file := loadBackoffFile(stateDir)
	if file == nil {
		return nil
	}
	delete(file.Sources, source)
	dropExpiredLegacy(file, time.Now())
	if len(file.Sources) == 0 && file.LegacyFailures == nil && file.LegacySummary == nil {
		if err := renameatomic.Remove(filepath.Join(stateDir, backoffFileName)); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	file.Version = 2
	return writeBackoffFile(stateDir, file)
}

func dropExpiredLegacy(file *backoffFile, now time.Time) {
	if file.LegacyPaused != "" {
		if _, active := parsePausedUntil(file.LegacyPaused, now); active {
			return
		}
	}
	file.LegacyFailures = nil
	file.LegacySummary = nil
	file.LegacyPaused = ""
}

func valueOrZero(value *float64) float64 {
	if value == nil {
		return 0
	}
	return *value
}

func float64Ptr(value float64) *float64 { return &value }

func writeBackoffFile(stateDir string, file *backoffFile) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(file, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(stateDir, fmt.Sprintf("%s.tmp-go-%d-%s", backoffFileName, os.Getpid(), randomHexSuffix()))
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	if err := renameatomic.Rename(tmp, filepath.Join(stateDir, backoffFileName)); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// randomHexSuffix keeps two writers' temp files apart even when a pid is
// recycled, matching the TS backoff writer's `${pid}-${hex}` temp name.
func randomHexSuffix() string {
	var buf [4]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf[:])
}

// Summarize truncates an error message to 200 characters with an ellipsis,
// the same shape the TS backoff stores. The cut counts runes, not bytes:
// slicing bytes could split a multi-byte character and store invalid UTF-8
// (the TS side slices UTF-16 units; the two differ only for astral-plane
// characters in a display-only field). URLs are reduced to their origin
// first — this string is persisted, and a transport error's full URL may
// carry query parameters that do not belong in a long-lived file.
func Summarize(uploadErr error) string {
	message := RedactURLs(uploadErr.Error())
	runes := []rune(message)
	if len(runes) > 200 {
		return string(runes[:197]) + "…"
	}
	return message
}

var urlPattern = regexp.MustCompile(`https?://[^\s"'<>]+`)

// RedactURLs rewrites every http(s) URL in the message down to its scheme,
// host and port. Credentials and query strings are dropped; anything that
// fails to parse keeps its path-free prefix rather than the raw text.
func RedactURLs(message string) string {
	return urlPattern.ReplaceAllStringFunc(message, func(raw string) string {
		// Trailing punctuation is sentence structure, not URL.
		trimmed := strings.TrimRight(raw, ".,;:!?)]}")
		trailer := raw[len(trimmed):]
		parsed, err := url.Parse(trimmed)
		if err != nil || parsed.Host == "" {
			return "https://<redacted>" + trailer
		}
		return parsed.Scheme + "://" + parsed.Host + trailer
	})
}
