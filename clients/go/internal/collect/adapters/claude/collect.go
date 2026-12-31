package claude

// The collect entry point is the fifth layer of the port: it wires discovery
// (paths.go), the two line parsers (entry.go), the pricing pass (cost.go), the
// dedupe index (dedupe.go) and the report builders (daily.go, session.go) the
// same way ccusage's two report commands do, against ccusage v20.0.33
// (commit 1308c416):
//
//	rust/adapters/claude/src/paths.rs    usage_files, split_files_before_since
//	rust/adapters/claude/src/lib.rs      read_usage_file + push_deduped_entry (session chain)
//	rust/adapters/claude/src/daily.rs    read_daily_usage_file + push_deduped_daily_entry (daily chain)
//	rust/crates/ccusage-core/src/fast.rs ByteLines (line splitting)
//	rust/crates/ccusage/src/commands/mod.rs  run_daily, run_session
//
// The two chains are independent end to end. `ccusage claude daily` and
// `ccusage claude session` are separate processes upstream, each reading the
// files, pricing its own entries and running its own dedupe index; sharing one
// entry stream here would let one chain's parser or survives-set leak into the
// other. The daily parser accepts the AgentProgress wrapper and therefore sees
// a superset of lines (daily.rs:182-227).

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/claudedisplay"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionusage"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// Options configures one collection. Zero values mean "not configured": the
// caller (the claudecode provider) resolves the real timezone and roots.
type Options struct {
	// Timezone is the IANA zone every date is attributed to. It is required:
	// the zero value is NOT treated as UTC, and Collect rejects an empty,
	// whitespace-only or unloadable zone before it prunes or reports anything.
	Timezone string
	// Since and Until bound the window in either documented spelling
	// (YYYY-MM-DD or YYYYMMDD, cli-parser parser.rs:1048), and Collect
	// validates them with sessionusage.AssertValidDateFilterRange before they
	// reach the prune or the reports. "" leaves either side open; Since also
	// accepts "all" for an open lower bound, while Until rejects it - the
	// shared validator refuses an "all" upper bound (sessionusage.go:437-444),
	// the same rule the collector's TypeScript side applies.
	Since string
	Until string
	// Roots is the resolved config-directory set (ResolveRoots). Empty Dirs is
	// an empty window, not an error.
	Roots Roots
	// Overrides is the provider's pricing.Prepare output for the DAILY report
	// scope; nil means none.
	Overrides map[string]any
	// ExactOnlyOverrides is pricing.PreparedConfig.CatalogueExactOnlyModelIDs:
	// the catalogue-derived override keys that answer exact lookups only. The
	// set does not vary by report scope, so the session chain reads it too.
	ExactOnlyOverrides map[string]bool
	// Mode is ccusage's --mode for the DAILY report scope. The zero value is
	// ModeAuto, the ccusage default (types.rs:65).
	Mode CostMode
	// SessionOverrides and SessionMode are the same knobs resolved for the
	// SESSION report scope. ccusage reads `claude daily` and `claude session` as
	// separate invocations and resolves `commands["claude session"]` /
	// `claude.commands.session` for the second one, so a config that scopes its
	// overrides per report must bill the session chain from its own layer. A
	// nil SessionOverrides falls back to Overrides; a zero SessionMode has no
	// usable zero value (ModeAuto is 0), so the provider always sets it.
	SessionOverrides map[string]any
	SessionMode      CostMode
	// HasSessionScope reports whether SessionOverrides/SessionMode were
	// resolved; when false the session chain reuses the daily scope, which is
	// what a caller that predates per-report scoping meant.
	HasSessionScope bool
	// Routing is the optional stage-2 gateway-routing round. nil leaves the
	// collection exactly as the ccusage port produced it: no decisions are
	// replayed, booked or priced, and the reports are unchanged. The caller
	// loads State (routing.LoadState) before Collect; the daily chain is the
	// only decision point and the session chain always runs ReadOnly.
	Routing *routing.RoundConfig
	// RoutingDisplayOf resolves a renamed raw model to its delivery key, with
	// the same "-fast" suffix and environment alias rule as displayModel. nil
	// uses claudedisplay.RawDisplayName.
	RoutingDisplayOf func(raw string, fast bool) string
	// RoutingClasses, when non-nil, is called once on the DAILY chain after
	// the round resolves with the in-window classes and their per-class
	// resolutions (decisions already booked and step-2 pinning applied). It is
	// a read-only observer: it must not mutate the slices or the round state.
	// The hook provider uses it to name its incremental rows from the same
	// class mapping the recompute produced. The session chain never calls it
	// because it is read-only and its survivors are a subset of the daily one.
	RoutingClasses func(classes []routing.Class, resolved []routing.Resolved)
	// Stderr receives progress lines such as the --since prune report. nil
	// discards them.
	Stderr func(string)
	// Now is the wall clock for clock-dependent decisions (the --since prune
	// bound). Zero means time.Now(); tests pin it.
	Now time.Time
}

// Collect produces the two ccusage-compatible reports for one collection:
// the daily document and the session document, both already-priced,
// deduplicated and date-filtered JSON.
//
// It does NOT normalize into contract snapshots; the provider feeds the two
// documents through ccusage.DecodeJSON and NormalizeCcusageDailyJSON.
//
// An empty window (no roots, no transcripts, everything pruned, every line
// dropped) returns the empty report documents, not nil and not an error.
func Collect(ctx context.Context, opts Options) (dailyJSON, sessionsJSON []byte, err error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	// Timezone is required and must load (Options.Timezone). Rejecting a bad
	// value here matters because its three consumers otherwise fall back
	// differently: the prune uses the system zone for an empty value
	// (pruneLocation) but is not reached at all without --since, and the
	// reports (sessionusage.FormatDate) silently fall back to UTC for any zone
	// that fails to load. A typo would therefore reshuffle which day a
	// midnight-adjacent row lands on, differently in each step.
	if strings.TrimSpace(opts.Timezone) == "" {
		return nil, nil, errors.New("claude: Options.Timezone is required and must not be empty")
	}
	if _, err := contract.LoadLocation(opts.Timezone); err != nil {
		return nil, nil, fmt.Errorf("claude: Options.Timezone %q: %w", opts.Timezone, err)
	}
	// Validate --since/--until once, before either the prune or a report sees
	// them. An unvalidated bound used to empty every row silently: a spelling
	// like "2026-09-25T00:00:00Z" survives compactDateBound but never compares
	// equal to a YYYYMMDD date. "all" (lower bound only) and "" mean no bound.
	// The field labels match the ccusage path's buildRangeArgs ("Claude since
	// date"), so the same bad input reads the same whether the native switch is
	// flipped; tooling that classifies errors by text keeps working.
	sinceBound, untilBound, err := sessionusage.AssertValidDateFilterRange(
		opts.Since, opts.Until, "Claude since date", "Claude until date")
	if err != nil {
		return nil, nil, err
	}
	now := opts.Now
	if now.IsZero() {
		now = time.Now()
	}
	stderr := opts.Stderr
	if stderr == nil {
		stderr = func(string) {}
	}

	// ScanFiles sorts by full path. The replacement ladder decides the survivor
	// whenever it finds a difference; only a full tie reaches this order, where
	// the first-seen entry survives, and the dedupe also reports survivors in
	// this order (lib.rs:198-212, daily.rs:582-601). It must not be re-sorted or
	// split across goroutines. The "" projectFilter means no project filter,
	// which matches production (nothing in TokenBoard passes --project); a
	// project filter, if one were ever added, would have to filter each entry
	// before index.Add in streamFile, because upstream filters before dedupe
	// (lib.rs:175-179).
	files, err := ScanFiles(opts.Roots, "")
	if err != nil {
		return nil, nil, err
	}
	// --since drops whole session groups from the file list; --until never
	// narrows it (paths.rs:117-172). Both report commands prune this way:
	// run_daily via daily.rs:36 and run_session via load_entries_since.
	//
	// The skip is summarized in one line rather than reported per file: the
	// callback runs for every pruned transcript (thousands on a normal
	// machine), each line carried an absolute path, and the skill's failure
	// formatter keeps the first non-noise stderr line as the error message - so
	// per-file noise both buried the real error and leaked the home directory.
	skipped := 0
	files, err = PruneByMTime(files, compactDateBound(sinceBound), opts.Timezone, now, func(string) {
		skipped++
	})
	if err != nil {
		return nil, nil, err
	}
	if skipped > 0 {
		plural := ""
		if skipped != 1 {
			plural = "s"
		}
		stderr(fmt.Sprintf("Skipped %d Claude session file%s last written before the --since window", skipped, plural))
	}

	// One pricing function per chain, exactly like each ccusage command loads
	// its pricing map once and prices every entry before dedup. The two chains
	// are separate ccusage invocations, so each gets the scope resolved for its
	// own report: a config that overrides `claude session` pricing must not
	// reprice the daily chain with it, and vice versa.
	cost, err := NewCostFunc(opts.Overrides, opts.ExactOnlyOverrides, opts.Mode)
	if err != nil {
		return nil, nil, err
	}
	sessionCost := cost
	if opts.HasSessionScope {
		// The documented fallback: a caller that only sets HasSessionScope
		// means "the session report shares the daily scope", so nil overrides
		// must not silently drop every override on the session chain.
		sessionOverrides := opts.SessionOverrides
		if sessionOverrides == nil {
			sessionOverrides = opts.Overrides
		}
		sessionCost, err = NewCostFunc(sessionOverrides, opts.ExactOnlyOverrides, opts.SessionMode)
		if err != nil {
			return nil, nil, err
		}
	}

	dailyIndex := NewDedupe(DedupeDaily)
	dailyEntries, err := streamChain(ctx, files, ParseDailyLineEntries, cost, dailyIndex, stderr)
	if err != nil {
		return nil, nil, err
	}
	sessionIndex := NewDedupe(DedupeEntry)
	sessionEntries, err := streamChain(ctx, files, ParseLineEntries, sessionCost, sessionIndex, stderr)
	if err != nil {
		return nil, nil, err
	}

	if opts.Routing != nil {
		displayOf := opts.RoutingDisplayOf
		if displayOf == nil {
			displayOf = claudedisplay.RawDisplayName
		}
		// The daily chain is the only decision point: it accepts the
		// AgentProgress wrapper, so its survivors are a superset of the
		// session chain's. The session chain replays booked decisions
		// read-only; letting it decide would pin a class whose wrapper-only
		// bearer is invisible here and overwrite the daily decision (spec L174).
		dailyConfig := *opts.Routing
		dailyEntries = applyRouting(dailyEntries, dailyIndex, cost, displayOf,
			opts.Timezone, sinceBound, untilBound, dailyConfig, opts.RoutingClasses)
		sessionConfig := *opts.Routing
		sessionConfig.ReadOnly = true
		sessionEntries = applyRouting(sessionEntries, sessionIndex, sessionCost, displayOf,
			opts.Timezone, sinceBound, untilBound, sessionConfig, nil)
	}

	dailyJSON = BuildDaily(dailyEntries, DailyOptions{
		Timezone: opts.Timezone,
		Since:    sinceBound,
		Until:    untilBound,
	})
	sessionsJSON = BuildSessions(sessionEntries, SessionOptions{
		Timezone: opts.Timezone,
		Since:    sinceBound,
		Until:    untilBound,
	})
	return dailyJSON, sessionsJSON, nil
}

// compactDateBound strips the dashes from an already-validated --since bound to
// the compact YYYYMMDD form parse_compact_date reads (date_utils.rs:179-204,
// 212-230), the way normalize_date_bound compacts the dashed spelling
// (cli/src/types.rs:82-110). Collect runs the bound through
// sessionusage.AssertValidDateFilterRange first, so this only has to handle the
// empty value (no --since) and the two documented spellings.
func compactDateBound(value string) string {
	if value == "" {
		return ""
	}
	return strings.ReplaceAll(value, "-", "")
}

// transcriptReadBufferBytes sizes the per-file read buffer. Tool results and
// pasted content push transcript lines well past bufio's 4 KiB default; a
// buffer that holds a whole line lets ReadBytes hand it back after one fill,
// where the default would reassemble it from dozens of fragments.
const transcriptReadBufferBytes = 256 * 1024

// resolveRound is the routing resolver reached from this adapter. It is a
// variable only so tests can pin that each chain calls it once per round;
// production code never replaces it.
var resolveRound = routing.ResolveRound

// applyRouting turns the dedupe survivors into routing classes and writes the
// resolved model, price and display back before the report builders run.
//
// Only survivors inside the --since/--until window reach the resolver: the
// reports filter by date after building, so a class outside the window must
// neither book a decision nor count as a carrier. streamChain itself is
// untouched - dedupe and its pricing happen before the rename.
func applyRouting(entries []Entry, index *Dedupe, cost CostFunc, displayOf func(raw string, fast bool) string,
	timezone, since, until string, cfg routing.RoundConfig,
	observe func(classes []routing.Class, resolved []routing.Resolved)) []Entry {
	inWindow := func(date string) bool { return dateInRange(date, since, until) }
	cfg.InWindow = inWindow

	classes := make([]routing.Class, 0, len(entries))
	positions := make([]int, 0, len(entries))
	for position := range entries {
		entry := entries[position]
		date := sessionusage.FormatDate(entry.Timestamp, timezone)
		if !inWindow(date) {
			continue
		}
		if !cfg.ReadOnly && entry.MessageID == "" {
			// Entry-level counters belong to the caller constructing classes
			// (Task 7 ruling); ReadOnly never counts.
			cfg.Counters.AddCount(routing.CounterNoMsgID, 1)
		}
		displayName, _ := displayModel(entry)
		var identities []string
		if index != nil {
			identities = index.MemberIdentities(position)
		}
		classes = append(classes, routing.Class{
			RawModel:         entry.Model,
			Fast:             entry.Usage.Speed == speedFast,
			Skippable:        routingClassSkippable(entry),
			MemberIdentities: identities,
			DisplayName:      displayName,
			UsageDate:        date,
			TimestampMs:      entry.Timestamp.UnixMilli(),
		})
		positions = append(positions, position)
	}

	resolved := resolveRound(classes, displayOf, cfg)
	if observe != nil {
		// The caller owns the round-level entry counters (scanned, join-hit):
		// they are per claude entry, and only the caller knows the ledger index
		// a member hit or missed against. spec L195 lists them as entry-level,
		// and the resolver's booked-decision branch never reaches Candidates, so
		// counting inside the resolver would report zero on every replay round.
		observe(classes, resolved)
	}
	for classIndex, result := range resolved {
		if classIndex >= len(positions) || result.Display == nil {
			continue
		}
		if result.Model == nil {
			panic("claude: routing resolved a class without a model")
		}
		position := positions[classIndex]
		entry := entries[position]
		entry.Model = *result.Model
		entry.Cost, entry.MissingPricing = cost(entry.Model, entry.Usage, entry.Timestamp)
		entry.DisplayOverride = *result.Display
		entries[position] = entry
	}
	return entries
}

// routingClassSkippable marks classes the resolver may carry but never rename:
// an entry without a message id has no identity to book, an advisor row is not
// the parent call, and a synthetic, empty or "all" model name must never be
// turned into a real model (spec L122, L131).
func routingClassSkippable(entry Entry) bool {
	return entry.MessageID == "" || entry.Advisor || entry.IsSynthetic ||
		entry.Model == "" || entry.Model == "<synthetic>" || entry.Model == "all"
}

// streamChain reads every kept transcript in discovery order, parses each line
// with parse, prices and indexes every resulting entry, and returns the dedupe
// survivors in first-seen order.
func streamChain(ctx context.Context, files []SessionFile, parse func(string) []Entry, cost CostFunc, index *Dedupe, stderr func(string)) ([]Entry, error) {
	for _, file := range files {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if err := streamFile(ctx, file, parse, cost, index, stderr); err != nil {
			return nil, err
		}
	}
	return index.Entries(), nil
}

// streamFile feeds one transcript's lines through the chain.
//
// A file that vanished between discovery and this open is skipped with one
// diagnostic: that race (a temp project on an external volume, a cleanup pass)
// is not a read failure, and failing the whole collection over it lost every
// other source's usage in that run. The same skip exists in the Codex provider.
// Every other error here is a hard error, which is a deliberate divergence from
// ccusage: its loaders do `let Ok(content) = fs::read(path) else { return
// empty }` (lib.rs:505, daily.rs:298) and silently treat an unreadable
// transcript as an empty one. TokenBoard's collection contract is
// "a real read failure must be reported, or recorded as a visible pruning
// gap — never silently dropped" (AGENTS.md). This is a single transcript, so it
// takes the report half: the pruning-gap half belongs to the bounded walkers
// when a directory listing is refused, and it does not cover a file this
// function was handed. So an unreadable file fails the whole collection instead
// of under-counting the user's usage.
func streamFile(ctx context.Context, file SessionFile, parse func(string) []Entry, cost CostFunc, index *Dedupe, stderr func(string)) error {
	handle, err := os.Open(file.Path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			// Base name only: this line reaches the hook's error log, and the
			// full path would publish the home-directory layout there.
			stderr("Skipped a Claude session file that vanished during the scan: " + filepath.Base(file.Path))
			return nil
		}
		return fmt.Errorf("claude: open %s: %w", file.Path, err)
	}
	// A deferred Close keeps the read path simple; closing a read-only handle
	// cannot lose data, so its error is not worth failing the collection over.
	defer handle.Close()

	// Transcript lines run to hundreds of kilobytes, far past bufio's 4 KiB
	// default, so every such line would otherwise be assembled from many fills
	// and reallocations. The larger buffer moves whole lines in one read.
	reader := bufio.NewReaderSize(handle, transcriptReadBufferBytes)
	for {
		// ReadBytes has no line-length cap (bufio.Scanner's 64 KiB token limit
		// would drop long transcript lines), and it returns the final
		// unterminated chunk together with io.EOF, so the last line still
		// counts - the same split as ByteLines (fast.rs:82-99).
		raw, readErr := reader.ReadBytes('\n')
		if len(raw) > 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
			line := trimLineEnding(raw)
			entries := parse(string(line))
			for position := range entries {
				// Session identity comes from the PATH, not the line
				// (lib.rs:498-499, daily.rs:292-293). file.SessionID and
				// file.ProjectPath are ScanFiles' PathSessionParts results;
				// ProjectPath is what the session report groups on, and
				// PathSessionID is what dedupe falls back to when the line has
				// no sessionId (lib.rs:405-411).
				entries[position].PathSessionID = file.SessionID
				entries[position].ProjectPath = file.ProjectPath
				// Price before Add: the daily replacement ladder compares Cost
				// (daily.rs:317-330, 592-599).
				entries[position].Cost, entries[position].MissingPricing = cost(
					entries[position].Model, entries[position].Usage, entries[position].Timestamp)
				index.Add(entries[position])
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return fmt.Errorf("claude: read %s: %w", file.Path, readErr)
		}
	}
}

// trimLineEnding drops the \n ReadBytes kept, a trailing \r before it, and a
// leading UTF-8 BOM.
//
// encoding/json (like serde_json) skips trailing whitespace, so a CR would be
// harmless either way; stripping it keeps the parser input free of a character
// only a Windows transcript carries.
//
// The BOM is not harmless: the parser requires the line to start with `{`, so a
// stamped BOM silently dropped the entire first line, while the TS side decodes
// with `new TextDecoder('utf-8', {fatal: true})` (which strips a leading BOM)
// and counted it. The shared sessionfile reader drops it explicitly for the
// same reason; this adapter reads through its own ReadBytes loop.
func trimLineEnding(line []byte) []byte {
	line = bytes.TrimSuffix(line, []byte("\n"))
	line = bytes.TrimSuffix(line, []byte("\r"))
	return bytes.TrimPrefix(line, []byte("\xef\xbb\xbf"))
}
