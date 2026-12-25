package claudecode

import (
	"fmt"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// claudeRoutingOptions is everything the full chain and the hook recompute
// share when building the stage-2 routing round. Both call sites construct it
// with the same prepared pricing scope and window so they cannot drift.
type claudeRoutingOptions struct {
	env            func(string) string
	stderr         func(string)
	stateDir       string
	homeDir        string
	endpointOrigin string
	hookMode       bool
	readOnly       bool
	since          string
	until          string
	overrides      map[string]any
	exactOnly      map[string]bool
	location       *time.Location
	now            time.Time
	// loadLedgers is false on the cached-only hook path, which is also the only path
	// where no resolver runs at all (no classes, no ResolveRound); the state is still
	// loaded/activated but the gateway ledgers and the pricing corpus are not read.
	// It doubles as the "the resolver will report its own counters" signal below, so
	// a round that never reaches ResolveRound still records the state read's counter.
	loadLedgers bool
}

// claudeRoutingRound carries the round from construction through collection to
// the CLI's pre-upload write point. State is mutated in place by the resolver
// through config.State, so collectRound must be read after claude.Collect.
type claudeRoutingRound struct {
	config          *routing.RoundConfig
	state           routing.State
	marker          routing.EnabledMarker
	outcome         routing.StateReadOutcome
	diagnostics     *routing.Diagnostics
	enabled         bool
	writeMarker     bool
	needsActivation bool
	readOnly        bool
	endpointOrigin  string
	now             time.Time
	location        *time.Location
	// joinHit reports whether one message id answered in the ledgers this round
	// loaded. It is nil when the round read no ledger at all (ReadOnly, cached-only,
	// a damaged off round, which never reaches the candidates path), so join-hit
	// cannot be judged rather than every entry having missed.
	joinHit func(messageID string) bool
}

// inPlay reports whether this round has routing work that must reach the disk.
//
// The only shape that has none is spec form one: never enabled, so the state read
// found no marker and no decision entries, and the resolver returns before it
// touches anything. Every other round is in play even when TOKENBOARD_ROUTING is
// off, because a round that replays booked decisions also writes them back
// (resolve.go's back-fill onto late class members, its sharedIds merge on a
// collision) and those writes would otherwise be computed, delivered under, and
// silently thrown away - which is the double-count direction, since a later run
// with a narrower window re-decides the member that lost its record.
//
// spec L180 says exactly this ("any round that is not a never-enabled off round
// must merge an observed collision into sharedIds and persist it with the round"),
// and spec L211 separates the two writes it is easy to conflate: an off round may
// persist the main table, it must not create or rebuild the enabled marker.
// Enabling stays gated on the switch (see needsActivation below).
func (r *claudeRoutingRound) inPlay() bool {
	return r.enabled || r.outcome.Class != routing.StateFirstEnable
}

// countRoundEntries records the round's entry-level counters from the daily
// chain's classes (spec L195: scanned and join-hit are counted per claude entry,
// not per class). A class is one dedupe survivor whose MemberIdentities are the
// calls that merged into it, so the entries this round scanned are those members;
// a survivor without any identity (no message id) is still one entry. The classes
// the adapter hands over are the window's survivors, so an entry outside
// --since/--until is not counted: routing never looked at it. join-hit is judged
// against the loaded ledger index here rather than inside the resolver, because
// resolve.go returns early for a class whose decision is already booked - counting
// there would report zero on every replay round, and the replay hit rate is the
// number the default-on decision depends on.
//
// Only the daily chain calls this (the session chain is forced ReadOnly and gets
// a nil observer), so one round counts once. A merged member that carried no
// message id has no identity and is folded into its survivor's own count; those
// rows are reported by no-msgid instead.
//
// A zero is never written: Diagnostics.AddCount refuses non-positive values, so an
// absent join-hit key means either "no ledger was read" or "read, nothing hit".
// Those two are told apart by Diagnostics.Presence, which only the ledger-loading
// branch fills - no presence entry means this round never opened a ledger.
func (r *claudeRoutingRound) countRoundEntries(classes []routing.Class) {
	if r.readOnly || r.diagnostics == nil {
		return
	}
	scanned := 0
	joinHits := 0
	for _, class := range classes {
		if len(class.MemberIdentities) == 0 {
			scanned++
			continue
		}
		scanned += len(class.MemberIdentities)
		if r.joinHit == nil {
			continue
		}
		for _, identity := range class.MemberIdentities {
			messageID := routing.IdentityMessageID(identity)
			if messageID != "" && r.joinHit(messageID) {
				joinHits++
			}
		}
	}
	if scanned > 0 {
		r.diagnostics.AddCount(routing.CounterScanned, scanned)
	}
	if joinHits > 0 {
		r.diagnostics.AddCount(routing.CounterJoinHit, joinHits)
	}
}

func (r *claudeRoutingRound) collectRound() collect.RoutingRound {
	return collect.RoutingRound{
		EndpointOrigin:  r.endpointOrigin,
		State:           r.state,
		Marker:          r.marker,
		Outcome:         r.outcome,
		Diagnostics:     r.diagnostics,
		RoutingEnabled:  r.enabled,
		NeedsActivation: r.needsActivation,
		WriteMarker:     r.writeMarker,
		ReadOnly:        r.readOnly,
		Now:             r.now,
		Location:        r.location,
	}
}

// buildClaudeRoutingRound loads the routing state, builds the ledger-backed
// candidates and returns the RoundConfig for one claude.Collect call.
//
// A failed state read (state-lost/state-unreadable, including an unparseable
// file) fails the whole source. The diagnostics report for that failure is
// written here because the run aborts before the CLI's pre-upload write point;
// ReadOnly previews never write diagnostics.
func buildClaudeRoutingRound(options claudeRoutingOptions) (*claudeRoutingRound, error) {
	location := options.location
	if location == nil {
		location = time.UTC
	}
	now := options.now
	if now.IsZero() {
		now = time.Now().In(location)
	}
	enabled := collect.RoutingEnabled(options.env, options.stderr)
	diagnostics := routing.NewDiagnostics()
	state, marker, outcome, err := routing.LoadState(options.stateDir, options.endpointOrigin)
	// The state read's own diagnostic counter, with one exception: resolve.go
	// reports state-missing itself when it enters the damaged mode (switch off,
	// marker missing, decisions on disk), so counting it here as well would make the
	// fact appear twice in one round. The exemption only applies when that resolver
	// actually runs - the cached-only hook path reads the state but never calls
	// ResolveRound, so leaving it to the resolver would report nothing at all, and
	// spec L214 wants a damaged state visible on every round.
	if counter := outcome.Counter(); counter != "" &&
		!(outcome.Class == routing.StateRebuilt && !enabled && !options.readOnly && options.loadLedgers) {
		diagnostics.AddCount(counter, 1)
	}
	if outcome.BoundsReconstructed {
		diagnostics.SetFlag(routing.FlagBoundsReconstructed, true)
	}
	if outcome.WatermarkHint {
		diagnostics.SetFlag(routing.FlagWatermarkHint, true)
	}
	if err != nil || outcome.Failed() {
		if err == nil {
			err = fmt.Errorf("routing state: %s", outcome.Class)
		}
		diagnostics.AddError(err)
		if !options.readOnly {
			_ = routing.WriteDiagnostics(options.stateDir, options.endpointOrigin, *diagnostics, options.hookMode, now)
		}
		return nil, err
	}

	markerPresent := outcome.Class == routing.StateOK
	// writeMarker is the switch-side half of spec L211: an on round may write the
	// enabled record (first enable, rebuild, or registering an endpoint), and the
	// "previously enabled" off round (marker on disk, Class StateOK) may merge into it
	// to grow endpoints[]. An off round whose marker is missing must not create one.
	writeMarker := enabled || outcome.Class == routing.StateOK
	// carriedFrozenThrough is what the round hands to RoundConfig: the on-disk
	// bound, or the one this round computed. outcome.FrozenThrough also holds the
	// on-disk value for an already-activated marker, so it cannot be used to tell
	// "this round activated" apart from "the marker was already there".
	carriedFrozenThrough := outcome.FrozenThrough
	// needsActivation is "this round activated the marker", not the state read's
	// "the marker record is missing": outcome.NeedsActivation is also true for
	// StateRebuilt under an off switch, and spec L211 forbids an off round from
	// writing frozenThrough or creating the marker. Carrying the raw value here
	// would make the write point enable routing on a machine whose switch is off.
	needsActivation := enabled && outcome.NeedsActivation && !options.readOnly
	if needsActivation {
		marker.Activate(now, location)
		carriedFrozenThrough = marker.FrozenThrough
	}
	// A round that may not touch the marker hands out no marker at all. LoadState
	// returns the bound it rebuilt and the endpoint it registered even for an off
	// damaged round, and writeStateFiles refuses only an empty bound - so passing
	// that value on would file routing.enabled the operator never enabled. Zeroing
	// makes a write point that ignores WriteMarker fail closed on
	// ErrMarkerNotActivated; the intended call passes a nil marker, which writes the
	// main table and leaves endpoints[] alone.
	if !writeMarker {
		marker = routing.EnabledMarker{}
	}

	var (
		corpus          *nativepricing.Corpus
		candidates      func(messageID string) []routing.Candidate
		joinHit         func(messageID string) bool
		ledgerAvailable bool
	)
	if options.loadLedgers && !options.readOnly && (enabled || markerPresent) {
		since, err := routingWindowInstant(options.since, location)
		if err != nil {
			return nil, err
		}
		until, err := routingWindowInstant(options.until, location)
		if err != nil {
			return nil, err
		}
		loadOptions := routing.LoadOptions{
			HomeDir:        options.homeDir,
			Env:            options.env,
			EndpointOrigin: options.endpointOrigin,
			Since:          since,
			Until:          until,
			Now:            now,
			// The two consumption sides of spec L267. state.LedgerState is what the last
			// round filed (or what this round's marker activation carries), so the ledger
			// read starts at a recorded row start instead of at every volume head;
			// carriedFrozenThrough is the bound under which a date can never rename
			// again, so its dates are neither indexed nor positioned. Whether the bytes
			// behind the bound are re-read depends on the ledger's skipping licence: a
			// needed-date witness skips them, the bound-day witness re-reads the era
			// stream from its head (routing.LoadOptions.SkipThrough, design addendum 10).
			PriorPositions: state.LedgerState,
			SkipThrough:    carriedFrozenThrough,
		}
		magpieIndex, magpieErr := routing.LoadMagpie(loadOptions)
		ccSwitchIndex, ccSwitchErr := routing.LoadCCSwitch(loadOptions)
		// The loader's req-missing is per ledger row; the report counts it per
		// consulted entry (round 38 T-A F2b), so both copies go through
		// AddLoaderCounts, which drops it.
		diagnostics.AddLoaderCounts(magpieIndex.Counts)
		diagnostics.AddLoaderCounts(ccSwitchIndex.Counts)
		diagnostics.SetPresence(routing.LedgerMagpie, magpieIndex.Presence)
		diagnostics.SetPresence(routing.LedgerCCSwitch, ccSwitchIndex.Presence)
		if magpieErr != nil {
			diagnostics.AddError(magpieErr)
		}
		if ccSwitchErr != nil {
			diagnostics.AddError(ccSwitchErr)
		}
		budgetExhausted := magpieIndex.Counts[routing.CounterLedgerBudget] > 0 ||
			ccSwitchIndex.Counts[routing.CounterLedgerBudget] > 0
		ledgerAvailable = !budgetExhausted &&
			(magpieIndex.Presence == routing.PresenceOK || ccSwitchIndex.Presence == routing.PresenceOK)
		if len(magpieIndex.State.Dates) > 0 {
			if state.LedgerState.Dates == nil {
				state.LedgerState.Dates = map[string]routing.LedgerPosition{}
			}
			for date, position := range magpieIndex.State.Dates {
				state.LedgerState.Dates[date] = position
			}
		}
		loadedCorpus, corpusErr := nativepricing.LoadEmbeddedCorpus()
		if corpusErr != nil {
			return nil, fmt.Errorf("claudecode: routing pricing corpus: %w", corpusErr)
		}
		withOverrides, overridesErr := loadedCorpus.WithCatalogueOverrides(options.overrides, options.exactOnly)
		if overridesErr != nil {
			return nil, fmt.Errorf("claudecode: routing pricing corpus: %w", overridesErr)
		}
		corpus = &withOverrides
		candidates = func(messageID string) []routing.Candidate {
			return ledgerCandidates(messageID, magpieIndex, ccSwitchIndex)
		}
		joinHit = func(messageID string) bool {
			return len(candidates(messageID)) > 0
		}
	}

	round := &claudeRoutingRound{
		state:           state,
		marker:          marker,
		outcome:         outcome,
		diagnostics:     diagnostics,
		enabled:         enabled,
		writeMarker:     writeMarker,
		needsActivation: needsActivation,
		readOnly:        options.readOnly,
		endpointOrigin:  options.endpointOrigin,
		now:             now,
		location:        location,
		joinHit:         joinHit,
	}
	round.config = &routing.RoundConfig{
		Endpoint:        options.endpointOrigin,
		State:           &round.state,
		Counters:        diagnostics,
		Corpus:          corpus,
		Candidates:      candidates,
		FrozenThrough:   carriedFrozenThrough,
		RoutingEnabled:  enabled,
		MarkerPresent:   markerPresent,
		LedgerAvailable: ledgerAvailable,
		ReadOnly:        options.readOnly,
		DecisionsMax:    routing.DecisionsLimit(options.env),
		InWindow:        routingWindowPredicate(options.since, options.until),
	}
	return round, nil
}

// ledgerCandidates joins one message id against both loaded ledgers: magpie
// first (it wins a tie and breaks a chain, spec L135), then CC Switch keyed by
// the session-scoped request id. An empty model never answers, so a ledger row
// that lost its model is not a join hit.
func ledgerCandidates(
	messageID string,
	magpieIndex routing.MagpieIndex,
	ccSwitchIndex routing.CCSwitchIndex,
) []routing.Candidate {
	if messageID == "" {
		return nil
	}
	found := make([]routing.Candidate, 0, 2)
	if candidate, ok := magpieIndex.Usable(messageID); ok {
		model := strings.TrimSpace(candidate.Model)
		if model != "" {
			found = append(found, routing.Candidate{
				Ledger: routing.LedgerMagpie,
				Model:  model,
				Served: strings.TrimSpace(candidate.Served),
				HasReq: candidate.HasReq,
			})
		}
	}
	if model, ok := ccSwitchIndex.ByRequestID["session:"+messageID]; ok {
		trimmed := strings.TrimSpace(model)
		if trimmed != "" {
			found = append(found, routing.Candidate{
				Ledger: routing.LedgerCCSwitch,
				Model:  trimmed,
			})
		}
	}
	return found
}

// routingWindowInstant converts one validated date bound (YYYY-MM-DD or
// YYYYMMDD, or empty/all for unbounded) to local midnight in the collection
// zone. The ledger loaders turn the instant back into the same calendar date.
func routingWindowInstant(bound string, location *time.Location) (time.Time, error) {
	trimmed := strings.TrimSpace(bound)
	if trimmed == "" || trimmed == "all" {
		return time.Time{}, nil
	}
	compact := strings.ReplaceAll(trimmed, "-", "")
	if len(compact) != 8 {
		return time.Time{}, fmt.Errorf("claudecode: routing ledger window bound %q is not a calendar date", bound)
	}
	day, err := time.ParseInLocation("20060102", compact, location)
	if err != nil {
		return time.Time{}, fmt.Errorf("claudecode: routing ledger window bound: %w", err)
	}
	return day, nil
}

func routingWindowPredicate(since, until string) func(string) bool {
	sinceCompact := strings.ReplaceAll(strings.TrimSpace(since), "-", "")
	untilCompact := strings.ReplaceAll(strings.TrimSpace(until), "-", "")
	return func(date string) bool {
		compact := strings.ReplaceAll(strings.TrimSpace(date), "-", "")
		if sinceCompact != "" && compact < sinceCompact {
			return false
		}
		if untilCompact != "" && compact > untilCompact {
			return false
		}
		return true
	}
}

// hookRoutingClassMap turns the daily chain's classes and resolutions into the
// identity -> {display, usageDate} map the hook naming pass consumes. Every
// in-window class is covered: resolved classes carry their final delivery
// name, unchanged/skipped classes carry DisplayName, which is the same value
// the hook fallback would produce.
func hookRoutingClassMap(classes []routing.Class, resolved []routing.Resolved) map[string]sessioncursor.HookRoutingClassTarget {
	targets := make(map[string]sessioncursor.HookRoutingClassTarget, len(classes))
	for index, class := range classes {
		display := class.DisplayName
		if index < len(resolved) && resolved[index].Display != nil {
			display = *resolved[index].Display
		}
		if display == "" {
			continue
		}
		for _, identity := range class.MemberIdentities {
			if identity == "" {
				continue
			}
			targets[identity] = sessioncursor.HookRoutingClassTarget{
				Display:   display,
				UsageDate: class.UsageDate,
			}
		}
	}
	return targets
}
