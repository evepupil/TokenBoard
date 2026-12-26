package routing

import (
	"bufio"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"hash/fnv"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The magpie ledger is a plain append-only JSONL stream: usage.jsonl, plus
// numbered volumes under usage-archive/. Nothing here opens a socket, a database,
// or any of magpie's credential files; the whole design reads two filenames and
// takes one file attribute (a volume's mtime, from the archive directory listing)
// to decide whether a volume is worth opening at all.
//
// Two properties of that stream shape the code below. Volumes are renamed to
// .jsonl and later gzipped, so the plaintext and the .gz of one number are the
// same batch and only one of them may be counted. And between the rename and the
// creation of the new empty usage.jsonl there is a window in which the active file
// does not exist, so a missing active file is a normal state, not a missing ledger.
//
// Stage 1 is a read-only bypass: this file never writes, and a caller that ignores
// the returned error still completes its sync, which is the point of the error
// being a diagnostic rather than a failure.

// MagpieVolumeActive names the position of a row read from usage.jsonl rather than
// from a numbered volume. Its position carries Base - the volume count at record
// time - because a rotation moves the active file into the archive, and an offset
// that survived that would be pointing at different bytes.
const MagpieVolumeActive = "active"

// Configuration root candidate names. Only these words may be printed: an absolute
// path names the user's account, so a probe result is a candidate name and never a
// path, the same whitelist the diagnostics error text follows.
const (
	MagpieRootXDGConfig    = "xdg-config"
	MagpieRootHomeConfig   = "home-config"
	MagpieRootAppData      = "appdata"
	MagpieRootLocalAppData = "localappdata"
)

const (
	magpieActiveFile = "usage.jsonl"
	magpieArchiveDir = "usage-archive"
	// defaultLedgerBudget caps one pass. The live ledger is around 260k rows and a
	// full parse measures 1-2s, which is tolerable once a day and not per hook
	// event, so the budget is the safety valve rather than a tuning knob - except on
	// a machine whose ledger outgrew that assumption, which is what the override
	// below is for.
	defaultLedgerBudget = 2 * time.Second
	// LedgerBudgetEnvKey raises the pass budget, in milliseconds of wall clock, for a
	// machine whose ledger makes the default too tight (measured: 1.6M rows, one
	// ledger-budget stop on a wide window). A budget stop discards the whole round's
	// index for the round (a truncated scan cannot prove an id unambiguous), so a
	// ledger that consistently exceeds the default never renames anything - the knob
	// lets the operator give it room without a rebuild. It only takes effect where no
	// caller set LoadOptions.LedgerBudget; the skill translates a config-file switch
	// into it the same way it does TOKENBOARD_ROUTING.
	LedgerBudgetEnvKey = "TOKENBOARD_ROUTING_LEDGER_BUDGET_MS"
	// maxLedgerBudget caps the override. The valve exists to bound a slow disk; an
	// operator asking for more than a minute once a day is a typo far more often
	// than an intention, so the ask is clamped rather than honoured or refused.
	maxLedgerBudget = time.Minute
	// maxLedgerLineBytes bounds one row. Measured rows are about 1.2 KiB, so this
	// leaves three orders of magnitude of headroom; past it a line is damage, and
	// buffering it would let a corrupt stream make the collector allocate freely.
	maxLedgerLineBytes = 1 << 20
	// volumeMTimeMargin is the slack on a volume's mtime, and it is the claude
	// adapter's own number: mtimePruneMarginMs (adapters/claude/paths.go:33) is one
	// day, for the gap between a timezone-resolved bound and wall-clock mtimes plus
	// rows flushed after the instant they record. Sharing the margin is what makes
	// the two prune paths answer the same question the same way.
	//
	// The inference it guards is about file attributes, not prior state, so it also
	// holds on a machine with no recorded positions: the ledger is append-only, a
	// rotation is a rename (which leaves mtime alone) and gzip writes a new file
	// later than the rows it packed. A volume's mtime is therefore the last moment it
	// could have gained a row, so a volume older than the window's first day minus
	// this margin cannot contain one inside the window. The margin only ever makes the
	// bound earlier, so the rule reads too much rather than too little.
	volumeMTimeMargin = 24 * time.Hour
)

// volumePattern matches an archived volume name, capturing its number and whether
// it is gzipped. magpie writes usage-000001.jsonl[.gz]; anything else in that
// directory belongs to magpie, not to us.
var volumePattern = regexp.MustCompile(`^usage-(\d+)\.jsonl(\.gz)?$`)

// LoadOptions is what the ledger loader needs, and nothing else.
//
// HomeDir and Env are injected rather than resolved: the same loader runs inside a
// sync, inside a hook and inside the golden-sample test, and a call to
// os.UserHomeDir there would make "which ledger did this run read" depend on whose
// process happened to run it. A nil Env resolves every key to the empty string on
// purpose: unlike collect.Options it never falls back to the real process
// environment, so a test cannot read the maintainer's own gateway.
type LoadOptions struct {
	HomeDir        string
	Env            func(string) string
	EndpointOrigin string
	Since          time.Time
	Until          time.Time
	Now            time.Time
	// LedgerBudget bounds one ledger pass. Zero means the default; a POSITIVE value
	// is that many nanoseconds of wall clock. A NEGATIVE value is an already-expired
	// deadline: the magpie gate compares time.Now() against `now + LedgerBudget` and
	// the cc-switch gate against `time.Since(started) > LedgerBudget`, so either one
	// trips on its very first check. That is how a caller or a test asks for "the
	// budget ran out" without depending on clock resolution: a tiny positive budget
	// only expires if the clock advances while the pass reads, and on Windows a short
	// pass can finish with the counter still unwritten.
	LedgerBudget time.Duration
	// PriorPositions is the ledgerState the caller already holds: the previous
	// round's per-date row starts, read from routing.json. It is the consumption
	// side of spec L267 - recording positions without passing them back would leave
	// every round scanning from each volume head. An empty map is a cold start, which
	// the volume mtime bound (see planStreams) is there to make affordable.
	PriorPositions LedgerState
	// SkipThrough is the round's frozenThrough. A date at or before it can produce no
	// new rename, so it is not indexed and gets no position (spec L267). Whether its
	// bytes are parsed is decided by the skipping licence, not by the bound alone: a
	// round anchored by a needed date's own start enters streams behind that start,
	// while a round the bound day's entry alone authorizes re-reads every surviving
	// stream from its head (design addendum 10, N5). Empty means "no bound", which is
	// the stage-1 read-only mount on a machine that never enabled routing.
	SkipThrough string
}

// location is the zone a ledger row is attributed to. Every date key in this
// design is the collection timezone's calendar date, and Now is the value that
// carries it: the CLI passes the instant it resolved the round at, in the zone the
// snapshots use. A zero Now is UTC.
func (o LoadOptions) location() *time.Location {
	if o.Now.IsZero() {
		return time.UTC
	}
	return o.Now.Location()
}

// budget resolves the pass budget: the caller's explicit value (negative means an
// already-expired deadline and passes through untouched), then the environment override,
// then the default. The override only raises: a missing, unparseable, non-positive or
// sub-default value falls back to the default - the knob is for a machine whose ledger
// outgrew it, and a typo like 500 for 500000 would otherwise pin every round to a budget
// stop, which is the very symptom the knob exists to cure. An oversized value is compared
// in milliseconds before the multiplication so it is clamped to maxLedgerBudget instead
// of wrapping negative, which would read as an already-expired deadline.
func (o LoadOptions) budget() time.Duration {
	if o.LedgerBudget != 0 {
		return o.LedgerBudget
	}
	if o.Env != nil {
		if raw := strings.TrimSpace(o.Env(LedgerBudgetEnvKey)); raw != "" {
			if millis, err := strconv.Atoi(raw); err == nil &&
				int64(millis) >= defaultLedgerBudget.Milliseconds() {
				if int64(millis) >= maxLedgerBudget.Milliseconds() {
					return maxLedgerBudget
				}
				return time.Duration(millis) * time.Millisecond
			}
		}
	}
	return defaultLedgerBudget
}

// windowBounds turns the injected instants into the inclusive calendar days they
// fall on in the run's zone, so the ledger window is compared the same way every
// other date in this feature is: as a `2006-01-02` string, like the collector's
// dateInRange and the server's usageDate.
//
// Comparing the raw instants instead would be a different, wrong question. A caller
// that converts the window's first day to UTC midnight, on a machine whose
// collection zone is UTC+8, cuts the row that the zone calls 02:00 on that day - it
// precedes the instant - while the claude side keeps its own entry for the same
// calendar day, because the claude window is a date string. The ledger row would be
// silently missing from the join exactly where the join is supposed to be provable.
// Judging the formatted date closes that gap in both directions and is what makes
// "the ledger window is a subset of the claude window" (spec L265) assertable.
//
// A zero bound is unbounded, except at the top: spec L265 clamps the upper end to
// min(opts.Until, the round's own day), because a window that reaches past today has no
// rows to answer for - and, on the magpie side, because a date past the round day must not
// get a position, a row in the index, or a rename. The collector round applies the same
// clamp to its own window, so keeping the ledger inside it is what makes "the ledger window
// is a subset of the claude window" assertable rather than a hope. It happens here, once, so
// both ledger loaders read the same window instead of keeping two copies of the rule.
func (o LoadOptions) windowBounds() (since, until string) {
	if !o.Since.IsZero() {
		since = o.Since.In(o.location()).Format("2006-01-02")
	}
	if !o.Until.IsZero() {
		until = o.Until.In(o.location()).Format("2006-01-02")
	}
	if !o.Now.IsZero() {
		if today := o.Now.In(o.location()).Format(dateLayout); until == "" || today < until {
			until = today
		}
	}
	return since, until
}

// magpieWindowBounds is the magpie pass's window: windowBounds with its left end raised to
// the first date this round can still rename.
//
// A date at or inside frozenThrough is not indexed, not positioned and never joined
// (neededDate, spec L267), so narrowing the window to the day after the bound cannot remove
// a row the pass would have used: the two filters are the same half-line, and what is left
// of the caller's window past the bound is untouched. The CC Switch side keeps the caller's
// window because its rows are keyed by their own created_at and a class just past the bound
// can legitimately join a row just inside it; the magpie ledger has no such cross-bound day
// - a row at or inside the bound is already dropped by neededDate before it could join.
//
// What the raise buys is everything downstream of the row filter, which is where a wide
// window's cost lives. volumeMTimeFloor stops opening archive volumes that end inside the
// bound, and positionsCoverWindow's `lower` lands on a date the round can hold a position
// for, so a bounded round is judged the way a narrow one always was: an earlier round's
// start anchors the read instead of every surviving stream being re-walked from its head.
// Without this, a machine whose collection window reaches behind its bound re-reads days of
// ledger on every round, trips the budget, and degrades to no renames indefinitely.
func (o LoadOptions) magpieWindowBounds() (since, until string) {
	since, until = o.windowBounds()
	bound := strings.TrimSpace(o.SkipThrough)
	if bound == "" {
		return since, until
	}
	parsed, err := time.ParseInLocation(dateLayout, bound, o.location())
	if err != nil {
		// A bound this pass cannot place on a calendar is not a licence to move anything:
		// neededDate still refuses its dates, and the window stays as the caller drew it.
		return since, until
	}
	if first := parsed.AddDate(0, 0, 1).Format(dateLayout); since == "" || first > since {
		since = first
	}
	return since, until
}

// MagpieCandidate is one ledger row that could rename a session row. It carries
// only whitelisted ledger fields: a candidate that held a host, an account, a
// client address or an upstream error body would defeat the privacy rule simply by
// being returned.
type MagpieCandidate struct {
	ResponseID string
	// Req is the alias the client asked for (the json tag is `req`, not
	// `requested`); HasReq tells an absent key apart from an empty one, which the
	// same-price comparison has to treat differently.
	Req       string
	HasReq    bool
	Model     string
	Served    string
	Agent     string
	Status    int
	UsageDate string
	// TimestampMs is the row's own instant, which is what a pricing lookup is
	// anchored to: scheduled rates are time sensitive, and a join must judge a call
	// at the time it happened, not at the time the round ran.
	TimestampMs      int64
	InputTokens      int64
	OutputTokens     int64
	CacheReadTokens  int64
	CacheWriteTokens int64
}

// LedgerPosition is where one usage date starts in the ledger stream: the first
// row's start, not the last byte read. A stage-2 round re-reads from here to the
// current end of stream, which is what lets a row that arrived before its
// transcript still be joined; an index built from an offset delta alone would miss
// it forever.
type LedgerPosition struct {
	// Volume is a decimal volume number, or MagpieVolumeActive.
	Volume string `json:"volume"`
	// Offset is the byte offset in the decompressed stream.
	Offset int64 `json:"offset"`
	// Base is the volume count at record time, active rows only.
	Base int `json:"base,omitempty"`
	// PrefixHash covers the stream bytes before Offset, so a volume that was
	// rewritten rather than appended to fails the check instead of silently
	// resuming at the wrong row.
	PrefixHash string `json:"prefixHash"`
}

// LedgerState maps a usage date to its start position.
type LedgerState struct {
	Dates map[string]LedgerPosition `json:"dates,omitempty"`
}

// Position returns one date's start.
func (s LedgerState) Position(date string) (LedgerPosition, bool) {
	position, ok := s.Dates[date]
	return position, ok
}

// PrefixHashOf is the short hash a position stores: FNV-1a over the stream bytes
// before the offset. It is a checksum of "the same bytes", not a security
// primitive, and an incremental hash lets a scan record a position without
// re-reading the prefix.
func PrefixHashOf(prefix []byte) string {
	hash := fnv.New64a()
	_, _ = hash.Write(prefix)
	return formatPrefixHash(hash.Sum64())
}

// formatPrefixHash is the single encoding a position's hash uses, so the value a
// scan records while streaming (a running FNV state) and the value a verifier
// computes over a byte slice are the same string by construction, not by accident.
func formatPrefixHash(sum uint64) string {
	return strconv.FormatUint(sum, 16)
}

// MagpieRoot is one candidate configuration directory.
type MagpieRoot struct {
	// Name is the candidate enumeration word, safe to print.
	Name string
	Dir  string
}

// MagpieRootCandidates lists the directories to probe, most preferred first.
//
// POSIX follows magpie's documented rule - XDG_CONFIG_HOME when set, otherwise
// ~/.config - and keeps the other candidate as a fallback, so a stale environment
// variable does not read as "no gateway installed". Windows is not documented
// upstream (its appdir package is not in the checked-out tree), so all three
// plausible roots are probed by file existence in the order the design names.
//
// The goos parameter exists so both branches are testable from any host: the
// Windows probe list is real code and should be real-tested.
func MagpieRootCandidates(goos, homeDir string, env func(string) string) []MagpieRoot {
	value := func(key string) string {
		if env == nil {
			return ""
		}
		return strings.TrimSpace(env(key))
	}
	home := strings.TrimSpace(homeDir)
	var roots []MagpieRoot
	switch goos {
	case "windows":
		if appData := value("APPDATA"); appData != "" {
			roots = append(roots, MagpieRoot{Name: MagpieRootAppData, Dir: filepath.Join(appData, "magpie")})
		}
		if local := value("LOCALAPPDATA"); local != "" {
			roots = append(roots, MagpieRoot{Name: MagpieRootLocalAppData, Dir: filepath.Join(local, "magpie")})
		}
		if home == "" {
			home = value("USERPROFILE")
		}
		if home != "" {
			roots = append(roots, MagpieRoot{Name: MagpieRootHomeConfig, Dir: filepath.Join(home, ".config", "magpie")})
		}
	default:
		if xdg := value("XDG_CONFIG_HOME"); xdg != "" {
			roots = append(roots, MagpieRoot{Name: MagpieRootXDGConfig, Dir: filepath.Join(xdg, "magpie")})
		}
		if home != "" {
			roots = append(roots, MagpieRoot{Name: MagpieRootHomeConfig, Dir: filepath.Join(home, ".config", "magpie")})
		}
	}
	return roots
}

// MagpieIndex is the join index plus what the pass measured about the ledger.
//
// ByResponseID holds one entry per usable response id: an ambiguous id's rows are
// dropped here rather than marked, so a lookup cannot succeed by accident and a
// caller never has to remember a second rule to use the index safely.
type MagpieIndex struct {
	ByResponseID map[string][]MagpieCandidate
	State        LedgerState
	RootName     string
	Presence     Presence
	Counts       map[string]int
}

// Usable returns the candidate for one response id. It reports false for an unknown
// id and, defensively, for a list that is not exactly one row: a rename needs a
// single answer, and two rows that disagree is the case the design gives up on.
func (i MagpieIndex) Usable(responseID string) (MagpieCandidate, bool) {
	candidates := i.ByResponseID[responseID]
	if len(candidates) != 1 {
		return MagpieCandidate{}, false
	}
	return candidates[0], true
}

// ledgerRow is the whitelist decode of one magpie record. magpie adds optional
// fields over time and has no version field, so an unknown key is normal and must
// stay invisible; declaring a field here is what makes it readable, which is why
// this struct is the enforcement point of the whitelist rather than a filter applied
// afterwards.
//
// The token fields and status are pointers because an absent bucket and a recorded
// zero are different facts for the "metered nothing" filter: a row that never
// mentions `in` is not a row that read zero input tokens.
type ledgerRow struct {
	T          string `json:"t"`
	Agent      string `json:"agent"`
	Provider   string `json:"provider"`
	Req        string `json:"req"`
	Model      string `json:"model"`
	Served     string `json:"served"`
	ResponseID string `json:"response_id"`
	Source     string `json:"source"`
	Via        string `json:"via"`
	In         *int64 `json:"in"`
	Out        *int64 `json:"out"`
	CacheRead  *int64 `json:"cache_read"`
	CacheWrite *int64 `json:"cache_write"`
	Status     *int   `json:"status"`
}

// Category errors. Every filesystem and database error quotes an absolute path, and
// the ledger lives under the user's home directory, so an error is reduced to one
// of these at the point it is created: a value that can be shown or stored is a
// value that must not contain a path in the first place. ErrorCategory maps each
// back to the same whitelist word, so the reduction is stable.
var (
	errLedgerNotFound   = fmt.Errorf("ledger path unavailable: %w", fs.ErrNotExist)
	errLedgerPermission = fmt.Errorf("ledger access refused: %w", fs.ErrPermission)
	errLedgerBusy       = errors.New("ledger is busy")
	errLedgerSchema     = errors.New("ledger schema is older than this reader")
	errLedgerParse      = errors.New("ledger row could not be parsed")
)

// LedgerError reduces err to a path-free error of the whitelist. A nil in is a nil
// out, so a caller can wrap unconditionally.
func LedgerError(operation string, err error) error {
	if err == nil {
		return nil
	}
	var category error
	switch ErrorCategory(err) {
	case CategoryNotFound:
		category = errLedgerNotFound
	case CategoryPermission:
		category = errLedgerPermission
	case CategoryBusy:
		category = errLedgerBusy
	case CategorySchemaOld:
		category = errLedgerSchema
	default:
		category = errLedgerParse
	}
	return fmt.Errorf("routing: %s: %w", operation, category)
}

// LoadMagpie reads the magpie ledger and returns the join index.
//
// The returned error is a diagnostic, not a failure: an unreadable ledger yields
// both a Presence and an error, and the stage-1 caller folds it into its report and
// continues. An absent ledger is not an error at all, and a ledger that read but
// contained damaged rows stays ok - only a stream that could not be opened at all
// degrades the presence, because "no data" would otherwise look identical to "no
// gateway".
func LoadMagpie(opts LoadOptions) (MagpieIndex, error) {
	index := MagpieIndex{
		ByResponseID: map[string][]MagpieCandidate{},
		State:        LedgerState{Dates: map[string]LedgerPosition{}},
		Presence:     PresenceAbsent,
		Counts:       map[string]int{},
	}
	roots := MagpieRootCandidates(runtime.GOOS, opts.HomeDir, opts.Env)
	root := ""
	var probeErr error
	for _, candidate := range roots {
		present, err := ledgerPresent(candidate.Dir)
		if err != nil {
			// The probe itself failed on a directory that could be a ledger root. It
			// counts as a hit: "cannot tell" must not collapse into "not installed",
			// which is the exact confusion the three states exist to prevent.
			root = candidate.Dir
			index.RootName = candidate.Name
			probeErr = LedgerError("ledger probe", err)
			break
		}
		if present {
			root = candidate.Dir
			index.RootName = candidate.Name
			break
		}
	}
	if root == "" {
		// Nothing to attribute. This is the common case on a machine that runs no
		// local gateway, and it must read differently from a ledger that exists but
		// could not be opened.
		index.Counts[CounterLedgerAbsent]++
		return index, nil
	}
	if probeErr != nil {
		index.Presence = PresenceUnreadable
		index.Counts[CounterLedgerUnreadable]++
		return index, probeErr
	}
	index.Presence = PresenceOK

	sinceDate, untilDate := opts.magpieWindowBounds()
	loader := &magpieLoader{options: opts, index: &index, deadline: time.Now().Add(opts.budget()),
		sinceDate: sinceDate, untilDate: untilDate, skipThrough: strings.TrimSpace(opts.SkipThrough)}
	if !loader.indexesAnything() {
		// The whole window sits at or below the round's bound, so no date in it can
		// produce a new rename. spec L267 says such dates are skipped outright - no
		// index, no position, no budget - and the ledger is not opened at all. This is
		// the branch that keeps an enabled machine's round out of its own archive.
		return index, nil
	}
	streams, err := loader.planStreams(root)
	if err != nil {
		index.Presence = PresenceUnreadable
		index.Counts[CounterLedgerUnreadable]++
		return index, err
	}
	for _, read := range loader.planReads(streams) {
		if err := loader.readStream(read); err != nil {
			index.Presence = PresenceUnreadable
			index.Counts[CounterLedgerUnreadable]++
			return index, err
		}
		if loader.stopped {
			break
		}
	}
	// A budget stop is a degradation, not a failure: the round stops trusting this
	// index for new decisions because the counter says so, not because an error came
	// back. Any damage the pass did see still travels, so a slow disk that also found
	// a corrupt line reports both instead of hiding one behind the other.
	return index, loader.firstDamage
}

// ledgerPresent reports whether a directory holds a magpie usage stream: the active
// file, or the archive directory (the rotation window leaves the file absent while
// the ledger is very much there). A directory holding only magpie's other files is
// not a hit.
//
// A stat that fails for any reason other than "it is not there" is returned as an
// error rather than treated as a miss: on a ledger root whose permissions exclude us
// both filenames look absent, and reporting that as "no gateway installed" is the one
// reading the whole three-state design exists to forbid.
func ledgerPresent(dir string) (bool, error) {
	for _, name := range []string{magpieActiveFile, magpieArchiveDir} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return false, err
		}
		if name == magpieActiveFile && info.Mode().IsRegular() {
			return true, nil
		}
		if name == magpieArchiveDir && info.IsDir() {
			return true, nil
		}
	}
	return false, nil
}

// magpieLoader carries one pass. Every counter it writes is a spec name, and nothing
// it holds outlives the pass.
type magpieLoader struct {
	options LoadOptions
	index   *MagpieIndex
	// sinceDate and untilDate are the window as calendar days, resolved once per pass
	// rather than per row; a 260k-row scan should not format two dates per line.
	sinceDate string
	untilDate string
	// skipThrough is the round's frozenThrough, empty for "no bound". Dates at or
	// before it are not needed at all, so they neither enter the index nor decide where
	// a stream starts being read.
	skipThrough string
	deadline    time.Time
	stopped     bool
	// volumes is the highest archived volume number seen, which becomes Base for a
	// position recorded in the active file.
	volumes int
	// retired holds the response ids that were seen more than once and taken out of
	// the index. Without it a third sighting would look like a first one and go back
	// in, and the id would be counted twice.
	retired map[string]bool
	// firstDamage keeps one representative parse failure instead of a list that
	// grows with the corruption.
	firstDamage error
}

// indexesAnything reports whether the window still has a date this round may index.
// With no bound that is always true; with one, a window whose last day is at or inside
// the bound can produce no rename, and the pass reads nothing at all.
func (l *magpieLoader) indexesAnything() bool {
	if l.skipThrough == "" || l.untilDate == "" {
		return true
	}
	return l.untilDate > l.skipThrough
}

// volumeMTimeFloor is the instant a numbered volume must have been touched at least once
// after to be worth opening, and it is the window's first day minus volumeMTimeMargin.
// It reports false when no volume may be ruled out: an unbounded window, a window that
// starts in the future (an mtime cannot exclude a row that has not happened yet), or a
// window bound that will not parse.
//
// The active file is never judged by this, because it is still being written: its mtime
// says nothing about where its oldest row sits.
func (l *magpieLoader) volumeMTimeFloor() (time.Time, bool) {
	if l.sinceDate == "" {
		return time.Time{}, false
	}
	start, err := time.ParseInLocation("2006-01-02", l.sinceDate, l.options.location())
	if err != nil {
		return time.Time{}, false
	}
	if start.UnixMilli() > time.Now().UnixMilli() {
		return time.Time{}, false
	}
	return start.Add(-volumeMTimeMargin), true
}

// planStreams lists the streams to read in the design's order: archived volumes by
// number, then the active file. Two names for one number are the same batch, and the
// plaintext one is authoritative while it exists - gzip runs after the rename and
// only removes the plaintext when it succeeds - so a .gz twin is skipped whenever a
// plaintext sibling is there.
//
// A number whose newest file predates volumeMTimeFloor is left out of the list entirely:
// not opened, not decompressed, not charged to the budget. l.volumes still counts every
// number on disk, because Base is the volume count and a skipped volume has not stopped
// existing.
func (l *magpieLoader) planStreams(root string) ([]ledgerStream, error) {
	archive := filepath.Join(root, magpieArchiveDir)
	entries, err := os.ReadDir(archive)
	if err != nil {
		if os.IsNotExist(err) {
			entries = nil
		} else {
			return nil, LedgerError("ledger archive", err)
		}
	}
	// byNumber picks the name to read; newest and unknownMTime carry the mtime verdict
	// for the whole batch, so a stale plaintext cannot be replaced by a fresher .gz of
	// the same rows (the compression runs after the last write, so its mtime is later
	// and the pair must be judged on the later of the two).
	byNumber := map[int]string{}
	newest := map[int]time.Time{}
	unknownMTime := map[int]bool{}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		match := volumePattern.FindStringSubmatch(name)
		if match == nil {
			continue
		}
		number, convErr := strconv.Atoi(match[1])
		if convErr != nil {
			continue
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			unknownMTime[number] = true
		} else if at, ok := newest[number]; !ok || info.ModTime().After(at) {
			newest[number] = info.ModTime()
		}
		if match[2] == "" {
			byNumber[number] = name
			continue
		}
		// os.ReadDir sorts by name, and the plaintext form of a number is a strict
		// prefix of its .gz twin, so the plaintext entry is always recorded first:
		// this one check is what makes the pair count once, and no second stat for a
		// padded filename is needed (or trustworthy) beside it.
		if _, plain := byNumber[number]; plain {
			continue
		}
		byNumber[number] = name
	}
	numbers := make([]int, 0, len(byNumber))
	for number := range byNumber {
		numbers = append(numbers, number)
	}
	sort.Ints(numbers)

	floor, bounded := l.volumeMTimeFloor()
	// A position the round still needs outranks the mtime rule: the file was modified before
	// the window opens, yet a recorded start says a date this round is looking for begins
	// inside it. Dropping that volume would make the position unresolvable, and silently
	// agreeing to disagree with the state on disk is how rows go missing without an error.
	// Re-reading one frozen volume is the cheaper answer.
	claimed := l.claimedVolumes()
	streams := make([]ledgerStream, 0, len(numbers)+1)
	for _, number := range numbers {
		volumeName := strconv.Itoa(number)
		if bounded && !unknownMTime[number] && newest[number].Before(floor) && !claimed[volumeName] {
			continue
		}
		name := byNumber[number]
		streams = append(streams, ledgerStream{
			path:    filepath.Join(archive, name),
			volume:  strconv.Itoa(number),
			gzipped: strings.HasSuffix(name, ".gz"),
		})
	}
	l.volumes = 0
	if len(numbers) > 0 {
		l.volumes = numbers[len(numbers)-1]
	}
	if _, err := os.Stat(filepath.Join(root, magpieActiveFile)); err == nil {
		streams = append(streams, ledgerStream{
			path:   filepath.Join(root, magpieActiveFile),
			volume: MagpieVolumeActive,
			base:   l.volumes,
		})
	}
	return streams, nil
}

type ledgerStream struct {
	path    string
	volume  string
	base    int
	gzipped bool
}

// ledgerStart is one needed date's row start for this round, after spec L267's
// invalidation predicates have been applied to it: which stream to enter, at what byte
// offset, carrying the prefix hash that must still describe the bytes in front of it.
type ledgerStart struct {
	stream int
	offset int64
	hash   string
}

// dateClaim is a needed date's start as the state handed it over, plus whether the
// predicates still accept it. The volume name and base are carried alongside the resolved
// stream index because a start that failed validation has no index - its volume may not be
// on disk any more - and relocation still has to know where it claimed to be.
type dateClaim struct {
	volume   string
	base     int
	start    ledgerStart
	verified bool
}

// resolveStarts turns the persisted positions into the starts this round may honour, and
// reports whether any skipping is licensed at all.
//
// The predicates are L267's, applied to each row start: the volume is not there, the offset
// is out of range, an active start's base no longer matches the live file, or the prefix
// hash does not describe the bytes (that last one can only be judged while reading, and
// scanStream handles it by falling back to that stream's head). A start that fails is
// relocated per the same line - 「从最近的已验证起点回退，否则从头读」- which is what makes a
// rotation recoverable instead of merely cheap: after a rotation the day's rows sit in a
// volume no position names any more, and honouring the *other* dates' starts while dropping
// that volume would lose them silently and then freeze the wrong name in routing.json.
//
// The whole round loses its licence when the window reaches further back than anything the
// state has ever positioned, or when no needed date is positioned at all (skippingLicence /
// positionsCoverWindow): then there is nothing to skip behind, and the honest plan is a head
// read of every stream. A licence granted only by the bound day's entry is narrower still and
// is turned into a drop floor plus a head-read mandate there, not here.
func (l *magpieLoader) resolveStarts(streams []ledgerStream, licensed bool) ([]ledgerStart, bool) {
	if len(streams) == 0 || !licensed {
		return nil, false
	}
	byVolume := make(map[string]int, len(streams))
	for index, stream := range streams {
		byVolume[stream.volume] = index
	}
	claims := make([]dateClaim, 0, len(l.options.PriorPositions.Dates))
	for date, position := range l.options.PriorPositions.Dates {
		if !l.neededDate(date) {
			continue
		}
		index, present := byVolume[position.Volume]
		claim := dateClaim{volume: position.Volume, base: position.Base,
			start: ledgerStart{offset: position.Offset, hash: position.PrefixHash}}
		switch {
		case !present:
			// L267's first predicate: 卷不存在. Nothing can be skipped on the strength of a
			// pointer into a file that is gone.
			claim.verified = false
		case position.Offset < 0:
			claim.verified = false
		case streams[index].volume == MagpieVolumeActive && position.Base != streams[index].base:
			// L267's third predicate: the live file was rotated after this start was taken,
			// so those bytes now belong to a new archived volume.
			claim.verified = false
		default:
			claim.verified = true
			claim.start.stream = index
		}
		claims = append(claims, claim)
	}
	if len(claims) == 0 {
		return nil, false
	}
	starts := make([]ledgerStart, 0, len(claims))
	for _, claim := range claims {
		if claim.verified {
			starts = append(starts, claim.start)
			continue
		}
		starts = append(starts, relocateStart(streams, claims, claim))
	}
	return starts, true
}

// relocateStart is the design's fallback for one voided start: the nearest verified start
// that begins earlier than it, else the head of the ledger. Streams are listed oldest first,
// so "earlier" is (lower volume order, then lower offset) and the head of the first stream
// is the conservative answer.
func relocateStart(streams []ledgerStream, claims []dateClaim, failed dateClaim) ledgerStart {
	head := ledgerStart{stream: 0, offset: 0}
	failedOrder := volumeOrder(failed.volume, failed.base)
	best := head
	found := false
	for _, claim := range claims {
		if !claim.verified {
			continue
		}
		order := volumeOrder(claim.volume, claim.base)
		if order > failedOrder || (order == failedOrder && claim.start.offset >= failed.start.offset) {
			continue
		}
		bestOrder := volumeOrder(streams[best.stream].volume, streams[best.stream].base)
		if !found || order > bestOrder || (order == bestOrder && claim.start.offset > best.offset) {
			best, found = claim.start, true
		}
	}
	return best
}

// ledgerOrder places a recorded start on the ledger's timeline as a generation, and says
// whether the name could be placed at all. Archived volumes are frozen in number order, and
// volume N was created by rotation N; an "active" start was taken while the ledger had
// `base` frozen volumes behind it, so it belongs to the interval before rotation base+1.
// Doubling the numbers and giving the live observation the odd slot in front of it makes
// volume N later than an active start exactly when N > base, which is the rotation case -
// and it is the same comparison the state merge needs to decide which position to keep.
//
// A name that is neither the live marker nor a non-negative number cannot be placed, so it is
// reported as unplaceable rather than ranked: a merge must not let it win, and a relocation
// must not use it as a fallback point.
func ledgerOrder(volume string, base int) (int, bool) {
	if volume == MagpieVolumeActive {
		if base < 0 {
			return 0, false
		}
		return 2*base + 1, true
	}
	number, err := strconv.Atoi(strings.TrimSpace(volume))
	if err != nil || number < 0 {
		return 0, false
	}
	return 2 * number, true
}

// volumeOrder is ledgerOrder with the unplaceable case folded to the head of the timeline, so
// a pointer nobody can locate sorts before every real start and forces a head read instead of
// pretending to know where the rows went.
func volumeOrder(volume string, base int) int {
	order, ok := ledgerOrder(volume, base)
	if !ok {
		return -1
	}
	return order
}

// claimedVolumes is the set of streams some date this round still needs points at. It is
// what keeps the cost rules from arguing with the state: the mtime bound must not hide a
// volume a position names, because a hidden volume is an unresolvable pointer that costs the
// round its whole skipping licence rather than one stream.
//
// Known residual (design addendum 5's premise (3), N7 in the fix-3 re-review): an unpositioned
// needed day's volume is not claimed, so the mtime rule can still exclude it, and no drop-floor
// can bring it back (the floor indexes the surviving streams only). That exclusion is sound
// only while a row's usage date never postdates its stream's mtime - copy-restores and clock
// jumps are the shapes that break it, listed with their cost in the design doc.
func (l *magpieLoader) claimedVolumes() map[string]bool {
	claimed := map[string]bool{}
	for date, position := range l.options.PriorPositions.Dates {
		if l.neededDate(date) {
			claimed[position.Volume] = true
		}
	}
	return claimed
}

// positionsCoverWindow reports whether the recorded starts reach far enough back to justify
// skipping anything at all (spec L287: 「不重扫起点之前的分卷」). Skipping is only sound when
// every date the round could still care about was classified by an earlier round, and the one
// shape where that is provably false is a window that reaches further back than anything the
// state has ever seen - a machine catching up after being offline, or a back-dated re-scan.
// An unbounded window is the same case in the other direction, so both refuse to skip.
//
// The witness has to be a date the round actually classifies, which is why the search is
// filtered by neededDate the same way resolveStarts filters its claims (fix round 2, N1):
// routing.json is merge-on-write and frozenThrough never advances, so a position for some
// long-past day survives indefinitely. Letting *that* satisfy "earliest <= lower" licenses
// dropping the volumes that hold needed days which were never positioned at all - and because
// they are never read, no later round writes their start either, so the drop repeats and the
// join is taken from an incomplete ambiguous set.
//
// A state that still carries a position for the bound day itself is witnessed by that entry,
// provided nothing older sits beside it. That shape is reachable after a bound rebuild
// (rebuildBound returns "earliest decision date minus one", which can be later than the bound
// the positions were written against) and on a machine whose state hit the entry cap, since
// such a round prunes tables with PruneEntriesOnly and leaves positions alone. It is *not*
// reachable on the activation day: marker.Activate and SkipThrough take effect in the same
// round, so that day is already inside the bound and never gets a position written. Normal
// rounds license through the filter above: Prune removes positions at or inside frozenThrough,
// so the earliest needed start is the one that has to reach back.
func (l *magpieLoader) positionsCoverWindow() (licensed, byBoundDay bool) {
	if len(l.options.PriorPositions.Dates) == 0 {
		return false, false
	}
	lower := l.sinceDate
	if lower == "" {
		lower = l.skipThrough
	} else if l.skipThrough != "" && l.skipThrough > lower {
		lower = l.skipThrough
	}
	if lower == "" {
		return false, false
	}
	earliestNeeded := ""
	earliestAny := ""
	for date := range l.options.PriorPositions.Dates {
		if earliestAny == "" || date < earliestAny {
			earliestAny = date
		}
		if l.neededDate(date) && (earliestNeeded == "" || date < earliestNeeded) {
			earliestNeeded = date
		}
	}
	if earliestNeeded != "" && earliestNeeded <= lower {
		return true, false
	}
	// A round carrying a bound has no needed date at or behind the effective left end by
	// construction, so the bound day's own recorded entry is the one stale-looking position
	// that may still say something, provided the state holds nothing older than it. What it
	// says is narrow: it places the entrance to the frozen era, and that is all. It is not a
	// coverage certificate (N1': a needed day between it and the first needed start may hold
	// its rows in exactly the streams this witness would drop), and it licenses no in-stream
	// resume either (N5: inside its own stream, the bytes between the era's entrance and a
	// later start can be exactly the rows of a day that was never positioned - skipping them
	// turns response ids a full scan retires into trusted candidates). An older leftover
	// entry is N1's shape and voids even the era entrance: the state spans a window this
	// round does not classify. skippingLicence turns a (b) round into a floor on the drop
	// plus a head read of every surviving stream.
	_, onBound := l.options.PriorPositions.Dates[l.skipThrough]
	// N6: byBoundDay refines a *granted* licence. Reporting it beside a refusal would hand
	// the caller a "bound-day round" that has no licence behind it, and skippingLicence
	// would have to second-guess the pair.
	byBoundDay = l.skipThrough != "" && onBound && earliestAny == l.skipThrough
	return byBoundDay, byBoundDay
}

// dropUnclamped marks a round whose drop is not bounded by the witness: either the licence
// came from a needed date's own start (that date anchors everything behind it), or the round
// is unlicensed and the value must never be consulted. N6: an unlicensed round returns this
// sentinel and not 0 - 0 reads elsewhere as "drop nothing", so a caller that consulted
// dropFloor before licensed would mistake "no witness" for a clamp onto the first stream.
const dropUnclamped = -1

// skipLicence is what the round may leave unread: whether any stream may be dropped, whether
// any stream may be entered behind its head, and the oldest stream index that may be dropped
// entirely.
type skipLicence struct {
	licensed bool
	// dropFloor is the oldest stream index the round may drop: dropUnclamped when no clamp
	// applies, an explicit index - or 0, "drop nothing", when the witness names a stream that
	// is not on disk - when the bound day's entry licensed the round. It only ever lowers the
	// read set's front; a floor must never lift a needed start's own stream out of the read.
	dropFloor int
	// resumeAtHeads is the bound-day half of the licence (N5): the witness places the frozen
	// era's entrance, which bounds whole-stream drops, but it says nothing about the bytes
	// between that entrance and a later date's recorded start - a needed day that was never
	// positioned can have its rows exactly there. Such a round enters every surviving stream
	// at its head. Call sites key on this bit; they must not infer it from dropFloor's sign.
	resumeAtHeads bool
}

// skippingLicence turns positionsCoverWindow's answer into the permissions it actually
// supports. When a needed date's own start reaches back to the window's effective left end,
// that date is the authority on what lies behind it: the drop is unclamped and every honoured
// start may be resumed at. When only the bound day's entry licenses the round, it knows where
// the *frozen* era begins and nothing else: streams behind it may be dropped whole, but only
// conditionally - the claim "no date this round needs can precede the era's entrance" holds
// under design addendum 5's premises ((1) the ledger appends, (2) one date occupies one
// contiguous run of that order, (3) a row's usage date is not later than the mtime of the
// stream holding it) plus inter-volume mtime monotonicity under a normal clock. (3) with that
// monotonicity is what bears the weight: (1)(2) alone do not forbid the date order from
// entering a foreign segment, so a clock rollback or a copy-restored volume with rewritten
// mtimes can leave a needed date's rows behind this floor - the same breach family the open
// item N7 records for the mtime floor. No in-stream resume is licensed either way - a
// needed day that was never positioned can hold its first rows between that entrance and
// another date's recorded start, and skipping them turns response ids a full scan retires as
// ambiguous into candidates this round would trust. The honoured starts of such a round are
// therefore consulted for their stream indices only; every surviving stream reads from head.
func (l *magpieLoader) skippingLicence(streams []ledgerStream) skipLicence {
	licensed, byBoundDay := l.positionsCoverWindow()
	if !licensed {
		return skipLicence{licensed: false, dropFloor: dropUnclamped}
	}
	if !byBoundDay {
		return skipLicence{licensed: true, dropFloor: dropUnclamped}
	}
	position, ok := l.options.PriorPositions.Dates[l.skipThrough]
	if !ok {
		return skipLicence{licensed: true, dropFloor: 0, resumeAtHeads: true}
	}
	for index, stream := range streams {
		if stream.volume == position.Volume {
			return skipLicence{licensed: true, dropFloor: index, resumeAtHeads: true}
		}
	}
	// The witness names a volume that is not on disk: nothing may be dropped this round.
	return skipLicence{licensed: true, dropFloor: 0, resumeAtHeads: true}
}

// planReads turns the listed streams into the reads this pass will actually perform: streams
// older than every honoured start are dropped, and each surviving stream keeps the offset it
// may resume from - zero, i.e. its head, whenever a start was voided, nothing is positioned
// in it, or the round's only witness is the bound day (N5: that witness bounds the drop and
// licenses no byte skipping).
func (l *magpieLoader) planReads(streams []ledgerStream) []streamRead {
	headReads := func() []streamRead {
		reads := make([]streamRead, 0, len(streams))
		for _, stream := range streams {
			reads = append(reads, streamRead{stream: stream})
		}
		return reads
	}
	licence := l.skippingLicence(streams)
	starts, licensed := l.resolveStarts(streams, licence.licensed)
	if !licensed {
		// Either the window is not covered or nothing is positioned: no volume is dropped and
		// no stream is entered behind its own head. The scan still records fresh starts for
		// every date it finds, so the next round has positions to honour.
		return headReads()
	}
	first := -1
	for _, start := range starts {
		if first < 0 || start.stream < first {
			first = start.stream
		}
	}
	resume := make([]int64, len(streams))
	hashes := make([]string, len(streams))
	for index := range resume {
		resume[index] = -1
	}
	// A recorded start is a claim about the stream it points into, and only the stream that
	// holds the earliest needed start can satisfy it: a day whose run crosses a rotation
	// boundary keeps its start in the volume where it began while its tail sits at the head
	// of the next one, so a later date's start in that next stream would skip those tail
	// rows (and with them a second sighting of a duplicated response id). N5 decided the
	// same thing for the bound-day licence - the witness may not skip bytes in a stream it
	// did not vouch for - and it holds for a needed-date licence too. Every stream after
	// the first is therefore read from its head; the drop of the volumes behind the first
	// start is untouched.
	if !licence.resumeAtHeads && first >= 0 {
		for _, start := range starts {
			if start.stream != first {
				continue
			}
			if resume[first] < 0 || start.offset < resume[first] {
				resume[first] = start.offset
				hashes[first] = start.hash
			}
		}
	}
	if licence.licensed && licence.dropFloor >= 0 && (first < 0 || licence.dropFloor < first) {
		// The bound day's start limits how far back the drop may reach; it never lifts the
		// front past a start this round still honours, and it is never itself a resume point.
		first = licence.dropFloor
	}
	reads := make([]streamRead, 0, len(streams)-first)
	for index := first; index < len(streams); index++ {
		at := resume[index]
		if at < 0 {
			// No needed date is positioned in this stream, but it is newer than one that is,
			// and an appended row can land in any of them: read it from its head. Skipping it
			// would be the same loss the dropped-volume rule above exists to avoid.
			at = 0
			hashes[index] = ""
		}
		reads = append(reads, streamRead{stream: streams[index], resumeAt: at, hash: hashes[index]})
	}
	return reads
}

// streamRead is one stream as this pass intends to read it.
type streamRead struct {
	stream ledgerStream
	// resumeAt is the byte offset parsing may start from. It is zero for a stream no honoured
	// start lies in: entering a stream behind a point the round cannot prove would be the same
	// loss as dropping the volume whole, just harder to see.
	resumeAt int64
	// hash is the prefix the recorded start was taken from, verified before the first byte
	// is parsed. Empty means "read from the head, nothing to verify".
	hash string
}

// readStream walks one ledger stream, starting from the previous round's row start where
// one still describes the bytes, and to the current end of stream (spec L267: the resume
// is to the row start, never past it, so a row that arrived before its transcript is
// still joined).
func (l *magpieLoader) readStream(read streamRead) error {
	voided, err := l.scanStream(read.stream, read.resumeAt, read.hash)
	if err != nil || l.stopped {
		return err
	}
	if voided {
		// The recorded start no longer matches its own prefix hash, or the stream is
		// shorter than it claims. Relocate by re-reading from the head, which is the
		// only start this pass can prove: an unverified earlier position would be
		// guessing which rows it skipped.
		_, err = l.scanStream(read.stream, 0, "")
	}
	return err
}

// scanStream reads one stream from resumeAt, or from the head when it is zero.
//
// resumeAt is a byte count the pass still has to account for: the prefix is hashed so the
// recorded position can be checked, but it is never parsed, since every date that could
// begin inside it either produced no rename or was already accounted for. A prefix that
// cannot be verified - short stream, unreadable bytes, hash mismatch - returns voided and
// costs the caller one re-read from the head rather than a wrong index.
func (l *magpieLoader) scanStream(stream ledgerStream, resumeAt int64, wantHash string) (bool, error) {
	file, err := os.Open(stream.path)
	if err != nil {
		return false, LedgerError("ledger open", err)
	}
	defer file.Close()

	var source io.Reader = file
	if stream.gzipped {
		// magpie stamps a self-check marker in the gzip header. It is a write-side
		// assertion, so the reader does not require it: refusing a volume over a
		// missing comment would call an intact ledger unreadable.
		reader, err := gzip.NewReader(file)
		if err != nil {
			return false, LedgerError("ledger gzip", err)
		}
		defer reader.Close()
		source = reader
	}

	buffered := bufio.NewReaderSize(source, 64*1024)
	hash := fnv.New64a()
	var offset int64
	if resumeAt > 0 {
		hashed, expired := l.hashPrefix(buffered, hash, resumeAt)
		if expired {
			// Same degradation as the row loop below: over budget is not a failure.
			l.index.Counts[CounterLedgerBudget]++
			l.stopped = true
			return false, nil
		}
		if hashed != resumeAt || formatPrefixHash(hash.Sum64()) != wantHash {
			return true, nil
		}
		offset = hashed
	}
	for {
		if !time.Now().Before(l.deadline) {
			// Over budget is a degradation, not a failure: the pass says so and
			// stops. Reading on would turn a slow disk into an unbounded hook, and
			// failing the source would turn a slow disk into lost usage.
			l.index.Counts[CounterLedgerBudget]++
			l.stopped = true
			return false, nil
		}
		line, readErr := readLedgerLine(buffered)
		if line.content != nil {
			l.record(line.content, stream, offset, hash.Sum64(), line.complete)
		}
		if line.oversized {
			l.noteDamage(errors.New("routing: ledger row is longer than the line bound"))
		}
		if line.consumed > 0 {
			_, _ = hash.Write(line.raw[:line.consumed])
			offset += int64(line.consumed)
		}
		if readErr != nil {
			if readErr == io.EOF {
				return false, nil
			}
			return false, LedgerError("ledger read", readErr)
		}
	}
}

// hashPrefix advances hash over exactly the next limit decompressed bytes, without
// parsing them, and reports whether the shared deadline passed first. It is the cost the
// design accepts for a resume: "gzip 分卷从卷头解到起点，代价按分卷计" (spec L267).
//
// A read error ends the hash short rather than failing the pass: the caller cannot verify
// a position it could not read, so it voids the resume and the head re-read reports the
// error once, with the stream it came from.
func (l *magpieLoader) hashPrefix(reader io.Reader, hash hash.Hash64, limit int64) (int64, bool) {
	scratch := make([]byte, 64*1024)
	var hashed int64
	for hashed < limit {
		if !time.Now().Before(l.deadline) {
			return hashed, true
		}
		want := limit - hashed
		if want > int64(len(scratch)) {
			want = int64(len(scratch))
		}
		read, err := reader.Read(scratch[:want])
		if read > 0 {
			_, _ = hash.Write(scratch[:read])
			hashed += int64(read)
		}
		if err != nil {
			return hashed, false
		}
	}
	return hashed, false
}

// neededDate is the row filter of spec L267: inside the window, and beyond the round's
// bound. A date at or below frozenThrough produces no new rename, so it is not indexed,
// gets no position, and - the part that makes a wide window affordable - its bytes do not
// decide where a stream starts being read.
func (l *magpieLoader) neededDate(date string) bool {
	if !l.inWindowDate(date) {
		return false
	}
	return l.skipThrough == "" || date > l.skipThrough
}

// inWindowDate compares a row's calendar date to the window's calendar days.
//
// It filters rows; it never ends the scan. Measured on a live ledger, rows are not
// ordered by `t` (concurrent requests flush as they finish), so a first out-of-window
// row says nothing about the rows after it. The lower bound cannot skip bytes either:
// a position's prefix hash is defined over everything before it in the stream, so the
// leading rows still have to be read. What does skip bytes is the resume (resumePoint)
// and the archived volume's mtime (volumeMTimeFloor); LedgerBudget bounds the rest.
func (l *magpieLoader) inWindowDate(date string) bool {
	if l.sinceDate != "" && date < l.sinceDate {
		return false
	}
	if l.untilDate != "" && date > l.untilDate {
		return false
	}
	return true
}

// record judges one line. A line that is not complete is a tail magpie is still
// writing; it is discarded without a word, because on a live ledger it is the
// normal state of the file rather than damage.
func (l *magpieLoader) record(line []byte, stream ledgerStream, offset int64, prefix uint64, complete bool) {
	if !complete {
		return
	}
	trimmed := strings.TrimSpace(string(line))
	if trimmed == "" {
		return
	}
	if !strings.HasPrefix(trimmed, "{") {
		// A newline-terminated non-object line is debris, not a half line.
		l.noteDamage(errLedgerParse)
		return
	}
	var row ledgerRow
	if err := json.Unmarshal(line, &row); err != nil {
		// The json error is deliberately not kept: whether it quotes any part of the
		// record is encoding/json's business, not a guarantee this package wants to
		// depend on for a value that reaches a file. The pass records the category and
		// moves on.
		l.noteDamage(errLedgerParse)
		return
	}
	if !l.consider(row) {
		return
	}
	at, ok := l.rowTime(row)
	if !ok {
		l.noteDamage(errLedgerParse)
		return
	}
	date := at.In(l.options.location()).Format("2006-01-02")
	if !l.neededDate(date) {
		return
	}
	candidate, indexed := l.candidate(row, at, date)
	if !indexed {
		// No position for a row that never became a candidate. A date's recorded start
		// is where its first *usable* row is, because that is the row a stage-2 resume
		// has to land on; a start taken from a row that failed name validation or a
		// filter would sit ahead of the index it is supposed to reproduce.
		return
	}
	l.indexById(candidate)
	if _, exists := l.index.State.Dates[date]; !exists {
		l.index.State.Dates[date] = LedgerPosition{
			Volume:     stream.volume,
			Offset:     offset,
			Base:       stream.base,
			PrefixHash: formatPrefixHash(prefix),
		}
	}
}

// indexById inserts one candidate, and retires the whole response id the moment it
// sees it twice.
//
// This is a scan-time rule, not a derived one, and it has to be: a ledger can repeat
// an id across two streams, so an index that accumulated a list and settled the
// question afterwards would be exposing a `len > 1` entry to every caller that reads
// the map in the meantime. Retiring the key where it happens means the ambiguous id
// is in neither the index nor any candidate list, and `ambiguous` is counted once per
// id - a third sighting of an already retired id changes nothing.
//
// A row is only passed here once it is a validated candidate, which is also what
// gates the ledgerState position: the start of a date is the first row a caller can
// actually resolve, never an earlier row that a filter or a name check rejected.
//
// The pairing rule is magpie's own: one response id must answer for exactly one row,
// or it answers for nothing.
func (l *magpieLoader) indexById(candidate MagpieCandidate) {
	if l.retired[candidate.ResponseID] {
		return
	}
	if _, seen := l.index.ByResponseID[candidate.ResponseID]; seen {
		delete(l.index.ByResponseID, candidate.ResponseID)
		if l.retired == nil {
			l.retired = map[string]bool{}
		}
		l.retired[candidate.ResponseID] = true
		l.index.Counts[CounterAmbiguous]++
		return
	}
	l.index.ByResponseID[candidate.ResponseID] = []MagpieCandidate{candidate}
}

// consider applies the filters that define "a proxied Anthropic call this collector
// could rename". Each excluded family is a distinct shape in the ledger:
//
//   - source set: a client-reported row, or a probe/MCP/search row magpie invented.
//     Their token counts were not metered on this stream.
//   - via set: a request another magpie forwarded here, already counted there.
//   - status outside 200-399: an MCP call records no status at all (0), and a failed
//     or handed-on attempt has no billable response. route_id repeats across those
//     retries, which is why it is never a key.
//   - no token bucket, or every bucket zero: a row that metered nothing.
//   - a response id that is not msg_: gateways reuse placeholder ids for every
//     response, so such an id cannot identify one call.
func (l *magpieLoader) consider(row ledgerRow) bool {
	if row.Source != "" || row.Via != "" {
		return false
	}
	if row.Status == nil || *row.Status < 200 || *row.Status > 399 {
		return false
	}
	var total int64
	for _, value := range []*int64{row.In, row.Out, row.CacheRead, row.CacheWrite} {
		if value != nil && *value > 0 {
			total += *value
		}
	}
	if total <= 0 {
		return false
	}
	return IsAnthropicMessageID(row.ResponseID)
}

// rowTime parses the ledger's `t`. A live install writes RFC3339 with a zone offset
// and fractional seconds; the plain RFC3339 form is accepted too. A row whose time
// cannot be read cannot be placed in the window or dated at all, so it is damage
// rather than a row to guess about.
func (l *magpieLoader) rowTime(row ledgerRow) (time.Time, bool) {
	text := strings.TrimSpace(row.T)
	if text == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if parsed, err := time.Parse(layout, text); err == nil {
			return parsed, true
		}
	}
	return time.Time{}, false
}

// candidate validates the names a rename could produce and reports whether the row
// is indexable. An unusable name is dropped here rather than at upload time: an
// over-long or empty model name is not one rejected row but a whole-source failure on
// both collector chains, so it must never reach a snapshot.
func (l *magpieLoader) candidate(row ledgerRow, at time.Time, date string) (MagpieCandidate, bool) {
	model, ok := ValidModelName(row.Model)
	if !ok {
		l.index.Counts[CounterNameInvalid]++
		return MagpieCandidate{}, false
	}
	served, servedOK := ValidModelName(row.Served)
	if !servedOK && strings.TrimSpace(row.Served) != "" {
		// The fallback name is unusable while the member id is not: keep the row and
		// lose only the fallback.
		l.index.Counts[CounterNameInvalid]++
		served = ""
	}
	requested := strings.TrimSpace(row.Req)
	candidate := MagpieCandidate{
		ResponseID:       row.ResponseID,
		Req:              requested,
		HasReq:           requested != "",
		Model:            model,
		Served:           served,
		Agent:            strings.TrimSpace(row.Agent),
		Status:           0,
		UsageDate:        date,
		TimestampMs:      at.UnixMilli(),
		InputTokens:      tokenValue(row.In),
		OutputTokens:     tokenValue(row.Out),
		CacheReadTokens:  tokenValue(row.CacheRead),
		CacheWriteTokens: tokenValue(row.CacheWrite),
	}
	if row.Status != nil {
		candidate.Status = *row.Status
	}
	if !candidate.HasReq {
		// A written-out branch, not a silent verdict: magpie recorded nothing about
		// what was asked in rows from before that field existed, so the caller
		// compares against the session's own model and counts the row req-missing
		// instead of treating it as an established no-op.
		//
		// Missing `req` is an input to that counter, not a gate on the row: the
		// candidate is still legitimate, it still enters the index, and it still
		// records its date's position. Only a row that cannot name a target (a failed
		// model name) or that a filter excludes is barred from both.
		l.index.Counts[CounterReqMissing]++
	}
	return candidate, true
}

func tokenValue(value *int64) int64 {
	if value == nil {
		return 0
	}
	return *value
}

// noteDamage keeps the first parse failure of the pass. Reporting every damaged line
// would be a list that grows with the corruption and says the same thing once.
func (l *magpieLoader) noteDamage(err error) {
	if l.firstDamage == nil {
		l.firstDamage = err
	}
}

// ledgerLine is one read attempt against a stream.
type ledgerLine struct {
	// raw is every byte taken from the stream, delimiter included.
	raw []byte
	// content is the line without its delimiter, or nil when the line was unusable.
	content []byte
	// consumed is how many bytes of raw to account for in the offset and the prefix
	// hash. It is zero for a trailing partial line: those bytes are magpie mid-write,
	// the next round must read them again, and a position that walked past them could
	// never come back for the finished row.
	consumed int
	// complete reports a line that ended with its delimiter.
	complete bool
	// oversized marks a line beyond maxLedgerLineBytes.
	oversized bool
}

// readLedgerLine reads one line, accumulating across bufio's buffer-full returns so
// a row larger than the read buffer still works, and bounds the accumulation so a
// pathological stream cannot make this pass allocate.
func readLedgerLine(reader *bufio.Reader) (ledgerLine, error) {
	var raw []byte
	for {
		if len(raw) >= maxLedgerLineBytes {
			return drainOversized(reader, raw)
		}
		chunk, err := reader.ReadSlice('\n')
		raw = append(raw, chunk...)
		if err != nil && err != io.EOF && err != bufio.ErrBufferFull {
			return ledgerLine{raw: raw, content: raw, consumed: len(raw)}, err
		}
		terminated := len(chunk) > 0 && chunk[len(chunk)-1] == '\n'
		if terminated {
			return ledgerLine{
				raw:      raw,
				content:  raw[:len(raw)-1],
				consumed: len(raw),
				complete: true,
			}, nil
		}
		if err == io.EOF {
			return ledgerLine{raw: raw, content: raw}, io.EOF
		}
	}
}

// drainOversized consumes the rest of a line that passed the bound. The bytes are
// still accounted for - skipping them would desynchronize every position recorded
// afterwards - but the line itself is never parsed.
func drainOversized(reader *bufio.Reader, already []byte) (ledgerLine, error) {
	raw := already
	for {
		chunk, err := reader.ReadSlice('\n')
		raw = append(raw, chunk...)
		if len(chunk) > 0 && chunk[len(chunk)-1] == '\n' {
			return ledgerLine{raw: raw, consumed: len(raw), oversized: true}, nil
		}
		if err == io.EOF {
			// An oversized line with no terminator is a partial tail: leave its bytes
			// for the next round.
			return ledgerLine{raw: raw, oversized: true}, io.EOF
		}
		if err != nil && err != bufio.ErrBufferFull {
			return ledgerLine{raw: raw, consumed: len(raw), oversized: true}, err
		}
	}
}
