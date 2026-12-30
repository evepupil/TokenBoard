package pricing

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
)

// Port of prepareDynamicCcusageConfig: the ccusage config ccusage is pointed at
// on every invocation. It merges the bundled baseline, the catalogue-derived
// overrides and an explicit user config, with that precedence.

// PrepareInput configures one dynamic config generation.
type PrepareInput struct {
	Endpoint       string
	StateDir       string
	HookMode       bool
	ExplicitConfig string
	Now            time.Time
	Fetcher        func(request *http.Request) (*http.Response, error)
	Stderr         func(line string)
}

// PreparedConfig is the result the provider consumes.
type PreparedConfig struct {
	ConfigPath string
	Catalogue  Catalogue
	// Overrides is the bundled static layer, or the catalogue-derived one when
	// the dynamic catalogue loaded. It is NOT what an in-process pricer must
	// bill from: it omits the user's explicit config and the on-disk merge. No
	// production code reads it today (the Codex rules take ContextPricingModels
	// and ExplicitOverrideModelIDs instead); it is kept for the native Codex
	// work in S3.
	Overrides       map[string]any
	CoveredModelIDs map[string]bool
	// ExplicitOverrideModelIDs names the models the user's own config prices.
	// The Codex context-pricing rules take these models out of the dynamic
	// rule set: an explicit config is a deliberate override and must keep
	// deciding the cost, exactly as it already wins in the merged ccusage
	// config. The TS side derives the same set with
	// `new Set(Object.keys(explicitPricingOverrides))`.
	ExplicitOverrideModelIDs map[string]bool
	// MergedPricingOverrides is exactly the defaults.pricingOverrides block the
	// merged ccusage config carries - bundled, dynamic catalogue and the user's
	// explicit config, with the non-representable entries already dropped. A
	// consumer that prices in process (the native providers) must use this, not
	// Overrides: Overrides is only the bundled/dynamic layer, and the explicit
	// config's rates reach ccusage solely through the merged file. Reading
	// Overrides there would silently bill a user who set
	// TOKENBOARD_CCUSAGE_CONFIG differently from the ccusage path.
	//
	// It is the root defaults layer only. Scoped sections
	// (commands.<...>, <agent>.defaults) reach ccusage through the merged file
	// too, so an in-process pricer must resolve them with ResolveScope rather
	// than reading this field directly.
	MergedPricingOverrides map[string]any
	// ContextPricingModels is the catalogue the Codex context-pricing rules may
	// widen the static table with, and it is nil when the dynamic config could not
	// be written.
	//
	// ccusage is then pointed at the bundled or explicit config, which carries no
	// catalogue prices, so letting the rules keep pricing from the catalogue would
	// make the two halves of one run disagree: ccusage would bill from the static
	// file while the context rules re-priced from the catalogue. The TS side
	// rebuilds its rules with an empty model list on the same branch, and the two
	// clients are diffed against each other on real data, so this has to match.
	ContextPricingModels []Model
	// ccusageConfig is the config file ccusage is actually pointed at, as
	// parsed, or nil when it reads none. ResolveScope derives a report's
	// effective options from it, so an in-process pricer sees exactly the
	// layers a ccusage invocation would apply.
	ccusageConfig map[string]any
	// CatalogueExactOnlyModelIDs names the catalogue-derived override keys
	// that answer exact lookups only (see CatalogueOverrides). It is empty
	// whenever the catalogue layer is not what the run prices from: the static
	// fallback loads no catalogue, and the config-write failure path points
	// ccusage at the explicit file, whose keys the set must not gate. The
	// bundled static layer keeps ccusage's own primary-table behaviour either
	// way - it is never marked exact-only.
	//
	// The set names keys of the merged override block, so a consumer that
	// pairs it with MergedPricingOverrides finds every id there. It marks ids
	// by name, so a key the user's own explicit config happens to spell is
	// gated as well - the same verdict upstream's override resolution reaches.
	CatalogueExactOnlyModelIDs map[string]bool
}

// Prepare ports prepareDynamicCcusageConfig. The returned path is always a
// real file ccusage can read; an empty path never escapes.
//
// One `--source all` run prepares the same config from every provider (claude,
// codex, DSH and the twelve ccusage tools), and each prepare read the multi-MB
// catalogue cache, re-normalized ~9,909 rows and re-merged every layer. The
// MEMO therefore covers only the side-effect-free half — LoadCatalogue's
// result and computePreparedCore (preparedCore is exactly that, by its own
// contract): identical calls inside one process reuse it without touching the
// cache file or the network. The file materialization and the view assembly run
// PER CALL on top of the memoized core, which is what keeps both failure modes
// survivable (review round 2, P2-1):
//
//   - a config write that fails (busy file, Windows rename EPERM) returns a
//     SUCCESS-shaped fallback view; the next prepare in the same run retries
//     the write and can self-heal, because nothing about the write outcome is
//     memoized.
//   - a state directory that is permanently unwritable costs ONE catalogue
//     fetch and ONE build per run, not one per provider: the expensive pure
//     half still hits, and only the cheap MkdirAll+write is retried each
//     prepare. Keeping the whole PreparedConfig out of the memo on failure
//     (the round-1 fix) would re-fetch the whole catalogue per source on such
//     machines — fifteen full pages, against the endpoint's IP rate limit.
func Prepare(input PrepareInput) (PreparedConfig, error) {
	key := newPrepareMemoKey(input)
	core, hit := lookupPrepareMemo(key)
	if !hit {
		var err error
		core, err = computePrepared(input)
		if err != nil {
			return PreparedConfig{}, err
		}
		storePrepareMemo(key, core)
		// A prepare that refreshed rewrote the cache file, moving its
		// mtime/size past the key the next call will compute. Record the same
		// core under the post-write key too — reading the file it just wrote
		// yields this very core, and when the file did not move the two keys
		// are identical.
		if post := newPrepareMemoKey(input); post != key {
			storePrepareMemo(post, core)
		}
	}
	return assemblePrepared(input, core)
}

func lookupPrepareMemo(key prepareMemoKey) (preparedCore, bool) {
	prepareMemoMu.Lock()
	defer prepareMemoMu.Unlock()
	core, ok := prepareMemo[key]
	return core, ok
}

// prepareMemoKey names everything computePrepared reads: the resolved endpoint
// origin, the resolved state directory (the cache file and the written configs
// live in it), the explicit config path, the offline flag, the caller's clock
// value, the injected-fetcher shape, and the cache file's mtime/size. Known
// boundaries, accepted deliberately (the CLI round is short-lived and the
// memo's whole point is to reuse work within it):
//   - the refresh marker (model-pricing-refresh.json) is not part of the key.
//     A catalogue load that errored is never stored (computePrepared surfaces
//     it as an error), and a success clears the marker inside the very call
//     that produced the memoized core.
//   - an explicit config whose CONTENTS change under an unchanged path is not
//     detected until the next process; a run never rewrites its own config
//     mid-flight, and the disk cache's 24h freshness window already tolerates
//     far longer staleness.
//   - the key costs one os.Stat per Prepare — negligible next to the build it
//     replaces, and it covers only CacheFileName by design.
//
// The fetcher itself cannot be a map key, so only its presence is: a caller
// injecting a different fetcher under an otherwise identical key gets the
// first caller's result inside one process.
type prepareMemoKey struct {
	endpointOrigin string
	stateDir       string
	explicitConfig string
	hookMode       bool
	hasFetcher     bool
	nowSet         bool
	nowNanos       int64
	cacheModTime   time.Time
	cacheSize      int64
}

const prepareMemoLimit = 16

var (
	prepareMemoMu sync.Mutex
	prepareMemo   = make(map[prepareMemoKey]preparedCore, prepareMemoLimit)
)

// resolvedPrepareStateDir is the state directory Prepare reads and writes:
// the trimmed input, else the pricing default. Both the memo key and the
// materialization resolve it through this one function so the key can never
// name a different directory than the one the files land in.
func resolvedPrepareStateDir(input PrepareInput) string {
	stateDir := strings.TrimSpace(input.StateDir)
	if stateDir == "" {
		stateDir = defaultStateDir()
	}
	return stateDir
}

func newPrepareMemoKey(input PrepareInput) prepareMemoKey {
	stateDir := resolvedPrepareStateDir(input)
	key := prepareMemoKey{
		endpointOrigin: EndpointOriginFromEndpoint(input.Endpoint),
		stateDir:       stateDir,
		explicitConfig: strings.TrimSpace(input.ExplicitConfig),
		hookMode:       input.HookMode,
		hasFetcher:     input.Fetcher != nil,
	}
	if !input.Now.IsZero() {
		key.nowSet = true
		key.nowNanos = input.Now.UnixNano()
	}
	if info, err := os.Stat(filepath.Join(stateDir, CacheFileName)); err == nil {
		key.cacheModTime = info.ModTime()
		key.cacheSize = info.Size()
	}
	return key
}

func storePrepareMemo(key prepareMemoKey, core preparedCore) {
	prepareMemoMu.Lock()
	defer prepareMemoMu.Unlock()
	if len(prepareMemo) >= prepareMemoLimit {
		// The CLI round keys this small; hitting the cap means a long-lived
		// process with varying inputs. Drop the memo rather than track an LRU.
		clear(prepareMemo)
	}
	prepareMemo[key] = core
}

// computePrepared is the side-effect-free half of the prepare (modulo the
// catalogue cache write that records what was fetched): LoadCatalogue +
// computePreparedCore. Prepare memoizes exactly this value.
func computePrepared(input PrepareInput) (preparedCore, error) {
	stderr := input.Stderr
	if stderr == nil {
		stderr = func(string) {}
	}
	catalogue, err := LoadCatalogue(LoadInput{
		Endpoint: input.Endpoint,
		StateDir: input.StateDir,
		HookMode: input.HookMode,
		Now:      input.Now,
		Fetcher:  input.Fetcher,
		Stderr:   stderr,
	})
	if err != nil {
		return preparedCore{}, err
	}
	return computePreparedCore(catalogue, input.ExplicitConfig)
}

// assemblePrepared materializes the config files and builds the provider-facing
// view from a (possibly memoized) core. Everything here is side-effectful or
// cheap, so it runs on EVERY Prepare call: a transient write failure retries on
// the next source and can self-heal within the round, and a permanently
// unwritable state directory costs one fetch and one build for the round
// instead of one per provider.
func assemblePrepared(input PrepareInput, core preparedCore) (PreparedConfig, error) {
	stderr := input.Stderr
	if stderr == nil {
		stderr = func(string) {}
	}
	stateDir := resolvedPrepareStateDir(input)
	// Static fallback already is the bundled file. Materialize the embedded
	// copy once so ccusage gets a real path without a second generated config.
	if core.catalogue.Source == "static" && core.explicitConfig == nil {
		bundledPath := filepath.Join(stateDir, "ccusage.bundled.json")
		if err := materializeBundledConfig(bundledPath); err != nil {
			// A read-only state directory must not break collection: point
			// ccusage at the explicit config when one exists, otherwise keep
			// going without a config file (ccusage falls back to its built-in
			// pricing, and the unpriced-model diagnostics still fire).
			fallback := strings.TrimSpace(input.ExplicitConfig)
			stderr(fmt.Sprintf(
				"TokenBoard model pricing: bundled ccusage config write failed (%s); using %s",
				err.Error(), describeFallback(fallback)))
			return PreparedConfig{
				ConfigPath: fallback,
				Catalogue:  core.catalogue,
				Overrides:  core.overrides,
				// The merged file was never written, so ccusage reads either the
				// explicit file (nil here - this branch requires
				// explicitConfig == nil) or no config at all. Either way it
				// loads none of the bundled layer, so neither may the native
				// path.
				MergedPricingOverrides:   core.explicitOverrides,
				CoveredModelIDs:          core.covered,
				ExplicitOverrideModelIDs: explicitOverrideModelIDs(core.explicitOverrides),
				ContextPricingModels:     nil,
				// Nothing was written and there is no explicit file here, so
				// ccusage reads no config at all.
				ccusageConfig: nil,
			}, nil
		}
		return PreparedConfig{
			ConfigPath: bundledPath,
			Catalogue:  core.catalogue,
			Overrides:  core.overrides,
			// No explicit config: merged is the bundled layer plus its own
			// non-representable filtering, so this is the same pricing view.
			MergedPricingOverrides:   core.mergedOverrides,
			CoveredModelIDs:          core.covered,
			ExplicitOverrideModelIDs: explicitOverrideModelIDs(core.explicitOverrides),
			ContextPricingModels:     core.catalogue.Models,
			// ccusage reads the materialized bundled file, which is the parsed
			// static config.
			ccusageConfig: core.staticConfig,
		}, nil
	}

	configPath := filepath.Join(stateDir, DynamicConfigFileName)
	if err := writeJSONAtomically(configPath, core.merged, 0o600); err != nil {
		fallback := strings.TrimSpace(input.ExplicitConfig)
		stderr(fmt.Sprintf(
			"TokenBoard model pricing: dynamic ccusage config write failed (%s); using %s config %s",
			err.Error(), fallbackKind(fallback), fallback))
		fallbackCovered := map[string]bool{}
		for modelID := range readPricingOverrides(core.staticConfig) {
			fallbackCovered[modelID] = true
		}
		for modelID := range core.explicitOverrides {
			fallbackCovered[modelID] = true
		}
		return PreparedConfig{
			ConfigPath: fallback,
			Catalogue:  core.catalogue,
			Overrides:  core.overrides,
			// The merged file was never written. ccusage was pointed at the
			// explicit file (or at nothing), so it reads only that file's
			// overrides - the bundled and dynamic layers never load. An
			// in-process pricer has to see the same set, or it bills rates
			// ccusage does not apply.
			MergedPricingOverrides:   core.explicitOverrides,
			CoveredModelIDs:          fallbackCovered,
			ExplicitOverrideModelIDs: explicitOverrideModelIDs(core.explicitOverrides),
			ContextPricingModels:     nil,
			// ccusage was pointed at the explicit file, or at nothing.
			ccusageConfig: core.explicitConfig,
		}, nil
	}
	// An all-$0 catalogue group still emits its free override key, which wins
	// over the built-in corpus's rate for that id. The controller's ruling is to
	// keep that precedence (a genuinely free model must bill free) and make the
	// silent mask visible: one stderr line naming the ids whose corpus price was
	// replaced by $0.
	reportCatalogueZeroOverrides(core, stderr)
	stderr(fmt.Sprintf("TokenBoard model pricing: prepared ccusage config at %s", configPath))
	return PreparedConfig{
		ConfigPath:                 configPath,
		Catalogue:                  core.catalogue,
		Overrides:                  core.overrides,
		MergedPricingOverrides:     core.mergedOverrides,
		CoveredModelIDs:            core.covered,
		ExplicitOverrideModelIDs:   explicitOverrideModelIDs(core.explicitOverrides),
		ContextPricingModels:       core.catalogue.Models,
		CatalogueExactOnlyModelIDs: core.catalogueExactOnlyModelIDs,
		ccusageConfig:              core.merged,
	}, nil
}

// preparedCore is the side-effect-free half of Prepare: the catalogue, the two
// config documents merged from it, and every derived layer a run bills from.
// Prepare materializes files from it; ReadOnlyPrepare (readonly.go) answers the
// same view without touching disk. Both call this one function so a read-only
// observer can never report rates the collector would not charge.
type preparedCore struct {
	catalogue      Catalogue
	staticConfig   map[string]any
	explicitConfig map[string]any
	// explicitOverrides is the root defaults.pricingOverrides block of the
	// user's own file, which is the layer ccusage reads when the merged file
	// cannot be written.
	explicitOverrides map[string]any
	// overrides is the bundled layer, or the dynamic catalogue layer when one
	// loaded. It is not what an in-process pricer bills from.
	overrides       map[string]any
	merged          map[string]any
	mergedOverrides map[string]any
	covered         map[string]bool
	// catalogueExactOnlyModelIDs is nil on the static fallback, exactly like
	// PreparedConfig.CatalogueExactOnlyModelIDs.
	catalogueExactOnlyModelIDs map[string]bool
	// zeroPriceCatalogueIDs lists the canonical ids the catalogue prices at $0
	// (nil on the static fallback). Prepare consults it for the one-line
	// diagnostic that makes a silent catalogue-$0-over-corpus-price visible;
	// nothing that bills reads it.
	zeroPriceCatalogueIDs []string
}

// computePreparedCore ports the merge prepareDynamicCcusageConfig performs: the
// bundled baseline, the catalogue-derived overrides and the explicit user
// config, with that precedence and the non-representable dynamic rows dropped.
func computePreparedCore(catalogue Catalogue, explicitPath string) (preparedCore, error) {
	staticConfig, err := readBundledConfig()
	if err != nil {
		return preparedCore{}, err
	}
	explicitConfig, err := readOptionalJSONConfig(explicitPath)
	if err != nil {
		return preparedCore{}, err
	}

	var overrides map[string]any
	var catalogueExactOnlyModelIDs map[string]bool
	var zeroPriceCatalogueIDs []string
	// The non-representable verdict only ever acts on the dynamic layer: it
	// drops the long-context keys a bundled row carries when the dynamic row
	// that replaces it cannot express its tiers. The static fallback's dynamic
	// layer is the bundled layer itself, so the same keys come back from the
	// same record and there is nothing to decide.
	var nonRepresentable map[string]bool
	if catalogue.Source == "static" {
		overrides = readPricingOverrides(staticConfig)
	} else {
		rules, err := nativepricing.LoadEmbeddedCatalogRules()
		if err != nil {
			return preparedCore{}, fmt.Errorf("read models.dev catalog rules: %w", err)
		}
		built := buildCcusagePricingOverrides(catalogue.Models, rules)
		overrides = built.Overrides
		catalogueExactOnlyModelIDs = built.ExactOnlyModelIDs
		zeroPriceCatalogueIDs = built.ZeroPriceCanonicalIDs
		nonRepresentable = nonRepresentableContextPricingModelIDs(catalogue.Models, overrides, rules)
	}
	merged, err := mergeCcusageConfig(staticConfig, overrides, explicitConfig, nonRepresentable)
	if err != nil {
		return preparedCore{}, err
	}
	// The override block the merged file carries, which is what an in-process
	// pricer has to bill from. It differs from overrides whenever an explicit
	// config is present, and it also lacks the dynamic rows whose long-context
	// tiers cannot be represented in the ccusage shape.
	mergedOverrides := readPricingOverrides(merged)

	explicitOverrides := map[string]any{}
	if explicitConfig != nil {
		explicitOverrides = readPricingOverrides(explicitConfig)
	}
	covered := map[string]bool{}
	for modelID := range readPricingOverrides(staticConfig) {
		covered[modelID] = true
	}
	for modelID := range explicitOverrides {
		covered[modelID] = true
	}
	if catalogue.Source != "static" {
		for modelID := range overrides {
			covered[modelID] = true
		}
	}

	return preparedCore{
		catalogue:                  catalogue,
		staticConfig:               staticConfig,
		explicitConfig:             explicitConfig,
		explicitOverrides:          explicitOverrides,
		overrides:                  overrides,
		merged:                     merged,
		mergedOverrides:            mergedOverrides,
		covered:                    covered,
		catalogueExactOnlyModelIDs: catalogueExactOnlyModelIDs,
		zeroPriceCatalogueIDs:      zeroPriceCatalogueIDs,
	}, nil
}

func describeFallback(fallback string) string {
	if fallback == "" {
		return "no config"
	}
	return "explicit config " + fallback
}

func fallbackKind(fallback string) string {
	if fallback == "" {
		return "bundled"
	}
	return "explicit"
}

// materializeBundledConfig writes the embedded bundled config to path when it
// is missing or differs. The bytes are shipped verbatim so ccusage sees exactly
// the baseline the TS collector would have pointed it at.
func materializeBundledConfig(path string) error {
	if existing, err := os.ReadFile(path); err == nil && bytes.Equal(existing, bundledConfig) {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.tmp-%d-%s", path, os.Getpid(), randomSuffix())
	if err := os.WriteFile(tmp, bundledConfig, 0o600); err != nil {
		return err
	}
	if err := renameatomic.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

// readOptionalJSONConfig reads the explicit config. A file whose bytes equal
// the bundled baseline is treated as absent: the standalone bin wrapper
// supplies the bundled file through TOKENBOARD_CCUSAGE_CONFIG for offline
// compatibility, and dynamic catalogue prices must still be allowed to replace
// its entries.
func readOptionalJSONConfig(path string) (map[string]any, error) {
	trimmed := strings.TrimSpace(path)
	if trimmed == "" {
		return nil, nil
	}
	raw, err := os.ReadFile(trimmed)
	if err != nil {
		return nil, err
	}
	if bytes.Equal(raw, bundledConfig) {
		return nil, nil
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.UseNumber()
	if err := decoder.Decode(&value); err != nil {
		return nil, err
	}
	record, ok := value.(map[string]any)
	if !ok || record == nil {
		return nil, errors.New("Model pricing explicit ccusage config must be an object")
	}
	return record, nil
}

// readPricingOverrides returns defaults.pricingOverrides.
func readPricingOverrides(config map[string]any) map[string]any {
	defaults, ok := config["defaults"].(map[string]any)
	if !ok || defaults == nil {
		return map[string]any{}
	}
	overrides, ok := defaults["pricingOverrides"].(map[string]any)
	if !ok || overrides == nil {
		return map[string]any{}
	}
	return overrides
}

// mergeCcusageConfig ports mergeCcusageConfig: bundled < dynamic < explicit,
// with the long-context keys of unrepresentable dynamic rows dropped.
func mergeCcusageConfig(
	bundled map[string]any,
	dynamicOverrides map[string]any,
	explicit map[string]any,
	nonRepresentable map[string]bool,
) (map[string]any, error) {
	bundledDefaults, _ := bundled["defaults"].(map[string]any)
	if bundledDefaults == nil {
		bundledDefaults = map[string]any{}
	}
	explicitDefaults := map[string]any{}
	if explicit != nil {
		// A non-object `defaults` is a hard error: the TypeScript collector's
		// asRecord throws on it, and silently dropping the user's section would
		// let the Go client write and bill a config the TS client refuses.
		// ccusage itself would ignore the section, but it never gets to see
		// this file when the collector refuses to prepare it.
		if value, present := explicit["defaults"]; present && value != nil {
			record, ok := value.(map[string]any)
			if !ok {
				return nil, errors.New("Model pricing explicit defaults must be an object")
			}
			explicitDefaults = record
		}
	}
	pricingOverrides := mergePricingOverrides(
		readPricingOverrides(bundled),
		dynamicOverrides,
		readPricingOverrides(explicit),
		nonRepresentable,
	)
	defaults := map[string]any{}
	for key, value := range bundledDefaults {
		defaults[key] = value
	}
	for key, value := range explicitDefaults {
		defaults[key] = value
	}
	defaults["pricingOverrides"] = pricingOverrides

	merged := map[string]any{}
	for key, value := range bundled {
		merged[key] = value
	}
	if explicit != nil {
		for key, value := range explicit {
			merged[key] = value
		}
	}
	merged["defaults"] = defaults
	codexSection, err := mergeCodexSection(bundled, explicit)
	if err != nil {
		return nil, err
	}
	merged["codex"] = codexSection
	return merged, nil
}

func mergeCodexSection(bundled, explicit map[string]any) (map[string]any, error) {
	bundledCodex, _ := bundled["codex"].(map[string]any)
	if bundledCodex == nil {
		bundledCodex = map[string]any{}
	}
	explicitCodex := map[string]any{}
	if explicit != nil {
		if value, present := explicit["codex"]; present && value != nil {
			record, ok := value.(map[string]any)
			if !ok {
				return nil, errors.New("Model pricing explicit codex must be an object")
			}
			explicitCodex = record
		}
	}
	merged := map[string]any{}
	for key, value := range bundledCodex {
		merged[key] = value
	}
	for key, value := range explicitCodex {
		merged[key] = value
	}
	bundledCodexDefaults, _ := bundledCodex["defaults"].(map[string]any)
	if bundledCodexDefaults == nil {
		bundledCodexDefaults = map[string]any{}
	}
	explicitCodexDefaults := map[string]any{}
	if value, present := explicitCodex["defaults"]; present && value != nil {
		record, ok := value.(map[string]any)
		if !ok {
			return nil, errors.New("Model pricing explicit codex defaults must be an object")
		}
		explicitCodexDefaults = record
	}
	defaults := map[string]any{}
	for key, value := range bundledCodexDefaults {
		defaults[key] = value
	}
	for key, value := range explicitCodexDefaults {
		defaults[key] = value
	}
	merged["defaults"] = defaults
	return merged, nil
}

var longContextOverrideKeys = []string{
	"cacheCreationInputTokenCostAbove200kTokens",
	"cacheReadInputTokenCostAbove200kTokens",
	"inputCostPerTokenAbove200kTokens",
	"outputCostPerTokenAbove200kTokens",
}

// mergePricingOverrides applies bundled, then dynamic, then explicit. The
// dynamic layer drops long-context keys for models whose published tiers a
// single request-level threshold cannot represent.
func mergePricingOverrides(
	bundled map[string]any,
	dynamic map[string]any,
	explicit map[string]any,
	nonRepresentable map[string]bool,
) map[string]any {
	result := map[string]any{}
	layers := []map[string]any{bundled, dynamic, explicit}
	for layerIndex, layer := range layers {
		for modelID, value := range layer {
			previous, _ := result[modelID].(map[string]any)
			base := map[string]any{}
			for key, entry := range previous {
				base[key] = entry
			}
			if record, ok := value.(map[string]any); ok {
				if layerIndex == 1 && nonRepresentable[modelID] {
					for _, key := range longContextOverrideKeys {
						delete(base, key)
					}
				}
				for key, entry := range record {
					base[key] = entry
				}
				result[modelID] = base
				continue
			}
			// Keep invalid user-provided values visible to ccusage validation
			// rather than silently dropping them during the merge.
			result[modelID] = value
		}
	}
	return result
}

// nonRepresentableContextPricingModelIDs: override keys whose priced row cannot
// be expressed by ccusage's single 200k threshold. The verdict reads the row
// selectCanonicalDynamicPricingModels picked for the id - the row the override's
// price comes from - so a losing provider variant's tiers cannot strip the
// bundled layer's long-context keys for a winner that does represent them.
func nonRepresentableContextPricingModelIDs(models []Model, overrides map[string]any, rules nativepricing.CatalogRules) map[string]bool {
	selectedTiers := map[string][]contextTier{}
	for _, model := range selectCanonicalDynamicPricingModels(models, rules) {
		selectedTiers[nativepricing.CatalogModelID(strings.TrimSpace(model.ModelID))] = readContextTiers(model.Pricing)
	}
	result := map[string]bool{}
	for modelID := range overrides {
		tiers, ok := selectedTiers[nativepricing.CatalogModelID(strings.TrimSpace(modelID))]
		if !ok {
			continue
		}
		if len(tiers) > 0 && (tiers[0].threshold != 200_000 || hasChangingLaterContextTier(tiers)) {
			result[modelID] = true
		}
	}
	return result
}

// CatalogueOverrides is the pricing layer a models.dev catalogue yields: the
// ccusage-shaped override entries plus the ids that only answer exact lookups.
type CatalogueOverrides struct {
	// Overrides is the override block, keyed by every spelling the catalogue
	// publishes for a canonical id.
	Overrides map[string]any
	// ExactOnlyModelIDs names the override keys that must not answer other
	// model names through the fuzzy scan. The override channel has no
	// exact-only flag of its own (ccusage's apply_override always inserts into
	// the primary table, where every key is a fuzzy candidate), so the client
	// carries the set beside the map and the corpus keeps those names out of
	// the scan.
	ExactOnlyModelIDs map[string]bool
	// ZeroPriceCanonicalIDs lists the canonical ids whose selected row prices
	// both input and output at $0 — the all-$0 group that still emits its free
	// override key (pickCanonicalDynamicPricingRow). The prepare reads it to
	// warn when that $0 masks a positive rate the built-in corpus carries for
	// the same id; it changes nothing about which rate bills.
	ZeroPriceCanonicalIDs []string
}

// CreateCcusagePricingOverrides is the exported override builder (tests and
// the Codex rules builder use it directly).
func CreateCcusagePricingOverrides(models []Model) (CatalogueOverrides, error) {
	return createCcusagePricingOverrides(models)
}

func createCcusagePricingOverrides(models []Model) (CatalogueOverrides, error) {
	rules, err := nativepricing.LoadEmbeddedCatalogRules()
	if err != nil {
		return CatalogueOverrides{}, fmt.Errorf("read models.dev catalog rules: %w", err)
	}
	return buildCcusagePricingOverrides(models, rules), nil
}

// buildCcusagePricingOverrides ranks the rows with rules the caller already
// loaded, so Prepare can rank the non-representable verdict with the same value
// instead of parsing the artifact twice.
func buildCcusagePricingOverrides(models []Model, rules nativepricing.CatalogRules) CatalogueOverrides {
	overrides := map[string]any{}
	var zeroPrice []string
	for _, model := range selectCanonicalDynamicPricingModels(models, rules) {
		override := toCcusagePricingOverride(model)
		if override != nil {
			overrides[model.ModelID] = override
			if model.InputCostPerMillion == 0 && model.OutputCostPerMillion == 0 {
				zeroPrice = append(zeroPrice, model.ModelID)
			}
		}
	}
	applyCaseVariantAliases(models, overrides)
	exactOnly := map[string]bool{}
	for modelID := range overrides {
		if rules.IsExactOnlyModelID(modelID) {
			exactOnly[modelID] = true
		}
	}
	return CatalogueOverrides{
		Overrides:             overrides,
		ExactOnlyModelIDs:     exactOnly,
		ZeroPriceCanonicalIDs: zeroPrice,
	}
}

// zeroFlipReport is the once-per-process guard for the catalogue-zero
// diagnostic: the "at most one line per run" promise must not depend on every
// prepare sharing one memo key (diverging keys would re-log the same line).
// Production only claims; the tests reset the flag themselves (see
// zero_override_diagnostic_test.go).
var (
	zeroFlipReportMu sync.Mutex
	zeroFlipReported bool
)

// claimZeroFlipReport lets exactly one caller per process print the line.
func claimZeroFlipReport() bool {
	zeroFlipReportMu.Lock()
	defer zeroFlipReportMu.Unlock()
	if zeroFlipReported {
		return false
	}
	zeroFlipReported = true
	return true
}

// reportCatalogueZeroOverrides prints the one-line diagnostic for ids whose
// $0-by-catalogue override replaces a positive built-in corpus price — the
// client mirror of the server's zero-flip sync warning (model-pricing sync in
// server.ts). It reads the MERGED block so a model the user's own explicit
// config re-priced above $0 is not reported, and it reports nothing on the
// static fallback (no catalogue was applied). The names are model ids only: no
// paths, tokens or user data. A process-level claim makes the line print at
// most once per run regardless of how many memo keys diverge (round-1 P3-5).
//
// Accepted boundaries (round-1 register, follow-up candidates): the listing
// caps at five names, so the log carries the count, not an enumerable full set
// — a cap-agnostic dump would size with the whole catalogue. The report is
// catalogue-vs-corpus and says nothing about whether THIS run billed the named
// models. Widening either side is a follow-up, not a defect.
func reportCatalogueZeroOverrides(core preparedCore, stderr func(string)) {
	if core.catalogue.Source == "static" || len(core.zeroPriceCatalogueIDs) == 0 {
		return
	}
	corpus, err := nativepricing.LoadEmbeddedCorpus()
	if err != nil {
		// The corpus is embedded data; a load failure breaks the in-process
		// pricing itself, where it is reported. This diagnostic stays silent.
		return
	}
	flipped := []string{}
	for _, modelID := range core.zeroPriceCatalogueIDs {
		if entry, ok := corpus.FindExact(modelID); !ok || (entry.Input <= 0 && entry.Output <= 0) {
			// A brand-new free model: the $0 is its real price, not a mask.
			continue
		}
		merged, ok := core.mergedOverrides[modelID].(map[string]any)
		if !ok {
			continue
		}
		input, inputOK := asNumber(merged["inputCostPerToken"])
		output, outputOK := asNumber(merged["outputCostPerToken"])
		if !inputOK || !outputOK || input > 0 || output > 0 {
			// The explicit config already lifted this id above $0.
			continue
		}
		flipped = append(flipped, modelID)
	}
	if len(flipped) == 0 {
		return
	}
	// Once per process, not once per memo key: a diverging key (hook vs sync,
	// an explicit config appearing on one prepare) must not re-log this line.
	// The claim is taken before printing — a lost race or a mid-line failure
	// errs toward silence, which is the right trade for a diagnostic.
	if !claimZeroFlipReport() {
		return
	}
	slices.Sort(flipped)
	names := flipped
	suffix := ""
	if len(names) > 5 {
		suffix = fmt.Sprintf(", and %d more", len(names)-5)
		names = names[:5]
	}
	stderr(fmt.Sprintf(
		"TokenBoard model pricing: %d model(s) are priced $0 by the catalogue but priced above $0 in the built-in corpus; "+
			"costs for them may be understated: %s%s",
		len(flipped), strings.Join(names, ", "), suffix))
}

// applyCaseVariantAliases ports applyCaseVariantAliases: ccusage matches an
// override key case-sensitively, and the catalogue publishes several spellings
// of the same id, so every published spelling gets the collapsed price. Only
// ids that already have an emitted override are aliased — an id no priced row
// carried stays unpriced, and no spelling the catalogue never publishes is
// invented.
func applyCaseVariantAliases(models []Model, overrides map[string]any) {
	spellings := map[string]map[string]bool{}
	for _, model := range models {
		key := nativepricing.CatalogModelID(strings.TrimSpace(model.ModelID))
		set := spellings[key]
		if set == nil {
			set = map[string]bool{}
			spellings[key] = set
		}
		set[model.ModelID] = true
	}
	for key, override := range overrides {
		for spelling := range spellings[nativepricing.CatalogModelID(strings.TrimSpace(key))] {
			if _, exists := overrides[spelling]; !exists {
				overrides[spelling] = override
			}
		}
	}
}

// toCcusagePricingOverride converts a catalogue row to ccusage's per-token
// override shape. Values are divided by 1e6: the catalogue publishes
// per-million prices, ccusage expects per-token.
func toCcusagePricingOverride(model Model) map[string]any {
	if !isFiniteNonNegative(model.InputCostPerMillion) || !isFiniteNonNegative(model.OutputCostPerMillion) {
		return nil
	}
	override := map[string]any{
		"inputCostPerToken":  model.InputCostPerMillion / 1_000_000,
		"outputCostPerToken": model.OutputCostPerMillion / 1_000_000,
	}
	if model.CacheReadCostPerMillion != nil {
		override["cacheReadInputTokenCost"] = *model.CacheReadCostPerMillion / 1_000_000
	}
	if model.CacheWriteCostPerMillion != nil {
		override["cacheCreationInputTokenCost"] = *model.CacheWriteCostPerMillion / 1_000_000
	}
	if model.ContextWindow > 0 {
		override["maxInputTokens"] = model.ContextWindow
	}
	tiers := readContextTiers(model.Pricing)
	if len(tiers) > 0 && tiers[0].threshold == 200_000 && !hasChangingLaterContextTier(tiers) {
		tier := tiers[0]
		override["inputCostPerTokenAbove200kTokens"] = tier.input / 1_000_000
		override["outputCostPerTokenAbove200kTokens"] = tier.output / 1_000_000
		if tier.cacheRead != nil {
			override["cacheReadInputTokenCostAbove200kTokens"] = *tier.cacheRead / 1_000_000
		}
		if tier.cacheWrite != nil {
			override["cacheCreationInputTokenCostAbove200kTokens"] = *tier.cacheWrite / 1_000_000
		}
	}
	if multiplier, ok := readMultiplier(model.Pricing); ok {
		override["fastMultiplier"] = multiplier
	}
	return override
}

type contextTier struct {
	threshold  float64
	input      float64
	output     float64
	cacheRead  *float64
	cacheWrite *float64
}

// readContextTiers ports readContextTiers: explicit `tiers` entries win, and
// a legacy `context_over_200k` object is the single-tier fallback.
func readContextTiers(pricing map[string]any) []contextTier {
	tiers := []contextTier{}
	if raw, ok := pricing["tiers"].([]any); ok {
		for _, value := range raw {
			record, ok := value.(map[string]any)
			if !ok || record == nil {
				continue
			}
			if tier, ok := parseContextTier(record); ok {
				tiers = append(tiers, tier)
			}
		}
		sortTiersByThreshold(tiers)
	}
	if len(tiers) > 0 {
		return tiers
	}
	legacy, ok := pricing["context_over_200k"].(map[string]any)
	if !ok || legacy == nil {
		return nil
	}
	withTier := map[string]any{}
	for key, value := range legacy {
		withTier[key] = value
	}
	withTier["tier"] = map[string]any{"type": "context", "size": float64(200_000)}
	tier, ok := parseContextTier(withTier)
	if !ok {
		return nil
	}
	return []contextTier{tier}
}

func parseContextTier(value map[string]any) (contextTier, bool) {
	tier, ok := value["tier"].(map[string]any)
	if !ok || tier == nil {
		return contextTier{}, false
	}
	if tierType, _ := tier["type"].(string); tierType != "context" {
		return contextTier{}, false
	}
	threshold, ok := safePositiveInteger(tier["size"])
	if !ok {
		return contextTier{}, false
	}
	input, inputOK := finiteNonNegative(value["input"])
	output, outputOK := finiteNonNegative(value["output"])
	if !inputOK || !outputOK {
		return contextTier{}, false
	}
	result := contextTier{threshold: threshold, input: input, output: output}
	if cacheRead, ok := nullableFiniteNonNegative(value["cache_read"]); ok {
		result.cacheRead = &cacheRead
	}
	if cacheWrite, ok := nullableFiniteNonNegative(value["cache_write"]); ok {
		result.cacheWrite = &cacheWrite
	}
	return result, true
}

func hasChangingLaterContextTier(tiers []contextTier) bool {
	if len(tiers) == 0 {
		return false
	}
	first := tiers[0]
	for _, tier := range tiers[1:] {
		if tier.input != first.input || tier.output != first.output ||
			!sameOptional(tier.cacheRead, first.cacheRead) || !sameOptional(tier.cacheWrite, first.cacheWrite) {
			return true
		}
	}
	return false
}

func sameOptional(left, right *float64) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func sortTiersByThreshold(tiers []contextTier) {
	for i := 1; i < len(tiers); i++ {
		for j := i; j > 0 && tiers[j].threshold < tiers[j-1].threshold; j-- {
			tiers[j], tiers[j-1] = tiers[j-1], tiers[j]
		}
	}
}

func validateContextPricing(pricing map[string]any, modelLabel string) error {
	if value, ok := pricing["tiers"]; ok {
		tiers, ok := value.([]any)
		if !ok {
			return fmt.Errorf("Invalid context pricing tiers for %s", modelLabel)
		}
		for index, entry := range tiers {
			record, ok := entry.(map[string]any)
			if !ok || record == nil {
				return fmt.Errorf("Invalid context pricing tier %s[%d]", modelLabel, index)
			}
			tierValue, hasTier := record["tier"]
			if !hasTier || tierValue == nil {
				continue
			}
			tier, ok := tierValue.(map[string]any)
			if !ok || tier == nil {
				return fmt.Errorf("Invalid context pricing tier %s[%d]", modelLabel, index)
			}
			if tierType, _ := tier["type"].(string); tierType != "context" {
				continue
			}
			if _, ok := safePositiveInteger(tier["size"]); !ok {
				return fmt.Errorf("Invalid context pricing threshold for %s[%d]", modelLabel, index)
			}
			for _, key := range []string{"input", "output"} {
				if _, ok := finiteNonNegative(record[key]); !ok {
					return fmt.Errorf("Invalid context pricing %s for %s[%d]", key, modelLabel, index)
				}
			}
			for _, key := range []string{"cache_read", "cache_write"} {
				value, present := record[key]
				if !present || value == nil {
					continue
				}
				if _, ok := finiteNonNegative(value); !ok {
					return fmt.Errorf("Invalid context pricing %s for %s[%d]", key, modelLabel, index)
				}
			}
		}
	}
	if value, ok := pricing["context_over_200k"]; ok {
		record, ok := value.(map[string]any)
		if !ok || record == nil {
			return fmt.Errorf("Invalid context_over_200k pricing for %s", modelLabel)
		}
		for _, key := range []string{"input", "output"} {
			if _, ok := finiteNonNegative(record[key]); !ok {
				return fmt.Errorf("Invalid context_over_200k %s pricing for %s", key, modelLabel)
			}
		}
		for _, key := range []string{"cache_read", "cache_write"} {
			value, present := record[key]
			if !present || value == nil {
				continue
			}
			if _, ok := finiteNonNegative(value); !ok {
				return fmt.Errorf("Invalid context_over_200k %s pricing for %s", key, modelLabel)
			}
		}
	}
	for _, key := range []string{"fastMultiplier", "fast_multiplier", "priorityMultiplier", "priority_multiplier"} {
		value, present := pricing[key]
		if !present || value == nil {
			continue
		}
		if _, ok := finitePositive(value); !ok {
			return fmt.Errorf("Invalid %s pricing for %s", key, modelLabel)
		}
	}
	return nil
}

func readMultiplier(pricing map[string]any) (float64, bool) {
	for _, key := range []string{"fastMultiplier", "fast_multiplier"} {
		if value, ok := finitePositive(pricing[key]); ok {
			return value, true
		}
	}
	return 0, false
}

// SelectCanonicalDynamicPricingModels is the exported entry the Codex rules
// builder shares, so both layers price a catalogue id from the same provider
// row.
func SelectCanonicalDynamicPricingModels(models []Model) ([]Model, error) {
	rules, err := nativepricing.LoadEmbeddedCatalogRules()
	if err != nil {
		return nil, fmt.Errorf("read models.dev catalog rules: %w", err)
	}
	return selectCanonicalDynamicPricingModels(models, rules), nil
}

// selectCanonicalDynamicPricingModels ports the models.dev row compaction that
// upstream generation applies to its embedded snapshot (ccusage
// nix/tools/models-dev-gen/gen.ts + compact.ts, v20.1.3): every model id the
// catalogue can price gets exactly one row, chosen from the provider rows that
// publish it.
//
// A model id carried by rows whose prices disagree is still priced: the trust
// ranking prefers the provider that authored the model over a platform over a
// reseller, then the row that carries more pricing metadata, then the
// alphabetically first provider. The previous agree-or-drop rule left such an
// id without a key of its own, so a longer provider-scoped or fine-tune variant
// key from the same catalogue answered the lookup instead: deepseek-v4.1-flash
// was billed at a reseller's -uncensored variant rate this way, and
// mimo-v2.6-flash at 3.6x its official rate.
func selectCanonicalDynamicPricingModels(models []Model, rules nativepricing.CatalogRules) []Model {
	groups := map[string][]Model{}
	order := []string{}
	for _, model := range models {
		key := nativepricing.CatalogModelID(strings.TrimSpace(model.ModelID))
		if _, ok := groups[key]; !ok {
			order = append(order, key)
		}
		groups[key] = append(groups[key], model)
	}
	selected := make([]Model, 0, len(order))
	for _, key := range order {
		if winner, ok := pickCanonicalDynamicPricingRow(groups[key], rules); ok {
			selected = append(selected, winner)
		}
	}
	return selected
}

// pickCanonicalDynamicPricingRow mirrors upstream's candidate loop: rows
// without a real price are skipped (a $0 row is a subscription placeholder,
// not a price — upstream's isPriceableModelsDevCost), and the best remaining
// row wins by the upstream comparator.
func pickCanonicalDynamicPricingRow(rows []Model, rules nativepricing.CatalogRules) (Model, bool) {
	best := -1
	for index, row := range rows {
		if !priceRowIsPositive(row) {
			continue
		}
		if best < 0 || dynamicPricingRowOutranks(row, rows[best], rules) {
			best = index
		}
	}
	if best < 0 {
		// Every row says $0, so the catalogue calls this id free. Upstream
		// leaves such an id out of its models.dev overlay; here the override key
		// is also what keeps a priced variant key from answering for it, so emit
		// the free row instead of dropping the id.
		for index, row := range rows {
			if best < 0 || dynamicPricingRowOutranks(row, rows[best], rules) {
				best = index
			}
		}
	}
	if best < 0 {
		return Model{}, false
	}
	return rows[best], true
}

// dynamicPricingRowOutranks mirrors compareModelsDevPricingCandidates
// (compact.ts): trust, then a long-context tier, then explicit cache rates,
// then a context limit, then the alphabetically first provider and model id.
func dynamicPricingRowOutranks(left, right Model, rules nativepricing.CatalogRules) bool {
	if leftTrust, rightTrust := rules.ProviderTrust(left.Provider), rules.ProviderTrust(right.Provider); leftTrust != rightTrust {
		return leftTrust > rightTrust
	}
	if leftHas, rightHas := hasLongContextTier(left), hasLongContextTier(right); leftHas != rightHas {
		return leftHas
	}
	if leftHas, rightHas := left.CacheReadCostPerMillion != nil, right.CacheReadCostPerMillion != nil; leftHas != rightHas {
		return leftHas
	}
	if leftHas, rightHas := left.CacheWriteCostPerMillion != nil, right.CacheWriteCostPerMillion != nil; leftHas != rightHas {
		return leftHas
	}
	if leftHas, rightHas := left.ContextWindow > 0, right.ContextWindow > 0; leftHas != rightHas {
		return leftHas
	}
	if leftProvider, rightProvider := strings.ToLower(strings.TrimSpace(left.Provider)), strings.ToLower(strings.TrimSpace(right.Provider)); leftProvider != rightProvider {
		return leftProvider < rightProvider
	}
	return left.ModelID < right.ModelID
}

func hasLongContextTier(model Model) bool {
	return len(readContextTiers(model.Pricing)) > 0
}

func priceRowIsPositive(entry Model) bool {
	return entry.InputCostPerMillion > 0 || entry.OutputCostPerMillion > 0
}

func finiteNonNegative(value any) (float64, bool) {
	number, ok := asNumber(value)
	if !ok || math.IsNaN(number) || math.IsInf(number, 0) || number < 0 {
		return 0, false
	}
	return number, true
}

func nullableFiniteNonNegative(value any) (float64, bool) {
	if value == nil {
		return 0, false
	}
	return finiteNonNegative(value)
}

func finitePositive(value any) (float64, bool) {
	number, ok := asNumber(value)
	if !ok || math.IsNaN(number) || math.IsInf(number, 0) || number <= 0 {
		return 0, false
	}
	return number, true
}

func isFiniteNonNegative(value float64) bool {
	return !math.IsNaN(value) && !math.IsInf(value, 0) && value >= 0
}

func safeNonNegativeInteger(value any) (float64, bool) {
	number, ok := asNumber(value)
	if !ok || math.IsNaN(number) || math.IsInf(number, 0) || number != math.Trunc(number) || number < 0 {
		return 0, false
	}
	if number > 1<<53-1 {
		return 0, false
	}
	return number, true
}

func nullableSafeNonNegativeInteger(value any) (float64, bool) {
	if value == nil {
		return 0, false
	}
	return safeNonNegativeInteger(value)
}

func safePositiveInteger(value any) (float64, bool) {
	number, ok := safeNonNegativeInteger(value)
	if !ok || number <= 0 {
		return 0, false
	}
	return number, true
}

func asNumber(value any) (float64, bool) {
	switch typed := value.(type) {
	case float64:
		return typed, true
	case int:
		return float64(typed), true
	case int64:
		return float64(typed), true
	case json.Number:
		parsed, err := typed.Float64()
		if err != nil {
			return 0, false
		}
		return parsed, true
	}
	return 0, false
}

func randomSuffix() string {
	buffer := make([]byte, 8)
	if _, err := rand.Read(buffer); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buffer)
}

// explicitOverrideModelIDs is the key set of the user's own pricing overrides.
func explicitOverrideModelIDs(overrides map[string]any) map[string]bool {
	ids := make(map[string]bool, len(overrides))
	for modelID := range overrides {
		ids[modelID] = true
	}
	return ids
}
