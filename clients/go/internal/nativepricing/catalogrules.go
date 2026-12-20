package nativepricing

// The models.dev catalogue rules: generation-time verdicts about who authored
// a model and which provider catalogs are official platforms. ccusage ships
// the same artifact with its embedded snapshots
// (rust/crates/ccusage-pricing-snapshots/src/models-dev-catalog-rules.json)
// and ranks the live models.dev rows with it
// (nix/tools/models-dev-gen/compact.ts, MODELS_DEV_PROVIDER_TRUST). The
// catalogue override builder ranks the server-published rows with the same
// rules, so both sides pick the same provider row for one model id.
//
// The lists are read from the artifact embedded for the corpus rather than
// copied: a second copy of 552 authored ids would drift from the snapshot the
// corpus was generated with.

import "strings"

// Provider trust tiers, mirroring MODELS_DEV_PROVIDER_TRUST.
const (
	trustOwner    = 3
	trustPlatform = 2
	trustReseller = 1
)

// CatalogRules is models-dev-catalog-rules.json as lookup sets, keyed by the
// normalized name (a provider lowercased and trimmed, a model id with its
// '.'/'@' separators folded). The sets are exported so a test can compare the
// artifact the pricing golden was minted with against the one embedded in the
// binary; nothing outside this package reads them directly.
type CatalogRules struct {
	Owners           map[string]bool
	Platforms        map[string]bool
	AuthoredModelIDs map[string]bool
}

// LoadEmbeddedCatalogRules parses the rules artifact embedded with the corpus.
func LoadEmbeddedCatalogRules() (CatalogRules, error) {
	rules, err := readCatalogRules(embeddedCorpus)
	if err != nil {
		return CatalogRules{}, err
	}
	return newCatalogRules(rules), nil
}

// NewCatalogRules builds a rules value from the raw artifact lists. Tests use
// it to hold the policy independent of the shipped lists.
func NewCatalogRules(owners, platforms, authoredModelIDs []string) CatalogRules {
	return newCatalogRules(catalogRules{
		Owners:           owners,
		Platforms:        platforms,
		AuthoredModelIDs: authoredModelIDs,
	})
}

func newCatalogRules(rules catalogRules) CatalogRules {
	owners := make(map[string]bool, len(rules.Owners))
	for _, provider := range rules.Owners {
		owners[strings.ToLower(strings.TrimSpace(provider))] = true
	}
	platforms := make(map[string]bool, len(rules.Platforms))
	for _, provider := range rules.Platforms {
		platforms[strings.ToLower(strings.TrimSpace(provider))] = true
	}
	authored := make(map[string]bool, len(rules.AuthoredModelIDs))
	for _, modelID := range rules.AuthoredModelIDs {
		authored[strings.ToLower(normalizePricingKey(modelID))] = true
	}
	return CatalogRules{Owners: owners, Platforms: platforms, AuthoredModelIDs: authored}
}

// ProviderTrust mirrors modelsDevProviderTrust: a provider that authors
// models in the models.dev lab catalog outranks the platform providers, and
// everything else is a reseller.
func (r CatalogRules) ProviderTrust(provider string) int {
	key := strings.ToLower(strings.TrimSpace(provider))
	switch {
	case r.Owners[key]:
		return trustOwner
	case r.Platforms[key]:
		return trustPlatform
	default:
		return trustReseller
	}
}

// CatalogModelID mirrors normalizeModelId: case and the '.'/'@' separators
// spell the same catalogue id, '/' stays meaningful.
func CatalogModelID(modelID string) string {
	return strings.ToLower(normalizePricingKey(modelID))
}

// IsExactOnlyModelID mirrors the exact-only verdict models.dev generation
// stamps on its embedded entries (gen.ts): a tier variant of an authored
// model, or an id without any version digit, is only priced when a session
// names it exactly. Such an id must never answer another name through the
// fuzzy scan, or a router tier or fine-tune variant would bill its price to
// whatever string happens to contain it.
func (r CatalogRules) IsExactOnlyModelID(modelID string) bool {
	modelID = strings.TrimSpace(modelID)
	if !strings.ContainsAny(modelID, "0123456789") {
		return true
	}
	return r.isTierVariantOfAuthoredModel(modelID)
}

// isTierVariantOfAuthoredModel mirrors isTierVariantOfAuthoredModel: a bare
// id that starts with an authored model id and a '-' names one of that
// model's separately priced tiers.
func (r CatalogRules) isTierVariantOfAuthoredModel(modelID string) bool {
	if strings.Contains(modelID, "/") {
		return false
	}
	normalized := CatalogModelID(modelID)
	for authored := range r.AuthoredModelIDs {
		if strings.HasPrefix(normalized, authored+"-") {
			return true
		}
	}
	return false
}
