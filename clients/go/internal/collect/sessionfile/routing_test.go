package sessionfile

import (
	"encoding/json"
	"testing"
)

// routingRowOfLine builds one transcript line for the routing parse tests.
func routingRowOfLine(t *testing.T, fields map[string]any) string {
	t.Helper()
	encoded, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestRoutingParseLinesExtractsIdentityFieldsAndLeavesRawModel(t *testing.T) {
	line := routingRowOfLine(t, map[string]any{
		"type":      "assistant",
		"timestamp": "2026-05-22T02:00:00.000Z",
		"requestId": "req_1",
		"sessionId": "inline-session",
		"costUSD":   0.12,
		"message": map[string]any{
			"id":    "msg_routing_1",
			"model": "raw-alias-model",
			"usage": map[string]any{
				"input_tokens":                8,
				"output_tokens":               13,
				"cache_creation_input_tokens": 5,
				"cache_read_input_tokens":     2,
				"total_tokens":                28,
				"speed":                       "fast",
			},
		},
	})
	input := ParseInput{
		Source:        "claude-code",
		Timezone:      "Asia/Shanghai",
		CollectedAt:   "2026-05-22T10:00:00.000Z",
		SessionID:     "project-a/session.jsonl",
		PathSessionID: "path-session",
	}
	parsed, err := ParseRouting(input, []Line{{Text: line}})
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.Rows) != 1 {
		t.Fatalf("rows = %+v, want exactly one", parsed.Rows)
	}
	row := parsed.Rows[0]
	if row.UsageDate != "2026-05-22" || row.RawModel != "raw-alias-model" || !row.Fast {
		t.Errorf("usage/raw/fast = %q/%q/%v", row.UsageDate, row.RawModel, row.Fast)
	}
	if row.MessageID != "msg_routing_1" || row.RequestID != "req_1" ||
		row.SessionID != "inline-session" || row.PathSessionID != "path-session" {
		t.Errorf("identity fields = message %q request %q session %q path %q",
			row.MessageID, row.RequestID, row.SessionID, row.PathSessionID)
	}
	const wantMillis = int64(1779415200000) // 2026-05-22T02:00:00.000Z
	if row.TimestampMs != wantMillis {
		t.Errorf("TimestampMs = %d, want %d", row.TimestampMs, wantMillis)
	}
	if row.InputTokens != 8 || row.OutputTokens != 13 ||
		row.CacheCreationTokens != 5 || row.CacheReadTokens != 2 ||
		row.TotalTokens != 28 || row.CostUSD != 0.12 || !row.HasCost {
		t.Errorf("usage fields = %+v", row)
	}
	if parsed.MalformedRows != 0 || parsed.UnparsedTokenLikeRows != 0 ||
		parsed.IgnoredUploadSafeRows != 0 || parsed.MissingCost {
		t.Errorf("stats = %+v, want clean", parsed)
	}
}

// The phase-1 parser must not collapse rows into the (date, model) aggregate:
// two rows of the same model stay separate until the naming pass feeds them to
// mergeMetric.
func TestParseRoutingLinesKeepsRawRowsUnmerged(t *testing.T) {
	rows := []Line{
		{Text: routingRowOfLine(t, map[string]any{
			"type": "assistant", "timestamp": "2026-05-22T02:00:00.000Z",
			"message": map[string]any{"id": "msg_a", "model": "raw-model",
				"usage": map[string]any{"input_tokens": 10, "output_tokens": 1}},
		})},
		{Text: routingRowOfLine(t, map[string]any{
			"type": "assistant", "timestamp": "2026-05-22T03:00:00.000Z",
			"message": map[string]any{"id": "msg_b", "model": "raw-model",
				"usage": map[string]any{"input_tokens": 20, "output_tokens": 2}},
		})},
	}
	parsed, err := ParseRouting(ParseInput{Source: "claude-code", Timezone: "UTC"}, rows)
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.Rows) != 2 {
		t.Fatalf("rows = %d, want both raw rows before the naming pass", len(parsed.Rows))
	}
	if parsed.Rows[0].MessageID != "msg_a" || parsed.Rows[1].MessageID != "msg_b" {
		t.Fatalf("rows = %+v", parsed.Rows)
	}
	if !parsed.MissingCost {
		t.Errorf("MissingCost = false; both rows lack a cost")
	}
}

func TestResolveRoutingRowsNamesThenMergesByFinalModel(t *testing.T) {
	lines := []Line{
		{Text: routingRowOfLine(t, map[string]any{
			"type": "assistant", "timestamp": "2026-05-22T02:00:00.000Z",
			"message": map[string]any{"id": "msg_a", "model": "alias-a",
				"usage": map[string]any{"input_tokens": 10, "output_tokens": 1}},
		})},
		{Text: routingRowOfLine(t, map[string]any{
			"type": "assistant", "timestamp": "2026-05-22T03:00:00.000Z",
			"message": map[string]any{"id": "msg_b", "model": "target-x",
				"usage": map[string]any{"input_tokens": 20, "output_tokens": 2}},
		})},
	}
	input := ParseInput{
		Source:        "claude-code",
		Timezone:      "UTC",
		CollectedAt:   "2026-05-22T10:00:00.000Z",
		SessionID:     "project-a/session.jsonl",
		PathSessionID: "session",
	}
	parsed, err := ParseRouting(input, lines)
	if err != nil {
		t.Fatal(err)
	}
	result, err := ResolveRoutingRows(input, parsed, func(row RoutingRow) string {
		if row.MessageID == "msg_a" {
			return "target-x"
		}
		return row.RawModel
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Snapshots) != 1 {
		t.Fatalf("snapshots = %+v, want one merged row under the final name", result.Snapshots)
	}
	got := result.Snapshots[0]
	if got.Model != "target-x" || got.InputTokens != 30 || got.OutputTokens != 3 || got.SessionCount != 1 {
		t.Fatalf("snapshot = %+v, want both rows merged under target-x", got)
	}
	if !result.MissingCost {
		t.Errorf("MissingCost = false, want the phase-1 flag preserved")
	}
}
