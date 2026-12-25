package routing

import (
	"strings"

	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// SamePrice answers the first question of the rename rule: does the candidate
// name cost what the recorded alias costs? Only "both names found a row and every
// rate the claude pricing path reads is equal" counts as the same price, so the
// caller renames when either side misses - including both sides missing, which is
// a subscription member with no published rate and therefore a row that should
// carry the honest `unpriced` floor rather than the alias's price.
//
// The comparison set is the fields CostFromPricing actually reads
// (nativepricing/cost.go:69-124): the four base rates, the four above-threshold
// bands with a nil band distinct from a set one, and the long-context threshold
// that models.dev cost.tiers grafts onto them. Comparing only the four base rates
// would call the grok-4-20 pair same-price although one row gradients and the
// other does not. The fast multiplier joins the comparison only for fast usage,
// because a non-fast request never reads it.
//
// Deliberately excluded: FlexMultiplier (the Codex tier, applied per bucket by
// that adapter), ExactOnly, ExactOnlyOverride and Source (all three are how a row
// was found or where it came from), and the two cache-explicit flags. The last
// pair matters: they only decide whether a user input override scales a cache
// rate, and the scaling result is already in the prepared rates, so comparing the
// flags would rename the derived-cache and explicit-cache spellings of one qwen
// model that cost the same.
//
// atMillis is the entry's own event time, not the moment of the run: FindAt is
// time-sensitive for the scheduled DeepSeek ids, and both collector chains must
// reach the same verdict for the same call. The corpus must be the prepared
// directory of the current run - overrides and exact-only marks applied, as
// providers/claudecode/native.go passes it to claude.Collect - because that is the
// table the row will actually be billed from.
//
// Each name is trimmed before it is judged and looked up (see findRow). A name that
// is blank or all whitespace is a miss rather than a lookup: Corpus.Find reads the
// empty string as contained in an `@`-prefixed models.dev key, and the prepared
// corpus has those, so an unnamed candidate would otherwise be priced from an
// arbitrary row.
//
// A caller that has to know which side moved from priced to unpriced (the
// diagnostic counters) reads lhsHit and rhsHit; they report the lookup outcome and
// say nothing about the verdict.
func SamePrice(corpus *nativepricing.Corpus, lhs, rhs string, atMillis int64, fast bool) (same bool, lhsHit, rhsHit bool) {
	lhsRow, lhsHit := findRow(corpus, lhs, atMillis)
	rhsRow, rhsHit := findRow(corpus, rhs, atMillis)
	if !lhsHit || !rhsHit {
		return false, lhsHit, rhsHit
	}
	return sameRates(lhsRow, rhsRow, fast), lhsHit, rhsHit
}

// PickTarget chooses the name a renamed entry is filed under: the gateway's member
// id when the directory prices it, otherwise the vendor's own spelling when that
// one prices, and otherwise the member id again with no price.
//
// The preferred name is the member id because it is what the user configured and
// it does not drift: the vendor spelling carries a deployment name and a date
// suffix that change when the upstream ships, and the model name is part of the
// snapshot hash, the client merge key and the server upsert key, so a drifting
// name would mint a new key every day and retire the old one. This is a naming
// choice, not a pricing one - the measured pairs show both sides can price, and
// can price differently.
//
// A row that prices at zero is priced: the helper answers "does the directory know
// this model", which is a different question from "is the model free". An empty
// name never answers, so the last resort is whatever the caller passed as the
// member id, even when that is the empty string - inventing a name is the
// caller's decision to make, not this one.
func PickTarget(corpus *nativepricing.Corpus, model, served string, atMillis int64) (target string, priced bool) {
	if _, priced := findRow(corpus, model, atMillis); priced {
		return model, true
	}
	if _, priced := findRow(corpus, served, atMillis); priced {
		return served, true
	}
	return model, false
}

// findRow looks one name up at one instant. The name is trimmed once and that value
// is both tested for emptiness and handed to the lookup, so a padded spelling and a
// clean one always mean the same request: the scheduled DeepSeek ids are picked by an
// exact normalized name, where whitespace is not a price-key boundary the fuzzy stage
// can absorb. Names arrive padded because the ledger stores them that way, and
// ValidModelName hands back a trimmed value the loaders keep, so the trim here is the
// last line of the convention rather than a routine repair.
//
// A nil corpus is a wiring bug, not runtime data, so it panics rather than reporting
// every name as unpriced - a silent miss here would turn priced rows into `unpriced`
// ones.
func findRow(corpus *nativepricing.Corpus, name string, atMillis int64) (nativepricing.CorpusModel, bool) {
	if corpus == nil {
		panic("routing: nil pricing corpus")
	}
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return nativepricing.CorpusModel{}, false
	}
	return corpus.FindAt(trimmed, atMillis)
}

// sameRates compares two directory rows by the rates a claude request is billed
// from. Floats come from the same prepared table, so equality is the right test;
// a nil band is a distinct state from a band that happens to carry the base rate.
func sameRates(lhs, rhs nativepricing.CorpusModel, fast bool) bool {
	if lhs.Input != rhs.Input || lhs.Output != rhs.Output ||
		lhs.CacheRead != rhs.CacheRead || lhs.CacheCreate != rhs.CacheCreate {
		return false
	}
	if !sameBand(lhs.InputAbove, rhs.InputAbove) || !sameBand(lhs.OutputAbove, rhs.OutputAbove) ||
		!sameBand(lhs.CacheReadAbove, rhs.CacheReadAbove) || !sameBand(lhs.CacheCreateAbove, rhs.CacheCreateAbove) {
		return false
	}
	if !sameThreshold(lhs.LongContextThreshold, rhs.LongContextThreshold) {
		return false
	}
	if fast {
		return lhs.FastMultiplier == rhs.FastMultiplier
	}
	return true
}

func sameBand(lhs, rhs *float64) bool {
	if lhs == nil || rhs == nil {
		return lhs == rhs
	}
	return *lhs == *rhs
}

func sameThreshold(lhs, rhs *int64) bool {
	if lhs == nil || rhs == nil {
		return lhs == rhs
	}
	return *lhs == *rhs
}
