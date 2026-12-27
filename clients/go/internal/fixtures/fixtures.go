// Package fixtures writes self-contained home trees for every collector
// source that reads local files. cmd/shadow-fixtures exposes it as a CLI for
// the shadow comparison, and the Go-only preview golden test uses it
// directly (issue #59 stage 2): the same fixture corpus pins the snapshot a
// source produces, so coverage survives the TypeScript collector's removal
// and no longer depends on the shadow job.
package fixtures

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/klauspost/compress/zstd"

	_ "modernc.org/sqlite"
)

// Assignment is one environment variable that points a provider at a fixture.
type Assignment struct {
	Name  string
	Value string
}

// Write lays out every file-backed fixture under root and returns the
// environment assignments that point the providers at them.
func Write(root string) ([]Assignment, error) {
	if err := os.MkdirAll(root, 0o700); err != nil {
		return nil, err
	}
	var assignments []Assignment
	if dir, err := writeGrok(filepath.Join(root, "grok")); err != nil {
		return nil, err
	} else {
		assignments = append(assignments, Assignment{"TOKENBOARD_GROK_HOME", dir})
	}
	if dir, err := writePi(filepath.Join(root, "pi")); err != nil {
		return nil, err
	} else {
		assignments = append(assignments, Assignment{"TOKENBOARD_PI_AGENT_DIR", dir})
	}
	if dir, err := writeDeepSeekHarness(filepath.Join(root, "dsh")); err != nil {
		return nil, err
	} else {
		assignments = append(assignments, Assignment{"TOKENBOARD_DSH_HOME", dir})
	}
	if path, err := writeOpenCode(filepath.Join(root, "opencode")); err != nil {
		return nil, err
	} else {
		assignments = append(assignments, Assignment{"TOKENBOARD_OPENCODE_DB", path})
	}
	if dir, err := writeClaude(filepath.Join(root, "claude")); err != nil {
		return nil, err
	} else {
		assignments = append(assignments, Assignment{"CLAUDE_CONFIG_DIR", dir})
	}
	if dir, err := writeCodex(filepath.Join(root, "codex")); err != nil {
		return nil, err
	} else {
		assignments = append(assignments, Assignment{"CODEX_HOME", dir})
	}
	return assignments, nil
}

// writeJSONL writes one JSONL file, creating its parents.
func writeJSONL(path string, lines []any) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	var out strings.Builder
	for _, line := range lines {
		encoded, err := json.Marshal(line)
		if err != nil {
			return err
		}
		out.Write(encoded)
		out.WriteByte('\n')
	}
	return os.WriteFile(path, []byte(out.String()), 0o600)
}

// writeGrok mirrors the Grok Build fixture: turn_completed is a per-turn total,
// so two turns in one session must both be recorded at face value. One turn
// reports a non-zero cachedReadTokens inside inputTokens, which the providers
// must subtract back out (input is the inclusive total, unlike TokenBoard's
// disjoint snapshot fields) — a fixture with every cached counter at zero
// never exercises that branch on either side.
func writeGrok(home string) (string, error) {
	session := filepath.Join(home, "sessions", "enc-cwd", "session-1")
	turn := func(timestamp int64, input, cachedRead, output int64) map[string]any {
		return map[string]any{
			"method":    "_x.ai/session/update",
			"timestamp": timestamp,
			"params": map[string]any{
				"update": map[string]any{
					"sessionUpdate": "turn_completed",
					"usage": map[string]any{
						"inputTokens":      input,
						"outputTokens":     output,
						"cachedReadTokens": cachedRead,
						"modelUsage": map[string]any{
							"grok-4.5": map[string]any{
								"inputTokens":      input,
								"outputTokens":     output,
								"cachedReadTokens": cachedRead,
							},
						},
					},
				},
			},
		}
	}
	return home, writeJSONL(filepath.Join(session, "updates.jsonl"), []any{
		turn(1785528000, 1000, 0, 10),
		// inputTokens includes the 400 cached tokens; fresh input is 500.
		turn(1785528060, 900, 400, 5),
	})
}

// writePi mirrors the Pi fixture: usage rides on assistant messages, tool
// results that did nested model work, compaction and branch-summary entries,
// and a forked session copies its parent's history. The audit found the old
// fixture covered only a single assistant message, so three carrier shapes and
// the fork dedup were never compared across implementations. The second
// assistant message also splits its cache write across the two TTL tiers —
// dropping `cacheWrite1h` under-reports usage on providers that offer it.
func writePi(agentDir string) (string, error) {
	sessions := filepath.Join(agentDir, "sessions", "project")
	assistant := func(id, parent, timestamp string, usage map[string]any) map[string]any {
		return map[string]any{
			"type":      "message",
			"id":        id,
			"parentId":  parent,
			"timestamp": timestamp,
			"message": map[string]any{
				"role":     "assistant",
				"api":      "anthropic",
				"provider": "deepseek",
				"model":    "deepseek-v4-pro",
				"usage":    usage,
			},
		}
	}
	cost := func(total float64) map[string]any {
		return map[string]any{"input": 0.0009, "output": 0.0014, "cacheRead": 0.0001, "cacheWrite": 0, "total": total}
	}
	first := assistant("entry-1", "entry-0", "2026-07-31T20:01:00.000Z", map[string]any{
		"input": 3272, "output": 383, "cacheRead": 52480, "cacheWrite": 0, "cost": cost(0.0024),
	})
	parent := []any{
		map[string]any{"type": "session", "id": "s1", "timestamp": "2026-07-31T20:00:00.000Z"},
		first,
		// A tool result that performed nested model work: same usage shape,
		// role `toolResult` instead of `assistant`.
		map[string]any{
			"type":      "message",
			"id":        "entry-2",
			"parentId":  "entry-1",
			"timestamp": "2026-07-31T20:02:00.000Z",
			"message": map[string]any{
				"role":     "toolResult",
				"provider": "deepseek",
				"model":    "deepseek-v4-pro",
				"usage": map[string]any{
					"input": 100, "output": 20, "cacheRead": 0, "cacheWrite": 0, "cost": cost(0.0002),
				},
			},
		},
		// Compaction: usage sits on the entry itself, no message wrapper.
		map[string]any{
			"type":      "compaction",
			"id":        "entry-3",
			"parentId":  "entry-2",
			"timestamp": "2026-07-31T20:03:00.000Z",
			"usage": map[string]any{
				"input": 200, "output": 40, "cacheRead": 0, "cacheWrite": 10, "cacheWrite1h": 5,
				"cost": cost(0.0004),
			},
		},
	}
	fork := []any{
		map[string]any{"type": "session", "id": "s2", "timestamp": "2026-07-31T21:00:00.000Z"},
		// The fork copies the shared prefix verbatim; only the new tail counts.
		first,
		map[string]any{
			"type":      "branch_summary",
			"id":        "entry-4",
			"parentId":  "entry-1",
			"timestamp": "2026-07-31T21:01:00.000Z",
			"usage": map[string]any{
				"input": 300, "output": 60, "cacheRead": 0, "cacheWrite": 0, "cost": cost(0.0006),
			},
		},
	}
	if err := writeJSONL(filepath.Join(sessions, "session-a.jsonl"), parent); err != nil {
		return "", err
	}
	return agentDir, writeJSONL(filepath.Join(sessions, "session-b-fork.jsonl"), fork)
}

// writeDeepSeekHarness mirrors the DSH fixture. The real log is
// Zstandard-compressed by default and appended in batches, so the fixture
// carries a plain session, a multi-frame compressed session whose tail frame is
// truncated (a live log being written), and a session directory that holds both
// encodings with an overlapping sequence — the three shapes the provider's
// frame reader and its per-directory dedup exist for.
//
// The versioned sessions cover the generation rules: a migrated directory where
// only the highest generation counts, a seeded fork whose inherited prefix is
// excluded up to the end-seed marker, and a retried step where the attempt's
// stream usage and the message that follows both count.
func writeDeepSeekHarness(home string) (string, error) {
	sessions := filepath.Join(home, "sessions", "project")
	message := func(seq int64, occurredAtMs int64, input, output int64) map[string]any {
		return map[string]any{
			"type": "assistant/message",
			"seq":  seq,
			"time": occurredAtMs,
			"data": map[string]any{
				"turn": 1,
				"step": 0,
				"message": map[string]any{
					"id":     "m" + strconv.FormatInt(seq, 10),
					"role":   "assistant",
					"source": map[string]any{"kind": "model", "model": "deepseek-v4-pro"},
				},
				"usage": map[string]any{
					"inputTokens": input, "outputTokens": output,
					"cacheReadTokens": 0, "cacheWriteTokens": 0,
				},
			},
		}
	}
	if err := writeJSONL(filepath.Join(sessions, "session-1", "session.jsonl"),
		[]any{message(1, 1785528000000, 1000, 10)}); err != nil {
		return "", err
	}

	// Multi-frame log with a torn trailing frame.
	frames := [][]byte{
		mustJSONLine(message(1, 1785528060000, 100, 10)),
		mustJSONLine(message(2, 1785528061000, 200, 20)),
		mustJSONLine(message(3, 1785528062000, 300, 30)),
	}
	log, err := appendZstdFrames(frames, 1)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(filepath.Join(sessions, "session-2"), 0o700); err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(sessions, "session-2", "session.jsonl.zstd"), log, 0o600); err != nil {
		return "", err
	}

	// Both encodings of one session, overlapping on seq 2.
	if err := os.MkdirAll(filepath.Join(sessions, "session-3"), 0o700); err != nil {
		return "", err
	}
	// Different values from the plain copy on purpose: first-wins scanning
	// (session.jsonl sorts before session.jsonl.zstd) must keep the plain
	// row, and the golden pins that choice.
	overlapping := []byte(string(mustJSONLine(message(2, 1785528075000, 25, 3))))
	if err := writeJSONL(filepath.Join(sessions, "session-3", "session.jsonl"), []any{
		message(2, 1785528070000, 20, 2),
		message(3, 1785528071000, 30, 3),
	}); err != nil {
		return "", err
	}
	compressed, err := appendZstdFrames([][]byte{mustJSONLine(message(1, 1785528069000, 10, 1)), overlapping}, 0)
	if err != nil {
		return "", err
	}
	if err := os.WriteFile(filepath.Join(sessions, "session-3", "session.jsonl.zstd"), compressed, 0o600); err != nil {
		return "", err
	}

	header := func(version int, extra map[string]any) map[string]any {
		record := map[string]any{
			"type": "session", "version": version, "id": "s", "createdAt": 1785528000000, "cwd": "/work",
		}
		for key, value := range extra {
			record[key] = value
		}
		return record
	}

	// Migrated session: the unversioned copy is complete but stale; only the
	// v4 generation counts.
	if err := writeJSONL(filepath.Join(sessions, "session-4", "session.jsonl"), []any{
		header(0, nil),
		message(1, 1785614400000, 900, 90),
	}); err != nil {
		return "", err
	}
	if err := writeJSONL(filepath.Join(sessions, "session-4", "session.v4.jsonl"), []any{
		header(4, nil),
		message(1, 1785614410000, 9, 1),
	}); err != nil {
		return "", err
	}

	// Seeded fork: usage before the inherited end-seed marker belongs to the
	// parent and must not be counted again.
	if err := writeJSONL(filepath.Join(sessions, "session-5", "session.v4.jsonl"), []any{
		header(4, map[string]any{"isSeeded": true}),
		message(1, 1785700800000, 500, 50),
		map[string]any{
			"type": "session/end-seed", "seq": 10, "time": 1785700800500,
			"data": map[string]any{"inherited": true},
		},
		message(11, 1785700801000, 7, 1),
	}); err != nil {
		return "", err
	}

	// Retried step: the attempt's stream usage and the message that follows
	// both count because the retry closes the replacement slot without
	// subtracting the billed attempt.
	attempt := map[string]any{
		"type": "assistant/attempt", "seq": 1, "time": 1785787200000,
		"data": map[string]any{
			"turn": 1, "step": 0,
			"stream": []any{
				map[string]any{"type": "chunk", "chunk": map[string]any{
					"type": "usage", "usage": map[string]any{"inputTokens": 40, "outputTokens": 4},
				}},
			},
		},
	}
	if err := writeJSONL(filepath.Join(sessions, "session-6", "session.v4.jsonl"), []any{
		header(4, nil),
		attempt,
		map[string]any{
			"type": "llm/retry-started", "seq": 2, "time": 1785787200100,
			"data": map[string]any{"turn": 1, "step": 0},
		},
		message(3, 1785787201000, 5, 1),
	}); err != nil {
		return "", err
	}

	// Peak-window event after the DeepSeek V4 schedule cutoff
	// (deepSeekV4PricingCutoffMillis = 1786896000000, 2026-08-16 16:00Z):
	// Monday 2026-08-17 02:00Z falls inside the 01:00-04:00 UTC weekday peak
	// window, so the golden prices this row with the peak rates instead of
	// the pre-cutoff old rates every other fixture event gets. Its own
	// directory keeps the other sessions' dedup, generation and fork shapes
	// untouched.
	if err := writeJSONL(filepath.Join(sessions, "session-7", "session.jsonl"),
		[]any{message(1, 1786932000000, 1000, 10)}); err != nil {
		return "", err
	}
	return home, nil
}

// mustJSONLine encodes one fixture record; a marshal failure here is a
// programming error, not a runtime condition.
func mustJSONLine(value any) []byte {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return append(encoded, '\n')
}

// appendZstdFrames concatenates one Zstandard frame per payload, the way DSH
// appends its batches, and optionally truncates the last frame to mimic a
// session still being written.
func appendZstdFrames(payloads [][]byte, truncatedFrames int) ([]byte, error) {
	var out []byte
	for _, payload := range payloads {
		encoder, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
		if err != nil {
			return nil, err
		}
		out = append(out, encoder.EncodeAll(payload, nil)...)
		encoder.Close()
	}
	for index := 0; index < truncatedFrames; index++ {
		frameStart := len(out)
		encoder, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
		if err != nil {
			return nil, err
		}
		frame := encoder.EncodeAll(mustJSONLine(map[string]any{"type": "assistant/message"}), nil)
		encoder.Close()
		// Keep the frame header and part of the body: the reader must drop the
		// incomplete frame and still return every frame before it.
		out = append(out, frame[:len(frame)-8]...)
		if len(out)-frameStart < 8 {
			return nil, fmt.Errorf("truncated frame fixture is too short")
		}
	}
	return out, nil
}

// writeOpenCode mirrors the OpenCode fixture: the message table with the
// token fields the query projects out of the data blob. The database is built
// through the same pure-Go driver the providers use, so CI needs no sqlite3
// executable.
func writeOpenCode(dir string) (string, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	path := filepath.Join(dir, "opencode.db")
	// Re-running the fixture writer over an existing root must not fail on
	// the table it created last time.
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return "", err
	}
	db, err := sql.Open("sqlite", path)
	if err != nil {
		return "", err
	}
	defer db.Close()
	if _, err := db.Exec(`CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT)`); err != nil {
		return "", err
	}
	data := `{"role":"assistant","modelID":"gpt-4o",` +
		`"tokens":{"input":1000,"output":10,"reasoning":0,"cache":{"read":0,"write":0}},` +
		`"cost":0.01,"time":{"created":1785528000000,"completed":1785528060000}}`
	if _, err := db.Exec(`INSERT INTO message VALUES ('m1', 'ses_a', 1785528000000, ?)`, data); err != nil {
		return "", err
	}
	return path, nil
}

// writeClaude mirrors the Claude Code fixture: assistant entries carrying the
// message.usage block ccusage aggregates, under the projects directory the
// provider and ccusage both read.
func writeClaude(home string) (string, error) {
	entry := func(uuid, parent, model string, input, cacheCreate, cacheRead, output int64) map[string]any {
		return map[string]any{
			"parentUuid":  parent,
			"isSidechain": false,
			"userType":    "external",
			"cwd":         "/work",
			"sessionId":   "s1",
			"version":     "2.1.0",
			"type":        "assistant",
			"uuid":        uuid,
			"timestamp":   "2026-07-31T20:00:00.000Z",
			"message": map[string]any{
				"id": "msg_" + uuid, "type": "message", "role": "assistant", "model": model,
				"usage": map[string]any{
					"input_tokens":                input,
					"cache_creation_input_tokens": cacheCreate,
					"cache_read_input_tokens":     cacheRead,
					"output_tokens":               output,
				},
			},
		}
	}
	return home, writeJSONL(filepath.Join(home, "projects", "enc-proj", "session-1.jsonl"), []any{
		entry("a1", "u1", "claude-sonnet-5", 1000, 200, 3000, 50),
		entry("a2", "a1", "claude-sonnet-5", 10, 0, 500, 20),
		// A proxy model no pricing table lists: the preview must say its cost is unknown
		// rather than report the fallback zero as a free price (the unpriced marker).
		entry("a3", "a2", "glm_for_coding", 400, 0, 0, 40),
	})
}

// writeCodex mirrors the Codex fixture: a session rollout whose token_count
// event carries the cumulative usage ccusage reads.
func writeCodex(home string) (string, error) {
	session := filepath.Join(home, "sessions", "2026", "07", "31", "rollout-2026-07-31T20-00-00-s1.jsonl")
	lines := []any{
		map[string]any{"timestamp": "2026-07-31T19:59:00.000Z", "type": "session_meta", "payload": map[string]any{
			"id": "s1", "timestamp": "2026-07-31T19:59:00.000Z", "cwd": "/work",
			"originator": "codex_cli_rs", "cli_version": "0.50.0",
		}},
		map[string]any{"timestamp": "2026-07-31T20:00:00.000Z", "type": "turn_context", "payload": map[string]any{"model": "gpt-6.1-sol"}},
		map[string]any{"timestamp": "2026-07-31T20:00:05.000Z", "type": "event_msg", "payload": map[string]any{
			"type": "token_count",
			"info": map[string]any{
				"total_token_usage": map[string]any{
					"input_tokens": 1000, "cached_input_tokens": 400,
					"output_tokens": 50, "reasoning_output_tokens": 10, "total_tokens": 1050,
				},
				"last_token_usage": map[string]any{
					"input_tokens": 1000, "cached_input_tokens": 400,
					"output_tokens": 50, "reasoning_output_tokens": 10, "total_tokens": 1050,
				},
			},
		}},
		// A second event where the cumulative totals grow and the last-turn
		// deltas differ from them: with identical values an implementation
		// that read the wrong side, or summed the deltas, would match the
		// golden anyway.
		map[string]any{"timestamp": "2026-07-31T20:00:10.000Z", "type": "event_msg", "payload": map[string]any{
			"type": "token_count",
			"info": map[string]any{
				"total_token_usage": map[string]any{
					"input_tokens": 1500, "cached_input_tokens": 600,
					"output_tokens": 80, "reasoning_output_tokens": 20, "total_tokens": 1580,
				},
				"last_token_usage": map[string]any{
					"input_tokens": 500, "cached_input_tokens": 200,
					"output_tokens": 30, "reasoning_output_tokens": 10, "total_tokens": 530,
				},
			},
		}},
	}
	return home, writeJSONL(session, lines)
}

// antigravityUsage is one usage block of the fixture.
type antigravityUsage struct {
	inputTokens          int64
	outputTokens         int64
	cacheReadTokens      int64
	thinkingOutputTokens int64
	responseOutputTokens int64
	responseID           string
}

func (u antigravityUsage) encode() []byte {
	fields := [][]byte{fieldVarint(2, u.inputTokens)}
	if u.outputTokens != 0 {
		fields = append(fields, fieldVarint(3, u.outputTokens))
	}
	if u.cacheReadTokens != 0 {
		fields = append(fields, fieldVarint(5, u.cacheReadTokens))
	}
	if u.thinkingOutputTokens != 0 {
		fields = append(fields, fieldVarint(9, u.thinkingOutputTokens))
	}
	if u.responseOutputTokens != 0 {
		fields = append(fields, fieldVarint(10, u.responseOutputTokens))
	}
	if u.responseID != "" {
		fields = append(fields, fieldString(11, u.responseID))
	}
	return message(fields)
}

// antigravityBlobInput mirrors the .mts blob() input.
type antigravityBlobInput struct {
	executionID     string
	model           string
	displayModel    string
	timestampSecond int64
	timestampNanos  int64
	usage           antigravityUsage
	nestedUsage     *antigravityUsage
}

// antigravityBlob mirrors the .mts blob() builder: chat-model message with the
// usage block and a nested timestamp, optional model/display-model strings and
// an optional duplicated nested usage block, wrapped with an execution id.
func antigravityBlob(opts antigravityBlobInput) []byte {
	timestamp := message([][]byte{
		fieldVarint(1, opts.timestampSecond),
	})
	if opts.timestampNanos != 0 {
		timestamp = append(timestamp, fieldVarint(2, opts.timestampNanos)...)
	}
	chatModel := [][]byte{
		fieldVarint(3, 1132),
		fieldMessage(4, opts.usage.encode()),
		fieldMessage(9, message([][]byte{fieldMessage(4, timestamp)})),
	}
	if opts.model != "" {
		chatModel = append(chatModel, fieldString(19, opts.model))
	}
	if opts.displayModel != "" {
		chatModel = append(chatModel, fieldString(21, opts.displayModel))
	}
	if opts.nestedUsage != nil {
		chatModel = append(chatModel, fieldMessage(17, message([][]byte{fieldMessage(2, opts.nestedUsage.encode())})))
	}
	blob := [][]byte{fieldMessage(1, message(chatModel))}
	if opts.executionID != "" {
		blob = append(blob, fieldString(4, opts.executionID))
	}
	return message(blob)
}

// WriteAntigravityCLI lays out the antigravity-cli fixture under dir (the
// `.gemini/antigravity-cli` directory): protobuf-encoded gen_metadata blobs
// covering the shapes the provider pins — a resolved model with a display
// alias and a duplicated nested usage block, a placeholder-only model, sparse
// usage without output tokens, empty/truncated/null blobs, and an empty table
// — plus files the reader must ignore (a foreign database name and a plain
// text file). Ported from the former clients/go/scripts/antigravity-fixture.mts
// (retired in the same change so the shadow job and the Go-only golden test
// share one writer); its shapes mirror the TypeScript tests. One nuance: the
// .mts emitted a field whenever the value was not undefined, while this port
// omits zero values — indistinguishable for this corpus, which never carries
// an explicit zero.
func WriteAntigravityCLI(dir string) error {
	conversations := filepath.Join(dir, "conversations")
	if err := os.MkdirAll(conversations, 0o700); err != nil {
		return err
	}
	resolved := antigravityUsage{
		inputTokens: 25908, outputTokens: 551, cacheReadTokens: 24454,
		thinkingOutputTokens: 502, responseOutputTokens: 49, responseID: "response-a",
	}
	rows := map[int][]any{
		1: {antigravityBlob(antigravityBlobInput{
			executionID: "execution-a", model: "gemini-3-flash-a", displayModel: "Gemini 3.5 Flash (High)",
			timestampSecond: 1782229139, timestampNanos: 863115000,
			usage: resolved, nestedUsage: &resolved,
		})},
		2: {antigravityBlob(antigravityBlobInput{
			executionID: "execution-b", model: "MODEL_PLACEHOLDER_abc123",
			timestampSecond: 1782229140, timestampNanos: 1,
			usage: antigravityUsage{inputTokens: 10, outputTokens: 2, responseID: "response-b"},
		})},
		3: {
			antigravityBlob(antigravityBlobInput{executionID: "execution-c", model: "gemini-3-pro", timestampSecond: 1782229141,
				usage: antigravityUsage{inputTokens: 7, responseID: "response-c"}}),
			antigravityBlob(antigravityBlobInput{executionID: "execution-d", model: "gemini-3-pro", displayModel: "Gemini 3 Pro",
				timestampSecond: 1782229142, timestampNanos: 999999999,
				usage: antigravityUsage{inputTokens: 1000000, outputTokens: 500000, cacheReadTokens: 2000000, responseID: "response-d"}}),
		},
		4: {[]byte{}, nil, []byte{0x0A, 0x02, 0x08, 0x01}},
		5: {},
	}
	for index, rowList := range rows {
		path := filepath.Join(conversations, fmt.Sprintf("00000000-0000-0000-0000-%012d.db", index))
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
		db, err := sql.Open("sqlite", path)
		if err != nil {
			return err
		}
		if _, err := db.Exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)`); err != nil {
			db.Close()
			return err
		}
		for rowIndex, row := range rowList {
			var value any
			switch typed := row.(type) {
			case nil:
				value = nil
			case []byte:
				value = typed
			}
			if _, err := db.Exec(`INSERT INTO gen_metadata (idx, data) VALUES (?, ?)`, rowIndex+1, value); err != nil {
				db.Close()
				return err
			}
		}
		if err := db.Close(); err != nil {
			return err
		}
	}
	ignoredPath := filepath.Join(conversations, "not-a-cascade-id.db")
	if err := os.Remove(ignoredPath); err != nil && !os.IsNotExist(err) {
		return err
	}
	ignored, err := sql.Open("sqlite", ignoredPath)
	if err != nil {
		return err
	}
	if _, err := ignored.Exec(`CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)`); err != nil {
		ignored.Close()
		return err
	}
	if err := ignored.Close(); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(conversations, "README.txt"), []byte("not a database"), 0o600)
}

func varint(value int64) []byte {
	var out []byte
	remaining := value
	for remaining >= 128 {
		out = append(out, byte(remaining&127)|128)
		remaining /= 128
	}
	return append(out, byte(remaining))
}

func tag(field int64, wireType int64) []byte {
	return varint(field*8 + wireType)
}

func fieldVarint(field, value int64) []byte {
	return append(tag(field, 0), varint(value)...)
}

func fieldString(field int64, value string) []byte {
	bytes := []byte(value)
	return append(append(tag(field, 2), varint(int64(len(bytes)))...), bytes...)
}

func fieldMessage(field int64, value []byte) []byte {
	return append(append(tag(field, 2), varint(int64(len(value)))...), value...)
}

func message(fields [][]byte) []byte {
	var out []byte
	for _, field := range fields {
		out = append(out, field...)
	}
	return out
}
