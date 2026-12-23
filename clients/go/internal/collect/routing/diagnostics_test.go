package routing_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
)

// The diagnostics file is the one routing artifact that outlives the terminal:
// status.mjs reads it and its output gets pasted into issues. So the write side
// owns the privacy boundary - counts, dates, the endpoint partition key, status
// enums and booleans, path-free error categories, and at most twenty validated
// model names - and nothing else. These tests read the file as raw text as well
// as structured, because a leaked path or a leaked ledger value is a defect no
// matter which field it hides in.

const diagnosticsFileName = "routing-diagnostics.json"

type diagnosticsFileShape struct {
	Version     int                                          `json:"version"`
	LastWriteAt string                                       `json:"lastWriteAt"`
	Endpoints   map[string]map[string]diagnosticsBucketShape `json:"endpoints"`
}

type diagnosticsBucketShape struct {
	UpdatedAt string            `json:"updatedAt"`
	Counts    map[string]int    `json:"counts"`
	Presence  map[string]string `json:"presence"`
	Flags     map[string]bool   `json:"flags"`
	TopModels []string          `json:"topModels"`
	Errors    []string          `json:"errors"`
}

func readDiagnostics(t *testing.T, stateDir string) (diagnosticsFileShape, string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(stateDir, diagnosticsFileName))
	if err != nil {
		t.Fatalf("read diagnostics: %v", err)
	}
	var file diagnosticsFileShape
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("diagnostics file is not valid JSON: %v", err)
	}
	return file, string(raw)
}

func bucket(t *testing.T, file diagnosticsFileShape, endpoint, date string) diagnosticsBucketShape {
	t.Helper()
	day, ok := file.Endpoints[endpoint][date]
	if !ok {
		t.Fatalf("no bucket for %s / %s: %+v", endpoint, date, file.Endpoints)
	}
	return day
}

func TestWriteDiagnosticsWhitelist(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	endpoint := "https://tokenboard.example"

	diagnostics := routing.Diagnostics{
		Counts: map[string]int{
			routing.CounterAmbiguous:        3,
			routing.CounterNameInvalid:      2,
			routing.CounterLedgerUnreadable: 1,
			"a-zero-count":                  0,
		},
		Presence: map[string]routing.Presence{
			routing.LedgerMagpie:   routing.PresenceOK,
			routing.LedgerCCSwitch: routing.PresenceAbsent,
		},
		Flags:     map[string]bool{routing.FlagBoundsReconstructed: true, routing.FlagWatermarkHint: false},
		TopModels: []string{"deepseek-v4.1-flash"},
		Errors: []error{
			fmt.Errorf("open %s: permission denied", filepath.Join(stateDir, "usage.jsonl")),
		},
	}

	if err := routing.WriteDiagnostics(stateDir, endpoint, diagnostics, false, now); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}

	file, raw := readDiagnostics(t, stateDir)
	if file.Version != 1 {
		t.Errorf("version: %d", file.Version)
	}
	stored := bucket(t, file, endpoint, "2026-12-23")
	if stored.Counts[routing.CounterAmbiguous] != 3 || stored.Counts[routing.CounterNameInvalid] != 2 {
		t.Errorf("counts: %+v", stored.Counts)
	}
	if _, ok := stored.Counts["a-zero-count"]; ok {
		t.Errorf("a zero count carries no signal and must not be written: %+v", stored.Counts)
	}
	if stored.Presence[routing.LedgerMagpie] != "ok" || stored.Presence[routing.LedgerCCSwitch] != "absent" {
		t.Errorf("presence enums: %+v", stored.Presence)
	}
	if !stored.Flags[routing.FlagBoundsReconstructed] {
		t.Errorf("status booleans: %+v", stored.Flags)
	}
	if _, ok := stored.Flags[routing.FlagWatermarkHint]; ok {
		t.Errorf("a false boolean should be left out rather than written: %+v", stored.Flags)
	}
	if strings.Join(stored.TopModels, ",") != "deepseek-v4.1-flash" {
		t.Errorf("top models: %+v", stored.TopModels)
	}
	// The error became a category: the path it came with is gone.
	if len(stored.Errors) != 1 || stored.Errors[0] != routing.CategoryPermission {
		t.Errorf("error categories: %+v", stored.Errors)
	}
	if strings.Contains(raw, "usage.jsonl") || strings.Contains(raw, stateDir) {
		t.Errorf("a path leaked into the diagnostics file: %s", raw)
	}
	// The endpoint partition key is the origin, without any token.
	if _, ok := file.Endpoints[endpoint]; !ok {
		t.Errorf("buckets must be keyed by endpoint: %+v", file.Endpoints)
	}
}

func TestWriteDiagnosticsTopModelsAreValidatedAndCapped(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)

	names := make([]string, 0, 40)
	for i := 0; i < 30; i++ {
		names = append(names, fmt.Sprintf("model-%02d", i))
	}
	// An over-long name and one carrying a newline would forge a line in a report.
	names = append(names, strings.Repeat("x", 161), "two\nlines", "  padded-ok  ", " ")
	// A model name that never passed validation is a ledger value, not a label.
	names = append(names, "/Users/mison/.config/magpie/usage.jsonl")

	diagnostics := routing.Diagnostics{TopModels: names}
	if err := routing.WriteDiagnostics(stateDir, "", diagnostics, false, now); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}

	file, raw := readDiagnostics(t, stateDir)
	stored := bucket(t, file, "", "2026-12-23")
	if len(stored.TopModels) != 20 {
		t.Fatalf("top 20 truncation: got %d entries: %+v", len(stored.TopModels), stored.TopModels)
	}
	for _, name := range stored.TopModels {
		// What was persisted is what validation judged: the stored spelling is the
		// trimmed value the predicate returned.
		if trimmed, ok := routing.ValidModelName(name); !ok || trimmed != name {
			t.Errorf("an invalid or untrimmed name was persisted: %q", name)
		}
	}
	if strings.Contains(raw, "two\\nlines") || strings.Contains(raw, "magpie") {
		t.Errorf("an unvalidated name reached the file: %s", raw)
	}
	if stored.TopModels[0] != "model-00" {
		t.Errorf("the cap must keep the caller's order: %+v", stored.TopModels)
	}
}

func TestWriteDiagnosticsMergeOnWriteKeepsOtherBuckets(t *testing.T) {
	stateDir := t.TempDir()
	base := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	first := "https://a.example"
	second := "https://b.example"

	if err := routing.WriteDiagnostics(stateDir, first, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 10},
	}, false, base); err != nil {
		t.Fatalf("first write: %v", err)
	}
	// A different endpoint on the next day: both survive, and neither is a
	// residue of the other.
	if err := routing.WriteDiagnostics(stateDir, second, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 20},
	}, false, base.Add(24*time.Hour)); err != nil {
		t.Fatalf("second write: %v", err)
	}
	// A third date on the first endpoint.
	if err := routing.WriteDiagnostics(stateDir, first, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 30},
	}, false, base.Add(48*time.Hour)); err != nil {
		t.Fatalf("third write: %v", err)
	}

	file, _ := readDiagnostics(t, stateDir)
	if len(file.Endpoints) != 2 {
		t.Fatalf("endpoints: %+v", file.Endpoints)
	}
	if got := bucket(t, file, first, "2026-12-23").Counts[routing.CounterScanned]; got != 10 {
		t.Errorf("the earlier endpoint bucket was overwritten: %d", got)
	}
	if got := bucket(t, file, second, "2026-12-24").Counts[routing.CounterScanned]; got != 20 {
		t.Errorf("the other endpoint's bucket was lost: %d", got)
	}
	if got := bucket(t, file, first, "2026-12-25").Counts[routing.CounterScanned]; got != 30 {
		t.Errorf("the newest bucket was not written: %d", got)
	}
}

func TestWriteDiagnosticsPrunesBeyondSevenDays(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	endpoint := "https://tokenboard.example"

	writes := []time.Duration{9 * 24 * time.Hour, 3 * 24 * time.Hour, 0}
	for _, back := range writes {
		if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
			// Nonzero by construction: a zero count is dropped, and an empty report
			// would not create the bucket this test is about.
			Counts: map[string]int{routing.CounterScanned: int(back/time.Hour) + 1},
		}, false, now.Add(-back)); err != nil {
			t.Fatalf("write %v ago: %v", back, err)
		}
	}
	file, _ := readDiagnostics(t, stateDir)
	dates := file.Endpoints[endpoint]
	if _, ok := dates[now.Add(-9*24*time.Hour).Format("2006-01-02")]; ok {
		t.Errorf("a bucket older than the 7-day window survived: %+v", dates)
	}
	if _, ok := dates[now.Add(-3*24*time.Hour).Format("2006-01-02")]; !ok {
		t.Errorf("a bucket inside the window was pruned: %+v", dates)
	}
	if _, ok := dates["2026-12-23"]; !ok {
		t.Errorf("today's bucket is missing: %+v", dates)
	}
}

func TestWriteDiagnosticsSkipsUnchangedCounts(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	diagnostics := routing.Diagnostics{
		Counts:   map[string]int{routing.CounterScanned: 4120, routing.CounterAmbiguous: 3},
		Presence: map[string]routing.Presence{routing.LedgerMagpie: routing.PresenceOK},
	}
	if err := routing.WriteDiagnostics(stateDir, "https://x", diagnostics, false, now); err != nil {
		t.Fatalf("first write: %v", err)
	}
	_, first := readDiagnostics(t, stateDir)

	// The same round reported twice (a retried sync) must not rewrite the file:
	// the spec's no-change short circuit.
	if err := routing.WriteDiagnostics(stateDir, "https://x", diagnostics, false, now.Add(time.Minute)); err != nil {
		t.Fatalf("second write: %v", err)
	}
	_, second := readDiagnostics(t, stateDir)
	if first != second {
		t.Errorf("an unchanged report rewrote the file:\n%s\n---\n%s", first, second)
	}

	// A changed count does land.
	changed := diagnostics
	changed.Counts = map[string]int{routing.CounterScanned: 4200, routing.CounterAmbiguous: 3}
	if err := routing.WriteDiagnostics(stateDir, "https://x", changed, false, now.Add(2*time.Minute)); err != nil {
		t.Fatalf("third write: %v", err)
	}
	file, _ := readDiagnostics(t, stateDir)
	if got := bucket(t, file, "https://x", "2026-12-23").Counts[routing.CounterScanned]; got != 4200 {
		t.Errorf("a changed count was not persisted: %d", got)
	}
}

func TestWriteDiagnosticsHookThrottle(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	endpoint := "https://hook.example"

	if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 1, routing.CounterAmbiguous: 1},
	}, true, now); err != nil {
		t.Fatalf("hook write: %v", err)
	}
	_, landed := readDiagnostics(t, stateDir)

	// Within the throttle window, more of the same event categories: skipped. The
	// hook path runs per event and a 260k-line ledger costs a second a pass.
	if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 900, routing.CounterAmbiguous: 5},
	}, true, now.Add(20*time.Second)); err != nil {
		t.Fatalf("throttled write: %v", err)
	}
	_, throttled := readDiagnostics(t, stateDir)
	if landed != throttled {
		t.Errorf("the hook path rewrote within 60s without a new event category:\n%s\n---\n%s", landed, throttled)
	}

	// A new category (a state-full stop, say) must get through the throttle.
	if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 900, routing.CounterStateFull: 1},
	}, true, now.Add(30*time.Second)); err != nil {
		t.Fatalf("new-category write: %v", err)
	}
	file, _ := readDiagnostics(t, stateDir)
	if got := bucket(t, file, endpoint, "2026-12-23").Counts[routing.CounterStateFull]; got != 1 {
		t.Errorf("a new event category was throttled away: %+v", file.Endpoints)
	}

	// Past the window (the last write landed 30s in, so this is 61s later),
	// changed counts land again.
	if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 1200, routing.CounterStateFull: 1},
	}, true, now.Add(91*time.Second)); err != nil {
		t.Fatalf("post-window write: %v", err)
	}
	file, _ = readDiagnostics(t, stateDir)
	if got := bucket(t, file, endpoint, "2026-12-23").Counts[routing.CounterScanned]; got != 1200 {
		t.Errorf("after 60s a changed count should land: %d", got)
	}

	// The scheduled path is not throttled at all.
	if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 1300, routing.CounterStateFull: 1},
	}, false, now.Add(92*time.Second)); err != nil {
		t.Fatalf("scheduled write: %v", err)
	}
	file, _ = readDiagnostics(t, stateDir)
	if got := bucket(t, file, endpoint, "2026-12-23").Counts[routing.CounterScanned]; got != 1300 {
		t.Errorf("the daily mount must not be throttled: %d", got)
	}
}

func TestWriteDiagnosticsRefusesSymlinkedStateDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink shape")
	}
	real := t.TempDir()
	parent := t.TempDir()
	link := filepath.Join(parent, "state-link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	err := routing.WriteDiagnostics(link, "https://x", routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 1},
	}, false, time.Now())
	if err == nil {
		t.Fatalf("a symlinked state directory was accepted")
	}
	if _, statErr := os.Stat(filepath.Join(real, diagnosticsFileName)); !os.IsNotExist(statErr) {
		t.Errorf("the file was written through the link: %v", statErr)
	}
}

func TestWriteDiagnosticsCorruptFileIsReplaced(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(stateDir, diagnosticsFileName), []byte("{ half written"), 0o600); err != nil {
		t.Fatalf("seed: %v", err)
	}
	err := routing.WriteDiagnostics(stateDir, "https://x", routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 7},
	}, false, time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatalf("a damaged observability file must not fail the run: %v", err)
	}
	file, _ := readDiagnostics(t, stateDir)
	if got := bucket(t, file, "https://x", "2026-12-23").Counts[routing.CounterScanned]; got != 7 {
		t.Errorf("counts after replacing a damaged file: %+v", file.Endpoints)
	}
}

func TestWriteDiagnosticsFileIsPrivate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits")
	}
	stateDir := t.TempDir()
	if err := routing.WriteDiagnostics(stateDir, "https://x", routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 1},
	}, false, time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	info, err := os.Stat(filepath.Join(stateDir, diagnosticsFileName))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}
	if mode := info.Mode().Perm(); mode&0o077 != 0 {
		t.Errorf("diagnostics file mode: %o, want no group or world access", mode)
	}
}

// TestDiagnosticsCarriesNoTerminalOnlyFields guards the channel split: the agent
// distribution, the root candidate name and the ids total are terminal-only, so
// the type that gets persisted must not even be able to hold them.
func TestDiagnosticsCarriesNoTerminalOnlyFields(t *testing.T) {
	stateDir := t.TempDir()
	diagnostics := routing.NewDiagnostics()
	diagnostics.AddCount(routing.CounterAmbiguous, 2)
	diagnostics.SetPresence(routing.LedgerMagpie, routing.PresenceOK)
	diagnostics.SetFlag(routing.FlagStateFull, true)
	diagnostics.AddModel("deepseek-v4.1-flash")
	diagnostics.AddError(nil) // a nil error is not an event

	if err := routing.WriteDiagnostics(stateDir, "https://x", *diagnostics, false,
		time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	file, raw := readDiagnostics(t, stateDir)
	stored := bucket(t, file, "https://x", "2026-12-23")
	if strings.Contains(raw, "agent") || strings.Contains(raw, "xdg-config") || strings.Contains(raw, "\"ids\"") {
		t.Errorf("a terminal-only field was persisted: %s", raw)
	}
	if len(stored.Errors) != 0 {
		t.Errorf("a nil error became an event: %+v", stored.Errors)
	}
	if !stored.Flags[routing.FlagStateFull] {
		t.Errorf("flags: %+v", stored.Flags)
	}
}

// TestWriteDiagnosticsRefusesEmptyStateDir guards the one caller error that would
// otherwise be destructive: an empty directory resolves to the process working
// directory, so without the guard a wiring mistake would chmod the caller's cwd and
// drop a file in it.
func TestWriteDiagnosticsRefusesEmptyStateDir(t *testing.T) {
	cwd := t.TempDir()
	t.Chdir(cwd)
	err := routing.WriteDiagnostics("", "https://x", routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 1},
	}, false, time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC))
	if err == nil {
		t.Fatalf("an empty state directory was accepted")
	}
	if !routing.IsLedgerCategory(routing.ErrorCategory(err)) {
		t.Errorf("the failure is not reported as a whitelist category: %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(cwd, diagnosticsFileName)); !os.IsNotExist(statErr) {
		t.Errorf("a file was written into the working directory: %v", statErr)
	}
}

func TestErrorCategory(t *testing.T) {
	cases := []struct {
		err  error
		want string
	}{
		{err: os.ErrNotExist, want: routing.CategoryNotFound},
		{err: fmt.Errorf("open %s: %w", "/Users/x/.config/magpie/usage.jsonl", os.ErrNotExist), want: routing.CategoryNotFound},
		{err: os.ErrPermission, want: routing.CategoryPermission},
		{err: errors.New("open /Users/x/.cc-switch/cc-switch.db: permission denied"), want: routing.CategoryPermission},
		{err: errors.New("SQLITE_BUSY: database is locked"), want: routing.CategoryBusy},
		{err: errors.New("rename /tmp/a /tmp/b: resource temporarily unavailable"), want: routing.CategoryBusy},
		{err: errors.New("no such table: proxy_request_logs"), want: routing.CategorySchemaOld},
		{err: errors.New("no such column: request_id"), want: routing.CategorySchemaOld},
		{err: errors.New("schema version 8 is older than the columns this reader needs"), want: routing.CategorySchemaOld},
		{err: errors.New("invalid character 'o' looking for beginning of value"), want: routing.CategoryParse},
		{err: errors.New("not an object"), want: routing.CategoryParse},
		{err: nil, want: ""},
	}
	for _, testCase := range cases {
		if got := routing.ErrorCategory(testCase.err); got != testCase.want {
			t.Errorf("ErrorCategory(%v) = %q, want %q", testCase.err, got, testCase.want)
		}
		// Every non-empty category is one of the five the spec allows, and none of
		// them can name a path.
		if got := routing.ErrorCategory(testCase.err); got != "" && !routing.IsLedgerCategory(got) {
			t.Errorf("category %q is outside the whitelist", got)
		}
		if strings.Contains(routing.ErrorCategory(testCase.err), "/") {
			t.Errorf("a category contains a path separator: %v", testCase.err)
		}
	}
}
