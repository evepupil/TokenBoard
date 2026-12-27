// Package deepseekharness collects DeepSeek Harness (DSH) usage from its
// session event logs. It began as a port of the deleted providers/deepseek-harness.ts;
// generation-filename selection, the seeded-inherited cut, and the official
// tokenUsage fold for v2+ logs are Go-only semantics with no TS counterpart.
//
// DSH reports token counts but never a cost, so every event is priced here
// from the built-in model catalogue at its own timestamp. A model the
// catalogue has no key for keeps its row's cost at the priced part (possibly
// nothing) and is marked unpriced, which every reporting surface then shows
// as a lower bound rather than as a free price.
package deepseekharness

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/jsonl"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionusage"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/zstdframes"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
	"github.com/MisonL/TokenBoard/clients/go/internal/pricing"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
)

const (
	source = contract.SourceDeepSeekHarness
	label  = "DeepSeek Harness"

	sessionHeaderType     = "session"
	assistantMessageEvent = "assistant/message"
	assistantAttemptEvent = "assistant/attempt"
	retryStartedEvent     = "llm/retry-started"
	endSeedEvent          = "session/end-seed"

	// maxSessionFormatVersion is the newest event format this client folds.
	// The usage carriers (assistant/message, assistant/attempt,
	// llm/retry-started) are unchanged from v2 through v4; a newer generation
	// is refused rather than guessed, because migrations renumber seq and
	// misreading it would double-count rather than under-count.
	maxSessionFormatVersion = 4

	// The active log on a busy machine is a few tens of megabytes compressed
	// and a few hundred megabytes decoded. The default caps leave an order of
	// magnitude of headroom; exceeding one fails the source instead of
	// skipping the log, because a skipped active log looks like lower usage
	// on the server.
	defaultMaxCompressedBytes   int64 = 512 << 20
	defaultMaxDecompressedBytes int64 = 4 << 30

	// maxSingleFrameDecodedBytes caps one decompressed frame independently of
	// the log's total budget, so a corrupt frame cannot make the reader
	// materialize the whole multi-gigabyte budget at once. Real logs can carry
	// a large batch in one frame (a 74 MiB compressed active session decoded
	// ~400 MiB in a single frame), which is why this is higher than one
	// append batch usually is.
	maxSingleFrameDecodedBytes int64 = 1 << 30

	// mtimeSafetyMargin keeps the scan-level mtime prefilter conservative:
	// a file last written this long before the since window cannot hold an
	// event inside it, even with a day of clock skew.
	mtimeSafetyMargin = 24 * time.Hour

	// scanMaxFileBytes disables the scanner's own size skip. A compressed log
	// over the cap must fail with the log's path from readLogLines, and a
	// plain log is streamed line by line, so neither should be dropped during
	// the scan.
	scanMaxFileBytes = int64(^uint64(0) >> 1)
)

// Options configures one collection. Zero values fall back to the
// environment and the clock.
type Options struct {
	Timezone    string
	CollectedAt string
	Since       string
	DSHHome     string
	SessionRoot string
	Stderr      func(line string)
	// StateDir is where the pricing catalogue cache lives. Empty resolves
	// TOKENBOARD_STATE_DIR, then TOKENBOARD_CONFIG_DIR, then ~/.tokenboard.
	StateDir string
	// HomeDir is the user's home directory, for StateDir's default. Empty
	// resolves the process home.
	HomeDir string
	// PricingFetcher replaces the pricing catalogue HTTP client; tests use it.
	PricingFetcher func(request *http.Request) (*http.Response, error)
	// MaxCompressedBytes bounds one session log as stored on disk. Zero
	// selects defaultMaxCompressedBytes.
	MaxCompressedBytes int64
	// MaxDecompressedBytes bounds one log's decoded bytes. Zero selects
	// defaultMaxDecompressedBytes.
	MaxDecompressedBytes int64
	// Env resolves TOKENBOARD_DSH_HOME/DSH_HOME/DSH_SESSION_ROOT as well as
	// the pricing configuration; nil means the process environment.
	Env func(string) string
}

// sessionLogFile is one canonical log of a chosen generation.
type sessionLogFile struct {
	path       string
	compressed bool
	mtimeMs    float64
}

// generationGroup holds the canonical files of one session directory at the
// highest generation seen. DSH migrates by writing a complete copy under the
// next generation and never rewriting the old one, so lower generations are
// stale duplicates of the same session and must not be summed.
type generationGroup struct {
	generation int
	files      []sessionLogFile
}

// scanSkip is one path the scanner deliberately passed over.
type scanSkip struct {
	path   string
	reason string
}

// scanSkipTruncates reports whether a skip can hide usage the source needed.
// An unreadable lower-generation file is never read (only the highest
// generation is), so it does not truncate the selected view; an unreadable
// selected file, a directory we could not list, or a subtree cut off by the
// depth cap does.
func scanSkipTruncates(skip scanSkip, groups map[string]*generationGroup) bool {
	switch skip.reason {
	case "max-entries", "max-depth", "max-size":
		return true
	case "unreadable":
		generation, _, canonical := parseSessionLogFilename(filepath.Base(skip.path))
		if !canonical {
			// Directories are the only non-canonical paths the scanner
			// reports as unreadable.
			return true
		}
		// A directory can carry a canonical log's name; that subtree was
		// never read, so it always counts. A failed stat means it could not
		// be examined at all, which is just as opaque.
		if info, err := os.Lstat(skip.path); err != nil || info.IsDir() {
			return true
		}
		if group := groups[filepath.Dir(skip.path)]; group != nil && generation < group.generation {
			return false
		}
		return true
	}
	return false
}

// Collect gathers DSH usage. A session is identified by its directory, and
// inside it the highest canonical generation is the one complete view: every
// older generation is a migrated copy of the same events.
func Collect(options Options) ([]contract.Snapshot, error) {
	timezone := options.Timezone
	if timezone == "" {
		timezone = sessionusage.LocalTimezone()
	}
	collectedAt := options.CollectedAt
	if collectedAt == "" {
		collectedAt = time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	}
	sinceDate, err := sessionusage.ReadSinceDate(options.Since, label)
	if err != nil {
		return nil, err
	}
	aggregate, err := sessionusage.NewAggregate(source, timezone, collectedAt, true)
	if err != nil {
		return nil, errors.New("Invalid timezone for session JSONL formatDate: " + timezone)
	}
	location, err := contract.LoadLocation(timezone)
	if err != nil {
		return nil, errors.New("Invalid timezone for session JSONL formatDate: " + timezone)
	}

	pricingContext, endpoint, err := resolvePricing(options)
	if err != nil {
		return nil, err
	}

	maxCompressed := options.MaxCompressedBytes
	if maxCompressed <= 0 {
		maxCompressed = defaultMaxCompressedBytes
	}
	maxDecompressed := options.MaxDecompressedBytes
	if maxDecompressed <= 0 {
		maxDecompressed = defaultMaxDecompressedBytes
	}

	root := sessionRoot(options)
	// The map holds path strings and file metadata only — never event
	// records or content. Files are grouped by directory rather than folded
	// in scan order: the scanner recurses into a subdirectory mid-list when
	// its name sorts between two sibling files, which would split one
	// session's encodings across two folds.
	groups := map[string]*generationGroup{}
	matchedFiles := 0
	var skipped []scanSkip
	err = sessionscan.Scan(root, sessionscan.Options{
		Matches: func(name string) bool {
			_, _, ok := parseSessionLogFilename(name)
			return ok
		},
		MaxFileBytes: scanMaxFileBytes,
		OnSkipped: func(path, reason string) {
			// Classify after the scan: whether a skip matters depends on
			// which generation of the directory was selected.
			skipped = append(skipped, scanSkip{path: path, reason: reason})
			if options.Stderr != nil {
				options.Stderr("Skipping " + label + " session path (" + reason + "): " + path)
			}
		},
	}, func(file sessionscan.ScannedSessionFile) error {
		generation, compressed, ok := parseSessionLogFilename(filepath.Base(file.Path))
		if !ok {
			return nil
		}
		matchedFiles++
		sessionDir := filepath.Dir(file.Path)
		group, exists := groups[sessionDir]
		candidate := sessionLogFile{path: file.Path, compressed: compressed, mtimeMs: file.MtimeMs}
		switch {
		case !exists || generation > group.generation:
			groups[sessionDir] = &generationGroup{generation: generation, files: []sessionLogFile{candidate}}
		case generation == group.generation:
			group.files = append(group.files, candidate)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	var truncated error
	for _, skip := range skipped {
		if scanSkipTruncates(skip, groups) && truncated == nil {
			// A scanner-level truncation hides part of the tree DSH wrote:
			// reporting the rest would silently lower the session totals on
			// the server. Fail the source instead.
			truncated = errors.New("DeepSeek Harness session scan was truncated (" + skip.reason +
				"); refusing to report a partial total: " + skip.path)
		}
	}
	if truncated != nil {
		return nil, truncated
	}

	// Signals "nothing to collect here" so an all-source run skips this
	// source instead of reporting it as collected with zero usage.
	if matchedFiles == 0 {
		return nil, errors.New("No " + label + " sessions found: " + root)
	}

	sessionDirs := make([]string, 0, len(groups))
	for sessionDir := range groups {
		sessionDirs = append(sessionDirs, sessionDir)
	}
	sort.Strings(sessionDirs)
	for _, sessionDir := range sessionDirs {
		group := groups[sessionDir]
		if sinceDate != "" && groupIsOlderThanSince(group, sinceDate, location) {
			continue
		}
		// The two encodings are views of one logical log; read the plain one
		// first so a first-wins duplicate is the debuggable representation.
		sort.Slice(group.files, func(i, j int) bool {
			if group.files[i].compressed != group.files[j].compressed {
				return !group.files[i].compressed
			}
			return group.files[i].path < group.files[j].path
		})
		if err := collectSessionGroup(sessionDir, group, sinceDate, timezone, aggregate, pricingContext, maxCompressed, maxDecompressed, options.Stderr); err != nil {
			return nil, err
		}
	}
	snapshots, err := aggregate.Snapshots()
	if err != nil {
		return nil, err
	}
	if endpoint != "" {
		reportUnpriced(snapshots, options.Stderr)
	}
	return snapshots, nil
}

// dshPricing is the pricing context one collection bills every event from.
// Corpus is a value type and is passed by value, never by pointer.
type dshPricing struct {
	corpus nativepricing.Corpus
	mode   nativepricing.CostMode
}

// providerEnv resolves the provider's configuration lookup: the injected
// form when a caller supplied one, the process environment otherwise.
func providerEnv(options Options) func(string) string {
	if options.Env != nil {
		return options.Env
	}
	return os.Getenv
}

// homeDir is the user's home directory for the state-directory default: the
// configured one when given, else the process home. The provider's own
// defaultHome is the ~/.dsh tool directory and must not feed state.ResolveDir.
func homeDir(options Options) string {
	if options.HomeDir != "" {
		return options.HomeDir
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "."
	}
	return home
}

// resolvePricing builds the run's pricing context from the same chain the
// other in-process providers use: Prepare (bundled, dynamic catalogue and the
// user's explicit ccusage config) -> the `dsh daily` scope -> the embedded
// corpus with that scope's overrides. Every failure is returned: a source
// that cannot price must fail rather than report zero-cost rows. The resolved
// endpoint comes back with it, since the caller gates its own diagnostics on
// the same configuration.
func resolvePricing(options Options) (dshPricing, string, error) {
	env := providerEnv(options)
	endpoint := strings.TrimSpace(env("TOKENBOARD_ENDPOINT"))
	stateDir := strings.TrimSpace(options.StateDir)
	if stateDir == "" {
		stateDir = state.ResolveDir(env, homeDir(options))
	}
	// Same diagnostics rule as the Claude Code provider: the pricing
	// narration only belongs in the log when a server is configured.
	var pricingStderr func(string)
	if endpoint != "" {
		pricingStderr = options.Stderr
	}
	prepared, err := pricing.Prepare(pricing.PrepareInput{
		Endpoint:       endpoint,
		StateDir:       stateDir,
		HookMode:       env("TOKENBOARD_HOOK_MODE") == "1",
		ExplicitConfig: env("TOKENBOARD_CCUSAGE_CONFIG"),
		Fetcher:        options.PricingFetcher,
		Stderr:         pricingStderr,
	})
	if err != nil {
		// The parse error alone ("unexpected EOF") names no file; the operator
		// has to know which config broke collection.
		if explicit := strings.TrimSpace(env("TOKENBOARD_CCUSAGE_CONFIG")); explicit != "" {
			return dshPricing{}, "", fmt.Errorf("deepseekharness: model pricing config %s: %w", explicit, err)
		}
		return dshPricing{}, "", err
	}
	scope := prepared.ResolveScope(pricing.Scope{Agent: "dsh", Report: "daily"})
	corpus, err := nativepricing.LoadEmbeddedCorpus()
	if err != nil {
		return dshPricing{}, "", err
	}
	// WithCatalogueOverrides deep-copies the whole catalogue, so it only runs
	// when the scope actually names an override.
	if len(scope.Overrides) > 0 {
		corpus, err = corpus.WithCatalogueOverrides(scope.Overrides, prepared.CatalogueExactOnlyModelIDs)
		if err != nil {
			if explicit := strings.TrimSpace(env("TOKENBOARD_CCUSAGE_CONFIG")); explicit != "" {
				return dshPricing{}, "", fmt.Errorf("deepseekharness: model pricing config %s: %w", explicit, err)
			}
			return dshPricing{}, "", err
		}
	}
	// DSH never reports a cost, so every row is computed from the catalogue:
	// ModeDisplay would return the reported cost (always zero) and pin the
	// row to a bare $0.00 with no marker.
	return dshPricing{corpus: corpus, mode: nativepricing.ModeCalculate}, endpoint, nil
}

// reportUnpriced prints one line per model the pricing catalogue could not
// cover, so the operator knows those rows' cost is a lower bound.
//
// It is deduplicated by model rather than by row, the way the Claude Code
// provider does: a first sync folds a whole history, so one unpriced model
// would otherwise print one line per (date, model) row every run. The CLI's
// diagnostics sink folds only the "; preserving" family these providers emit
// (cli/pricing_diagnostics.go), so a pass-through line has to be quieted here.
// The date shown is the earliest unpriced row's for that model, since snapshots
// come back sorted by (date, model). Callers only run it when an endpoint is
// configured.
func reportUnpriced(snapshots []contract.Snapshot, stderr func(line string)) {
	if stderr == nil {
		return
	}
	seen := map[string]bool{}
	order := []contract.Snapshot{}
	for _, snapshot := range snapshots {
		if snapshot.Source != source || !snapshot.Unpriced || seen[snapshot.Model] {
			continue
		}
		seen[snapshot.Model] = true
		order = append(order, snapshot)
	}
	for _, snapshot := range order {
		stderr(fmt.Sprintf(
			"TokenBoard model pricing unavailable for %s model %s on %s; reporting a lower-bound cost",
			label, snapshot.Model, snapshot.UsageDate))
	}
}

// priceEvent bills one event's tokens at its own timestamp from the run's
// catalogue, and is called per event before the event joins the aggregate: the
// aggregate folds a whole day's events into one (date, model) row keyed by
// date only, so pricing a row would have to apply one instant to a whole day's
// tokens, while the DeepSeek V4 schedule differs by up to 2x between peak and
// off-peak. DSH carries no reported cost, so the catalogue is the only source;
// a model it cannot price marks the event unpriced and contributes nothing
// rather than a fabricated zero.
func priceEvent(pricingContext dshPricing, event *sessionusage.Event) {
	usage := nativepricing.Usage{
		Input:         event.InputTokens,
		Output:        event.OutputTokens,
		CacheCreate5m: event.CacheCreationTokens, // DSH has no 5m/1h split; all cache writes bill at the 5m tier
		CacheRead:     event.CacheReadTokens,
		ReportedCost:  nil, // DSH never reports a cost
	}
	cost, missingPricing := nativepricing.Cost(
		pricingContext.corpus,
		sessionusage.BoundedModel(event.Model),
		usage,
		event.OccurredAt,
		pricingContext.mode,
		false,
		false,
	)
	if missingPricing {
		event.Unpriced = true
		return
	}
	event.CostUSD += cost
}

// groupIsOlderThanSince is a conservative scan-level prefilter: DSH write
// time is at or after every event's own time, so a log last written a day
// before the since window cannot contribute an event inside it. Skipping
// these files keeps a daily sync from decoding every historical session.
func groupIsOlderThanSince(group *generationGroup, sinceDate string, location *time.Location) bool {
	windowStart, err := time.ParseInLocation("2006-01-02", sinceDate, location)
	if err != nil {
		return false
	}
	cutoff := float64(windowStart.Add(-mtimeSafetyMargin).UnixMilli())
	for _, file := range group.files {
		if file.mtimeMs >= cutoff {
			return false
		}
	}
	return true
}

func collectSessionGroup(
	sessionDir string,
	group *generationGroup,
	sinceDate string,
	timezone string,
	aggregate *sessionusage.Aggregate,
	pricingContext dshPricing,
	maxCompressed int64,
	maxDecompressed int64,
	stderr func(line string),
) error {
	sessionID := filepath.Base(sessionDir)
	generation := group.generation

	var header *sessionHeader
	var events []logEvent
	position := int64(0)
	for _, file := range group.files {
		fileHeader, fileEvents, nextPosition, err := readSessionLog(file.path, position, generation, maxCompressed, maxDecompressed, stderr)
		if err != nil {
			return err
		}
		position = nextPosition
		if fileHeader != nil {
			if header == nil {
				header = fileHeader
			} else if *header != *fileHeader {
				return errors.New("DeepSeek Harness session log headers disagree in " + sessionDir)
			}
		}
		events = append(events, fileEvents...)
	}

	if header == nil {
		// Every canonical file is empty (a generation directory created but
		// not yet written) or the log is an unversioned producer that predates
		// the header; the latter is handled by readSessionLog as version 0.
		// An empty highest generation is DSH's pending state; DSH selects it
		// instead of falling back to the complete older copy, so the
		// collector does the same and surfaces the skip.
		if generation > 0 {
			if stderr != nil {
				stderr("Skipping empty " + label + " session generation: " + sessionDir)
			}
			return nil
		}
		if len(events) == 0 {
			return nil
		}
	}

	version := 0
	seeded := false
	seedLength := int64(0)
	hasSeedLength := false
	if header != nil {
		version = header.version
		seeded = header.seeded
		seedLength = header.seedLength
		hasSeedLength = header.hasSeedLength
	}
	if version > maxSessionFormatVersion {
		return fmt.Errorf(
			"DeepSeek Harness session log uses unsupported format version %d in %s (this client supports up to version %d)",
			version, sessionDir, maxSessionFormatVersion,
		)
	}
	if version != generation {
		return fmt.Errorf(
			"DeepSeek Harness session log filename names generation %d but its header declares version %d in %s",
			generation, version, sessionDir,
		)
	}
	seeded = seeded || hasSeedLength

	events = dedupeEvents(events)
	if version >= 2 {
		// The fold is order-sensitive, and a group can merge a plain prefix
		// with a compressed tail. Dedup preserves per-file order, not the
		// logical log order, so replay the merged stream by seq.
		events = orderEventsBySeq(events)
	}
	if marker, _ := lastInheritedMarker(events); marker != nil && !seeded && version >= 2 && stderr != nil {
		stderr("DeepSeek Harness session has an inherited end-seed marker but an unseeded header; excluding the inherited prefix: " + sessionDir)
	}
	cut := inheritedCutFor(version, seeded, seedLength, hasSeedLength, events)
	if cut.mode == cutSkipAll {
		if stderr != nil {
			stderr("Skipping " + label + " session without an inherited cut that can be located: " + sessionDir)
		}
		return nil
	}
	if version <= 1 {
		// v0/v1 predate the per-step usage fold: only assistant/message
		// data.usage was reported, and stream usage chunks did not carry the
		// settlement. Keep that shape for historical generations.
		for _, event := range events {
			if event.kind != logEventMessage || !event.usageFromData || !event.hasTimestamp || !cut.keeps(event) {
				continue
			}
			if sinceDate != "" && sessionusage.FormatDate(event.occurredAt, timezone) < sinceDate {
				continue
			}
			usageEvent := event.usageEvent(sessionID)
			priceEvent(pricingContext, &usageEvent)
			aggregate.Add(usageEvent)
		}
		return nil
	}

	// Both branches price every event with priceEvent before Add; see that
	// function for why pricing cannot wait for the aggregate.
	for _, contribution := range foldUsage(events, cut, sessionID) {
		event := contribution.event
		if sinceDate != "" && sessionusage.FormatDate(event.OccurredAt, timezone) < sinceDate {
			continue
		}
		priceEvent(pricingContext, &event)
		aggregate.Add(event)
	}
	return nil
}

// sessionHeader is the session line that opens every canonical log.
type sessionHeader struct {
	version       int
	seeded        bool
	seedLength    int64
	hasSeedLength bool
}

func parseSessionHeader(record map[string]any) (*sessionHeader, error) {
	header := &sessionHeader{}
	if raw, exists := record["version"]; exists {
		version, ok := readNonNegativeInt(raw)
		if !ok || version > math.MaxInt32 {
			return nil, errors.New("DeepSeek Harness session header has an invalid version")
		}
		header.version = int(version)
	}
	header.seeded = record["isSeeded"] == true
	if raw, exists := record["seedLength"]; exists {
		seedLength, ok := readNonNegativeInt(raw)
		if !ok {
			return nil, errors.New("DeepSeek Harness session header has an invalid seedLength")
		}
		header.seedLength = seedLength
		header.hasSeedLength = true
		// The historical codec treats the field's presence as seeded, not
		// the (absent) isSeeded flag.
		header.seeded = true
	}
	return header, nil
}

// readSessionLog yields one log's header and the usage-relevant events, with
// positions continuing from startPosition so a group's files share one event
// order.
func readSessionLog(
	filePath string,
	startPosition int64,
	generation int,
	maxCompressed int64,
	maxDecompressed int64,
	stderr func(line string),
) (*sessionHeader, []logEvent, int64, error) {
	position := startPosition
	var header *sessionHeader
	headerChecked := false
	var events []logEvent
	facts, err := readLogLines(filePath, stderr, maxCompressed, maxDecompressed, func(line string) error {
		record := sessionusage.ParseJSONLine(line)
		if record == nil {
			return nil
		}
		position++
		if !headerChecked {
			headerChecked = true
			if record["type"] == sessionHeaderType {
				parsed, err := parseSessionHeader(record)
				if err != nil {
					return fmt.Errorf("%w: %s", err, filePath)
				}
				header = parsed
				return nil
			}
			if generation > 0 {
				return errors.New("DeepSeek Harness versioned session log has no session header: " + filePath)
			}
			// An unversioned log predates the header convention; its first
			// line is a regular event.
		}
		if event, ok := parseLogEvent(record, position); ok {
			events = append(events, event)
		}
		return nil
	})
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			// DSH may prune or migrate a directory while the scan runs; a
			// file that vanished between the listing and the open is not a
			// read failure.
			if stderr != nil {
				stderr("Skipping vanished " + label + " session log: " + filePath)
			}
			return nil, nil, position, nil
		}
		return nil, nil, position, err
	}
	if header == nil && generation > 0 {
		// A versioned file exists but has no header. Zero bytes at read time
		// is DSH's pending-empty state (the writer created the file ahead of
		// its first append). The size is taken after the log, not before, so
		// the classification uses what the read actually saw: a file that
		// grew while being read (the writer appended between the read and
		// this stat) is still counted as pending empty for this run instead
		// of failing the whole source, while bytes that were there and
		// unreadable — whitespace, an oversized line, a partial first zstd
		// frame — fail closed.
		fileInfo, statErr := os.Stat(filePath)
		if statErr != nil {
			if errors.Is(statErr, fs.ErrNotExist) {
				if stderr != nil {
					stderr("Skipping vanished " + label + " session log: " + filePath)
				}
				return nil, nil, position, nil
			}
			return nil, nil, position, statErr
		}
		switch classifyHeaderlessLog(logReadFacts{
			compressed:      facts.compressed,
			compressedBytes: facts.compressedBytes,
			sawAnyLine:      facts.sawAnyLine,
			sawSkippedLine:  facts.sawSkippedLine,
		}, fileInfo.Size()) {
		case headerlessLogUnreadable:
			return nil, nil, position, errors.New("DeepSeek Harness versioned session log has no session header: " + filePath)
		case headerlessLogGrewWhileRead:
			if stderr != nil {
				stderr("Skipping " + label + " session log that grew while being read; counting it as pending empty: " + filePath)
			}
		}
	}
	return header, events, position, nil
}

type logEventKind int

const (
	logEventMessage logEventKind = iota
	logEventAttempt
	logEventRetry
	logEventSeedMarker
)

// logEvent is the token-relevant projection of one session event. Content,
// replies, paths and provider state never enter it.
type logEvent struct {
	kind     logEventKind
	seq      int64
	hasSeq   bool
	position int64

	occurredAt   time.Time
	hasTimestamp bool

	turn, step int64
	hasSlot    bool

	model string

	input, output, cacheCreation, cacheRead int64
	hasUsage                                bool
	usageFromData                           bool

	inherited bool
}

func (event logEvent) usageEvent(sessionID string) sessionusage.Event {
	return sessionusage.Event{
		OccurredAt:          event.occurredAt,
		Model:               event.model,
		InputTokens:         event.input,
		OutputTokens:        event.output,
		CacheCreationTokens: event.cacheCreation,
		CacheReadTokens:     event.cacheRead,
		CostUSD:             0,
		SessionID:           sessionID,
	}
}

func (event *logEvent) setBuckets(usage map[string]any) {
	event.input = sessionusage.ReadTokenCount(usage["inputTokens"])
	// reasoningTokens is informational and already inside outputTokens, so
	// it is never added again.
	event.output = sessionusage.ReadTokenCount(usage["outputTokens"])
	event.cacheCreation = sessionusage.ReadTokenCount(usage["cacheWriteTokens"])
	event.cacheRead = sessionusage.ReadTokenCount(usage["cacheReadTokens"])
}

func parseLogEvent(record map[string]any, position int64) (logEvent, bool) {
	eventType, _ := record["type"].(string)
	switch eventType {
	case assistantMessageEvent, assistantAttemptEvent, retryStartedEvent, endSeedEvent:
	default:
		return logEvent{}, false
	}

	event := logEvent{position: position}
	event.seq, event.hasSeq = readEventSeq(record["seq"])
	if occurredAt, ok := sessionusage.ReadEventTimestamp(record["time"]); ok {
		event.occurredAt, event.hasTimestamp = occurredAt, true
	}
	data := sessionusage.ReadRecordAt(record["data"])

	switch eventType {
	case endSeedEvent:
		event.kind = logEventSeedMarker
		event.inherited = data["inherited"] == true
		return event, true
	case retryStartedEvent:
		event.kind = logEventRetry
		event.turn, event.step, event.hasSlot = readSlot(data)
		return event, true
	case assistantMessageEvent:
		event.kind = logEventMessage
		event.turn, event.step, event.hasSlot = readSlot(data)
		if usage := sessionusage.ReadRecordAt(data["usage"]); usage != nil {
			event.setBuckets(usage)
			event.hasUsage = true
			event.usageFromData = true
		} else if usage := lastStreamUsage(data["stream"]); usage != nil {
			// A message without a settlement report still carries the
			// attempt's last usage sample on its stream.
			event.setBuckets(usage)
			event.hasUsage = true
		}
		event.model = readModel(data)
		return event, true
	case assistantAttemptEvent:
		event.kind = logEventAttempt
		event.turn, event.step, event.hasSlot = readSlot(data)
		// An attempt's usage only ever travels on its stream; the provider
		// route is unknown at this point, so the sample is attributed to the
		// placeholder model.
		if usage := lastStreamUsage(data["stream"]); usage != nil {
			event.setBuckets(usage)
			event.hasUsage = true
		}
		event.model = sessionusage.UnknownModel
		return event, true
	}
	return logEvent{}, false
}

func readSlot(data map[string]any) (turn int64, step int64, ok bool) {
	turn, turnOK := readNonNegativeInt(data["turn"])
	step, stepOK := readNonNegativeInt(data["step"])
	return turn, step, turnOK && stepOK
}

// lastStreamUsage returns the last `chunk.type === 'usage'` sample on an
// assistant stream. The stream is an append-only chunk list, and the last
// usage chunk is the attempt's settlement.
func lastStreamUsage(value any) map[string]any {
	items, ok := value.([]any)
	if !ok {
		return nil
	}
	var last map[string]any
	for _, item := range items {
		entry := sessionusage.ReadRecordAt(item)
		if entry == nil || entry["type"] != "chunk" {
			continue
		}
		chunk := sessionusage.ReadRecordAt(entry["chunk"])
		if chunk == nil || chunk["type"] != "usage" {
			continue
		}
		if usage := sessionusage.ReadRecordAt(chunk["usage"]); usage != nil {
			last = usage
		}
	}
	return last
}

// foldContribution is one usage sample that stands in the session total, with
// the time and model it is attributed to.
type foldContribution struct {
	hasSlot    bool
	turn, step int64
	event      sessionusage.Event
}

// foldUsage replays the format's own tokenUsage fold: one replacement slot
// keyed by (turn, step), cleared by llm/retry-started. A same-slot sample
// replaces the previous buckets (a message supersedes its attempt); every
// other sample adds. A retry does not subtract the attempt it abandoned — the
// provider call was billed — so the retried attempt and the message that
// follows both count, matching the official projection.
//
// The official state is one running total; TokenBoard additionally needs the
// date and model of each sample, so active contributions are kept as a list
// and folded into the aggregate afterwards.
func foldUsage(events []logEvent, cut inheritedCut, sessionID string) []foldContribution {
	contributions := make([]foldContribution, 0, 32)
	last := -1
	for _, event := range events {
		if event.kind == logEventSeedMarker || !cut.keeps(event) {
			continue
		}
		if event.kind == logEventRetry {
			if last >= 0 && event.hasSlot && contributions[last].hasSlot &&
				contributions[last].turn == event.turn && contributions[last].step == event.step {
				last = -1
			}
			continue
		}
		if !event.hasUsage || !event.hasTimestamp {
			continue
		}
		if last >= 0 && event.hasSlot && contributions[last].hasSlot &&
			contributions[last].turn == event.turn && contributions[last].step == event.step {
			if bucketsEqual(contributions[last].event, event) {
				// The official fold treats equal buckets as a no-op. The
				// message still carries the only model attribution for the
				// slot, so keep the totals and move the row off the
				// placeholder when the attempt could not name one.
				if contributions[last].event.Model == sessionusage.UnknownModel &&
					event.model != sessionusage.UnknownModel {
					contributions[last].event = event.usageEvent(sessionID)
				}
				continue
			}
			contributions[last].event = event.usageEvent(sessionID)
			continue
		}
		contributions = append(contributions, foldContribution{
			hasSlot: event.hasSlot,
			turn:    event.turn,
			step:    event.step,
			event:   event.usageEvent(sessionID),
		})
		last = len(contributions) - 1
	}
	return contributions
}

func bucketsEqual(previous sessionusage.Event, next logEvent) bool {
	return previous.InputTokens == next.input &&
		previous.OutputTokens == next.output &&
		previous.CacheCreationTokens == next.cacheCreation &&
		previous.CacheReadTokens == next.cacheRead
}

// orderEventsBySeq restores the log's sequence order after a dual-encoding
// merge. Events without a usable sequence keep their relative order and are
// appended after the ordered ones; canonical v2+ events always carry one.
func orderEventsBySeq(events []logEvent) []logEvent {
	ordered := make([]logEvent, 0, len(events))
	var withoutSeq []logEvent
	for _, event := range events {
		if event.hasSeq {
			ordered = append(ordered, event)
		} else {
			withoutSeq = append(withoutSeq, event)
		}
	}
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].seq < ordered[j].seq })
	return append(ordered, withoutSeq...)
}

func dedupeEvents(events []logEvent) []logEvent {
	seen := make(map[int64]bool, len(events))
	deduped := events[:0]
	for _, event := range events {
		if event.hasSeq {
			if seen[event.seq] {
				continue
			}
			seen[event.seq] = true
		}
		deduped = append(deduped, event)
	}
	return deduped
}

type cutMode int

const (
	cutNone cutMode = iota
	cutSkipAll
	cutAfterMarkerSeq
	cutAfterMarkerPosition
	cutAtOrAfterSeedLength
)

// inheritedCut identifies the boundary before which a seeded session's events
// belong to its parent and must not be counted a second time.
type inheritedCut struct {
	mode      cutMode
	threshold int64
	// markerPosition is the position of the marker event, used for events
	// from the same file that carry no sequence.
	markerPosition int64
}

func (cut inheritedCut) keeps(event logEvent) bool {
	switch cut.mode {
	case cutSkipAll:
		return false
	case cutAfterMarkerSeq:
		if event.hasSeq {
			return event.seq > cut.threshold
		}
		return event.position > cut.markerPosition
	case cutAfterMarkerPosition:
		return event.position > cut.threshold
	case cutAtOrAfterSeedLength:
		// seedLength counts events in sequence order; a record's stream
		// position includes the header and non-usage events, so it cannot
		// be compared against it.
		return event.hasSeq && event.seq >= cut.threshold
	}
	return true
}

// lastInheritedMarker returns the marker that closes the inherited prefix,
// and whether any inherited marker exists at all. Sequenced markers are
// ordered by seq; a marker without one cannot be placed by the sort, so
// position decides only when no marker carries a seq. If the two orderings
// name different markers there is no safe cutoff: the marker is nil and the
// caller fails closed rather than risk counting the parent's usage twice.
func lastInheritedMarker(events []logEvent) (*logEvent, bool) {
	var bySeq *logEvent
	var byPosition *logEvent
	for i := range events {
		event := &events[i]
		if event.kind != logEventSeedMarker || !event.inherited {
			continue
		}
		if event.hasSeq && (bySeq == nil || event.seq > bySeq.seq) {
			bySeq = event
		}
		if byPosition == nil || event.position > byPosition.position {
			byPosition = event
		}
	}
	if bySeq == nil {
		return byPosition, byPosition != nil
	}
	if byPosition != nil && byPosition != bySeq {
		return nil, true
	}
	return bySeq, true
}

func inheritedCutFor(version int, seeded bool, seedLength int64, hasSeedLength bool, events []logEvent) inheritedCut {
	if version >= 2 {
		// A seeded session ends its inherited prefix with the last
		// session/end-seed whose data.inherited is true. Untagged end-seed
		// markers are lifecycle events, not cuts. The marker is authoritative
		// even if the header lost isSeeded: applying it can only prevent
		// duplicating the parent, never hide this session's own usage.
		marker, hasMarker := lastInheritedMarker(events)
		if marker != nil {
			if marker.hasSeq {
				return inheritedCut{mode: cutAfterMarkerSeq, threshold: marker.seq, markerPosition: marker.position}
			}
			return inheritedCut{mode: cutAfterMarkerPosition, threshold: marker.position}
		}
		if hasMarker {
			// The orderings disagree, and the header may even have lost
			// isSeeded. Counting from any one marker could upload the
			// parent's usage again, so the session stays out.
			return inheritedCut{mode: cutSkipAll}
		}
	}
	if !seeded {
		return inheritedCut{}
	}
	if hasSeedLength {
		if seedLength == 0 {
			return inheritedCut{}
		}
		for _, event := range events {
			// Only a record the legacy fold actually counts places a cutoff:
			// an attempt's stream usage or a lifecycle record carrying a seq
			// would otherwise activate the cut and send every counted
			// message through keeps(), dropping them without a word.
			if event.kind == logEventMessage && event.usageFromData && event.hasTimestamp && event.hasSeq {
				return inheritedCut{mode: cutAtOrAfterSeedLength, threshold: seedLength}
			}
		}
		// seedLength is a sequence count. Without any seq there is no way
		// to place the inherited prefix, and guessing by stream position
		// would keep its tail.
		return inheritedCut{mode: cutSkipAll}
	}
	// A seeded session whose cut cannot be located is still inheriting (or
	// was written by a producer this client does not understand). Counting
	// it would duplicate the parent's usage, so it is left out until the
	// cut appears.
	return inheritedCut{mode: cutSkipAll}
}

func readNonNegativeInt(value any) (int64, bool) {
	// The format stores these as JSON numbers; a quoted number is a different
	// value to the official codec and must not be accepted here.
	var number float64
	switch typed := value.(type) {
	case json.Number:
		parsed, err := typed.Float64()
		if err != nil {
			return 0, false
		}
		number = parsed
	case float64:
		number = typed
	default:
		return 0, false
	}
	if math.IsNaN(number) || math.IsInf(number, 0) ||
		number < 0 || math.Signbit(number) ||
		number != math.Trunc(number) || number > float64(1<<53-1) {
		// Signbit rejects JSON -0, which DSH's own codec refuses; accepting
		// it would turn a malformed seedLength into "no inherited prefix".
		return 0, false
	}
	return int64(number), true
}

// readEventSeq reads the durable event sequence, or reports it absent when
// the envelope lacks a usable one. Only non-negative safe integers are
// accepted: a sequence that cannot be compared exactly cannot deduplicate
// anything, and treating it as a key would merge distinct events instead of
// skipping duplicates.
//
// The JSON number must also be a real number, not a string: the TypeScript
// side tests `typeof value === 'number'`, and ReadFiniteNumber's lenient
// string branch would accept `"12"` here — the two collectors would then
// deduplicate the same log differently when a producer ever quotes the field.
func readEventSeq(value any) (int64, bool) {
	var number float64
	switch typed := value.(type) {
	case json.Number:
		parsed, err := typed.Float64()
		if err != nil {
			return 0, false
		}
		number = parsed
	case float64:
		number = typed
	default:
		return 0, false
	}
	if math.IsNaN(number) || math.IsInf(number, 0) || math.Signbit(number) {
		// Signbit rejects JSON -0: it would compare equal to 0 and merge
		// two distinct events as one.
		return 0, false
	}
	if number != float64(int64(number)) {
		return 0, false
	}
	seq := int64(number)
	if seq < 0 || number > float64(1<<53-1) {
		return 0, false
	}
	return seq, true
}

// logReadFacts records what a read actually saw, so a headerless log can be
// classified after the fact: a compressed read knows the byte count it read,
// a plain read knows whether it yielded any line, and an oversized line is
// reported separately because it never reaches the yield callback.
type logReadFacts struct {
	compressed      bool
	compressedBytes int64
	sawAnyLine      bool
	sawSkippedLine  bool
}

type headerlessLogState int

const (
	headerlessLogEmpty headerlessLogState = iota
	headerlessLogGrewWhileRead
	headerlessLogUnreadable
)

// classifyHeaderlessLog classifies a versioned log that produced no header. A
// zero-byte file is DSH's pending-empty state; a file that grew after the
// bytes were read (the writer appended between the read and the stat) is
// counted the same way instead of failing the source; anything that had bytes
// at read time and still yielded nothing readable fails closed.
func classifyHeaderlessLog(facts logReadFacts, statSize int64) headerlessLogState {
	if statSize == 0 {
		return headerlessLogEmpty
	}
	if headerlessLogGrewDuringRead(facts, statSize) {
		return headerlessLogGrewWhileRead
	}
	return headerlessLogUnreadable
}

// headerlessLogGrewDuringRead reports whether the file had more bytes at stat
// time than the read observed: a compressed read knows the byte count it read,
// and a plain read knows whether it yielded any line or reported an oversized
// one. A static file whose only line was too long to buffer therefore counts
// as unreadable, not as still being written.
func headerlessLogGrewDuringRead(facts logReadFacts, statSize int64) bool {
	if facts.compressed {
		return statSize > facts.compressedBytes
	}
	return !facts.sawAnyLine && !facts.sawSkippedLine
}

// readLogLines yields a log's lines. A DSH log is Zstandard-compressed by
// default and its frames are appended in batches, so the whole file has to be
// decoded before the lines are readable. Plain logs stay streamed line by
// line.
func readLogLines(filePath string, stderr func(line string), maxCompressed int64, maxDecoded int64, yield func(line string) error) (logReadFacts, error) {
	facts := logReadFacts{compressed: strings.HasSuffix(filePath, ".zstd")}
	wrap := func(yield func(line string) error) func(line string) error {
		return func(line string) error {
			facts.sawAnyLine = true
			return yield(line)
		}
	}
	if !facts.compressed {
		reporter := sessionscan.OversizedLineReporter(label, filePath, stderr)
		wrapSkipped := func(bytes int) {
			facts.sawSkippedLine = true
			if reporter != nil {
				reporter(bytes)
			}
		}
		return facts, sessionscan.ReadLines(filePath, wrapSkipped, wrap(yield))
	}
	info, err := os.Stat(filePath)
	if err != nil {
		return facts, err
	}
	if info.Size() > maxCompressed {
		return facts, errors.New("DeepSeek Harness compressed session log exceeds " +
			strconv.FormatInt(maxCompressed, 10) + " bytes: " + filePath)
	}
	compressed, err := os.ReadFile(filePath)
	if err != nil {
		return facts, err
	}
	facts.compressedBytes = int64(len(compressed))
	if len(compressed) == 0 {
		return facts, nil
	}
	if int64(len(compressed)) > maxCompressed {
		return facts, errors.New("DeepSeek Harness compressed session log exceeds " +
			strconv.FormatInt(maxCompressed, 10) + " bytes: " + filePath)
	}
	if !zstdframes.IsZstdBuffer(compressed) {
		return facts, errors.New("not a Zstandard session log")
	}
	frames, err := zstdframes.ScanFrames(compressed)
	if err != nil {
		return facts, err
	}
	// One decoder for every frame of this file: a DSH log typically appends one
	// frame per write and can hold tens of thousands of them, so constructing a
	// decoder per frame would dominate the decode.
	frameDecoder, err := zstdframes.NewFrameDecoder()
	if err != nil {
		return facts, err
	}
	defer frameDecoder.Close()

	decodedBytes := int64(0)
	pending := make([]byte, 0, 64*1024)
	emitLines := func(final bool) error {
		for {
			index := bytes.IndexByte(pending, '\n')
			if index < 0 {
				break
			}
			if err := yield(string(pending[:index])); err != nil {
				return err
			}
			pending = pending[index+1:]
		}
		if final && len(pending) > 0 {
			if err := yield(string(pending)); err != nil {
				return err
			}
			pending = pending[:0]
		}
		return nil
	}

	for _, frame := range frames {
		// Each frame is bounded by what is left of the budget, not the whole
		// of it: passing the full limit to every frame would let the peak
		// reach twice the cap before the running total is ever checked. The
		// per-frame ceiling bounds the allocation a single frame can demand.
		remaining := maxDecoded - decodedBytes
		budget := frameBudgetWithin(decodedBytes, maxDecoded)
		decoded, err := frameDecoder.DecompressFrame(compressed, frame, budget)
		if err != nil {
			if errors.Is(err, zstdframes.ErrOutputTooLarge) {
				if remaining > int64(budget) {
					return facts, errors.New("DeepSeek Harness session log frame exceeds " +
						strconv.FormatInt(maxSingleFrameDecodedBytes, 10) + " bytes: " + filePath)
				}
				return facts, errors.New("DeepSeek Harness decompressed session log exceeds " +
					strconv.FormatInt(maxDecoded, 10) + " bytes: " + filePath)
			}
			return facts, err
		}
		decodedBytes += int64(len(decoded))
		if decodedBytes > maxDecoded {
			return facts, errors.New("DeepSeek Harness decompressed session log exceeds " +
				strconv.FormatInt(maxDecoded, 10) + " bytes: " + filePath)
		}
		// Frames are independent byte ranges of one logical stream, so a
		// multibyte UTF-8 sequence can straddle a frame boundary. No carry
		// buffer is needed for that: lines split on '\n' (0x0A), which never
		// occurs inside a multibyte sequence, so a rune split across frames
		// stays contiguous in pending and is rejoined before it is yielded.
		pending = append(pending, decoded...)
		if err := emitLines(false); err != nil {
			return facts, err
		}
	}
	return facts, emitLines(true)
}

// frameBudget is what one frame may decompress to under the default session
// cap, also bounded by the single-frame ceiling. The floor of 1 keeps the case
// where the decoded total lands exactly on the cap decodable — an empty
// trailing frame passes, and any frame with real content is rejected as over
// budget.
func frameBudget(decodedBytes int64) int {
	return frameBudgetWithin(decodedBytes, defaultMaxDecompressedBytes)
}

func frameBudgetWithin(decodedBytes int64, maxDecoded int64) int {
	budget := maxDecoded - decodedBytes
	if budget > maxSingleFrameDecodedBytes {
		budget = maxSingleFrameDecodedBytes
	}
	if budget < 1 {
		budget = 1
	}
	maxInt := int64(^uint(0) >> 1)
	if budget > maxInt {
		budget = maxInt
	}
	return int(budget)
}

// readModel reads the model that produced the message, which lives on the
// assistant message's source (the provider route and provider model id).
func readModel(data map[string]any) string {
	message := sessionusage.ReadRecordAt(data["message"])
	provenance := sessionusage.ReadRecordAt(message["source"])
	for _, candidate := range []any{provenance["model"], message["model"], data["model"]} {
		if text, ok := candidate.(string); ok && jsonl.TrimJSWhitespace(text) != "" {
			return text
		}
	}
	return sessionusage.UnknownModel
}

func sessionRoot(options Options) string {
	if options.SessionRoot != "" {
		return options.SessionRoot
	}
	// The explicit root is picked with `??` but tested for truthiness before
	// use, so an empty one falls through to the home chain below.
	explicitRoot, hasRoot := "", false
	for _, key := range []string{"DSH_SESSION_ROOT", "TOKENBOARD_DSH_SESSION_ROOT"} {
		if value, ok := lookupSet(options.Env, key); ok {
			explicitRoot, hasRoot = value, true
		}
	}
	if options.DSHHome == "" && hasRoot && explicitRoot != "" {
		return explicitRoot
	}
	// The home chain, by contrast, adopts a set-but-empty variable: `??` has
	// no truthiness test, and an empty home resolves to a relative path.
	home := defaultHome()
	for _, key := range []string{"DSH_HOME", "TOKENBOARD_DSH_HOME"} {
		if value, ok := lookupSet(options.Env, key); ok {
			home = value
		}
	}
	if options.DSHHome != "" {
		home = options.DSHHome
	}
	return filepath.Join(home, "sessions")
}

// lookupSet reports whether a variable is set, which is what `??` depends on.
// The injected form cannot tell unset from empty.
func lookupSet(env func(string) string, key string) (string, bool) {
	if env == nil {
		return os.LookupEnv(key)
	}
	value := env(key)
	return value, value != ""
}

// defaultHome is the TS fallback `join(homedir(), '.dsh')`: the user's home
// is the parent of the tool's directory, not the directory itself.
func defaultHome() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".dsh")
}
