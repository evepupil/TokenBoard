package claude

// The collect entry point ties the five adapter layers together: discovery
// (paths.go), the two line parsers (entry.go), the pricing pass (cost.go), the
// dedupe index (dedupe.go) and the two report builders (daily.go, session.go).
// These tests drive it through real transcript files on disk, so every case
// also pins the wiring the upstream commands do between their layers
// (ccusage claude daily --json --breakdown, ccusage claude session --json;
// commands/mod.rs:33-59, 146-206).

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/claudedisplay"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// collectNow is the wall clock every prune test runs against: well after the
// fixture dates below, so no window opens in the future.
var collectNow = time.Date(2026, 11, 5, 12, 0, 0, 0, time.UTC)

// collectLine is one direct-shape transcript line with explicit ids, model,
// timestamp, tokens and (when reported is non-nil) a costUSD.
func collectLine(sessionID, messageID, requestID, model, timestamp string, input, output int64, reported *float64) string {
	usage := `{"input_tokens":` + itoa(input) + `,"output_tokens":` + itoa(output) + `}`
	line := `{"sessionId":"` + sessionID + `","version":"2.0.30","timestamp":"` + timestamp + `"`
	if requestID != "" {
		line += `,"requestId":"` + requestID + `"`
	}
	if reported != nil {
		line += `,"costUSD":` + strconv.FormatFloat(*reported, 'f', -1, 64)
	}
	line += `,"message":{"id":"` + messageID + `","model":"` + model + `","usage":` + usage + `}}`
	return line
}

// writeTranscript writes projects/<project>/<session>.jsonl under root, one
// element per line, and pins its mtime to modified. A line is written with a
// trailing newline unless it is named as the unterminated tail.
func writeTranscript(t *testing.T, root, project, session string, modified time.Time, lines ...string) string {
	t.Helper()
	dir := filepath.Join(root, "projects", project)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	path := filepath.Join(dir, session+".jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatalf("write transcript: %v", err)
	}
	if err := os.Chtimes(path, modified, modified); err != nil {
		t.Fatalf("chtimes: %v", err)
	}
	return path
}

func collectRoots(dirs ...string) Roots { return Roots{Dirs: dirs} }

func reportRows(t *testing.T, document map[string]any, key string) []map[string]any {
	t.Helper()
	return reportObjects(t, document, key)
}

func reportTotals(t *testing.T, document map[string]any) map[string]any {
	t.Helper()
	raw, ok := document["totals"]
	if !ok {
		t.Fatalf("report has no totals: %v", document)
	}
	totals, ok := raw.(map[string]any)
	if !ok {
		t.Fatalf("totals is %T, want an object", raw)
	}
	return totals
}

func numberField(t *testing.T, object map[string]any, key string) float64 {
	t.Helper()
	value, ok := object[key].(float64)
	if !ok {
		t.Fatalf("%q is %T, want a number (object: %v)", key, object[key], object)
	}
	return value
}

// collectReport parses one report document, failing when it is nil.
func collectReport(t *testing.T, data []byte) map[string]any {
	t.Helper()
	if data == nil {
		t.Fatalf("report is nil, want a JSON document")
	}
	return decodeReport(t, data)
}

func TestCollectEmptyWindowReturnsEmptyReports(t *testing.T) {
	t.Run("no roots", func(t *testing.T) {
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: Roots{}, Now: collectNow,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		assertEmptyReports(t, dailyJSON, sessionsJSON)
	})

	t.Run("root without projects", func(t *testing.T) {
		root := t.TempDir()
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		assertEmptyReports(t, dailyJSON, sessionsJSON)
	})

	t.Run("empty projects tree", func(t *testing.T) {
		root := t.TempDir()
		if err := os.MkdirAll(filepath.Join(root, "projects", "proj-a"), 0o755); err != nil {
			t.Fatal(err)
		}
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		assertEmptyReports(t, dailyJSON, sessionsJSON)
	})

	t.Run("all lines dropped by the parser", func(t *testing.T) {
		root := t.TempDir()
		writeTranscript(t, root, "proj-a", "sess-a", collectNow, `{"type":"user","message":"hi"}`, "", `not json`)
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		assertEmptyReports(t, dailyJSON, sessionsJSON)
	})
}

// assertEmptyReports checks the document SHAPE, not its bytes: both reports
// must carry an empty array under their row key and a totals object.
func assertEmptyReports(t *testing.T, dailyJSON, sessionsJSON []byte) {
	t.Helper()
	daily := collectReport(t, dailyJSON)
	if rows := reportRows(t, daily, "daily"); len(rows) != 0 {
		t.Fatalf("daily rows = %d, want 0", len(rows))
	}
	reportTotals(t, daily)
	sessions := collectReport(t, sessionsJSON)
	if rows := reportRows(t, sessions, "sessions"); len(rows) != 0 {
		t.Fatalf("session rows = %d, want 0", len(rows))
	}
	reportTotals(t, sessions)
}

func TestCollectReadsBothChainsIndependently(t *testing.T) {
	root := t.TempDir()
	at := "2026-10-30T12:00:00.000Z"
	// Daily.rs:182-227 accepts the AgentProgress shape
	// {"sessionId", "data": {"message": <a full entry line>}}; lib.rs has no
	// such shape, so the entry chain drops the line entirely.
	inner := `{"timestamp":"` + at +
		`","requestId":"req-w","message":{"id":"msg_w","model":"claude-sonnet-4-5","usage":{"input_tokens":40,"output_tokens":2}}}`
	wrapper := dailyWrapperLine(inner)
	direct := collectLine("sess-a", "msg_a", "req-a", "claude-sonnet-4-5", at, 10, 5, nil)
	writeTranscript(t, root, "proj-a", "sess-a", collectNow, wrapper, direct)

	dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}

	daily := reportRows(t, collectReport(t, dailyJSON), "daily")
	if len(daily) != 1 {
		t.Fatalf("daily rows = %d, want 1", len(daily))
	}
	// 40 + 2 (wrapper) + 10 + 5 (direct).
	if got := numberField(t, daily[0], "inputTokens"); got != 50 {
		t.Fatalf("daily inputTokens = %v, want 50 (the wrapper line counts)", got)
	}
	if got := numberField(t, daily[0], "outputTokens"); got != 7 {
		t.Fatalf("daily outputTokens = %v, want 7", got)
	}

	sessions := reportRows(t, collectReport(t, sessionsJSON), "sessions")
	if len(sessions) != 1 {
		t.Fatalf("session rows = %d, want 1", len(sessions))
	}
	if got := numberField(t, sessions[0], "inputTokens"); got != 10 {
		t.Fatalf("session inputTokens = %v, want 10 (the wrapper is not an entry)", got)
	}
	if got := numberField(t, sessions[0], "outputTokens"); got != 5 {
		t.Fatalf("session outputTokens = %v, want 5", got)
	}
}

func TestCollectAppliesOverridesToCost(t *testing.T) {
	root := t.TempDir()
	writeTranscript(t, root, "proj-a", "sess-a", collectNow,
		collectLine("sess-a", "msg_a", "req-a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 1_000_000, 0, nil))

	run := func(overrides map[string]any) (dailyCost, sessionCost float64) {
		t.Helper()
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: collectRoots(root), Overrides: overrides, Now: collectNow,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		daily := reportRows(t, collectReport(t, dailyJSON), "daily")
		sessions := reportRows(t, collectReport(t, sessionsJSON), "sessions")
		if len(daily) != 1 || len(sessions) != 1 {
			t.Fatalf("rows = %d daily / %d session, want 1/1", len(daily), len(sessions))
		}
		return numberField(t, daily[0], "totalCost"), numberField(t, sessions[0], "totalCost")
	}

	baseDaily, baseSession := run(nil)
	if baseDaily <= 0 || baseSession <= 0 {
		t.Fatalf("unoverridden cost = %v / %v, want positive (the embedded corpus must price sonnet)", baseDaily, baseSession)
	}

	// A per-token rate far above any real price, in ccusage's camelCase form
	// (overrides.go parseOverrideFields).
	overrides := map[string]any{
		"claude-sonnet-4-5": map[string]any{"inputCostPerToken": 1e-3},
	}
	overriddenDaily, overriddenSession := run(overrides)
	if overriddenDaily <= baseDaily {
		t.Fatalf("overridden daily cost = %v, want above the default %v", overriddenDaily, baseDaily)
	}
	if overriddenSession <= baseSession {
		t.Fatalf("overridden session cost = %v, want above the default %v", overriddenSession, baseSession)
	}
	// Both chains price from the same override, independently.
	if overriddenDaily != overriddenSession {
		t.Fatalf("daily cost = %v, session cost = %v, want equal (same entries, same override)", overriddenDaily, overriddenSession)
	}

	// A malformed override is a hard error, not a silent no-op.
	if _, _, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Overrides: map[string]any{"claude-sonnet-4-5": "nope"}, Now: collectNow,
	}); err == nil {
		t.Fatalf("Collect accepted a malformed override")
	}
}

// The session chain is a separate ccusage invocation upstream
// (`ccusage claude session`), so it resolves its own config scope: a config
// that overrides only the session report must reprice the session rows and
// leave the daily rows on the default rates. Feeding both chains one CostFunc
// swapped which model owned sessionCount when tokens tied (normalize.go's
// tie-break is cost-descending).
func TestCollectPricesTheSessionChainFromItsOwnScope(t *testing.T) {
	root := t.TempDir()
	writeTranscript(t, root, "proj-a", "sess-a", collectNow,
		collectLine("sess-a", "msg_a", "req-a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 1_000_000, 0, nil))

	dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
		SessionOverrides: map[string]any{
			"claude-sonnet-4-5": map[string]any{"inputCostPerToken": 1e-3},
		},
		HasSessionScope: true,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	daily := reportRows(t, collectReport(t, dailyJSON), "daily")
	sessions := reportRows(t, collectReport(t, sessionsJSON), "sessions")
	if len(daily) != 1 || len(sessions) != 1 {
		t.Fatalf("rows = %d daily / %d session, want 1/1", len(daily), len(sessions))
	}
	dailyCost := numberField(t, daily[0], "totalCost")
	sessionCost := numberField(t, sessions[0], "totalCost")
	if sessionCost <= dailyCost {
		t.Fatalf("session cost = %v, daily cost = %v; the session scope override must only reprice its own chain", sessionCost, dailyCost)
	}

	// Without a resolved session scope the session chain reuses the daily one,
	// which is what a caller that predates per-report scoping meant.
	sharedDaily, sharedSessions, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
		Overrides: map[string]any{"claude-sonnet-4-5": map[string]any{"inputCostPerToken": 1e-3}},
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	sharedDailyCost := numberField(t, reportRows(t, collectReport(t, sharedDaily), "daily")[0], "totalCost")
	sharedSessionCost := numberField(t, reportRows(t, collectReport(t, sharedSessions), "sessions")[0], "totalCost")
	if sharedDailyCost != sharedSessionCost {
		t.Fatalf("daily = %v, session = %v; a caller without a session scope must price both chains from the daily scope",
			sharedDailyCost, sharedSessionCost)
	}
}

// The session chain is its own ccusage invocation, but the catalogue's
// exact-only set is a property of the pricing layer both chains share: without
// it the session scope's overrides would answer fuzzy lookups the daily scope
// refuses (a router tier name containing `auto` billed at auto's rate).
func TestCollectKeepsExactOnlyOverridesOnTheSessionChain(t *testing.T) {
	run := func(model string) float64 {
		t.Helper()
		root := t.TempDir()
		writeTranscript(t, root, "proj-a", "sess-a", collectNow,
			collectLine("sess-a", "msg_a", "req-a", model, "2026-10-30T12:00:00.000Z", 1_000_000, 0, nil))
		_, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
			SessionOverrides: map[string]any{
				"auto": map[string]any{"inputCostPerToken": 1e-3},
			},
			ExactOnlyOverrides: map[string]bool{"auto": true},
			HasSessionScope:    true,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		sessions := reportRows(t, collectReport(t, sessionsJSON), "sessions")
		if len(sessions) != 1 {
			t.Fatalf("session rows = %d, want 1", len(sessions))
		}
		return numberField(t, sessions[0], "totalCost")
	}

	if got := run("group/auto-dfmodel"); got != 0 {
		t.Fatalf("session cost for group/auto-dfmodel = %v; the exact-only session override answered a fuzzy lookup", got)
	}
	if got := run("auto"); got <= 0 {
		t.Fatalf("session cost for auto = %v, want positive (the exact lookup is priced)", got)
	}
}

func TestCollectRespectsSincePruningAndUntilFiltering(t *testing.T) {
	root := t.TempDir()
	// Three transcripts:
	//   sess-old   old mtime, line dated INSIDE the since window below - only
	//              the mtime prune can keep it out;
	//   sess-mid   recent mtime, line dated BEFORE the since window - the since
	//              prune keeps the file and the date filter drops the line;
	//   sess-new   recent mtime, one line inside the window.
	writeTranscript(t, root, "proj-a", "sess-old", time.Date(2026, 9, 1, 0, 0, 0, 0, time.UTC),
		collectLine("sess-old", "msg_old", "req-old", "claude-sonnet-4-5", "2026-09-27T10:00:00.000Z", 7, 0, nil))
	writeTranscript(t, root, "proj-a", "sess-mid", time.Date(2026, 11, 2, 0, 0, 0, 0, time.UTC),
		collectLine("sess-mid", "msg_before", "req-before", "claude-sonnet-4-5", "2026-09-01T10:00:00.000Z", 30, 0, nil))
	writeTranscript(t, root, "proj-a", "sess-new", time.Date(2026, 11, 2, 0, 0, 0, 0, time.UTC),
		collectLine("sess-new", "msg_in", "req-in", "claude-sonnet-4-5", "2026-10-30T10:00:00.000Z", 20, 0, nil))

	const since = "2026-09-25"
	collectTotals := func(t *testing.T, since, until string, pruned *[]string) map[string]float64 {
		t.Helper()
		var lines []string
		stderr := func(line string) { lines = append(lines, line) }
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Since: since, Until: until, Roots: collectRoots(root), Now: collectNow, Stderr: stderr,
		})
		if err != nil {
			t.Fatalf("Collect(%q, %q): %v", since, until, err)
		}
		if pruned != nil {
			*pruned = lines
		}
		return map[string]float64{
			"daily":    numberField(t, reportTotals(t, collectReport(t, dailyJSON)), "inputTokens"),
			"sessions": numberField(t, reportTotals(t, collectReport(t, sessionsJSON)), "inputTokens"),
		}
	}
	assertTotals := func(t *testing.T, totals map[string]float64, want float64, context string) {
		t.Helper()
		for _, chain := range []string{"daily", "sessions"} {
			if totals[chain] != want {
				t.Fatalf("%s %s inputTokens = %v, want %v", context, chain, totals[chain], want)
			}
		}
	}

	// Since with no until: the mtime prune drops sess-old (its in-window line
	// never counts), the date window drops sess-mid's line.
	var pruned []string
	assertTotals(t, collectTotals(t, since, "", &pruned), 20, "since only")

	// The prune is reported once, as a count: one line per file would flood the
	// hook log and carry absolute paths into the skill's failure message.
	joined := strings.Join(pruned, "\n")
	if !strings.Contains(joined, "Skipped 1 Claude session file ") {
		t.Fatalf("stderr = %q, want one summarized skip line", joined)
	}
	if strings.Contains(joined, "sess-old.jsonl") || strings.Contains(joined, root) {
		t.Fatalf("stderr = %q, want no file name or path in the skip line", joined)
	}
	if strings.Contains(joined, "sess-mid.jsonl") || strings.Contains(joined, "sess-new.jsonl") {
		t.Fatalf("stderr = %q, want only the stale transcript pruned (--since never prunes by entry date)", joined)
	}

	// Until 2026-10-29 filters sess-new's in-window line out by date, while
	// sess-mid's file is still scanned (its line was already outside the
	// since window): the result empties, which a file prune would not explain.
	assertTotals(t, collectTotals(t, since, "2026-10-29", nil), 0, "until before the line")

	// Until is inclusive: the same line counts on its own date.
	assertTotals(t, collectTotals(t, since, "2026-10-30", nil), 20, "until on the line date")

	// With no window at all nothing is pruned and nothing is filtered.
	assertTotals(t, collectTotals(t, "", "", nil), 57, "no window")
}

func TestCollectFillsPathSessionIDAndProjectPath(t *testing.T) {
	root := t.TempDir()
	// The serialized sessionId differs from the file name: the session report
	// groups by the PATH-derived id (commands/mod.rs:186-199).
	writeTranscript(t, root, "-Users-me-proj-a", "path-sess", collectNow,
		collectLine("serialized-sess", "msg_a", "req_a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 3, 4, nil))

	_, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	sessions := reportRows(t, collectReport(t, sessionsJSON), "sessions")
	if len(sessions) != 1 {
		t.Fatalf("session rows = %d, want 1", len(sessions))
	}
	if got := sessions[0]["sessionId"]; got != "path-sess" {
		t.Fatalf("sessionId = %v, want path-sess", got)
	}
	if got := sessions[0]["projectPath"]; got != "-Users-me-proj-a" {
		t.Fatalf("projectPath = %v, want -Users-me-proj-a", got)
	}
}

func TestCollectRejectsUnreadableFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("chmod 000 does not deny reads on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root can read a 000-mode file")
	}
	root := t.TempDir()
	path := writeTranscript(t, root, "proj-a", "sess-a", collectNow,
		collectLine("sess-a", "msg_a", "req_a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 3, 4, nil))
	if err := os.Chmod(path, 0); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0o644) })

	// Deliberate divergence from ccusage: `let Ok(content) = fs::read(path)
	// else { return empty }` (lib.rs:505, daily.rs:298) drops the file; here a
	// real read failure is an error (fail-closed).
	if _, _, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	}); err == nil {
		t.Fatalf("Collect swallowed an unreadable transcript")
	}
}

// TestStreamChainSkipsVanishedTranscripts pins the discovery/open race: a file
// ScanFiles listed can be gone by the time it is opened (a temp project on an
// external volume, a transcript cleanup pass). A vanished file is not a read
// failure, so it is skipped with one diagnostic and the rest of the batch
// still counts — mirroring the Codex provider's vanished-file skip. The
// diagnostic names the file by base name only: the hook path forwards stderr to
// a log, and the full path would leak the home directory.
func TestStreamChainSkipsVanishedTranscripts(t *testing.T) {
	root := t.TempDir()
	present := writeTranscript(t, root, "proj-a", "sess-a", collectNow,
		collectLine("sess-a", "msg_a", "req_a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 3, 4, nil))
	gone := filepath.Join(root, "projects", "-Volumes-Work-orca-temp", "sess-b.jsonl")

	cost, err := NewCostFunc(nil, nil, nativepricing.ModeAuto)
	if err != nil {
		t.Fatalf("NewCostFunc: %v", err)
	}
	var diagnostics []string
	entries, err := streamChain(context.Background(), []SessionFile{
		{Path: gone, SessionID: "sess-b", ProjectPath: "-Volumes-Work-orca-temp", MTime: collectNow, MTimeKnown: true},
		{Path: present, SessionID: "sess-a", ProjectPath: "-proj-a", MTime: collectNow, MTimeKnown: true},
	}, ParseLineEntries, cost, NewDedupe(DedupeEntry), func(line string) { diagnostics = append(diagnostics, line) })
	if err != nil {
		t.Fatalf("streamChain failed on a vanished transcript: %v", err)
	}
	if len(entries) != 1 || entries[0].PathSessionID != "sess-a" {
		t.Fatalf("entries = %+v, want only the present transcript's entry", entries)
	}
	if len(diagnostics) != 1 {
		t.Fatalf("diagnostics = %q, want exactly one vanished-file line", diagnostics)
	}
	if !strings.Contains(diagnostics[0], "vanished") || !strings.Contains(diagnostics[0], "sess-b.jsonl") {
		t.Fatalf("diagnostic = %q, want the vanished file named", diagnostics[0])
	}
	if strings.Contains(diagnostics[0], root) {
		t.Fatalf("diagnostic leaks the transcript path: %q", diagnostics[0])
	}
}

// TestCollectStripsALeadingBOM pins the first-line case: a transcript stamped
// with a UTF-8 BOM (an editor save, a PowerShell redirect) used to lose that
// whole line, because the parser requires the line to start with `{` and the
// only trimming was the trailing \r\n. The TS side decodes every line with
// `new TextDecoder('utf-8', {fatal: true})`, which drops a leading BOM, so
// ccusage counted the line and this side did not. The shared sessionfile reader
// drops it explicitly (line_reader.go); this adapter reads through its own
// ReadBytes loop and has to do the same.
func TestCollectStripsALeadingBOM(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "projects", "proj-a")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	bomLine := collectLine("sess-a", "msg_a", "req_a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 1000, 0, nil)
	plain := collectLine("sess-a", "msg_b", "req_b", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 500, 0, nil)
	content := []byte("\xef\xbb\xbf" + bomLine + "\n" + plain + "\n")
	if err := os.WriteFile(filepath.Join(dir, "bom.jsonl"), content, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(filepath.Join(dir, "bom.jsonl"), collectNow, collectNow); err != nil {
		t.Fatal(err)
	}

	dailyJSON, _, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	totals := reportTotals(t, collectReport(t, dailyJSON))
	if got := numberField(t, totals, "inputTokens"); got != 1500 {
		t.Fatalf("inputTokens = %v, want 1500 (the BOM line must not be dropped)", got)
	}
}

func TestCollectRespectsContextCancellation(t *testing.T) {
	root := t.TempDir()
	var lines []string
	for index := 0; index < 50; index++ {
		lines = append(lines, collectLine("sess-a", "msg_"+itoa(int64(index)), "req_"+itoa(int64(index)), "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 1, 1, nil))
	}
	writeTranscript(t, root, "proj-a", "sess-a", collectNow, lines...)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	dailyJSON, sessionsJSON, err := Collect(ctx, Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	})
	if err != context.Canceled {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	if dailyJSON != nil || sessionsJSON != nil {
		t.Fatalf("a cancelled collection returned reports")
	}

	// A live context over the same fixture still succeeds.
	if _, _, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	}); err != nil {
		t.Fatalf("Collect: %v", err)
	}
}

// TestCollectLineSplittingMatchesUpstream pins fast.rs:82-99: split on \n, a
// final line without a newline is still a line, an empty file has none, and a
// trailing \r is tolerated exactly as serde tolerates it.
func TestCollectLineSplittingMatchesUpstream(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "projects", "proj-a")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	lineA := collectLine("sess-a", "msg_a", "req_a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 5, 0, nil)
	lineB := collectLine("sess-a", "msg_b", "req_b", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 6, 0, nil)
	// CRLF line, unterminated tail, and an empty file next to it.
	if err := os.WriteFile(filepath.Join(dir, "a-crlf.jsonl"), []byte(lineA+"\r\n"+lineB), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "b-empty.jsonl"), nil, 0o644); err != nil {
		t.Fatal(err)
	}

	_, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	if got := numberField(t, reportTotals(t, collectReport(t, sessionsJSON)), "inputTokens"); got != 11 {
		t.Fatalf("totals inputTokens = %v, want 11 (CRLF line + unterminated tail)", got)
	}
}

// TestCollectStreamsLargeTranscript reads a transcript well past the 64 KiB
// bufio.Scanner limit to prove the reader is not Scanner-based, and past a
// single line of many MB.
func TestCollectStreamsLargeTranscript(t *testing.T) {
	root := t.TempDir()
	bigLine := collectLine("sess-a", "msg_big", "req_big", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 9, 0, nil)
	bigLine = strings.Replace(bigLine, `"usage":`, `"padding":"`+strings.Repeat("x", 200*1024)+`","usage":`, 1)
	path := writeTranscript(t, root, "proj-a", "sess-a", collectNow, bigLine)

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Size() <= 64*1024 {
		t.Fatalf("fixture is %d bytes, want more than a Scanner token", info.Size())
	}
	_, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	if got := reportTotals(t, collectReport(t, sessionsJSON))["inputTokens"]; got != float64(9) {
		t.Fatalf("totals inputTokens = %v, want 9", got)
	}
}

// TestCollectRejectsUnknownTimezone pins the zone check at the entry point.
// Without it an unloadable zone is only caught when --since sends the bound
// through the prune (PruneByMTime's pruneLocation); with no --since the reports
// silently fall back to UTC (sessionusage.FormatDate), so a typo would shift
// which day a midnight-adjacent row lands on without any error.
func TestCollectRejectsUnknownTimezone(t *testing.T) {
	root := t.TempDir()
	writeTranscript(t, root, "proj-a", "sess-a", collectNow,
		collectLine("sess-a", "msg_a", "req_a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 3, 4, nil))
	for name, since := range map[string]string{"without since": "", "with since": "2026-10-01"} {
		t.Run(name, func(t *testing.T) {
			if _, _, err := Collect(context.Background(), Options{
				Timezone: "Not/AZone", Since: since, Roots: collectRoots(root), Now: collectNow,
			}); err == nil {
				t.Fatalf("Collect accepted the unknown timezone Not/AZone")
			}
		})
	}
}

// TestCollectRejectsEmptyTimezone pins Options.Timezone's documented contract:
// the zero value is required, never treated as a fallback zone. Before this
// check the prune fell back to the system zone while the reports fell back to
// UTC, so the same collection could attribute a boundary row two ways.
func TestCollectRejectsEmptyTimezone(t *testing.T) {
	root := t.TempDir()
	writeTranscript(t, root, "proj-a", "sess-a", collectNow,
		collectLine("sess-a", "msg_a", "req_a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 3, 0, nil))
	for _, timezone := range []string{"", "   "} {
		if _, _, err := Collect(context.Background(), Options{
			Timezone: timezone, Roots: collectRoots(root), Now: collectNow,
		}); err == nil {
			t.Fatalf("Collect accepted the empty timezone %q", timezone)
		}
	}
}

// TestCollectRejectsInvalidDateBounds pins that --since/--until are validated
// before they reach the prune and the date filter. An invalid spelling used to
// pass through compactDateBound and drop every row, returning an empty report
// with no error; "all" was worse - it reached the lexical date compare and
// emptied the reports the same way.
func TestCollectRejectsInvalidDateBounds(t *testing.T) {
	root := t.TempDir()
	writeTranscript(t, root, "proj-a", "sess-a", collectNow,
		collectLine("sess-a", "msg_a", "req_a", "claude-sonnet-4-5", "2026-10-30T12:00:00.000Z", 7, 0, nil))

	run := func(t *testing.T, since, until string) (dailyInput, sessionInput float64, err error) {
		t.Helper()
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Since: since, Until: until, Roots: collectRoots(root), Now: collectNow,
		})
		if err != nil {
			return 0, 0, err
		}
		return numberField(t, reportTotals(t, collectReport(t, dailyJSON)), "inputTokens"),
			numberField(t, reportTotals(t, collectReport(t, sessionsJSON)), "inputTokens"), nil
	}

	t.Run("invalid since spelling", func(t *testing.T) {
		if _, _, err := run(t, "2026-09-25T00:00:00Z", ""); err == nil {
			t.Fatalf("Collect accepted the invalid --since bound 2026-09-25T00:00:00Z")
		}
	})

	t.Run("invalid until calendar date", func(t *testing.T) {
		if _, _, err := run(t, "", "20261032"); err == nil {
			t.Fatalf("Collect accepted the invalid --until bound 20261032")
		}
	})

	t.Run("reversed window", func(t *testing.T) {
		if _, _, err := run(t, "2026-10-30", "2026-10-01"); err == nil {
			t.Fatalf("Collect accepted a reversed --since/--until window")
		}
	})

	t.Run("all disables the since bound", func(t *testing.T) {
		dailyInput, sessionInput, err := run(t, "all", "")
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		if dailyInput != 7 || sessionInput != 7 {
			t.Fatalf(`totals = %v daily / %v session inputTokens, want 7/7 ("all" means no bound)`,
				dailyInput, sessionInput)
		}
	})

	t.Run("all is not accepted as an until bound", func(t *testing.T) {
		// Only --since has an "all" form: the shared validator refuses an
		// "all" upper bound (sessionusage.go:437-444), matching the
		// collector's TypeScript side.
		if _, _, err := run(t, "", "all"); err == nil {
			t.Fatalf(`Collect accepted Until: "all"`)
		}
	})
}

// TestCollectFullTieResolvesByFileOrder pins the one case the replacement
// ladder cannot decide. Two entries that tie on every rung - the sidechain flag,
// the token total and, for the daily chain, the cost - leave the first-seen
// survivor in place (lib.rs:198-212, daily.rs:582-601). ScanFiles sorts by full
// path, so "sess-tie-a" is added first and its split is the one reported;
// putting the other split in that name flips the survivor.
func TestCollectFullTieResolvesByFileOrder(t *testing.T) {
	const at = "2026-10-30T12:00:00.000Z"
	// Same serialized session id, message id, request id, timestamp, model and
	// reported cost; the token total is 12 either way, only the input/output
	// split differs. Pinning costUSD equal ties the daily chain's cost rung
	// (daily.rs:592-599) too, so the whole ladder falls through.
	reported := 1.5
	low := collectLine("tie-session", "msg_tie", "req_tie", "claude-sonnet-4-5", at, 12, 0, &reported)
	high := collectLine("tie-session", "msg_tie", "req_tie", "claude-sonnet-4-5", at, 0, 12, &reported)

	// collectTie writes firstContent to sess-tie-a.jsonl and secondContent to
	// sess-tie-b.jsonl, then returns the surviving daily and session splits.
	collectTie := func(t *testing.T, firstContent, secondContent string) (dailyInput, dailyOutput, sessionInput, sessionOutput float64) {
		t.Helper()
		root := t.TempDir()
		writeTranscript(t, root, "proj-a", "sess-tie-a", collectNow, firstContent)
		writeTranscript(t, root, "proj-a", "sess-tie-b", collectNow, secondContent)
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		daily := reportRows(t, collectReport(t, dailyJSON), "daily")
		sessions := reportRows(t, collectReport(t, sessionsJSON), "sessions")
		if len(daily) != 1 || len(sessions) != 1 {
			t.Fatalf("rows = %d daily / %d session, want 1/1 (a full tie collapses to one entry)", len(daily), len(sessions))
		}
		return numberField(t, daily[0], "inputTokens"), numberField(t, daily[0], "outputTokens"),
			numberField(t, sessions[0], "inputTokens"), numberField(t, sessions[0], "outputTokens")
	}

	// sess-tie-a sorts first, so its low-split line is the survivor.
	dailyIn, dailyOut, sessionIn, sessionOut := collectTie(t, low, high)
	if dailyIn != 12 || dailyOut != 0 || sessionIn != 12 || sessionOut != 0 {
		t.Fatalf("forward order: daily %v/%v session %v/%v, want 12/0 and 12/0 (sess-tie-a survives)",
			dailyIn, dailyOut, sessionIn, sessionOut)
	}

	// Swapping which split sits in each name flips the survivor: the line in
	// sess-tie-a is now the high split, and file order alone decides it.
	dailyIn, dailyOut, sessionIn, sessionOut = collectTie(t, high, low)
	if dailyIn != 0 || dailyOut != 12 || sessionIn != 0 || sessionOut != 12 {
		t.Fatalf("swapped names: daily %v/%v session %v/%v, want 0/12 and 0/12 (the first-sorting file holds the high split)",
			dailyIn, dailyOut, sessionIn, sessionOut)
	}
}

func TestCollectAppliesFastAndAliasDisplayNames(t *testing.T) {
	t.Setenv(modelAliasesEnv, "claude-fable-5=alias-fable")
	root := t.TempDir()
	at := "2026-10-30T12:00:00.000Z"
	line := `{"sessionId":"sess-a","timestamp":"` + at +
		`","message":{"id":"msg_f","model":"claude-fable-5","usage":{"input_tokens":10,"output_tokens":5,"speed":"fast"}}}`
	writeTranscript(t, root, "proj-a", "sess-a", collectNow, line)

	dailyJSON, _, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	daily := reportRows(t, collectReport(t, dailyJSON), "daily")
	if len(daily) != 1 {
		t.Fatalf("daily rows = %d, want 1", len(daily))
	}
	breakdowns := reportRows(t, daily[0], "modelBreakdowns")
	if len(breakdowns) != 1 {
		t.Fatalf("breakdowns = %d, want 1", len(breakdowns))
	}
	if got := breakdowns[0]["modelName"]; got != "alias-fable-fast" {
		t.Fatalf("modelName = %v, want alias-fable-fast", got)
	}
}

// The routing tests below pin the stage-2 injection point: every survivor class
// reaches routing.ResolveRound exactly once after dedupe, and the resolved
// model/display is written back before the reports read the entries.

const (
	routingTestEndpoint = "https://routing-claude.test"
	routingTestAlias    = "claude-routing-alias-5"
	routingTestTarget   = "claude-routing-target-5"
	routingTestUnpriced = "zzqxroutingunpricedmember"
	routingTestDate     = "2026-11-05"
	routingTestStamp    = "2026-11-05T10:00:00.000Z"
	routingTestBound    = "2026-11-04"
)

func routingTestOverrides() map[string]any {
	return map[string]any{
		routingTestAlias: map[string]any{
			"inputCostPerToken":           1e-4,
			"outputCostPerToken":          2e-4,
			"cacheCreationInputTokenCost": 3e-4,
			"cacheReadInputTokenCost":     4e-4,
			"fastMultiplier":              2.0,
		},
		routingTestTarget: map[string]any{
			"inputCostPerToken":           1e-5,
			"outputCostPerToken":          1e-4,
			"cacheCreationInputTokenCost": 3e-5,
			"cacheReadInputTokenCost":     4e-5,
			"fastMultiplier":              2.0,
		},
	}
}

func routingTestCorpus(t *testing.T, overrides map[string]any) *nativepricing.Corpus {
	t.Helper()
	corpus, err := nativepricing.LoadEmbeddedCorpus()
	if err != nil {
		t.Fatalf("LoadEmbeddedCorpus: %v", err)
	}
	corpus, err = corpus.WithCatalogueOverrides(overrides, nil)
	if err != nil {
		t.Fatalf("WithCatalogueOverrides: %v", err)
	}
	return &corpus
}

func routingTestState() *routing.State {
	state := &routing.State{}
	state.EnsureBucket(routingTestEndpoint)
	return state
}

func routingTestConfig(t *testing.T, state *routing.State, counters *routing.Diagnostics, overrides map[string]any, candidates func(string) []routing.Candidate) *routing.RoundConfig {
	t.Helper()
	return &routing.RoundConfig{
		Endpoint:        routingTestEndpoint,
		State:           state,
		Counters:        counters,
		Corpus:          routingTestCorpus(t, overrides),
		Candidates:      candidates,
		FrozenThrough:   routingTestBound,
		RoutingEnabled:  true,
		MarkerPresent:   true,
		LedgerAvailable: true,
		DecisionsMax:    100,
	}
}

func routingTestIdentity(t *testing.T, messageID, requestID, sessionID, timestamp string) string {
	t.Helper()
	parsed, ok := ParseTimestamp(timestamp)
	if !ok {
		t.Fatalf("ParseTimestamp(%q) failed", timestamp)
	}
	return routing.ExactIdentity(messageID, requestID, sessionID, parsed.UnixMilli())
}

func routingTestCount(t *testing.T, counters *routing.Diagnostics, name string, want int) {
	t.Helper()
	if got := counters.Counts[name]; got != want {
		t.Fatalf("counter %s = %d, want %d (all: %v)", name, got, want, counters.Counts)
	}
}

func routingTestBreakdowns(t *testing.T, row map[string]any) map[string]map[string]any {
	t.Helper()
	breakdowns := map[string]map[string]any{}
	for _, breakdown := range reportRows(t, row, "modelBreakdowns") {
		name, ok := breakdown["modelName"].(string)
		if !ok {
			t.Fatalf("modelName is %T, want a string", breakdown["modelName"])
		}
		if _, duplicate := breakdowns[name]; duplicate {
			t.Fatalf("duplicate breakdown for %q", name)
		}
		breakdowns[name] = breakdown
	}
	return breakdowns
}

// TestRoutingDedupeMemberIdentities pins the class member set: every entry the
// dedupe merged into one survivor contributes its exact identity, including a
// candidate that lost the replacement ladder and a survivor that was replaced.
func TestRoutingDedupeMemberIdentities(t *testing.T) {
	t.Run("merge accumulates every member identity", func(t *testing.T) {
		index := NewDedupe(DedupeDaily)
		ts := time.Date(2026, 11, 5, 10, 0, 0, 0, time.UTC)
		index.Add(Entry{
			Model: routingTestAlias, Timestamp: ts, SessionID: "sess-1",
			Usage: Usage{Input: 1, Output: 1},
		})
		parent := Entry{
			MessageID: "msg_parent", RequestID: "req-parent", SessionID: "sess-1",
			Model: routingTestAlias, Timestamp: ts, Usage: Usage{Input: 10, Output: 5},
		}
		index.Add(parent)
		replay := parent
		replay.RequestID = "req-replay"
		replay.Sidechain = true
		replay.Usage = Usage{Input: 8, Output: 4}
		index.Add(replay)

		if got := index.MemberIdentities(0); got != nil {
			t.Fatalf("empty-id entry members = %v, want nil", got)
		}
		got := index.MemberIdentities(1)
		want := []string{
			routing.ExactIdentity("msg_parent", "req-parent", "sess-1", ts.UnixMilli()),
			routing.ExactIdentity("msg_parent", "req-replay", "sess-1", ts.UnixMilli()),
		}
		sort.Strings(want)
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("members = %v, want %v", got, want)
		}
		got[0] = "tampered"
		if index.MemberIdentities(1)[0] == "tampered" {
			t.Fatalf("MemberIdentities returned the backing slice")
		}
		if index.MemberIdentities(-1) != nil || index.MemberIdentities(2) != nil {
			t.Fatalf("out-of-range MemberIdentities did not return nil")
		}
	})

	t.Run("replacement keeps the replaced member", func(t *testing.T) {
		index := NewDedupe(DedupeDaily)
		ts := time.Date(2026, 11, 5, 10, 0, 0, 0, time.UTC)
		index.Add(Entry{
			MessageID: "msg_swap", RequestID: "req-side", SessionID: "sess-1",
			Model: routingTestAlias, Timestamp: ts, Sidechain: true,
			Usage: Usage{Input: 1, Output: 1},
		})
		index.Add(Entry{
			MessageID: "msg_swap", RequestID: "req-main", SessionID: "sess-1",
			Model: routingTestTarget, Timestamp: ts, Usage: Usage{Input: 20, Output: 10},
		})
		entries := index.Entries()
		if len(entries) != 1 || entries[0].RequestID != "req-main" {
			t.Fatalf("survivor = %+v, want req-main", entries)
		}
		want := []string{
			routing.ExactIdentity("msg_swap", "req-side", "sess-1", ts.UnixMilli()),
			routing.ExactIdentity("msg_swap", "req-main", "sess-1", ts.UnixMilli()),
		}
		sort.Strings(want)
		if got := index.MemberIdentities(0); !reflect.DeepEqual(got, want) {
			t.Fatalf("members = %v, want %v", got, want)
		}
	})
}

// TestRoutingWritesModelCostAndDisplay is the unit-level contract of the
// injection: a renamed survivor carries the raw target, the recomputed price
// and the frozen display; a skipped class keeps the alias and counts no-msgid.
func TestRoutingWritesModelCostAndDisplay(t *testing.T) {
	t.Setenv(modelAliasesEnv, "")
	overrides := routingTestOverrides()
	cost, err := NewCostFunc(overrides, nil, nativepricing.ModeAuto)
	if err != nil {
		t.Fatalf("NewCostFunc: %v", err)
	}
	state := routingTestState()
	counters := routing.NewDiagnostics()
	var asked []string
	answers := map[string][]routing.Candidate{
		"msg_renamed":  {{Ledger: routing.LedgerMagpie, Model: routingTestTarget}},
		"msg_unpriced": {{Ledger: routing.LedgerMagpie, Model: routingTestUnpriced}},
	}
	cfg := routingTestConfig(t, state, counters, overrides, func(messageID string) []routing.Candidate {
		asked = append(asked, messageID)
		return answers[messageID]
	})

	ts := time.Date(2026, 11, 5, 10, 0, 0, 0, time.UTC)
	index := NewDedupe(DedupeDaily)
	for _, entry := range []Entry{
		{MessageID: "msg_renamed", RequestID: "req_renamed", SessionID: "sess-1", Model: routingTestAlias, Timestamp: ts, Usage: Usage{Input: 1_000_000, Output: 2_000_000}},
		{MessageID: "msg_unpriced", RequestID: "req_unpriced", SessionID: "sess-1", Model: routingTestAlias, Timestamp: ts, Usage: Usage{Input: 1_000_000}},
		{MessageID: "", SessionID: "sess-1", Model: routingTestAlias, Timestamp: ts, Usage: Usage{Input: 7, Output: 3}},
	} {
		entry.PathSessionID = "path-sess"
		entry.Cost, entry.MissingPricing = cost(entry.Model, entry.Usage, entry.Timestamp)
		index.Add(entry)
	}
	unrouted := index.Entries()

	rounds := 0
	originalResolveRound := resolveRound
	resolveRound = func(classes []routing.Class, displayOf func(string, bool) string, cfg routing.RoundConfig) []routing.Resolved {
		rounds++
		return routing.ResolveRound(classes, displayOf, cfg)
	}
	t.Cleanup(func() { resolveRound = originalResolveRound })

	got := applyRouting(index.Entries(), index, cost, claudedisplay.RawDisplayName, "UTC", "", "", *cfg, nil)
	if rounds != 1 {
		t.Fatalf("ResolveRound calls = %d, want 1", rounds)
	}
	if len(got) != 3 {
		t.Fatalf("entries = %d, want 3", len(got))
	}

	if got[0].Model != routingTestTarget || got[0].DisplayOverride != routingTestTarget {
		t.Fatalf("renamed entry = model %q display %q, want %q/%q",
			got[0].Model, got[0].DisplayOverride, routingTestTarget, routingTestTarget)
	}
	if got[0].MissingPricing {
		t.Fatalf("renamed entry is missing pricing, want the target priced")
	}
	const renamedCost = 1_000_000*1e-5 + 2_000_000*1e-4
	if math.Abs(got[0].Cost-renamedCost) > 1e-9 {
		t.Fatalf("renamed cost = %v, want %v", got[0].Cost, renamedCost)
	}

	if got[1].Model != routingTestUnpriced || got[1].DisplayOverride != routingTestUnpriced {
		t.Fatalf("unpriced entry = model %q display %q, want %q/%q",
			got[1].Model, got[1].DisplayOverride, routingTestUnpriced, routingTestUnpriced)
	}
	if !got[1].MissingPricing || got[1].Cost != 0 {
		t.Fatalf("unpriced entry = cost %v missing %v, want 0/true", got[1].Cost, got[1].MissingPricing)
	}

	if got[2].MessageID != "" || got[2].Model != routingTestAlias || got[2].DisplayOverride != "" {
		t.Fatalf("missing-id entry = %+v, want the untouched alias", got[2])
	}
	if got[2].Cost != unrouted[2].Cost || got[2].MissingPricing != unrouted[2].MissingPricing {
		t.Fatalf("missing-id entry was repriced: %v/%v -> %v/%v",
			unrouted[2].Cost, unrouted[2].MissingPricing, got[2].Cost, got[2].MissingPricing)
	}

	if !reflect.DeepEqual(asked, []string{"msg_renamed", "msg_unpriced"}) {
		t.Fatalf("candidate lookups = %v, want the two classes in order", asked)
	}
	routingTestCount(t, counters, routing.CounterNoMsgID, 1)
	routingTestCount(t, counters, routing.CounterRenamed, 2)
	routingTestCount(t, counters, routing.CounterPricedToUnpriced, 1)
	renamedIdentity := routingTestIdentity(t, "msg_renamed", "req_renamed", "sess-1", routingTestStamp)
	if decision, ok := state.Decision(routingTestEndpoint, routingTestDate, renamedIdentity); !ok ||
		decision != (routing.Decision{Model: routingTestTarget, Display: routingTestTarget}) {
		t.Fatalf("decision = %+v (%v), want the target for both names", decision, ok)
	}
}

// TestRoutingWrapperCarrierAndReadOnlySession is spec L174's daily-only wrapper
// carrier: the daily chain decides the direct line, and the session chain,
// which cannot see the wrapper, must replay that decision instead of pinning
// its lone class back to the alias.
func TestRoutingWrapperCarrierAndReadOnlySession(t *testing.T) {
	t.Setenv(modelAliasesEnv, "")
	overrides := routingTestOverrides()
	root := t.TempDir()
	inner := `{"timestamp":"` + routingTestStamp + `","requestId":"req_wrap","message":{"id":"msg_wrap","model":"` +
		routingTestAlias + `","usage":{"input_tokens":40,"output_tokens":2}}}`
	wrapper := dailyWrapperLine(inner)
	direct := collectLine("sess-a", "msg_direct", "req_direct", routingTestAlias, routingTestStamp, 10, 5, nil)
	writeTranscript(t, root, "proj-a", "sess-a", collectNow, wrapper, direct)

	state := routingTestState()
	state.AddDelivered(routingTestEndpoint, routingTestDate, "claude-code", routingTestAlias)
	counters := routing.NewDiagnostics()
	var asked []string
	answers := map[string][]routing.Candidate{
		"msg_direct": {{Ledger: routing.LedgerMagpie, Model: routingTestTarget}},
	}
	cfg := routingTestConfig(t, state, counters, overrides, func(messageID string) []routing.Candidate {
		asked = append(asked, messageID)
		return answers[messageID]
	})

	var rounds []routing.RoundConfig
	originalResolveRound := resolveRound
	resolveRound = func(classes []routing.Class, displayOf func(string, bool) string, cfg routing.RoundConfig) []routing.Resolved {
		rounds = append(rounds, cfg)
		return routing.ResolveRound(classes, displayOf, cfg)
	}
	t.Cleanup(func() { resolveRound = originalResolveRound })

	dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Overrides: overrides, Routing: cfg, Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	if len(rounds) != 2 {
		t.Fatalf("ResolveRound calls = %d, want the daily round and the read-only session round", len(rounds))
	}
	if rounds[0].ReadOnly {
		t.Fatalf("the daily round ran read-only")
	}
	if !rounds[1].ReadOnly {
		t.Fatalf("the session round ran writable")
	}
	if !reflect.DeepEqual(asked, []string{"msg_wrap", "msg_direct"}) {
		t.Fatalf("candidate lookups = %v, want only the daily chain's two classes", asked)
	}

	bucket := state.DecisionsByEndpoint[routingTestEndpoint][routingTestDate]
	directIdentity := routingTestIdentity(t, "msg_direct", "req_direct", "sess-a", routingTestStamp)
	wantDecision := routing.Decision{Model: routingTestTarget, Display: routingTestTarget}
	if len(bucket) != 1 || bucket[directIdentity] != wantDecision {
		t.Fatalf("decisions = %v, want only %q -> %+v", bucket, directIdentity, wantDecision)
	}

	daily := reportRows(t, collectReport(t, dailyJSON), "daily")
	if len(daily) != 1 || daily[0]["date"] != routingTestDate {
		t.Fatalf("daily rows = %v, want one row on %s", daily, routingTestDate)
	}
	dailyBreakdowns := routingTestBreakdowns(t, daily[0])
	if got := numberField(t, dailyBreakdowns[routingTestAlias], "inputTokens"); got != 40 {
		t.Fatalf("daily alias input = %v, want 40 (the wrapper carrier)", got)
	}
	if got := numberField(t, dailyBreakdowns[routingTestTarget], "inputTokens"); got != 10 {
		t.Fatalf("daily target input = %v, want 10 (the direct line)", got)
	}

	sessions := reportRows(t, collectReport(t, sessionsJSON), "sessions")
	if len(sessions) != 1 {
		t.Fatalf("session rows = %d, want 1", len(sessions))
	}
	sessionBreakdowns := routingTestBreakdowns(t, sessions[0])
	if _, ok := sessionBreakdowns[routingTestAlias]; ok {
		t.Fatalf("session breakdown kept the alias key: %v", sessionBreakdowns)
	}
	if got := numberField(t, sessionBreakdowns[routingTestTarget], "inputTokens"); got != 10 {
		t.Fatalf("session target input = %v, want 10", got)
	}

	routingTestCount(t, counters, routing.CounterRenamed, 1)
	routingTestCount(t, counters, routing.CounterPinned, 0)
	routingTestCount(t, counters, routing.CounterPinnedOrphan, 0)
	routingTestCount(t, counters, routing.CounterOrphanSkipped, 0)
	routingTestCount(t, counters, routing.CounterNoMsgID, 0)
}

// TestRoutingSkipsOutOfWindowClasses pins the other half of spec L174: classes
// outside --since/--until never reach the resolver, so they cannot book a
// decision, call the ledger or act as a carrier.
func TestRoutingSkipsOutOfWindowClasses(t *testing.T) {
	t.Setenv(modelAliasesEnv, "")
	overrides := routingTestOverrides()
	root := t.TempDir()
	writeTranscript(t, root, "proj-a", "sess-a", collectNow,
		collectLine("sess-a", "msg_out_low", "req_out_low", routingTestAlias, "2026-11-03T10:00:00.000Z", 300, 0, nil),
		collectLine("sess-a", "msg_in_low", "req_in_low", routingTestAlias, "2026-11-04T10:00:00.000Z", 30, 0, nil),
		collectLine("sess-a", "msg_in_high", "req_in_high", routingTestAlias, routingTestStamp, 20, 0, nil),
		collectLine("sess-a", "msg_out_high", "req_out_high", routingTestAlias, "2026-11-06T10:00:00.000Z", 500, 0, nil),
	)

	state := routingTestState()
	counters := routing.NewDiagnostics()
	var asked []string
	cfg := routingTestConfig(t, state, counters, overrides, func(messageID string) []routing.Candidate {
		asked = append(asked, messageID)
		return []routing.Candidate{{Ledger: routing.LedgerMagpie, Model: routingTestTarget}}
	})
	// This case is about the date window, not the frozen bound: keep the bound
	// below every window date so the 2026-11-04 class is resolvable.
	cfg.FrozenThrough = "2026-11-03"

	dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Since: "2026-11-04", Until: "2026-11-05",
		Roots: collectRoots(root), Overrides: overrides, Routing: cfg, Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	if !reflect.DeepEqual(asked, []string{"msg_in_low", "msg_in_high"}) {
		t.Fatalf("candidate lookups = %v, want the two in-window classes", asked)
	}

	days := state.DecisionsByEndpoint[routingTestEndpoint]
	if len(days["2026-11-03"]) != 0 || len(days["2026-11-06"]) != 0 {
		t.Fatalf("decisions booked outside the window: %v", days)
	}
	for _, tc := range []struct {
		date, messageID, requestID, timestamp string
	}{
		{"2026-11-04", "msg_in_low", "req_in_low", "2026-11-04T10:00:00.000Z"},
		{"2026-11-05", "msg_in_high", "req_in_high", routingTestStamp},
	} {
		identity := routingTestIdentity(t, tc.messageID, tc.requestID, "sess-a", tc.timestamp)
		if decision, ok := state.Decision(routingTestEndpoint, tc.date, identity); !ok ||
			decision != (routing.Decision{Model: routingTestTarget, Display: routingTestTarget}) {
			t.Fatalf("decision for %s = %+v (%v), want the target", tc.date, decision, ok)
		}
	}
	routingTestCount(t, counters, routing.CounterRenamed, 2)
	routingTestCount(t, counters, routing.CounterBelowBound, 0)

	daily := reportRows(t, collectReport(t, dailyJSON), "daily")
	if len(daily) != 2 || daily[0]["date"] != "2026-11-04" || daily[1]["date"] != "2026-11-05" {
		t.Fatalf("daily rows = %v, want only 2026-11-04 and 2026-11-05", daily)
	}
	sessions := reportRows(t, collectReport(t, sessionsJSON), "sessions")
	if len(sessions) != 1 {
		t.Fatalf("session rows = %d, want 1", len(sessions))
	}
	sessionBreakdowns := routingTestBreakdowns(t, sessions[0])
	if got := numberField(t, sessionBreakdowns[routingTestTarget], "inputTokens"); got != 50 {
		t.Fatalf("session target input = %v, want 50", got)
	}
}

// TestRoutingEmptyAndMissingMessageID separates the two shapes spec L185 names:
// a present-but-empty message.id drops the whole line, while a missing field is
// retained unindexed, stays on the alias and counts no-msgid.
func TestRoutingEmptyAndMissingMessageID(t *testing.T) {
	t.Setenv(modelAliasesEnv, "")
	overrides := routingTestOverrides()

	collect := func(t *testing.T, line string) (dailyJSON, sessionsJSON []byte, state *routing.State, counters *routing.Diagnostics, asked []string) {
		t.Helper()
		root := t.TempDir()
		writeTranscript(t, root, "proj-a", "sess-a", collectNow, line)
		state = routingTestState()
		counters = routing.NewDiagnostics()
		cfg := routingTestConfig(t, state, counters, overrides, func(messageID string) []routing.Candidate {
			asked = append(asked, messageID)
			return []routing.Candidate{{Ledger: routing.LedgerMagpie, Model: routingTestTarget}}
		})
		dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: collectRoots(root), Overrides: overrides, Routing: cfg, Now: collectNow,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		return dailyJSON, sessionsJSON, state, counters, asked
	}

	t.Run("present empty message.id drops the line", func(t *testing.T) {
		line := `{"sessionId":"sess-a","timestamp":"` + routingTestStamp +
			`","requestId":"req_empty","message":{"id":"","model":"` + routingTestAlias +
			`","usage":{"input_tokens":10,"output_tokens":5}}}`
		dailyJSON, sessionsJSON, state, counters, asked := collect(t, line)
		assertEmptyReports(t, dailyJSON, sessionsJSON)
		if len(asked) != 0 || state.DecisionCount() != 0 {
			t.Fatalf("empty id produced work: asked=%v decisions=%d", asked, state.DecisionCount())
		}
		routingTestCount(t, counters, routing.CounterNoMsgID, 0)
	})

	t.Run("missing message.id stays on the alias", func(t *testing.T) {
		line := `{"sessionId":"sess-a","timestamp":"` + routingTestStamp +
			`","requestId":"req_missing","message":{"model":"` + routingTestAlias +
			`","usage":{"input_tokens":10,"output_tokens":5}}}`
		dailyJSON, sessionsJSON, state, counters, asked := collect(t, line)
		if len(asked) != 0 || state.DecisionCount() != 0 {
			t.Fatalf("missing id produced work: asked=%v decisions=%d", asked, state.DecisionCount())
		}
		routingTestCount(t, counters, routing.CounterNoMsgID, 1)
		routingTestCount(t, counters, routing.CounterRenamed, 0)
		for name, document := range map[string][]byte{"daily": dailyJSON, "sessions": sessionsJSON} {
			rows := reportRows(t, collectReport(t, document), name)
			if len(rows) != 1 {
				t.Fatalf("%s rows = %d, want 1", name, len(rows))
			}
			breakdowns := routingTestBreakdowns(t, rows[0])
			if got := numberField(t, breakdowns[routingTestAlias], "inputTokens"); got != 10 {
				t.Fatalf("%s alias input = %v, want 10", name, got)
			}
		}
	})

	t.Run("missing model is retained without a breakdown", func(t *testing.T) {
		line := `{"sessionId":"sess-a","timestamp":"` + routingTestStamp +
			`","requestId":"req_nomodel","message":{"id":"msg_nomodel","usage":{"input_tokens":10,"output_tokens":5}}}`
		dailyJSON, sessionsJSON, state, counters, asked := collect(t, line)
		if len(asked) != 0 || state.DecisionCount() != 0 {
			t.Fatalf("missing model produced work: asked=%v decisions=%d", asked, state.DecisionCount())
		}
		routingTestCount(t, counters, routing.CounterNoMsgID, 0)
		for name, document := range map[string][]byte{"daily": dailyJSON, "sessions": sessionsJSON} {
			rows := reportRows(t, collectReport(t, document), name)
			if len(rows) != 1 {
				t.Fatalf("%s rows = %d, want 1", name, len(rows))
			}
			if got := numberField(t, rows[0], "inputTokens"); got != 10 {
				t.Fatalf("%s input = %v, want 10", name, got)
			}
			if got := len(reportRows(t, rows[0], "modelBreakdowns")); got != 0 {
				t.Fatalf("%s breakdowns = %d, want 0 for a model-less row", name, got)
			}
		}
	})
}

// TestRoutingFastTierAndAlias runs the same fast/alias normalization on both
// names: the class display is the alias plus "-fast", and the renamed raw target
// is displayed through the same rule and priced with the fast multiplier.
func TestRoutingFastTierAndAlias(t *testing.T) {
	const (
		aliasDisplay  = "claude-routing-alias-display"
		targetDisplay = "claude-routing-target-display"
	)
	t.Setenv(modelAliasesEnv, routingTestAlias+"="+aliasDisplay+","+routingTestTarget+"="+targetDisplay)
	overrides := routingTestOverrides()
	root := t.TempDir()
	line := `{"sessionId":"sess-a","timestamp":"` + routingTestStamp +
		`","requestId":"req_fast","message":{"id":"msg_fast","model":"` + routingTestAlias +
		`","usage":{"input_tokens":1000000,"output_tokens":500000,"speed":"fast"}}}`
	writeTranscript(t, root, "proj-a", "sess-a", collectNow, line)

	state := routingTestState()
	counters := routing.NewDiagnostics()
	var asked []string
	cfg := routingTestConfig(t, state, counters, overrides, func(messageID string) []routing.Candidate {
		asked = append(asked, messageID)
		return []routing.Candidate{{Ledger: routing.LedgerMagpie, Model: routingTestTarget}}
	})
	var displayRaw []string
	var displayFast []bool
	dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Overrides: overrides, Routing: cfg,
		RoutingDisplayOf: func(raw string, fast bool) string {
			displayRaw = append(displayRaw, raw)
			displayFast = append(displayFast, fast)
			return claudedisplay.RawDisplayName(raw, fast)
		},
		Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	if !reflect.DeepEqual(asked, []string{"msg_fast"}) {
		t.Fatalf("candidate lookups = %v, want one daily class", asked)
	}
	if len(displayRaw) != 1 || displayRaw[0] != routingTestTarget || !displayFast[0] {
		t.Fatalf("displayOf calls = %v/%v, want the target with fast=true", displayRaw, displayFast)
	}

	wantDisplay := targetDisplay + "-fast"
	fastIdentity := routingTestIdentity(t, "msg_fast", "req_fast", "sess-a", routingTestStamp)
	if decision, ok := state.Decision(routingTestEndpoint, routingTestDate, fastIdentity); !ok ||
		decision != (routing.Decision{Model: routingTestTarget, Display: wantDisplay}) {
		t.Fatalf("decision = %+v (%v), want %q/%q", decision, ok, routingTestTarget, wantDisplay)
	}
	const wantCost = (1_000_000*1e-5 + 500_000*1e-4) * 2.0
	for name, document := range map[string][]byte{"daily": dailyJSON, "sessions": sessionsJSON} {
		rows := reportRows(t, collectReport(t, document), name)
		if len(rows) != 1 {
			t.Fatalf("%s rows = %d, want 1", name, len(rows))
		}
		breakdowns := routingTestBreakdowns(t, rows[0])
		if len(breakdowns) != 1 || breakdowns[wantDisplay] == nil {
			t.Fatalf("%s breakdowns = %v, want only %q", name, breakdowns, wantDisplay)
		}
		if got := numberField(t, breakdowns[wantDisplay], "cost"); math.Abs(got-wantCost) > 1e-9 {
			t.Fatalf("%s cost = %v, want %v (target rate times the fast multiplier)", name, got, wantCost)
		}
	}
	routingTestCount(t, counters, routing.CounterRenamed, 1)
	routingTestCount(t, counters, routing.CounterBelowBound, 0)
}

// TestRoutingAnchorIsDeterministicAcrossScanOrder pins the class sort key: when
// the alias group spans two sessions, the same class is pinned no matter which
// file the scan visits first.
func TestRoutingAnchorIsDeterministicAcrossScanOrder(t *testing.T) {
	t.Setenv(modelAliasesEnv, "")
	overrides := routingTestOverrides()

	run := func(t *testing.T, aaaFirst bool) (map[string]routing.Decision, map[string]float64, []string, *routing.Diagnostics) {
		t.Helper()
		root := t.TempDir()
		write := func(session, messageID, requestID string, tokens int64) {
			writeTranscript(t, root, "proj-a", session, collectNow,
				collectLine("sess-shared", messageID, requestID, routingTestAlias, routingTestStamp, tokens, 0, nil))
		}
		if aaaFirst {
			write("sess-a", "msg_aaa", "req_aaa", 100)
			write("sess-b", "msg_zzz", "req_zzz", 7)
		} else {
			write("sess-a", "msg_zzz", "req_zzz", 7)
			write("sess-b", "msg_aaa", "req_aaa", 100)
		}

		state := routingTestState()
		state.AddDelivered(routingTestEndpoint, routingTestDate, "claude-code", routingTestAlias)
		counters := routing.NewDiagnostics()
		var asked []string
		cfg := routingTestConfig(t, state, counters, overrides, func(messageID string) []routing.Candidate {
			asked = append(asked, messageID)
			return []routing.Candidate{{Ledger: routing.LedgerMagpie, Model: routingTestTarget}}
		})
		dailyJSON, _, err := Collect(context.Background(), Options{
			Timezone: "UTC", Roots: collectRoots(root), Overrides: overrides, Routing: cfg, Now: collectNow,
		})
		if err != nil {
			t.Fatalf("Collect: %v", err)
		}
		daily := reportRows(t, collectReport(t, dailyJSON), "daily")
		if len(daily) != 1 {
			t.Fatalf("daily rows = %d, want 1", len(daily))
		}
		tokens := map[string]float64{}
		for name, breakdown := range routingTestBreakdowns(t, daily[0]) {
			tokens[name] = numberField(t, breakdown, "inputTokens")
		}
		bucket := map[string]routing.Decision{}
		for identity, decision := range state.DecisionsByEndpoint[routingTestEndpoint][routingTestDate] {
			bucket[identity] = decision
		}
		return bucket, tokens, asked, counters
	}

	bucketA, tokensA, askedA, countersA := run(t, true)
	bucketZ, tokensZ, askedZ, countersZ := run(t, false)
	if !reflect.DeepEqual(askedA, []string{"msg_aaa", "msg_zzz"}) {
		t.Fatalf("aaa-first scan order = %v", askedA)
	}
	if !reflect.DeepEqual(askedZ, []string{"msg_zzz", "msg_aaa"}) {
		t.Fatalf("zzz-first scan order = %v", askedZ)
	}

	identityA := routingTestIdentity(t, "msg_aaa", "req_aaa", "sess-shared", routingTestStamp)
	identityZ := routingTestIdentity(t, "msg_zzz", "req_zzz", "sess-shared", routingTestStamp)
	want := map[string]routing.Decision{
		identityA: {Model: routingTestAlias, Display: routingTestAlias},
		identityZ: {Model: routingTestTarget, Display: routingTestTarget},
	}
	if !reflect.DeepEqual(bucketA, want) {
		t.Fatalf("aaa-first decisions = %v, want %v", bucketA, want)
	}
	if !reflect.DeepEqual(bucketZ, want) {
		t.Fatalf("zzz-first decisions = %v, want %v", bucketZ, want)
	}
	if !reflect.DeepEqual(tokensA, tokensZ) {
		t.Fatalf("daily tokens depend on scan order: %v vs %v", tokensA, tokensZ)
	}
	if tokensA[routingTestAlias] != 100 || tokensA[routingTestTarget] != 7 {
		t.Fatalf("daily tokens = %v, want 100 alias / 7 target", tokensA)
	}
	for _, counters := range []*routing.Diagnostics{countersA, countersZ} {
		routingTestCount(t, counters, routing.CounterRenamed, 1)
		routingTestCount(t, counters, routing.CounterPinned, 1)
		routingTestCount(t, counters, routing.CounterPinnedOrphan, 0)
		routingTestCount(t, counters, routing.CounterOrphanSkipped, 0)
	}
}

// TestRoutingReadOnlyReplaysWithoutWriting pins the preview path: an existing
// decision is replayed into both chains, while an unbooked class stays on the
// alias and the ledger is never consulted.
func TestRoutingReadOnlyReplaysWithoutWriting(t *testing.T) {
	t.Setenv(modelAliasesEnv, "")
	overrides := routingTestOverrides()
	root := t.TempDir()
	known := collectLine("sess-a", "msg_known", "req_known", routingTestAlias, routingTestStamp, 10, 5, nil)
	fresh := collectLine("sess-a", "msg_fresh", "req_fresh", routingTestAlias, routingTestStamp, 20, 5, nil)
	writeTranscript(t, root, "proj-a", "sess-a", collectNow, known, fresh)

	state := routingTestState()
	knownIdentity := routingTestIdentity(t, "msg_known", "req_known", "sess-a", routingTestStamp)
	if !state.SetDecision(routingTestEndpoint, routingTestDate, knownIdentity,
		routing.Decision{Model: routingTestTarget, Display: routingTestTarget}) {
		t.Fatalf("SetDecision rejected the known identity")
	}
	counters := routing.NewDiagnostics()
	var asked []string
	cfg := routingTestConfig(t, state, counters, overrides, func(messageID string) []routing.Candidate {
		asked = append(asked, messageID)
		return []routing.Candidate{{Ledger: routing.LedgerMagpie, Model: routingTestTarget}}
	})
	cfg.ReadOnly = true

	dailyJSON, sessionsJSON, err := Collect(context.Background(), Options{
		Timezone: "UTC", Roots: collectRoots(root), Overrides: overrides, Routing: cfg, Now: collectNow,
	})
	if err != nil {
		t.Fatalf("Collect: %v", err)
	}
	if len(asked) != 0 {
		t.Fatalf("read-only run consulted the ledger: %v", asked)
	}
	if len(counters.Counts) != 0 {
		t.Fatalf("read-only run counted: %v", counters.Counts)
	}
	if state.DecisionCount() != 1 {
		t.Fatalf("decision count = %d, want the one pre-existing decision", state.DecisionCount())
	}
	if decision, ok := state.Decision(routingTestEndpoint, routingTestDate, knownIdentity); !ok ||
		decision != (routing.Decision{Model: routingTestTarget, Display: routingTestTarget}) {
		t.Fatalf("known decision changed to %+v (%v)", decision, ok)
	}

	for name, document := range map[string][]byte{"daily": dailyJSON, "sessions": sessionsJSON} {
		rows := reportRows(t, collectReport(t, document), name)
		if len(rows) != 1 {
			t.Fatalf("%s rows = %d, want 1", name, len(rows))
		}
		breakdowns := routingTestBreakdowns(t, rows[0])
		if got := numberField(t, breakdowns[routingTestTarget], "inputTokens"); got != 10 {
			t.Fatalf("%s replay input = %v, want 10", name, got)
		}
		if got := numberField(t, breakdowns[routingTestAlias], "inputTokens"); got != 20 {
			t.Fatalf("%s unbooked input = %v, want 20", name, got)
		}
	}
}
