// Package claudedisplay holds the Claude model display-name normalization
// shared by the full chain (adapters/claude) and the hook chain
// (sessionfile). Both chains must produce the same model key: the full chain
// reports under the normalized name while the hook parser keys its snapshots
// by it, and any divergence makes the hook reconciliation assertion fail or
// makes MergeSnapshots count the same usage twice.
package claudedisplay

import "github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"

// fastSuffix is the marker suffix_string appends for the fast service tier
// (daily.rs:341-343, fast.rs:105-110).
const fastSuffix = "-fast"

// DisplayName returns the name a Claude entry is reported under, and whether
// it has a display name at all (daily.rs:338-346, 620-633). A <synthetic>
// line and a line without a model have no display name. A fast request gets
// the "-fast" suffix and the suffixed name then goes through alias resolution
// (model_aliases.rs:14-26), exactly like the upstream accumulator resolves the
// display name it was handed.
//
// Advisor rows are handled by the caller before this call: they report the
// iteration's model verbatim without the <synthetic> filter or the "-fast"
// suffix.
func DisplayName(model string, fast bool) (string, bool) {
	if model == "" || model == "<synthetic>" {
		return "", false
	}
	return RawDisplayName(model, fast), true
}

// RawDisplayName applies the "-fast" suffix and alias resolution without the
// synthetic/empty filter. It is the shape advisor rows and routing's
// displayOf use, where the caller already knows the model is a real name.
func RawDisplayName(model string, fast bool) string {
	name := model
	if fast {
		name += fastSuffix
	}
	return nativepricing.ResolveModelNameWithSuffix(name, fastSuffix)
}
