package routing

import (
	"sort"

	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// collisionSlot is one message id as seen on one usage date: the unit a collision is
// judged in. A class is keyed by (usageDate, model), so the same id re-emitted under a
// later timestamp occupies two slots and is not a collision.
type collisionSlot struct {
	date string
	mid  string
}

// Class is one dedupe survivor headed for the stage-2 resolver: the alias the
// transcript recorded (RawModel), the alias display key it is filed under
// (DisplayName), the exact identities of the members dedupe merged into it, and
// the day and event time the row is priced at.
//
// Fast says the claude cost path will read the fast multiplier for this class, so
// same-price compares it; Skippable marks an advisor, synthetic or empty-model
// class that can only carry the alias key and is never renamed or booked.
type Class struct {
	RawModel         string
	Fast             bool
	Skippable        bool
	MemberIdentities []string
	DisplayName      string
	UsageDate        string
	TimestampMs      int64
}

// Resolved is what one class delivers after this round. Display == nil means the
// class is skipped (no rename, no decision), and then Model is nil too; any
// non-nil Display carries the raw model name too, because the caller prices the
// class under Model and delivers it under Display.
type Resolved struct {
	Model   *string
	Display *string
}

// Candidate is one gateway ledger row joined on the message id. Ledger is which
// ledger family answered (magpie wins a tie and breaks a chain), Model is the
// member id the gateway recorded and Served is an optional vendor spelling the
// member id may fall back to. HasReq says the magpie row recorded the alias the
// client asked for; the resolver counts `req-missing` per consulted entry from
// it (round 38 T-A F2b), so it is a counter input only and never joins a price
// comparison or a target choice. CC Switch rows carry no request-name field, so
// the resolver reads HasReq only on magpie candidates.
type Candidate struct {
	Ledger string
	Model  string
	Served string
	HasReq bool
}

// RoundConfig is one round's inputs.
//
// InWindow is required: it is the caller's `dateInRange` predicate, and the
// `retired` counter only weighs delivered keys on dates the collector's window
// covers, per alias group (spec L186/L188). A nil predicate therefore means `retired` is always 0,
// which silently hides retired keys; a caller that has no window concept must
// still pass a predicate returning true for the dates it scanned.
//
// Corpus is required on any path that can consult the ledger: the pricing
// lookups follow catalogue.go's convention and panic on a nil corpus, because a
// missing directory is a wiring bug and treating every name as unpriced would
// rename priced rows to `unpriced` ones and then freeze that in a decision.
// Everything else is nil-safe, so a miswired caller gets a plain alias answer.
type RoundConfig struct {
	Endpoint        string
	State           *State
	Counters        *Diagnostics
	Corpus          *nativepricing.Corpus
	Candidates      func(messageID string) []Candidate
	FrozenThrough   string
	RoutingEnabled  bool
	MarkerPresent   bool
	LedgerAvailable bool
	ReadOnly        bool
	DecisionsMax    int
	InWindow        func(date string) bool
}

// roundMode is the four switch forms of spec L227, plus the read-only session
// chain which takes precedence over all of them.
type roundMode int

const (
	modeOn roundMode = iota
	modeOffWithMarker
	modeDamaged
	modeNeverEnabled
)

// ResolveRound decides one round of renames class by class. It mutates only the
// state it is handed (booked decisions, sharedIds), never the diagnostics file
// directly and never delivered keys, and ReadOnly mutates nothing at all.
//
// Callers must pass the collector's `dateInRange` equivalent as
// RoundConfig.InWindow; the package cannot import the claude adapter to ask for
// it, and a nil predicate leaves `retired` permanently at zero.
//
// The decision cap (spec L164) stops new ledger-driven renames and same-price
// no-ops the moment the state reaches the limit, including part-way through a
// round; key-preserving actions (pinning, class-conflict unification, back-fill)
// stay allowed and may cross the cap. Reaching the cap reports state-full once
// per round and sets the state-full flag.
//
// Privacy: identities, paths and ledger text never reach Counters; only the
// fixed counter and flag names of diagnostics.go are written, and TopModels is
// left alone because the caller owns the model list.
func ResolveRound(classes []Class, displayOf func(raw string, fast bool) string, cfg RoundConfig) []Resolved {
	resolved := make([]Resolved, len(classes))
	if cfg.ReadOnly {
		return resolveReadOnly(classes, resolved, cfg)
	}
	var mode roundMode
	switch {
	case cfg.RoutingEnabled:
		mode = modeOn
	case cfg.MarkerPresent:
		mode = modeOffWithMarker
	case stateHasDecisionEntries(cfg.State):
		mode = modeDamaged
		cfg.Counters.AddCount(CounterStateMissing, 1)
		cfg.Counters.SetFlag(FlagBoundsReconstructed, true)
	default:
		// Form (1), never enabled: no ledger read, no marker touch, no sharedIds
		// write, no decision of any kind, only the alias display.
		return resolved
	}

	full := false
	stateFullReported := false
	reportStateFull := func() {
		if stateFullReported {
			return
		}
		stateFullReported = true
		full = true
		cfg.Counters.AddCount(CounterStateFull, 1)
		cfg.Counters.SetFlag(FlagStateFull, true)
	}
	// Form (2), the damaged marker, never creates ledger-driven decisions or
	// same-price no-ops, so the cap has nothing to stop there.
	capApplies := mode == modeOn || mode == modeOffWithMarker
	maybeReportStateFull := func() {
		if capApplies && !full && decisionCapReached(cfg) {
			reportStateFull()
		}
	}
	maybeReportStateFull()

	deliveredCache := map[string]map[string]bool{}
	deliveredFor := func(date string) map[string]bool {
		if set, ok := deliveredCache[date]; ok {
			return set
		}
		set := deliveredKeySet(cfg.State, cfg.Endpoint, date)
		deliveredCache[date] = set
		return set
	}

	classByMsg := map[collisionSlot]map[int]struct{}{}
	messageOf := make([]string, len(classes))
	for i, class := range classes {
		ids := usableIdentities(class)
		seen := map[string]struct{}{}
		for _, id := range ids {
			mid := IdentityMessageID(id)
			if mid == "" {
				continue
			}
			slot := collisionSlot{date: class.UsageDate, mid: mid}
			owners := classByMsg[slot]
			if owners == nil {
				owners = map[int]struct{}{}
				classByMsg[slot] = owners
			}
			owners[i] = struct{}{}
			if _, ok := seen[mid]; ok {
				continue
			}
			seen[mid] = struct{}{}
			if messageOf[i] == "" {
				messageOf[i] = mid
			}
		}
	}
	// A collision is judged inside one usage date. Decisions are bucketed per date and
	// the ledger answers one name per id, so two dates holding the same id are the same
	// call re-emitted under a later timestamp (dedupe keys classes by date) and each copy
	// renames to that one answer. Keying on the bare id instead let a single wide window
	// mark a machine's whole id set shared, permanently, with no way to explain it later.
	collided := map[collisionSlot]bool{}
	collidedIDs := map[string]struct{}{}
	for slot, owners := range classByMsg {
		if len(owners) > 1 {
			collided[slot] = true
			collidedIDs[slot.mid] = struct{}{}
		}
	}
	if cfg.State != nil && len(collidedIDs) > 0 {
		mids := make([]string, 0, len(collidedIDs))
		for mid := range collidedIDs {
			mids = append(mids, mid)
		}
		sort.Strings(mids)
		for _, mid := range mids {
			cfg.State.AddSharedID(mid)
		}
	}

	outcomes := make([]classOutcome, len(classes))
	countedShared := map[string]bool{}
	countedConflict := map[string]bool{}
	countedReqMissing := map[string]bool{}

	for i := range classes {
		class := classes[i]
		o := &outcomes[i]
		ids := usableIdentities(class)
		o.ids = ids
		o.sortKey = classSortKey(ids)
		o.finalDisplay = class.DisplayName
		o.rewritable = !class.Skippable && len(ids) > 0
		if !o.rewritable {
			// Skippable and identity-less classes only carry the alias key.
			continue
		}

		entries := bookedEntries(cfg.State, cfg.Endpoint, class.UsageDate, ids)
		if len(entries) > 0 {
			o.hadPreRound = true
			chosen, conflict := chooseBookedDecision(entries, deliveredFor(class.UsageDate))
			o.finalDisplay = chosen.Display
			resolved[i] = resolvedOf(chosen)
			if conflict {
				cfg.Counters.AddCount(CounterClassConflict, 1)
			}
			if cfg.State != nil {
				for _, id := range ids {
					cfg.State.SetDecision(cfg.Endpoint, class.UsageDate, id, chosen)
				}
			}
			maybeReportStateFull()
			continue
		}

		if belowBound(cfg.FrozenThrough, class.UsageDate) {
			cfg.Counters.AddCount(CounterBelowBound, 1)
			continue
		}

		msgID := messageOf[i]
		shared := msgID != "" && (collided[collisionSlot{date: class.UsageDate, mid: msgID}] ||
			(cfg.State != nil && cfg.State.HasSharedID(msgID)))
		if shared {
			if !countedShared[msgID] {
				countedShared[msgID] = true
				cfg.Counters.AddCount(CounterSharedID, 1)
			}
			continue
		}

		maybeReportStateFull()
		if mode == modeDamaged || !cfg.LedgerAvailable || full || cfg.Candidates == nil {
			continue
		}

		candidates := cfg.Candidates(msgID)
		// req-missing is counted per consulted join entry, the unit spec L195
		// gives it (it sits beside the per-entry no-msgid there): the magpie
		// answer exists and carries no request name. The loader's per-row tally
		// stays out of the report - it counts rows no entry ever joins - and the
		// message id is marked only when a count landed, so an id consulted
		// twice can never double-count.
		if !countedReqMissing[msgID] {
			for _, c := range candidates {
				if c.Ledger == LedgerMagpie && !c.HasReq {
					countedReqMissing[msgID] = true
					cfg.Counters.AddCount(CounterReqMissing, 1)
					break
				}
			}
		}
		remaining := make([]weightedCandidate, 0, len(candidates))
		for _, c := range candidates {
			if c.Model == class.RawModel {
				continue
			}
			target, priced, row := pickTargetRow(cfg.Corpus, c.Model, c.Served, class.TimestampMs)
			remaining = append(remaining, weightedCandidate{cand: c, target: target, priced: priced, row: row})
		}
		if len(remaining) == 0 {
			continue
		}

		var chosen weightedCandidate
		if len(remaining) == 1 {
			chosen = remaining[0]
		} else {
			pricedCount := 0
			for _, w := range remaining {
				if w.priced {
					pricedCount++
				}
			}
			switch {
			case pricedCount == 0:
				// Both sides miss: not a conflict, take the magpie member id.
				chosen = preferredCandidate(remaining)
			case pricedCount == len(remaining):
				allSame := true
				for k := 1; k < len(remaining); k++ {
					if !sameRates(remaining[0].row, remaining[k].row, class.Fast) {
						allSame = false
						break
					}
				}
				if !allSame {
					if !countedConflict[msgID] {
						countedConflict[msgID] = true
						cfg.Counters.AddCount(CounterConflict, 1)
					}
					continue
				}
				chosen = preferredCandidate(remaining)
			default:
				chosen = preferredPricedCandidate(remaining)
			}
		}

		trimmedTarget, ok := ValidModelName(chosen.target)
		if !ok {
			continue
		}
		target := trimmedTarget
		// lhs row is looked up once; the chosen candidate already carries its row,
		// so the same-price verdict costs no extra lookup on the target side.
		lhsRow, lhsHit := findRow(cfg.Corpus, class.RawModel, class.TimestampMs)
		rhsHit := chosen.priced
		same := lhsHit && rhsHit && sameRates(lhsRow, chosen.row, class.Fast)
		// The served ladder can resolve back to the alias itself: the candidate's
		// model prices nowhere and its served column is the transcript spelling. The
		// decision the rename branch would book is then byte-identical to not
		// renaming, so it files as the same-price no-op instead. The group-name
		// prefix exception exists because a group name never describes what
		// answered - a target that *is* the alias answers nothing new either, so it
		// takes the same noop door and never books `renamed`/`group-name` for a
		// change that did not happen (round 38 T-A F3).
		unchanged := target == class.RawModel
		if unchanged || (same && !IsGroupName(class.RawModel)) {
			if _, ok := ValidModelName(class.DisplayName); !ok {
				continue
			}
			if !hasDecisionRoom(cfg, class.UsageDate, ids) {
				reportStateFull()
				continue
			}
			decision := Decision{Model: class.RawModel, Display: class.DisplayName}
			bookDecision(cfg, class, ids, decision)
			maybeReportStateFull()
			o.newNoop = true
			o.finalDisplay = class.DisplayName
			resolved[i] = resolvedOf(decision)
			continue
		}

		if mode == modeOffWithMarker {
			// While the switch is off only the same-price verdict above may book;
			// a new rename is suppressed.
			continue
		}
		display := target
		if displayOf != nil {
			display = displayOf(target, class.Fast)
		}
		trimmedDisplay, ok := ValidModelName(display)
		if !ok {
			continue
		}
		if !hasDecisionRoom(cfg, class.UsageDate, ids) {
			reportStateFull()
			continue
		}
		decision := Decision{Model: target, Display: trimmedDisplay}
		bookDecision(cfg, class, ids, decision)
		maybeReportStateFull()
		o.newRename = true
		o.groupName = IsGroupName(class.RawModel)
		o.finalDisplay = trimmedDisplay
		switch {
		case lhsHit && !rhsHit:
			o.priceMove = priceToUnpriced
		case !lhsHit && rhsHit:
			o.priceMove = priceToPriced
		}
		resolved[i] = resolvedOf(decision)
	}

	// Step 2: per alias group (D, A), make sure the delivered alias key still has
	// a carrier, pinning the smallest safe class back onto it when it does not.
	type groupKey struct{ date, alias string }
	groups := map[groupKey][]int{}
	for i, class := range classes {
		key := groupKey{date: class.UsageDate, alias: class.DisplayName}
		groups[key] = append(groups[key], i)
	}
	keys := make([]groupKey, 0, len(groups))
	for key := range groups {
		keys = append(keys, key)
	}
	sort.Slice(keys, func(a, b int) bool {
		if keys[a].date != keys[b].date {
			return keys[a].date < keys[b].date
		}
		return keys[a].alias < keys[b].alias
	})
	for _, key := range keys {
		if belowBound(cfg.FrozenThrough, key.date) {
			continue
		}
		delivered := deliveredFor(key.date)
		if !delivered[key.alias] {
			continue
		}
		members := groups[key]
		bearer := false
		for _, idx := range members {
			if outcomes[idx].finalDisplay == key.alias {
				bearer = true
				break
			}
		}
		if bearer {
			continue
		}
		chosenIdx := -1
		chosenKey := ""
		for _, idx := range members {
			o := &outcomes[idx]
			if !o.rewritable {
				continue
			}
			safe := !delivered[o.finalDisplay]
			if !safe {
				for _, other := range members {
					if other != idx && outcomes[other].finalDisplay == o.finalDisplay {
						safe = true
						break
					}
				}
			}
			if !safe {
				continue
			}
			if chosenIdx == -1 || o.sortKey < chosenKey || (o.sortKey == chosenKey && idx < chosenIdx) {
				chosenIdx = idx
				chosenKey = o.sortKey
			}
		}
		if chosenIdx == -1 {
			cfg.Counters.AddCount(CounterOrphanSkipped, 1)
			continue
		}
		o := &outcomes[chosenIdx]
		class := classes[chosenIdx]
		rewrite := Decision{Model: class.RawModel, Display: key.alias}
		if o.hadPreRound {
			cfg.Counters.AddCount(CounterPinnedOrphan, 1)
		} else {
			cfg.Counters.AddCount(CounterPinned, 1)
		}
		if cfg.State != nil {
			for _, id := range o.ids {
				cfg.State.SetDecision(cfg.Endpoint, key.date, id, rewrite)
			}
		}
		maybeReportStateFull()
		o.finalDisplay = key.alias
		o.pinned = true
		resolved[chosenIdx] = resolvedOf(rewrite)
	}

	// Rename and same-price counters describe the final outcome of a class: a
	// class that was pinned back onto the alias did not keep a rename.
	for i := range classes {
		o := outcomes[i]
		if o.pinned {
			continue
		}
		switch {
		case o.newNoop:
			cfg.Counters.AddCount(CounterNoopSamePrice, 1)
		case o.newRename:
			cfg.Counters.AddCount(CounterRenamed, 1)
			switch o.priceMove {
			case priceToUnpriced:
				cfg.Counters.AddCount(CounterPricedToUnpriced, 1)
			case priceToPriced:
				cfg.Counters.AddCount(CounterUnpricedToPriced, 1)
			}
			if o.groupName {
				cfg.Counters.AddCount(CounterGroupName, 1)
			}
		}
	}

	// retired: the alias groups behind delivered claude keys that have no entry
	// this round, only for dates the caller's window covers. Two delivered
	// spellings of one group retire as one; delivered keys are never deleted.
	if cfg.InWindow != nil && cfg.State != nil {
		dates := make([]string, 0, len(cfg.State.DeliveredByEndpoint[cfg.Endpoint]))
		for date := range cfg.State.DeliveredByEndpoint[cfg.Endpoint] {
			dates = append(dates, date)
		}
		sort.Strings(dates)
		for _, date := range dates {
			if !cfg.InWindow(date) {
				continue
			}
			keys := cfg.State.DeliveredClaude(cfg.Endpoint, date)
			if len(keys) == 0 {
				continue
			}
			covered := map[string]bool{}
			for i, class := range classes {
				if class.UsageDate != date {
					continue
				}
				covered[class.DisplayName] = true
				if outcomes[i].finalDisplay != "" {
					covered[outcomes[i].finalDisplay] = true
				}
			}
			// spec L188's unit is the alias group that lost every entry, not the
			// delivered key (round 38 T-A F4): a decision entry pairs the raw
			// alias with the display it booked, so one group can hold two
			// delivered spellings and retire as one. A name no entry carries is
			// its own group, and a display claimed by two aliases merges nothing
			// - it stands alone so the aliases stay countable separately.
			aliasOf := map[string][]string{}
			for _, decision := range cfg.State.DecisionsByEndpoint[cfg.Endpoint][date] {
				if decision.Model != decision.Display {
					aliasOf[decision.Display] = append(aliasOf[decision.Display], decision.Model)
				}
			}
			groups := map[string]bool{}
			for _, key := range keys {
				if covered[key] {
					continue
				}
				group := key
				if names := aliasOf[key]; len(names) == 1 {
					group = names[0]
				}
				groups[group] = true
			}
			cfg.Counters.AddCount(CounterRetired, len(groups))
		}
	}

	return resolved
}

type classOutcome struct {
	ids          []string
	sortKey      string
	rewritable   bool
	hadPreRound  bool
	finalDisplay string
	newNoop      bool
	newRename    bool
	groupName    bool
	pinned       bool
	priceMove    int
}

const (
	priceNoMove = iota
	priceToUnpriced
	priceToPriced
)

type bookedEntry struct {
	identity string
	decision Decision
}

type weightedCandidate struct {
	cand   Candidate
	target string
	priced bool
	row    nativepricing.CorpusModel
}

// resolveReadOnly is the preview and routing-status path (spec L221): booked
// decisions come back verbatim, nothing is booked, unified, back-filled, pinned
// or counted, and the ledger is never consulted.
func resolveReadOnly(classes []Class, resolved []Resolved, cfg RoundConfig) []Resolved {
	for i, class := range classes {
		if class.Skippable {
			continue
		}
		ids := usableIdentities(class)
		if len(ids) == 0 {
			continue
		}
		entries := bookedEntries(cfg.State, cfg.Endpoint, class.UsageDate, ids)
		if len(entries) == 0 {
			continue
		}
		chosen, _ := chooseBookedDecision(entries, deliveredKeySet(cfg.State, cfg.Endpoint, class.UsageDate))
		resolved[i] = resolvedOf(chosen)
	}
	return resolved
}

func bookDecision(cfg RoundConfig, class Class, ids []string, decision Decision) {
	if cfg.State == nil {
		return
	}
	for _, id := range ids {
		cfg.State.SetDecision(cfg.Endpoint, class.UsageDate, id, decision)
	}
}

func usableIdentities(class Class) []string {
	ids := make([]string, 0, len(class.MemberIdentities))
	for _, id := range class.MemberIdentities {
		if id == "" {
			continue
		}
		ids = append(ids, id)
	}
	return ids
}

func classSortKey(ids []string) string {
	if len(ids) == 0 {
		return ""
	}
	min := ids[0]
	for _, id := range ids[1:] {
		if id < min {
			min = id
		}
	}
	return min
}

func bookedEntries(state *State, endpoint, date string, ids []string) []bookedEntry {
	if state == nil {
		return nil
	}
	var entries []bookedEntry
	for _, id := range ids {
		if decision, ok := state.Decision(endpoint, date, id); ok {
			entries = append(entries, bookedEntry{identity: id, decision: decision})
		}
	}
	return entries
}

// chooseBookedDecision picks one decision for a class whose member identities
// disagree (mechanism 3): the display already present in delivered[D] wins when
// exactly one distinct decided display is delivered; otherwise (zero or several
// delivered displays, or the same display with different models) the class sort
// key - its smallest member identity string - arbitrates.
func chooseBookedDecision(entries []bookedEntry, delivered map[string]bool) (Decision, bool) {
	first := entries[0].decision
	allSame := true
	for _, entry := range entries[1:] {
		if entry.decision != first {
			allSame = false
			break
		}
	}
	if allSame {
		return first, false
	}
	distinct := map[string]bool{}
	for _, entry := range entries {
		distinct[entry.decision.Display] = true
	}
	var inDelivered []string
	for display := range distinct {
		if delivered[display] {
			inDelivered = append(inDelivered, display)
		}
	}
	pool := entries
	if len(inDelivered) == 1 {
		targetDisplay := inDelivered[0]
		pool = make([]bookedEntry, 0, len(entries))
		for _, entry := range entries {
			if entry.decision.Display == targetDisplay {
				pool = append(pool, entry)
			}
		}
	}
	best := pool[0]
	for _, entry := range pool[1:] {
		if entry.identity < best.identity {
			best = entry
		}
	}
	return best.decision, true
}

func deliveredKeySet(state *State, endpoint, date string) map[string]bool {
	set := map[string]bool{}
	if state == nil {
		return set
	}
	for _, key := range state.DeliveredClaude(endpoint, date) {
		set[key] = true
	}
	return set
}

// hasDecisionEntries reports whether a decisions bucket holds any booked decision.
// The distinction is what makes "judged by entries, not by structural keys" work: a
// bucket that was only materialized is empty content, and reading it as evidence would
// turn every machine that ever went through a first enable into a permanent
// reconstruction. It lives here because state.go no longer needs it: that layer now
// treats any decisions key without a delivered side as damaged outright, while the
// resolver's switch-form test still asks whether a valid state holds entries.
func hasDecisionEntries(days map[string]map[string]Decision) bool {
	for _, entries := range days {
		if len(entries) > 0 {
			return true
		}
	}
	return false
}

func stateHasDecisionEntries(state *State) bool {
	if state == nil {
		return false
	}
	for _, days := range state.DecisionsByEndpoint {
		if hasDecisionEntries(days) {
			return true
		}
	}
	return false
}

// decisionUsage reports how many decisions the state already holds and the cap
// this round runs under.
func decisionUsage(cfg RoundConfig) (count, limit int) {
	limit = cfg.DecisionsMax
	if limit <= 0 {
		limit = DecisionsLimit(nil)
	}
	if cfg.State != nil {
		count = cfg.State.DecisionCount()
	}
	return count, limit
}

func decisionCapReached(cfg RoundConfig) bool {
	count, limit := decisionUsage(cfg)
	return count >= limit
}

// hasDecisionRoom reports whether a new decision for these member identities fits
// inside the cap. The check runs per class just before the decision is booked, not
// once per round: a round with many classes would otherwise cross the cap by one
// entry per class. Entries the identity already holds are not counted again, and a
// nil state persists nothing. Key-preserving actions never ask this question.
func hasDecisionRoom(cfg RoundConfig, date string, ids []string) bool {
	if cfg.State == nil {
		return true
	}
	count, limit := decisionUsage(cfg)
	existing := cfg.State.DecisionsByEndpoint[cfg.Endpoint][date]
	seen := make(map[string]struct{}, len(ids))
	added := 0
	for _, id := range ids {
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		if _, exists := existing[id]; !exists {
			added++
		}
	}
	return count+added <= limit
}

func belowBound(frozenThrough, date string) bool {
	return frozenThrough != "" && date != "" && date <= frozenThrough
}

// pickTargetRow is PickTarget with the chosen row handed back so the same lookup
// feeds both the chain-rate comparison and the same-price verdict. It follows
// findRow's convention: a nil corpus is a wiring bug and panics.
func pickTargetRow(corpus *nativepricing.Corpus, model, served string, atMillis int64) (target string, priced bool, row nativepricing.CorpusModel) {
	if r, ok := findRow(corpus, model, atMillis); ok {
		return model, true, r
	}
	if r, ok := findRow(corpus, served, atMillis); ok {
		return served, true, r
	}
	return model, false, nativepricing.CorpusModel{}
}

func preferredCandidate(list []weightedCandidate) weightedCandidate {
	for _, w := range list {
		if w.cand.Ledger == LedgerMagpie {
			return w
		}
	}
	return list[0]
}

func preferredPricedCandidate(list []weightedCandidate) weightedCandidate {
	for _, w := range list {
		if w.priced && w.cand.Ledger == LedgerMagpie {
			return w
		}
	}
	for _, w := range list {
		if w.priced {
			return w
		}
	}
	return list[0]
}

func resolvedOf(d Decision) Resolved {
	model := d.Model
	display := d.Display
	return Resolved{Model: &model, Display: &display}
}
