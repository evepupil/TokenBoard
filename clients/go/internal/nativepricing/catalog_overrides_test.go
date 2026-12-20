package nativepricing

import (
	"testing"
)

// The catalogue override channel has no exact-only flag: ccusage's
// apply_override always inserts into the primary table, where every key is a
// fuzzy candidate. An override whose id is a router tier (`auto`) must still
// price `auto` exactly, and must not answer a longer name that merely contains
// it (`group/auto-dfmodel` was billed at morph's `auto` rate this way).
func TestCatalogueExactOnlyOverrideAnswersExactLookupsOnly(t *testing.T) {
	base, err := LoadEmbeddedCorpus()
	if err != nil {
		t.Fatalf("LoadEmbeddedCorpus: %v", err)
	}
	overrides := map[string]any{
		"auto": map[string]any{
			"inputCostPerToken":  8.5e-7,
			"outputCostPerToken": 1.55e-6,
		},
	}

	// Without the exact-only verdict the override is fuzzy-reachable — the
	// behaviour this flag exists to switch off for catalogue rows.
	plain, err := base.WithOverrides(overrides)
	if err != nil {
		t.Fatalf("WithOverrides: %v", err)
	}
	if _, ok := plain.Find("group/auto-dfmodel"); !ok {
		t.Fatalf("plain override did not answer group/auto-dfmodel; the test premise no longer holds")
	}

	gated, err := base.WithCatalogueOverrides(overrides, map[string]bool{"auto": true})
	if err != nil {
		t.Fatalf("WithCatalogueOverrides: %v", err)
	}
	if pricing, ok := gated.Find("group/auto-dfmodel"); ok {
		t.Fatalf("exact-only catalogue key answered group/auto-dfmodel at %+v", pricing)
	}
	pricing, ok := gated.Find("auto")
	if !ok {
		t.Fatalf("Find(auto) missed after the exact-only gate")
	}
	if pricing.Input != 8.5e-7 || pricing.Output != 1.55e-6 {
		t.Fatalf("Find(auto) = %+v, want the override rates", pricing)
	}
}

// A key the primary snapshot already prices is never filtered as a fuzzy
// candidate — ccusage's primary table has no exact-only index, and Corpus holds
// that invariant so gpt-5.6-luna stays reachable. The catalogue classifies
// gpt-5.2-codex and gpt-5-codex exact-only (both appear in its models.dev
// rows), but they are LiteLLM keys too, so overriding them must keep their
// dated spellings fuzzy-reachable and keep the longest-match rule billing
// gpt-5-codex rather than the shorter gpt-5.
func TestCatalogueExactOnlySkipsPrimaryCarriedKeys(t *testing.T) {
	base, err := LoadEmbeddedCorpus()
	if err != nil {
		t.Fatalf("LoadEmbeddedCorpus: %v", err)
	}
	for _, key := range []string{"gpt-5.2-codex", "gpt-5-codex"} {
		pricing, ok := base.Models[key]
		if !ok || pricing.Source == SourceModelsDev {
			t.Fatalf("test premise broken: %s is not a primary-table key (%+v, %v)", key, pricing, ok)
		}
	}

	overrides := map[string]any{
		"gpt-5.2-codex": map[string]any{
			"inputCostPerToken":       1.75e-6,
			"outputCostPerToken":      1.4e-5,
			"cacheReadInputTokenCost": 9.99e-7,
		},
		"gpt-5-codex": map[string]any{
			"inputCostPerToken":       1.26e-6,
			"outputCostPerToken":      1.01e-5,
			"cacheReadInputTokenCost": 8.88e-7,
		},
	}
	gated, err := base.WithCatalogueOverrides(overrides, map[string]bool{
		"gpt-5.2-codex": true,
		"gpt-5-codex":   true,
	})
	if err != nil {
		t.Fatalf("WithCatalogueOverrides: %v", err)
	}

	// gpt-5.2 is a shorter key that also matches this spelling, and at HEAD it is
	// priced identically, so only the cache-read marker says which key answered.
	pricing, ok := gated.Find("gpt-5.2-codex-20260101")
	if !ok {
		t.Fatalf("Find(gpt-5.2-codex-20260101) missed; a primary key lost to the catalogue exact-only stamp")
	}
	if pricing.Input != 1.75e-6 || pricing.Output != 1.4e-5 || pricing.CacheRead != 9.99e-7 {
		t.Fatalf("Find(gpt-5.2-codex-20260101) = %+v, want the gpt-5.2-codex override rates", pricing)
	}

	// gpt-5 is also a primary key that matches this spelling, but it is shorter,
	// so the longest-match rule must bill gpt-5-codex.
	pricing, ok = gated.Find("gpt-5-codex-20251201")
	if !ok {
		t.Fatalf("Find(gpt-5-codex-20251201) missed; a primary key lost to the catalogue exact-only stamp")
	}
	if pricing.Input != 1.26e-6 || pricing.Output != 1.01e-5 || pricing.CacheRead != 8.88e-7 {
		t.Fatalf("Find(gpt-5-codex-20251201) = %+v, want the gpt-5-codex rates, not a shorter key's", pricing)
	}

	// A dated spelling is admitted by the price-neutral-suffix escape even when
	// the key is stamped, so the probes above cannot tell whether the carve-out
	// kept the stamp off. A non-neutral suffix can: without the carve-out the
	// stamped key is gated out and the shorter gpt-5.2 row answers instead.
	pricing, ok = gated.Find("gpt-5.2-codex-preview")
	if !ok {
		t.Fatalf("Find(gpt-5.2-codex-preview) missed; the stamp reached a primary-carried key")
	}
	if pricing.Input != 1.75e-6 || pricing.Output != 1.4e-5 || pricing.CacheRead != 9.99e-7 {
		t.Fatalf("Find(gpt-5.2-codex-preview) = %+v, want the gpt-5.2-codex override rates, not a shorter key's", pricing)
	}
}

// An exact-only entry is still reachable under another separator spelling: the
// embedded models.dev snapshot answers `gpt-5.codex` from its `gpt-5-codex`
// row through the exact-only spelling step, and a stamped catalogue key has to
// do the same or the gate silently unprices names that HEAD priced through the
// fuzzy scan (51 catalogue ids on the 2026-12-19 catalogue are published only
// with a '.' or '@' the session may not repeat).
func TestCatalogueExactOverrideAnswersSeparatorSpellings(t *testing.T) {
	base, err := LoadEmbeddedCorpus()
	if err != nil {
		t.Fatalf("LoadEmbeddedCorpus: %v", err)
	}
	overrides := map[string]any{
		"probe.flash-1": map[string]any{
			"inputCostPerToken":  2.5e-7,
			"outputCostPerToken": 1e-6,
		},
	}
	plain, err := base.WithOverrides(overrides)
	if err != nil {
		t.Fatalf("WithOverrides: %v", err)
	}
	if _, ok := plain.Find("probe-flash-1"); !ok {
		t.Fatal("test premise broken: the un-gated override does not answer the respelled name")
	}

	gated, err := base.WithCatalogueOverrides(overrides, map[string]bool{"probe.flash-1": true})
	if err != nil {
		t.Fatalf("WithCatalogueOverrides: %v", err)
	}
	pricing, ok := gated.Find("probe-flash-1")
	if !ok {
		t.Fatal("Find(probe-flash-1) missed; the exact-only gate unpriced a separator spelling of its own id")
	}
	if pricing.Input != 2.5e-7 || pricing.Output != 1e-6 {
		t.Fatalf("Find(probe-flash-1) = %+v, want the override rates", pricing)
	}
}

// A stamped row also answers a separator spelling when its normalized id is a
// models.dev exact-only name. The request is an exact-only lookup (the fuzzy
// scan is off) and its spelling is not a key in the corpus, so only the
// primary-stage spelling step answers it - from the stamped row, not from the
// models.dev row that shares its normalized id.
func TestCatalogueExactOverrideAnswersSpellingOfAnExactOnlyLookup(t *testing.T) {
	base := stagedCorpus(nil, map[string]CorpusModel{
		"probe-flash-3": {Input: 1e-6, Output: 2e-6, ExactOnly: true},
	})
	overrides := map[string]any{
		"probe.flash-3": map[string]any{
			"inputCostPerToken":  2.5e-7,
			"outputCostPerToken": 1e-6,
		},
	}
	gated, err := base.WithCatalogueOverrides(overrides, map[string]bool{"probe.flash-3": true})
	if err != nil {
		t.Fatalf("WithCatalogueOverrides: %v", err)
	}
	if gated.allowsFuzzyLookup("probe@flash-3") {
		t.Fatal("test premise broken: probe@flash-3 is not an exact-only lookup")
	}
	pricing, ok := gated.Find("probe@flash-3")
	if !ok {
		t.Fatal("Find(probe@flash-3) missed; the stamped row lost its respelling step")
	}
	if pricing.Input != 2.5e-7 || pricing.Output != 1e-6 {
		t.Fatalf("Find(probe@flash-3) = %+v, want the stamped override rates, not the models.dev row's", pricing)
	}
}

// Two spellings of one catalogue id are the same id, so the stamp on them
// cannot make a third spelling of that id ambiguous: both keys carry the same
// price (the alias mechanism copies one override to every published spelling),
// and ccusage's own tie-break for equal-length keys is the lexicographically
// smaller one. Treating them as ambiguous would drop the name's price.
func TestCatalogueExactOverrideAnswersAmbiguousAliasSpellings(t *testing.T) {
	base, err := LoadEmbeddedCorpus()
	if err != nil {
		t.Fatalf("LoadEmbeddedCorpus: %v", err)
	}
	overrides := map[string]any{
		"probe.flash-2": map[string]any{
			"inputCostPerToken":  2.5e-7,
			"outputCostPerToken": 1e-6,
		},
		"probe-flash-2": map[string]any{
			"inputCostPerToken":  2.5e-7,
			"outputCostPerToken": 1e-6,
		},
	}
	gated, err := base.WithCatalogueOverrides(overrides, map[string]bool{
		"probe.flash-2": true,
		"probe-flash-2": true,
	})
	if err != nil {
		t.Fatalf("WithCatalogueOverrides: %v", err)
	}
	pricing, ok := gated.Find("probe@flash-2")
	if !ok {
		t.Fatal("Find(probe@flash-2) missed; two spellings of one id were treated as ambiguous")
	}
	if pricing.Input != 2.5e-7 || pricing.Output != 1e-6 {
		t.Fatalf("Find(probe@flash-2) = %+v, want the override rates", pricing)
	}
}

// The gate must not spill onto the bundled static layer: the same key applied
// through WithOverrides keeps ccusage v20.0.33's primary-table behaviour.
func TestWithOverridesKeepsTheStaticLayerUnchanged(t *testing.T) {
	base, err := LoadEmbeddedCorpus()
	if err != nil {
		t.Fatalf("LoadEmbeddedCorpus: %v", err)
	}
	overrides := map[string]any{
		"deepseek-flash": map[string]any{
			"inputCostPerToken":  1.5e-7,
			"outputCostPerToken": 6e-7,
		},
	}
	plain, err := base.WithOverrides(overrides)
	if err != nil {
		t.Fatalf("WithOverrides: %v", err)
	}
	pricing, ok := plain.Find("deepseek-flash-20260101")
	if !ok {
		t.Fatalf("Find(deepseek-flash-20260101) missed; the static layer lost its fuzzy reachability")
	}
	if pricing.Input != 1.5e-7 {
		t.Fatalf("Find(deepseek-flash-20260101) = %+v, want the override rates", pricing)
	}
}
