package routing_test

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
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
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits")
	}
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
	options.LedgerBudget = expiredBudget()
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
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits")
	}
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
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits")
	}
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
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits")
	}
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

// --- consuming the recorded positions (spec L267, L287) -------------------------
//
// Task 11's acceptance matrix could not be run anywhere on a real machine, because a
// round recorded row starts and then never read them: every pass walked each volume from
// its head, so the 2s budget died in archived volumes and never reached the date the
// window actually needed. The four tests below are that cost mechanism: a recorded start
// is honored (resume), voided starts relocate, dates at or below frozenThrough neither
// enter the index nor get a position, and a cold machine does not open archived volumes
// the window cannot contain. Whether the frozen dates' *bytes* are re-read is decided by
// the skipping licence (design addendum 10): a needed date's own start skips them, a
// round witnessed only by the bound day's entry re-reads its era streams from the head.

// noonReference is the reference instant the fixture timelines are built around: noon
// UTC of the current day. With a time.Now() reference the -1h offset crossed midnight
// between 00:00 and 01:00 UTC: in the rotation fixtures it landed on the same calendar
// day as the -24h offset and two fixture dates collapsed into one date key; in
// TestLoadMagpieSkipsDatesAtOrBelowTheBound the live day (current, -1h) fell on the day
// after the bound (frozen, -48h), which magpieWindowBounds raised the window's since date
// to, so the round took the needed-date licence branch instead of the bound-day-witness
// one. Noon keeps every day-scale offset on its own day; the sub-day offsets (-30m, -1h,
// -3h, -6h) stay on the reference day by design.
func noonReference() time.Time {
	now := time.Now().UTC()
	return time.Date(now.Year(), now.Month(), now.Day(), 12, 0, 0, 0, time.UTC)
}

// dateKey is the calendar day an instant is attributed to in the fixture's zone, which is
// the key the loader stores positions under.
func dateKey(at time.Time) string { return at.Format("2006-01-02") }

// fillerRows builds count complete, joinable rows that all fall on one day. Their only
// job is to put parseable bytes in front of a later date's recorded start.
func fillerRows(at time.Time, count int) []string {
	out := make([]string, 0, count)
	for index := 0; index < count; index++ {
		out = append(out, fmt.Sprintf(
			`{"t":%q,"agent":"claude","provider":"uplink","req":"alias/filler",`+
				`"model":"model-filler","served":"served-filler","response_id":"msg_filler_%d",`+
				`"in":1000,"out":200,"status":200}`, ledgerTime(at), index))
	}
	return out
}

// unparseablePrefix is the pair of facts that can only surface if a byte range is parsed:
// one response id recorded twice retires itself as ambiguous, and one non-object line is
// damage. A round that resumes past the range reports neither, so "the recorded start was
// used" is decided by the index rather than inferred from a counter.
func unparseablePrefix(at time.Time) []string {
	seeded := lines(
		baseRow(at, "msg_twice", "alias/one", "model-one", "served-one"),
		baseRow(at, "msg_twice", "alias/two", "model-two", "served-two"))
	return append(seeded, "this line is not a ledger object")
}

// expiredBudget is a ledger budget that cannot outlast the first line it is asked to
// read. The skipping tests need a control showing the budget gate is wired - otherwise
// "ledger-budget = 0" on a resumed round is indistinguishable from a gate nothing can
// reach - and they need it to hold on every machine. A fraction of some measured scan time
// does not: the reviewer saw one such assertion fail on an untouched tree at load 231,
// where the load spike lands on whichever of the two passes is measured second, and a
// failure that means "this machine was busy" teaches nobody anything about the ledger. The
// claim that a resumed round reads fewer bytes is made structurally instead (a damaged line
// inside the skipped range that stays unreported, a volume whose read permission was removed
// and is still not opened), which is what it was ever evidence for.
//
// The value is NEGATIVE rather than a tiny positive one, which is the other half of "holds
// on every machine": a one-nanosecond budget is expired only if the clock advances during the
// read, and on Windows it demonstrably can fail to - the cold-start test finished its one-row
// pass with the ledger-budget counter still at zero. A negative budget is the already-expired
// deadline LoadOptions.LedgerBudget documents, so the gate is late at its first check on any
// platform regardless of clock resolution.
func expiredBudget() time.Duration {
	return -time.Nanosecond
}

// TestExpiredBudgetSpellsExpiryNegatively is the platform-independent half of the guard: the
// skipping tests only observe the ledger-budget counter, and on a clock coarse enough to return
// the same instant across a short read a POSITIVE nanosecond leaves that counter at zero — which
// is a Windows-only failure. The sign is asserted here so a revert is visible on any runner.
// TestBudgetExpressesAnAlreadyExpiredValue in the internal test package pins the loader side.
func TestExpiredBudgetSpellsExpiryNegatively(t *testing.T) {
	if expiredBudget() >= 0 {
		t.Fatalf("expiredBudget must be an already-expired value, got %v", expiredBudget())
	}
}

// positionsDiff reports the dates whose recorded starts two passes disagree on. Spec L287
// asks for a resumed round to land on the same answers as a full re-read, and a position is
// an answer: freezing one for a day whose rows were never opened makes every later round
// resume past them for good.
func positionsDiff(a, b routing.LedgerState) string {
	var out []string
	for date, position := range a.Dates {
		other, ok := b.Dates[date]
		if !ok {
			out = append(out, date+" only in resumed: "+fmtPosition(position))
			continue
		}
		if other != position {
			out = append(out, date+" "+fmtPosition(position)+" vs full "+fmtPosition(other))
		}
	}
	for date, other := range b.Dates {
		if _, ok := a.Dates[date]; !ok {
			out = append(out, date+" only in full re-read: "+fmtPosition(other))
		}
	}
	if len(out) == 0 {
		return ""
	}
	sort.Strings(out)
	return strings.Join(out, "; ")
}

func fmtPosition(p routing.LedgerPosition) string {
	return fmt.Sprintf("{volume=%s offset=%d base=%d}", p.Volume, p.Offset, p.Base)
}

// indexedEquals compares the join two passes produced, so "the resumed round answered
// exactly what a full re-read answers" is one assertion instead of a list. It compares each
// candidate in full: a resumed round that lands on a different row of the same day, on the
// same model name, reports the same date and model and would pass a two-field sketch, while
// the rename and the price are taken from that row's alias, tokens and timestamp.
func indexedEquals(a, b routing.MagpieIndex) bool {
	if len(a.ByResponseID) != len(b.ByResponseID) {
		return false
	}
	for id, candidates := range a.ByResponseID {
		other, ok := b.ByResponseID[id]
		if !ok || len(other) != len(candidates) {
			return false
		}
		for index, candidate := range candidates {
			if other[index] != candidate {
				return false
			}
		}
	}
	return true
}

// TestLoadMagpieResumesFromRecordedPositions is spec L287's cross-process entry: the
// second round reads from the persisted row start and does not re-scan what precedes it.
func TestLoadMagpieResumesFromRecordedPositions(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	older := reference.Add(-48 * time.Hour)
	current := reference.Add(-time.Hour)

	f.active = append(fillerRows(older, 20000), unparseablePrefix(older)...)
	f.active = append(f.active, lines(
		baseRow(current, "msg_now_a", "alias/a", "model-a", "served-a"),
		baseRow(current, "msg_now_b", "alias/b", "model-b", "served-b"))...)
	f.write(t)

	options := loadOptions(f)
	options.Now = reference
	options.Since = reference.Add(-72 * time.Hour)
	// The reference pass must read everything, so it gets a budget no fixture here can
	// exhaust. The passes under test do not inherit a fraction of its measured wall clock:
	// see expiredBudget for why that comparison cannot be made on a shared machine.
	options.LedgerBudget = time.Minute

	// Round one has no positions to consume, so it is the full scan: it must see the
	// ambiguity and the damage, and it must record where each date starts.
	full, err := routing.LoadMagpie(options)
	if err == nil {
		t.Fatalf("the seeded non-object line must surface as damage on a full scan")
	}
	if full.Counts[routing.CounterAmbiguous] != 1 {
		t.Fatalf("ambiguous on the full scan = %v, want 1", full.Counts)
	}
	olderStart, ok := full.State.Position(dateKey(older))
	if !ok {
		t.Fatalf("no position for %s: %+v", dateKey(older), full.State)
	}
	currentStart, ok := full.State.Position(dateKey(current))
	if !ok {
		t.Fatalf("no position for %s: %+v", dateKey(current), full.State)
	}
	if currentStart.Offset <= olderStart.Offset {
		t.Fatalf("the current date must start behind the prefix: %+v then %+v", olderStart, currentStart)
	}

	// Guard that the budget gate is live on this fixture, so the "ledger-budget = 0" below
	// is a result and not an unreachable branch.
	coldOptions := options
	coldOptions.LedgerBudget = expiredBudget()
	cold, _ := routing.LoadMagpie(coldOptions)
	if cold.Counts[routing.CounterLedgerBudget] == 0 {
		t.Fatalf("an expired budget did not bound the positionless read: %v", cold.Counts)
	}

	// Round two: the window narrowed to the current date only, and the positions from
	// round one are handed back. The prefix must now be skipped.
	resumeOptions := options
	resumeOptions.LedgerBudget = time.Minute
	resumeOptions.Since = current
	resumeOptions.PriorPositions = full.State
	resumed, resumedErr := routing.LoadMagpie(resumeOptions)
	if resumedErr != nil {
		t.Errorf("a resumed pass must not report the skipped prefix as damage: %v", resumedErr)
	}
	if resumed.Counts[routing.CounterLedgerBudget] != 0 {
		t.Errorf("ledger-budget = %v, want 0 (the recorded start should make this round cheap)", resumed.Counts)
	}
	if resumed.Counts[routing.CounterAmbiguous] != 0 {
		t.Errorf("ambiguous = %v, want 0 (msg_twice sits before the recorded start)", resumed.Counts)
	}
	for _, want := range []string{"msg_now_a", "msg_now_b"} {
		if _, ok := resumed.Usable(want); !ok {
			t.Errorf("%s was lost by resuming: %v", want, indexedIDs(resumed))
		}
	}
	if _, ok := resumed.Usable("msg_twice"); ok {
		t.Errorf("msg_twice must stay retired even when re-read from its start")
	}
	if _, ok := resumed.State.Position(dateKey(older)); ok {
		t.Errorf("an out-of-window date must not get a position: %+v", resumed.State)
	}
	if again, ok := resumed.State.Position(dateKey(current)); !ok || again != currentStart {
		t.Errorf("resuming must re-record the same start: %+v vs %+v", again, currentStart)
	}
}

// TestLoadMagpieRelocatesAVoidedPosition covers the invalidation branch of spec L267 and
// its acceptance half in L287: a start that no longer describes the bytes in front of it
// is voided and the date is found again, with the same join as a read that never had a
// position at all.
func TestLoadMagpieRelocatesAVoidedPosition(t *testing.T) {
	t.Run("rotation moves the active file", func(t *testing.T) {
		f := newFixture(t)
		reference := noonReference()
		archived := reference.Add(-72 * time.Hour)
		middle := reference.Add(-24 * time.Hour)
		current := reference.Add(-time.Hour)
		// Volume 1 holds an old day, the seeded prefix, and the first row of a day that
		// stays in scope. usage.jsonl holds a day that is about to be rotated.
		f.volumes["usage-000001.jsonl"] = append(
			append(fillerRows(archived, 8000), unparseablePrefix(archived)...),
			lines(baseRow(middle, "msg_v1_middle", "alias/m", "model-m", "served-m"))...)
		f.active = lines(baseRow(current, "msg_live", "alias/n", "model-n", "served-n"))
		f.write(t)

		options := loadOptions(f)
		options.Now = reference
		options.Since = reference.Add(-96 * time.Hour)
		options.LedgerBudget = time.Minute
		first, err := routing.LoadMagpie(options)
		if err == nil {
			t.Fatalf("the first pass reads the seeded prefix and must report it")
		}
		if first.Counts[routing.CounterAmbiguous] != 1 {
			t.Fatalf("ambiguous on the first pass = %v, want 1", first.Counts)
		}
		middleStart, ok := first.State.Position(dateKey(middle))
		if !ok || middleStart.Volume != "1" || middleStart.Offset <= 0 {
			t.Fatalf("the surviving date needs a start behind the prefix: %+v ok=%v", middleStart, ok)
		}
		liveStart, ok := first.State.Position(dateKey(current))
		if !ok {
			t.Fatalf("no position for the active date: %+v", first.State)
		}
		if liveStart.Volume != routing.MagpieVolumeActive || liveStart.Base != 1 {
			t.Fatalf("the active start should carry the volume count: %+v", liveStart)
		}

		// magpie's rotation: usage.jsonl is renamed into the archive and a fresh empty
		// file takes its place, so base moves and the recorded active start is void.
		rotated := filepath.Join(f.root, "usage-archive", "usage-000002.jsonl")
		if err := os.Rename(filepath.Join(f.root, "usage.jsonl"), rotated); err != nil {
			t.Fatalf("rotate the active file: %v", err)
		}
		followUp := lines(baseRow(reference.Add(-30*time.Minute), "msg_live_next", "alias/q", "model-q", "served-q"))
		if err := os.WriteFile(filepath.Join(f.root, "usage.jsonl"),
			stagedPayload(t, followUp, true), 0o600); err != nil {
			t.Fatalf("write the new active file: %v", err)
		}

		secondOptions := options
		secondOptions.Since = middle
		secondOptions.PriorPositions = first.State
		second, err := routing.LoadMagpie(secondOptions)
		if err != nil {
			t.Fatalf("LoadMagpie after rotation: %v", err)
		}
		// Volume 1's surviving start is honored, so its damaged prefix is not parsed.
		if second.Counts[routing.CounterAmbiguous] != 0 {
			t.Errorf("ambiguous = %v, want 0 (volume 1 should resume, not re-scan)", second.Counts)
		}
		if second.Counts[routing.CounterLedgerBudget] != 0 {
			t.Errorf("ledger-budget = %v, want 0", second.Counts)
		}
		// The rotated date relocates: its start now sits in the volume it moved into.
		relocated, ok := second.State.Position(dateKey(current))
		if !ok {
			t.Fatalf("the rotated date lost its position: %+v", second.State)
		}
		if relocated.Volume != "2" || relocated.PrefixHash != routing.PrefixHashOf(nil) {
			t.Errorf("the voided active start was not re-recorded behind the rotation: %+v", relocated)
		}
		if again, ok := second.State.Position(dateKey(middle)); !ok || again != middleStart {
			t.Errorf("a date that stayed put must keep its start: %+v vs %+v", again, middleStart)
		}
		// The join must be exactly what a reader with no positions at all produces.
		cleanOptions := secondOptions
		cleanOptions.PriorPositions = routing.LedgerState{}
		clean, cleanErr := routing.LoadMagpie(cleanOptions)
		if cleanErr == nil {
			t.Fatalf("the positionless pass reads volume 1's damaged prefix and must say so")
		}
		if !indexedEquals(second, clean) {
			t.Errorf("relocated join differs from a full re-read: %v vs %v", indexedIDs(second), indexedIDs(clean))
		}
		for _, want := range []string{"msg_v1_middle", "msg_live", "msg_live_next"} {
			if _, ok := second.Usable(want); !ok {
				t.Errorf("%s missing after relocation: %v", want, indexedIDs(second))
			}
		}
		if _, ok := second.ByResponseID["msg_filler_0"]; ok {
			t.Errorf("a date outside the window must not be indexed: %+v", second.State)
		}
	})

	t.Run("gzip rewrite keeps a start valid", func(t *testing.T) {
		f := newFixture(t)
		reference := noonReference()
		older := reference.Add(-48 * time.Hour)
		current := reference.Add(-time.Hour)
		volumeLines := append(fillerRows(older, 8000), unparseablePrefix(older)...)
		volumeLines = append(volumeLines, lines(baseRow(current, "msg_after", "alias/z", "model-z", "served-z"))...)
		f.volumes["usage-000001.jsonl"] = volumeLines
		f.omitActive = true
		f.write(t)

		options := loadOptions(f)
		options.Now = reference
		options.Since = reference.Add(-72 * time.Hour)
		options.LedgerBudget = time.Minute
		full, err := routing.LoadMagpie(options)
		if err == nil {
			t.Fatalf("the plaintext volume's non-object line should be damage on the first pass")
		}
		start, ok := full.State.Position(dateKey(current))
		if !ok || start.Volume != "1" || start.Offset <= 0 {
			t.Fatalf("expected a start behind the prefix: %+v ok=%v", start, ok)
		}

		// Same batch, compressed: the decompressed stream is byte-identical, so the
		// recorded start stays valid (spec L267 spells this out).
		plain := filepath.Join(f.root, "usage-archive", "usage-000001.jsonl")
		raw, readErr := os.ReadFile(plain)
		if readErr != nil {
			t.Fatalf("read the plaintext volume: %v", readErr)
		}
		if err := os.Remove(plain); err != nil {
			t.Fatalf("remove the plaintext volume: %v", err)
		}
		file, err := os.Create(plain + ".gz")
		if err != nil {
			t.Fatalf("create the gz volume: %v", err)
		}
		writer := gzip.NewWriter(file)
		if _, err := writer.Write(raw); err != nil {
			t.Fatalf("write the gz volume: %v", err)
		}
		if err := writer.Close(); err != nil {
			t.Fatalf("close the gz volume: %v", err)
		}
		if err := file.Close(); err != nil {
			t.Fatalf("close the gz file: %v", err)
		}

		resumeOptions := options
		resumeOptions.Since = current
		resumeOptions.PriorPositions = full.State
		resumed, resumedErr := routing.LoadMagpie(resumeOptions)
		if resumedErr != nil {
			t.Errorf("a gzipped twin of the same batch must not void the start: %v", resumedErr)
		}
		if resumed.Counts[routing.CounterAmbiguous] != 0 {
			t.Errorf("ambiguous = %v, want 0 (the prefix was skipped, not re-read)", resumed.Counts)
		}
		if _, ok := resumed.Usable("msg_after"); !ok {
			t.Errorf("msg_after was lost across the gzip rewrite: %v", indexedIDs(resumed))
		}
		if again, ok := resumed.State.Position(dateKey(current)); !ok || again.Offset != start.Offset ||
			again.PrefixHash != start.PrefixHash {
			t.Errorf("the start moved across the rewrite: %+v vs %+v", again, start)
		}
	})
}

// TestLoadMagpieSkipsDatesAtOrBelowTheBound is spec L267's other half: a date at or
// inside frozenThrough produces no rename, so it needs no index and no position. Whether
// its bytes are re-read is the licence's own question (design addendum 10, N5): a needed
// date's own start skips them, a bound-day witness re-reads them from the stream head.
func TestLoadMagpieSkipsDatesAtOrBelowTheBound(t *testing.T) {
	reference := noonReference()
	frozen := reference.Add(-48 * time.Hour)
	current := reference.Add(-time.Hour)

	t.Run("at or below the bound is not indexed or positioned", func(t *testing.T) {
		// L267's guarantee about a bounded round's frozen dates is about the index and the
		// positions, and it holds whatever the licence says. Whether their bytes are parsed
		// depends on who witnessed the round: the state below is carried only by the bound
		// day's entry (it is the earliest one on disk), and such a round re-reads its era
		// streams from the head - the damage inside the frozen block must travel. The second
		// half runs the other shape: a needed date's own start anchors the round, the frozen
		// bytes behind it stay unparsed, and that is where the skipping economy lives now.
		f := newFixture(t)
		body := append(fillerRows(frozen, 8000), unparseablePrefix(frozen)...)
		body = append(body, lines(baseRow(current, "msg_live", "alias/n", "model-n", "served-n"))...)
		f.active = body
		f.write(t)

		options := loadOptions(f)
		options.Now = reference
		options.Since = reference.Add(-72 * time.Hour)
		options.LedgerBudget = time.Minute
		full, err := routing.LoadMagpie(options)
		if err == nil {
			t.Fatalf("the unbounded round should report the seeded damage")
		}
		liveStart, ok := full.State.Position(dateKey(current))
		if !ok || liveStart.Offset <= 0 {
			t.Fatalf("the current date needs a start behind the frozen block: %+v ok=%v", liveStart, ok)
		}

		bounded := loadOptions(f)
		bounded.Now = reference
		bounded.Since = options.Since
		bounded.PriorPositions = full.State
		bounded.SkipThrough = dateKey(frozen)
		round, roundErr := routing.LoadMagpie(bounded)
		if roundErr == nil {
			t.Errorf("the bound day is the only witness, so the round re-enters its stream at the head and the frozen damage must travel")
		}
		for _, id := range []string{"msg_twice", "msg_filler_0"} {
			if _, ok := round.ByResponseID[id]; ok {
				t.Errorf("%s sits at or below the bound and must not be indexed", id)
			}
		}
		if _, ok := round.State.Position(dateKey(frozen)); ok {
			t.Errorf("a date at or below the bound must not be positioned: %+v", round.State)
		}
		if _, ok := round.Usable("msg_live"); !ok {
			t.Errorf("the date beyond the bound must still join: %v", indexedIDs(round))
		}
		if again, ok := round.State.Position(dateKey(current)); !ok || again != liveStart {
			t.Errorf("re-reading from the head must re-record the same start: %+v vs %+v", again, liveStart)
		}
		// The head read is the same join a reader with no positions at all produces.
		cleanOptions := bounded
		cleanOptions.PriorPositions = routing.LedgerState{}
		clean, cleanErr := routing.LoadMagpie(cleanOptions)
		if cleanErr == nil {
			t.Errorf("the positionless round reads the same bytes and must report the damage too")
		}
		if !indexedEquals(round, clean) {
			t.Errorf("a bound-day round differs from a full re-read: %v vs %v",
				indexedIDs(round), indexedIDs(clean))
		}
		if diff := positionsDiff(round.State, clean.State); diff != "" {
			t.Errorf("positions differ from a full re-read: %s", diff)
		}

		// The economy, honestly scoped: when a needed date's own start anchors the round,
		// the frozen bytes behind it are skipped and never parsed.
		anchored := loadOptions(f)
		anchored.Now = reference
		anchored.Since = current
		anchored.PriorPositions = full.State
		anchored.SkipThrough = dateKey(frozen)
		anchoredRound, anchoredErr := routing.LoadMagpie(anchored)
		if anchoredErr != nil {
			t.Errorf("the frozen prefix behind a needed date's own start must not be parsed: %v", anchoredErr)
		}
		if anchoredRound.Counts[routing.CounterAmbiguous] != 0 {
			t.Errorf("ambiguous = %v, want 0 (msg_twice sits before the anchored start)", anchoredRound.Counts)
		}
		if _, ok := anchoredRound.Usable("msg_live"); !ok {
			t.Errorf("the anchored round lost the needed day: %v", indexedIDs(anchoredRound))
		}
	})

	t.Run("a fully frozen window opens no volume", func(t *testing.T) {
		f := newFixture(t)
		f.volumes["usage-000001.jsonl"] = fillerRows(frozen, 500)
		f.active = lines(baseRow(current, "msg_live", "alias/n", "model-n", "served-n"))
		f.omitActive = true
		f.write(t)

		options := loadOptions(f)
		options.Now = reference
		options.Since = frozen
		options.Until = frozen
		options.LedgerBudget = expiredBudget()
		// Without a bound this window is fully in scope, so this pass is the proof that
		// the gate is reachable at all: an already-expired budget trips the check that
		// runs before the first line is read, which is what makes the ledger-budget = 0
		// asserted below a result rather than an unreachable branch.
		unbounded, _ := routing.LoadMagpie(options)
		if unbounded.Counts[routing.CounterLedgerBudget] == 0 {
			t.Fatalf("the calibration pass should trip an expired budget: %v", unbounded.Counts)
		}

		bounded := options
		bounded.SkipThrough = dateKey(frozen)
		round, roundErr := routing.LoadMagpie(bounded)
		if roundErr != nil {
			t.Errorf("an all-frozen window must not fail the source: %v", roundErr)
		}
		if round.Counts[routing.CounterLedgerBudget] != 0 {
			t.Errorf("ledger-budget = %v, want 0: dates at or below the bound cost nothing (spec L267)", round.Counts)
		}
		if len(round.ByResponseID) != 0 {
			t.Errorf("an all-frozen window indexed %v", indexedIDs(round))
		}

		// The stronger claim: the volume is never opened. A mode that refuses reads
		// would make the pass unreadable if it tried.
		if err := os.Chmod(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl"), 0o000); err != nil {
			t.Fatalf("chmod the volume: %v", err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl"), 0o600)
		})
		unopened, unopenedErr := routing.LoadMagpie(bounded)
		if unopenedErr != nil {
			t.Errorf("the frozen window still opened the archive: %v", unopenedErr)
		}
		if unopened.Presence != routing.PresenceOK {
			t.Errorf("presence = %q, want ok", unopened.Presence)
		}
		if unopened.Counts[routing.CounterLedgerUnreadable] != 0 {
			t.Errorf("ledger-unreadable = %v, want 0", unopened.Counts)
		}
	})
}

// TestLoadMagpieColdStartSkipsVolumesOlderThanTheWindow is the machine that has never
// routed: it has no positions at all, so the only thing that can keep a round out of the
// archive is the volume's own mtime.
func TestLoadMagpieColdStartSkipsVolumesOlderThanTheWindow(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	stale := reference.Add(-30 * 24 * time.Hour)
	current := reference.Add(-time.Hour)
	body := append(fillerRows(stale, 20000), unparseablePrefix(stale)...)
	f.volumes["usage-000001.jsonl"] = body
	f.active = lines(baseRow(current, "msg_today", "alias/t", "model-t", "served-t"))
	f.write(t)

	staleVolume := filepath.Join(f.root, "usage-archive", "usage-000001.jsonl")
	// An append-only volume's mtime is its last row's write; the rename into the
	// archive keeps it and gzip only moves it later.
	if err := os.Chtimes(staleVolume, reference, stale); err != nil {
		t.Fatalf("age the stale volume: %v", err)
	}

	options := loadOptions(f)
	options.Now = reference

	// Calibration: with the window widened over the stale day the volume is in scope,
	// so measure what reading it costs on this machine.
	wide := options
	wide.Since = reference.Add(-40 * 24 * time.Hour)
	wide.LedgerBudget = time.Minute
	scanned, scanErr := routing.LoadMagpie(wide)
	if scanErr == nil {
		t.Fatalf("the wide-window pass should have read the stale volume's damage")
	}
	if scanned.Counts[routing.CounterLedgerBudget] != 0 {
		t.Fatalf("the reference pass was cut short, so its damage says nothing about a full read: %v", scanned.Counts)
	}

	// The real window: two days wide, so a volume last written thirty days ago cannot
	// hold a row inside it. Same ledger, same budget, nothing read from the archive.
	narrow := options
	narrow.Since = reference.Add(-6 * time.Hour)
	narrow.LedgerBudget = time.Minute
	round, roundErr := routing.LoadMagpie(narrow)
	if roundErr != nil {
		t.Errorf("skipping an out-of-window volume must not report damage: %v", roundErr)
	}
	if round.Counts[routing.CounterLedgerBudget] != 0 {
		t.Errorf("ledger-budget = %v, want 0 (counts: %v)", round.Counts, round.Counts)
	}
	if _, ok := round.Usable("msg_today"); !ok {
		t.Errorf("the active file's row was lost: %v", indexedIDs(round))
	}
	if round.Counts[routing.CounterAmbiguous] != 0 {
		t.Errorf("ambiguous = %v, want 0 (the stale volume was never parsed)", round.Counts)
	}

	// Guard that the budget gate is live here, so the zero above is earned rather than
	// assumed. The claim that the archive stayed shut is made below by the damage the
	// volume carries, not by a fraction of some measured wall clock.
	bounded := narrow
	bounded.LedgerBudget = expiredBudget()
	if cut, _ := routing.LoadMagpie(bounded); cut.Counts[routing.CounterLedgerBudget] == 0 {
		t.Fatalf("an expired budget did not bound the read: %v", cut.Counts)
	}

	// Control: the same fixture with a fresh mtime on the stale volume must open it, which
	// proves the mtime bound - not the row dates - is what saved the round. The seeded
	// non-object line is the witness: it can only be reported from bytes that were parsed.
	if err := os.Chtimes(staleVolume, reference, reference); err != nil {
		t.Fatalf("refresh the volume mtime: %v", err)
	}
	_, unagedErr := routing.LoadMagpie(narrow)
	if unagedErr == nil {
		t.Fatal("with a recent mtime the volume must be read and its damage reported")
	}

	// And it is really never opened: refuse reads on it and the round still reports ok.
	if err := os.Chtimes(staleVolume, reference, stale); err != nil {
		t.Fatalf("age the volume again: %v", err)
	}
	if err := os.Chmod(staleVolume, 0o000); err != nil {
		t.Fatalf("chmod the volume: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(staleVolume, 0o600) })
	unopened, unopenedErr := routing.LoadMagpie(narrow)
	if unopenedErr != nil {
		t.Errorf("an out-of-window volume was opened anyway: %v", unopenedErr)
	}
	if unopened.Presence != routing.PresenceOK || unopened.Counts[routing.CounterLedgerUnreadable] != 0 {
		t.Errorf("presence/ledger-unreadable = %q/%v, want ok/0", unopened.Presence, unopened.Counts)
	}
}

// TestLoadMagpieDoesNotRescanVolumesBehindTheRecordedStart is spec L287's other clause:
// the round must not re-scan the volumes that sit before the start it resumes from. The
// control half of the test is the guard that keeps that skip honest: when the window
// reaches back further than anything the recorded starts have ever seen - the shape of a
// machine catching up after being offline - the earlier volumes stay in the read, because
// an unrecorded date could have its first row inside them.
func TestLoadMagpieDoesNotRescanVolumesBehindTheRecordedStart(t *testing.T) {
	reference := noonReference()
	earliest := reference.Add(-72 * time.Hour)
	needed := reference.Add(-24 * time.Hour)

	build := func(t *testing.T) (*magpieFixture, routing.LedgerState) {
		t.Helper()
		f := newFixture(t)
		f.volumes["usage-000001.jsonl"] = append(
			append(fillerRows(earliest, 4000), unparseablePrefix(earliest)...),
			lines(baseRow(earliest, "msg_early", "alias/e", "model-e", "served-e"))...)
		f.volumes["usage-000002.jsonl"] = lines(baseRow(needed, "msg_late", "alias/l", "model-l", "served-l"))
		f.omitActive = true
		f.write(t)

		options := loadOptions(f)
		options.Now = reference
		options.Since = reference.Add(-96 * time.Hour)
		options.LedgerBudget = time.Minute
		wide, err := routing.LoadMagpie(options)
		if err == nil {
			t.Fatal("the reference pass reads volume 1 and must report its damaged line")
		}
		if wide.Counts[routing.CounterAmbiguous] != 1 {
			t.Fatalf("reference ambiguous = %v, want 1", wide.Counts)
		}
		if _, ok := wide.State.Position(dateKey(needed)); !ok {
			t.Fatalf("the reference pass recorded no start for %s: %+v", dateKey(needed), wide.State)
		}
		return f, wide.State
	}

	t.Run("volumes behind the start are not opened", func(t *testing.T) {
		f, positions := build(t)
		options := loadOptions(f)
		options.Now = reference
		options.Since = needed
		options.Until = needed
		options.LedgerBudget = time.Minute
		options.PriorPositions = positions

		// Control that a round without positions is bounded by the budget at all, so the
		// "ledger-budget = 0" below is evidence of a skipped volume rather than of a gate
		// nobody reached. That the skip really happened is volume 1's damaged line, which is
		// only reportable from bytes somebody parsed.
		coldOptions := options
		coldOptions.LedgerBudget = expiredBudget()
		coldOptions.PriorPositions = routing.LedgerState{}
		if cold, _ := routing.LoadMagpie(coldOptions); cold.Counts[routing.CounterLedgerBudget] == 0 {
			t.Fatalf("an expired budget did not bound the positionless read: %v", cold.Counts)
		}
		round, err := routing.LoadMagpie(options)
		if err != nil {
			t.Errorf("volume 1's damaged prefix was read: %v", err)
		}
		if round.Counts[routing.CounterLedgerBudget] != 0 {
			t.Errorf("ledger-budget = %v, want 0 (spec L287: 不重扫起点之前的分卷)", round.Counts)
		}
		if round.Counts[routing.CounterAmbiguous] != 0 {
			t.Errorf("ambiguous = %v, want 0", round.Counts)
		}
		if _, ok := round.Usable("msg_late"); !ok {
			t.Errorf("the needed date's row was lost: %v", indexedIDs(round))
		}
		if _, ok := round.ByResponseID["msg_early"]; ok {
			t.Errorf("an out-of-window date was indexed: %+v", round.State)
		}
		// And volume 1 is never opened at all, not merely not parsed.
		if err := os.Chmod(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl"), 0o000); err != nil {
			t.Fatalf("chmod volume 1: %v", err)
		}
		t.Cleanup(func() {
			_ = os.Chmod(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl"), 0o600)
		})
		unopened, unopenedErr := routing.LoadMagpie(options)
		if unopenedErr != nil {
			t.Errorf("volume 1 was opened anyway: %v", unopenedErr)
		}
		if unopened.Presence != routing.PresenceOK || unopened.Counts[routing.CounterLedgerUnreadable] != 0 {
			t.Errorf("presence/ledger-unreadable = %q/%v, want ok/0", unopened.Presence, unopened.Counts)
		}
	})

	t.Run("a window reaching behind the starts keeps them in the read", func(t *testing.T) {
		f, positions := build(t)
		options := loadOptions(f)
		options.Now = reference
		// One day before the earliest recorded start: msg_early's day is needed and has no
		// recorded start, so volume 1 cannot be excluded.
		options.Since = earliest
		options.Until = needed
		options.PriorPositions = routing.LedgerState{
			Dates: map[string]routing.LedgerPosition{dateKey(needed): positions.Dates[dateKey(needed)]},
		}
		round, err := routing.LoadMagpie(options)
		if err == nil {
			t.Error("a back-dated window must still read volume 1 and report its damage")
		}
		if _, ok := round.Usable("msg_early"); !ok {
			t.Errorf("the back-dated date was skipped: %v", indexedIDs(round))
		}
	})
}

// --- fix round 1: cross-stream relocation and the skipping gate -----------------
//
// Two independent reviews of 804cd759 found that the skipping rules could drop rows the
// round still needed, in four distinct shapes: a rotation moves a date's rows into a new
// archived volume that no position names (F1), a widened window resumes past a day it has
// never positioned (F2), a claimed volume can be gone entirely (I2), and the guard that is
// supposed to cover all three had no test that could tell it was there (F3). Each case
// below is written to fail on the shipped tree and to compare the resumed join against a
// positionless read of the same on-disk layout, which is what spec L287 requires.

// rewriteOneLengthPreserving changes one occurrence of a filler row's model name to a
// same-length spelling, so the stream keeps its byte layout and only its content moves.
// This is the only way to test the prefix-hash check on its own: with the offsets still
// line up, a length test cannot catch the rewrite and only the hash can.
func rewriteOneLengthPreserving(t *testing.T, path string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	from := []byte(`"model":"model-filler"`)
	to := []byte(`"model":"model-fillez"`)
	if len(from) != len(to) {
		t.Fatalf("fixture rewrite is not length preserving: %d vs %d", len(from), len(to))
	}
	if !bytes.Contains(raw, from) {
		t.Fatal("fixture has no filler row to rewrite")
	}
	if err := os.WriteFile(path, bytes.Replace(raw, from, to, 1), 0o600); err != nil {
		t.Fatal(err)
	}
}

// unusableRow is a ledger row that is real but cannot be a date's start: magpie records a
// failed attempt with no billable response, and the loader skips it without noting damage.
func unusableRow(at time.Time, responseID string) ledgerRow {
	row := baseRow(at, responseID, "alias/u", "model-u", "served-u")
	row["status"] = 500
	return row
}

// TestLoadMagpieRotationKeepsEveryNeededRow is F1: after a rotation no stream claims the
// new archived volume (the recorded starts still say "active"), so the skipping rule
// dropped that volume whole. The probe shape is the reviewer's: one response id on the
// first day, a second day behind it, then the active file renamed and the first id written
// again. A resumed round must therefore retire msg_dup exactly like a full read does -
// skipping it away would both lose rows and let a rename through that "two rows, no answer"
// is supposed to refuse.
func TestLoadMagpieRotationKeepsEveryNeededRow(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	dayOne := reference.Add(-48 * time.Hour)
	dayTwo := reference.Add(-time.Hour)
	f.volumes["usage-000001.jsonl"] = lines(baseRow(reference.Add(-96*time.Hour), "msg_v1", "alias/v", "model-v", "served-v"))
	f.active = lines(
		baseRow(dayOne, "msg_dup", "alias/one", "model-one", "served-one"),
		baseRow(dayTwo, "msg_daytwo", "alias/two", "model-two", "served-two"))
	f.write(t)

	options := loadOptions(f)
	options.Now = reference
	options.Since = dayOne
	options.LedgerBudget = time.Minute
	first, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("the positionless pass: %v", err)
	}
	if first.State.Dates[dateKey(dayOne)].Volume != routing.MagpieVolumeActive ||
		first.State.Dates[dateKey(dayOne)].Base != 1 {
		t.Fatalf("round A positions: %+v", first.State.Dates)
	}

	// magpie rotates: usage.jsonl becomes usage-000002.jsonl and a fresh file starts.
	if err := os.Rename(filepath.Join(f.root, "usage.jsonl"),
		filepath.Join(f.root, "usage-archive", "usage-000002.jsonl")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.root, "usage.jsonl"),
		stagedPayload(t, lines(baseRow(reference.Add(-30*time.Minute), "msg_dup",
			"alias/again", "model-again", "served-again")), true), 0o600); err != nil {
		t.Fatal(err)
	}

	resumedOptions := options
	resumedOptions.PriorPositions = first.State
	resumed, err := routing.LoadMagpie(resumedOptions)
	if err != nil {
		t.Fatalf("resumed pass: %v", err)
	}
	clean, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("positionless pass over the rotated layout: %v", err)
	}
	if got := clean.Counts[routing.CounterAmbiguous]; got != 1 {
		t.Fatalf("the fixture must duplicate msg_dup across streams for a full read to see it: %v", clean.Counts)
	}
	if !indexedEquals(resumed, clean) {
		t.Errorf("the rotated volume was skipped: resumed=%v full=%v", indexedIDs(resumed), indexedIDs(clean))
	}
	if got := resumed.Counts[routing.CounterAmbiguous]; got != 1 {
		t.Errorf("ambiguous = %d, want 1 (msg_dup now lives in two streams; skipping one would let a rename through): %v",
			got, resumed.Counts)
	}
	if _, ok := resumed.Usable("msg_dup"); ok {
		t.Errorf("msg_dup answered despite appearing twice: %v", indexedIDs(resumed))
	}
	if _, ok := resumed.Usable("msg_daytwo"); !ok {
		t.Errorf("the day that rotated with the file was lost: %v", indexedIDs(resumed))
	}
	if _, ok := resumed.State.Position(dateKey(dayOne)); !ok {
		t.Errorf("the rotated day keeps no position, so every later round relocates it again: %+v", resumed.State.Dates)
	}
	if diff := positionsDiff(resumed.State, clean.State); diff != "" {
		t.Errorf("positions after rotation differ from a full re-read: %s", diff)
	}
}

// TestLoadMagpieResumeKeepsADaysTailBehindTheRotation is the shape a per-date start cannot
// prove: a day whose run crosses a rotation boundary keeps its position in the volume where
// it began, while the next day's start sits inside the *newer* volume behind that tail. A
// round that honours the newer volume's own offset never reads the bytes between its head and
// that offset, so the second sighting of a duplicated response id is skipped - and the id a
// full scan retires as ambiguous comes back as a trusted candidate, permanently, in
// routing.json.
func TestLoadMagpieResumeKeepsADaysTailBehindTheRotation(t *testing.T) {
	f := newFixture(t)
	dayOne := time.Date(2026, 12, 23, 8, 0, 0, 0, time.UTC)
	dayTwo := time.Date(2026, 12, 24, 8, 0, 0, 0, time.UTC)
	// Volume 1 ends inside 12-23 and volume 2 opens with that day's tail, so 12-23 is the
	// day that straddles the boundary.
	f.volumes["usage-000001.jsonl"] = lines(baseRow(dayOne, "msg_dup", "alias/one", "model-one", "served-one"))
	f.volumes["usage-000002.jsonl"] = lines(
		baseRow(dayOne, "msg_dup", "alias/one", "model-second", "served-second"),
		baseRow(dayTwo, "msg_next", "alias/two", "model-two", "served-two"))
	f.omitActive = true
	f.write(t)

	options := loadOptions(f)
	options.Now = dayTwo
	options.Since = dayOne
	options.Until = dayTwo
	options.LedgerBudget = time.Minute

	full, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("positionless pass: %v", err)
	}
	// The fixture must be the straddle shape: 12-23's start is in volume 1 and 12-24's start
	// is behind volume 2's head, which is the only reason a resume can lose a row here.
	if got := full.State.Dates[dateKey(dayOne)].Volume; got != "1" {
		t.Fatalf("12-23 start volume = %q, want 1: %+v", got, full.State.Dates)
	}
	nextStart := full.State.Dates[dateKey(dayTwo)]
	if nextStart.Volume != "2" || nextStart.Offset == 0 {
		t.Fatalf("12-24 must start inside volume 2 behind its head: %+v", nextStart)
	}
	if got := full.Counts[routing.CounterAmbiguous]; got != 1 {
		t.Fatalf("the positionless pass must retire msg_dup: %v", full.Counts)
	}

	resumeOptions := options
	resumeOptions.PriorPositions = full.State
	resumed, err := routing.LoadMagpie(resumeOptions)
	if err != nil {
		t.Fatalf("resumed pass: %v", err)
	}
	if got := resumed.Counts[routing.CounterAmbiguous]; got != 1 {
		t.Errorf("ambiguous = %v, want 1 (volume 2's head was skipped, so the duplicate went unseen): %v",
			got, resumed.Counts)
	}
	if _, ok := resumed.Usable("msg_dup"); ok {
		t.Errorf("an id a full scan retires was answered after the resume: %v", indexedIDs(resumed))
	}
	if !indexedEquals(resumed, full) {
		t.Errorf("the resumed join differs from a full read: resumed=%v full=%v",
			indexedIDs(resumed), indexedIDs(full))
	}
	if diff := positionsDiff(resumed.State, full.State); diff != "" {
		t.Errorf("positions after the resume differ from a full read: %s", diff)
	}
}

// TestLoadMagpieWideWindowDoesNotResumePastUnpositionedDays is F2: the
// positionsCoverWindow guard was wired to the whole-volume rule only, so a back-dated
// window still resumed each stream past a day it had never positioned - and because that
// day has no position, nothing ever put it back.
func TestLoadMagpieWideWindowDoesNotResumePastUnpositionedDays(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	early := reference.Add(-72 * time.Hour)
	late := reference.Add(-24 * time.Hour)
	f.active = append(
		append(lines(baseRow(early, "msg_early_a", "alias/e", "model-e", "served-e"),
			baseRow(early, "msg_early_b", "alias/e", "model-e", "served-e")),
			fillerRows(late, 40)...),
		lines(baseRow(late, "msg_late", "alias/l", "model-l", "served-l"))...)
	f.write(t)

	// A round positioned only the later day (the shape of yesterday's sync).
	narrow := loadOptions(f)
	narrow.Now = reference
	narrow.Since = late
	narrow.Until = late
	narrow.LedgerBudget = time.Minute
	seed, err := routing.LoadMagpie(narrow)
	if err != nil {
		t.Fatalf("seed pass: %v", err)
	}
	if _, ok := seed.State.Position(dateKey(early)); ok {
		t.Fatalf("the early day must not be positioned by a window that excludes it: %+v", seed.State.Dates)
	}
	if seed.State.Dates[dateKey(late)].Offset <= 0 {
		t.Fatalf("the later day needs a start behind the early block: %+v", seed.State.Dates)
	}

	wide := narrow
	wide.Since = early
	wide.Until = reference
	wide.PriorPositions = seed.State
	resumed, err := routing.LoadMagpie(wide)
	if err != nil {
		t.Fatalf("back-dated pass: %v", err)
	}
	cleanOptions := wide
	cleanOptions.PriorPositions = routing.LedgerState{}
	clean, cleanErr := routing.LoadMagpie(cleanOptions)
	if cleanErr != nil {
		t.Fatalf("positionless back-dated pass: %v", cleanErr)
	}
	if !indexedEquals(resumed, clean) {
		t.Errorf("the widened window resumed past days it has no start for: resumed=%v full=%v",
			indexedIDs(resumed), indexedIDs(clean))
	}
	if diff := positionsDiff(resumed.State, clean.State); diff != "" {
		t.Errorf("the widened window froze positions for days it never read: %s", diff)
	}
	for _, want := range []string{"msg_early_a", "msg_early_b", "msg_late"} {
		if _, ok := resumed.Usable(want); !ok {
			t.Errorf("%s missing from the widened window: %v", want, indexedIDs(resumed))
		}
	}
}

// TestLoadMagpieRewrittenPrefixVoidedTheStart is F3.1: the prefix hash is the only guard
// left when a volume is rewritten in place with the same byte layout. Without it the pass
// opens the stream on bytes it never verified and freezes the wrong start in routing.json.
func TestLoadMagpieRewrittenPrefixVoidedTheStart(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	older := reference.Add(-48 * time.Hour)
	current := reference.Add(-time.Hour)
	f.active = append(
		append(fillerRows(older, 400), "this line is not a ledger object"),
		lines(baseRow(current, "msg_current", "alias/c", "model-c", "served-c"))...)
	f.write(t)
	activePath := filepath.Join(f.root, "usage.jsonl")

	options := loadOptions(f)
	options.Now = reference
	options.Since = current
	options.Until = current
	options.LedgerBudget = time.Minute
	seed, err := routing.LoadMagpie(options)
	if err == nil {
		t.Fatal("the positionless pass reads the damaged line and must say so")
	}
	start, ok := seed.State.Position(dateKey(current))
	if !ok || start.Offset <= 0 {
		t.Fatalf("the current day needs a start behind the prefix: %+v ok=%v", start, ok)
	}

	// Control: untouched bytes, the prefix is verified and the damaged line is skipped.
	untouchedOptions := options
	untouchedOptions.PriorPositions = seed.State
	untouched, untouchedErr := routing.LoadMagpie(untouchedOptions)
	if untouchedErr != nil {
		t.Fatalf("an unmodified prefix must be trusted: %v", untouchedErr)
	}
	if _, ok := untouched.Usable("msg_current"); !ok {
		t.Fatalf("the verified resume lost the row: %v", indexedIDs(untouched))
	}

	// Same length, different content: only the hash can notice, and the round must then
	// re-read from the head - which is observable because the head contains the damage.
	rewriteOneLengthPreserving(t, activePath)
	rewritten, rewrittenErr := routing.LoadMagpie(untouchedOptions)
	if rewrittenErr == nil {
		t.Errorf("the pass started parsing on unverified bytes instead of re-reading from the head")
	}
	if _, ok := rewritten.Usable("msg_current"); !ok {
		t.Errorf("the row was lost after relocating: %v", indexedIDs(rewritten))
	}
	if again, ok := rewritten.State.Position(dateKey(current)); !ok || again.Offset != start.Offset {
		t.Errorf("a re-read from the head must land on the same start: %+v vs %+v", again, start)
	}
}

// TestLoadMagpieResumesAtTheEarliestNeededStart is F3.2: two needed dates in one stream,
// starts X < Y. Resuming at Y (the largest) jumps X's rows entirely.
func TestLoadMagpieResumesAtTheEarliestNeededStart(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	first := reference.Add(-48 * time.Hour)
	second := reference.Add(-24 * time.Hour)
	// The failed attempt cannot be a date's start, so the first day is positioned behind
	// it and both days carry an offset above zero.
	body := lines(unusableRow(first, "msg_failed"))
	body = append(body, lines(
		baseRow(first, "msg_first_a", "alias/1", "model-1", "served-1"),
		baseRow(first, "msg_first_b", "alias/1", "model-1", "served-1"))...)
	body = append(body, fillerRows(second, 20)...)
	body = append(body, lines(baseRow(second, "msg_second", "alias/2", "model-2", "served-2"))...)
	f.active = body
	f.write(t)

	options := loadOptions(f)
	options.Now = reference
	options.Since = first
	options.Until = reference
	options.LedgerBudget = time.Minute
	seed, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("seed pass: %v", err)
	}
	firstStart, okFirst := seed.State.Position(dateKey(first))
	secondStart, okSecond := seed.State.Position(dateKey(second))
	if !okFirst || !okSecond || !(firstStart.Offset < secondStart.Offset) {
		t.Fatalf("need two ordered starts: %+v", seed.State.Dates)
	}

	resumedOptions := options
	resumedOptions.PriorPositions = seed.State
	resumed, err := routing.LoadMagpie(resumedOptions)
	if err != nil {
		t.Fatalf("resumed pass: %v", err)
	}
	for _, want := range []string{"msg_first_a", "msg_first_b", "msg_second"} {
		if _, ok := resumed.Usable(want); !ok {
			t.Errorf("%s missing: the round did not resume at the earliest needed start %v", want, resumed.Counts)
		}
	}
	if again, ok := resumed.State.Position(dateKey(first)); !ok || again.Offset != firstStart.Offset {
		t.Errorf("the earliest start moved: %+v vs %+v", again, firstStart)
	}
}

// TestLoadMagpieStaleActiveBaseIsVoidedEvenWhenThePrefixMatches is F3.3: the new active
// file is at least as long as the recorded offset and its prefix is byte-identical, so
// neither the length test nor the hash can notice the rotation. Only the base rule can,
// and what it must prevent is the skipping rule treating the rotated volume as unneeded.
func TestLoadMagpieStaleActiveBaseIsVoidedEvenWhenThePrefixMatches(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	old := reference.Add(-96 * time.Hour)
	dayOne := reference.Add(-48 * time.Hour)
	dayTwo := reference.Add(-24 * time.Hour)
	f.volumes["usage-000001.jsonl"] = lines(baseRow(old, "msg_old", "alias/o", "model-o", "served-o"))
	// The block in front of the first needed day must not be dated on that day itself, or
	// the day would be positioned at offset zero and the round would not resume at all.
	f.active = append(
		append(fillerRows(reference.Add(-200*time.Hour), 60),
			lines(baseRow(dayOne, "msg_day_one", "alias/1", "model-1", "served-1"))...),
		lines(baseRow(dayTwo, "msg_day_two", "alias/2", "model-2", "served-2"))...)
	f.write(t)
	activePath := filepath.Join(f.root, "usage.jsonl")

	options := loadOptions(f)
	options.Now = reference
	options.Since = dayOne
	options.Until = reference
	options.LedgerBudget = time.Minute
	seed, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("seed pass: %v", err)
	}
	dayOneStart := seed.State.Dates[dateKey(dayOne)]
	if dayOneStart.Volume != routing.MagpieVolumeActive || dayOneStart.Base != 1 || dayOneStart.Offset <= 0 {
		t.Fatalf("the seed needs an active start above the head: %+v", seed.State.Dates)
	}
	raw, readErr := os.ReadFile(activePath)
	if readErr != nil {
		t.Fatal(readErr)
	}
	prefix := append([]byte(nil), raw[:dayOneStart.Offset]...)

	// Rotate, then rebuild an active file whose first dayOneStart.Offset bytes are the
	// same bytes - the hash check passes - and whose tail continues the same day.
	if err := os.Rename(activePath, filepath.Join(f.root, "usage-archive", "usage-000002.jsonl")); err != nil {
		t.Fatal(err)
	}
	tail := append(append([]byte(nil), prefix...), stagedPayload(t,
		lines(baseRow(dayTwo, "msg_day_two_again", "alias/2b", "model-2b", "served-2b")), true)...)
	if err := os.WriteFile(activePath, tail, 0o600); err != nil {
		t.Fatal(err)
	}

	resumedOptions := options
	resumedOptions.PriorPositions = seed.State
	resumed, err := routing.LoadMagpie(resumedOptions)
	if err != nil {
		t.Fatalf("resumed pass: %v", err)
	}
	cleanOptions := resumedOptions
	cleanOptions.PriorPositions = routing.LedgerState{}
	clean, cleanErr := routing.LoadMagpie(cleanOptions)
	if cleanErr != nil {
		t.Fatalf("positionless pass: %v", cleanErr)
	}
	if !indexedEquals(resumed, clean) {
		t.Errorf("the rotated volume was skipped on the strength of a stale active base: resumed=%v full=%v",
			indexedIDs(resumed), indexedIDs(clean))
	}
	if _, ok := resumed.Usable("msg_day_two"); !ok {
		t.Errorf("msg_day_two lived in the file that was rotated away and was dropped: %v", indexedIDs(resumed))
	}
	if diff := positionsDiff(resumed.State, clean.State); diff != "" {
		t.Errorf("positions after a stale-base void differ from a full re-read: %s", diff)
	}
}

// TestLoadMagpiePositionOnADeletedVolumeStopsTheSkipping is I2: L267 lists "the volume is
// not there" as an invalidation trigger, and a position that names a missing volume never
// reaches the per-stream checks at all, because those iterate the streams that exist. Left
// alone it reads as "no stream needs the older volumes" and drops them silently.
func TestLoadMagpiePositionOnADeletedVolumeStopsTheSkipping(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	dayOne := reference.Add(-72 * time.Hour)
	dayTwo := reference.Add(-24 * time.Hour)
	f.volumes["usage-000001.jsonl"] = append(fillerRows(dayOne, 60),
		lines(baseRow(dayOne, "msg_day_one", "alias/1", "model-1", "served-1"))...)
	f.volumes["usage-000002.jsonl"] = append(fillerRows(dayOne, 60),
		lines(baseRow(dayOne, "msg_day_one_late", "alias/1", "model-1", "served-1"))...)
	f.active = append(fillerRows(dayTwo, 20),
		lines(baseRow(dayTwo, "msg_day_two", "alias/2", "model-2", "served-2"))...)
	f.write(t)

	options := loadOptions(f)
	options.Now = reference
	options.Since = dayOne
	options.Until = reference
	options.LedgerBudget = time.Minute
	seed, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("seed pass: %v", err)
	}
	if seed.State.Dates[dateKey(dayOne)].Volume != "1" || seed.State.Dates[dateKey(dayTwo)].Volume != routing.MagpieVolumeActive {
		t.Fatalf("seed layout: %+v", seed.State.Dates)
	}

	// The oldest volume disappears (backup rotation, an operator cleaning house).
	if err := os.Remove(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl")); err != nil {
		t.Fatal(err)
	}

	resumedOptions := options
	resumedOptions.PriorPositions = seed.State
	resumed, err := routing.LoadMagpie(resumedOptions)
	if err != nil {
		t.Fatalf("pass with a position naming a missing volume: %v", err)
	}
	if len(resumed.ByResponseID) == 0 {
		t.Fatalf("the round indexed nothing: %+v", resumed.Counts)
	}
	for _, want := range []string{"msg_day_one_late", "msg_day_two"} {
		if _, ok := resumed.Usable(want); !ok {
			t.Errorf("%s missing: the missing volume silently ended the read: %v", want, indexedIDs(resumed))
		}
	}
	cleanOptions := resumedOptions
	cleanOptions.PriorPositions = routing.LedgerState{}
	clean, cleanErr := routing.LoadMagpie(cleanOptions)
	if cleanErr != nil {
		t.Fatalf("positionless pass: %v", cleanErr)
	}
	if !indexedEquals(resumed, clean) {
		t.Errorf("join differs from a full re-read: resumed=%v full=%v", indexedIDs(resumed), indexedIDs(clean))
	}
	if diff := positionsDiff(resumed.State, clean.State); diff != "" {
		t.Errorf("positions after a missing volume differ from a full re-read: %s", diff)
	}
}

// TestLoadMagpieWindowUpperBoundStopsAtTheRoundDay is I3 (spec L265, and the CC Switch side
// already does this): the upper bound is min(opts.Until, the round's own day). Without the
// clamp a future --until, or a ledger row whose clock ran ahead, enters the index and can
// produce a rename for a day the collector round has not reached.
func TestLoadMagpieWindowUpperBoundStopsAtTheRoundDay(t *testing.T) {
	f := newFixture(t)
	reference := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	f.active = lines(
		baseRow(reference.Add(-3*time.Hour), "msg_today", "alias/t", "model-t", "served-t"),
		baseRow(reference.Add(24*time.Hour), "msg_tomorrow", "alias/x", "model-x", "served-x"),
		baseRow(reference.Add(48*time.Hour), "msg_later", "alias/y", "model-y", "served-y"))
	f.write(t)

	options := loadOptions(f)
	options.Now = reference
	options.Since = reference.Add(-24 * time.Hour)
	options.Until = reference.Add(10 * 24 * time.Hour)
	index, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("LoadMagpie: %v", err)
	}
	if _, ok := index.Usable("msg_today"); !ok {
		t.Fatalf("the round's own day must be indexed: %v", indexedIDs(index))
	}
	for _, forbidden := range []string{"msg_tomorrow", "msg_later"} {
		if _, ok := index.Usable(forbidden); ok {
			t.Errorf("%s is dated beyond the round day and must not enter the index: %v", forbidden, indexedIDs(index))
		}
	}
	for date := range index.State.Dates {
		if date > dateKey(reference) {
			t.Errorf("a position was recorded for %s, past the round day %s", date, dateKey(reference))
		}
	}
}

// TestLoadMagpieAClaimedVolumeSurvivesTheMTimeBound is the other half of I2: the裁定扩展
// may not silently contradict the state. A volume whose mtime says "nothing in the window
// can be inside it" is still opened when a date this round needs has its recorded start in
// there - mtime is a guess about file age, the position is a fact this client wrote about
// these bytes, and dropping the volume would leave that position permanently unresolvable.
// The second subtest keeps the bound's own effect honest: with no positions to disagree, the
// same volume is not opened at all.
func TestLoadMagpieAClaimedVolumeSurvivesTheMTimeBound(t *testing.T) {
	reference := noonReference()
	current := reference.Add(-time.Hour)
	stale := reference.Add(-30 * 24 * time.Hour)

	build := func(t *testing.T) (*magpieFixture, routing.LedgerState) {
		t.Helper()
		f := newFixture(t)
		// The prefix block is dated sixty days back, outside even the reference window, or it
		// would become the day's own start at offset zero.
		f.volumes["usage-000001.jsonl"] = append(fillerRows(reference.Add(-60*24*time.Hour), 200),
			lines(baseRow(current, "msg_claimed", "alias/c", "model-c", "served-c"))...)
		f.omitActive = true
		f.write(t)
		volume := filepath.Join(f.root, "usage-archive", "usage-000001.jsonl")
		if err := os.Chtimes(volume, stale, stale); err != nil {
			t.Fatalf("age the volume: %v", err)
		}
		// A wide window reaches back far enough that the mtime bound cannot apply, so this
		// pass is the one that gets to record where the day starts.
		options := loadOptions(f)
		options.Now = reference
		options.Since = reference.Add(-40 * 24 * time.Hour)
		options.LedgerBudget = time.Minute
		full, err := routing.LoadMagpie(options)
		if err != nil {
			t.Fatalf("reference pass: %v", err)
		}
		start, ok := full.State.Position(dateKey(current))
		if !ok || start.Volume != "1" || start.Offset <= 0 {
			t.Fatalf("the reference pass must position the day inside the volume: %+v ok=%v", full.State, ok)
		}
		return f, full.State
	}

	t.Run("a claimed volume is opened even though its mtime is old", func(t *testing.T) {
		f, positions := build(t)
		options := loadOptions(f)
		options.Now = reference
		options.Since = reference.Add(-6 * time.Hour)
		options.LedgerBudget = time.Minute
		options.PriorPositions = positions
		round, err := routing.LoadMagpie(options)
		if err != nil {
			t.Fatalf("resumed pass: %v", err)
		}
		if _, ok := round.Usable("msg_claimed"); !ok {
			t.Errorf("the volume a needed date claims was skipped on its mtime: %v", indexedIDs(round))
		}
		if again, ok := round.State.Position(dateKey(current)); !ok || again != start(round, current) {
			t.Errorf("the claimed start did not survive the round: %+v ok=%v", again, ok)
		}
	})

	t.Run("without a claim the same volume stays closed", func(t *testing.T) {
		f, _ := build(t)
		options := loadOptions(f)
		options.Now = reference
		options.Since = reference.Add(-6 * time.Hour)
		options.LedgerBudget = expiredBudget()
		cut, _ := routing.LoadMagpie(options)
		if cut.Counts[routing.CounterLedgerBudget] != 0 {
			t.Errorf("an unclaimed stale volume was opened and burned the budget: %v", cut.Counts)
		}
		if _, ok := cut.Usable("msg_claimed"); ok {
			t.Errorf("the mtime bound stopped working: %v", indexedIDs(cut))
		}
	})
}

func start(index routing.MagpieIndex, at time.Time) routing.LedgerPosition {
	position, _ := index.State.Position(at.Format("2006-01-02"))
	return position
}

// TestLoadMagpieStaleOldPositionDoesNotLicenseSkipping is N1 from the fix-1 re-review:
// positionsCoverWindow used the unfiltered PriorPositions.Dates to decide whether the round
// may skip, while resolveStarts built claims only for needed dates. routing.json is
// merge-on-write and frozenThrough never advances, so a position from a long-past day stays
// on disk forever; if that stale earliest date satisfies "earliest <= lower", the round is
// licensed to drop whole volumes holding needed days that have never been positioned at all.
// Those days then stay unpositioned and are dropped again on every later round.
func TestLoadMagpieStaleOldPositionDoesNotLicenseSkipping(t *testing.T) {
	f := newFixture(t)
	reference := noonReference()
	stale := reference.Add(-7 * 24 * time.Hour)
	dayA := reference.Add(-72 * time.Hour)
	dayB := reference.Add(-48 * time.Hour)
	dayC := reference.Add(-24 * time.Hour)

	// The stale position is dated well before the window and never needed; days A and B sit
	// inside the window with no position, day C has one in the active stream.
	f.volumes["usage-000001.jsonl"] = append(fillerRows(stale, 60),
		lines(baseRow(dayA, "msg_day_a", "alias/a", "model-a", "served-a"))...)
	f.volumes["usage-000002.jsonl"] = lines(
		baseRow(dayB, "msg_day_b", "alias/b", "model-b", "served-b"))
	f.active = lines(baseRow(dayC, "msg_day_c", "alias/c", "model-c", "served-c"))
	f.write(t)

	options := loadOptions(f)
	options.Now = reference
	options.Since = dayA
	options.Until = reference
	options.LedgerBudget = time.Minute
	clean, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("positionless pass: %v", err)
	}
	dayCPosition, ok := clean.State.Position(dateKey(dayC))
	if !ok || dayCPosition.Volume != routing.MagpieVolumeActive {
		t.Fatalf("the positionless pass must position day C in the active stream: %+v", clean.State)
	}

	// Disk state also carries a stale old position that is not in this round's window. Its
	// presence used to satisfy positionsCoverWindow on its own.
	stalePositions := routing.LedgerState{Dates: map[string]routing.LedgerPosition{
		dateKey(stale): {Volume: "1", Offset: 0, PrefixHash: routing.PrefixHashOf(nil)},
		dateKey(dayC):  dayCPosition,
	}}
	resumedOptions := options
	resumedOptions.PriorPositions = stalePositions
	resumed, err := routing.LoadMagpie(resumedOptions)
	if err != nil {
		t.Fatalf("resumed pass: %v", err)
	}
	if !indexedEquals(resumed, clean) {
		t.Errorf("volumes holding unpositioned needed days were skipped: resumed=%v full=%v",
			indexedIDs(resumed), indexedIDs(clean))
	}
	for _, want := range []string{"msg_day_a", "msg_day_b", "msg_day_c"} {
		if _, ok := resumed.Usable(want); !ok {
			t.Errorf("%s was lost: a stale out-of-window position licensed the skip", want)
		}
	}
	// Skipping those volumes meant never recording starts for their days, so the loss
	// repeated on every subsequent round instead of self-healing.
	if diff := positionsDiff(resumed.State, clean.State); diff != "" {
		t.Errorf("the round failed to record positions for the skipped days: %s", diff)
	}

	// The bound's own day is the one stale-looking entry that may witness coverage: a round
	// carrying frozenThrough has, by construction, no needed date at or behind the effective
	// left end. A date *older* than the bound must not stand in for it - that is the same
	// license this test exists to remove.
	bounded := resumedOptions
	bounded.SkipThrough = dateKey(reference.Add(-96 * time.Hour))
	staleOnly := routing.LedgerState{Dates: map[string]routing.LedgerPosition{
		dateKey(stale): {Volume: "1", Offset: 0, PrefixHash: routing.PrefixHashOf(nil)},
		dateKey(dayC):  dayCPosition,
	}}
	bounded.PriorPositions = staleOnly
	round, roundErr := routing.LoadMagpie(bounded)
	if roundErr != nil {
		t.Fatalf("bounded resumed pass: %v", roundErr)
	}
	if !indexedEquals(round, clean) {
		t.Errorf("a position older than the bound licensed the drop: resumed=%v full=%v",
			indexedIDs(round), indexedIDs(clean))
	}

	// Even a witness on the bound day itself is void while the state still carries something
	// older: that older entry is proof the state spans a region this round does not classify,
	// which is exactly what makes an old position untrustworthy above.
	onBound := routing.LedgerState{Dates: map[string]routing.LedgerPosition{
		dateKey(reference.Add(-96 * time.Hour)): {Volume: "1", Offset: 0, PrefixHash: routing.PrefixHashOf(nil)},
		dateKey(stale):                          {Volume: "1", Offset: 0, PrefixHash: routing.PrefixHashOf(nil)},
		dateKey(dayC):                           dayCPosition,
	}}
	bounded.PriorPositions = onBound
	licensed, licensedErr := routing.LoadMagpie(bounded)
	if licensedErr != nil {
		t.Fatalf("bounded pass with a witness on the bound day: %v", licensedErr)
	}
	if !indexedEquals(licensed, clean) {
		t.Errorf("an older leftover entry next to the bound-day witness still licensed the drop: resumed=%v full=%v",
			indexedIDs(licensed), indexedIDs(clean))
	}
}

// TestLoadMagpieBoundDayPositionOnlyFloorsTheDrop is N1' from the fix-2 re-review: the bound
// day's recorded start says where the frozen era begins, and nothing more. Reading it as a
// licence for the whole round let `first` land on the stream of a later needed date, which
// dropped every stream in between - including one holding a needed day that has never been
// positioned, whose rows are therefore never read and whose start is therefore never written,
// so the loss repeats on each later round. The bound position may only bound how far the drop
// reaches. N5 from the fix-3 re-review narrows it one step further: it also licenses no
// in-stream byte skipping, because a needed day that was never positioned can hold its first
// rows between the era's entrance and another date's recorded start. The test now reads: the
// streams between the floor and the starts stay in the read (①), an unlocatable witness drops
// nothing (②), the whole-stream drop survives while every surviving stream enters at its head
// (③), and the floor never lifts the front past a honoured start (④). The ambiguity half of
// N5 - the skipped bytes turning ids a full scan retires into trusted candidates - is the ship
// case TestLoadMagpieBoundDayLicenceNeverSkipsBytesInsideOneStream.
func TestLoadMagpieBoundDayPositionOnlyFloorsTheDrop(t *testing.T) {
	reference := noonReference()
	bound := reference.Add(-6 * 24 * time.Hour)
	middle := reference.Add(-4 * 24 * time.Hour)
	latest := reference.Add(-2 * 24 * time.Hour)

	// The bound era sits in volume 1, an unpositioned needed day in volume 2, and the newest
	// needed day in the live file: exactly the shape where honouring only the last start drops
	// the volume in between.
	build := func(t *testing.T) *magpieFixture {
		t.Helper()
		f := newFixture(t)
		f.volumes["usage-000001.jsonl"] = append(fillerRows(bound, 40),
			lines(baseRow(bound, "msg_bound", "alias/b", "model-b", "served-b"))...)
		f.volumes["usage-000002.jsonl"] = lines(
			baseRow(middle, "msg_middle", "alias/m", "model-m", "served-m"))
		f.active = lines(baseRow(latest, "msg_latest", "alias/l", "model-l", "served-l"))
		f.write(t)
		return f
	}
	options := func(f *magpieFixture) routing.LoadOptions {
		o := loadOptions(f)
		o.Now = reference
		o.Since = middle
		o.LedgerBudget = time.Minute
		o.SkipThrough = dateKey(bound)
		return o
	}
	// The state holds the bound day's start and the newest day's start, and nothing for the
	// day between them. That is what an earlier round truncated inside the bound era leaves.
	// The state this shape comes from: a round that classified the bound era and the newest day
	// and never wrote a start for the day between them. The seed pass runs without a bound, or
	// it would not position the bound day at all and the fixture would prove nothing.
	seed := func(t *testing.T, f *magpieFixture) routing.LedgerState {
		t.Helper()
		broad := loadOptions(f)
		broad.Now = reference
		broad.Since = bound
		broad.LedgerBudget = time.Minute
		full, err := routing.LoadMagpie(broad)
		if err != nil {
			t.Fatalf("seed pass: %v", err)
		}
		boundStart, okBound := full.State.Position(dateKey(bound))
		latestStart, okLatest := full.State.Position(dateKey(latest))
		if !okBound || !okLatest {
			t.Fatalf("the seed pass positioned neither end: %+v", full.State)
		}
		if boundStart.Volume != "1" || latestStart.Volume != routing.MagpieVolumeActive {
			t.Fatalf("the fixture must straddle three streams: %+v", full.State)
		}
		if _, ok := full.State.Position(dateKey(middle)); !ok {
			t.Fatalf("the seed pass must have seen the middle day (the state below drops it): %+v", full.State)
		}
		return routing.LedgerState{Dates: map[string]routing.LedgerPosition{
			dateKey(bound):  boundStart,
			dateKey(latest): latestStart,
		}}
	}

	t.Run("the streams between the bound and the first start stay in the read", func(t *testing.T) {
		f := build(t)
		resumedOptions := options(f)
		resumedOptions.PriorPositions = seed(t, f)
		resumed, err := routing.LoadMagpie(resumedOptions)
		if err != nil {
			t.Fatalf("resumed pass: %v", err)
		}
		cleanOptions := resumedOptions
		cleanOptions.PriorPositions = routing.LedgerState{}
		clean, cleanErr := routing.LoadMagpie(cleanOptions)
		if cleanErr != nil {
			t.Fatalf("positionless pass: %v", cleanErr)
		}
		if _, ok := resumed.Usable("msg_middle"); !ok {
			t.Errorf("a needed day with no recorded start was dropped whole: %v", indexedIDs(resumed))
		}
		if !indexedEquals(resumed, clean) {
			t.Errorf("join differs from a full re-read: resumed=%v full=%v",
				indexedIDs(resumed), indexedIDs(clean))
		}
		if diff := positionsDiff(resumed.State, clean.State); diff != "" {
			t.Errorf("the dropped day keeps no start, so every later round repeats the loss: %s", diff)
		}
	})

	t.Run("a bound witness into a gone volume drops nothing", func(t *testing.T) {
		f := build(t)
		positions := seed(t, f)
		if err := os.Remove(filepath.Join(f.root, "usage-archive", "usage-000001.jsonl")); err != nil {
			t.Fatal(err)
		}
		resumedOptions := options(f)
		resumedOptions.PriorPositions = positions
		resumed, err := routing.LoadMagpie(resumedOptions)
		if err != nil {
			t.Fatalf("resumed pass with a missing bound volume: %v", err)
		}
		if _, ok := resumed.Usable("msg_middle"); !ok {
			t.Errorf("an unlocatable bound witness still licensed the drop: %v", indexedIDs(resumed))
		}
	})

	t.Run("the drop survives and the era stream enters at its head", func(t *testing.T) {
		// N5 re-scopes this case. It used to assert "frozen bytes in the same stream are never
		// parsed", which is exactly the unsafe half the controller traded away for correctness.
		// What a (b) round must still buy is the whole-stream drop: volume 1 sits behind the
		// era's entrance and must not be opened (its damage line must not surface). What it
		// must now give up is the in-stream resume: volume 2, the witness's own stream, enters
		// at its head, so the needed day between the bound rows and the recorded start is read
		// and positioned.
		f := newFixture(t)
		f.volumes["usage-000001.jsonl"] = append([]string{"this line is not a ledger object"},
			lines(baseRow(reference.Add(-8*24*time.Hour), "msg_ancient", "alias/a", "model-a", "served-a"))...)
		f.volumes["usage-000002.jsonl"] = append(fillerRows(bound, 40),
			lines(baseRow(middle, "msg_middle", "alias/m", "model-m", "served-m"),
				baseRow(latest, "msg_latest", "alias/l", "model-l", "served-l"))...)
		f.active = lines(baseRow(reference.Add(-time.Hour), "msg_live", "alias/w", "model-w", "served-w"))
		f.write(t)

		broad := loadOptions(f)
		broad.Now = reference
		broad.Since = reference.Add(-9 * 24 * time.Hour)
		broad.LedgerBudget = time.Minute
		seedPass, seedErr := routing.LoadMagpie(broad)
		if seedErr == nil {
			t.Fatal("the seed pass reads volume 1's damage line and must report it")
		}
		boundStart, okBound := seedPass.State.Position(dateKey(bound))
		latestStart, okLatest := seedPass.State.Position(dateKey(latest))
		if !okBound || !okLatest || boundStart.Volume != "2" || boundStart.Offset != 0 ||
			latestStart.Volume != "2" || latestStart.Offset <= boundStart.Offset {
			t.Fatalf("the witness and the honoured start must both sit in volume 2, bound first: %+v", seedPass.State)
		}
		if _, ok := seedPass.State.Position(dateKey(middle)); !ok {
			t.Fatalf("the seed pass must have seen the middle day (the state below drops it): %+v", seedPass.State)
		}
		positions := routing.LedgerState{Dates: map[string]routing.LedgerPosition{
			dateKey(bound):  boundStart,
			dateKey(latest): latestStart,
		}}

		roundOptions := options(f)
		roundOptions.PriorPositions = positions
		round, err := routing.LoadMagpie(roundOptions)
		if err != nil {
			t.Fatalf("volume 1 sits behind the drop floor and must not be opened: %v", err)
		}
		if round.Presence != routing.PresenceOK || round.Counts[routing.CounterLedgerUnreadable] != 0 {
			t.Errorf("the dropped volume was treated as read: presence=%q counts=%v", round.Presence, round.Counts)
		}
		if _, ok := round.Usable("msg_middle"); !ok {
			t.Errorf("the witness's own stream was resumed past the unpositioned day instead of head-read: %v",
				indexedIDs(round))
		}
		cleanOptions := roundOptions
		cleanOptions.PriorPositions = routing.LedgerState{}
		clean, cleanErr := routing.LoadMagpie(cleanOptions)
		if cleanErr == nil {
			t.Fatal("the positionless round opens volume 1 and must report its damage")
		}
		if !indexedEquals(round, clean) {
			t.Errorf("the bound-day round differs from a full re-read: resumed=%v full=%v",
				indexedIDs(round), indexedIDs(clean))
		}
		if diff := positionsDiff(round.State, clean.State); diff != "" {
			t.Errorf("positions differ from a full re-read: %s", diff)
		}
	})

	t.Run("the floor never lifts the drop past a honoured start", func(t *testing.T) {
		// The clamp is one-directional by contract: the bound day's stream may only lower the
		// front of the read set. A needed date positioned behind that stream (a state older
		// than the ledger's current shape - the loader does not get to assume it) keeps its
		// stream in the read.
		f := newFixture(t)
		f.volumes["usage-000001.jsonl"] = lines(baseRow(middle, "msg_middle", "alias/m", "model-m", "served-m"))
		f.volumes["usage-000002.jsonl"] = append(fillerRows(bound, 20),
			lines(baseRow(latest, "msg_latest", "alias/l", "model-l", "served-l"))...)
		f.active = lines(baseRow(reference.Add(-time.Hour), "msg_live", "alias/w", "model-w", "served-w"))
		f.write(t)
		positions := routing.LedgerState{Dates: map[string]routing.LedgerPosition{
			dateKey(bound):  {Volume: "2", Offset: 0, PrefixHash: routing.PrefixHashOf(nil)},
			dateKey(middle): {Volume: "1", Offset: 0, PrefixHash: routing.PrefixHashOf(nil)},
		}}
		roundOptions := options(f)
		roundOptions.Since = bound
		roundOptions.PriorPositions = positions
		round, err := routing.LoadMagpie(roundOptions)
		if err != nil {
			t.Fatalf("bounded pass: %v", err)
		}
		if _, ok := round.Usable("msg_middle"); !ok {
			t.Errorf("the drop floor lifted the front past a honoured start: %v", indexedIDs(round))
		}
	})
}

// TestLoadMagpieBoundDayLicenceNeverSkipsBytesInsideOneStream is N5 from the fix-3 re-review,
// kept as a ship case: the bound day's witness must not license resuming past an unpositioned
// needed day inside the same stream. One archive stream holds, in append order, the bound
// day's rows, an unpositioned needed day's rows, and the start of a positioned needed day;
// the state carries only {bound, positioned}. Resuming at the recorded start does not merely
// read less: the filler ids repeat between the two needed days, so the response ids a full
// scan retires as ambiguous (one id, two rows) stay USABLE candidates for the round - the
// exact shape that freezes a wrong rename instead of only losing a row.
func TestLoadMagpieBoundDayLicenceNeverSkipsBytesInsideOneStream(t *testing.T) {
	reference := noonReference()
	boundDay := reference.Add(-6 * 24 * time.Hour)
	dayOne := reference.Add(-5 * 24 * time.Hour)
	dayTwo := reference.Add(-3 * 24 * time.Hour)
	current := reference.Add(-time.Hour)

	f := newFixture(t)
	body := fillerRows(boundDay, 30)
	body = append(body, fillerRows(dayOne, 30)...)
	body = append(body, lines(baseRow(dayOne, "msg_d1", "alias/d1", "model-d1", "served-d1"))...)
	body = append(body, fillerRows(dayTwo, 30)...)
	body = append(body, lines(baseRow(dayTwo, "msg_d2", "alias/d2", "model-d2", "served-d2"))...)
	f.volumes["usage-000001.jsonl"] = body
	f.active = lines(baseRow(current, "msg_live", "alias/l", "model-l", "served-l"))
	f.write(t)

	broad := loadOptions(f)
	broad.Now = reference
	broad.Since = boundDay
	broad.LedgerBudget = time.Minute
	seed, err := routing.LoadMagpie(broad)
	if err != nil {
		t.Fatalf("seed pass: %v", err)
	}
	boundStart, okBound := seed.State.Position(dateKey(boundDay))
	dayOneStart, okOne := seed.State.Position(dateKey(dayOne))
	dayTwoStart, okTwo := seed.State.Position(dateKey(dayTwo))
	if !okBound || !okOne || !okTwo {
		t.Fatalf("the seed must position all three days: %+v", seed.State)
	}
	if boundStart.Volume != "1" || boundStart.Offset != 0 {
		t.Fatalf("the bound day must start volume 1: %+v", boundStart)
	}
	if dayTwoStart.Volume != "1" || dayTwoStart.Offset <= dayOneStart.Offset {
		t.Fatalf("day two must start ahead of day one inside the same stream: %+v vs %+v", dayTwoStart, dayOneStart)
	}
	// The disk state as a truncated earlier round would leave it: the bound day and the
	// newest day are positioned, the day between them is not.
	positions := routing.LedgerState{Dates: map[string]routing.LedgerPosition{
		dateKey(boundDay): boundStart,
		dateKey(dayTwo):   dayTwoStart,
	}}

	roundOptions := loadOptions(f)
	roundOptions.Now = reference
	roundOptions.Since = dayOne
	roundOptions.SkipThrough = dateKey(boundDay)
	roundOptions.LedgerBudget = time.Minute
	roundOptions.PriorPositions = positions
	round, roundErr := routing.LoadMagpie(roundOptions)
	if roundErr != nil {
		t.Fatalf("bounded pass: %v", roundErr)
	}

	cleanOptions := roundOptions
	cleanOptions.PriorPositions = routing.LedgerState{}
	clean, cleanErr := routing.LoadMagpie(cleanOptions)
	if cleanErr != nil {
		t.Fatalf("positionless pass: %v", cleanErr)
	}

	// 1. The join is what a full re-read answers, and the unpositioned day's row is in it.
	if _, ok := round.Usable("msg_d1"); !ok {
		t.Errorf("the round skipped an unpositioned needed day inside one stream: %v", indexedIDs(round))
	}
	if !indexedEquals(round, clean) {
		t.Errorf("join differs from a full re-read: resumed=%v full=%v", indexedIDs(round), indexedIDs(clean))
	}
	// 2. The core criterion: the ids a full scan retires stay retired. Skipping the bytes in
	//    front of the recorded start made each repeated filler id a first and only sighting.
	if clean.Counts[routing.CounterAmbiguous] == 0 {
		t.Fatal("the fixture lost its teeth: a full re-read must retire the repeated ids")
	}
	if round.Counts[routing.CounterAmbiguous] != clean.Counts[routing.CounterAmbiguous] {
		t.Errorf("ambiguous = %v, full re-read says %v",
			round.Counts[routing.CounterAmbiguous], clean.Counts[routing.CounterAmbiguous])
	}
	if _, ok := round.Usable("msg_filler_0"); ok {
		t.Errorf("a response id the full scan retires stayed a usable candidate")
	}
	// 3. And the day that was not positioned gets its start backfilled, or the next round
	//    skips it again.
	if _, ok := round.State.Position(dateKey(dayOne)); !ok {
		t.Errorf("the skipped day keeps no start, so every later round repeats the loss: %+v", round.State)
	}
	if diff := positionsDiff(round.State, clean.State); diff != "" {
		t.Errorf("positions differ from a full re-read: %s", diff)
	}
}

// TestLoadMagpieBrokenGzVolumeFailsClosed guards the two fail-closed branches for a
// damaged gz archive volume (round 38 T-C P2-1): a member stream whose payload is cut
// mid-deflate, and garbage bytes filed under a .gz name. Both shapes must report the
// ledger unreadable with a path-free error instead of skipping the volume - skip-the-
// bad-file is exactly the refactor that would silently shrink the server's history.
//
// The read plan is archives ascending, then the active file, so a broken archive aborts
// the pass before usage.jsonl opens. These cases therefore pin the failure channel
// (error + presence + counter), not any partial index the provider must not consume.
func TestLoadMagpieBrokenGzVolumeFailsClosed(t *testing.T) {
	at := time.Date(2026, 12, 22, 8, 0, 0, 0, time.UTC)
	gzipped := func(t *testing.T, payload []byte) []byte {
		t.Helper()
		var body bytes.Buffer
		writer := gzip.NewWriter(&body)
		if _, err := writer.Write(payload); err != nil {
			t.Fatal(err)
		}
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		return body.Bytes()
	}
	for _, testCase := range []struct {
		name  string
		bytes func(t *testing.T) []byte
	}{
		{name: "member stream cut mid-payload", bytes: func(t *testing.T) []byte {
			full := gzipped(t, stagedPayload(t, lines(
				baseRow(at, "msg_deep_a", "alias/a", "model-a", "model-a"),
				baseRow(at, "msg_deep_b", "alias/b", "model-b", "model-b"),
			), true))
			if len(full) < 32 {
				t.Fatalf("fixture gz too small to cut below its header: %d bytes", len(full))
			}
			return full[:len(full)*2/3]
		}},
		{name: "garbage bytes under a gz name", bytes: func(t *testing.T) []byte {
			return []byte("routing: this is not a gzip member at all\n")
		}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			f := newFixture(t)
			f.active = lines(baseRow(at, "msg_visible", "alias/v", "model-v", "model-v"))
			f.write(t)
			broken := filepath.Join(f.root, "usage-archive", "usage-000002.jsonl.gz")
			if err := os.WriteFile(broken, testCase.bytes(t), 0o600); err != nil {
				t.Fatalf("write broken volume: %v", err)
			}

			index, err := routing.LoadMagpie(loadOptions(f))
			if err == nil {
				t.Fatalf("a damaged gz volume must fail the source, not be skipped (presence %q)", index.Presence)
			}
			if index.Presence != routing.PresenceUnreadable {
				t.Errorf("presence = %q, want unreadable", index.Presence)
			}
			if index.Counts[routing.CounterLedgerUnreadable] != 1 {
				t.Errorf("ledger-unreadable = %v, want exactly 1", index.Counts)
			}
			if index.Counts[routing.CounterLedgerAbsent] != 0 {
				t.Errorf("a hit directory is not absent: %v", index.Counts)
			}
			if strings.Contains(err.Error(), "usage-000002") || strings.Contains(err.Error(), f.root) {
				t.Errorf("the error carries a path: %v", err)
			}
		})
	}
}

// hugeLedgerRow pads one joinable row past maxLedgerLineBytes while keeping its
// response id readable, so a test can name the id that must not be indexed.
func hugeLedgerRow(at time.Time, responseID string) ledgerRow {
	row := baseRow(at, responseID, "alias/"+responseID, "model-"+responseID, "model-"+responseID)
	row["filler"] = strings.Repeat("x", (1<<20)+(512<<10))
	return row
}

// TestLoadMagpieOversizedLine guards the >1MiB branches of readLedgerLine and
// drainOversized (round 38 T-C P3-1): no fixture ever produced a line over the
// bound, so both branches were asserted only in comments. A terminated oversized
// line must be accounted for - its bytes advance the recorded offset and the
// prefix hash, because a resume behind them is only safe if the position counts
// them - while the line itself is never parsed and a normal row on the same
// volume still joins. An unterminated oversized tail is a partial line the way
// magpie's live file always is: its bytes stay for the next round instead of
// being consumed as if complete.
func TestLoadMagpieOversizedLine(t *testing.T) {
	day1 := time.Date(2026, 12, 21, 9, 0, 0, 0, time.UTC)
	day2 := time.Date(2026, 12, 22, 9, 0, 0, 0, time.UTC)

	t.Run("terminated oversized line accounts its bytes and keeps the next row joinable", func(t *testing.T) {
		f := newFixture(t)
		huge := lines(hugeLedgerRow(day1, "msg_huge"))[0]
		f.volumes["usage-000001.jsonl"] = append(
			append(
				lines(baseRow(day1, "msg_pre", "alias/p", "model-p", "model-p")),
				huge,
			),
			lines(baseRow(day2, "msg_after", "alias/a", "model-a", "model-a"))...,
		)
		f.write(t)
		body := stagedPayload(t, f.volumes["usage-000001.jsonl"], true)
		afterOffset := int64(len(lines(baseRow(day1, "msg_pre", "alias/p", "model-p", "model-p"))[0])+1) + int64(len(huge)+1)

		first, err := routing.LoadMagpie(loadOptions(f))
		if err == nil || !strings.Contains(err.Error(), "line bound") {
			t.Fatalf("the oversized row must reach the damage channel, got %v", err)
		}
		if first.Presence != routing.PresenceOK {
			t.Errorf("presence = %q, want ok: a damaged row is not an unreadable ledger", first.Presence)
		}
		if first.Counts[routing.CounterLedgerUnreadable] != 0 || first.Counts[routing.CounterAmbiguous] != 0 {
			t.Errorf("damage must not fake unreadable/ambiguous: %v", first.Counts)
		}
		if _, ok := first.Usable("msg_huge"); ok {
			t.Errorf("the oversized row must never be parsed into the index")
		}
		for _, want := range []string{"msg_pre", "msg_after"} {
			if _, ok := first.Usable(want); !ok {
				t.Errorf("%s must stay joinable on the same volume: %v", want, indexedIDs(first))
			}
		}
		position, ok := first.State.Position(dateKey(day2))
		if !ok {
			t.Fatalf("no start for the date behind the oversized row: %+v", first.State)
		}
		if position.Offset != afterOffset {
			t.Errorf("start offset = %d, want %d (the oversized row's bytes must be accounted)", position.Offset, afterOffset)
		}
		if position.PrefixHash != routing.PrefixHashOf(body[:afterOffset]) {
			t.Errorf("the start's prefix hash must cover the oversized bytes too")
		}

		// A resume behind that start reads the surviving rows without re-walking (or
		// re-reporting) the damaged one, and lands on exactly what a head read finds.
		resume := loadOptions(f)
		resume.Since = day2
		resume.PriorPositions = first.State
		second, secondErr := routing.LoadMagpie(resume)
		if secondErr != nil {
			t.Fatalf("the resumed pass sits behind the damage and must not re-report it: %v", secondErr)
		}
		if second.Counts[routing.CounterAmbiguous] != 0 {
			t.Errorf("ambiguous on resume = %v, want 0", second.Counts)
		}
		clean := resume
		clean.PriorPositions = routing.LedgerState{}
		third, thirdErr := routing.LoadMagpie(clean)
		if thirdErr == nil || !strings.Contains(thirdErr.Error(), "line bound") {
			t.Fatalf("the positionless pass reads the oversized row and must say so: %v", thirdErr)
		}
		if !indexedEquals(second, third) {
			t.Errorf("resumed index differs from a full re-read: %v vs %v", indexedIDs(second), indexedIDs(third))
		}
		if _, ok := second.Usable("msg_huge"); ok {
			t.Errorf("neither pass may index the oversized row")
		}
	})

	t.Run("unterminated oversized tail stays for the next round", func(t *testing.T) {
		f := newFixture(t)
		f.write(t)
		volume := filepath.Join(f.root, "usage-archive", "usage-000001.jsonl")
		pre := stagedPayload(t, lines(baseRow(day1, "msg_pre", "alias/p", "model-p", "model-p")), true)
		tail := []byte(lines(hugeLedgerRow(day2, "msg_huge_tail"))[0]) // magpie never terminated it
		body := append(append([]byte(nil), pre...), tail...)
		if err := os.WriteFile(volume, body, 0o600); err != nil {
			t.Fatal(err)
		}

		first, err := routing.LoadMagpie(loadOptions(f))
		if err == nil || !strings.Contains(err.Error(), "line bound") {
			t.Fatalf("the oversized tail must reach the damage channel, got %v", err)
		}
		if first.Presence != routing.PresenceOK {
			t.Errorf("presence = %q, want ok", first.Presence)
		}
		if _, ok := first.Usable("msg_pre"); !ok {
			t.Errorf("the complete row before the tail must still join: %v", indexedIDs(first))
		}
		if _, ok := first.Usable("msg_huge_tail"); ok {
			t.Errorf("the oversized tail must not be indexed")
		}
		if _, ok := first.State.Position(dateKey(day2)); ok {
			t.Errorf("a tail that was never parsed may not claim a position")
		}

		// The writer completes the row and another arrives behind it: because the
		// first pass left the bytes alone, the next pass finds both.
		later := stagedPayload(t, lines(baseRow(day2, "msg_late", "alias/l", "model-l", "model-l")), true)
		grown := append(append(append([]byte(nil), body...), '\n'), later...)
		if err := os.WriteFile(volume, grown, 0o600); err != nil {
			t.Fatal(err)
		}
		second, secondErr := routing.LoadMagpie(loadOptions(f))
		if secondErr == nil || !strings.Contains(secondErr.Error(), "line bound") {
			t.Fatalf("the completed oversized row is still damage: %v", secondErr)
		}
		if _, ok := second.Usable("msg_late"); !ok {
			t.Errorf("the row behind a once-partial tail must join: %v", indexedIDs(second))
		}
		position, ok := second.State.Position(dateKey(day2))
		if !ok {
			t.Fatalf("the completed date needs a start now: %+v", second.State)
		}
		if position.Offset != int64(len(body))+1 {
			t.Errorf("start offset = %d, want %d: the tail's bytes are counted only once it is complete", position.Offset, len(body)+1)
		}
		if _, ok := second.Usable("msg_huge_tail"); ok {
			t.Errorf("the oversized row itself stays unparsed even after completion")
		}
	})
}

// TestLoadMagpieBoundRaisesTheWindowItCanRename is the two consequences of
// LoadOptions.magpieWindowBounds, measured on the ledger instead of on the date
// arithmetic. A round carrying frozenThrough cannot rename a date at or inside the bound, so
// reading that date's bytes is pure cost: the volume mtime floor used to sit on the
// *caller's* first day and opened archive volumes whose rows the index then dropped, and
// positionsCoverWindow's left end sat on the bound itself, a date no needed position can
// ever reach - so a wide window was refused its needed-date witness and re-walked every
// surviving stream from its head on every round. Both halves are witnessed by bytes that can
// only surface if they are parsed: the seeded non-object line for a volume that stays shut,
// and the line in front of a recorded start for a resume that is honoured.
func TestLoadMagpieBoundRaisesTheWindowItCanRename(t *testing.T) {
	reference := noonReference()
	bound := reference.Add(-5 * 24 * time.Hour)
	edge := reference.Add(-4 * 24 * time.Hour)
	epoch := reference.Add(-8 * 24 * time.Hour)
	current := reference.Add(-time.Hour)

	// The wide window the scheduled round actually runs with: its first day sits behind the
	// bound, so everything between them is read for nothing.
	boundedOptions := func(f *magpieFixture) routing.LoadOptions {
		o := loadOptions(f)
		o.Now = reference
		o.Since = reference.Add(-10 * 24 * time.Hour)
		o.SkipThrough = dateKey(bound)
		o.LedgerBudget = time.Minute
		return o
	}

	t.Run("volumes that end inside the bound stay closed", func(t *testing.T) {
		f := newFixture(t)
		// An archived volume whose whole content predates the bound. Its mtime is later than
		// its rows, which is the inference the floor is allowed to make about a real ledger.
		f.volumes["usage-000001.jsonl"] = append(fillerRows(epoch, 200), unparseablePrefix(epoch)...)
		f.volumes["usage-000002.jsonl"] = lines(baseRow(edge, "msg_edge", "alias/e", "model-e", "served-e"))
		f.active = lines(baseRow(current, "msg_live", "alias/n", "model-n", "served-n"))
		f.write(t)
		volume := filepath.Join(f.root, "usage-archive", "usage-000001.jsonl")
		if err := os.Chtimes(volume, epoch.Add(2*time.Hour), epoch.Add(2*time.Hour)); err != nil {
			t.Fatalf("age the frozen volume: %v", err)
		}

		// Calibration: the same fixture with no bound reads that volume, so the silence below
		// is the bound's doing and not a fixture that never carried the damage.
		plain := boundedOptions(f)
		plain.SkipThrough = ""
		if _, err := routing.LoadMagpie(plain); err == nil {
			t.Fatalf("the unbounded round must read the seeded damage: %v", err)
		}

		round, roundErr := routing.LoadMagpie(boundedOptions(f))
		if roundErr != nil {
			t.Errorf("a volume that ends inside the bound was opened anyway: %v", roundErr)
		}
		if round.Counts[routing.CounterAmbiguous] != 0 {
			t.Errorf("ambiguous = %v, want 0 (the frozen volume was never parsed): %v",
				round.Counts, round.Counts)
		}
		for _, id := range []string{"msg_edge", "msg_live"} {
			if _, ok := round.Usable(id); !ok {
				t.Errorf("%s was lost with the frozen volume: %v", id, indexedIDs(round))
			}
		}
		if _, ok := round.State.Position(dateKey(edge)); !ok {
			t.Errorf("the first date past the bound must be positioned: %+v", round.State)
		}

		// And it is really never opened: reads refused on that file must not disturb the round.
		if err := os.Chmod(volume, 0o000); err != nil {
			t.Fatalf("refuse reads on the frozen volume: %v", err)
		}
		t.Cleanup(func() { _ = os.Chmod(volume, 0o600) })
		unopened, unopenedErr := routing.LoadMagpie(boundedOptions(f))
		if unopenedErr != nil || unopened.Counts[routing.CounterLedgerUnreadable] != 0 {
			t.Errorf("an out-of-window volume was opened: err=%v counts=%v", unopenedErr, unopened.Counts)
		}
	})

	t.Run("a needed date past the bound witnesses the resume", func(t *testing.T) {
		f := newFixture(t)
		// Damage in front of the edge day's first row, in the same volume: only a round that
		// resumes at the recorded start keeps quiet about it.
		f.volumes["usage-000001.jsonl"] = append(append([]string{"this line is not a ledger object"},
			fillerRows(edge, 200)...),
			lines(baseRow(edge, "msg_edge", "alias/e", "model-e", "served-e"))...)
		f.active = lines(baseRow(current, "msg_live", "alias/n", "model-n", "served-n"))
		f.write(t)

		seed := boundedOptions(f)
		seed.SkipThrough = ""
		full, seedErr := routing.LoadMagpie(seed)
		if seedErr == nil {
			t.Fatalf("the seed pass must read the damage in front of the day's start")
		}
		edgeStart, ok := full.State.Position(dateKey(edge))
		if !ok || edgeStart.Volume != "1" || edgeStart.Offset <= 0 {
			t.Fatalf("the seed must place the edge day behind the damage: %+v ok=%v", full.State, ok)
		}

		roundOptions := boundedOptions(f)
		roundOptions.PriorPositions = routing.LedgerState{Dates: map[string]routing.LedgerPosition{
			dateKey(edge): edgeStart,
		}}
		round, roundErr := routing.LoadMagpie(roundOptions)
		if roundErr != nil {
			t.Errorf("the round re-read bytes behind the needed date's own start: %v", roundErr)
		}
		if _, ok := round.Usable("msg_edge"); !ok {
			t.Errorf("the resumed round lost the day it resumed into: %v", indexedIDs(round))
		}
		if again, ok := round.State.Position(dateKey(edge)); !ok || again != edgeStart {
			t.Errorf("the recorded start did not survive the round: %+v ok=%v", again, ok)
		}

		// Control: without that position the same round reads from the volume head and the
		// damage travels again, so the silence above is the witness and not a dead branch.
		blind := roundOptions
		blind.PriorPositions = routing.LedgerState{}
		if _, blindErr := routing.LoadMagpie(blind); blindErr == nil {
			t.Errorf("a positionless bounded round must still head-read the volume it opens")
		}
	})
}
