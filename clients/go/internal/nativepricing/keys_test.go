package nativepricing

import (
	"strings"
	"testing"
)

// Upstream v20.1.3 lets an exact-only key answer a name that key still names -
// one that adds only a price-neutral suffix - instead of refusing the fuzzy
// scan outright (pricing/keys.rs names_pricing_key, pricing/resolve.rs:942).
// The catalogue stamps the ids models.dev marks exact-only, so without this
// escape a dated or effort-level spelling of a stamped id would lose the price
// it had before the gate existed.
func TestFind_anExactOnlyKeyAnswersAPriceNeutralSuffix(t *testing.T) {
	corpus := stagedCorpus(map[string]CorpusModel{
		"glm-5.3-flash": {Input: 1e-6, Output: 2e-6, ExactOnlyOverride: true},
	}, nil)

	for _, spelling := range []string{
		"glm-5.3-flash-20260101",   // release date, YYYYMMDD
		"glm-5.3-flash-2026-04-23", // release date, YYYY-MM-DD
		"glm-5.3-flash-high",       // reasoning effort level
		"glm-5.3-flash-xhigh",
		"glm-5.3-flash-beta",     // OpenRouter's :beta-style variant word
		"glm-5.3-flash-thinking", // family word: glm bills thinking at the same rates
		"glm-5.3-flash[1m]",      // bracket block: OpenRouter's 1M-context suffix
		"glm-5.3-flash-v2:1",     // deployment revision
		"glm-5.3-flash-high-thinking-20260101",
	} {
		got, ok := corpus.Find(spelling)
		if !ok || got.Input != 1e-6 {
			t.Errorf("Find(%q) = %v (%v), want the exact-only key's 1e-6", spelling, got.Input, ok)
		}
	}

	// A suffix that is not price-neutral names another model, so the stamped
	// key stays out of the scan for it.
	for _, spelling := range []string{
		"glm-5.3-flash-uncensored",
		"glm-5.3-flash-coder",
		"glm-5.3-flash-pro",
	} {
		if got, ok := corpus.Find(spelling); ok {
			t.Errorf("Find(%q) = %v, want a miss: the stamped key does not name that model", spelling, got.Input)
		}
	}
}

// The models.dev snapshot's exact-only rows get the same escape: the gate is
// on the candidate row, whichever table it lives in.
func TestFind_modelsDevExactOnlyRowsGetTheSameEscape(t *testing.T) {
	corpus := stagedCorpus(nil, map[string]CorpusModel{
		"gpt-5.4-nano": {Input: 2.5e-6, ExactOnly: true},
	})

	if got, ok := corpus.Find("gpt-5.4-nano-high"); !ok || got.Input != 2.5e-6 {
		t.Fatalf("Find(gpt-5.4-nano-high) = %v (%v), want the models.dev exact-only row's 2.5e-6", got.Input, ok)
	}
	if got, ok := corpus.Find("gpt-5.4-nano-20260101"); !ok || got.Input != 2.5e-6 {
		t.Fatalf("Find(gpt-5.4-nano-20260101) = %v (%v), want the models.dev exact-only row's 2.5e-6", got.Input, ok)
	}
	if got, ok := corpus.Find("gpt-5.4-nano-uncensored"); ok {
		t.Errorf("Find(gpt-5.4-nano-uncensored) = %v, want a miss", got.Input)
	}
}

// A key that is not exact-only keeps answering every suffix its match rule
// allows - the escape only widens what an exact-only key may answer.
func TestFind_aPlainKeyStillFoldsANonNeutralSuffix(t *testing.T) {
	corpus := stagedCorpus(map[string]CorpusModel{
		"glm-5.3-flash": {Input: 1e-6, Output: 2e-6},
	}, nil)

	if got, ok := corpus.Find("glm-5.3-flash-uncensored"); !ok || got.Input != 1e-6 {
		t.Fatalf("Find(glm-5.3-flash-uncensored) = %v (%v), want the plain key's 1e-6", got.Input, ok)
	}
}

func TestIsPriceNeutralSuffix(t *testing.T) {
	thinking := []string{"thinking"}
	cases := []struct {
		suffix string
		family []string
		want   bool
	}{
		{"", nil, true},
		{"-20260101", nil, true},
		{"-2026-04-23", nil, true},
		{"-2026010", nil, false},
		{"-high", nil, true},
		{"-xhigh", nil, true},
		{"-extra-low", nil, true},
		{"-extra-high", nil, true},
		{"-latest", nil, true},
		{"-default", nil, true},
		{"-beta", nil, true},
		{"-high-20260101", nil, true},
		{".high", nil, true},
		{"@high", nil, true},
		{":high", nil, true},
		{"_high", nil, true},
		{"[1m]", nil, true},
		{"[1m]-high", nil, true},
		// Upstream skips any bracketed block, not just [1m]: the block is a
		// context marker the catalogue lists the id with.
		{"[anything]", nil, true},
		{"[1m", nil, false},
		{"-v2:1", nil, true},
		{"-v2:13", nil, true},
		{"-v2", nil, false},
		{"-v:1", nil, false},
		{"-thinking", thinking, true},
		{"-thinking", nil, false},
		{"-reasoning", []string{"non-reasoning", "reasoning"}, true},
		{"-non-reasoning", []string{"non-reasoning", "reasoning"}, true},
		{"-uncensored", thinking, false},
		{"-high-quality", nil, false},
		{"-highx", nil, false},
		{"-1", nil, false},
		{"-2026-04-2", nil, false},
		{"-2026-04", nil, false},
	}
	for _, c := range cases {
		if got := isPriceNeutralSuffix(c.suffix, c.family); got != c.want {
			t.Errorf("isPriceNeutralSuffix(%q, %v) = %v, want %v", c.suffix, c.family, got, c.want)
		}
	}
}

func TestNamesPricingKey(t *testing.T) {
	cases := []struct {
		candidate string
		model     string
		want      bool
	}{
		{"glm-5.3-flash", "glm-5.3-flash-high", true},
		// Matching stays case-sensitive: only '.'/'@' are folded.
		{"glm-5.3-flash", "GLM-5.3-flash-high", false},
		{"glm-5.3-flash", "glm-5.3-flash-uncensored", false},
		{"glm-5.3-flash", "glm-5.3-flash", true},
		{"glm-5.3-flash", "xglm-5.3-flash", false},
		{"glm-5.3-flash", "glm-5.3-flashy", false},
		{"claude-sonnet-4-5", "claude-sonnet-4-5-thinking", true},
		{"gpt-5.4", "gpt-5.4-20260101", true},
	}
	for _, c := range cases {
		got := namesPricingKey(c.candidate, c.model, normalizePricingKey(c.model))
		if got != c.want {
			t.Errorf("namesPricingKey(%q, %q) = %v, want %v", c.candidate, c.model, got, c.want)
		}
	}
}

// Upstream's own vectors for the rule (pricing/tests/fuzzy.rs): a request
// names a listed id when only a price-neutral suffix follows it, and the
// listed id never borrows a row for a word in front of it.
func TestNamesPricingKeyMatchesUpstreamVectors(t *testing.T) {
	cases := []struct {
		candidate string
		model     string
		want      bool
	}{
		// price_neutral_suffixes_keep_the_listed_rate
		{"o4-mini", "o4-mini-high", true},
		{"gpt-5.4", "gpt-5.4-xhigh", true},
		{"gpt-5.5", "gpt-5.5-2026-11-01", true},
		{"claude-opus-4-8", "claude-opus-4-8[1m]", true},
		{"claude-opus-4-8", "claude-opus-4-8-20261101-v1:0", true},
		{"claude-opus-4-7", "vertex_ai/claude-opus-4-7@default", true},
		{"grok-4.5", "grok-4.5-latest", true},
		{"gemini-3.5-flash", "gemini-3.5-flash-extra-low", true},
		{"gemini-3.5-flash", "gemini-3.5-flash-extra-high", true},
		{"gpt-5.4", "host/gpt-5.4-high", true},
		{"gpt-5.4", "host.gpt-5-4-high", true},
		// a_thinking_or_reasoning_run_bills_at_the_listed_rate
		{"claude-sonnet-5-5", "claude-sonnet-5-5-thinking", true},
		{"claude-sonnet-5-5", "claude-sonnet-5-5:thinking-high", true},
		{"gemini-4-argon", "gemini-4-argon-thinking", true},
		{"gemini-4-argon", "gemini-4-argon-thinking-low", true},
		{"deepseek-v4.1-flash", "deepseek-v4.1-flash-thinking", true},
		{"glm-5.3", "zai/glm-5.3:thinking", true},
		{"grok-4.7", "grok-4.7-reasoning", true},
		{"grok-4.7", "grok-4-7-non-reasoning", true},
		{"qwen4-max", "qwen4-max-thinking", true},
		{"qwen3.8-max", "alibaba/qwen3.8-max:thinking", true},
		{"qwen3.5-plus", "qwen3.5-plus-thinking", true},
		{"kimi-k3", "kimi-k3-thinking", true},
		{"kimi-k2.6", "moonshot/kimi-k2.6-thinking", true},
		{"mistral-large-4", "mistral/mistral-large-4-thinking", true},
		{"mistral-medium-3.5", "mistral-medium-3.5-thinking", true},
		// a_thinking_variant_without_a_documented_billing_rule_stays_unpriced
		{"qwen-plus", "qwen-plus-thinking", false},
		{"gemma-4-31b-it", "gemma-4-31b-it-thinking", false},
		{"mistral-large-4", "mistral-large-4-reasoning", false},
		{"mistral.devstral-2-123b", "mistral.devstral-2-123b-thinking", false},
		{"claude-sonnet-5-5", "claude-sonnet-5-5-reasoning", false},
		{"grok-4.7", "grok-4.7-thinking", false},
		// a_model_word_in_front_of_a_listed_id_names_another_model
		{"gpt-5.4", "chat-gpt-5.4", false},
		{"gpt-5.4", "my-gpt-5.4-high", false},
		// only_the_logged_id_may_add_a_price_neutral_suffix: the listed id may
		// not borrow its row for a request that drops the suffix.
		{"sample-1-20260101", "sample-1", false},
		{"sample-2[1m]", "sample-2", false},
		{"sample-3-high", "sample-3", false},
		{"sample-5", "host/sample-5-high", true},
		// A date glued to more id text is not a date.
		{"gpt-5.4", "gpt-5.4-20260101x", false},
	}
	for _, c := range cases {
		got := namesPricingKey(c.candidate, c.model, normalizePricingKey(c.model))
		if got != c.want {
			t.Errorf("namesPricingKey(%q, %q) = %v, want %v", c.candidate, c.model, got, c.want)
		}
	}
}

func TestFamilyWords(t *testing.T) {
	cases := []struct {
		key  string
		want []string
	}{
		{"claude-sonnet-4-5", []string{"thinking"}},
		{"openrouter/claude-sonnet-4-5", []string{"thinking"}},
		{"glm-5.3-flash", []string{"thinking"}},
		{"qwen3.5-plus", []string{"thinking"}},
		{"qwen3-5-plus", []string{"thinking"}},
		{"grok-4", []string{"non-reasoning", "reasoning"}},
		{"gpt-5.4-nano", nil},
	}
	for _, c := range cases {
		got := familyWords(c.key)
		if len(got) != len(c.want) {
			t.Errorf("familyWords(%q) = %v, want %v", c.key, got, c.want)
			continue
		}
		for index := range got {
			if got[index] != c.want[index] {
				t.Errorf("familyWords(%q) = %v, want %v", c.key, got, c.want)
				break
			}
		}
	}
}

// An empty candidate key names nothing and must not spin the scan.
func TestNamesPricingKeyWithAnEmptyCandidate(t *testing.T) {
	if namesPricingKey("", "glm-5.3-flash", "glm-5.3-flash") {
		t.Fatal("namesPricingKey with an empty candidate = true, want false")
	}
}

// Pins the whole family table to upstream's FAMILY_PRICE_NEUTRAL_SUFFIX_WORDS
// (pricing/data.rs:211): a dropped or edited entry silently changes which ids
// a thinking or reasoning suffix names, and the behavioural vectors above only
// visit a handful of the families.
func TestFamilyWordsTableMatchesUpstream(t *testing.T) {
	thinking := []string{"thinking"}
	want := []struct {
		family string
		words  []string
	}{
		{"claude-", thinking},
		{"gemini-", thinking},
		{"deepseek-", thinking},
		{"glm-", thinking},
		{"grok-", []string{"non-reasoning", "reasoning"}},
		{"kimi-", thinking},
		{"mistral-", thinking},
		{"qwen4-max", thinking},
		{"qwen3.8-max", thinking},
		{"qwen3.7-max", thinking},
		{"qwen3.6-max", thinking},
		{"qwen3-max", thinking},
		{"qwen3.7-plus", thinking},
		{"qwen3.6-plus", thinking},
		{"qwen3.5-plus", thinking},
		{"qwen3.8-flash", thinking},
		{"qwen3.7-flash", thinking},
		{"qwen3.6-flash", thinking},
		{"qwen3.5-flash", thinking},
		{"qwen-flash", thinking},
		{"qwen3-vl-plus", thinking},
		{"qwen3-vl-flash", thinking},
		{"qwen3.8-27b", thinking},
		{"qwen3.6-35b-a3b", thinking},
		{"qwen3.6-27b", thinking},
		{"qwen3.5-397b-a17b", thinking},
		{"qwen3.5-122b-a10b", thinking},
		{"qwen3.5-35b-a3b", thinking},
		{"qwen3.5-27b", thinking},
		{"qwen3-32b", thinking},
	}
	if len(familyPriceNeutralSuffixWords) != len(want) {
		t.Fatalf("familyPriceNeutralSuffixWords has %d entries, want %d", len(familyPriceNeutralSuffixWords), len(want))
	}
	for index, entry := range want {
		got := familyPriceNeutralSuffixWords[index]
		if got.family != entry.family || strings.Join(got.words, "\x00") != strings.Join(entry.words, "\x00") {
			t.Errorf("familyPriceNeutralSuffixWords[%d] = (%q, %v), want (%q, %v)",
				index, got.family, got.words, entry.family, entry.words)
			continue
		}
		// Behaviourally, a key whose last segment carries the family name takes
		// the family's word as a price-neutral suffix, and namesFamily's
		// separator fold makes the '.' family names match their dashed spelling.
		for _, key := range []string{entry.family + "demo", strings.ReplaceAll(entry.family, ".", "-") + "demo"} {
			for _, word := range entry.words {
				model := key + "-" + word
				if !namesPricingKey(key, model, normalizePricingKey(model)) {
					t.Errorf("namesPricingKey(%q, %q) = false, want true (family %q, word %q)", key, model, entry.family, word)
				}
			}
		}
	}
}
