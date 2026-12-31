package ccusagetool

// The in-process report source for the twelve ccusage tool sources (S4a, plus
// the copilot adapter in S4b). This is the same seam as the Codex adapter
// (providers/codex/native.go): the provider pipeline above it is unchanged and
// only the step that ran `ccusage <tool> daily|session --json` is replaced with
// the native adapter's report.
//
// Two contracts are preserved verbatim:
//
//   - the report shape is what ccusage prints (`{daily|monthly|sessions,
//     totals}` with the `sessionId` period key), so ccusage.NormalizeCcusageDailyJSON
//     still turns it into contract.Snapshot;
//   - pricing comes from the same merged config ccusage would have read:
//     ResolveScope for `<tool> <report>` replayed onto the embedded corpus. The
//     tools never read `speed` (Codex only) and always run offline here, so the
//     frozen corpus is the whole price table.

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/MisonL/TokenBoard/clients/go/internal/ccusage"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	// The copilot adapter registers itself from its init(); this import is
	// what puts that registration into every production build. A _test.go
	// import would not (TestCopilotAdapterIsImportedFromAProductionFile).
	_ "github.com/MisonL/TokenBoard/clients/go/internal/collect/adapters/copilot"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/adapters/tools"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
	"github.com/MisonL/TokenBoard/clients/go/internal/pricing"
)

// nativeCollect is the native entry point: the same pipeline as Collect, with
// the in-process report source.
func nativeCollect(ctx context.Context, source contract.Source, options Options) ([]contract.Snapshot, error) {
	return Collect(ctx, source, options)
}

// nativeProvider is the collect.Provider registered under RegisterNative for
// every tool source that has a native adapter.
type nativeProvider struct{ source contract.Source }

func (p nativeProvider) Collect(ctx context.Context, options collect.Options) ([]contract.Snapshot, error) {
	return nativeCollect(ctx, p.source, Options{
		Timezone: options.Timezone,
		Since:    options.Since,
		Until:    options.Until,
		StateDir: options.StateDir,
		HomeDir:  options.HomeDir,
		Stderr:   options.Stderr,
		Env:      options.EnvValue,
	})
}

// nativeToolRunner answers one `ccusage <tool> <report> --json …` invocation.
type nativeToolRunner struct {
	prepared pricing.PreparedConfig
	homeDir  string
	debug    func(string)
	// envFn is the provider's configuration probe (TOKENBOARD_* and, in tests,
	// injected data-dir overrides). The adapters read the tool data-directory
	// variables (AMP_DATA_DIR, …) the way the ccusage subprocess would: from
	// the process environment, with a non-empty provider value winning. A
	// set-but-empty variable keeps its "zero roots" meaning through LookupEnv.
	envFn func(string) string
	// overrides are test-only data-directory values that win over both envFn
	// and the process environment (the copilot goldens point COPILOT_HOME at
	// their fixture tree this way, even when the maintainer's shell sets it).
	overrides map[string]string
	pricing   map[string]nativeToolPricing
	// reportedReadErrors dedupes the read failures across the two reports one
	// Collect runs (daily, then session): both scan the same files, so a single
	// unreadable one would otherwise print the same line twice. The key is the
	// file's full-path identity, not the printed line, so two different files
	// that happen to share a base name (e.g. a `logs.json` in each project dir)
	// are still reported separately rather than merged into one.
	reportedReadErrors map[string]bool
	// reportedGaps keeps one partial line per source across the two reports one
	// Collect runs. Both scan the same tree, so an untouched tally would print the
	// same gap twice, and `sync.mjs` sums the `<n>` of every line it sees for a
	// source - a duplicate line reports a hole twice the size of the real one.
	reportedGaps map[string]bool
}

type nativeToolPricing struct {
	corpus nativepricing.Corpus
	mode   nativepricing.CostMode
}

func newNativeToolRunner(prepared pricing.PreparedConfig, homeDir string, env func(string) string, debug func(string)) *nativeToolRunner {
	if env == nil {
		env = func(string) string { return "" }
	}
	return &nativeToolRunner{prepared: prepared, homeDir: homeDir, envFn: env, debug: debug,
		pricing: map[string]nativeToolPricing{}, reportedReadErrors: map[string]bool{}, reportedGaps: map[string]bool{}}
}

// reportReadErrors prints the read failures the adapter recorded, each once
// across the two reports of one Collect run. debug is the operator sink; with
// no sink there is nowhere to print, so a nil debug is a no-op rather than a
// silent drop the caller could observe.
func (runner *nativeToolRunner) reportReadErrors(readErrors []tools.ReadError) {
	if runner.debug == nil {
		return
	}
	for _, entry := range readErrors {
		if runner.reportedReadErrors[entry.Identity] {
			continue
		}
		runner.reportedReadErrors[entry.Identity] = true
		runner.debug(entry.Line)
	}
}

// gapSourceForCommand maps one ccusage subcommand name back to the contract source its
// partial line has to name. The two differ in exactly one case (`gemini-cli` runs as
// `gemini`), and the slug is a closed set on the skill side: an off-set slug is counted as
// `partialOther` there and loses its attribution, so an unmapped command prints nothing
// rather than printing a line nobody can attribute.
func gapSourceForCommand(command string) (contract.Source, bool) {
	for _, source := range contract.CcusageToolSources() {
		if name, ok := contract.CcusageToolCommand(source); ok && name == command {
			return source, true
		}
	}
	return "", false
}

// reportGap prints the discovery walk's gap line, once per source per Collect, on the same
// operator sink as the read failures. It is called only after the round produced a report,
// so a round the caller records as `failed` never also claims partial success.
func (runner *nativeToolRunner) reportGap(gaps *sessionscan.PartialTally, command string) {
	if runner.debug == nil || gaps == nil {
		return
	}
	source, ok := gapSourceForCommand(command)
	if !ok {
		return
	}
	line := gaps.Line(string(source))
	if line == "" {
		return
	}
	if runner.reportedGaps[string(source)] {
		return
	}
	runner.reportedGaps[string(source)] = true
	runner.debug(line)
}

// toolEnvLookup layers the provider probe over the process environment the way
// the subprocess would inherit it. commandEnv is the invocation's own
// KEY=VALUE list (ccusage.CommandOptions.Env): the subprocess path handed it to
// the child, so its entries have to win here too, or a caller that scopes a
// run to a data directory would silently read the default one.
func (runner *nativeToolRunner) toolEnvLookup(commandEnv []string) func(string) (string, bool) {
	fromCommand := make(map[string]string, len(commandEnv))
	for _, entry := range commandEnv {
		if key, value, ok := strings.Cut(entry, "="); ok {
			fromCommand[key] = value
		}
	}
	return func(key string) (string, bool) {
		if value, overridden := runner.overrides[key]; overridden {
			return value, true
		}
		if value, given := fromCommand[key]; given {
			return value, true
		}
		if value := runner.envFn(key); value != "" {
			return value, true
		}
		return os.LookupEnv(key)
	}
}

// Run implements ccusage.CommandRunner.
func (runner *nativeToolRunner) Run(ctx context.Context, _ string, args []string, options ccusage.CommandOptions) (any, error) {
	// The subprocess path bounds the run by killing the child at TimeoutMs.
	// Here the same budget becomes a context deadline that LoadCommandInWindow
	// hands to the adapter, whose per-file loops check it between files; an
	// over-budget scan therefore stops where a killed child would have, and the
	// run fails with nativeTimeoutError.
	var budgetCtx context.Context
	if options.TimeoutMs > 0 {
		var cancel context.CancelFunc
		budgetCtx, cancel = context.WithTimeout(ctx, ccusage.TimeoutBudget(options.TimeoutMs))
		defer cancel()
		ctx = budgetCtx
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	call, err := parseNativeToolArgs(args)
	if err != nil {
		return nil, err
	}
	resolved, err := runner.pricingFor(call)
	if err != nil {
		return nil, err
	}
	// Files the adapter could not read at all are reported once the load
	// returns. They are not a source failure: failing the whole source would
	// drop every other file's usage, and the adapter has already kept the rest.
	// The report still carries the rows it could read. A line already printed
	// for the daily report is not repeated for the session one: both scan the
	// same files.
	var readErrors []tools.ReadError
	// The discovery ceilings are counted for this invocation and printed only if the
	// round delivers; a new tally per report keeps a failed daily run from leaking its
	// cuts into the session line.
	gaps := sessionscan.NewPartialTally()
	opts := tools.Options{
		Env:        runner.toolEnvLookup(options.Env),
		Timezone:   call.timezone,
		Mode:       resolved.mode,
		Corpus:     resolved.corpus,
		Debug:      runner.debug,
		ReadErrors: &readErrors,
		Gaps:       gaps,
	}
	if runner.homeDir != "" {
		opts.HomeDir = func() (string, error) { return runner.homeDir, nil }
	}
	// The window reaches the adapters that narrow themselves (the copilot
	// reconciliation, loader.rs:81-91); the report filter below still applies
	// the same bounds to the rows.
	sinceMs, untilMs := tools.DateRangeBoundsMs(call.since, call.until, call.timezone)
	entries, err := tools.LoadCommandInWindow(ctx, call.command, opts,
		&tools.Window{Since: call.since, Until: call.until, SinceMs: sinceMs, UntilMs: untilMs})
	// Report the per-file read failures before deciding what the load produced:
	// a load that aborts still had files it could not read, and dropping those
	// records (the old order returned on the error first) would hide why.
	runner.reportReadErrors(readErrors)
	if err != nil {
		if budgetCtx != nil && budgetCtx.Err() == context.DeadlineExceeded {
			return nil, nativeTimeoutError(options.TimeoutMs, args)
		}
		return nil, err
	}
	kind := tools.Daily
	if call.report == "session" {
		kind = tools.Session
	}
	var rows []tools.Row
	var totals tools.Totals
	if call.command == "qwen" && kind == tools.Session {
		// qwen applies its window differently per report (lib.rs:22-31):
		// daily/monthly drop out-of-window entries before summarising, while
		// session keeps every entry, summarises, and filters rows by
		// lastActivity (lib.rs:53-67) - so a session spanning the window start
		// keeps its earlier usage.
		rows, _ = tools.Summarize(entries, kind)
		rows = tools.FilterQwenSessionRows(rows, call.since, call.until)
		totals = tools.TotalsFromRows(rows)
	} else {
		rows, totals = tools.Summarize(filterToolEntries(entries, call), kind)
	}
	var document map[string]any
	if call.command == "qwen" {
		// qwen is the one source whose empty report prints `"totals": null`
		// (qwen/src/report.rs:11-20).
		document = tools.QwenReportJSON(rows, totals, kind)
	} else {
		sessionMetadata := kind == tools.Session && tools.RichSessionMetadata(call.command)
		document = tools.ReportJSON(rows, totals, kind, sessionMetadata)
	}
	encoded, err := json.Marshal(document)
	if err != nil {
		return nil, fmt.Errorf("ccusage tool native report: %w", err)
	}
	decoded, err := ccusage.DecodeJSON(encoded)
	if err != nil {
		return nil, fmt.Errorf("ccusage tool native report: %w", err)
	}
	runner.reportGap(gaps, call.command)
	return decoded, nil
}

// filterToolEntries is filter_loaded_entries_by_date (adapters/common/src/lib.rs:48-59):
// the entry's local date must fall inside the window, both ends inclusive.
// qwen's session report is the documented exception and is handled after
// summarisation instead (see Run).
func filterToolEntries(entries []tools.Entry, call nativeToolCall) []tools.Entry {
	if call.since == "" && call.until == "" {
		return entries
	}
	kept := entries[:0]
	for _, entry := range entries {
		if tools.DateWithinRange(entry.Date, call.since, call.until) {
			kept = append(kept, entry)
		}
	}
	return kept
}

// nativeToolCall is what the runner reads out of one invocation.
type nativeToolCall struct {
	command  string
	report   string
	since    string
	until    string
	timezone string
	// mode is the --mode override; empty means the config's mode applies.
	mode string
}

// parseNativeToolArgs parses the argument list the provider builds. Unknown
// flags are an error: the native source must not silently ignore a flag a
// future provider starts passing.
func parseNativeToolArgs(args []string) (nativeToolCall, error) {
	if len(args) < 2 {
		return nativeToolCall{}, fmt.Errorf("ccusage tool native report: unexpected arguments %v", args)
	}
	call := nativeToolCall{command: args[0], report: args[1]}
	switch call.report {
	case "daily", "session":
	default:
		return nativeToolCall{}, fmt.Errorf("ccusage tool native report: unsupported report %q", call.report)
	}
	for index := 2; index < len(args); index++ {
		arg := args[index]
		name, inline, hasInline := strings.Cut(arg, "=")
		switch name {
		case "--json", "--offline", "--single-thread", "--compact":
			if hasInline {
				return nativeToolCall{}, fmt.Errorf("ccusage tool native report: unexpected value in %q", arg)
			}
		case "--since", "--until", "--timezone", "--config", "--mode":
			value := inline
			if !hasInline {
				index++
				if index >= len(args) {
					return nativeToolCall{}, fmt.Errorf("ccusage tool native report: missing value for %q", name)
				}
				value = args[index]
			}
			switch name {
			case "--since":
				call.since = value
			case "--until":
				call.until = value
			case "--timezone":
				call.timezone = value
			case "--mode":
				if value != "auto" && value != "calculate" && value != "display" {
					return nativeToolCall{}, fmt.Errorf("ccusage tool native report: unsupported mode %q", value)
				}
				call.mode = value
			}
			// --config is resolved from the prepared config, which is the same
			// file the subprocess path would have read.
		default:
			return nativeToolCall{}, fmt.Errorf("ccusage tool native report: unknown argument %q", arg)
		}
	}
	if call.timezone == "" {
		call.timezone = "UTC"
	}
	return call, nil
}

// pricingFor resolves the corpus and cost mode for one invocation. A --mode
// flag on the command line beats the config's (ccusage's CLI overrides the
// config file), so it is part of the cache key.
func (runner *nativeToolRunner) pricingFor(call nativeToolCall) (nativeToolPricing, error) {
	key := call.command + "\x00" + call.report + "\x00" + call.mode
	if cached, ok := runner.pricing[key]; ok {
		return cached, nil
	}
	scope := runner.prepared.ResolveScope(pricing.Scope{Agent: call.command, Report: call.report})
	if call.mode != "" {
		scope.Mode = call.mode
	}
	corpus, err := nativepricing.LoadEmbeddedCorpus()
	if err != nil {
		return nativeToolPricing{}, err
	}
	if len(scope.Overrides) > 0 {
		corpus, err = corpus.WithCatalogueOverrides(scope.Overrides, runner.prepared.CatalogueExactOnlyModelIDs)
		if err != nil {
			return nativeToolPricing{}, err
		}
	}
	resolved := nativeToolPricing{corpus: corpus, mode: toolCostMode(scope.Mode)}
	runner.pricing[key] = resolved
	return resolved, nil
}

// toolCostMode maps the config's mode string onto the pricing engine's ladder.
func toolCostMode(mode string) nativepricing.CostMode {
	switch mode {
	case "calculate":
		return nativepricing.ModeCalculate
	case "display":
		return nativepricing.ModeDisplay
	default:
		return nativepricing.ModeAuto
	}
}

// nativeTimeoutError keeps the wording describeCommandFailure gives the
// subprocess path.
func nativeTimeoutError(timeoutMs int, args []string) error {
	return fmt.Errorf("Command timed out after %dms: %s", timeoutMs,
		strings.Join(append([]string{"ccusage"}, args...), " "))
}

func init() {
	for _, source := range contract.CcusageToolSources() {
		collect.RegisterNative(source, nativeProvider{source: source})
	}
}
