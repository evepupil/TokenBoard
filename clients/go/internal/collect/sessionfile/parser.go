package sessionfile

import (
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"fmt"
	"io"
	"math"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/adapters/claude"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/claudedisplay"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/jsonl"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/jsdate"
)

// ParseInput describes one session file parse.
type ParseInput struct {
	Source      contract.Source
	Timezone    string
	CollectedAt string
	// SessionID is the file path relative to the session root, used only for
	// the merged snapshot's sessionCount set (mergeMetric).
	SessionID string
	// PathSessionID is the session id the full chain derives from the file
	// path via adapters/claude.PathSessionParts. It is the fallback half of
	// the row identity when the line carries no sessionId, and is deliberately
	// separate from SessionID: the two values are different strings and only
	// PathSessionID matches the full chain's dedupe identity.
	PathSessionID string
}

// ParseResult is what a hook sync records from one file.
type ParseResult struct {
	Snapshots                  []contract.Snapshot
	IgnoredUploadSafeRows      int
	SkippedOversizedRows       int
	LargestSkippedOversizedRow int64
	MalformedRows              int
	MissingCost                bool
	UnparsedTokenLikeRows      int
}

type metricRow struct {
	usageDate string
	// model is the final snapshot key for Parse/ParseLines, or the raw model
	// while a routing row waits for its naming pass.
	model               string
	rawModel            string
	fast                bool
	messageID           string
	requestID           string
	sessionID           string
	pathSessionID       string
	timestampMs         int64
	inputTokens         float64
	outputTokens        float64
	cacheCreationTokens float64
	cacheReadTokens     float64
	totalTokens         float64
	costUSD             float64
	hasCost             bool
}

// RoutingRow is one parsed Claude row between the incremental scan and the
// routing-aware naming pass. It carries the raw model and the identity fields
// needed to match the full chain; no display name is computed here and rows are
// not aggregated until ResolveRoutingRows runs.
type RoutingRow struct {
	UsageDate           string
	RawModel            string
	Fast                bool
	MessageID           string
	RequestID           string
	SessionID           string
	PathSessionID       string
	TimestampMs         int64
	InputTokens         float64
	OutputTokens        float64
	CacheCreationTokens float64
	CacheReadTokens     float64
	TotalTokens         float64
	CostUSD             float64
	HasCost             bool
}

// RoutingParseResult is what ParseRoutingLines reports for one changed file:
// the raw rows plus the same row counters Parse reports. Snapshot validation
// and aggregation wait for ResolveRoutingRows.
type RoutingParseResult struct {
	Rows                       []RoutingRow
	IgnoredUploadSafeRows      int
	SkippedOversizedRows       int
	LargestSkippedOversizedRow int64
	MalformedRows              int
	MissingCost                bool
	UnparsedTokenLikeRows      int
}

type aggregateRow struct {
	metricRow
	sessions map[string]bool
}

type parseState struct {
	rows                  map[string]*aggregateRow
	ignoredUploadSafeRows int
	skippedOversizedRows  int
	largestSkippedBytes   int64
	malformedRows         int
	missingCost           bool
	unparsedTokenLikeRows int
}

// Parse consumes the lines of one session file. The timezone must already be
// valid; an unloadable zone fails with the TS message so a caller sees the
// same diagnostic either side of the migration.
func Parse(input ParseInput, lines []Line) (ParseResult, error) {
	location, err := contract.LoadLocation(input.Timezone)
	if err != nil {
		return ParseResult{}, &timezoneError{timezone: input.Timezone}
	}
	state := &parseState{rows: map[string]*aggregateRow{}}
	for _, line := range lines {
		if line.Skipped {
			state.skippedOversizedRows++
			if line.ByteLength > state.largestSkippedBytes {
				state.largestSkippedBytes = line.ByteLength
			}
			continue
		}
		if err := consumeLine(state, input, location, line.Text); err != nil {
			return ParseResult{}, err
		}
	}
	return finish(state, input)
}

// ParseLines consumes the lines of one session file as they are read, the way
// the TS `parseSessionJsonlLines` consumes its async iterable: the caller
// streams from disk and nothing holds the whole file in memory. `Parse`
// remains for callers that already hold the lines (tests, golden fixtures).
func ParseLines(input ParseInput, lines func(yield func(Line) error) error) (ParseResult, error) {
	location, err := contract.LoadLocation(input.Timezone)
	if err != nil {
		return ParseResult{}, &timezoneError{timezone: input.Timezone}
	}
	state := &parseState{rows: map[string]*aggregateRow{}}
	err = lines(func(line Line) error {
		if line.Skipped {
			state.skippedOversizedRows++
			if line.ByteLength > state.largestSkippedBytes {
				state.largestSkippedBytes = line.ByteLength
			}
			return nil
		}
		return consumeLine(state, input, location, line.Text)
	})
	if err != nil {
		return ParseResult{}, err
	}
	return finish(state, input)
}

// ParseRoutingLines consumes the lines of one changed file into raw routing
// rows. It applies the same row filters and counters as ParseLines but neither
// names the model nor aggregates into snapshots: the caller holds the rows
// until the provider's recompute produces the round's class map.
func ParseRoutingLines(input ParseInput, lines func(yield func(Line) error) error) (RoutingParseResult, error) {
	location, err := contract.LoadLocation(input.Timezone)
	if err != nil {
		return RoutingParseResult{}, &timezoneError{timezone: input.Timezone}
	}
	state := &parseState{rows: map[string]*aggregateRow{}}
	rows := make([]RoutingRow, 0)
	err = lines(func(line Line) error {
		if line.Skipped {
			state.skippedOversizedRows++
			if line.ByteLength > state.largestSkippedBytes {
				state.largestSkippedBytes = line.ByteLength
			}
			return nil
		}
		return consumeLineInto(state, input, location, line.Text, &rows)
	})
	if err != nil {
		return RoutingParseResult{}, err
	}
	return routingParseResultOf(state, rows), nil
}

// ParseRouting is the slice variant of ParseRoutingLines for callers that
// already hold the lines.
func ParseRouting(input ParseInput, lines []Line) (RoutingParseResult, error) {
	location, err := contract.LoadLocation(input.Timezone)
	if err != nil {
		return RoutingParseResult{}, &timezoneError{timezone: input.Timezone}
	}
	state := &parseState{rows: map[string]*aggregateRow{}}
	rows := make([]RoutingRow, 0)
	for _, line := range lines {
		if line.Skipped {
			state.skippedOversizedRows++
			if line.ByteLength > state.largestSkippedBytes {
				state.largestSkippedBytes = line.ByteLength
			}
			continue
		}
		if err := consumeLineInto(state, input, location, line.Text, &rows); err != nil {
			return RoutingParseResult{}, err
		}
	}
	return routingParseResultOf(state, rows), nil
}

func routingParseResultOf(state *parseState, rows []RoutingRow) RoutingParseResult {
	result := RoutingParseResult{
		Rows:                  rows,
		IgnoredUploadSafeRows: state.ignoredUploadSafeRows,
		MalformedRows:         state.malformedRows,
		MissingCost:           state.missingCost,
		UnparsedTokenLikeRows: state.unparsedTokenLikeRows,
	}
	if state.skippedOversizedRows > 0 {
		result.SkippedOversizedRows = state.skippedOversizedRows
		result.LargestSkippedOversizedRow = state.largestSkippedBytes
	}
	return result
}

// ResolveRoutingRows names each raw row with name and folds the result through
// the same mergeMetric and finish path ParseLines uses. The naming callback is
// the routing class map lookup; rows it maps to the same final model aggregate
// exactly as they would have in the single-pass parser.
func ResolveRoutingRows(input ParseInput, parsed RoutingParseResult, name func(RoutingRow) string) (ParseResult, error) {
	state := &parseState{
		rows:                  map[string]*aggregateRow{},
		ignoredUploadSafeRows: parsed.IgnoredUploadSafeRows,
		skippedOversizedRows:  parsed.SkippedOversizedRows,
		largestSkippedBytes:   parsed.LargestSkippedOversizedRow,
		malformedRows:         parsed.MalformedRows,
		missingCost:           parsed.MissingCost,
		unparsedTokenLikeRows: parsed.UnparsedTokenLikeRows,
	}
	for _, row := range parsed.Rows {
		model := row.RawModel
		if name != nil {
			model = name(row)
		}
		mergeMetric(state.rows, metricRow{
			usageDate:           row.UsageDate,
			model:               model,
			rawModel:            row.RawModel,
			fast:                row.Fast,
			messageID:           row.MessageID,
			requestID:           row.RequestID,
			sessionID:           row.SessionID,
			pathSessionID:       row.PathSessionID,
			timestampMs:         row.TimestampMs,
			inputTokens:         row.InputTokens,
			outputTokens:        row.OutputTokens,
			cacheCreationTokens: row.CacheCreationTokens,
			cacheReadTokens:     row.CacheReadTokens,
			totalTokens:         row.TotalTokens,
			costUSD:             row.CostUSD,
			hasCost:             row.HasCost,
		}, input.SessionID)
	}
	return finish(state, input)
}

type timezoneError struct{ timezone string }

func (e *timezoneError) Error() string {
	return "Invalid timezone for session JSONL formatDate: " + e.timezone
}

func consumeLine(state *parseState, input ParseInput, location *time.Location, line string) error {
	return consumeLineInto(state, input, location, line, nil)
}

func consumeLineInto(state *parseState, input ParseInput, location *time.Location, line string, routingRows *[]RoutingRow) error {
	record, malformed := readLineRecord(line)
	if malformed {
		state.malformedRows++
		return nil
	}
	if record == nil {
		return nil
	}
	if input.Source == contract.SourceClaudeCode && isClaudeEmptyMessageID(record) {
		// The full chain drops a row whose message.id is present but empty
		// (entry.go emptyButPresent). Counting it as upload-safe ignored keeps
		// a pending file with only such rows from failing as snapshotless.
		state.ignoredUploadSafeRows++
		return nil
	}

	var metric *metricRow
	if input.Source == contract.SourceCodex {
		metric = readCodexMetric(record, location)
	} else {
		metric = readClaudeMetric(record, location, input.PathSessionID)
	}
	if metric == nil {
		if isKnownCodexTokenMetadata(input.Source, record) {
			return nil
		}
		if isKnownClaudeSyntheticZeroUsage(input.Source, record) {
			state.ignoredUploadSafeRows++
			return nil
		}
		if hasUnparsedTokenMetricField(input.Source, record) {
			state.unparsedTokenLikeRows++
		}
		return nil
	}

	if !metric.hasCost {
		state.missingCost = true
	}
	if routingRows != nil {
		*routingRows = append(*routingRows, routingRowOf(*metric))
		return nil
	}
	if input.Source == contract.SourceClaudeCode {
		// The hook chain must key its snapshots under the same display name the
		// full chain reports (adapters/claude displayModel): the "-fast" suffix
		// from usage.speed plus alias resolution. Both chains share one function
		// so the reconciliation assertion and MergeSnapshots see identical keys.
		if name, ok := claudedisplay.DisplayName(metric.model, metric.fast); ok {
			metric.model = name
		}
	}
	mergeMetric(state.rows, *metric, input.SessionID)
	return nil
}

func routingRowOf(metric metricRow) RoutingRow {
	rawModel := metric.rawModel
	if rawModel == "" {
		rawModel = metric.model
	}
	return RoutingRow{
		UsageDate:           metric.usageDate,
		RawModel:            rawModel,
		Fast:                metric.fast,
		MessageID:           metric.messageID,
		RequestID:           metric.requestID,
		SessionID:           metric.sessionID,
		PathSessionID:       metric.pathSessionID,
		TimestampMs:         metric.timestampMs,
		InputTokens:         metric.inputTokens,
		OutputTokens:        metric.outputTokens,
		CacheCreationTokens: metric.cacheCreationTokens,
		CacheReadTokens:     metric.cacheReadTokens,
		TotalTokens:         metric.totalTokens,
		CostUSD:             metric.costUSD,
		HasCost:             metric.hasCost,
	}
}

func finish(state *parseState, input ParseInput) (ParseResult, error) {
	result := ParseResult{
		IgnoredUploadSafeRows: state.ignoredUploadSafeRows,
		MalformedRows:         state.malformedRows,
		MissingCost:           state.missingCost,
		UnparsedTokenLikeRows: state.unparsedTokenLikeRows,
	}
	if state.skippedOversizedRows > 0 {
		result.SkippedOversizedRows = state.skippedOversizedRows
		result.LargestSkippedOversizedRow = state.largestSkippedBytes
	}
	rows := make([]*aggregateRow, 0, len(state.rows))
	for _, row := range state.rows {
		rows = append(rows, row)
	}
	snapshots := make([]contract.Snapshot, 0, len(rows))
	for _, row := range rows {
		// The TS parser builds each snapshot through usageSnapshotSchema.parse,
		// so one row the contract rejects fails the whole source there. Checking
		// the same way here keeps a poisoned snapshot out of the hook cursor,
		// which would otherwise replay it into an upload batch the server
		// rejects as a whole.
		if err := requireIntegerTokenCounts(row); err != nil {
			return ParseResult{}, fmt.Errorf("%s %s %s: %w", input.Source, row.usageDate, row.model, err)
		}
		snapshot := contract.Snapshot{
			Source:        input.Source,
			UsageDate:     row.usageDate,
			Timezone:      input.Timezone,
			Model:         row.model,
			InputTokens:   int64(row.inputTokens),
			OutputTokens:  int64(row.outputTokens),
			CacheCreation: int64(row.cacheCreationTokens),
			CacheRead:     int64(row.cacheReadTokens),
			TotalTokens:   int64(row.totalTokens),
			CostUSD:       row.costUSD,
			SessionCount:  int64(len(row.sessions)),
			CollectedAt:   input.CollectedAt,
		}
		if err := snapshot.Validate(); err != nil {
			return ParseResult{}, fmt.Errorf("%s %s %s: %w", input.Source, row.usageDate, row.model, err)
		}
		snapshots = append(snapshots, snapshot)
	}
	result.Snapshots = snapshots
	return result, nil
}

// requireIntegerTokenCounts mirrors the schema's integer range check on the
// float the parser summed. Converting an out-of-range float to int64 is
// implementation-defined in Go, so the range is enforced before the cast.
func requireIntegerTokenCounts(row *aggregateRow) error {
	for _, check := range []struct {
		name  string
		value float64
	}{
		{"inputTokens", row.inputTokens},
		{"outputTokens", row.outputTokens},
		{"cacheCreationTokens", row.cacheCreationTokens},
		{"cacheReadTokens", row.cacheReadTokens},
		{"totalTokens", row.totalTokens},
	} {
		if check.value < 0 || check.value > contract.MaxSnapshotTokens || check.value != math.Trunc(check.value) {
			return fmt.Errorf("%s: must be an integer in 0..%d", check.name, contract.MaxSnapshotTokens)
		}
	}
	return nil
}

// readLineOptions makes encoding/json/v2 decode the way `JSON.parse` does on
// the shapes transcripts actually carry: a duplicated member keeps the last
// value. Anything v2 rejects falls back to the v1 decoder, so the input space
// the hook path accepts is exactly the one it accepted before (v1 tolerates a
// float64 overflow as ±Inf and replaces invalid UTF-8 instead of failing).
var readLineOptions = jsonv2.JoinOptions(jsontext.AllowDuplicateNames(true))

func readLineRecord(line string) (map[string]any, bool) {
	// JS `line.trim()` also strips a U+FEFF BOM at either end; TrimJSWhitespace matches that.
	trimmed := jsonl.TrimJSWhitespace(line)
	if trimmed == "" {
		return nil, false
	}
	// Ports `JSON.parse`: trailing non-whitespace after the first value is a syntax error,
	// matching the codex port's jsonlDecodeJSON — a line like `{"a":1}garbage` decodes fine
	// with v1's first Decode and would otherwise be silently accepted and counted.
	// v2 enforces that on its own and is ~1.6x faster on real transcript lines.
	var parsed any
	if err := jsonv2.Unmarshal([]byte(trimmed), &parsed, readLineOptions); err == nil {
		record, ok := parsed.(map[string]any)
		if !ok {
			return nil, false
		}
		return record, false
	}
	// The slow path decides anything v2 refused. It keeps the accepted input
	// set identical to the pre-v2 behaviour: a number outside float64's range
	// still becomes ±Inf (and optionalNumber then ignores it) and invalid UTF-8
	// is still replaced rather than failing the row.
	return readLineRecordLegacy(trimmed)
}

// readLineRecordLegacy is the v1 decoder this function used before v2. It stays
// as the fallback so a v2-only rejection can never turn an accepted row into a
// malformed one.
func readLineRecordLegacy(trimmed string) (map[string]any, bool) {
	decoder := json.NewDecoder(strings.NewReader(trimmed))
	decoder.UseNumber()
	var parsed any
	if err := decoder.Decode(&parsed); err != nil {
		return nil, true
	}
	var trailing any
	if err := decoder.Decode(&trailing); err != io.EOF {
		return nil, true
	}
	record, ok := parsed.(map[string]any)
	if !ok {
		return nil, false
	}
	return record, false
}

func readCodexMetric(record map[string]any, location *time.Location) *metricRow {
	if stringValue(record["type"]) != "event_msg" {
		return nil
	}
	payload := recordValue(record["payload"])
	if payload == nil || stringValue(payload["type"]) != "token_count" {
		return nil
	}
	info := recordValue(payload["info"])
	var usage map[string]any
	if info != nil && info["last_token_usage"] != nil {
		usage = recordValue(info["last_token_usage"])
	} else {
		usage = recordValue(payload["usage"])
	}
	timestamp, ok := readTimestamp(record)
	if usage == nil || !ok {
		return nil
	}
	model := firstString(info, "model")
	if model == "" {
		model = firstString(usage, "model")
	}
	if model == "" {
		model = "all"
	}
	return buildMetric(contract.SourceCodex, record, usage, model, timestamp, location)
}

func isKnownCodexTokenMetadata(source contract.Source, record map[string]any) bool {
	if source != contract.SourceCodex {
		return false
	}
	recordType := stringValue(record["type"])
	if recordType == "token_usage_record" || recordType == "compacted" {
		// Codex writes this request-level record alongside event_msg/token_count.
		// Its usage fields are cumulative/duplicate metadata, not another
		// billable event, so it stays out of the snapshot and the guard.
		payload := recordValue(record["payload"])
		var latest map[string]any
		if payload != nil {
			latest = recordValue(payload["latest_token_usage_record"])
		}
		return recordValue(record["usage"]) != nil ||
			recordValue(record["turn_token_usage"]) != nil ||
			recordValue(record["thread_token_usage"]) != nil ||
			(payload != nil && (recordValue(payload["usage"]) != nil ||
				recordValue(payload["turn_token_usage"]) != nil ||
				recordValue(payload["thread_token_usage"]) != nil)) ||
			(latest != nil && (recordValue(latest["usage"]) != nil ||
				recordValue(latest["turn_token_usage"]) != nil ||
				recordValue(latest["thread_token_usage"]) != nil))
	}
	if recordType != "event_msg" {
		return false
	}
	payload := recordValue(record["payload"])
	if payload == nil || stringValue(payload["type"]) != "token_count" {
		return false
	}
	info := recordValue(payload["info"])
	var usage map[string]any
	if info != nil && info["last_token_usage"] != nil {
		usage = recordValue(info["last_token_usage"])
	} else {
		usage = recordValue(payload["usage"])
	}
	if usage != nil {
		return false
	}
	if info != nil && recordValue(info["total_token_usage"]) != nil {
		return true
	}
	return recordValue(payload["total_token_usage"]) != nil
}

func readClaudeMetric(record map[string]any, location *time.Location, pathSessionID string) *metricRow {
	if isClaudeEmptyMessageID(record) {
		return nil
	}
	message := recordValue(record["message"])
	if message == nil {
		message = record
	}
	var usage map[string]any
	if message["usage"] != nil {
		usage = recordValue(message["usage"])
	} else {
		usage = recordValue(record["usage"])
	}
	timestamp, ok := readTimestamp(record)
	if usage == nil || !ok {
		return nil
	}
	model := firstString(message, "model", "modelName")
	if model == "" {
		model = firstString(record, "model")
	}
	if model == "" {
		model = "all"
	}
	if isSyntheticZeroUsage(model, usage) {
		return nil
	}
	metric := buildMetric(contract.SourceClaudeCode, record, usage, model, timestamp, location)
	metric.rawModel = model
	metric.fast = stringValue(usage["speed"]) == "fast"
	metric.messageID = stringValue(message["id"])
	metric.requestID = stringValue(record["requestId"])
	metric.sessionID = stringValue(record["sessionId"])
	metric.pathSessionID = pathSessionID
	metric.timestampMs = claudeIdentityTimestampMs(record, timestamp)
	return metric
}

// claudeIdentityTimestampMs is the routing identity's millisecond stamp. The
// full chain derives its entry timestamp with adapters/claude.ParseTimestamp,
// the strict length-gated RFC3339 parser, so the hook chain uses that same
// function for every value it accepts. A timestamp only jsdate.Parse accepts
// (a "2026-05-22 02:00:00Z" space separator, ".7" fraction, "+0800" offset) is
// outside the full chain's grammar and never reaches the recompute, so its
// identity simply never matches a class; falling back to the jsdate instant
// keeps the value the usageDate was derived from.
func claudeIdentityTimestampMs(record map[string]any, fallback time.Time) int64 {
	for _, key := range []string{"timestamp", "createdAt", "created_at"} {
		value := firstString(record, key)
		if value == "" {
			continue
		}
		if instant, ok := claude.ParseTimestamp(value); ok {
			return instant.UnixMilli()
		}
	}
	return fallback.UnixMilli()
}

// isClaudeEmptyMessageID reports the row shape the full chain drops outright:
// the message.id field is present as an empty string. An absent or null id is
// not this shape and keeps its row.
func isClaudeEmptyMessageID(record map[string]any) bool {
	message := recordValue(record["message"])
	if message == nil {
		message = record
	}
	raw, exists := message["id"]
	if !exists || raw == nil {
		return false
	}
	id, ok := raw.(string)
	return ok && id == ""
}

func isKnownClaudeSyntheticZeroUsage(source contract.Source, record map[string]any) bool {
	if source != contract.SourceClaudeCode {
		return false
	}
	message := recordValue(record["message"])
	if message == nil {
		message = record
	}
	var usage map[string]any
	if message["usage"] != nil {
		usage = recordValue(message["usage"])
	} else {
		usage = recordValue(record["usage"])
	}
	if usage == nil {
		return false
	}
	model := firstString(message, "model", "modelName")
	if model == "" {
		model = firstString(record, "model")
	}
	if model == "" {
		model = "all"
	}
	return isSyntheticZeroUsage(model, usage)
}

func isSyntheticZeroUsage(model string, usage map[string]any) bool {
	if model != "<synthetic>" {
		return false
	}
	for _, key := range []string{
		"input_tokens", "inputTokens", "output_tokens", "outputTokens",
		"cache_creation_input_tokens", "cache_write_input_tokens",
		"cacheCreationInputTokens", "cacheCreationTokens",
		"cache_read_input_tokens", "cached_input_tokens",
		"cacheReadInputTokens", "cachedInputTokens", "cacheReadTokens",
		"total_tokens", "totalTokens",
	} {
		if value, ok := optionalNumber(usage, key); ok && value != 0 {
			return false
		}
	}
	return true
}

func buildMetric(
	source contract.Source,
	record map[string]any,
	usage map[string]any,
	model string,
	timestamp time.Time,
	location *time.Location,
) *metricRow {
	inputTokens := readNumber(usage, "input_tokens", "inputTokens")
	outputTokens := readNumber(usage, "output_tokens", "outputTokens")
	cacheCreationTokens := readNumber(usage,
		"cache_creation_input_tokens", "cache_write_input_tokens",
		"cacheCreationInputTokens", "cacheCreationTokens")
	cacheReadTokens := readNumber(usage,
		"cache_read_input_tokens", "cached_input_tokens",
		"cacheReadInputTokens", "cachedInputTokens", "cacheReadTokens")
	costUSD, hasCost := readCostUSD(usage, record)

	totalTokens := 0.0
	if source == contract.SourceCodex {
		totalTokens = resolveCodexRawUsage(codexRawUsageInput{
			inputTokens:         inputTokens,
			outputTokens:        outputTokens,
			cacheCreationTokens: cacheCreationTokens,
			cacheReadTokens:     cacheReadTokens,
			explicitTotalTokens: usableExplicitTotal(usage),
		}).totalTokens
	} else {
		totalTokens = readTotalTokens(usage, inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens)
	}

	return &metricRow{
		usageDate:           timestamp.In(location).Format("2006-01-02"),
		model:               model,
		inputTokens:         inputTokens,
		outputTokens:        outputTokens,
		cacheCreationTokens: cacheCreationTokens,
		cacheReadTokens:     cacheReadTokens,
		totalTokens:         totalTokens,
		costUSD:             costUSD,
		hasCost:             hasCost,
	}
}

func mergeMetric(rows map[string]*aggregateRow, metric metricRow, sessionID string) {
	key := metric.usageDate + "\x00" + metric.model
	current, ok := rows[key]
	if !ok {
		rows[key] = &aggregateRow{metricRow: metric, sessions: map[string]bool{sessionID: true}}
		return
	}
	current.inputTokens += metric.inputTokens
	current.outputTokens += metric.outputTokens
	current.cacheCreationTokens += metric.cacheCreationTokens
	current.cacheReadTokens += metric.cacheReadTokens
	current.totalTokens += metric.totalTokens
	current.costUSD += metric.costUSD
	current.sessions[sessionID] = true
}

func readTotalTokens(
	usage map[string]any,
	inputTokens, outputTokens, cacheCreationTokens, cacheReadTokens float64,
) float64 {
	total := readNumber(usage, "total_tokens", "totalTokens")
	if total > 0 {
		return total
	}
	return inputTokens + outputTokens + cacheCreationTokens + cacheReadTokens
}

func usableExplicitTotal(usage map[string]any) *float64 {
	total, ok := optionalNumber(usage, "total_tokens")
	if !ok {
		total, ok = optionalNumber(usage, "totalTokens")
	}
	if !ok || total <= 0 {
		return nil
	}
	return &total
}

func readCostUSD(usage, record map[string]any) (float64, bool) {
	for _, source := range []map[string]any{usage, record} {
		for _, key := range []string{"cost_usd", "costUsd", "costUSD", "total_cost", "totalCost"} {
			if value, ok := optionalNumber(source, key); ok {
				return value, true
			}
		}
	}
	return 0, false
}

// readTimestamp mirrors `new Date(value)`: an RFC3339 string, or one of the
// shapes session logs emit without an explicit zone.
func readTimestamp(record map[string]any) (time.Time, bool) {
	value := firstString(record, "timestamp", "createdAt", "created_at")
	if value == "" {
		return time.Time{}, false
	}
	return jsdate.Parse(value)
}

func readNumber(record map[string]any, keys ...string) float64 {
	for _, key := range keys {
		if value, ok := optionalNumber(record, key); ok {
			return value
		}
	}
	return 0
}

// optionalNumber reads a JSON number. A numeric string is not a number: the TS
// parser's typeof check rejects it, and accepting one here would invent usage
// the other implementation never saw.
//
// readLineRecord decodes through encoding/json/v2, which yields float64 for an
// `any` target; the json.Number arm stays for callers that hand over records
// decoded by the v1 decoder, so both shapes mean the same thing here.
func optionalNumber(record map[string]any, key string) (float64, bool) {
	value, ok := record[key]
	if !ok {
		return 0, false
	}
	var parsed float64
	switch number := value.(type) {
	case float64:
		parsed = number
	case json.Number:
		converted, err := number.Float64()
		if err != nil {
			return 0, false
		}
		parsed = converted
	default:
		return 0, false
	}
	if math.IsNaN(parsed) || math.IsInf(parsed, 0) {
		return 0, false
	}
	return parsed, true
}

func firstString(record map[string]any, keys ...string) string {
	if record == nil {
		return ""
	}
	for _, key := range keys {
		if value, ok := record[key].(string); ok && value != "" {
			return value
		}
	}
	return ""
}

func recordValue(value any) map[string]any {
	record, ok := value.(map[string]any)
	if !ok {
		return nil
	}
	return record
}

func stringValue(value any) string {
	text, _ := value.(string)
	return text
}

func hasUnparsedTokenMetricField(source contract.Source, record map[string]any) bool {
	if source == contract.SourceClaudeCode {
		message := recordValue(record["message"])
		if message == nil {
			message = record
		}
		var usage map[string]any
		if message["usage"] != nil {
			usage = recordValue(message["usage"])
		} else {
			usage = recordValue(record["usage"])
		}
		return usage != nil && hasTokenMetricField(usage, 0)
	}
	return hasTokenMetricField(record, 0)
}

func hasTokenMetricField(value any, depth int) bool {
	if depth > 5 || value == nil {
		return false
	}
	switch typed := value.(type) {
	case []any:
		for _, item := range typed {
			if hasTokenMetricField(item, depth+1) {
				return true
			}
		}
		return false
	case map[string]any:
		for key, child := range typed {
			if isTokenMetricKey(key) || hasTokenMetricField(child, depth+1) {
				return true
			}
		}
	}
	return false
}

func isTokenMetricKey(key string) bool {
	switch key {
	case "input_tokens", "output_tokens", "total_tokens",
		"cache_creation_input_tokens", "cache_read_input_tokens",
		"inputTokens", "outputTokens", "totalTokens",
		"cacheCreationTokens", "cacheReadTokens":
		return true
	}
	return false
}
