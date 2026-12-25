package claudecode

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

func routingProviderRow(t *testing.T, messageID, model, timestamp string, input, output int) string {
	t.Helper()
	row := map[string]any{
		"type":      "assistant",
		"timestamp": timestamp,
		"message": map[string]any{
			"id":    messageID,
			"model": model,
			"usage": map[string]any{"input_tokens": input, "output_tokens": output},
		},
	}
	encoded, err := json.Marshal(row)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func writeRoutingFixtureState(t *testing.T, stateDir, endpointOrigin, frozenThrough string,
	decisions map[string]map[string]map[string]routing.Decision,
	delivered map[string]map[string]routing.DeliveredDay,
) {
	t.Helper()
	state := routing.State{
		Version:             routing.StateVersion,
		DeliveredByEndpoint: map[string]map[string]routing.DeliveredDay{},
		DecisionsByEndpoint: map[string]map[string]map[string]routing.Decision{},
	}
	if delivered != nil {
		state.DeliveredByEndpoint = delivered
	}
	if decisions != nil {
		state.DecisionsByEndpoint = decisions
	}
	if _, ok := state.DeliveredByEndpoint[endpointOrigin]; !ok {
		state.DeliveredByEndpoint[endpointOrigin] = map[string]routing.DeliveredDay{}
	}
	if _, ok := state.DecisionsByEndpoint[endpointOrigin]; !ok {
		state.DecisionsByEndpoint[endpointOrigin] = map[string]map[string]routing.Decision{}
	}
	marker := routing.EnabledMarker{
		Version:       routing.MarkerVersion,
		ActivatedAt:   "2026-05-01T00:00:00Z",
		FrozenThrough: frozenThrough,
		Endpoints:     []string{endpointOrigin},
	}
	if _, err := routing.WriteStateAtomic(stateDir, state, &marker); err != nil {
		t.Fatal(err)
	}
}

func writeMagpieLedger(t *testing.T, home, at, responseID, requested, model string) {
	t.Helper()
	dir := filepath.Join(home, ".config", "magpie")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	row := map[string]any{
		"t":           at,
		"agent":       "claude",
		"provider":    "uplink",
		"req":         requested,
		"model":       model,
		"served":      model,
		"response_id": responseID,
		"in":          1000,
		"out":         200,
		"cache_read":  4000,
		"cache_write": 500,
		"status":      200,
	}
	encoded, err := json.Marshal(row)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "usage.jsonl"), append(encoded, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestHookRoutingProviderRenamesHookRowAndDefersCursorCommit(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, ".claude")
	stateDir := t.TempDir()
	writeHookSession(t, claudeHome, "project-a", "session.jsonl",
		routingProviderRow(t, "msg_route_hook", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
	const origin = "https://tokenboard.example"
	writeRoutingFixtureState(t, stateDir, origin, "2026-05-01", nil, nil)
	writeMagpieLedger(t, home, "2026-05-22T02:00:00Z", "msg_route_hook", "alias-model-x", "member-model-y")

	var capturedRound *collect.RoutingRound
	var capturedHandle *sessioncursor.HookIncrementalHandle
	t.Cleanup(func() {
		if capturedHandle != nil {
			_ = capturedHandle.Close()
		}
	})
	snapshots, err := provider{}.Collect(context.Background(), collect.Options{
		Timezone:       "UTC",
		StateDir:       stateDir,
		HomeDir:        home,
		EndpointOrigin: origin,
		Env: testEnv(hookNativeEnv(map[string]string{
			"CLAUDE_CONFIG_DIR":  claudeHome,
			"TOKENBOARD_ROUTING": "on",
		})),
		RoutingResult: func(round collect.RoutingRound) {
			copied := round
			capturedRound = &copied
		},
		RoutingCommit: func(handle *sessioncursor.HookIncrementalHandle) {
			capturedHandle = handle
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 1 || snapshots[0].Model != "member-model-y" || snapshots[0].InputTokens != 10 {
		t.Fatalf("snapshots = %+v, want the renamed hook row", snapshots)
	}
	if capturedRound == nil {
		t.Fatal("provider did not hand back the routing round")
	}
	if capturedRound.EndpointOrigin != origin || !capturedRound.RoutingEnabled || capturedRound.ReadOnly {
		t.Fatalf("round flags = endpoint %q enabled %v readOnly %v",
			capturedRound.EndpointOrigin, capturedRound.RoutingEnabled, capturedRound.ReadOnly)
	}
	if capturedRound.Outcome.Class != routing.StateOK || capturedRound.Marker.FrozenThrough != "2026-05-01" {
		t.Fatalf("state outcome/marker = %+v / %+v", capturedRound.Outcome, capturedRound.Marker)
	}
	identity := routing.ExactIdentity("msg_route_hook", "", "session", 1779415200000)
	decision, ok := capturedRound.State.Decision(origin, "2026-05-22", identity)
	if !ok || decision.Display != "member-model-y" || decision.Model != "member-model-y" {
		t.Fatalf("decision = %+v ok=%v, want the booked rename", decision, ok)
	}
	if got := capturedRound.Diagnostics.Counts[routing.CounterScanned]; got != 1 {
		t.Errorf("scanned = %d, want 1", got)
	}
	if got := capturedRound.Diagnostics.Counts[routing.CounterJoinHit]; got != 1 {
		t.Errorf("join-hit = %d, want 1", got)
	}
	if got := capturedRound.Diagnostics.Presence[routing.LedgerMagpie]; got != routing.PresenceOK {
		t.Errorf("magpie presence = %q, want ok", got)
	}
	if _, ok := capturedRound.State.LedgerState.Dates["2026-05-22"]; !ok {
		t.Errorf("ledgerState has no position for the ledger row's date: %+v", capturedRound.State.LedgerState)
	}
	if capturedHandle == nil {
		t.Fatal("provider did not hand off the deferred cursor handle")
	}
	cursorPath := filepath.Join(stateDir, CursorName)
	if _, err := os.Stat(cursorPath); !os.IsNotExist(err) {
		t.Fatalf("cursor was committed before the routing write point: err=%v", err)
	}
	if _, err := os.Stat(cursorPath + ".lock"); err != nil {
		t.Fatalf("cursor lock is not held by the handed-off handle: %v", err)
	}
	named := capturedHandle.Result()
	wantKeys := []sessioncursor.HookKey{{UsageDate: "2026-05-22", Model: "member-model-y"}}
	if len(named.ChangedKeys) != 1 || named.ChangedKeys[0] != wantKeys[0] {
		t.Fatalf("ChangedKeys = %+v, want %+v", named.ChangedKeys, wantKeys)
	}
	if err := capturedHandle.Commit(); err != nil {
		t.Fatal(err)
	}
	cursor, err := sessioncursor.Read(cursorPath, "claude-code")
	if err != nil {
		t.Fatal(err)
	}
	entry, ok := cursor.Files["project-a/session.jsonl"]
	if !ok || len(entry.Snapshots) != 1 || entry.Snapshots[0].Model != "member-model-y" {
		t.Fatalf("cursor entry = %+v, want the named snapshot", entry)
	}
	if entry.PendingUpload == nil || !*entry.PendingUpload {
		t.Fatalf("cursor entry is not pending after commit: %+v", entry)
	}
}

func TestHookRoutingProviderReadOnlyReplaysDecisionAndCommitsInline(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, ".claude")
	stateDir := t.TempDir()
	writeHookSession(t, claudeHome, "project-a", "session.jsonl",
		routingProviderRow(t, "msg_route_ro", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
	const origin = ""
	identity := routing.ExactIdentity("msg_route_ro", "", "session", 0)
	writeRoutingFixtureState(t, stateDir, origin, "2026-05-01",
		map[string]map[string]map[string]routing.Decision{
			origin: {"2026-05-22": {identity: {Model: "alias-model-x", Display: "booked-model-z"}}},
		},
		map[string]map[string]routing.DeliveredDay{
			origin: {"2026-05-22": {Sources: map[string][]string{"claude-code": {"booked-model-z"}}}},
		})
	// A ledger candidate that would rename under a live round must stay
	// unconsulted in ReadOnly mode.
	writeMagpieLedger(t, home, "2026-05-22T02:00:00Z", "msg_route_ro", "alias-model-x", "member-model-y")

	roundCalled := false
	commitCalled := false
	snapshots, err := nativeProvider{}.Collect(context.Background(), collect.Options{
		Timezone:        "UTC",
		StateDir:        stateDir,
		HomeDir:         home,
		EndpointOrigin:  origin,
		RoutingReadOnly: true,
		Env: testEnv(hookNativeEnv(map[string]string{
			"CLAUDE_CONFIG_DIR":  claudeHome,
			"TOKENBOARD_ROUTING": "on",
		})),
		RoutingResult: func(collect.RoutingRound) { roundCalled = true },
		RoutingCommit: func(*sessioncursor.HookIncrementalHandle) { commitCalled = true },
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 1 || snapshots[0].Model != "booked-model-z" {
		t.Fatalf("snapshots = %+v, want the booked decision replayed", snapshots)
	}
	if roundCalled || commitCalled {
		t.Fatalf("read-only run called routing callbacks: round=%v commit=%v", roundCalled, commitCalled)
	}
	cursorPath := filepath.Join(stateDir, CursorName)
	cursor, err := sessioncursor.Read(cursorPath, "claude-code")
	if err != nil {
		t.Fatalf("read-only hook run did not write the cursor inline: %v", err)
	}
	entry, ok := cursor.Files["project-a/session.jsonl"]
	if !ok || len(entry.Snapshots) != 1 || entry.Snapshots[0].Model != "booked-model-z" {
		t.Fatalf("cursor entry = %+v, want the replayed decision", entry)
	}
	if _, err := os.Stat(cursorPath + ".lock"); !os.IsNotExist(err) {
		t.Fatalf("read-only inline commit left the lock behind: %v", err)
	}
}

func TestNativeRoutingFullPathRenamesAndReportsRound(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, ".claude")
	stateDir := t.TempDir()
	writeHookSession(t, claudeHome, "project-a", "session.jsonl",
		routingProviderRow(t, "msg_route_full", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
	const origin = "https://tokenboard.example"
	writeRoutingFixtureState(t, stateDir, origin, "2026-05-01", nil, nil)
	writeMagpieLedger(t, home, "2026-05-22T02:00:00Z", "msg_route_full", "alias-model-x", "member-model-y")

	var captured *collect.RoutingRound
	options := Options{
		Timezone:       "UTC",
		Since:          "2026-05-22",
		Until:          "2026-05-22",
		StateDir:       stateDir,
		HomeDir:        home,
		EndpointOrigin: origin,
		Env: testEnv(map[string]string{
			"CLAUDE_CONFIG_DIR":  claudeHome,
			"TOKENBOARD_ROUTING": "on",
		}),
		PricingFetcher: failingFetcher(t),
		RoutingResult: func(round collect.RoutingRound) {
			copied := round
			captured = &copied
		},
	}
	snapshots, err := nativeCollect(context.Background(), nativeInput{
		options: options, env: options.Env, timezone: "UTC", collectedAt: nativeCollectedAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 1 || snapshots[0].Model != "member-model-y" {
		t.Fatalf("snapshots = %+v, want the full-chain rename", snapshots)
	}
	if captured == nil {
		t.Fatal("full path did not report its routing round")
	}
	identity := routing.ExactIdentity("msg_route_full", "", "session", 1779415200000)
	if decision, ok := captured.State.Decision(origin, "2026-05-22", identity); !ok || decision.Display != "member-model-y" {
		t.Fatalf("decision = %+v ok=%v", decision, ok)
	}
	if got := captured.Diagnostics.Counts[routing.CounterScanned]; got != 1 {
		t.Errorf("scanned = %d, want 1", got)
	}
	if got := captured.Diagnostics.Counts[routing.CounterJoinHit]; got != 1 {
		t.Errorf("join-hit = %d, want 1", got)
	}
}

func TestNativeRoutingStateUnreadableFailsSourceAndWritesDiagnostics(t *testing.T) {
	for _, readOnly := range []bool{false, true} {
		name := "sync"
		if readOnly {
			name = "read-only"
		}
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			claudeHome := filepath.Join(home, ".claude")
			stateDir := t.TempDir()
			writeHookSession(t, claudeHome, "project-a", "session.jsonl",
				routingProviderRow(t, "msg_bad_state", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
			if err := os.WriteFile(filepath.Join(stateDir, routing.StateFileName), []byte("{"), 0o600); err != nil {
				t.Fatal(err)
			}
			options := Options{
				Timezone:        "UTC",
				Since:           "2026-05-22",
				Until:           "2026-05-22",
				StateDir:        stateDir,
				HomeDir:         home,
				RoutingReadOnly: readOnly,
				Env: testEnv(map[string]string{
					"CLAUDE_CONFIG_DIR":  claudeHome,
					"TOKENBOARD_ROUTING": "on",
				}),
				PricingFetcher: failingFetcher(t),
			}
			_, err := nativeCollect(context.Background(), nativeInput{
				options: options, env: options.Env, timezone: "UTC", collectedAt: nativeCollectedAt,
			})
			if err == nil || !errors.Is(err, routing.ErrStateUnreadable) {
				t.Fatalf("err = %v, want the unreadable-state whole-source error", err)
			}
			diagnosticsPath := filepath.Join(stateDir, "routing-diagnostics.json")
			data, readErr := os.ReadFile(diagnosticsPath)
			if readOnly {
				if !os.IsNotExist(readErr) {
					t.Fatalf("read-only run wrote diagnostics: %s", data)
				}
				return
			}
			if readErr != nil {
				t.Fatalf("state failure did not persist diagnostics: %v", readErr)
			}
			if !strings.Contains(string(data), routing.CounterStateUnreadable) {
				t.Fatalf("diagnostics = %s, want the state-unreadable counter", data)
			}
		})
	}
}

func TestRoutingEnabledSwitchValues(t *testing.T) {
	cases := []struct {
		name     string
		value    string
		want     bool
		wantWarn bool
	}{
		{name: "on", value: "on", want: true},
		{name: "off", value: "off", want: false},
		{name: "empty", value: "", want: false},
		{name: "uppercase", value: "ON", want: false, wantWarn: true},
		{name: "unknown", value: "yes", want: false, wantWarn: true},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			var warnings []string
			got := collect.RoutingEnabled(func(key string) string {
				if key == collect.RoutingSwitchEnvKey {
					return testCase.value
				}
				return ""
			}, func(line string) { warnings = append(warnings, line) })
			if got != testCase.want {
				t.Fatalf("RoutingEnabled(%q) = %v, want %v", testCase.value, got, testCase.want)
			}
			if testCase.wantWarn {
				if len(warnings) != 1 {
					t.Fatalf("warnings = %v, want exactly one", warnings)
				}
				if testCase.value != "" && strings.Contains(warnings[0], testCase.value) {
					t.Fatalf("warning echoes the raw switch value: %q", warnings[0])
				}
				return
			}
			if len(warnings) != 0 {
				t.Fatalf("unexpected warnings = %v", warnings)
			}
		})
	}
}

// routingProviderRawRow builds one assistant row with extra top-level fields, for
// the shapes the plain helper cannot express (a sidechain replay, a request id).
func routingProviderRawRow(t *testing.T, messageID, model, timestamp string, input, output int,
	extra map[string]any) string {
	t.Helper()
	row := map[string]any{
		"type":      "assistant",
		"timestamp": timestamp,
		"message": map[string]any{
			"id":    messageID,
			"model": model,
			"usage": map[string]any{"input_tokens": input, "output_tokens": output},
		},
	}
	for key, value := range extra {
		row[key] = value
	}
	encoded, err := json.Marshal(row)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func runRoutingHook(t *testing.T, home, claudeHome, stateDir, origin string,
	env map[string]string) (*collect.RoutingRound, *sessioncursor.HookIncrementalHandle, []contract.Snapshot, error) {
	t.Helper()
	var capturedRound *collect.RoutingRound
	var capturedHandle *sessioncursor.HookIncrementalHandle
	t.Cleanup(func() {
		if capturedHandle != nil {
			_ = capturedHandle.Close()
		}
	})
	snapshots, err := provider{}.Collect(context.Background(), collect.Options{
		Timezone:       "UTC",
		StateDir:       stateDir,
		HomeDir:        home,
		EndpointOrigin: origin,
		Env:            testEnv(hookNativeEnv(env)),
		RoutingResult: func(round collect.RoutingRound) {
			copied := round
			capturedRound = &copied
		},
		RoutingCommit: func(handle *sessioncursor.HookIncrementalHandle) {
			capturedHandle = handle
		},
	})
	return capturedRound, capturedHandle, snapshots, err
}

// TestHookRoutingCountsEntriesNotClasses pins the entry-level unit of scanned and
// join-hit (spec L195). A sidechain replay merges into its parent's dedupe class,
// so one class covers two claude entries; counting classes would report one, and
// counting inside the resolver's Candidates path would report nothing at all for a
// class whose decision is already booked.
func TestHookRoutingCountsEntriesNotClasses(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, ".claude")
	stateDir := t.TempDir()
	writeHookSession(t, claudeHome, "project-a", "session.jsonl",
		routingProviderRow(t, "msg_entry_pair", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2),
		routingProviderRawRow(t, "msg_entry_pair", "alias-model-x", "2026-05-22T02:00:00.000Z", 4, 1,
			map[string]any{"requestId": "req_replay", "isSidechain": true}))
	const origin = "https://tokenboard.example"
	writeRoutingFixtureState(t, stateDir, origin, "2026-05-01", nil, nil)
	writeMagpieLedger(t, home, "2026-05-22T02:00:00Z", "msg_entry_pair", "alias-model-x", "member-model-y")

	round, handle, snapshots, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
		"CLAUDE_CONFIG_DIR":  claudeHome,
		"TOKENBOARD_ROUTING": "on",
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 1 || snapshots[0].Model != "member-model-y" {
		t.Fatalf("snapshots = %+v, want the renamed survivor", snapshots)
	}
	if round == nil || handle == nil {
		t.Fatalf("round/handle = %v/%v, want both handed over", round != nil, handle != nil)
	}
	if got := round.Diagnostics.Counts[routing.CounterScanned]; got != 2 {
		t.Errorf("scanned = %d, want 2 (one per merged member, not per class)", got)
	}
	if got := round.Diagnostics.Counts[routing.CounterJoinHit]; got != 2 {
		t.Errorf("join-hit = %d, want 2 (both members hit the same ledger row)", got)
	}
}

// TestHookRoutingCountsJoinHitOnReplayRound pins that a round which only replays
// booked decisions still reports its ledger hits. resolve.go returns before the
// Candidates path for a booked class, so a counter wired to that path would read
// zero on every machine that already renamed something - and the replay hit rate
// is exactly what the default-on decision depends on.
func TestHookRoutingCountsJoinHitOnReplayRound(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, ".claude")
	stateDir := t.TempDir()
	const origin = "https://tokenboard.example"
	identity := routing.ExactIdentity("msg_route_replay", "", "session", 0)
	writeHookSession(t, claudeHome, "project-a", "session.jsonl",
		routingProviderRow(t, "msg_route_replay", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
	writeRoutingFixtureState(t, stateDir, origin, "2026-05-01",
		map[string]map[string]map[string]routing.Decision{
			origin: {"2026-05-22": {identity: {Model: "member-model-y", Display: "member-model-y"}}},
		},
		map[string]map[string]routing.DeliveredDay{
			origin: {"2026-05-22": {Sources: map[string][]string{"claude-code": {"member-model-y"}}}},
		})
	writeMagpieLedger(t, home, "2026-05-22T02:00:00Z", "msg_route_replay", "alias-model-x", "member-model-y")

	// TOKENBOARD_ROUTING stays off: the marker on disk keeps the round in play, so
	// the replay still runs, still counts, and still defers its cursor.
	round, handle, snapshots, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
		"CLAUDE_CONFIG_DIR": claudeHome,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 1 || snapshots[0].Model != "member-model-y" {
		t.Fatalf("snapshots = %+v, want the booked decision replayed", snapshots)
	}
	if round == nil || handle == nil {
		t.Fatalf("round/handle = %v/%v, want the replay round handed over", round != nil, handle != nil)
	}
	if got := round.Diagnostics.Counts[routing.CounterScanned]; got != 1 {
		t.Errorf("scanned = %d, want 1", got)
	}
	if got := round.Diagnostics.Counts[routing.CounterJoinHit]; got != 1 {
		t.Errorf("join-hit = %d, want 1 on a replay round", got)
	}
}

// TestHookRoutingProviderOutOfPlayCommitsInline pins the default-off shape: with no
// marker on disk and the switch unset, nothing is produced or replayed, so the hook
// cursor keeps committing inline and no routing round is reported. Deferring here
// would leave the cursor unwritten forever, since no write point exists.
func TestHookRoutingProviderOutOfPlayCommitsInline(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, ".claude")
	stateDir := t.TempDir()
	writeHookSession(t, claudeHome, "project-a", "session.jsonl",
		routingProviderRow(t, "msg_off_round", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
	const origin = "https://tokenboard.example"
	writeMagpieLedger(t, home, "2026-05-22T02:00:00Z", "msg_off_round", "alias-model-x", "member-model-y")

	round, handle, snapshots, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
		"CLAUDE_CONFIG_DIR": claudeHome,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 1 || snapshots[0].Model != "alias-model-x" {
		t.Fatalf("snapshots = %+v, want the alias name untouched without routing", snapshots)
	}
	if round != nil || handle != nil {
		t.Fatalf("round/handle = %v/%v, want no handoff while routing is out of play", round, handle)
	}
	cursorPath := filepath.Join(stateDir, CursorName)
	cursor, readErr := sessioncursor.Read(cursorPath, "claude-code")
	if readErr != nil {
		t.Fatalf("out-of-play hook run did not write the cursor inline: %v", readErr)
	}
	entry, ok := cursor.Files["project-a/session.jsonl"]
	if !ok || len(entry.Snapshots) != 1 || entry.Snapshots[0].Model != "alias-model-x" {
		t.Fatalf("cursor entry = %+v, want the inline alias snapshot", entry)
	}
	if _, statErr := os.Stat(filepath.Join(stateDir, routing.StateFileName)); !os.IsNotExist(statErr) {
		t.Fatalf("out-of-play round created routing state: %v", statErr)
	}
	if _, statErr := os.Stat(cursorPath + ".lock"); !os.IsNotExist(statErr) {
		t.Fatalf("inline commit left the cursor lock behind: %v", statErr)
	}
}

// TestHookRoutingRoundCarriesNeedsActivation pins the flag Task 10's write point
// reads instead of reverse-engineering the marker: a first enable must write the
// marker, an already-activated round must not.
func TestHookRoutingRoundCarriesNeedsActivation(t *testing.T) {
	t.Run("first enable", func(t *testing.T) {
		home := t.TempDir()
		claudeHome := filepath.Join(home, ".claude")
		stateDir := t.TempDir()
		// The activation bound is the round's own day, so the entry has to sit
		// before it to show the freshly computed bound actually reached the
		// resolver: an older day is below-bound and must not be renamed.
		at := time.Now().UTC().Add(-72 * time.Hour)
		stamp := at.Format("2006-01-02T15:04:05.000Z")
		usageDate := at.Format("2006-01-02")
		writeHookSession(t, claudeHome, "project-a", "session.jsonl",
			routingProviderRow(t, "msg_first_enable", "alias-model-x", stamp, 10, 2))
		const origin = "https://tokenboard.example"
		writeMagpieLedger(t, home, stamp, "msg_first_enable", "alias-model-x", "member-model-y")
		round, handle, snapshots, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
			"CLAUDE_CONFIG_DIR":  claudeHome,
			"TOKENBOARD_ROUTING": "on",
		})
		if err != nil {
			t.Fatal(err)
		}
		if handle != nil {
			_ = handle.Commit()
		}
		if round == nil {
			t.Fatal("first-enable round was not reported")
		}
		if !round.NeedsActivation || !round.RoutingEnabled || round.Outcome.Class != routing.StateFirstEnable {
			t.Fatalf("round = enabled %v needsActivation %v class %v, want the marker written this round",
				round.RoutingEnabled, round.NeedsActivation, round.Outcome.Class)
		}
		if round.Marker.FrozenThrough == "" {
			t.Fatal("the round activated no lower bound for the write point to persist")
		}
		if round.Outcome.FrozenThrough != "" {
			t.Fatalf("outcome bound = %q, want the read to stay empty so the flag is the only signal",
				round.Outcome.FrozenThrough)
		}
		if len(snapshots) != 1 || snapshots[0].Model != "alias-model-x" {
			t.Fatalf("snapshots = %+v, want the below-bound entry left under its alias on first enable", snapshots)
		}
		if got := round.Diagnostics.Counts[routing.CounterBelowBound]; got != 1 {
			t.Errorf("below-bound = %d, want 1 for usage date %q under a fresh bound", got, usageDate)
		}
	})
	t.Run("already activated", func(t *testing.T) {
		home := t.TempDir()
		claudeHome := filepath.Join(home, ".claude")
		stateDir := t.TempDir()
		writeHookSession(t, claudeHome, "project-a", "session.jsonl",
			routingProviderRow(t, "msg_activated", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
		const origin = "https://tokenboard.example"
		writeRoutingFixtureState(t, stateDir, origin, "2026-05-01", nil, nil)
		writeMagpieLedger(t, home, "2026-05-22T02:00:00Z", "msg_activated", "alias-model-x", "member-model-y")
		round, _, _, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
			"CLAUDE_CONFIG_DIR":  claudeHome,
			"TOKENBOARD_ROUTING": "on",
		})
		if err != nil {
			t.Fatal(err)
		}
		if round == nil {
			t.Fatal("activated round was not reported")
		}
		if round.NeedsActivation {
			t.Fatalf("NeedsActivation = true on a round whose marker already carries %q", round.Marker.FrozenThrough)
		}
		if round.Marker.FrozenThrough != "2026-05-01" {
			t.Fatalf("marker bound = %q, want the on-disk value", round.Marker.FrozenThrough)
		}
	})
}

// writeRoutingStateWithoutMarker writes only routing.json, leaving the enabled
// marker absent - the shape of a machine whose marker was lost while its booked
// decisions survived (spec L211's rebuild branch).
func writeRoutingStateWithoutMarker(t *testing.T, stateDir, endpointOrigin string,
	decisions map[string]map[string]map[string]routing.Decision,
	delivered map[string]map[string]routing.DeliveredDay,
) {
	t.Helper()
	state := routing.State{
		Version:             routing.StateVersion,
		DeliveredByEndpoint: map[string]map[string]routing.DeliveredDay{},
		DecisionsByEndpoint: map[string]map[string]map[string]routing.Decision{},
	}
	for endpoint, days := range delivered {
		state.DeliveredByEndpoint[endpoint] = days
	}
	for endpoint, byDate := range decisions {
		bucket, ok := state.DeliveredByEndpoint[endpoint]
		if !ok {
			bucket = map[string]routing.DeliveredDay{}
			state.DeliveredByEndpoint[endpoint] = bucket
		}
		for date := range byDate {
			if _, ok := bucket[date]; !ok {
				bucket[date] = routing.DeliveredDay{Sources: map[string][]string{}}
			}
		}
		state.DecisionsByEndpoint[endpoint] = byDate
	}
	if _, err := routing.WriteStateAtomic(stateDir, state, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(stateDir, routing.MarkerFileName)); !os.IsNotExist(err) {
		t.Fatalf("the fixture must leave the enabled marker absent: stat err = %v", err)
	}
}

// TestHookRoutingDamagedOffRoundStillPersists pins spec L180 and L211 together: a
// round with no marker but decisions on disk replays booked renames, back-fills the
// late members of each class and merges colliding ids, so its writes must reach the
// main table even while the switch is off - the cursor must stay deferred and the
// round must be reported. What an off round must NOT do is activate the marker.
func TestHookRoutingDamagedOffRoundStillPersists(t *testing.T) {
	t.Run("replayed decision back-fills members and defers the cursor", func(t *testing.T) {
		home := t.TempDir()
		claudeHome := filepath.Join(home, ".claude")
		stateDir := t.TempDir()
		const origin = "https://tokenboard.example"
		writeHookSession(t, claudeHome, "project-a", "session.jsonl",
			routingProviderRow(t, "msg_rebuilt_pair", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2),
			routingProviderRawRow(t, "msg_rebuilt_pair", "alias-model-x", "2026-05-22T02:00:00.000Z", 4, 1,
				map[string]any{"requestId": "req_rebuilt", "isSidechain": true}))
		parent := routing.ExactIdentity("msg_rebuilt_pair", "", "session", 0)
		replay := routing.ExactIdentity("msg_rebuilt_pair", "req_rebuilt", "session", 0)
		// Only the parent's identity is booked: the class must carry the replay too.
		writeRoutingStateWithoutMarker(t, stateDir, origin,
			map[string]map[string]map[string]routing.Decision{
				origin: {"2026-05-22": {parent: {Model: "member-model-y", Display: "member-model-y"}}},
			},
			map[string]map[string]routing.DeliveredDay{
				origin: {"2026-05-22": {Sources: map[string][]string{"claude-code": {"member-model-y"}}}},
			})

		round, handle, snapshots, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
			"CLAUDE_CONFIG_DIR": claudeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		if len(snapshots) != 1 || snapshots[0].Model != "member-model-y" {
			t.Fatalf("snapshots = %+v, want the booked decision replayed", snapshots)
		}
		if round == nil {
			t.Fatal("a damaged (marker-missing, decisions-present) off round must still report its routing round")
		}
		if round.Outcome.Class != routing.StateRebuilt {
			t.Fatalf("state class = %q, want %q", round.Outcome.Class, routing.StateRebuilt)
		}
		if round.RoutingEnabled || round.NeedsActivation {
			t.Fatalf("round flags = enabled %v needsActivation %v, want an off round that never writes the marker",
				round.RoutingEnabled, round.NeedsActivation)
		}
		if round.Outcome.FrozenThrough == "" {
			t.Fatal("the rebuilt lower bound did not reach the round")
		}
		if got := round.Diagnostics.Counts[routing.CounterStateMissing]; got != 1 {
			t.Errorf("state-missing = %d, want 1 (the read and the resolver must not both record it)", got)
		}
		// The entries still count once per round under the new gate: two merged
		// members, one daily chain, one report.
		if got := round.Diagnostics.Counts[routing.CounterScanned]; got != 2 {
			t.Errorf("scanned = %d, want 2", got)
		}
		// The damaged mode reads no ledger, so join-hit is absent. Absence alone does
		// not prove it (AddCount never writes a zero, so "read, nothing hit" is absent
		// too); the discriminator is the presence map, which only the ledger-loading
		// branch fills.
		if got, ok := round.Diagnostics.Counts[routing.CounterJoinHit]; ok {
			t.Errorf("join-hit = %d, want the key absent on a round that read no ledger", got)
		}
		if len(round.Diagnostics.Presence) != 0 {
			t.Errorf("ledger presence = %+v, want none: no ledger was opened this round", round.Diagnostics.Presence)
		}
		if !round.Diagnostics.Flags[routing.FlagBoundsReconstructed] {
			t.Errorf("bounds-reconstructed flag not reported: %+v", round.Diagnostics.Flags)
		}
		if decision, ok := round.State.Decision(origin, "2026-05-22", replay); !ok || decision.Display != "member-model-y" {
			t.Fatalf("late member was not back-filled: decision = %+v ok=%v", decision, ok)
		}
		if handle == nil {
			t.Fatal("the damaged off round must defer the hook cursor until the state write lands")
		}
		cursorPath := filepath.Join(stateDir, CursorName)
		if _, statErr := os.Stat(cursorPath); !os.IsNotExist(statErr) {
			t.Fatalf("the deferred cursor was written inside the provider: %v", statErr)
		}
		if err := handle.Commit(); err != nil {
			t.Fatal(err)
		}
		cursor, readErr := sessioncursor.Read(cursorPath, "claude-code")
		if readErr != nil {
			t.Fatalf("cursor missing after commit: %v", readErr)
		}
		entry, ok := cursor.Files["project-a/session.jsonl"]
		if !ok || len(entry.Snapshots) != 1 || entry.Snapshots[0].Model != "member-model-y" {
			t.Fatalf("cursor entry = %+v, want the replayed rename", entry)
		}
	})

	t.Run("collision merges shared ids", func(t *testing.T) {
		home := t.TempDir()
		claudeHome := filepath.Join(home, ".claude")
		stateDir := t.TempDir()
		const origin = "https://tokenboard.example"
		// One message id across two dedupe classes: the resolver must record it as
		// shared so a later narrower window cannot rename just one side of it.
		writeHookSession(t, claudeHome, "project-a", "session.jsonl",
			routingProviderRawRow(t, "msg_shared_id", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2,
				map[string]any{"requestId": "req_first"}),
			routingProviderRawRow(t, "msg_shared_id", "alias-model-x", "2026-05-22T03:00:00.000Z", 4, 1,
				map[string]any{"requestId": "req_second"}))
		unrelated := routing.ExactIdentity("msg_unrelated", "", "session", 0)
		writeRoutingStateWithoutMarker(t, stateDir, origin,
			map[string]map[string]map[string]routing.Decision{
				origin: {"2026-05-20": {unrelated: {Model: "member-model-y", Display: "member-model-y"}}},
			},
			map[string]map[string]routing.DeliveredDay{
				origin: {"2026-05-20": {Sources: map[string][]string{"claude-code": {"member-model-y"}}}},
			})

		round, handle, _, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
			"CLAUDE_CONFIG_DIR": claudeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		if handle != nil {
			_ = handle.Commit()
		}
		if round == nil {
			t.Fatal("a damaged off round that merged shared ids must still report its routing round")
		}
		if !round.State.HasSharedID("msg_shared_id") {
			t.Fatalf("shared ids = %+v, want msg_shared_id merged this round", round.State.SharedIDs)
		}
	})
}

// TestHookRoutingWriteMarkerGate pins which rounds may touch routing.enabled.
// LoadState returns a marker that already carries a bound for an off damaged round
// (it rebuilt one), and writeStateFiles' only guard is "marker with no
// frozenThrough" - so handing that value on would let a `off` round create the
// enabled record the operator never turned on (spec L211). The provider therefore
// reports WriteMarker and zeroes the marker when it is false, so even a write point
// that ignores the flag fails on ErrMarkerNotActivated.
func TestHookRoutingWriteMarkerGate(t *testing.T) {
	const origin = "https://tokenboard.example"

	t.Run("off with a rebuilt bound never writes the marker", func(t *testing.T) {
		home := t.TempDir()
		claudeHome := filepath.Join(home, ".claude")
		stateDir := t.TempDir()
		writeHookSession(t, claudeHome, "project-a", "session.jsonl",
			routingProviderRow(t, "msg_gate_rebuilt", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
		booked := routing.ExactIdentity("msg_gate_rebuilt", "", "session", 0)
		writeRoutingStateWithoutMarker(t, stateDir, origin,
			map[string]map[string]map[string]routing.Decision{
				origin: {"2026-05-22": {booked: {Model: "alias-model-x", Display: "alias-model-x"}}},
			},
			map[string]map[string]routing.DeliveredDay{
				origin: {"2026-05-22": {Sources: map[string][]string{"claude-code": {"alias-model-x"}}}},
			})
		round, handle, _, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
			"CLAUDE_CONFIG_DIR": claudeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		if handle != nil {
			_ = handle.Commit()
		}
		if round == nil {
			t.Fatal("the damaged off round must still be reported")
		}
		if round.Outcome.Class != routing.StateRebuilt {
			t.Fatalf("state class = %q, want %q", round.Outcome.Class, routing.StateRebuilt)
		}
		if round.WriteMarker {
			t.Fatal("WriteMarker = true on an off round whose marker is missing")
		}
		if len(round.Marker.Endpoints) != 0 || round.Marker.Version != 0 ||
			round.Marker.ActivatedAt != "" || round.Marker.FrozenThrough != "" || round.Marker.BoundsReconstructed {
			t.Fatalf("marker = %+v, want the zero value so an off round cannot file it", round.Marker)
		}
		// The fail-closed guard a write point hits if it ignores the flag.
		writeDir := t.TempDir()
		written, writeErr := routing.WriteStateAtomic(writeDir, round.State, &round.Marker)
		if !errors.Is(writeErr, routing.ErrMarkerNotActivated) {
			t.Fatalf("WriteStateAtomic err = %v, want ErrMarkerNotActivated", writeErr)
		}
		if written {
			t.Fatal("WriteStateAtomic reported a write it must have refused")
		}
		if _, statErr := os.Stat(filepath.Join(writeDir, routing.MarkerFileName)); !os.IsNotExist(statErr) {
			t.Fatalf("the refused write still created routing.enabled: %v", statErr)
		}
		// The rebuilt bound still governs the round's resolver decisions.
		if round.Outcome.FrozenThrough == "" {
			t.Fatal("the round lost its rebuilt lower bound")
		}
	})

	t.Run("off with a marker on disk may append endpoints", func(t *testing.T) {
		home := t.TempDir()
		claudeHome := filepath.Join(home, ".claude")
		stateDir := t.TempDir()
		writeHookSession(t, claudeHome, "project-a", "session.jsonl",
			routingProviderRow(t, "msg_gate_marker", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
		writeRoutingFixtureState(t, stateDir, origin, "2026-05-01", nil, nil)
		round, handle, _, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
			"CLAUDE_CONFIG_DIR": claudeHome,
		})
		if err != nil {
			t.Fatal(err)
		}
		if handle != nil {
			_ = handle.Commit()
		}
		if round == nil {
			t.Fatal("the previously-enabled off round must be reported")
		}
		if !round.WriteMarker {
			t.Fatal("WriteMarker = false on a round whose marker exists; endpoints[] could never grow")
		}
		if round.RoutingEnabled || round.NeedsActivation {
			t.Fatalf("flags = enabled %v needsActivation %v, want an off round that does not activate",
				round.RoutingEnabled, round.NeedsActivation)
		}
		if round.Marker.FrozenThrough != "2026-05-01" {
			t.Fatalf("marker bound = %q, want the on-disk value preserved for the merge", round.Marker.FrozenThrough)
		}
	})

	t.Run("on round writes the marker", func(t *testing.T) {
		home := t.TempDir()
		claudeHome := filepath.Join(home, ".claude")
		stateDir := t.TempDir()
		writeHookSession(t, claudeHome, "project-a", "session.jsonl",
			routingProviderRow(t, "msg_gate_on", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
		round, handle, _, err := runRoutingHook(t, home, claudeHome, stateDir, origin, map[string]string{
			"CLAUDE_CONFIG_DIR":  claudeHome,
			"TOKENBOARD_ROUTING": "on",
		})
		if err != nil {
			t.Fatal(err)
		}
		if handle != nil {
			_ = handle.Commit()
		}
		if round == nil {
			t.Fatal("the first-enable on round must be reported")
		}
		if !round.WriteMarker || !round.NeedsActivation || !round.RoutingEnabled {
			t.Fatalf("flags = writeMarker %v needsActivation %v enabled %v, want all set on first enable",
				round.WriteMarker, round.NeedsActivation, round.RoutingEnabled)
		}
		if round.Marker.FrozenThrough == "" || round.Marker.ActivatedAt == "" {
			t.Fatalf("marker = %+v, want the activation record the write point persists", round.Marker)
		}
	})
}

// TestHookRoutingCachedOnlyRoundReportsStateMissing pins that a round which reads the
// routing state but never runs the resolver still reports the damage. The
// state-missing exemption hands that counter to resolve.go, which is right for a round
// that reaches its damaged mode and wrong for the cached-only path, where nothing runs:
// the flag was set while the counter stayed empty, the opposite of spec L214.
func TestHookRoutingCachedOnlyRoundReportsStateMissing(t *testing.T) {
	claudeHome, stateDir, sessionFile := hookFixture(t,
		claudeUsageRow("2026-05-22T02:00:00.000Z", "claude-sonnet-4-5", 8, 13, floatPtr(0.12)))
	env := hookNativeEnv(map[string]string{"CLAUDE_CONFIG_DIR": claudeHome})
	if _, err := runNativeHook(t, Options{StateDir: stateDir}, env); err != nil {
		t.Fatal(err)
	}
	const origin = "https://tokenboard.example"
	booked := routing.ExactIdentity("msg_cached_state", "", "session", 0)
	writeRoutingStateWithoutMarker(t, stateDir, origin,
		map[string]map[string]map[string]routing.Decision{
			origin: {"2026-05-22": {booked: {Model: "member-model-y", Display: "member-model-y"}}},
		},
		map[string]map[string]routing.DeliveredDay{
			origin: {"2026-05-22": {Sources: map[string][]string{"claude-code": {"member-model-y"}}}},
		})
	// The file is gone, so the second run has cached snapshots only: no window
	// recompute and no resolver call.
	if err := os.Remove(sessionFile); err != nil {
		t.Fatal(err)
	}

	var captured *collect.RoutingRound
	var handle *sessioncursor.HookIncrementalHandle
	t.Cleanup(func() {
		if handle != nil {
			_ = handle.Close()
		}
	})
	_, collectErr := Collect(context.Background(), Options{
		Timezone:       "UTC",
		CollectedAt:    "2026-11-06T02:00:00.000Z",
		StateDir:       stateDir,
		EndpointOrigin: origin,
		Env:            testEnv(env),
		PricingFetcher: failingFetcher(t),
		RoutingResult: func(round collect.RoutingRound) {
			copied := round
			captured = &copied
		},
		RoutingCommit: func(h *sessioncursor.HookIncrementalHandle) { handle = h },
	})
	if collectErr != nil {
		t.Fatal(collectErr)
	}
	if captured == nil {
		t.Fatal("the cached-only round was not reported")
	}
	if captured.Outcome.Class != routing.StateRebuilt {
		t.Fatalf("state class = %q, want %q", captured.Outcome.Class, routing.StateRebuilt)
	}
	if got := captured.Diagnostics.Counts[routing.CounterStateMissing]; got != 1 {
		t.Errorf("state-missing = %d, want 1 (no resolver runs on this path)", got)
	}
	if !captured.Diagnostics.Flags[routing.FlagBoundsReconstructed] {
		t.Errorf("bounds-reconstructed flag not reported: %+v", captured.Diagnostics.Flags)
	}
	if captured.WriteMarker {
		t.Error("WriteMarker = true on an off round whose marker is missing")
	}
	if captured.Marker.FrozenThrough != "" || len(captured.Marker.Endpoints) != 0 {
		t.Errorf("marker = %+v, want the zero value", captured.Marker)
	}
}

// TestNativeRoutingConsumesPersistedLedgerPositions is the rename path's half of spec
// L267: the positions routing.json already holds must be what the round reads from, not
// just what it writes back. The ledger's prefix - the days frozenThrough has already
// settled - is seeded with a repeated response id and a line that is not an object, so a
// round that parses it says so in its own diagnostics: join-hit is then only proof of the
// rename, and the two silent counters are the proof that the resume was used.
func TestNativeRoutingConsumesPersistedLedgerPositions(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, ".claude")
	stateDir := t.TempDir()
	const origin = "https://tokenboard.example"
	writeHookSession(t, claudeHome, "project-a", "session.jsonl",
		routingProviderRow(t, "msg_route_resume", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))
	// 2026-05-20 is inside the bound, so it can produce no rename; 2026-05-22 is beyond it.
	writeRoutingFixtureState(t, stateDir, origin, "2026-05-21", nil, nil)

	dir := filepath.Join(home, ".config", "magpie")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	var ledger strings.Builder
	for index := 0; index < 8000; index++ {
		ledger.WriteString(fmt.Sprintf(
			`{"t":"2026-05-20T10:00:00Z","agent":"claude","provider":"uplink","req":"alias/f",`+
				`"model":"model-f","served":"served-f","response_id":"msg_filler_%d","in":1000,`+
				`"out":200,"status":200}`+"\n", index))
	}
	ledger.WriteString(`{"t":"2026-05-20T11:00:00Z","agent":"claude","provider":"uplink","req":"alias/d",` +
		`"model":"model-d","served":"served-d","response_id":"msg_twice","in":1000,"out":200,"status":200}` + "\n")
	ledger.WriteString(`{"t":"2026-05-20T11:30:00Z","agent":"claude","provider":"uplink","req":"alias/d",` +
		`"model":"model-d2","served":"served-d","response_id":"msg_twice","in":1000,"out":200,"status":200}` + "\n")
	ledger.WriteString("this line is not a ledger object\n")
	ledger.WriteString(`{"t":"2026-05-22T02:00:00Z","agent":"claude","provider":"uplink","req":"alias-model-x",` +
		`"model":"member-model-y","served":"served-y","response_id":"msg_route_resume","in":1000,"out":200,` +
		`"status":200}` + "\n")
	if err := os.WriteFile(filepath.Join(dir, "usage.jsonl"), []byte(ledger.String()), 0o600); err != nil {
		t.Fatal(err)
	}

	// What a round that had nothing on disk would have recorded, filed where the next
	// round is supposed to find it.
	full, err := routing.LoadMagpie(routing.LoadOptions{
		HomeDir:      home,
		Env:          func(string) string { return "" },
		Now:          time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC),
		Since:        time.Date(2026, 5, 1, 0, 0, 0, 0, time.UTC),
		LedgerBudget: time.Minute,
	})
	if err == nil {
		t.Fatal("the positionless scan must report the seeded damage")
	}
	resumeStart, ok := full.State.Position("2026-05-22")
	if !ok || resumeStart.Offset <= 0 {
		t.Fatalf("the joinable date needs a start behind the prefix: %+v ok=%v", resumeStart, ok)
	}
	state, marker, _, err := routing.LoadState(stateDir, origin)
	if err != nil {
		t.Fatal(err)
	}
	state.LedgerState = full.State
	if _, err := routing.WriteStateAtomic(stateDir, state, &marker); err != nil {
		t.Fatal(err)
	}

	var captured *collect.RoutingRound
	snapshots, err := provider{}.Collect(context.Background(), collect.Options{
		Timezone:       "UTC",
		Since:          "2026-05-22",
		Until:          "2026-05-22",
		StateDir:       stateDir,
		HomeDir:        home,
		EndpointOrigin: origin,
		Env: testEnv(hookNativeEnv(map[string]string{
			"CLAUDE_CONFIG_DIR":  claudeHome,
			"TOKENBOARD_ROUTING": "on",
		})),
		RoutingResult: func(round collect.RoutingRound) {
			copied := round
			captured = &copied
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 1 || snapshots[0].Model != "member-model-y" {
		t.Fatalf("snapshots = %+v, want the rename the ledger answers", snapshots)
	}
	if captured == nil {
		t.Fatal("provider did not hand back the routing round")
	}
	if got := captured.Diagnostics.Counts[routing.CounterJoinHit]; got != 1 {
		t.Errorf("join-hit = %d, want 1", got)
	}
	if got := captured.Diagnostics.Counts[routing.CounterAmbiguous]; got != 0 {
		t.Errorf("ambiguous = %d, want 0: msg_twice sits before the recorded start", got)
	}
	if got := captured.Diagnostics.Counts[routing.CounterLedgerBudget]; got != 0 {
		t.Errorf("ledger-budget = %d, want 0", got)
	}
	for _, failure := range captured.Diagnostics.Errors {
		if strings.Contains(failure.Error(), "could not be parsed") {
			t.Errorf("the round parsed the frozen prefix it should have skipped: %v", failure)
		}
	}
	if written, ok := captured.State.LedgerState.Dates["2026-05-22"]; !ok || written != resumeStart {
		t.Errorf("the consumed start must be the one written back: %+v vs %+v", written, resumeStart)
	}
}

// magpieRow describes one ledger line for writeMagpieLedgerRows; an empty requested
// leaves the `req` key out of the JSON, which is the shape req-missing counts.
type magpieRow struct {
	at         string
	responseID string
	requested  string
	model      string
}

// writeMagpieLedgerRows files several rows in one volume. writeMagpieLedger can only
// hold a single row and rewrites the file, so a corpus that must distinguish consulted
// from unconsulted rows needs a batch writer.
func writeMagpieLedgerRows(t *testing.T, home string, rows ...magpieRow) {
	t.Helper()
	dir := filepath.Join(home, ".config", "magpie")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	var body []byte
	for _, row := range rows {
		entry := map[string]any{
			"t": row.at, "agent": "claude", "provider": "uplink",
			"model": row.model, "served": row.model, "response_id": row.responseID,
			"in": 1000, "out": 200, "cache_read": 4000, "cache_write": 500, "status": 200,
		}
		if row.requested != "" {
			entry["req"] = row.requested
		}
		encoded, err := json.Marshal(entry)
		if err != nil {
			t.Fatal(err)
		}
		body = append(body, append(encoded, '\n')...)
	}
	if err := os.WriteFile(filepath.Join(dir, "usage.jsonl"), body, 0o600); err != nil {
		t.Fatal(err)
	}
}

// TestNativeRoutingReqMissingCountsPerEntry pins the round-38 ruling that req-missing
// counts consulted join entries, not ledger rows, on the full CLI chain. The volume
// holds two rows without `req`, but only one of them is consulted by a transcript
// entry; the other joined row carries `req` and must not add to the count. Copying the
// loader's per-row count (the retired shape) reports 2 here, so reverting
// AddLoaderCounts to AddCounts turns this red.
func TestNativeRoutingReqMissingCountsPerEntry(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, ".claude")
	stateDir := t.TempDir()
	writeHookSession(t, claudeHome, "project-a", "session.jsonl",
		routingProviderRow(t, "msg_req_join", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2),
		routingProviderRow(t, "msg_req_with", "alias-model-w", "2026-05-22T04:00:00.000Z", 8, 1))
	const origin = "https://tokenboard.example"
	writeRoutingFixtureState(t, stateDir, origin, "2026-05-01", nil, nil)
	writeMagpieLedgerRows(t, home,
		magpieRow{at: "2026-05-22T02:00:00Z", responseID: "msg_req_join", model: "member-model-y"},
		magpieRow{at: "2026-05-22T03:00:00Z", responseID: "msg_req_unjoined", model: "member-model-v"},
		magpieRow{at: "2026-05-22T04:00:00Z", responseID: "msg_req_with", requested: "alias-model-w", model: "member-model-w"},
	)

	var captured *collect.RoutingRound
	options := Options{
		Timezone:       "UTC",
		Since:          "2026-05-22",
		Until:          "2026-05-22",
		StateDir:       stateDir,
		HomeDir:        home,
		EndpointOrigin: origin,
		Env: testEnv(map[string]string{
			"CLAUDE_CONFIG_DIR":  claudeHome,
			"TOKENBOARD_ROUTING": "on",
		}),
		PricingFetcher: failingFetcher(t),
		RoutingResult: func(round collect.RoutingRound) {
			copied := round
			captured = &copied
		},
	}
	snapshots, err := nativeCollect(context.Background(), nativeInput{
		options: options, env: options.Env, timezone: "UTC", collectedAt: nativeCollectedAt,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 2 {
		t.Fatalf("snapshots = %+v, want the two joined rows", snapshots)
	}
	if captured == nil {
		t.Fatal("full path did not report its routing round")
	}
	if got := captured.Diagnostics.Counts[routing.CounterJoinHit]; got != 2 {
		t.Fatalf("join-hit = %d, want 2 (the fixture must actually consult both joined entries)", got)
	}
	if got := captured.Diagnostics.Counts[routing.CounterReqMissing]; got != 1 {
		t.Errorf("req-missing = %d, want 1 (per consulted join entry; the loader counted 2 rows)", got)
	}
}
