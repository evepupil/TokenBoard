package claudecode

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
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
