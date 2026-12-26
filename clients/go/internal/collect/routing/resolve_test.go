package routing_test

import (
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// The resolver is the only place a rename is decided, so every rule it owns is pinned
// here by the three things a round leaves behind: the name each class delivers under,
// the decisions booked in the state, and the counters. A wrong call inside the resolver
// shows up as a delivered key that disappears, a decision that appears where the switch
// forbids one, or a counter that claims an action the round did not take.
//
// Fixture names follow the rest of the package: every pricing key is exact in a hand
// built corpus, and the miss names are spelled so that no catalogue key is contained
// in them at a price-key boundary.

const (
	rEndpoint = "https://tbres-endpoint.test"
	rOtherEP  = "https://tbres-other.test"
	rDate     = "2026-12-20"
	rDayAfter = "2026-12-21"
	// rYesterday is the bound most cases run under: rDate sits outside it, so the
	// round may rename.
	rYesterday = "2026-12-19"
	rStamp     = int64(1_766_000_000_000)

	// rAlias is what the transcript records; rTwin is another id that prices exactly
	// the same, which is what makes a same-price no-op reachable at all.
	rAlias  = "tbresfable"
	rTwin   = "tbrestwin"
	rMember = "tbresefficient"
	rOther  = "tbreskimi"
	// The two miss names have no row in the corpus: the subscription member shape.
	rUnpriced  = "zzqxmagnitude-member"
	rUnpriced2 = "zzqxotherness-member"
	// rIdle is a delivered key no class of this round holds.
	rIdle     = "tbresidle"
	rGroupKey = "group/tbresgrp"
	// rGroupTwin prices like rGroupKey, so a group name that would be a same-price
	// no-op still has to rename.
	rGroupTwin = "tbresgtwin"
	// rChainA and rChainB are two ledger names for one rate; rChainC is another rate.
	rChainA = "tbreschaina"
	rChainB = "tbreschainb"
	rChainC = "tbreschainc"
)

// rDisplayOf stands in for claudedisplay.RawDisplayName, which the collector injects.
// The resolver only uses it on the name it just chose, so the suffix keeps the fast
// column visible without importing the adapter.
func rDisplayOf(raw string, fast bool) string {
	if fast {
		return raw + "-fast"
	}
	return raw
}

func rCorpus(t *testing.T) *nativepricing.Corpus {
	t.Helper()
	t.Setenv(nativepricing.ModelAliasesEnv, "")
	base := flatRates(1e-5, 5e-5, 1e-6, 1.25e-5)
	group := flatRates(2e-6, 9e-6, 2e-7, 2.5e-7)
	chain := flatRates(4e-6, 8e-6, 4e-7, 8e-7)
	return testCorpus(map[string]nativepricing.CorpusModel{
		rAlias:     base,
		rTwin:      base,
		rMember:    flatRates(1e-7, 5e-7, 1e-8, 1.25e-8),
		rOther:     flatRates(1e-6, 5e-6, 1e-7, 1.25e-7),
		rGroupKey:  group,
		rGroupTwin: group,
		rChainA:    chain,
		rChainB:    chain,
		rChainC:    flatRates(9e-6, 1e-6, 9e-7, 1e-8),
	})
}

func rIdentity(t *testing.T, messageID, sessionID string) string {
	t.Helper()
	identity := routing.ExactIdentity(messageID, "", sessionID, rStamp)
	if identity == "" {
		t.Fatalf("empty identity for %q", messageID)
	}
	return identity
}

func rClassOn(t *testing.T, messageID, sessionID, alias, date string) routing.Class {
	t.Helper()
	return routing.Class{
		RawModel:         alias,
		MemberIdentities: []string{rIdentity(t, messageID, sessionID)},
		DisplayName:      alias,
		UsageDate:        date,
		TimestampMs:      rStamp,
	}
}

func rClass(t *testing.T, messageID, sessionID, alias string) routing.Class {
	t.Helper()
	return rClassOn(t, messageID, sessionID, alias, rDate)
}

// rClassWith books a class that holds several member identities, which is what a
// parent with a sidechain replay looks like after dedupe merged them.
func rClassWith(t *testing.T, alias string, messageID string, sessionIDs ...string) routing.Class {
	t.Helper()
	class := rClass(t, messageID, sessionIDs[0], alias)
	for _, session := range sessionIDs[1:] {
		class.MemberIdentities = append(class.MemberIdentities, rIdentity(t, messageID, session))
	}
	return class
}

func rState() *routing.State {
	state := routing.State{}
	state.EnsureBucket(rEndpoint)
	return &state
}

// rDeliver books delivered keys for a day: what the collector wrote before uploading,
// and what the resolver reads as "this library already has this row".
func rDeliver(state *routing.State, date string, keys ...string) {
	for _, key := range keys {
		state.AddDelivered(rEndpoint, date, "claude-code", key)
	}
}

func rBook(t *testing.T, state *routing.State, date, identity string, d routing.Decision) {
	t.Helper()
	if !state.SetDecision(rEndpoint, date, identity, d) {
		t.Fatalf("decision already booked or rejected for %q", identity)
	}
}

func rDecision(model, display string) routing.Decision {
	return routing.Decision{Model: model, Display: display}
}

// rBucket is this round's view of the day's decision bucket.
func rBucket(state *routing.State, date string) map[string]routing.Decision {
	return state.DecisionsByEndpoint[rEndpoint][date]
}

// rBucketCopy snapshots the day's bucket so a test can prove a round did not touch it.
func rBucketCopy(state *routing.State, date string) map[string]routing.Decision {
	copied := map[string]routing.Decision{}
	for identity, d := range rBucket(state, date) {
		copied[identity] = d
	}
	return copied
}

func rWantBucket(t *testing.T, state *routing.State, date string, want map[string]routing.Decision) {
	t.Helper()
	got := rBucketCopy(state, date)
	if len(got) != len(want) {
		t.Fatalf("bucket %s has %d entries %v, want %d %v", date, len(got), got, len(want), want)
	}
	for identity, d := range want {
		if got[identity] != d {
			t.Fatalf("bucket %s entry %q = %+v, want %+v", date, identity, got[identity], d)
		}
	}
}

// rAnswers stands in for the ledger side: a fixed answer per message id plus a call
// counter, so a test can prove the resolver never consulted the ledger at all.
type rAnswers struct {
	byID  map[string][]routing.Candidate
	Calls int
}

func (a *rAnswers) lookup(messageID string) []routing.Candidate {
	a.Calls++
	return a.byID[messageID]
}

func rOne(candidates ...routing.Candidate) []routing.Candidate {
	return candidates
}

func rMemberCandidate(model string) routing.Candidate {
	return routing.Candidate{Ledger: routing.LedgerMagpie, Model: model}
}

func rServedCandidate(model, served string) routing.Candidate {
	return routing.Candidate{Ledger: routing.LedgerMagpie, Model: model, Served: served}
}

func rSwitchCandidate(model string) routing.Candidate {
	return routing.Candidate{Ledger: routing.LedgerCCSwitch, Model: model}
}

func rConfig(t *testing.T, state *routing.State, answers *rAnswers) routing.RoundConfig {
	t.Helper()
	return routing.RoundConfig{
		Endpoint:        rEndpoint,
		State:           state,
		Counters:        routing.NewDiagnostics(),
		Corpus:          rCorpus(t),
		Candidates:      answers.lookup,
		FrozenThrough:   rYesterday,
		RoutingEnabled:  true,
		MarkerPresent:   true,
		LedgerAvailable: true,
	}
}

func rResolve(t *testing.T, state *routing.State, answers *rAnswers, classes ...routing.Class) []routing.Resolved {
	t.Helper()
	return routing.ResolveRound(classes, rDisplayOf, rConfig(t, state, answers))
}

func rCount(t *testing.T, d *routing.Diagnostics, name string, want int) {
	t.Helper()
	if got := d.Counts[name]; got != want {
		t.Fatalf("counter %s = %d, want %d (all: %v)", name, got, want, d.Counts)
	}
}

func rNoCounts(t *testing.T, d *routing.Diagnostics, names ...string) {
	t.Helper()
	for _, name := range names {
		if got := d.Counts[name]; got != 0 {
			t.Fatalf("counter %s = %d, want 0 (all: %v)", name, got, d.Counts)
		}
	}
}

func rWant(t *testing.T, got routing.Resolved, model, display string) {
	t.Helper()
	gotModel, gotDisplay := "<nil>", "<nil>"
	if got.Model != nil {
		gotModel = *got.Model
	}
	if got.Display != nil {
		gotDisplay = *got.Display
	}
	if gotModel != model || gotDisplay != display {
		t.Fatalf("resolved model/display = %q/%q, want %q/%q", gotModel, gotDisplay, model, display)
	}
}

func rWantAlias(t *testing.T, got routing.Resolved) {
	t.Helper()
	if got.Model != nil || got.Display != nil {
		t.Fatalf("resolved %v/%v, want the alias left alone", got.Model, got.Display)
	}
}

// rNeverCalled displayOf proves a replay path never re-normalizes a booked display.
func rNeverCalled(t *testing.T) func(string, bool) string {
	t.Helper()
	return func(string, bool) string {
		t.Fatalf("displayOf must not run on a booked decision")
		return ""
	}
}

// TestResolveRoundSamePriceNoopBooksTheAlias pins the verdict and the bookkeeping of
// "the member points at the model that was asked for": the row keeps its alias name,
// but the decision is still written so the verdict cannot flip on a later run.
func TestResolveRoundSamePriceNoopBooksTheAlias(t *testing.T) {
	state := rState()
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_noop": rOne(rMemberCandidate(rTwin)),
	}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_noop", "s1", rAlias)}, rDisplayOf, cfg)

	rWant(t, got[0], rAlias, rAlias)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		rIdentity(t, "msg_noop", "s1"): rDecision(rAlias, rAlias),
	})
	rCount(t, cfg.Counters, routing.CounterNoopSamePrice, 1)
	rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterPricedToUnpriced,
		routing.CounterUnpricedToPriced, routing.CounterPinned)
	if answers.Calls != 1 {
		t.Fatalf("ledger lookups = %d, want 1", answers.Calls)
	}
}

// TestResolveRoundRenameCounters covers the two price movements the design tracks:
// an alias that was priced wrong loses its price (honest `unpriced` floor), and a
// group-named row that never priced gains one.
func TestResolveRoundRenameCounters(t *testing.T) {
	cases := []struct {
		name      string
		message   string
		alias     string
		candidate routing.Candidate
		want      routing.Decision
		counted   []string
	}{
		{
			name: "priced alias to unpriced member", message: "msg_p2u", alias: rAlias,
			candidate: rMemberCandidate(rUnpriced), want: rDecision(rUnpriced, rUnpriced),
			counted: []string{routing.CounterRenamed, routing.CounterPricedToUnpriced},
		},
		{
			name: "unpriced alias to priced member", message: "msg_u2p", alias: rUnpriced2,
			candidate: rMemberCandidate(rOther), want: rDecision(rOther, rOther),
			counted: []string{routing.CounterRenamed, routing.CounterUnpricedToPriced},
		},
		{
			name: "both sides unpriced still renames", message: "msg_bothmiss", alias: rUnpriced2,
			candidate: rMemberCandidate(rUnpriced), want: rDecision(rUnpriced, rUnpriced),
			counted: []string{routing.CounterRenamed},
		},
		{
			name: "different rows price differently", message: "msg_differ", alias: rAlias,
			candidate: rMemberCandidate(rOther), want: rDecision(rOther, rOther),
			counted: []string{routing.CounterRenamed},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			state := rState()
			answers := &rAnswers{byID: map[string][]routing.Candidate{tc.message: rOne(tc.candidate)}}
			cfg := rConfig(t, state, answers)

			got := routing.ResolveRound([]routing.Class{rClass(t, tc.message, "s1", tc.alias)}, rDisplayOf, cfg)

			rWant(t, got[0], tc.want.Model, tc.want.Display)
			rWantBucket(t, state, rDate, map[string]routing.Decision{
				rIdentity(t, tc.message, "s1"): tc.want,
			})
			for _, name := range tc.counted {
				rCount(t, cfg.Counters, name, 1)
			}
			rNoCounts(t, cfg.Counters, routing.CounterNoopSamePrice, routing.CounterConflict)
		})
	}
}

// TestResolveRoundTargetPrefersThePricedSpelling is the ledger's own concession:
// magpie's member id first, the vendor's spelling only when the id has no rate.
func TestResolveRoundTargetPrefersThePricedSpelling(t *testing.T) {
	cases := []struct {
		name      string
		message   string
		candidate routing.Candidate
		want      string
	}{
		{"member id prices", "msg_target1", rServedCandidate(rOther, rChainC), rOther},
		{"member id misses, served prices", "msg_target2", rServedCandidate(rUnpriced, rOther), rOther},
		{"neither prices, keep the member id", "msg_target3", rServedCandidate(rUnpriced, rUnpriced2), rUnpriced},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			state := rState()
			answers := &rAnswers{byID: map[string][]routing.Candidate{tc.message: rOne(tc.candidate)}}

			got := rResolve(t, state, answers, rClass(t, tc.message, "s1", rAlias))

			rWant(t, got[0], tc.want, tc.want)
		})
	}
}

// TestResolveRoundGroupNameSkipsSamePrice is spec L96's prefix exception: a group name
// never describes what answered, so it renames even when the two rows cost the same.
func TestResolveRoundGroupNameSkipsSamePrice(t *testing.T) {
	state := rState()
	answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_group": rOne(rMemberCandidate(rGroupTwin))}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_group", "s1", rGroupKey)}, rDisplayOf, cfg)

	rWant(t, got[0], rGroupTwin, rGroupTwin)
	rCount(t, cfg.Counters, routing.CounterGroupName, 1)
	rCount(t, cfg.Counters, routing.CounterRenamed, 1)
	rNoCounts(t, cfg.Counters, routing.CounterNoopSamePrice)
}

// TestResolveRoundServedLadderBackToAliasIsNoop pins round 38 T-A F3: a candidate
// can resolve through the served ladder back to the alias itself (its model column
// prices nowhere, its served column is the transcript spelling). The decision that
// would be booked is then byte-identical to not renaming, so it must file as the
// same-price no-op - and for a group-named alias, where the prefix exception routes
// same-price verdicts to the rename side, it must not book `renamed`/`group-name`
// for a name change that never happens.
func TestResolveRoundServedLadderBackToAliasIsNoop(t *testing.T) {
	t.Run("group-named alias returning to itself", func(t *testing.T) {
		state := rState()
		answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_back": {
			{Ledger: routing.LedgerMagpie, Model: rUnpriced, Served: rGroupKey, HasReq: true},
		}}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{rClass(t, "msg_back", "s1", rGroupKey)}, rDisplayOf, cfg)

		rWant(t, got[0], rGroupKey, rGroupKey)
		rWantBucket(t, state, rDate, map[string]routing.Decision{
			rIdentity(t, "msg_back", "s1"): rDecision(rGroupKey, rGroupKey),
		})
		rCount(t, cfg.Counters, routing.CounterNoopSamePrice, 1)
		rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterGroupName)
	})

	// The same shape without a group prefix already landed in the noop branch on the
	// old gate (same price wins there anyway); this leg pins that the unchanged
	// disjunct did not move it.
	t.Run("plain alias returning to itself", func(t *testing.T) {
		state := rState()
		answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_back2": {
			{Ledger: routing.LedgerMagpie, Model: rUnpriced2, Served: rAlias, HasReq: true},
		}}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{rClass(t, "msg_back2", "s1", rAlias)}, rDisplayOf, cfg)

		rWant(t, got[0], rAlias, rAlias)
		rCount(t, cfg.Counters, routing.CounterNoopSamePrice, 1)
		rNoCounts(t, cfg.Counters, routing.CounterRenamed)
	})
}

// TestResolveRoundFastDisplayIsBookedOnce checks that the delivered key carries the
// fast suffix exactly once: the decision stores the normalized name, and a later round
// must not run it through the normalization chain again.
func TestResolveRoundFastDisplayIsBookedOnce(t *testing.T) {
	class := rClass(t, "msg_fast", "s1", rAlias)
	class.Fast = true
	state := rState()
	answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_fast": rOne(rMemberCandidate(rOther))}}

	got := rResolve(t, state, answers, class)

	rWant(t, got[0], rOther, rOther+"-fast")
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		rIdentity(t, "msg_fast", "s1"): rDecision(rOther, rOther+"-fast"),
	})

	// The replay round must hand back the booked display byte for byte. A displayOf
	// that appends its suffix again would produce rOther-fast-fast here, which is a
	// brand new server key next to the one already delivered.
	replay := rConfig(t, state, &rAnswers{})
	resolved := routing.ResolveRound([]routing.Class{class}, rNeverCalled(t), replay)
	rWant(t, resolved[0], rOther, rOther+"-fast")
}

// TestResolveRoundReplayIgnoresTheLedger is mechanism 3's first clause: a booked
// decision is reproduced verbatim, whatever the ledger or the catalogue now says.
// This is the case that keeps a directory refresh from re-keying delivered rows.
func TestResolveRoundReplayIgnoresTheLedger(t *testing.T) {
	identity := rIdentity(t, "msg_replay", "s1")
	state := rState()
	rBook(t, state, rDate, identity, rDecision(rMember, rIdle))
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_replay": rOne(rMemberCandidate(rChainC)),
	}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_replay", "s1", rAlias)}, rDisplayOf, cfg)

	rWant(t, got[0], rMember, rIdle)
	if answers.Calls != 0 {
		t.Fatalf("a booked class asked the ledger %d times", answers.Calls)
	}
	rWantBucket(t, state, rDate, map[string]routing.Decision{identity: rDecision(rMember, rIdle)})
	rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice,
		routing.CounterSharedID, routing.CounterClassConflict)
}

// TestResolveRoundBelowBoundNeverBooksADecision is the enable bound: inside it the
// round leaves the alias alone even when the alias key was already delivered, because
// the invariant "every decision bucket is outside the bound" is what makes the prune
// rule safe. The group must not pin either.
func TestResolveRoundBelowBoundNeverBooksADecision(t *testing.T) {
	state := rState()
	rDeliver(state, rYesterday, rAlias)
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_bound": rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	class := rClassOn(t, "msg_bound", "s1", rAlias, rYesterday)

	got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

	rWantAlias(t, got[0])
	rCount(t, cfg.Counters, routing.CounterBelowBound, 1)
	rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterPinned,
		routing.CounterPinnedOrphan, routing.CounterOrphanSkipped)
	if answers.Calls != 0 {
		t.Fatalf("a below-bound class asked the ledger %d times", answers.Calls)
	}
	if len(rBucketCopy(state, rYesterday)) != 0 {
		t.Fatalf("below-bound round booked decisions: %v", rBucketCopy(state, rYesterday))
	}
	if keys := state.DeliveredClaude(rEndpoint, rYesterday); len(keys) != 1 || keys[0] != rAlias {
		t.Fatalf("delivered keys changed: %v", keys)
	}
}

// TestResolveRoundPinsTheSmallestSortKey is the anchor-left case: the alias key is
// delivered, nothing of this round delivers it any more, and the group must hand it
// back. The choice is the class sort key (smallest member identity), so the two
// collector chains pin the same call no matter which file order they walked.
func TestResolveRoundPinsTheSmallestSortKey(t *testing.T) {
	state := rState()
	rDeliver(state, rDate, rAlias)
	later := rClass(t, "msg_zeta", "s1", rAlias)
	first := rClass(t, "msg_alpha", "s1", rAlias)
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_zeta":  rOne(rMemberCandidate(rUnpriced)),
		"msg_alpha": rOne(rMemberCandidate(rUnpriced2)),
	}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{later, first}, rDisplayOf, cfg)

	// The pinned class goes back to the alias; the other keeps its rename, so the
	// group delivers both keys and the alias row cannot disappear.
	rWant(t, got[1], rAlias, rAlias)
	rWant(t, got[0], rUnpriced, rUnpriced)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		rIdentity(t, "msg_alpha", "s1"): rDecision(rAlias, rAlias),
		rIdentity(t, "msg_zeta", "s1"):  rDecision(rUnpriced, rUnpriced),
	})
	rCount(t, cfg.Counters, routing.CounterPinned, 1)
	rNoCounts(t, cfg.Counters, routing.CounterPinnedOrphan, routing.CounterOrphanSkipped)
	rCount(t, cfg.Counters, routing.CounterRenamed, 1)
}

// TestResolveRoundPinOrderIndependent proves the anchor rule cannot depend on the
// order the collector happened to hand the classes over.
func TestResolveRoundPinOrderIndependent(t *testing.T) {
	run := func(t *testing.T, classes []routing.Class) (routing.Resolved, routing.Resolved) {
		t.Helper()
		state := rState()
		rDeliver(state, rDate, rAlias)
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_zeta":  rOne(rMemberCandidate(rUnpriced)),
			"msg_alpha": rOne(rMemberCandidate(rUnpriced2)),
		}}
		resolved := rResolve(t, state, answers, classes...)
		return resolved[0], resolved[1]
	}
	forward := []routing.Class{rClass(t, "msg_zeta", "s1", rAlias), rClass(t, "msg_alpha", "s1", rAlias)}
	backward := []routing.Class{forward[1], forward[0]}

	a1, a2 := run(t, forward)
	b1, b2 := run(t, backward)
	// Forward hands over [zeta, alpha]: zeta keeps its rename and alpha is pinned.
	if a1.Model == nil || *a1.Model != rUnpriced || a1.Display == nil || *a1.Display != rUnpriced {
		t.Fatalf("forward order resolved zeta = %v, want it renamed", a1)
	}
	if a2.Model == nil || *a2.Model != rAlias || a2.Display == nil || *a2.Display != rAlias {
		t.Fatalf("forward order pinned %v, want msg_alpha back on the alias", a2)
	}
	// Backward hands over [alpha, zeta]: the same class is pinned.
	if b1.Model == nil || *b1.Model != rAlias || b1.Display == nil || *b1.Display != rAlias {
		t.Fatalf("backward order pinned %v, want msg_alpha back on the alias", b1)
	}
	if b2.Model == nil || *b2.Model != rUnpriced || b2.Display == nil || *b2.Display != rUnpriced {
		t.Fatalf("backward order resolved zeta = %v, want it renamed", b2)
	}
}

// TestResolveRoundPinnedOrphanOverwritesABookedDecision: the pinned class already had
// a decision for a key that is not delivered, so vacating it is safe and the rewrite
// is the rarer kind the counter names.
func TestResolveRoundPinnedOrphanOverwritesABookedDecision(t *testing.T) {
	orphan := rClass(t, "msg_orphan", "s1", rAlias)
	unsafe := rClass(t, "msg_unsafe", "s1", rAlias)
	state := rState()
	rDeliver(state, rDate, rAlias, rIdle)
	rBook(t, state, rDate, rIdentity(t, "msg_orphan", "s1"), rDecision(rUnpriced, rUnpriced))
	rBook(t, state, rDate, rIdentity(t, "msg_unsafe", "s1"), rDecision(rIdle, rIdle))
	cfg := rConfig(t, state, &rAnswers{})

	got := routing.ResolveRound([]routing.Class{unsafe, orphan}, rDisplayOf, cfg)

	rWant(t, got[1], rAlias, rAlias)
	rWant(t, got[0], rIdle, rIdle)
	rCount(t, cfg.Counters, routing.CounterPinnedOrphan, 1)
	rNoCounts(t, cfg.Counters, routing.CounterPinned, routing.CounterOrphanSkipped)
}

// TestResolveRoundOrphanSkipped is the one accepted residual: every candidate holds a
// delivered key nobody else carries, so rewriting any of them would delete a delivered
// key. The round leaves the alias missing from the payload and says so.
func TestResolveRoundOrphanSkipped(t *testing.T) {
	t.Run("single delivered only-child", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias, rIdle)
		rBook(t, state, rDate, rIdentity(t, "msg_solo", "s1"), rDecision(rIdle, rIdle))
		cfg := rConfig(t, state, &rAnswers{})
		before := rBucketCopy(state, rDate)

		got := routing.ResolveRound([]routing.Class{rClass(t, "msg_solo", "s1", rAlias)}, rDisplayOf, cfg)

		rWant(t, got[0], rIdle, rIdle)
		rWantBucket(t, state, rDate, before)
		rCount(t, cfg.Counters, routing.CounterOrphanSkipped, 1)
		rNoCounts(t, cfg.Counters, routing.CounterPinned, routing.CounterPinnedOrphan)
	})
	t.Run("two classes each holding a distinct delivered key", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias, rIdle, rOther)
		rBook(t, state, rDate, rIdentity(t, "msg_one", "s1"), rDecision(rIdle, rIdle))
		rBook(t, state, rDate, rIdentity(t, "msg_two", "s1"), rDecision(rOther, rOther))
		cfg := rConfig(t, state, &rAnswers{})
		classes := []routing.Class{rClass(t, "msg_one", "s1", rAlias), rClass(t, "msg_two", "s1", rAlias)}
		before := rBucketCopy(state, rDate)

		routing.ResolveRound(classes, rDisplayOf, cfg)

		rWantBucket(t, state, rDate, before)
		rCount(t, cfg.Counters, routing.CounterOrphanSkipped, 1)
	})
}

// TestResolveRoundPinIsSafeWhenAnotherClassKeepsTheKey: vacating a delivered key is
// fine while a sibling class still carries it, so this round pins instead of skipping.
func TestResolveRoundPinIsSafeWhenAnotherClassKeepsTheKey(t *testing.T) {
	state := rState()
	rDeliver(state, rDate, rAlias, rIdle)
	// msg_holder is undecided: it delivers its alias display, which keeps the alias key
	// alive. msg_alpha was renamed to rIdle, and another class also delivers rIdle, so
	// vacating rIdle by pinning msg_alpha back to the alias cannot delete any key.
	holder := rClass(t, "msg_holder", "s1", rIdle)
	alpha := rClass(t, "msg_alpha", "s1", rAlias)
	beta := rClassWith(t, rIdle, "msg_beta", "s2", "s3")
	rBook(t, state, rDate, rIdentity(t, "msg_beta", "s2"), rDecision(rIdle, rIdle))
	rBook(t, state, rDate, rIdentity(t, "msg_alpha", "s1"), rDecision(rUnpriced, rUnpriced))
	cfg := rConfig(t, state, &rAnswers{})

	got := routing.ResolveRound([]routing.Class{holder, alpha, beta}, rDisplayOf, cfg)

	rWantAlias(t, got[0])
	rWant(t, got[1], rAlias, rAlias)
	rWant(t, got[2], rIdle, rIdle)
	rCount(t, cfg.Counters, routing.CounterPinnedOrphan, 1)
	rNoCounts(t, cfg.Counters, routing.CounterOrphanSkipped)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		rIdentity(t, "msg_beta", "s2"):  rDecision(rIdle, rIdle),
		rIdentity(t, "msg_beta", "s3"):  rDecision(rIdle, rIdle),
		rIdentity(t, "msg_alpha", "s1"): rDecision(rAlias, rAlias),
	})
}

// TestResolveRoundBearerNeedsNoPin is the ordinary case after the first rename round:
// the alias class is still on the payload (undecided, so it delivers its alias) or a
// booked decision already carries it, and step 2 must not touch anything.
func TestResolveRoundBearerNeedsNoPin(t *testing.T) {
	t.Run("undecided sibling carries the alias", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias)
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_move": rOne(rMemberCandidate(rUnpriced)),
		}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{
			rClass(t, "msg_move", "s1", rAlias), rClass(t, "msg_stay", "s2", rAlias),
		}, rDisplayOf, cfg)

		rWant(t, got[0], rUnpriced, rUnpriced)
		rWantAlias(t, got[1])
		rNoCounts(t, cfg.Counters, routing.CounterPinned, routing.CounterPinnedOrphan,
			routing.CounterOrphanSkipped)
	})
	t.Run("booked alias decision carries it", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias)
		rBook(t, state, rDate, rIdentity(t, "msg_anchor", "s1"), rDecision(rAlias, rAlias))
		cfg := rConfig(t, state, &rAnswers{})

		got := routing.ResolveRound([]routing.Class{rClass(t, "msg_anchor", "s1", rAlias)}, rDisplayOf, cfg)

		rWant(t, got[0], rAlias, rAlias)
		rNoCounts(t, cfg.Counters, routing.CounterPinned, routing.CounterPinnedOrphan,
			routing.CounterOrphanSkipped)
	})
}

// TestResolveRoundClassConflictByDelivered is mechanism 3: two members of one class
// were decided in different rounds. The display that is already delivered wins,
// because keeping it is the only choice that cannot delete a server key.
func TestResolveRoundClassConflictByDelivered(t *testing.T) {
	member := rIdentity(t, "msg_conflict", "s1")
	sidechain := rIdentity(t, "msg_conflict", "s2")
	state := rState()
	rDeliver(state, rDate, rAlias, rIdle)
	rBook(t, state, rDate, member, rDecision(rUnpriced, rUnpriced))
	rBook(t, state, rDate, sidechain, rDecision(rMember, rIdle))
	cfg := rConfig(t, state, &rAnswers{})

	class := routing.Class{
		RawModel: rAlias, MemberIdentities: []string{member, sidechain},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}
	got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

	rWant(t, got[0], rMember, rIdle)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		member:    rDecision(rMember, rIdle),
		sidechain: rDecision(rMember, rIdle),
	})
	rCount(t, cfg.Counters, routing.CounterClassConflict, 1)
	rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterPinned)
}

// TestResolveRoundClassConflictDeliveredTieUsesSortKey: both displays are delivered,
// so delivered cannot arbitrate and the class sort key decides. Whichever is chosen,
// the other delivered key is left behind; that residual is what `class-conflict` is
// there to make visible.
func TestResolveRoundClassConflictDeliveredTieUsesSortKey(t *testing.T) {
	member := rIdentity(t, "msg_tie", "s1")
	sidechain := rIdentity(t, "msg_tie", "s2")
	if sidechain < member {
		t.Fatalf("fixture ordering assumption broken: %q < %q", sidechain, member)
	}
	state := rState()
	rDeliver(state, rDate, rAlias, rIdle, rOther)
	rBook(t, state, rDate, sidechain, rDecision(rOther, rOther))
	rBook(t, state, rDate, member, rDecision(rIdle, rIdle))
	cfg := rConfig(t, state, &rAnswers{})

	class := routing.Class{
		RawModel: rAlias, MemberIdentities: []string{sidechain, member},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}
	got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

	rWant(t, got[0], rIdle, rIdle)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		member:    rDecision(rIdle, rIdle),
		sidechain: rDecision(rIdle, rIdle),
	})
	rCount(t, cfg.Counters, routing.CounterClassConflict, 1)
}

// TestResolveRoundClassConflictSameDisplayDifferentModel is the case delivered[D]
// cannot see: the display is identical so the alias key is safe either way, but the
// bare model feeds cost() and must not depend on which member was read first.
func TestResolveRoundClassConflictSameDisplayDifferentModel(t *testing.T) {
	state := rState()
	member := rIdentity(t, "msg_model", "s1")
	sidechain := rIdentity(t, "msg_model", "s2")
	rDeliver(state, rDate, rAlias, rIdle)
	rBook(t, state, rDate, member, rDecision(rIdle, rIdle))
	rBook(t, state, rDate, sidechain, rDecision(rOther, rIdle))
	cfg := rConfig(t, state, &rAnswers{})

	class := routing.Class{
		RawModel: rAlias, MemberIdentities: []string{member, sidechain},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}
	got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

	rWant(t, got[0], rIdle, rIdle)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		member:    rDecision(rIdle, rIdle),
		sidechain: rDecision(rIdle, rIdle),
	})
	rCount(t, cfg.Counters, routing.CounterClassConflict, 1)
	rNoCounts(t, cfg.Counters, routing.CounterRenamed)
}

// TestResolveRoundClassConflictNothingDelivered: no display reached the library, so
// the sort key arbitrates and the class converges for the next round as well.
func TestResolveRoundClassConflictNothingDelivered(t *testing.T) {
	state := rState()
	member := rIdentity(t, "msg_free", "s1")
	sidechain := rIdentity(t, "msg_free", "s2")
	rBook(t, state, rDate, sidechain, rDecision(rUnpriced, rUnpriced))
	rBook(t, state, rDate, member, rDecision(rUnpriced2, rUnpriced2))
	cfg := rConfig(t, state, &rAnswers{})

	class := routing.Class{
		RawModel: rAlias, MemberIdentities: []string{member, sidechain},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}
	got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

	rWant(t, got[0], rUnpriced2, rUnpriced2)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		member:    rDecision(rUnpriced2, rUnpriced2),
		sidechain: rDecision(rUnpriced2, rUnpriced2),
	})
	rCount(t, cfg.Counters, routing.CounterClassConflict, 1)
}

// TestResolveRoundBackfillsNewMembers: a member that joined the class in a later round
// has no entry of its own. It reproduces the class decision now and gets one, so the
// next round can still reproduce it when it appears alone.
func TestResolveRoundBackfillsNewMembers(t *testing.T) {
	member := rIdentity(t, "msg_backfill", "s1")
	fresh := rIdentity(t, "msg_backfill", "s2")
	state := rState()
	rBook(t, state, rDate, member, rDecision(rMember, rOther))
	cfg := rConfig(t, state, &rAnswers{})
	before := len(rBucketCopy(state, rDate))

	class := routing.Class{
		RawModel: rAlias, MemberIdentities: []string{member, fresh},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}
	got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

	rWant(t, got[0], rMember, rOther)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		member: rDecision(rMember, rOther),
		fresh:  rDecision(rMember, rOther),
	})
	if len(rBucketCopy(state, rDate)) != before+1 {
		t.Fatalf("back-fill did not add the new member: %v", rBucketCopy(state, rDate))
	}
	rNoCounts(t, cfg.Counters, routing.CounterClassConflict, routing.CounterRenamed)
}

// TestResolveRoundSharedID covers both halves of the collided-id rule: a message id
// seen in two classes this round, and one the machine recorded in an earlier round.
// Sharedness only suppresses new decisions, never a booked one.
func TestResolveRoundSharedID(t *testing.T) {
	t.Run("collides inside the round", func(t *testing.T) {
		state := rState()
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_dup": rOne(rMemberCandidate(rOther)),
		}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{
			rClass(t, "msg_dup", "s1", rAlias), rClass(t, "msg_dup", "s2", rAlias),
		}, rDisplayOf, cfg)

		rWantAlias(t, got[0])
		rWantAlias(t, got[1])
		rCount(t, cfg.Counters, routing.CounterSharedID, 1)
		rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice)
		if answers.Calls != 0 {
			t.Fatalf("a collided id asked the ledger %d times", answers.Calls)
		}
		if !state.HasSharedID("msg_dup") {
			t.Fatalf("collided id was not persisted: %v", state.SharedIDs)
		}
	})
	t.Run("the same id replayed on another date is not a collision", func(t *testing.T) {
		// A long session re-emits an earlier assistant message under a later date, so
		// dedupe's (usageDate, model) keying splits one call into one class per date
		// with the same member identity. The ledger holds a single answer for that id,
		// so both copies rename to it; judging this a collision let one wide window
		// mark thousands of ids shared forever (spec 未决, measured 41 vs 8,067).
		state := rState()
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_replay": rOne(rMemberCandidate(rOther)),
		}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{
			rClassOn(t, "msg_replay", "s1", rAlias, rDate),
			rClassOn(t, "msg_replay", "s1", rAlias, rDayAfter),
		}, rDisplayOf, cfg)

		rWant(t, got[0], rOther, rOther)
		rWant(t, got[1], rOther, rOther)
		rNoCounts(t, cfg.Counters, routing.CounterSharedID)
		if len(state.SharedIDs) != 0 {
			t.Fatalf("cross-date replay recorded as a collision: %v", state.SharedIDs)
		}
		rWantBucket(t, state, rDate, map[string]routing.Decision{
			rIdentity(t, "msg_replay", "s1"): rDecision(rOther, rOther),
		})
		rWantBucket(t, state, rDayAfter, map[string]routing.Decision{
			rIdentity(t, "msg_replay", "s1"): rDecision(rOther, rOther),
		})
	})
	t.Run("an id reused by another session on another date follows the ledger answer", func(t *testing.T) {
		// Registered boundary (spec 已接受的边界): collision scoping is per usage date and
		// Candidates() keys the ledger by message id alone, so a genuinely reused id - two
		// different calls, two dates, only one of them routed - renames BOTH classes to the
		// ledger's single answer. Upstream clients mint unique response ids, and a reuse
		// that crosses two gateway-routed calls retires the id as ambiguous instead, so
		// the mis-rename needs a coincidence upstream does not produce. This test pins the
		// accepted shape; a future date- or identity-scoped ledger lookup must change it.
		state := rState()
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_reused": rOne(rMemberCandidate(rOther)),
		}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{
			rClassOn(t, "msg_reused", "s1", rAlias, rDate),
			rClassOn(t, "msg_reused", "s2", rAlias, rDayAfter),
		}, rDisplayOf, cfg)

		rWant(t, got[0], rOther, rOther)
		rWant(t, got[1], rOther, rOther)
		rNoCounts(t, cfg.Counters, routing.CounterSharedID)
		if len(state.SharedIDs) != 0 {
			t.Fatalf("cross-date reuse recorded as a collision: %v", state.SharedIDs)
		}
		rWantBucket(t, state, rDate, map[string]routing.Decision{
			rIdentity(t, "msg_reused", "s1"): rDecision(rOther, rOther),
		})
		rWantBucket(t, state, rDayAfter, map[string]routing.Decision{
			rIdentity(t, "msg_reused", "s2"): rDecision(rOther, rOther),
		})
	})
	t.Run("already recorded on the machine", func(t *testing.T) {
		state := rState()
		state.AddSharedID("msg_stale")
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_stale": rOne(rMemberCandidate(rOther)),
		}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{rClass(t, "msg_stale", "s1", rAlias)}, rDisplayOf, cfg)

		rWantAlias(t, got[0])
		rCount(t, cfg.Counters, routing.CounterSharedID, 1)
		if answers.Calls != 0 {
			t.Fatalf("a recorded shared id asked the ledger %d times", answers.Calls)
		}
	})
	t.Run("a booked class still replays", func(t *testing.T) {
		state := rState()
		state.AddSharedID("msg_mixed")
		rBook(t, state, rDate, rIdentity(t, "msg_mixed", "s1"), rDecision(rMember, rOther))
		answers := &rAnswers{byID: map[string][]routing.Candidate{}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{
			rClass(t, "msg_mixed", "s1", rAlias), rClass(t, "msg_mixed", "s2", rAlias),
		}, rDisplayOf, cfg)

		rWant(t, got[0], rMember, rOther)
		rWantAlias(t, got[1])
		rCount(t, cfg.Counters, routing.CounterSharedID, 1)
		rNoCounts(t, cfg.Counters, routing.CounterClassConflict)
	})
	t.Run("a single class with the id is not shared", func(t *testing.T) {
		state := rState()
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_once": rOne(rMemberCandidate(rOther)),
		}}

		got := rResolve(t, state, answers, rClassWith(t, rAlias, "msg_once", "s1", "s2"))

		rWant(t, got[0], rOther, rOther)
		if len(state.SharedIDs) != 0 {
			t.Fatalf("merged siblings were recorded as a collision: %v", state.SharedIDs)
		}
	})
}

// TestResolveRoundRetired counts a delivered key that no longer has any entry this
// round, once per day and key, and only for dates the caller says are in the window.
func TestResolveRoundRetired(t *testing.T) {
	inWindow := func(date string) bool { return date >= rYesterday && date <= rDayAfter }
	t.Run("in-window date with no entry", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rIdle)
		cfg := rConfig(t, state, &rAnswers{})
		cfg.InWindow = inWindow

		got := routing.ResolveRound(nil, rDisplayOf, cfg)

		if len(got) != 0 {
			t.Fatalf("retired round returned %d resolutions", len(got))
		}
		rCount(t, cfg.Counters, routing.CounterRetired, 1)
		if keys := state.DeliveredClaude(rEndpoint, rDate); len(keys) != 1 {
			t.Fatalf("retired deleted a delivered key: %v", keys)
		}
	})
	t.Run("out-of-window date is not counted", func(t *testing.T) {
		state := rState()
		rDeliver(state, "2026-11-02", rIdle)
		cfg := rConfig(t, state, &rAnswers{})
		cfg.InWindow = inWindow

		routing.ResolveRound(nil, rDisplayOf, cfg)

		rNoCounts(t, cfg.Counters, routing.CounterRetired)
	})
	t.Run("a class still carrying the key is not retired", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rIdle)
		cfg := rConfig(t, state, &rAnswers{})
		cfg.InWindow = inWindow
		class := rClass(t, "msg_keep", "s1", rIdle)

		got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

		rWantAlias(t, got[0])
		rNoCounts(t, cfg.Counters, routing.CounterRetired)
	})
	t.Run("a renamed class counts both of its keys", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias, rOther)
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_live": rOne(rMemberCandidate(rOther)),
		}}
		cfg := rConfig(t, state, answers)
		cfg.InWindow = inWindow

		got := routing.ResolveRound([]routing.Class{rClass(t, "msg_live", "s1", rAlias)}, rDisplayOf, cfg)

		rWant(t, got[0], rOther, rOther)
		rNoCounts(t, cfg.Counters, routing.CounterRetired)
	})
	t.Run("no window predicate means no retired count", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rIdle)
		cfg := rConfig(t, state, &rAnswers{})

		routing.ResolveRound(nil, rDisplayOf, cfg)

		rNoCounts(t, cfg.Counters, routing.CounterRetired)
	})
}

// TestResolveRoundStateFullStopsNewDecisionsKeepsKeyActions: the cap is the寿命 of
// renaming, not of the invariant. Ledger-driven renames stop and say so, while a pin
// and a member back-fill still write, because stopping those deletes delivered keys.
func TestResolveRoundStateFullStopsNewDecisionsKeepsKeyActions(t *testing.T) {
	t.Run("cap blocks a ledger rename", func(t *testing.T) {
		state := rState()
		rBook(t, state, rDate, rIdentity(t, "msg_other", "s9"), rDecision(rUnpriced, rUnpriced))
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_new": rOne(rMemberCandidate(rOther)),
		}}
		cfg := rConfig(t, state, answers)
		cfg.DecisionsMax = 1

		got := routing.ResolveRound([]routing.Class{rClass(t, "msg_new", "s1", rAlias)}, rDisplayOf, cfg)

		rWantAlias(t, got[0])
		rCount(t, cfg.Counters, routing.CounterStateFull, 1)
		rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice)
		if answers.Calls != 0 {
			t.Fatalf("a capped round asked the ledger %d times", answers.Calls)
		}
		if !cfg.Counters.Flags[routing.FlagStateFull] {
			t.Fatalf("state-full flag not set: %v", cfg.Counters.Flags)
		}
		if len(state.DeliveredClaude(rEndpoint, rDate)) != 0 {
			t.Fatalf("resolver must not write delivered keys: %v", state.DeliveredClaude(rEndpoint, rDate))
		}
	})
	t.Run("cap blocks a same-price no-op", func(t *testing.T) {
		state := rState()
		rBook(t, state, rDate, rIdentity(t, "msg_other", "s9"), rDecision(rUnpriced, rUnpriced))
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_noop": rOne(rMemberCandidate(rTwin)),
		}}
		cfg := rConfig(t, state, answers)
		cfg.DecisionsMax = 1

		routing.ResolveRound([]routing.Class{rClass(t, "msg_noop", "s1", rAlias)}, rDisplayOf, cfg)

		rNoCounts(t, cfg.Counters, routing.CounterNoopSamePrice)
	})
	t.Run("pin still writes at the cap", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias, rIdle)
		rBook(t, state, rDate, rIdentity(t, "msg_holder", "s1"), rDecision(rIdle, rIdle))
		rBook(t, state, rDate, rIdentity(t, "msg_move", "s1"), rDecision(rUnpriced, rUnpriced))
		cfg := rConfig(t, state, &rAnswers{})
		cfg.DecisionsMax = 2

		got := routing.ResolveRound([]routing.Class{
			rClass(t, "msg_holder", "s1", rAlias), rClass(t, "msg_move", "s1", rAlias)}, rDisplayOf, cfg)

		// msg_holder holds rIdle, a delivered key no other class in the group carries,
		// so it is not a safe candidate; msg_move holds the undelivered rUnpriced and is
		// the only safe class, so it is pinned back onto the alias.
		rWant(t, got[0], rIdle, rIdle)
		rWant(t, got[1], rAlias, rAlias)
		rCount(t, cfg.Counters, routing.CounterPinnedOrphan, 1)
		rNoCounts(t, cfg.Counters, routing.CounterOrphanSkipped)
	})
	t.Run("back-fill still writes at the cap and goes over it", func(t *testing.T) {
		member := rIdentity(t, "msg_backfillcap", "s1")
		fresh := rIdentity(t, "msg_backfillcap", "s2")
		state := rState()
		rBook(t, state, rDate, member, rDecision(rMember, rOther))
		rBook(t, state, rDate, rIdentity(t, "stray", "s9"), rDecision(rUnpriced, rUnpriced))
		cfg := rConfig(t, state, &rAnswers{})
		cfg.DecisionsMax = 2

		class := routing.Class{
			RawModel: rAlias, MemberIdentities: []string{member, fresh},
			DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
		}
		got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

		rWant(t, got[0], rMember, rOther)
		if state.DecisionCount() != 3 {
			t.Fatalf("decision count = %d, want the back-fill to cross the cap", state.DecisionCount())
		}
	})
}

// TestResolveRoundCapStopsWithinARound: the cap is checked before every new
// decision, not once at the top of the round. A round that starts below the cap and
// has more classes than room must stop exactly when the state reaches the limit,
// report state-full once, and still run the key-preserving pin that follows.
func TestResolveRoundCapStopsWithinARound(t *testing.T) {
	state := rState()
	rDeliver(state, rDate, rAlias)
	rBook(t, state, rDate, rIdentity(t, "msg_old", "s9"), rDecision(rOther, rOther))
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_a1": rOne(rMemberCandidate(rOther)),
		"msg_a2": rOne(rMemberCandidate(rUnpriced)),
		"msg_b":  rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.DecisionsMax = 3
	before := state.DecisionCount()

	got := routing.ResolveRound([]routing.Class{
		rClass(t, "msg_a1", "s1", rAlias),
		rClass(t, "msg_a2", "s1", rAlias),
		rClass(t, "msg_b", "s1", rUnpriced),
	}, rDisplayOf, cfg)

	// msg_a1 and msg_a2 fill the cap (1 old + 2 new = 3); msg_b is refused.
	if before != 1 {
		t.Fatalf("fixture start count = %d, want 1 below the cap", before)
	}
	rWant(t, got[0], rAlias, rAlias) // pinned back onto the delivered alias
	rWant(t, got[1], rUnpriced, rUnpriced)
	rWantAlias(t, got[2])
	if gotCount := state.DecisionCount(); gotCount != 3 {
		t.Fatalf("decision count = %d, want the cap of 3", gotCount)
	}
	rCount(t, cfg.Counters, routing.CounterStateFull, 1)
	if !cfg.Counters.Flags[routing.FlagStateFull] {
		t.Fatalf("state-full flag not set: %v", cfg.Counters.Flags)
	}
	rCount(t, cfg.Counters, routing.CounterPinned, 1)
	rCount(t, cfg.Counters, routing.CounterRenamed, 1)
	if answers.Calls != 2 {
		t.Fatalf("ledger lookups = %d, want only the two classes above the cap", answers.Calls)
	}
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		rIdentity(t, "msg_old", "s9"): rDecision(rOther, rOther),
		rIdentity(t, "msg_a1", "s1"):  rDecision(rAlias, rAlias),
		rIdentity(t, "msg_a2", "s1"):  rDecision(rUnpriced, rUnpriced),
	})
}

// TestResolveRoundCapCountsEveryMemberEntry: the cap is over (endpoint, date,
// identity) entries, so a class that would add more than the remaining room is
// refused as a whole before anything is booked.
func TestResolveRoundCapCountsEveryMemberEntry(t *testing.T) {
	state := rState()
	rBook(t, state, rDate, rIdentity(t, "msg_old", "s9"), rDecision(rOther, rOther))
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_wide": rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.DecisionsMax = 2 // room for one more entry; the class has three members

	got := routing.ResolveRound([]routing.Class{rClassWith(t, rAlias, "msg_wide", "s1", "s2", "s3")}, rDisplayOf, cfg)

	rWantAlias(t, got[0])
	rCount(t, cfg.Counters, routing.CounterStateFull, 1)
	if !cfg.Counters.Flags[routing.FlagStateFull] {
		t.Fatalf("state-full flag not set: %v", cfg.Counters.Flags)
	}
	if state.DecisionCount() != 1 {
		t.Fatalf("decision count = %d, want only the pre-existing entry", state.DecisionCount())
	}
	rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice)
}

func TestResolveRoundNilCorpusPanics(t *testing.T) {
	state := rState()
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_nilcorpus": rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.Corpus = nil

	defer func() {
		if recovered := recover(); recovered == nil {
			t.Fatalf("nil corpus did not panic")
		}
		if state.DecisionCount() != 0 {
			t.Fatalf("nil corpus booked decisions: %d", state.DecisionCount())
		}
		rWantBucket(t, state, rDate, map[string]routing.Decision{})
	}()
	routing.ResolveRound([]routing.Class{rClass(t, "msg_nilcorpus", "s1", rAlias)}, rDisplayOf, cfg)
}

// TestResolveRoundLedgerUnavailable is the budget shape: the ledger could not be read
// this round, so nothing new is decided, but every booked decision still reproduces -
// that is the whole reason the cache exists.
func TestResolveRoundLedgerUnavailable(t *testing.T) {
	member := rIdentity(t, "msg_ledgeroff", "s1")
	sidechain := rIdentity(t, "msg_ledgeroff", "s2")
	state := rState()
	rDeliver(state, rDate, rAlias)
	rBook(t, state, rDate, member, rDecision(rIdle, rIdle))
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_ledgeroff": rOne(rMemberCandidate(rOther)),
		"msg_new":       rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.LedgerAvailable = false

	got := routing.ResolveRound([]routing.Class{
		routing.Class{RawModel: rAlias, MemberIdentities: []string{member, sidechain},
			DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp},
		rClass(t, "msg_new", "s1", rUnpriced2),
	}, rDisplayOf, cfg)

	if answers.Calls != 0 {
		t.Fatalf("an unavailable ledger was consulted %d times", answers.Calls)
	}
	// The booked class reproduces rIdle for all of its member identities; the delivered
	// alias sits on no carrier, and vacating rIdle is safe because no delivered key
	// depends on it, so step 2 pins the whole class onto the alias. That key-preserving
	// rewrite is allowed without a ledger, while the undecided class books nothing.
	rWant(t, got[0], rAlias, rAlias)
	rWantAlias(t, got[1])
	rCount(t, cfg.Counters, routing.CounterPinnedOrphan, 1)
	rNoCounts(t, cfg.Counters, routing.CounterLedgerBudget, routing.CounterStateFull,
		routing.CounterRenamed, routing.CounterNoopSamePrice)
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		member:    rDecision(rAlias, rAlias),
		sidechain: rDecision(rAlias, rAlias),
	})
}

// TestResolveRoundNeverEnabledOff is switch form ①: no marker and no decision entry.
// Such a machine has never renamed, so there is no key to protect: the round must not
// read the ledger, book anything, or widen sharedIds.
func TestResolveRoundNeverEnabledOff(t *testing.T) {
	state := rState()
	rDeliver(state, rDate, rAlias, rIdle)
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_off": rOne(rMemberCandidate(rOther)),
		"msg_dup": rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.RoutingEnabled = false
	cfg.MarkerPresent = false
	cfg.InWindow = func(string) bool { return true }

	got := routing.ResolveRound([]routing.Class{
		rClass(t, "msg_off", "s1", rAlias),
		rClass(t, "msg_dup", "s1", rAlias), rClass(t, "msg_dup", "s2", rAlias),
	}, rDisplayOf, cfg)

	for _, resolved := range got {
		rWantAlias(t, resolved)
	}
	if answers.Calls != 0 {
		t.Fatalf("a never-enabled round read the ledger %d times", answers.Calls)
	}
	if len(state.SharedIDs) != 0 {
		t.Fatalf("a never-enabled round widened sharedIds: %v", state.SharedIDs)
	}
	rWantBucket(t, state, rDate, map[string]routing.Decision{})
	rNoCounts(t, cfg.Counters, routing.CounterSharedID, routing.CounterBelowBound,
		routing.CounterNoopSamePrice, routing.CounterRenamed, routing.CounterPinned,
		routing.CounterOrphanSkipped, routing.CounterRetired)
}

// TestResolveRoundEmptyDecisionBucketsStayNeverEnabled: a materialized empty bucket is
// not evidence of a lost marker. Only an identity entry anywhere in the decisions table
// makes the switch form (2); `{}` and `{D:{}}` must stay form (1), never enabled.
func TestResolveRoundEmptyDecisionBucketsStayNeverEnabled(t *testing.T) {
	state := rState()
	state.DecisionsByEndpoint[rEndpoint][rDate] = map[string]routing.Decision{}
	state.DecisionsByEndpoint["https://other.example"] = map[string]map[string]routing.Decision{}
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_empty": rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.RoutingEnabled = false
	cfg.MarkerPresent = false

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_empty", "s1", rAlias)}, rDisplayOf, cfg)

	for _, resolved := range got {
		rWantAlias(t, resolved)
	}
	if answers.Calls != 0 {
		t.Fatalf("an empty decisions bucket read the ledger %d times", answers.Calls)
	}
	rWantBucket(t, state, rDate, map[string]routing.Decision{})
	rNoCounts(t, cfg.Counters, routing.CounterStateMissing, routing.CounterSharedID,
		routing.CounterBelowBound, routing.CounterNoopSamePrice, routing.CounterRenamed,
		routing.CounterPinned, routing.CounterOrphanSkipped, routing.CounterRetired)
	if cfg.Counters.Flags[routing.FlagBoundsReconstructed] {
		t.Fatalf("empty decisions bucket set the rebuilt-bound flag: %v", cfg.Counters.Flags)
	}
}

// TestResolveRoundDamagedMarker is switch form ②: the marker is gone but decisions
// exist, so the bound is rebuilt in memory and the round may only reproduce and keep
// keys. Collisions are still worth recording, since they are a machine-level fact.
func TestResolveRoundDamagedMarker(t *testing.T) {
	member := rIdentity(t, "msg_damaged", "s1")
	sidechain := rIdentity(t, "msg_damaged", "s2")
	state := rState()
	rDeliver(state, rDate, rAlias)
	rBook(t, state, rDate, member, rDecision(rIdle, rIdle))
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_damaged": rOne(rMemberCandidate(rOther)),
		"msg_fresh":   rOne(rMemberCandidate(rOther)),
		"msg_dup":     rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.RoutingEnabled = false
	cfg.MarkerPresent = false
	cfg.FrozenThrough = rYesterday

	got := routing.ResolveRound([]routing.Class{
		routing.Class{RawModel: rAlias, MemberIdentities: []string{member, sidechain},
			DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp},
		rClass(t, "msg_fresh", "s1", rUnpriced2),
		rClass(t, "msg_dup", "s1", rUnpriced2), rClass(t, "msg_dup", "s2", rUnpriced2),
	}, rDisplayOf, cfg)

	// The booked class reproduces rIdle for both of its member identities, and its key
	// is not delivered, so step 2 pins the whole class onto the delivered alias. The
	// undecided classes above the bound book nothing in this form.
	rWant(t, got[0], rAlias, rAlias)
	rWantAlias(t, got[1])
	rWantAlias(t, got[2])
	rWantAlias(t, got[3])
	if answers.Calls != 0 {
		t.Fatalf("the damaged-marker round read the ledger %d times", answers.Calls)
	}
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		member:    rDecision(rAlias, rAlias),
		sidechain: rDecision(rAlias, rAlias),
	})
	if !state.HasSharedID("msg_dup") {
		t.Fatalf("the damaged-marker round dropped a collision: %v", state.SharedIDs)
	}
	rCount(t, cfg.Counters, routing.CounterSharedID, 1)
	rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice)
	rCount(t, cfg.Counters, routing.CounterStateMissing, 1)
	if !cfg.Counters.Flags[routing.FlagBoundsReconstructed] {
		t.Fatalf("rebuilt bound flag not set: %v", cfg.Counters.Flags)
	}
	rCount(t, cfg.Counters, routing.CounterPinnedOrphan, 1)
}

// TestResolveRoundPreviouslyEnabledOff is switch form ③: `off` stops new renames but
// keeps freezing same-price verdicts and keeps the delivered alias key alive.
func TestResolveRoundPreviouslyEnabledOff(t *testing.T) {
	member := rIdentity(t, "msg_offmove", "s1")
	sidechain := rIdentity(t, "msg_offmove", "s2")
	state := rState()
	rDeliver(state, rDate, rAlias)
	rBook(t, state, rDate, member, rDecision(rIdle, rIdle))
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_offmove":   rOne(rMemberCandidate(rOther)),
		"msg_newrename": rOne(rMemberCandidate(rOther)),
		"msg_newnoop":   rOne(rMemberCandidate(rChainB)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.RoutingEnabled = false
	cfg.MarkerPresent = true

	got := routing.ResolveRound([]routing.Class{
		routing.Class{RawModel: rAlias, MemberIdentities: []string{member, sidechain},
			DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp},
		rClass(t, "msg_newrename", "s1", rUnpriced2),
		rClass(t, "msg_newnoop", "s1", rChainA),
	}, rDisplayOf, cfg)

	// The booked class reproduces rIdle for both members; its key is not delivered, so
	// the delivered alias is pinned back onto it. The undecided rename above the bound
	// is suppressed while off, and the same-price verdict still books.
	rWant(t, got[0], rAlias, rAlias)
	rWantAlias(t, got[1])
	rWant(t, got[2], rChainA, rChainA)
	rCount(t, cfg.Counters, routing.CounterNoopSamePrice, 1)
	rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterGroupName)
	if answers.Calls != 2 {
		t.Fatalf("ledger lookups = %d, want one per undecided class above the bound", answers.Calls)
	}
	rWantBucket(t, state, rDate, map[string]routing.Decision{
		member:                            rDecision(rAlias, rAlias),
		sidechain:                         rDecision(rAlias, rAlias),
		rIdentity(t, "msg_newnoop", "s1"): rDecision(rChainA, rChainA),
	})
	rCount(t, cfg.Counters, routing.CounterPinnedOrphan, 1)
}

// TestResolveRoundEnabledBooksAgainstFreshBound is switch form ④ on its first day: the
// caller activated the marker at today, so the whole day is inside the bound and the
// round books nothing. This is what "the correction starts tomorrow" means.
func TestResolveRoundEnabledBooksAgainstFreshBound(t *testing.T) {
	state := rState()
	rDeliver(state, rDate, rAlias)
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_today": rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.FrozenThrough = rDate

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_today", "s1", rAlias)}, rDisplayOf, cfg)

	rWantAlias(t, got[0])
	rCount(t, cfg.Counters, routing.CounterBelowBound, 1)
	if answers.Calls != 0 {
		t.Fatalf("a first-enable round read the ledger %d times", answers.Calls)
	}
	rWantBucket(t, state, rDate, map[string]routing.Decision{})
}

// TestResolveRoundReadOnly is the preview and routing-status path: booked decisions
// come back, nothing new is written anywhere.
func TestResolveRoundReadOnly(t *testing.T) {
	member := rIdentity(t, "msg_readonly", "s1")
	sidechain := rIdentity(t, "msg_readonly", "s2")
	state := rState()
	rDeliver(state, rDate, rAlias, rIdle)
	rBook(t, state, rDate, member, rDecision(rIdle, rIdle))
	rBook(t, state, rDate, rIdentity(t, "msg_conflictro", "s1"), rDecision(rUnpriced, rIdle))
	rBook(t, state, rDate, rIdentity(t, "msg_conflictro", "s2"), rDecision(rMember, rOther))
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_readonly":   rOne(rMemberCandidate(rOther)),
		"msg_ro":         rOne(rMemberCandidate(rOther)),
		"msg_dup":        rOne(rMemberCandidate(rOther)),
		"msg_conflictro": rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.ReadOnly = true
	cfg.InWindow = func(string) bool { return true }
	before := rBucketCopy(state, rDate)
	sharedBefore := append([]string(nil), state.SharedIDs...)
	conflicting := routing.Class{
		RawModel: rAlias,
		MemberIdentities: []string{rIdentity(t, "msg_conflictro", "s1"),
			rIdentity(t, "msg_conflictro", "s2")},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}

	got := routing.ResolveRound([]routing.Class{
		routing.Class{RawModel: rAlias, MemberIdentities: []string{member, sidechain},
			DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp},
		rClass(t, "msg_ro", "s1", rAlias),
		rClass(t, "msg_dup", "s1", rAlias), rClass(t, "msg_dup", "s2", rAlias),
		conflicting,
	}, rDisplayOf, cfg)

	rWant(t, got[0], rIdle, rIdle) // the booked half reproduces
	rWantAlias(t, got[1])          // nothing new is decided
	rWantAlias(t, got[2])
	rWantAlias(t, got[3])
	// The two members disagree; only rIdle is in delivered[D], so mechanism 3 picks
	// that member's decision for the report without writing or counting anything.
	rWant(t, got[4], rUnpriced, rIdle)
	if answers.Calls != 0 {
		t.Fatalf("the read-only path read the ledger %d times", answers.Calls)
	}
	rWantBucket(t, state, rDate, before)
	if strings.Join(state.SharedIDs, ",") != strings.Join(sharedBefore, ",") {
		t.Fatalf("the read-only path widened sharedIds: %v", state.SharedIDs)
	}
	rNoCounts(t, cfg.Counters, routing.CounterRetired, routing.CounterClassConflict,
		routing.CounterSharedID, routing.CounterPinned, routing.CounterBelowBound,
		routing.CounterRenamed)
	if len(cfg.Counters.Flags) != 0 {
		t.Fatalf("the read-only path set status flags: %v", cfg.Counters.Flags)
	}
}

// TestResolveRoundSessionChainReproducesOnly is spec L174: the session chain runs the
// same resolver in reproduce-only mode, so a class only the daily chain decided keeps
// that name here and no rewrite of any kind happens.
func TestResolveRoundSessionChainReproducesOnly(t *testing.T) {
	member := rIdentity(t, "msg_dailyonly", "s1")
	state := rState()
	rDeliver(state, rDate, rAlias, rOther)
	rBook(t, state, rDate, member, rDecision(rMember, rOther))
	rDeliver(state, rDate, rIdle)
	answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_dailyonly": rOne(rMemberCandidate(rChainC))}}
	cfg := rConfig(t, state, answers)
	cfg.ReadOnly = true

	got := routing.ResolveRound([]routing.Class{
		routing.Class{RawModel: rAlias, MemberIdentities: []string{member},
			DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp},
		rClass(t, "msg_undecided", "s1", rAlias),
	}, rDisplayOf, cfg)

	rWant(t, got[0], rMember, rOther)
	rWantAlias(t, got[1])
	rWantBucket(t, state, rDate, map[string]routing.Decision{member: rDecision(rMember, rOther)})
}

// TestResolveRoundSkippableIsBearerOnly: advisor, synthetic and empty-id classes only
// carry the alias key. They must not be renamed and must not be pinned, but their
// presence is enough to make the delivered alias safe.
func TestResolveRoundSkippableIsBearerOnly(t *testing.T) {
	t.Run("a skippable bearer stops the pin", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias)
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_move": rOne(rMemberCandidate(rUnpriced)),
		}}
		cfg := rConfig(t, state, answers)
		mover := rClass(t, "msg_move", "s1", rAlias)
		bearer := rClass(t, "msg_bearer", "s2", rAlias)
		bearer.Skippable = true

		got := routing.ResolveRound([]routing.Class{mover, bearer}, rDisplayOf, cfg)

		rWant(t, got[0], rUnpriced, rUnpriced)
		rWantAlias(t, got[1])
		rNoCounts(t, cfg.Counters, routing.CounterPinned, routing.CounterPinnedOrphan,
			routing.CounterOrphanSkipped)
	})
	t.Run("a skippable class is never renamed or booked", func(t *testing.T) {
		state := rState()
		answers := &rAnswers{byID: map[string][]routing.Candidate{
			"msg_skipped": rOne(rMemberCandidate(rOther)),
		}}
		cfg := rConfig(t, state, answers)
		class := rClass(t, "msg_skipped", "s1", rAlias)
		class.Skippable = true

		got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

		rWantAlias(t, got[0])
		if answers.Calls != 0 {
			t.Fatalf("a skippable class read the ledger %d times", answers.Calls)
		}
		rWantBucket(t, state, rDate, map[string]routing.Decision{})
		rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice,
			routing.CounterBelowBound, routing.CounterSharedID)
	})
	t.Run("an identity-less class cannot be booked or pinned", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias)
		class := routing.Class{RawModel: rAlias, DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp}
		renamed := rClass(t, "msg_move", "s1", rAlias)
		answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_move": rOne(rMemberCandidate(rUnpriced))}}
		cfg := rConfig(t, state, answers)

		got := routing.ResolveRound([]routing.Class{class, renamed}, rDisplayOf, cfg)

		rWantAlias(t, got[0])
		rWant(t, got[1], rUnpriced, rUnpriced)
		rNoCounts(t, cfg.Counters, routing.CounterPinned, routing.CounterOrphanSkipped)
	})
}

// TestResolveRoundChainGateway is spec L253-L258's fixed order for a request that
// crossed two gateways. Only "both answered and the rates differ" is a conflict.
func TestResolveRoundChainGateway(t *testing.T) {
	cases := []struct {
		name       string
		message    string
		candidates []routing.Candidate
		want       routing.Decision
		conflict   int
		renamed    int
	}{
		{
			name: "different rates skip the id", message: "msg_conflict",
			candidates: rOne(rMemberCandidate(rChainA), rSwitchCandidate(rChainC)),
			want:       routing.Decision{}, conflict: 1, renamed: 0,
		},
		{
			name: "same rate takes magpie member id", message: "msg_same",
			candidates: rOne(rMemberCandidate(rChainA), rSwitchCandidate(rChainB)),
			want:       rDecision(rChainA, rChainA), conflict: 0, renamed: 1,
		},
		{
			name: "both miss is not a conflict", message: "msg_bothmiss",
			candidates: rOne(rMemberCandidate(rUnpriced), rSwitchCandidate(rUnpriced2)),
			want:       rDecision(rUnpriced, rUnpriced), conflict: 0, renamed: 1,
		},
		{
			// The mixed tiers (round 38, T-A F1): one priced candidate and one miss
			// is not a conflict - several candidates can also come from one gateway's
			// rows, and treating mixed as a conflict would suppress renames that
			// legitimately happen today. The priced side wins, whichever ledger it
			// sits on; the two directions are pinned separately because the magpie
			// preference inside preferredPricedCandidate must not become a magpie
			// preference between the priced and the miss side.
			name: "mixed with the priced side on magpie takes it", message: "msg_mixedmagpie",
			candidates: rOne(rMemberCandidate(rChainA), rSwitchCandidate(rUnpriced2)),
			want:       rDecision(rChainA, rChainA), conflict: 0, renamed: 1,
		},
		{
			name: "mixed with the priced side on cc-switch takes it", message: "msg_mixedswitch",
			candidates: rOne(rMemberCandidate(rUnpriced), rSwitchCandidate(rChainC)),
			want:       rDecision(rChainC, rChainC), conflict: 0, renamed: 1,
		},
		{
			name: "a candidate equal to the alias is dropped", message: "msg_self",
			candidates: rOne(rMemberCandidate(rAlias), rSwitchCandidate(rChainA)),
			want:       rDecision(rChainA, rChainA), conflict: 0, renamed: 1,
		},
		{
			name: "every candidate equal to the alias leaves nothing to do", message: "msg_onlyself",
			candidates: rOne(rMemberCandidate(rAlias), rSwitchCandidate(rAlias)),
			want:       routing.Decision{}, conflict: 0, renamed: 0,
		},
		{
			name: "only cc-switch answers", message: "msg_switchonly",
			candidates: rOne(rSwitchCandidate(rOther)),
			want:       rDecision(rOther, rOther), conflict: 0, renamed: 1,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			state := rState()
			answers := &rAnswers{byID: map[string][]routing.Candidate{tc.message: tc.candidates}}
			cfg := rConfig(t, state, answers)

			got := routing.ResolveRound([]routing.Class{rClass(t, tc.message, "s1", rAlias)}, rDisplayOf, cfg)

			if tc.want.Display == "" {
				rWantAlias(t, got[0])
				rWantBucket(t, state, rDate, map[string]routing.Decision{})
			} else {
				rWant(t, got[0], tc.want.Model, tc.want.Display)
				rWantBucket(t, state, rDate, map[string]routing.Decision{
					rIdentity(t, tc.message, "s1"): tc.want,
				})
			}
			rCount(t, cfg.Counters, routing.CounterConflict, tc.conflict)
			rCount(t, cfg.Counters, routing.CounterRenamed, tc.renamed)
		})
	}
}

// TestResolveRoundConflictCountedOncePerID: several classes sharing a collided id that
// also conflicts must leave one `conflict` line, the unit the spec names.
func TestResolveRoundConflictCountedOncePerID(t *testing.T) {
	state := rState()
	candidates := rOne(rMemberCandidate(rChainA), rSwitchCandidate(rChainC))
	answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_conflictid": candidates}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{rClassWith(t, rAlias, "msg_conflictid", "s1", "s2")},
		rDisplayOf, cfg)

	rWantAlias(t, got[0])
	rCount(t, cfg.Counters, routing.CounterConflict, 1)
}

// TestResolveRoundBucketScoping: decisions are bucketed by (endpoint, date) and the
// anchor test reads only the current endpoint's delivered keys. Mixing the two is how
// one library's history would rename another library's rows.
func TestResolveRoundBucketScoping(t *testing.T) {
	identity := rIdentity(t, "msg_scope", "s1")
	state := rState()
	state.EnsureBucket(rOtherEP)
	state.SetDecision(rOtherEP, rDate, identity, rDecision(rUnpriced, rUnpriced))
	state.SetDecision(rEndpoint, rYesterday, identity, rDecision(rMember, rMember))
	answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_scope": rOne(rMemberCandidate(rOther))}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_scope", "s1", rAlias)}, rDisplayOf, cfg)

	rWant(t, got[0], rOther, rOther)
	rWantBucket(t, state, rDate, map[string]routing.Decision{identity: rDecision(rOther, rOther)})
	if d, ok := state.Decision(rEndpoint, rYesterday, identity); !ok || d.Model != rMember {
		t.Fatalf("the other day's bucket was rewritten: %+v %v", d, ok)
	}
	if d, ok := state.Decision(rOtherEP, rDate, identity); !ok || d.Model != rUnpriced {
		t.Fatalf("the other endpoint's bucket was rewritten: %+v %v", d, ok)
	}
}

// TestResolveRoundDeliveredScopeIsCurrentEndpoint: an alias key delivered to another
// library does not make this round protect it.
func TestResolveRoundDeliveredScopeIsCurrentEndpoint(t *testing.T) {
	state := rState()
	state.EnsureBucket(rOtherEP)
	state.AddDelivered(rOtherEP, rDate, "claude-code", rAlias)
	state.AddDelivered(rOtherEP, rDate, "codex", rIdle)
	answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_free": rOne(rMemberCandidate(rOther))}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_free", "s1", rAlias)}, rDisplayOf, cfg)

	rWant(t, got[0], rOther, rOther)
	rNoCounts(t, cfg.Counters, routing.CounterPinned, routing.CounterPinnedOrphan,
		routing.CounterOrphanSkipped)
}

// TestResolveRoundOnlyClaudeKeysCountForRetired: delivered rows of other sources share
// the key space and must not be read as claude alias keys.
func TestResolveRoundOnlyClaudeKeysCountForRetired(t *testing.T) {
	state := rState()
	state.AddDelivered(rEndpoint, rDate, "codex", rIdle)
	cfg := rConfig(t, state, &rAnswers{})
	cfg.InWindow = func(string) bool { return true }

	routing.ResolveRound(nil, rDisplayOf, cfg)

	rNoCounts(t, cfg.Counters, routing.CounterRetired)
}

// TestResolveRoundNoIdentityStaysAlias is spec L185: an entry with no message id has
// no identity, cannot be booked, and is a natural bearer of the alias key.
func TestResolveRoundNoIdentityStaysAlias(t *testing.T) {
	state := rState()
	rDeliver(state, rDate, rAlias)
	class := routing.Class{
		RawModel: rAlias, DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
		MemberIdentities: []string{""},
	}
	answers := &rAnswers{byID: map[string][]routing.Candidate{"": rOne(rMemberCandidate(rOther))}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)

	rWantAlias(t, got[0])
	rWantBucket(t, state, rDate, map[string]routing.Decision{})
	// The empty-id class carries the alias, so the group needs no pin.
	rNoCounts(t, cfg.Counters, routing.CounterPinned, routing.CounterOrphanSkipped,
		routing.CounterSharedID, routing.CounterBelowBound)
	if answers.Calls != 0 {
		t.Fatalf("an identity-less class asked the ledger %d times", answers.Calls)
	}
}

// TestResolveRoundInvalidTargetNameIsNotBooked: a ledger name that cannot go on the
// wire must not become a delivered key, because one bad name fails the whole source.
func TestResolveRoundInvalidTargetNameIsNotBooked(t *testing.T) {
	cases := []struct{ name, message, model string }{
		{"blank", "msg_blank", "   "},
		{"over the wire bound", "msg_long", "tbres" + strings.Repeat("x", 200)},
		{"control character", "msg_ctrl", "tbres\nmember"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			state := rState()
			answers := &rAnswers{byID: map[string][]routing.Candidate{tc.message: rOne(rMemberCandidate(tc.model))}}
			cfg := rConfig(t, state, answers)

			got := routing.ResolveRound([]routing.Class{rClass(t, tc.message, "s1", rAlias)}, rDisplayOf, cfg)

			rWantAlias(t, got[0])
			rWantBucket(t, state, rDate, map[string]routing.Decision{})
			rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice)
		})
	}
}

// TestResolveRoundEmptyDisplayFallsBackToAlias covers a displayOf that refuses the
// name (the shared chain drops <synthetic> and empty models): a decision with an
// empty delivered key would be a key nobody can read back.
func TestResolveRoundEmptyDisplayFallsBackToAlias(t *testing.T) {
	state := rState()
	answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_nodisplay": rOne(rMemberCandidate(rOther))}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_nodisplay", "s1", rAlias)},
		func(string, bool) string { return "" }, cfg)

	rWantAlias(t, got[0])
	rWantBucket(t, state, rDate, map[string]routing.Decision{})
	rNoCounts(t, cfg.Counters, routing.CounterRenamed)
}

// TestResolveRoundNoCandidates leaves the row alone: an id the ledger does not know is
// not a rename, and it must not be booked as one either.
func TestResolveRoundNoCandidates(t *testing.T) {
	state := rState()
	answers := &rAnswers{byID: map[string][]routing.Candidate{}}
	cfg := rConfig(t, state, answers)

	got := routing.ResolveRound([]routing.Class{rClass(t, "msg_missing", "s1", rAlias)}, rDisplayOf, cfg)

	rWantAlias(t, got[0])
	rNoCounts(t, cfg.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice,
		routing.CounterSharedID, routing.CounterBelowBound)
	if answers.Calls != 1 {
		t.Fatalf("ledger lookups = %d, want 1", answers.Calls)
	}
}

// TestResolveRoundNilInputs must not panic on the shapes a caller can hand over by
// mistake: no config state, no counters, no candidate lookup, no display function.
func TestResolveRoundNilInputs(t *testing.T) {
	class := rClass(t, "msg_nil", "s1", rAlias)

	resolved := routing.ResolveRound([]routing.Class{class}, nil, routing.RoundConfig{})
	if len(resolved) != 1 || resolved[0].Display != nil {
		t.Fatalf("empty config returned %+v", resolved)
	}

	cfg := routing.RoundConfig{Endpoint: rEndpoint, Corpus: rCorpus(t), RoutingEnabled: true,
		MarkerPresent: true, LedgerAvailable: true}
	answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_nil": rOne(rMemberCandidate(rOther))}}
	cfg.Candidates = answers.lookup
	got := routing.ResolveRound([]routing.Class{class}, rDisplayOf, cfg)
	if len(got) != 1 {
		t.Fatalf("resolutions = %d, want 1", len(got))
	}
	rWant(t, got[0], rOther, rOther)
}

// TestResolveRoundKeepsIdentitiesOutOfDiagnostics is the privacy boundary: the resolver
// handles message ids, session ids and ledger spellings, and none of them may reach the
// report that gets pasted into an issue.
func TestResolveRoundKeepsIdentitiesOutOfDiagnostics(t *testing.T) {
	state := rState()
	rDeliver(state, rDate, rAlias, rIdle)
	member := rIdentity(t, "msg_privacy", "s1")
	sidechain := rIdentity(t, "msg_privacy", "s2")
	other := rIdentity(t, "msg_privacy2", "s1")
	rBook(t, state, rDate, member, rDecision(rIdle, rIdle))
	rBook(t, state, rDate, sidechain, rDecision(rChainC, rChainC))
	rBook(t, state, rDate, other, rDecision(rUnpriced, rUnpriced))
	answers := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_privacy":  rOne(rMemberCandidate(rChainA), rSwitchCandidate(rChainC)),
		"msg_privacy2": rOne(rMemberCandidate(rOther)),
	}}
	cfg := rConfig(t, state, answers)
	cfg.InWindow = func(string) bool { return true }

	routing.ResolveRound([]routing.Class{
		routing.Class{RawModel: rAlias, MemberIdentities: []string{member, sidechain},
			DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp},
		rClass(t, "msg_privacy2", "s1", rAlias),
		rClass(t, "msg_dup1", "s1", rAlias), rClass(t, "msg_dup1", "s2", rAlias),
	}, rDisplayOf, cfg)

	for name := range cfg.Counters.Counts {
		if strings.Contains(name, "msg_") || strings.Contains(name, identityShowable) {
			t.Fatalf("counter name leaks an id: %q", name)
		}
	}
	for flag := range cfg.Counters.Flags {
		if strings.Contains(flag, "msg_") {
			t.Fatalf("status flag leaks an id: %q", flag)
		}
	}
	for _, model := range cfg.Counters.TopModels {
		if strings.Contains(model, "msg_") || strings.Contains(model, identityShowable) {
			t.Fatalf("top model list leaks an identity: %q", model)
		}
	}
}

// identityShowable is any character that only appears inside a serialized identity.
const identityShowable = "\x00"

// TestResolveRoundRetiredGroupsAliasKeys pins spec L188's unit (round 38 T-A F4):
// retired counts alias groups that lost every delivered name in the round, not the
// names themselves. A decision entry pairs the raw alias with the display it booked,
// so both spellings of one group on the delivered side are one retirement; names no
// entry carries still stand alone, which keeps the per-key shapes of the existing
// cases intact.
func TestResolveRoundRetiredGroupsAliasKeys(t *testing.T) {
	inWindow := func(date string) bool { return date >= rYesterday && date <= rDayAfter }

	t.Run("one alias group losing both delivered spellings counts once", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias, rTwin)
		rBook(t, state, rDate, rIdentity(t, "msg_dead", "s9"), rDecision(rAlias, rTwin))
		cfg := rConfig(t, state, &rAnswers{})
		cfg.InWindow = inWindow

		routing.ResolveRound(nil, rDisplayOf, cfg)

		rCount(t, cfg.Counters, routing.CounterRetired, 1)
	})

	t.Run("two groups on two dates count once each", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias, rTwin)
		rDeliver(state, rDayAfter, rMember, rOther)
		rBook(t, state, rDate, rIdentity(t, "msg_dead1", "s9"), rDecision(rAlias, rTwin))
		rBook(t, state, rDayAfter, rIdentity(t, "msg_dead2", "s9"), rDecision(rMember, rOther))
		cfg := rConfig(t, state, &rAnswers{})
		cfg.InWindow = inWindow

		routing.ResolveRound(nil, rDisplayOf, cfg)

		rCount(t, cfg.Counters, routing.CounterRetired, 2)
	})

	t.Run("two groups in one bucket count two", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias, rTwin, rMember, rOther)
		rBook(t, state, rDate, rIdentity(t, "msg_dead1", "s9"), rDecision(rAlias, rTwin))
		rBook(t, state, rDate, rIdentity(t, "msg_dead2", "s10"), rDecision(rMember, rOther))
		cfg := rConfig(t, state, &rAnswers{})
		cfg.InWindow = inWindow

		routing.ResolveRound(nil, rDisplayOf, cfg)

		rCount(t, cfg.Counters, routing.CounterRetired, 2)
	})

	t.Run("a name no entry carries still stands alone", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rAlias, rTwin, rIdle)
		rBook(t, state, rDate, rIdentity(t, "msg_dead", "s9"), rDecision(rAlias, rTwin))
		cfg := rConfig(t, state, &rAnswers{})
		cfg.InWindow = inWindow

		routing.ResolveRound(nil, rDisplayOf, cfg)

		rCount(t, cfg.Counters, routing.CounterRetired, 2)
	})

	// A display claimed by two aliases is not a merge certificate: folding them
	// would hide one retirement behind the other, so the ambiguous name counts as
	// its own group and the aliases stay separate.
	t.Run("a display shared by two aliases does not merge them", func(t *testing.T) {
		state := rState()
		rDeliver(state, rDate, rTwin, rAlias, rMember)
		rBook(t, state, rDate, rIdentity(t, "msg_dead1", "s9"), rDecision(rAlias, rTwin))
		rBook(t, state, rDate, rIdentity(t, "msg_dead2", "s10"), rDecision(rMember, rTwin))
		cfg := rConfig(t, state, &rAnswers{})
		cfg.InWindow = inWindow

		routing.ResolveRound(nil, rDisplayOf, cfg)

		rCount(t, cfg.Counters, routing.CounterRetired, 3)
	})
}
