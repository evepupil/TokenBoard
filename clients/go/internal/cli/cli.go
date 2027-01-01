// Package cli wires the tokenboard subcommands: argument/env parsing, the
// preview/sync/warm-hooks dispatch, and the exit-code contract
// (0 ok, 1 failure, 2 usage, 75 transient retry) the skill scripts mirror.
package cli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
	"unicode"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/adapters/claude"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/antigravitymeta"
	_ "github.com/MisonL/TokenBoard/clients/go/internal/collect/providers"
	antigravityprovider "github.com/MisonL/TokenBoard/clients/go/internal/collect/providers/antigravitycli"
	antigravityguiprovider "github.com/MisonL/TokenBoard/clients/go/internal/collect/providers/antigravitygui"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/providers/codex"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionusage"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
	"github.com/MisonL/TokenBoard/clients/go/internal/pricing"
	"github.com/MisonL/TokenBoard/clients/go/internal/redact"
	"github.com/MisonL/TokenBoard/clients/go/internal/selfupdate"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
	"github.com/MisonL/TokenBoard/clients/go/internal/upload"
	"github.com/MisonL/TokenBoard/clients/go/internal/urlorigin"
	"github.com/MisonL/TokenBoard/clients/go/internal/watermark"
)

// Exit codes. 75 is the "retry later" contract: a transient failure the
// launchd/systemd/schtasks wrapper may re-run, or a hook run whose upload is
// paused (its 0 would clear the source's queued signal and strand the
// snapshots).
//
// ExitUsage is deliberately 2, where the TS collector returns 1 for the same
// usage error. The TS CLI has a single failure code, so a usage error and a
// collection failure look alike there; here they do not. No consumer parses
// the number — the skill scripts only distinguish 0, 75 and "something else"
// — so the split is diagnostic, not a protocol difference. The exit codes
// that are a protocol (0, 1, 75) match the TS collector exactly.
const (
	ExitOK        = 0
	ExitFailure   = 1
	ExitUsage     = 2
	ExitTransient = collect.TransientSyncExitCode
)

// Env abstracts the process environment so tests can drive it.
type Env func(string) string

// Options is the parsed invocation.
type Options struct {
	Command         string
	Source          string
	Timezone        string
	Endpoint        string
	UploadToken     string
	Since           string
	Until           string
	HookMode        bool
	FailOnSourceErr bool
	// HomeDir is the user's home directory resolved once by dispatch. It is
	// not a CLI flag; collectAll forwards it so providers and the routing
	// ledger loaders share the same home seam.
	HomeDir string
	// EndpointOrigin is the normalized origin of Endpoint (urlorigin.Origin),
	// empty when no endpoint is configured. It is the routing state bucket key.
	EndpointOrigin string
}

// Run executes one CLI invocation and returns the process exit code.
func Run(args []string, stdout, stderr io.Writer) int {
	return runWithLookup(context.Background(), args, os.LookupEnv, stdout, stderr)
}

// RunWithEnv is Run with an injectable environment, for tests. An empty value
// counts as unset: the injected form cannot tell the two apart, and the
// process environment is the only place the distinction is available.
func RunWithEnv(ctx context.Context, args []string, env Env, stdout, stderr io.Writer) int {
	return runWithLookup(ctx, args, func(key string) (string, bool) {
		value := env(key)
		return value, value != ""
	}, stdout, stderr)
}

// lookupFunc reports a variable's value and whether it is set at all.
type lookupFunc func(string) (string, bool)

func runWithLookup(ctx context.Context, args []string, lookup lookupFunc, stdout, stderr io.Writer) int {
	// Every stderr line this process writes goes through the redactor: source
	// errors quote the paths they failed on, and those logs are long-lived
	// local files that get pasted into issues. The account segment is replaced;
	// file names below it stay for debugging.
	stderr = redact.Writer(stderr)
	env := func(key string) string {
		value, _ := lookup(key)
		return value
	}
	if len(args) == 0 {
		fmt.Fprintln(stderr, usageLine())
		return ExitUsage
	}
	switch args[0] {
	case "self-update":
		if len(args) > 1 && args[1] == "skill" {
			return runSelfUpdateSkill(args[2:], env, stdout, stderr)
		}
		return runSelfUpdate(args[1:], env, stdout, stderr)
	case "version":
		fmt.Fprintln(stdout, versionString())
		return ExitOK
	case "help", "-h", "--help":
		fmt.Fprintln(stdout, usageLine())
		return ExitOK
	}

	options, err := parseArgsWithLookup(args, env, lookup)
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return ExitUsage
	}
	// Providers report every unpriced model on every run; the sink folds those
	// into one line per provider when the run ends, the way the TS CLI does.
	sink := newPricingDiagnosticSink(stderr)
	defer sink.Flush()
	return dispatch(ctx, options, env, stdout, sink)
}

func dispatch(ctx context.Context, options Options, env Env, stdout, stderr io.Writer) int {
	// The hook warm mark is stamped with the run's start, not its end: the
	// scan is only guaranteed to cover files that existed when it began.
	startedAt := time.Now()
	home, err := os.UserHomeDir()
	if err != nil {
		// A missing home directory would silently turn the state dir into a
		// relative path — locks and cursors would land in the working
		// directory instead. Refuse instead.
		fmt.Fprintf(stderr, "Cannot resolve the home directory: %v\n", err)
		return ExitFailure
	}
	stateDir := state.ResolveDir(env, home)
	// The skill sets TOKENBOARD_SINCE_AUTO=1 only when it injected no date of its
	// own (no --since, env or config value). With the flag set, the persisted
	// delivery watermark replaces options.Since unconditionally — an explicit
	// user-supplied date keeps the flag unset, which is what makes it win.
	options = applyAutoSince(options, env, stateDir, startedAt)
	options.HomeDir = home
	if origin, originErr := cursorScopeFromEndpoint(options.Endpoint); originErr == nil {
		options.EndpointOrigin = origin
	}
	// The collector takes collector-run.lock itself through withRunLock below;
	// this flag is set by the *client's own recursion* (the skill's sync wrapper
	// passes it through, and the TS CLI sets it the same way when it re-enters
	// runCollectorCli under withCursorLock). It is not the hook wrapper: the hook
	// wrapper holds the coordinator lock, a different file. Without the flag the
	// inner call would wait out the outer call's own hold and time out.
	lockHeld := env("TOKENBOARD_COLLECTOR_LOCK_HELD") == "1"
	runLocked := func(body func(Env) int) int {
		if lockHeld {
			return body(env)
		}
		return withRunLock(stateDir, stderr, env, body)
	}

	switch options.Command {
	case "warm-hooks":
		return runLocked(func(runEnv Env) int {
			// The TS collector advances the hook cursors' high-water mark after
			// a full scan so the next hook run does not rescan the whole tree.
			// Only the two hook-installed sources have a cursor to warm; the
			// others are reported (the TS JSON lists every expanded source)
			// but left untouched.
			sources := expandWarmHookSources(options.Source)
			// The routing lock gate covers this command too: a high-water mark
			// claims a scan this run never did, and a later hook would then skip
			// the very files the lock holder is still writing names for
			// (spec L204, 17th round P3).
			gated := false
			endpointOrigin := routingEndpointOrigin(options)
			if contains(sources, string(contract.SourceClaudeCode)) &&
				claudeYieldsForUnverifiedLock(options, runEnv, stateDir, endpointOrigin) {
				sources = without(sources, string(contract.SourceClaudeCode))
				recordLockBusyDiagnostics(stateDir, options, endpointOrigin)
				fmt.Fprintln(stderr, "TokenBoard routing: claude-code warm skipped, this run does not hold the collector lock")
				gated = true
			}
			if err := warmHookCursors(sources, stateDir, startedAt, options, runEnv, "all", "", stderr); err != nil {
				fmt.Fprintln(stderr, err.Error())
				return ExitFailure
			}
			payload, _ := json.MarshalIndent(map[string]any{"warmed": sources}, "", "  ")
			fmt.Fprintln(stdout, string(payload))
			if gated {
				return ExitTransient
			}
			return ExitOK
		})
	case "routing-status":
		// Read-only: this command prints the stage-1 terminal block and never
		// takes the collector lock, writes routing state or writes diagnostics.
		return runRoutingStatus(ctx, options, env, stateDir, stdout, stderr)
	case "preview":
		// Same reason as sync: the pricing catalogue refresh must not paginate
		// while the collector lock is held (see prewarmPricing).
		prewarmPricing(options, env, stateDir, stderr)
		return runLocked(func(runEnv Env) int {
			outcome, abortErr := collectAll(ctx, options, runEnv, stateDir, "", stderr)
			if abortErr != nil {
				fmt.Fprintln(stderr, abortErr.Error())
				return ExitFailure
			}
			snapshots := outcome.snapshots
			if snapshots == nil {
				snapshots = []contract.Snapshot{}
			}
			payload, _ := json.MarshalIndent(snapshots, "", "  ")
			fmt.Fprintln(stdout, string(payload))
			if collectionFailed(outcome, options) {
				fmt.Fprintf(stderr, "One or more sources failed: %s\n", formatSourceFailures(outcome.failures))
				return ExitFailure
			}
			return ExitOK
		})
	case "sync":
		return runSync(ctx, options, env, stateDir, startedAt, stdout, stderr, runLocked)
	default:
		fmt.Fprintf(stderr, "unknown command %q\n", options.Command)
		return ExitUsage
	}
}

// collectorLockTokenEnv carries the lock owner token to child invocations of
// the collector (the skill's sync wrapper re-enters with
// TOKENBOARD_COLLECTOR_LOCK_HELD=1). The routing lock gate compares it with
// the on-disk owner token before letting a source run under an inherited lock.
const collectorLockTokenEnv = "TOKENBOARD_COLLECTOR_LOCK_TOKEN"

// withRunLock serializes the command on collector-run.lock. The TS CLI takes
// this lock for all three commands, not just sync, so a preview cannot race
// a running sync's cursor writes.
//
// Callers of sync and preview warm the pricing catalogue (prewarmPricing)
// before this lock is acquired: the catalogue refresh paginates the network
// and must not eat the 35s wait below.
func withRunLock(stateDir string, stderr io.Writer, env Env, body func(Env) int) int {
	lock, err := state.Acquire(filepath.Join(stateDir, "collector-run.lock"), 35*time.Second)
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return ExitFailure
	}
	if lock == nil {
		// Held by a long scan: defer, do not fail. A plain failure is what the
		// coordinator treats as "this source lost", so it cleared the queued
		// signal and scheduled no retry. The literal stays the TS collector's
		// because the skill's dual-run harness classifies it as busy.
		fmt.Fprintln(stderr, "TokenBoard collector lock timed out")
		return ExitTransient
	}
	defer func() { _ = lock.Release() }()
	ownedEnv := func(key string) string {
		if key == collectorLockTokenEnv {
			return lock.Owner.Token
		}
		return env(key)
	}
	return body(ownedEnv)
}

// verifiedCollectorLock reports whether this run can prove it holds
// collector-run.lock. withRunLock overlays the token of the lock it acquired, so a
// run that took the lock itself always matches. A caller that only *declares* the
// lock held (TOKENBOARD_COLLECTOR_LOCK_HELD=1 — the skill's sync wrapper re-entry)
// has to hand the on-disk owner token through as well: the flag alone is an
// environment claim with no producer behind it, and honouring it blind is how two
// writers would race the routing tables (spec L204). A missing token, a lock file
// that is gone or unreadable, and a token that is not the owner's all mean the
// same thing: not proven held.
//
// Today the skill tree sets TOKENBOARD_COLLECTOR_LOCK_HELD only by forwarding an
// inherited value it never produces (sync.mjs re-entry), so no real run reaches the
// mismatch branch and no install starts deferring because of this gate. If a wrapper
// ever begins to set it, it must pass the owner token in the same call: without the
// token, every claude-code round on a machine that has ever renamed yields and exits
// ExitTransient without uploading, which is the fail-safe direction but a loud one.
func verifiedCollectorLock(stateDir string, env Env) bool {
	token := env(collectorLockTokenEnv)
	if token == "" {
		return false
	}
	owner, err := readCollectorLockOwner(stateDir)
	if err != nil || owner.Token == "" {
		return false
	}
	return owner.Token == token
}

// readCollectorLockOwner reads the owner record out of collector-run.lock. The
// state package owns the lock's lifecycle and exposes no reader for a lock this
// process did not take, so the CLI decodes the record it was handed; it never
// writes one. LockOwner is its exported shape, so the field names stay in step.
func readCollectorLockOwner(stateDir string) (state.LockOwner, error) {
	var owner state.LockOwner
	if stateDir == "" {
		return owner, errors.New("no state directory")
	}
	data, err := os.ReadFile(filepath.Join(stateDir, "collector-run.lock"))
	if err != nil {
		return owner, err
	}
	if err := json.Unmarshal(data, &owner); err != nil {
		return owner, err
	}
	return owner, nil
}

// routingEverEnabled reports whether this machine has renaming to protect: the
// activation marker on disk, or any decision entry in routing.json. It goes
// through the routing package's own read rather than a hand-parsed file, because
// "has decisions" is an entry-level question — materialized empty buckets keep the
// structural keys present forever (spec L204, 16th round P1).
//
// A damaged read counts as enabled. state-lost and state-unreadable are exactly the
// machines whose delivered names must not be rewritten by a second writer, and a
// gate that skipped them would take the fail-closed read and pair it with the
// fail-open decision.
func routingEverEnabled(stateDir, endpointOrigin string) bool {
	_, _, outcome, err := routing.LoadState(stateDir, endpointOrigin)
	if err != nil {
		return true
	}
	return outcome.Class != routing.StateFirstEnable
}

// claudeYieldsForUnverifiedLock is the gate decision for one command. Only the
// commands that write routing state are gated: preview and routing-status are the
// read-only surfaces and must keep their claude output (spec L204, 16th round P3).
// A machine that never enabled renaming keeps the current passthrough meaning of
// TOKENBOARD_COLLECTOR_LOCK_HELD, so no existing install starts deferring.
//
// "Enabled" has two shapes, and both need the lock. A machine with routing state
// on disk (marker or decisions) has renaming to protect. A machine with the switch
// on but no state yet is in its first-enable round: routingEverEnabled reads it as
// first-enable, and that is exactly the round that would produce this machine's
// first renames — spec L204 wants every rename under collector-run.lock, the first
// one included. The switch read passes no warn: warning about a typo is the
// provider's job (collect.RoutingEnabled with a warn func), not the gate's.
func claudeYieldsForUnverifiedLock(options Options, env Env, stateDir, endpointOrigin string) bool {
	switch options.Command {
	case "sync", "warm-hooks":
	default:
		return false
	}
	if verifiedCollectorLock(stateDir, env) {
		return false
	}
	return collect.RoutingEnabled(env, nil) || routingEverEnabled(stateDir, endpointOrigin)
}

// routingEndpointOrigin is the routing bucket key for a run: the origin the caller
// resolved, else the configured endpoint reduced to its origin.
//
// syncLocked validates the sync endpoint before it gets here (an invalid URL must
// abort the run, not collect with an empty routing bucket), so an unparseable
// endpoint only reaches this from a non-sync command or a direct caller. Those
// treat it as unset: routing is read-only outside sync anyway, so there is no
// bucket to key.
func routingEndpointOrigin(options Options) string {
	if options.EndpointOrigin != "" {
		return options.EndpointOrigin
	}
	if origin, err := cursorScopeFromEndpoint(options.Endpoint); err == nil {
		return origin
	}
	return ""
}

// routingDiagnosticsKey picks the bucket a run reports diagnostics under: the
// endpoint it targets, or the origin already normalized for it when the command
// resolved no endpoint at all.
func routingDiagnosticsKey(options Options, endpointOrigin string) string {
	if endpoint := strings.TrimSpace(options.Endpoint); endpoint != "" {
		return endpoint
	}
	return endpointOrigin
}

// recordLockBusyDiagnostics files the gate's own yield. There is no round to
// report — the provider never ran — so the routing package's writer carries the
// single counter, merged into whatever earlier rounds filed (spec L195, L204).
// Like the round report it is not gated by TOKENBOARD_ROUTING_DIAGNOSTICS, for the
// reason written out on recordRoundDiagnostics.
func recordLockBusyDiagnostics(stateDir string, options Options, endpointOrigin string) {
	diagnostics := routing.NewDiagnostics()
	diagnostics.AddCount(routing.CounterLockBusy, 1)
	_ = routing.WriteDiagnostics(stateDir, routingDiagnosticsKey(options, endpointOrigin),
		*diagnostics, options.HookMode, time.Now())
}

func runSync(
	ctx context.Context, options Options, env Env, stateDir string,
	startedAt time.Time, stdout, stderr io.Writer, runLocked func(func(Env) int) int,
) int {
	missing := requiredSyncConfig(options)
	if len(missing) > 0 {
		fmt.Fprintf(stderr, "Missing required config for sync: %s\n", strings.Join(missing, ", "))
		return ExitFailure
	}
	// The token travels on every request; a plain-http endpoint leaks it and the
	// usage data. Loopback stays allowed for the local dev server.
	if err := assertSecureEndpoint(options.Endpoint); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return ExitFailure
	}
	prewarmPricing(options, env, stateDir, stderr)
	return runLocked(func(runEnv Env) int {
		return syncLocked(ctx, options, runEnv, stateDir, startedAt, stdout, stderr)
	})
}

// prewarmPricing runs the pricing catalogue refresh ahead of withRunLock.
// The refresh paginates the model-pricing endpoint when the cache is stale
// (measured 11 pages / ~25s on the production catalogue, and up to two passes
// when the server expires a cursor mid-pass, bounded by PaginationBudget). Done
// inside the lock body it would consume the 35s collector-run.lock wait and
// turn a concurrent hook into a lock timeout; prepared here first, the provider
// prepares inside the lock hit pricing.Prepare's in-process memo and skip
// LoadCatalogue entirely.
//
// Only the sources that call pricing.Prepare inside their Collect read the
// catalogue while holding the lock: claude-code, codex, deepseek-harness and
// the ccusage tool family (contract.CcusageToolSources). A run whose selected
// sources are none of those (grok-build, pi, opencode, the antigravity family)
// never prepared pricing before the prewarm existed, and it still must not
// prewarm on its behalf: no network pagination, no dynamic-config write and no
// extra stderr narration. (The daily sync tail's routing diagnostics still
// read the catalogue offline through pricing.ReadOnlyPrepare, hook mode forced,
// independent of this gate.) The gate reads the same
// expandSources(options.Source, options.HookMode) list that collectAll uses,
// so it narrows exactly with the run (hook-mode "all" is claude-code+codex,
// both pricing sources, so a hook run keeps its offline cache read).
//
// It uses the same PrepareInput the four pricing providers pass (claude-code,
// codex, deepseek-harness, ccusagetool): the current env's endpoint, hook mode
// and explicit config, the resolved state directory, no fetcher and no Now (the
// memo key includes both, so a value here would miss the memo and re-fetch in
// the lock). The stderr narration is forwarded only when an endpoint is
// configured, matching the providers' pricingStderr rule.
//
// The result and any error are deliberately discarded: a failed prewarm leaves
// the providers' own Prepare to report or fall back exactly as before, and it
// cannot change the command's exit code. Hook mode resolves the catalogue
// offline (cache or bundled static, no network), so for a hook-mode run the
// gated call is a cache read and stays in place.
//
// The state directory is vetted with state.EnsurePrivateDir first, the same
// guard state.Acquire would apply a moment later: pricing writes the cache and
// the dynamic config with a plain MkdirAll that follows symlinks, and running
// ahead of the lock must not let a refused state directory (link, reparse
// point, group/world accessible) be written through before withRunLock
// reports it.
func prewarmPricing(options Options, env Env, stateDir string, stderr io.Writer) {
	if !sourcesConsumePricing(expandSources(options.Source, options.HookMode)) {
		return
	}
	if err := state.EnsurePrivateDir(stateDir); err != nil {
		return
	}
	endpoint := strings.TrimSpace(env("TOKENBOARD_ENDPOINT"))
	var pricingStderr func(string)
	if endpoint != "" {
		pricingStderr = func(line string) { fmt.Fprintln(stderr, line) }
	}
	_, _ = pricing.Prepare(pricing.PrepareInput{
		Endpoint:       endpoint,
		StateDir:       stateDir,
		HookMode:       env("TOKENBOARD_HOOK_MODE") == "1",
		ExplicitConfig: env("TOKENBOARD_CCUSAGE_CONFIG"),
		Stderr:         pricingStderr,
	})
}

// sourcesConsumePricing reports whether any of the selected sources reads the
// pricing catalogue inside its provider Collect (pricing.Prepare): claude-code,
// codex, deepseek-harness and the twelve ccusage tool sources do; grok-build,
// pi, opencode and the antigravity family never prepare pricing.
func sourcesConsumePricing(sources []contract.Source) bool {
	tools := contract.CcusageToolSources()
	for _, source := range sources {
		switch source {
		case contract.SourceClaudeCode, contract.SourceCodex, contract.SourceDeepSeekHarness:
			return true
		}
		if contains(tools, source) {
			return true
		}
	}
	return false
}

// uploadConfigFor builds the uploader configuration. Kept as one function so the
// env-to-Config wiring is pinned by a test: deleting the switch here used to keep
// every test green because the helper and the uploader were each tested alone.
func uploadConfigFor(options Options, env Env) upload.Config {
	return upload.Config{
		Endpoint:    options.Endpoint,
		UploadToken: options.UploadToken,
		// Opt-in, and off until the server-side row outcomes have a week of
		// delivery evidence: /check is skipped, every row is posted, and the
		// ingest response's `same` count keeps the skipped reporting identical.
		SkipSnapshotCheck: skipSnapshotCheckEnv(env),
		// What the device page shows next to the installation. The version is the
		// one stamped into this binary; the type is what the skill recorded.
		ClientVersion: Version,
		ClientType:    clientTypeEnv(env),
	}
}

// skipSnapshotCheckEnv reads the opt-in switch once, so the env name and the
// exact value live in one place the tests can pin.
func skipSnapshotCheckEnv(env Env) bool {
	return env("TOKENBOARD_SKIP_SNAPSHOT_CHECK") == "1"
}

// clientTypeEnv reads the install channel the skill records. Only the two known
// values are forwarded; anything else is omitted rather than sent as fact.
func clientTypeEnv(env Env) string {
	switch value := env("TOKENBOARD_CLIENT_TYPE"); value {
	case "binary", "git":
		return value
	}
	return ""
}

func syncLocked(
	ctx context.Context, options Options, env Env, stateDir string,
	startedAt time.Time, stdout, stderr io.Writer,
) int {
	cursorScope, err := cursorScopeFromEndpoint(options.Endpoint)
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return ExitFailure
	}
	// The TS collector prints per-phase durations next to the upload result,
	// and the skill's notify forwards them into the coordinator run record.
	// Go's providers fold cursor scanning and the ccusage calls into one
	// collection, so the phases it can attribute honestly are collect, upload
	// and cursorAck; the names travel as-is and are additive.
	timings := map[string]int64{}
	phaseStarted := time.Now()
	outcome, abortErr := collectAll(ctx, options, env, stateDir, cursorScope, stderr)
	// Deferred hook cursors hold the Claude session scan lock until they are
	// committed or closed. A handle not committed by the caller (including
	// every error/early return below) must release the lock without writing.
	defer func() {
		for _, handle := range outcome.routingHandles {
			_ = handle.Close()
		}
	}()
	timings["collect"] = elapsedMillis(phaseStarted)
	if abortErr != nil {
		fmt.Fprintln(stderr, abortErr.Error())
		return ExitFailure
	}
	shouldFailForSourceErrors := collectionFailed(outcome, options)

	if pausedUntil, paused := upload.IsPaused(stateDir, options.Source, time.Now()); paused {
		fmt.Fprintf(stderr,
			"TokenBoard upload paused until %s after repeated non-transient failures; collected snapshots remain queued in the cursor\n",
			pausedUntil)
		if shouldFailForSourceErrors {
			return ExitFailure
		}
		// The pause branch returns before the write point, so the only yields it
		// can be handed are the ones collect produced (lock-busy). They still mean
		// "this run did not deliver", which is the transient answer (spec L204).
		if len(outcome.yielded) > 0 {
			return ExitTransient
		}
		// A hook run's 0 means "this source is covered", and the coordinator
		// clears its queued signal on that. Nothing was uploaded, so the
		// transient code is the honest answer: defer, schedule the retry, and
		// leave the snapshots queued in the cursor.
		if options.HookMode {
			return ExitTransient
		}
		return ExitOK
	}

	// The routing state write lands before the upload: a run that delivered rows
	// whose routing keys were never filed would let a later round rename under a
	// name the server has no record of (spec L154, L203). A failed write yields
	// claude-code alone, and a failed cursor commit drops the whole round.
	if abortUpload := writeRoutingStateBeforeUpload(stateDir, options, &outcome, time.Now(), stderr); abortUpload {
		// A failure the run was asked to fail on still wins over the abort, the same
		// ordering the paused branch, the empty-payload yield and the tail use: the
		// planned sync sets TOKENBOARD_FAIL_ON_SOURCE_ERROR=1 and must not see a
		// transient code in place of the failure it asked to be told about.
		if shouldFailForSourceErrors {
			fmt.Fprintf(stderr, "One or more sources failed: %s\n", formatSourceFailures(outcome.failures))
			return ExitFailure
		}
		return ExitTransient
	}
	if len(outcome.snapshots) == 0 && len(outcome.yielded) > 0 {
		// Nothing is left to send. Uploading anyway would post the empty
		// keep-alive batch and clear this source's backoff for a run that
		// delivered nothing (spec L204, 10th round P3).
		if shouldFailForSourceErrors {
			fmt.Fprintf(stderr, "One or more sources failed: %s\n", formatSourceFailures(outcome.failures))
			return ExitFailure
		}
		return ExitTransient
	}

	config := uploadConfigFor(options, env)
	phaseStarted = time.Now()
	result, uploadErr := upload.UploadSnapshots(ctx, config, outcome.snapshots, nil)
	timings["upload"] = elapsedMillis(phaseStarted)
	if uploadErr == nil {
		if err := upload.RecordSuccess(stateDir, options.Source); err != nil {
			fmt.Fprintf(stderr, "TokenBoard upload backoff could not be cleared: %s\n", upload.Summarize(err))
		}
		// The recorded server floor covers this source no more: a delivered upload is
		// the recovery signal, and leaving the entry would keep the retry chain waiting
		// for a window that has already reopened.
		if err := upload.ClearDeferral(stateDir, options.Source); err != nil {
			fmt.Fprintf(stderr, "TokenBoard upload deferral could not be cleared: %s\n", upload.Summarize(err))
		}
	} else {
		// The server's own floor outlives this run: the in-process retry only slept five
		// seconds of it. Recording is best-effort and never replaces the upload error.
		if retryAfter, ok := upload.ReadRetryAfter(uploadErr); ok {
			if recorded, deferralErr := upload.RecordDeferral(stateDir, options.Source, retryAfter, upload.Summarize(uploadErr), time.Now()); deferralErr != nil {
				fmt.Fprintf(stderr, "TokenBoard upload deferral could not be recorded: %s\n", upload.Summarize(deferralErr))
			} else {
				fmt.Fprintf(stderr, "TokenBoard upload: server asked for a retry no earlier than %s\n", recorded.ResumeNotBefore)
			}
		}
		if !collect.IsTransientNetworkError(uploadErr) {
			// The backoff bookkeeping must not replace the original upload error:
			// if recording the failure itself fails (disk full, permissions), say
			// so and keep classifying the one that actually failed the sync.
			recorded, recordErr := upload.RecordFailure(stateDir, options.Source, uploadErr, time.Now())
			if recordErr != nil {
				fmt.Fprintf(stderr, "TokenBoard upload failure could not be recorded: %s\n",
					upload.Summarize(recordErr))
			} else {
				suffix := ""
				if recorded.PausedUntil != "" {
					suffix = fmt.Sprintf("; pausing uploads until %s", recorded.PausedUntil)
				}
				fmt.Fprintf(stderr, "TokenBoard upload failed (%d consecutive non-transient failures%s)\n",
					recorded.ConsecutiveFailures, suffix)
			}
		}
		// The TS collector prints the failure itself before classifying it;
		// keep that so the scheduled runner's log names the cause. URLs are
		// reduced to their origin: the scheduled log is long-lived and a
		// transport error's full URL may carry query parameters.
		fmt.Fprintln(stderr, upload.RedactURLs(uploadErr.Error()))
		return classifyFailure(uploadErr, options, env)
	}

	phaseStarted = time.Now()
	if err := acknowledgeUploadCursors(stateDir, outcome, result, options, cursorScope, env); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return ExitFailure
	}
	timings["cursorAck"] = elapsedMillis(phaseStarted)
	// Advance the delivery watermark after the acknowledgement: the snapshots it
	// is derived from are the ones that reached the server. A failed write only
	// costs the next run a wider window, so it is reported, not fatal.
	if err := recordDeliveredWatermarks(stateDir, outcome, result, options, time.Now()); err != nil {
		fmt.Fprintf(stderr, "TokenBoard delivery watermark could not be recorded: %v\n", err)
	}
	// The high-water mark claims a full scan covered everything up to the run's
	// start; only the runs that actually did (unbounded, not hook mode) may
	// advance it.
	if err := warmHookCursors(sourceNames(outcome.collectedSources), stateDir, startedAt, options, env,
		options.Since, options.Until, stderr); err != nil {
		fmt.Fprintln(stderr, err.Error())
		return ExitFailure
	}

	// Only surfaces when something was actually dropped, so a clean run's payload
	// keeps the shape the TS collector prints. Each dropped row is named the way
	// the TS uploader reports it — the count alone leaves the operator guessing
	// which date was outside the window.
	if result.RejectedUsageDates > 0 {
		for index, rejected := range result.Rejected {
			if index == 10 {
				break
			}
			fmt.Fprintf(stderr,
				"TokenBoard upload: dropping %s %s with usageDate %s (%s); the server rejects any batch containing it\n",
				rejected.Snapshot.Source, rejected.Snapshot.Model, rejected.Snapshot.UsageDate, rejected.Issue)
		}
		if result.RejectedUsageDates > 10 {
			fmt.Fprintf(stderr, "TokenBoard upload: %d more snapshots dropped for the same reason\n",
				result.RejectedUsageDates-10)
		}
	}
	// Blocked rows are pending, not lost: they stay in the cursor for a later
	// run. One aggregate line, codes only — the blocking row's values belong
	// to the local session files, not to a log.
	if len(result.Blocked) > 0 {
		counts := map[string]int{}
		for _, blocked := range result.Blocked {
			counts[blocked.Code]++
		}
		codes := make([]string, 0, len(counts))
		for code := range counts {
			codes = append(codes, code)
		}
		sort.Strings(codes)
		parts := make([]string, 0, len(codes))
		for _, code := range codes {
			parts = append(parts, fmt.Sprintf("%s x%d", code, counts[code]))
		}
		fmt.Fprintf(stderr, "TokenBoard upload: %d snapshot(s) blocked by server validation: %s; they stay pending\n",
			len(result.Blocked), strings.Join(parts, ", "))
	}
	// A withheld row reached the server but was not written, and nothing on the
	// row says it is already there: it stays pending like a blocked row. `stale`
	// means the server already holds a row for that key stamped with a newer
	// collectedAt than the one just sent, which a correct clock neither causes
	// nor rules out — so the report names the stuck keys and pairs each with the
	// clock reading from the batch response that classified it, turning "some
	// newer row exists" into a claim about this machine that the operator can
	// act on. Stale rows are named individually with the same three fields the
	// rejected-rows report above already prints to this log; the values are
	// sanitized because they come from local files.
	if len(result.Withheld) > 0 {
		reportWithheldOutcomes(stderr, result.Withheld)
	}
	payloadFields := map[string]any{
		"upserted": result.Upserted,
		"skipped":  result.Skipped,
		"timings":  timings,
	}
	if result.RejectedUsageDates > 0 {
		payloadFields["rejectedUsageDates"] = result.RejectedUsageDates
	}
	payload, _ := json.MarshalIndent(payloadFields, "", "  ")
	fmt.Fprintln(stdout, string(payload))
	// Stage-1 routing detection rides the daily sync tail and never the hook
	// path; its failures are diagnostics only and cannot change this exit code.
	if !options.HookMode {
		recordRoutingDiagnostics(ctx, options, env, stateDir, time.Now(), stderr)
	}
	if shouldFailForSourceErrors {
		fmt.Fprintf(stderr, "One or more sources failed: %s\n", formatSourceFailures(outcome.failures))
		return ExitFailure
	}
	// A source yielded this run (routing state unwritable): the rows it would have
	// delivered are still queued, so the retry chain has to run again (spec L217).
	if len(outcome.yielded) > 0 {
		return ExitTransient
	}
	return ExitOK
}

// elapsedMillis reports a phase duration the way the TS phase timings do:
// rounded to whole milliseconds and never negative.
func elapsedMillis(start time.Time) int64 {
	elapsed := time.Since(start).Milliseconds()
	if elapsed < 0 {
		return 0
	}
	return elapsed
}

// maxReportedStaleRows bounds how many withheld rows the report names. The
// point is to identify WHICH keys are stuck — enough rows to tell a race from
// the pending-retry rotation — without letting one bad run bury the sync log.
const maxReportedStaleRows = 10

// reportWithheldOutcomes narrates the rows the server did not write.
//
// A `stale` row means the server holds a newer measurement for that key. The
// status alone leaves the operator guessing: which keys, and whether this
// machine's clock explains it. So the report names the rows (source, date,
// model and the timestamp that was sent) and, per row, says what the clock
// measurement from the response that classified it supports. An in-sync clock
// rules out a large clock fault; it does not say what did write the newer row,
// and the report does not pretend to.
//
// The row values are aggregate identifiers, not conversation content, and the
// rejected-rows report above already prints the same three fields to this same
// log with the same 10-row cap. They are still sanitized: a model name comes
// from a local session file and could otherwise forge log lines.
func reportWithheldOutcomes(stderr io.Writer, withheld []upload.WithheldSnapshot) {
	counts := map[string]int{}
	// Status is a server-supplied string (an unrecognized future value is kept
	// verbatim), so strip anything that could forge log lines before it reaches
	// the sync log.
	for _, row := range withheld {
		counts[sanitizeOutcomeStatus(row.Status)]++
	}
	statuses := make([]string, 0, len(counts))
	for status := range counts {
		statuses = append(statuses, status)
	}
	sort.Strings(statuses)
	parts := make([]string, 0, len(statuses))
	for _, status := range statuses {
		parts = append(parts, fmt.Sprintf("%s x%d", status, counts[status]))
	}
	fmt.Fprintf(stderr, "TokenBoard upload: %d snapshot(s) not written by the server: %s; they stay pending\n",
		len(withheld), strings.Join(parts, ", "))
	if counts["stale"] == 0 {
		return
	}
	reportStaleRows(stderr, withheld)
	reportStaleCause(stderr, withheld, countStaleRows(withheld))
}

// reportStaleRows names the withheld rows that came back stale, bounded so the
// sync log stays readable.
func reportStaleRows(stderr io.Writer, withheld []upload.WithheldSnapshot) {
	named := 0
	for _, row := range withheld {
		if sanitizeOutcomeStatus(row.Status) != "stale" {
			continue
		}
		if named == maxReportedStaleRows {
			break
		}
		named++
		fmt.Fprintf(stderr, "TokenBoard upload: stale row %s %s %s collectedAt=%s\n",
			sanitizeLogValue(string(row.Snapshot.Source)),
			sanitizeLogValue(row.Snapshot.UsageDate),
			sanitizeLogValue(row.Snapshot.Model),
			sanitizeLogValue(row.Snapshot.CollectedAt))
	}
	if total := countStaleRows(withheld); total > named {
		fmt.Fprintf(stderr, "TokenBoard upload: %d more stale row(s) not listed\n", total-named)
	}
}

func countStaleRows(withheld []upload.WithheldSnapshot) int {
	total := 0
	for _, row := range withheld {
		if sanitizeOutcomeStatus(row.Status) == "stale" {
			total++
		}
	}
	return total
}

// staleDeviceAttribution is the one thing a stale verdict pins down about the
// writer. The server keys rows by (user, device, source, date, model) and the
// device id comes from the upload token's own row, so a different device id
// means a different key and cannot have written this row — but a rotated token
// keeps the device id with a new hash, and a copied token shares it.
const staleDeviceAttribution = "the newer row came from another upload bound to this same device id: another installation or a rotated token on this device, or a copy of this token on another machine"

// reportStaleCause says what each stale row's clock measurement supports. Rows
// are grouped by the verdict of the reading the response that classified them
// carried: a run can upload several batches minutes apart, and borrowing one
// batch's reading for another batch's rows would state a fact nobody measured.
// Each group prints once, with its own row count and the range of the numbers
// its rows actually measured. totalStale is the number of stale rows in the
// run, so the in-band line can say which rows the capped listing covers.
func reportStaleCause(stderr io.Writer, withheld []upload.WithheldSnapshot, totalStale int) {
	type groupKey struct {
		known   bool
		verdict upload.ClockVerdict
	}
	groups := map[groupKey]*staleCauseGroup{}
	for _, row := range withheld {
		if sanitizeOutcomeStatus(row.Status) != "stale" {
			continue
		}
		key := groupKey{known: row.Clock.Known, verdict: row.Clock.Verdict()}
		group := groups[key]
		if group == nil {
			group = &staleCauseGroup{}
			groups[key] = group
		}
		group.record(row.Clock)
	}
	datesTail := ". The usage dates the rows cover are listed above"
	if listed := min(totalStale, maxReportedStaleRows); listed < totalStale {
		datesTail = fmt.Sprintf(". The usage dates the rows cover are listed above for %d of %d stale rows", listed, totalStale)
	}
	// Most actionable first: a slow clock is the one direction that produces a
	// stale verdict, then the provably-fast case (a clock fault, but not one
	// that can cause this), then the unmeasurable band, then readings that
	// could not be made at all.
	for _, key := range []groupKey{
		{known: true, verdict: upload.ClockLocalBehind},
		{known: true, verdict: upload.ClockLocalAhead},
		{known: true, verdict: upload.ClockInBand},
		{known: false, verdict: upload.ClockInBand},
	} {
		group := groups[key]
		if group == nil {
			continue
		}
		fmt.Fprintln(stderr, staleCauseLine(key.known, key.verdict, group, datesTail))
	}
}

// staleCauseGroup collects the stale rows of one verdict, keeping the range of
// the numbers the line will print. A run can upload several batches minutes
// apart, so the readings inside a verdict need not be equal; printing one
// row's skew and resolution as the whole group's would state a threshold the
// slower rows did not measure.
type staleCauseGroup struct {
	count   int
	skewMin time.Duration
	skewMax time.Duration
	resMin  time.Duration
	resMax  time.Duration
}

func (g *staleCauseGroup) record(clock upload.ServerClock) {
	g.count++
	if !clock.Known {
		return
	}
	skew := clock.Local.Sub(clock.Server)
	resolution := clock.Resolution()
	if g.count == 1 {
		g.skewMin, g.skewMax = skew, skew
		g.resMin, g.resMax = resolution, resolution
		return
	}
	if skew < g.skewMin {
		g.skewMin = skew
	}
	if skew > g.skewMax {
		g.skewMax = skew
	}
	if resolution < g.resMin {
		g.resMin = resolution
	}
	if resolution > g.resMax {
		g.resMax = resolution
	}
}

// staleCauseLine is one verdict group's sentence. datesTail describes what the
// capped row listing above covers; only the in-band branch points at it.
func staleCauseLine(known bool, verdict upload.ClockVerdict, group *staleCauseGroup, datesTail string) string {
	prefix := fmt.Sprintf("TokenBoard upload: %d stale row(s): ", group.count)
	if !known {
		// Scoped to the rows' own responses: another batch in the same run
		// may have carried a usable Date header, so the line must not claim
		// the whole run lacked one.
		return prefix + "the server holds a newer collectedAt than the rows just sent and the responses that reported these rows carried no usable server Date header, so the clock could not be checked — check this machine's clock and timezone settings; " + staleDeviceAttribution
	}
	skewText := signedSecondsSpan(group.skewMin, group.skewMax)
	resolutionText := durationSpan(group.resMin, group.resMax)
	switch verdict {
	case upload.ClockLocalBehind:
		// The reading's error is one-signed (it can only inflate the skew
		// toward "ahead"), so a reading this far behind proves the fault with
		// no latency allowance — and a stale verdict is exactly what a clock
		// running behind produces. The reading's latency adds to the true
		// offset rather than shaving it, so |skew| is the fault's floor, and
		// the magnitudes differ per row (different batches, different links):
		// print both as lower bounds / ranges so no row overstates what it
		// measured.
		return fmt.Sprintf("%sthe server holds a newer collectedAt than the rows just sent and this machine's clock reads at least about %s behind the server's — check this machine's clock and timezone settings; %s",
			prefix, durationSpan(-group.skewMax, -group.skewMin), staleDeviceAttribution)
	case upload.ClockLocalAhead:
		// A fast clock is a real clock fault, but it cannot produce a stale
		// verdict: the server clamps a future collectedAt to its own receipt
		// time. The advice must not send the operator to fix the clock as if
		// that explained the stuck rows.
		//
		// The threshold proves the true offset exceeds the base band, not the
		// (wider) resolution, so name the band.
		return fmt.Sprintf("%sthe server holds a newer collectedAt than the rows just sent and this machine's clock runs ahead of the server's by more than the measurement band (skew %s, resolution %s) — a fast clock cannot cause this verdict, because the server clamps a future collectedAt to its own receipt time; %s",
			prefix, skewText, resolutionText, staleDeviceAttribution)
	default:
		// The skew stays inside what the Date header's truncation and the
		// measured round trip can manufacture. That excludes a clock fault
		// larger than the resolution — but a smaller difference cannot be
		// measured here and cannot be excluded as the thing that decided a
		// close race, so the message must claim only the exclusion the
		// measurement supports. When the rows' resolutions differ, the claim
		// stays per-row; a single resolution is stated once for the group.
		claim := "a clock fault larger than the resolution is excluded"
		if resolutionText != durationSpanSingle(group.resMin) {
			claim = "a clock fault larger than each row's resolution is excluded"
		}
		return fmt.Sprintf("%sthe server holds a newer collectedAt for these rows than the one just sent, and this machine's clock is within the measured resolution of the server's (skew %s, resolution %s) — %s, but a smaller difference cannot be measured here and can still decide a close race; %s%s",
			prefix, skewText, resolutionText, claim, staleDeviceAttribution, datesTail)
	}
}

// durationSpan prints one duration when the two endpoints round to the same
// value, and "low to high" when they differ.
func durationSpan(min, max time.Duration) string {
	low := durationText(min)
	high := durationText(max)
	if low == high {
		return low
	}
	return low + " to " + high
}

// durationText formats a duration with one decimal for the log line, so a
// group's range reads with the same precision at both ends.
func durationText(value time.Duration) string {
	return fmt.Sprintf("%.1fs", value.Round(100*time.Millisecond).Seconds())
}

func durationSpanSingle(value time.Duration) string {
	return durationText(value)
}

func signedSecondsSpan(min, max time.Duration) string {
	low := fmt.Sprintf("%+.2fs", min.Seconds())
	high := fmt.Sprintf("%+.2fs", max.Seconds())
	if low == high {
		return low
	}
	return low + " to " + high
}

// maxLoggedValueRunes is the contract's own model-name bound
// (contract.MaxUsageModelNameLength, 160 UTF-16 units). Values that fit it are
// printed whole; the ellipsis budget belongs only to values that exceed it, so
// a legal 160-rune name is never marked as cut.
const maxLoggedValueRunes = 160

// sanitizeLogValue neutralizes a value that reaches the log from a local file or
// from the server. Line-breaking and escape-introducing characters are replaced
// because they would forge lines in the sync log: unicode.IsControl covers C0,
// DEL and the C1 block (NEL U+0085, CSI U+009B, ...), and U+2028/U+2029 are the
// Unicode line and paragraph separators some viewers break on. Everything
// printable is kept verbatim, because the value is the row's identity — model
// names legitimately carry brackets, slashes, colons, dots and non-ASCII
// letters, and mangling them defeats the point of naming the row. The
// replacement is one rune for one rune, so a value's length is unchanged by
// the cleaning and can be checked before anything is cut.
func sanitizeLogValue(value string) string {
	cleaned := make([]rune, 0, len(value))
	for _, character := range value {
		if unicode.IsControl(character) || character == '\u2028' || character == '\u2029' {
			cleaned = append(cleaned, '_')
			continue
		}
		cleaned = append(cleaned, character)
	}
	if len(cleaned) <= maxLoggedValueRunes {
		return string(cleaned)
	}
	// Over the bound: cut with room for the visible ellipsis so the printed
	// value still totals maxLoggedValueRunes.
	return string(cleaned[:maxLoggedValueRunes-3]) + "..."
}

// sanitizeOutcomeStatus mirrors the TS collector's filter: an outcome status is a
// server-supplied string (unrecognized future values are kept verbatim), and a
// control character in it would forge lines in the sync log.
func sanitizeOutcomeStatus(status string) string {
	cleaned := make([]rune, 0, len(status))
	for _, character := range status {
		switch {
		case character >= 'a' && character <= 'z',
			character >= 'A' && character <= 'Z',
			character >= '0' && character <= '9',
			character == '_', character == '.', character == '-':
			cleaned = append(cleaned, character)
		default:
			cleaned = append(cleaned, '_')
		}
		if len(cleaned) == 32 {
			break
		}
	}
	return string(cleaned)
}

// classifyFailure applies the exit-code contract: only a non-hook sync run
// can be deferred (75); preview and warm-hooks report a plain failure, and
// hook syncs are never retried by the scheduler.
func classifyFailure(cause error, options Options, env Env) int {
	if options.Command == "sync" && !options.HookMode && collect.IsTransientNetworkError(cause) {
		return ExitTransient
	}
	return ExitFailure
}

// sourceFailure records one source that did not finish cleanly, the way the
// TS sourceFailures entry does. Fatal marks a failure an all-source run must
// report even without TOKENBOARD_FAIL_ON_SOURCE_ERROR.
type sourceFailure struct {
	source  contract.Source
	message string
	fatal   bool
}

// collection is the outcome of collectAll before the upload: what to upload,
// which sources to acknowledge, and the failures to report afterwards.
type collection struct {
	snapshots        []contract.Snapshot
	collectedSources []contract.Source
	failures         []sourceFailure
	// codexAcknowledgement is the per-scope file list the Codex hook run
	// uploaded. The TS side attaches it to the snapshots; Go carries it out of
	// band through collect.Options.
	codexAcknowledgement []collect.CursorScopeFiles
	// routingHandles are the deferred Claude hook cursors handed out by
	// CollectHookRoutingIncremental. The caller must Commit them after the
	// routing state write succeeds, or Close them on abort/yield/failure.
	routingHandles []*sessioncursor.HookIncrementalHandle
	// routingRound is the Claude routing round for the run, when the provider
	// produced one, so the caller can persist its state and diagnostics after
	// a successful pre-upload gate.
	routingRound *collect.RoutingRound
	// yielded lists the sources this run dropped for a reason that is not a
	// failure: the routing lock gate (lock-busy) or a routing state write that
	// did not land (state-unwritable). It must stay out of failures —
	// collectionFailed turns any failure into ExitFailure for a run that named
	// the source or set TOKENBOARD_FAIL_ON_SOURCE_ERROR, and the hook path is
	// exactly `--source claude-code --hook`, so a yield recorded as a failure
	// would report a lost source instead of deferring it (spec L204).
	yielded []contract.Source
}

// collectionFailed mirrors the TS exit contract: a fatal source failure always
// fails the run; a non-fatal one fails it only when the run named that one
// source or the operator set TOKENBOARD_FAIL_ON_SOURCE_ERROR.
func collectionFailed(outcome collection, options Options) bool {
	for _, failure := range outcome.failures {
		if failure.fatal {
			return true
		}
	}
	return len(outcome.failures) > 0 && (options.FailOnSourceErr || options.Source != "all")
}

// formatSourceFailures is the TS formatSourceFailures: source: message,
// semicolon-separated. Antigravity messages are already category redactions.
func formatSourceFailures(failures []sourceFailure) string {
	messages := make([]string, 0, len(failures))
	for _, failure := range failures {
		messages = append(messages, fmt.Sprintf("%s: %s", failure.source, failure.message))
	}
	return strings.Join(messages, "; ")
}

// runRoutingStatus prints the stage-1 routing detection block. It is a pure
// read: no collector lock, no cursor/state writes, no diagnostics file.
func runRoutingStatus(ctx context.Context, options Options, env Env, stateDir string, stdout, stderr io.Writer) int {
	_, term, err := detectRouting(ctx, options, env, stateDir, time.Now(), true)
	if err != nil {
		fmt.Fprintf(stderr, "TokenBoard routing status failed (%s)\n", routing.ErrorCategory(err))
		return ExitFailure
	}
	fmt.Fprint(stdout, term.Format())
	return ExitOK
}

// recordRoutingDiagnostics is the daily sync-tail mount (spec L63). It never
// fails the sync: the switch's warning and the diagnostics writer's own failure
// line are the only stderr output, and a detection error is reduced to a
// category.
//
// "Daily" is enforced here, not by the caller: scheduled syncs run four times a
// day (and every manual sync arrives on its own schedule), so one endpoint's
// current run date gets a full detection at most once - the mount checks today's
// diagnostics bucket first and stays home when it already carries evidence on
// either ledger (final review C1). The all-absent day is the exception: those
// rounds are cheap directory probes behind the C2 short circuit, so they repeat,
// which is how a gateway installed mid-day is found on the same day's next
// sync. The evidence read is fail-open - a missing, damaged or unrecognised
// file re-runs detection rather than silencing the surface. The gate lives on
// this mount only: routing-status is the on-demand human surface and never
// gated, and the stage-2 rename rounds ride their own path. A gated skip is
// silent - this mount speaks only to report failures.
func recordRoutingDiagnostics(ctx context.Context, options Options, env Env, stateDir string, now time.Time, stderr io.Writer) {
	if options.HookMode {
		return
	}
	if !routingDiagnosticsEnabled(env, stderr) {
		return
	}
	// The bucket was filed under options.Endpoint; look the evidence up under
	// the same value so gate and writer share one partition key by construction.
	if evidence, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, options.Endpoint, now); evidence {
		return
	}
	diag, _, err := detectRouting(ctx, options, env, stateDir, now, false)
	if err != nil {
		fmt.Fprintf(stderr, "TokenBoard routing diagnostics: detection skipped (%s)\n", routing.ErrorCategory(err))
		return
	}
	// WriteDiagnostics prints its own single path-free failure line and returns
	// the error; diagnostics are an observability surface, never an upload gate.
	_ = routing.WriteDiagnostics(stateDir, options.Endpoint, diag, false, now)
}

// routingDiagnosticsEnabled reads TOKENBOARD_ROUTING_DIAGNOSTICS: default on,
// only an explicit lowercase off disables it, and an unrecognized value takes
// the safe default with one warning line that does not echo the value.
func routingDiagnosticsEnabled(env Env, stderr io.Writer) bool {
	switch strings.TrimSpace(env("TOKENBOARD_ROUTING_DIAGNOSTICS")) {
	case "", "on":
		return true
	case "off":
		return false
	default:
		fmt.Fprintln(stderr, "TokenBoard routing diagnostics: unrecognized TOKENBOARD_ROUTING_DIAGNOSTICS value; using default on")
		return true
	}
}

// writeRoutingStateBeforeUpload is the pre-upload routing write. The round the
// claude provider reported carries the state it decided in memory — decisions,
// shared ids, ledger positions — and this is the only place that files it, in one
// atomic pass with the marker after the main table, before any row of this batch
// reaches the server.
//
// The three outcomes are the spec's three failure words (L211, L215-L219):
//   - the write lands (or has nothing new to land): the deferred hook cursors
//     commit now, never before, so a cursor never names a row whose decision is
//     still only in memory;
//   - only routing.enabled failed (routing.ErrMarkerWrite): the main table is on
//     disk, so the decisions are reproducible and claude-code uploads as usual —
//     state-unwritable is filed and the source is NOT yielded;
//   - the main table failed: claude-code alone yields. Its cursors are not
//     committed, its rows leave the payload and its source leaves
//     collectedSources (which is what keeps the acknowledgement and the delivery
//     watermark from treating it as delivered), and the other sources still go.
//
// It returns abortUpload for the one case that ends the whole run: a cursor
// commit failure. The routing state stays on disk — pre-upload pessimism is the
// conservative direction, and the next round replays the booked name for the same
// class — but the rows must not be delivered past a cursor that did not record
// them (spec L175).
func writeRoutingStateBeforeUpload(
	stateDir string, options Options, outcome *collection, now time.Time, stderr io.Writer,
) (abortUpload bool) {
	round := outcome.routingRound
	if round == nil {
		// A run that never produced a round writes no routing state: the
		// never-enabled off round, a read-only command, a gated-away claude
		// source and a run whose provider failed are all in this branch.
		return false
	}
	key := routingDiagnosticsKey(options, round.EndpointOrigin)
	recordRoundDeliveries(round, outcome.snapshots)
	// round.WriteMarker is the switch-side gate (spec L211): only an on round, or an
	// off round whose marker is already on disk, may touch routing.enabled. A round
	// that may not gets a nil marker — handing it the provider's zero-valued marker
	// instead would fail the whole write on ErrMarkerNotActivated.
	var marker *routing.EnabledMarker
	if round.WriteMarker {
		marker = &round.Marker
	}
	mode := routing.PruneDatesAndLedger
	if roundHitDecisionsCap(round) {
		// Hitting the cap stops new renaming and entitles nothing else: the ledger
		// positions stay, because the day they join is still needed (spec L218).
		mode = routing.PruneEntriesOnly
	}
	// through is the bound this round classified under, and the state read does not
	// always carry it: LoadState fills outcome.FrozenThrough only for the two classes
	// whose bound is on disk (ok, rebuilt) and leaves it empty for a first enable,
	// because that bound is the collection timezone's day, which is what this round's
	// Activate wrote into the marker (routing/state.go:190-196, :375-377). Spec L162
	// wants the prune to follow that branch's R, so an empty outcome is not "no bound":
	// for a round that may write the marker, the marker's value is the bound. A round
	// that may not write it keeps the provider's zero-valued marker, which is no bound
	// at all and must not be passed as one.
	through := round.Outcome.FrozenThrough
	if through == "" && round.WriteMarker {
		through = round.Marker.FrozenThrough
	}
	_, writeErr := routing.WriteStateAtomicWithPrune(stateDir, round.State, marker, through, mode)
	if writeErr != nil && !errors.Is(writeErr, routing.ErrMarkerWrite) {
		fmt.Fprintf(stderr, "TokenBoard routing: claude-code yielded, the routing state could not be written (%s)\n",
			routing.ErrorCategory(writeErr))
		yieldClaudeSource(outcome)
		recordRoundDiagnostics(stateDir, key, round, options.HookMode, now, routing.CounterStateUnwritable)
		return false
	}
	markerOnlyFailure := writeErr != nil
	if commitErr := commitRoutingHandles(outcome); commitErr != nil {
		// The cursor error is printed as written (the same posture as the
		// acknowledgement and warm failures below): it is the operator's only clue
		// about which cursor did not land, and the stderr writer already redacts the
		// account segment of any path in it.
		fmt.Fprintf(stderr, "TokenBoard routing: hook cursor commit failed: %v; this run defers\n", commitErr)
		recordRoundDiagnostics(stateDir, key, round, options.HookMode, now)
		return true
	}
	if markerOnlyFailure {
		fmt.Fprintln(stderr, "TokenBoard routing: routing.enabled could not be written; claude-code uploads as usual")
		recordRoundDiagnostics(stateDir, key, round, options.HookMode, now, routing.CounterStateUnwritable)
		return false
	}
	recordRoundDiagnostics(stateDir, key, round, options.HookMode, now)
	return false
}

// recordRoundDeliveries files the optimistic delivered keys for this batch: every
// claude-code row the payload carries, under the name the payload actually uses
// (the renamed display, not the raw alias). Optimistic is the right word — the
// rows have not reached the server yet, which is exactly why the write is
// pre-upload: an upload that lands and a state file that does not is the
// double-count direction (spec L154).
//
// An off round records them too: the delivered table is what later rounds anchor
// renames on, and whether this round renamed anything is a separate question.
func recordRoundDeliveries(round *collect.RoutingRound, snapshots []contract.Snapshot) {
	if round.EndpointOrigin == "" {
		// No bucket key means no bucket to file under; the routing state is
		// endpoint-partitioned on purpose.
		return
	}
	for _, snapshot := range snapshots {
		if snapshot.Source != contract.SourceClaudeCode || snapshot.Model == "" {
			continue
		}
		round.State.AddDelivered(round.EndpointOrigin, snapshot.UsageDate,
			string(snapshot.Source), snapshot.Model)
	}
}

// roundHitDecisionsCap reports the resolver's state-full verdict for this round,
// which is what selects the key-preserving prune mode. Both spellings are checked:
// the resolver files the fact as a counter and as a status boolean, and the flag is
// what status.mjs reads.
func roundHitDecisionsCap(round *collect.RoutingRound) bool {
	if round == nil || round.Diagnostics == nil {
		return false
	}
	return round.Diagnostics.Counts[routing.CounterStateFull] > 0 ||
		round.Diagnostics.Flags[routing.FlagStateFull]
}

// commitRoutingHandles writes the deferred hook cursors now that the routing state
// they describe is on disk. Every handle is attempted even after one fails, so a
// single bad cursor cannot leave another run's scan lock held until the stale
// window; the first error is the one reported.
//
// A write that changed nothing still commits: "no new routing keys" and "nothing
// changed in the scan state" are different facts (routing.WriteStateAtomic).
func commitRoutingHandles(outcome *collection) error {
	var first error
	for _, handle := range outcome.routingHandles {
		if err := handle.Commit(); err != nil && first == nil {
			first = err
		}
	}
	return first
}

// yieldClaudeSource removes claude-code from this batch after its routing state
// could not be filed: the rows go, the source stops counting as collected, and the
// reason is recorded as a yield rather than a failure so the run defers instead of
// reporting a lost source (spec L216).
func yieldClaudeSource(outcome *collection) {
	kept := make([]contract.Snapshot, 0, len(outcome.snapshots))
	for _, snapshot := range outcome.snapshots {
		if snapshot.Source == contract.SourceClaudeCode {
			continue
		}
		kept = append(kept, snapshot)
	}
	outcome.snapshots = kept
	outcome.collectedSources = without(outcome.collectedSources, contract.SourceClaudeCode)
	outcome.yielded = append(outcome.yielded, contract.SourceClaudeCode)
}

// recordRoundDiagnostics persists the round's own counters, plus the failure words
// this write point can add, through the routing package's single writer. The
// round's Diagnostics is the same object the resolver mutated, so the counters the
// provider filed travel with the ones the CLI adds. Diagnostics never gate an
// upload: a write failure is the writer's own one path-free line and nothing more.
//
// These stage-2 writes deliberately do not consult TOKENBOARD_ROUTING_DIAGNOSTICS:
// that switch's meaning is whether the stage-1 bypass detection runs in the planned
// sync (spec L227), and the same sentence says TOKENBOARD_ROUTING=off stops renaming
// without turning reporting off. Extending it here would also hide the damaged-state
// counters that spec L214 wants visible on every round, and the provider files its
// own state-lost/state-unreadable report unconditionally for the same reason.
func recordRoundDiagnostics(
	stateDir, key string, round *collect.RoutingRound, hook bool, now time.Time, counters ...string,
) {
	diagnostics := routing.NewDiagnostics()
	if round != nil && round.Diagnostics != nil {
		diagnostics = round.Diagnostics
	}
	for _, counter := range counters {
		diagnostics.AddCount(counter, 1)
	}
	_ = routing.WriteDiagnostics(stateDir, key, *diagnostics, hook, now)
}

func contains[T comparable](sources []T, target T) bool {
	for _, candidate := range sources {
		if candidate == target {
			return true
		}
	}
	return false
}

func without[T comparable](sources []T, target T) []T {
	kept := make([]T, 0, len(sources))
	for _, candidate := range sources {
		if candidate == target {
			continue
		}
		kept = append(kept, candidate)
	}
	return kept
}

type routingPricing struct {
	corpus    *nativepricing.Corpus
	overrides map[string]any
	exactOnly map[string]bool
	mode      nativepricing.CostMode
}

// detectRoutingPricing resolves the directory the round is billed from, without
// writing anything: the same read-only prepare the claude provider runs, then
// the same per-report scope resolution it bills with. Detection must judge every
// hypothetical rename with this view and not with a second, catalogue-only load:
// a rate the user set through TOKENBOARD_CCUSAGE_CONFIG, a non-representable
// dynamic row and an exact-only mark all change whether a name prices, and
// priced-to-unpriced / top-unpriced are the numbers that gate turning stage 2
// on.
func detectRoutingPricing(options Options, env Env, stateDir string, now time.Time) (routingPricing, error) {
	endpoint := strings.TrimSpace(options.Endpoint)
	if endpoint == "" {
		endpoint = strings.TrimSpace(env("TOKENBOARD_ENDPOINT"))
	}
	prepared, err := pricing.ReadOnlyPrepare(pricing.ReadOnlyPrepareInput{
		Endpoint:       endpoint,
		StateDir:       stateDir,
		ExplicitConfig: env("TOKENBOARD_CCUSAGE_CONFIG"),
		Now:            now,
	})
	if err != nil {
		return routingPricing{}, err
	}
	// The claude provider resolves the daily report's scope (native.go:218) and
	// bills from it, so detection resolves the same scope for the same report.
	scope := prepared.ResolveScope(pricing.Scope{Agent: "claude", Report: "daily"})
	corpus, err := nativepricing.LoadEmbeddedCorpus()
	if err != nil {
		return routingPricing{}, err
	}
	corpus, err = corpus.WithCatalogueOverrides(scope.Overrides, prepared.CatalogueExactOnlyModelIDs)
	if err != nil {
		return routingPricing{}, err
	}
	return routingPricing{
		corpus:    &corpus,
		overrides: scope.Overrides,
		exactOnly: prepared.CatalogueExactOnlyModelIDs,
		mode:      routingCostMode(scope.Mode),
	}, nil
}

// routingCostMode maps a resolved scope's mode onto the pricing ladder with the
// same rules as the claude provider's claudeCostMode
// (providers/claudecode/native.go:317). ResolveScope only ever returns the three
// values ccusage accepts, so the default arm is the safe fallback rather than a
// guess. The mapping is local because the provider's helper is unexported and
// this package must not depend on a provider.
func routingCostMode(mode string) nativepricing.CostMode {
	switch mode {
	case "calculate":
		return nativepricing.ModeCalculate
	case "display":
		return nativepricing.ModeDisplay
	default:
		return nativepricing.ModeAuto
	}
}

// routingLedgerPositions reads the persisted magpie row starts for the read-only
// detection mounts. It is a read and nothing else: routing-status must not create the
// state directory, and the sync-tail mount writes only through its own diagnostics path.
//
// Every failure here degrades to "no positions", which is the conservative direction - the
// ledger is then read from each volume head, the way it was before resume existed. A
// damaged or missing routing.json must never turn into a detection error, because stage 1
// reports on a machine whose routing state may be anything at all.
func routingLedgerPositions(stateDir, origin string) routing.LedgerState {
	state, _, _, err := routing.LoadState(stateDir, origin)
	if err != nil {
		return routing.LedgerState{}
	}
	return state.LedgerState
}

func detectRouting(ctx context.Context, options Options, env Env, stateDir string, now time.Time, detectTerminal bool) (routing.Diagnostics, routing.DetectTerminal, error) {
	if strings.TrimSpace(options.Timezone) == "" {
		return routing.Diagnostics{}, routing.DetectTerminal{}, errors.New("routing detection requires a timezone")
	}
	location, err := contract.LoadLocation(options.Timezone)
	if err != nil {
		return routing.Diagnostics{}, routing.DetectTerminal{}, err
	}
	sinceBound, untilBound, err := sessionusage.AssertValidDateFilterRange(
		options.Since, options.Until, "Claude since date", "Claude until date")
	if err != nil {
		return routing.Diagnostics{}, routing.DetectTerminal{}, err
	}
	origin := ""
	if strings.TrimSpace(options.Endpoint) != "" {
		if value, originErr := cursorScopeFromEndpoint(options.Endpoint); originErr == nil {
			origin = value
		}
	}
	loadOptions := routing.LoadOptions{
		HomeDir:        routingHomeDir(env),
		Env:            func(key string) string { return env(key) },
		EndpointOrigin: origin,
		Since:          routingBoundTime(sinceBound, location),
		Until:          routingBoundTime(untilBound, location),
		Now:            now.In(location),
		// The read-only mount consumes the persisted row starts (spec L267) so a
		// detection round on a big ledger stops dying in bytes that can no longer
		// rename, and starts answering the question it was asked instead.
		// SkipThrough is deliberately not set here: stage 1 reports what the whole
		// window would join, not only what a round with a bound would rename.
		PriorPositions: routingLedgerPositions(stateDir, origin),
	}
	// The expensive half arrives as a closure (final review C2). Ordering it the
	// other way - prepare, rescan, then load the ledgers - made every bare
	// machine pay a full claude transcript rescan (measured ~107s of wall clock
	// on this one) for a join that is empty by construction; the ledger-side
	// presence is what decides whether any of it can matter. Detect loads each
	// ledger exactly once and calls this only when at least one presence is not
	// absent, so both gateways missing turns the whole round into two directory
	// probes. Inside the closure the order is the old one verbatim, pricing
	// preparation first, so a machine that does have a ledger sees the same
	// failure modes in the same sequence as before.
	return routing.Detect(ctx, routing.DetectOptions{
		LoadOptions:    loadOptions,
		DetectTerminal: detectTerminal,
		LoadEntries: func() ([]routing.DetectEntry, *nativepricing.Corpus, error) {
			prepared, err := detectRoutingPricing(options, env, stateDir, now)
			if err != nil {
				return nil, nil, err
			}
			entries, err := collectRoutingEntries(ctx, options, env, now, sinceBound, untilBound, options.Timezone, prepared)
			if err != nil {
				return nil, nil, err
			}
			return entries, prepared.corpus, nil
		},
	})
}

func collectRoutingEntries(
	ctx context.Context, options Options, env Env, now time.Time,
	sinceBound, untilBound, timezone string, prepared routingPricing,
) ([]routing.DetectEntry, error) {
	cost, err := claude.NewCostFunc(prepared.overrides, prepared.exactOnly, prepared.mode)
	if err != nil {
		return nil, err
	}
	roots, err := claude.ResolveRoots(env, "")
	if err != nil {
		return nil, err
	}
	files, err := claude.ScanFiles(roots, "")
	if err != nil {
		return nil, err
	}
	files, err = claude.PruneByMTime(files, strings.ReplaceAll(sinceBound, "-", ""), timezone, now, func(string) {})
	if err != nil {
		return nil, err
	}
	index := claude.NewDedupe(claude.DedupeDaily)
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if err := scanClaudeFileForRouting(file, cost, index); err != nil {
			return nil, err
		}
	}
	survivors := index.Entries()
	entries := make([]routing.DetectEntry, 0, len(survivors))
	for _, entry := range survivors {
		usageDate := sessionusage.FormatDate(entry.Timestamp, timezone)
		if !routingDateInRange(usageDate, sinceBound, untilBound) {
			continue
		}
		rawModel := strings.TrimSpace(entry.Model)
		entries = append(entries, routing.DetectEntry{
			MessageID:   entry.MessageID,
			Model:       rawModel,
			Fast:        entry.Usage.Fast || entry.Usage.Speed == "fast",
			UsageDate:   usageDate,
			TimestampMs: entry.Timestamp.UnixMilli(),
			Skippable:   entry.Advisor || entry.IsSynthetic || rawModel == "" || rawModel == "all",
		})
	}
	return entries, nil
}

// scanClaudeFileForRouting mirrors adapters/claude's streamFile for the daily
// chain without calling the unexported helper. Only the collected state used by
// dedupe survives; no transcript content leaves this function.
func scanClaudeFileForRouting(file claude.SessionFile, cost claude.CostFunc, index *claude.Dedupe) error {
	handle, err := os.Open(file.Path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		return err
	}
	defer handle.Close()
	reader := bufio.NewReaderSize(handle, 256*1024)
	for {
		raw, readErr := reader.ReadBytes('\n')
		if len(raw) > 0 {
			line := strings.TrimSuffix(string(raw), "\n")
			line = strings.TrimSuffix(line, "\r")
			line = strings.TrimPrefix(line, "\ufeff")
			parsed := claude.ParseDailyLineEntries(line)
			for position := range parsed {
				parsed[position].PathSessionID = file.SessionID
				parsed[position].ProjectPath = file.ProjectPath
				parsed[position].Cost, parsed[position].MissingPricing = cost(
					parsed[position].Model, parsed[position].Usage, parsed[position].Timestamp)
				index.Add(parsed[position])
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return readErr
		}
	}
}

func routingDateInRange(date, since, until string) bool {
	compact := strings.ReplaceAll(date, "-", "")
	if since != "" && compact < strings.ReplaceAll(since, "-", "") {
		return false
	}
	if until != "" && compact > strings.ReplaceAll(until, "-", "") {
		return false
	}
	return true
}

func routingBoundTime(value string, location *time.Location) time.Time {
	compact := strings.ReplaceAll(strings.TrimSpace(value), "-", "")
	if compact == "" || compact == "all" {
		return time.Time{}
	}
	parsed, err := time.ParseInLocation("20060102", compact, location)
	if err != nil {
		return time.Time{}
	}
	return parsed
}

func routingHomeDir(env Env) string {
	if home := strings.TrimSpace(env("HOME")); home != "" {
		return home
	}
	if home := strings.TrimSpace(env("USERPROFILE")); home != "" {
		return home
	}
	drive, path := strings.TrimSpace(env("HOMEDRIVE")), strings.TrimSpace(env("HOMEPATH"))
	if drive != "" && path != "" {
		return drive + path
	}
	return ""
}

// collectAll gathers snapshots from the registered providers, mirroring the
// TS collectCollectOptionalSource semantics. A concrete --source run aborts on
// any error except a partial result, which still uploads and is reported at
// the end. An all-source run skips a missing local store as unavailable,
// defers real failures until after the upload, and never aborts (except in
// hook mode, where a failure must stop the run). A source with no provider at
// all is not implemented in this client yet: an abort for a concrete run,
// skipped for all.
//
// The returned error is the fail-fast abort.
func collectAll(ctx context.Context, options Options, env Env, stateDir, cursorScope string, stderr io.Writer) (outcome collection, err error) {
	sources := expandSources(options.Source, options.HookMode)
	all := options.Source == "all"
	// The TS collectAllSnapshots fails fast for a concrete source (and in hook
	// mode); otherwise it defers every failure to the end of the run.
	failFast := options.HookMode
	// The TS side passes TOKENBOARD_FAIL_ON_SOURCE_ERROR !== '1' for the
	// Antigravity sources, so an absent language server is only "not installed
	// here" while the operator has not asked for a hard failure.
	ignoreLanguageServerUnavailable := env("TOKENBOARD_FAIL_ON_SOURCE_ERROR") != "1"
	endpointOrigin := routingEndpointOrigin(options)
	// preview and every non-sync command reproduce the routing decisions
	// read-only; only sync may advance state and cursor commits.
	routingReadOnly := options.Command != "sync"
	outcome = collection{}
	// Handles the providers handed off live here, not only in outcome: every
	// abort returns a zero collection, so a defer that read outcome.routingHandles
	// would walk an empty slice and leave every earlier source's cursor lock held
	// until the stale window clears it.
	var deferred []*sessioncursor.HookIncrementalHandle
	defer func() {
		if err == nil {
			return
		}
		for _, handle := range deferred {
			_ = handle.Close()
		}
	}()
	// The routing concurrency gate, ahead of the provider loop (spec L204): on a
	// machine that has ever renamed, a run that cannot prove it holds
	// collector-run.lock does not run the claude provider at all. Dropping the
	// source here rather than its results later is the point — no scan, no parse,
	// no rename, no cursor write and no pending entry, so the holder's bytes stay
	// untouched and the next lock-owning round names them normally. It is a yield,
	// not a failure, and the other twenty sources still collect and upload.
	if contains(sources, contract.SourceClaudeCode) &&
		claudeYieldsForUnverifiedLock(options, env, stateDir, endpointOrigin) {
		sources = without(sources, contract.SourceClaudeCode)
		outcome.yielded = append(outcome.yielded, contract.SourceClaudeCode)
		recordLockBusyDiagnostics(stateDir, options, endpointOrigin)
		fmt.Fprintln(stderr, "TokenBoard routing: claude-code yielded, this run does not hold the collector lock")
	}
	for _, source := range sources {
		provider, ok := collect.Lookup(source)
		if !ok {
			if !all {
				return collection{}, fmt.Errorf("%s is not implemented in this client yet", source)
			}
			fmt.Fprintf(stderr, "Skipping unavailable %s source: not implemented in this client yet\n", source)
			continue
		}
		var codexAcknowledgement []collect.CursorScopeFiles
		var sourceHandles []*sessioncursor.HookIncrementalHandle
		var sourceRound *collect.RoutingRound
		collected, collectErr := provider.Collect(ctx, collect.Options{
			Timezone:        options.Timezone,
			Since:           options.Since,
			Until:           options.Until,
			CursorScope:     cursorScope,
			StateDir:        stateDir,
			Stderr:          func(line string) { fmt.Fprintln(stderr, line) },
			Env:             env,
			HomeDir:         options.HomeDir,
			EndpointOrigin:  endpointOrigin,
			RoutingReadOnly: routingReadOnly,
			RoutingResult: func(round collect.RoutingRound) {
				copied := round
				sourceRound = &copied
			},
			RoutingCommit: func(handle *sessioncursor.HookIncrementalHandle) {
				if handle != nil {
					sourceHandles = append(sourceHandles, handle)
					deferred = append(deferred, handle)
				}
			},
			HookAcknowledgement: func(scopes []collect.CursorScopeFiles) {
				codexAcknowledgement = scopes
			},
		})
		if collectErr == nil {
			outcome.snapshots = append(outcome.snapshots, collected...)
			outcome.collectedSources = append(outcome.collectedSources, source)
			if codexAcknowledgement != nil {
				outcome.codexAcknowledgement = codexAcknowledgement
			}
			if sourceRound != nil {
				outcome.routingRound = sourceRound
			}
			outcome.routingHandles = append(outcome.routingHandles, sourceHandles...)
			continue
		}
		for _, handle := range sourceHandles {
			_ = handle.Close()
		}
		err := collectErr
		message := err.Error()

		// The Antigravity GUI sources can fail after the SQLite history was
		// read: the partial error carries the snapshots, which upload, and its
		// fatal flag decides whether the run still reports a failure. The
		// partial result is handled before every abort path, so even a
		// concrete-source run uploads what it collected.
		if partial, ok := antigravityguiprovider.IsPartialUsageError(err); ok {
			outcome.snapshots = append(outcome.snapshots, partial.Snapshots...)
			outcome.collectedSources = append(outcome.collectedSources, source)
			outcome.failures = append(outcome.failures, sourceFailure{
				source:  source,
				message: sourceFailureMessage(source, "partial", message),
				fatal:   partial.Fatal,
			})
			fmt.Fprintln(stderr, formatAntigravityDiagnostic(source, "partial", message))
			continue
		}

		if all && collect.IsOptionalSourceUnavailableIgnoringLanguageServer(
			source, message, ignoreLanguageServerUnavailable) {
			fmt.Fprintln(stderr, unavailableDiagnostic(source, message))
			continue
		}

		if !all || failFast {
			// The fail-fast abort reports an Antigravity failure by its
			// category: the raw message may carry paths and conversation ids.
			if isAntigravitySource(source) {
				return collection{}, errors.New(formatAntigravityDiagnostic(source, "failed", message))
			}
			return collection{}, err
		}

		outcome.failures = append(outcome.failures, sourceFailure{
			source:  source,
			message: sourceFailureMessage(source, "failed", message),
			// The TS side passes failOnNonUnavailable to the Antigravity and
			// optional sources only; a claude-code/codex failure is recorded
			// non-fatal and reported only when the exit contract says so.
			fatal: source != contract.SourceClaudeCode && source != contract.SourceCodex,
		})
		if isAntigravitySource(source) {
			fmt.Fprintln(stderr, formatAntigravityDiagnostic(source, "failed", message))
			continue
		}
		fmt.Fprintf(stderr, "Skipping %s source: %v\n", source, err)
	}
	return outcome, nil
}

// unavailableDiagnostic is the stderr line for a source skipped as "not
// installed here": Antigravity gets the redacted diagnostic, the rest the raw
// message (their unavailable messages carry paths too, but they are short and
// the TS side prints them as-is).
func unavailableDiagnostic(source contract.Source, message string) string {
	if isAntigravitySource(source) {
		return formatAntigravityDiagnostic(source, "unavailable", message)
	}
	return fmt.Sprintf("Skipping unavailable %s source: %s", source, message)
}

func isAntigravitySource(source contract.Source) bool {
	return strings.HasPrefix(string(source), "antigravity")
}

// formatAntigravityDiagnostic is the TS formatAntigravityDiagnostic: the
// scheduled log is long-lived, so a failure is named by its category rather
// than by its raw message (which can carry paths and conversation ids).
func formatAntigravityDiagnostic(source contract.Source, status string, message string) string {
	return fmt.Sprintf("Antigravity collection: source=%s status=%s category=%s",
		source, status, antigravityErrorCategory(message))
}

// sourceFailureMessage is the TS sourceFailureMessage: what the failure report
// carries for one source — the category for Antigravity, the message for the
// rest.
func sourceFailureMessage(source contract.Source, status string, message string) string {
	if !isAntigravitySource(source) {
		return message
	}
	return fmt.Sprintf("status=%s category=%s", status, antigravityErrorCategory(message))
}

// antigravityErrorCategory is the TS antigravityErrorCategory.
func antigravityErrorCategory(message string) string {
	if strings.Contains(message, "Antigravity SQLite metadata cursor reset detected") &&
		strings.Contains(message, "rerun with --since all") {
		return "sqlite-full-baseline-required"
	}
	if strings.Contains(strings.ToLower(message), "cursor") {
		return "cursor-state-failed"
	}
	if strings.Contains(message, "Antigravity SQLite reader unavailable") {
		return "sqlite-reader-unavailable"
	}
	if strings.Contains(message, "Antigravity CLI requires --since all before a bounded scan can complete an incomplete SQLite directory scan") {
		return "sqlite-full-baseline-required"
	}
	if strings.Contains(message, "Antigravity CLI --since all requires a complete SQLite directory scan") ||
		strings.Contains(message, "Antigravity GUI --since all requires a complete SQLite directory scan") ||
		strings.Contains(message, "Antigravity CLI full history scan could not read every enumerated SQLite database") ||
		strings.Contains(message, "Antigravity GUI full history scan could not read every enumerated SQLite database") {
		return "sqlite-directory-incomplete"
	}
	if strings.Contains(message, "Antigravity conversations directory not found") ||
		strings.Contains(message, "No Antigravity conversations found") {
		return "history-unavailable"
	}
	if isAntigravityMetadataLimitMessage(message) {
		return "metadata-limit-exceeded"
	}
	if isAntigravityInvalidMetadataMessage(message) {
		return "invalid-metadata"
	}
	if strings.Contains(message, "Antigravity language server unavailable after DB history was collected") ||
		antigravitymeta.IsUnavailableLanguageServerError(errors.New(message)) {
		return "language-server-unavailable"
	}
	if strings.Contains(message, "Failed to read Antigravity SQLite metadata") {
		return "sqlite-read-failed"
	}
	if strings.Contains(message, "Failed to read Antigravity metadata") {
		return "metadata-read-failed"
	}
	return "collection-failed"
}

func isAntigravityMetadataLimitMessage(message string) bool {
	return strings.Contains(message, "Antigravity metadata response exceeded the ") ||
		strings.Contains(message, "Antigravity generator metadata response exceeded the ") ||
		strings.Contains(message, "Antigravity language server metadata exceeded the ")
}

func isAntigravityInvalidMetadataMessage(message string) bool {
	return strings.Contains(message, "Invalid Antigravity") ||
		strings.Contains(message, "Antigravity metadata request returned invalid JSON for ")
}

// applyAutoSince replaces the default since with a watermark-derived one when
// the skill asked for it. Hook and warm runs keep their existing windows: their
// cursors already bound the scan, and widening them would rescan files a hook
// event does not need. An unknown source keeps the injected value so the
// existing "not implemented" path reports it, and an unresolvable timezone
// keeps it too (parseOptions has already validated it for a real run).
func applyAutoSince(options Options, env Env, stateDir string, now time.Time) Options {
	if env("TOKENBOARD_SINCE_AUTO") != "1" || options.HookMode {
		return options
	}
	if options.Source != "all" && !contract.IsValidSource(options.Source) {
		return options
	}
	location, err := contract.LoadLocation(options.Timezone)
	if err != nil {
		return options
	}
	tokenHash := watermark.TokenFingerprint(options.UploadToken)
	if tokenHash == "" {
		return options
	}
	sources := expandSources(options.Source, false)
	names := make([]string, 0, len(sources))
	for _, source := range sources {
		names = append(names, string(source))
	}
	since, ok := watermark.EffectiveSince(stateDir, names, options.Endpoint, tokenHash, now, location)
	if !ok {
		return options
	}
	options.Since = since
	return options
}

// recordDeliveredWatermarks advances each collected source's watermark to the
// latest usage date this run actually delivered or permanently rejected. A
// source with a blocked or withheld row, or a too-far-future drop, is skipped
// entirely: one of its dates is still pending, and advancing past it would lose
// that date for good. The write happens only on the success path (after the
// cursor acknowledgement), so a paused or failed upload never moves the
// watermark.
func recordDeliveredWatermarks(
	stateDir string, outcome collection, result upload.Result, options Options, now time.Time,
) error {
	tokenHash := watermark.TokenFingerprint(options.UploadToken)
	if tokenHash == "" {
		return nil
	}
	location, err := contract.LoadLocation(options.Timezone)
	if err != nil {
		return nil
	}
	blocked := map[contract.Source]bool{}
	for _, row := range result.Blocked {
		blocked[row.Snapshot.Source] = true
	}
	// A withheld row is still pending for its source, exactly like a blocked one:
	// advancing that source's watermark past it would retire the date the row
	// still lives in.
	for _, row := range result.Withheld {
		blocked[row.Snapshot.Source] = true
	}
	tooFarFuture := map[contract.Source]bool{}
	for _, row := range result.Rejected {
		if row.Issue == "too-far-future" {
			tooFarFuture[row.Snapshot.Source] = true
		}
	}
	advances := map[string]string{}
	consider := func(snapshot contract.Snapshot) {
		if blocked[snapshot.Source] || tooFarFuture[snapshot.Source] {
			return
		}
		if snapshot.UsageDate > advances[string(snapshot.Source)] {
			advances[string(snapshot.Source)] = snapshot.UsageDate
		}
	}
	for _, snapshot := range result.Delivered {
		consider(snapshot)
	}
	for _, row := range result.Rejected {
		consider(row.Snapshot)
	}
	collected := map[contract.Source]bool{}
	for _, source := range outcome.collectedSources {
		collected[source] = true
	}
	for source := range advances {
		if !collected[contract.Source(source)] {
			delete(advances, source)
		}
	}
	if len(advances) == 0 {
		return nil
	}
	return watermark.Record(stateDir, options.Endpoint, tokenHash, advances, now, location)
}

func expandSources(source string, hookMode bool) []contract.Source {
	if source != "all" {
		return []contract.Source{contract.Source(source)}
	}
	if hookMode {
		// Hook mode reads only the two hook-installed sources; the others
		// have no hook cursor and must not be scanned.
		return []contract.Source{contract.SourceClaudeCode, contract.SourceCodex}
	}
	return contract.AllSources()
}

// expandWarmHookSources mirrors the TS expandSources for warm-hooks: every
// concrete source is reported as warmed, including the non-hook sources
// whose warm step is currently a no-op. Only "all" narrows to the two
// hook-installed sources.
func expandWarmHookSources(source string) []string {
	if source == "all" {
		return []string{string(contract.SourceClaudeCode), string(contract.SourceCodex)}
	}
	return []string{source}
}

// cursorScopeFromEndpoint mirrors the TS cursorScopeFromEndpoint: the
// endpoint URL's origin (normalized by urlorigin.Origin, shared with the
// pricing cache identity), or empty when there is no endpoint. An endpoint
// that does not parse, or whose host the URL parser would reject, is a
// failure; the TS new URL() throws and aborts the run the same way. (The TS
// side would continue with the literal origin "null" for scheme-less or
// file:// endpoints; refusing is the fail-closed equivalent.)
func cursorScopeFromEndpoint(endpoint string) (string, error) {
	if endpoint == "" {
		return "", nil
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", fmt.Errorf("Invalid endpoint URL: %s", endpoint)
	}
	origin, err := urlorigin.Origin(parsed)
	if err != nil {
		return "", fmt.Errorf("Invalid endpoint URL: %s", endpoint)
	}
	return origin, nil
}

func requiredSyncConfig(options Options) []string {
	var missing []string
	if options.Endpoint == "" {
		missing = append(missing, "TOKENBOARD_ENDPOINT")
	}
	if options.UploadToken == "" {
		missing = append(missing, "TOKENBOARD_UPLOAD_TOKEN")
	}
	return missing
}

func parseArgs(args []string, env Env) (Options, error) {
	return parseArgsWithLookup(args, env, func(key string) (string, bool) {
		value := env(key)
		return value, value != ""
	})
}

// parseArgsWithLookup resolves the options. A flag value is used as written;
// an environment value is used only when the variable is set, because TS picks
// it with `??` — an exported-but-empty variable is a value, and the validators
// below reject it rather than silently taking the default.
func parseArgsWithLookup(args []string, env Env, lookup lookupFunc) (Options, error) {
	command := args[0]
	switch command {
	case "preview", "sync", "warm-hooks", "routing-status":
	default:
		return Options{}, errors.New(usageLine())
	}
	rest := args[1:]
	flags, err := readFlags(rest)
	if err != nil {
		return Options{}, err
	}
	// flag, then a set environment value, then the default. readFlags never
	// stores an empty value, so a flag that is present is always meaningful;
	// an exported-but-empty TOKENBOARD_SOURCE is still a value TS rejects.
	source := flags["source"]
	if _, given := flags["source"]; !given {
		source = "all"
		if value, ok := lookup("TOKENBOARD_SOURCE"); ok {
			source = value
		}
	}
	if !isValidSource(source) {
		return Options{}, fmt.Errorf("Invalid source: %s", source)
	}
	timezone := flags["timezone"]
	if _, given := flags["timezone"]; !given {
		// TS resolves this with `??`, so the machine's zone is only consulted
		// when the variable is unset — that ordering is also what keeps a
		// Windows host working, since the fallback there fails closed.
		if value, ok := lookup("TOKENBOARD_TIMEZONE"); ok {
			timezone = value
		} else {
			detected, err := localTimezone()
			if err != nil {
				return Options{}, err
			}
			timezone = detected
		}
	}
	if err := assertValidTimezone(timezone); err != nil {
		return Options{}, err
	}
	// TS resolves endpoint and token with `??`: a given flag wins, and an
	// exported-but-empty variable is a value the required-config check then
	// reports missing rather than silently using what the scheduler exported.
	hookMode := env("TOKENBOARD_HOOK_MODE") == "1"
	options := Options{
		Command:     command,
		Source:      source,
		Timezone:    strings.TrimSpace(timezone),
		Endpoint:    flagOrEnv(flags, "endpoint", lookup, "TOKENBOARD_ENDPOINT"),
		UploadToken: flagOrEnv(flags, "token", lookup, "TOKENBOARD_UPLOAD_TOKEN"),
		// TS: `flags.since ?? (env.TOKENBOARD_SINCE || env.TOKENBOARD_DEFAULT_SINCE || '')`.
		// The flag wins whenever it was given; the environment chain behind it
		// uses `||`, so empty variables fall through there.
		Since:           flagOrEnvChain(flags, "since", env, "TOKENBOARD_SINCE", "TOKENBOARD_DEFAULT_SINCE"),
		HookMode:        hookMode,
		FailOnSourceErr: env("TOKENBOARD_FAIL_ON_SOURCE_ERROR") == "1",
	}
	// TS: `untilFlag ?? (supportsUntil(...) ? env.TOKENBOARD_UNTIL ?? '' : '')`.
	// readFlags rejects an empty --until, so the environment is consulted
	// exactly when the flag is absent.
	options.Until = flags["until"]
	if _, given := flags["until"]; !given && supportsUntil(options) {
		options.Until = env("TOKENBOARD_UNTIL")
	}
	if err := assertSupportedUntil(options); err != nil {
		return Options{}, err
	}
	if err := assertWarmHooksNotInHookMode(options); err != nil {
		return Options{}, err
	}
	return options, nil
}

// assertWarmHooksNotInHookMode rejects a warm that cannot warm anything.
//
// warmHookCursors returns immediately when the run is a hook run (the high-water mark belongs to
// the scheduled scan, and advancing it from inside a hook collection would move the cursor past
// files that hook is about to read). The command still printed its `{"warmed":[...]}` payload and
// exited 0, so a real warm and a silent no-op looked identical from the outside. This is the same
// class as the --until rejection below: an input warm-hooks cannot honour is refused instead of
// dropped. The TS collector takes the same position.
func assertWarmHooksNotInHookMode(options Options) error {
	if options.Command != "warm-hooks" || !options.HookMode {
		return nil
	}
	return fmt.Errorf("warm-hooks is not supported in hook mode; a hook run consumes the hook cursors instead of advancing them")
}

// flagOrEnvChain is the `??` + `||` pair TS uses for --since: the flag wins
// whenever it was given; otherwise the first non-empty variable in the chain
// is used.
func flagOrEnvChain(flags map[string]string, flagName string, env Env, names ...string) string {
	if value, given := flags[flagName]; given {
		return value
	}
	values := make([]string, 0, len(names))
	for _, name := range names {
		values = append(values, env(name))
	}
	return firstNonEmpty(values...)
}

// flagOrEnv resolves a value the way TS does with `??`: the flag wins whenever
// it was given; otherwise a set variable is used.
func flagOrEnv(flags map[string]string, flagName string, lookup lookupFunc, envName string) string {
	if value, given := flags[flagName]; given {
		return value
	}
	value, _ := lookup(envName)
	return value
}

func assertSupportedUntil(options Options) error {
	if options.Until == "" {
		return nil
	}
	if options.Command == "warm-hooks" {
		return fmt.Errorf("--until is not supported for warm-hooks; the command does not collect usage")
	}
	if options.HookMode {
		return fmt.Errorf("--until is not supported in hook mode; hook sync computes its own incremental window")
	}
	if !supportsUntil(options) {
		return fmt.Errorf("--until is only supported for Claude Code and Codex sources")
	}
	return nil
}

// supportsUntil mirrors the TS predicate.
func supportsUntil(options Options) bool {
	if options.Command == "routing-status" {
		return true
	}
	return options.Command != "warm-hooks" && !options.HookMode &&
		(options.Source == string(contract.SourceClaudeCode) || options.Source == string(contract.SourceCodex))
}

// readFlags mirrors the TS readFlags: non-flag arguments are silently
// ignored, every flag must be followed by a non-empty value, and a flag at the
// end of the line, right before another flag, or followed by "" is a usage
// error ("Missing value for --key") — a bare flag must never fall back to the
// environment default.
//
// The empty check is the TS parser's `if (!value)`: an empty string is not a
// value there, so `--until ""` fails before any `??` resolution runs. Without
// it Go accepted the empty value and each flag's own resolution decided what
// it meant, which is how an explicitly empty flag could still pick up the
// environment.
//
// `--key=value` is a deliberate Go extension the TS parser does not accept;
// it follows the same rule, so a flag value is always non-empty either way.
func readFlags(args []string) (map[string]string, error) {
	flags := map[string]string{}
	for index := 0; index < len(args); index++ {
		arg := args[index]
		if !strings.HasPrefix(arg, "--") {
			continue
		}
		body := strings.TrimPrefix(arg, "--")
		if key, value, found := strings.Cut(body, "="); found {
			if value == "" {
				return nil, fmt.Errorf("Missing value for --%s", key)
			}
			flags[key] = value
			continue
		}
		if index+1 >= len(args) || strings.HasPrefix(args[index+1], "--") || args[index+1] == "" {
			return nil, fmt.Errorf("Missing value for --%s", body)
		}
		flags[body] = args[index+1]
		index++
	}
	return flags, nil
}

func isValidSource(source string) bool {
	return source == "all" || contract.IsValidSource(source)
}

func sourceChoices() []string {
	choices := []string{}
	for _, source := range contract.AllSources() {
		choices = append(choices, string(source))
	}
	return append(choices, "all")
}

// firstNonEmpty is the TS `a || b` chain: only the empty string is false
// there, so a whitespace-only value survives to whatever validates it. The
// self-update call sites trim their inputs first, which matches the skill's
// trimmedString(...) || default; the --since chain passes them through raw.
func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

// localTimezone mirrors the TS default: the machine's IANA zone (TS reads it
// from Intl, which honors TZ or the system zone). time.Local resolves TZ or
// /etc/localtime the same way but reports the literal "Local" when the zone
// has no name, so the conventional system locations are consulted directly
// before giving up — a silent UTC fallback would shift usageDate and fork the
// server's dedup key against a TS collector on the same machine.
func localTimezone() (string, error) {
	if name := strings.TrimSpace(os.Getenv("TZ")); name != "" {
		return name, nil // validated by assertValidTimezone, like the TS path
	}
	if name := time.Local.String(); name != "" && name != "Local" && contract.IsValidTimezone(name) {
		return name, nil
	}
	if name := systemTimezoneName(); name != "" {
		return name, nil
	}
	return fallbackTimezone(runtime.GOOS)
}

// fallbackTimezone answers when nothing on the host named the zone. On Unix
// the remaining case is a machine that genuinely runs UTC (a slim container
// with neither /etc/timezone nor the /etc/localtime symlink), so UTC is the
// right answer. Windows has neither file and Go reports time.Local as the
// literal "Local", so the real zone cannot be recovered there and a UTC guess
// would be silently wrong for every user east or west of Greenwich; fail with
// the variable that fixes it instead.
func fallbackTimezone(goos string) (string, error) {
	if goos == "windows" {
		return "", errors.New("Cannot determine the system timezone on Windows. Set TOKENBOARD_TIMEZONE (an IANA name such as Asia/Shanghai) or pass --timezone")
	}
	return "UTC", nil
}

// systemTimezoneName reads the host zone name from the conventional
// locations: /etc/timezone (Debian and derivatives) and the /etc/localtime
// symlink into a zoneinfo tree (macOS, most Linux). Windows has neither, so
// it falls through to fallbackTimezone, which refuses to guess there.
func systemTimezoneName() string {
	if data, err := os.ReadFile("/etc/timezone"); err == nil {
		if name := strings.TrimSpace(string(data)); contract.IsValidTimezone(name) {
			return name
		}
	}
	target, err := os.Readlink("/etc/localtime")
	if err != nil {
		return ""
	}
	if index := strings.LastIndex(target, "zoneinfo/"); index >= 0 {
		if name := target[index+len("zoneinfo/"):]; contract.IsValidTimezone(name) {
			return name
		}
	}
	return ""
}

// assertValidTimezone mirrors timezone.ts: trim, require non-empty, and
// require that the runtime can resolve it.
func assertValidTimezone(value string) error {
	timezone := strings.TrimSpace(value)
	if timezone == "" {
		return fmt.Errorf("Invalid timezone")
	}
	if !contract.IsValidTimezone(timezone) {
		return fmt.Errorf(
			"Invalid timezone: %s. If the zone is spelled correctly, the runtime may lack ICU timezone data; set TOKENBOARD_TIMEZONE explicitly or use a full-icu runtime",
			timezone)
	}
	return nil
}

// runSelfUpdate replaces this binary with the newest published release.
//
// The scheduled path (`--scheduled`) must not fail the run when the update
// cannot be reached: an offline machine is a normal state, and the collector
// keeps working on the version it has. A genuine update failure is reported
// on stderr and still exits 0 for the scheduled path, so the scheduler does
// not retry an upgrade it cannot influence.
// selfUpdateLockWait bounds how long a second self-update tries for the lock.
// The lock is acquired with a near-zero wait in practice: a contender yields
// immediately rather than queueing behind a download it cannot shorten.
const selfUpdateLockWait = 100 * time.Millisecond

func runSelfUpdate(args []string, env Env, stdout, stderr io.Writer) int {
	// --scheduled is a boolean: the scheduler writes it bare
	// (`tokenboard self-update --scheduled`), which the value-requiring flag
	// parser would reject. Pull it out first, then parse the rest normally so
	// an unknown or valueless flag is still a usage error.
	scheduled := false
	rest := make([]string, 0, len(args))
	for _, arg := range args {
		switch {
		case arg == "--scheduled":
			scheduled = true
		case strings.HasPrefix(arg, "--scheduled="):
			// A typo here used to read as "not scheduled", which changes the
			// exit code the scheduler records. Only the two documented spellings
			// are accepted; anything else is a usage error.
			value := strings.TrimPrefix(arg, "--scheduled=")
			switch value {
			case "true", "1":
				scheduled = true
			case "false", "0":
				scheduled = false
			default:
				fmt.Fprintf(stderr, "Invalid --scheduled value %q; expected true or false\n", value)
				return ExitUsage
			}
		case arg == "skill":
			// `self-update --force skill` used to dispatch as a plain binary
			// update and swallow the subcommand word, so the operator believed
			// they had forced a skill repair while the binary was swapped.
			fmt.Fprintln(stderr, "self-update: the skill subcommand must come first; pass --force after it (self-update skill --force)")
			return ExitUsage
		default:
			rest = append(rest, arg)
		}
	}
	flags, err := readFlags(rest)
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return ExitUsage
	}

	// Two updates at once rewrite the same executable: each stages to
	// `<binary>.new` and swaps it in, so they can delete each other's staged
	// file mid-verification, overwrite each other's backup, and lengthen the
	// window in which the target path does not exist. Nothing else serializes
	// them — this subcommand returns before `dispatch` takes
	// collector-run.lock, and the skill's sync.lock only covers runs started
	// through sync.mjs. A contender yields rather than waits: an update is not
	// urgent, and the next scheduled run picks it up.
	// os.UserHomeDir, not $HOME: Windows has no HOME by default, and resolving
	// to a relative ".tokenboard" under the working directory would put this
	// lock somewhere no other TokenBoard component looks.
	home, homeErr := os.UserHomeDir()
	if homeErr != nil {
		home = ".tokenboard"
	}
	lock, lockErr := state.Acquire(filepath.Join(state.ResolveDir(env, home), "self-update.lock"), selfUpdateLockWait)
	if lockErr != nil {
		fmt.Fprintln(stderr, lockErr.Error())
		if scheduled {
			return ExitOK
		}
		return ExitFailure
	}
	if lock == nil {
		fmt.Fprintln(stderr, "TokenBoard self-update already in progress; leaving this one to it")
		payload, _ := json.MarshalIndent(map[string]any{"version": strings.TrimPrefix(Version, "v"), "updated": false}, "", "  ")
		fmt.Fprintln(stdout, string(payload))
		return ExitOK
	}
	defer func() { _ = lock.Release() }()

	// The flag is the operator's intent for this run and wins over the
	// environment, which is the scheduler's channel; the skill spells both the
	// same way (`flags['release-repo'] || env.TOKENBOARD_RELEASE_REPO`). A
	// pinned tag skips the release lookup and installs that version even when
	// it is not the newest, which is what `--tag` has to mean.
	selfupdate.SetCurrentVersion(Version)
	result, err := selfupdate.Run(selfupdate.Input{
		Repo: firstNonEmpty(strings.TrimSpace(flags["repo"]), strings.TrimSpace(env("TOKENBOARD_RELEASE_REPO"))),
		Tag:  firstNonEmpty(strings.TrimSpace(flags["tag"]), strings.TrimSpace(env("TOKENBOARD_RELEASE_TAG"))),
		Env:  env,
		Stderr: func(line string) {
			fmt.Fprintln(stderr, upload.RedactURLs(line))
		},
	})
	if err != nil {
		fmt.Fprintln(stderr, upload.RedactURLs(err.Error()))
		if scheduled {
			return ExitOK
		}
		return ExitFailure
	}
	payload := map[string]any{
		"version": result.Version,
		"updated": result.Updated,
	}
	if result.ManagedBy != "" {
		// Not an error: the package manager owns the file and will update it
		// on its own schedule. Exit 0 so the scheduler does not record a
		// failure every run. The scheduled channel stays quiet (its log is
		// long-lived; the JSON field still records the manager), while a
		// manual run spells out the command to use instead.
		if !scheduled {
			hint := selfupdate.UpgradeHint(result.ManagedBy)
			if hint == "" {
				hint = "the package manager's upgrade command"
			}
			fmt.Fprintf(stderr, "TokenBoard is managed by %s; update it with %s instead of self-update\n", result.ManagedBy, hint)
		}
		payload["managedBy"] = result.ManagedBy
	}
	encoded, _ := json.MarshalIndent(payload, "", "  ")
	fmt.Fprintln(stdout, string(encoded))
	return ExitOK
}

func runSelfUpdateSkill(args []string, env Env, stdout, stderr io.Writer) int {
	// --force is a bare boolean; the value-requiring flag parser would reject
	// it, so it is pulled out first, the way --scheduled is on the parent.
	force := false
	rest := make([]string, 0, len(args))
	for _, arg := range args {
		switch {
		case arg == "--force":
			force = true
		case strings.HasPrefix(arg, "--force="):
			// `--force=true` used to fall through as an unknown key and read
			// as "not forced", so the operator believed they had overridden
			// the checkout gate while the refusal still fired.
			value := strings.TrimPrefix(arg, "--force=")
			switch value {
			case "true", "1":
				force = true
			case "false", "0":
				force = false
			default:
				fmt.Fprintf(stderr, "Invalid --force value %q; expected true or false\n", value)
				return ExitUsage
			}
		case arg == "--scheduled":
			fmt.Fprintln(stderr, "self-update skill: --scheduled is not accepted here; pass it before the subcommand")
			return ExitUsage
		default:
			if strings.HasPrefix(arg, "--scheduled=") {
				fmt.Fprintln(stderr, "self-update skill: --scheduled is not accepted here; pass it before the subcommand")
				return ExitUsage
			}
			rest = append(rest, arg)
		}
	}
	flags, err := readFlags(rest)
	if err != nil {
		fmt.Fprintln(stderr, err.Error())
		return ExitUsage
	}
	home, homeErr := os.UserHomeDir()
	if homeErr != nil {
		home = ".tokenboard"
	}
	configDir := state.ResolveDir(env, home)
	skillDir := firstNonEmpty(strings.TrimSpace(flags["skill-dir"]), strings.TrimSpace(env("TOKENBOARD_SKILL_DIR")),
		filepath.Join(configDir, "TokenBoard", "skills", "tokenboard"))
	selfupdate.SetCurrentVersion(Version)
	// Replacing a skill tree that belongs to a git checkout leaves deleted and
	// untracked files behind, and the upgrade path refuses a dirty worktree —
	// a careless repair would quietly stop future upgrades. The explicit
	// command may still do it, but only when asked for by name.
	if !force && selfupdate.InsideGitWorktree(skillDir) {
		fmt.Fprintf(stderr, "TokenBoard skill directory %s is inside a git checkout; replacing it would leave the worktree dirty and block future upgrades. Commit or revert first, or pass --force to do it anyway\n", skillDir)
		return ExitFailure
	}
	// Two skill writers at once (this repair racing the automatic post-update
	// sync) can interleave their swaps; each has its own rollback, but the
	// loser can also prune the winner's only backup. Take the same
	// self-update.lock the automatic path holds around its whole run, so the
	// two serialize. A contender yields instead of queueing: an interrupted
	// swap is recovered by the next run anyway. The lock is taken after the
	// checkout gate so a refused repair does not contend at all.
	lock, lockErr := state.Acquire(filepath.Join(configDir, "self-update.lock"), selfUpdateLockWait)
	if lockErr != nil {
		fmt.Fprintln(stderr, lockErr.Error())
		return ExitFailure
	}
	if lock == nil {
		// The repair itself did not run: the lock holder only syncs the skill
		// when the binary changed, so reporting success would tell the caller
		// (a repair script, say) that the tree was rewritten when it was not.
		// Transient so a wrapper retries once the other update is done.
		fmt.Fprintln(stderr, "TokenBoard self-update already in progress; the skill repair did not run — rerun after it finishes")
		return ExitTransient
	}
	defer func() { _ = lock.Release() }()

	// The explicit subcommand is the repair channel: it re-installs the skill
	// tree even when the binary already runs that version (a missing or
	// damaged tree must be recoverable without bumping the client).
	result, err := selfupdate.SelfUpdateSkillRepair(selfupdate.Input{
		Repo: firstNonEmpty(strings.TrimSpace(flags["repo"]), strings.TrimSpace(env("TOKENBOARD_RELEASE_REPO"))),
		Tag:  firstNonEmpty(strings.TrimSpace(flags["tag"]), strings.TrimSpace(env("TOKENBOARD_RELEASE_TAG"))),
		Env:  env,
		Stderr: func(line string) {
			fmt.Fprintln(stderr, upload.RedactURLs(line))
		},
	}, skillDir)
	if err != nil {
		fmt.Fprintln(stderr, upload.RedactURLs(err.Error()))
		return ExitFailure
	}
	// The repair resolves the feed's latest release. When that is newer than
	// the running binary, the tree now carries scripts built for a release
	// this binary does not implement — the opposite direction of the
	// automatic path's same-tag sync. Say so; pin --tag to match instead.
	if result.Updated {
		if current := strings.TrimPrefix(selfupdate.CurrentVersion(), "v"); current != "" && current != "dev" && result.Version != current {
			fmt.Fprintf(stderr, "TokenBoard skill repair installed %s but this binary runs %s; update the binary or pin --tag %s to keep them in step\n", result.Version, current, current)
		}
	}
	payload := map[string]any{"version": result.Version, "updated": result.Updated}
	if result.ManagedBy != "" {
		payload["managedBy"] = result.ManagedBy
	}
	encoded, _ := json.MarshalIndent(payload, "", "  ")
	fmt.Fprintln(stdout, string(encoded))
	return ExitOK
}

func usageLine() string {
	return fmt.Sprintf("Usage: tokenboard <preview|sync|warm-hooks|routing-status|self-update|self-update skill> [--source %s]",
		strings.Join(sourceChoices(), "|"))
}

func versionString() string {
	return "tokenboard (go) " + Version
}

// Version is stamped at build time via -ldflags; "dev" otherwise.
var Version = "dev"

// acknowledgeUploadCursors marks the just-uploaded snapshots as acknowledged
// in each source's cursor, so they stop being re-emitted. Only an upload that
// actually succeeded reaches here: acknowledging a failed run would silently
// drop the usage it carried.
//
// Within a successful run the groups come from result.Delivered plus the rows
// the uploader dropped for a reason that can never change, not from the
// collection. A row whose usageDate is outside the server's window never
// reached the server, so acknowledging it blindly would clear the pending entry
// it lives in — a clock that jumped a day ahead would lose that day for good
// instead of retrying it. An invalid or before-history-window date can never
// become uploadable, though, so its entry may be cleared; leaving it pending
// would rescan its file and repeat the warning on every run.
//
// Mirrors the TS shouldAckCursor rule: the Antigravity sources always
// acknowledge (their cursors track session markers), the session-file sources
// only in hook mode (a range-mode run re-reads through ccusage anyway, and
// acknowledging would clear a pending entry a later hook still needs).
func acknowledgeUploadCursors(
	stateDir string,
	outcome collection,
	delivered upload.Result,
	options Options,
	cursorScope string,
	env Env,
) error {
	hookMode := env("TOKENBOARD_HOOK_MODE") == "1"
	// A Codex row dropped only for being too far in the future keeps its file
	// queued: the per-file acknowledgement cannot tell which file the row came
	// from, so it is skipped this run and the group rule withholds the affected
	// file until the clock catches up.
	codexSkipFileAck := false
	for _, rejected := range delivered.Rejected {
		if rejected.Snapshot.Source == contract.SourceCodex && rejected.Issue == "too-far-future" {
			codexSkipFileAck = true
		}
	}
	// A row the server blocked this run is not in Delivered, so group
	// acknowledgement already withholds it — but the Codex file-level rule
	// would still clear the file and retire a blocked row it cannot name. The
	// same trap exists for withheld rows: they were posted, but never landed in
	// the table, and the file revision says nothing about which file held them.
	codexSkipFileAck = codexSkipFileAck || len(delivered.Blocked) > 0 || len(delivered.Withheld) > 0
	for _, source := range outcome.collectedSources {
		acknowledged := map[string]bool{}
		for _, snapshot := range delivered.Delivered {
			if snapshot.Source != source {
				continue
			}
			acknowledged[snapshot.AckGroupKey()] = true
		}
		for _, rejected := range delivered.Rejected {
			if rejected.Snapshot.Source != source || rejected.Issue == "too-far-future" {
				continue
			}
			acknowledged[rejected.Snapshot.AckGroupKey()] = true
		}
		if source == contract.SourceCodex {
			if !hookMode {
				continue
			}
			// Codex acknowledges per file per cursor scope: a hook run can
			// upload a partial (date, model) group, so the file revision is
			// the only proof of what reached the server. The scopes come from
			// the same plan the hook runs use, so a profile cursor is never
			// confused with the legacy one.
			//
			// The file list alone proves nothing if one of these rows was
			// dropped past the accepted date window: clearing the pending file
			// would retire it without ever uploading the dropped bytes. The TS
			// side reads its metadata off the delivered snapshots and falls back
			// to the delivered-group rule when it is absent; mirror that.
			var ackErr error
			if len(acknowledged) > 0 && !codexSkipFileAck {
				ackErr = acknowledgeCodexCursors(stateDir, outcome.codexAcknowledgement, env)
			} else {
				ackErr = acknowledgeCodexGroups(stateDir, acknowledged, env)
			}
			if ackErr != nil {
				return fmt.Errorf("%s cursor acknowledgement failed: %w", source, ackErr)
			}
			continue
		}
		if source != contract.SourceAntigravityCLI &&
			source != contract.SourceAntigravity && source != contract.SourceAntigravityIDE {
			if !hookMode {
				continue
			}
			// Only Codex scopes its cursor by profile; the session-file sources
			// write the unscoped `claude-code-cursor.json`, and the TS side
			// passes `undefined` here for exactly that reason. Passing the
			// endpoint origin instead pointed the acknowledgement at a
			// `<base>.server-<hash>.json` file that never exists — and reading
			// a missing cursor is not an error, so the run "succeeded" while
			// no pending entry was ever cleared.
			if err := sessioncursor.AcknowledgePendingUploads(sessioncursor.AcknowledgeInput{
				StateDir:           stateDir,
				Source:             source,
				AcknowledgedGroups: acknowledged,
			}); err != nil {
				return fmt.Errorf("%s cursor acknowledgement failed: %w", source, err)
			}
			continue
		}
		// The three Antigravity sources keep separate cursor key families and
		// separate compaction rules, so each is acknowledged by its own
		// package. The CLI source owns this one; the two GUI sources own theirs.
		var ackErr error
		if source == contract.SourceAntigravityCLI {
			ackErr = antigravityprovider.AcknowledgeSourceCursor(antigravityprovider.AcknowledgeSourceInput{
				StateDir:           stateDir,
				Source:             source,
				CursorScope:        cursorScope,
				AcknowledgedGroups: acknowledged,
				Since:              options.Since,
				Timezone:           options.Timezone,
			})
		} else {
			ackErr = antigravityguiprovider.AcknowledgeSourceCursor(antigravityguiprovider.AcknowledgeSourceInput{
				StateDir:           stateDir,
				Source:             source,
				CursorScope:        cursorScope,
				AcknowledgedGroups: acknowledged,
				Since:              options.Since,
				Timezone:           options.Timezone,
			})
		}
		if ackErr != nil {
			return fmt.Errorf("%s cursor acknowledgement failed: %w", source, ackErr)
		}
	}
	return nil
}

// codexAckScopes resolves the cursor scopes a Codex acknowledgement visits:
// the legacy cursor always, plus one per profile when the profile cursors are
// in use.
func codexAckScopes(stateDir string, env Env) ([]string, error) {
	homes, err := codex.ResolveHomes(codex.ResolveHomesInput{
		JSONValue:   env("TOKENBOARD_CODEX_HOMES_JSON"),
		LegacyValue: env("CODEX_HOME"),
	})
	if err != nil {
		return nil, err
	}
	plan, err := codex.ResolveHookCursorPlan(homes, stateDir)
	if err != nil {
		return nil, err
	}
	scopes := []string{""}
	if plan.UsesProfileCursors {
		scopes = append(scopes, plan.CursorScopes...)
	}
	return scopes, nil
}

// acknowledgeCodexCursors ports the Codex branch of ackUploadCursors: every
// cursor scope the plan names is acknowledged with the files this run
// uploaded for it. A scope the run uploaded nothing for is still visited, so
// an empty acknowledgement clears nothing rather than skipping the scope.
func acknowledgeCodexCursors(
	stateDir string,
	acknowledgement []collect.CursorScopeFiles,
	env Env,
) error {
	scopes, err := codexAckScopes(stateDir, env)
	if err != nil {
		return err
	}
	filesByScope := map[string][]sessioncursor.AcknowledgedFile{}
	for _, entry := range acknowledgement {
		filesByScope[entry.CursorScope] = entry.Files
	}
	for _, scope := range scopes {
		files := filesByScope[scope]
		if files == nil {
			files = []sessioncursor.AcknowledgedFile{}
		}
		if err := sessioncursor.AcknowledgePendingUploads(sessioncursor.AcknowledgeInput{
			StateDir:          stateDir,
			Source:            contract.SourceCodex,
			CursorScope:       scope,
			AcknowledgedFiles: files,
		}); err != nil {
			return err
		}
	}
	return nil
}

// acknowledgeCodexGroups is the fallback the TS side takes when the upload
// delivered no Codex row: the per-file list is metadata on the snapshots that
// uploaded, so an empty delivery leaves nothing to read it from, and the plain
// group rule applies instead. A pending file keeps its flag unless every
// snapshot it carries belongs to a group the server accepted.
func acknowledgeCodexGroups(stateDir string, groups map[string]bool, env Env) error {
	scopes, err := codexAckScopes(stateDir, env)
	if err != nil {
		return err
	}
	for _, scope := range scopes {
		if err := sessioncursor.AcknowledgePendingUploads(sessioncursor.AcknowledgeInput{
			StateDir:           stateDir,
			Source:             contract.SourceCodex,
			CursorScope:        scope,
			AcknowledgedGroups: groups,
		}); err != nil {
			return err
		}
	}
	return nil
}
