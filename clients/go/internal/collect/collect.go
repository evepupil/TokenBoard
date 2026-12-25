// Package collect hosts orchestration: the provider registry, source
// classification, failure semantics, and the transient-error rules.
package collect

import (
	"context"
	"errors"
	"os"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/antigravitymeta"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// Options is what a provider needs to collect: the timezone to attribute
// dates by, the optional date window, and the cursor scope. The scope is the
// endpoint origin for sync runs (empty for preview and warm-hooks), so the
// cursor file a provider reads and writes is per-server — a machine pointed
// at two endpoints never mixes state. Providers derive their cursor path
// with sessioncursor.FileName(source, options.CursorScope).
type Options struct {
	Timezone    string
	Since       string
	Until       string
	CursorScope string
	// StateDir is where the source's cursor file lives. Providers that keep
	// one read and write it themselves, the way the TS providers do; the CLI
	// only owns the post-upload acknowledgement.
	StateDir string
	// HomeDir is the user's home directory, for a provider whose default
	// source location is under it. Empty resolves the process home.
	HomeDir string
	// Stderr receives per-source diagnostics (skipped paths, unreadable
	// entries). Nil discards them.
	Stderr func(line string)
	// Env resolves provider configuration (TOKENBOARD_GROK_HOME, GROK_HOME,
	// ...). The TS collection context threads its env the same way; nil
	// falls back to the process environment.
	Env func(string) string
	// HookAcknowledgement receives the per-cursor-scope file list a Codex hook
	// run produced. The TS side attaches the same metadata to the returned
	// snapshots with a symbol; Go threads it out of band because the snapshot
	// type is shared with the upload contract. Nil discards it.
	HookAcknowledgement func([]CursorScopeFiles)
	// EndpointOrigin is the normalized origin of the configured endpoint
	// (urlorigin.Origin; empty when no endpoint is configured). It is the
	// routing state's endpoint bucket key.
	EndpointOrigin string
	// RoutingReadOnly marks preview/routing-status runs: the resolver only
	// replays booked decisions, no routing state or diagnostics is written, and
	// hook runs commit their cursor inline instead of deferring it.
	RoutingReadOnly bool
	// RoutingCommit receives the deferred hook cursor handle once the provider
	// has successfully built its snapshots. The caller owns the handle from
	// there and must Commit it after the routing state write landed or Close it
	// to release the cursor lock without writing. A provider only defers when the
	// round has routing work to persist; the never-enabled round (no marker, no
	// booked decisions) has none and commits its cursor inline.
	//
	// That is a deliberate, recorded deviation from the letter of spec L211, which
	// says an off round keeps merging delivered keys: a never-enabled round skips even
	// that, because the activation bound is the day routing is turned on, so no
	// delivered date before it can ever be consulted for a rename or a pin, and writing
	// a megabyte-scale routing.json every 15 minutes on machines that never enabled the
	// feature is pure cost. Turning the switch on later needs nothing back: the
	// activation bound is that day, so every earlier date stays below it and is never
	// renamed. The delivery watermark is read only as a hint on that round (it sets
	// StateReadOutcome.WatermarkHint so the terminal can say "old deliveries exist,
	// state is empty") and never changes the first-enable judgement.
	RoutingCommit func(handle *sessioncursor.HookIncrementalHandle)
	// RoutingResult receives the claude-code routing round (its mutated State,
	// activated marker, outcome and diagnostics) for the CLI's pre-upload write
	// point. Nil discards it. Like RoutingCommit it is only reported when the
	// round is in play, so an out-of-play run never writes routing state.
	RoutingResult func(RoutingRound)
}

// RoutingRound is one provider's completed routing round handed to the CLI's
// pre-upload write point. State and Diagnostics are shared pointers/maps: the
// resolver mutated State in place during collection, so the write point must
// persist this same value rather than reloading from disk.
type RoutingRound struct {
	EndpointOrigin string
	State          routing.State
	Marker         routing.EnabledMarker
	Outcome        routing.StateReadOutcome
	Diagnostics    *routing.Diagnostics
	RoutingEnabled bool
	// WriteMarker says this round may touch routing.enabled at all. It is the
	// switch-side half of spec L211: enabling (writing frozenThrough, rebuilding the
	// marker) happens only in a `TOKENBOARD_ROUTING=on` pre-upload write, while an
	// off round whose marker is already on disk still merge-on-writes it to append
	// endpoints[]. An off round whose marker is missing - first enable or a rebuilt
	// bound - must not create one, and the provider hands it a zero-valued Marker so
	// a write point that ignores this flag fails on ErrMarkerNotActivated instead of
	// silently filing a marker the operator never enabled.
	//
	// NeedsActivation is narrower still: it says this round activated the marker,
	// so the write point must persist it: the switch is on, the marker record was
	// missing its bound (first enable or a rebuilt one), and the round is not
	// read-only. Do not infer either flag from Marker.FrozenThrough - an
	// already-activated marker carries that value on a round that wrote nothing.
	WriteMarker     bool
	NeedsActivation bool
	ReadOnly        bool
	Now             time.Time
	Location        *time.Location
}

// CursorScopeFiles is the Codex hook acknowledgement: the session files one
// cursor scope uploaded, so the CLI can acknowledge exactly those revisions
// after a successful upload. An empty CursorScope names the legacy unscopped
// cursor.
type CursorScopeFiles struct {
	CursorScope string
	Files       []sessioncursor.AcknowledgedFile
}

// EnvValue resolves a key through Options.Env, falling back to the process
// environment.
func (o Options) EnvValue(key string) string {
	if o.Env != nil {
		return o.Env(key)
	}
	return os.Getenv(key)
}

// Provider reads one source's local usage records and normalizes them. It
// never uploads or writes cursors itself — the CLI owns those.
type Provider interface {
	Collect(ctx context.Context, options Options) ([]contract.Snapshot, error)
}

// registry maps a source to its provider. Providers register themselves from
// their own files' init functions, so adding one never edits this package.
var registry = map[contract.Source]Provider{}

// Register installs a provider for a source; called from provider packages.
func Register(source contract.Source, provider Provider) {
	registry[source] = provider
}

// Lookup returns the provider for a source. Absent means the source is
// unavailable on this machine (its tool is not installed) — not a failure.
func Lookup(source contract.Source) (Provider, bool) {
	provider, ok := registry[source]
	return provider, ok
}

// nativeRegistry maps a source to its native (in-process) provider used by
// the parity harness (cmd/parity). It stays deliberately separate from
// registry: before the S5 flip (2026-11-10) registry's providers shelled out
// to ccusage, and a parity run that took its "native" side from registry would
// have compared ccusage with itself. Provider packages still register the
// native side from init(), and cmd/parity remains the one caller.
var nativeRegistry = map[contract.Source]Provider{}

// RegisterNative installs a native provider for a source, called from S2+
// provider packages. Until a source is registered here, parity reports it as
// "not implemented" on the native side rather than falling back to ccusage.
func RegisterNative(source contract.Source, provider Provider) {
	nativeRegistry[source] = provider
}

// LookupNative returns the native (in-process) provider for a source. A source
// nothing registered yields (nil, false), so a caller comparing native against
// ccusage must report it as "not implemented" instead of silently collecting it
// with the ccusage-backed Lookup provider.
func LookupNative(source contract.Source) (Provider, bool) {
	provider, ok := nativeRegistry[source]
	return provider, ok
}

// Unregister removes a source's provider and returns the restore function. It
// exists so a test can exercise the "not implemented in this client yet" path:
// every source in the contract has a provider, and a test that called the CLI
// directly would otherwise run a real provider over the machine's own stores.
func Unregister(source contract.Source) (restore func()) {
	previous, had := registry[source]
	delete(registry, source)
	return func() {
		if had {
			registry[source] = previous
		}
	}
}

// OverrideProvider replaces a source's provider and returns the restore
// function. It exists so tests can drive the CLI's failure contract against a
// stub without touching local stores.
func OverrideProvider(source contract.Source, provider Provider) (restore func()) {
	previous, had := registry[source]
	registry[source] = provider
	return func() {
		if had {
			registry[source] = previous
		} else {
			delete(registry, source)
		}
	}
}

// IsOptionalSourceUnavailableIgnoringLanguageServer mirrors the TS
// isOptionalSourceUnavailable: the "tool is not installed here" messages an
// all-source run skips instead of reporting as a failure. Anything else is a
// real collection failure. ignoreLanguageServerUnavailable is the TS switch of
// the same name: when set, an absent language server is "not installed here"
// too. The TS side passes TOKENBOARD_FAIL_ON_SOURCE_ERROR !== '1', so an
// operator who wants a hard failure on every source error gets one.
func IsOptionalSourceUnavailableIgnoringLanguageServer(
	source contract.Source,
	message string,
	ignoreLanguageServerUnavailable bool,
) bool {
	switch source {
	case contract.SourceOpenCode:
		return strings.Contains(message, "OpenCode database not found") ||
			strings.Contains(message, "OpenCode SQLite reader unavailable")
	case contract.SourcePi:
		return strings.Contains(message, "No Pi sessions found")
	case contract.SourceGrokBuild:
		return strings.Contains(message, "No Grok Build sessions found")
	case contract.SourceDeepSeekHarness:
		return strings.Contains(message, "No DeepSeek Harness sessions found") ||
			strings.Contains(message, "This Node.js build lacks zstd support")
	case contract.SourceAntigravityCLI, contract.SourceAntigravity, contract.SourceAntigravityIDE:
		// A language server missing from the default install path means the
		// Antigravity app itself is not installed, which no run can fix by
		// retrying — so it stays "unavailable" even when the operator asked
		// for a hard failure on every source error. The spawn-ENOENT shape
		// stays inside the switch on purpose: it also matches a path the
		// client mangled, which strict mode is there to surface.
		return strings.Contains(message, "Antigravity SQLite reader unavailable") ||
			antigravitymeta.IsLanguageServerNotInstalled(message) ||
			(ignoreLanguageServerUnavailable &&
				antigravitymeta.IsUnavailableLanguageServerError(errors.New(message))) ||
			strings.Contains(message, "Antigravity conversations directory not found") ||
			strings.Contains(message, "No Antigravity conversations found")
	}
	return false
}
