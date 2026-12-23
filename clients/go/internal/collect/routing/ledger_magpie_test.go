package routing_test

import (
	"compress/gzip"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
)

// The stage-1 magpie loader is a read-only bypass: it turns the gateway's own
// usage ledger into a `response_id -> candidate` index plus the counters that
// decide whether stage 2 is worth turning on. These fixtures follow the real
// ledger shape, measured on a live install: `t` is an RFC3339 instant with a
// zone offset, the json tags are `req`/`served`/`response_id`, `source` and
// `via` only appear on rows that must be dropped, and rows are NOT ordered by
// `t` (concurrent writes interleave), so a date window cannot stop a scan early.

type ledgerRow map[string]any

// ledgerTime renders a ledger `t` value the way magpie writes it.
func ledgerTime(at time.Time) string { return at.Format(time.RFC3339Nano) }

// baseRow is one clean joinable row: a proxied Anthropic call that answered 200
// with tokens and a real msg_ id.
func baseRow(at time.Time, responseID, requested, model, served string) ledgerRow {
	return ledgerRow{
		"t":           ledgerTime(at),
		"agent":       "claude",
		"provider":    "uplink",
		"req":         requested,
		"model":       model,
		"served":      served,
		"response_id": responseID,
		"in":          1000,
		"out":         200,
		"cache_read":  4000,
		"cache_write": 500,
		"status":      200,
	}
}

// privateFields decorates a row with every field the design forbids parsing.
// Each carries a sentinel so a test can prove the value reaches neither the
// returned index nor the diagnostics file.
func privateFields(row ledgerRow) ledgerRow {
	row["session"] = "SENTINEL-session-8f2c"
	row["native_session"] = "SENTINEL-native-session-1e4a"
	row["rid"] = "SENTINEL-rid-7b3d"
	row["route_id"] = 1766
	row["credits"] = 9.75
	row["effort"] = "SENTINEL-effort"
	row["asked_effort"] = "SENTINEL-asked-effort"
	row["tier_plan"] = "SENTINEL-tier-plan"
	row["flow_ms"] = 12
	row["kind"] = "SENTINEL-kind"
	row["millis"] = 3456
	row["ttft_ms"] = 789
	row["host"] = "SENTINEL-host.example as SENTINEL-account@mail.example"
	row["providerAccount"] = "SENTINEL-provider-account@mail.example"
	row["client_ip"] = "203.0.113.7"
	row["client_fwd"] = "203.0.113.8, 203.0.113.9"
	row["err"] = "SENTINEL-upstream-body-quota-exhausted"
	return row
}

// magpieFixture lays out one config directory.
type magpieFixture struct {
	home string
	root string
	// volumes maps an archive file name (with or without .gz) to whole lines.
	volumes map[string][]string
	// active is usage.jsonl.
	active []string
	// omitActive reproduces the rotation window: the rename into the archive
	// happened and the new empty usage.jsonl does not exist yet.
	omitActive bool
	// truncateActive leaves the last active line without its newline, which is
	// the normal state of a file magpie is still writing.
	truncateActive bool
}

func newFixture(t *testing.T) *magpieFixture {
	t.Helper()
	home := t.TempDir()
	return &magpieFixture{home: home, root: filepath.Join(home, ".config", "magpie"),
		volumes: map[string][]string{}}
}

func (f *magpieFixture) write(t *testing.T) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(f.root, "usage-archive"), 0o700); err != nil {
		t.Fatalf("mkdir archive: %v", err)
	}
	for name, volumeLines := range f.volumes {
		path := filepath.Join(f.root, "usage-archive", name)
		payload := stagedPayload(t, volumeLines, true)
		if !strings.HasSuffix(name, ".gz") {
			if err := os.WriteFile(path, payload, 0o600); err != nil {
				t.Fatalf("write volume %s: %v", name, err)
			}
			continue
		}
		file, err := os.Create(path)
		if err != nil {
			t.Fatalf("create gz volume: %v", err)
		}
		writer := gzip.NewWriter(file)
		if _, err := writer.Write(payload); err != nil {
			t.Fatalf("write gz volume: %v", err)
		}
		if err := writer.Close(); err != nil {
			t.Fatalf("close gz volume: %v", err)
		}
		if err := file.Close(); err != nil {
			t.Fatalf("close gz file: %v", err)
		}
	}
	if f.omitActive {
		return
	}
	if err := os.WriteFile(filepath.Join(f.root, "usage.jsonl"),
		stagedPayload(t, f.active, !f.truncateActive), 0o600); err != nil {
		t.Fatalf("write active file: %v", err)
	}
}

// stagedPayload joins fixture lines into stream bytes.
func stagedPayload(t *testing.T, payloadLines []string, terminate bool) []byte {
	t.Helper()
	if len(payloadLines) == 0 {
		return nil
	}
	text := strings.Join(payloadLines, "\n")
	if terminate {
		text += "\n"
	}
	return []byte(text)
}

func lines(rows ...ledgerRow) []string {
	out := make([]string, 0, len(rows))
	for _, row := range rows {
		data, err := json.Marshal(row)
		if err != nil {
			// A fixture that cannot marshal is a test bug, not a ledger state.
			panic(err)
		}
		out = append(out, string(data))
	}
	return out
}

func loadOptions(f *magpieFixture) routing.LoadOptions {
	return routing.LoadOptions{
		HomeDir:        f.home,
		Env:            func(string) string { return "" },
		EndpointOrigin: "https://tokenboard.example",
		StateDir:       filepath.Join(f.home, ".tokenboard"),
		Now:            time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC),
		LedgerBudget:   5 * time.Second,
	}
}

// TestLoadMagpieIndexAndCounts is the whole stage-1 fixture: a gz volume, a
// plaintext volume preferred over its .gz twin, every filter, an ambiguous id,
// an over-long name, a missing `req`, and an alias agent spelling that must
// still be indexed.
func TestLoadMagpieIndexAndCounts(t *testing.T) {
	f := newFixture(t)
	day1 := time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC)
	day2 := time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)

	// Volume 1 is gzip only, and its second row carries every forbidden field.
	f.volumes["usage-000001.jsonl.gz"] = lines(
		baseRow(day1, "msg_aaa", "group/auto-dfmodel", "deepseek-v4-1-flash", "DeepSeek-V4.1-Flash-261017"),
		privateFields(noReqRow(day1, "msg_bbb", "claude-sonnet-4-5")),
	)
	// Volume 2 exists as plaintext and as .gz. The plaintext is the batch that
	// was archived before gzip ran, so the .gz twin must not add its rows twice.
	f.volumes["usage-000002.jsonl"] = append(
		lines(baseRow(day2, "msg_ccc", "group/claude-fable-5", "deepseek-v4-1-flash", "deepseek-v4-1-flash")),
		lines(baseRow(day2, "msg_ccc", "group/claude-fable-5", "other-model", "other-model"))...,
	)
	f.volumes["usage-000002.jsonl.gz"] = lines(baseRow(day2, "msg_only_in_gz", "x/y", "z-model", "z-model"))

	// The active file: filtered rows, name-invalid rows, an alias agent, and a
	// trailing half line.
	f.active = append(lines(
		reportedRow(day2, "msg_reported"),
		forwardedRow(day2, "msg_via"),
		statusRow(day2, "msg_status0", 0),
		statusRow(day2, "msg_4xx", 429),
		zeroTokenRow(day2, "msg_zero"),
		baseRow(day2, "chatcmpl_placeholder", "alias/x", "real-model", "real-model"),
		baseRow(day2, "msg_toolong", "alias/y", strings.Repeat("m", 161), "served-y"),
		baseRow(day2, "msg_emptyname", "alias/z", "", "served-z"),
		agentNamedRow(day2, "msg_alias", "claude-code"),
	), `{"t":"`)
	f.truncateActive = true
	f.write(t)

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if index.Presence != routing.PresenceOK {
		t.Fatalf("presence: got %q, want ok", index.Presence)
	}
	if index.RootName != routing.MagpieRootHomeConfig {
		t.Fatalf("root name: got %q, want %q", index.RootName, routing.MagpieRootHomeConfig)
	}

	for _, id := range []string{"msg_aaa", "msg_bbb", "msg_alias"} {
		if _, ok := index.ByResponseID[id]; !ok {
			t.Errorf("missing indexed id %s; got %v", id, indexedIDs(index))
		}
	}
	if _, ok := index.ByResponseID["msg_only_in_gz"]; ok {
		t.Errorf("the .gz twin of a plaintext volume was read; both hold the same batch")
	}
	for _, id := range []string{"msg_reported", "msg_via", "msg_status0", "msg_4xx", "msg_zero",
		"chatcmpl_placeholder", "msg_toolong", "msg_emptyname"} {
		if _, ok := index.ByResponseID[id]; ok {
			t.Errorf("filtered row was indexed: %s", id)
		}
	}

	candidate, usable := index.Usable("msg_aaa")
	if !usable {
		t.Fatalf("msg_aaa should be a single unambiguous candidate, got %d rows", len(index.ByResponseID["msg_aaa"]))
	}
	if candidate.Model != "deepseek-v4-1-flash" || candidate.Served != "DeepSeek-V4.1-Flash-261017" {
		t.Fatalf("candidate names: %+v", candidate)
	}
	// The json tag is `req`, not `requested`; reading the Go field name yields an
	// empty alias forever and the same-price no-op can never match.
	if candidate.Req != "group/auto-dfmodel" || !candidate.HasReq {
		t.Fatalf("requested alias: %+v", candidate)
	}
	if candidate.UsageDate != "2026-12-21" {
		t.Fatalf("usage date: got %q", candidate.UsageDate)
	}
	if candidate.InputTokens != 1000 || candidate.OutputTokens != 200 ||
		candidate.CacheReadTokens != 4000 || candidate.CacheWriteTokens != 500 {
		t.Fatalf("token buckets: %+v", candidate)
	}

	// Ambiguity retires the whole id, during the scan: the key is gone rather than
	// marked, so no lookup can resolve it by forgetting to check, and no candidate
	// list is kept for it either.
	if _, ok := index.ByResponseID["msg_ccc"]; ok {
		t.Errorf("an ambiguous id stayed in the index: %+v", index.ByResponseID["msg_ccc"])
	}
	if _, usable := index.Usable("msg_ccc"); usable {
		t.Errorf("Usable resolved an ambiguous id")
	}

	// A row without `req` is not silently judged same-price: it is counted and
	// kept with an empty request so the caller compares against the session name.
	rows, ok := index.ByResponseID["msg_bbb"]
	if !ok || len(rows) != 1 {
		t.Fatalf("req-missing row was dropped: %v", index.ByResponseID["msg_bbb"])
	}
	if rows[0].HasReq || rows[0].Req != "" {
		t.Errorf("req-missing candidate should carry an empty request: %+v", rows[0])
	}

	// The alias agent keeps its row: attribution is the msg_ prefix plus a unique
	// response id plus metered tokens, never an exact agent match. The agent value
	// itself stays on the candidate so the terminal distribution (a later task) can
	// be computed from the index.
	alias, ok := index.ByResponseID["msg_alias"]
	if !ok || len(alias) != 1 {
		t.Errorf("an alias agent spelling was filtered out: %v", indexedIDs(index))
	} else if alias[0].Agent != "claude-code" {
		t.Errorf("agent kept for the terminal distribution: %+v", alias[0])
	}

	checks := map[string]int{
		routing.CounterAmbiguous:  1, // msg_ccc, once per response id
		routing.CounterReqMissing: 1,
		// The over-long and the empty member id: both dropped before indexing.
		routing.CounterNameInvalid: 2,
	}
	for name, want := range checks {
		if index.Counts[name] != want {
			t.Errorf("count %s: got %d, want %d (all: %v)", name, index.Counts[name], want, index.Counts)
		}
	}
	for _, name := range []string{routing.CounterLedgerAbsent, routing.CounterLedgerUnreadable, routing.CounterLedgerBudget} {
		if index.Counts[name] != 0 {
			t.Errorf("count %s should be zero on a healthy load: %v", name, index.Counts)
		}
	}
	// The index holds exactly the usable ids: the ambiguous pair is gone, and the
	// ids total / agent distribution the terminal prints are derived by the caller
	// from this map, not stored on the index.
	if got := sortedIDs(index); strings.Join(got, ",") != "msg_aaa,msg_alias,msg_bbb" {
		t.Errorf("index keys: %v", got)
	}

	// ledgerState holds one position per in-window date.
	position, ok := index.State.Position("2026-12-21")
	if !ok {
		t.Fatalf("no position for 2026-12-21: %+v", index.State)
	}
	if position.Volume != "1" || position.Offset != 0 {
		t.Errorf("the first date starts at volume 1 offset 0: %+v", position)
	}
	if len(position.PrefixHash) == 0 {
		t.Errorf("the prefix hash is recorded with the start position: %+v", position)
	}
	second, ok := index.State.Position("2026-12-22")
	if !ok {
		t.Fatalf("no position for 2026-12-22: %+v", index.State)
	}
	if second.Volume != "2" {
		t.Errorf("the second date starts in volume 2: %+v", second)
	}
	// Volume 2 starts a new stream, so its own offset-0 start legitimately carries
	// the empty-prefix hash: a prefix hash identifies bytes within one volume and is
	// never compared across volumes. Only volume, offset and base are meaningful here.
	if second.Offset != 0 || second.PrefixHash != routing.PrefixHashOf(nil) {
		t.Errorf("volume 2 opens the second date: %+v", second)
	}
	if second.Base != 0 {
		t.Errorf("an archived volume needs no base: %+v", second)
	}
	assertNoSentinels(t, index, privateSentinels...)
}

// TestLoadMagpiePositionPointsAtFirstLineOfDay is the position contract stage 2
// re-reads from: slice the stream at the recorded offset and the row that
// starts there is that date's first row.
func TestLoadMagpiePositionPointsAtFirstLineOfDay(t *testing.T) {
	f := newFixture(t)
	early := time.Date(2026, 12, 20, 7, 0, 0, 0, time.UTC)
	late := time.Date(2026, 12, 20, 22, 0, 0, 0, time.UTC)
	next := time.Date(2026, 12, 21, 6, 0, 0, 0, time.UTC)
	f.volumes["usage-000001.jsonl"] = lines(
		baseRow(early, "msg_day1_first", "alias/1", "model-1", "served-1"),
		baseRow(late, "msg_day1_second", "alias/2", "model-2", "served-2"),
		baseRow(next, "msg_day2_first", "alias/3", "model-3", "served-3"),
	)
	f.active = lines(baseRow(next, "msg_active", "alias/4", "model-4", "served-4"))
	f.write(t)

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	raw, readErr := os.ReadFile(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl"))
	if readErr != nil {
		t.Fatalf("read volume: %v", readErr)
	}
	var lastOffset int64 = -1
	var lastHash string
	// Ascending, so the strict-increase check below has a defined predecessor.
	for _, pair := range []struct{ date, wantID string }{
		{"2026-12-20", "msg_day1_first"},
		{"2026-12-21", "msg_day2_first"},
	} {
		date, wantID := pair.date, pair.wantID
		position, ok := index.State.Position(date)
		if !ok {
			t.Fatalf("no position for %s: %+v", date, index.State)
		}
		if position.Volume != "1" {
			t.Fatalf("position volume for %s: %+v", date, position)
		}
		rest := string(raw[position.Offset:])
		if !strings.HasPrefix(rest, "{") || !strings.Contains(firstLine(rest), `"`+wantID+`"`) {
			t.Errorf("offset %d for %s does not start at %s", position.Offset, date, wantID)
		}
		// The stored prefix hash covers exactly the bytes before the start.
		if got := routing.PrefixHashOf(raw[:position.Offset]); got != position.PrefixHash {
			t.Errorf("prefix hash for %s does not match the bytes before its offset", date)
		}
		if position.Offset <= lastOffset {
			t.Errorf("two dates inside one volume must start at strictly increasing offsets: %d then %d",
				lastOffset, position.Offset)
		}
		if position.PrefixHash == lastHash {
			t.Errorf("two dates inside one volume share a prefix hash: %s", position.PrefixHash)
		}
		lastOffset, lastHash = position.Offset, position.PrefixHash
	}
}

func TestLoadMagpieActiveVolumeCarriesBase(t *testing.T) {
	f := newFixture(t)
	archived := time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC)
	current := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	f.volumes["usage-000001.jsonl"] = lines(baseRow(archived, "msg_old", "alias/o", "model-o", "model-o"))
	f.active = lines(baseRow(current, "msg_new", "alias/n", "model-n", "model-n"))
	f.write(t)

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	position, ok := index.State.Position("2026-12-23")
	if !ok {
		t.Fatalf("the active file should carry the date: %+v", index.State)
	}
	if position.Volume != routing.MagpieVolumeActive {
		t.Fatalf("active volume: got %q, want %q", position.Volume, routing.MagpieVolumeActive)
	}
	// base is the volume count at record time; a rotation moves it, and that is
	// what makes an offset into the active file expire.
	if position.Base != 1 {
		t.Fatalf("active base: got %d, want 1", position.Base)
	}
	if position.Offset != 0 {
		t.Fatalf("the active date starts at offset 0 here: %+v", position)
	}
	if position.PrefixHash != routing.PrefixHashOf(nil) {
		t.Errorf("an offset-0 prefix hashes the empty stream: %+v", position)
	}
}

// TestLoadMagpieRotationWindow covers the gap between the archive rename and the
// creation of the new empty usage.jsonl.
func TestLoadMagpieRotationWindow(t *testing.T) {
	f := newFixture(t)
	f.omitActive = true
	at := time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC)
	f.volumes["usage-000003.jsonl.gz"] = lines(baseRow(at, "msg_gap", "alias/g", "model-g", "model-g"))
	f.write(t)

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie during a rotation window: %v", err)
	}
	if index.Presence != routing.PresenceOK {
		t.Fatalf("presence: got %q, want ok", index.Presence)
	}
	if _, ok := index.Usable("msg_gap"); !ok {
		t.Errorf("archive rows must survive the rotation gap: %v", indexedIDs(index))
	}
}

// TestLoadMagpieHalfLineIsNormal: magpie flushes partial lines and the rest
// arrives next run, so a cut tail is neither an error nor an unreadable ledger.
func TestLoadMagpieHalfLineIsNormal(t *testing.T) {
	f := newFixture(t)
	at := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	f.active = append(lines(baseRow(at, "msg_whole", "alias/h", "model-h", "model-h")), `{"t":"2026-12-23T08:00:00Z"`)
	f.truncateActive = true
	f.write(t)

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie with a trailing half line: %v", err)
	}
	if _, ok := index.Usable("msg_whole"); !ok {
		t.Errorf("the complete row before the half line was lost: %v", indexedIDs(index))
	}
	if index.Counts[routing.CounterLedgerUnreadable] != 0 {
		t.Errorf("a half line must not make the ledger unreadable: %v", index.Counts)
	}
	if _, ok := index.State.Position("2026-12-23"); !ok {
		t.Errorf("the half line must not advance the recorded position either: %+v", index.State)
	}
}

func TestLoadMagpieAbsent(t *testing.T) {
	f := newFixture(t)
	// A magpie directory with neither usage.jsonl nor an archive is not a hit.
	if err := os.MkdirAll(f.root, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(f.root, "providers.json"),
		[]byte(`{"providers":[{"key":"SENTINEL-provider-key"}]}`), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("an absent ledger is not an error: %v", err)
	}
	if index.Presence != routing.PresenceAbsent {
		t.Fatalf("presence: got %q, want absent", index.Presence)
	}
	if index.Counts[routing.CounterLedgerAbsent] != 1 {
		t.Errorf("ledger-absent: got %v", index.Counts)
	}
	if index.RootName != "" {
		t.Errorf("nothing was hit, so no candidate name: %q", index.RootName)
	}
	if index.ByResponseID == nil || len(index.ByResponseID) != 0 {
		t.Errorf("an absent ledger still carries an empty index, got %v", index.ByResponseID)
	}
	assertNoSentinels(t, index, "SENTINEL-provider-key")
}

// A directory whose archive exists but is empty is "installed and readable but
// not recording": ok, with no ids.
func TestLoadMagpieEmptyLedgerIsOk(t *testing.T) {
	f := newFixture(t)
	if err := os.MkdirAll(filepath.Join(f.root, "usage-archive"), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if index.Presence != routing.PresenceOK {
		t.Fatalf("presence: got %q, want ok (proxy-rows=0 shape)", index.Presence)
	}
	if len(index.ByResponseID) != 0 {
		t.Errorf("no rows to index: %v", indexedIDs(index))
	}
	if index.RootName != routing.MagpieRootHomeConfig {
		t.Errorf("root: %q", index.RootName)
	}
}

func TestLoadMagpieUnreadable(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	f := newFixture(t)
	// The hit condition is met (usage.jsonl exists) but the stream cannot be
	// opened: that is `unreadable`, not `absent`.
	if err := os.MkdirAll(f.root, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(f.root, "usage.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatalf("write ledger: %v", err)
	}
	if err := os.Chmod(f.root, 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(f.root, 0o700) })

	index, err := routing.LoadMagpie(loadOptions(f))
	// Stage 1 is a pure bypass: the caller must be able to ignore the error and
	// still finish the sync, and it still gets a usable (empty) index.
	if index.Presence != routing.PresenceUnreadable {
		t.Fatalf("presence: got %q, want unreadable (err %v)", index.Presence, err)
	}
	if index.Counts[routing.CounterLedgerUnreadable] != 1 {
		t.Errorf("ledger-unreadable: got %v", index.Counts)
	}
	if err == nil {
		t.Errorf("an unreadable ledger should report an error to the diagnostics channel")
	} else {
		if strings.Contains(err.Error(), f.root) || strings.Contains(err.Error(), "usage.jsonl") {
			t.Errorf("the loader returned a path-bearing error: %v", err)
		}
		if !routing.IsLedgerCategory(routing.ErrorCategory(err)) {
			t.Errorf("error category %q is outside the whitelist", routing.ErrorCategory(err))
		}
	}
	if index.ByResponseID == nil {
		t.Errorf("the index must stay usable even when unreadable")
	}
}

func TestLoadMagpieBudget(t *testing.T) {
	f := newFixture(t)
	at := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	rows := make([]ledgerRow, 0, 400)
	for i := 0; i < 400; i++ {
		rows = append(rows, baseRow(at.Add(time.Duration(i)*time.Second),
			"msg_budget_"+strconv.Itoa(i), "alias/b", "model-b", "model-b"))
	}
	f.active = lines(rows...)
	f.write(t)

	options := loadOptions(f)
	options.Now = time.Now()
	options.LedgerBudget = time.Nanosecond
	index, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("running over budget must not fail the source: %v", err)
	}
	if index.Counts[routing.CounterLedgerBudget] != 1 {
		t.Errorf("ledger-budget: got %v", index.Counts)
	}
	if index.Presence != routing.PresenceOK {
		t.Errorf("a budget stop is not an unreadable ledger: %q", index.Presence)
	}
}

func TestLoadMagpieWindow(t *testing.T) {
	f := newFixture(t)
	inWindow := time.Date(2026, 12, 22, 10, 0, 0, 0, time.UTC)
	older := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	f.active = lines(
		baseRow(older, "msg_old", "alias/o", "model-o", "model-o"),
		baseRow(inWindow, "msg_in", "alias/i", "model-i", "model-i"),
		// Rows are not time ordered in the real file, so an in-window row also
		// follows an out-of-window one.
		baseRow(older.Add(3*time.Hour), "msg_old2", "alias/o2", "model-o2", "model-o2"),
	)
	f.write(t)

	options := loadOptions(f)
	options.Since = time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	options.Until = time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	index, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if _, ok := index.ByResponseID["msg_in"]; !ok {
		t.Errorf("an in-window row that follows an out-of-window one was skipped")
	}
	for _, id := range []string{"msg_old", "msg_old2"} {
		if _, ok := index.ByResponseID[id]; ok {
			t.Errorf("out-of-window row %s was indexed", id)
		}
	}
	if _, ok := index.State.Position("2026-12-01"); ok {
		t.Errorf("ledgerState must not record dates outside the window: %+v", index.State)
	}
	if _, ok := index.State.Position("2026-12-22"); !ok {
		t.Errorf("ledgerState is missing the in-window date: %+v", index.State)
	}
}

// TestLoadMagpieTimezone pins the collection-timezone rule: one instant lands on
// different dates on either side of local midnight.
func TestLoadMagpieTimezone(t *testing.T) {
	f := newFixture(t)
	east := time.FixedZone("utc8", 8*60*60)
	// 01:00 on the 23rd in UTC+8 is 17:00 on the 22nd in UTC: one instant, two
	// calendar dates.
	at := time.Date(2026, 12, 23, 1, 0, 0, 0, east)
	f.active = lines(baseRow(at, "msg_tz", "alias/t", "model-t", "model-t"))
	f.write(t)

	options := loadOptions(f)
	options.Now = time.Date(2026, 12, 23, 12, 0, 0, 0, east)
	index, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	candidate, ok := index.Usable("msg_tz")
	if !ok {
		t.Fatalf("row missing: %v", indexedIDs(index))
	}
	if candidate.UsageDate != "2026-12-23" {
		t.Errorf("date in the run's zone: got %q, want 2026-12-23", candidate.UsageDate)
	}
	if _, ok := index.State.Position("2026-12-23"); !ok {
		t.Errorf("the ledgerState key should follow the same zone: %+v", index.State)
	}
	// The same instant is the previous calendar day in UTC, which is why the
	// collection zone has to travel with Now rather than fall back to local time.
	options.Now = options.Now.UTC()
	utcIndex, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if candidate, ok := utcIndex.Usable("msg_tz"); !ok || candidate.UsageDate != "2026-12-22" {
		t.Errorf("in UTC the row belongs to 2026-12-22: got %+v", candidate)
	}
}

// TestLoadMagpieWindowAcrossTimezone is the boundary rule: the window is a set of
// calendar days in the collection zone, not a pair of instants. With a UTC-midnight
// bound on a UTC+8 machine, the first eight hours of the lower day and the whole
// morning of the upper day fall outside the instants but inside the dates the claude
// side keeps, so an instant comparison would silently drop exactly the rows the join
// needs.
func TestLoadMagpieWindowAcrossTimezone(t *testing.T) {
	f := newFixture(t)
	east := time.FixedZone("utc8", 8*60*60)
	f.active = lines(
		// 2026-12-19T18:00Z, i.e. 02:00 on the 20th locally: before the bound
		// instant, but the zone says it is the window's first day.
		baseRow(time.Date(2026, 12, 20, 2, 0, 0, 0, east), "msg_lower_edge", "alias/l", "model-l", "served-l"),
		baseRow(time.Date(2026, 12, 21, 12, 0, 0, 0, east), "msg_inside", "alias/i", "model-i", "served-i"),
		// 2026-12-22T17:00Z is after the upper bound instant, yet still the 23rd
		// locally, which is the window's last day.
		baseRow(time.Date(2026, 12, 23, 1, 0, 0, 0, east), "msg_upper_edge", "alias/u", "model-u", "served-u"),
		baseRow(time.Date(2026, 12, 24, 1, 0, 0, 0, east), "msg_after", "alias/a", "model-a", "served-a"),
		baseRow(time.Date(2026, 12, 19, 23, 0, 0, 0, east), "msg_before", "alias/b", "model-b", "served-b"),
	)
	f.write(t)

	options := loadOptions(f)
	options.Now = time.Date(2026, 12, 23, 12, 0, 0, 0, east)
	options.Since = time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC)
	options.Until = time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC)
	index, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	for _, id := range []string{"msg_lower_edge", "msg_inside", "msg_upper_edge"} {
		if _, ok := index.Usable(id); !ok {
			t.Errorf("a row inside the window's calendar days was dropped: %s (%v)", id, sortedIDs(index))
		}
	}
	for _, id := range []string{"msg_before", "msg_after"} {
		if _, ok := index.ByResponseID[id]; ok {
			t.Errorf("a row outside the window's calendar days was indexed: %s", id)
		}
	}
	// The recorded positions cover the same days and no others.
	for _, date := range []string{"2026-12-20", "2026-12-21", "2026-12-23"} {
		if _, ok := index.State.Position(date); !ok {
			t.Errorf("ledgerState is missing %s: %+v", date, index.State)
		}
	}
	for _, date := range []string{"2026-12-19", "2026-12-24"} {
		if _, ok := index.State.Position(date); ok {
			t.Errorf("ledgerState holds a date outside the window: %s", date)
		}
	}
}

// TestLoadMagpieNeverReadsForbiddenPaths: every credential-bearing config file
// and the other-machine sync directory hold a sentinel that must not surface.
func TestLoadMagpieNeverReadsForbiddenPaths(t *testing.T) {
	f := newFixture(t)
	at := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	f.active = lines(baseRow(at, "msg_mine", "alias/m", "model-m", "model-m"))
	f.write(t)

	for name, payload := range map[string]string{
		"providers.json":   `{"providers":[{"key":"SENTINEL-provider-key"}]}`,
		"caller-keys.json": `{"keys":["SENTINEL-caller-key"]}`,
		"logins.json":      `[{"email":"SENTINEL-login@mail.example"}]`,
		"affinity.json":    `{"a":"SENTINEL-affinity-account"}`,
	} {
		if err := os.WriteFile(filepath.Join(f.root, name), []byte(payload), 0o600); err != nil {
			t.Fatalf("write %s: %v", name, err)
		}
	}
	others := filepath.Join(f.root, "usage-others", "device-9")
	if err := os.MkdirAll(others, 0o700); err != nil {
		t.Fatalf("mkdir others: %v", err)
	}
	stray, err := json.Marshal(baseRow(at, "msg_foreign", "alias/f", "model-f", "model-f"))
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if err := os.WriteFile(filepath.Join(others, "2026-12-23.json"), stray, 0o600); err != nil {
		t.Fatalf("write others: %v", err)
	}

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if _, ok := index.ByResponseID["msg_foreign"]; ok {
		t.Errorf("usage-others rows were read; they are another machine's usage")
	}
	assertNoSentinels(t, index, "SENTINEL-provider-key", "SENTINEL-caller-key",
		"SENTINEL-login@mail.example", "SENTINEL-affinity-account", "msg_foreign")
}

// TestLoadMagpiePrivateFieldsStayOutOfResults is the privacy clause: a banned
// field value reaches neither the index nor anything derived from it.
func TestLoadMagpiePrivateFieldsStayOutOfResults(t *testing.T) {
	f := newFixture(t)
	at := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	f.active = lines(privateFields(baseRow(at, "msg_priv", "alias/p", "model-p", "served-p")))
	f.write(t)

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	candidate, ok := index.Usable("msg_priv")
	if !ok {
		t.Fatalf("the row was not indexed: %v", indexedIDs(index))
	}
	if candidate.Model != "model-p" || candidate.Req != "alias/p" {
		t.Errorf("whitelisted fields must still load: %+v", candidate)
	}
	assertNoSentinels(t, index, privateSentinels...)
}

func TestMagpieRootCandidatesPOSIX(t *testing.T) {
	home := "/home/user"
	xdg := "/xdg"
	roots := routing.MagpieRootCandidates("linux", home, func(key string) string {
		if key == "XDG_CONFIG_HOME" {
			return xdg
		}
		return ""
	})
	if len(roots) != 2 {
		t.Fatalf("POSIX candidates: %+v", roots)
	}
	if roots[0].Name != routing.MagpieRootXDGConfig || roots[0].Dir != filepath.Join(xdg, "magpie") {
		t.Errorf("first candidate: %+v", roots[0])
	}
	if roots[1].Name != routing.MagpieRootHomeConfig || roots[1].Dir != filepath.Join(home, ".config", "magpie") {
		t.Errorf("second candidate: %+v", roots[1])
	}
	// Without XDG_CONFIG_HOME the home fallback is the only candidate.
	roots = routing.MagpieRootCandidates("linux", home, func(string) string { return "" })
	if len(roots) != 1 || roots[0].Name != routing.MagpieRootHomeConfig {
		t.Fatalf("unset XDG_CONFIG_HOME: %+v", roots)
	}
	// An empty home must not invent a path outside the injected value: the
	// loader never resolves the process home directory itself.
	roots = routing.MagpieRootCandidates("linux", "", func(string) string { return "" })
	if len(roots) != 0 {
		t.Fatalf("no home, no candidates: %+v", roots)
	}
}

func TestMagpieRootCandidatesWindows(t *testing.T) {
	env := map[string]string{
		"APPDATA":      filepath.FromSlash("C:/Users/user/AppData/Roaming"),
		"LOCALAPPDATA": filepath.FromSlash("C:/Users/user/AppData/Local"),
		"USERPROFILE":  filepath.FromSlash("C:/Users/user"),
	}
	roots := routing.MagpieRootCandidates("windows", env["USERPROFILE"], func(key string) string { return env[key] })
	if len(roots) != 3 {
		t.Fatalf("Windows candidates: %+v", roots)
	}
	want := []string{routing.MagpieRootAppData, routing.MagpieRootLocalAppData, routing.MagpieRootHomeConfig}
	for i, name := range want {
		if roots[i].Name != name {
			t.Errorf("candidate %d name: got %q, want %q", i, roots[i].Name, name)
		}
	}
	if roots[0].Dir != filepath.Join(env["APPDATA"], "magpie") {
		t.Errorf("appdata candidate dir: %q", roots[0].Dir)
	}
	if roots[2].Dir != filepath.Join(env["USERPROFILE"], ".config", "magpie") {
		t.Errorf("home-config candidate dir: %q", roots[2].Dir)
	}
	// Existence probing must not invent a path from an unset variable.
	roots = routing.MagpieRootCandidates("windows", "", func(string) string { return "" })
	if len(roots) != 0 {
		t.Fatalf("no injected paths, no candidates: %+v", roots)
	}
}

func TestLoadMagpiePrefersFirstHittingRoot(t *testing.T) {
	home := t.TempDir()
	xdg := filepath.Join(home, "xdg-home")
	// XDG points at a directory without a ledger; the home fallback has one.
	if err := os.MkdirAll(filepath.Join(xdg, "magpie"), 0o700); err != nil {
		t.Fatalf("mkdir xdg: %v", err)
	}
	root := filepath.Join(home, ".config", "magpie")
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatalf("mkdir home config: %v", err)
	}
	at := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	if err := os.WriteFile(filepath.Join(root, "usage.jsonl"),
		[]byte(lines(baseRow(at, "msg_pick", "alias/k", "model-k", "model-k"))[0]+"\n"), 0o600); err != nil {
		t.Fatalf("write ledger: %v", err)
	}

	options := routing.LoadOptions{
		HomeDir: home,
		Env: func(key string) string {
			if key == "XDG_CONFIG_HOME" {
				return xdg
			}
			return ""
		},
		Now: at,
	}
	index, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if index.RootName != routing.MagpieRootHomeConfig {
		t.Errorf("root: got %q, want the candidate that actually holds a ledger", index.RootName)
	}
	if _, ok := index.Usable("msg_pick"); !ok {
		t.Errorf("rows from the hit root are missing: %v", indexedIDs(index))
	}
}

// TestLoadMagpieAmbiguousAcrossVolumeAndActive is the case the index must never
// resolve by luck: the same response id is written once into an archived volume and
// once into the active file, so the second sighting happens in a different stream.
// The id is retired while scanning - it enters neither the index nor any candidate
// list - and it is counted exactly once.
func TestLoadMagpieAmbiguousAcrossVolumeAndActive(t *testing.T) {
	f := newFixture(t)
	at := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	f.volumes["usage-000007.jsonl"] = lines(
		baseRow(at, "msg_split", "alias/s", "model-first", "served-first"),
		baseRow(at, "msg_alone", "alias/a", "model-alone", "served-alone"),
	)
	f.active = lines(baseRow(at, "msg_split", "alias/s", "model-second", "served-second"))
	f.write(t)

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if rows, ok := index.ByResponseID["msg_split"]; ok {
		t.Errorf("a response id seen in two streams stayed in the index: %+v", rows)
	}
	if _, usable := index.Usable("msg_split"); usable {
		t.Errorf("Usable resolved a split id")
	}
	if got := index.Counts[routing.CounterAmbiguous]; got != 1 {
		t.Errorf("ambiguous should be counted once per id, got %d (%v)", got, index.Counts)
	}
	// A third sighting must not resurrect the id or count it twice.
	f.active = append(f.active, lines(baseRow(at, "msg_split", "alias/s", "model-third", "model-third"))...)
	f.write(t)
	again, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if _, ok := again.ByResponseID["msg_split"]; ok {
		t.Errorf("a third sighting re-added a retired id")
	}
	if got := again.Counts[routing.CounterAmbiguous]; got != 1 {
		t.Errorf("a retired id was counted more than once: %d (%v)", got, again.Counts)
	}
	// The untouched id in the same volume keeps exactly one candidate.
	candidate, ok := index.Usable("msg_alone")
	if !ok || candidate.Model != "model-alone" {
		t.Errorf("a neighbouring id was collateral damage: %+v", candidate)
	}
}

// TestLoadMagpiePositionSkipsUnqualifiedRows pins what a position is keyed on: the
// start of a date is its first row that actually became a candidate. A date that opens
// with a 429 row, a non-msg_ id, and an over-long model name must still report the
// offset of the first usable row, because a resume from an unfiltered line would be
// pointing at a row the index never contained.
func TestLoadMagpiePositionSkipsUnqualifiedRows(t *testing.T) {
	f := newFixture(t)
	at := time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC)
	f.active = append(lines(
		statusRow(at, "msg_denied", 429),
		baseRow(at, "chatcmpl_not_an_id", "alias/n", "model-n", "served-n"),
		baseRow(at, "msg_badname", "alias/b", strings.Repeat("q", 161), "served-b"),
	), lines(baseRow(at, "msg_first_ok", "alias/f", "model-f", "served-f"))...)
	f.write(t)

	index, err := routing.LoadMagpie(loadOptions(f))
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	position, ok := index.State.Position("2026-12-22")
	if !ok {
		t.Fatalf("no position recorded: %+v", index.State)
	}
	raw, readErr := os.ReadFile(filepath.Join(f.root, "usage.jsonl"))
	if readErr != nil {
		t.Fatalf("read ledger: %v", readErr)
	}
	if at := string(raw[position.Offset:]); !strings.Contains(firstLine(at), "msg_first_ok") {
		t.Errorf("the position points before the first usable row: %q", firstLine(at))
	}
	if position.PrefixHash != routing.PrefixHashOf(raw[:position.Offset]) {
		t.Errorf("the prefix hash does not cover the bytes ahead of the recorded start")
	}
	// The three unqualified rows are counted for what they are, and none of them is a
	// position source.
	if got := index.Counts[routing.CounterNameInvalid]; got != 1 {
		t.Errorf("name-invalid: got %d, want 1 (%v)", got, index.Counts)
	}
}

// TestLoadMagpieUnreadableVolume covers the second unreadable shape: the root probes
// fine, and a stream inside it cannot be opened. A ledger that is only partly readable
// must not report ok, because the hit rate computed from the rest is unusable.
func TestLoadMagpieUnreadableVolume(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores file permissions")
	}
	f := newFixture(t)
	at := time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC)
	f.volumes["usage-000001.jsonl"] = lines(baseRow(at, "msg_hidden", "alias/h", "model-h", "model-h"))
	f.active = lines(baseRow(at, "msg_visible", "alias/v", "model-v", "model-v"))
	f.write(t)
	if err := os.Chmod(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl"), 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() {
		_ = os.Chmod(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl"), 0o600)
	})

	index, err := routing.LoadMagpie(loadOptions(f))
	if index.Presence != routing.PresenceUnreadable {
		t.Fatalf("presence: got %q, want unreadable (err %v)", index.Presence, err)
	}
	if index.Counts[routing.CounterLedgerUnreadable] != 1 {
		t.Errorf("ledger-unreadable: %v", index.Counts)
	}
	if index.Counts[routing.CounterLedgerAbsent] != 0 {
		t.Errorf("a hit directory is not absent: %v", index.Counts)
	}
	if err == nil {
		t.Fatalf("expected an error for the diagnostics channel")
	}
	if strings.Contains(err.Error(), "usage-000001") || strings.Contains(err.Error(), f.root) {
		t.Errorf("the error carries a path: %v", err)
	}
}

// TestLoadMagpieUnreadableArchiveListing covers the third shape: the archive directory
// is the hit, and even listing it fails.
func TestLoadMagpieUnreadableArchiveListing(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	f := newFixture(t)
	archive := filepath.Join(f.root, "usage-archive")
	if err := os.MkdirAll(archive, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(archive, "usage-000001.jsonl"),
		[]byte(lines(baseRow(time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC),
			"msg_sealed", "alias/s", "model-s", "model-s"))[0]+"\n"), 0o600); err != nil {
		t.Fatalf("write volume: %v", err)
	}
	if err := os.Chmod(archive, 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(archive, 0o700) })

	index, err := routing.LoadMagpie(loadOptions(f))
	if index.Presence != routing.PresenceUnreadable {
		t.Fatalf("presence: got %q, want unreadable (err %v)", index.Presence, err)
	}
	if index.Counts[routing.CounterLedgerUnreadable] != 1 {
		t.Errorf("ledger-unreadable: %v", index.Counts)
	}
	if err == nil {
		t.Errorf("expected an error for the diagnostics channel")
	}
	if strings.Contains(err.Error(), archive) {
		t.Errorf("the error carries a path: %v", err)
	}
}

// TestLoadMagpiePresenceCountsAreConsistentWithState locks the three-state contract:
// absent / unreadable / ok are assigned by the loader itself, once each, and the two
// counters agree with them, so no caller has to recompute a presence from error text
// and no combination can contradict itself.
func TestLoadMagpiePresenceCountsAreConsistentWithState(t *testing.T) {
	absent := newFixture(t)
	if err := os.MkdirAll(absent.root, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	healthy := newFixture(t)
	at := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	healthy.active = lines(baseRow(at, "msg_ok", "alias/o", "model-o", "served-o"))
	healthy.write(t)

	cases := []struct {
		name         string
		fixture      *magpieFixture
		wantPresence routing.Presence
		wantAbsent   int
		wantUnread   int
	}{
		{name: "absent", fixture: absent, wantPresence: routing.PresenceAbsent, wantAbsent: 1},
		{name: "ok", fixture: healthy, wantPresence: routing.PresenceOK},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			index, err := routing.LoadMagpie(loadOptions(testCase.fixture))
			if index.Presence != testCase.wantPresence {
				t.Fatalf("presence: got %q, want %q (err %v)", index.Presence, testCase.wantPresence, err)
			}
			if got := index.Counts[routing.CounterLedgerAbsent]; got != testCase.wantAbsent {
				t.Errorf("ledger-absent: got %d, want %d (%v)", got, testCase.wantAbsent, index.Counts)
			}
			if got := index.Counts[routing.CounterLedgerUnreadable]; got != testCase.wantUnread {
				t.Errorf("ledger-unreadable: got %d, want %d (%v)", got, testCase.wantUnread, index.Counts)
			}
			switch index.Presence {
			case routing.PresenceAbsent:
				if index.Counts[routing.CounterLedgerAbsent] != 1 {
					t.Errorf("absent without its counter: %v", index.Counts)
				}
			case routing.PresenceUnreadable:
				if index.Counts[routing.CounterLedgerUnreadable] != 1 {
					t.Errorf("unreadable without its counter: %v", index.Counts)
				}
			case routing.PresenceOK:
				if index.Counts[routing.CounterLedgerAbsent] != 0 || index.Counts[routing.CounterLedgerUnreadable] != 0 {
					t.Errorf("ok, but a presence counter moved: %v", index.Counts)
				}
			default:
				t.Errorf("presence %q is outside the three words", index.Presence)
			}
		})
	}

	// Unreadable needs a hit directory that cannot be opened, which needs real
	// permission bits, so it is asserted outside the table.
	if os.Geteuid() == 0 {
		t.Skip("root ignores directory permissions")
	}
	blocked := newFixture(t)
	if err := os.MkdirAll(blocked.root, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(blocked.root, "usage.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatalf("write ledger: %v", err)
	}
	if err := os.Chmod(blocked.root, 0o000); err != nil {
		t.Fatalf("chmod: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(blocked.root, 0o700) })
	index, err := routing.LoadMagpie(loadOptions(blocked))
	if index.Presence != routing.PresenceUnreadable {
		t.Fatalf("presence: got %q, want unreadable (err %v)", index.Presence, err)
	}
	if index.Counts[routing.CounterLedgerUnreadable] != 1 || index.Counts[routing.CounterLedgerAbsent] != 0 {
		t.Errorf("unreadable counters: %v", index.Counts)
	}
	if err == nil {
		t.Errorf("unreadable should reach the error channel too")
	}
	// The hit is known even though the read failed: the root name is what the
	// terminal prints, and it is not a path.
	if index.RootName != routing.MagpieRootHomeConfig {
		t.Errorf("root name: %q", index.RootName)
	}
	if len(index.ByResponseID) != 0 {
		t.Errorf("an unreadable ledger must yield an empty index, not a partial one")
	}
}

// helpers

var privateSentinels = []string{
	"SENTINEL-session-8f2c", "SENTINEL-native-session-1e4a", "SENTINEL-rid-7b3d",
	"SENTINEL-host.example", "SENTINEL-account@mail.example",
	"SENTINEL-provider-account@mail.example", "203.0.113.7", "203.0.113.8",
	"SENTINEL-upstream-body-quota-exhausted", "SENTINEL-effort", "SENTINEL-asked-effort",
	"SENTINEL-tier-plan", "SENTINEL-kind",
}

func noReqRow(at time.Time, responseID, model string) ledgerRow {
	return ledgerRow{
		"t": ledgerTime(at), "agent": "claude", "model": model,
		"response_id": responseID, "in": 10, "out": 5, "status": 200,
	}
}

func reportedRow(at time.Time, responseID string) ledgerRow {
	row := baseRow(at, responseID, "alias/r", "model-r", "served-r")
	row["source"] = "reported"
	return row
}

func forwardedRow(at time.Time, responseID string) ledgerRow {
	row := baseRow(at, responseID, "alias/v", "model-v", "served-v")
	row["via"] = "other-magpie"
	return row
}

func statusRow(at time.Time, responseID string, status int) ledgerRow {
	row := baseRow(at, responseID, "alias/s", "model-s", "served-s")
	row["status"] = status
	return row
}

func zeroTokenRow(at time.Time, responseID string) ledgerRow {
	row := baseRow(at, responseID, "alias/z", "model-z", "served-z")
	row["in"] = 0
	row["out"] = 0
	row["cache_read"] = 0
	row["cache_write"] = 0
	return row
}

func agentNamedRow(at time.Time, responseID, agent string) ledgerRow {
	row := baseRow(at, responseID, "alias/w", "claude-opus-5", "claude-opus-5")
	row["agent"] = agent
	return row
}

// firstLine cuts a stream slice at its first newline.
func firstLine(text string) string {
	if index := strings.IndexByte(text, '\n'); index >= 0 {
		return text[:index]
	}
	return text
}

func indexedIDs(index routing.MagpieIndex) []string {
	out := make([]string, 0, len(index.ByResponseID))
	for id := range index.ByResponseID {
		out = append(out, id)
	}
	return out
}

// sortedIDs is the same list in a stable order, for a whole-index equality check.
func sortedIDs(index routing.MagpieIndex) []string {
	out := indexedIDs(index)
	sort.Strings(out)
	return out
}

// assertNoSentinels fails if any forbidden value appears in the result, either
// serialized or in one of the string-bearing fields.
func assertNoSentinels(t *testing.T, index routing.MagpieIndex, sentinels ...string) {
	t.Helper()
	data, err := json.Marshal(index)
	if err != nil {
		t.Fatalf("marshal index: %v", err)
	}
	text := string(data)
	for _, sentinel := range sentinels {
		if strings.Contains(text, sentinel) {
			t.Errorf("forbidden value reached the loader's result: %s", sentinel)
		}
	}
	for _, candidates := range index.ByResponseID {
		for _, candidate := range candidates {
			for _, value := range []string{candidate.Model, candidate.Served, candidate.Req,
				candidate.Agent, candidate.UsageDate} {
				for _, sentinel := range sentinels {
					if value == sentinel {
						t.Errorf("a forbidden field value was indexed: %s", sentinel)
					}
				}
			}
		}
	}
}
