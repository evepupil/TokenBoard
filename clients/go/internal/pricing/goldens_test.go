package pricing

// Cross-language parity for the dynamic ccusage pricing overrides.
//
// goldens/ccusage-overrides.json is produced by
// scripts/clients-go-gen-pricing-goldens.mts, which runs the standalone builder
// copy in scripts/lib/ccusage-pricing-overrides.mts (decoupled from the retiring
// TypeScript collector, issue #59), and must never be edited by hand. It
// carries the raw catalogue response, the fallback (static) layer, the
// models.dev catalog rules the builder ranked the rows with, the overrides that
// builder yields for them, and the ids it marked exact-only. This test fails the
// moment the Go port and the golden disagree on parsing, the canonical row an
// id is priced from, the case-variant aliases, the above-200k strip, or the
// exact-only classification.

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

//go:embed goldens/ccusage-overrides.json
var ccusageOverridesGolden []byte

func TestCcusagePricingOverridesMatchTheTypeScriptGolden(t *testing.T) {
	var golden struct {
		Catalogue json.RawMessage `json:"catalogue"`
		Fallback  map[string]any  `json:"fallback"`
		Rules     struct {
			Owners           []string `json:"owners"`
			Platforms        []string `json:"platforms"`
			AuthoredModelIDs []string `json:"authoredModelIds"`
		} `json:"rules"`
		Overrides map[string]any `json:"overrides"`
		ExactOnly []string       `json:"exactOnly"`
	}
	decoder := json.NewDecoder(bytes.NewReader(ccusageOverridesGolden))
	decoder.UseNumber()
	if err := decoder.Decode(&golden); err != nil {
		t.Fatalf("parse goldens/ccusage-overrides.json: %v", err)
	}

	// The builder ranks rows with the artifact embedded in the binary, while the
	// golden names the lists it was minted with. If those drift, every
	// "overrides match" assertion below compares the Go port against a fixture
	// built from different data, so check the input first.
	rules, err := nativepricing.LoadEmbeddedCatalogRules()
	if err != nil {
		t.Fatalf("load embedded catalog rules: %v", err)
	}
	for name, want := range map[string]map[string]bool{
		"owners":           rules.Owners,
		"platforms":        rules.Platforms,
		"authoredModelIds": rules.AuthoredModelIDs,
	} {
		got := goldenRulesSet(map[string][]string{
			"owners":           golden.Rules.Owners,
			"platforms":        golden.Rules.Platforms,
			"authoredModelIds": golden.Rules.AuthoredModelIDs,
		}[name], name == "authoredModelIds")
		if !reflect.DeepEqual(want, got) {
			t.Errorf("embedded %s set differs from the golden's: %d vs %d entries", name, len(want), len(got))
			for key := range want {
				if !got[key] {
					t.Errorf("embedded %s is missing %q", name, key)
				}
			}
			for key := range got {
				if !want[key] {
					t.Errorf("golden %s is missing %q", name, key)
				}
			}
		}
	}

	parsed, err := ValidateResponse(golden.Catalogue)
	if err != nil {
		t.Fatalf("validate the golden catalogue: %v", err)
	}
	built, err := CreateCcusagePricingOverrides(parsed.Models)
	if err != nil {
		t.Fatalf("build the catalogue overrides: %v", err)
	}
	overrides := built.Overrides
	merged := mergePricingOverrides(
		readPricingOverrides(golden.Fallback),
		overrides,
		map[string]any{},
		nonRepresentableContextPricingModelIDs(parsed.Models, overrides, rules),
	)

	got, ok := normalizeJSONNumbers(merged).(map[string]any)
	if !ok {
		t.Fatalf("merged overrides is %T, want an object", merged)
	}
	want, ok := normalizeJSONNumbers(golden.Overrides).(map[string]any)
	if !ok {
		t.Fatalf("golden overrides is %T, want an object", golden.Overrides)
	}

	keys := make([]string, 0, len(got)+len(want))
	for key := range got {
		keys = append(keys, key)
	}
	for key := range want {
		if _, seen := got[key]; !seen {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	for _, key := range keys {
		if !reflect.DeepEqual(got[key], want[key]) {
			t.Errorf("pricingOverrides[%q] = %v, want %v", key, got[key], want[key])
		}
	}

	wantExactOnly := make(map[string]bool, len(golden.ExactOnly))
	for _, modelID := range golden.ExactOnly {
		wantExactOnly[modelID] = true
	}
	gotExactOnly := built.ExactOnlyModelIDs
	if gotExactOnly == nil {
		gotExactOnly = map[string]bool{}
	}
	if !reflect.DeepEqual(gotExactOnly, wantExactOnly) {
		t.Errorf("exactOnlyModelIds = %v, want %v", sortedKeys(gotExactOnly), sortedKeys(wantExactOnly))
	}
}

// goldenRulesSet normalizes a golden list the way the Go loader keys its sets,
// so a list that differs only in case or separator spelling still compares
// equal to the embedded artifact.
func goldenRulesSet(values []string, modelIDs bool) map[string]bool {
	set := make(map[string]bool, len(values))
	for _, value := range values {
		if modelIDs {
			set[nativepricing.CatalogModelID(value)] = true
			continue
		}
		set[strings.ToLower(strings.TrimSpace(value))] = true
	}
	return set
}

func sortedKeys(set map[string]bool) []string {
	keys := make([]string, 0, len(set))
	for key := range set {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// normalizeJSONNumbers rewrites every json.Number as a float64 so a value that
// travelled through the fallback layer (still json.Number) compares equal to
// the same value computed from the catalogue.
func normalizeJSONNumbers(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		result := make(map[string]any, len(typed))
		for key, entry := range typed {
			result[key] = normalizeJSONNumbers(entry)
		}
		return result
	case []any:
		result := make([]any, len(typed))
		for index, entry := range typed {
			result[index] = normalizeJSONNumbers(entry)
		}
		return result
	case json.Number:
		number, err := typed.Float64()
		if err != nil {
			return typed
		}
		return number
	default:
		return value
	}
}
