package routing

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
	"github.com/MisonL/TokenBoard/clients/go/internal/urlorigin"
)

// This file owns the two vocabularies the whole feature shares - the diagnostic
// counter names and the gateway presence states - plus the one function allowed
// to write routing-diagnostics.json. Both stage 1 (the daily bypass mount) and
// stage 2 (the sync upload path, hooks included) report through it, so the
// spelling of a counter exists in exactly one place, as the design demands: the
// example in the spec, the Go writer and status.mjs must not drift apart.
//
// The write side is the privacy boundary. status.mjs only passes whitelisted
// fields through, but a diagnostic file gets pasted into issue reports, and an
// unreadable notify-style reader would reprint whatever a writer put there, so
// nothing outside the whitelist is ever serialized here.

// Counter names. Stage 1 emits only the subset the bypass detection produces
// (the ledger-side and entry-side ones); state-*, pinned, retired and the rest
// appear once stage 2 writes rename state. Declaring the full set now is what
// keeps the two stages on one spelling.
const (
	CounterScanned             = "scanned"
	CounterJoinHit             = "join-hit"
	CounterNoMsgID             = "no-msgid"
	CounterAmbiguous           = "ambiguous"
	CounterNameInvalid         = "name-invalid"
	CounterReqMissing          = "req-missing"
	CounterNoopSamePrice       = "noop-same-price"
	CounterSharedID            = "shared-id"
	CounterClassConflict       = "class-conflict"
	CounterRenamed             = "renamed"
	CounterPricedToUnpriced    = "priced-to-unpriced"
	CounterUnpricedToPriced    = "unpriced-to-priced"
	CounterGroupName           = "group-name"
	CounterConflict            = "conflict"
	CounterTargetPriceDelta    = "target-choice-price-delta"
	CounterPinned              = "pinned"
	CounterPinnedOrphan        = "pinned-orphan"
	CounterOrphanSkipped       = "orphan-skipped"
	CounterRetired             = "retired"
	CounterBelowBound          = "below-bound"
	CounterLockBusy            = "lock-busy"
	CounterLedgerBudget        = "ledger-budget"
	CounterLedgerTruncated     = "ledger-truncated"
	CounterSemanticsMismatch   = "semantics-mismatch"
	CounterColumnsMissing      = "columns-missing"
	CounterCollisionSkipped    = "collision-skipped"
	CounterScopedSkipped       = "scoped-skipped"
	CounterLedgerAbsent        = "ledger-absent"
	CounterLedgerUnreadable    = "ledger-unreadable"
	CounterLedgerOwnerMismatch = "ledger-owner-mismatch"
	CounterStateMissing        = "state-missing"
	CounterStateLost           = "state-lost"
	CounterStateUnreadable     = "state-unreadable"
	CounterStateUnwritable     = "state-unwritable"
	CounterStateFull           = "state-full"
)

// Ledger names are the keys of the presence map: one entry per gateway family,
// so "no gateway installed" and "installed but unreadable" stay distinguishable
// instead of both showing as zero rows.
const (
	LedgerMagpie   = "magpie"
	LedgerCCSwitch = "cc-switch"
)

// Status booleans that the spec lets the file carry. They are state flags, not
// counters: they describe how the rename state was built.
const (
	FlagBoundsReconstructed = "boundsReconstructed"
	FlagWatermarkHint       = "watermark-hint"
	FlagStateFull           = "state-full"
)

// The three maps below are the closed key sets of the persisted file. The writer
// validates every value it emits and nothing else, so these are what stop a caller
// from turning a key into a free-text channel: the file is read by status.mjs and
// pasted into issue reports, and a key that can be any string is a key that will one
// day carry a candidate root name (spec L242) or a counter someone invented (spec L62
// forbids the two spellings it names). Adding a member of each family means adding it
// here as well - an unlisted key is dropped, not silently passed through.
var (
	// counterNames is the spec's authoritative list (L195), spelled once. A count
	// that is not here is a typo, and `would-rename`/`priced->unpriced` are the
	// examples the design calls out as wrong.
	counterNames = map[string]bool{
		CounterScanned: true, CounterJoinHit: true, CounterNoMsgID: true,
		CounterAmbiguous: true, CounterNameInvalid: true, CounterReqMissing: true,
		CounterNoopSamePrice: true, CounterSharedID: true, CounterClassConflict: true,
		CounterRenamed: true, CounterPricedToUnpriced: true, CounterUnpricedToPriced: true,
		CounterGroupName: true, CounterConflict: true, CounterTargetPriceDelta: true,
		CounterPinned: true, CounterPinnedOrphan: true, CounterOrphanSkipped: true,
		CounterRetired: true, CounterBelowBound: true, CounterLockBusy: true,
		CounterLedgerBudget: true, CounterLedgerTruncated: true, CounterSemanticsMismatch: true,
		CounterColumnsMissing: true, CounterCollisionSkipped: true, CounterScopedSkipped: true,
		CounterLedgerAbsent: true, CounterLedgerUnreadable: true, CounterLedgerOwnerMismatch: true,
		CounterStateMissing: true, CounterStateLost: true, CounterStateUnreadable: true,
		CounterStateUnwritable: true, CounterStateFull: true,
	}

	// ledgerNames is every key the presence map may hold. It is deliberately not
	// derived from a value check: `SetPresence(index.RootName, index.Presence)` is the
	// easiest mistake a caller can make, because the index exposes the root name
	// beside the presence and the spec prints them adjacently
	// (`magpie=ok(xdg-config)`), while the root name is terminal-only.
	ledgerNames = map[string]bool{
		LedgerMagpie:   true,
		LedgerCCSwitch: true,
	}

	// flagNames is every status boolean the file may carry.
	flagNames = map[string]bool{
		FlagBoundsReconstructed: true,
		FlagWatermarkHint:       true,
		FlagStateFull:           true,
	}
)

// Presence is the availability of one gateway ledger. The three words are the
// only ones allowed: absent is "no ledger found", unreadable is "found it but
// could not open or parse it", ok covers everything else, including an installed
// gateway with logging switched off (which reads as ok with zero rows).
type Presence string

const (
	PresenceAbsent     Presence = "absent"
	PresenceUnreadable Presence = "unreadable"
	PresenceOK         Presence = "ok"
)

// Error categories. Filesystem and database errors quote absolute paths, and the
// ledger lives under the user's home directory, so an error never reaches the
// file as text: only one of these five words does.
const (
	CategoryNotFound   = "not-found"
	CategoryPermission = "permission"
	CategoryParse      = "parse"
	CategorySchemaOld  = "schema-old"
	CategoryBusy       = "busy"
)

// maxPersistedModels is the cap on model names in the file. They are the single
// exception to the "no ledger field values" rule, because the same string is
// already the model name in a snapshot; the cap and the name validation keep it
// from turning into an uploaded copy of the user's whole configuration.
const maxPersistedModels = 20

// diagnosticsRetention is how long per-day buckets survive. status.mjs reads the
// newest bucket that has data, so the file is a rolling week, not a history.
const diagnosticsRetention = 7 * 24 * time.Hour

// hookWriteMinInterval is the hook path's extra throttle. A hook runs per event
// (measured 91 minutes of hook work per day on this machine) and re-reading a
// 260k-line ledger costs a second, so a hook round may not rewrite the file
// inside this window unless it saw an event category it had not seen before.
const hookWriteMinInterval = 60 * time.Second

const diagnosticsFileName = "routing-diagnostics.json"
const diagnosticsVersion = 1

// Diagnostics is one round's report. The fields are exported so a caller that
// already has a map can fill them in, and the setters exist so a caller that
// does not can accumulate without nil checks.
//
// Nothing here may hold a path, an id, or a ledger field value: Errors is a list
// of error values precisely because the writer reduces each to a category, and
// TopModels is validated and capped at the same point. The terminal-only fields
// the spec names (the agent distribution, the candidate root name, the ids total,
// the full unpriced list) are deliberately absent from this type, so they cannot
// be persisted by accident.
type Diagnostics struct {
	Counts   map[string]int
	Presence map[string]Presence
	Flags    map[string]bool
	// TopModels is in the caller's ranking order; the writer truncates.
	TopModels []string
	Errors    []error
}

// NewDiagnostics returns an empty report, ready for the setters.
func NewDiagnostics() *Diagnostics {
	return &Diagnostics{}
}

// AddCount accumulates one counter. A zero or negative increment is ignored, so
// a caller can pass a count it does not have without creating a zero line.
func (d *Diagnostics) AddCount(name string, value int) {
	if d == nil || value <= 0 {
		return
	}
	if d.Counts == nil {
		d.Counts = map[string]int{}
	}
	d.Counts[name] += value
}

// AddCounts merges a loader's counters into the report. Each ledger reports its
// own presence, so two absent gateways legitimately add up to ledger-absent=2.
func (d *Diagnostics) AddCounts(counts map[string]int) {
	if d == nil {
		return
	}
	for name, value := range counts {
		d.AddCount(name, value)
	}
}

// AddLoaderCounts merges a ledger loader's counters with one exception:
// `req-missing`. That counter is defined per join entry (spec L195 lists it
// beside the per-entry `no-msgid`), while the loader accumulates it per ledger
// row, including rows no claude entry ever joins. Both stages therefore count
// the entry-level value themselves as they consult candidates - the stage-1
// join loop in detect.go, the resolver's consult path in resolve.go - and
// copying the loader's per-row tally through AddCounts would report two
// different quantities under one name (round 38, T-A F2b).
func (d *Diagnostics) AddLoaderCounts(counts map[string]int) {
	if d == nil {
		return
	}
	for name, value := range counts {
		if name == CounterReqMissing {
			continue
		}
		d.AddCount(name, value)
	}
}

// SetPresence records one gateway's availability.
func (d *Diagnostics) SetPresence(ledger string, presence Presence) {
	if d == nil || ledger == "" {
		return
	}
	if d.Presence == nil {
		d.Presence = map[string]Presence{}
	}
	d.Presence[ledger] = presence
}

// SetFlag records a status boolean. A false flag is dropped rather than written.
func (d *Diagnostics) SetFlag(name string, value bool) {
	if d == nil || name == "" {
		return
	}
	if d.Flags == nil {
		d.Flags = map[string]bool{}
	}
	if !value {
		delete(d.Flags, name)
		return
	}
	d.Flags[name] = true
}

// AddModel appends a model name to the top list. Validation and the cap happen
// at write time so an over-long name can never be persisted by any caller.
func (d *Diagnostics) AddModel(name string) {
	if d == nil {
		return
	}
	d.TopModels = append(d.TopModels, name)
}

// AddError records a failure for categorization. A nil error is not an event.
func (d *Diagnostics) AddError(err error) {
	if d == nil || err == nil {
		return
	}
	d.Errors = append(d.Errors, err)
}

// isEmpty reports that a round produced nothing worth recording. A read-only
// command or a clean no-op run must not create the file at all.
func (d Diagnostics) isEmpty() bool {
	return len(d.counts()) == 0 && len(d.presence()) == 0 && len(d.flags()) == 0 &&
		len(d.models()) == 0 && len(d.categories()) == 0
}

// The five accessors below are the single place the whitelist is applied: the
// writer and the change comparison both go through them, so a value that cannot
// be written can never make the file look changed either.

func (d Diagnostics) counts() map[string]int {
	if len(d.Counts) == 0 {
		return nil
	}
	out := make(map[string]int, len(d.Counts))
	for name, value := range d.Counts {
		if value <= 0 || !counterNames[name] {
			continue
		}
		out[name] = value
	}
	return out
}

func (d Diagnostics) presence() map[string]string {
	if len(d.Presence) == 0 {
		return nil
	}
	out := make(map[string]string, len(d.Presence))
	for ledger, value := range d.Presence {
		// Key and value are two separate gates on purpose: the key must be a ledger
		// family, the value one of the three states.
		if !ledgerNames[ledger] || !isPresence(value) {
			continue
		}
		out[ledger] = string(value)
	}
	return out
}

func (d Diagnostics) flags() map[string]bool {
	if len(d.Flags) == 0 {
		return nil
	}
	out := make(map[string]bool, len(d.Flags))
	for name, value := range d.Flags {
		if !value || !flagNames[name] {
			continue
		}
		out[name] = true
	}
	return out
}

// models validates and caps the name list, preserving the caller's ranking.
func (d Diagnostics) models() []string {
	if len(d.TopModels) == 0 {
		return nil
	}
	out := make([]string, 0, maxPersistedModels)
	for _, name := range d.TopModels {
		trimmed, ok := ValidModelName(name)
		if !ok {
			continue
		}
		out = append(out, trimmed)
		if len(out) == maxPersistedModels {
			break
		}
	}
	return out
}

// categories reduces every error to one whitelist word, de-duplicated and sorted
// so a repeated round with the same failure does not look like a change.
func (d Diagnostics) categories() []string {
	if len(d.Errors) == 0 {
		return nil
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(d.Errors))
	for _, err := range d.Errors {
		category := ErrorCategory(err)
		if category == "" || seen[category] {
			continue
		}
		seen[category] = true
		out = append(out, category)
	}
	sort.Strings(out)
	if len(out) == 0 {
		return nil
	}
	return out
}

func isPresence(value Presence) bool {
	switch value {
	case PresenceAbsent, PresenceUnreadable, PresenceOK:
		return true
	}
	return false
}

// IsLedgerCategory reports whether name is one of the five error words the file
// may hold. Anything else - including the empty string - is not a category.
func IsLedgerCategory(name string) bool {
	switch name {
	case CategoryNotFound, CategoryPermission, CategoryParse, CategorySchemaOld, CategoryBusy:
		return true
	}
	return false
}

// ErrorCategory reduces an error to one whitelist word. It never returns input
// text: the classification works on error identities first and on a fixed keyword
// table second, so an unrecognised message still collapses to a word instead of
// becoming a channel for the path or the vendor body that came with it.
//
// Anything that is not recognisably a missing file, a permission refusal, a busy
// resource or a stale schema is reported as a parse problem. That is a deliberate
// catch-all: dropping the event entirely would hide a failure that stage 1 exists
// to count, and the five words are the whole vocabulary the file may contain.
func ErrorCategory(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, fs.ErrNotExist) {
		return CategoryNotFound
	}
	// Permission before busy: renameatomic treats EPERM as a transient rename
	// collision, but an EPERM on open is a refusal, not a race.
	if errors.Is(err, fs.ErrPermission) {
		return CategoryPermission
	}
	if renameatomic.IsBusy(err) {
		return CategoryBusy
	}
	text := strings.ToLower(err.Error())
	switch {
	case strings.Contains(text, "permission"), strings.Contains(text, "operation not permitted"),
		strings.Contains(text, "access is denied"):
		return CategoryPermission
	case strings.Contains(text, "no such file"), strings.Contains(text, "does not exist"),
		strings.Contains(text, "not found"):
		return CategoryNotFound
	case strings.Contains(text, "no such table"), strings.Contains(text, "no such column"),
		strings.Contains(text, "schema"):
		return CategorySchemaOld
	case strings.Contains(text, "busy"), strings.Contains(text, "locked"),
		strings.Contains(text, "temporarily unavailable"), strings.Contains(text, "being used"):
		return CategoryBusy
	default:
		return CategoryParse
	}
}

// persistedBucket is the on-disk shape of one endpoint/day report. updatedAt is
// excluded from the change comparison, so a repeated identical round leaves the
// file byte for byte alone.
type persistedBucket struct {
	UpdatedAt string            `json:"updatedAt"`
	Counts    map[string]int    `json:"counts,omitempty"`
	Presence  map[string]string `json:"presence,omitempty"`
	Flags     map[string]bool   `json:"flags,omitempty"`
	TopModels []string          `json:"topModels,omitempty"`
	Errors    []string          `json:"errors,omitempty"`
}

// persistedFile is endpoint -> run date -> bucket. The endpoint is the
// normalized origin, never a token, so a machine that syncs to two servers (the
// live one and a loopback test database) keeps two independent readings.
type persistedFile struct {
	Version     int                                   `json:"version"`
	LastWriteAt string                                `json:"lastWriteAt"`
	Endpoints   map[string]map[string]persistedBucket `json:"endpoints,omitempty"`
}

func (b persistedBucket) withoutTimestamp() persistedBucket {
	b.UpdatedAt = ""
	return b
}

func (d Diagnostics) toBucket(now time.Time) persistedBucket {
	return persistedBucket{
		UpdatedAt: now.UTC().Format(time.RFC3339Nano),
		Counts:    d.counts(),
		Presence:  d.presence(),
		Flags:     d.flags(),
		TopModels: d.models(),
		Errors:    d.categories(),
	}
}

// diagnosticsRunDate folds a round's instant onto the bucket date it is filed
// under. Writer and gate must share this folding: the day gate reads back the
// bucket the writer wrote, and a divergence (say, folding on the user's
// timezone on one side) makes the gate look up a bucket the writer could never
// produce - the gate would silently always miss and the day rule would exist
// only in the comments.
func diagnosticsRunDate(now time.Time) string {
	return now.UTC().Format("2006-01-02")
}

// diagnosticsPartitionKey reduces the caller's endpoint to the origin used as the
// file's first-level key. The design says the partition key carries no token, but
// nothing else in the repo enforces that on this value: the CLI's own gate
// (internal/cli/endpoint.go) checks only scheme, host and loopback, so
// `https://user:tok@host/ingest` is a perfectly valid endpoint that would otherwise
// land a credential in a file meant to be pasted into issues. Running the value
// through urlorigin.Origin drops userinfo, path and query, which also merges the
// spellings of one server into one bucket instead of splitting the evidence.
//
// An empty endpoint is the documented empty bucket and passes through: a report that
// belongs to no server still has exactly one home, and refusing it would push a
// caller to invent a key. Anything that is not empty must be a real origin, because a
// value that does not parse is not evidence of a server - it is a token or a path
// someone concatenated, and it must not be persisted nor echoed back.
func diagnosticsPartitionKey(endpoint string) (string, error) {
	value := strings.TrimSpace(endpoint)
	if value == "" {
		return "", nil
	}
	parsed, err := url.Parse(value)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", errors.New("routing diagnostics: endpoint partition key is not an origin")
	}
	origin, err := urlorigin.Origin(parsed)
	if err != nil {
		return "", errors.New("routing diagnostics: endpoint partition key has an unusable host")
	}
	return origin, nil
}

// DiagnosticsHasLedgerEvidence answers the stage-1 day gate's question (spec
// L63, final review C1): does the (endpoint, run date) bucket already carry
// evidence on at least one ledger family? Evidence is a presence of `ok` or
// `unreadable` - the gateway is there and its shape is on record, so a second
// full detection the same day would refine nothing. A bucket that saw both
// families `absent` is NOT evidence: with the C2 short circuit those rounds
// are cheap directory probes, and re-running them is how a gateway installed
// mid-day shows up on the very next sync.
//
// The read is deliberately fail-open. A missing file, an unparseable one, a
// version this reader does not know, an unusable partition value, or a bucket
// that names no known ledger family all answer false - no evidence, run the
// detection - because the observability surface losing one extra round is
// smaller than it going silent for a retention window on a damaged file. The
// error is returned for callers that want to tell "no bucket" from "unreadable
// file"; it is never a skip signal, and a (false, error) answer must not
// suppress detection. Values outside the writer's three presence words (an
// edited file) do not count as evidence either: re-detecting is cheap, trusting
// hand-edited bytes is not.
//
// The endpoint goes through the writer's own partition key, never its raw
// text: buckets are keyed by origin, so `https://user:tok@host/ingest` and
// `https://host/ingest` look up the same bucket - the same rule that keeps a
// credential out of this file in the first place.
func DiagnosticsHasLedgerEvidence(stateDir, endpoint string, now time.Time) (bool, error) {
	file, err := loadDiagnosticsFile(stateDir)
	if err != nil {
		return false, err
	}
	origin, err := diagnosticsPartitionKey(endpoint)
	if err != nil {
		return false, err
	}
	bucket, ok := file.Endpoints[origin][diagnosticsRunDate(now)]
	if !ok {
		return false, nil
	}
	for _, ledger := range []string{LedgerMagpie, LedgerCCSwitch} {
		switch Presence(bucket.Presence[ledger]) {
		case PresenceOK, PresenceUnreadable:
			return true, nil
		}
	}
	return false, nil
}

// WriteDiagnostics persists one round into routing-diagnostics.json. It is the
// only writer of that file, shared by the stage-1 daily mount and the stage-2
// sync path (hooks included), because the stage-2-only categories (lock-busy,
// state-full) can only be produced there.
//
// Semantics, all of them required by the design:
//   - merge-on-write: the file is re-read and only this endpoint/day bucket is
//     updated, so an earlier bucket or another endpoint is never clobbered. Within
//     that bucket the merge is per key: every counter/presence/flag this round
//     produced carries its new value, and keys the round did not produce are
//     inherited from the stored bucket. Both stages share one bucket and each
//     emits only its own subset of the closed key set (spec L62), so a whole-bucket
//     replacement would erase exactly the stage-2-only evidence - state-full,
//     lock-busy - that the design promises to keep visible when the round that
//     erased it is the stage-1 daily mount (round 38, T-D c);
//   - an unchanged report is dropped - equality is judged on the merged bucket, so
//     a replayed round still counts as no change - and the hook path additionally
//     waits hookWriteMinInterval unless it saw a new event category;
//   - buckets older than diagnosticsRetention are pruned on every write;
//   - the write is a 0600 temp file plus an atomic rename inside the 0700 state
//     directory.
//
// A failure is reported as exactly one path-free stderr line and returned. The
// caller must not print it again. Diagnostics is an observability surface, so no
// caller may let this error affect an upload.
func WriteDiagnostics(stateDir, endpoint string, d Diagnostics, hook bool, now time.Time) error {
	if d.isEmpty() {
		// A round with nothing to say does not create the file: a read-only
		// command must not leave a diagnostics file behind.
		return nil
	}
	origin, keyErr := diagnosticsPartitionKey(endpoint)
	if keyErr != nil {
		reportDiagnosticsFailure(keyErr)
		return keyErr
	}
	if stateDir == "" {
		// Nothing to report to: the caller resolves the directory with
		// state.ResolveDir and passes it in, so an empty one is a wiring failure.
		// It is reported like any other write failure, in the same words. Without
		// this guard an empty path resolves to "." and the caller's working directory
		// is chmodded and written into.
		err := fmt.Errorf("routing diagnostics: state directory: %w", fs.ErrNotExist)
		reportDiagnosticsFailure(err)
		return err
	}
	if now.IsZero() {
		now = time.Now()
	}
	newBucket := d.toBucket(now)

	if err := state.EnsurePrivateDir(stateDir); err != nil {
		err = fmt.Errorf("routing diagnostics directory: %w", err)
		reportDiagnosticsFailure(err)
		return err
	}

	file, err := loadDiagnosticsFile(stateDir)
	if err != nil {
		// A damaged observability file is replaced, not fatal: the next round's
		// numbers are worth more than the last round's.
		file = &persistedFile{Version: diagnosticsVersion}
	}
	date := diagnosticsRunDate(now)
	previous := file.Endpoints[origin][date]
	newBucket = mergeDiagnosticsBucket(previous, newBucket)
	if bucketsEqual(previous.withoutTimestamp(), newBucket.withoutTimestamp()) {
		return nil
	}
	if hook && throttled(file.LastWriteAt, now, newBucket, previous) {
		return nil
	}

	if file.Endpoints == nil {
		file.Endpoints = map[string]map[string]persistedBucket{}
	}
	if file.Endpoints[origin] == nil {
		file.Endpoints[origin] = map[string]persistedBucket{}
	}
	file.Endpoints[origin][date] = newBucket
	file.Version = diagnosticsVersion
	file.LastWriteAt = now.UTC().Format(time.RFC3339Nano)
	pruneDiagnosticsBuckets(file, now)

	err = writeDiagnosticsFile(stateDir, file)
	if err != nil {
		reportDiagnosticsFailure(err)
	}
	return err
}

// throttled decides the hook path's extra short circuit: inside the window, only
// a report that introduces an event category the stored bucket does not have is
// worth the write. A rising count is not a new category - that is what the daily
// mount is for.
func throttled(lastWriteAt string, now time.Time, next, previous persistedBucket) bool {
	last, err := time.Parse(time.RFC3339Nano, lastWriteAt)
	if err != nil {
		// No usable timestamp means we cannot prove the window elapsed, and the
		// safe reading of the rule is to allow the write.
		return false
	}
	if now.Sub(last) >= hookWriteMinInterval {
		return false
	}
	return !hasNewCategories(next, previous)
}

func hasNewCategories(next, previous persistedBucket) bool {
	for name := range next.Counts {
		if _, ok := previous.Counts[name]; !ok {
			return true
		}
	}
	for name := range next.Flags {
		if _, ok := previous.Flags[name]; !ok {
			return true
		}
	}
	for name := range next.Presence {
		if previous.Presence[name] != next.Presence[name] {
			return true
		}
	}
	known := map[string]bool{}
	for _, category := range previous.Errors {
		known[category] = true
	}
	for _, category := range next.Errors {
		if !known[category] {
			return true
		}
	}
	return false
}

func bucketsEqual(a, b persistedBucket) bool {
	if !sameInts(a.Counts, b.Counts) || !sameStrings(a.Presence, b.Presence) || !sameFlags(a.Flags, b.Flags) {
		return false
	}
	if strings.Join(a.TopModels, "\x00") != strings.Join(b.TopModels, "\x00") {
		return false
	}
	return strings.Join(a.Errors, "\x00") == strings.Join(b.Errors, "\x00")
}

// mergeDiagnosticsBucket combines this round's bucket with the one stored for the
// same endpoint/day. Keys the round produced (counts, presence, flags) carry the
// round's value; keys it did not produce are inherited, which is what keeps one
// stage's report from erasing the other's: the stage-1 mount never emits `state-*`
// or `pinned`, the stage-2 round may legitimately not emit `ambiguous`, and the
// design's vocabulary is one closed set written by both. The list-shaped fields
// merge as units: topModels is a ranked snapshot (a per-entry merge would
// interleave two rounds' rankings into a list that means nothing), so a round
// with models replaces the list and a round without them keeps the stored one;
// error categories are a set - the writer already de-duplicates and sorts them,
// and a round with no errors keeps yesterday's evidence that there were some.
func mergeDiagnosticsBucket(previous, next persistedBucket) persistedBucket {
	merged := next
	merged.Counts = mergeCounts(previous.Counts, next.Counts)
	merged.Presence = mergePresence(previous.Presence, next.Presence)
	merged.Flags = mergeFlags(previous.Flags, next.Flags)
	if len(merged.TopModels) == 0 {
		merged.TopModels = previous.TopModels
	}
	merged.Errors = mergeCategories(previous.Errors, next.Errors)
	return merged
}

func mergeCounts(previous, next map[string]int) map[string]int {
	if len(previous) == 0 {
		return next
	}
	merged := make(map[string]int, len(previous)+len(next))
	for key, value := range previous {
		merged[key] = value
	}
	for key, value := range next {
		merged[key] = value
	}
	return merged
}

func mergePresence(previous, next map[string]string) map[string]string {
	if len(previous) == 0 {
		return next
	}
	merged := make(map[string]string, len(previous)+len(next))
	for key, value := range previous {
		merged[key] = value
	}
	for key, value := range next {
		merged[key] = value
	}
	return merged
}

func mergeFlags(previous, next map[string]bool) map[string]bool {
	if len(previous) == 0 {
		return next
	}
	merged := make(map[string]bool, len(previous)+len(next))
	for key, value := range previous {
		merged[key] = value
	}
	for key, value := range next {
		merged[key] = value
	}
	return merged
}

func mergeCategories(previous, next []string) []string {
	if len(next) == 0 {
		return previous
	}
	if len(previous) == 0 {
		return next
	}
	seen := make(map[string]bool, len(previous)+len(next))
	var merged []string
	for _, category := range append(append([]string{}, previous...), next...) {
		if seen[category] {
			continue
		}
		seen[category] = true
		merged = append(merged, category)
	}
	sort.Strings(merged)
	return merged
}

func sameInts(a, b map[string]int) bool {
	if len(a) != len(b) {
		return false
	}
	for key, value := range a {
		if other, ok := b[key]; !ok || other != value {
			return false
		}
	}
	return true
}

func sameStrings(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for key, value := range a {
		if other, ok := b[key]; !ok || other != value {
			return false
		}
	}
	return true
}

func sameFlags(a, b map[string]bool) bool {
	if len(a) != len(b) {
		return false
	}
	for key := range a {
		if !b[key] {
			return false
		}
	}
	return true
}

// isRunDate reports whether a bucket key is a calendar date this writer could have
// produced.
func isRunDate(value string) bool {
	_, err := time.Parse("2006-01-02", value)
	return err == nil
}

// pruneDiagnosticsBuckets drops run dates outside the retention window, keys that are
// not dates at all, and an endpoint whose buckets all fell out of it.
func pruneDiagnosticsBuckets(file *persistedFile, now time.Time) {
	oldest := now.UTC().Add(-diagnosticsRetention).Format("2006-01-02")
	for endpoint, days := range file.Endpoints {
		for date := range days {
			// The comparison below is lexicographic, so a key that is merely shaped
			// like text sorts after "2026-.." and would survive forever. A day key is
			// only meaningful as a real date, so anything that does not parse as one is
			// damage or an edit and goes now.
			if !isRunDate(date) || date < oldest {
				delete(days, date)
			}
		}
		if len(days) == 0 {
			delete(file.Endpoints, endpoint)
		}
	}
}

// bareFsCause strips the absolute path a filesystem error embeds, returning
// the underlying sentinel so the caller can wrap it with a filename-only
// message while errors.Is still classifies (fs.ErrNotExist, fs.ErrPermission).
// Without this, os.ReadFile's *PathError text - "open <stateDir>/...: ..." -
// reaches the diagnostics reader, which the DiagnosticsHasLedgerEvidence doc
// tells callers to log to tell "no bucket" from "unreadable file".
func bareFsCause(err error) error {
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		return pathErr.Err
	}
	return err
}

func loadDiagnosticsFile(stateDir string) (*persistedFile, error) {
	data, err := os.ReadFile(filepath.Join(stateDir, diagnosticsFileName))
	if err != nil {
		// filename-only, like every error this file emits: the state directory
		// is an absolute path under the user's home, and the reader is
		// documented to hand its error to callers that log the difference
		// between "no bucket" and "unreadable file" - they must not be handed
		// a path to print.
		return nil, fmt.Errorf("routing diagnostics: %s: %w", diagnosticsFileName, bareFsCause(err))
	}
	var file persistedFile
	if err := json.Unmarshal(data, &file); err != nil {
		return nil, fmt.Errorf("routing diagnostics: %s: %w", diagnosticsFileName, err)
	}
	if file.Version != diagnosticsVersion {
		return nil, fmt.Errorf("routing diagnostics: %s: schema version %d is not supported",
			diagnosticsFileName, file.Version)
	}
	if file.Endpoints == nil {
		file.Endpoints = map[string]map[string]persistedBucket{}
	}
	return &file, nil
}

func writeDiagnosticsFile(stateDir string, file *persistedFile) error {
	payload, err := json.MarshalIndent(file, "", "  ")
	if err != nil {
		return fmt.Errorf("routing diagnostics: encode: %w", err)
	}
	payload = append(payload, '\n')
	tmp, err := os.CreateTemp(stateDir, diagnosticsFileName+".tmp-*")
	if err != nil {
		return fmt.Errorf("routing diagnostics: create: %w", err)
	}
	name := tmp.Name()
	// CreateTemp is 0600 already; the chmod covers a caller that loosened umask,
	// and a failure here is not worth losing the write over - rename still lands
	// the content, and the directory itself is 0700.
	_ = tmp.Chmod(0o600)
	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		_ = os.Remove(name)
		return fmt.Errorf("routing diagnostics: write: %w", err)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(name)
		return fmt.Errorf("routing diagnostics: close: %w", err)
	}
	if err := renameatomic.Rename(name, filepath.Join(stateDir, diagnosticsFileName)); err != nil {
		_ = os.Remove(name)
		return fmt.Errorf("routing diagnostics: replace: %w", err)
	}
	return nil
}

// reportDiagnosticsFailure prints the one stderr line the design allows. It goes
// through ErrorCategory, so a write failure cannot leak the state directory path
// into a sync log that people paste into issues.
func reportDiagnosticsFailure(err error) {
	fmt.Fprintf(os.Stderr, "tokenboard: routing diagnostics write failed (%s)\n", ErrorCategory(err))
}
