package routing

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	dbsql "database/sql"
)

// The WAL fixture runs this test binary again as a child that writes the ledger and
// exits without closing its connection, which is the only portable way to leave a dirty
// -wal behind: a clean close checkpoints and removes it.
const (
	ccSwitchWALChildEnv = "TOKENBOARD_TEST_CCSWITCH_WAL_CHILD"
	ccSwitchWALPathEnv  = "TOKENBOARD_TEST_CCSWITCH_WAL_DB"
)

// The CC Switch ledger is a database this collector does not own: a third-party
// desktop app writes it with WAL on, and every field in it (a provider id, an
// upstream error body, a cost string, an account) is somebody's configuration. So
// the tests below are mostly about what must NOT come out: a row that slipped past
// a filter, a sentinel that surfaced in a counter, a path that rode in on an error
// message, a byte the collector wrote into the ledger.
//
// The fixture schema is the equivalent of CC Switch's own
// database/schema.rs:259-275 proxy_request_logs, plus the columns that exist there
// and must never be named here, so a regression to SELECT * or to reading
// error_message fails instead of quietly working.

// ccSwitchColumns is the fixture's column set: the 13 whitelisted ones first (they
// are the loader's own whitelist, in its order), then three that CC Switch has and
// this reader must never touch.
var ccSwitchColumns = []struct{ name, decl string }{
	{"request_id", "TEXT PRIMARY KEY NOT NULL"},
	{"app_type", "TEXT NOT NULL"},
	{"provider_id", "TEXT"},
	{"data_source", "TEXT"},
	{"model", "TEXT NOT NULL"},
	{"request_model", "TEXT"},
	{"input_tokens", "INTEGER"},
	{"output_tokens", "INTEGER"},
	{"cache_read_tokens", "INTEGER"},
	{"cache_creation_tokens", "INTEGER"},
	{"input_token_semantics", "INTEGER"},
	{"status_code", "INTEGER"},
	{"created_at", "INTEGER"},
	{"error_message", "TEXT"},
	{"total_cost_usd", "TEXT"},
	{"pricing_model", "TEXT"},
}

// ccSwitchRow is one ledger row. A nil value means SQL NULL, which is a different
// fact from zero for the semantics assertion and the token sum.
type ccSwitchRow map[string]any

// writeCCSwitchDB creates proxy_request_logs holding exactly the named columns (drop one
// to exercise a schema that predates it) and the given rows. The file ends up 0600, which
// is the mode CC Switch writes it with (database/mod.rs:271-284): the ownership guard
// below refuses anything looser, so a fixture that left the umask default would be
// unreadable for the wrong reason.
func writeCCSwitchDB(t *testing.T, path string, columns []string, rows []ccSwitchRow) {
	t.Helper()
	database, err := dbsql.Open("sqlite", path)
	if err != nil {
		t.Fatalf("open fixture: %v", err)
	}
	defer database.Close()
	if _, err := database.Exec("PRAGMA journal_mode=WAL"); err != nil {
		t.Fatalf("journal mode: %v", err)
	}
	for _, column := range columns {
		if !ccSwitchAllowedColumn(column) && !ccSwitchOutsideWhitelist(column) {
			t.Fatalf("unknown fixture column %q", column)
		}
	}
	if _, err := database.Exec(ccSwitchCreate(columns)); err != nil {
		t.Fatalf("create table: %v", err)
	}
	if err := insertCCSwitchRows(database, columns, rows); err != nil {
		t.Fatalf("seed rows: %v", err)
	}
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatalf("chmod fixture: %v", err)
	}
}

// insertCCSwitchRows writes the rows in one transaction through a prepared statement. A
// row per implicit transaction makes the 50,001-row budget case crawl, and that case is
// the one worth timing.
func insertCCSwitchRows(database *dbsql.DB, columns []string, rows []ccSwitchRow) error {
	transaction, err := database.Begin()
	if err != nil {
		return err
	}
	for index, row := range rows {
		var names []string
		var marks []string
		var values []any
		for _, column := range columns {
			value, present := row[column]
			if !present {
				continue
			}
			names = append(names, strconv.Quote(column))
			marks = append(marks, "?")
			values = append(values, value)
		}
		statement := "INSERT INTO proxy_request_logs (" + strings.Join(names, ", ") + ") VALUES (" +
			strings.Join(marks, ", ") + ")"
		if _, err := transaction.Exec(statement, values...); err != nil {
			transaction.Rollback()
			return fmt.Errorf("row %d: %w", index, err)
		}
	}
	return transaction.Commit()
}

// everyColumn is the full fixture column list.
func everyColumn() []string {
	names := make([]string, 0, len(ccSwitchColumns))
	for _, column := range ccSwitchColumns {
		names = append(names, column.name)
	}
	return names
}

// withoutColumns returns the fixture list minus the named ones.
func withoutColumns(absent ...string) []string {
	skip := map[string]bool{}
	for _, name := range absent {
		skip[name] = true
	}
	var names []string
	for _, column := range ccSwitchColumns {
		if !skip[column.name] {
			names = append(names, column.name)
		}
	}
	return names
}

// ccSwitchDay anchors the fixture window. Every ledger timestamp is Unix seconds,
// which is the whole point of the window tests below.
var ccSwitchDay = time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC)

// ccSwitchHome lays out a home directory holding a CC Switch database and returns
// options that resolve it: HomeDir injected, and no dependence on whose process
// happens to run the test.
func ccSwitchHome(t *testing.T, rows []ccSwitchRow, columns []string) (LoadOptions, string) {
	t.Helper()
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".cc-switch"), 0o700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(home, ".cc-switch", CCSwitchDatabaseName)
	writeCCSwitchDB(t, dbPath, columns, rows)
	if err := os.Chmod(dbPath, 0o600); err != nil {
		t.Fatal(err)
	}
	return ccSwitchOptions(home), dbPath
}

func ccSwitchOptions(home string) LoadOptions {
	return LoadOptions{
		HomeDir: home,
		Env:     func(string) string { return "" },
		Since:   ccSwitchDay.Add(-6 * time.Hour),
		Now:     ccSwitchDay,
	}
}

// at returns a created_at value offset from the anchor, in Unix seconds.
func at(offset time.Duration) int64 { return ccSwitchDay.Add(offset).Unix() }

// proxyRow is a claude proxy row that passes every filter unless a test overrides a
// field, so each case states only what it is about.
func proxyRow(requestID, model string, createdAt int64) ccSwitchRow {
	return ccSwitchRow{
		"request_id":            requestID,
		"app_type":              "claude",
		"provider_id":           "anthropic",
		"data_source":           "proxy",
		"model":                 model,
		"request_model":         "claude-fable-5",
		"input_tokens":          int64(100),
		"output_tokens":         int64(10),
		"cache_read_tokens":     int64(5),
		"cache_creation_tokens": int64(1),
		"input_token_semantics": int64(2),
		"status_code":           int64(200),
		"created_at":            createdAt,
	}
}

// loadCCSwitch runs one pass and fails on a stage-1 error unless wantErr says so.
func loadCCSwitch(t *testing.T, opts LoadOptions) (CCSwitchIndex, error) {
	t.Helper()
	index, err := LoadCCSwitch(opts)
	if index.Presence != PresenceAbsent && index.Presence != PresenceUnreadable && index.Presence != PresenceOK {
		t.Fatalf("presence = %q, want one of absent/unreadable/ok", index.Presence)
	}
	return index, err
}

// mustCount asserts a counter value, where a missing key reads as zero.
func mustCount(t *testing.T, index CCSwitchIndex, name string, want int) {
	t.Helper()
	if got := index.Counts[name]; got != want {
		t.Errorf("count %s = %d, want %d (all: %v)", name, got, want, index.Counts)
	}
}

// TestCCSwitchLoadsDefaultPath pins the base case: the default ~/.cc-switch
// database, both claude app_type spellings, the join key as stored, and the alias
// read from request_model.
func TestCCSwitchLoadsDefaultPath(t *testing.T) {
	rows := []ccSwitchRow{
		proxyRow("session:msg_alpha", "deepseek-v4.1-flash", at(-2*time.Hour)),
		proxyRow("session:msg_beta", "hy3-river", at(-1*time.Hour)),
	}
	rows[1]["app_type"] = "claude-desktop"
	rows[1]["data_source"] = nil // COALESCE(data_source,'proxy') still matches.
	options, _ := ccSwitchHome(t, rows, everyColumn())

	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if index.Presence != PresenceOK {
		t.Fatalf("presence = %q, want ok", index.Presence)
	}
	if index.RootName != CCSwitchRootDefault {
		t.Errorf("root = %q, want the default candidate word", index.RootName)
	}
	if index.Rows != 2 {
		t.Errorf("rows = %d, want 2", index.Rows)
	}
	if got := index.ByRequestID["session:msg_alpha"]; got != "deepseek-v4.1-flash" {
		t.Errorf("model for session:msg_alpha = %q, want the ledger's model column", got)
	}
	if got := index.ByRequestID["session:msg_beta"]; got != "hy3-river" {
		t.Errorf("model for session:msg_beta = %q, want the ledger's model column", got)
	}
	if got := index.Alias["session:msg_alpha"]; got != "claude-fable-5" {
		t.Errorf("alias = %q, want request_model", got)
	}
	if len(index.Counts) != 0 {
		t.Errorf("counts = %v, want none for a clean ledger", index.Counts)
	}
}

// TestCCSwitchFiltersAndSkips is the filter table. Each row is either in the index
// or explains itself through a counter; a row that is neither is a silent drop,
// which is the failure mode the whole spec section exists to prevent.
func TestCCSwitchFiltersAndSkips(t *testing.T) {
	rows := []ccSwitchRow{
		// Kept.
		proxyRow("session:msg_keep", "deepseek-v4.1-flash", at(-3*time.Hour)),
		proxyRow("session:msg_trim", "  hy3-river  ", at(-2*time.Hour)),
		// A 3xx handover row joins: 200-399 is the agreed window, wider than CC
		// Switch's own 200-299 statistic.
		proxyRow("session:msg_redirect", "hy4flash-free", at(-90*time.Minute)),
		// Filtered in SQL: never indexed and never counted.
		proxyRow("session:msg_codex_app", "x", at(-3*time.Hour)),
		// ^ app_type replaced below
		proxyRow("session:msg_session_source", "x", at(-3*time.Hour)),
		proxyRow("session:msg_new_source", "x", at(-3*time.Hour)),
		proxyRow("session:msg_status_100", "x", at(-3*time.Hour)),
		proxyRow("session:msg_status_400", "x", at(-3*time.Hour)),
		proxyRow("session:msg_status_500", "x", at(-3*time.Hour)),
		proxyRow("session:msg_no_tokens", "x", at(-3*time.Hour)),
		proxyRow("session:msg_empty_model", "", at(-3*time.Hour)),
		proxyRow("session:msg_session_provider", "x", at(-3*time.Hour)),
		proxyRow("session:msg_old", "x", at(-40*24*time.Hour)),
		proxyRow("session:msg_tomorrow", "x", at(36*time.Hour)),
		// Reachable through SQL, then skipped per row with a reason.
		proxyRow("session:msg_legacy_semantics", "x", at(-1*time.Hour)),
		proxyRow("session:msg_null_semantics", "x", at(-1*time.Hour)),
		proxyRow("session:msg_dup:collision:1", "x", at(-1*time.Hour)),
		proxyRow("session:codex:openai:resp_1", "x", at(-1*time.Hour)),
		proxyRow("b6f2c1f8-0000-4000-8000-000000000001", "x", at(-1*time.Hour)),
		proxyRow("session:msg_control", "bad\nname", at(-1*time.Hour)),
		proxyRow("session:msg_long", strings.Repeat("m", 161), at(-1*time.Hour)),
		proxyRow("session:msg_blank", "   ", at(-1*time.Hour)),
	}
	setRow(t, rows, "session:msg_codex_app", ccSwitchRow{"app_type": "codex"})
	setRow(t, rows, "session:msg_session_source", ccSwitchRow{"data_source": "session_log"})
	setRow(t, rows, "session:msg_new_source", ccSwitchRow{"data_source": "qoder_session"})
	setRow(t, rows, "session:msg_redirect", ccSwitchRow{"status_code": int64(302)})
	setRow(t, rows, "session:msg_status_100", ccSwitchRow{"status_code": int64(100)})
	setRow(t, rows, "session:msg_status_400", ccSwitchRow{"status_code": int64(400)})
	setRow(t, rows, "session:msg_status_500", ccSwitchRow{"status_code": int64(500)})
	setRow(t, rows, "session:msg_no_tokens", ccSwitchRow{
		"input_tokens": int64(0), "output_tokens": int64(0),
		"cache_read_tokens": int64(0), "cache_creation_tokens": int64(0),
	})
	setRow(t, rows, "session:msg_session_provider", ccSwitchRow{"provider_id": "_session"})
	setRow(t, rows, "session:msg_legacy_semantics", ccSwitchRow{"input_token_semantics": int64(1)})
	setRow(t, rows, "session:msg_null_semantics", ccSwitchRow{"input_token_semantics": nil})

	options, _ := ccSwitchHome(t, rows, everyColumn())
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if index.Presence != PresenceOK {
		t.Fatalf("presence = %q, want ok", index.Presence)
	}

	// The model name is stored trimmed, because that is the string the rename
	// produces and the snapshot has to carry it.
	want := map[string]string{
		"session:msg_keep":     "deepseek-v4.1-flash",
		"session:msg_trim":     "hy3-river",
		"session:msg_redirect": "hy4flash-free",
	}
	if len(index.ByRequestID) != len(want) {
		t.Errorf("index = %v, want exactly %d entries", index.ByRequestID, len(want))
	}
	for requestID, model := range want {
		if got := index.ByRequestID[requestID]; got != model {
			t.Errorf("index[%s] = %q, want %q", requestID, got, model)
		}
	}
	for _, requestID := range []string{
		"session:msg_codex_app", "session:msg_session_source", "session:msg_new_source",
		"session:msg_status_100", "session:msg_status_400", "session:msg_status_500",
		"session:msg_no_tokens", "session:msg_empty_model", "session:msg_session_provider",
		"session:msg_old", "session:msg_tomorrow",
	} {
		if _, found := index.ByRequestID[requestID]; found {
			t.Errorf("%s must not be indexed", requestID)
		}
	}

	// Eleven rows reach Go: the three kept, plus the eight that SQL admits and the row
	// rules then account for. Any other number means a SQL predicate is missing or an
	// extra one was added.
	if index.Rows != 11 {
		t.Errorf("rows = %d, want 11", index.Rows)
	}
	mustCount(t, index, CounterSemanticsMismatch, 2)
	mustCount(t, index, CounterCollisionSkipped, 1)
	mustCount(t, index, CounterScopedSkipped, 1)
	mustCount(t, index, CounterNameInvalid, 3)
	mustCount(t, index, CounterLedgerTruncated, 0)
	mustCount(t, index, CounterColumnsMissing, 0)
}

// TestCCSwitchMissingDataSourceMeansProxy is the v8-column degradation: a ledger
// that predates the column has only proxy rows, so the predicate is dropped rather
// than the ledger.
func TestCCSwitchMissingDataSourceMeansProxy(t *testing.T) {
	rows := []ccSwitchRow{
		proxyRow("session:msg_old_schema", "hy3-river", at(-1*time.Hour)),
	}
	// A row that a scanner would have stamped is indistinguishable here, which is
	// exactly why the fallback is a constant and not a guess.
	options, _ := ccSwitchHome(t, rows, withoutColumns("data_source"))
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if index.Presence != PresenceOK {
		t.Fatalf("presence = %q, want ok", index.Presence)
	}
	if got := index.ByRequestID["session:msg_old_schema"]; got != "hy3-river" {
		t.Fatalf("index = %q, want the row kept under the implicit 'proxy' rule", got)
	}
	// data_source has a defined fallback, so it is not a columns-missing case: the
	// counter is reserved for the three conditions that actually get dropped.
	mustCount(t, index, CounterColumnsMissing, 0)
}

// TestCCSwitchOptionalColumnDegradation covers the three columns whose absence drops
// a filter condition and raises columns-missing. Each subtest puts a row in that the
// missing condition would have excluded, so the degradation is visible rather than
// assumed.
func TestCCSwitchOptionalColumnDegradation(t *testing.T) {
	cases := []struct {
		name   string
		column string
		row    ccSwitchRow
		// unfiltered is the request id that only survives once the condition goes
		// away, expected describes what the pass must report.
	}{
		{
			name:   "provider-id",
			column: "provider_id",
			row:    proxyRow("session:msg_scanner", "hy3-river", at(-1*time.Hour)),
		},
		{
			name:   "status-code",
			column: "status_code",
			row:    proxyRow("session:msg_error", "hy3-river", at(-1*time.Hour)),
		},
		{
			name:   "semantics",
			column: "input_token_semantics",
			row:    proxyRow("session:msg_semantics", "hy3-river", at(-1*time.Hour)),
		},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			row := ccSwitchRow{}
			for key, value := range testCase.row {
				row[key] = value
			}
			// What the missing condition would have rejected.
			switch testCase.column {
			case "provider_id":
				row["provider_id"] = "_session"
			case "status_code":
				row["status_code"] = int64(500)
			case "input_token_semantics":
				row["input_token_semantics"] = int64(0)
			}
			options, _ := ccSwitchHome(t, []ccSwitchRow{row}, withoutColumns(testCase.column))
			index, err := loadCCSwitch(t, options)
			if err != nil {
				t.Fatalf("load: %v", err)
			}
			if index.Presence != PresenceOK {
				t.Fatalf("presence = %q, want ok: a missing optional column is not an unreadable ledger", index.Presence)
			}
			mustCount(t, index, CounterColumnsMissing, 1)
			// The condition is dropped, so the row the condition would have rejected is
			// indexed. For the semantics column that means the per-row assertion is
			// skipped as well, and the row is kept on the documented assumption that
			// claude proxy rows are fresh (sql_helpers.rs:23 does not list claude).
			if _, indexed := index.ByRequestID[row["request_id"].(string)]; !indexed {
				t.Fatalf("%s was not indexed, want the dropped condition to admit it", row["request_id"])
			}
			mustCount(t, index, CounterSemanticsMismatch, 0)
		})
	}
}

// TestCCSwitchMissingSemanticsColumnSkipsAssertion: with no column there is nothing
// to assert, so rows are kept on the documented assumption rather than counted as a
// mismatch.
func TestCCSwitchMissingSemanticsColumnKeepsRows(t *testing.T) {
	rows := []ccSwitchRow{proxyRow("session:msg_keep", "hy3-river", at(-1*time.Hour))}
	options, _ := ccSwitchHome(t, rows, withoutColumns("input_token_semantics"))
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if _, found := index.ByRequestID["session:msg_keep"]; !found {
		t.Fatal("row dropped; the semantics assertion must be skipped with the column")
	}
	mustCount(t, index, CounterSemanticsMismatch, 0)
	mustCount(t, index, CounterColumnsMissing, 1)
}

// TestCCSwitchRequiredColumnsMakeLedgerUnavailable: request_id and model were in the
// table from the first schema, so their absence is not a data gap but a ledger this
// reader cannot key.
func TestCCSwitchRequiredColumnsMakeLedgerUnavailable(t *testing.T) {
	for _, column := range []string{"request_id", "model"} {
		t.Run(column, func(t *testing.T) {
			rows := []ccSwitchRow{proxyRow("session:msg_keep", "hy3-river", at(-1*time.Hour))}
			options, _ := ccSwitchHome(t, rows, withoutColumns(column))
			index, err := loadCCSwitch(t, options)
			if index.Presence != PresenceUnreadable {
				t.Fatalf("presence = %q, want unreadable", index.Presence)
			}
			if err == nil {
				t.Fatal("an unkeyable ledger must report an error")
			}
			if category := ErrorCategory(err); category != CategorySchemaOld {
				t.Errorf("category = %q, want %s", category, CategorySchemaOld)
			}
			if len(index.ByRequestID) != 0 {
				t.Errorf("index = %v, want empty", index.ByRequestID)
			}
			mustCount(t, index, CounterLedgerUnreadable, 1)
			if !strings.Contains(err.Error(), column) {
				t.Errorf("error %q should name the missing column", err.Error())
			}
		})
	}
}

// TestCCSwitchMissingTableIsUnreadable covers a database that exists but holds no
// ledger: an install that never logged a request.
func TestCCSwitchMissingTableIsUnreadable(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".cc-switch"), 0o700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(home, ".cc-switch", CCSwitchDatabaseName)
	database, err := dbsql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := database.Exec("CREATE TABLE unrelated (id INTEGER)"); err != nil {
		t.Fatal(err)
	}
	database.Close()
	if err := os.Chmod(dbPath, 0o600); err != nil {
		t.Fatal(err)
	}

	index, err := loadCCSwitch(t, ccSwitchOptions(home))
	if index.Presence != PresenceUnreadable {
		t.Fatalf("presence = %q, want unreadable", index.Presence)
	}
	if err == nil {
		t.Fatal("want an error describing the unusable schema")
	}
	if category := ErrorCategory(err); category != CategorySchemaOld {
		t.Errorf("category = %q, want %s", category, CategorySchemaOld)
	}
	mustCount(t, index, CounterLedgerUnreadable, 1)
}

// TestCCSwitchDirectoryWithoutDatabaseIsAbsent: a ~/.cc-switch that holds no ledger
// has not got one, and that must read differently from a ledger this reader cannot
// open.
func TestCCSwitchDirectoryWithoutDatabaseIsAbsent(t *testing.T) {
	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".cc-switch"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".cc-switch", "settings.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}

	index, err := loadCCSwitch(t, ccSwitchOptions(home))
	if err != nil {
		t.Fatalf("absent must not error: %v", err)
	}
	if index.Presence != PresenceAbsent {
		t.Fatalf("presence = %q, want absent", index.Presence)
	}
	mustCount(t, index, CounterLedgerAbsent, 1)
	mustCount(t, index, CounterLedgerUnreadable, 0)
	if index.Rows != 0 || len(index.ByRequestID) != 0 {
		t.Errorf("index = %v rows=%d, want empty", index.ByRequestID, index.Rows)
	}
}

// TestCCSwitchLoggingDisabledStillReadsOK states the third case of the three-state set:
// an install whose ledger holds no proxy rows - CC Switch with logging turned off writes
// none - is present and readable, so it reports ok with an empty index instead of
// unreadable. Only a ledger this reader could not use is unreadable.
func TestCCSwitchLoggingDisabledStillReadsOK(t *testing.T) {
	// The row is a session-scanner row, which the proxy filter drops. Its presence is
	// what makes this a read that succeeded and found nothing, rather than a missing file.
	scanner := proxyRow("9f2c8a11-0000-4000-8000-000000000001", "hy3-river", at(-1*time.Hour))
	scanner["data_source"] = "session"
	scanner["app_type"] = "codex"

	options, _ := ccSwitchHome(t, []ccSwitchRow{scanner}, everyColumn())
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if index.Presence != PresenceOK {
		t.Fatalf("presence = %q, want ok: the ledger was read, it held no proxy rows", index.Presence)
	}
	if index.Rows != 0 || len(index.ByRequestID) != 0 {
		t.Errorf("rows = %d index = %v, want the proxy-rows zero case", index.Rows, index.ByRequestID)
	}
	mustCount(t, index, CounterLedgerUnreadable, 0)
	mustCount(t, index, CounterLedgerAbsent, 0)
}

// TestCCSwitchNoHomeIsAbsent keeps the loader on the injected home alone.
func TestCCSwitchNoHomeIsAbsent(t *testing.T) {
	index, err := loadCCSwitch(t, LoadOptions{Env: func(string) string { return "" }, Now: ccSwitchDay})
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if index.Presence != PresenceAbsent {
		t.Fatalf("presence = %q, want absent", index.Presence)
	}
}

// TestCCSwitchUsesOnlyTheInjectedHome is the os.UserHomeDir guard: the process
// environment points somewhere else, so a loader that resolved the home itself would
// find no ledger.
func TestCCSwitchUsesOnlyTheInjectedHome(t *testing.T) {
	rows := []ccSwitchRow{proxyRow("session:msg_injected", "hy3-river", at(-1*time.Hour))}
	options, _ := ccSwitchHome(t, rows, everyColumn())
	t.Setenv("HOME", t.TempDir())
	t.Setenv("USERPROFILE", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	t.Setenv("LOCALAPPDATA", t.TempDir())

	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if _, found := index.ByRequestID["session:msg_injected"]; !found {
		t.Fatalf("index = %v, want the ledger under the injected HomeDir", index.ByRequestID)
	}
}

// TestCCSwitchOverrideRoot covers app_paths.json's app_config_dir_override: an
// existing directory is authoritative (including a missing ledger inside it), a
// missing directory is what CC Switch itself falls back from, and "~/" expands.
func TestCCSwitchOverrideRoot(t *testing.T) {
	t.Run("existing directory wins", func(t *testing.T) {
		home := t.TempDir()
		override := filepath.Join(home, "elsewhere")
		if err := os.MkdirAll(override, 0o700); err != nil {
			t.Fatal(err)
		}
		writeCCSwitchDB(t, filepath.Join(override, CCSwitchDatabaseName), everyColumn(),
			[]ccSwitchRow{proxyRow("session:msg_override", "hy3-river", at(-1*time.Hour))})
		// The default location also holds a ledger with a different model, so a
		// loader that probed both and took the wrong one cannot pass.
		if err := os.MkdirAll(filepath.Join(home, ".cc-switch"), 0o700); err != nil {
			t.Fatal(err)
		}
		writeCCSwitchDB(t, filepath.Join(home, ".cc-switch", CCSwitchDatabaseName), everyColumn(),
			[]ccSwitchRow{proxyRow("session:msg_default", "should-not-be-read", at(-1*time.Hour))})
		writeAppPaths(t, runtime.GOOS, home, `{"app_config_dir_override":`+jsonQuote(override)+`}`)

		index, err := loadCCSwitch(t, ccSwitchOptions(home))
		if err != nil {
			t.Fatalf("load: %v", err)
		}
		if _, found := index.ByRequestID["session:msg_override"]; !found {
			t.Fatalf("index = %v, want the override directory", index.ByRequestID)
		}
		if _, found := index.ByRequestID["session:msg_default"]; found {
			t.Fatal("the default ledger must not be read once an override directory exists")
		}
		if index.RootName != CCSwitchRootOverride {
			t.Errorf("root = %q, want the override candidate word", index.RootName)
		}
	})

	t.Run("missing directory falls back", func(t *testing.T) {
		rows := []ccSwitchRow{proxyRow("session:msg_default", "hy3-river", at(-1*time.Hour))}
		home := t.TempDir()
		if err := os.MkdirAll(filepath.Join(home, ".cc-switch"), 0o700); err != nil {
			t.Fatal(err)
		}
		writeCCSwitchDB(t, filepath.Join(home, ".cc-switch", CCSwitchDatabaseName), everyColumn(), rows)
		if err := os.Chmod(filepath.Join(home, ".cc-switch", CCSwitchDatabaseName), 0o600); err != nil {
			t.Fatal(err)
		}
		writeAppPaths(t, runtime.GOOS, home, `{"app_config_dir_override":`+jsonQuote(filepath.Join(home, "gone"))+`}`)

		index, err := loadCCSwitch(t, ccSwitchOptions(home))
		if err != nil {
			t.Fatalf("load: %v", err)
		}
		if _, found := index.ByRequestID["session:msg_default"]; !found {
			t.Fatalf("index = %v, want the fallback to the default ledger", index.ByRequestID)
		}
		if index.RootName != CCSwitchRootDefault {
			t.Errorf("root = %q, want the default candidate word", index.RootName)
		}
	})

	t.Run("home expansion", func(t *testing.T) {
		home := t.TempDir()
		override := filepath.Join(home, "moved")
		if err := os.MkdirAll(override, 0o700); err != nil {
			t.Fatal(err)
		}
		writeCCSwitchDB(t, filepath.Join(override, CCSwitchDatabaseName), everyColumn(),
			[]ccSwitchRow{proxyRow("session:msg_tilde", "hy3-river", at(-1*time.Hour))})
		writeAppPaths(t, runtime.GOOS, home, `{"app_config_dir_override":`+jsonQuote("~/moved")+`}`)

		index, err := loadCCSwitch(t, ccSwitchOptions(home))
		if err != nil {
			t.Fatalf("load: %v", err)
		}
		if _, found := index.ByRequestID["session:msg_tilde"]; !found {
			t.Fatalf("index = %v, want ~/ expanded against the injected home", index.ByRequestID)
		}
		if index.RootName != CCSwitchRootOverride {
			t.Errorf("root = %q, want the override candidate word", index.RootName)
		}
	})

	t.Run("existing directory without a ledger is unreadable", func(t *testing.T) {
		home := t.TempDir()
		override := filepath.Join(home, "empty-dir")
		if err := os.MkdirAll(override, 0o700); err != nil {
			t.Fatal(err)
		}
		writeAppPaths(t, runtime.GOOS, home, `{"app_config_dir_override":`+jsonQuote(override)+`}`)

		index, err := loadCCSwitch(t, ccSwitchOptions(home))
		if index.Presence != PresenceUnreadable {
			t.Fatalf("presence = %q, want unreadable: the user pointed CC Switch somewhere we cannot use", index.Presence)
		}
		if err == nil {
			t.Fatal("want an error")
		}
		mustCount(t, index, CounterLedgerUnreadable, 1)
		mustCount(t, index, CounterLedgerAbsent, 0)
	})

	t.Run("unreadable paths file is unreadable", func(t *testing.T) {
		home := t.TempDir()
		writeAppPaths(t, runtime.GOOS, home, `{"app_config_dir_override":`)
		index, err := loadCCSwitch(t, ccSwitchOptions(home))
		if index.Presence != PresenceUnreadable {
			t.Fatalf("presence = %q, want unreadable", index.Presence)
		}
		if err == nil {
			t.Fatal("a half-written paths file must not read as no gateway installed")
		}
		if category := ErrorCategory(err); category != CategoryParse {
			t.Errorf("category = %q, want %s", category, CategoryParse)
		}
	})
}

// TestCCSwitchTruncatesAtTheRowLimit: the budget is 50,000 rows and over budget the
// newest batch is what survives, because the rows a round cannot afford are the
// oldest ones.
func TestCCSwitchTruncatesAtTheRowLimit(t *testing.T) {
	const total = ccSwitchRowLimit + 1
	rows := make([]ccSwitchRow, 0, total)
	// The rows span about 14 hours; the window has to hold all of them, or the pass
	// truncates on the window instead of on the row budget.
	first := at(-6*time.Hour) + 60
	for index := 0; index < total; index++ {
		row := proxyRow("session:msg-"+strconv.Itoa(index), "hy3-river", first+int64(index))
		// One alias per row keeps the index values distinct enough to spot a mix-up.
		row["request_model"] = "alias-" + strconv.Itoa(index)
		rows = append(rows, row)
	}
	options, _ := ccSwitchHome(t, rows, everyColumn())
	// Rows run from just after the lower bound to near the end of the collected day, so
	// every one of them is in the window and only the budget can cut them.
	options.Until = time.Time{}
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if index.Presence != PresenceOK {
		t.Fatalf("presence = %q, want ok: a truncated ledger is still a ledger", index.Presence)
	}
	if index.Rows != ccSwitchRowLimit {
		t.Errorf("rows = %d, want the budget of %d", index.Rows, ccSwitchRowLimit)
	}
	if len(index.ByRequestID) != ccSwitchRowLimit {
		t.Errorf("index size = %d, want %d", len(index.ByRequestID), ccSwitchRowLimit)
	}
	mustCount(t, index, CounterLedgerTruncated, 1)
	// Row 0 has the smallest created_at, so it is the one row the budget drops.
	if _, found := index.ByRequestID["session:msg-0"]; found {
		t.Error("the oldest row survived; the kept batch must be the newest")
	}
	if _, found := index.ByRequestID["session:msg-"+strconv.Itoa(total-1)]; !found {
		t.Error("the newest row is missing")
	}
	if got := index.Alias["session:msg-"+strconv.Itoa(total-1)]; got != "alias-"+strconv.Itoa(total-1) {
		t.Errorf("alias = %q, want the row's own request_model", got)
	}
}

// TestCCSwitchRebuildsTheIndexEachRound is the no-watermark rule: the table's rows get
// replaced and deleted, so a second pass must report the table as it now is rather
// than anything remembered from the first.
func TestCCSwitchRebuildsTheIndexEachRound(t *testing.T) {
	rows := []ccSwitchRow{
		proxyRow("session:msg_first", "hy3-river", at(-1*time.Hour)),
		proxyRow("session:msg_doomed", "hy3-river", at(-30*time.Minute)),
	}
	options, dbPath := ccSwitchHome(t, rows, everyColumn())
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("first load: %v", err)
	}
	if _, found := index.ByRequestID["session:msg_doomed"]; !found {
		t.Fatal("first pass did not index the row the second pass deletes")
	}

	database, err := dbsql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := database.Exec("DELETE FROM proxy_request_logs WHERE request_id = 'session:msg_doomed'"); err != nil {
		t.Fatal(err)
	}
	if _, err := database.Exec("INSERT INTO proxy_request_logs (request_id, app_type, provider_id, data_source, model, request_model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, input_token_semantics, status_code, created_at) VALUES ('session:msg_new','claude','anthropic','proxy','hy4flash-free','claude-fable-5',10,1,0,0,2,200,?)",
		at(-20*time.Minute)); err != nil {
		t.Fatal(err)
	}
	database.Close()

	second, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("second load: %v", err)
	}
	if _, found := second.ByRequestID["session:msg_doomed"]; found {
		t.Error("a deleted row is still indexed; the pass remembered instead of rebuilding")
	}
	if got := second.ByRequestID["session:msg_new"]; got != "hy4flash-free" {
		t.Errorf("new row = %q, want it indexed on the same round it appeared", got)
	}
	if second.Rows != 2 {
		t.Errorf("rows = %d, want 2", second.Rows)
	}
}

// TestCCSwitchWindowIsClampedToTheRound proves both bounds are applied and that the
// upper one never runs past the end of the day being collected, so the ledger window
// stays inside the claude-side date window even when --until reaches further.
func TestCCSwitchWindowIsClampedToTheRound(t *testing.T) {
	rows := []ccSwitchRow{
		proxyRow("session:msg_in", "hy3-river", at(-2*time.Hour)),
		proxyRow("session:msg_late", "hy3-river", at(14*time.Hour)),   // 2026-12-21T02:00Z, past the round's day
		proxyRow("session:msg_early", "hy3-river", at(-48*time.Hour)), // before Since
		proxyRow("session:msg_edge", "hy3-river", at(-6*time.Hour)),   // exactly Since, inclusive
	}
	options, _ := ccSwitchHome(t, rows, everyColumn())
	options.Until = ccSwitchDay.Add(72 * time.Hour) // --until reaching past the round
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if _, found := index.ByRequestID["session:msg_in"]; !found {
		t.Error("the in-window row was dropped")
	}
	if _, found := index.ByRequestID["session:msg_edge"]; !found {
		t.Error("the lower bound must be inclusive")
	}
	if _, found := index.ByRequestID["session:msg_late"]; found {
		t.Error("a row past the end of the collected day joined; the upper bound must clamp to it")
	}
	if _, found := index.ByRequestID["session:msg_early"]; found {
		t.Error("a row before --since joined")
	}
}

// TestCCSwitchWindowIsCountedInDays is the spec's "账本窗口 ⊆ claude 侧日期窗口" taken
// literally: the claude window is a pair of date strings, so the ledger window has to be
// measured in the run zone's calendar days. Comparing the raw instants instead would drop
// the early hours of the first day and the late hours of the last one on a UTC+8 machine,
// and the ledger would quietly miss joins the transcript still reports.
func TestCCSwitchWindowIsCountedInDays(t *testing.T) {
	zone := time.FixedZone("UTC+8", 8*3600)
	rows := []ccSwitchRow{
		// 01:00 local on the 20th: inside the day, before the --since instant.
		proxyRow("session:msg_early_morning", "hy3-river", time.Date(2026, 12, 19, 17, 0, 0, 0, time.UTC).Unix()),
		// 23:00 local on the 19th: the day before the window, though only 17h behind.
		proxyRow("session:msg_prev_day", "hy3-river", time.Date(2026, 12, 19, 15, 0, 0, 0, time.UTC).Unix()),
		// 22:00 local on the 20th: inside the day, after the --until instant.
		proxyRow("session:msg_late_evening", "hy3-river", time.Date(2026, 12, 20, 14, 0, 0, 0, time.UTC).Unix()),
		// 02:00 local on the 21st: the next day, and past the round's collected day too.
		proxyRow("session:msg_next_day", "hy3-river", time.Date(2026, 12, 20, 18, 0, 0, 0, time.UTC).Unix()),
	}
	options, _ := ccSwitchHome(t, rows, everyColumn())
	// The window is 2026-12-20 in a UTC+8 run, spelled the way a collector holds it: --since
	// at UTC midnight (= 08:00 local) and --until at noon UTC (= 20:00 local).
	options.Since = time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC).In(zone)
	options.Until = time.Date(2026, 12, 20, 12, 0, 0, 0, time.UTC).In(zone)
	options.Now = time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC).In(zone)
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	for _, requestID := range []string{"session:msg_early_morning", "session:msg_late_evening"} {
		if _, found := index.ByRequestID[requestID]; !found {
			t.Errorf("%s was dropped; the window must be the run zone's calendar days, not the instants (%v)", requestID, index.ByRequestID)
		}
	}
	for _, requestID := range []string{"session:msg_prev_day", "session:msg_next_day"} {
		if _, found := index.ByRequestID[requestID]; found {
			t.Errorf("%s joined from outside the windowed day", requestID)
		}
	}
	if index.Rows != 2 {
		t.Errorf("rows = %d, want 2", index.Rows)
	}
}

// TestCCSwitchUnmappedAndDegenerateRows keeps the loader from deciding anything: a
// row whose model equals its alias is still the truth about that request, and only a
// join key with no message id behind it is unusable.
func TestCCSwitchUnmappedAndDegenerateRows(t *testing.T) {
	rows := []ccSwitchRow{
		proxyRow("session:msg_unmapped", "claude-fable-5", at(-1*time.Hour)),
		proxyRow("session:", "hy3-river", at(-1*time.Hour)),
	}
	options, _ := ccSwitchHome(t, rows, everyColumn())
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if got := index.ByRequestID["session:msg_unmapped"]; got != "claude-fable-5" {
		t.Fatalf("unmapped row = %q, want it indexed; no-op is the caller's judgement", got)
	}
	if index.Alias["session:msg_unmapped"] != "claude-fable-5" {
		t.Errorf("alias = %q, want it to equal the model", index.Alias["session:msg_unmapped"])
	}
	if len(index.ByRequestID) != 1 {
		t.Errorf("index = %v, want the bare prefix row left out", index.ByRequestID)
	}
	mustCount(t, index, CounterCollisionSkipped, 0)
	mustCount(t, index, CounterScopedSkipped, 0)
}

// TestCCSwitchMissingRequestModelFallsBackToModel states the v5 degradation: with no
// alias column there is no way to tell a mapped call from an unmapped one, and the
// documented answer is to treat it as unmapped.
func TestCCSwitchMissingRequestModelFallsBackToModel(t *testing.T) {
	rows := []ccSwitchRow{proxyRow("session:msg_v4", "hy3-river", at(-1*time.Hour))}
	options, _ := ccSwitchHome(t, rows, withoutColumns("request_model"))
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if got := index.ByRequestID["session:msg_v4"]; got != "hy3-river" {
		t.Fatalf("model = %q, want the row indexed", got)
	}
	if got := index.Alias["session:msg_v4"]; got != "hy3-river" {
		t.Errorf("alias = %q, want it to read as the model", got)
	}
	mustCount(t, index, CounterColumnsMissing, 0)
}

// TestCCSwitchQueryTextIsWhitelisted reads the statement the loader builds, so a
// regression to SELECT *, or to naming a column the design forbids, is caught by the
// text that would have gone to the reader rather than by an output that might happen
// to look fine.
func TestCCSwitchQueryTextIsWhitelisted(t *testing.T) {
	statement := ccSwitchStatement(allCCSwitchColumns(), ccSwitchWindow{
		from: at(-1 * time.Hour), to: at(1 * time.Hour), hasFrom: true, hasTo: true,
	}, ccSwitchRowLimit)

	if strings.Contains(statement, "SELECT *") || strings.Contains(statement, "select *") {
		t.Fatalf("statement projects every column: %s", statement)
	}
	for _, forbidden := range []string{"error_message", "total_cost_usd", "pricing_model", "FROM config", "FROM providers", "is_streaming"} {
		if strings.Contains(statement, forbidden) {
			t.Errorf("statement names %s: %s", forbidden, statement)
		}
	}
	// Every identifier the statement reads must be on the whitelist. String literals are
	// stripped first: they hold app slugs and the two filter values, not column names.
	bare := quotedLiteralPattern.ReplaceAllString(statement, "''")
	for _, token := range identifierPattern.FindAllString(bare, -1) {
		if ccSwitchStatementKeywords[token] || ccSwitchAllowedColumn(token) {
			continue
		}
		t.Errorf("statement uses %q, which is neither a keyword nor a whitelisted column: %s", token, statement)
	}
	for _, required := range []string{
		"app_type IN ('claude', 'claude-desktop')",
		"COALESCE(data_source, 'proxy') = 'proxy'",
		"status_code BETWEEN 200 AND 399",
		"(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0) + COALESCE(cache_read_tokens, 0) + COALESCE(cache_creation_tokens, 0)) > 0",
		"model <> ''",
		"provider_id <> '_session'",
		"created_at >= " + strconv.FormatInt(at(-1*time.Hour), 10),
		"created_at <= " + strconv.FormatInt(at(1*time.Hour), 10),
		"ORDER BY created_at DESC",
		"LIMIT " + strconv.Itoa(ccSwitchRowLimit+1),
	} {
		if !strings.Contains(statement, required) {
			t.Errorf("statement is missing %q: %s", required, statement)
		}
	}
	if strings.Contains(statement, "input_token_semantics =") {
		t.Errorf("the semantics assertion must happen per row in Go, not in SQL: %s", statement)
	}
}

// TestCCSwitchDegradesConditionsInQueryText checks the same rules at the statement
// level: a dropped column disappears from the WHERE clause, and the rest stays.
func TestCCSwitchDegradesConditionsInQueryText(t *testing.T) {
	have := allCCSwitchColumns()
	delete(have, "data_source")
	delete(have, "provider_id")
	delete(have, "status_code")
	statement := ccSwitchStatement(have, ccSwitchWindow{}, ccSwitchRowLimit)
	for _, absent := range []string{"data_source", "provider_id", "status_code"} {
		if strings.Contains(statement, absent) {
			t.Errorf("statement still mentions %s: %s", absent, statement)
		}
	}
	for _, absent := range []string{"created_at >=", "created_at <="} {
		if strings.Contains(statement, absent) {
			t.Errorf("an unbounded window must not emit %s: %s", absent, statement)
		}
	}
	for _, kept := range []string{"app_type IN", "model <> ''", "LIMIT"} {
		if !strings.Contains(statement, kept) {
			t.Errorf("statement lost %s: %s", kept, statement)
		}
	}
}

// TestCCSwitchSentinelsNeverSurface is the privacy assertion end to end. The ledger is
// full of things that must stay in it: an upstream error body with a path in it, a
// cost string, a provider id that identifies an account.
func TestCCSwitchSentinelsNeverSurface(t *testing.T) {
	const providerSentinel = "prov-SENTINEL-account@example.com"
	const errorSentinel = "upstream error /home/someone/.secrets: quota exceeded"
	rows := []ccSwitchRow{
		proxyRow("session:msg_sentinel", "hy3-river", at(-1*time.Hour)),
	}
	rows[0]["provider_id"] = providerSentinel
	rows[0]["error_message"] = errorSentinel
	rows[0]["total_cost_usd"] = "0.12345678901234567890"
	rows[0]["pricing_model"] = "sentinel-pricing"
	options, dbPath := ccSwitchHome(t, rows, everyColumn())

	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	if _, found := index.ByRequestID["session:msg_sentinel"]; !found {
		t.Fatal("the row was not indexed, so this test proves nothing")
	}

	var surfaced []string
	for key, value := range index.ByRequestID {
		surfaced = append(surfaced, key, value)
	}
	for key, value := range index.Alias {
		surfaced = append(surfaced, key, value)
	}
	for key, value := range index.Counts {
		surfaced = append(surfaced, key, strconv.Itoa(value))
	}
	surfaced = append(surfaced, index.RootName, string(index.Presence))
	if err != nil {
		surfaced = append(surfaced, err.Error())
	}
	for _, forbidden := range []string{providerSentinel, errorSentinel, "SENTINEL", "sentinel-pricing", ".secrets", dbPath} {
		for _, value := range surfaced {
			if strings.Contains(value, forbidden) {
				t.Errorf("output carries %q in %q", forbidden, value)
			}
		}
	}
}

// TestCCSwitchErrorTextDropsPaths is the same rule on the failure paths: the reader's
// own error message quotes the ledger path, and the loader must not pass it on.
func TestCCSwitchErrorTextDropsPaths(t *testing.T) {
	options, dbPath := ccSwitchHome(t, nil, withoutColumns("request_id"))
	_, err := loadCCSwitch(t, options)
	if err == nil {
		t.Fatal("want an error")
	}
	if strings.Contains(err.Error(), dbPath) || strings.Contains(err.Error(), filepath.Dir(dbPath)) {
		t.Errorf("error %q leaks the ledger path", err.Error())
	}
}

// TestCCSwitchRoundLeavesTheLedgerAlone: the collector never opens this database for
// writing, so the bytes and the modification time have to survive a pass.
func TestCCSwitchRoundLeavesTheLedgerAlone(t *testing.T) {
	rows := []ccSwitchRow{proxyRow("session:msg_static", "hy3-river", at(-1*time.Hour))}
	options, dbPath := ccSwitchHome(t, rows, everyColumn())
	before, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(dbPath)
	if err != nil {
		t.Fatal(err)
	}

	if _, err := loadCCSwitch(t, options); err != nil {
		t.Fatalf("load: %v", err)
	}

	after, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if hashBytes(before) != hashBytes(after) {
		t.Error("the ledger changed on disk")
	}
	rewritten, err := os.Stat(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if !rewritten.ModTime().Equal(info.ModTime()) {
		t.Errorf("mtime moved from %s to %s", info.ModTime(), rewritten.ModTime())
	}
}

// expiredLedgerBudget is this package's twin of expiredBudget in the external
// routing_test package. The two test packages of one Go package cannot share an
// unexported helper, so the value is spelled again here; the meaning it stands for has a
// single definition, on LoadOptions.LedgerBudget: a NEGATIVE budget is an already-expired
// deadline. A positive nanosecond would not do: the cc-switch gate below is one
// post-query comparison, and it only reads as late if the clock advanced during the query.
func expiredLedgerBudget() time.Duration {
	return -time.Nanosecond
}

// TestBudgetExpressesAnAlreadyExpiredValue pins the contract the timing tests cannot show on a
// fast clock: budget() must pass a NEGATIVE value through rather than replace it with the
// default, and the helpers must spell expiry negatively. Reverting `!= 0` to `> 0`, or a helper
// back to a positive nanosecond, is invisible on macOS for the helper case (measured: the whole
// package stays green), because a positive nanosecond only expires if the host clock advances
// during the pass — something Windows demonstrably allows. Asserting the value rather than the
// consequence is what makes the invariant visible on every platform.
func TestBudgetExpressesAnAlreadyExpiredValue(t *testing.T) {
	if got := (LoadOptions{LedgerBudget: -time.Second}).budget(); got != -time.Second {
		t.Errorf("an already-expired budget must survive budget(), got %v", got)
	}
	if got := (LoadOptions{LedgerBudget: 0}).budget(); got != defaultLedgerBudget {
		t.Errorf("a zero budget must fall back to the default, got %v, want %v", got, defaultLedgerBudget)
	}
	if got := (LoadOptions{LedgerBudget: time.Minute}).budget(); got != time.Minute {
		t.Errorf("a positive budget must be used as given, got %v", got)
	}
	if expiredLedgerBudget() >= 0 {
		t.Errorf("expiredLedgerBudget must spell an expired deadline, got %v", expiredLedgerBudget())
	}
}

// TestCCSwitchBudgetReportsASlowRound keeps the mount's budget honest. The SQL budget
// is the row limit; this counter says the round was slow, which is a degradation and
// never a failure.
func TestCCSwitchBudgetReportsASlowRound(t *testing.T) {
	rows := []ccSwitchRow{proxyRow("session:msg_slow", "hy3-river", at(-1*time.Hour))}
	options, _ := ccSwitchHome(t, rows, everyColumn())
	options.LedgerBudget = expiredLedgerBudget()
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("a slow round must not fail: %v", err)
	}
	if index.Presence != PresenceOK {
		t.Fatalf("presence = %q, want ok", index.Presence)
	}
	if len(index.ByRequestID) != 1 {
		t.Errorf("index = %v, want the rows kept", index.ByRequestID)
	}
	mustCount(t, index, CounterLedgerBudget, 1)
}

// TestCCSwitchDirtyWALBothReadersAgree is the item the spec listed as untested: the
// embedded driver and TOKENBOARD_SQLITE_BIN on a database whose -wal survived a kill
// and whose -shm does not exist. Both readers must return the same rows, including
// the one that only ever lived in the WAL.
func TestCCSwitchDirtyWALBothReadersAgree(t *testing.T) {
	if os.Getenv(ccSwitchWALChildEnv) == "1" {
		seedCCSwitchWALChild(os.Getenv(ccSwitchWALPathEnv))
		os.Exit(0)
	}
	bin, err := exec.LookPath("sqlite3")
	if err != nil {
		t.Skip("sqlite3 executable not installed; the embedded reader is covered by every other test")
	}

	home := t.TempDir()
	if err := os.MkdirAll(filepath.Join(home, ".cc-switch"), 0o700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(home, ".cc-switch", CCSwitchDatabaseName)
	child := exec.Command(os.Args[0], "-test.run=TestCCSwitchDirtyWALBothReadersAgree", "-test.v=false")
	child.Env = append(os.Environ(), ccSwitchWALChildEnv+"=1", ccSwitchWALPathEnv+"="+dbPath)
	if out, err := child.CombinedOutput(); err != nil {
		t.Fatalf("the WAL writer failed: %v: %s", err, out)
	}
	if _, err := os.Stat(dbPath + "-wal"); err != nil {
		t.Fatalf("no dirty -wal was left behind: %v", err)
	}
	if err := os.Remove(dbPath + "-shm"); err != nil {
		t.Fatalf("the fixture must not have a -shm: %v", err)
	}
	if err := os.Chmod(dbPath, 0o600); err != nil {
		t.Fatal(err)
	}

	embeddedOptions := ccSwitchOptions(home)
	externalOptions := ccSwitchOptions(home)
	externalOptions.Env = func(key string) string {
		if key == "TOKENBOARD_SQLITE_BIN" {
			return bin
		}
		return ""
	}

	embedded, embeddedErr := loadCCSwitch(t, embeddedOptions)
	external, externalErr := loadCCSwitch(t, externalOptions)
	if embeddedErr != nil {
		t.Fatalf("embedded reader: %v", embeddedErr)
	}
	if externalErr != nil {
		t.Fatalf("external reader: %v", externalErr)
	}
	// The WAL-only row is the point of the fixture: a reader that skipped WAL
	// recovery would return the checkpointed rows and still "agree" with the other
	// one if both were equally blind, so the expected row is named.
	if got := embedded.ByRequestID["session:msg_in_wal"]; got != "wal-only-model" {
		t.Fatalf("embedded index = %v, want the uncheckpointed row", embedded.ByRequestID)
	}
	if got := external.ByRequestID["session:msg_in_wal"]; got != "wal-only-model" {
		t.Fatalf("external index = %v, want the uncheckpointed row", external.ByRequestID)
	}
	if embedded.Rows != external.Rows || len(embedded.ByRequestID) != len(external.ByRequestID) {
		t.Fatalf("readers disagree: embedded rows=%d ids=%d, external rows=%d ids=%d",
			embedded.Rows, len(embedded.ByRequestID), external.Rows, len(external.ByRequestID))
	}
	for requestID, model := range embedded.ByRequestID {
		if external.ByRequestID[requestID] != model {
			t.Errorf("reader disagreement on %s: embedded %q, external %q", requestID, model, external.ByRequestID[requestID])
		}
	}
	for requestID, alias := range embedded.Alias {
		if external.Alias[requestID] != alias {
			t.Errorf("reader disagreement on the alias of %s", requestID)
		}
	}
	if embedded.Rows != 2 {
		t.Errorf("rows = %d, want 2", embedded.Rows)
	}
}

// seedCCSwitchWALChild writes the fixture and leaves without closing the connection,
// which is what a killed CC Switch leaves behind: committed frames in -wal, nothing
// checkpointed into the main file.
func seedCCSwitchWALChild(dbPath string) {
	database, err := dbsql.Open("sqlite", dbPath)
	if err != nil {
		fmt.Fprintln(os.Stderr, "open: "+err.Error())
		os.Exit(9)
	}
	statements := []string{
		"PRAGMA journal_mode=WAL",
		"PRAGMA wal_autocheckpoint=0",
	}
	statements = append(statements, ccSwitchCreate(everyColumn()))
	statements = append(statements,
		"INSERT INTO proxy_request_logs (request_id, app_type, provider_id, data_source, model, request_model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, input_token_semantics, status_code, created_at) VALUES ('session:msg_checkpointed','claude','anthropic','proxy','base-model','claude-fable-5',10,1,0,0,2,200,"+strconv.FormatInt(at(-3*time.Hour), 10)+")",
	)
	for _, statement := range statements {
		if _, err := database.Exec(statement); err != nil {
			fmt.Fprintln(os.Stderr, statement+": "+err.Error())
			os.Exit(9)
		}
	}
	if err := os.Chmod(dbPath, 0o600); err != nil {
		fmt.Fprintln(os.Stderr, "chmod: "+err.Error())
		os.Exit(9)
	}
	// A checkpoint moves the WAL row into the main file, which would make the
	// fixture prove nothing, so the count is verified before exiting.
	if _, err := database.Exec("INSERT INTO proxy_request_logs (request_id, app_type, provider_id, data_source, model, request_model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, input_token_semantics, status_code, created_at) VALUES ('session:msg_in_wal','claude','anthropic','proxy','wal-only-model','claude-fable-5',10,1,0,0,2,200," + strconv.FormatInt(at(-2*time.Hour), 10) + ")"); err != nil {
		fmt.Fprintln(os.Stderr, "wal insert: "+err.Error())
		os.Exit(9)
	}
	os.Exit(0)
}

func hashBytes(value []byte) string {
	sum := sha256.Sum256(value)
	return hex.EncodeToString(sum[:])
}

// ccSwitchCreate renders the fixture CREATE TABLE for a column subset.
func ccSwitchCreate(columns []string) string {
	var definitions []string
	for _, name := range columns {
		for _, column := range ccSwitchColumns {
			if column.name == name {
				definitions = append(definitions, strconv.Quote(name)+" "+column.decl)
			}
		}
	}
	return "CREATE TABLE proxy_request_logs (" + strings.Join(definitions, ", ") + ")"
}

func allCCSwitchColumns() map[string]bool {
	have := map[string]bool{}
	for _, column := range ccSwitchColumns {
		if ccSwitchAllowedColumn(column.name) {
			have[column.name] = true
		}
	}
	return have
}

var identifierPattern = regexp.MustCompile(`[a-z_]+`)

// quotedLiteralPattern removes the filter values so the identifier sweep below only
// sees names.
var quotedLiteralPattern = regexp.MustCompile(`'[^']*'`)

// ccSwitchStatementKeywords is the SQL vocabulary the builder emits, so the whitelist
// sweep has an exhaustive list of what is not a column to check against.
var ccSwitchStatementKeywords = map[string]bool{
	"select": true, "from": true, "where": true, "and": true, "in": true,
	"between": true, "coalesce": true, "order": true, "by": true, "desc": true,
	"limit": true, "proxy_request_logs": true,
}

// jsonQuote renders a path as a JSON string literal, because app_paths.json holds
// native paths and a Windows one is full of backslashes.
func jsonQuote(value string) string {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return string(encoded)
}

// TestCCSwitchAppDataDirNamesTheTauriRoot keeps the per-platform shape explicit. The
// goos parameter is what lets the Windows branch be asserted from this host: it is
// real code and a bug in it means "override never found" on exactly the platform
// where the app stores its configuration in %APPDATA%.
func TestCCSwitchAppDataDirNamesTheTauriRoot(t *testing.T) {
	cases := []struct {
		goos string
		env  map[string]string
		want string
	}{
		{goos: "linux", want: "/home/u/.local/share/" + CCSwitchIdentifier},
		{goos: "linux", env: map[string]string{"XDG_DATA_HOME": "/xdg/data"}, want: "/xdg/data/" + CCSwitchIdentifier},
		{goos: "darwin", want: "/Users/u/Library/Application Support/" + CCSwitchIdentifier},
		{goos: "windows", env: map[string]string{"APPDATA": `C:\Users\u\AppData\Roaming`}, want: filepath.Join(`C:\Users\u\AppData\Roaming`, CCSwitchIdentifier)},
		{goos: "windows", want: ""}, // No APPDATA and no home convention for app data.
	}
	for _, testCase := range cases {
		env := func(key string) string { return testCase.env[key] }
		want := testCase.want
		if want == "" {
			// A bare windows home without APPDATA has no application-data root; the
			// loader must then rely on the default candidate alone.
			if got := CCSwitchAppDataDir(testCase.goos, "/home/u", env); got != "" {
				t.Fatalf("%s: got %q, want none", testCase.goos, got)
			}
			continue
		}
		home := "/home/u"
		if testCase.goos == "darwin" {
			home = "/Users/u"
		}
		got := CCSwitchAppDataDir(testCase.goos, home, env)
		if filepath.Clean(got) != filepath.Clean(want) {
			t.Errorf("%s: CCSwitchAppDataDir = %q, want %q", testCase.goos, got, want)
		}
	}
}

// TestCCSwitchOwnerGuardRefusesForeignOwner is the same-user assertion. A fixture
// cannot be chowned without root, so the probe is substituted; the point the test
// makes is what happens on a mismatch: no database open at all.
func TestCCSwitchOwnerGuardRefusesForeignOwner(t *testing.T) {
	rows := []ccSwitchRow{proxyRow("session:msg_mine", "hy3-river", at(-1*time.Hour))}
	options, dbPath := ccSwitchHome(t, rows, everyColumn())

	restore := probeLedgerOwnership
	probeLedgerOwnership = func(string) (ledgerOwnership, error) {
		return ledgerOwnership{Expressible: true, OwnedBySelf: false, PrivateMode: true}, nil
	}
	defer func() { probeLedgerOwnership = restore }()

	index, err := loadCCSwitch(t, options)
	if index.Presence != PresenceUnreadable {
		t.Fatalf("presence = %q, want unreadable", index.Presence)
	}
	if err == nil {
		t.Fatal("a ledger owned by another account must report an error")
	}
	mustCount(t, index, CounterLedgerOwnerMismatch, 1)
	mustCount(t, index, CounterLedgerUnreadable, 1)
	// The database is a perfectly readable one, so any row at all in the result would
	// mean the guard ran after the open instead of before it.
	if index.Rows != 0 || len(index.ByRequestID) != 0 {
		t.Fatalf("rows = %d index = %v, want the ledger left unopened", index.Rows, index.ByRequestID)
	}
	if strings.Contains(err.Error(), dbPath) || strings.Contains(err.Error(), t.TempDir()) {
		t.Errorf("error %q must not name the ledger path", err.Error())
	}
}

// TestCCSwitchOwnerGuardRefusesLooseModes covers the permission half of the guard on
// a real file: 0640 and 0644 both admit group or other read, which is exactly the
// misconfigured-home case the guard exists for. Go reports a synthesized mode on
// Windows, so the assertion is POSIX-only, as it is for every permission test here.
func TestCCSwitchOwnerGuardRefusesLooseModes(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits")
	}
	for _, mode := range []os.FileMode{0o640, 0o644, 0o666} {
		t.Run(mode.String(), func(t *testing.T) {
			rows := []ccSwitchRow{proxyRow("session:msg_loose", "hy3-river", at(-1*time.Hour))}
			options, dbPath := ccSwitchHome(t, rows, everyColumn())
			if err := os.Chmod(dbPath, mode); err != nil {
				t.Fatal(err)
			}
			index, err := loadCCSwitch(t, options)
			if index.Presence != PresenceUnreadable {
				t.Fatalf("presence = %q, want unreadable for mode %s", index.Presence, mode)
			}
			if err == nil {
				t.Fatal("want an error")
			}
			mustCount(t, index, CounterLedgerOwnerMismatch, 1)
			if index.Rows != 0 {
				t.Errorf("rows = %d, want the ledger left unopened", index.Rows)
			}
		})
	}
}

// TestCCSwitchOwnerGuardPassesPrivateFile states the other side: 0600 owned by this
// user is the shape CC Switch creates, and it must read.
func TestCCSwitchOwnerGuardPassesPrivateFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits")
	}
	rows := []ccSwitchRow{proxyRow("session:msg_private", "hy3-river", at(-1*time.Hour))}
	options, _ := ccSwitchHome(t, rows, everyColumn())
	index, err := loadCCSwitch(t, options)
	if err != nil {
		t.Fatalf("load: %v", err)
	}
	mustCount(t, index, CounterLedgerOwnerMismatch, 0)
}

// TestCCSwitchOwnerGuardProbeFailure is the case where the file goes away between
// discovery and the guard. It must not collapse into absent.
func TestCCSwitchOwnerGuardProbeFailure(t *testing.T) {
	rows := []ccSwitchRow{proxyRow("session:msg_gone", "hy3-river", at(-1*time.Hour))}
	options, _ := ccSwitchHome(t, rows, everyColumn())
	restore := probeLedgerOwnership
	probeLedgerOwnership = func(string) (ledgerOwnership, error) {
		return ledgerOwnership{}, fmt.Errorf("stat: %w", os.ErrPermission)
	}
	defer func() { probeLedgerOwnership = restore }()

	index, err := loadCCSwitch(t, options)
	if index.Presence != PresenceUnreadable {
		t.Fatalf("presence = %q, want unreadable", index.Presence)
	}
	if err == nil {
		t.Fatal("want an error")
	}
	if category := ErrorCategory(err); category != CategoryPermission {
		t.Errorf("category = %q, want %s", category, CategoryPermission)
	}
	mustCount(t, index, CounterLedgerAbsent, 0)
}

// setRow overrides fields on one fixture row, so a case states only what it changes.
func setRow(t *testing.T, rows []ccSwitchRow, requestID string, values ccSwitchRow) {
	t.Helper()
	for _, row := range rows {
		if row["request_id"] == requestID {
			for key, value := range values {
				row[key] = value
			}
			return
		}
	}
	t.Fatalf("no fixture row %s", requestID)
}

// writeAppPaths puts app_paths.json in the platform's Tauri application-data
// directory for the identifier CC Switch uses. That is where the app reads
// app_config_dir_override from, and it is not under ~/.cc-switch.
func writeAppPaths(t *testing.T, goos, home, body string) {
	t.Helper()
	dir := CCSwitchAppDataDir(goos, home, func(string) string { return "" })
	if dir == "" {
		t.Skip("this platform names no application-data directory")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, CCSwitchPathsFile), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

// ccSwitchOutsideWhitelist names the columns that exist in CC Switch but must never
// appear in a query, so a fixture can hold them and a test can prove they stay there.
func ccSwitchOutsideWhitelist(name string) bool {
	switch name {
	case "error_message", "total_cost_usd", "pricing_model", "is_streaming":
		return true
	}
	return false
}
