package cli

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
)

// Task 10 pins the pre-upload routing write in syncLocked: the atomic state
// write, the claude-code yield when that write fails, and the concurrency gate
// that refuses to run the claude provider at all when the machine has routing
// state and this run cannot prove it holds collector-run.lock.
//
// Every assertion here reads the real files back from the state directory — the
// fake providers only stand in for the scan, so a write point that never
// reaches the disk cannot pass.
//
// The plan's Review Focus names two cases; they live here as:
//   - TestKeyPreservationUnderStateFullAndLedgerBudget → the state-full half is
//     TestRoutingSyncStateFullRoundKeepsLedger (the round prunes entries and keeps
//     its ledger positions, routing.PruneEntriesOnly, and the payload keeps its
//     claude keys). The ledger-budget half of key preservation never reaches this
//     package's write point — the resolver decides it — and is covered at that
//     layer by TestResolveRoundLedgerUnavailable and
//     TestResolveRoundStateFullStopsNewDecisionsKeepsKeyActions in
//     internal/collect/routing/resolve_test.go.
//   - TestWriteFailureAndLockTokenYield → TestRoutingSyncMainWriteFailureYieldsClaudeCode,
//     TestRoutingSyncMarkerWriteFailureStillUploads,
//     TestRoutingSyncCursorCommitFailureAbortsUploadAsTransient,
//     TestRoutingSyncYieldOnEmptyPayloadSkipsUpload and the five
//     TestLockTokenGate... cases.

// recordedUpload is an ingest stub that keeps every posted batch, so a test can
// tell "claude-code was dropped from the payload" apart from "the payload never
// went out at all".
type recordedUpload struct {
	mu      sync.Mutex
	batches [][]contract.Snapshot
	checks  int
	ingests int
}

func (u *recordedUpload) handler(w http.ResponseWriter, r *http.Request) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if strings.HasSuffix(r.URL.Path, "/check") {
		u.checks++
		_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
		return
	}
	u.ingests++
	var body struct {
		Snapshots []contract.Snapshot `json:"snapshots"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		http.Error(w, "bad request", http.StatusBadRequest)
		return
	}
	u.batches = append(u.batches, body.Snapshots)
	_ = json.NewEncoder(w).Encode(map[string]any{"upserted": len(body.Snapshots)})
}

func (u *recordedUpload) snapshotCounts(source contract.Source) int {
	u.mu.Lock()
	defer u.mu.Unlock()
	total := 0
	for _, batch := range u.batches {
		for _, snapshot := range batch {
			if snapshot.Source == source {
				total++
			}
		}
	}
	return total
}

func (u *recordedUpload) models(source contract.Source) []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	models := []string{}
	for _, batch := range u.batches {
		for _, snapshot := range batch {
			if snapshot.Source == source {
				models = append(models, snapshot.Model)
			}
		}
	}
	return models
}

func (u *recordedUpload) ingestsSeen() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.ingests
}

// routingSyncFixture is one sync run over a private state directory: an ingest
// stub, every provider stubbed empty except claude-code (which hands over a real
// routing round) and codex (which always has a row, so a claude yield still has
// something to upload).
type routingSyncFixture struct {
	t        *testing.T
	stateDir string
	endpoint string
	origin   string
	env      map[string]string
	upload   *recordedUpload
	claude   *captureProvider
	cursor   string
	sessions string
}

func newRoutingSyncFixture(t *testing.T) *routingSyncFixture {
	t.Helper()
	recorder := &recordedUpload{}
	server := httptest.NewServer(http.HandlerFunc(recorder.handler))
	t.Cleanup(server.Close)
	stateDir := t.TempDir()
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	origin, err := cursorScopeFromEndpoint(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	fixture := &routingSyncFixture{
		t:        t,
		stateDir: stateDir,
		endpoint: server.URL,
		origin:   origin,
		upload:   recorder,
		cursor:   filepath.Join(stateDir, "claude-code-cursor.json"),
		sessions: filepath.Join(t.TempDir(), "projects"),
	}
	if err := os.MkdirAll(filepath.Join(fixture.sessions, "project-a"), 0o700); err != nil {
		t.Fatal(err)
	}
	row, err := json.Marshal(map[string]any{
		"type":      "assistant",
		"timestamp": "2026-05-22T02:00:00.000Z",
		"message": map[string]any{
			"id":    "msg_sync_routing",
			"model": "alias-model-x",
			"usage": map[string]any{"input_tokens": 10, "output_tokens": 2},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fixture.sessions, "project-a", "session.jsonl"),
		append(row, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	// Every provider is stubbed: an all-source run must never reach for the
	// developer machine's real stores.
	for _, source := range contract.AllSources() {
		stubSource(t, source, stubProvider{})
	}
	fixture.claude = &captureProvider{}
	stubSource(t, contract.SourceClaudeCode, fixture.claude)
	stubSource(t, contract.SourceCodex, &captureProvider{snap: []contract.Snapshot{{
		Source:       contract.SourceCodex,
		UsageDate:    "2026-12-20",
		Timezone:     "UTC",
		Model:        "gpt-5.2",
		InputTokens:  5,
		OutputTokens: 1,
		TotalTokens:  6,
		CollectedAt:  "2026-12-20T03:00:00.000Z",
	}}})
	fixture.env = map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_routing_test_token",
		"TOKENBOARD_ROUTING":      "on",
		// The stage-1 bypass detection scans a real Claude home; switching it off
		// keeps routing-diagnostics.json a record of this run's round only.
		"TOKENBOARD_ROUTING_DIAGNOSTICS": "off",
		"TOKENBOARD_CLAUDE_HOME":         t.TempDir(),
		"CODEX_HOME":                     t.TempDir(),
	}
	return fixture
}

// handRound makes the claude provider report a round the way the real one does:
// the mutated state through RoutingResult and, when the run deferred its
// cursor, the handle through RoutingCommit.
func (f *routingSyncFixture) handRound(round collect.RoutingRound, deferCursor bool, nameRows bool) {
	f.claude.snap = []contract.Snapshot{{
		Source:       contract.SourceClaudeCode,
		UsageDate:    "2026-12-20",
		Timezone:     "UTC",
		Model:        "renamed-model",
		InputTokens:  20,
		OutputTokens: 4,
		TotalTokens:  24,
		CollectedAt:  "2026-12-20T03:00:00.000Z",
	}}
	f.claude.onCollect = func(options collect.Options) {
		carried := round
		if deferCursor {
			handle := f.openHandle(options)
			if nameRows {
				f.nameHandle(&handle)
			}
			options.RoutingCommit(&handle)
		}
		if options.RoutingResult == nil {
			return
		}
		options.RoutingResult(carried)
	}
}

func (f *routingSyncFixture) openHandle(options collect.Options) sessioncursor.HookIncrementalHandle {
	if options.RoutingCommit == nil {
		// collectAll only wires the callbacks for a run it built; a handRound that
		// bypassed collectAll would be the bug, not this fixture.
		f.t.Fatal("provider options carry no RoutingCommit")
	}
	handle, err := sessioncursor.CollectHookRoutingIncremental(sessioncursor.HookInput{
		Source:      contract.SourceClaudeCode,
		SessionsDir: f.sessions,
		StateDir:    f.stateDir,
		CursorName:  filepath.Base(f.cursor),
		Timezone:    "UTC",
		CollectedAt: "2026-05-22T10:00:00.000Z",
		Now:         func() time.Time { return time.Date(2026, 5, 22, 10, 0, 0, 0, time.UTC) },
	})
	if err != nil {
		f.t.Fatalf("open hook routing handle: %v", err)
	}
	return handle
}

func (f *routingSyncFixture) nameHandle(handle *sessioncursor.HookIncrementalHandle) {
	rows := handle.Rows()
	if len(rows) != 1 {
		f.t.Fatalf("phase-1 rows = %d, want 1", len(rows))
	}
	row := rows[0].Row
	sessionID := row.SessionID
	if sessionID == "" {
		sessionID = row.PathSessionID
	}
	identity := routing.ExactIdentity(row.MessageID, row.RequestID, sessionID, row.TimestampMs)
	if err := handle.NameRows(map[string]sessioncursor.HookRoutingClassTarget{
		identity: {Display: "renamed-model", UsageDate: "2026-05-22"},
	}); err != nil {
		f.t.Fatalf("name rows: %v", err)
	}
}

// enabledRound is an in-play `TOKENBOARD_ROUTING=on` round whose marker is
// already on disk: the shape the provider reports for a steady-state sync.
func enabledRound(origin string) collect.RoutingRound {
	now := time.Date(2026, 12, 20, 3, 0, 0, 0, time.UTC)
	return collect.RoutingRound{
		EndpointOrigin: origin,
		State: routing.State{
			Version:             routing.StateVersion,
			DeliveredByEndpoint: map[string]map[string]routing.DeliveredDay{origin: {}},
			DecisionsByEndpoint: map[string]map[string]map[string]routing.Decision{origin: {}},
			LedgerState:         routing.LedgerState{Dates: map[string]routing.LedgerPosition{}},
		},
		Marker: routing.EnabledMarker{
			Version:       routing.MarkerVersion,
			ActivatedAt:   now.Format(time.RFC3339Nano),
			FrozenThrough: "2026-12-01",
			Endpoints:     []string{origin},
		},
		Outcome:        routing.StateReadOutcome{Class: routing.StateOK, FrozenThrough: "2026-12-01"},
		Diagnostics:    scannedDiagnostics(),
		RoutingEnabled: true,
		WriteMarker:    true,
		Now:            now,
		Location:       time.UTC,
	}
}

// scannedDiagnostics is a round with something to report, so a test can tell a
// diagnostics write that happened from one that was skipped as empty.
func scannedDiagnostics() *routing.Diagnostics {
	diagnostics := routing.NewDiagnostics()
	diagnostics.AddCount(routing.CounterScanned, 3)
	return diagnostics
}

func readRoutingState(t *testing.T, stateDir string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(stateDir, routing.StateFileName))
	if err != nil {
		t.Fatalf("read %s: %v", routing.StateFileName, err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("%s is not JSON: %v", routing.StateFileName, err)
	}
	return parsed
}

func readRoutingMarker(t *testing.T, stateDir string) map[string]any {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(stateDir, routing.MarkerFileName))
	if err != nil {
		t.Fatalf("read %s: %v", routing.MarkerFileName, err)
	}
	var parsed map[string]any
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatalf("%s is not JSON: %v", routing.MarkerFileName, err)
	}
	return parsed
}

func assertAbsent(t *testing.T, path, what string) {
	t.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatalf("%s exists (%v), want absent", what, err)
	}
}

// diagnosticsBuckets reads routing-diagnostics.json into counter maps, one per
// endpoint/date bucket the file holds.
func diagnosticsBuckets(t *testing.T, stateDir string) []map[string]int {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(stateDir, "routing-diagnostics.json"))
	if err != nil {
		t.Fatalf("read diagnostics: %v", err)
	}
	var file struct {
		Endpoints map[string]map[string]struct {
			Counts map[string]int  `json:"counts"`
			Flags  map[string]bool `json:"flags"`
		} `json:"endpoints"`
	}
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatalf("diagnostics not JSON: %v", err)
	}
	buckets := []map[string]int{}
	for _, days := range file.Endpoints {
		for _, bucket := range days {
			buckets = append(buckets, bucket.Counts)
		}
	}
	if len(buckets) == 0 {
		t.Fatalf("diagnostics file holds no bucket: %s", data)
	}
	return buckets
}

func diagnosticsCount(t *testing.T, stateDir, name string) int {
	t.Helper()
	total := 0
	for _, counts := range diagnosticsBuckets(t, stateDir) {
		total += counts[name]
	}
	return total
}

func writeRoutingFilesRaw(t *testing.T, stateDir string, main map[string]any, marker map[string]any) {
	t.Helper()
	if main != nil {
		body, err := json.Marshal(main)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stateDir, routing.StateFileName), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if marker != nil {
		body, err := json.Marshal(marker)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(stateDir, routing.MarkerFileName), body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// diskStateWithHistory seeds a routing.json that already holds one day inside
// the bound (delivered keys, a decision and a ledger position) and one day
// outside it, plus the marker that carries the bound.
func diskStateWithHistory(t *testing.T, fixture *routingSyncFixture) {
	t.Helper()
	main := map[string]any{
		"version": routing.StateVersion,
		"deliveredByEndpoint": map[string]any{fixture.origin: map[string]any{
			"2026-11-05": map[string]any{"sources": map[string]any{"claude-code": []string{"old-name"}}},
			"2026-12-10": map[string]any{"sources": map[string]any{"claude-code": []string{"recent-name"}}},
		}},
		"decisionsByEndpoint": map[string]any{fixture.origin: map[string]any{
			"2026-11-05": map[string]any{"id-old": map[string]any{"model": "old-name", "display": "old-name"}},
		}},
		"ledgerState": map[string]any{"dates": map[string]any{
			"2026-11-05": map[string]any{"volume": "1", "offset": 10, "prefixHash": "h1"},
			"2026-12-10": map[string]any{"volume": "2", "offset": 20, "prefixHash": "h2"},
		}},
	}
	marker := map[string]any{
		"version":       routing.MarkerVersion,
		"activatedAt":   "2026-11-01T00:00:00Z",
		"frozenThrough": "2026-12-01",
		"endpoints":     []string{fixture.origin},
	}
	writeRoutingFilesRaw(t, fixture.stateDir, main, marker)
}

func bucketDates(state map[string]any, table, endpoint string) map[string]bool {
	dates := map[string]bool{}
	side, ok := state[table].(map[string]any)
	if !ok {
		return dates
	}
	bucket, ok := side[endpoint].(map[string]any)
	if !ok {
		return dates
	}
	for date := range bucket {
		dates[date] = true
	}
	return dates
}

func ledgerDates(state map[string]any) map[string]bool {
	dates := map[string]bool{}
	ledger, ok := state["ledgerState"].(map[string]any)
	if !ok {
		return dates
	}
	positions, ok := ledger["dates"].(map[string]any)
	if !ok {
		return dates
	}
	for date := range positions {
		dates[date] = true
	}
	return dates
}

func TestRoutingSyncWritesStateMarkerAndCommitsCursorBeforeUpload(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	// A steady-state `on` round: the bound is already on disk and this batch's usage
	// date lies outside it, so the delivered key must survive the write. The
	// activation-day round, where the bound the read reports is empty, is
	// TestRoutingSyncFirstEnableRoundPrunesAtTheActivatedBound.
	seedEnabledMarker(t, fixture)
	round := enabledRound(fixture.origin)
	round.Diagnostics.AddCount(routing.CounterRenamed, 1)
	fixture.handRound(round, true, true)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	// The optimistic delivered key for this batch's claude row is on disk.
	state := readRoutingState(t, fixture.stateDir)
	asserted := bucketDates(state, "deliveredByEndpoint", fixture.origin)
	if !asserted["2026-12-20"] {
		t.Fatalf("delivered dates = %v, want the batch's usage date", asserted)
	}
	body, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.StateFileName))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "renamed-model") {
		t.Fatalf("routing.json = %s, want the delivered key the payload carries", body)
	}
	// The marker is merge-on-write: a bound and activation stamp that already exist
	// are never moved, and the endpoint stays registered (spec L213).
	marker := readRoutingMarker(t, fixture.stateDir)
	if marker["frozenThrough"] != "2026-12-01" {
		t.Fatalf("frozenThrough = %v, want the existing bound untouched", marker["frozenThrough"])
	}
	if marker["activatedAt"] != "2026-11-01T00:00:00Z" {
		t.Fatalf("activatedAt = %v, want the existing stamp untouched", marker["activatedAt"])
	}
	if !strings.Contains(fmt.Sprint(marker["endpoints"]), fixture.origin) {
		t.Fatalf("endpoints = %v, want the bucket registered", marker["endpoints"])
	}
	// The round's own counters reached the diagnostics file.
	if got := diagnosticsCount(t, fixture.stateDir, routing.CounterRenamed); got != 1 {
		t.Fatalf("%s count = %d, want 1", routing.CounterRenamed, got)
	}
	if got := diagnosticsCount(t, fixture.stateDir, routing.CounterScanned); got != 3 {
		t.Fatalf("%s count = %d, want 3", routing.CounterScanned, got)
	}
	// The deferred cursor committed only after the write landed.
	cursor, err := sessioncursor.Read(fixture.cursor, "claude-code")
	if err != nil {
		t.Fatalf("cursor absent after a successful write: %v", err)
	}
	entry := cursor.Files["project-a/session.jsonl"]
	if len(entry.Snapshots) != 1 || entry.Snapshots[0].Model != "renamed-model" {
		t.Fatalf("cursor entry = %+v, want the named snapshot", entry)
	}
	assertAbsent(t, fixture.cursor+".lock", "the cursor lock")
	if fixture.upload.snapshotCounts(contract.SourceClaudeCode) != 1 {
		t.Fatalf("claude rows uploaded = %v, want 1", fixture.upload.models(contract.SourceClaudeCode))
	}
}

// TestRoutingSyncOffRoundWithoutMarkerWritesNoMarker pins the write point's use
// of round.WriteMarker: an off round whose marker is missing must persist the
// delivered keys and must not create routing.enabled. Passing &round.Marker
// there would fail the whole write on ErrMarkerNotActivated.
func TestRoutingSyncOffRoundWithoutMarkerWritesNoMarker(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	fixture.env["TOKENBOARD_ROUTING"] = "off"
	round := enabledRound(fixture.origin)
	round.RoutingEnabled = false
	round.Outcome = routing.StateReadOutcome{Class: routing.StateFirstEnable, NeedsActivation: true}
	round.NeedsActivation = false
	round.WriteMarker = false
	round.Marker = routing.EnabledMarker{}
	fixture.handRound(round, false, false)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	if !strings.Contains(readStateJSONString(t, fixture.stateDir), "renamed-model") {
		t.Fatalf("routing.json must carry the off round's delivered keys")
	}
	assertAbsent(t, filepath.Join(fixture.stateDir, routing.MarkerFileName), "routing.enabled")
}

func readStateJSONString(t *testing.T, stateDir string) string {
	t.Helper()
	body, err := os.ReadFile(filepath.Join(stateDir, routing.StateFileName))
	if err != nil {
		t.Fatalf("read %s: %v", routing.StateFileName, err)
	}
	return string(body)
}

// TestRoutingSyncFirstEnableRoundPrunesAtTheActivatedBound pins the bound the
// write point prunes against when the state read classified the machine as a
// first enable. LoadState leaves outcome.FrozenThrough empty for that class
// (routing/state.go:190-196) because the day comes from the activation this
// round performs, so a write point that reads only the outcome prunes nothing on
// the round that sets the bound (spec L162: 裁剪按该分支定出的 R 执行).
//
// The shape is a machine that ran `off` for a while and is now turning renaming
// on: routing.json has delivered keys for an old day and no decisions, and there
// is no routing.enabled yet. Real dates (today and a day 400 back), not a frozen
// clock, so the assertion is about the bound the round actually computed.
func TestRoutingSyncFirstEnableRoundPrunesAtTheActivatedBound(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	location, err := time.LoadLocation(fixture.env["TOKENBOARD_TIMEZONE"])
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().In(location)
	today := now.Format("2006-01-02")
	ancient := now.AddDate(0, 0, -400).Format("2006-01-02")
	writeRoutingFilesRaw(t, fixture.stateDir, map[string]any{
		"version": routing.StateVersion,
		"deliveredByEndpoint": map[string]any{fixture.origin: map[string]any{
			ancient: map[string]any{"sources": map[string]any{"claude-code": []string{"alias-name"}}},
		}},
		"decisionsByEndpoint": map[string]any{},
		"ledgerState": map[string]any{"dates": map[string]any{
			ancient: map[string]any{"volume": "1", "offset": 10, "prefixHash": "h1"},
		}},
	}, nil)

	round := enabledRound(fixture.origin)
	// The provider's first-enable shape: no bound from the read, the marker carries
	// the one this round activated, and the round may write it.
	round.Now = now
	round.Outcome = routing.StateReadOutcome{Class: routing.StateFirstEnable, NeedsActivation: true}
	round.NeedsActivation = true
	round.Marker = routing.EnabledMarker{
		Version:       routing.MarkerVersion,
		ActivatedAt:   now.Format(time.RFC3339Nano),
		FrozenThrough: today,
		Endpoints:     []string{fixture.origin},
	}
	fixture.handRound(round, false, false)
	fixture.claude.snap[0].UsageDate = today

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	state := readRoutingState(t, fixture.stateDir)
	delivered := bucketDates(state, "deliveredByEndpoint", fixture.origin)
	if delivered[ancient] {
		t.Fatalf("the day inside the activated bound survived the first-enable prune: %v", delivered)
	}
	if positions := ledgerDates(state); positions[ancient] {
		t.Errorf("the pruned day's ledger position survived: %v", positions)
	}
	// An emptied bucket keeps its endpoint key as `{}` on both tables: dropping it
	// would make the next round read "endpoints[] has it, table does not" and fail
	// the source forever (spec L161).
	buckets, ok := state["deliveredByEndpoint"].(map[string]any)
	if !ok {
		t.Fatalf("deliveredByEndpoint = %v, want the endpoint map", state["deliveredByEndpoint"])
	}
	if _, ok := buckets[fixture.origin].(map[string]any); !ok {
		t.Errorf("deliveredByEndpoint lost the endpoint key: %v", buckets)
	}
	decisions, ok := state["decisionsByEndpoint"].(map[string]any)
	if !ok {
		t.Fatalf("decisionsByEndpoint = %v, want the endpoint map", state["decisionsByEndpoint"])
	}
	if _, ok := decisions[fixture.origin].(map[string]any); !ok {
		t.Errorf("decisionsByEndpoint lost the endpoint key: %v", decisions)
	}
	// The activated bound is today in the collection timezone, and a first enable
	// does not claim a reconstructed bound.
	marker := readRoutingMarker(t, fixture.stateDir)
	if marker["frozenThrough"] != today {
		t.Fatalf("frozenThrough = %v, want the collection day %q", marker["frozenThrough"], today)
	}
	if marker["boundsReconstructed"] == true {
		t.Errorf("a first enable must not set boundsReconstructed: %v", marker)
	}
	// This batch's own delivered key sits at the bound, so the same write prunes it
	// as well: inside the bound no rename is ever produced, so the record is not
	// consulted (spec L162). The rows still upload.
	if delivered[today] {
		t.Errorf("the activation day's delivered key survived, want it pruned with the bound: %v", delivered)
	}
	if fixture.upload.snapshotCounts(contract.SourceClaudeCode) != 1 {
		t.Fatalf("claude rows = %v, want the batch uploaded", fixture.upload.models(contract.SourceClaudeCode))
	}
}

// TestRoutingSyncPrunesInsideBoundAndDropsLedger pins the normal prune mode:
// every day at or inside the round's bound leaves both tables together with its
// ledger position, and a day outside the bound is untouched.
func TestRoutingSyncPrunesInsideBoundAndDropsLedger(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	diskStateWithHistory(t, fixture)
	round := enabledRound(fixture.origin)
	round.State.LedgerState.Dates["2026-12-20"] = routing.LedgerPosition{Volume: "3", Offset: 30, PrefixHash: "h3"}
	fixture.handRound(round, false, false)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	state := readRoutingState(t, fixture.stateDir)
	if delivered := bucketDates(state, "deliveredByEndpoint", fixture.origin); delivered["2026-11-05"] {
		t.Errorf("delivered kept the date inside the bound: %v", delivered)
	} else if !delivered["2026-12-10"] || !delivered["2026-12-20"] {
		t.Errorf("delivered dates = %v, want the days outside the bound", delivered)
	}
	if decisions := bucketDates(state, "decisionsByEndpoint", fixture.origin); decisions["2026-11-05"] {
		t.Errorf("decisions kept the date inside the bound: %v", decisions)
	}
	if positions := ledgerDates(state); positions["2026-11-05"] {
		t.Errorf("ledgerState kept the pruned day's position: %v", positions)
	} else if !positions["2026-12-10"] || !positions["2026-12-20"] {
		t.Errorf("ledgerState positions = %v, want the days outside the bound", positions)
	}
}

// TestRoutingSyncStateFullRoundKeepsLedger pins the state-full round: hitting
// the decision cap entitles it to stop new renaming and nothing else, so the
// pruned day's ledger position stays (routing.PruneEntriesOnly) and the payload
// keeps its keys.
func TestRoutingSyncStateFullRoundKeepsLedger(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	diskStateWithHistory(t, fixture)
	round := enabledRound(fixture.origin)
	round.Diagnostics.AddCount(routing.CounterStateFull, 1)
	round.Diagnostics.SetFlag(routing.FlagStateFull, true)
	fixture.handRound(round, false, false)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("a state-full round must not fail the run: code = %d stdout=%q stderr=%q", code, stdout, stderr)
	}
	if fixture.upload.snapshotCounts(contract.SourceClaudeCode) != 1 {
		t.Fatalf("claude rows uploaded = %v, want the key-preserving payload", fixture.upload.models(contract.SourceClaudeCode))
	}
	state := readRoutingState(t, fixture.stateDir)
	if delivered := bucketDates(state, "deliveredByEndpoint", fixture.origin); delivered["2026-11-05"] {
		t.Errorf("delivered kept the date inside the bound: %v", delivered)
	}
	if !ledgerDates(state)["2026-11-05"] {
		t.Errorf("a state-full round must keep ledger positions: %v", ledgerDates(state))
	}
}

// TestRoutingSyncMainWriteFailureYieldsClaudeCode pins the write-failure shape:
// only claude-code yields, the other sources still upload, the deferred cursor is
// never committed, claude's pending cursor entry is never acknowledged, and the
// run defers with ExitTransient without touching the upload backoff state.
func TestRoutingSyncMainWriteFailureYieldsClaudeCode(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	// Hook mode, because that is where an acknowledgement could happen at all: the
	// run must not clear a pending entry for rows it never delivered.
	fixture.env["TOKENBOARD_HOOK_MODE"] = "1"
	seedPendingCursor(t, fixture.cursor)
	before, err := os.ReadFile(fixture.cursor)
	if err != nil {
		t.Fatal(err)
	}
	// A directory where routing.json belongs: the writer refuses to overwrite
	// what it cannot read, which is the main-table failure.
	if err := os.Mkdir(filepath.Join(fixture.stateDir, routing.StateFileName), 0o700); err != nil {
		t.Fatal(err)
	}
	round := enabledRound(fixture.origin)
	fixture.handRound(round, true, true)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitTransient {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitTransient, stdout, stderr)
	}
	if fixture.upload.snapshotCounts(contract.SourceClaudeCode) != 0 {
		t.Fatalf("the yielded source is still in the payload: %v", fixture.upload.models(contract.SourceClaudeCode))
	}
	if fixture.upload.snapshotCounts(contract.SourceCodex) != 1 {
		t.Fatalf("the other sources must still upload, got %v", fixture.upload.models(contract.SourceCodex))
	}
	// The cursor was released, not written and not acknowledged: no new entry, the
	// pending flag intact, and no lock left behind.
	after, err := os.ReadFile(fixture.cursor)
	if err != nil {
		t.Fatalf("the cursor must survive the yield: %v", err)
	}
	if string(after) != string(before) {
		t.Errorf("the hook cursor changed across a yielded write:\n%s\n%s", before, after)
	}
	assertAbsent(t, fixture.cursor+".lock", "the cursor lock")
	// The state files were not touched: routing.json is still the directory.
	info, err := os.Stat(filepath.Join(fixture.stateDir, routing.StateFileName))
	if err != nil || !info.IsDir() {
		t.Fatalf("routing.json changed shape under a failed write: info=%v err=%v", info, err)
	}
	assertAbsent(t, filepath.Join(fixture.stateDir, routing.MarkerFileName), "routing.enabled")
	// The yield is a diagnostic, not an upload failure: no backoff, and the
	// failure checkpoint the skill writes keys off the exit code.
	assertAbsent(t, filepath.Join(fixture.stateDir, "upload-backoff.json"), "upload-backoff.json")
	assertAbsent(t, filepath.Join(fixture.stateDir, "last-failure.json"), "last-failure.json")
	if got := diagnosticsCount(t, fixture.stateDir, routing.CounterStateUnwritable); got != 1 {
		t.Fatalf("%s count = %d, want 1", routing.CounterStateUnwritable, got)
	}
	if !strings.Contains(stderr, "claude-code") {
		t.Errorf("stderr %q must name the yielded source", stderr)
	}
}

func seedPendingCursor(t *testing.T, path string) {
	t.Helper()
	// A zero-snapshot pending entry is the shape AcknowledgePendingUploads clears
	// with an empty acknowledged set, so it is the entry that proves whether the
	// yielded source was really dropped from collectedSources.
	cursor := sessioncursor.NewState(string(contract.SourceClaudeCode))
	pending := true
	cursor.Files["legacy/project/session.jsonl"] = sessioncursor.Entry{
		Snapshots:     []sessioncursor.Snapshot{},
		PendingUpload: &pending,
		UpdatedAt:     "2026-12-20T00:00:00.000Z",
	}
	if err := sessioncursor.Write(path, cursor); err != nil {
		t.Fatal(err)
	}
}

// TestRoutingSyncYieldOnEmptyPayloadSkipsUpload pins the last branch of the
// yield shape: when yielding claude-code leaves nothing to deliver, the run must
// not post the empty keep-alive batch (which would record a success and clear the
// backoff for a run that delivered nothing).
func TestRoutingSyncYieldOnEmptyPayloadSkipsUpload(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	fixture.env["TOKENBOARD_HOOK_MODE"] = "1"
	if err := os.Mkdir(filepath.Join(fixture.stateDir, routing.StateFileName), 0o700); err != nil {
		t.Fatal(err)
	}
	fixture.handRound(enabledRound(fixture.origin), true, true)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "claude-code")
	if code != ExitTransient {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitTransient, stdout, stderr)
	}
	if fixture.upload.ingestsSeen() != 0 {
		t.Fatalf("an all-yield run must not upload, saw %d ingest batches", fixture.upload.ingestsSeen())
	}
	if strings.Contains(stdout, "upserted") {
		t.Errorf("stdout %q reports an upload that never happened", stdout)
	}
	assertAbsent(t, filepath.Join(fixture.stateDir, "upload-backoff.json"), "upload-backoff.json")
	assertAbsent(t, fixture.cursor, "the hook cursor")
}

// TestRoutingSyncMarkerWriteFailureStillUploads pins the one write failure that
// must NOT yield: the main table landed, so the decisions are reproducible and
// only routing.enabled is missing.
func TestRoutingSyncMarkerWriteFailureStillUploads(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	if err := os.Mkdir(filepath.Join(fixture.stateDir, routing.MarkerFileName), 0o700); err != nil {
		t.Fatal(err)
	}
	round := enabledRound(fixture.origin)
	fixture.handRound(round, true, true)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	if fixture.upload.snapshotCounts(contract.SourceClaudeCode) != 1 {
		t.Fatalf("claude must upload after a marker-only failure: %v", fixture.upload.models(contract.SourceClaudeCode))
	}
	if !strings.Contains(readStateJSONString(t, fixture.stateDir), "renamed-model") {
		t.Errorf("the main table must have landed")
	}
	info, err := os.Stat(filepath.Join(fixture.stateDir, routing.MarkerFileName))
	if err != nil || !info.IsDir() {
		t.Fatalf("routing.enabled was overwritten despite being unreadable: info=%v err=%v", info, err)
	}
	// The cursor committed: the write that mattered succeeded.
	if _, statErr := os.Stat(fixture.cursor); statErr != nil {
		t.Errorf("the deferred cursor was not committed: %v", statErr)
	}
	if got := diagnosticsCount(t, fixture.stateDir, routing.CounterStateUnwritable); got != 1 {
		t.Fatalf("%s count = %d, want 1", routing.CounterStateUnwritable, got)
	}
}

// TestRoutingSyncCursorCommitFailureAbortsUploadAsTransient pins the third
// failure shape: the routing state landed but the cursor could not be written.
// The whole round is dropped (no upload at all) and the run defers, because the
// cursor would otherwise stay behind the delivered rows.
func TestRoutingSyncCursorCommitFailureAbortsUploadAsTransient(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	round := enabledRound(fixture.origin)
	// An unnamed handle fails inside Commit, which is what a cursor write error
	// looks like to the caller.
	fixture.handRound(round, true, false)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitTransient {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitTransient, stdout, stderr)
	}
	if fixture.upload.ingestsSeen() != 0 {
		t.Fatalf("a failed cursor commit must not upload, saw %d ingest batches", fixture.upload.ingestsSeen())
	}
	// The pre-upload write stays: it is the conservative direction.
	if !strings.Contains(readStateJSONString(t, fixture.stateDir), "renamed-model") {
		t.Errorf("the routing state written before the commit must stay on disk")
	}
	assertAbsent(t, fixture.cursor, "the hook cursor")
	assertAbsent(t, filepath.Join(fixture.stateDir, "upload-backoff.json"), "upload-backoff.json")
}

// TestRoutingSyncCommitFailureReportsSourceFailuresFirst pins the exit precedence
// when a cursor commit aborts the round while another source failed: the run still
// reports the failure it was asked to fail on (the planned sync sets
// TOKENBOARD_FAIL_ON_SOURCE_ERROR=1), instead of masking it behind the transient
// code. The paused branch and the empty-payload yield already order it this way,
// and so does the tail: a failure wins over a yield.
func TestRoutingSyncCommitFailureReportsSourceFailuresFirst(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	fixture.env["TOKENBOARD_FAIL_ON_SOURCE_ERROR"] = "1"
	stubSource(t, contract.SourceCodex, &captureProvider{err: errors.New("codex session scan failed")})
	// An unnamed handle: Commit returns its error, which aborts the upload.
	fixture.handRound(enabledRound(fixture.origin), true, false)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitFailure {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitFailure, stdout, stderr)
	}
	if !strings.Contains(stderr, "One or more sources failed") || !strings.Contains(stderr, "codex") {
		t.Errorf("stderr %q lacks the failure summary the run was asked to fail on", stderr)
	}
	if fixture.upload.ingestsSeen() != 0 {
		t.Fatalf("a failed cursor commit must not upload, saw %d ingest batches", fixture.upload.ingestsSeen())
	}
	// The routing state written before the commit stays (same as the transient case).
	if !strings.Contains(readStateJSONString(t, fixture.stateDir), "renamed-model") {
		t.Errorf("the routing state written before the commit must stay on disk")
	}
}

// TestRoutingSyncUnchangedWriteStillCommitsCursor pins the writer's short circuit:
// when the sets on disk already equal this round's, no routing file is touched, and
// the deferred cursor must be committed anyway — "no new routing keys" and "nothing
// changed in the scan state" are different facts (routing.WriteStateAtomic).
func TestRoutingSyncUnchangedWriteStillCommitsCursor(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	round := enabledRound(fixture.origin)
	// Seed exactly what this round will produce, spelled as indented JSON so a
	// rewrite by the writer (which marshals compactly) would change the bytes and
	// the no-touch assertion below could not pass by coincidence.
	mainBody, err := json.MarshalIndent(map[string]any{
		"version": routing.StateVersion,
		"deliveredByEndpoint": map[string]any{fixture.origin: map[string]any{
			"2026-12-20": map[string]any{"sources": map[string]any{"claude-code": []string{"renamed-model"}}},
		}},
		"decisionsByEndpoint": map[string]any{fixture.origin: map[string]any{}},
		"ledgerState":         map[string]any{"dates": map[string]any{}},
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	markerBody, err := json.MarshalIndent(map[string]any{
		"version":       routing.MarkerVersion,
		"activatedAt":   round.Marker.ActivatedAt,
		"frozenThrough": round.Marker.FrozenThrough,
		"endpoints":     round.Marker.Endpoints,
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fixture.stateDir, routing.StateFileName), mainBody, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(fixture.stateDir, routing.MarkerFileName), markerBody, 0o600); err != nil {
		t.Fatal(err)
	}
	fixture.handRound(round, true, true)

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	after, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.StateFileName))
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(mainBody) {
		t.Errorf("an equal round rewrote routing.json:\n%s\n%s", mainBody, after)
	}
	afterMarker, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.MarkerFileName))
	if err != nil {
		t.Fatal(err)
	}
	if string(afterMarker) != string(markerBody) {
		t.Errorf("an equal round rewrote routing.enabled:\n%s\n%s", markerBody, afterMarker)
	}
	cursor, err := sessioncursor.Read(fixture.cursor, "claude-code")
	if err != nil {
		t.Fatalf("the cursor was not committed after an unchanged write: %v", err)
	}
	entry := cursor.Files["project-a/session.jsonl"]
	if len(entry.Snapshots) != 1 || entry.Snapshots[0].Model != "renamed-model" {
		t.Fatalf("cursor entry = %+v, want the named snapshot", entry)
	}
	assertAbsent(t, fixture.cursor+".lock", "the cursor lock")
}

// TestRoutingSyncCollectAbortWritesNoRoutingState pins that a run which never
// reaches the write point never touches the routing files: the collect abort is
// the early return the write order was designed around.
func TestRoutingSyncCollectAbortWritesNoRoutingState(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	fixture.claude.err = errors.New("claude session scan failed")
	fixture.claude.onCollect = func(options collect.Options) {
		// Even a provider that reported a round before failing must not get it
		// written: collectAll returns the zero collection on an abort.
		if options.RoutingResult != nil {
			options.RoutingResult(enabledRound(fixture.origin))
		}
	}

	code, _, stderr := run(t, fixture.env, "sync", "--source", "claude-code")
	if code != ExitFailure {
		t.Fatalf("code = %d, want %d; stderr=%q", code, ExitFailure, stderr)
	}
	assertAbsent(t, filepath.Join(fixture.stateDir, routing.StateFileName), "routing.json")
	assertAbsent(t, filepath.Join(fixture.stateDir, routing.MarkerFileName), "routing.enabled")
	assertAbsent(t, filepath.Join(fixture.stateDir, "routing-diagnostics.json"), "routing-diagnostics.json")
}

// TestRoutingSyncPausedRunWritesNoRoutingState pins the other early return: the
// pause branch is ahead of the write point, so a paused sync files no routing
// state and commits no cursor.
func TestRoutingSyncPausedRunWritesNoRoutingState(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	pause := time.Now().UTC().Add(time.Hour).Format(time.RFC3339Nano)
	if err := os.WriteFile(filepath.Join(fixture.stateDir, "upload-backoff.json"),
		[]byte(`{"version":2,"sources":{"all":{"consecutiveFailures":5,"lastErrorSummary":"seeded","pausedUntil":"`+pause+`"}}}`),
		0o600); err != nil {
		t.Fatal(err)
	}
	round := enabledRound(fixture.origin)
	fixture.handRound(round, true, true)

	code, _, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stderr=%q", code, ExitOK, stderr)
	}
	assertAbsent(t, filepath.Join(fixture.stateDir, routing.StateFileName), "routing.json")
	assertAbsent(t, filepath.Join(fixture.stateDir, routing.MarkerFileName), "routing.enabled")
	assertAbsent(t, fixture.cursor, "the hook cursor")
	// The deferred handle was closed, not committed: its scan lock is released too.
	assertAbsent(t, fixture.cursor+".lock", "the cursor lock")
}

// TestRoutingSyncProviderFailureLeavesRoutingFilesIntact pins that a non-fatal
// claude failure (no round reported) never rewrites the state a previous round
// filed, and that a verified lock holder is not gated by the state on disk.
func TestRoutingSyncProviderFailureLeavesRoutingFilesIntact(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	diskStateWithHistory(t, fixture)
	beforeState, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.StateFileName))
	if err != nil {
		t.Fatal(err)
	}
	beforeMarker, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.MarkerFileName))
	if err != nil {
		t.Fatal(err)
	}
	fixture.claude.err = errors.New("claude dedupe failed")

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	afterState, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.StateFileName))
	if err != nil {
		t.Fatal(err)
	}
	afterMarker, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.MarkerFileName))
	if err != nil {
		t.Fatal(err)
	}
	if string(afterState) != string(beforeState) {
		t.Errorf("routing.json changed without a round:\n%s\n%s", beforeState, afterState)
	}
	if string(afterMarker) != string(beforeMarker) {
		t.Errorf("routing.enabled changed without a round:\n%s\n%s", beforeMarker, afterMarker)
	}
	assertAbsent(t, filepath.Join(fixture.stateDir, "routing-diagnostics.json"), "routing-diagnostics.json")
}

// --- the lock gate ---

// seedEnabledMarker files a routing.enabled marker, which is what makes a
// machine "has ever renamed": every gate test starts from here.
func seedEnabledMarker(t *testing.T, fixture *routingSyncFixture) {
	t.Helper()
	writeRoutingFilesRaw(t, fixture.stateDir, map[string]any{
		"version": routing.StateVersion,
		"deliveredByEndpoint": map[string]any{fixture.origin: map[string]any{
			"2026-12-10": map[string]any{"sources": map[string]any{"claude-code": []string{"recent-name"}}},
		}},
		"decisionsByEndpoint": map[string]any{fixture.origin: map[string]any{
			"2026-12-10": map[string]any{"id-1": map[string]any{"model": "recent-name", "display": "recent-name"}},
		}},
		"ledgerState": map[string]any{"dates": map[string]any{}},
	}, map[string]any{
		"version":       routing.MarkerVersion,
		"activatedAt":   "2026-11-01T00:00:00Z",
		"frozenThrough": "2026-12-01",
		"endpoints":     []string{fixture.origin},
	})
}

func TestLockTokenGateYieldsClaudeWithoutValidToken(t *testing.T) {
	for _, testCase := range []struct {
		name  string
		token string
	}{
		{name: "no token", token: ""},
		{name: "stale token", token: "00000000000000000000000000000000"},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			fixture := newRoutingSyncFixture(t)
			seedEnabledMarker(t, fixture)
			stateBytes, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.StateFileName))
			if err != nil {
				t.Fatal(err)
			}
			fixture.handRound(enabledRound(fixture.origin), true, true)
			fixture.env["TOKENBOARD_COLLECTOR_LOCK_HELD"] = "1"
			if testCase.token != "" {
				fixture.env[collectorLockTokenEnv] = testCase.token
			}
			// Fail-on-source-error is what tells a yield apart from a source
			// failure: a failure would exit 1 here, a yield must still exit 75.
			fixture.env["TOKENBOARD_FAIL_ON_SOURCE_ERROR"] = "1"

			code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
			if code != ExitTransient {
				t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitTransient, stdout, stderr)
			}
			if len(fixture.claude.options) != 0 {
				t.Fatalf("the provider must never run, saw %d calls", len(fixture.claude.options))
			}
			if fixture.upload.snapshotCounts(contract.SourceClaudeCode) != 0 {
				t.Fatalf("claude rows must not reach the payload: %v", fixture.upload.models(contract.SourceClaudeCode))
			}
			if fixture.upload.snapshotCounts(contract.SourceCodex) != 1 {
				t.Fatalf("the other sources must upload, got %v", fixture.upload.models(contract.SourceCodex))
			}
			afterBytes, err := os.ReadFile(filepath.Join(fixture.stateDir, routing.StateFileName))
			if err != nil {
				t.Fatal(err)
			}
			if string(afterBytes) != string(stateBytes) {
				t.Errorf("neither table may be written:\n%s\n%s", stateBytes, afterBytes)
			}
			assertAbsent(t, fixture.cursor, "the hook cursor")
			assertAbsent(t, filepath.Join(fixture.stateDir, "upload-backoff.json"), "upload-backoff.json")
			if got := diagnosticsCount(t, fixture.stateDir, routing.CounterLockBusy); got != 1 {
				t.Fatalf("%s count = %d, want 1", routing.CounterLockBusy, got)
			}
		})
	}
}

// TestLockTokenGateYieldsFirstEnableRoundWhenSwitchIsOn pins the second half of
// the gate's condition: TOKENBOARD_ROUTING=on is itself enough to require a
// proven lock. A first enable has no marker, no decisions and no main table yet
// — routing.LoadState's first-enable class — and it is exactly the round that
// would produce this machine's first renames, which spec L204 wants under
// collector-run.lock like any other rename. The switch-off shape stays a
// passthrough (TestLockTokenGateIgnoresMachinesThatNeverEnabledRouting).
func TestLockTokenGateYieldsFirstEnableRoundWhenSwitchIsOn(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	location, err := time.LoadLocation(fixture.env["TOKENBOARD_TIMEZONE"])
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().In(location)
	round := enabledRound(fixture.origin)
	round.Now = now
	round.Outcome = routing.StateReadOutcome{Class: routing.StateFirstEnable, NeedsActivation: true}
	round.NeedsActivation = true
	round.Marker = routing.EnabledMarker{
		Version:       routing.MarkerVersion,
		ActivatedAt:   now.Format(time.RFC3339Nano),
		FrozenThrough: now.Format("2006-01-02"),
		Endpoints:     []string{fixture.origin},
	}
	fixture.handRound(round, true, true)
	fixture.env["TOKENBOARD_COLLECTOR_LOCK_HELD"] = "1"
	// Fail-on-source-error is what tells a yield apart from a source failure:
	// a failure would exit 1 here, a yield must still exit 75.
	fixture.env["TOKENBOARD_FAIL_ON_SOURCE_ERROR"] = "1"

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitTransient {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitTransient, stdout, stderr)
	}
	if len(fixture.claude.options) != 0 {
		t.Fatalf("the provider must never run, saw %d calls", len(fixture.claude.options))
	}
	if fixture.upload.snapshotCounts(contract.SourceClaudeCode) != 0 {
		t.Fatalf("claude rows must not reach the payload: %v", fixture.upload.models(contract.SourceClaudeCode))
	}
	if fixture.upload.snapshotCounts(contract.SourceCodex) != 1 {
		t.Fatalf("the other sources must upload, got %v", fixture.upload.models(contract.SourceCodex))
	}
	// The gated round never reached the write point: nothing new was activated.
	assertAbsent(t, filepath.Join(fixture.stateDir, routing.StateFileName), "routing.json")
	assertAbsent(t, filepath.Join(fixture.stateDir, routing.MarkerFileName), "routing.enabled")
	assertAbsent(t, fixture.cursor, "the hook cursor")
	if got := diagnosticsCount(t, fixture.stateDir, routing.CounterLockBusy); got != 1 {
		t.Fatalf("%s count = %d, want 1", routing.CounterLockBusy, got)
	}
}

// TestLockTokenGateAcceptsTheMatchingOwnerToken pins the recursion the gate
// exists to allow: an outer holder that hands its own lock token through may
// still run claude-code.
func TestLockTokenGateAcceptsTheMatchingOwnerToken(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	seedEnabledMarker(t, fixture)
	fixture.handRound(enabledRound(fixture.origin), false, false)
	held, err := state.Acquire(filepath.Join(fixture.stateDir, "collector-run.lock"), time.Second)
	if err != nil || held == nil {
		t.Fatalf("hold the collector lock: lock=%v err=%v", held, err)
	}
	defer func() { _ = held.Release() }()
	fixture.env["TOKENBOARD_COLLECTOR_LOCK_HELD"] = "1"
	fixture.env[collectorLockTokenEnv] = held.Owner.Token

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	if len(fixture.claude.options) != 1 {
		t.Fatalf("provider calls = %d, want 1", len(fixture.claude.options))
	}
	if fixture.upload.snapshotCounts(contract.SourceClaudeCode) != 1 {
		t.Fatalf("claude rows = %v, want the batch uploaded", fixture.upload.models(contract.SourceClaudeCode))
	}
	if !strings.Contains(readStateJSONString(t, fixture.stateDir), "renamed-model") {
		t.Errorf("the verified holder's round must be written")
	}
}

// TestLockTokenGateIgnoresMachinesThatNeverEnabledRouting pins the passthrough:
// no marker, no decisions and the switch off means an inherited lock keeps its
// current meaning. The switch-on half of the gate — the first-enable round, which
// would produce this machine's first renames — is pinned by
// TestLockTokenGateYieldsFirstEnableRoundWhenSwitchIsOn.
func TestLockTokenGateIgnoresMachinesThatNeverEnabledRouting(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	fixture.env["TOKENBOARD_ROUTING"] = "off"
	fixture.handRound(enabledRound(fixture.origin), false, false)
	fixture.env["TOKENBOARD_COLLECTOR_LOCK_HELD"] = "1"

	code, stdout, stderr := run(t, fixture.env, "sync", "--source", "all")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	if len(fixture.claude.options) != 1 {
		t.Fatalf("provider calls = %d, want 1", len(fixture.claude.options))
	}
	// The round still filed its counters; what must be missing is the yield.
	if got := diagnosticsCount(t, fixture.stateDir, routing.CounterLockBusy); got != 0 {
		t.Fatalf("%s count = %d, want no yield on a machine that never enabled routing", routing.CounterLockBusy, got)
	}
}

// TestLockTokenGateKeepsReadOnlyCommandsCollecting pins the exception: preview
// replays cached decisions and must not lose its claude output to the gate.
func TestLockTokenGateKeepsReadOnlyCommandsCollecting(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	seedEnabledMarker(t, fixture)
	fixture.claude.snap = []contract.Snapshot{{
		Source: contract.SourceClaudeCode, UsageDate: "2026-12-20", Timezone: "UTC",
		Model: "renamed-model", TotalTokens: 24, CollectedAt: "2026-12-20T03:00:00.000Z",
	}}
	fixture.env["TOKENBOARD_COLLECTOR_LOCK_HELD"] = "1"

	code, stdout, stderr := run(t, fixture.env, "preview", "--source", "claude-code")
	if code != ExitOK {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	if !strings.Contains(stdout, "renamed-model") {
		t.Errorf("preview = %q, want the claude snapshots", stdout)
	}
	if len(fixture.claude.options) != 1 {
		t.Fatalf("provider calls = %d, want 1", len(fixture.claude.options))
	}
	if !fixture.claude.options[0].RoutingReadOnly {
		t.Errorf("preview must stay read-only for the provider")
	}
}

// TestLockTokenGateHoldsTheClaudeWarmWatermark pins warm-hooks: the gate must
// stop the claude high-water mark from advancing (it would let later hook runs
// skip files) while the codex warm proceeds.
func TestLockTokenGateHoldsTheClaudeWarmWatermark(t *testing.T) {
	fixture := newRoutingSyncFixture(t)
	seedEnabledMarker(t, fixture)
	watermark := float64(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC).UnixMilli())
	if err := sessioncursor.WarmHookCursorHighWater(sessioncursor.WarmInput{
		StateDir: fixture.stateDir, Source: contract.SourceClaudeCode, HighWaterMs: watermark,
	}); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(fixture.cursor)
	if err != nil {
		t.Fatal(err)
	}
	fixture.env["TOKENBOARD_COLLECTOR_LOCK_HELD"] = "1"

	code, stdout, stderr := run(t, fixture.env, "warm-hooks")
	if code != ExitTransient {
		t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitTransient, stdout, stderr)
	}
	after, err := os.ReadFile(fixture.cursor)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(before) {
		t.Errorf("the claude high-water advanced under an unverified lock:\n%s\n%s", before, after)
	}
	if strings.Contains(stdout, "claude-code") {
		t.Errorf("warmed list %q must not claim claude-code", stdout)
	}
	codexCursor := filepath.Join(fixture.stateDir, "codex-cursor.json")
	cursor, err := sessioncursor.Read(codexCursor, "codex")
	if err != nil {
		t.Fatalf("the codex cursor must still warm: %v", err)
	}
	if _, ok := cursor.ExtraValue("lastScanHighWaterMs"); !ok {
		t.Errorf("codex cursor carries no high-water mark")
	}
	if got := diagnosticsCount(t, fixture.stateDir, routing.CounterLockBusy); got != 1 {
		t.Fatalf("%s count = %d, want 1", routing.CounterLockBusy, got)
	}
}
