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
	// loadLedgers is false on the cached-only hook path (no resolver runs) and
	// for ReadOnly rounds; the state is still loaded/activated but the gateway
	// ledgers and the pricing corpus are not read.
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
	markerPresent   bool
	needsActivation bool
	readOnly        bool
	endpointOrigin  string
	now             time.Time
	location        *time.Location
	// joinHit reports whether one message id answered in the ledgers this round
	// loaded. It is nil when no ledger was read (ReadOnly, cached-only, routing
	// out of play), which means join-hit cannot be judged rather than that every
	// entry missed.
	joinHit func(messageID string) bool
}

// inPlay reports whether routing has anything to do this round: the switch is
// on, or an enabled marker is already on disk (so booked decisions must still be
// replayed). A round that is not in play runs the resolver's form one: no
// decision is produced or replayed, so there is no routing state to persist and
// the hook cursor must keep its inline commit. Gating the handoff here is what
// keeps this branch's default-off shape identical to the pre-routing client.
func (r *claudeRoutingRound) inPlay() bool {
	return r.enabled || r.markerPresent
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
	if counter := outcome.Counter(); counter != "" {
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
	needsActivation := outcome.NeedsActivation
	// carriedFrozenThrough is what the round hands to RoundConfig: the on-disk
	// bound, or the one this round computed. outcome.FrozenThrough also holds the
	// on-disk value for an already-activated marker, so it cannot be used to tell
	// "this round activated" apart from "the marker was already there".
	carriedFrozenThrough := outcome.FrozenThrough
	if enabled && outcome.NeedsActivation && !options.readOnly {
		marker.Activate(now, location)
		carriedFrozenThrough = marker.FrozenThrough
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
			StateDir:       options.stateDir,
			Since:          since,
			Until:          until,
			Now:            now,
		}
		magpieIndex, magpieErr := routing.LoadMagpie(loadOptions)
		ccSwitchIndex, ccSwitchErr := routing.LoadCCSwitch(loadOptions)
		diagnostics.AddCounts(magpieIndex.Counts)
		diagnostics.AddCounts(ccSwitchIndex.Counts)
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
		markerPresent:   markerPresent,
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
