package sessioncursor

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/adapters/claude"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionfile"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

func routingHookInput(root, stateDir string) HookInput {
	return HookInput{
		Source:      contract.SourceClaudeCode,
		SessionsDir: filepath.Join(root, "projects"),
		StateDir:    stateDir,
		CursorName:  "claude-code-cursor.json",
		Timezone:    "UTC",
		CollectedAt: "2026-05-22T10:00:00.000Z",
		Now:         func() time.Time { return time.Date(2026, 5, 22, 10, 0, 0, 0, time.UTC) },
	}
}

func routingHookRow(t *testing.T, fields map[string]any) string {
	t.Helper()
	encoded, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func routingAssistantRow(t *testing.T, messageID, model, timestamp string, input, output int) string {
	t.Helper()
	message := map[string]any{
		"model": model,
		"usage": map[string]any{"input_tokens": input, "output_tokens": output},
	}
	if messageID != "" {
		message["id"] = messageID
	}
	return routingHookRow(t, map[string]any{
		"type":      "assistant",
		"timestamp": timestamp,
		"message":   message,
	})
}

func isoMs(value string) int64 {
	parsed, err := time.Parse(time.RFC3339, value)
	if err != nil {
		panic(err)
	}
	return parsed.UnixMilli()
}

func routingRowIdentity(row sessionfile.RoutingRow) string {
	sessionID := row.SessionID
	if sessionID == "" {
		sessionID = row.PathSessionID
	}
	return routing.ExactIdentity(row.MessageID, row.RequestID, sessionID, row.TimestampMs)
}

func readHookCursorSnapshots(t *testing.T, stateDir string) []Snapshot {
	t.Helper()
	cursor, err := Read(filepath.Join(stateDir, "claude-code-cursor.json"), "claude-code")
	if err != nil {
		t.Fatal(err)
	}
	entry, ok := cursor.Files["project-a/session.jsonl"]
	if !ok {
		t.Fatalf("cursor has no project-a/session.jsonl entry: %+v", cursor.Files)
	}
	return entry.Snapshots
}

func snapshotsByModel(t *testing.T, snapshots []Snapshot) map[string]Snapshot {
	t.Helper()
	out := make(map[string]Snapshot, len(snapshots))
	for _, snapshot := range snapshots {
		out[snapshot.Model] = snapshot
	}
	return out
}

func TestHookRoutingIncrementalDefersCursorCommitAndNamesAfterMapping(t *testing.T) {
	root := t.TempDir()
	stateDir := t.TempDir()
	writeSessionFile(t, root, "projects/project-a/session.jsonl",
		routingAssistantRow(t, "msg_route_1", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))

	input := routingHookInput(root, stateDir)
	handle, err := CollectHookRoutingIncremental(input)
	if err != nil {
		t.Fatal(err)
	}
	defer handle.Close()

	result := handle.Result()
	if !result.Changed || !reflect.DeepEqual(result.ChangedDates, []string{"2026-05-22"}) {
		t.Fatalf("phase-1 result = %+v, want changed on 2026-05-22", result)
	}
	if !reflect.DeepEqual(result.RangeArgs, []string{"--since", "20260522", "--until", "20260522"}) {
		t.Fatalf("RangeArgs = %v", result.RangeArgs)
	}
	if len(result.ChangedKeys) != 0 {
		t.Fatalf("phase-1 ChangedKeys = %+v, want none before naming", result.ChangedKeys)
	}
	cursorPath := filepath.Join(stateDir, "claude-code-cursor.json")
	if _, err := os.Stat(cursorPath); !os.IsNotExist(err) {
		t.Fatalf("cursor was written before the handle committed: err=%v", err)
	}
	if _, err := os.Stat(cursorPath + ".lock"); err != nil {
		t.Fatalf("cursor lock is not held by the deferred handle: %v", err)
	}

	rows := handle.Rows()
	if len(rows) != 1 || rows[0].RelativePath != "project-a/session.jsonl" {
		t.Fatalf("Rows() = %+v", rows)
	}
	row := rows[0].Row
	if row.MessageID != "msg_route_1" || row.RawModel != "alias-model-x" || row.PathSessionID != "session" {
		t.Fatalf("row = %+v", row)
	}
	identity := routingRowIdentity(row)
	if want := routing.ExactIdentity("msg_route_1", "", "session", row.TimestampMs); identity != want {
		t.Fatalf("identity = %q, want %q", identity, want)
	}
	if err := handle.NameRows(map[string]HookRoutingClassTarget{
		identity: {Display: "renamed-model", UsageDate: "2026-05-22"},
	}); err != nil {
		t.Fatal(err)
	}
	named := handle.Result()
	wantKeys := []HookKey{{UsageDate: "2026-05-22", Model: "renamed-model"}}
	if !reflect.DeepEqual(named.ChangedKeys, wantKeys) {
		t.Fatalf("named ChangedKeys = %+v, want %+v", named.ChangedKeys, wantKeys)
	}
	if _, err := os.Stat(cursorPath); !os.IsNotExist(err) {
		t.Fatalf("cursor was written by NameRows instead of Commit: err=%v", err)
	}

	if err := handle.Commit(); err != nil {
		t.Fatal(err)
	}
	snapshots := readHookCursorSnapshots(t, stateDir)
	if len(snapshots) != 1 || snapshots[0].Model != "renamed-model" || snapshots[0].InputTokens != 10 {
		t.Fatalf("cursor snapshots = %+v, want the mapped model", snapshots)
	}
	entry := func() Entry {
		cursor, readErr := Read(cursorPath, "claude-code")
		if readErr != nil {
			t.Fatal(readErr)
		}
		return cursor.Files["project-a/session.jsonl"]
	}()
	if entry.PendingUpload == nil || !*entry.PendingUpload {
		t.Fatalf("cursor entry is not pending after commit: %+v", entry)
	}
	if _, err := os.Stat(cursorPath + ".lock"); !os.IsNotExist(err) {
		t.Fatalf("cursor lock still exists after Commit: %v", err)
	}
	if err := handle.Commit(); err != nil {
		t.Fatalf("repeated Commit must be idempotent: %v", err)
	}
	if err := handle.Close(); err != nil {
		t.Fatalf("Close after Commit must be a no-op: %v", err)
	}
}

func TestHookRoutingIncrementalCloseReleasesLockAndLeavesCursorUntouched(t *testing.T) {
	root := t.TempDir()
	stateDir := t.TempDir()
	cursorPath := filepath.Join(stateDir, "claude-code-cursor.json")
	if err := Write(cursorPath, NewState("claude-code")); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(cursorPath)
	if err != nil {
		t.Fatal(err)
	}
	writeSessionFile(t, root, "projects/project-a/session.jsonl",
		routingAssistantRow(t, "msg_close", "alias-model-x", "2026-05-22T02:00:00.000Z", 10, 2))

	handle, err := CollectHookRoutingIncremental(routingHookInput(root, stateDir))
	if err != nil {
		t.Fatal(err)
	}
	if err := handle.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(cursorPath + ".lock"); !os.IsNotExist(err) {
		t.Fatalf("Close did not release the cursor lock: %v", err)
	}
	after, err := os.ReadFile(cursorPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(before) {
		t.Fatalf("Close modified the cursor:\n got %s\nwant %s", after, before)
	}
	if err := handle.Commit(); err == nil {
		t.Fatal("Commit after Close must fail instead of writing")
	}
	afterCommit, err := os.ReadFile(cursorPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(afterCommit) != string(before) {
		t.Fatalf("failed Commit after Close modified the cursor: %s", afterCommit)
	}
	if err := handle.Close(); err != nil {
		t.Fatalf("repeated Close must be idempotent: %v", err)
	}
}

func TestHookRoutingIncrementalInlineWritesForNoChangedDates(t *testing.T) {
	t.Run("synthetic zero row", func(t *testing.T) {
		root := t.TempDir()
		stateDir := t.TempDir()
		writeSessionFile(t, root, "projects/project-a/session.jsonl", routingHookRow(t, map[string]any{
			"type": "assistant", "timestamp": "2026-05-22T02:00:00.000Z",
			"message": map[string]any{"model": "<synthetic>",
				"usage": map[string]any{"input_tokens": 0, "output_tokens": 0}},
		}))
		handle, err := CollectHookRoutingIncremental(routingHookInput(root, stateDir))
		if err != nil {
			t.Fatal(err)
		}
		result := handle.Result()
		if result.Changed || len(result.ChangedDates) != 0 || len(result.ChangedKeys) != 0 {
			t.Fatalf("result = %+v, want unchanged without changed dates", result)
		}
		cursorPath := filepath.Join(stateDir, "claude-code-cursor.json")
		if _, err := os.Stat(cursorPath); err != nil {
			t.Fatalf("no-changed-dates path did not write the cursor inline: %v", err)
		}
		if _, err := os.Stat(cursorPath + ".lock"); !os.IsNotExist(err) {
			t.Fatalf("inline path still holds the lock: %v", err)
		}
		if err := handle.Commit(); err != nil {
			t.Fatal(err)
		}
		if err := handle.Close(); err != nil {
			t.Fatal(err)
		}
	})

	t.Run("cursor maintenance only", func(t *testing.T) {
		root := t.TempDir()
		stateDir := t.TempDir()
		writeSessionFile(t, root, "projects/project-a/session.jsonl",
			routingAssistantRow(t, "msg_maint", "raw-model-maint", "2026-05-22T02:00:00.000Z", 10, 2))
		input := routingHookInput(root, stateDir)
		first, err := CollectHookRoutingIncremental(input)
		if err != nil {
			t.Fatal(err)
		}
		rows := first.Rows()
		if len(rows) != 1 {
			t.Fatalf("rows = %+v", rows)
		}
		if err := first.NameRows(map[string]HookRoutingClassTarget{
			routingRowIdentity(rows[0].Row): {Display: "raw-model-maint", UsageDate: "2026-05-22"},
		}); err != nil {
			t.Fatal(err)
		}
		if err := first.Commit(); err != nil {
			t.Fatal(err)
		}

		// Drop the metadata the next scan repairs so the second run takes the
		// len(scan.Files)==0 cursor-maintenance branch.
		cursorPath := filepath.Join(stateDir, "claude-code-cursor.json")
		cursor, err := Read(cursorPath, "claude-code")
		if err != nil {
			t.Fatal(err)
		}
		entry := cursor.Files["project-a/session.jsonl"]
		entry.PendingUpload = nil
		entry.EndsWithNewline = nil
		cursor.Files["project-a/session.jsonl"] = entry
		if err := Write(cursorPath, cursor); err != nil {
			t.Fatal(err)
		}

		second, err := CollectHookRoutingIncremental(input)
		if err != nil {
			t.Fatal(err)
		}
		if second.Result().Changed {
			t.Fatalf("maintenance-only run should not report changed: %+v", second.Result())
		}
		repaired, err := Read(cursorPath, "claude-code")
		if err != nil {
			t.Fatal(err)
		}
		repairedEntry, ok := repaired.Files["project-a/session.jsonl"]
		if !ok || repairedEntry.EndsWithNewline == nil {
			t.Fatalf("maintenance-only path did not write the repaired cursor inline: %+v", repairedEntry)
		}
		if _, err := os.Stat(cursorPath + ".lock"); !os.IsNotExist(err) {
			t.Fatalf("lock still held after inline maintenance: %v", err)
		}
		if err := second.Commit(); err != nil {
			t.Fatal(err)
		}
	})
}

func TestHookRoutingIncrementalNamesUseClassDateAndRawModelGuard(t *testing.T) {
	root := t.TempDir()
	stateDir := t.TempDir()
	writeSessionFile(t, root, "projects/project-a/session.jsonl",
		routingAssistantRow(t, "msg_date_mismatch", "raw-model-a", "2026-05-22T02:00:00.000Z", 1, 1),
		routingAssistantRow(t, "msg_ok", "raw-model-b", "2026-05-22T02:00:00.000Z", 1, 1),
		routingHookRow(t, map[string]any{
			"type": "assistant", "timestamp": "2026-05-22T02:00:00.000Z",
			"message": map[string]any{"id": "msg_all",
				"usage": map[string]any{"input_tokens": 1, "output_tokens": 1}},
		}),
		routingAssistantRow(t, "", "raw-model-d", "2026-05-22T02:00:00.000Z", 1, 1),
	)
	handle, err := CollectHookRoutingIncremental(routingHookInput(root, stateDir))
	if err != nil {
		t.Fatal(err)
	}
	rows := handle.Rows()
	if len(rows) != 4 {
		t.Fatalf("rows = %+v", rows)
	}
	byID := map[string]sessionfile.RoutingRow{}
	for _, row := range rows {
		byID[row.Row.MessageID] = row.Row
	}
	classMap := map[string]HookRoutingClassTarget{
		routingRowIdentity(byID["msg_date_mismatch"]): {Display: "mapped-a", UsageDate: "2026-05-21"},
		routingRowIdentity(byID["msg_ok"]):            {Display: "mapped-b", UsageDate: "2026-05-22"},
		routingRowIdentity(byID["msg_all"]):           {Display: "mapped-all", UsageDate: "2026-05-22"},
	}
	if err := handle.NameRows(classMap); err != nil {
		t.Fatal(err)
	}
	if err := handle.Commit(); err != nil {
		t.Fatal(err)
	}
	snapshots := snapshotsByModel(t, readHookCursorSnapshots(t, stateDir))
	for _, want := range []string{"raw-model-a", "mapped-b", "all", "raw-model-d"} {
		if _, ok := snapshots[want]; !ok {
			t.Errorf("snapshot for %q missing; got models %v", want, snapshotModels(snapshots))
		}
	}
	if _, ok := snapshots["mapped-a"]; ok {
		t.Errorf("cross-date class mapping must not rename the row: %v", snapshotModels(snapshots))
	}
	if _, ok := snapshots["mapped-all"]; ok {
		t.Errorf(`the "all" model must never be renamed: %v`, snapshotModels(snapshots))
	}
}

func TestHookRoutingIncrementalMergesAfterNaming(t *testing.T) {
	root := t.TempDir()
	stateDir := t.TempDir()
	writeSessionFile(t, root, "projects/project-a/session.jsonl",
		routingAssistantRow(t, "msg_a", "alias-a", "2026-05-22T02:00:00.000Z", 10, 1),
		routingAssistantRow(t, "msg_b", "target-x", "2026-05-22T03:00:00.000Z", 20, 2),
	)
	handle, err := CollectHookRoutingIncremental(routingHookInput(root, stateDir))
	if err != nil {
		t.Fatal(err)
	}
	rows := handle.Rows()
	if len(rows) != 2 {
		t.Fatalf("rows = %+v", rows)
	}
	classMap := map[string]HookRoutingClassTarget{}
	for _, row := range rows {
		if row.Row.MessageID == "msg_a" {
			classMap[routingRowIdentity(row.Row)] = HookRoutingClassTarget{Display: "target-x", UsageDate: "2026-05-22"}
		}
	}
	if err := handle.NameRows(classMap); err != nil {
		t.Fatal(err)
	}
	if err := handle.Commit(); err != nil {
		t.Fatal(err)
	}
	snapshots := readHookCursorSnapshots(t, stateDir)
	if len(snapshots) != 1 {
		t.Fatalf("snapshots = %+v, want one aggregate after naming", snapshots)
	}
	got := snapshots[0]
	if got.Model != "target-x" || got.InputTokens != 30 || got.OutputTokens != 3 || got.SessionCount != 1 {
		t.Fatalf("snapshot = %+v, want rows merged under target-x", got)
	}
	keys := handle.Result().ChangedKeys
	if len(keys) != 1 || keys[0] != (HookKey{UsageDate: "2026-05-22", Model: "target-x"}) {
		t.Fatalf("ChangedKeys = %+v, want only the named key", keys)
	}
}

func snapshotModels(snapshots map[string]Snapshot) []string {
	models := make([]string, 0, len(snapshots))
	for model := range snapshots {
		models = append(models, model)
	}
	return models
}

func TestHookRoutingIdentityMatchesFullChainWithoutInlineSessionID(t *testing.T) {
	root := t.TempDir()
	stateDir := t.TempDir()
	lines := []string{
		routingAssistantRow(t, "msg_same", "raw-model-a", "2026-05-22T02:00:00.789+08:00", 5, 1),
		routingAssistantRow(t, "placeholder_1", "raw-model-b", "2026-05-22T02:00:00.789+08:00", 5, 1),
	}
	writeSessionFile(t, root, "projects/project-a/session.jsonl", lines...)
	handle, err := CollectHookRoutingIncremental(routingHookInput(root, stateDir))
	if err != nil {
		t.Fatal(err)
	}
	defer handle.Close()
	rows := handle.Rows()
	if len(rows) != 2 {
		t.Fatalf("rows = %+v", rows)
	}
	absolutePath := filepath.Join(root, "projects", "project-a", "session.jsonl")
	pathSessionID, _ := claude.PathSessionParts(absolutePath)
	for index, row := range rows {
		entries := claude.ParseDailyLineEntries(lines[index])
		if len(entries) != 1 {
			t.Fatalf("full chain parsed %d entries for %q", len(entries), lines[index])
		}
		entry := entries[0]
		entry.PathSessionID = pathSessionID
		dedupe := claude.NewDedupe(claude.DedupeDaily)
		dedupe.Add(entry)
		identities := dedupe.MemberIdentities(0)
		hookIdentity := routingRowIdentity(row.Row)
		if len(identities) != 1 || identities[0] != hookIdentity {
			t.Fatalf("row %d identity mismatch: full chain %v hook %q", index, identities, hookIdentity)
		}
		if row.Row.TimestampMs != entry.Timestamp.UnixMilli() {
			t.Fatalf("row %d timestampMs = %d, full chain = %d", index, row.Row.TimestampMs, entry.Timestamp.UnixMilli())
		}
	}
}

func TestHookRoutingTimestampBoundaryMatchesParseTimestamp(t *testing.T) {
	cases := []struct {
		value    string
		full     bool
		fallback int64
	}{
		{"2026-05-22T02:00:00Z", true, 0},
		{"2026-05-22T02:00:00.789Z", true, 0},
		{"2026-05-22T02:00:00+08:00", true, 0},
		{"2026-05-22T02:00:00.789-05:30", true, 0},
		{"2026-05-22T02:00:00+23:59", true, 0},
		{"2028-02-29T00:00:00Z", true, 0},
		// Outside the full chain's length gate the row survives on the hook side
		// (it always has - that is the usageDate the cursor records), and the
		// identity falls back to the instant jsdate.Parse produced.
		{"2026-05-22T02:00:00.7Z", false, isoMs("2026-05-22T02:00:00.700Z")},
		{"2026-05-22T02:00:00.123456Z", false, isoMs("2026-05-22T02:00:00.123Z")},
		{"2026-05-22 02:00:00Z", false, isoMs("2026-05-22T02:00:00Z")},
		{"2026-05-22T02:00:00z", false, isoMs("2026-05-22T02:00:00Z")},
		{"2026-05-22T02:00:00+0800", false, isoMs("2026-05-21T18:00:00Z")},
		{"2026-05-22T24:00:00Z", false, isoMs("2026-05-23T00:00:00Z")},
	}
	for _, testCase := range cases {
		t.Run(testCase.value, func(t *testing.T) {
			line := routingAssistantRow(t, "msg_ts", "raw-model", testCase.value, 5, 1)
			parsed, err := sessionfile.ParseRouting(sessionfile.ParseInput{
				Source:      contract.SourceClaudeCode,
				Timezone:    "UTC",
				CollectedAt: "2026-05-22T10:00:00.000Z",
			}, []sessionfile.Line{{Text: line}})
			if err != nil {
				t.Fatal(err)
			}
			if len(parsed.Rows) != 1 {
				t.Fatalf("hook parser dropped a timestamp it used to accept: %+v", parsed)
			}
			parsedFull, ok := claude.ParseTimestamp(testCase.value)
			if ok != testCase.full {
				t.Fatalf("ParseTimestamp(%q) ok = %v, want %v", testCase.value, ok, testCase.full)
			}
			entries := claude.ParseDailyLineEntries(line)
			if testCase.full {
				if !ok || parsed.Rows[0].TimestampMs != parsedFull.UnixMilli() {
					t.Fatalf("hook timestampMs = %d, full chain = %d", parsed.Rows[0].TimestampMs, parsedFull.UnixMilli())
				}
				if len(entries) != 1 || entries[0].Timestamp.UnixMilli() != parsed.Rows[0].TimestampMs {
					t.Fatalf("full chain entry timestamp mismatch: entries=%+v hookMs=%d", entries, parsed.Rows[0].TimestampMs)
				}
			} else {
				if len(entries) != 0 {
					t.Fatalf("full chain accepted a timestamp outside its length gate: %+v", entries)
				}
				if parsed.Rows[0].TimestampMs != testCase.fallback {
					t.Fatalf("hook timestampMs = %d, want the jsdate fallback %d",
						parsed.Rows[0].TimestampMs, testCase.fallback)
				}
			}
		})
	}
}

func TestHookRoutingEmptyMessageIDRowDroppedByBothChains(t *testing.T) {
	line := routingHookRow(t, map[string]any{
		"type": "assistant", "timestamp": "2026-05-22T02:00:00.000Z",
		"message": map[string]any{"id": "", "model": "raw-model",
			"usage": map[string]any{"input_tokens": 5, "output_tokens": 1}},
	})
	parsed, err := sessionfile.ParseRouting(sessionfile.ParseInput{
		Source:      contract.SourceClaudeCode,
		Timezone:    "UTC",
		CollectedAt: "2026-05-22T10:00:00.000Z",
	}, []sessionfile.Line{{Text: line}})
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.Rows) != 0 || parsed.UnparsedTokenLikeRows != 0 || parsed.IgnoredUploadSafeRows != 1 {
		t.Fatalf("routing parse = %+v, want the row dropped as upload-safe ignored", parsed)
	}
	if entries := claude.ParseDailyLineEntries(line); len(entries) != 0 {
		t.Fatalf("full chain kept an empty message.id row: %+v", entries)
	}

	root := t.TempDir()
	stateDir := t.TempDir()
	writeSessionFile(t, root, "projects/project-a/session.jsonl", line)
	handle, err := CollectHookRoutingIncremental(routingHookInput(root, stateDir))
	if err != nil {
		t.Fatalf("hook rejected the dropped empty-id row: %v", err)
	}
	if result := handle.Result(); result.Changed || len(result.ChangedDates) != 0 {
		t.Fatalf("hook result = %+v, want no changed usage", result)
	}
	if snapshots := readHookCursorSnapshots(t, stateDir); len(snapshots) != 0 {
		t.Fatalf("hook wrote snapshots for the dropped row: %+v", snapshots)
	}
	if err := handle.Commit(); err != nil {
		t.Fatal(err)
	}

	// A missing id is still accepted (only a present-but-empty id drops).
	kept := routingAssistantRow(t, "", "raw-model", "2026-05-22T02:00:00.000Z", 5, 1)
	parsedKept, err := sessionfile.ParseRouting(sessionfile.ParseInput{
		Source:      contract.SourceClaudeCode,
		Timezone:    "UTC",
		CollectedAt: "2026-05-22T10:00:00.000Z",
	}, []sessionfile.Line{{Text: kept}})
	if err != nil {
		t.Fatal(err)
	}
	if len(parsedKept.Rows) != 1 {
		t.Fatalf("a row without message.id must stay: %+v", parsedKept)
	}
}

func TestAssertHookReconciliationSnapshotsAcceptsRenamedCorpus(t *testing.T) {
	snapshots := []contract.Snapshot{{
		Source: contract.SourceClaudeCode, UsageDate: "2026-05-22", Model: "member-model",
	}}
	keys := []HookKey{{UsageDate: "2026-05-22", Model: "member-model"}}
	if err := AssertHookReconciliationSnapshots("Claude", []string{"2026-05-22"}, keys, snapshots); err != nil {
		t.Fatalf("renamed corpus must satisfy reconciliation: %v", err)
	}
	aliasSnapshots := []contract.Snapshot{{
		Source: contract.SourceClaudeCode, UsageDate: "2026-05-22", Model: "alias-model",
	}}
	err := AssertHookReconciliationSnapshots("Claude", []string{"2026-05-22"}, keys, aliasSnapshots)
	if err == nil || !strings.Contains(err.Error(), "2026-05-22/member-model") {
		t.Fatalf("unnamed corpus must fail naming the missing target key, got %v", err)
	}
}
