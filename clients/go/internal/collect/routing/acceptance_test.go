package routing_test

import (
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
)

// Phase 2 acceptance (spec L287-L294) at the layer that owns the naming rules.
// The single-round cases in resolve_test.go pin each rule on its own; these two
// walk a *sequence* of rounds over one state, which is the only way to express
// the two properties the design cares about most: a booked name never changes
// because the evidence that produced it disappeared, and two server libraries
// sharing one machine never overwrite each other's delivered keys.

// TestAcceptanceLedgerClearedThenRestoredKeepsOneName is spec L287's "决定缓存在
// 账本文件被删后仍复现同一名字、账本恢复后不产生第二个名字". CC Switch prunes its
// detail rows after 30 days and magpie rotates its volumes away, so a class whose
// ledger row is simply gone is the normal later round, not an edge case.
//
// The failure this pins is the double-count direction: if a round without the
// ledger fell back to the alias, the library would carry the renamed row (already
// uploaded) *and* an alias row for the same usage. So the round must reproduce the
// cached display verbatim, and when the ledger row comes back with a *different*
// answer it must not book a second name either - one identity, one name, forever.
func TestAcceptanceLedgerClearedThenRestoredKeepsOneName(t *testing.T) {
	identity := rIdentity(t, "msg_ledger_cycle", "s1")
	state := rState()
	// Round 0 already happened: the class was renamed to rOther and delivered, and the
	// decision is the only thing left once the ledger row is gone.
	rBook(t, state, rDate, identity, rDecision(rMember, rOther))
	rDeliver(state, rDate, rOther)

	// Round 1: the ledger answered nothing for this id (file cleared). Nothing may be
	// re-decided, and the delivered key must stay where it is.
	cleared := &rAnswers{byID: map[string][]routing.Candidate{}}
	cfgCleared := rConfig(t, state, cleared)
	first := routing.ResolveRound([]routing.Class{{
		RawModel: rAlias, MemberIdentities: []string{identity},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}}, rDisplayOf, cfgCleared)

	rWant(t, first[0], rMember, rOther)
	if answers := cleared.Calls; answers != 0 {
		t.Errorf("a booked class asked the ledger %d times, want the cache to answer it", answers)
	}
	rWantBucket(t, state, rDate, map[string]routing.Decision{identity: rDecision(rMember, rOther)})
	rNoCounts(t, cfgCleared.Counters, routing.CounterRenamed, routing.CounterPinned,
		routing.CounterPinnedOrphan, routing.CounterOrphanSkipped, routing.CounterClassConflict)
	if got := state.DeliveredByEndpoint[rEndpoint][rDate].Sources["claude-code"]; len(got) != 1 || got[0] != rOther {
		t.Fatalf("delivered keys after the cleared round = %v, want only %q", got, rOther)
	}

	// Round 2: the ledger row is back, and it names a different member. The decision is
	// frozen, so this must not book rChainA (which would deliver a second key for usage
	// the server already has under rOther).
	restored := &rAnswers{byID: map[string][]routing.Candidate{
		"msg_ledger_cycle": rOne(rMemberCandidate(rChainA)),
	}}
	cfgRestored := rConfig(t, state, restored)
	second := routing.ResolveRound([]routing.Class{{
		RawModel: rAlias, MemberIdentities: []string{identity},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}}, rDisplayOf, cfgRestored)

	rWant(t, second[0], rMember, rOther)
	rWantBucket(t, state, rDate, map[string]routing.Decision{identity: rDecision(rMember, rOther)})
	if state.DecisionCount() != 1 {
		t.Fatalf("decision entries after the restored round = %d, want the one frozen name", state.DecisionCount())
	}
	rNoCounts(t, cfgRestored.Counters, routing.CounterRenamed, routing.CounterNoopSamePrice,
		routing.CounterPinned, routing.CounterPinnedOrphan, routing.CounterOrphanSkipped)
}

// TestAcceptanceTwoEndpointBucketsReproduceTheirOwnNames is spec L287's "decisions
// 与 delivered 同维（按 endpoint）：e1 交过别名、e2 交过新名时，两库各自复现自己的
// 名字，任何一轮都不会让其中一库的已交付键消失（第 8 轮 P1：全局一份决定在这里必然
// 造出跨库双计）".
//
// One identity, two server libraries, two different names: the library that got the
// alias must keep delivering the alias, and the library that got the rename must keep
// delivering the rename. A decision table that ignored the endpoint would make one of
// the two libraries rewrite a row it already delivered - the new name appears while the
// old row stays, which is exactly the double count the partition exists to prevent.
func TestAcceptanceTwoEndpointBucketsReproduceTheirOwnNames(t *testing.T) {
	identity := rIdentity(t, "msg_two_endpoint", "s1")
	state := rState()
	state.EnsureBucket(rOtherEP)

	// e1 (rEndpoint): the alias was delivered and the same-price verdict is booked on it.
	rDeliver(state, rDate, rAlias)
	rBook(t, state, rDate, identity, rDecision(rAlias, rAlias))
	// e2 (rOtherEP): a different round there renamed the same class and delivered the
	// member name.
	state.AddDelivered(rOtherEP, rDate, "claude-code", rOther)
	if !state.SetDecision(rOtherEP, rDate, identity, rDecision(rMember, rOther)) {
		t.Fatal("the second endpoint's decision was refused")
	}

	class := []routing.Class{{
		RawModel: rAlias, MemberIdentities: []string{identity},
		DisplayName: rAlias, UsageDate: rDate, TimestampMs: rStamp,
	}}

	// Round on e1: its own bucket answers the no-op, so the alias stays and e2's
	// renamed key is neither read nor rewritten.
	e1Answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_two_endpoint": rOne(rMemberCandidate(rOther))}}
	cfgE1 := rConfig(t, state, e1Answers)
	cfgE1.Endpoint = rEndpoint
	onE1 := routing.ResolveRound(class, rDisplayOf, cfgE1)
	rWant(t, onE1[0], rAlias, rAlias)

	// Round on e2: its own bucket answers the rename, so the delivered member name is
	// reproduced and no second name is booked.
	e2Answers := &rAnswers{byID: map[string][]routing.Candidate{"msg_two_endpoint": rOne(rMemberCandidate(rChainA))}}
	cfgE2 := rConfig(t, state, e2Answers)
	cfgE2.Endpoint = rOtherEP
	onE2 := routing.ResolveRound(class, rDisplayOf, cfgE2)
	rWant(t, onE2[0], rMember, rOther)

	// Both buckets still hold exactly their own decision, and neither round pruned or
	// added a key on the other side.
	if got := len(rBucketCopy(state, rDate)); got != 1 {
		t.Fatalf("e1's bucket holds %d entries, want only its own no-op", got)
	}
	if got := len(state.DecisionsByEndpoint[rOtherEP][rDate]); got != 1 {
		t.Fatalf("e2's bucket holds %d entries, want only its own rename", got)
	}
	if d, ok := state.Decision(rEndpoint, rDate, identity); !ok || d != rDecision(rAlias, rAlias) {
		t.Fatalf("e1's decision = %+v (%v), want the alias no-op it booked", d, ok)
	}
	if d, ok := state.Decision(rOtherEP, rDate, identity); !ok || d != rDecision(rMember, rOther) {
		t.Fatalf("e2's decision = %+v (%v), want the rename it booked", d, ok)
	}
	for _, check := range []struct {
		endpoint string
		want     []string
	}{
		{rEndpoint, []string{rAlias}},
		{rOtherEP, []string{rOther}},
	} {
		got := state.DeliveredByEndpoint[check.endpoint][rDate].Sources["claude-code"]
		if len(got) != len(check.want) || got[0] != check.want[0] {
			t.Fatalf("%s delivered keys = %v, want %v", check.endpoint, got, check.want)
		}
	}
	rNoCounts(t, cfgE1.Counters, routing.CounterRenamed, routing.CounterPinned,
		routing.CounterPinnedOrphan, routing.CounterOrphanSkipped, routing.CounterClassConflict)
	rNoCounts(t, cfgE2.Counters, routing.CounterRenamed, routing.CounterPinned,
		routing.CounterPinnedOrphan, routing.CounterOrphanSkipped, routing.CounterClassConflict)
}
