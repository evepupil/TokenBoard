package routing

// Stage 1 detects what a routing-aware rename would do without changing any
// collected data. It loads both gateway ledgers read-only, joins their usable
// response ids against the Claude entries a caller hands it - eagerly, or
// deferred through DetectOptions.LoadEntries so a machine with neither ledger
// pays neither the transcript rescan nor the pricing preparation - and prices
// every hypothetical rename with the same catalogue helpers stage 2 uses. Any
// ledger failure is folded into Diagnostics; Detect itself reports an error only
// when the caller's context is cancelled or a deferred entry load fails.
//
// The package cannot import adapters/claude (the adapter imports routing in
// stage 2), so the Claude-side row crosses the seam as DetectEntry and the
// prepared pricing directory is injected as a corpus.

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// DetectEntry is one Claude-side row for the hypothetical join. Callers filter
// it to the daily dedupe survivors in the collection window before passing it
// in; Skippable marks advisor/synthetic/empty-model/"all" rows exactly like
// Class.Skippable in stage 2.
type DetectEntry struct {
	MessageID   string
	Model       string
	Fast        bool
	UsageDate   string
	TimestampMs int64
	Skippable   bool
}

// DetectOptions configures one detection pass. LoadOptions carries the home
// directory, environment seam, ledger window, state dir and clock; Entries and
// Corpus are the Claude rows and prepared pricing directory the CLI collects
// for the round.
//
// LoadEntries is the deferred form of that pair (final review C2). The Claude
// corpus and the pricing preparation are the expensive half of a detection
// round - on this machine the rescan measured 107s of wall clock - and they are
// worthless when neither ledger has anything to join: an absent gateway has no
// rename candidates no matter how many transcripts are read. A caller that
// takes this form hands over the whole expensive half as a closure, and Detect
// calls it only after loading the ledgers, and only when at least one presence
// is not absent. Both absent: the closure is never called, the join loop runs
// over no entries, and `scanned` reports 0 - the honest shape of "nothing was
// rescanned", accepted on record in the design addendum, not a dropped report.
// One `unreadable` is NOT a skip: the gateway exists there, the counters this
// round reports describe a real attempt, and skipping would fold it into the
// same zero as "no gateway installed". When LoadEntries is set it owns the
// pass outright: the both-absent branch drops the eager Entries/Corpus values
// before anything can read them, and every other branch works from the pair the
// closure returns - a caller can not half-defer the pass and price one round
// from two directories.
//
// loadMagpie and loadCCSwitch are test-only injection points. Nil selects the
// real read-only loaders, which is the only path production code takes.
type DetectOptions struct {
	LoadOptions
	DetectTerminal bool
	Entries        []DetectEntry
	Corpus         *nativepricing.Corpus
	LoadEntries    func() ([]DetectEntry, *nativepricing.Corpus, error)
	loadMagpie     func(LoadOptions) (MagpieIndex, error)
	loadCCSwitch   func(LoadOptions) (CCSwitchIndex, error)
}

// DetectModelCount is one entry in the terminal-only top-unpriced list.
type DetectModelCount struct {
	Model string
	Count int
}

// DetectTerminal carries the fields the design allows only on the terminal:
// the usable id total, the CC Switch proxy-row count, the agent distribution,
// the matched candidate root names (absent ledgers are omitted), the full
// top-unpriced list and the average target-choice price ratio. None of these
// live on Diagnostics, so no writer can persist them by accident.
type DetectTerminal struct {
	MagpiePresence       Presence
	MagpieRoot           string
	CCSwitchPresence     Presence
	CCSwitchRoot         string
	IDs                  int
	ProxyRows            int
	Agent                map[string]int
	Roots                []string
	TopUnpriced          []DetectModelCount
	TargetChoiceDeltaAvg float64
	counts               map[string]int
	rendered             bool
}

// Detect runs the stage-1 read-only detection pass. Diagnostics holds the
// persisted counter/presence/error vocabulary; DetectTerminal is populated
// only when opts.DetectTerminal is true. Ledger load errors become Diagnostic
// entries and never fail the pass, because the pass must not take down the
// source it observes.
func Detect(ctx context.Context, opts DetectOptions) (Diagnostics, DetectTerminal, error) {
	diag := NewDiagnostics()
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return *diag, DetectTerminal{}, err
	}

	loadMagpie := opts.loadMagpie
	if loadMagpie == nil {
		loadMagpie = LoadMagpie
	}
	loadCCSwitch := opts.loadCCSwitch
	if loadCCSwitch == nil {
		loadCCSwitch = LoadCCSwitch
	}
	magpie, magpieErr := loadMagpie(opts.LoadOptions)
	ccSwitch, ccSwitchErr := loadCCSwitch(opts.LoadOptions)
	if err := ctx.Err(); err != nil {
		return *diag, DetectTerminal{}, err
	}

	// Loader counters are ledger facts (absent/unreadable, truncation, row
	// skips, ambiguous ids, ...). req-missing is the one counter the spec
	// defines per join entry, so it is recomputed below instead of copied
	// (AddLoaderCounts drops the loader's per-row tally).
	diag.AddLoaderCounts(magpie.Counts)
	diag.AddLoaderCounts(ccSwitch.Counts)

	magpiePresence := magpie.Presence
	if magpiePresence == "" {
		if magpieErr != nil {
			magpiePresence = PresenceUnreadable
		} else {
			magpiePresence = PresenceAbsent
		}
	}
	ccSwitchPresence := ccSwitch.Presence
	if ccSwitchPresence == "" {
		if ccSwitchErr != nil {
			ccSwitchPresence = PresenceUnreadable
		} else {
			ccSwitchPresence = PresenceAbsent
		}
	}
	diag.SetPresence(LedgerMagpie, magpiePresence)
	diag.SetPresence(LedgerCCSwitch, ccSwitchPresence)
	diag.AddError(magpieErr)
	diag.AddError(ccSwitchErr)

	// C2's short circuit, on the presence the loaders just reported: each
	// ledger is read exactly once above, and the entry closure - the claude
	// rescan and the pricing preparation - only runs when at least one family
	// is more than absent. Both absent drops both eager locals (corpus is dead
	// with an empty join, and dropping it keeps the documented claim literal):
	// the loop below runs over no entries and says so with scanned=0, while the
	// ledger-side counters and presence still land unchanged.
	entries := opts.Entries
	corpus := opts.Corpus
	if opts.LoadEntries != nil {
		if magpiePresence == PresenceAbsent && ccSwitchPresence == PresenceAbsent {
			entries, corpus = nil, nil
		} else {
			var err error
			entries, corpus, err = opts.LoadEntries()
			if err != nil {
				return *diag, DetectTerminal{}, err
			}
		}
	}

	term := DetectTerminal{
		MagpiePresence:   magpiePresence,
		MagpieRoot:       magpie.RootName,
		CCSwitchPresence: ccSwitchPresence,
		CCSwitchRoot:     ccSwitch.RootName,
	}
	if opts.DetectTerminal {
		term.ProxyRows = ccSwitch.Rows
		term.IDs = detectUsableIDCount(magpie, ccSwitch)
		term.Agent = detectAgentDistribution(magpie)
		term.Roots = detectMatchedRoots(magpiePresence, magpie.RootName, ccSwitchPresence, ccSwitch.RootName)
	}

	nowMillis := int64(0)
	if !opts.Now.IsZero() {
		nowMillis = opts.Now.UnixMilli()
	}
	countedConflict := map[string]bool{}
	topUnpriced := map[string]int{}
	var deltaSum float64
	var deltaSamples int

	for _, entry := range entries {
		diag.AddCount(CounterScanned, 1)
		if entry.Skippable {
			continue
		}
		rawModel := strings.TrimSpace(entry.Model)
		if rawModel == "" || rawModel == "all" {
			continue
		}
		msgID := entry.MessageID
		if msgID == "" {
			diag.AddCount(CounterNoMsgID, 1)
			continue
		}

		var candidates []detectCandidate
		matched := false
		if mc, ok := magpie.Usable(msgID); ok {
			matched = true
			if !mc.HasReq {
				diag.AddCount(CounterReqMissing, 1)
			}
			candidates = append(candidates, detectCandidate{
				ledger: LedgerMagpie,
				model:  strings.TrimSpace(mc.Model),
				served: strings.TrimSpace(mc.Served),
				hasReq: mc.HasReq,
			})
		}
		if model, ok := ccSwitch.ByRequestID["session:"+msgID]; ok {
			if model = strings.TrimSpace(model); model != "" {
				matched = true
				candidates = append(candidates, detectCandidate{
					ledger: LedgerCCSwitch,
					model:  model,
				})
			}
		}
		if !matched {
			continue
		}
		diag.AddCount(CounterJoinHit, 1)

		ts := entry.TimestampMs
		if ts == 0 {
			ts = nowMillis
		}

		// A candidate equal to the recorded alias would be a no-op rename, and
		// chain step 1 drops it before any pricing comparison.
		remaining := make([]detectCandidate, 0, len(candidates))
		for _, candidate := range candidates {
			if candidate.model == "" || candidate.model == rawModel {
				continue
			}
			// The target ladder is the stage-2 rule itself (catalogue.go), so a
			// change to it can never leave stage 1 measuring the old rule.
			target, priced := PickTarget(corpus, candidate.model, candidate.served, ts)
			candidate.target = target
			candidate.priced = priced
			remaining = append(remaining, candidate)
		}
		if len(remaining) == 0 {
			continue
		}

		var chosen detectCandidate
		if len(remaining) == 1 {
			chosen = remaining[0]
		} else {
			pricedCount := 0
			for _, candidate := range remaining {
				if candidate.priced {
					pricedCount++
				}
			}
			switch {
			case pricedCount == 0:
				// Both sides miss: not a conflict, take the magpie member id.
				chosen = detectPreferredCandidate(remaining)
			case pricedCount == len(remaining):
				allSame := true
				for index := 1; index < len(remaining); index++ {
					if same, _, _ := SamePrice(corpus, remaining[0].target, remaining[index].target, ts, entry.Fast); !same {
						allSame = false
						break
					}
				}
				if !allSame {
					if !countedConflict[msgID] {
						countedConflict[msgID] = true
						diag.AddCount(CounterConflict, 1)
					}
					continue
				}
				chosen = detectPreferredCandidate(remaining)
			default:
				chosen = detectPreferredPricedCandidate(remaining)
			}
		}

		target, ok := ValidModelName(chosen.target)
		if !ok {
			continue
		}

		// target-choice-price-delta measures the choice between the magpie
		// member id and its vendor spelling when both price to different rows.
		// The "different" verdict is the shared comparison; the ratio needs the
		// two rows themselves.
		if chosen.ledger == LedgerMagpie && chosen.served != "" {
			same, modelHit, servedHit := SamePrice(corpus, chosen.model, chosen.served, ts, entry.Fast)
			if modelHit && servedHit && !same {
				diag.AddCount(CounterTargetPriceDelta, 1)
				modelRow, _ := findRow(corpus, chosen.model, ts)
				servedRow, _ := findRow(corpus, chosen.served, ts)
				if ratio, ok := detectPriceRatio(modelRow, servedRow); ok {
					deltaSum += ratio
					deltaSamples++
				}
			}
		}

		same, lhsHit, rhsHit := SamePrice(corpus, rawModel, target, ts, entry.Fast)
		// The same gate ResolveRound books with (round 38 T-A F3): a served
		// ladder that resolves back to the alias itself renames nothing, so it
		// counts as the same-price no-op here too - group names included.
		// Leaving this stage on the old gate had stage 1 reporting `renamed`
		// for the exact shape stage 2 files as noop.
		unchanged := target == rawModel
		if unchanged || (same && !IsGroupName(rawModel)) {
			diag.AddCount(CounterNoopSamePrice, 1)
			continue
		}

		diag.AddCount(CounterRenamed, 1)
		if IsGroupName(rawModel) {
			diag.AddCount(CounterGroupName, 1)
		}
		switch {
		case lhsHit && !rhsHit:
			diag.AddCount(CounterPricedToUnpriced, 1)
		case !lhsHit && rhsHit:
			diag.AddCount(CounterUnpricedToPriced, 1)
		}
		if !rhsHit {
			topUnpriced[target]++
		}
	}

	names := make([]string, 0, len(topUnpriced))
	for name := range topUnpriced {
		names = append(names, name)
	}
	sort.Slice(names, func(a, b int) bool {
		if topUnpriced[names[a]] != topUnpriced[names[b]] {
			return topUnpriced[names[a]] > topUnpriced[names[b]]
		}
		return names[a] < names[b]
	})
	for _, name := range names {
		diag.AddModel(name)
	}

	if opts.DetectTerminal {
		term.counts = make(map[string]int, len(diag.Counts))
		for name, value := range diag.Counts {
			term.counts[name] = value
		}
		term.TopUnpriced = make([]DetectModelCount, 0, len(names))
		for _, name := range names {
			term.TopUnpriced = append(term.TopUnpriced, DetectModelCount{Model: name, Count: topUnpriced[name]})
		}
		if deltaSamples > 0 {
			term.TargetChoiceDeltaAvg = deltaSum / float64(deltaSamples)
		}
		term.rendered = true
	}

	return *diag, term, nil
}

type detectCandidate struct {
	ledger string
	model  string
	served string
	hasReq bool
	target string
	priced bool
}

func detectPreferredCandidate(list []detectCandidate) detectCandidate {
	for _, candidate := range list {
		if candidate.ledger == LedgerMagpie {
			return candidate
		}
	}
	return list[0]
}

func detectPreferredPricedCandidate(list []detectCandidate) detectCandidate {
	for _, candidate := range list {
		if candidate.priced && candidate.ledger == LedgerMagpie {
			return candidate
		}
	}
	for _, candidate := range list {
		if candidate.priced {
			return candidate
		}
	}
	return list[0]
}

// detectPriceRatio reports the factor between two priced rows. The score is
// the sum of the four base per-token rates, the same fields CostFromPricing
// reads without picking a representative token mix; above-threshold bands and
// the fast multiplier are excluded so the factor tracks list prices. Rows with
// no positive rate yield no sample rather than an infinite ratio.
func detectPriceRatio(lhs, rhs nativepricing.CorpusModel) (float64, bool) {
	lhsScore := detectRateScore(lhs)
	rhsScore := detectRateScore(rhs)
	if lhsScore <= 0 || rhsScore <= 0 {
		return 0, false
	}
	high, low := lhsScore, rhsScore
	if low > high {
		high, low = low, high
	}
	return high / low, true
}

func detectRateScore(row nativepricing.CorpusModel) float64 {
	return row.Input + row.Output + row.CacheRead + row.CacheCreate
}

func detectUsableIDCount(magpie MagpieIndex, ccSwitch CCSwitchIndex) int {
	ids := map[string]struct{}{}
	for responseID, candidates := range magpie.ByResponseID {
		if len(candidates) != 1 {
			continue
		}
		if responseID != "" {
			ids[responseID] = struct{}{}
		}
	}
	for requestID := range ccSwitch.ByRequestID {
		messageID := strings.TrimPrefix(requestID, "session:")
		if messageID != "" {
			ids[messageID] = struct{}{}
		}
	}
	return len(ids)
}

func detectAgentDistribution(magpie MagpieIndex) map[string]int {
	agents := map[string]int{}
	for _, candidates := range magpie.ByResponseID {
		for _, candidate := range candidates {
			agents[strings.TrimSpace(candidate.Agent)]++
		}
	}
	return agents
}

func detectMatchedRoots(magpiePresence Presence, magpieRoot string, ccSwitchPresence Presence, ccSwitchRoot string) []string {
	var roots []string
	if magpiePresence != PresenceAbsent && magpieRoot != "" {
		roots = append(roots, "magpie:"+magpieRoot)
	}
	if ccSwitchPresence != PresenceAbsent && ccSwitchRoot != "" {
		roots = append(roots, "cc-switch:"+ccSwitchRoot)
	}
	return roots
}

// Format renders the terminal block. Stage 1 prints counters in the fixed
// order of the design's example and appends the terminal-only fields; none of
// this output is persisted.
//
// ledger-budget sits on the same line as ledger-truncated because both answer the
// one question a zero join-hit raises on a large ledger: the pass hit a ledger
// limit rather than finding nothing. The budget is per family, never shared
// across the two (design addendum 2026-12-25, correcting the final review's
// "shared 2s" misreading of spec L267): the magpie side spends its 2s on one
// pass's read-back-to-tail plus start relocation together, while the CC Switch
// side holds its own opts.budget() and there ledger-budget only REPORTS that the
// completed query overran it - its hard bound is ccSwitchRowLimit, surfaced as
// ledger-truncated. status.mjs already prints the counter, so a terminal block
// that hid it would read as "no routing" on exactly the machines where the
// budget is the cause.
func (t DetectTerminal) Format() string {
	if !t.rendered {
		return ""
	}
	var builder strings.Builder
	count := func(name string) int {
		if t.counts == nil {
			return 0
		}
		return t.counts[name]
	}
	fmt.Fprintf(&builder, "%s ids=%d %s",
		detectFormatLedger("magpie", t.MagpiePresence, t.MagpieRoot),
		t.IDs,
		detectFormatLedger("cc-switch", t.CCSwitchPresence, t.CCSwitchRoot))
	if t.CCSwitchPresence == PresenceOK {
		fmt.Fprintf(&builder, " proxy-rows=%d", t.ProxyRows)
	}
	builder.WriteByte('\n')
	fmt.Fprintf(&builder, "  claude scanned %d | join-hit %d | ambiguous %d | no-msgid %d | req-missing %d\n",
		count(CounterScanned), count(CounterJoinHit), count(CounterAmbiguous), count(CounterNoMsgID), count(CounterReqMissing))
	fmt.Fprintf(&builder, "  renamed %d | noop-same-price %d | priced-to-unpriced %d | unpriced-to-priced %d | group-name %d\n",
		count(CounterRenamed), count(CounterNoopSamePrice), count(CounterPricedToUnpriced), count(CounterUnpricedToPriced), count(CounterGroupName))
	fmt.Fprintf(&builder, "  conflict %d | ledger-truncated %d | ledger-budget %d | target-choice-price-delta %d",
		count(CounterConflict), count(CounterLedgerTruncated), count(CounterLedgerBudget), count(CounterTargetPriceDelta))
	if delta := count(CounterTargetPriceDelta); delta > 0 && t.TargetChoiceDeltaAvg > 0 {
		fmt.Fprintf(&builder, " (avg %.1fx)", t.TargetChoiceDeltaAvg)
	}
	builder.WriteByte('\n')

	agents := make([]string, 0, len(t.Agent))
	for name := range t.Agent {
		agents = append(agents, name)
	}
	sort.Slice(agents, func(a, b int) bool {
		if t.Agent[agents[a]] != t.Agent[agents[b]] {
			return t.Agent[agents[a]] > t.Agent[agents[b]]
		}
		return agents[a] < agents[b]
	})
	// A poisoned ledger can hand this line free-text agent values of any length
	// and any cardinality (round 38 T-B P3-2). The block is terminal-only, but
	// even there it must stay readable: each label is capped at
	// detectAgentLabelRunes runes with an ellipsis, at most
	// detectAgentLabelCap labels are listed (count order, name tie-break), and
	// the labels that do not fit merge into one (其余 N 个) entry.
	agentParts := make([]string, 0, len(agents)+1)
	shown := agents
	overflow := 0
	if len(shown) > detectAgentLabelCap {
		overflow = len(shown) - detectAgentLabelCap
		shown = shown[:detectAgentLabelCap]
	}
	for _, name := range shown {
		label := detectAgentLabel(name)
		agentParts = append(agentParts, fmt.Sprintf("%s:%d", label, t.Agent[name]))
	}
	if overflow > 0 {
		agentParts = append(agentParts, fmt.Sprintf("(其余 %d 个)", overflow))
	}
	roots := "none"
	if len(t.Roots) > 0 {
		roots = strings.Join(t.Roots, ",")
	}
	fmt.Fprintf(&builder, "  [仅终端，不落盘] agent=[%s] · roots=%s\n", strings.Join(agentParts, ","), roots)

	if len(t.TopUnpriced) > 0 {
		parts := make([]string, 0, len(t.TopUnpriced))
		for _, item := range t.TopUnpriced {
			parts = append(parts, fmt.Sprintf("%s:%d", item.Model, item.Count))
		}
		fmt.Fprintf(&builder, "  [仅终端，不落盘] top-unpriced=[%s]\n", strings.Join(parts, ","))
	}
	return builder.String()
}

// The terminal agent list bounds (round 38 T-B P3-2): per-label rune cap and
// the number of labels printed before the rest merge into a count.
const (
	detectAgentLabelRunes = 64
	detectAgentLabelCap   = 8
)

// detectAgentLabel sanitizes and truncates one free-text agent spelling for
// the terminal list.
func detectAgentLabel(name string) string {
	label := detectTerminalText(name)
	if label == "" {
		return "(none)"
	}
	runes := []rune(label)
	if len(runes) > detectAgentLabelRunes {
		return string(runes[:detectAgentLabelRunes]) + "…"
	}
	return label
}

func detectFormatLedger(name string, presence Presence, root string) string {
	text := name + "=" + string(presence)
	if presence != PresenceAbsent && root != "" {
		text += "(" + root + ")"
	}
	return text
}

func detectTerminalText(value string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return '?'
		}
		return r
	}, value)
}
