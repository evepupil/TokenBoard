package deepseekharness

import (
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// sessionHeaderLine is the first line of every canonical DSH log: the session
// header, whose `version` names the event-format generation the file is
// written in. `isSeeded` marks a session that inherited history from a parent.
func sessionHeaderLine(t *testing.T, version int, extra map[string]any) string {
	t.Helper()
	header := map[string]any{
		"type": "session", "version": version, "id": "session-id",
		"createdAt": eventMs, "cwd": "/work",
	}
	for key, value := range extra {
		header[key] = value
	}
	return marshalJSON(t, header)
}

// usageMessageLine is one assistant/message event carrying provider usage and
// the turn/step slot the official token fold keys replacements by.
func usageMessageLine(
	t *testing.T, seq int64, at int64, turn int64, step int64,
	model string, input, output, cacheRead, cacheWrite int64,
) string {
	t.Helper()
	envelope := message{
		usage: map[string]any{
			"inputTokens": input, "outputTokens": output,
			"cacheReadTokens": cacheRead, "cacheWriteTokens": cacheWrite,
		},
		model:      model,
		occurredAt: at,
		seq:        seqOf(seq),
		extraData:  map[string]any{"turn": turn, "step": step},
	}
	return envelope.render(t)
}

func TestReadsOnlyTheHighestCanonicalGeneration(t *testing.T) {
	// A migrated session keeps every older generation as a complete copy, so
	// summing two of them would double the session. The unversioned file is a
	// lower generation than v4; the v9 migration temporary is not a log at all
	// even though it carries a higher number.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			sessionHeaderLine(t, 0, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
		}},
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
		"project/session-a/session.v9.jsonl.abc123def456.tmp": {lines: []string{
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 999, 99, 0, 0),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].InputTokens != 7 || snapshots[0].OutputTokens != 1 {
		t.Errorf("snapshots = %+v, want the v4 generation's 7 input / 1 output", snapshots)
	}
}

func TestComparesGenerationsNumerically(t *testing.T) {
	// Byte order would put v9 above v10 and read the older copy, which is a
	// supported generation and would succeed with 5. Selecting v10 instead
	// must reach the format gate and refuse it.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v9.jsonl": {lines: []string{
			sessionHeaderLine(t, 9, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 5, 1, 0, 0),
		}},
		"project/session-a/session.v10.jsonl": {lines: []string{
			sessionHeaderLine(t, 10, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 9, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "unsupported format version 10") {
		t.Errorf("err = %v, want the v10 generation refused as unsupported", err)
	}
}

func attemptLine(t *testing.T, seq, at, turn, step int64, usages []map[string]any) string {
	t.Helper()
	stream := make([]any, 0, len(usages)+1)
	for _, usage := range usages {
		stream = append(stream, map[string]any{
			"type": "chunk", "chunk": map[string]any{"type": "usage", "usage": usage},
		})
	}
	stream = append(stream, map[string]any{"type": "chunk", "chunk": map[string]any{"type": "finish"}})
	return marshalJSON(t, map[string]any{
		"type": "assistant/attempt", "seq": seq, "time": at,
		"data": map[string]any{"turn": turn, "step": step, "stream": stream},
	})
}

func retryLine(t *testing.T, seq, at, turn, step int64) string {
	t.Helper()
	return marshalJSON(t, map[string]any{
		"type": "llm/retry-started", "seq": seq, "time": at,
		"data": map[string]any{"turn": turn, "step": step},
	})
}

func endSeedLine(t *testing.T, seq, at int64, inherited bool) string {
	t.Helper()
	data := map[string]any{}
	if inherited {
		data["inherited"] = true
	}
	return marshalJSON(t, map[string]any{
		"type": "session/end-seed", "seq": seq, "time": at, "data": data,
	})
}

func TestRefusesUnsupportedSessionFormatVersion(t *testing.T) {
	// seq is renumbered by migrations (and references are remapped), so a
	// generation this client does not know cannot be folded by guessing: its
	// dedup and cut semantics may differ.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v5.jsonl": {lines: []string{
			sessionHeaderLine(t, 5, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 10, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "unsupported format version 5") {
		t.Errorf("err = %v, want the v5 generation refused", err)
	}
}

func TestRefusesFilenameHeaderVersionMismatch(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 3, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 10, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "header declares version 3") {
		t.Errorf("err = %v, want a filename/header version mismatch", err)
	}
}

func TestRefusesVersionedLogWithoutHeader(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 10, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "has no session header") {
		t.Errorf("err = %v, want the missing header refused", err)
	}
}

func TestSkipsUsageInheritedFromASeededParent(t *testing.T) {
	// A seeded fork copies the parent's history. Only events after the last
	// inherited end-seed marker belong to this session; an untagged end-seed
	// is a lifecycle event and must not move the cut.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, map[string]any{"isSeeded": true}),
			endSeedLine(t, 2, eventMs, false),
			usageMessageLine(t, 3, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			usageMessageLine(t, 4, eventMs, 1, 1, "deepseek-v4-pro", 100, 10, 0, 0),
			endSeedLine(t, 10, eventMs, true),
			usageMessageLine(t, 11, eventMs, 2, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].InputTokens != 7 || snapshots[0].OutputTokens != 1 {
		t.Errorf("snapshots = %+v, want only the post-seed 7 input / 1 output", snapshots)
	}
}

func TestSkipsASeededSessionWithoutALocatableCut(t *testing.T) {
	// Counting a seeded fork whose inherited marker has not been written yet
	// would duplicate the parent's usage. Omitting the session until the cut
	// appears under-counts instead, which the next sync repairs.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, map[string]any{"isSeeded": true}),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
		}},
	})

	if got := mustCollect(t, home, nil); len(got) != 0 {
		t.Errorf("snapshots = %+v, want none until the inherited cut exists", got)
	}
}

func TestAppliesLegacySeedLength(t *testing.T) {
	// v1 predates the end-seed marker and records the inherited event count in
	// the header's seedLength; own events start at that sequence.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, map[string]any{"seedLength": 10}),
			usageMessageLine(t, 3, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			usageMessageLine(t, 12, eventMs, 1, 1, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].InputTokens != 7 {
		t.Errorf("snapshots = %+v, want only the post-seed 7 input", snapshots)
	}
}

func TestCountsAttemptUsageFromItsStream(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			attemptLine(t, 1, eventMs, 1, 0, []map[string]any{{
				"inputTokens": 5, "outputTokens": 1, "cacheReadTokens": 4, "cacheWriteTokens": 2,
			}}),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 {
		t.Fatalf("snapshots = %+v, want one", snapshots)
	}
	snapshot := snapshots[0]
	if snapshot.InputTokens != 5 || snapshot.OutputTokens != 1 ||
		snapshot.CacheRead != 4 || snapshot.CacheCreation != 2 || snapshot.Model != "unknown" {
		t.Errorf("snapshot = %+v, want 5/1/4/2 with the unknown model", snapshot)
	}
}

func TestAttemptUsesTheLastUsageChunk(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			attemptLine(t, 1, eventMs, 1, 0, []map[string]any{
				{"inputTokens": 100, "outputTokens": 10},
				{"inputTokens": 7, "outputTokens": 1},
			}),
		}},
	})

	if got := mustCollect(t, home, nil)[0].InputTokens; got != 7 {
		t.Errorf("inputTokens = %d, want the last usage chunk's 7", got)
	}
}

func TestMessageReplacesItsAttemptInTheSameStep(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			attemptLine(t, 1, eventMs, 1, 0, []map[string]any{{"inputTokens": 100, "outputTokens": 10}}),
			usageMessageLine(t, 2, eventMs, 1, 0, "deepseek-v4-pro", 5, 1, 0, 0),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].InputTokens != 5 || snapshots[0].OutputTokens != 1 {
		t.Errorf("snapshots = %+v, want the message's 5/1 replacing the attempt", snapshots)
	}
}

func TestCountsRetriedAttemptAndMessageSeparately(t *testing.T) {
	// A retry closes the replacement slot without subtracting the attempt:
	// the provider call was billed, so the retried attempt and the message
	// that follows both count.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			attemptLine(t, 1, eventMs, 1, 0, []map[string]any{{"inputTokens": 100, "outputTokens": 10}}),
			retryLine(t, 2, eventMs, 1, 0),
			usageMessageLine(t, 3, eventMs, 1, 0, "deepseek-v4-pro", 5, 1, 0, 0),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if totalInput(snapshots) != 105 || totalOutput(snapshots) != 11 {
		t.Errorf("snapshots = %+v, want 105/11 from the retried attempt plus the message", snapshots)
	}
	// The attempt has no model of its own, so it stays on the placeholder
	// row; only the message carries the provider route.
	var unknown, attributed bool
	for _, snapshot := range snapshots {
		if snapshot.Model == "unknown" && snapshot.InputTokens == 100 {
			unknown = true
		}
		if snapshot.Model == "deepseek-v4-pro" && snapshot.InputTokens == 5 {
			attributed = true
		}
	}
	if !unknown || !attributed {
		t.Errorf("snapshots = %+v, want the attempt on unknown and the message on its model", snapshots)
	}
}

func TestReplacesOnlyTheAdjacentSlot(t *testing.T) {
	// The official fold compares against the single last slot only. A sample
	// for a non-adjacent earlier step adds instead of replacing, so the
	// message for step 0 after step 1 counts on top of both attempts.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			attemptLine(t, 1, eventMs, 1, 0, []map[string]any{{"inputTokens": 100, "outputTokens": 10}}),
			attemptLine(t, 2, eventMs, 1, 1, []map[string]any{{"inputTokens": 200, "outputTokens": 20}}),
			usageMessageLine(t, 3, eventMs, 1, 0, "deepseek-v4-pro", 5, 1, 0, 0),
		}},
	})

	if got := totalInput(mustCollect(t, home, nil)); got != 305 {
		t.Errorf("inputTokens = %d, want 100+200+5", got)
	}
}

func TestIgnoresRepeatedIdenticalSamples(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
			usageMessageLine(t, 2, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	if got := mustCollect(t, home, nil)[0].InputTokens; got != 7 {
		t.Errorf("inputTokens = %d, want an identical same-step sample counted once", got)
	}
}

func TestDoesNotCountCompactionSummaries(t *testing.T) {
	// compaction/summary is a separate internal LLM call. DSH's own token
	// meter excludes it, and the collector matches that ledger rather than
	// inventing a second one.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			marshalJSON(t, map[string]any{
				"type": "compaction/summary", "seq": 1, "time": eventMs,
				"data": map[string]any{"usage": map[string]any{"inputTokens": 1000, "outputTokens": 100}},
			}),
			usageMessageLine(t, 2, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	if got := mustCollect(t, home, nil)[0].InputTokens; got != 7 {
		t.Errorf("inputTokens = %d, want the compaction call excluded", got)
	}
}

func TestFailsInsteadOfSkippingAnOversizedCompressedLog(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl.zstd": {compress: true, lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
		}},
	})

	_, err := runCollect(t, home, func(options *Options) { options.MaxCompressedBytes = 64 })
	if err == nil || !strings.Contains(err.Error(), "compressed session log exceeds") {
		t.Errorf("err = %v, want the oversized log to fail the source", err)
	}
}

func TestFailsInsteadOfSkippingAnOverBudgetDecodedLog(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl.zstd": {compress: true, lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
		}},
	})

	_, err := runCollect(t, home, func(options *Options) { options.MaxDecompressedBytes = 8 })
	if err == nil || !strings.Contains(err.Error(), "decompressed session log exceeds") {
		t.Errorf("err = %v, want the decoded budget to fail the source", err)
	}
}

func TestSkipsLogsOlderThanTheSinceWindowWithoutFailing(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().at(time.Date(2026, 8, 10, 2, 0, 0, 0, time.UTC).UnixMilli(), 1).render(t),
		}},
	})
	stale := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	if err := os.Chtimes(filepath.Join(home, "sessions", "project", "session-a", "session.jsonl"), stale, stale); err != nil {
		t.Fatal(err)
	}

	snapshots, err := runCollect(t, home, func(options *Options) { options.Since = "2026-08-15" })
	if err != nil {
		t.Fatalf("err = %v, want an old log skipped without failing the source", err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want none inside the since window", snapshots)
	}
}

func totalInput(snapshots []contract.Snapshot) int64 {
	var total int64
	for _, snapshot := range snapshots {
		total += snapshot.InputTokens
	}
	return total
}

func totalOutput(snapshots []contract.Snapshot) int64 {
	var total int64
	for _, snapshot := range snapshots {
		total += snapshot.OutputTokens
	}
	return total
}

func TestAppliesInheritedMarkerEvenWithoutSeededHeader(t *testing.T) {
	// Contradictory input: the header does not say seeded, but the log carries
	// an inherited end-seed marker. The marker is what prevents duplicating
	// the parent, so it wins.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			endSeedLine(t, 10, eventMs, true),
			usageMessageLine(t, 11, eventMs, 2, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	if got := totalInput(mustCollect(t, home, nil)); got != 7 {
		t.Errorf("inputTokens = %d, want the marker's inherited prefix excluded", got)
	}
}

func TestRefusesUnversionedLogWithVersionedHeader(t *testing.T) {
	// The canonical unversioned name is generation 0, and real v0 logs carry
	// `"version":0` (verified across the installed tree). A versioned header
	// under the unversioned name contradicts the format catalog, so it is
	// refused instead of guessed.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 10, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "names generation 0 but its header declares version 1") {
		t.Errorf("err = %v, want the unversioned/versioned contradiction refused", err)
	}
}

func TestAcceptsFormatsTwoThroughFour(t *testing.T) {
	for _, version := range []int{2, 3, 4} {
		home := dshHome(t, map[string]dshFile{
			"project/session-a/session.v" + strconv.Itoa(version) + ".jsonl": {lines: []string{
				sessionHeaderLine(t, version, nil),
				usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
			}},
		})
		if got := totalInput(mustCollect(t, home, nil)); got != 7 {
			t.Errorf("version %d: inputTokens = %d, want 7", version, got)
		}
	}
}

func TestIgnoresStreamOnlyUsageOnLegacyLogs(t *testing.T) {
	// v0/v1 settlements lived on assistant/message data.usage; the stream
	// usage chunk is a v2+ carrier and must not be read for old generations.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			sessionHeaderLine(t, 0, nil),
			marshalJSON(t, map[string]any{
				"type": "assistant/message", "seq": 1, "time": eventMs,
				"data": map[string]any{
					"turn": 1, "step": 0,
					"stream": []any{map[string]any{
						"type": "chunk", "chunk": map[string]any{
							"type": "usage", "usage": map[string]any{"inputTokens": 100, "outputTokens": 10},
						},
					}},
				},
			}),
		}},
	})

	if got := mustCollect(t, home, nil); len(got) != 0 {
		t.Errorf("snapshots = %+v, want legacy stream-only usage ignored", got)
	}
}

func TestRefusesDisagreeingHeadersAcrossEncodings(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
		"project/session-a/session.v4.jsonl.zstd": {compress: true, lines: []string{
			sessionHeaderLine(t, 4, map[string]any{"isSeeded": true}),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "headers disagree") {
		t.Errorf("err = %v, want the two copies' headers refused", err)
	}
}

func TestCutsAtAnInheritedMarkerWithoutSequence(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, map[string]any{"isSeeded": true}),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			marshalJSON(t, map[string]any{
				"type": "session/end-seed", "time": eventMs,
				"data": map[string]any{"inherited": true},
			}),
			usageMessageLine(t, 11, eventMs, 2, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	if got := totalInput(mustCollect(t, home, nil)); got != 7 {
		t.Errorf("inputTokens = %d, want the position-based cut's 7", got)
	}
}

func TestRejectsMalformedLegacySeedLength(t *testing.T) {
	for _, seedLength := range []any{"12", -1, 1.5} {
		home := dshHome(t, map[string]dshFile{
			"project/session-child/session.v1.jsonl": {lines: []string{
				sessionHeaderLine(t, 1, map[string]any{"seedLength": seedLength}),
				usageMessageLine(t, 12, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
			}},
		})
		_, err := runCollect(t, home, nil)
		if err == nil || !strings.Contains(err.Error(), "invalid seedLength") {
			t.Errorf("seedLength %v: err = %v, want a header rejection", seedLength, err)
		}
	}
}

func TestSkipsEmptyHighestGenerationWithoutFallingBack(t *testing.T) {
	// An empty higher generation is the official "pending empty" state; DSH
	// selects it rather than falling back to the complete older copy, so the
	// collector does the same, with a diagnostic instead of silence.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			sessionHeaderLine(t, 0, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
		}},
		"project/session-a/session.v4.jsonl": {lines: nil},
	})
	var diagnostics []string
	snapshots, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { diagnostics = append(diagnostics, line) }
	})
	if err != nil {
		t.Fatalf("err = %v, want the empty generation skipped", err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want no fallback to the older generation", snapshots)
	}
	if !strings.Contains(strings.Join(diagnostics, "\n"), "empty") {
		t.Errorf("diagnostics = %q, want a visible empty-generation note", diagnostics)
	}
}

func TestSkipsVersionedLogWithNoParseableLines(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{"not-json", "also not json"}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "has no session header") {
		t.Errorf("err = %v, want a non-empty unparseable versioned log refused", err)
	}
}

func TestReportsSeededSessionWithoutACut(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, map[string]any{"isSeeded": true}),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
		}},
	})
	var diagnostics []string
	snapshots, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { diagnostics = append(diagnostics, line) }
	})
	if err != nil {
		t.Fatalf("err = %v", err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want the session skipped", snapshots)
	}
	if !strings.Contains(strings.Join(diagnostics, "\n"), "without an inherited cut") {
		t.Errorf("diagnostics = %q, want the skip to be visible", diagnostics)
	}
}

func TestAttributesAnEqualBucketMessageToItsModel(t *testing.T) {
	// The official fold treats equal buckets as a no-op, but the message still
	// names the model the attempt could not. Totals stay the same; the row
	// moves off the placeholder.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			attemptLine(t, 1, eventMs, 1, 0, []map[string]any{{"inputTokens": 5, "outputTokens": 1}}),
			usageMessageLine(t, 2, eventMs, 1, 0, "deepseek-v4-pro", 5, 1, 0, 0),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].Model != "deepseek-v4-pro" || snapshots[0].InputTokens != 5 {
		t.Errorf("snapshots = %+v, want one attributed 5-token row", snapshots)
	}
}

func TestAttributesLateUTCEventsToTheLocalDate(t *testing.T) {
	late := time.Date(2026, 8, 14, 20, 0, 0, 0, time.UTC)
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, late.UnixMilli(), 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].UsageDate != "2026-08-15" {
		t.Errorf("snapshots = %+v, want the Asia/Shanghai date 2026-08-15", snapshots)
	}
}

func TestMtimePrefilterBoundary(t *testing.T) {
	location, err := contract.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	mtime := func(at time.Time) *generationGroup {
		return &generationGroup{files: []sessionLogFile{{mtimeMs: float64(at.UnixMilli())}}}
	}
	justOld := time.Date(2026, 8, 13, 23, 59, 59, 0, location)
	atCutoff := time.Date(2026, 8, 14, 0, 0, 0, 0, location)
	if !groupIsOlderThanSince(mtime(justOld), "2026-08-15", location) {
		t.Errorf("a file 24h+ before the window must be prefiltered")
	}
	if groupIsOlderThanSince(mtime(atCutoff), "2026-08-15", location) {
		t.Errorf("a file inside the 24h safety margin must still be read")
	}
}

func TestFoldsDualEncodingEventsInSequenceOrder(t *testing.T) {
	// The plain and compressed copies are both complete prefixes of one log,
	// and the merge keeps first-wins per seq. The fold is order-sensitive, so
	// the merged stream must be replayed in seq order: attempt seq 1, retry
	// seq 2, message seq 3. Reading the plain copy first and appending the
	// compressed tail as-is would replay 3,1,2 and replace the message with
	// the attempt.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 3, eventMs, 1, 0, "deepseek-v4-pro", 5, 1, 0, 0),
		}},
		"project/session-a/session.v4.jsonl.zstd": {compress: true, lines: []string{
			sessionHeaderLine(t, 4, nil),
			attemptLine(t, 1, eventMs, 1, 0, []map[string]any{{"inputTokens": 100, "outputTokens": 10}}),
			retryLine(t, 2, eventMs, 1, 0),
			usageMessageLine(t, 3, eventMs, 1, 0, "deepseek-v4-pro", 5, 1, 0, 0),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if totalInput(snapshots) != 105 || totalOutput(snapshots) != 11 {
		t.Errorf("snapshots = %+v, want the seq-ordered 105/11", snapshots)
	}
}

func TestPrefersTheHighestSequencedInheritedMarker(t *testing.T) {
	// A seq-less inherited marker cannot be placed by the sort, so it lands
	// after every sequenced event. Marker selection must still use the last
	// marker in log order (the highest seq), not the last slice element.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, map[string]any{"isSeeded": true}),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			marshalJSON(t, map[string]any{
				"type": "session/end-seed", "time": eventMs,
				"data": map[string]any{"inherited": true},
			}),
			usageMessageLine(t, 5, eventMs, 1, 1, "deepseek-v4-pro", 100, 10, 0, 0),
			endSeedLine(t, 10, eventMs, true),
			usageMessageLine(t, 11, eventMs, 2, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	if got := totalInput(mustCollect(t, home, nil)); got != 7 {
		t.Errorf("inputTokens = %d, want only the post-cut 7", got)
	}
}

func TestSkipsASeededSessionWhoseMarkersDisagreeOnOrder(t *testing.T) {
	// The sequenced marker says the inherited prefix ends at seq 5; a
	// seq-less marker appended after it in the stream says it continues
	// past that point. The two orderings name different cutoffs, so there
	// is no safe choice: counting from the earlier one would upload the
	// parent's usage twice. The session is left out until the cut is
	// unambiguous.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, map[string]any{"isSeeded": true}),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			endSeedLine(t, 5, eventMs, true),
			marshalJSON(t, map[string]any{
				"type": "session/end-seed", "time": eventMs,
				"data": map[string]any{"inherited": true},
			}),
			usageMessageLine(t, 6, eventMs, 1, 1, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	var stderr strings.Builder
	snapshots, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { stderr.WriteString(line + "\n") }
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want the ambiguous session left out", snapshots)
	}
	if !strings.Contains(stderr.String(), "without an inherited cut") {
		t.Errorf("stderr = %q, want the ambiguous cut reported", stderr.String())
	}
}

func TestTreatsACanonicalNamedDirectoryAsATruncation(t *testing.T) {
	// A directory can carry a log's name. It is never read as a log, so a
	// skip of it must not be excused by a higher generation elsewhere in
	// the parent directory.
	parent := t.TempDir()
	nested := filepath.Join(parent, "session.v4.jsonl")
	if err := os.Mkdir(nested, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "payload"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}

	groups := map[string]*generationGroup{parent: {generation: 10}}
	skip := scanSkip{path: nested, reason: "unreadable"}
	if !scanSkipTruncates(skip, groups) {
		t.Error("scanSkipTruncates = false, want a canonical-named directory counted as truncation")
	}
}

func TestSkipsAmbiguousMarkersEvenWithoutASeededHeader(t *testing.T) {
	// The inherited marker is authoritative even when the header lost
	// isSeeded. With two markers whose seq and stream order disagree there
	// is no safe cutoff, so this shape must fail closed too instead of
	// counting the inherited prefix.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			endSeedLine(t, 5, eventMs, true),
			marshalJSON(t, map[string]any{
				"type": "session/end-seed", "time": eventMs,
				"data": map[string]any{"inherited": true},
			}),
			usageMessageLine(t, 6, eventMs, 1, 1, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	var stderr strings.Builder
	snapshots, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { stderr.WriteString(line + "\n") }
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want the ambiguous session left out", snapshots)
	}
	if !strings.Contains(stderr.String(), "without an inherited cut") {
		t.Errorf("stderr = %q, want the ambiguous cut reported", stderr.String())
	}
}

func TestCutsLegacySeedLengthAtTheSequenceBoundary(t *testing.T) {
	// seedLength counts inherited events in sequence order: the event at
	// seq seedLength-1 is the parent's last, and the one at seedLength is
	// the child's first.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, map[string]any{"seedLength": 10}),
			usageMessageLine(t, 9, eventMs, 1, 0, "deepseek-v4-pro", 90, 9, 0, 0),
			usageMessageLine(t, 10, eventMs, 1, 1, "deepseek-v4-pro", 7, 1, 0, 0),
			usageMessageLine(t, 11, eventMs, 2, 0, "deepseek-v4-pro", 1, 1, 0, 0),
		}},
	})

	if got := totalInput(mustCollect(t, home, nil)); got != 8 {
		t.Errorf("inputTokens = %d, want the child's 7+1", got)
	}
}

func TestSkipsALegacySeededSessionWithoutSequences(t *testing.T) {
	// seedLength is a sequence count. Without any seq in the log there is
	// no way to place the inherited prefix, and stream position cannot
	// stand in for it: it counts the header and non-usage records too.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, map[string]any{"seedLength": 3}),
			message{usage: map[string]any{"inputTokens": 100, "outputTokens": 10}, occurredAt: eventMs}.render(t),
			message{usage: map[string]any{"inputTokens": 7, "outputTokens": 1}, occurredAt: eventMs}.render(t),
		}},
	})

	var stderr strings.Builder
	snapshots, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { stderr.WriteString(line + "\n") }
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want the uncuttable session left out", snapshots)
	}
	if !strings.Contains(stderr.String(), "without an inherited cut") {
		t.Errorf("stderr = %q, want the uncuttable session reported", stderr.String())
	}
}

func TestDropsSequenceLessRecordsWhenTheCutIsASeedLength(t *testing.T) {
	// A record with no seq cannot be placed against a sequence count.
	// Stream position includes the header and non-usage records, so it
	// would keep records that belong to the inherited prefix.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, map[string]any{"seedLength": 2}),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			usageMessageLine(t, 3, eventMs, 1, 1, "deepseek-v4-pro", 7, 1, 0, 0),
			message{usage: map[string]any{"inputTokens": 5, "outputTokens": 1}, occurredAt: eventMs}.render(t),
		}},
	})

	if got := totalInput(mustCollect(t, home, nil)); got != 7 {
		t.Errorf("inputTokens = %d, want only the sequenced 7", got)
	}
}

// messageWithStreamLine builds a v2+ assistant/message whose usage can appear
// in data.usage, on the stream, or both.
func messageWithStreamLine(t *testing.T, seq int64, dataUsage map[string]any, streamUsages []map[string]any) string {
	t.Helper()
	data := map[string]any{
		"turn": 1, "step": 0,
		"message": map[string]any{"id": "msg-1", "role": "assistant"},
	}
	if dataUsage != nil {
		data["usage"] = dataUsage
	}
	if streamUsages != nil {
		stream := make([]any, 0, len(streamUsages)+1)
		for _, usage := range streamUsages {
			stream = append(stream, map[string]any{
				"type": "chunk", "chunk": map[string]any{"type": "usage", "usage": usage},
			})
		}
		stream = append(stream, map[string]any{
			"type": "chunk", "chunk": map[string]any{"type": "finish"},
		})
		data["stream"] = stream
	}
	return marshalJSON(t, map[string]any{
		"type": "assistant/message", "seq": seq, "time": eventMs, "data": data,
	})
}

func TestMessageFallsBackToItsLastStreamUsage(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			messageWithStreamLine(t, 1, nil, []map[string]any{
				{"inputTokens": 100, "outputTokens": 10},
				{"inputTokens": 7, "outputTokens": 1},
			}),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].InputTokens != 7 || snapshots[0].OutputTokens != 1 {
		t.Errorf("snapshots = %+v, want the stream's last sample 7/1", snapshots)
	}
}

func TestMessagePrefersDataUsageOverItsStream(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			messageWithStreamLine(t, 1,
				map[string]any{"inputTokens": 7, "outputTokens": 1},
				[]map[string]any{{"inputTokens": 100, "outputTokens": 10}},
			),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].InputTokens != 7 || snapshots[0].OutputTokens != 1 {
		t.Errorf("snapshots = %+v, want the settlement report 7/1", snapshots)
	}
}

func TestLegacySeedLengthProbeIgnoresLifecycleSequences(t *testing.T) {
	// A lifecycle record may carry a seq while every usage record lacks
	// one. That must not count as a locatable cutoff: keeps() would drop
	// all usage silently instead of reporting the uncuttable session.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, map[string]any{"seedLength": 3}),
			message{usage: map[string]any{"inputTokens": 100, "outputTokens": 10}, occurredAt: eventMs}.render(t),
			message{usage: map[string]any{"inputTokens": 7, "outputTokens": 1}, occurredAt: eventMs}.render(t),
			retryLine(t, 4, eventMs, 1, 0),
		}},
	})

	var stderr strings.Builder
	snapshots, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { stderr.WriteString(line + "\n") }
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want the uncuttable session left out", snapshots)
	}
	if !strings.Contains(stderr.String(), "without an inherited cut") {
		t.Errorf("stderr = %q, want the uncuttable session reported", stderr.String())
	}
}

func TestIgnoresAttemptStreamUsageOnLegacyLogs(t *testing.T) {
	// v0/v1 predate the per-step usage fold: an attempt's stream usage was
	// not part of the reported totals and must not be counted now.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, nil),
			attemptLine(t, 1, eventMs, 1, 0, []map[string]any{{"inputTokens": 100, "outputTokens": 10}}),
		}},
	})

	snapshots, err := runCollect(t, home, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want legacy attempts ignored", snapshots)
	}
}

func TestFailsOnAVersionedLogWithOnlyWhitespace(t *testing.T) {
	// Bytes but no records is not DSH's pending-empty state (that file has
	// zero bytes); treating it as empty would drop a session without a word.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{"   ", "\t"}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "has no session header") {
		t.Errorf("err = %v, want a whitespace-only versioned log refused", err)
	}
}

func TestFailsOnAStaticLogWhoseOnlyLineIsOversized(t *testing.T) {
	// The line reader drops lines above 64 MiB and reports them through a
	// separate callback, so such a file yields no parsed line. It is static,
	// though: judging it by "saw no line" alone would skip a real session as
	// DSH's pending-empty state instead of failing closed.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{strings.Repeat("x", 64<<20+1)}},
	})

	var stderr strings.Builder
	_, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { stderr.WriteString(line + "\n") }
	})
	if err == nil || !strings.Contains(err.Error(), "has no session header") {
		t.Errorf("err = %v, want an oversized-only static log refused", err)
	}
	if !strings.Contains(stderr.String(), "oversized line") {
		t.Errorf("stderr = %q, want the oversized line reported", stderr.String())
	}
}

func TestRejectsNegativeZeroSeedLength(t *testing.T) {
	// DSH's codec refuses JSON -0; accepting it would read the malformed
	// header as "no inherited prefix" and count the parent's usage again.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, map[string]any{"seedLength": math.Copysign(0, -1)}),
			usageMessageLine(t, 12, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "invalid seedLength") {
		t.Errorf("err = %v, want the -0 seedLength rejected", err)
	}
}

func TestDoesNotMergeANegativeZeroSequenceWithZero(t *testing.T) {
	// seq -0 is not a usable key: accepting it as 0 would dedupe a distinct
	// event away and silently drop its usage.
	negativeZero := math.Copysign(0, -1)
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 0, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			marshalJSON(t, map[string]any{
				"type": "assistant/message", "seq": negativeZero, "time": eventMs,
				"data": map[string]any{
					"turn": 2, "step": 0,
					"message": map[string]any{"id": "msg-2", "role": "assistant"},
					"usage":   map[string]any{"inputTokens": 7, "outputTokens": 1},
				},
			}),
		}},
	})

	if got := totalInput(mustCollect(t, home, nil)); got != 107 {
		t.Errorf("inputTokens = %d, want both events counted (107)", got)
	}
}

func TestPrefiltersAnOldMtimeSessionInsideTheWindow(t *testing.T) {
	// DSH write time is at or after every event time, so a log last written
	// well before the window cannot hold an in-window event. The event is
	// 2026-08-14T20:00Z, i.e. 2026-08-15 in Asia/Shanghai; without the
	// prefilter it would be counted.
	inWindowAt := time.Date(2026, 8, 14, 20, 0, 0, 0, time.UTC).UnixMilli()
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			sessionHeaderLine(t, 0, nil),
			usageMessageLine(t, 1, inWindowAt, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})
	filePath := filepath.Join(home, "sessions", "project", "session-a", "session.jsonl")
	old := time.Date(2026, 8, 10, 12, 0, 0, 0, time.UTC)
	if err := os.Chtimes(filePath, old, old); err != nil {
		t.Fatal(err)
	}

	snapshots := mustCollect(t, home, func(options *Options) {
		options.Since = "2026-08-15"
	})
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want the old-mtime session prefiltered", snapshots)
	}
}

func TestRejectsAStringHeaderVersion(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			marshalJSON(t, map[string]any{"type": "session", "version": "4", "id": "session-id"}),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "invalid version") {
		t.Errorf("err = %v, want the quoted version rejected", err)
	}
}

func TestRejectsAStringTurnSoItNeverMergesWithANumericSlot(t *testing.T) {
	// A quoted turn is not a slot. If it were accepted, the second sample
	// would replace the first and 100 tokens would vanish.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 100, 10, 0, 0),
			message{
				usage:      map[string]any{"inputTokens": 7, "outputTokens": 1},
				occurredAt: eventMs, seq: seqOf(2),
				extraData: map[string]any{"turn": "1", "step": 0},
			}.render(t),
		}},
	})

	if got := totalInput(mustCollect(t, home, nil)); got != 107 {
		t.Errorf("inputTokens = %d, want both samples counted (107)", got)
	}
}

func TestSkipsAFileThatVanishesBeforeItIsRead(t *testing.T) {
	var stderr strings.Builder
	header, events, _, err := readSessionLog(
		filepath.Join(t.TempDir(), "session.v4.jsonl"),
		0, 4, 512<<20, 4<<30,
		func(line string) { stderr.WriteString(line + "\n") },
	)
	if err != nil {
		t.Fatalf("err = %v, want a vanished file skipped", err)
	}
	if header != nil || len(events) != 0 {
		t.Errorf("header = %v, events = %d, want nothing read", header, len(events))
	}
	if !strings.Contains(stderr.String(), "vanished") {
		t.Errorf("stderr = %q, want the vanish noted", stderr.String())
	}
}

func TestFailsOnAPartialFirstFrame(t *testing.T) {
	// A zero-byte file is DSH's pending-empty state, but a file with bytes
	// and no complete frame is a read failure: the stat-then-read race must
	// not turn it into a silent empty skip.
	home := t.TempDir()
	dir := filepath.Join(home, "sessions", "project", "session-a")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	payload := compressLines(t, []string{sessionHeaderLine(t, 4, nil)})
	if len(payload) < 2 {
		t.Fatalf("compressed payload too small: %d bytes", len(payload))
	}
	if err := os.WriteFile(filepath.Join(dir, "session.v4.jsonl.zstd"), payload[:len(payload)/2], 0o600); err != nil {
		t.Fatal(err)
	}

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "has no session header") {
		t.Errorf("err = %v, want a bytes-but-unreadable log refused", err)
	}
}

func TestLegacySeedLengthProbeIgnoresNonSettledUsage(t *testing.T) {
	// v0/v1 only count assistant/message data.usage. An attempt carrying its
	// stream usage must not prove the seedLength cut is locatable: if the
	// counted messages have no seq, the cut would drop them all silently.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, map[string]any{"seedLength": 3}),
			message{usage: map[string]any{"inputTokens": 100, "outputTokens": 10}, occurredAt: eventMs}.render(t),
			attemptLine(t, 4, eventMs, 1, 0, []map[string]any{{"inputTokens": 5, "outputTokens": 1}}),
		}},
	})

	var stderr strings.Builder
	snapshots, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { stderr.WriteString(line + "\n") }
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want the uncuttable session left out", snapshots)
	}
	if !strings.Contains(stderr.String(), "without an inherited cut") {
		t.Errorf("stderr = %q, want the uncuttable session reported", stderr.String())
	}
}

func TestLegacySeedLengthProbeRequiresATimestamp(t *testing.T) {
	// The v0/v1 fold skips messages without a usable timestamp. A sequenced
	// message without one must not prove the seedLength cut is locatable:
	// otherwise the counted (seq-less, timestamped) messages are dropped by
	// the cut without the uncuttable diagnostic.
	home := dshHome(t, map[string]dshFile{
		"project/session-child/session.v1.jsonl": {lines: []string{
			sessionHeaderLine(t, 1, map[string]any{"seedLength": 3}),
			message{usage: map[string]any{"inputTokens": 100, "outputTokens": 10}, occurredAt: eventMs}.render(t),
			marshalJSON(t, map[string]any{
				"type": "assistant/message", "seq": 4,
				"data": map[string]any{
					"turn": 1, "step": 0,
					"message": map[string]any{"id": "msg-2", "role": "assistant"},
					"usage":   map[string]any{"inputTokens": 5, "outputTokens": 1},
				},
			}),
		}},
	})

	var stderr strings.Builder
	snapshots, err := runCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { stderr.WriteString(line + "\n") }
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 0 {
		t.Errorf("snapshots = %+v, want the uncuttable session left out", snapshots)
	}
	if !strings.Contains(stderr.String(), "without an inherited cut") {
		t.Errorf("stderr = %q, want the uncuttable session reported", stderr.String())
	}
}
