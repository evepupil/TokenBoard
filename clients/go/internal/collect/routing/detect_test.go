package routing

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

	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// Stage 1 is a pure read-only bypass: it joins the two gateway ledgers against
// the Claude entries a caller hands it, prices every hypothetical rename with
// the same catalogue helpers stage 2 uses, and emits counters plus the
// terminal-only fields. These tests pin the counter units (entry vs message id
// vs class), the three-state presence words, the terminal block shape and the
// fact that nothing except the diagnostics writer ever touches disk.

func detectFlatRates(input, output, cacheRead, cacheCreate float64) nativepricing.CorpusModel {
	return nativepricing.CorpusModel{
		Input:       input,
		Output:      output,
		CacheRead:   cacheRead,
		CacheCreate: cacheCreate,
	}
}

func detectCorpus(rows map[string]nativepricing.CorpusModel) *nativepricing.Corpus {
	return &nativepricing.Corpus{
		Models:         rows,
		ExactOnlyNames: map[string]bool{},
		ContextLimits:  map[string]int64{},
	}
}

// detectEnv answers every configuration key MagpieRootCandidates probes - it replies
// to XDG_CONFIG_HOME, APPDATA and LOCALAPPDATA with the same directory on every
// platform, and each platform's branch of that table reads only its own keys. That
// makes candidate 0 the fixture's filepath.Join(xdg, "magpie") on both platforms, so
// the ledger a fixture writes is the ledger the loader reads. The candidate NAME is
// not the same on both platforms, so assertions that print it take it from
// detectMagpieRootName instead of spelling one platform's word.
func detectEnv(xdg string) func(string) string {
	return func(key string) string {
		switch key {
		case "XDG_CONFIG_HOME", "APPDATA", "LOCALAPPDATA":
			return xdg
		}
		return ""
	}
}

// detectMagpieRootName is the loader's own first candidate name for a fixture that
// points every configuration key at xdg: read from MagpieRootCandidates rather than
// restated here, so the fixture and the loader cannot disagree about which root the
// run will report.
func detectMagpieRootName(home, xdg string) string {
	return MagpieRootCandidates(runtime.GOOS, home, detectEnv(xdg))[0].Name
}

// detectMagpieRow is one magpie ledger record. req == "" omits the req key so a
// test can exercise the req-missing branch instead of writing an empty string.
func detectMagpieRow(at time.Time, responseID, req, model, served, agent string) map[string]any {
	row := map[string]any{
		"t":           at.Format(time.RFC3339Nano),
		"agent":       agent,
		"provider":    "uplink",
		"model":       model,
		"served":      served,
		"response_id": responseID,
		"in":          1000,
		"out":         200,
		"cache_read":  4000,
		"cache_write": 500,
		"status":      200,
	}
	if req != "" {
		row["req"] = req
	}
	return row
}

func detectWriteMagpie(t *testing.T, dir string, rows []map[string]any) string {
	t.Helper()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir magpie: %v", err)
	}
	lines := make([]string, 0, len(rows))
	for _, row := range rows {
		encoded, err := json.Marshal(row)
		if err != nil {
			t.Fatalf("marshal magpie row: %v", err)
		}
		lines = append(lines, string(encoded))
	}
	path := filepath.Join(dir, "usage.jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatalf("write magpie ledger: %v", err)
	}
	return path
}

func detectWriteCCSwitch(t *testing.T, home string, rows []ccSwitchRow) string {
	t.Helper()
	dir := filepath.Join(home, ".cc-switch")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir cc-switch: %v", err)
	}
	path := filepath.Join(dir, CCSwitchDatabaseName)
	writeCCSwitchDB(t, path, everyColumn(), rows)
	if err := os.Chmod(path, 0o600); err != nil {
		t.Fatalf("chmod cc-switch: %v", err)
	}
	return path
}

func detectLoadOptions(home, xdg string) LoadOptions {
	return LoadOptions{
		HomeDir: home,
		Env:     detectEnv(xdg),
		Since:   ccSwitchDay.Add(-6 * time.Hour),
		Now:     ccSwitchDay,
	}
}

func detectEntry(messageID, model string) DetectEntry {
	return DetectEntry{
		MessageID:   messageID,
		Model:       model,
		UsageDate:   "2026-12-20",
		TimestampMs: ccSwitchDay.Add(-2 * time.Hour).UnixMilli(),
	}
}

type detectExample struct {
	home   string
	xdg    string
	opts   DetectOptions
	corpus *nativepricing.Corpus
}

func detectExampleFixture(t *testing.T) detectExample {
	t.Helper()
	t.Setenv(nativepricing.ModelAliasesEnv, "")
	anchor := ccSwitchDay.Add(-2 * time.Hour)
	home := t.TempDir()
	xdg := t.TempDir()

	magpieRows := []map[string]any{
		detectMagpieRow(anchor, "msg_rename", "alias-rename", "real-target", "served-low", "claude"),
		detectMagpieRow(anchor, "msg_noop", "alias-twin", "twin-target", "", "claude"),
		detectMagpieRow(anchor, "msg_p2u", "alias-priced", "unpriced-member", "", "claude"),
		detectMagpieRow(anchor, "msg_u2p", "unpriced-alias", "real-target", "", "claude-code"),
		detectMagpieRow(anchor, "msg_group", "group/g1", "real-target", "", "claude"),
		detectMagpieRow(anchor, "msg_reqmissing", "", "real-target", "", "claude"),
		detectMagpieRow(anchor, "msg_conflict", "alias-conflict", "real-target", "", "claude"),
		detectMagpieRow(anchor, "msg_ambiguous", "alias-rename", "real-target", "", "claude"),
		detectMagpieRow(anchor, "msg_ambiguous", "alias-rename", "real-target", "", "claude"),
		detectMagpieRow(anchor, "msg_invalid", "alias-invalid", strings.Repeat("x", 161), "", "claude"),
	}
	detectWriteMagpie(t, filepath.Join(xdg, "magpie"), magpieRows)

	ccRows := []ccSwitchRow{
		proxyRow("session:msg_conflict", "cc-target", at(-2*time.Hour)),
		proxyRow("session:msg_cc", "real-target", at(-2*time.Hour)),
	}
	badSemantics := proxyRow("session:msg_bad_sem", "real-target", at(-2*time.Hour))
	badSemantics["input_token_semantics"] = int64(1)
	ccRows = append(ccRows,
		badSemantics,
		proxyRow("session:msg_col:collision:x", "real-target", at(-2*time.Hour)),
		proxyRow("session:claude:anthropic:msg_scoped", "real-target", at(-2*time.Hour)),
	)
	detectWriteCCSwitch(t, home, ccRows)

	corpus := detectCorpus(map[string]nativepricing.CorpusModel{
		"alias-rename":   detectFlatRates(4e-5, 4e-5, 0, 0),
		"real-target":    detectFlatRates(1e-5, 1e-5, 0, 0),
		"served-low":     detectFlatRates(5e-6, 5e-6, 0, 0),
		"alias-twin":     detectFlatRates(2.5e-5, 2.5e-5, 0, 0),
		"twin-target":    detectFlatRates(2.5e-5, 2.5e-5, 0, 0),
		"alias-priced":   detectFlatRates(3e-5, 3e-5, 0, 0),
		"alias-req":      detectFlatRates(3.5e-5, 3.5e-5, 0, 0),
		"alias-conflict": detectFlatRates(4.5e-5, 4.5e-5, 0, 0),
		"cc-target":      detectFlatRates(3e-6, 3e-6, 0, 0),
		"alias-cc":       detectFlatRates(1.5e-5, 1.5e-5, 0, 0),
		"group/g1":       detectFlatRates(1e-5, 1e-5, 0, 0),
		"alias-invalid":  detectFlatRates(5e-5, 5e-5, 0, 0),
	})

	entries := []DetectEntry{
		detectEntry("msg_rename", "alias-rename"),
		detectEntry("msg_noop", "alias-twin"),
		detectEntry("msg_p2u", "alias-priced"),
		detectEntry("msg_u2p", "unpriced-alias"),
		detectEntry("msg_group", "group/g1"),
		detectEntry("", "alias-rename"),
		detectEntry("msg_reqmissing", "alias-req"),
		detectEntry("msg_conflict", "alias-conflict"),
		detectEntry("msg_conflict", "alias-conflict"),
		detectEntry("msg_ambiguous", "alias-rename"),
		{MessageID: "msg_advisor", Model: "alias-rename", UsageDate: "2026-12-20", TimestampMs: anchor.UnixMilli(), Skippable: true},
		detectEntry("msg_cc", "alias-cc"),
		detectEntry("msg_invalid", "alias-invalid"),
	}

	return detectExample{
		home: home,
		xdg:  xdg,
		opts: DetectOptions{
			LoadOptions:    detectLoadOptions(home, xdg),
			DetectTerminal: true,
			Entries:        entries,
			Corpus:         corpus,
		},
		corpus: corpus,
	}
}

// TestDetectExampleCountersUnitsAndTerminalFields is the stage-1 example block:
// every counter lives on the right line with the right unit, the terminal-only
// fields (ids, proxy-rows, agent distribution, roots, top-unpriced) are
// present only where the design puts them, and the stage-2-only counters have
// no place in a stage-1 report.
func TestDetectExampleCountersUnitsAndTerminalFields(t *testing.T) {
	fixture := detectExampleFixture(t)
	diag, term, err := Detect(t.Context(), fixture.opts)
	if err != nil {
		t.Fatalf("Detect error = %v, want nil (ledger problems belong in diagnostics)", err)
	}

	wantCounts := map[string]int{
		CounterScanned:           13,
		CounterJoinHit:           9,
		CounterAmbiguous:         1,
		CounterNoMsgID:           1,
		CounterNameInvalid:       1,
		CounterReqMissing:        1,
		CounterNoopSamePrice:     1,
		CounterRenamed:           6,
		CounterPricedToUnpriced:  1,
		CounterUnpricedToPriced:  1,
		CounterGroupName:         1,
		CounterConflict:          1,
		CounterSemanticsMismatch: 1,
		CounterCollisionSkipped:  1,
		CounterScopedSkipped:     1,
	}
	for name, want := range wantCounts {
		if got := diag.Counts[name]; got != want {
			t.Errorf("count %s = %d, want %d (all: %v)", name, got, want, diag.Counts)
		}
	}
	for _, name := range []string{CounterLockBusy, CounterPinned, CounterPinnedOrphan, CounterOrphanSkipped, CounterRetired, CounterBelowBound, CounterClassConflict, CounterSharedID, CounterStateMissing, CounterStateLost, CounterStateUnreadable, CounterStateUnwritable, CounterStateFull} {
		if got := diag.Counts[name]; got != 0 {
			t.Errorf("stage-1 report must not carry stage-2 counter %s, got %d", name, got)
		}
	}
	if diag.Presence[LedgerMagpie] != PresenceOK || diag.Presence[LedgerCCSwitch] != PresenceOK {
		t.Errorf("presence = %v, want both ok", diag.Presence)
	}
	if len(diag.Errors) != 0 {
		t.Errorf("unexpected diagnostics errors: %v", diag.Errors)
	}

	// The root word is the loader's first candidate for this fixture, which is
	// "xdg-config" on POSIX and "appdata" on Windows: read from the same table the
	// loader walks rather than hardcoded, so the line stays exact on both platforms.
	magpieRoot := detectMagpieRootName(fixture.home, fixture.xdg)
	wantTerminal := strings.Join([]string{
		fmt.Sprintf("magpie=ok(%s) ids=8 cc-switch=ok(default) proxy-rows=5", magpieRoot),
		"  claude scanned 13 | join-hit 9 | ambiguous 1 | no-msgid 1 | req-missing 1",
		"  renamed 6 | noop-same-price 1 | priced-to-unpriced 1 | unpriced-to-priced 1 | group-name 1",
		"  conflict 1 | ledger-truncated 0 | ledger-budget 0 | target-choice-price-delta 1 (avg 2.0x)",
		fmt.Sprintf("  [仅终端，不落盘] agent=[claude:6,claude-code:1] · roots=magpie:%s,cc-switch:default", magpieRoot),
		"  [仅终端，不落盘] top-unpriced=[unpriced-member:1]",
	}, "\n") + "\n"
	if got := term.Format(); got != wantTerminal {
		t.Errorf("terminal output mismatch\n got:\n%s\nwant:\n%s", got, wantTerminal)
	}
	for _, forbidden := range []string{"would-rename", "priced->unpriced", "rows sampled", "installed-ok", "found("} {
		if strings.Contains(term.Format(), forbidden) {
			t.Errorf("terminal contains forbidden spelling %q:\n%s", forbidden, term.Format())
		}
	}
	if term.IDs != 8 || term.ProxyRows != 5 {
		t.Errorf("terminal ids/proxy-rows = %d/%d, want 8/5", term.IDs, term.ProxyRows)
	}
	if len(term.TopUnpriced) != 1 || term.TopUnpriced[0].Model != "unpriced-member" || term.TopUnpriced[0].Count != 1 {
		t.Errorf("top-unpriced = %+v", term.TopUnpriced)
	}
	if len(diag.TopModels) != 1 || diag.TopModels[0] != "unpriced-member" {
		t.Errorf("diagnostics top models = %v", diag.TopModels)
	}
}

// TestDetectThreeStates pins the three presence words and the CC Switch
// proxy-rows terminal field, including the enable_logging=0 shape: an empty
// table is ok, not absent and not unreadable.
func TestDetectThreeStates(t *testing.T) {
	t.Run("absent", func(t *testing.T) {
		home := t.TempDir()
		opts := DetectOptions{
			LoadOptions:    detectLoadOptions(home, ""),
			DetectTerminal: true,
			Corpus:         detectCorpus(map[string]nativepricing.CorpusModel{}),
		}
		diag, term, err := Detect(t.Context(), opts)
		if err != nil {
			t.Fatalf("Detect error = %v", err)
		}
		if diag.Presence[LedgerMagpie] != PresenceAbsent || diag.Presence[LedgerCCSwitch] != PresenceAbsent {
			t.Fatalf("presence = %v, want both absent", diag.Presence)
		}
		if diag.Counts[CounterLedgerAbsent] != 2 || diag.Counts[CounterLedgerUnreadable] != 0 {
			t.Errorf("ledger absent/unreadable = %d/%d, want 2/0", diag.Counts[CounterLedgerAbsent], diag.Counts[CounterLedgerUnreadable])
		}
		want := strings.Join([]string{
			"magpie=absent ids=0 cc-switch=absent",
			"  claude scanned 0 | join-hit 0 | ambiguous 0 | no-msgid 0 | req-missing 0",
			"  renamed 0 | noop-same-price 0 | priced-to-unpriced 0 | unpriced-to-priced 0 | group-name 0",
			"  conflict 0 | ledger-truncated 0 | ledger-budget 0 | target-choice-price-delta 0",
			"  [仅终端，不落盘] agent=[] · roots=none",
		}, "\n") + "\n"
		if got := term.Format(); got != want {
			t.Errorf("absent terminal mismatch\n got:\n%s\nwant:\n%s", got, want)
		}
	})

	t.Run("ok with logging disabled", func(t *testing.T) {
		t.Setenv(nativepricing.ModelAliasesEnv, "")
		home := t.TempDir()
		detectWriteCCSwitch(t, home, nil)
		opts := DetectOptions{
			LoadOptions:    detectLoadOptions(home, ""),
			DetectTerminal: true,
			Corpus:         detectCorpus(map[string]nativepricing.CorpusModel{}),
		}
		diag, term, err := Detect(t.Context(), opts)
		if err != nil {
			t.Fatalf("Detect error = %v", err)
		}
		if diag.Presence[LedgerCCSwitch] != PresenceOK {
			t.Fatalf("cc-switch presence = %q, want ok", diag.Presence[LedgerCCSwitch])
		}
		if diag.Presence[LedgerMagpie] != PresenceAbsent {
			t.Fatalf("magpie presence = %q, want absent", diag.Presence[LedgerMagpie])
		}
		if term.ProxyRows != 0 {
			t.Errorf("proxy-rows = %d, want 0", term.ProxyRows)
		}
		if diag.Counts[CounterLedgerAbsent] != 1 || diag.Counts[CounterLedgerUnreadable] != 0 || diag.Counts[CounterLedgerTruncated] != 0 {
			t.Errorf("absent/unreadable/truncated = %v", diag.Counts)
		}
		if got := term.Format(); !strings.Contains(got, "cc-switch=ok(default) proxy-rows=0") {
			t.Errorf("terminal missing ok/proxy-rows=0 line:\n%s", got)
		}
		if got := strings.Join(term.Roots, ","); got != "cc-switch:default" {
			t.Errorf("roots = %q, want cc-switch:default", got)
		}
	})

	t.Run("unreadable", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("owner/mode guard is not expressible on Windows")
		}
		t.Setenv(nativepricing.ModelAliasesEnv, "")
		home := t.TempDir()
		dbPath := detectWriteCCSwitch(t, home, []ccSwitchRow{
			proxyRow("session:msg_any", "real-target", at(-time.Hour)),
		})
		if err := os.Chmod(dbPath, 0o644); err != nil {
			t.Fatalf("chmod cc-switch: %v", err)
		}
		opts := DetectOptions{
			LoadOptions:    detectLoadOptions(home, ""),
			DetectTerminal: true,
			Corpus:         detectCorpus(map[string]nativepricing.CorpusModel{}),
		}
		diag, term, err := Detect(t.Context(), opts)
		if err != nil {
			t.Fatalf("Detect error = %v, want nil", err)
		}
		if diag.Presence[LedgerCCSwitch] != PresenceUnreadable {
			t.Fatalf("cc-switch presence = %q, want unreadable", diag.Presence[LedgerCCSwitch])
		}
		if diag.Counts[CounterLedgerUnreadable] != 1 || diag.Counts[CounterLedgerOwnerMismatch] != 1 {
			t.Errorf("unreadable/owner-mismatch = %v", diag.Counts)
		}
		if len(diag.Errors) != 1 || ErrorCategory(diag.Errors[0]) != CategoryPermission {
			t.Errorf("errors = %v (categories %v), want one permission error", diag.Errors, errorCategories(diag.Errors))
		}
		if got := term.Format(); !strings.Contains(got, "cc-switch=unreadable(default)") {
			t.Errorf("terminal missing unreadable presence:\n%s", got)
		}
	})
}

func errorCategories(errs []error) []string {
	out := make([]string, 0, len(errs))
	for _, err := range errs {
		out = append(out, ErrorCategory(err))
	}
	return out
}

// TestDetectInjectedLedgerFailureKeepsReporting pins the failure isolation
// boundary: a loader error is a diagnostic, never a return error, and the
// loader's counters (ledger-truncated, semantics-mismatch, collision-skipped,
// scoped-skipped, ...) travel intact. req-missing is an entry-level counter in
// the join, so the loader's row-level count must not double it.
func TestDetectInjectedLedgerFailureKeepsReporting(t *testing.T) {
	t.Setenv(nativepricing.ModelAliasesEnv, "")
	corpus := detectCorpus(map[string]nativepricing.CorpusModel{
		"alias-rename": detectFlatRates(4e-5, 4e-5, 0, 0),
		"real-target":  detectFlatRates(1e-5, 1e-5, 0, 0),
	})
	secretPath := "/Users/alice/secret/.config/magpie/usage.jsonl"
	opts := DetectOptions{
		LoadOptions:    LoadOptions{Now: ccSwitchDay},
		DetectTerminal: true,
		Entries: []DetectEntry{
			detectEntry("msg_req", "alias-rename"),
			detectEntry("msg_req", "alias-rename"),
		},
		Corpus: corpus,
		loadMagpie: func(LoadOptions) (MagpieIndex, error) {
			return MagpieIndex{
				ByResponseID: map[string][]MagpieCandidate{
					"msg_req": {{ResponseID: "msg_req", Model: "real-target", Agent: "claude"}},
				},
				RootName: "xdg-config",
				Presence: PresenceUnreadable,
				Counts: map[string]int{
					CounterLedgerUnreadable:    1,
					CounterLedgerOwnerMismatch: 1,
					CounterLedgerTruncated:     1,
					CounterNameInvalid:         2,
					CounterReqMissing:          99,
					CounterColumnsMissing:      1,
					CounterSemanticsMismatch:   1,
					CounterCollisionSkipped:    1,
					CounterScopedSkipped:       1,
					CounterLedgerBudget:        1,
					CounterAmbiguous:           2,
				},
			}, errors.New("open " + secretPath + ": permission denied")
		},
		loadCCSwitch: func(LoadOptions) (CCSwitchIndex, error) {
			return CCSwitchIndex{
				ByRequestID: map[string]string{},
				Alias:       map[string]string{},
				RootName:    "default",
				Presence:    PresenceAbsent,
				Counts:      map[string]int{CounterLedgerAbsent: 1},
			}, nil
		},
	}
	diag, term, err := Detect(t.Context(), opts)
	if err != nil {
		t.Fatalf("Detect error = %v, want nil: ledger damage must only become diagnostics", err)
	}
	wantCounts := map[string]int{
		CounterLedgerUnreadable:    1,
		CounterLedgerOwnerMismatch: 1,
		CounterLedgerTruncated:     1,
		CounterNameInvalid:         2,
		CounterReqMissing:          2,
		CounterColumnsMissing:      1,
		CounterSemanticsMismatch:   1,
		CounterCollisionSkipped:    1,
		CounterScopedSkipped:       1,
		CounterLedgerBudget:        1,
		CounterAmbiguous:           2,
		CounterLedgerAbsent:        1,
		CounterScanned:             2,
		CounterJoinHit:             2,
		CounterRenamed:             2,
	}
	for name, want := range wantCounts {
		if got := diag.Counts[name]; got != want {
			t.Errorf("count %s = %d, want %d (all: %v)", name, got, want, diag.Counts)
		}
	}
	if len(diag.Errors) != 1 || ErrorCategory(diag.Errors[0]) != CategoryPermission {
		t.Errorf("errors = %v, categories = %v", diag.Errors, errorCategories(diag.Errors))
	}
	if got := term.Format(); strings.Contains(got, secretPath) || strings.Contains(got, "/Users/") {
		t.Errorf("terminal leaked a path:\n%s", got)
	}
	// ledger-budget is the number that explains a zero join-hit on a big ledger, and
	// status.mjs already prints it, so the terminal block has to carry it as well.
	// Asserted on a non-zero value: a Format that drops the field turns this red
	// instead of quietly matching a zero snapshot elsewhere.
	if !strings.Contains(term.Format(), "ledger-budget 1") {
		t.Errorf("terminal does not report the ledger budget degradation:\n%s", term.Format())
	}
	stateDir := t.TempDir()
	if err := WriteDiagnostics(stateDir, "https://tokenboard.example", diag, false, ccSwitchDay); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(stateDir, diagnosticsFileName))
	if err != nil {
		t.Fatalf("read diagnostics: %v", err)
	}
	if strings.Contains(string(raw), secretPath) || strings.Contains(string(raw), "alice") {
		t.Errorf("diagnostics file leaked a path: %s", raw)
	}
}

// TestDetectTopUnpricedFullInTerminalCappedOnDisk pins the two channels: the
// terminal gets the full list, while the persisted file keeps at most twenty
// validated model names and none of the terminal-only fields.
func TestDetectTopUnpricedFullInTerminalCappedOnDisk(t *testing.T) {
	t.Setenv(nativepricing.ModelAliasesEnv, "")
	anchor := ccSwitchDay.Add(-2 * time.Hour)
	home := t.TempDir()
	xdg := t.TempDir()

	rows := make([]map[string]any, 0, 25)
	entries := make([]DetectEntry, 0, 25)
	for index := 0; index < 25; index++ {
		target := "unpriced-" + string(rune('a'+index/26)) + string(rune('a'+index%26))
		rows = append(rows, detectMagpieRow(anchor, "msg_"+target, "alias-expensive", target, "", "claude"))
		entries = append(entries, detectEntry("msg_"+target, "alias-expensive"))
	}
	detectWriteMagpie(t, filepath.Join(xdg, "magpie"), rows)
	corpus := detectCorpus(map[string]nativepricing.CorpusModel{
		"alias-expensive": detectFlatRates(5e-5, 5e-5, 0, 0),
	})
	opts := DetectOptions{
		LoadOptions:    detectLoadOptions(home, xdg),
		DetectTerminal: true,
		Entries:        entries,
		Corpus:         corpus,
	}
	diag, term, err := Detect(t.Context(), opts)
	if err != nil {
		t.Fatalf("Detect error = %v", err)
	}
	if diag.Counts[CounterRenamed] != 25 || diag.Counts[CounterPricedToUnpriced] != 25 {
		t.Fatalf("renamed/priced-to-unpriced = %v", diag.Counts)
	}
	if len(term.TopUnpriced) != 25 || len(diag.TopModels) != 25 {
		t.Fatalf("top-unpriced terminal=%d diag=%d, want 25/25", len(term.TopUnpriced), len(diag.TopModels))
	}
	formatted := term.Format()
	if !strings.Contains(formatted, "unpriced-aa:1") || !strings.Contains(formatted, "unpriced-ay:1") {
		t.Errorf("terminal does not carry the full top-unpriced list:\n%s", formatted)
	}
	stateDir := t.TempDir()
	if err := WriteDiagnostics(stateDir, "https://tokenboard.example", diag, false, ccSwitchDay); err != nil {
		t.Fatalf("WriteDiagnostics: %v", err)
	}
	var file persistedFile
	raw, err := os.ReadFile(filepath.Join(stateDir, diagnosticsFileName))
	if err != nil {
		t.Fatalf("read diagnostics: %v", err)
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("decode diagnostics: %v", err)
	}
	bucket := file.Endpoints["https://tokenboard.example"]["2026-12-20"]
	if len(bucket.TopModels) != 20 {
		t.Fatalf("persisted topModels = %d, want 20", len(bucket.TopModels))
	}
	text := string(raw)
	// The root word is terminal-only, so the leak check has to probe the word this
	// platform's loader would actually print: "xdg-config" on POSIX, "appdata" on
	// Windows. Checking only the POSIX spelling would pass for the wrong reason there.
	for _, onlyTerminal := range []string{"proxy-rows", "agent=", "roots=", detectMagpieRootName(home, xdg), "unpriced-aa:1"} {
		if strings.Contains(text, onlyTerminal) {
			t.Errorf("diagnostics file leaked terminal-only field %q: %s", onlyTerminal, text)
		}
	}
}

// TestDetectTerminalDisabledStillReturnsDiagnostics pins the explicit opt-in:
// callers that only want the counters get the same diagnostics and a zero
// DetectTerminal.
func TestDetectTerminalDisabledStillReturnsDiagnostics(t *testing.T) {
	fixture := detectExampleFixture(t)
	fixture.opts.DetectTerminal = false
	diag, term, err := Detect(t.Context(), fixture.opts)
	if err != nil {
		t.Fatalf("Detect error = %v", err)
	}
	if diag.Counts[CounterRenamed] != 6 {
		t.Errorf("renamed = %d, want 6", diag.Counts[CounterRenamed])
	}
	if term.IDs != 0 || term.ProxyRows != 0 || len(term.Roots) != 0 || len(term.Agent) != 0 || len(term.TopUnpriced) != 0 {
		t.Errorf("terminal fields populated although DetectTerminal=false: %+v", term)
	}
	if term.Format() != "" {
		t.Errorf("zero terminal Format = %q, want empty", term.Format())
	}
}

// TestDetectWritesNothing pins the read-only contract: Detect may read both
// ledgers and the session data, but it must not create a state directory or
// modify a ledger byte.
func TestDetectReadOnlyLeavesStateAndLedgersUntouched(t *testing.T) {
	fixture := detectExampleFixture(t)
	stateDir := filepath.Join(fixture.home, "never-created-state")
	magpiePath := filepath.Join(fixture.xdg, "magpie", "usage.jsonl")
	dbPath := filepath.Join(fixture.home, ".cc-switch", CCSwitchDatabaseName)
	beforeMagpie, err := os.ReadFile(magpiePath)
	if err != nil {
		t.Fatal(err)
	}
	beforeDB, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := Detect(t.Context(), fixture.opts); err != nil {
		t.Fatalf("Detect error = %v", err)
	}
	if _, err := os.Stat(stateDir); !os.IsNotExist(err) {
		t.Errorf("Detect created the state directory %s (err=%v)", stateDir, err)
	}
	for _, name := range []string{"routing.json", "routing.enabled", diagnosticsFileName} {
		if _, err := os.Stat(filepath.Join(stateDir, name)); !os.IsNotExist(err) {
			t.Errorf("Detect left %s behind", name)
		}
	}
	afterMagpie, err := os.ReadFile(magpiePath)
	if err != nil {
		t.Fatal(err)
	}
	if string(afterMagpie) != string(beforeMagpie) {
		t.Errorf("magpie ledger changed during Detect")
	}
	afterDB, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(afterDB) != string(beforeDB) {
		t.Errorf("CC Switch database changed during Detect")
	}
}

// TestDetectTargetSelectionFollowsTheSharedLadder pins stage 1 to the shared
// target ladder (PickTarget) and the shared price comparison (SamePrice): the
// verdicts Detect reports are recomputed here from the primitives themselves,
// so a local copy of the ladder that drifts from the stage-2 rule fails this
// test.
func TestDetectTargetSelectionFollowsTheSharedLadder(t *testing.T) {
	t.Setenv(nativepricing.ModelAliasesEnv, "")
	anchor := ccSwitchDay.Add(-2 * time.Hour)
	alias := "tb-ladder-alias"

	cases := []struct {
		name        string
		rows        map[string]nativepricing.CorpusModel
		member      string
		served      string
		wantTarget  string
		wantPriced  bool
		wantRenamed int
		// wantGain is unpriced-to-priced: the alias side only counts when the
		// alias itself has no row.
		wantGain int
		// wantNoop pins the only counter that observes the chosen target when
		// both candidates price: the no-op verdict compares the alias against
		// the target's rates, so a ladder that prefers the vendor spelling
		// where the rule prefers the member id answers a different number.
		wantNoop int
	}{
		{
			// Both sides price but differently: the member id wins the name, and
			// the alias moves from unpriced to priced.
			name: "member and served priced",
			rows: map[string]nativepricing.CorpusModel{
				"tb-member-a": detectFlatRates(1e-5, 1e-5, 0, 0),
				"tb-served-a": detectFlatRates(2e-5, 2e-5, 0, 0),
			},
			member:      "tb-member-a",
			served:      "tb-served-a",
			wantTarget:  "tb-member-a",
			wantPriced:  true,
			wantRenamed: 1,
			wantGain:    1,
		},
		{
			// Both sides price, and the alias already costs what the vendor
			// spelling costs. The member id is still the target, so the rename
			// is not a same-price no-op - preferring the vendor spelling here
			// would silently turn the rename into one.
			name: "member and served priced, alias equals the served rate",
			rows: map[string]nativepricing.CorpusModel{
				"tb-member-d":     detectFlatRates(1e-5, 1e-5, 0, 0),
				"tb-served-d":     detectFlatRates(2e-5, 2e-5, 0, 0),
				"tb-ladder-alias": detectFlatRates(2e-5, 2e-5, 0, 0),
			},
			member:      "tb-member-d",
			served:      "tb-served-d",
			wantTarget:  "tb-member-d",
			wantPriced:  true,
			wantRenamed: 1,
			wantNoop:    0,
		},
		{
			// Only the vendor spelling prices: the ladder falls back to it.
			name: "only served priced",
			rows: map[string]nativepricing.CorpusModel{
				"tb-served-b": detectFlatRates(2e-5, 2e-5, 0, 0),
			},
			member:      "tb-member-b",
			served:      "tb-served-b",
			wantTarget:  "tb-served-b",
			wantPriced:  true,
			wantRenamed: 1,
			wantGain:    1,
		},
		{
			// Neither side prices: the member id is kept and reported unpriced.
			name:        "nothing priced",
			rows:        map[string]nativepricing.CorpusModel{},
			member:      "tb-member-c",
			served:      "tb-served-c",
			wantTarget:  "tb-member-c",
			wantPriced:  false,
			wantRenamed: 1,
		},
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			home := t.TempDir()
			xdg := t.TempDir()
			detectWriteMagpie(t, filepath.Join(xdg, "magpie"), []map[string]any{
				detectMagpieRow(anchor, "msg_ladder", alias, testCase.member, testCase.served, "claude"),
			})
			corpus := detectCorpus(testCase.rows)
			opts := DetectOptions{
				LoadOptions:    detectLoadOptions(home, xdg),
				DetectTerminal: true,
				Entries:        []DetectEntry{detectEntry("msg_ladder", alias)},
				Corpus:         corpus,
			}
			diag, term, err := Detect(t.Context(), opts)
			if err != nil {
				t.Fatalf("Detect error = %v", err)
			}

			target, priced := PickTarget(corpus, testCase.member, testCase.served, anchor.UnixMilli())
			if target != testCase.wantTarget || priced != testCase.wantPriced {
				t.Fatalf("PickTarget = (%q, %v), want (%q, %v)", target, priced, testCase.wantTarget, testCase.wantPriced)
			}
			if got := diag.Counts[CounterRenamed]; got != testCase.wantRenamed {
				t.Fatalf("renamed = %d, want %d (all: %v)", got, testCase.wantRenamed, diag.Counts)
			}
			if got := diag.Counts[CounterNoopSamePrice]; got != testCase.wantNoop {
				t.Fatalf("noop-same-price = %d, want %d: the target name is the member id, not the vendor spelling (all: %v)",
					got, testCase.wantNoop, diag.Counts)
			}
			if got := diag.Counts[CounterUnpricedToPriced]; got != testCase.wantGain {
				t.Fatalf("unpriced-to-priced = %d, want %d (all: %v)", got, testCase.wantGain, diag.Counts)
			}
			if testCase.wantPriced {
				if len(term.TopUnpriced) != 0 {
					t.Fatalf("top-unpriced = %v, want none", term.TopUnpriced)
				}
				return
			}
			if len(term.TopUnpriced) != 1 || term.TopUnpriced[0].Model != testCase.wantTarget {
				t.Fatalf("top-unpriced = %v, want one entry for %q", term.TopUnpriced, testCase.wantTarget)
			}
			// The same verdict must come out of the shared comparison: the
			// alias is unpriced, so SamePrice reports a miss on that side.
			same, lhsHit, rhsHit := SamePrice(corpus, alias, testCase.wantTarget, anchor.UnixMilli(), false)
			if same || lhsHit || rhsHit != testCase.wantPriced {
				t.Fatalf("SamePrice(alias, %q) = (same %v, lhsHit %v, rhsHit %v), want (false, false, %v)",
					testCase.wantTarget, same, lhsHit, rhsHit, testCase.wantPriced)
			}
		})
	}
}

// TestLedgerOrderGenerations is M4 from the fix-1 re-review: the generation formula that
// decides which of two positions for one date survives merge-on-write. One archived volume
// after one rotation is covered end-to-end by
// TestRotatedLedgerPositionReplacesTheActiveOneOnDisk; the formula itself deserves a direct
// table so consecutive rotations, different active bases, volume 0, negative bases and
// unrecognized names are pinned rather than inferred from a single fixture.
func TestLedgerOrderGenerations(t *testing.T) {
	cases := []struct {
		name      string
		next      LedgerPosition
		existing  LedgerPosition
		wantLater bool
	}{
		{
			name:      "same volume, higher offset wins",
			next:      LedgerPosition{Volume: "5", Offset: 200},
			existing:  LedgerPosition{Volume: "5", Offset: 100},
			wantLater: true,
		},
		{
			name:      "same volume, lower offset loses",
			next:      LedgerPosition{Volume: "5", Offset: 100},
			existing:  LedgerPosition{Volume: "5", Offset: 200},
			wantLater: false,
		},
		{
			name:      "first rotation archives the live file into volume 1",
			next:      LedgerPosition{Volume: "1", Offset: 0},
			existing:  LedgerPosition{Volume: MagpieVolumeActive, Base: 0, Offset: 900},
			wantLater: true,
		},
		{
			name:      "second rotation: volume 2 beats an active pointer from base 1",
			next:      LedgerPosition{Volume: "2", Offset: 0},
			existing:  LedgerPosition{Volume: MagpieVolumeActive, Base: 1, Offset: 900},
			wantLater: true,
		},
		{
			name:      "third rotation: volume 3 beats an active pointer from base 2",
			next:      LedgerPosition{Volume: "3", Offset: 0},
			existing:  LedgerPosition{Volume: MagpieVolumeActive, Base: 2, Offset: 900},
			wantLater: true,
		},
		{
			name:      "an active pointer taken after volume 5 is newer than volume 5",
			next:      LedgerPosition{Volume: MagpieVolumeActive, Base: 5, Offset: 0},
			existing:  LedgerPosition{Volume: "5", Offset: 900},
			wantLater: true,
		},
		{
			name:      "an active pointer taken before volume 5 is older than volume 5",
			next:      LedgerPosition{Volume: MagpieVolumeActive, Base: 4, Offset: 900},
			existing:  LedgerPosition{Volume: "5", Offset: 0},
			wantLater: false,
		},
		{
			name:      "same active generation still compares offsets",
			next:      LedgerPosition{Volume: MagpieVolumeActive, Base: 5, Offset: 100},
			existing:  LedgerPosition{Volume: MagpieVolumeActive, Base: 5, Offset: 900},
			wantLater: false,
		},
		{
			// The same-name branch is a choice, not an L267 requirement (see the design
			// addendum item 7): a live file whose volume count grew but whose recorded start moved
			// backwards keeps the deeper pointer. Losing the higher base is safe because the base
			// predicate voids it on the next read anyway - a re-scan, not a dropped row - while an
			// offset regression would resume past rows the date still needs.
			name:      "same name, higher base but lower offset keeps the deeper offset",
			next:      LedgerPosition{Volume: MagpieVolumeActive, Base: 7, Offset: 100},
			existing:  LedgerPosition{Volume: MagpieVolumeActive, Base: 3, Offset: 900},
			wantLater: false,
		},
		{
			name:      "same name, lower base but deeper offset wins",
			next:      LedgerPosition{Volume: MagpieVolumeActive, Base: 3, Offset: 900},
			existing:  LedgerPosition{Volume: MagpieVolumeActive, Base: 7, Offset: 100},
			wantLater: true,
		},
		{
			name:      "volume 0 predates any active pointer",
			next:      LedgerPosition{Volume: "0", Offset: 900},
			existing:  LedgerPosition{Volume: MagpieVolumeActive, Base: 0, Offset: 0},
			wantLater: false,
		},
		{
			name:      "a negative base is unplaceable and cannot win",
			next:      LedgerPosition{Volume: MagpieVolumeActive, Base: -1, Offset: 900},
			existing:  LedgerPosition{Volume: "1", Offset: 0},
			wantLater: false,
		},
		{
			name:      "an unrecognized volume name cannot win",
			next:      LedgerPosition{Volume: "unknown", Offset: 900},
			existing:  LedgerPosition{Volume: "1", Offset: 0},
			wantLater: false,
		},
		{
			name:      "an unrecognized existing name cannot block a real volume",
			next:      LedgerPosition{Volume: "1", Offset: 0},
			existing:  LedgerPosition{Volume: "garbage", Offset: 900},
			wantLater: false,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := positionLaterThan(tc.next, tc.existing); got != tc.wantLater {
				t.Errorf("positionLaterThan(%+v, %+v) = %v, want %v", tc.next, tc.existing, got, tc.wantLater)
			}
			// The merge decision must agree with the formula for the same pair.
			merged, _ := mergeState(State{LedgerState: LedgerState{Dates: map[string]LedgerPosition{
				"2026-12-24": tc.existing,
			}}}, State{LedgerState: LedgerState{Dates: map[string]LedgerPosition{
				"2026-12-24": tc.next,
			}}})
			want := tc.existing
			if tc.wantLater {
				want = tc.next
			}
			if got := merged.LedgerState.Dates["2026-12-24"]; got != want {
				t.Errorf("mergeState kept %+v, want %+v", got, want)
			}
		})
	}
	if _, ok := ledgerOrder("unknown", 0); ok {
		t.Error("ledgerOrder accepted an unrecognized volume name")
	}
	if order, ok := ledgerOrder(MagpieVolumeActive, -1); ok || order != 0 {
		t.Errorf("ledgerOrder(active, -1) = (%d,%v), want (0,false)", order, ok)
	}
	if got := volumeOrder("unknown", 0); got != -1 {
		t.Errorf("volumeOrder(unknown, 0) = %d, want -1 (relocation folds it to the head)", got)
	}
}

// TestDetectLazyEntriesSkippedWhenBothAbsent is C2's tooth at the package seam:
// on a both-absent machine the entry closure must not be called AT ALL - not
// called-and-returned-nothing. The eager Entries the options also carry are
// shadowed: a lazy caller cannot half-defer the pass and price one round from
// two corpora. Asserting the call count (not scanned=0) is what keeps a
// closure that short-circuits internally from self-proving the skip.
func TestDetectLazyEntriesSkippedWhenBothAbsent(t *testing.T) {
	home := t.TempDir()
	var loaderCalls int
	opts := DetectOptions{
		LoadOptions:    detectLoadOptions(home, ""),
		DetectTerminal: true,
		Entries:        []DetectEntry{detectEntry("msg_lazy", "alias-rename")},
		Corpus:         detectCorpus(map[string]nativepricing.CorpusModel{"alias-rename": detectFlatRates(1, 1, 0, 0)}),
		LoadEntries: func() ([]DetectEntry, *nativepricing.Corpus, error) {
			loaderCalls++
			return nil, nil, nil
		},
	}
	diag, term, err := Detect(t.Context(), opts)
	if err != nil {
		t.Fatalf("Detect error = %v", err)
	}
	if loaderCalls != 0 {
		t.Fatalf("the entry loader ran %d times on a both-absent machine, want 0", loaderCalls)
	}
	if diag.Presence[LedgerMagpie] != PresenceAbsent || diag.Presence[LedgerCCSwitch] != PresenceAbsent {
		t.Fatalf("presence = %v, want both absent", diag.Presence)
	}
	if diag.Counts[CounterLedgerAbsent] != 2 {
		t.Errorf("ledger-absent = %d, want 2 (the ledger-side report must stay whole)", diag.Counts[CounterLedgerAbsent])
	}
	if diag.Counts[CounterScanned] != 0 {
		t.Errorf("scanned = %d, want 0", diag.Counts[CounterScanned])
	}
	if diag.Counts[CounterJoinHit] != 0 {
		t.Errorf("join-hit = %d, want 0", diag.Counts[CounterJoinHit])
	}
	if !strings.Contains(term.Format(), "claude scanned 0") {
		t.Errorf("terminal must show the honest zero, not hide the skip:\n%s", term.Format())
	}
}

// TestDetectLazyEntriesMatchesEagerAndLoadsOnce proves the non-short-circuit
// half of C2: once at least one family is present, the deferred pass is exactly
// the old eager pass - counters, models, presence and the full terminal block
// byte for byte - with each ledger still read exactly once (no probe-then-load
// double read).
func TestDetectLazyEntriesMatchesEagerAndLoadsOnce(t *testing.T) {
	fixture := detectExampleFixture(t)

	eagerOpts := fixture.opts
	eagerDiag, eagerTerm, eagerErr := Detect(t.Context(), eagerOpts)
	if eagerErr != nil {
		t.Fatalf("eager Detect: %v", eagerErr)
	}

	var entriesCalls, magpieCalls, ccSwitchCalls int
	lazyOpts := fixture.opts
	lazyOpts.Entries = nil
	lazyOpts.Corpus = nil
	lazyOpts.LoadEntries = func() ([]DetectEntry, *nativepricing.Corpus, error) {
		entriesCalls++
		return eagerOpts.Entries, eagerOpts.Corpus, nil
	}
	lazyOpts.loadMagpie = func(o LoadOptions) (MagpieIndex, error) {
		magpieCalls++
		return LoadMagpie(o)
	}
	lazyOpts.loadCCSwitch = func(o LoadOptions) (CCSwitchIndex, error) {
		ccSwitchCalls++
		return LoadCCSwitch(o)
	}
	lazyDiag, lazyTerm, lazyErr := Detect(t.Context(), lazyOpts)
	if lazyErr != nil {
		t.Fatalf("lazy Detect: %v", lazyErr)
	}

	if entriesCalls != 1 {
		t.Errorf("the entry closure ran %d times, want exactly 1", entriesCalls)
	}
	if magpieCalls != 1 || ccSwitchCalls != 1 {
		t.Errorf("ledger loads magpie=%d cc-switch=%d, want 1 and 1 (no double read)", magpieCalls, ccSwitchCalls)
	}
	if len(lazyDiag.Counts) != len(eagerDiag.Counts) {
		t.Fatalf("lazy counts %v, want the eager set %v", lazyDiag.Counts, eagerDiag.Counts)
	}
	for name, want := range eagerDiag.Counts {
		if got := lazyDiag.Counts[name]; got != want {
			t.Errorf("lazy count %s = %d, want %d", name, got, want)
		}
	}
	if eagerDiag.Counts[CounterScanned] == 0 {
		t.Fatal("fixture broken: the eager pass must actually scan entries")
	}
	if lazyTerm.Format() != eagerTerm.Format() {
		t.Errorf("lazy terminal differs from eager:\nlazy:\n%s\neager:\n%s", lazyTerm.Format(), eagerTerm.Format())
	}
}

// TestDetectLazyEntriesErrorPropagates pins that a failed entry load still
// fails the pass the way the old eager order did - the mount turns it into its
// one category line - and never silently reports the skip-shaped zero that the
// both-absent path produces.
func TestDetectLazyEntriesErrorPropagates(t *testing.T) {
	fixture := detectExampleFixture(t)
	wantErr := errors.New("transcript scan blew up")
	opts := fixture.opts
	opts.Entries = nil
	opts.Corpus = nil
	opts.LoadEntries = func() ([]DetectEntry, *nativepricing.Corpus, error) {
		return nil, nil, wantErr
	}
	_, _, err := Detect(t.Context(), opts)
	if !errors.Is(err, wantErr) {
		t.Fatalf("Detect err = %v, want the loader's error to surface", err)
	}
}

// TestDetectLazyEntriesRunWithOneLedgerPresent closes the discrimination gap
// the controller's `&&`-to-`||` injection exposed: one family absent must NOT
// short-circuit the other family's live round, and the routing package itself -
// not only the CLI wiring tests - must turn red when it does. The `||` variant
// skips the closure here (cc-switch absent wins the disjunction), which fails
// both the call count and the join this round must still report.
func TestDetectLazyEntriesRunWithOneLedgerPresent(t *testing.T) {
	home := t.TempDir()
	xdg := t.TempDir()
	detectWriteMagpie(t, filepath.Join(xdg, "magpie"), []map[string]any{
		detectMagpieRow(ccSwitchDay.Add(-2*time.Hour), "msg_lazy_one", "alias-rename", "real-target", "", "claude"),
	})
	var entriesCalls int
	opts := DetectOptions{
		LoadOptions:    detectLoadOptions(home, xdg),
		DetectTerminal: true,
		LoadEntries: func() ([]DetectEntry, *nativepricing.Corpus, error) {
			entriesCalls++
			return []DetectEntry{detectEntry("msg_lazy_one", "alias-rename")},
				detectCorpus(map[string]nativepricing.CorpusModel{
					"alias-rename": detectFlatRates(4e-5, 4e-5, 0, 0),
					"real-target":  detectFlatRates(1e-5, 1e-5, 0, 0),
				}),
				nil
		},
	}
	diag, _, err := Detect(t.Context(), opts)
	if err != nil {
		t.Fatalf("Detect error = %v", err)
	}
	if entriesCalls != 1 {
		t.Fatalf("one family present: the closure ran %d times, want exactly 1", entriesCalls)
	}
	if diag.Presence[LedgerMagpie] != PresenceOK || diag.Presence[LedgerCCSwitch] != PresenceAbsent {
		t.Fatalf("presence = %v, want magpie=ok cc-switch=absent", diag.Presence)
	}
	if diag.Counts[CounterScanned] != 1 {
		t.Errorf("scanned = %d, want 1 (the closure's entries must reach the join): %v", diag.Counts[CounterScanned], diag.Counts)
	}
	if diag.Counts[CounterJoinHit] != 1 {
		t.Errorf("join-hit = %d, want 1: %v", diag.Counts[CounterJoinHit], diag.Counts)
	}
	if diag.Counts[CounterLedgerAbsent] != 1 {
		t.Errorf("ledger-absent = %d, want 1 (only cc-switch is absent): %v", diag.Counts[CounterLedgerAbsent], diag.Counts)
	}
}

// TestDetectResolveRoundReqMissingSameUnit is the cross-stage consistency case the
// round-38 fix (T-A F2b) demands as its teeth: `req-missing` counts join entries
// whose magpie answer carries no request name, never the loader's per-row tally.
// One ledger, one entry set, both stages: the numbers must be equal. The loader
// counts a third req-less row no entry joins, so a stage-2 report that copies the
// loader map verbatim answers 3 where this file's stage-1 pass answers 2.
func TestDetectResolveRoundReqMissingSameUnit(t *testing.T) {
	t.Setenv(nativepricing.ModelAliasesEnv, "")
	anchor := ccSwitchDay.Add(-2 * time.Hour)
	home := t.TempDir()
	xdg := t.TempDir()
	detectWriteMagpie(t, filepath.Join(xdg, "magpie"), []map[string]any{
		detectMagpieRow(anchor, "msg_missing_a", "", "real-target", "", "claude"),
		detectMagpieRow(anchor, "msg_missing_b", "", "real-target", "", "claude"),
		detectMagpieRow(anchor, "msg_has_req", "alias-rename", "real-target", "", "claude"),
		// A ledger row no claude entry joins: it never reaches either stage's count.
		detectMagpieRow(anchor, "msg_lonely", "", "real-target", "", "claude"),
	})

	corpus := detectCorpus(map[string]nativepricing.CorpusModel{
		"alias-rename": detectFlatRates(4e-5, 4e-5, 0, 0),
		"real-target":  detectFlatRates(1e-5, 1e-5, 0, 0),
	})
	entries := []DetectEntry{
		detectEntry("msg_missing_a", "alias-rename"),
		detectEntry("msg_missing_b", "alias-rename"),
		detectEntry("msg_has_req", "alias-rename"),
	}

	diagStage1, _, err := Detect(t.Context(), DetectOptions{
		LoadOptions: detectLoadOptions(home, xdg),
		Entries:     entries,
		Corpus:      corpus,
	})
	if err != nil {
		t.Fatalf("Detect: %v", err)
	}
	if got := diagStage1.Counts[CounterReqMissing]; got != 2 {
		t.Fatalf("stage-1 req-missing = %d, want 2: %v", got, diagStage1.Counts)
	}

	// Stage 2 as the claude provider wires it: candidates from the same index,
	// one class per entry, on round with no bound and no prior decisions.
	index, err := LoadMagpie(detectLoadOptions(home, xdg))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	classes := make([]Class, 0, len(entries))
	for _, entry := range entries {
		identity := ExactIdentity(entry.MessageID, "", "session-"+entry.MessageID, entry.TimestampMs)
		classes = append(classes, Class{
			RawModel:         entry.Model,
			DisplayName:      entry.Model,
			MemberIdentities: []string{identity},
			UsageDate:        entry.UsageDate,
			TimestampMs:      entry.TimestampMs,
		})
	}
	diagStage2 := NewDiagnostics()
	displayOf := func(raw string, fast bool) string { return raw }
	ResolveRound(classes, displayOf, RoundConfig{
		Endpoint:        "https://tbres-endpoint.test",
		Counters:        diagStage2,
		Corpus:          corpus,
		RoutingEnabled:  true,
		MarkerPresent:   true,
		LedgerAvailable: true,
		InWindow:        func(string) bool { return true },
		Candidates: func(messageID string) []Candidate {
			candidate, ok := index.Usable(messageID)
			if !ok {
				return nil
			}
			model := strings.TrimSpace(candidate.Model)
			if model == "" {
				return nil
			}
			return []Candidate{{
				Ledger: LedgerMagpie,
				Model:  model,
				Served: strings.TrimSpace(candidate.Served),
				HasReq: candidate.HasReq,
			}}
		},
	})
	if got := diagStage2.Counts[CounterReqMissing]; got != 2 {
		t.Errorf("stage-2 req-missing = %d, want 2 (per consulted entry, not per ledger row): %v",
			got, diagStage2.Counts)
	}
	if diagStage1.Counts[CounterReqMissing] != diagStage2.Counts[CounterReqMissing] {
		t.Errorf("the two stages report req-missing in different units: stage1 %d, stage2 %d",
			diagStage1.Counts[CounterReqMissing], diagStage2.Counts[CounterReqMissing])
	}
}

// TestDetectTerminalAgentLabelsAreBounded pins round 38 T-B P3-2: the agent=
// line is built from free-text ledger values and reaches a terminal only, but
// even there a poisoned ledger must not print an unbounded block. Labels are
// cut to 64 runes with an ellipsis, at most 8 labels are listed (count order,
// name tie-break), and the distinct labels that do not fit merge into one
// (其余 N 个) entry. No counter or flag shape changes.
func TestDetectTerminalAgentLabelsAreBounded(t *testing.T) {
	agents := map[string]int{}
	long := strings.Repeat("长", 200) + "\x07tail"
	agents[long] = 100
	for i := range 11 {
		agents[fmt.Sprintf("agent-%02d", i)] = 10 - i
	}
	term := DetectTerminal{Agent: agents, rendered: true}
	out := term.Format()

	agentLine := ""
	for _, line := range strings.Split(out, "\n") {
		if strings.Contains(line, "agent=[") {
			agentLine = line
		}
	}
	if agentLine == "" {
		t.Fatalf("no agent line in:\n%s", out)
	}
	if strings.Contains(agentLine, "\x07") {
		t.Errorf("the control byte survived sanitizing: %q", agentLine)
	}
	if !strings.Contains(agentLine, strings.Repeat("长", 64)+"…") {
		t.Errorf("the long label was not cut to 64 runes plus an ellipsis:\n%s", agentLine)
	}
	if strings.Contains(agentLine, strings.Repeat("长", 65)) {
		t.Errorf("the long label ran past the cap:\n%s", agentLine)
	}
	if !strings.Contains(agentLine, "(其余 4 个)") {
		t.Errorf("the 4 labels past the cap must merge into (其余 4 个):\n%s", agentLine)
	}
	body := agentLine[strings.Index(agentLine, "agent=[")+len("agent=[") : strings.LastIndex(agentLine, "] · roots")]
	labels := strings.Split(body, ",")
	if len(labels) != 9 {
		t.Errorf("agent list has %d entries (want 8 labels + the merge entry):\n%s", len(labels), body)
	}
	for _, hidden := range []string{"agent-09", "agent-10"} {
		if strings.Contains(body, hidden) {
			t.Errorf("hidden label %q still printed", hidden)
		}
	}

	// The bounded path must not rewrite ordinary small sets.
	small := DetectTerminal{Agent: map[string]int{"claude": 6, "claude-code": 1}, rendered: true}
	if got := small.Format(); !strings.Contains(got, "agent=[claude:6,claude-code:1]") {
		t.Errorf("small agent set changed shape:\n%s", got)
	}
}

// TestDetectServedLadderBackToAliasCountsNoop is the stage-1 half of round 38
// T-A F3 (the round-2 fix only moved ResolveRound): a candidate whose ledger
// model prices nowhere and whose served column is the transcript's own alias
// resolves through the served ladder back to rawModel, so nothing is being
// renamed. Stage 2 files that as noop-same-price; stage 1 must not hand the
// same shape the opposite verdict (renamed, plus group-name on a group
// alias), and the rename-side counters downstream (priced-to-unpriced,
// unpriced-to-priced, top-unpriced) must not fire either.
func TestDetectServedLadderBackToAliasCountsNoop(t *testing.T) {
	ladderDetect := func(t *testing.T, alias, member string) (Diagnostics, DetectTerminal) {
		t.Helper()
		t.Setenv(nativepricing.ModelAliasesEnv, "")
		home := t.TempDir()
		xdg := t.TempDir()
		anchor := ccSwitchDay.Add(-2 * time.Hour)
		detectWriteMagpie(t, filepath.Join(xdg, "magpie"), []map[string]any{
			detectMagpieRow(anchor, "msg_back", alias, member, alias, "claude"),
		})
		corpus := detectCorpus(map[string]nativepricing.CorpusModel{
			alias: detectFlatRates(1e-5, 1e-5, 0, 0),
		})
		diag, term, err := Detect(t.Context(), DetectOptions{
			LoadOptions:    detectLoadOptions(home, xdg),
			DetectTerminal: true,
			Entries:        []DetectEntry{detectEntry("msg_back", alias)},
			Corpus:         corpus,
		})
		if err != nil {
			t.Fatalf("Detect: %v", err)
		}
		return diag, term
	}

	t.Run("group alias returning to itself counts noop", func(t *testing.T) {
		diag, term := ladderDetect(t, "group/g1", "zzqunpriced-member")
		if got := diag.Counts[CounterNoopSamePrice]; got != 1 {
			t.Errorf("noop-same-price = %d, want 1 (all: %v)", got, diag.Counts)
		}
		for _, name := range []string{CounterRenamed, CounterGroupName, CounterPricedToUnpriced, CounterUnpricedToPriced} {
			if got := diag.Counts[name]; got != 0 {
				t.Errorf("counter %s = %d, want 0 for a target that is the alias itself", name, got)
			}
		}
		if len(diag.TopModels) != 0 || len(term.TopUnpriced) != 0 {
			t.Errorf("top-unpriced must not collect the alias: models %v terminal %v", diag.TopModels, term.TopUnpriced)
		}
		if got := diag.Counts[CounterJoinHit]; got != 1 {
			t.Fatalf("join-hit = %d, want 1 (the fixture must consult the row)", got)
		}
	})

	t.Run("plain alias returning to itself stays noop", func(t *testing.T) {
		diag, _ := ladderDetect(t, "alias-plain", "zzqplain-member")
		if got := diag.Counts[CounterNoopSamePrice]; got != 1 {
			t.Errorf("noop-same-price = %d, want 1 (all: %v)", got, diag.Counts)
		}
		if got := diag.Counts[CounterRenamed]; got != 0 {
			t.Errorf("renamed = %d, want 0", got)
		}
	})

	// The teeth of the fix: one corpus, one shape, both entries must land on
	// the same verdict. Stage 1 counted this renamed until round 38; stage 2
	// already books it as the same-price no-op.
	t.Run("stage 1 and stage 2 agree on the ladder return", func(t *testing.T) {
		t.Setenv(nativepricing.ModelAliasesEnv, "")
		home := t.TempDir()
		xdg := t.TempDir()
		anchor := ccSwitchDay.Add(-2 * time.Hour)
		ts := anchor.UnixMilli()
		detectWriteMagpie(t, filepath.Join(xdg, "magpie"), []map[string]any{
			detectMagpieRow(anchor, "msg_back", "group/g1", "zzqunpriced-member", "group/g1", "claude"),
		})
		corpus := detectCorpus(map[string]nativepricing.CorpusModel{
			"group/g1": detectFlatRates(1e-5, 1e-5, 0, 0),
		})
		firstDiag, _, err := Detect(t.Context(), DetectOptions{
			LoadOptions:    detectLoadOptions(home, xdg),
			DetectTerminal: false,
			Entries:        []DetectEntry{detectEntry("msg_back", "group/g1")},
			Corpus:         corpus,
		})
		if err != nil {
			t.Fatalf("Detect: %v", err)
		}

		state := State{}
		state.EnsureBucket("https://detect-stage-agree.test")
		secondDiag := NewDiagnostics()
		class := Class{
			RawModel:         "group/g1",
			DisplayName:      "group/g1",
			MemberIdentities: []string{ExactIdentity("msg_back", "", "sess-agree", ts)},
			UsageDate:        "2026-12-20",
			TimestampMs:      ts,
		}
		ResolveRound([]Class{class}, func(raw string, fast bool) string { return raw }, RoundConfig{
			Endpoint: "https://detect-stage-agree.test",
			State:    &state,
			Counters: secondDiag,
			Corpus:   corpus,
			Candidates: func(string) []Candidate {
				return []Candidate{{Ledger: LedgerMagpie, Model: "zzqunpriced-member", Served: "group/g1", HasReq: true}}
			},
			RoutingEnabled:  true,
			MarkerPresent:   true,
			LedgerAvailable: true,
			InWindow:        func(string) bool { return true },
		})

		for _, name := range []string{CounterNoopSamePrice, CounterRenamed, CounterGroupName} {
			if firstDiag.Counts[name] != secondDiag.Counts[name] {
				t.Errorf("counter %s differs across stages: stage-1 %d vs stage-2 %d (stage1 %v, stage2 %v)",
					name, firstDiag.Counts[name], secondDiag.Counts[name], firstDiag.Counts, secondDiag.Counts)
			}
		}
		if secondDiag.Counts[CounterNoopSamePrice] != 1 {
			t.Fatalf("stage-2 baseline moved: noop-same-price = %d, want 1 (%v)", secondDiag.Counts[CounterNoopSamePrice], secondDiag.Counts)
		}
	})
}
