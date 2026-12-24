package routing

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
	"github.com/MisonL/TokenBoard/clients/go/internal/urlorigin"
	"github.com/MisonL/TokenBoard/clients/go/internal/watermark"
)

// This file is the persistence half of stage 2: routing.json (the delivered-key and
// decision tables, the machine-global collision list and the ledger positions) plus
// routing.enabled (the activation marker with the machine-wide frozenThrough bound).
// It owns reading, classifying, merging and writing them. It deliberately owns no
// naming judgement - deciding a rename is the resolver's job - because the two files
// are the only record of "which name did this library already get", and a wrong write
// here cannot be undone by a rescan.
//
// Three rules shape everything below:
//
//   - Every date key lives inside an endpoint bucket, and the bucket is the pair
//     (deliveredByEndpoint[E], decisionsByEndpoint[E]). Both tables are keyed by
//     endpoint because the server-side upsert key is (user_id, device_id, source,
//     usage_date, model): a machine that points at two databases has two independent
//     key spaces, and reading one as evidence for the other pins anchors that the
//     other library never needed.
//   - A bound is written once. frozenThrough may never move later (that would put
//     renamed days inside the "no new rename, prunable" zone, so the alias returns
//     while the renamed row stays) nor earlier (that re-opens renaming for days whose
//     evidence may already be pruned). The only moment it may be set is when no value
//     exists yet.
//   - Reads classify, they do not repair judgement. state-lost and state-unreadable are
//     whole-source errors handed to the caller; neither may be softened into an empty
//     state, because "empty" means "start a fresh bound today", which is the exact
//     relaxation that makes double counting unhealable.

// File names and versions. status.mjs mirrors these shapes, so the field spellings in
// the JSON tags below are part of the contract, not implementation detail.
const (
	// StateFileName is the main table: delivered keys, decisions, shared ids and the
	// incremental ledger positions.
	StateFileName = "routing.json"
	// MarkerFileName is the activation marker: when renaming went live here, the
	// machine-wide bound, which endpoints were seen, and whether the bound was rebuilt.
	MarkerFileName = "routing.enabled"

	// StateVersion is routing.json's schema version. A file that carries any other
	// value is damage, not an older shape we can guess at: writing it back would
	// destroy whatever the newer client recorded.
	StateVersion = 1
	// MarkerVersion is routing.enabled's schema version.
	MarkerVersion = 1

	// DefaultDecisionsLimit caps the decision entries. The count is the
	// (endpoint, usageDate, identity) triples over every bucket, which is what the
	// file actually grows by: renaming only happens outside the bound, and nothing
	// outside the bound is ever pruned, so the table grows monotonically with the days
	// since activation. Reaching the limit stops new decisions - it is the end of this
	// machine's renaming life, not a window.
	DefaultDecisionsLimit = 500_000
	// DecisionsMaxEnvKey overrides the cap for testing and for a machine that wants a
	// smaller file.
	DecisionsMaxEnvKey = "TOKENBOARD_ROUTING_DECISIONS_MAX"

	// dateLayout is the usageDate spelling every key in these files uses: the
	// collection timezone's calendar date, so a day means the same thing here as it does
	// in a snapshot and on the server.
	dateLayout = "2006-01-02"
)

// Failure identities. The caller branches on these: state-lost and state-unreadable
// both fail the claude-code source for the round, and ErrMarkerWrite alone means the
// main table landed, so the payload goes out and only the marker is missing.
var (
	// ErrStateLost reports that the tables contradict the activation record: an
	// endpoint that endpoints[] vouches for has no bucket pair, a decisions bucket has
	// no delivered side, or a decision names a display its bucket never delivered.
	ErrStateLost = errors.New("routing state lost")
	// ErrStateUnreadable reports that a state file is present but cannot be parsed or
	// carries a version this client does not know.
	ErrStateUnreadable = errors.New("routing state unreadable")
	// ErrMarkerNotActivated reports a marker handed to the writer with no bound. Such
	// a marker is indistinguishable from a missing one, so persisting it would create
	// the damage state this task exists to detect.
	ErrMarkerNotActivated = errors.New("routing state marker has no frozenThrough")
	// ErrMarkerWrite wraps a failure of the routing.enabled write only. The main table
	// is already on disk, so the caller uploads claude-code as usual and records
	// state-unwritable without yielding the source.
	ErrMarkerWrite = errors.New("routing state marker write failed")
)

// DeliveredDay is one endpoint/day entry: the delivered keys, grouped by source
// namespace. Only claude-code is recorded (it is the only source that gets renamed), but
// the map keeps the shape honest: a flat list would mix another source's model into the
// anchor test, and `qwen3-max` under a renamed claude alias would pin a false anchor.
type DeliveredDay struct {
	Sources map[string][]string `json:"sources,omitempty"`
}

// Decision is one cached rename decision. Both names are needed because they feed
// different places: Display is the delivery key the payload must carry (used verbatim
// on replay, never re-normalized, or a fast entry would gain a second `-fast` suffix
// and an alias-config change would move an already delivered key), and Model is the raw
// target name that pricing reads.
type Decision struct {
	Model   string `json:"model"`
	Display string `json:"display"`
}

// State is one read of routing.json, with the current round's bucket materialized.
//
// The maps are sets, not logs: a delivered key or a decision is either known or
// unknown, so the order a caller inserts them in must not change what lands on disk.
// That is what lets an equal round short-circuit the write instead of rewriting a
// megabyte-scale file every fifteen minutes.
type State struct {
	Version int `json:"version"`
	// DeliveredByEndpoint maps an endpoint to usageDate to that day's keys.
	DeliveredByEndpoint map[string]map[string]DeliveredDay `json:"deliveredByEndpoint"`
	// DecisionsByEndpoint maps an endpoint to usageDate to identity to decision. It is
	// keyed by the same endpoint dimension as the delivered table on purpose: which
	// library a payload goes to decides which cached name it must reproduce.
	DecisionsByEndpoint map[string]map[string]map[string]Decision `json:"decisionsByEndpoint"`
	// SharedIDs records ids that collided in some round. A collision is a
	// ledger-level fact - several endpoints on one machine share the gateway ledger -
	// so this is machine global rather than per bucket. It is append-only, defaults to
	// empty, and never takes part in the state-lost decision.
	SharedIDs []string `json:"sharedIds,omitempty"`
	// LedgerState holds the incremental ledger positions, keyed by usageDate at the
	// top level (not inside a bucket): the ledger is one stream shared by every
	// endpoint.
	LedgerState LedgerState `json:"ledgerState"`
}

// EnabledMarker is routing.enabled: the record that renaming went live on this machine.
type EnabledMarker struct {
	Version int `json:"version"`
	// ActivatedAt is the first round that wrote the marker. A reconstruction fills only
	// this field, never the bound.
	ActivatedAt string `json:"activatedAt"`
	// FrozenThrough is the machine-wide bound: no new rename is ever produced for a
	// usage date at or inside it. Written once, immutable afterwards.
	FrozenThrough string `json:"frozenThrough"`
	// Endpoints lists the endpoints that were registered. It is the state-lost
	// discriminator: an endpoint named here must have its bucket pair in the tables.
	// It plays no part in computing the bound.
	Endpoints []string `json:"endpoints,omitempty"`
	// BoundsReconstructed marks a bound that was rebuilt after the marker was lost. It
	// stays set: the fact that this machine's bound is derived from evidence rather than
	// from its own activation record does not become false later.
	BoundsReconstructed bool `json:"boundsReconstructed,omitempty"`
}

// StateReadClass is how a read was judged.
type StateReadClass string

const (
	// StateOK is a usable marker plus a consistent bucket pair.
	StateOK StateReadClass = "ok"
	// StateFirstEnable is "no marker and no evidence": the empty-bucket path, or a
	// main table that holds delivered keys and materialized buckets but no decision.
	// The caller activates with the collection timezone's day.
	StateFirstEnable StateReadClass = "first-enable"
	// StateRebuilt is "marker missing, decisions present": the bound is rebuilt one day
	// before the earliest decision in any bucket.
	StateRebuilt StateReadClass = "rebuilt"
	// StateLost is a contradictory state; the caller fails the source.
	StateLost StateReadClass = "state-lost"
	// StateUnreadable is a damaged or unknown-version file; the caller fails the source
	// and must not write, since writing would destroy the newer shape it could not read.
	StateUnreadable StateReadClass = "state-unreadable"
)

// StateReadOutcome tells the caller what the read concluded. It carries the bound that
// governs this round and the diagnostic vocabulary, and nothing else: the reason for a
// failure lives in the counter name, never in free text, because the diagnostics file
// gets pasted into issue reports.
type StateReadOutcome struct {
	// Class is the judgement.
	Class StateReadClass
	// FrozenThrough is the bound for this round: the marker's value, or the rebuilt one.
	// It is empty for StateFirstEnable, where the bound comes from the activation date
	// and only the caller knows the collection timezone.
	FrozenThrough string
	// BoundsReconstructed mirrors the marker flag so a caller can report it without
	// reaching into the marker.
	BoundsReconstructed bool
	// WatermarkHint says delivered-watermark.json remembers claude-code deliveries for
	// this exact endpoint. It is a hint and nothing more: it never turns a first enable
	// into a failure, because an install that upgrades straight into `on` has a
	// watermark and an empty routing state by construction.
	WatermarkHint bool
	// NeedsActivation says the marker must be written this round (first enable or
	// rebuild). The caller activates the marker and passes it to WriteStateAtomic.
	NeedsActivation bool
}

// Failed reports whether the read must abort the source. Both classes below are whole
// source errors; neither may be softened into an empty state.
func (o StateReadOutcome) Failed() bool {
	return o.Class == StateLost || o.Class == StateUnreadable
}

// Counter returns the diagnostics counter for this read, or "" when the read was clean.
func (o StateReadOutcome) Counter() string {
	switch o.Class {
	case StateFirstEnable, StateRebuilt:
		return CounterStateMissing
	case StateLost:
		return CounterStateLost
	case StateUnreadable:
		return CounterStateUnreadable
	default:
		return ""
	}
}

// PruneMode picks whether the ledger positions go with the dates.
type PruneMode int

const (
	// PruneDatesAndLedger removes the day from both tables in every bucket and drops
	// that day's ledger positions, which is the normal bound-driven prune: a day inside
	// the bound never renames again, so its position is dead weight.
	PruneDatesAndLedger PruneMode = iota
	// PruneEntriesOnly removes the table entries and keeps the ledger positions. It
	// exists for the state-full round: hitting the cap stops new renaming, and using
	// the occasion to also cut the positions would trade a join it still needs for
	// space it was never entitled to take.
	PruneEntriesOnly
)

// LoadState reads routing.json and routing.enabled from stateDir and classifies the
// read for endpointOrigin.
//
// stateDir must come from state.ResolveDir (TOKENBOARD_STATE_DIR, else
// TOKENBOARD_CONFIG_DIR, else home/.tokenboard); a hardcoded path would make the state
// invisible on any machine that relocates it, which fails silently. endpointOrigin is
// the normalized bucket key (scheme+host+port, no path, no trailing slash) - never a
// token fingerprint: rotating a token or reconnecting keeps the server-side device_id, so
// a token-scoped bucket would empty the evidence for a library that still shares its key
// space.
//
// Nothing is written here, and the same read serves the live sync, the hook and the
// read-only preview path. For the two failure classes the returned state and marker are
// zero values on purpose, so a caller that ignores the error cannot act on half a
// bucket set.
//
// The returned marker may already differ from the one on disk: reading an endpoint the
// record does not list yet registers it, and a rebuild or a first enable fills in the
// bound it computed. NeedsActivation says the marker record is missing its bound, so a
// caller that owns the marker must activate it before the write.
//
// Whether a caller may write the marker at all is a separate decision, and it follows the
// switch, not this flag: a `TOKENBOARD_ROUTING=on` round writes it (activate, or append
// endpoints[]), and an `off` round writes it only when the marker is already on disk - the
// merge-on-write there appends endpoints[] for a newly seen endpoint and never touches
// frozenThrough or activatedAt. An `off` round whose marker is missing (first enable or a
// rebuilt bound) passes no marker: creating one would enable routing that nobody enabled.
// The caller owns that gate; this read only reports what it found.
func LoadState(stateDir, endpointOrigin string) (State, EnabledMarker, StateReadOutcome, error) {
	main, mainStatus := readStateFile(stateDir)
	marker, markerStatus := readMarkerFile(stateDir)

	// Damage outranks classification: an unparseable file tells us nothing about
	// whether the state is empty, and guessing "empty" is what would reset the bound.
	if mainStatus == fileUnreadable || markerStatus == fileUnreadable {
		name := StateFileName
		if mainStatus != fileUnreadable {
			name = MarkerFileName
		}
		return State{}, EnabledMarker{},
			StateReadOutcome{Class: StateUnreadable},
			fmt.Errorf("routing state: %w: %s is present but not readable", ErrStateUnreadable, name)
	}

	// The bucket pair and the cross-table invariant are checked before any branch:
	// whether the marker survived is irrelevant to a decisions table whose delivered
	// side is gone, and repairing that by writing an empty bucket would establish a
	// library whose evidence was deleted.
	if reason := checkConsistency(&main, &marker); reason != "" {
		// The reason word names the broken rule, never a key, a model name or a path:
		// this text reaches the sync log, and identity strings stay in the 0600 file.
		return State{}, EnabledMarker{},
			StateReadOutcome{Class: StateLost},
			fmt.Errorf("routing state: %w: %s", ErrStateLost, reason)
	}

	outcome := StateReadOutcome{}
	// The reconstruction flag mirrors the marker, so it stays set for every later round:
	// status.mjs reads the diagnostics mirror of this fact, and "this machine's bound was
	// rebuilt from evidence" does not become false once the marker is back.
	outcome.BoundsReconstructed = marker.BoundsReconstructed
	if marker.FrozenThrough != "" {
		outcome.Class = StateOK
		outcome.FrozenThrough = marker.FrozenThrough
	} else if date, ok := rebuildBound(main); ok {
		// Decisions exist, so this machine renamed and delivered under a bound we can no
		// longer read. Decisions are only ever booked outside the old bound, so one day
		// before the earliest of them is never earlier than that bound - it only folds
		// days that never renamed into the zone, which is the safe direction.
		outcome.Class = StateRebuilt
		outcome.FrozenThrough = date
		outcome.BoundsReconstructed = true
		marker.BoundsReconstructed = true
		marker.FrozenThrough = date
	} else {
		// No decisions: never enabled, or enabled after an `off` period that recorded
		// delivered keys only. Either way this is a first enable - today becomes the
		// bound, and no renamed date can exist behind it because no decision was booked.
		outcome.Class = StateFirstEnable
		// The watermark is read only here. It cannot change this decision; it only lets
		// the terminal say "old deliveries exist, state is empty" so the unobservable
		// case is at least visible once.
		outcome.WatermarkHint = watermarkHint(stateDir, endpointOrigin)
	}
	outcome.NeedsActivation = outcome.Class == StateFirstEnable || outcome.Class == StateRebuilt

	// Every bucket the tables know about is registered and has its pair. Skipping the
	// non-current endpoints would leave them to hit "endpoints[] has it, table does not"
	// the first time somebody syncs to that library.
	for _, endpoint := range bucketKeys(main) {
		if !containsString(marker.Endpoints, endpoint) {
			marker.Endpoints = append(marker.Endpoints, endpoint)
		}
		main.EnsureBucket(endpoint)
	}
	main.EnsureBucket(endpointOrigin)
	if !containsString(marker.Endpoints, endpointOrigin) {
		marker.Endpoints = append(marker.Endpoints, endpointOrigin)
	}
	sort.Strings(marker.Endpoints)

	return main, marker, outcome, nil
}

// Activate fills the marker's activation record: the datestamp, and - only when no bound
// was ever recorded - the bound as the collection timezone's day.
//
// The bound is filled, never set. A marker that already carries one keeps it whatever
// `now` says, because moving it later re-opens renamed days for pruning and moving it
// earlier re-opens them for renaming; both directions produce delivered rows that overlap
// rows the server already has, with no path back.
func (m *EnabledMarker) Activate(now time.Time, location *time.Location) {
	if m == nil {
		return
	}
	if now.IsZero() {
		// No silent read of the wall clock: the bound is the collection timezone's day of
		// the round, and a caller that does not have that instant must not get a date that
		// looks valid. Both fields stay empty, so WriteStateAtomic refuses the marker with
		// ErrMarkerNotActivated instead of persisting a guess.
		return
	}
	if m.Version == 0 {
		m.Version = MarkerVersion
	}
	if location == nil {
		location = time.UTC
	}
	if m.ActivatedAt == "" {
		m.ActivatedAt = now.UTC().Format(time.RFC3339Nano)
	}
	if m.FrozenThrough == "" {
		m.FrozenThrough = now.In(location).Format(dateLayout)
	}
}

// WriteStateAtomic persists the four parts of the main table in one atomic write and
// then the marker, in that order.
//
// The order is the deadlock guard: if the process dies between the two, the next round
// reads "marker missing, tables have content", which is a repairable branch. Writing the
// marker first would leave a machine that delivered nothing permanently looking like a
// machine that lost its main table.
//
// Both files are merge-on-write: the copy on disk is re-read and this round's work is
// folded into it before the rename. The re-read is only for merging - it never re-opens
// the classification, which the caller already made from one snapshot, so a mid-round
// change cannot make two halves of a round disagree. The policy per part of the file:
//
//   - delivered keys and shared ids: union. They are monotone sets, so merging only ever
//     adds; nothing is dropped for being absent from this round.
//   - decisions: this round owns every (endpoint, day, identity) it carries and its value
//     is written. The key-preserving rewrites - a pinned orphan replacing the alias on
//     disk, a class conflict converging every member onto one display, a late member
//     back-filled onto its class - are overwrites by nature, and this round's payload is
//     already being delivered under that value, so dropping it would put the file at odds
//     with the rows on the server. An identity this round does not carry is left exactly as
//     found, which is what keeps another endpoint's bucket, another day, and anything an
//     external edit added after this round loaded intact.
//   - ledger positions: another day is kept, the same day keeps whichever position is later.
//   - marker: frozenThrough and activatedAt are first-write-wins forever, endpoints[] only
//     grows, boundsReconstructed is sticky.
//
// Pruning is not part of that merge, because a merge only adds. A round that pruned its
// in-memory copy must use WriteStateAtomicWithPrune, or the dates it deleted come back from
// the disk copy on the next read.
//
// It reports whether anything was written. A false with a nil error means the sets were
// equal and neither file was touched; the caller must still commit its cursors, because
// "no new routing keys" and "nothing changed in the scan state" are different facts.
func WriteStateAtomic(stateDir string, s State, m *EnabledMarker) (bool, error) {
	return writeStateFiles(stateDir, s, m, "", PruneDatesAndLedger)
}

// WriteStateAtomicWithPrune writes the state and applies the bound-driven prune to the
// merged copy in the same atomic write, so a load -> prune -> write round really removes
// the day: this is the only public path that deletes from routing.json.
//
// The prune runs on the merged file rather than on this round's additions, because the rule
// is about the file: every usage date at or inside `through` goes out of both tables in
// every endpoint bucket together with that day's ledger position, and an emptied bucket
// keeps its endpoint key. That also makes it idempotent - a second round with the same
// bound finds nothing left to cut and reports no change.
//
// `through` is the bound the caller classified this round (the marker's frozenThrough, or
// the rebuilt R). An empty value prunes nothing, and a value that is not a calendar date is
// refused rather than compared as a string. mode selects whether the ledger positions go
// with the dates: a state-full round passes PruneEntriesOnly, because hitting the cap
// entitles it to stop new renaming and nothing else.
func WriteStateAtomicWithPrune(stateDir string, s State, m *EnabledMarker, through string, mode PruneMode) (bool, error) {
	if through != "" && !validDate(through) {
		return false, errors.New("routing state: prune bound is not a calendar date")
	}
	return writeStateFiles(stateDir, s, m, through, mode)
}

func writeStateFiles(stateDir string, s State, m *EnabledMarker, through string, mode PruneMode) (bool, error) {
	if stateDir == "" {
		return false, errors.New("routing state: no state directory")
	}
	if m != nil && m.FrozenThrough == "" {
		// Refuse before writing anything: a marker with no bound is the very condition
		// the rebuild branch exists to detect, so writing one would manufacture damage.
		return false, fmt.Errorf("routing state: %w; call Activate before the write", ErrMarkerNotActivated)
	}
	if err := state.EnsurePrivateDir(stateDir); err != nil {
		return false, fmt.Errorf("routing state: %s directory refused", StateFileName)
	}

	// --- main table, first ---
	disk, status := readStateFile(stateDir)
	if status == fileUnreadable {
		// Refusing to overwrite is the whole point: an unreadable file may hold a newer
		// shape, and rewriting it would erase the evidence instead of repairing it.
		return false, fmt.Errorf("routing state: %s is present but not readable", StateFileName)
	}
	merged, changed := mergeState(disk, s)
	if through != "" && merged.Prune(through, mode) > 0 {
		changed = true
	}
	if changed {
		merged.Version = StateVersion
		if err := writePrivateJSON(stateDir, StateFileName, merged); err != nil {
			return false, err
		}
	}
	if m == nil {
		// The write point passes no marker when round.WriteMarker is false, which is an
		// off round whose marker is missing: the delivered keys, the back-filled
		// decisions and the merged shared ids still land, and routing.enabled is not
		// created - a machine the operator never turned on must not gain an activation
		// record. The never-enabled round with nothing on disk is not this branch: it
		// reports no round at all and never reaches a write (see Options.RoutingCommit
		// in internal/collect/collect.go).
		return changed, nil
	}

	// --- marker, second ---
	diskMarker, markerStatus := readMarkerFile(stateDir)
	if markerStatus == fileUnreadable {
		// The main table landed, so this is a marker write failure: claude-code still
		// uploads and the next round rebuilds the bound from the decisions on disk.
		return changed, fmt.Errorf("routing state: %w: %s is not readable", ErrMarkerWrite, MarkerFileName)
	}
	markerMerged, markerAdded := mergeMarker(diskMarker, *m)
	if markerAdded {
		markerMerged.Version = MarkerVersion
		if err := writePrivateJSON(stateDir, MarkerFileName, markerMerged); err != nil {
			return true, fmt.Errorf("routing state: %w", ErrMarkerWrite)
		}
	}
	return changed || markerAdded, nil
}

// EnsureBucket creates the missing half of an endpoint's bucket pair. An existing but
// null bucket is replaced as well: null carries no evidence, and a bucket that reads as
// absent is the state-lost trigger.
func (s *State) EnsureBucket(endpoint string) {
	if s.DeliveredByEndpoint == nil {
		s.DeliveredByEndpoint = map[string]map[string]DeliveredDay{}
	}
	if s.DecisionsByEndpoint == nil {
		s.DecisionsByEndpoint = map[string]map[string]map[string]Decision{}
	}
	if s.DeliveredByEndpoint[endpoint] == nil {
		s.DeliveredByEndpoint[endpoint] = map[string]DeliveredDay{}
	}
	if s.DecisionsByEndpoint[endpoint] == nil {
		s.DecisionsByEndpoint[endpoint] = map[string]map[string]Decision{}
	}
}

// HasBucket reports the complete pair: both tables carry a usable bucket for the
// endpoint. A key whose value is null counts as absent, which is what makes a hand-edited
// or half-deleted bucket trigger the rule instead of quietly reading as empty.
func (s State) HasBucket(endpoint string) bool {
	return s.DeliveredByEndpoint[endpoint] != nil && s.DecisionsByEndpoint[endpoint] != nil
}

// AddDelivered records one delivered (date, source, model) key in an endpoint bucket.
// It returns true when the key was new, which is what makes the write short circuit
// exact.
func (s *State) AddDelivered(endpoint, date, source, model string) bool {
	if s.DeliveredByEndpoint == nil {
		s.DeliveredByEndpoint = map[string]map[string]DeliveredDay{}
	}
	days, ok := s.DeliveredByEndpoint[endpoint]
	if !ok || days == nil {
		days = map[string]DeliveredDay{}
		s.DeliveredByEndpoint[endpoint] = days
	}
	day, ok := days[date]
	if !ok || day.Sources == nil {
		day.Sources = map[string][]string{}
	}
	for _, existing := range day.Sources[source] {
		if existing == model {
			days[date] = day
			return false
		}
	}
	// Kept sorted so an equal set written in a different order still compares equal and
	// the file does not churn.
	list := append(day.Sources[source], model)
	sort.Strings(list)
	day.Sources[source] = list
	days[date] = day
	return true
}

// Delivered returns a copy of one endpoint/day/source key list.
func (s State) Delivered(endpoint, date, source string) []string {
	models := s.DeliveredByEndpoint[endpoint][date].Sources[source]
	if len(models) == 0 {
		return nil
	}
	return append([]string(nil), models...)
}

// DeliveredClaude is the spec's `delivered[D]`: the claude-code key list of one
// endpoint's day, which is the only namespace a rename can touch.
func (s State) DeliveredClaude(endpoint, date string) []string {
	return s.Delivered(endpoint, date, string(contract.SourceClaudeCode))
}

// SetDecision books one identity's decision. It returns true when the bucket changed.
func (s *State) SetDecision(endpoint, date, identity string, d Decision) bool {
	if identity == "" {
		// An entry with no message id has no identity (see ExactIdentity), and an empty
		// key would be shared by every such call.
		return false
	}
	if s.DecisionsByEndpoint == nil {
		s.DecisionsByEndpoint = map[string]map[string]map[string]Decision{}
	}
	days, ok := s.DecisionsByEndpoint[endpoint]
	if !ok || days == nil {
		days = map[string]map[string]Decision{}
		s.DecisionsByEndpoint[endpoint] = days
	}
	entries, ok := days[date]
	if !ok || entries == nil {
		entries = map[string]Decision{}
		days[date] = entries
	}
	if existing, ok := entries[identity]; ok && existing == d {
		return false
	}
	entries[identity] = d
	return true
}

// Decision returns one identity's booked decision.
func (s State) Decision(endpoint, date, identity string) (Decision, bool) {
	decision, ok := s.DecisionsByEndpoint[endpoint][date][identity]
	return decision, ok
}

// AddSharedID records a collided id in the machine-global list.
func (s *State) AddSharedID(id string) bool {
	if id == "" || containsString(s.SharedIDs, id) {
		return false
	}
	s.SharedIDs = append(s.SharedIDs, id)
	sort.Strings(s.SharedIDs)
	return true
}

// HasSharedID reports whether an id was ever seen colliding on this machine.
func (s State) HasSharedID(id string) bool {
	return containsString(s.SharedIDs, id)
}

// DecisionCount is the number of (endpoint, usageDate, identity) entries over every
// bucket, which is the quantity the cap is defined over.
func (s State) DecisionCount() int {
	total := 0
	for _, days := range s.DecisionsByEndpoint {
		for _, entries := range days {
			total += len(entries)
		}
	}
	return total
}

// DecisionsFull reports whether the cap is reached, meaning no new decision may be
// booked. Key-preserving actions (pinning an orphaned anchor, unifying a class,
// back-filling a new member) are exempt and stay allowed; nothing here evicts entries,
// because eviction is how a delivered key disappears.
func (s State) DecisionsFull(env func(string) string) bool {
	return s.DecisionCount() >= DecisionsLimit(env)
}

// DecisionsLimit resolves the cap. env is injected - a nil function reads every key as
// empty, so a test can never reach the maintainer's own environment. A value that is
// missing, unparseable or not positive falls back to the default: a typo in the override
// must not disable the cap, and must not make every round report state-full either.
func DecisionsLimit(env func(string) string) int {
	if env == nil {
		return DefaultDecisionsLimit
	}
	raw := strings.TrimSpace(env(DecisionsMaxEnvKey))
	if raw == "" {
		return DefaultDecisionsLimit
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value <= 0 {
		return DefaultDecisionsLimit
	}
	return value
}

// Prune removes every usage date at or inside `through` from all endpoint buckets, and
// with it that date's ledger position, per the mode. A ledger position is cut whether or
// not the day still has a table entry, because the bound is what decides it and an
// orphaned position would otherwise be unreachable forever. It returns the number of
// distinct dates removed.
//
// Prune edits the in-memory copy only. A round that prunes must write through
// WriteStateAtomicWithPrune carrying the same `through`: the ordinary additive write
// merges into the disk copy, which still holds the day, so it would silently put every
// pruned date back.
//
// A date is the unit and it is deleted whole: dropping only the decision would turn a
// delivered new name into an unreproducible one, and dropping only the delivered side
// would leave an anchor whose evidence is gone. Leaving one bucket with the date while
// another loses it would let two libraries disagree about the same row. An endpoint
// whose buckets become empty keeps its key as `{}` - deleting it would make the next
// round read "endpoints[] has it, table does not" and fail the source forever.
//
// Nothing here is ever deleted for any other reason. A key that stopped appearing
// (`retired`) stays as evidence, and no window, budget or cap result entitles a caller
// to cut a date.
func (s *State) Prune(through string, mode PruneMode) int {
	if through == "" {
		// No bound means nothing is provably inside it.
		return 0
	}
	removed := map[string]bool{}
	for _, days := range s.DeliveredByEndpoint {
		for date := range days {
			if date <= through {
				delete(days, date)
				removed[date] = true
			}
		}
	}
	for _, days := range s.DecisionsByEndpoint {
		for date := range days {
			if date <= through {
				delete(days, date)
				removed[date] = true
			}
		}
	}
	if mode == PruneDatesAndLedger && s.LedgerState.Dates != nil {
		// Cut every position inside the bound, not only the ones that still have a table
		// entry: a day at or inside the bound never renames again, so its position is dead
		// weight either way, and leaving it behind would mean it can never be reclaimed (the
		// day's entries are already gone, so the loop below would never name it).
		for date := range s.LedgerState.Dates {
			if date <= through {
				delete(s.LedgerState.Dates, date)
				removed[date] = true
			}
		}
	}
	return len(removed)
}

// fileStatus distinguishes "not there" from "there and unreadable". Collapsing them is
// the failure mode this whole layer is built around: a missing file means a fresh
// machine, a damaged one means a machine whose history must not be trusted either way.
type fileStatus int

const (
	fileAbsent fileStatus = iota
	filePresent
	fileUnreadable
)

func readStateFile(stateDir string) (State, fileStatus) {
	if stateDir == "" {
		return State{}, fileAbsent
	}
	data, err := os.ReadFile(filepath.Join(stateDir, StateFileName))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return State{}, fileAbsent
		}
		// A directory we cannot open is not an absent file: reading it as empty would
		// reset a bound that is sitting right there.
		return State{}, fileUnreadable
	}
	var parsed State
	if err := json.Unmarshal(data, &parsed); err != nil {
		return State{}, fileUnreadable
	}
	if parsed.Version != StateVersion {
		return State{}, fileUnreadable
	}
	if parsed.DeliveredByEndpoint == nil {
		parsed.DeliveredByEndpoint = map[string]map[string]DeliveredDay{}
	}
	if parsed.DecisionsByEndpoint == nil {
		parsed.DecisionsByEndpoint = map[string]map[string]map[string]Decision{}
	}
	if parsed.LedgerState.Dates == nil {
		parsed.LedgerState.Dates = map[string]LedgerPosition{}
	}
	// The lists are sets; sorting them on read makes an equal round compare equal, and
	// a repeated write converges instead of oscillating.
	sort.Strings(parsed.SharedIDs)
	parsed.SharedIDs = dedupe(parsed.SharedIDs)
	for endpoint, days := range parsed.DeliveredByEndpoint {
		for date, day := range days {
			for source, models := range day.Sources {
				sorted := sortedCopy(models)
				day.Sources[source] = dedupe(sorted)
			}
			days[date] = day
		}
		parsed.DeliveredByEndpoint[endpoint] = days
	}
	return parsed, filePresent
}

func readMarkerFile(stateDir string) (EnabledMarker, fileStatus) {
	if stateDir == "" {
		return EnabledMarker{}, fileAbsent
	}
	data, err := os.ReadFile(filepath.Join(stateDir, MarkerFileName))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return EnabledMarker{}, fileAbsent
		}
		return EnabledMarker{}, fileUnreadable
	}
	var parsed EnabledMarker
	if err := json.Unmarshal(data, &parsed); err != nil {
		return EnabledMarker{}, fileUnreadable
	}
	// A file that holds no fact at all is "no marker": that is the shape a hand-created
	// file and a killed first write leave, and treating it as damage would fail every
	// source on a machine that never enabled anything. Anything that does carry a fact -
	// a bound, a registration, an activation stamp, a reconstruction mark - has to declare
	// which shape it is in, or the write path would overwrite it blindly.
	if parsed.Version == 0 && parsed.FrozenThrough == "" && len(parsed.Endpoints) == 0 &&
		parsed.ActivatedAt == "" && !parsed.BoundsReconstructed {
		return EnabledMarker{}, fileAbsent
	}
	if parsed.Version != MarkerVersion {
		return EnabledMarker{}, fileUnreadable
	}
	if parsed.FrozenThrough != "" && !validDate(parsed.FrozenThrough) {
		return EnabledMarker{}, fileUnreadable
	}
	parsed.Endpoints = dedupe(sortedCopy(parsed.Endpoints))
	return parsed, filePresent
}

// checkConsistency enforces the two structural rules and repairs only what the design
// calls a normal shape. It returns the empty string when the state is usable, and
// otherwise the reason, which is one whitelist word rather than a path or a key.
func checkConsistency(main *State, marker *EnabledMarker) string {
	if main.DeliveredByEndpoint == nil {
		main.DeliveredByEndpoint = map[string]map[string]DeliveredDay{}
	}
	if main.DecisionsByEndpoint == nil {
		main.DecisionsByEndpoint = map[string]map[string]map[string]Decision{}
	}
	// A registered endpoint must have its pair, wherever it went missing: the marker is
	// the promise that this library was enabled, and a missing half means either the
	// delivered evidence or the decisions were deleted.
	for _, endpoint := range marker.Endpoints {
		if !main.HasBucket(endpoint) {
			return "bucketpair"
		}
	}
	for _, endpoint := range bucketKeys(*main) {
		delivered := main.DeliveredByEndpoint[endpoint]
		decisions := main.DecisionsByEndpoint[endpoint]
		switch {
		case delivered == nil && decisions == nil:
			// A key on neither side cannot be placed at all.
			return "bucketpair"
		case delivered == nil:
			// A decisions key with no delivered side is damage, whatever it holds. Inventing
			// the delivered half would "repair" the file by establishing a library whose
			// renamed rows are unrecorded, and the next round would then rename freely beside
			// the rows the server already has. Only the opposite direction is a normal shape
			// (delivered without decisions is what an `off` record looks like), and pruning
			// cannot produce this one: a pruned day loses its entries from both tables and
			// keeps both endpoint keys.
			return "bucketpair"
		case decisions == nil:
			// Delivered without decisions is the ordinary `off` shape: the evidence is
			// real and no name was ever booked.
			main.DecisionsByEndpoint[endpoint] = map[string]map[string]Decision{}
		}
	}
	// Cross-table invariant: a decision's display is one of the keys that day delivered,
	// because both halves are written in the same operation. A violation is the shape of
	// "someone deleted the delivered side but left the decisions", which no amount of
	// back-filling can answer.
	for endpoint, days := range main.DecisionsByEndpoint {
		for date, entries := range days {
			if !validDate(date) {
				// A key that is not a calendar date cannot be placed on the timeline, and
				// the bound is computed from these keys. Reading past it would put the
				// bound later than a day that was really renamed, so this is damage rather
				// than something to resolve by picking a convenient date.
				return "datekey"
			}
			delivered := main.DeliveredClaude(endpoint, date)
			for _, decision := range entries {
				if !containsString(delivered, decision.Display) {
					return "display"
				}
			}
		}
	}
	for _, days := range main.DeliveredByEndpoint {
		for date := range days {
			if !validDate(date) {
				return "datekey"
			}
		}
	}
	return ""
}

// rebuildBound returns the reconstructed bound: one day before the earliest decision in
// any bucket. ok is false when no decision entry exists anywhere, which is the
// first-enable-equivalent case rather than a reconstruction. The keys are already known
// to be calendar dates by checkConsistency, which runs first.
func rebuildBound(main State) (string, bool) {
	earliest := ""
	for _, days := range main.DecisionsByEndpoint {
		for date, entries := range days {
			if len(entries) == 0 {
				continue
			}
			if earliest == "" || date < earliest {
				earliest = date
			}
		}
	}
	if earliest == "" {
		return "", false
	}
	parsed, err := time.Parse(dateLayout, earliest)
	if err != nil {
		return "", false
	}
	return parsed.AddDate(0, 0, -1).Format(dateLayout), true
}

// mergeState folds this round's additions into the copy on disk. changed reports whether
// the disk copy changed. The policy is the one WriteStateAtomic documents, per part:
// delivered keys and shared ids are unioned only - the disk never loses one and never
// adopts a different value, they are monotone sets. decisions are NOT: this round owns
// every (endpoint, day, identity) it carries and its value overwrites the disk's, because
// the key-preserving rewrites - a pinned orphan replacing the alias, a class conflict
// converging every member, a late member back-filled onto its class - are overwrites by
// nature and this round's payload is being delivered under that value; an identity this
// round does not carry stays exactly as found. ledger positions take the later
// generation. Do not "fix" the decisions overwrite toward disk-wins: that is the
// split between the file and the rows on the server, the double-counting direction.
func mergeState(disk, ours State) (State, bool) {
	merged := disk
	if merged.DeliveredByEndpoint == nil {
		merged.DeliveredByEndpoint = map[string]map[string]DeliveredDay{}
	}
	if merged.DecisionsByEndpoint == nil {
		merged.DecisionsByEndpoint = map[string]map[string]map[string]Decision{}
	}
	if merged.LedgerState.Dates == nil {
		merged.LedgerState.Dates = map[string]LedgerPosition{}
	}
	changed := false

	for endpoint, days := range ours.DeliveredByEndpoint {
		// The bucket key itself is content: a pair materialized for an endpoint the disk
		// does not have yet must land, or the next round reads "endpoints[] has it, table
		// does not" and fails the source forever.
		if merged.DeliveredByEndpoint[endpoint] == nil {
			merged.DeliveredByEndpoint[endpoint] = map[string]DeliveredDay{}
			changed = true
		}
		if merged.DecisionsByEndpoint[endpoint] == nil {
			merged.DecisionsByEndpoint[endpoint] = map[string]map[string]Decision{}
			changed = true
		}
		for date, day := range days {
			for source, models := range day.Sources {
				for _, model := range models {
					if merged.AddDelivered(endpoint, date, source, model) {
						changed = true
					}
				}
			}
			// A day that exists on disk with no keys still has to be present, or a
			// re-read would judge the bucket missing.
			if _, ok := merged.DeliveredByEndpoint[endpoint][date]; !ok {
				merged.DeliveredByEndpoint[endpoint][date] = DeliveredDay{}
				changed = true
			}
		}
	}
	for endpoint, days := range ours.DecisionsByEndpoint {
		if merged.DeliveredByEndpoint[endpoint] == nil {
			merged.DeliveredByEndpoint[endpoint] = map[string]DeliveredDay{}
			changed = true
		}
		if merged.DecisionsByEndpoint[endpoint] == nil {
			merged.DecisionsByEndpoint[endpoint] = map[string]map[string]Decision{}
			changed = true
		}
		for date, entries := range days {
			if _, ok := merged.DecisionsByEndpoint[endpoint][date]; !ok {
				merged.DecisionsByEndpoint[endpoint][date] = map[string]Decision{}
				changed = true
			}
			for identity, decision := range entries {
				// This round owns every identity it carries. The key-preserving rewrites
				// are exactly overwrites of a booked decision - a pinned orphan replaces
				// the alias the server already has, a class conflict converges every member
				// of the class onto one display, a late member is back-filled onto the
				// class's decision - and the payload of this very round is being delivered
				// under that new value. Dropping it here would leave the file disagreeing
				// with the rows on the server, which is the double-counting direction, and it
				// would also report an unchanged write for a round that did write.
				//
				// Disk still wins by omission rather than by comparison: every identity this
				// round does not carry is left exactly as found, so another endpoint's bucket,
				// another day, an entry an external edit added after this round loaded, and a
				// delivered key list that only exists on disk are all preserved. The run lock
				// is what makes two live writers impossible (routing does not add a second
				// lock); merge-on-write is the guard against the file being changed by
				// something that is not a collector.
				if merged.SetDecision(endpoint, date, identity, decision) {
					changed = true
				}
			}
		}
	}
	for _, id := range ours.SharedIDs {
		if merged.AddSharedID(id) {
			changed = true
		}
	}
	for date, position := range ours.LedgerState.Dates {
		existing, ok := merged.LedgerState.Dates[date]
		if !ok {
			merged.LedgerState.Dates[date] = position
			changed = true
			continue
		}
		if positionLaterThan(position, existing) {
			merged.LedgerState.Dates[date] = position
			changed = true
		}
	}
	return merged, changed
}

// mergeMarker unions the activation record. The bound and the activation stamp are
// first-write-wins forever; endpoints[] and the reconstruction flag only ever grow.
func mergeMarker(disk, ours EnabledMarker) (EnabledMarker, bool) {
	merged := disk
	changed := false
	if merged.FrozenThrough == "" && ours.FrozenThrough != "" {
		merged.FrozenThrough = ours.FrozenThrough
		changed = true
	}
	if merged.ActivatedAt == "" && ours.ActivatedAt != "" {
		merged.ActivatedAt = ours.ActivatedAt
		changed = true
	}
	if ours.BoundsReconstructed && !merged.BoundsReconstructed {
		merged.BoundsReconstructed = true
		changed = true
	}
	if merged.Version == 0 && ours.Version != 0 {
		merged.Version = ours.Version
	}
	for _, endpoint := range ours.Endpoints {
		if containsString(merged.Endpoints, endpoint) {
			continue
		}
		merged.Endpoints = append(merged.Endpoints, endpoint)
		changed = true
	}
	merged.Endpoints = dedupe(sortedCopy(merged.Endpoints))
	return merged, changed
}

// positionLaterThan orders two ledger positions for the same day, which decides what
// routing.json keeps when two rounds disagree. Inside one volume a bigger offset is later;
// across names the order is generational (see ledgerOrder), because a rotation does not move
// a day's rows forward in the live file - it freezes them into a *new* archived volume. So an
// archived volume N beats an active observation whose base counted fewer than N volumes: that
// observation is the pre-rotation pointer, and keeping it would hand the next round a start
// inside a live file that no longer holds those bytes. Ranking "active" above every number
// instead made exactly that write lose.
//
// An unrecognized volume name cannot be placed, so it never wins.
func positionLaterThan(next, existing LedgerPosition) bool {
	if next.Volume == existing.Volume {
		return next.Offset > existing.Offset
	}
	nextRank, nextOK := ledgerOrder(next.Volume, next.Base)
	existingRank, existingOK := ledgerOrder(existing.Volume, existing.Base)
	if !nextOK || !existingOK {
		return false
	}
	return nextRank > existingRank
}

// watermarkHint asks delivered-watermark.json whether this machine has claude-code
// deliveries recorded for exactly this bucket. The stored value is the raw endpoint the
// sync used, so it is normalized the same way the bucket key was before comparing.
//
// The normalization mirrors cli.cursorScopeFromEndpoint; it is reproduced because
// routing must not import the CLI that calls it. A drift here costs a missing terminal
// hint, not a different decision - which is the only reason the hint is allowed to exist.
func watermarkHint(stateDir, endpointOrigin string) bool {
	if endpointOrigin == "" {
		// The empty bucket is an endpoint-less run; it cannot be matched against a
		// recorded URL, so there is nothing to hint about.
		return false
	}
	entry, ok := watermark.Load(stateDir)[string(contract.SourceClaudeCode)]
	if !ok || entry.Endpoint == "" {
		return false
	}
	normalized, err := normalizeEndpointOrigin(entry.Endpoint)
	if err != nil {
		return false
	}
	return normalized == endpointOrigin
}

func normalizeEndpointOrigin(endpoint string) (string, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", errors.New("routing state: endpoint is not a URL")
	}
	return urlorigin.Origin(parsed)
}

// staleTempAge is how long a write's temp file may sit before the next writer treats it as
// wreckage. It is comfortably longer than a sync round's serialization plus marshal, so a
// file that is still young belongs to a write in flight and is left alone.
const staleTempAge = time.Hour

// sweepStaleTemps removes the leftovers of an interrupted write. A crash or a SIGKILL
// between CreateTemp and the rename strands a full-size copy of the state under
// `<name>.tmp-*`, and nothing else ever deletes it: routing.json is small enough that nobody
// notices for months, then a machine that crashes on a schedule accumulates a megabyte per
// crash in the directory the collector itself refuses to grow.
//
// The sweep is scoped to this file's own prefix inside the state directory this package
// created, it only unlinks single files, and it skips anything younger than staleTempAge, so
// it cannot reach a live write, another package's lock, or anything a user put there.
func sweepStaleTemps(stateDir, name string) {
	matches, err := filepath.Glob(filepath.Join(stateDir, name+".tmp-*"))
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-staleTempAge)
	for _, path := range matches {
		info, err := os.Stat(path)
		if err != nil || info.IsDir() || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.Remove(path)
	}
}

func bucketKeys(s State) []string {
	seen := map[string]bool{}
	for endpoint := range s.DeliveredByEndpoint {
		seen[endpoint] = true
	}
	for endpoint := range s.DecisionsByEndpoint {
		seen[endpoint] = true
	}
	out := make([]string, 0, len(seen))
	for endpoint := range seen {
		out = append(out, endpoint)
	}
	sort.Strings(out)
	return out
}

func writePrivateJSON(stateDir, name string, payload any) error {
	sweepStaleTemps(stateDir, name)
	encoded, err := json.MarshalIndent(payload, "", "  ")
	if err != nil {
		return fmt.Errorf("routing state: encode %s", name)
	}
	encoded = append(encoded, '\n')
	tmp, err := os.CreateTemp(stateDir, name+".tmp-*")
	if err != nil {
		return fmt.Errorf("routing state: create %s", name)
	}
	path := tmp.Name()
	// CreateTemp is 0600 already; the chmod covers a loosened umask. A failure here is
	// not worth losing the write over - the directory is 0700 and the content lands.
	_ = tmp.Chmod(0o600)
	if _, err := tmp.Write(encoded); err != nil {
		_ = tmp.Close()
		_ = os.Remove(path)
		return fmt.Errorf("routing state: write %s", name)
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(path)
		return fmt.Errorf("routing state: close %s", name)
	}
	if err := renameatomic.Rename(path, filepath.Join(stateDir, name)); err != nil {
		_ = os.Remove(path)
		return fmt.Errorf("routing state: replace %s", name)
	}
	return nil
}

func validDate(value string) bool {
	parsed, err := time.Parse(dateLayout, value)
	if err != nil {
		return false
	}
	// time.Parse accepts a few shrunken forms of a date; the round trip rejects them so
	// that a key which does not sort against its peers can never decide a bound.
	return parsed.Format(dateLayout) == value
}

func containsString(haystack []string, needle string) bool {
	for _, value := range haystack {
		if value == needle {
			return true
		}
	}
	return false
}

func sortedCopy(values []string) []string {
	out := append([]string(nil), values...)
	sort.Strings(out)
	return out
}

func dedupe(values []string) []string {
	if len(values) < 2 {
		return values
	}
	out := values[:0]
	previous := ""
	for i, value := range values {
		if i > 0 && value == previous {
			continue
		}
		out = append(out, value)
		previous = value
	}
	return out
}
