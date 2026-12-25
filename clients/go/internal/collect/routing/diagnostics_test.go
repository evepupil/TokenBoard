package routing_test

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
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

// TestWriteDiagnosticsTopModelsAreValidated pins the validation gate on its own, with
// the bad names first: the writer stops at twenty, so a fixture that appends them after
// thirty good names never reaches the branch and the test would pass with validation
// deleted entirely.
func TestWriteDiagnosticsTopModelsAreValidated(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)

	// Each of these must be dropped by validation itself, not by the cap.
	invalid := []string{
		strings.Repeat("x", 161), // over the 160-unit wire bound
		"two\nlines",             // a newline forges a line in a report
		"tab\there",              // a control character mid-name
		"bell\aaround",
		"   ", // blank after trim
	}
	// A leading U+2028 (LINE SEPARATOR) is Unicode space, so trimming removes it and
	// the name is usable: what lands must be the trimmed spelling that validation
	// judged, never the raw one.
	separatorCase := "\u2028line sep"

	diagnostics := routing.Diagnostics{TopModels: append(append([]string{}, invalid...),
		separatorCase, "deepseek-v4.1-flash", "  padded-ok  ")}
	if err := routing.WriteDiagnostics(stateDir, "https://x.example", diagnostics, false, now); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}

	file, raw := readDiagnostics(t, stateDir)
	stored := bucket(t, file, "https://x.example", "2026-12-23")
	want := []string{"line sep", "deepseek-v4.1-flash", "padded-ok"}
	if strings.Join(stored.TopModels, ",") != strings.Join(want, ",") {
		t.Errorf("persisted names: got %v, want %v", stored.TopModels, want)
	}
	for _, name := range stored.TopModels {
		if trimmed, ok := routing.ValidModelName(name); !ok || trimmed != name {
			t.Errorf("a name was persisted that validation did not return: %q", name)
		}
	}
	for _, rejected := range invalid {
		if rejected == "   " {
			continue // any JSON indentation would match a substring check
		}
		if containsName(stored.TopModels, rejected) {
			t.Errorf("a name that failed validation was persisted: %q", rejected)
		}
	}
	if containsName(stored.TopModels, separatorCase) {
		t.Errorf("the untrimmed spelling was stored instead of the judged one")
	}
	// The shapes that would corrupt a report must not be in the file at all.
	if strings.Contains(raw, strings.Repeat("x", 161)) || strings.Contains(raw, "two\\nlines") ||
		strings.Contains(raw, "\\t") || strings.Contains(raw, "\\a") {
		t.Errorf("a control-character name reached the file: %s", raw)
	}
}

// containsName reports whether any persisted entry carries the given text.
func containsName(names []string, text string) bool {
	for _, name := range names {
		if strings.Contains(name, text) {
			return true
		}
	}
	return false
}

func TestWriteDiagnosticsTopModelsCappedAtTwenty(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)

	names := make([]string, 0, 30)
	for i := 0; i < 30; i++ {
		names = append(names, fmt.Sprintf("model-%02d", i))
	}
	diagnostics := routing.Diagnostics{TopModels: names}
	if err := routing.WriteDiagnostics(stateDir, "https://x.example", diagnostics, false, now); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	file, _ := readDiagnostics(t, stateDir)
	stored := bucket(t, file, "https://x.example", "2026-12-23")
	if len(stored.TopModels) != 20 {
		t.Fatalf("top 20 truncation: got %d entries", len(stored.TopModels))
	}
	for i, name := range stored.TopModels {
		if want := fmt.Sprintf("model-%02d", i); name != want {
			t.Fatalf("the cap must keep the caller's order: entry %d is %q, want %q", i, name, want)
		}
	}
	if stored.TopModels[19] != "model-19" {
		t.Errorf("cap boundary: %q", stored.TopModels[19])
	}
}

// TestWriteDiagnosticsKeysAreClosed is the write side of the channel split: values are
// not the only leak surface, the keys are. A candidate root name used as a presence key
// (the likeliest mistake, since the index exposes RootName beside Presence and the spec
// prints them adjacently) must never reach the file, and neither may an invented counter
// spelling or an undeclared status boolean.
func TestWriteDiagnosticsKeysAreClosed(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	diagnostics := routing.Diagnostics{
		Counts: map[string]int{
			routing.CounterScanned: 4120,
			"would-rename":         7, // spec L62 names this spelling as wrong
			"priced->unpriced":     3,
		},
		Presence: map[string]routing.Presence{
			routing.LedgerMagpie:        routing.PresenceOK,
			routing.MagpieRootXDGConfig: routing.PresenceOK, // SetPresence(RootName, ...)
			"/home/user/.config/magpie": routing.PresenceOK,
		},
		Flags: map[string]bool{
			routing.FlagStateFull: true,
			"some-future-flag":    true,
		},
	}
	if err := routing.WriteDiagnostics(stateDir, "https://x.example", diagnostics, false, now); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	file, raw := readDiagnostics(t, stateDir)
	stored := bucket(t, file, "https://x.example", "2026-12-23")

	if stored.Counts[routing.CounterScanned] != 4120 {
		t.Errorf("a declared counter was dropped: %+v", stored.Counts)
	}
	for _, forbidden := range []string{"would-rename", "priced->unpriced"} {
		if _, ok := stored.Counts[forbidden]; ok {
			t.Errorf("an undeclared counter name was persisted: %s", forbidden)
		}
	}
	if len(stored.Presence) != 1 || stored.Presence[routing.LedgerMagpie] != "ok" {
		t.Errorf("presence keys must be the two ledger families: %+v", stored.Presence)
	}
	if len(stored.Flags) != 1 || !stored.Flags[routing.FlagStateFull] {
		t.Errorf("flag keys must be the declared status booleans: %+v", stored.Flags)
	}
	for _, forbidden := range []string{"xdg-config", "home-config", "appdata", "localappdata",
		"would-rename", "some-future-flag", "/home/user"} {
		if strings.Contains(raw, forbidden) {
			t.Errorf("a terminal-only or invented key reached the file: %s in %s", forbidden, raw)
		}
	}
}

// TestWriteDiagnosticsEndpointIsNormalizedOrigin closes the token hole. The repo's own
// endpoint gate checks scheme and host only, so a userinfo credential is a legal
// endpoint; the bucket key must be the origin, and no part of the credential may be
// persisted or printed.
func TestWriteDiagnosticsEndpointIsNormalizedOrigin(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	dirty := "https://user:SECRETTOKEN@tokenboard.example:443/base/ingest?x=1"

	if err := routing.WriteDiagnostics(stateDir, dirty, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 5},
	}, false, now); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	file, raw := readDiagnostics(t, stateDir)
	if _, ok := file.Endpoints["https://tokenboard.example"]; !ok {
		t.Fatalf("the bucket must be keyed by origin: %+v", file.Endpoints)
	}
	if _, ok := file.Endpoints[dirty]; ok {
		t.Errorf("the raw endpoint was used as a key")
	}
	for _, forbidden := range []string{"SECRETTOKEN", "user:", "/base/ingest", "x=1"} {
		if strings.Contains(raw, forbidden) {
			t.Errorf("%q leaked into the diagnostics file: %s", forbidden, raw)
		}
	}
	// One server, one bucket: the same origin in another spelling merges with it.
	if err := routing.WriteDiagnostics(stateDir, "https://tokenboard.example", routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 6},
	}, false, now.Add(time.Second)); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	merged, _ := readDiagnostics(t, stateDir)
	if len(merged.Endpoints) != 1 {
		t.Errorf("userinfo and path spellings forked the bucket: %+v", merged.Endpoints)
	}
	if got := bucket(t, merged, "https://tokenboard.example", "2026-12-23").Counts[routing.CounterScanned]; got != 6 {
		t.Errorf("merged bucket value: %d", got)
	}
}

// TestWriteDiagnosticsRejectsUnusableEndpoint: a value that is not an origin is refused
// without creating the file, and neither the returned error nor the one stderr line
// repeats it - it may itself be a credential.
func TestWriteDiagnosticsRejectsUnusableEndpoint(t *testing.T) {
	for _, bad := range []string{
		"tokenboard.example",
		"/home/user/.tokenboard",
		"SECRETTOKEN@tokenboard.example",
		"//tokenboard.example",
	} {
		stateDir := t.TempDir()
		stderr := captureStderr(t, func() error {
			return routing.WriteDiagnostics(stateDir, bad, routing.Diagnostics{
				Counts: map[string]int{routing.CounterScanned: 1},
			}, false, time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC))
		})
		if _, err := os.Stat(filepath.Join(stateDir, diagnosticsFileName)); !os.IsNotExist(err) {
			t.Errorf("an unusable endpoint still wrote the file: %q (%v)", bad, err)
		}
		if strings.Contains(stderr, bad) || strings.Contains(stderr, "SECRETTOKEN") {
			t.Errorf("stderr echoed the endpoint: %q", stderr)
		}
		assertOnlyCategoryLine(t, stderr)
	}
}

// TestWriteDiagnosticsEmptyEndpointIsTheEmptyBucket covers the pass-through half of the
// partition-key rule: an explicitly empty endpoint has one documented home, so it is
// written rather than refused. An empty report is never written at all, and never
// speaks, whatever endpoint it carries.
func TestWriteDiagnosticsEmptyEndpointIsTheEmptyBucket(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	if err := routing.WriteDiagnostics(stateDir, "", routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 3},
	}, false, now); err != nil {
		t.Fatalf("an explicitly empty endpoint must be accepted: %v", err)
	}
	file, _ := readDiagnostics(t, stateDir)
	if got := bucket(t, file, "", "2026-12-23").Counts[routing.CounterScanned]; got != 3 {
		t.Errorf("empty-bucket counts: %d", got)
	}

	// Nothing to report: no file, no stderr, even beside an unusable endpoint.
	quiet := t.TempDir()
	stderr := captureStderr(t, func() error {
		return routing.WriteDiagnostics(quiet, "SECRETTOKEN@broken", routing.Diagnostics{}, false, now)
	})
	if stderr != "" {
		t.Errorf("an empty round printed %q", stderr)
	}
	if _, err := os.Stat(filepath.Join(quiet, diagnosticsFileName)); !os.IsNotExist(err) {
		t.Errorf("an empty round created the file: %v", err)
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

// TestWriteDiagnosticsKeepsTheOtherStagesKeys is the bucket-level form of the design's
// promise that a cap stop stays externally visible (round 38, T-D c): both stages file
// into the same endpoint/run-date bucket, each producing only its own subset of keys,
// so a write must merge per key. The stage-1 daily mount that runs later the same day
// may not delete the stage-2-only counters (state-full, lock-busy, pinned) or flags -
// that erasure lands exactly when an operator needs the evidence. The reverse order
// must also hold: the counters a later round does produce take its new values, not the
// stale ones, and the "equal means no write" short circuit judges the merged bucket.
func TestWriteDiagnosticsKeepsTheOtherStagesKeys(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)
	endpoint := "https://tokenboard.example"

	// A stage-2 sync round files the rename-only keys beside its own entry counters.
	if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
		Counts: map[string]int{
			routing.CounterScanned:   8,
			routing.CounterJoinHit:   6,
			routing.CounterStateFull: 1,
			routing.CounterLockBusy:  2,
			routing.CounterPinned:    3,
		},
		Flags:    map[string]bool{routing.FlagStateFull: true, routing.FlagBoundsReconstructed: true},
		Presence: map[string]routing.Presence{routing.LedgerMagpie: routing.PresenceOK},
	}, false, now); err != nil {
		t.Fatalf("stage-2 write: %v", err)
	}

	// The stage-1 mount writing later the same day updates its own counters and must
	// not replace the whole bucket.
	if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 4120, routing.CounterJoinHit: 4051},
		Presence: map[string]routing.Presence{
			routing.LedgerMagpie:   routing.PresenceOK,
			routing.LedgerCCSwitch: routing.PresenceAbsent,
		},
	}, false, now.Add(4*time.Hour)); err != nil {
		t.Fatalf("stage-1 write: %v", err)
	}
	file, _ := readDiagnostics(t, stateDir)
	stored := bucket(t, file, endpoint, "2026-12-23")
	if stored.Counts[routing.CounterScanned] != 4120 || stored.Counts[routing.CounterJoinHit] != 4051 {
		t.Errorf("stage 1's own counters must take effect: %+v", stored.Counts)
	}
	if stored.Counts[routing.CounterStateFull] != 1 || stored.Counts[routing.CounterLockBusy] != 2 ||
		stored.Counts[routing.CounterPinned] != 3 {
		t.Errorf("the stage-2-only keys did not survive the stage-1 write: %+v", stored.Counts)
	}
	if !stored.Flags[routing.FlagStateFull] || !stored.Flags[routing.FlagBoundsReconstructed] {
		t.Errorf("the stage-2 status flags were wiped: %+v", stored.Flags)
	}
	if stored.Presence[routing.LedgerCCSwitch] != "absent" {
		t.Errorf("the presence this round produced did not land: %+v", stored.Presence)
	}

	// Replaying the same stage-1 round must still read as "no change": the merge keeps
	// the bucket equal, so the file stays byte for byte alone.
	_, settled := readDiagnostics(t, stateDir)
	if err := routing.WriteDiagnostics(stateDir, endpoint, routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 4120, routing.CounterJoinHit: 4051},
		Presence: map[string]routing.Presence{
			routing.LedgerMagpie:   routing.PresenceOK,
			routing.LedgerCCSwitch: routing.PresenceAbsent,
		},
	}, false, now.Add(5*time.Hour)); err != nil {
		t.Fatalf("stage-1 replay: %v", err)
	}
	_, replayed := readDiagnostics(t, stateDir)
	if settled != replayed {
		t.Errorf("a round that changes nothing rewrote the file:\n%s\n---\n%s", settled, replayed)
	}

	// Reverse order: stage 2 runs later. Its scanned/join-hit are new values and must
	// not be polluted by the earlier stage-1 numbers, while its error categories land.
	reverse := t.TempDir()
	if err := routing.WriteDiagnostics(reverse, endpoint, routing.Diagnostics{
		Counts:    map[string]int{routing.CounterScanned: 4120, routing.CounterJoinHit: 4051, routing.CounterAmbiguous: 3},
		Presence:  map[string]routing.Presence{routing.LedgerMagpie: routing.PresenceOK},
		TopModels: []string{"deepseek-v4.1-flash"},
	}, false, now); err != nil {
		t.Fatalf("stage-1 first write: %v", err)
	}
	if err := routing.WriteDiagnostics(reverse, endpoint, routing.Diagnostics{
		Counts:   map[string]int{routing.CounterScanned: 9, routing.CounterJoinHit: 4, routing.CounterRenamed: 7},
		Presence: map[string]routing.Presence{routing.LedgerMagpie: routing.PresenceUnreadable},
		Errors:   []error{errors.New("open /Users/x/.config/magpie/usage.jsonl: permission denied")},
	}, false, now.Add(time.Hour)); err != nil {
		t.Fatalf("stage-2 later write: %v", err)
	}
	file, _ = readDiagnostics(t, reverse)
	stored = bucket(t, file, endpoint, "2026-12-23")
	if stored.Counts[routing.CounterScanned] != 9 || stored.Counts[routing.CounterJoinHit] != 4 {
		t.Errorf("stage 2 must deliver its own entry counters, got %+v", stored.Counts)
	}
	if stored.Counts[routing.CounterRenamed] != 7 {
		t.Errorf("the rename counter did not land: %+v", stored.Counts)
	}
	if stored.Presence[routing.LedgerMagpie] != "unreadable" {
		t.Errorf("the presence this round produced must overwrite: %+v", stored.Presence)
	}
	if len(stored.Errors) != 1 || stored.Errors[0] != routing.CategoryPermission {
		t.Errorf("the new error category did not land: %+v", stored.Errors)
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

// TestWriteDiagnosticsPrunesUndatedKeys: retention compares day keys as strings, so a
// key that merely sorts after "2026-.." (damage, or someone's edit) would live in the
// file forever. Every day key must parse as a date or go.
func TestWriteDiagnosticsPrunesUndatedKeys(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	planted := `{
  "version": 1,
  "lastWriteAt": "2020-01-01T00:00:00Z",
  "endpoints": {
    "https://x.example": {
      "9999-99-99": {"updatedAt": "2020-01-01T00:00:00Z", "counts": {"scanned": 1}},
      "somewhere": {"updatedAt": "2020-01-01T00:00:00Z", "counts": {"scanned": 2}},
      "2020-01-01": {"updatedAt": "2020-01-01T00:00:00Z", "counts": {"scanned": 3}}
    }
  }
}
`
	if err := os.WriteFile(filepath.Join(stateDir, diagnosticsFileName), []byte(planted), 0o600); err != nil {
		t.Fatalf("plant: %v", err)
	}
	if err := routing.WriteDiagnostics(stateDir, "https://x.example", routing.Diagnostics{
		Counts: map[string]int{routing.CounterScanned: 9},
	}, false, time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	file, _ := readDiagnostics(t, stateDir)
	days := file.Endpoints["https://x.example"]
	for _, key := range []string{"9999-99-99", "somewhere", "2020-01-01"} {
		if _, ok := days[key]; ok {
			t.Errorf("a key that is not a usable run date survived: %q (%v)", key, days)
		}
	}
	if _, ok := days["2026-12-23"]; !ok {
		t.Errorf("the new bucket is missing: %+v", days)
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
	stderr := captureStderr(t, func() error {
		return routing.WriteDiagnostics("", "https://x", routing.Diagnostics{
			Counts: map[string]int{routing.CounterScanned: 1},
		}, false, time.Date(2026, 12, 23, 10, 0, 0, 0, time.UTC))
	})
	if !strings.Contains(stderr, failureLine) {
		t.Errorf("the failure was not reported on stderr")
	}
	assertOnlyCategoryLine(t, stderr)
	if strings.Contains(stderr, "https://x") || filepath.IsAbs(strings.TrimSpace(stderr)) {
		t.Errorf("stderr carried the endpoint or a path: %q", stderr)
	}
	if _, statErr := os.Stat(filepath.Join(cwd, diagnosticsFileName)); !os.IsNotExist(statErr) {
		t.Errorf("a file was written into the working directory: %v", statErr)
	}
}

// failureLine = the writer's one fixed sentence, in the same spelling the code prints.
const failureLine = "tokenboard: routing diagnostics write failed ("

// assertOnlyCategoryLine requires stderr to be exactly one line: the fixed sentence and
// nothing else but a whitelisted category in parentheses. The design lets a failed
// diagnostic write speak once, because this output lands in logs people paste into
// issues, so "no path" is not enough - there must be no detail at all beyond the
// category.
func assertOnlyCategoryLine(t *testing.T, stderr string) {
	t.Helper()
	trimmed := strings.TrimSuffix(stderr, "\n")
	if strings.Contains(trimmed, "\n") {
		t.Fatalf("stderr is more than one line: %q", stderr)
	}
	if !strings.HasPrefix(trimmed, failureLine) || !strings.HasSuffix(trimmed, ")") {
		t.Fatalf("stderr is not the fixed line: %q", stderr)
	}
	category := strings.TrimSuffix(strings.TrimPrefix(trimmed, failureLine), ")")
	if !routing.IsLedgerCategory(category) {
		t.Errorf("stderr carries %q, which is not one of the five categories", category)
	}
}

// captureStderr runs fn with os.Stderr redirected and returns what was written. The
// writer's failure channel is exactly one line, so a test has to see it to prove it
// carries no path and no endpoint.
func captureStderr(t *testing.T, fn func() error) string {
	t.Helper()
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatalf("pipe: %v", err)
	}
	saved := os.Stderr
	os.Stderr = writer
	callErr := fn()
	os.Stderr = saved
	closeErr := writer.Close()
	if closeErr != nil {
		t.Fatalf("close pipe: %v", closeErr)
	}
	done := make(chan string, 1)
	go func() {
		data, _ := io.ReadAll(reader)
		done <- string(data)
	}()
	select {
	case out := <-done:
		_ = reader.Close()
		if callErr != nil && strings.TrimSpace(out) == "" {
			t.Errorf("a failed write printed nothing: %v", callErr)
		}
		return out
	case <-time.After(2 * time.Second):
		t.Fatalf("stderr capture timed out")
		return ""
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

// TestDiagnosticsHasLedgerEvidence pins the stage-1 day gate's reader (final
// review C1): evidence means `ok` or `unreadable` for either ledger family on
// this endpoint's bucket for this run date; both-`absent` is not evidence; every
// uncertain read answers "no evidence" so the mount re-detects instead of going
// silent. The endpoint arrives through the writer's partition key, so the same
// server with and without userinfo resolves to the same bucket.
func TestDiagnosticsHasLedgerEvidence(t *testing.T) {
	endpoint := "https://tokenboard.example"
	now := time.Date(2026, 12, 24, 16, 30, 0, 0, time.UTC)

	writeRound := func(t *testing.T, stateDir string, at time.Time, magpie, ccSwitch routing.Presence) {
		t.Helper()
		d := routing.NewDiagnostics()
		d.SetPresence(routing.LedgerMagpie, magpie)
		d.SetPresence(routing.LedgerCCSwitch, ccSwitch)
		if err := routing.WriteDiagnostics(stateDir, endpoint, *d, false, at); err != nil {
			t.Fatalf("seed round: %v", err)
		}
	}

	t.Run("no file is no evidence", func(t *testing.T) {
		stateDir := t.TempDir()
		got, err := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now)
		if got {
			t.Fatal("a machine that never detected must not look evidenced")
		}
		if err == nil {
			t.Error("the error should still tell the caller the file was missing (the gate ignores it by design)")
		}
		// A caller told to use the error to tell "no bucket" from "unreadable
		// file" must not be handed the state directory: every error this file
		// emits is filename-only, the same shape the write failures take.
		if err != nil && strings.Contains(err.Error(), stateDir) {
			t.Errorf("the read error leaked the state directory path: %v", err)
		}
	})

	t.Run("damaged file is no evidence", func(t *testing.T) {
		stateDir := t.TempDir()
		if err := os.WriteFile(filepath.Join(stateDir, diagnosticsFileName), []byte("{ not json"), 0o600); err != nil {
			t.Fatal(err)
		}
		if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now); got {
			t.Fatal("a file that will not parse must re-run detection, not gate on it")
		}
	})

	t.Run("unknown version is no evidence", func(t *testing.T) {
		stateDir := t.TempDir()
		payload := []byte(`{"version":2,"lastWriteAt":"2026-12-24T16:30:00Z","endpoints":{}}` + "\n")
		if err := os.WriteFile(filepath.Join(stateDir, diagnosticsFileName), payload, 0o600); err != nil {
			t.Fatal(err)
		}
		if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now); got {
			t.Fatal("a version this reader does not know must not silence the mount")
		}
	})

	t.Run("both absent is no evidence", func(t *testing.T) {
		stateDir := t.TempDir()
		writeRound(t, stateDir, now, routing.PresenceAbsent, routing.PresenceAbsent)
		got, err := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now)
		if got {
			t.Fatal("the absent-exception day must stay re-runnable (spec L63 + C1 rule)")
		}
		if err != nil {
			t.Errorf("a readable evidenced-free file must not report an error: %v", err)
		}
	})

	t.Run("ok evidence on either family", func(t *testing.T) {
		for _, pair := range [][2]routing.Presence{
			{routing.PresenceOK, routing.PresenceAbsent},
			{routing.PresenceAbsent, routing.PresenceOK},
			{routing.PresenceUnreadable, routing.PresenceAbsent},
			{routing.PresenceAbsent, routing.PresenceUnreadable},
		} {
			stateDir := t.TempDir()
			writeRound(t, stateDir, now, pair[0], pair[1])
			if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now); !got {
				t.Errorf("presence magpie=%s cc-switch=%s must count as evidence", pair[0], pair[1])
			}
		}
	})

	t.Run("evidence is keyed to the run date", func(t *testing.T) {
		stateDir := t.TempDir()
		writeRound(t, stateDir, now.AddDate(0, 0, -1), routing.PresenceOK, routing.PresenceOK)
		if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now); got {
			t.Fatal("yesterday's evidence must not gate today")
		}
		if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now.AddDate(0, 0, -1)); !got {
			t.Fatal("the day that holds the evidence must be the day that gates")
		}
	})

	t.Run("other endpoint does not gate", func(t *testing.T) {
		stateDir := t.TempDir()
		writeRound(t, stateDir, now, routing.PresenceOK, routing.PresenceOK)
		if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, "https://other.example", now); got {
			t.Fatal("evidence for one server must not silence detection for another")
		}
	})

	t.Run("userinfo folds onto the same bucket", func(t *testing.T) {
		stateDir := t.TempDir()
		writeRound(t, stateDir, now, routing.PresenceOK, routing.PresenceAbsent)
		// The writer filed this under the bare origin; the gate must find the
		// same bucket for a spelling that carries credentials, exactly the way
		// WriteDiagnostics merges them (and never stores the token).
		if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, "https://user:tok@tokenboard.example/ingest", now); !got {
			t.Fatal("the gate must read through the writer's partition key, not the raw endpoint")
		}
	})

	t.Run("presence outside the writer's words is no evidence", func(t *testing.T) {
		stateDir := t.TempDir()
		payload := []byte(`{"version":1,"lastWriteAt":"2026-12-24T16:30:00Z","endpoints":{"https://tokenboard.example":{"2026-12-24":{"updatedAt":"2026-12-24T16:30:00Z","presence":{"magpie":"installed-ok","cc-switch":""}}}}}` + "\n")
		if err := os.WriteFile(filepath.Join(stateDir, diagnosticsFileName), payload, 0o600); err != nil {
			t.Fatal(err)
		}
		if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now); got {
			t.Fatal("hand-edited presence words must not gate the mount")
		}
	})

	t.Run("run date folds exactly like the writer", func(t *testing.T) {
		// One instant, two calendars: Asia/Shanghai is already the next day. The
		// bucket lives under the writer's UTC date, and the gate must find it at
		// the same instant no matter where the caller's clock sits.
		stateDir := t.TempDir()
		writeRound(t, stateDir, now, routing.PresenceOK, routing.PresenceAbsent)
		shanghai, err := time.LoadLocation("Asia/Shanghai")
		if err != nil {
			t.Fatal(err)
		}
		if got, _ := routing.DiagnosticsHasLedgerEvidence(stateDir, endpoint, now.In(shanghai)); !got {
			t.Fatal("the gate must use the writer's run-date folding, not the caller's zone")
		}
	})
}
