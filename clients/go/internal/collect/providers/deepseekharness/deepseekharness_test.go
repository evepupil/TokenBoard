package deepseekharness

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/pricing"
	"github.com/klauspost/compress/zstd"
)

// The event envelope `{ type, seq, time, data }` with `time` in epoch
// milliseconds, and `usage` on `assistant/message`, follow DSH's session types.
var eventMs = time.Date(2026, 8, 14, 11, 42, 0, 0, time.UTC).UnixMilli()

const (
	fixtureTZ   = "Asia/Shanghai"
	fixtureAt   = "2026-08-14T12:00:00.000Z"
	fixtureDate = "2026-08-14"
)

// message builds one DSH event line. Defaults mirror the TS helper: the
// standard usage counters, the deepseek-v4-pro provenance and sequence 12.
type message struct {
	usage      map[string]any // merged over the default usage
	model      string
	occurredAt int64
	seq        *int64 // nil omits the sequence entirely
	extraData  map[string]any
}

func newMessage() message {
	seq := int64(12)
	return message{occurredAt: eventMs, seq: &seq}
}

func seqOf(value int64) *int64 { return &value }

func (m message) render(t *testing.T) string {
	t.Helper()
	usage := map[string]any{
		"inputTokens":      3272,
		"outputTokens":     802,
		"cacheReadTokens":  52_480,
		"cacheWriteTokens": 0,
		"reasoningTokens":  419,
	}
	for key, value := range m.usage {
		usage[key] = value
	}
	model := m.model
	if model == "" {
		model = "deepseek-v4-pro"
	}
	data := map[string]any{
		"turn": 1,
		"step": 0,
		"message": map[string]any{
			"id":   "msg-1",
			"role": "assistant",
			"content": []any{
				map[string]any{"type": "text", "text": "reply text that must never be uploaded"},
			},
			"source": map[string]any{"kind": "model", "provider": "deepseek", "model": model},
		},
		"usage": usage,
	}
	for key, value := range m.extraData {
		data[key] = value
	}
	envelope := map[string]any{
		"type": "assistant/message",
		"time": m.occurredAt,
		"data": data,
	}
	if m.seq != nil {
		envelope["seq"] = *m.seq
	}
	return marshalJSON(t, envelope)
}

// dshFile is one fixture file: its lines, and whether it is written
// Zstandard-compressed (one frame per line, the way DSH appends).
type dshFile struct {
	lines    []string
	compress bool
}

func dshHome(t *testing.T, files map[string]dshFile) string {
	t.Helper()
	home := t.TempDir()
	for relative, spec := range files {
		filePath := filepath.Join(append([]string{home, "sessions"}, strings.Split(relative, "/")...)...)
		if err := os.MkdirAll(filepath.Dir(filePath), 0o700); err != nil {
			t.Fatal(err)
		}
		var payload []byte
		if len(spec.lines) == 0 {
			// No lines at all is DSH's pending-empty file: zero bytes.
			payload = nil
		} else if spec.compress {
			payload = compressLines(t, spec.lines)
		} else {
			payload = []byte(strings.Join(spec.lines, "\n") + "\n")
		}
		if err := os.WriteFile(filePath, payload, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return home
}

func compressLines(t *testing.T, lines []string) []byte {
	t.Helper()
	var out []byte
	for _, line := range lines {
		encoder, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
		if err != nil {
			t.Fatal(err)
		}
		out = append(out, encoder.EncodeAll([]byte(line+"\n"), nil)...)
		encoder.Close()
	}
	return out
}

// runCollect builds a collection over a temp state directory, with the
// process environment sealed off: a developer machine's TOKENBOARD_ENDPOINT or
// TOKENBOARD_CCUSAGE_CONFIG would otherwise change which pricing layer the
// tests exercise, and an unset StateDir would reach the real ~/.tokenboard.
func runCollect(t *testing.T, home string, mutate func(*Options)) ([]contract.Snapshot, error) {
	t.Helper()
	options := Options{
		DSHHome:        home,
		Timezone:       fixtureTZ,
		CollectedAt:    fixtureAt,
		Since:          "all",
		StateDir:       t.TempDir(),
		Env:            testEnv(map[string]string{}),
		PricingFetcher: failingFetcher(t),
	}
	if mutate != nil {
		mutate(&options)
	}
	return Collect(options)
}

// testEnv is the injected environment lookup tests pass through Options.Env:
// only the listed keys are set, everything else resolves to "".
func testEnv(values map[string]string) func(string) string {
	return func(key string) string { return values[key] }
}

// failingFetcher fails the test on any catalogue request.
func failingFetcher(t *testing.T) func(*http.Request) (*http.Response, error) {
	t.Helper()
	return func(request *http.Request) (*http.Response, error) {
		t.Errorf("unexpected pricing catalogue request to %s; this path must not fetch", request.URL)
		return nil, errors.New("network access is not expected in this test")
	}
}

// stubCatalogueFetcher serves one dynamic-catalogue page carrying a single
// row. "dshauto" has no version digit, so the catalogue builder stamps it
// exact-only.
func stubCatalogueFetcher(t *testing.T) func(*http.Request) (*http.Response, error) {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"models": []any{map[string]any{
			"provider":                 "morph",
			"modelId":                  "dshauto",
			"inputCostPerMillion":      0.85,
			"outputCostPerMillion":     1.55,
			"cacheReadCostPerMillion":  nil,
			"cacheWriteCostPerMillion": nil,
			"contextWindow":            200000,
			"maxInputTokens":           200000,
			"pricing":                  map[string]any{},
		}},
		"nextCursor": nil,
	})
	if err != nil {
		t.Fatalf("marshal catalogue: %v", err)
	}
	return func(*http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(bytes.NewReader(body)),
		}, nil
	}
}

// writePricingConfig writes one explicit ccusage config file and returns its
// path for TOKENBOARD_CCUSAGE_CONFIG.
func writePricingConfig(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "pricing.json")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func closeTo(got, want float64) bool {
	return math.Abs(got-want) <= 1e-12
}

func snapshotByModel(t *testing.T, snapshots []contract.Snapshot, model string) contract.Snapshot {
	t.Helper()
	for _, snapshot := range snapshots {
		if snapshot.Model == model {
			return snapshot
		}
	}
	t.Fatalf("no snapshot for model %q in %+v", model, snapshots)
	return contract.Snapshot{}
}

func mustCollect(t *testing.T, home string, mutate func(*Options)) []contract.Snapshot {
	t.Helper()
	snapshots, err := runCollect(t, home, mutate)
	if err != nil {
		t.Fatal(err)
	}
	return snapshots
}

func marshalJSON(t *testing.T, value any) string {
	t.Helper()
	encoded, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func TestNormalizesAssistantMessageIntoDailySnapshot(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{newMessage().render(t)}},
	})

	snapshots := mustCollect(t, home, nil)

	want := []contract.Snapshot{{
		Source:        contract.SourceDeepSeekHarness,
		UsageDate:     fixtureDate,
		Timezone:      fixtureTZ,
		Model:         "deepseek-v4-pro",
		InputTokens:   3272,
		OutputTokens:  802, // reasoningTokens is already inside outputTokens.
		CacheCreation: 0,
		CacheRead:     52_480,
		TotalTokens:   56_554,
		SessionCount:  1,
		CollectedAt:   fixtureAt,
	}}
	if len(snapshots) != 1 {
		t.Fatalf("snapshots = %+v, want one row", snapshots)
	}
	// eventMs (2026-08-14) is before deepSeekV4PricingCutoffMillis (2026-08-16
	// 16:00Z), so the old deepseek-v4-pro rates apply: 0.435/M input, 0.87/M
	// output, 0.003625/M cache read.
	// 3272*0.435e-6 + 802*0.87e-6 + 52480*0.003625e-6 = 0.0023113
	if got := snapshots[0].CostUSD; !closeTo(got, 0.0023113) {
		t.Errorf("costUsd = %v, want 0.0023113", got)
	}
	snapshots[0].CostUSD = 0
	if snapshots[0] != want[0] {
		t.Errorf("snapshots = %+v, want %+v", snapshots[0], want[0])
	}
}

func TestReadsEveryFrameOfACompressedLog(t *testing.T) {
	// klauspost's reader stops after the first frame, and Node's did the same
	// until 24.22; the frame-by-frame reader must land all three regardless of
	// what a single-call decompressor would return.
	lines := []string{
		newMessage().withUsage(map[string]any{"inputTokens": 100, "outputTokens": 10, "cacheReadTokens": 0}).at(eventMs, 1).render(t),
		newMessage().withUsage(map[string]any{"inputTokens": 200, "outputTokens": 20, "cacheReadTokens": 0}).at(eventMs+1000, 2).render(t),
		newMessage().withUsage(map[string]any{"inputTokens": 300, "outputTokens": 30, "cacheReadTokens": 0}).at(eventMs+2000, 3).render(t),
	}
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl.zstd": {compress: true, lines: lines},
	})

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.InputTokens != 600 || snapshot.OutputTokens != 60 {
		t.Errorf("snapshot = %+v, want 600 input / 60 output", snapshot)
	}
}

func TestDeduplicatesOverlappingPlainAndCompressedFilesBySessionSequence(t *testing.T) {
	overlapping := newMessage().withUsage(map[string]any{"inputTokens": 20, "outputTokens": 2, "cacheReadTokens": 0}).at(eventMs, 2).render(t)
	tail := newMessage().withUsage(map[string]any{"inputTokens": 30, "outputTokens": 3, "cacheReadTokens": 0}).at(eventMs+1000, 3).render(t)
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl.zstd": {compress: true, lines: []string{
			newMessage().withUsage(map[string]any{"inputTokens": 10, "outputTokens": 1, "cacheReadTokens": 0}).at(eventMs, 1).render(t),
			overlapping,
		}},
		"project/session-a/session.jsonl": {lines: []string{overlapping, tail}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.InputTokens != 60 || snapshot.OutputTokens != 6 {
		t.Errorf("snapshot = %+v, want 60 input / 6 output", snapshot)
	}
}

// The scanner recurses into a subdirectory as soon as it meets it in the sorted
// listing, so a subdirectory whose name sorts between session.jsonl and
// session.jsonl.zstd splits the session's two encodings in scan order. Dedup
// groups by directory, so the overlap still counts once.
func TestDeduplicatesAcrossEncodingsWhenSubdirectorySplitsScanOrder(t *testing.T) {
	overlapping := newMessage().withUsage(map[string]any{"inputTokens": 20, "outputTokens": 2, "cacheReadTokens": 0}).at(eventMs, 2).render(t)
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withUsage(map[string]any{"inputTokens": 10, "outputTokens": 1, "cacheReadTokens": 0}).at(eventMs, 1).render(t),
			overlapping,
		}},
		// Sorts after session.jsonl and before session.jsonl.zstd.
		"project/session-a/session.jsonl.bak/session.jsonl": {lines: []string{
			newMessage().withUsage(map[string]any{"inputTokens": 99, "outputTokens": 9, "cacheReadTokens": 0}).at(eventMs, 9).render(t),
		}},
		"project/session-a/session.jsonl.zstd": {compress: true, lines: []string{overlapping}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	// seq 1 (10) + seq 2 (20, once) + seq 9 (99).
	if snapshot.InputTokens != 129 || snapshot.OutputTokens != 12 {
		t.Errorf("snapshot = %+v, want 129 input / 12 output", snapshot)
	}
}

func TestKeepsSessionsSeparateWhenSequencesCollide(t *testing.T) {
	// Sequences are per session, so the same number in two sessions is two
	// events. The expected total requires both properties at once: session-a's
	// two files are folded together, and the state resets before session-b.
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl.zstd": {compress: true, lines: []string{
			newMessage().withUsage(map[string]any{"inputTokens": 10, "outputTokens": 1, "cacheReadTokens": 0}).at(eventMs, 1).render(t),
			newMessage().withUsage(map[string]any{"inputTokens": 20, "outputTokens": 2, "cacheReadTokens": 0}).at(eventMs, 2).render(t),
		}},
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withUsage(map[string]any{"inputTokens": 20, "outputTokens": 2, "cacheReadTokens": 0}).at(eventMs, 2).render(t),
			newMessage().withUsage(map[string]any{"inputTokens": 30, "outputTokens": 3, "cacheReadTokens": 0}).at(eventMs, 3).render(t),
		}},
		"project/session-b/session.jsonl": {lines: []string{
			newMessage().withUsage(map[string]any{"inputTokens": 100, "outputTokens": 10, "cacheReadTokens": 0}).at(eventMs, 1).render(t),
		}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.InputTokens != 160 || snapshot.OutputTokens != 16 || snapshot.SessionCount != 2 {
		t.Errorf("snapshot = %+v, want 160/16 across 2 sessions", snapshot)
	}
}

func TestKeepsDistinctSequencesWithIdenticalUsage(t *testing.T) {
	usage := map[string]any{"inputTokens": 20, "outputTokens": 2, "cacheReadTokens": 0}
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withUsage(usage).at(eventMs, 7).render(t),
			newMessage().withUsage(usage).at(eventMs+1000, 8).render(t),
		}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.InputTokens != 40 || snapshot.OutputTokens != 4 {
		t.Errorf("snapshot = %+v, want 40 input / 4 output", snapshot)
	}
}

func TestCountsUsageEventsWithoutSequence(t *testing.T) {
	noSeq := newMessage()
	noSeq.seq = nil
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			noSeq.withUsage(map[string]any{"inputTokens": 17, "outputTokens": 3}).render(t),
		}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.InputTokens != 17 || snapshot.OutputTokens != 3 {
		t.Errorf("snapshot = %+v, want 17 input / 3 output", snapshot)
	}
}

// A quoted sequence is not a sequence: the TypeScript side tests `typeof
// value === 'number'`, so a log that writes `"seq": "12"` gets no dedup key
// there. Go's lenient number reader would have accepted the string, and the
// two collectors would then merge (or keep) different rows for the same log.
func TestIgnoresAQuotedSequence(t *testing.T) {
	if _, ok := readEventSeq("12"); ok {
		t.Fatal(`readEventSeq("12") accepted a string; the TypeScript side only accepts a number`)
	}
	if seq, ok := readEventSeq(json.Number("12")); !ok || seq != 12 {
		t.Fatalf("readEventSeq(json.Number(12)) = %d, %v; want 12, true", seq, ok)
	}

	line := newMessage().withUsage(map[string]any{"inputTokens": 17, "outputTokens": 3}).render(t)
	var envelope map[string]any
	if err := json.Unmarshal([]byte(line), &envelope); err != nil {
		t.Fatal(err)
	}
	envelope["seq"] = "12"
	encoded, err := json.Marshal(envelope)
	if err != nil {
		t.Fatal(err)
	}
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{string(encoded)}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.InputTokens != 17 {
		t.Errorf("snapshot = %+v, want the row counted without a key", snapshot)
	}
}

// Handing every frame the full decoded cap bounds the *result* but not the
// peak: the frames already decoded plus one more at full size can reach twice
// the cap. Each frame is handed what is left instead. The peak-memory property
// cannot be observed from the output alone — both strategies produce identical
// bytes — so the budget the reader computes is asserted directly, which is the
// exact function it calls.
func TestBoundsEachFrameByRemainingBudget(t *testing.T) {
	firstLine := newMessage().withUsage(map[string]any{"inputTokens": 100, "outputTokens": 10, "cacheReadTokens": 0}).at(eventMs, 1).render(t) + "\n"
	secondLine := newMessage().withUsage(map[string]any{"inputTokens": 200, "outputTokens": 20, "cacheReadTokens": 0}).at(eventMs+1000, 2).render(t)

	// The single-frame ceiling binds while the log still has more than that
	// much total budget left.
	if got := frameBudget(0); got != int(maxSingleFrameDecodedBytes) {
		t.Errorf("frameBudget(0) = %d, want the single-frame cap %d", got, int(maxSingleFrameDecodedBytes))
	}
	if got := frameBudget(int64(len(firstLine))); got != int(maxSingleFrameDecodedBytes) {
		t.Errorf("frameBudget(%d) = %d, want the single-frame cap", len(firstLine), got)
	}
	// Near the total budget, what is left under the total binds instead.
	if got := frameBudget(defaultMaxDecompressedBytes - 1000); got != 1000 {
		t.Errorf("frameBudget(total-1000) = %d, want 1000", got)
	}
	// The floor keeps the case where the total lands exactly on the cap
	// decodable instead of passing a zero budget through.
	if got := frameBudget(defaultMaxDecompressedBytes); got != 1 {
		t.Errorf("frameBudget(cap) = %d, want 1", got)
	}
	if got := frameBudget(defaultMaxDecompressedBytes + 100); got != 1 {
		t.Errorf("frameBudget(over cap) = %d, want 1", got)
	}

	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl.zstd": {compress: true, lines: []string{strings.TrimSuffix(firstLine, "\n"), secondLine}},
	})
	if got := mustCollect(t, home, nil)[0].InputTokens; got != 300 {
		t.Errorf("inputTokens = %d, want 300", got)
	}
}

func TestPreservesUTF8ModelIDSplitAcrossCompressedFrames(t *testing.T) {
	line := []byte(newMessage().withModel("模型-α").render(t) + "\n")
	splitAt := bytes.Index(line, []byte("模")) + 1
	if splitAt <= 0 || splitAt >= len(line) {
		t.Fatalf("split point %d out of range for %d bytes", splitAt, len(line))
	}
	home := t.TempDir()
	filePath := filepath.Join(home, "sessions", "project", "session-a", "session.jsonl.zstd")
	if err := os.MkdirAll(filepath.Dir(filePath), 0o700); err != nil {
		t.Fatal(err)
	}
	first := compressRaw(t, line[:splitAt])
	second := compressRaw(t, line[splitAt:])
	if err := os.WriteFile(filePath, append(first, second...), 0o600); err != nil {
		t.Fatal(err)
	}

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.Model != "模型-α" {
		t.Errorf("model = %q, want %q", snapshot.Model, "模型-α")
	}
}

// deepseek-v4.1-flash is what a real DSH log names. The embedded catalogue
// prices it at $0.31/M input, $1.23/M output and $0.01/M cache read; it
// publishes no cache_write, so the 5m cache-write tier falls back to
// input*1.25 = $0.3875/M.
func TestPricedModelReportsCatalogueCost(t *testing.T) {
	m := newMessage().withModel("deepseek-v4.1-flash").withUsage(map[string]any{
		"inputTokens": 1000, "outputTokens": 200, "cacheReadTokens": 4000, "cacheWriteTokens": 100,
	})
	// DSH logs carry no cost field; a stray one is not trusted — the catalogue
	// is the only source.
	m.extraData = map[string]any{"costUsd": 1.23, "cost": map[string]any{"total": 4.56}}
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{m.render(t)}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	// 1000*0.31e-6 + 200*1.23e-6 + 100*0.3875e-6 + 4000*0.01e-6 = 0.00063475
	if !closeTo(snapshot.CostUSD, 0.00063475) {
		t.Fatalf("costUsd = %v, want 0.00063475 (the catalogue rates for deepseek-v4.1-flash)", snapshot.CostUSD)
	}
	if snapshot.Unpriced {
		t.Fatalf("snapshot = %+v, want a priced row", snapshot)
	}
}

func TestMissingCataloguePriceMarksUnpriced(t *testing.T) {
	usage := map[string]any{"inputTokens": 1000, "outputTokens": 200, "cacheReadTokens": 4000, "cacheWriteTokens": 0}
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withModel("dsh-unpriced-model").withUsage(usage).at(eventMs, 1).render(t),
			newMessage().withModel("deepseek-v4.1-flash").withUsage(usage).at(eventMs, 2).render(t),
		}},
	})

	var lines []string
	snapshots := mustCollect(t, home, func(options *Options) {
		options.Stderr = func(line string) { lines = append(lines, line) }
	})
	// The miss must be marked, not recorded as a free row. A DSH (date, model)
	// row always prices at one rate, so the mixed-row case (a priced event and
	// a miss in the same row) is covered by sessionusage's own test; here the
	// priced row must keep exactly its own catalogue cost.
	unpriced := snapshotByModel(t, snapshots, "dsh-unpriced-model")
	if !unpriced.Unpriced || unpriced.CostUSD != 0 {
		t.Fatalf("unpriced snapshot = %+v, want unpriced with zero cost", unpriced)
	}
	priced := snapshotByModel(t, snapshots, "deepseek-v4.1-flash")
	// 1000*0.31e-6 + 200*1.23e-6 + 4000*0.01e-6 = 0.000596
	if priced.Unpriced || !closeTo(priced.CostUSD, 0.000596) {
		t.Fatalf("priced snapshot = %+v, want 0.000596 and no marker", priced)
	}
	if len(lines) != 0 {
		t.Fatalf("stderr = %q, want quiet without a configured endpoint", lines)
	}
}

// emptyCatalogueFetcher answers the dynamic-catalogue request with no models,
// so an endpoint-configured test completes without a failure narration.
func emptyCatalogueFetcher(t *testing.T) func(*http.Request) (*http.Response, error) {
	t.Helper()
	return func(*http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": {"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"models":[],"nextCursor":null}`)),
		}, nil
	}
}

// unpricedReports keeps only the provider's unpriced-report lines out of a
// captured stderr; the pricing narration shares the same sink.
func unpricedReports(lines []string) []string {
	var reports []string
	for _, line := range lines {
		if strings.HasPrefix(line, "TokenBoard model pricing unavailable") {
			reports = append(reports, line)
		}
	}
	return reports
}

// The unpriced report folds to one line per model per run, like the Claude
// Code provider's: the CLI diagnostics sink folds only the "; preserving"
// family, so a per-row pass-through line would grow with the history.
func TestUnpricedReportDedupesPerModel(t *testing.T) {
	usage := map[string]any{"inputTokens": 1000, "outputTokens": 200, "cacheReadTokens": 0, "cacheWriteTokens": 0}
	first := time.Date(2026, 8, 10, 2, 0, 0, 0, time.UTC).UnixMilli()
	second := time.Date(2026, 8, 12, 2, 0, 0, 0, time.UTC).UnixMilli()
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withModel("dsh-unpriced-model").withUsage(usage).at(first, 1).render(t),
			newMessage().withModel("dsh-unpriced-model").withUsage(usage).at(second, 2).render(t),
			newMessage().withModel("dsh-another-unpriced").withUsage(usage).at(first, 3).render(t),
			newMessage().withModel("deepseek-v4.1-flash").withUsage(usage).at(first, 4).render(t),
		}},
	})

	collect := func(endpoint string) []string {
		t.Helper()
		var lines []string
		envValues := map[string]string{}
		if endpoint != "" {
			envValues["TOKENBOARD_ENDPOINT"] = endpoint
		}
		snapshots := mustCollect(t, home, func(options *Options) {
			options.Env = testEnv(envValues)
			options.Stderr = func(line string) { lines = append(lines, line) }
			options.PricingFetcher = emptyCatalogueFetcher(t)
		})
		if len(snapshots) != 4 {
			t.Fatalf("snapshots = %+v, want 4 rows (two dates of the first model)", snapshots)
		}
		return unpricedReports(lines)
	}

	// Two unpriced dates of one model are one line (the earliest row's); a
	// second unpriced model adds its own line; the priced model adds none.
	reports := collect("https://tokenboard.example")
	if len(reports) != 2 ||
		!strings.Contains(reports[0], "dsh-another-unpriced") ||
		!strings.Contains(reports[1], "dsh-unpriced-model on 2026-08-10") {
		t.Fatalf("unpriced reports = %q, want one line per unpriced model", reports)
	}
	if strings.Contains(strings.Join(reports, "\n"), "deepseek-v4.1-flash") {
		t.Fatalf("unpriced reports mention the priced model: %q", reports)
	}
	// No endpoint, no narration.
	if silent := collect(""); len(silent) != 0 {
		t.Fatalf("unpriced reports without an endpoint = %q, want none", silent)
	}
}

func TestDisplayModeConfigStillPricesFromCatalogue(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withModel("deepseek-v4.1-flash").withUsage(map[string]any{
				"inputTokens": 1000, "outputTokens": 200, "cacheReadTokens": 4000, "cacheWriteTokens": 0,
			}).render(t),
		}},
	})
	config := writePricingConfig(t, `{"defaults": {"mode": "display"}}`)
	snapshots := mustCollect(t, home, func(options *Options) {
		options.Env = testEnv(map[string]string{"TOKENBOARD_CCUSAGE_CONFIG": config})
	})
	snapshot := snapshots[0]
	// DSH reports no cost of its own, so display mode must still bill from the
	// catalogue rather than pin the row to $0.00:
	// 1000*0.31e-6 + 200*1.23e-6 + 4000*0.01e-6 = 0.000596
	if want := 0.000596; !closeTo(snapshot.CostUSD, want) {
		t.Fatalf("costUsd = %v, want %v under defaults.mode=display", snapshot.CostUSD, want)
	}
}

func TestOverridesChangePrice(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withModel("deepseek-v4.1-flash").withUsage(map[string]any{
				"inputTokens": 1000, "outputTokens": 200, "cacheReadTokens": 4000, "cacheWriteTokens": 100,
			}).render(t),
		}},
	})
	config := writePricingConfig(t, `{
		"commands": {"dsh daily": {"pricingOverrides": {"deepseek-v4.1-flash": {
			"inputCostPerToken": 0.001,
			"outputCostPerToken": 0.002,
			"cacheReadInputTokenCost": 0.0005,
			"cacheCreationInputTokenCost": 0.0003
		}}}}
	}`)
	snapshot := mustCollect(t, home, func(options *Options) {
		options.Env = testEnv(map[string]string{"TOKENBOARD_CCUSAGE_CONFIG": config})
	})[0]
	// The override replaces the whole entry: 1000*0.001 + 200*0.002 +
	// 4000*0.0005 + 100*0.0003 = 3.43 (the catalogue rate would be 0.00063475).
	if want := 3.43; !closeTo(snapshot.CostUSD, want) {
		t.Fatalf("costUsd = %v, want %v from the commands[\"dsh daily\"] override", snapshot.CostUSD, want)
	}
}

// The stub catalogue's "dshauto" has no version digit, so the catalogue
// builder stamps it exact-only: its own name must still price at its rate,
// while a name that merely contains it must not be billed from it.
func TestExactOnlyKeyIsNotReplaced(t *testing.T) {
	usage := map[string]any{"inputTokens": 1_000_000, "outputTokens": 1, "cacheReadTokens": 0, "cacheWriteTokens": 0}
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withModel("dshauto").withUsage(usage).at(eventMs, 1).render(t),
		}},
		"project/session-b/session.jsonl": {lines: []string{
			newMessage().withModel("group/dshauto-dfmodel").withUsage(usage).at(eventMs, 1).render(t),
		}},
	})

	var lines []string
	snapshots := mustCollect(t, home, func(options *Options) {
		options.Env = testEnv(map[string]string{"TOKENBOARD_ENDPOINT": "https://tokenboard.example"})
		options.PricingFetcher = stubCatalogueFetcher(t)
		options.Stderr = func(line string) { lines = append(lines, line) }
	})
	// 1,000,000 input tokens at 0.85/M plus one output token at 1.55/M.
	priced := snapshotByModel(t, snapshots, "dshauto")
	if priced.Unpriced || !closeTo(priced.CostUSD, 0.85+1.55e-6) {
		t.Fatalf("dshauto snapshot = %+v, want 0.85000155 from the catalogue override", priced)
	}
	if other := snapshotByModel(t, snapshots, "group/dshauto-dfmodel"); !other.Unpriced || other.CostUSD != 0 {
		t.Fatalf("group/dshauto-dfmodel snapshot = %+v, want unpriced (the exact-only key must not answer a longer name)", other)
	}
	// With an endpoint configured the unpriced row is reported, and the priced
	// row is not.
	reports := unpricedReports(lines)
	if len(reports) != 1 || !strings.Contains(reports[0], "group/dshauto-dfmodel") {
		t.Fatalf("unpriced reports = %q, want exactly one line naming group/dshauto-dfmodel (stderr = %q)", reports, lines)
	}
}

func TestBoundedOrUnknownModelMarksUnpriced(t *testing.T) {
	longModel := strings.Repeat("z", 200)
	home := dshHome(t, map[string]dshFile{
		// No provenance model at all: the name lands on the "unknown" placeholder.
		"project/session-a/session.jsonl": {lines: []string{
			marshalJSON(t, map[string]any{
				"type": "assistant/message", "seq": 1, "time": eventMs,
				"data": map[string]any{"turn": 1, "step": 0, "usage": map[string]any{"inputTokens": 10, "outputTokens": 2}},
			}),
		}},
		// A name longer than the 160-unit snapshot bound is truncated before
		// the catalogue lookup, so the lookup sees the truncated spelling.
		"project/session-b/session.jsonl": {lines: []string{
			newMessage().withModel(longModel).render(t),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	unknown := snapshotByModel(t, snapshots, "unknown")
	if !unknown.Unpriced || unknown.CostUSD != 0 {
		t.Fatalf("unknown snapshot = %+v, want unpriced with zero cost", unknown)
	}
	bounded := snapshotByModel(t, snapshots, strings.Repeat("z", 160))
	if !bounded.Unpriced || bounded.CostUSD != 0 {
		t.Fatalf("truncated snapshot = %+v, want unpriced with zero cost", bounded)
	}
}

func TestCacheWriteBilledAsFiveMinuteTier(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withModel("deepseek-v4.1-flash").withUsage(map[string]any{
				"inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 100,
			}).render(t),
		}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.CacheCreation != 100 {
		t.Fatalf("cacheCreationTokens = %d, want 100", snapshot.CacheCreation)
	}
	// All 100 cache-write tokens bill at the 5m tier (input*1.25 = 0.3875/M);
	// the 1h tier (input*2.0 = 0.62/M) would give 0.000062.
	if want := 100 * 0.3875e-6; !closeTo(snapshot.CostUSD, want) {
		t.Fatalf("costUsd = %v, want %v (cacheWriteTokens booked as the 5m tier)", snapshot.CostUSD, want)
	}
}

// TestRegistryThreadsPricingWiring pins the register.go adapter: the pricing
// chain reads its configuration through the environment and materializes the
// ccusage config it prices from inside the state directory (resolved from
// HomeDir when no state directory is given). A dropped field would silently
// price from another directory or ignore the operator's explicit config.
func TestRegistryThreadsPricingWiring(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{newMessage().render(t)}},
	})

	t.Run("StateDir and Env", func(t *testing.T) {
		stateDir := t.TempDir()
		config := writePricingConfig(t, `{"defaults": {"mode": "calculate"}}`)
		if _, err := (provider{}).Collect(context.Background(), collect.Options{
			Timezone: fixtureTZ,
			Since:    "all",
			StateDir: stateDir,
			Env: testEnv(map[string]string{
				"TOKENBOARD_DSH_HOME":       home,
				"TOKENBOARD_CCUSAGE_CONFIG": config,
			}),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(filepath.Join(stateDir, pricing.DynamicConfigFileName)); err != nil {
			t.Fatalf("the merged pricing config is not in the given state dir: %v", err)
		}
	})

	t.Run("HomeDir", func(t *testing.T) {
		fakeHome := t.TempDir()
		if _, err := (provider{}).Collect(context.Background(), collect.Options{
			Timezone: fixtureTZ,
			Since:    "all",
			HomeDir:  fakeHome,
			Env:      testEnv(map[string]string{"TOKENBOARD_DSH_HOME": home}),
		}); err != nil {
			t.Fatal(err)
		}
		// With no state directory configured, Prepare falls back to
		// <home>/.tokenboard and materializes the bundled config there.
		bundled := filepath.Join(fakeHome, ".tokenboard", "ccusage.bundled.json")
		if _, err := os.Stat(bundled); err != nil {
			t.Fatalf("the bundled pricing config is not under the given home dir: %v", err)
		}
	})
}

func TestPricingPrepareFailureFailsSource(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{newMessage().render(t)}},
	})

	t.Run("Prepare", func(t *testing.T) {
		bad := filepath.Join(t.TempDir(), "broken-pricing.json")
		if err := os.WriteFile(bad, []byte(`{"defaults": {"pricingOverrides": {`), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := runCollect(t, home, func(options *Options) {
			options.Env = testEnv(map[string]string{"TOKENBOARD_CCUSAGE_CONFIG": bad})
		})
		if err == nil || !strings.Contains(err.Error(), "broken-pricing.json") {
			t.Fatalf("err = %v, want the explicit config path named, not a zero-cost fallback", err)
		}
	})

	t.Run("WithCatalogueOverrides", func(t *testing.T) {
		// ResolveScope keeps the layer (1.5 is a number); the override parser
		// refuses it because maxInputTokens must be a whole token count.
		bad := writePricingConfig(t, `{"commands": {"dsh daily": {"pricingOverrides": {
			"deepseek-v4.1-flash": {"maxInputTokens": 1.5}
		}}}}`)
		_, err := runCollect(t, home, func(options *Options) {
			options.Env = testEnv(map[string]string{"TOKENBOARD_CCUSAGE_CONFIG": bad})
		})
		if err == nil || !strings.Contains(err.Error(), "maxInputTokens") || !strings.Contains(err.Error(), "pricing.json") {
			t.Fatalf("err = %v, want the override rejection naming the explicit config", err)
		}
	})
}

// A v2+ log (the fold path): the same model priced once inside a peak window
// and once off-peak must bill each sample at its own timestamp.
func TestEventsAcrossPeakBoundaryUseOwnTimestamps(t *testing.T) {
	// Both are after deepSeekV4PricingCutoffMillis (2026-08-16 16:00Z) and on
	// a UTC weekday: 02:00Z is inside the 01:00-04:00 peak window, 12:00Z is
	// off-peak.
	peak := time.Date(2026, 8, 17, 2, 0, 0, 0, time.UTC).UnixMilli()
	offPeak := time.Date(2026, 8, 17, 12, 0, 0, 0, time.UTC).UnixMilli()
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.v4.jsonl": {lines: []string{
			sessionHeaderLine(t, 4, nil),
			usageMessageLine(t, 1, peak, 1, 0, "deepseek-v4-pro", 1000, 200, 4000, 100),
			usageMessageLine(t, 2, offPeak, 2, 0, "deepseek-v4-pro", 1000, 200, 4000, 100),
		}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	// Peak:    1000*1.32e-6 + 200*3.96e-6 + 100*1.32e-6 + 4000*0.044e-6 = 0.00242
	// Off-peak:1000*0.66e-6 + 200*1.98e-6 + 100*0.66e-6 + 4000*0.022e-6 = 0.00121
	// Total 0.00363. Pricing both at one instant would give 0.00484 or 0.00242.
	if want := 0.00363; !closeTo(snapshot.CostUSD, want) {
		t.Fatalf("costUsd = %v, want %v (peak + off-peak at each event's own timestamp)", snapshot.CostUSD, want)
	}
}

func TestKeepsCacheReadsAndWritesInTheirOwnBuckets(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().withUsage(map[string]any{
				"inputTokens": 1000, "outputTokens": 200, "cacheReadTokens": 5000, "cacheWriteTokens": 300,
			}).render(t),
		}},
	})

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.InputTokens != 1000 || snapshot.CacheRead != 5000 || snapshot.CacheCreation != 300 || snapshot.TotalTokens != 6500 {
		t.Errorf("snapshot = %+v, want 1000/5000/300/6500", snapshot)
	}
}

func TestIgnoresEventsOtherThanAssistantMessagesWithUsage(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			marshalJSON(t, map[string]any{"type": "session", "version": 0, "id": "s", "createdAt": eventMs, "cwd": "/work"}),
			marshalJSON(t, map[string]any{"type": "turn/start", "seq": 1, "time": eventMs, "data": map[string]any{"turn": 1}}),
			marshalJSON(t, map[string]any{"type": "user/message", "seq": 2, "time": eventMs, "data": map[string]any{"content": "a prompt"}}),
			marshalJSON(t, map[string]any{"type": "assistant/chunk", "seq": 3, "time": eventMs, "data": map[string]any{"chunk": map[string]any{"text": "delta"}}}),
			marshalJSON(t, map[string]any{"type": "assistant/message", "seq": 4, "time": eventMs, "data": map[string]any{"turn": 1, "step": 0, "message": map[string]any{}}}),
			newMessage().render(t),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 1 || snapshots[0].InputTokens != 3272 {
		t.Errorf("snapshots = %+v, want one with 3272 input", snapshots)
	}
}

func TestAggregatesAcrossSessionsAndDates(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project-a/session-a/session.jsonl": {lines: []string{newMessage().render(t)}},
		"project-b/session-b/session.jsonl.zstd": {compress: true, lines: []string{
			newMessage().at(time.Date(2026, 8, 15, 2, 0, 0, 0, time.UTC).UnixMilli(), 12).render(t),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	if len(snapshots) != 2 ||
		snapshots[0].UsageDate != "2026-08-14" || snapshots[1].UsageDate != "2026-08-15" {
		t.Fatalf("snapshots = %+v", snapshots)
	}
	for _, snapshot := range snapshots {
		if snapshot.SessionCount != 1 {
			t.Errorf("sessionCount = %d, want 1", snapshot.SessionCount)
		}
	}
}

func TestFallsBackToPlaceholderModelWhenProvenanceAbsent(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			marshalJSON(t, map[string]any{
				"type": "assistant/message", "seq": 1, "time": eventMs,
				"data": map[string]any{"turn": 1, "step": 0, "usage": map[string]any{"inputTokens": 10, "outputTokens": 2}},
			}),
		}},
	})

	if got := mustCollect(t, home, nil)[0].Model; got != "unknown" {
		t.Errorf("model = %q, want unknown", got)
	}
}

func TestFailsTheSourceWhenOneLogCannotBeRead(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project-a/broken/session.jsonl.zstd": {lines: []string{"not zstd at all"}},
		"project-b/session-b/session.jsonl":   {lines: []string{newMessage().render(t)}},
	})

	// A real read failure must fail the source instead of silently dropping
	// the broken log's usage.
	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "not a Zstandard session log") {
		t.Errorf("err = %v, want 'not a Zstandard session log'", err)
	}
}

func TestKeepsCompleteFramesWhenTheLastOneIsTorn(t *testing.T) {
	// DSH may be appending while a scan runs, so the trailing frame can be
	// half-written. That is expected: the torn bytes are dropped and every
	// complete frame before them still counts.
	home := t.TempDir()
	filePath := filepath.Join(home, "sessions", "project", "session-a", "session.jsonl.zstd")
	if err := os.MkdirAll(filepath.Dir(filePath), 0o700); err != nil {
		t.Fatal(err)
	}
	complete := append(
		compressRaw(t, []byte(newMessage().at(eventMs, 1).render(t)+"\n")),
		compressRaw(t, []byte(newMessage().at(eventMs+1000, 2).render(t)+"\n"))...,
	)
	torn := compressRaw(t, []byte(newMessage().at(eventMs+2000, 3).render(t)+"\n"))
	payload := append(append([]byte{}, complete...), torn[:len(torn)-4]...)
	if err := os.WriteFile(filePath, payload, 0o600); err != nil {
		t.Fatal(err)
	}

	snapshot := mustCollect(t, home, nil)[0]
	if snapshot.InputTokens != 3272*2 || snapshot.OutputTokens != 802*2 {
		t.Errorf("snapshot = %+v, want %d input / %d output", snapshot, 3272*2, 802*2)
	}
}

func TestAppliesSinceWindowAndRejectsInvalidValue(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			newMessage().at(time.Date(2026, 8, 10, 2, 0, 0, 0, time.UTC).UnixMilli(), 1).render(t),
			newMessage().at(time.Date(2026, 8, 20, 2, 0, 0, 0, time.UTC).UnixMilli(), 2).render(t),
		}},
	})

	if got := mustCollect(t, home, func(o *Options) { o.Since = "2026-08-15" }); len(got) != 1 {
		t.Errorf("dashed since = %d snapshots, want 1", len(got))
	}
	if got := mustCollect(t, home, func(o *Options) { o.Since = "20260815" }); len(got) != 1 {
		t.Errorf("compact since = %d snapshots, want 1", len(got))
	}
	if got := mustCollect(t, home, func(o *Options) { o.Since = "all" }); len(got) != 2 {
		t.Errorf("since all = %d snapshots, want 2", len(got))
	}
	_, err := runCollect(t, home, func(o *Options) { o.Since = "week" })
	if err == nil || !strings.Contains(err.Error(), "Invalid DeepSeek Harness since value") {
		t.Errorf("invalid since error = %v", err)
	}
}

func TestReportsNoSessionsInsteadOfEmptyUsage(t *testing.T) {
	_, err := runCollect(t, t.TempDir(), nil)
	if err == nil || !strings.Contains(err.Error(), "No DeepSeek Harness sessions found") {
		t.Errorf("error = %v", err)
	}
}

func TestReadsSessionRootConfiguredIndependentlyOfHome(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{newMessage().render(t)}},
	})

	snapshots, err := Collect(Options{
		SessionRoot: filepath.Join(home, "sessions"),
		Timezone:    fixtureTZ,
		CollectedAt: fixtureAt,
		Since:       "all",
		StateDir:    t.TempDir(),
		Env:         testEnv(map[string]string{}),
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(snapshots) != 1 {
		t.Errorf("snapshots = %d, want 1", len(snapshots))
	}
}

func TestToleratesAnEmptyLogAndMalformedLines(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/empty/session.jsonl": {lines: nil},
		"project/messy/session.jsonl": {lines: []string{"not-json", "[]", "", newMessage().render(t)}},
	})

	if got := mustCollect(t, home, nil); len(got) != 1 {
		t.Errorf("snapshots = %+v, want 1", got)
	}
}

// Taken from a real ~/.dsh/sessions/**/session.jsonl.zstd: one turn wrote 51
// frames, of which only two lines are assistant/message with usage. The log
// carries no cost field of any kind, and cacheWriteTokens is absent rather than
// zero when nothing was written to cache.
func TestMatchesTheShapeARealDSHSessionWrites(t *testing.T) {
	realMessage := func(seq int64, at int64, input, output, cacheRead, reasoning int) string {
		return marshalJSON(t, map[string]any{
			"type": "assistant/message", "seq": seq, "time": at,
			"data": map[string]any{
				"turn": 1, "step": 0,
				"message": map[string]any{
					"id": "msg-1", "role": "assistant",
					"content": []any{map[string]any{"type": "text", "text": "assembled reply"}},
					"source": map[string]any{
						"kind": "model", "provider": "deepseek-official", "model": "deepseek-v4-flash-vision-exp",
					},
				},
				"usage": map[string]any{
					"inputTokens": input, "outputTokens": output,
					"cacheReadTokens": cacheRead, "reasoningTokens": reasoning,
				},
			},
		})
	}
	home := dshHome(t, map[string]dshFile{
		"proj/session-real/session.jsonl.zstd": {compress: true, lines: []string{
			marshalJSON(t, map[string]any{"type": "turn/start", "seq": 1, "time": eventMs, "data": map[string]any{"turn": 1}}),
			marshalJSON(t, map[string]any{"type": "user/message", "seq": 2, "time": eventMs, "data": map[string]any{"content": []any{map[string]any{"type": "text", "text": "a real prompt"}}}}),
			// Packed chunk rows hold the model's raw output and must be ignored.
			marshalJSON(t, map[string]any{"type": "reasoning-chunks", "seq": 3, "time": eventMs, "data": map[string]any{"turn": 1, "step": 0, "texts": []string{"private reasoning"}}}),
			marshalJSON(t, map[string]any{"type": "text-chunks", "seq": 4, "time": eventMs, "data": map[string]any{"turn": 1, "step": 0, "texts": []string{"streamed reply"}}}),
			marshalJSON(t, map[string]any{"type": "assistant/chunk", "seq": 5, "time": eventMs, "data": map[string]any{"turn": 1, "step": 0, "chunk": map[string]any{"text": "delta"}}}),
			realMessage(6, eventMs, 4557, 434, 4224, 220),
			realMessage(7, eventMs+5000, 4638, 476, 5632, 256),
			marshalJSON(t, map[string]any{"type": "session/title", "seq": 8, "time": eventMs, "data": map[string]any{"title": "a session title"}}),
			marshalJSON(t, map[string]any{"type": "turn/end", "seq": 9, "time": eventMs, "data": map[string]any{"turn": 1, "reason": "completed"}}),
		}},
	})

	snapshots := mustCollect(t, home, nil)
	want := contract.Snapshot{
		Source:        contract.SourceDeepSeekHarness,
		UsageDate:     fixtureDate,
		Timezone:      fixtureTZ,
		Model:         "deepseek-v4-flash-vision-exp",
		InputTokens:   9195,
		OutputTokens:  910,
		CacheCreation: 0,
		CacheRead:     9856,
		TotalTokens:   19_961,
		SessionCount:  1,
		CollectedAt:   fixtureAt,
	}
	if len(snapshots) != 1 {
		t.Fatalf("snapshots = %+v, want one row", snapshots)
	}
	// The vision experiment is not one of the two scheduled deepseek-v4 ids,
	// so its own row prices at the static catalogue rates: 0.15/M input,
	// 0.6/M output, 0.003/M cache read.
	// 9195*0.15e-6 + 910*0.6e-6 + 9856*0.003e-6 = 0.001954818
	if got := snapshots[0].CostUSD; !closeTo(got, 0.001954818) {
		t.Errorf("costUsd = %v, want 0.001954818", got)
	}
	snapshots[0].CostUSD = 0
	if snapshots[0] != want {
		t.Errorf("snapshots = %+v, want %+v", snapshots[0], want)
	}
}

func TestKeepsSessionContentOutOfTheSnapshot(t *testing.T) {
	secrets := []string{"a real prompt", "private reasoning", "streamed reply", "assembled reply"}
	home := dshHome(t, map[string]dshFile{
		"proj/session-a/session.jsonl.zstd": {compress: true, lines: []string{
			marshalJSON(t, map[string]any{"type": "user/message", "seq": 1, "time": eventMs, "data": map[string]any{"content": []any{map[string]any{"type": "text", "text": secrets[0]}}}}),
			marshalJSON(t, map[string]any{"type": "reasoning-chunks", "seq": 2, "time": eventMs, "data": map[string]any{"texts": []string{secrets[1]}}}),
			marshalJSON(t, map[string]any{"type": "text-chunks", "seq": 3, "time": eventMs, "data": map[string]any{"texts": []string{secrets[2]}}}),
			marshalJSON(t, map[string]any{
				"type": "assistant/message", "seq": 4, "time": eventMs,
				"data": map[string]any{
					"turn": 1, "step": 0,
					"message": map[string]any{
						"id": "m", "role": "assistant",
						"content": []any{map[string]any{"type": "text", "text": secrets[3]}},
						"source": map[string]any{
							"kind": "model", "provider": "p", "model": "m",
							"replayState": map[string]any{"opaque": "provider state"},
						},
					},
					"usage": map[string]any{"inputTokens": 10, "outputTokens": 2},
				},
			}),
		}},
	})

	emitted := marshalJSON(t, mustCollect(t, home, nil))
	for _, secret := range secrets {
		if strings.Contains(emitted, secret) {
			t.Errorf("snapshot leaked %q: %s", secret, emitted)
		}
	}
	if strings.Contains(emitted, "provider state") {
		t.Errorf("snapshot leaked provider replay state: %s", emitted)
	}
}

func (m message) withUsage(usage map[string]any) message { m.usage = usage; return m }
func (m message) withModel(model string) message         { m.model = model; return m }
func (m message) at(at int64, seq int64) message {
	m.occurredAt = at
	m.seq = seqOf(seq)
	return m
}

func compressRaw(t *testing.T, payload []byte) []byte {
	t.Helper()
	encoder, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
	if err != nil {
		t.Fatal(err)
	}
	defer encoder.Close()
	return encoder.EncodeAll(payload, nil)
}
