package pricing

import "time"

// ReadOnlyPrepareInput configures the side-effect-free prepare.
//
// It is the same input Prepare takes minus everything that produces a file: no
// Fetcher (hook-mode catalogue resolution never reaches the network), no
// Stderr (a read-only caller has nothing to narrate) and no ConfigPath result.
type ReadOnlyPrepareInput struct {
	Endpoint       string
	StateDir       string
	ExplicitConfig string
	Now            time.Time
}

// ReadOnlyPrepare computes the prepared view a run bills from without writing
// anything: no bundled config materialization, no dynamic ccusage config, no
// catalogue cache, no temp files, not even the state directory itself.
//
// The computation is the one Prepare performs (computePreparedCore), so the
// overrides, the merged block, the covered set and the catalogue exact-only set
// are identical for the same inputs. What the caller loses is only the config
// path: ConfigPath is empty because nothing was materialized.
//
// Two boundaries are deliberate:
//
//   - The catalogue is resolved in HookMode, i.e. from a fresh cache or the
//     bundled static file, never the network. A read-only observer must not
//     trigger a refresh whose result it cannot persist.
//   - ccusageConfig is the merged document the dynamic path would write. The
//     two write-failure fallbacks (an unwritable state directory) are not
//     modelled: they are the abnormal case, and a read-only caller cannot know
//     whether the write would have succeeded without attempting it. For the
//     static fallback the merged document reproduces the bundled file's option
//     maps (defaults, commands, <agent> sections), so ResolveScope answers the
//     same as it would from the bundled file.
//
// Callers use ResolveScope on the result exactly as the native providers do on
// Prepare's output.
func ReadOnlyPrepare(input ReadOnlyPrepareInput) (PreparedConfig, error) {
	catalogue, err := LoadCatalogue(LoadInput{
		Endpoint: input.Endpoint,
		StateDir: input.StateDir,
		HookMode: true,
		Now:      input.Now,
	})
	if err != nil {
		return PreparedConfig{}, err
	}
	core, err := computePreparedCore(catalogue, input.ExplicitConfig)
	if err != nil {
		return PreparedConfig{}, err
	}
	// The same fields Prepare returns on its successful write path, with the
	// merged document standing in for the file it would have written.
	return PreparedConfig{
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
