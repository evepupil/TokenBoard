package routing

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionusage"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sqlite"
)

// CC Switch keeps its proxy ledger in a SQLite database that this collector does not
// own: a Tauri desktop app writes it, with WAL on and a 5-second busy timeout
// (database/mod.rs:207-216), and the file holds far more than usage - provider ids
// that name an account, an upstream error body, a cost string, whole configuration
// tables. So this file is a reader with three hard edges:
//
//   - it opens nothing that is not this user's own private file, and it decides that
//     before it opens anything (the collector may be running as root, in which case
//     the 0600 mode CC Switch creates would not stop it on its own);
//   - it names columns, never a star, and only from the 13-column whitelist below;
//   - it treats every failure as a diagnostic. Nothing here may make the claude-code
//     source fail: stage 1 is a bypass, so an unreadable ledger yields a presence and
//     a counter and the round carries on.
//
// What comes out is a join index keyed on the ledger's own request_id, rebuilt every
// round. It is never incremental: the table's rows are replaced and deleted, not just
// appended (proxy/usage/logger.rs:166-176, services/session_usage.rs:1526), so a
// created_at watermark would silently lose the rows written behind it.

const (
	// CCSwitchDatabaseName is the ledger filename CC Switch joins onto its config
	// directory (database/mod.rs:260-262).
	CCSwitchDatabaseName = "cc-switch.db"
	// CCSwitchTableName is the only table this reader names.
	CCSwitchTableName = "proxy_request_logs"
	// CCSwitchIdentifier is the app bundle id, which is what names the directory
	// Tauri stores app_paths.json in (src-tauri/tauri.conf.json:5).
	CCSwitchIdentifier = "com.ccswitch.desktop"
	// CCSwitchPathsFile holds the user's configuration-directory override.
	CCSwitchPathsFile = "app_paths.json"
	// ccSwitchOverrideKey is the app_paths.json member that redirects the config
	// directory (app_store.rs:9, effective at config.rs:331-334).
	ccSwitchOverrideKey = "app_config_dir_override"
	// ccSwitchDefaultDirName is the home-directory fallback
	// (config.rs:326-328: get_default_app_config_dir = home/.cc-switch).
	ccSwitchDefaultDirName = ".cc-switch"
	// ccSwitchRowLimit is the per-round budget. Over budget the newest rows are the
	// ones kept, since the point of the index is the calls a session is asking about.
	ccSwitchRowLimit = 50000
	// ccSwitchFreshSemantics is the input_token_semantics value that means "fresh
	// input", i.e. the four buckets do not overlap (services/sql_helpers.rs:30-32).
	// claude is not in the cache-inclusive list (sql_helpers.rs:23) so its proxy rows
	// are always this, but the value is asserted per row rather than assumed.
	ccSwitchFreshSemantics = 2
)

// CCSwitchRootDefault and CCSwitchRootOverride name which candidate directory the
// ledger came from. The design forbids printing a path (it carries the account name),
// so a probe result is one of these words; they are terminal-only, like magpie's root
// candidates, and never part of a persisted diagnostic.
const (
	CCSwitchRootDefault  = "default"
	CCSwitchRootOverride = "app-data-override"
)

// The column whitelist. Everything the ledger has beyond this (error_message, which
// carries an upstream body; total_cost_usd, a TEXT decimal string; pricing_model,
// which follows a user setting; config and providers, which hold credentials) is
// never named in a query. The projection is the narrower set below, because the other
// whitelisted columns are consumed by SQL predicates and have no reason to reach this
// process at all.
var ccSwitchWhitelist = map[string]bool{
	"request_id":            true,
	"app_type":              true,
	"provider_id":           true,
	"data_source":           true,
	"model":                 true,
	"request_model":         true,
	"input_tokens":          true,
	"output_tokens":         true,
	"cache_read_tokens":     true,
	"cache_creation_tokens": true,
	"input_token_semantics": true,
	"status_code":           true,
	"created_at":            true,
}

// ccSwitchProjection lists the columns read into Go, in query order. The semantics
// column is here because the fresh-input assertion is made per row rather than in SQL:
// a row that fails it has to be counted as semantics-mismatch, and a WHERE clause that
// drops it silently would report nothing.
var ccSwitchProjection = []string{"request_id", "model", "request_model", "input_token_semantics"}

// ccSwitchAllowedColumn reports whether a name is on the whitelist. It is the same
// predicate the query builder uses, so a test that walks a statement cannot drift from
// what the code will accept.
func ccSwitchAllowedColumn(name string) bool { return ccSwitchWhitelist[name] }

// CCSwitchIndex is the join index plus what the pass measured.
//
// ByRequestID maps a ledger request_id ("session:" + message id for the claude family)
// to the model column, which is the name the gateway actually served: alias rewriting
// happens after the row is logged (proxy/handlers.rs:1028-1040,
// proxy/response_processor.rs:352-384), so this is the pre-rewrite truth.
//
// Alias carries request_model, the name the client asked for, which is how a caller
// tells a mapped call from an unmapped one. When the column is absent, or empty, or
// not a usable name, it reads as the model: no evidence of a mapping.
type CCSwitchIndex struct {
	ByRequestID map[string]string
	Alias       map[string]string
	// Rows is the count of proxy rows the query kept - the terminal `proxy-rows`
	// field, which the spec defines as the claude rows the SQL kept after the
	// `data_source='proxy'` filter inside the window (spec L115). Rows the per-row
	// rules then skip are still counted here; this is not the size of the join index.
	// Zero with Presence ok is a normal state: an install with logging turned off, or
	// one with nothing in the window.
	Rows     int
	Presence Presence
	Counts   map[string]int
	// RootName is a candidate word, never a path.
	RootName string
}

// ccSwitchWindow is a resolved created_at range in Unix seconds. The column is seconds
// (proxy/usage/logger.rs:158), not milliseconds.
type ccSwitchWindow struct {
	from, to       int64
	hasFrom, hasTo bool
}

// ledgerBounds resolves the ledger window out of the round's options. Both ends are
// inclusive, and the upper one is min(Until, end of the collected day) so a
// `--until` that reaches past today cannot pull ledger rows the claude side will never
// join: the ledger window has to stay inside the date window (spec "账本窗口与每轮成本").
//
// The days themselves come from LoadOptions.windowBounds, the same calendar-day rule
// the magpie side filters by: the run zone's date strings, not the instants the caller
// handed. The claude side filters on date strings too, so a window that starts on
// 2026-12-20 includes the row a UTC+8 machine calls 02:00 that day; taking the lower
// bound straight from a UTC-midnight instant would drop exactly that row, and the
// ledger would miss joins the transcript still reports - a silently smaller rename
// set, not an error. Only the conversion of each day to the Unix seconds this table
// stores in created_at happens here.
func (o LoadOptions) ledgerBounds() ccSwitchWindow {
	var window ccSwitchWindow
	// windowBounds already clamps the upper end to the round's own day (spec L265), which is
	// the rule this loader used to apply here; it lives in one place now.
	sinceDate, untilDate := o.windowBounds()
	location := o.location()
	// windowBounds formats in o.location() with dateLayout, so each parse sees its
	// own zone and its own output; the err guard is there only so an unexpected
	// zero-value day cannot panic the round, and it leaves that end unbounded - a
	// wider read, never a silently dropped row.
	if sinceDate != "" {
		if day, err := time.ParseInLocation(dateLayout, sinceDate, location); err == nil {
			window.from, window.hasFrom = day.Unix(), true
		}
	}
	if untilDate != "" {
		if day, err := time.ParseInLocation(dateLayout, untilDate, location); err == nil {
			window.to, window.hasTo = day.AddDate(0, 0, 1).Unix()-1, true
		}
	}
	return window
}

// errLedgerOwner is the guard's refusal. Its text names the reason and nothing else:
// it never carries the path that Stat was asked about, and LedgerError maps it to the
// permission category.
var errLedgerOwner = errors.New("ledger permission guard refused: the file is not this user's private database")

// ledgerOwnership is what the same-user guard needs from a file, and whether this
// platform can answer the question at all.
type ledgerOwnership struct {
	// Expressible is false where POSIX ownership does not exist, which is the signal
	// to degrade to "the open itself decides" instead of asserting either way.
	Expressible bool
	// OwnedBySelf is the uid assertion the design requires.
	OwnedBySelf bool
	// PrivateMode reports that no group or other read/write bit is set.
	PrivateMode bool
}

// probeLedgerOwnership is a variable so a test can report a foreign owner: making one
// needs root, and the fixture must not depend on who runs the suite. The platform
// halves live in ledger_ccswitch_unix.go and ledger_ccswitch_windows.go.
var probeLedgerOwnership = platformLedgerOwnership

// CCSwitchAppDataDir returns the directory Tauri gives the CC Switch bundle id, which
// is where app_paths.json lives, or "" when the platform has no answer. Like
// MagpieRootCandidates it takes goos explicitly so the Windows shape is testable code
// rather than a comment about it.
func CCSwitchAppDataDir(goos, homeDir string, env func(string) string) string {
	value := func(key string) string {
		if env == nil {
			return ""
		}
		return strings.TrimSpace(env(key))
	}
	home := strings.TrimSpace(homeDir)
	switch goos {
	case "windows":
		// Tauri's appDataDir on Windows is %APPDATA%; a home directory is not a
		// substitute, so no APPDATA means no candidate.
		if appData := value("APPDATA"); appData != "" {
			return filepath.Join(appData, CCSwitchIdentifier)
		}
		return ""
	case "darwin":
		if home == "" {
			return ""
		}
		return filepath.Join(home, "Library", "Application Support", CCSwitchIdentifier)
	default:
		data := value("XDG_DATA_HOME")
		if data == "" && home != "" {
			data = filepath.Join(home, ".local", "share")
		}
		if data == "" {
			return ""
		}
		return filepath.Join(data, CCSwitchIdentifier)
	}
}

// ccSwitchLocation is the answer to "where is the ledger, and did we find it".
type ccSwitchLocation struct {
	Dir      string
	RootName string
	Presence Presence
	Err      error
}

// ccSwitchLocate probes the two directories the design allows: the override from
// app_paths.json, then ~/.cc-switch. A third guess is out of scope (spec: 探测不到就报
// 「未检测到」，不要猜第三个位置), which is why the Windows legacy fallback CC Switch
// itself keeps is not reproduced here.
//
// The distinction the three states exist for: "no ledger anywhere" is absent, and
// "CC Switch is configured and we cannot use what it points at" is unreadable. Only a
// missing override directory falls through, because that is what CC Switch does
// (app_store.rs:44-52).
func ccSwitchLocate(goos, homeDir string, env func(string) string) ccSwitchLocation {
	if override, err := ccSwitchOverrideDir(goos, homeDir, env); err != nil {
		return ccSwitchLocation{Presence: PresenceUnreadable, Err: err}
	} else if override != "" {
		candidate := filepath.Join(override, CCSwitchDatabaseName)
		switch present, err := ledgerFilePresent(candidate); {
		case err != nil:
			return ccSwitchLocation{Presence: PresenceUnreadable, Err: LedgerError("ledger probe", err)}
		case present:
			return ccSwitchLocation{Dir: override, RootName: CCSwitchRootOverride, Presence: PresenceOK}
		default:
			// The user redirected CC Switch at a directory that exists and holds no
			// ledger. Reporting absent would say "no gateway installed" about a
			// machine that has one, which is the confusion this state set prevents.
			return ccSwitchLocation{
				Presence: PresenceUnreadable,
				Err:      LedgerError("ledger probe", fmt.Errorf("no ledger in the configured directory: %w", fs.ErrNotExist)),
			}
		}
	}

	home := strings.TrimSpace(homeDir)
	if home == "" {
		return ccSwitchLocation{Presence: PresenceAbsent}
	}
	dir := filepath.Join(home, ccSwitchDefaultDirName)
	present, err := ledgerFilePresent(filepath.Join(dir, CCSwitchDatabaseName))
	switch {
	case err != nil:
		return ccSwitchLocation{Presence: PresenceUnreadable, Err: LedgerError("ledger probe", err)}
	case !present:
		return ccSwitchLocation{Presence: PresenceAbsent}
	default:
		return ccSwitchLocation{Dir: dir, RootName: CCSwitchRootDefault, Presence: PresenceOK}
	}
}

// ledgerFilePresent is a stat narrowed to three answers. A permission failure is an
// error rather than a miss: a directory this user cannot enter looks empty, and
// reporting that as "not installed" is the one reading the three states forbid.
func ledgerFilePresent(path string) (bool, error) {
	info, err := os.Stat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	return info.Mode().IsRegular(), nil
}

// ccSwitchOverrideDir reads app_config_dir_override, expanding a leading ~ the way
// CC Switch does (app_store.rs:110-120). It returns "" for "no override", which is
// what an absent app_paths.json means; a file that exists but cannot be read or parsed
// is an error, because on that machine CC Switch is installed and this reader does not
// know where it put the ledger.
func ccSwitchOverrideDir(goos, homeDir string, env func(string) string) (string, error) {
	appData := CCSwitchAppDataDir(goos, homeDir, env)
	if appData == "" {
		return "", nil
	}
	paths := filepath.Join(appData, CCSwitchPathsFile)
	info, err := os.Stat(paths)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil
		}
		return "", LedgerError("paths probe", err)
	}
	if !info.Mode().IsRegular() {
		return "", nil
	}
	// The file is bounded: it is a small settings document, and a reader that buffers
	// without a ceiling turns a damaged one into an allocation.
	raw, err := os.ReadFile(paths)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", nil
		}
		return "", LedgerError("paths read", err)
	}
	if len(raw) > maxPathsFileBytes {
		return "", LedgerError("paths read", fmt.Errorf("paths file too large: %w", fs.ErrInvalid))
	}
	var document map[string]any
	if err := json.Unmarshal(raw, &document); err != nil {
		return "", LedgerError("paths parse", err)
	}
	value, ok := document[ccSwitchOverrideKey].(string)
	if !ok {
		return "", nil
	}
	value = strings.TrimSpace(value)
	if value == "" {
		return "", nil
	}
	if strings.HasPrefix(value, "~/") || value == "~" {
		home := strings.TrimSpace(homeDir)
		if home == "" {
			return "", nil
		}
		if value == "~" {
			value = home
		} else {
			value = filepath.Join(home, strings.TrimPrefix(value, "~/"))
		}
	}
	if !filepath.IsAbs(value) {
		// CC Switch stores an absolute directory; a relative spelling is not something
		// this reader can resolve against a directory it does not know.
		return "", nil
	}
	switch info, err := os.Stat(value); {
	case err != nil:
		if errors.Is(err, fs.ErrNotExist) {
			// The app falls back to its default directory here, so this reader does too.
			return "", nil
		}
		return "", LedgerError("override probe", err)
	case !info.IsDir():
		return "", LedgerError("override probe", fmt.Errorf("configured path is not a directory: %w", fs.ErrInvalid))
	default:
		return value, nil
	}
}

// maxPathsFileBytes bounds app_paths.json. A settings document is a few hundred bytes;
// the ceiling is headroom, not a tuning knob.
const maxPathsFileBytes = 64 * 1024

// LoadCCSwitch reads the CC Switch proxy ledger and returns the join index.
//
// Like LoadMagpie, the error it returns is a diagnostic: an unreadable ledger yields
// both a presence and an error, and a stage-1 caller folds that into its report and
// finishes the round anyway. An absent ledger is not an error. Row-level problems
// (stale token semantics, a collision-suffixed id, a name that would break the wire
// schema) are counted and skipped, never raised.
func LoadCCSwitch(opts LoadOptions) (CCSwitchIndex, error) {
	index := CCSwitchIndex{
		ByRequestID: map[string]string{},
		Alias:       map[string]string{},
		Presence:    PresenceAbsent,
		Counts:      map[string]int{},
	}
	location := ccSwitchLocate(runtime.GOOS, opts.HomeDir, opts.Env)
	index.RootName = location.RootName
	switch location.Presence {
	case PresenceAbsent:
		index.Counts[CounterLedgerAbsent]++
		return index, nil
	case PresenceUnreadable:
		index.Presence = PresenceUnreadable
		index.Counts[CounterLedgerUnreadable]++
		return index, location.Err
	}
	dbPath := filepath.Join(location.Dir, CCSwitchDatabaseName)

	// The guard runs before anything opens the database. CC Switch writes it 0600
	// inside a 0700 directory, but that is the app's default and not a guarantee:
	// a mis-set home directory or a file synced from Windows still admits other
	// readers, and a collector running as root is not constrained by the mode at all.
	ownership, err := probeLedgerOwnership(dbPath)
	if err != nil {
		index.Presence = PresenceUnreadable
		index.Counts[CounterLedgerUnreadable]++
		return index, LedgerError("ledger guard", err)
	}
	if ownership.Expressible && (!ownership.OwnedBySelf || !ownership.PrivateMode) {
		index.Presence = PresenceUnreadable
		index.Counts[CounterLedgerOwnerMismatch]++
		// The state counter goes up too: a reader that only adds the reason would let
		// "unreadable" disappear from a report that says unreadable.
		index.Counts[CounterLedgerUnreadable]++
		return index, LedgerError("ledger guard", errLedgerOwner)
	}

	index.Presence = PresenceOK
	started := time.Now()

	have, err := ccSwitchReadColumns(dbPath, opts)
	if err != nil {
		degradeUnreadable(&index)
		return index, err
	}
	// The three optional filters each disappear on their own and say so. data_source and
	// request_model have defined fallbacks instead, which is why they are not counted
	// here: the spec reserves this counter for the conditions that stop being checked.
	for _, column := range ccSwitchFilterColumns {
		if !have[column] {
			index.Counts[CounterColumnsMissing]++
		}
	}

	if missing := ccSwitchRequiredMissing(have); len(missing) > 0 {
		// request_id and model were in the table at v1, so their absence is not a
		// narrower read but a ledger this reader cannot key.
		degradeUnreadable(&index)
		// Composed rather than reduced by LedgerError: every word here comes from a
		// constant, so the message names the column that is missing without carrying the
		// database path the seam would have quoted.
		return index, fmt.Errorf("routing: ledger schema: %w: proxy_request_logs lacks %s",
			errLedgerSchema, strings.Join(missing, " and "))
	}

	rows, err := sqlite.QueryJSONRows(dbPath,
		ccSwitchStatement(have, opts.ledgerBounds(), ccSwitchRowLimit), ccSwitchQueryOptions(opts))
	if err != nil {
		degradeUnreadable(&index)
		return index, LedgerError("ledger query", err)
	}
	if len(rows) > ccSwitchRowLimit {
		// The query asks for one more than the budget, so a full page is proof that
		// older rows exist and were dropped, with no second pass to count them.
		rows = rows[:ccSwitchRowLimit]
		index.Counts[CounterLedgerTruncated]++
	}
	index.Rows = len(rows)
	for _, row := range rows {
		ccSwitchConsider(&index, have, row)
	}
	if time.Since(started) > opts.budget() {
		// The row limit is what bounds this query; the budget check only reports that
		// the round was slow, so a spinning disk is visible instead of mysterious.
		index.Counts[CounterLedgerBudget]++
	}
	return index, nil
}

func degradeUnreadable(index *CCSwitchIndex) {
	index.Presence = PresenceUnreadable
	index.Counts[CounterLedgerUnreadable]++
	index.Rows = 0
	index.ByRequestID = map[string]string{}
	index.Alias = map[string]string{}
}

// ccSwitchFilterColumns are the columns whose absence drops a filter condition and
// raises columns-missing, per the spec's degradation list.
var ccSwitchFilterColumns = []string{"provider_id", "status_code", "input_token_semantics"}

// ccSwitchRequiredMissing lists the columns whose absence ends the pass. created_at is
// deliberately not among them: the spec names request_id and model, and a query that
// references the missing timestamp column fails through the error path instead of
// pretending a degradation it does not have.
func ccSwitchRequiredMissing(have map[string]bool) []string {
	var missing []string
	for _, column := range []string{"request_id", "model"} {
		if !have[column] {
			missing = append(missing, column)
		}
	}
	return missing
}

// ccSwitchConsider accounts for one ledger row: first whether its request id can be a
// join key at all, then whether its token buckets mean what this reader assumes, then
// whether its model name is safe to put in a snapshot.
//
// That order is the reason a row is counted only once: a row already unusable by its id
// shape does not also raise the semantics alarm, so every counter describes a row that
// could otherwise have renamed something.
func ccSwitchConsider(index *CCSwitchIndex, have map[string]bool, row map[string]any) {
	requestID := ccSwitchText(row["request_id"])
	switch kind := ccSwitchClassify(requestID); kind {
	case joinCollision:
		// Same id, different meaning, appended by the logger when a message id arrives
		// twice (proxy/usage/logger.rs:166-199). Nothing says which call a transcript
		// entry is, so the row is unusable rather than ambiguous.
		index.Counts[CounterCollisionSkipped]++
		return
	case joinScoped:
		// session:{app}:{provider}:{message_id} (proxy/usage/parser.rs:571-575). The
		// claude family shares the bare namespace, so a scoped row is another app's.
		index.Counts[CounterScopedSkipped]++
		return
	case joinUnnamespaced, joinEmpty:
		// A proxy error row or a message-less fallback, both random UUIDs
		// (proxy/handlers.rs:4140, parser.rs:114), and a key with no id behind the
		// prefix. These were never joinable, so they raise nothing.
		return
	}

	if have["input_token_semantics"] {
		if semantics, ok := ccSwitchInt(row["input_token_semantics"]); !ok || semantics != ccSwitchFreshSemantics {
			index.Counts[CounterSemanticsMismatch]++
			return
		}
		// else: no column to consult, so the documented assumption (claude proxy rows
		// are always fresh) stands, and columns-missing already says so.
	}

	model, valid := ValidModelName(ccSwitchText(row["model"]))
	if !valid {
		// An over-long or non-printable name is not one rejected row: the wire schema
		// rejects the snapshot and the whole claude-code source fails with it.
		index.Counts[CounterNameInvalid]++
		return
	}

	alias := model
	if have["request_model"] {
		if trimmed, ok := ValidModelName(ccSwitchText(row["request_model"])); ok && trimmed != "" {
			alias = trimmed
		}
	}

	if _, seen := index.ByRequestID[requestID]; seen {
		// request_id is the primary key, so this should be unreachable. If a database
		// ever does answer twice for one id, the newest row wins because the query is
		// ordered by created_at DESC: keeping the first sighting is the deterministic
		// reading of "the latest batch".
		return
	}
	index.ByRequestID[requestID] = model
	index.Alias[requestID] = alias
}

// The shapes a ledger request_id can have. Only the bare claude namespace is a join key
// ("session:" + message id, proxy/usage/parser.rs:52,57-62,105-114; claude and
// claude-desktop share it, pinned upstream by the tests at parser.rs:589-602).
const (
	joinUsable = iota
	joinUnnamespaced
	joinEmpty
	joinCollision
	joinScoped
)

// ccSwitchClassify sorts one key into those shapes. The message id is not returned: the
// caller already has it from the transcript, and the index is keyed on the ledger's own
// request_id so a lookup cannot be handed a differently spelled key by accident.
//
// The collision suffix is checked before the scoped rule because a scoped id can carry one
// too, and "this id repeats" is the reason the row is unusable.
func ccSwitchClassify(requestID string) int {
	if !strings.HasPrefix(requestID, "session:") {
		return joinUnnamespaced
	}
	messageID := strings.TrimPrefix(requestID, "session:")
	switch {
	case messageID == "":
		return joinEmpty
	case strings.Contains(messageID, ":collision:"):
		return joinCollision
	case strings.Contains(messageID, ":"):
		return joinScoped
	default:
		return joinUsable
	}
}

// ccSwitchStatement builds the ledger query from the columns this database actually has.
//
// The projection is fixed to the names this reader uses and every identifier comes
// from a literal table, so no value read from disk or from the user's environment ever
// becomes SQL text. The window bounds are Unix seconds formatted from an int64 for the
// same reason: the seam takes one statement string and has no parameter channel.
func ccSwitchStatement(have map[string]bool, window ccSwitchWindow, limit int) string {
	var projection []string
	for _, column := range ccSwitchProjection {
		if have[column] {
			projection = append(projection, strconv.Quote(column))
		}
	}

	conditions := []string{"app_type IN ('claude', 'claude-desktop')"}
	// A whitelist equality, never "not in this known list": the session scanners add a
	// new data_source value with every app CC Switch supports, and an exclusion list
	// would let each one in (spec L108).
	if have["data_source"] {
		conditions = append(conditions, "COALESCE(data_source, 'proxy') = 'proxy'")
	}
	if have["status_code"] {
		// 200-399 rather than CC Switch's own 200-299 rollup, to match the magpie side
		// and keep a 3xx handover row that finished the call.
		conditions = append(conditions, "status_code BETWEEN 200 AND 399")
	}
	// COALESCE per bucket: a NULL column in a row must not make the sum NULL, which
	// would drop a row that did meter something.
	conditions = append(conditions,
		"(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)) > 0",
		"model <> ''")
	// The second line of evidence against session-scanner rows, which share the same
	// request id space (services/session_usage.rs:1628). Its value is never projected:
	// the column only decides which rows the SQL keeps, so no count or output is ever
	// keyed on a provider id.
	if have["provider_id"] {
		conditions = append(conditions, "provider_id <> '_session'")
	}
	if window.hasFrom {
		conditions = append(conditions, "created_at >= "+strconv.FormatInt(window.from, 10))
	}
	if window.hasTo {
		conditions = append(conditions, "created_at <= "+strconv.FormatInt(window.to, 10))
	}

	return "SELECT " + strings.Join(projection, ", ") + " FROM " + CCSwitchTableName +
		" WHERE " + strings.Join(conditions, " AND ") +
		" ORDER BY created_at DESC LIMIT " + strconv.Itoa(limit+1)
}

// ccSwitchReadColumns asks the schema which columns exist before naming any. A read-only
// connection never runs CC Switch's migrations, so a v31-shaped query against a v4
// database is a normal thing to meet (the drift risk is the schema, not the WAL:
// spec L104-L107).
//
// A PRAGMA against a table that is not there answers with no rows and no error, so an
// empty result is reported as the old schema the reader cannot use.
func ccSwitchReadColumns(dbPath string, opts LoadOptions) (map[string]bool, error) {
	rows, err := sqlite.QueryJSONRows(dbPath, "PRAGMA table_info("+CCSwitchTableName+")", ccSwitchQueryOptions(opts))
	if err != nil {
		return nil, LedgerError("ledger schema", err)
	}
	have := map[string]bool{}
	for _, row := range rows {
		if name := ccSwitchText(row["name"]); name != "" {
			have[name] = true
		}
	}
	if len(have) == 0 {
		return nil, fmt.Errorf("routing: ledger schema: %w: the table is absent", errLedgerSchema)
	}
	return have, nil
}

// ccSwitchQueryOptions wires this reader into the repository's SQLite seam, which is the
// only place that opens a tool database: mode=ro for the embedded driver, -readonly for
// the executable, and TOKENBOARD_SQLITE_BIN honoured from the injected environment.
//
// A nil Env resolves to nothing rather than to the process environment, matching the
// LoadOptions contract, so a sealed test cannot end up reading whoever runs it.
func ccSwitchQueryOptions(opts LoadOptions) sqlite.QueryOptions {
	return sqlite.QueryOptions{Label: "CC Switch", LookupEnv: ccSwitchReaderLookup(opts.Env)}
}

func ccSwitchReaderLookup(env func(string) string) func(string) (string, bool) {
	if env == nil {
		return func(string) (string, bool) { return "", false }
	}
	return sqlite.LookupFromString(env)
}

// ccSwitchText and ccSwitchInt read one projected value. Both readers hand back plain
// Go values (the embedded one types its columns, the executable's JSON is decoded into
// any), and a NULL arrives as nil on either path, so a missing value reads as "not
// usable" instead of as zero.
func ccSwitchText(value any) string {
	text, ok := value.(string)
	if !ok {
		return ""
	}
	return text
}

func ccSwitchInt(value any) (int64, bool) {
	number, ok := sessionusage.ReadFiniteNumber(value)
	if !ok || number < 0 || number > math.MaxInt64 {
		return 0, false
	}
	return int64(math.Trunc(number)), true
}
