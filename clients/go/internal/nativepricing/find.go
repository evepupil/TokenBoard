package nativepricing

import "strings"

// modelDateSuffixDigits is ccusage's MODEL_DATE_SUFFIX_DIGITS
// (rust/crates/ccusage-core/src/pricing.rs:61). A run of exactly this many
// digits after a '.' or '-' separator is a release date (YYYYMMDD), not a
// version continuation, so a request may still match the undated model id.
const modelDateSuffixDigits = 8

// stage names one of ccusage's two pricing tables. Corpus keeps both in Models
// and records the origin in CorpusModel.Source.
type stage int

const (
	// primaryStage is the LiteLLM snapshot plus the code builtin table.
	primaryStage stage = iota
	// modelsDevStage is the embedded models.dev snapshot, consulted only after
	// primaryStage misses entirely.
	modelsDevStage
)

// holds reports whether one model belongs to this stage's table.
func (s stage) holds(pricing CorpusModel) bool {
	return (pricing.Source == SourceModelsDev) == (s == modelsDevStage)
}

// FindExact is PricingMap::find_exact (pricing.rs:1484-1486): one map hit, no
// aliases, no normalized spellings, no fuzzy stages.
//
// The map is the PRIMARY one. ccusage's find_exact is a method on the primary
// PricingMap (LiteLLM plus the builtin table); the embedded models.dev snapshot
// is a separate map that only find_exact_with_fallback and the fuzzy stages
// consult. Both of FindExact's callers - kilo's provider-qualified candidate
// and openclaw's decorated display name - ask that primary question, so a
// models.dev-only key must miss here or the qualified name would enter a
// candidate chain ccusage never adds.
func (c Corpus) FindExact(model string) (CorpusModel, bool) {
	return c.findExact(model, primaryStage)
}

// FindExactWithFallback is find_exact_with_fallback (pricing.rs:1501-1516):
// each map's find_exact_normalized answers in full - exact key, exact-only
// spelling, normalized-key index (pricing.rs:1518-1533) - and only then is the
// next map consulted. The live models.dev map is disabled whenever ccusage runs
// offline, which the collector always does.
//
// The walk is per map rather than one exact-then-normalized pass over the
// merged table because find_exact_normalized's two halves depend on the stage:
// the exact-only spelling branch only exists where the map's exact_only set is
// non-empty (models.dev - ccusage's primary set is empty), and the
// normalized-key index is built per map, so a primary key and a models.dev key
// that share a spelling make it name neither entry within that map.
func (c Corpus) FindExactWithFallback(model string) (CorpusModel, bool) {
	if pricing, ok := c.findExactNormalized(model, primaryStage); ok {
		return pricing, true
	}
	return c.findExactNormalized(model, modelsDevStage)
}

// findExactNormalized is find_exact_normalized (pricing.rs:1518-1533) inside
// one map: the exact key, then an exact-only id under another spelling, then
// the map's normalized-key index.
func (c Corpus) findExactNormalized(model string, which stage) (CorpusModel, bool) {
	if pricing, ok := c.findExact(model, which); ok {
		return pricing, true
	}
	if which == modelsDevStage && c.isExactOnlyLookup(model) {
		if id, ok := c.exactOnlyIDSpelledBy(model); ok {
			pricing, found := c.findExact(id, which)
			return pricing, found
		}
		return CorpusModel{}, false
	}
	return c.normalizedIndexIn(which, normalizePricingKey(model))
}

// normalizedIndexIn is find_exact_normalized's normalized-key index
// (pricing.rs:1535-1548) for one table: the one key whose normalized spelling
// equals the request's. A second key with the same spelling makes it name
// neither. ccusage builds the index once per map; the scan below answers the
// same question per call, and the callers only reach it on an exact miss.
func (c Corpus) normalizedIndexIn(which stage, spelling string) (CorpusModel, bool) {
	var (
		match CorpusModel
		found bool
	)
	for key, pricing := range c.Models {
		if !which.holds(pricing) || normalizePricingKey(key) != spelling {
			continue
		}
		if found {
			return CorpusModel{}, false
		}
		match, found = pricing, true
	}
	return match, found
}

// Find returns the rates that price model, and whether any table claimed it.
//
// ccusage keeps two pricing maps - a primary one (the LiteLLM snapshot plus the
// code builtin table) and a separate embedded models.dev snapshot - and walks
// them in a fixed order (find_with_fallbacks,
// rust/crates/ccusage-core/src/pricing.rs:1404-1455). Corpus merges both into
// one map keyed by pricing key and records which snapshot answered in
// CorpusModel.Source, so Find rebuilds that walk by stage rather than scanning
// Models for the single best match:
//
//  1. primary exact, then exact for the request's hardcoded alias;
//  2. primary fuzzy, unless the requested name (or its alias) is exact-only;
//  3. models.dev exact, then the same alias step, then models.dev fuzzy.
//
// Step 3 runs only after both primary steps miss, which is what makes the walk
// and a global "exact first" scan differ: "databricks-gpt-5-6-luna" is a
// models.dev key priced at $1/M input, yet ccusage answers it from the primary
// table's fuzzy match on gpt-5.6-luna ($0.2/M).
//
// Two boundaries are deliberate. ccusage also consults a live models.dev
// catalog, which the native client never fetches: the frozen corpus is the whole
// table. And ccusage resolves CCUSAGE_MODEL_ALIASES before the walk; the shipped
// configuration leaves that table empty
// (docs/superpowers/specs/2026-11-03-native-usage-sources-design.md §6.1.2), so
// no environment alias is applied here.
func (c Corpus) Find(model string) (CorpusModel, bool) {
	// ccusage computes the fuzzy verdict once, from the requested name and its
	// pricing alias, and hands the same verdict to both stages.
	fuzzy := c.allowsFuzzyLookup(model)
	if pricing, ok := c.findOrAlias(model, primaryStage, fuzzy); ok {
		return pricing, true
	}
	return c.findOrAlias(model, modelsDevStage, fuzzy)
}

// findOrAlias mirrors find_entry_or_alias_with_fallback for one stage: the
// request's own key, then its hardcoded alias, then the request again for the
// fuzzy scan. The alias is tried with findEntry rather than findOrAlias because
// pricing_alias is one level deep in ccusage too.
func (c Corpus) findOrAlias(model string, which stage, fuzzy bool) (CorpusModel, bool) {
	if pricing, ok := c.findExact(model, which); ok {
		return pricing, true
	}
	if alias, ok := pricingAlias(model); ok {
		if pricing, ok := c.findEntry(alias, which, fuzzy); ok {
			return pricing, true
		}
	}
	return c.findEntry(model, which, fuzzy)
}

// findEntry mirrors find_entry_with_fallback: an exact key, an alternate
// separator spelling of an exact-only id, then the fuzzy scan behind the
// exact-only gate.
func (c Corpus) findEntry(model string, which stage, fuzzy bool) (CorpusModel, bool) {
	if pricing, ok := c.findExact(model, which); ok {
		return pricing, true
	}
	// Only the models.dev table carries an exact-only index: ccusage fills that
	// index from the models.dev load path alone, so the primary table's step is
	// always a miss and is not reproduced here - except for the catalogue-stamped
	// rows, which the override layer inserts into the primary table and which
	// get the same answer-the-respelling treatment their models.dev siblings
	// receive below. Without it the gate would unprice separator respellings the
	// fuzzy scan answered before (a key published as `minimax-m2.5-free` no
	// longer answers `minimax-m2-5-free`).
	if which == primaryStage {
		if id, ok := c.overrideExactOnlyIDSpelledBy(model); ok {
			return c.Models[id], true
		}
	}
	if which == modelsDevStage {
		// A separator spelling of an exact-only id names that entry, so it is
		// answered from it rather than gated into a miss below. Answering is all
		// this step does: ccusage returns the entry lookup even when it is empty.
		//
		// Some of these cannot be answered exactly: an exact-only id that a
		// primary snapshot also prices keeps the primary rates in Corpus, while
		// ccusage answers from its models.dev entry. 52 exact-only primary rows
		// share a models.dev key, and four of them differ materially - gpt-5-codex's
		// cache read (1.25e-7 vs 1.3e-7), and the cache-create rate of the three
		// rows the builtin table takes over (gpt-5.1-codex 1.25e-6 vs 1.5625e-6;
		// gpt-5.2-codex and gpt-5.2 1.75e-6 vs 2.1875e-6). Reaching any of them
		// takes a respelled request such as "gpt-5.codex", so the merged corpus is
		// left as Task 1 built it and Task 5's goldens probe the cases that matter.
		if id, ok := c.exactOnlyIDSpelledBy(model); ok {
			if pricing, ok := c.Models[id]; ok {
				return pricing, true
			}
			return CorpusModel{}, false
		}
	}
	// is_exact_only_lookup_with_fallback: an exact-only request name may not be
	// answered by a fuzzy match on a different model, or the tier it names would
	// be unreachable and the base model's rate billed for it.
	if !fuzzy || c.isExactOnlyLookup(model) {
		return CorpusModel{}, false
	}
	return c.fuzzyMatch(model, which)
}

// findExact looks a key up in one stage's table.
func (c Corpus) findExact(model string, which stage) (CorpusModel, bool) {
	pricing, ok := c.Models[model]
	if !ok || !which.holds(pricing) {
		return CorpusModel{}, false
	}
	return pricing, true
}

// allowsFuzzyLookup mirrors allows_fuzzy_lookup_with_fallbacks: a spelling that
// names an exact-only id - or whose pricing alias does - may only be answered
// exactly. ccusage also asks this of the alias it resolved the name to through
// CCUSAGE_MODEL_ALIASES; with that table empty the two names coincide.
func (c Corpus) allowsFuzzyLookup(model string) bool {
	if c.isExactOnlyLookup(model) {
		return false
	}
	if alias, ok := pricingAlias(model); ok && c.isExactOnlyLookup(alias) {
		return false
	}
	return true
}

// isExactOnlyLookup mirrors ExactOnlyKeys::contains_any_spelling through
// is_exact_only_lookup_with_fallback: the id as written, or any '.'/'@'/'-'
// spelling of it, is exact-only.
//
// This is a request-name gate. The exact-only flags of the fuzzy *candidates*
// are a separate question, answered per stage in fuzzyMatch.
func (c Corpus) isExactOnlyLookup(model string) bool {
	return c.ExactOnlyNames[normalizePricingKey(model)]
}

// exactOnlyIDSpelledBy mirrors ExactOnlyKeys::id_spelled_by: the exact-only id
// an alternate separator spelling names, when exactly one does. A spelling two
// ids share names neither.
func (c Corpus) exactOnlyIDSpelledBy(model string) (string, bool) {
	spelling := normalizePricingKey(model)
	if !c.ExactOnlyNames[spelling] {
		return "", false
	}
	id := ""
	for candidate, pricing := range c.Models {
		if !pricing.ExactOnly || normalizePricingKey(candidate) != spelling {
			continue
		}
		if id != "" {
			return "", false
		}
		id = candidate
	}
	return id, id != ""
}

// overrideExactOnlyIDSpelledBy is the catalogue layer's counterpart of
// exactOnlyIDSpelledBy: the stamped key a separator respelling names. The
// stamped rows sit in the primary table (that is where ccusage's apply_override
// inserts), so the models.dev index cannot answer for them and the scan has to
// run over CorpusModel.ExactOnlyOverride instead.
//
// Several stamped keys can share one spelling, and that is not an ambiguity:
// the catalogue id IS the normalized spelling, so they are spellings of one id
// and the alias mechanism gives every spelling of an id the same override. The
// answer is therefore the lexicographically smallest key, which is also
// ccusage's own tie-break for equal-length candidates (fuzzyMatch picks the
// smaller key on a length tie).
func (c Corpus) overrideExactOnlyIDSpelledBy(model string) (string, bool) {
	spelling := normalizePricingKey(model)
	id := ""
	for candidate, pricing := range c.Models {
		if !pricing.ExactOnlyOverride || normalizePricingKey(candidate) != spelling {
			continue
		}
		if id == "" || candidate < id {
			id = candidate
		}
	}
	return id, id != ""
}

// fuzzyMatch mirrors the scan find_entry_with_fallback runs once the exact
// lookups miss: every candidate key in the stage's table that shares a
// price-key boundary with the request, longest first.
//
// The winner is not simply the longest match. ccusage 20.1.3 (pricing/resolve.rs,
// the `fuzzy` helper) drops candidates whose last segment is longer than the
// request's when some candidate's last segment equals it: a bare "DeepSeek-R1"
// names the "deepinfra/deepseek-ai/DeepSeek-R1" row, not the longer
// "huihui-ai/DeepSeek-R1-Distill-Llama-70B-abliterated" key that merely
// contains the name.
func (c Corpus) fuzzyMatch(model string, which stage) (CorpusModel, bool) {
	normalized := normalizePricingKey(model)
	segment := lastSegment(normalized)
	best := ""
	var bestPricing CorpusModel
	bestNotLonger := ""
	var bestNotLongerPricing CorpusModel
	equalSegmentSeen := false
	for candidate, pricing := range c.Models {
		if !which.holds(pricing) {
			continue
		}
		// Each stage keeps its own exact-only ids out of the scan. The primary
		// table has none - only the models.dev load path fills that index - so
		// filtering on CorpusModel.ExactOnly there would make gpt-5.6-luna
		// unreachable and change its rate.
		//
		// Catalogue override rows marked exact-only are gated the same way: the
		// override channel has no exact-only flag (ccusage inserts every
		// override into the primary table, where every key is a fuzzy
		// candidate), so the builder hands the ids over beside the map.
		//
		// The gate is not a blanket refusal. Upstream v20.1.3 lets an exact-only
		// key answer a name it still names - one that adds only a price-neutral
		// suffix, such as a release date, a reasoning-effort level or a
		// "[1m]" block (keys.rs names_pricing_key, resolve.rs:942). Without
		// that escape a dated or effort-level spelling of a stamped id would
		// lose the price it had before the gate existed.
		exactOnly := (which == modelsDevStage && pricing.ExactOnly) || pricing.ExactOnlyOverride
		if exactOnly && !namesPricingKey(candidate, model, normalized) {
			continue
		}
		if !pricingKeyMatches(candidate, model, normalized) {
			continue
		}
		// ccusage takes max_by(|left, right| left.len().cmp(&right.len())
		// .then_with(|| right.cmp(left))). The length comparison dominates, so
		// the longest key wins; on a length tie the comparator reduces to
		// right.cmp(left), which inverts the order, so the lexicographically
		// smaller key is the maximum. Iterating a map makes both explicit here.
		if best == "" || betterRank(candidate, best) {
			best, bestPricing = candidate, pricing
		}
		rowSegment := lastSegment(candidate)
		if len(rowSegment) <= len(segment) {
			if bestNotLonger == "" || betterRank(candidate, bestNotLonger) {
				bestNotLonger, bestNotLongerPricing = candidate, pricing
			}
			if normalizePricingKey(rowSegment) == segment {
				equalSegmentSeen = true
			}
		}
	}
	if equalSegmentSeen && bestNotLonger != "" {
		return bestNotLongerPricing, true
	}
	if best == "" {
		return CorpusModel{}, false
	}
	return bestPricing, true
}

// betterRank is the rank ccusage compares by: the longer key, then the
// lexicographically smaller one.
func betterRank(candidate, best string) bool {
	return len(candidate) > len(best) || (len(candidate) == len(best) && candidate < best)
}

// lastSegment mirrors ccusage's last_segment: the part after the last '/'.
func lastSegment(key string) string {
	if index := strings.LastIndexByte(key, '/'); index >= 0 {
		return key[index+1:]
	}
	return key
}

// pricingKeyMatches mirrors pricing_key_matches (pricing.rs:2667): two model ids
// match when one contains the other at a price-key boundary, compared both as
// written and with '.'/'@' normalized to '-'.
func pricingKeyMatches(candidate, model, normalizedModel string) bool {
	if containsPricingKey(model, candidate) || containsPricingKey(candidate, model) {
		return true
	}
	normalizedCandidate := normalizePricingKey(candidate)
	return containsPricingKey(normalizedModel, normalizedCandidate) ||
		containsPricingKey(normalizedCandidate, normalizedModel)
}

// containsPricingKey mirrors contains_pricing_key (pricing.rs:2677): key occurs
// in value with a non-alphanumeric byte (or the start) before it, and with a
// suffix that does not continue the key's numeric version.
func containsPricingKey(value, key string) bool {
	for start := 0; start <= len(value); {
		offset := strings.Index(value[start:], key)
		if offset < 0 {
			return false
		}
		index := start + offset
		before := index == 0 || isPricingKeyBoundary(value[index-1])
		if before && suffixAllowsPricingKeyMatch(key, value[index+len(key):]) {
			return true
		}
		// match_indices walks non-overlapping matches; an empty pattern (no
		// corpus key is empty) advances one byte so the loop terminates.
		next := index + len(key)
		if next == index {
			next = index + 1
		}
		start = next
	}
	return false
}

// isPricingKeyBoundary mirrors is_pricing_key_boundary: punctuation separates
// model id parts, an alphanumeric byte does not.
func isPricingKeyBoundary(char byte) bool {
	return !isASCIIDigit(char) && (char < 'a' || char > 'z') && (char < 'A' || char > 'Z')
}

// suffixAllowsPricingKeyMatch mirrors suffix_allows_pricing_key_match
// (pricing.rs:2693): what follows the key has to start a new id part and must
// not silently turn the key into a different version.
func suffixAllowsPricingKeyMatch(key, suffix string) bool {
	if suffix == "" {
		return true
	}
	if !isPricingKeyBoundary(suffix[0]) {
		return false
	}
	return !suffixStartsNumericModelVersion(key, suffix)
}

// suffixStartsNumericModelVersion mirrors suffix_starts_with_numeric_model_version
// (pricing.rs:2703): a key ending in a digit followed by '.'/'-' and more digits
// names a different version, so the match is refused - unless that digit run is
// exactly modelDateSuffixDigits long and ends the value or a separator, which is
// a release date.
//
// The date allowance is deliberately narrower than it looks: it applies only to
// a trailing run of exactly eight digits that is followed by nothing or by a
// boundary. Anything else - a shorter or longer run, or eight digits glued to
// more id text - still counts as a version.
func suffixStartsNumericModelVersion(key, suffix string) bool {
	if key == "" || !isASCIIDigit(key[len(key)-1]) {
		return false
	}
	if suffix == "" || (suffix[0] != '-' && suffix[0] != '.') {
		return false
	}
	rest := suffix[1:]
	digits := 0
	for digits < len(rest) && isASCIIDigit(rest[digits]) {
		digits++
	}
	if digits == 0 {
		return false
	}
	if digits != modelDateSuffixDigits {
		// A four-digit year followed by -MM-DD is the same release date
		// written out, which upstream v20.1.3 reads (date_suffix_end accepts
		// both forms), so it names the dated model rather than a newer
		// version of it.
		if digits == 4 {
			if _, ok := dateSuffixEnd(rest[:digits], rest[digits:]); ok {
				return false
			}
		}
		return true
	}
	// Exactly eight digits: a date only when the run ends the value or a
	// separator starts right after it.
	if len(rest) == digits {
		return false
	}
	return !isPricingKeyBoundary(rest[digits])
}

// isASCIIDigit reports whether char is '0'-'9'.
func isASCIIDigit(char byte) bool {
	return char >= '0' && char <= '9'
}
