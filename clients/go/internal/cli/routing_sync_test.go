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
//     TestRoutingSyncYieldOnEmptyPayloadSkipsUpload and every
//     TestLockTokenGate... case (the set grows; nothing here counts it, and
//     TestAcceptance... covers the phase-2 matrix on the real provider).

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
	// The CLI prewarms the pricing catalogue ahead of the run lock, so every
	// sync/preview against this stub also sends a GET to the pricing endpoint.
	// It is not an upload: answer without a catalogue (the prewarm falls back to
	// the bundled static pricing) and without counting an ingest batch.
	if r.URL.Path == "/api/v1/model-pricing" {
		http.NotFound(w, r)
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

// --- phase 2 acceptance matrix (spec L287-L294) ---

// These cases drive the real claude-code provider over a corpus the test owns: a
// Claude home with usage rows plus a magpie ledger whose `model` names a gateway
// member the transcript never mentions. CLAUDE_CONFIG_DIR and every magpie
// candidate root (XDG, APPDATA, LOCALAPPDATA, home) point inside the temp home,
// with the ledger on the first root this platform probes, so neither the
// developer's own sessions nor their own gateway ledger can rename a row or move
// a golden - on Windows, which never looks at XDG_CONFIG_HOME, included.

const (
	// The transcript spelling and the gateway spelling of one call. None of these is a
	// pricing key in the bundled catalogue, so each rename is judged unpriced-vs-unpriced
	// - still a rename, never a same-price no-op.
	acceptanceAlias       = "tba-alias-x"
	acceptanceMember      = "tba-member-y"
	acceptanceFastAlias   = "tba-alias-fast"
	acceptanceFastMember  = "tba-member-fast"
	acceptanceOtherMember = "tba-member-late"
	// acceptanceBound sits before every usage date below, so the activation bound never
	// suppresses a rename: these cases test naming, not the first-enable gate.
	acceptanceBound = "2026-01-01"
	acceptanceStamp = "2026-12-10T02:00:00.000Z"
	acceptanceDate  = "2026-12-10"
)

type acceptanceHarness struct {
	t        *testing.T
	home     string
	stateDir string
	endpoint string
	origin   string
	env      map[string]string
	upload   *recordedUpload
	sessions string
	ledger   string

	mu             sync.Mutex
	ingestsRefused bool
}

func newAcceptanceHarness(t *testing.T) *acceptanceHarness {
	t.Helper()
	harness := &acceptanceHarness{t: t}
	server := httptest.NewServer(http.HandlerFunc(harness.serve))
	t.Cleanup(server.Close)

	home := t.TempDir()
	stateDir := t.TempDir()
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	origin, err := cursorScopeFromEndpoint(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	harness.upload = &recordedUpload{}
	harness.home = home
	harness.stateDir = stateDir
	harness.endpoint = server.URL
	harness.origin = origin
	harness.sessions = filepath.Join(home, "claude-config", "projects")
	if err := os.MkdirAll(filepath.Join(harness.sessions, "project-a"), 0o700); err != nil {
		t.Fatal(err)
	}
	harness.env = map[string]string{
		"HOME":                    home,
		"USERPROFILE":             home,
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_acceptance_token",
		"TOKENBOARD_ROUTING":      "on",
		"CLAUDE_CONFIG_DIR":       filepath.Join(home, "claude-config"),
		// All magpie candidate roots point inside the temp home; the ledger then
		// lands on the one this platform actually probes (magpieLedgerRoot), since
		// the loader skips XDG_CONFIG_HOME on Windows entirely.
		"XDG_CONFIG_HOME": filepath.Join(home, "xdg"),
		"APPDATA":         filepath.Join(home, "appdata"),
		"LOCALAPPDATA":    filepath.Join(home, "localappdata"),
		// TOKENBOARD_CCUSAGE_CONFIG is deliberately absent: this env is a closed map,
		// so an unset key means "no explicit config" rather than the maintainer's own,
		// and every rate these rounds judge comes from the bundled catalogue.
	}
	harness.ledger, _ = magpieLedgerRoot(t, home, func(key string) string { return harness.env[key] })
	return harness
}

// serve answers the /check probe and the ingest batches like recordedUpload, and can
// refuse every ingest so a test can drive an upload that dies after the routing state
// was already filed.
func (h *acceptanceHarness) serve(w http.ResponseWriter, r *http.Request) {
	// recordedUpload treats anything that is not the /check probe as an ingest
	// batch, and the harness has to fail the same request it records.
	if r.Method == http.MethodPost && !strings.HasSuffix(r.URL.Path, "/check") {
		h.mu.Lock()
		refuse := h.ingestsRefused
		h.mu.Unlock()
		if refuse {
			// Every attempt fails, so the uploader's three-try chain exhausts and the
			// batch really is not delivered.
			http.Error(w, "acceptance stub failure", http.StatusInternalServerError)
			return
		}
	}
	h.upload.handler(w, r)
}

// refuseIngests makes the stub answer every /ingest with a 500, which is how a test
// drives "the routing state landed and the upload did not".
func (h *acceptanceHarness) refuseIngests(refuse bool) {
	h.mu.Lock()
	h.ingestsRefused = refuse
	h.mu.Unlock()
}

// resetUploads forgets the recorded payload, so a later round's key set can be read
// on its own instead of as a sum over every round.
func (h *acceptanceHarness) resetUploads() {
	h.upload.mu.Lock()
	h.upload.batches = nil
	h.upload.mu.Unlock()
}

// usageRow appends one assistant transcript row; fast marks the fast service tier.
func (h *acceptanceHarness) usageRow(messageID, model string, input, output int, fast bool) {
	h.t.Helper()
	usage := map[string]any{"input_tokens": input, "output_tokens": output}
	if fast {
		usage["speed"] = "fast"
	}
	row, err := json.Marshal(map[string]any{
		"type":      "assistant",
		"timestamp": acceptanceStamp,
		"message":   map[string]any{"id": messageID, "model": model, "usage": usage},
	})
	if err != nil {
		h.t.Fatal(err)
	}
	h.append(filepath.Join(h.sessions, "project-a", "session.jsonl"), row)
}

// ledgerRow appends the gateway's record of the same call: `requested` is what the
// client asked for and `served` is the member that answered.
func (h *acceptanceHarness) ledgerRow(messageID, requested, served string) {
	h.t.Helper()
	row, err := json.Marshal(map[string]any{
		"t": acceptanceStamp, "agent": "claude", "provider": "uplink",
		"req": requested, "model": served, "served": served,
		"response_id": messageID, "in": 1000, "out": 200,
		"cache_read": 4000, "cache_write": 500, "status": 200,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	h.append(filepath.Join(h.ledger, "usage.jsonl"), row)
}

func (h *acceptanceHarness) append(path string, row []byte) {
	h.t.Helper()
	body, err := os.ReadFile(path)
	if err != nil && !os.IsNotExist(err) {
		h.t.Fatal(err)
	}
	if err := os.WriteFile(path, append(body, append(row, '\n')...), 0o600); err != nil {
		h.t.Fatal(err)
	}
}

// clearLedger removes the gateway ledger, which is what a rotated magpie volume or
// CC Switch's 30-day detail rollup leaves behind.
func (h *acceptanceHarness) clearLedger() {
	h.t.Helper()
	if err := os.Remove(filepath.Join(h.ledger, "usage.jsonl")); err != nil && !os.IsNotExist(err) {
		h.t.Fatal(err)
	}
}

// activate files routing.json plus routing.enabled with a bound old enough that
// every corpus date is renameable - the steady state a machine reaches the day
// after it turns the switch on.
func (h *acceptanceHarness) activate() {
	h.t.Helper()
	state := routing.State{
		Version: routing.StateVersion,
		DeliveredByEndpoint: map[string]map[string]routing.DeliveredDay{
			h.origin: {},
		},
		DecisionsByEndpoint: map[string]map[string]map[string]routing.Decision{
			h.origin: {},
		},
		LedgerState: routing.LedgerState{Dates: map[string]routing.LedgerPosition{}},
	}
	marker := routing.EnabledMarker{
		Version:       routing.MarkerVersion,
		ActivatedAt:   "2026-01-01T00:00:00Z",
		FrozenThrough: acceptanceBound,
		Endpoints:     []string{h.origin},
	}
	if _, err := routing.WriteStateAtomic(h.stateDir, state, &marker); err != nil {
		h.t.Fatal(err)
	}
}

// sync runs `tokenboard sync --source claude-code` over this harness and returns the
// claude payload keys with their token totals. Which chain runs is the env's business:
// TOKENBOARD_HOOK_MODE=1 selects the incremental hook path, its absence the full one.
func (h *acceptanceHarness) sync(args ...string) map[string]int64 {
	h.t.Helper()
	if _, ok := h.env["TOKENBOARD_ROUTING_DIAGNOSTICS"]; !ok {
		// The stage-1 bypass mount is its own acceptance subject; leaving it on
		// here would add a diagnostics bucket that has nothing to do with the
		// round under test.
		h.env["TOKENBOARD_ROUTING_DIAGNOSTICS"] = "off"
	}
	code, stdout, stderr := run(h.t, h.env, append([]string{"sync", "--source", "claude-code"}, args...)...)
	if code != ExitOK {
		h.t.Fatalf("sync code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	return h.claudeKeys()
}

func (h *acceptanceHarness) claudeKeys() map[string]int64 {
	h.t.Helper()
	keys := map[string]int64{}
	h.upload.mu.Lock()
	defer h.upload.mu.Unlock()
	for _, batch := range h.upload.batches {
		for _, snapshot := range batch {
			if snapshot.Source != contract.SourceClaudeCode {
				continue
			}
			keys[snapshot.UsageDate+"/"+snapshot.Model] += snapshot.TotalTokens
		}
	}
	return keys
}

func (h *acceptanceHarness) decisions() map[string]map[string]routing.Decision {
	h.t.Helper()
	body, err := os.ReadFile(filepath.Join(h.stateDir, routing.StateFileName))
	if err != nil {
		h.t.Fatalf("read %s: %v", routing.StateFileName, err)
	}
	var parsed struct {
		DecisionsByEndpoint map[string]map[string]map[string]routing.Decision `json:"decisionsByEndpoint"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		h.t.Fatalf("%s is not JSON: %v", routing.StateFileName, err)
	}
	return parsed.DecisionsByEndpoint[h.origin]
}

// displays flattens a day bucket into the names it files. Counting displays rather
// than identities is what lets a test say "one class, one name" without pinning the
// identity string's spelling.
func displays(bucket map[string]routing.Decision) map[string]int {
	counts := map[string]int{}
	for _, decision := range bucket {
		counts[decision.Display]++
	}
	return counts
}

// TestAcceptanceTwoChainParityNamesTheSameRows is spec L291: the full chain and the
// hook chain must land on the same (usageDate, model) keys over one ledger corpus, and
// the rename must actually have happened - the assertions name the target spellings,
// because a key-set comparison alone would stay green on a corpus that renamed nothing.
//
// Two separate state directories, not one shared: each chain has to derive the names
// from the ledger itself, so a routing.json written by the other chain could not hide a
// chain that never renamed anything.
//
// The corpus carries a fast-tier class beside a plain one, and CCUSAGE_MODEL_ALIASES is
// set for the whole first round, because the fast suffix is the shape most likely to
// diverge: it is applied by the display function and then stored in the decision, so a
// chain that re-normalized on replay would deliver the name with "-fast" twice.
func TestAcceptanceTwoChainParityNamesTheSameRows(t *testing.T) {
	fullChain := newAcceptanceHarness(t)
	hookChain := newAcceptanceHarness(t)
	for _, chain := range []*acceptanceHarness{fullChain, hookChain} {
		chain.usageRow("msg_parity_plain", acceptanceAlias, 10, 2, false)
		chain.usageRow("msg_parity_fast", acceptanceFastAlias, 6, 1, true)
		chain.ledgerRow("msg_parity_plain", acceptanceAlias, acceptanceMember)
		chain.ledgerRow("msg_parity_fast", acceptanceFastAlias, acceptanceFastMember)
		chain.activate()
	}
	hookChain.env["TOKENBOARD_HOOK_MODE"] = "1"

	t.Setenv("CCUSAGE_MODEL_ALIASES",
		acceptanceMember+"=Parity One,"+acceptanceFastMember+"=Parity Two")
	fullFirst := fullChain.sync()
	hookFirst := hookChain.sync()

	want := map[string]int64{
		acceptanceDate + "/Parity One":      12,
		acceptanceDate + "/Parity Two-fast": 7,
	}
	for name, keys := range map[string]map[string]int64{"full chain": fullFirst, "hook chain": hookFirst} {
		if len(keys) == 0 {
			t.Fatalf("%s delivered no claude rows at all", name)
		}
		if len(keys) != len(want) {
			t.Fatalf("%s keys = %v, want exactly %v", name, keys, want)
		}
		for key, tokens := range want {
			if keys[key] != tokens {
				t.Errorf("%s key %q = %d tokens, want %d (all: %v)", name, key, keys[key], tokens, keys)
			}
		}
		// The alias and both raw member ids must be gone: a chain that renamed nothing
		// still delivers the alias, and one that skipped the display step delivers the
		// raw member id.
		for _, unwrapped := range []string{acceptanceAlias, acceptanceFastAlias, acceptanceMember, acceptanceFastMember} {
			for key := range keys {
				if strings.HasSuffix(key, "/"+unwrapped) {
					t.Errorf("%s still delivered %q, want only the renamed displays", name, key)
				}
			}
		}
	}

	// Round 2 with the alias map rewritten. Both chains must reproduce the round-1
	// displays for the classes they booked; nothing new is decided, so a chain that
	// re-derived names here would upload keys no library has ever received.
	t.Setenv("CCUSAGE_MODEL_ALIASES",
		acceptanceMember+"=Rewritten One,"+acceptanceFastMember+"=Rewritten Two")
	for name, keys := range map[string]map[string]int64{
		"full chain": fullChain.sync(), "hook chain": hookChain.sync(),
	} {
		for _, moved := range []string{"Rewritten One", "Rewritten Two", "Rewritten Two-fast"} {
			for key := range keys {
				if strings.HasSuffix(key, "/"+moved) {
					t.Errorf("%s moved a booked class onto the new alias map: %q", name, key)
				}
			}
		}
	}
	for name, chain := range map[string]*acceptanceHarness{"full": fullChain, "hook": hookChain} {
		if got := displays(chain.decisions()[acceptanceDate]); len(got) != 2 ||
			got["Parity One"] != 1 || got["Parity Two-fast"] != 1 {
			t.Fatalf("%s chain decisions = %v, want exactly Parity One and Parity Two-fast", name, got)
		}
	}
}

// TestAcceptanceRoutingSwitchTypoStaysOffWithOneWarning is spec L294 and L227: any
// spelling but the exact lowercase "on" - here "ON" - leaves renaming off and prints
// exactly one warning line that does not echo the value. The safe direction is the
// whole point: a typo must not silently start renaming, and it must not start
// *reporting* a rename either, so the payload keeps the alias the machine was already
// delivering.
func TestAcceptanceRoutingSwitchTypoStaysOffWithOneWarning(t *testing.T) {
	for _, value := range []string{"ON", "yes"} {
		t.Run(value, func(t *testing.T) {
			chain := newAcceptanceHarness(t)
			chain.usageRow("msg_switch_typo", acceptanceAlias, 10, 2, false)
			chain.ledgerRow("msg_switch_typo", acceptanceAlias, acceptanceMember)
			chain.activate()
			chain.env["TOKENBOARD_ROUTING"] = value
			// The diagnostics switch has its own acceptance case; turning it off here
			// keeps "exactly one warning line" a claim about the routing switch and
			// nothing else in the run.
			chain.env["TOKENBOARD_ROUTING_DIAGNOSTICS"] = "off"

			code, stdout, stderr := run(t, chain.env, "sync", "--source", "claude-code")
			if code != ExitOK {
				t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
			}
			lines := 0
			for _, line := range strings.Split(stderr, "\n") {
				if strings.Contains(line, "TOKENBOARD_ROUTING") {
					lines++
				}
			}
			if lines != 1 {
				t.Fatalf("warning lines = %d, want exactly 1; stderr=%q", lines, stderr)
			}
			if strings.Contains(stderr, value) {
				t.Errorf("stderr echoes the raw switch value %q: %q", value, stderr)
			}
			keys := chain.claudeKeys()
			if keys[acceptanceDate+"/"+acceptanceAlias] != 12 {
				t.Fatalf("payload keys = %v, want the alias row undelivered-by-rename", keys)
			}
			// The bound the machine already has is untouched: a typo must not activate a
			// new round or move the bound forward.
			marker := readRoutingMarker(t, chain.stateDir)
			if marker["frozenThrough"] != acceptanceBound {
				t.Fatalf("frozenThrough = %v, want %q untouched", marker["frozenThrough"], acceptanceBound)
			}
			if got := chain.decisions()[acceptanceDate]; len(got) != 0 {
				t.Fatalf("decisions = %v, want none while the switch reads off", got)
			}
		})
	}
}

// TestAcceptanceDiagnosticsSwitchGatesOnlyStageOne is spec L294's pair for
// TOKENBOARD_ROUTING_DIAGNOSTICS: an explicit "off" stops the stage-1 bypass mount
// (the planned sync writes no diagnostics), an unrecognized value keeps the default
// "on" and says so once.
//
// It deliberately says nothing about stage-2: the round report and the lock-busy
// report are not gated by this switch (spec L214 wants the damaged-state counters
// visible on every round), and TestRoutingSyncWritesStateMarkerAndCommitsCursorBeforeUpload
// pins a stage-2 round landing with the switch off.
func TestAcceptanceDiagnosticsSwitchGatesOnlyStageOne(t *testing.T) {
	for _, testCase := range []struct {
		name     string
		value    string
		unset    bool
		wantFile bool
		wantWarn bool
	}{
		{name: "explicit off", value: "off"},
		{name: "default unset", unset: true, wantFile: true},
		{name: "unknown value", value: "yes", wantFile: true, wantWarn: true},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			chain := newAcceptanceHarness(t)
			chain.usageRow("msg_diag_switch", acceptanceAlias, 10, 2, false)
			chain.ledgerRow("msg_diag_switch", acceptanceAlias, acceptanceMember)
			// Renaming stays off and the machine is never activated, so no stage-2
			// round exists: whatever lands in routing-diagnostics.json came from the
			// stage-1 mount and nothing else.
			chain.env["TOKENBOARD_ROUTING"] = "off"
			if testCase.unset {
				delete(chain.env, "TOKENBOARD_ROUTING_DIAGNOSTICS")
			} else {
				chain.env["TOKENBOARD_ROUTING_DIAGNOSTICS"] = testCase.value
			}

			code, stdout, stderr := run(t, chain.env, "sync", "--source", "claude-code")
			if code != ExitOK {
				t.Fatalf("code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
			}
			warned := strings.Contains(stderr, "TOKENBOARD_ROUTING_DIAGNOSTICS")
			if warned != testCase.wantWarn {
				t.Errorf("warning present = %v, want %v; stderr=%q", warned, testCase.wantWarn, stderr)
			}
			if warned && strings.Contains(stderr, testCase.value) {
				t.Errorf("stderr echoes the raw diagnostics value: %q", stderr)
			}
			_, err := os.Stat(filepath.Join(chain.stateDir, "routing-diagnostics.json"))
			if testCase.wantFile && err != nil {
				t.Fatalf("stage-1 diagnostics were not written: %v", err)
			}
			if !testCase.wantFile && !os.IsNotExist(err) {
				t.Fatalf("routing-diagnostics.json exists although the switch is off: err=%v", err)
			}
			// Neither shape may have activated the machine: the switch only reports.
			assertAbsent(t, filepath.Join(chain.stateDir, routing.MarkerFileName), "routing.enabled")
		})
	}
}

// TestAcceptanceDecisionsMaxEnvIsHonoured is spec L294's "TOKENBOARD_ROUTING_DECISIONS_MAX
// 非默认值生效（先触顶）" end to end. routing.DecisionsLimit parses the value and
// ResolveRound honours a cap it is handed, but nothing pinned the wire between them - the
// provider hands routing.DecisionsLimit(options.env) to the round - so every round could
// read the default cap whatever the operator set.
//
// The shape is a machine that has already booked two names, told to stop at one, and then
// shown a new alias class with a ledger row: the booked names must reproduce, the new class
// must keep its alias, state-full must be reported, and the run must still upload and exit
// normally (stopping new renaming entitles nothing else). Without the override the same
// round renames the new class, which is what makes the first case able to fail.
func TestAcceptanceDecisionsMaxEnvIsHonoured(t *testing.T) {
	const (
		lateAlias  = "tba-alias-late"
		lateMember = "tba-member-late"
	)
	// rounds builds the machine, runs the booking round, then runs the round the cap is
	// about, and returns that round's payload keys plus the harness.
	rounds := func(t *testing.T, cap string) (*acceptanceHarness, map[string]int64) {
		t.Helper()
		chain := newAcceptanceHarness(t)
		chain.usageRow("msg_cap_first", acceptanceAlias, 10, 2, false)
		chain.usageRow("msg_cap_second", acceptanceFastAlias, 6, 1, true)
		chain.ledgerRow("msg_cap_first", acceptanceAlias, acceptanceMember)
		chain.ledgerRow("msg_cap_second", acceptanceFastAlias, acceptanceFastMember)
		chain.activate()
		chain.sync()
		chain.resetUploads()
		if len(chain.decisions()[acceptanceDate]) != 2 {
			t.Fatalf("round 1 booked %v, want the two renames", displays(chain.decisions()[acceptanceDate]))
		}
		if cap == "" {
			delete(chain.env, "TOKENBOARD_ROUTING_DECISIONS_MAX")
		} else {
			chain.env["TOKENBOARD_ROUTING_DECISIONS_MAX"] = cap
		}
		chain.usageRow("msg_cap_third", lateAlias, 3, 1, false)
		chain.ledgerRow("msg_cap_third", lateAlias, lateMember)
		return chain, chain.sync()
	}

	t.Run("cap reached stops only new renaming", func(t *testing.T) {
		chain, keys := rounds(t, "1")
		// The two booked classes reproduce their round-1 spellings (the fast one keeps
		// its single "-fast" suffix), and the new class stays on its alias.
		want := map[string]int64{
			acceptanceDate + "/" + acceptanceMember:               12,
			acceptanceDate + "/" + acceptanceFastMember + "-fast": 7,
			acceptanceDate + "/" + lateAlias:                      4,
		}
		if len(keys) != len(want) {
			t.Fatalf("payload keys = %v, want exactly %v", keys, want)
		}
		for key, tokens := range want {
			if keys[key] != tokens {
				t.Fatalf("payload keys = %v, want %q = %d", keys, key, tokens)
			}
		}
		if got := displays(chain.decisions()[acceptanceDate]); len(got) != 2 {
			t.Fatalf("booked displays = %v, want the two round-1 names only", got)
		}
		if got := diagnosticsCount(t, chain.stateDir, routing.CounterStateFull); got != 1 {
			t.Fatalf("%s count = %d, want 1", routing.CounterStateFull, got)
		}
		// A capped round is not a failed round: the payload went out (the keys above),
		// and no upload backoff was recorded.
		assertAbsent(t, filepath.Join(chain.stateDir, "upload-backoff.json"), "upload-backoff.json")
	})

	t.Run("without the override the same round renames", func(t *testing.T) {
		chain, keys := rounds(t, "")
		if keys[acceptanceDate+"/"+lateMember] != 4 {
			t.Fatalf("payload keys = %v, want the third class renamed without a cap", keys)
		}
		if got := displays(chain.decisions()[acceptanceDate]); len(got) != 3 {
			t.Fatalf("booked displays = %v, want three", got)
		}
		if got := diagnosticsCount(t, chain.stateDir, routing.CounterStateFull); got != 0 {
			t.Fatalf("%s count = %d, want 0 under the default cap", routing.CounterStateFull, got)
		}
	})
}

// TestAcceptanceFailedUploadBatchKeepsTheDeliveredName is spec L287's "上传中某批失败
// …时，因 pre-upload 已记账，下一轮仍不改名". The routing write lands before any batch
// reaches the server, so a delivery that failed halfway still left its evidence: the next
// round must reproduce the name it already filed and must not book a second one for the
// same class (which would move an already delivered key).
//
// One batch is enough to drive the invariant - the pre-upload accounting covers the whole
// payload before the first byte goes out, so a failure in the middle of a multi-batch run
// and a failure of the only batch leave the same state behind.
func TestAcceptanceFailedUploadKeepsTheDeliveredName(t *testing.T) {
	chain := newAcceptanceHarness(t)
	chain.usageRow("msg_upload_fail", acceptanceAlias, 10, 2, false)
	chain.ledgerRow("msg_upload_fail", acceptanceAlias, acceptanceMember)
	chain.activate()

	// Round 1: the state lands, the upload does not.
	chain.refuseIngests(true)
	code, stdout, stderr := run(t, chain.env, "sync", "--source", "claude-code")
	chain.refuseIngests(false)
	if code == ExitOK {
		t.Fatalf("a rejected upload must not report success; stdout=%q stderr=%q", stdout, stderr)
	}
	if chain.upload.snapshotCounts(contract.SourceClaudeCode) != 0 {
		t.Fatal("the stub recorded an ingest it was told to refuse")
	}
	// The optimistic record is on disk anyway: that is the whole design, and the
	// direction it protects is "uploaded but no state", which would double count.
	booked := chain.decisions()[acceptanceDate]
	if got := displays(booked); len(got) != 1 || got[acceptanceMember] != 1 {
		t.Fatalf("decisions after the failed upload = %v, want the one booked name", got)
	}
	stateBody, err := os.ReadFile(filepath.Join(chain.stateDir, routing.StateFileName))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(stateBody), acceptanceMember) {
		t.Fatalf("routing.json = %s, want the delivered key filed pre-upload", stateBody)
	}

	// Round 2: the server answers, and the same class must go out under the same name -
	// not a second one, and not back on the alias.
	chain.resetUploads()
	retryCode, _, retryStderr := run(t, chain.env, "sync", "--source", "claude-code")
	if retryCode != ExitOK {
		t.Fatalf("retry code = %d, want %d; stderr=%q", retryCode, ExitOK, retryStderr)
	}
	keys := chain.claudeKeys()
	if keys[acceptanceDate+"/"+acceptanceMember] != 12 {
		t.Fatalf("retry payload = %v, want the round-1 name redelivered", keys)
	}
	if _, moved := keys[acceptanceDate+"/"+acceptanceAlias]; moved {
		t.Fatalf("retry fell back to the alias after a failed upload: %v", keys)
	}
	if got := displays(chain.decisions()[acceptanceDate]); len(got) != 1 {
		t.Fatalf("decisions after the retry = %v, want exactly one name for the class", got)
	}
}

// TestAcceptancePreviewLeavesRoutingFilesByteIdentical is spec L288's preview half: a
// preview reuses the same collectAll as sync, so without the read-only gate it would book
// decisions and file delivered keys for rows nobody uploaded. routing-status's equivalent
// is TestRoutingStatusLeavesTheStateDirectoryUntouched; this is the preview one, on a
// machine that is activated and has a ledger that would rename.
func TestAcceptancePreviewLeavesRoutingFilesByteIdentical(t *testing.T) {
	chain := newAcceptanceHarness(t)
	chain.usageRow("msg_preview_bytes", acceptanceAlias, 10, 2, false)
	chain.ledgerRow("msg_preview_bytes", acceptanceAlias, acceptanceMember)
	chain.activate()
	// A diagnostics bucket already on disk, so "unchanged" is a real claim about a
	// non-empty file rather than about two absences.
	chain.sync()

	paths := []string{
		filepath.Join(chain.stateDir, routing.StateFileName),
		filepath.Join(chain.stateDir, routing.MarkerFileName),
		filepath.Join(chain.stateDir, "routing-diagnostics.json"),
	}
	before := make([]string, len(paths))
	for index, path := range paths {
		body, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", filepath.Base(path), err)
		}
		before[index] = string(body)
	}

	code, stdout, stderr := run(t, chain.env, "preview", "--source", "claude-code")
	if code != ExitOK {
		t.Fatalf("preview code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	for index, path := range paths {
		after, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("re-read %s: %v", filepath.Base(path), err)
		}
		if string(after) != before[index] {
			t.Errorf("%s changed across a preview:\n%s\n%s", filepath.Base(path), before[index], after)
		}
	}
	// The preview must still show the rename it would have made - read-only means it
	// does not *file* it, not that it hides it.
	if !strings.Contains(stdout, acceptanceMember) {
		t.Errorf("preview output %q does not carry the renamed model", stdout)
	}

	// The hook leg is the half that can actually fail: a read-only round is what makes
	// the provider commit its cursor inline instead of handing a deferred handle to a
	// write point that preview never reaches. Drop the gate and a preview leaves the
	// cursor unwritten while claiming it collected.
	chain.env["TOKENBOARD_HOOK_MODE"] = "1"
	code, stdout, stderr = run(t, chain.env, "preview", "--source", "claude-code")
	if code != ExitOK {
		t.Fatalf("hook preview code = %d, want %d; stdout=%q stderr=%q", code, ExitOK, stdout, stderr)
	}
	cursorPath := filepath.Join(chain.stateDir, "claude-code-cursor.json")
	if _, statErr := os.Stat(cursorPath); statErr != nil {
		t.Fatalf("hook preview did not write its cursor inline: %v", statErr)
	}
	assertAbsent(t, cursorPath+".lock", "the cursor lock after a preview")
	for index, path := range paths {
		after, readErr := os.ReadFile(path)
		if readErr != nil {
			t.Fatalf("re-read %s: %v", filepath.Base(path), readErr)
		}
		if string(after) != before[index] {
			t.Errorf("%s changed across a hook preview:\n%s\n%s", filepath.Base(path), before[index], after)
		}
	}
}

// ledgerRowNoReq files a gateway row without the `req` key, the shape req-missing
// counts; ledgerRow always writes `req` and cannot produce it.
func (h *acceptanceHarness) ledgerRowNoReq(messageID, served string) {
	h.t.Helper()
	row, err := json.Marshal(map[string]any{
		"t": acceptanceStamp, "agent": "claude", "provider": "uplink",
		"model": served, "served": served, "response_id": messageID,
		"in": 1000, "out": 200, "cache_read": 4000, "cache_write": 500, "status": 200,
	})
	if err != nil {
		h.t.Fatal(err)
	}
	h.append(filepath.Join(h.ledger, "usage.jsonl"), row)
}

// TestAcceptanceReqMissingSameUnitAcrossStages pins the round-38 unit ruling end to
// end: the stage-1 bypass mount and a stage-2 rename round report one req-missing
// value over one corpus, because both count consulted join entries, not ledger rows.
// The fixture's volume holds two req-less rows but only one is joined - the retired
// shape (round copied the loader's per-row count while the mount counted per entry)
// puts 2 against 1 here.
func TestAcceptanceReqMissingSameUnitAcrossStages(t *testing.T) {
	build := func(t *testing.T, chain *acceptanceHarness) {
		t.Helper()
		chain.usageRow("msg_req_cross", acceptanceAlias, 10, 2, false)
		chain.usageRow("msg_req_named", acceptanceFastAlias, 6, 1, false)
		chain.ledgerRowNoReq("msg_req_cross", acceptanceMember)
		chain.ledgerRowNoReq("msg_req_unseen", acceptanceOtherMember)
		chain.ledgerRow("msg_req_named", acceptanceFastAlias, acceptanceFastMember)
	}
	reqMissing := func(t *testing.T, chain *acceptanceHarness) int {
		t.Helper()
		buckets := diagnosticsBuckets(t, chain.stateDir)
		if len(buckets) != 1 {
			t.Fatalf("buckets = %d, want the single day bucket this corpus files", len(buckets))
		}
		return buckets[0][routing.CounterReqMissing]
	}

	// Stage 1: routing off, so the only writer is the mount's Detect.
	mountChain := newAcceptanceHarness(t)
	mountChain.env["TOKENBOARD_ROUTING"] = "off"
	mountChain.env["TOKENBOARD_ROUTING_DIAGNOSTICS"] = "on"
	build(t, mountChain)
	mountChain.sync()
	mountValue := reqMissing(t, mountChain)

	// Stage 2: an activated machine whose sync round renames through the same corpus.
	roundChain := newAcceptanceHarness(t)
	roundChain.env["TOKENBOARD_ROUTING_DIAGNOSTICS"] = "on"
	build(t, roundChain)
	roundChain.activate()
	roundChain.sync()
	renamed := false
	for _, decision := range roundChain.decisions()[acceptanceDate] {
		if decision.Display == acceptanceMember {
			renamed = true
		}
	}
	if !renamed {
		t.Fatalf("the round filed no rename to %q, so req-missing = %d would compare a round that never consulted the ledger", acceptanceMember, reqMissing(t, roundChain))
	}
	roundValue := reqMissing(t, roundChain)

	if mountValue != 1 {
		t.Errorf("stage-1 req-missing = %d, want 1 (one consulted entry without req)", mountValue)
	}
	if roundValue != mountValue {
		t.Errorf("req-missing differs across stages: round = %d, mount = %d; the two stages must share the per-entry unit", roundValue, mountValue)
	}
}
