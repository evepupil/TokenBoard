package routing_test

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
)

// routing.json is the only copy of "which key did this library already get", and
// routing.enabled is the only copy of "since when is renaming live here". Losing
// either in the wrong direction cannot be repaired by a rescan - a rescan only
// re-derives the names that then overlap the rows already on the server - so every
// rule below exists to make one specific loss provable: the endpoint bucket pair,
// the cross-table display invariant, the immutable frozenThrough, the
// merge-on-write union, and the whole-date prune that never leaves half a date
// behind.
//
// The fixtures are raw JSON on purpose. These two files are a contract with
// skills/tokenboard/scripts/status.mjs, so the field spellings are asserted here,
// not only the Go structs.

const (
	stateFileName = "routing.json"
	markerName    = "routing.enabled"
	watermarkName = "delivered-watermark.json"

	epA = "https://a.example"
	epB = "https://b.example"
)

// stateFileShape is the on-disk contract. Delivered days and decision buckets are
// read as raw maps so a test can tell "key absent" from "key present and empty",
// which is exactly the distinction the state-lost rule turns on.
type stateFileShape struct {
	Version             int                                            `json:"version"`
	DeliveredByEndpoint map[string]map[string]deliveredDayShape        `json:"deliveredByEndpoint"`
	DecisionsByEndpoint map[string]map[string]map[string]decisionShape `json:"decisionsByEndpoint"`
	SharedIDs           []string                                       `json:"sharedIds"`
	LedgerState         ledgerStateShape                               `json:"ledgerState"`
}

type deliveredDayShape struct {
	Sources map[string][]string `json:"sources"`
}

type decisionShape struct {
	Model   string `json:"model"`
	Display string `json:"display"`
}

type ledgerStateShape struct {
	Dates map[string]ledgerPosShape `json:"dates"`
}

type ledgerPosShape struct {
	Volume     string `json:"volume"`
	Offset     int64  `json:"offset"`
	Base       int    `json:"base"`
	PrefixHash string `json:"prefixHash"`
}

type markerFileShape struct {
	Version             int      `json:"version"`
	ActivatedAt         string   `json:"activatedAt"`
	FrozenThrough       string   `json:"frozenThrough"`
	Endpoints           []string `json:"endpoints"`
	BoundsReconstructed bool     `json:"boundsReconstructed"`
}

func putFile(t *testing.T, dir, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0o600); err != nil {
		t.Fatalf("write %s: %v", name, err)
	}
}

func readShape(t *testing.T, dir, name string, target any) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatalf("read %s: %v", name, err)
	}
	if err := json.Unmarshal(raw, target); err != nil {
		t.Fatalf("%s is not valid JSON: %v", name, err)
	}
	return string(raw)
}

func loadStateFile(t *testing.T, dir string) stateFileShape {
	t.Helper()
	var shape stateFileShape
	readShape(t, dir, stateFileName, &shape)
	return shape
}

func loadMarkerFile(t *testing.T, dir string) markerFileShape {
	t.Helper()
	var shape markerFileShape
	readShape(t, dir, markerName, &shape)
	return shape
}

func mustLoad(t *testing.T, dir, endpoint string) (routing.State, routing.EnabledMarker, routing.StateReadOutcome) {
	t.Helper()
	st, marker, outcome, err := routing.LoadState(dir, endpoint)
	if err != nil {
		t.Fatalf("LoadState: %v (outcome %+v)", err, outcome)
	}
	return st, marker, outcome
}

func contains(haystack []string, needle string) bool {
	for _, value := range haystack {
		if value == needle {
			return true
		}
	}
	return false
}

func equalStrings(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func writeState(t *testing.T, dir string, st routing.State, marker *routing.EnabledMarker) bool {
	t.Helper()
	changed, err := routing.WriteStateAtomic(dir, st, marker)
	if err != nil {
		t.Fatalf("WriteStateAtomic: %v", err)
	}
	return changed
}

// A decision and its delivered key are written together or not at all, so every
// healthy fixture pairs them; only the deliberately damaged fixtures break the pair.
func pairedState() routing.State {
	st := routing.State{}
	st.AddDelivered(epA, "2026-12-05", "claude-code", "member-a")
	st.AddDelivered(epA, "2026-12-05", "claude-code", "alias-a")
	st.SetDecision(epA, "2026-12-05", "id-1", routing.Decision{Model: "member-a", Display: "member-a"})
	st.AddDelivered(epA, "2026-12-06", "claude-code", "member-b")
	st.SetDecision(epA, "2026-12-06", "id-2", routing.Decision{Model: "member-b", Display: "member-b"})
	return st
}

// TestStateFirstEnable covers the empty machine: no routing.json, no marker. It is
// the only branch allowed to pick up a fresh bound, and it must materialize the
// bucket pair in the same round so the next round does not read "endpoints[] has
// it, table does not" and die.
func TestStateFirstEnable(t *testing.T) {
	dir := t.TempDir()

	st, marker, outcome := mustLoad(t, dir, epA)
	if outcome.Class != routing.StateFirstEnable {
		t.Fatalf("class = %q, want %q", outcome.Class, routing.StateFirstEnable)
	}
	if outcome.Counter() != routing.CounterStateMissing {
		t.Errorf("counter = %q, want %q", outcome.Counter(), routing.CounterStateMissing)
	}
	if outcome.Failed() {
		t.Errorf("first enable must not be a failure: %+v", outcome)
	}
	if outcome.WatermarkHint {
		t.Errorf("watermark hint without any watermark file")
	}
	if !outcome.NeedsActivation {
		t.Errorf("NeedsActivation = false; the marker must be written this round")
	}
	if outcome.FrozenThrough != "" {
		t.Errorf("FrozenThrough = %q; the bound comes from the activation date, not the read", outcome.FrozenThrough)
	}
	// The read must not touch the disk: only the pre-upload write point may create
	// state, and preview/routing-status share this loader.
	if _, err := os.Stat(filepath.Join(dir, stateFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("LoadState wrote %s", stateFileName)
	}
	if _, err := os.Stat(filepath.Join(dir, markerName)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("LoadState wrote %s", markerName)
	}

	if !st.HasBucket(epA) {
		t.Fatalf("the current endpoint's bucket pair was not materialized: %+v", st)
	}
	if len(st.DeliveredClaude(epA, "2026-12-05")) != 0 {
		t.Errorf("materialized bucket carries keys: %v", st.DeliveredClaude(epA, "2026-12-05"))
	}
	if !equalStrings(marker.Endpoints, []string{epA}) {
		t.Errorf("endpoints = %v, want [%s]", marker.Endpoints, epA)
	}
	if marker.FrozenThrough != "" {
		t.Errorf("marker bound = %q before activation", marker.FrozenThrough)
	}
	if marker.BoundsReconstructed {
		t.Errorf("a first enable is not a reconstruction")
	}

	// The bound is the collection timezone's day, which only the caller knows: a
	// 20:00Z instant on a UTC+8 machine is already tomorrow there.
	utcPlus8 := time.FixedZone("+08", 8*3600)
	marker.Activate(time.Date(2026, 12, 23, 20, 0, 0, 0, time.UTC), utcPlus8)
	if marker.FrozenThrough != "2026-12-24" {
		t.Errorf("frozenThrough = %q, want 2026-12-24 (collection timezone, not UTC)", marker.FrozenThrough)
	}
	if marker.ActivatedAt == "" {
		t.Errorf("activatedAt is empty")
	}

	changed := writeState(t, dir, st, &marker)
	if !changed {
		t.Fatalf("changed = false; the first enable must be written even with no keys")
	}

	file := loadStateFile(t, dir)
	if file.Version != routing.StateVersion {
		t.Errorf("state version = %d, want %d", file.Version, routing.StateVersion)
	}
	if _, ok := file.DeliveredByEndpoint[epA]; !ok {
		t.Errorf("deliveredByEndpoint has no %q bucket: %v", epA, file.DeliveredByEndpoint)
	}
	if _, ok := file.DecisionsByEndpoint[epA]; !ok {
		t.Errorf("decisionsByEndpoint has no %q bucket: %v", epA, file.DecisionsByEndpoint)
	}
	markerFile := loadMarkerFile(t, dir)
	if markerFile.FrozenThrough != "2026-12-24" {
		t.Errorf("persisted frozenThrough = %q", markerFile.FrozenThrough)
	}
	if markerFile.Version != routing.MarkerVersion {
		t.Errorf("marker version = %d, want %d", markerFile.Version, routing.MarkerVersion)
	}
	if !equalStrings(markerFile.Endpoints, []string{epA}) {
		t.Errorf("persisted endpoints = %v", markerFile.Endpoints)
	}
	if markerFile.BoundsReconstructed {
		t.Errorf("persisted boundsReconstructed = true")
	}

	// A second identical round must not rewrite either file.
	st2, marker2, outcome2 := mustLoad(t, dir, epA)
	if outcome2.Class != routing.StateOK {
		t.Fatalf("class after activation = %q, want %q", outcome2.Class, routing.StateOK)
	}
	if outcome2.Counter() != "" {
		t.Errorf("counter after activation = %q, want none", outcome2.Counter())
	}
	if outcome2.FrozenThrough != "2026-12-24" {
		t.Errorf("bound = %q, want 2026-12-24", outcome2.FrozenThrough)
	}
	if changed := writeState(t, dir, st2, &marker2); changed {
		t.Errorf("changed = true on an identical round")
	}
}

// TestStateWatermarkHintNeverMeansLost pins the reason the watermark is only a
// hint: an install that upgrades straight into `on` has delivery records and an
// empty routing state, and treating that as damage would fail every source forever.
func TestStateWatermarkHintNeverMeansLost(t *testing.T) {
	// The watermark stores the raw endpoint (cli.go:1114 passes options.Endpoint);
	// the bucket key is the normalized origin, so the comparison has to normalize.
	const watermarkFile = `{"schemaVersion":"tokenboard-delivered-watermark/v1","sources":{` +
		`"claude-code":{"usageDate":"2026-12-01","endpoint":"https://A.Example:443/api/v1/ingest","tokenHash":"abcd","updatedAt":"2026-12-01T00:00:00Z"}}}`

	dir := t.TempDir()
	putFile(t, dir, watermarkName, watermarkFile)

	st, marker, outcome := mustLoad(t, dir, epA)
	if outcome.Class != routing.StateFirstEnable {
		t.Fatalf("class = %q, want first enable", outcome.Class)
	}
	if !outcome.WatermarkHint {
		t.Errorf("watermark hint = false; the endpoint normalizes to the same bucket")
	}
	if outcome.Counter() != routing.CounterStateMissing {
		t.Errorf("counter = %q, want state-missing", outcome.Counter())
	}
	if !st.HasBucket(epA) || len(marker.Endpoints) != 1 {
		t.Errorf("hint changed the materialization: %v / %v", st, marker.Endpoints)
	}

	// A different library must not light the hint.
	other := t.TempDir()
	putFile(t, other, watermarkName, watermarkFile)
	if _, _, outcome := mustLoad(t, other, epB); outcome.WatermarkHint {
		t.Errorf("watermark hint for an unrelated endpoint")
	}

	// The hint belongs to the first-enable branch only. Once decisions exist the
	// read is a reconstruction, and the watermark says nothing about it.
	third := t.TempDir()
	putFile(t, third, watermarkName, watermarkFile)
	putFile(t, third, stateFileName, `{"version":1,`+
		`"deliveredByEndpoint":{"`+epA+`":{"2026-12-05":{"sources":{"claude-code":["member-a"]}}}},`+
		`"decisionsByEndpoint":{"`+epA+`":{"2026-12-05":{"id-1":{"model":"member-a","display":"member-a"}}}}}`)
	if _, _, outcome := mustLoad(t, third, epA); outcome.WatermarkHint {
		t.Errorf("watermark hint reported on a reconstruction")
	} else if outcome.Class != routing.StateRebuilt {
		t.Fatalf("class = %q, want rebuilt", outcome.Class)
	}
}

// TestStateActivateNeverMovesABound checks the immutability of frozenThrough at the
// place it is written: neither a later nor an earlier day may replace a bound that
// already exists, because both directions re-open dates whose evidence is gone.
func TestStateActivateNeverMovesABound(t *testing.T) {
	loc := time.UTC
	now := time.Date(2026, 12, 23, 1, 0, 0, 0, time.UTC)

	later := routing.EnabledMarker{FrozenThrough: "2026-12-01", ActivatedAt: "2026-12-01T00:00:00Z"}
	later.Activate(now.AddDate(0, 0, 40), loc)
	if later.FrozenThrough != "2026-12-01" {
		t.Errorf("bound moved later: %q", later.FrozenThrough)
	}
	if later.ActivatedAt != "2026-12-01T00:00:00Z" {
		t.Errorf("activatedAt rewritten: %q", later.ActivatedAt)
	}

	earlier := routing.EnabledMarker{FrozenThrough: "2026-12-01"}
	earlier.Activate(time.Date(2020, 1, 1, 0, 0, 0, 0, time.UTC), loc)
	if earlier.FrozenThrough != "2026-12-01" {
		t.Errorf("bound moved earlier: %q", earlier.FrozenThrough)
	}

	fresh := routing.EnabledMarker{}
	fresh.Activate(now, loc)
	if fresh.FrozenThrough != "2026-12-23" || fresh.ActivatedAt == "" {
		t.Errorf("fresh activation = %+v", fresh)
	}

	// A reconstruction already knows its bound; activation only fills the datestamp.
	rebuilt := routing.EnabledMarker{FrozenThrough: "2026-11-19", BoundsReconstructed: true}
	rebuilt.Activate(now, loc)
	if rebuilt.FrozenThrough != "2026-11-19" || !rebuilt.BoundsReconstructed {
		t.Errorf("rebuilt marker = %+v", rebuilt)
	}

	// A caller without the round's instant gets no date at all rather than a plausible one
	// read off the wall clock: the bound is the collection timezone's day, which only the
	// caller knows, and a marker that silently picks its own would look activated forever
	// while carrying a date nobody asked for.
	blind := routing.EnabledMarker{}
	blind.Activate(time.Time{}, loc)
	if blind.FrozenThrough != "" || blind.ActivatedAt != "" {
		t.Errorf("zero instant produced %+v", blind)
	}
	dir := t.TempDir()
	if _, err := routing.WriteStateAtomic(dir, pairedState(), &blind); !errors.Is(err, routing.ErrMarkerNotActivated) {
		t.Errorf("err = %v, want the write to refuse the unactivated marker", err)
	}
	if _, err := os.Stat(filepath.Join(dir, markerName)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the refused write left a marker behind")
	}
}

// TestMarkerFactsRequireAVersion keeps the "is there a marker?" probe from reading a file
// it does not understand as no marker at all, which would let the next write replace it
// without ever having parsed what was in it.
func TestMarkerFactsRequireAVersion(t *testing.T) {
	cases := map[string]string{
		"activatedAt only":       `{"activatedAt":"2026-11-01T00:00:00Z"}`,
		"reconstruction only":    `{"boundsReconstructed":true}`,
		"registration only":      `{"endpoints":["https://a.example"]}`,
		"bound only":             `{"frozenThrough":"2026-11-01"}`,
		"bound is not a date":    `{"version":1,"frozenThrough":"2026-11"}`,
		"bound is a future form": `{"version":1,"frozenThrough":"2026-11-01T00:00:00Z"}`,
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			putFile(t, dir, markerName, content)
			putFile(t, dir, stateFileName, `{"version":1,"deliveredByEndpoint":{"https://a.example":{}},"decisionsByEndpoint":{"https://a.example":{}}}`)
			_, _, outcome, err := routing.LoadState(dir, epA)
			if !errors.Is(err, routing.ErrStateUnreadable) || outcome.Class != routing.StateUnreadable {
				t.Errorf("err = %v outcome = %+v, want state-unreadable", err, outcome)
			}
		})
	}

	// A genuinely empty marker stays the "no marker" shape it is.
	dir := t.TempDir()
	putFile(t, dir, markerName, `{}`)
	if _, _, outcome := mustLoad(t, dir, epA); outcome.Class != routing.StateFirstEnable {
		t.Errorf("an empty object should read as no marker, got %+v", outcome)
	}
}

// TestStaleWriteTempFilesAreSwept stops a machine that dies mid-write from accumulating a
// full copy of the state under routing.json.tmp-* with nothing left to remove it.
func TestStaleWriteTempFilesAreSwept(t *testing.T) {
	dir := t.TempDir()
	stale := filepath.Join(dir, stateFileName+".tmp-stale")
	fresh := filepath.Join(dir, stateFileName+".tmp-fresh")
	other := filepath.Join(dir, "routing-diagnostics.json.tmp-other")
	for _, path := range []string{stale, fresh, other} {
		if err := os.WriteFile(path, []byte("x"), 0o600); err != nil {
			t.Fatalf("write %s: %v", path, err)
		}
	}
	// The stale one is a day old, so it is wreckage; `fresh` is inside the window and
	// belongs to a write that could still be in flight; `other` is stale too but belongs to
	// another file, so even the age test must not let the sweep reach across prefixes.
	old := time.Now().Add(-24 * time.Hour)
	for _, path := range []string{stale, other} {
		if err := os.Chtimes(path, old, old); err != nil {
			t.Fatalf("chtimes: %v", err)
		}
	}

	marker := routing.EnabledMarker{Endpoints: []string{epA}}
	marker.Activate(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), time.UTC)
	writeState(t, dir, pairedState(), &marker)

	if _, err := os.Stat(stale); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the stale temp file survived the write")
	}
	for _, path := range []string{fresh, other} {
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%s was removed by the sweep", filepath.Base(path))
		}
	}
	_ = os.Remove(fresh)
	_ = os.Remove(other)
}

// TestStateRebuildBoundsFromDecisions walks the damaged-marker branch: the marker is
// gone but decisions survive, so the bound has to be rebuilt from the evidence, and
// every bucket key has to be registered again - endpoints[] is the state-lost
// discriminator, and a rebuild that does not restore it re-opens that whole failure
// class for the other endpoint.
func TestStateRebuildBoundsFromDecisions(t *testing.T) {
	dir := t.TempDir()
	putFile(t, dir, stateFileName, `{
	  "version": 1,
	  "deliveredByEndpoint": {
	    "https://a.example": {"2026-12-05": {"sources": {"claude-code": ["member-a", "alias-a"]}},
	                        "2026-11-02": {"sources": {"claude-code": ["member-old"]}}},
	    "https://b.example": {"2026-10-20": {"sources": {"claude-code": ["member-b"]}}}
	  },
	  "decisionsByEndpoint": {
	    "https://a.example": {"2026-12-05": {"id-1": {"model": "member-a", "display": "member-a"}},
	                         "2026-11-02": {"id-9": {"model": "member-old", "display": "member-old"}}},
	    "https://b.example": {"2026-10-20": {"id-7": {"model": "member-b", "display": "member-b"}}}
	  },
	  "sharedIds": ["msg_shared"],
	  "ledgerState": {"dates": {"2026-12-05": {"volume": "000003", "offset": 4096, "prefixHash": "ab"}}}
	}`)

	st, marker, outcome := mustLoad(t, dir, epA)
	if outcome.Class != routing.StateRebuilt {
		t.Fatalf("class = %q, want %q", outcome.Class, routing.StateRebuilt)
	}
	if outcome.Counter() != routing.CounterStateMissing {
		t.Errorf("counter = %q, want state-missing", outcome.Counter())
	}
	if !outcome.BoundsReconstructed || !marker.BoundsReconstructed {
		t.Errorf("boundsReconstructed = outcome %v marker %v; a rebuilt bound must reach status.mjs",
			outcome.BoundsReconstructed, marker.BoundsReconstructed)
	}
	if !outcome.NeedsActivation {
		t.Errorf("NeedsActivation = false; the marker has to be written back")
	}
	// The earliest decision across every endpoint bucket, minus a day: decisions only
	// ever land outside the old bound, so this R is never earlier than it was.
	if outcome.FrozenThrough != "2026-10-19" {
		t.Errorf("bound = %q, want 2026-10-19 (min decision date over all buckets, minus one day)", outcome.FrozenThrough)
	}
	if marker.FrozenThrough != "2026-10-19" {
		t.Errorf("marker bound = %q", marker.FrozenThrough)
	}

	// Both bucket keys are registered, plus the endpoint being read now.
	want := []string{epA, epB}
	sort.Strings(marker.Endpoints)
	if !equalStrings(marker.Endpoints, want) {
		t.Errorf("endpoints = %v, want %v", marker.Endpoints, want)
	}
	// b.example only had delivered keys and decisions for one day; its bucket pair
	// must exist so a later sync there is not judged state-lost.
	if !st.HasBucket(epB) {
		t.Errorf("no bucket pair for %q after the rebuild", epB)
	}
	if !st.HasBucket(epA) {
		t.Errorf("the read endpoint lost its keys: %+v", st)
	}
	if got := st.DeliveredClaude(epA, "2026-11-02"); !contains(got, "member-old") {
		t.Errorf("delivered keys were not read back: %v", got)
	}
	if _, ok := st.Decision(epA, "2026-12-05", "id-1"); !ok {
		t.Errorf("decisions were not read back")
	}
	if !st.HasSharedID("msg_shared") {
		t.Errorf("sharedIds were not read back: %v", st.SharedIDs)
	}
	if _, ok := st.LedgerState.Position("2026-12-05"); !ok {
		t.Errorf("ledgerState was not read back: %+v", st.LedgerState)
	}

	marker.Activate(time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC), time.UTC)
	if marker.FrozenThrough != "2026-10-19" {
		t.Errorf("activation overwrote the rebuilt bound: %q", marker.FrozenThrough)
	}
	if changed := writeState(t, dir, st, &marker); !changed {
		t.Fatalf("changed = false; a rebuilt marker must land")
	}
	persisted := loadMarkerFile(t, dir)
	if persisted.FrozenThrough != "2026-10-19" || !persisted.BoundsReconstructed {
		t.Errorf("persisted marker = %+v", persisted)
	}
	if !equalStrings(sortedCopy(persisted.Endpoints), want) {
		t.Errorf("persisted endpoints = %v", persisted.Endpoints)
	}
	// Reading the same machine again is now a clean round, and the reconstruction mark
	// keeps coming back: status.mjs prints "the bound was rebuilt" from this flag, and
	// the fact does not stop being true once the marker is back on disk.
	if _, _, again := mustLoad(t, dir, epA); again.Class != routing.StateOK || !again.BoundsReconstructed {
		t.Errorf("second read = %+v, want the reconstruction flag mirrored", again)
	}
}

// TestStateDeliveredOnlyIsNotAReconstruction is the common upgrade path: an `off`
// machine recorded delivered keys for days and never a decision. Rebuilding here
// would stamp every default-off machine as a reconstructed bound and move that bound
// into the past, so this has to read as a first enable - while still keeping the
// delivered evidence and registering the buckets it finds.
func TestStateDeliveredOnlyIsNotAReconstruction(t *testing.T) {
	dir := t.TempDir()
	putFile(t, dir, stateFileName, `{
	  "version": 1,
	  "deliveredByEndpoint": {
	    "https://a.example": {"2026-11-01": {"sources": {"claude-code": ["alias-a"]}}},
	    "https://b.example": {"2026-11-03": {"sources": {"claude-code": ["alias-b"]}}}
	  }
	}`)

	st, marker, outcome := mustLoad(t, dir, epA)
	if outcome.Class != routing.StateFirstEnable {
		t.Fatalf("class = %q, want first enable", outcome.Class)
	}
	if outcome.BoundsReconstructed || marker.BoundsReconstructed {
		t.Errorf("boundsReconstructed set on a machine that never renamed anything")
	}
	if outcome.FrozenThrough != "" {
		t.Errorf("bound = %q, want the activation date instead", outcome.FrozenThrough)
	}
	if got := st.DeliveredClaude(epA, "2026-11-01"); !contains(got, "alias-a") {
		t.Errorf("delivered evidence dropped: %v", got)
	}
	if !st.HasBucket(epA) || !st.HasBucket(epB) {
		t.Errorf("bucket pairs not completed: %+v", st)
	}
	sort.Strings(marker.Endpoints)
	if !equalStrings(marker.Endpoints, []string{epA, epB}) {
		t.Errorf("endpoints = %v, want both bucket keys merged back", marker.Endpoints)
	}
	// b.example only has delivered; its empty decisions bucket must be materialized,
	// or the next sync there hits "endpoints[] has it, table does not".
	if day, ok := st.DecisionsByEndpoint[epB]; !ok || (day != nil && len(day) != 0) {
		t.Errorf("b.example decisions bucket = %v, want an empty one", day)
	}

	marker.Activate(time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC), time.UTC)
	writeState(t, dir, st, &marker)
	file := loadStateFile(t, dir)
	if _, ok := file.DecisionsByEndpoint[epB]; !ok {
		t.Errorf("persisted file has no decisions bucket for %q: %v", epB, file.DecisionsByEndpoint)
	}
	if _, ok := file.DeliveredByEndpoint[epB]["2026-11-03"]; !ok {
		t.Errorf("persisted file lost b.example's delivered day")
	}
	if loadMarkerFile(t, dir).FrozenThrough != "2026-12-23" {
		t.Errorf("bound is not the activation day: %+v", loadMarkerFile(t, dir))
	}
}

// TestStateMaterializedEmptyBucketsAreNotContent separates a bucket that was only
// materialized from a bucket that holds evidence. Judging on the structural key
// would turn the first-enable write itself into a permanent reconstruction.
func TestStateMaterializedEmptyBucketsAreNotContent(t *testing.T) {
	dir := t.TempDir()
	// Both tables carry both endpoint keys, which is the only pair shape this writer
	// produces. A decisions key with no delivered side is damage, not an empty bucket, and
	// it is covered in the state-lost table.
	putFile(t, dir, stateFileName, `{
	  "version": 1,
	  "deliveredByEndpoint": {"https://a.example": {}, "https://b.example": {}},
	  "decisionsByEndpoint": {"https://a.example": {}, "https://b.example": {}},
	  "sharedIds": []
	}`)

	_, marker, outcome := mustLoad(t, dir, epA)
	if outcome.Class != routing.StateFirstEnable {
		t.Fatalf("class = %q, want first enable", outcome.Class)
	}
	if outcome.BoundsReconstructed {
		t.Errorf("empty materialized buckets were read as decisions")
	}
	sort.Strings(marker.Endpoints)
	if !equalStrings(marker.Endpoints, []string{epA, epB}) {
		t.Errorf("endpoints = %v, want both empty buckets registered", marker.Endpoints)
	}
}

func sortedCopy(values []string) []string {
	out := append([]string(nil), values...)
	sort.Strings(out)
	return out
}

// TestStateLostOnBrokenBucketPair is the "half the state is gone" family. Each case
// has the same shape: endpoints[] vouches for a bucket the main table no longer has,
// which means that library's renames were delivered and their evidence was deleted.
// Continuing here would flip delivered rows back to aliases and drop the new-name key
// from the payload - double counting with no self-healing path - so it is an error.
func TestStateLostOnBrokenBucketPair(t *testing.T) {
	registered := `{
	  "version": 1,
	  "activatedAt": "2026-11-01T00:00:00Z",
	  "frozenThrough": "2026-11-01",
	  "endpoints": ["https://a.example", "https://b.example"]
	}`

	cases := []struct {
		name   string
		state  string
		marker string
	}{
		{
			name:   "registered endpoint lost its decisions key",
			state:  `{"version":1,"deliveredByEndpoint":{"https://a.example":{"2026-12-05":{"sources":{"claude-code":["member-a"]}}}}}`,
			marker: registered,
		},
		{
			name:   "main table deleted entirely",
			state:  "",
			marker: registered,
		},
		{
			name:   "other registered endpoint has no bucket at all",
			state:  `{"version":1,"deliveredByEndpoint":{"https://a.example":{}},"decisionsByEndpoint":{"https://a.example":{}}}`,
			marker: registered,
		},
		{
			name: "decision without its delivered key in the same bucket and day",
			state: `{
			  "version": 1,
			  "deliveredByEndpoint": {"https://a.example": {"2026-12-05": {"sources": {"claude-code": ["alias-a"]}}}},
			  "decisionsByEndpoint": {"https://a.example": {"2026-12-05": {"id-1": {"model": "member-a", "display": "member-a"}}}}
			}`,
			marker: registered,
		},
		{
			name: "decision day whose delivered day was deleted",
			state: `{
			  "version": 1,
			  "deliveredByEndpoint": {"https://a.example": {}},
			  "decisionsByEndpoint": {"https://a.example": {"2026-12-05": {"id-1": {"model": "member-a", "display": "member-a"}}}}
			}`,
			marker: registered,
		},
		{
			name: "decisions bucket without a delivered bucket is never repaired",
			// b.example is not registered, so the repair branch applies - but only to a
			// missing decisions side. Filling an empty delivered bucket here would
			// silently establish a library whose evidence was removed.
			state: `{
			  "version": 1,
			  "decisionsByEndpoint": {"https://b.example": {"2026-12-05": {"id-1": {"model": "member-a", "display": "member-a"}}}}
			}`,
			marker: `{}`,
		},
		{
			// The direction the design refuses to repair even when the decisions bucket is
			// empty: inventing the delivered half establishes a library whose renamed rows are
			// unrecorded. Pruning cannot leave this shape - a pruned day loses its entries from
			// both tables and keeps both endpoint keys - so a decisions key without a
			// delivered key means the delivered side was deleted.
			name: "empty decisions key with no delivered key",
			state: `{
			  "version": 1,
			  "decisionsByEndpoint": {"https://b.example": {}}
			}`,
			marker: `{}`,
		},
		{
			name: "both bucket values are null",
			state: `{
			  "version": 1,
			  "deliveredByEndpoint": {"https://b.example": null},
			  "decisionsByEndpoint": {"https://b.example": null}
			}`,
			marker: `{}`,
		},
		{
			name: "a registered endpoint whose bucket was nulled out",
			state: `{
			  "version": 1,
			  "deliveredByEndpoint": {"https://a.example": {"2026-12-05": {"sources": {"claude-code": ["member-a"]}}}},
			  "decisionsByEndpoint": {"https://a.example": null}
			}`,
			marker: `{
			  "version": 1,
			  "frozenThrough": "2026-11-01",
			  "endpoints": ["https://a.example"]
			}`,
		},
		{
			name: "delivered key present under a different source only",
			state: `{
			  "version": 1,
			  "deliveredByEndpoint": {"https://a.example": {"2026-12-05": {"sources": {"codex": ["member-a"]}}}},
			  "decisionsByEndpoint": {"https://a.example": {"2026-12-05": {"id-1": {"model": "member-a", "display": "member-a"}}}}
			}`,
			marker: registered,
		},
		{
			// The bound is computed from these keys, so a key that is not a calendar date
			// cannot be trusted to sit on the timeline: guessing would move the bound past
			// a day that really renamed.
			name: "decision day is not a calendar date",
			state: `{
			  "version": 1,
			  "deliveredByEndpoint": {"https://a.example": {"2026-13-45": {"sources": {"claude-code": ["member-a"]}}}},
			  "decisionsByEndpoint": {"https://a.example": {"2026-13-45": {"id-1": {"model": "member-a", "display": "member-a"}}}}
			}`,
			marker: registered,
		},
		{
			name: "delivered day is not a calendar date",
			state: `{
			  "version": 1,
			  "deliveredByEndpoint": {"https://a.example": {"not-a-date": {"sources": {"claude-code": ["member-a"]}}}},
			  "decisionsByEndpoint": {"https://a.example": {}}
			}`,
			marker: registered,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			if tc.state != "" {
				putFile(t, dir, stateFileName, tc.state)
			}
			if tc.marker != "" {
				putFile(t, dir, markerName, tc.marker)
			}
			before := rawOrEmpty(t, dir, stateFileName) + rawOrEmpty(t, dir, markerName)

			st, marker, outcome, err := routing.LoadState(dir, epA)
			if !errors.Is(err, routing.ErrStateLost) {
				t.Fatalf("err = %v, want ErrStateLost", err)
			}
			if outcome.Class != routing.StateLost || !outcome.Failed() {
				t.Errorf("class = %q, want a failed state-lost read", outcome.Class)
			}
			if outcome.Counter() != routing.CounterStateLost {
				t.Errorf("counter = %q, want state-lost", outcome.Counter())
			}
			// The whole state is untrusted, so nothing usable is handed back: a caller
			// that ignored the error could not act on half a bucket set.
			if marker.FrozenThrough != "" || outcome.FrozenThrough != "" || outcome.NeedsActivation {
				t.Errorf("state-lost read produced a bound: %+v / %+v", outcome, marker)
			}
			if len(st.DeliveredByEndpoint) != 0 || len(st.DecisionsByEndpoint) != 0 || len(st.SharedIDs) != 0 {
				t.Errorf("state-lost read returned state: %+v", st)
			}
			// A damaged read must not be written off; state-lost rounds touch neither file.
			if after := rawOrEmpty(t, dir, stateFileName) + rawOrEmpty(t, dir, markerName); after != before {
				t.Errorf("the failed read rewrote the state files")
			}
		})
	}
}

func rawOrEmpty(t *testing.T, dir, name string) string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		return ""
	}
	return string(raw)
}

// TestStateUnreadableIsNotMissing pins the fail-closed half: a file that is there but
// cannot be parsed means neither "no state" (which would reset the bound to today and
// re-open renamed days) nor "no decisions" (which would drop the reprotection). The
// caller turns this into a source failure.
func TestStateUnreadableIsNotMissing(t *testing.T) {
	cases := []struct {
		name   string
		state  string
		marker string
	}{
		{name: "half-written main table", state: `{"version":1,"deliveredByEndpoint":{"https://a.exa`},
		{name: "main table is an array", state: `[]`},
		{name: "main table is a string", state: `"routing`},
		{name: "main table top level is null", state: `null`},
		{
			name:   "unknown main table version",
			state:  `{"version":2,"deliveredByEndpoint":{"https://a.example":{}}}`,
			marker: `{"version":1,"frozenThrough":"2026-11-01","endpoints":["https://a.example"]}`,
		},
		{
			name:   "main table field has the wrong type",
			state:  `{"version":1,"deliveredByEndpoint":"nope"}`,
			marker: `{"version":1,"frozenThrough":"2026-11-01","endpoints":["https://a.example"]}`,
		},
		{
			name:   "empty main table",
			state:  ``,
			marker: `{"version":1,"frozenThrough":"2026-11-01","endpoints":["https://a.example"]}`,
		},
		{
			name:   "half-written marker",
			state:  `{"version":1,"deliveredByEndpoint":{"https://a.example":{}},"decisionsByEndpoint":{"https://a.example":{}}}`,
			marker: `{"version":1,"frozenThrough":"2026-1`,
		},
		{
			name:   "unknown marker version",
			state:  `{"version":1,"deliveredByEndpoint":{"https://a.example":{}},"decisionsByEndpoint":{"https://a.example":{}}}`,
			marker: `{"version":9,"frozenThrough":"2026-11-01"}`,
		},
		{
			name:   "marker is a top-level list",
			state:  `{"version":1,"deliveredByEndpoint":{"https://a.example":{}},"decisionsByEndpoint":{"https://a.example":{}}}`,
			marker: `[1,2]`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			putFile(t, dir, stateFileName, tc.state)
			putFile(t, dir, markerName, tc.marker)

			_, _, outcome, err := routing.LoadState(dir, epA)
			if !errors.Is(err, routing.ErrStateUnreadable) {
				t.Fatalf("err = %v, want ErrStateUnreadable", err)
			}
			if outcome.Class != routing.StateUnreadable || !outcome.Failed() {
				t.Errorf("class = %q, want state-unreadable", outcome.Class)
			}
			if outcome.Counter() != routing.CounterStateUnreadable {
				t.Errorf("counter = %q, want state-unreadable", outcome.Counter())
			}
			// The error text is the operator's only clue, and it must name a file
			// rather than a path or a fragment of the damaged content.
			if strings.Contains(err.Error(), dir) {
				t.Errorf("error leaks the state directory: %v", err)
			}
			if len(tc.state) > 0 && strings.Contains(err.Error(), tc.state[:min(len(tc.state), 12)]) {
				t.Errorf("error echoes the damaged content: %v", err)
			}
			// An unreadable read must not be confused with a missing one: the bound is
			// never recomputed here.
			if outcome.FrozenThrough != "" || outcome.BoundsReconstructed {
				t.Errorf("unreadable read produced a bound: %+v", outcome)
			}
		})
	}
}

// TestStateUnregisteredEndpointRepairsForward covers the second library on the same
// machine (live server plus a loopback test database). Its bucket is either new or
// holds delivered keys from `off` rounds; both are normal, and neither may reset the
// machine-wide bound or discard what is already there.

func TestStateUnregisteredEndpointRepairsForward(t *testing.T) {
	dir := t.TempDir()
	putFile(t, dir, stateFileName, `{
	  "version": 1,
	  "deliveredByEndpoint": {
	    "https://a.example": {"2026-12-05": {"sources": {"claude-code": ["member-a"]}}},
	    "https://b.example": {"2026-12-06": {"sources": {"claude-code": ["member-b"]}}}
	  },
	  "decisionsByEndpoint": {
	    "https://a.example": {"2026-12-05": {"id-1": {"model": "member-a", "display": "member-a"}}}
	  }
	}`)
	putFile(t, dir, markerName, `{
	  "version": 1,
	  "activatedAt": "2026-11-01T00:00:00Z",
	  "frozenThrough": "2026-11-01",
	  "endpoints": ["https://a.example"]
	}`)

	st, marker, outcome := mustLoad(t, dir, epB)
	if outcome.Class != routing.StateOK {
		t.Fatalf("class = %q, want the clean read", outcome.Class)
	}
	if outcome.Counter() != "" {
		t.Errorf("counter = %q on a repairable read", outcome.Counter())
	}
	// The bound is machine-wide, so reading another library never changes it.
	if outcome.FrozenThrough != "2026-11-01" || marker.FrozenThrough != "2026-11-01" {
		t.Errorf("bound = %q / %q", outcome.FrozenThrough, marker.FrozenThrough)
	}
	if got := st.DeliveredClaude(epB, "2026-12-06"); !contains(got, "member-b") {
		t.Errorf("b.example delivered keys discarded: %v", got)
	}
	if got := st.DeliveredClaude(epA, "2026-12-05"); !contains(got, "member-a") {
		t.Errorf("a.example delivered keys discarded: %v", got)
	}
	if _, ok := st.DecisionsByEndpoint[epB]; !ok {
		t.Errorf("b.example decisions bucket was not filled with an empty one")
	}
	if day, ok := st.DecisionsByEndpoint[epA]; !ok || len(day["2026-12-05"]) != 1 {
		t.Errorf("a.example decisions rewritten: %v", day)
	}
	if !contains(marker.Endpoints, epB) {
		t.Errorf("endpoints = %v, want b.example appended", marker.Endpoints)
	}
	if !contains(marker.Endpoints, epA) {
		t.Errorf("endpoints = %v, want a.example kept", marker.Endpoints)
	}

	marker.Activate(time.Date(2026, 12, 23, 0, 0, 0, 0, time.UTC), time.UTC)
	if marker.FrozenThrough != "2026-11-01" {
		t.Errorf("activation moved the bound to %q", marker.FrozenThrough)
	}
	writeState(t, dir, st, &marker)
	persisted := loadMarkerFile(t, dir)
	if !equalStrings(sortedCopy(persisted.Endpoints), []string{epA, epB}) {
		t.Errorf("persisted endpoints = %v", persisted.Endpoints)
	}
	if persisted.FrozenThrough != "2026-11-01" || persisted.ActivatedAt != "2026-11-01T00:00:00Z" {
		t.Errorf("persisted marker scalars = %+v", persisted)
	}
	// A brand new third endpoint gets the empty pair, and the read stays clean.
	third := "https://c.example"
	if st2, marker2, outcome2 := mustLoad(t, dir, third); outcome2.Class != routing.StateOK || !st2.HasBucket(third) {
		t.Errorf("new endpoint read = %+v / bucket %v", outcome2, st2.HasBucket(third))
	} else if !contains(marker2.Endpoints, third) {
		t.Errorf("new endpoint not appended: %v", marker2.Endpoints)
	} else if len(marker2.Endpoints) != 3 {
		t.Errorf("endpoints = %v, want three", marker2.Endpoints)
	}
}

// TestStateMergeOnWriteKeepsOtherWriters is the single-writer-is-not-enforced proof:
// merge-on-write does not make two concurrent resolvers safe (that is the run lock's
// job), it makes a stale in-memory copy lose only its own judgement instead of
// deleting what someone else recorded. Both tables are monotone sets, so the union is
// the only merge that cannot lose delivered evidence.
func TestStateMergeOnWriteKeepsOtherWriters(t *testing.T) {
	dir := t.TempDir()

	// Resolver A writes first.
	a := pairedState()
	a.AddSharedID("msg_a")
	a.LedgerState = routing.LedgerState{Dates: map[string]routing.LedgerPosition{
		"2026-12-05": {Volume: "000003", Offset: 100, PrefixHash: "aa"},
	}}
	marker := routing.EnabledMarker{Endpoints: []string{epA}}
	marker.Activate(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), time.UTC)
	if changed := writeState(t, dir, a, &marker); !changed {
		t.Fatalf("first write reported no change")
	}

	// Resolver B, holding a copy read before A wrote, adds a different endpoint, a
	// different day, a new identity and a new shared id.
	b := routing.State{}
	b.AddDelivered(epB, "2026-12-07", "claude-code", "member-c")
	b.SetDecision(epB, "2026-12-07", "id-3", routing.Decision{Model: "member-c", Display: "member-c"})
	b.AddDelivered(epA, "2026-12-05", "claude-code", "alias-a")
	b.AddSharedID("msg_b")
	b.LedgerState = routing.LedgerState{Dates: map[string]routing.LedgerPosition{
		"2026-12-07": {Volume: "000004", Offset: 10, PrefixHash: "cc"},
		"2026-12-05": {Volume: "000003", Offset: 300, PrefixHash: "bb"},
	}}
	markerB := routing.EnabledMarker{Endpoints: []string{epB}}
	markerB.Activate(time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC), time.UTC)
	if changed := writeState(t, dir, b, &markerB); !changed {
		t.Fatalf("second write reported no change")
	}

	file := loadStateFile(t, dir)
	// A's day for epA survives, including both delivered keys.
	if got := file.DeliveredByEndpoint[epA]["2026-12-05"].Sources["claude-code"]; !contains(got, "member-a") || !contains(got, "alias-a") {
		t.Errorf("epA delivered keys = %v, want the union", got)
	}
	if _, ok := file.DecisionsByEndpoint[epA]["2026-12-05"]["id-1"]; !ok {
		t.Errorf("epA decision id-1 was overwritten: %v", file.DecisionsByEndpoint[epA])
	}
	if _, ok := file.DecisionsByEndpoint[epA]["2026-12-06"]["id-2"]; !ok {
		t.Errorf("epA's second day was overwritten")
	}
	if _, ok := file.DecisionsByEndpoint[epB]["2026-12-07"]["id-3"]; !ok {
		t.Errorf("epB's new decision did not land")
	}
	// sharedIds is machine global, so it is a union across endpoints.
	if !contains(file.SharedIDs, "msg_a") || !contains(file.SharedIDs, "msg_b") {
		t.Errorf("sharedIds = %v, want both", file.SharedIDs)
	}
	// ledgerState merges per date: another day is kept, the same day keeps the later
	// position only.
	if _, ok := file.LedgerState.Dates["2026-12-07"]; !ok {
		t.Errorf("a other-day ledger position was dropped: %v", file.LedgerState.Dates)
	}
	if got := file.LedgerState.Dates["2026-12-05"]; got.Offset != 300 || got.Volume != "000003" {
		t.Errorf("same-day position = %+v, want the later offset 300", got)
	}
	// The marker keeps the first bound and the earliest activation stamp, and grows
	// its endpoint list.
	persisted := loadMarkerFile(t, dir)
	if persisted.FrozenThrough != "2026-12-01" {
		t.Errorf("bound rewritten by a later writer: %q", persisted.FrozenThrough)
	}
	if !contains(persisted.Endpoints, epA) || !contains(persisted.Endpoints, epB) {
		t.Errorf("endpoints = %v", persisted.Endpoints)
	}
	if persisted.ActivatedAt != "2026-12-01T00:00:00Z" {
		t.Errorf("activatedAt rewritten: %q", persisted.ActivatedAt)
	}
}

// TestStateMergeWritesThisRoundsRewrite is the key-preserving half of the merge. A round
// that re-decides an identity it already has a booked decision for must land the new value:
// a pinned orphan replaces the alias on disk, a class conflict converges every member of the
// class onto one display, a late member is back-filled onto its class - and this round's
// payload is already being delivered under that value, so losing the rewrite would put the
// file at odds with the rows on the server and report a changed=false round that did write.
// Anything the round did not carry must still survive, which is what keeps merge-on-write
// from deleting a record on its way to fixing one.
func TestStateMergeWritesThisRoundsRewrite(t *testing.T) {
	dir := t.TempDir()
	onDisk := pairedState()
	onDisk.SetDecision(epB, "2026-12-05", "id-b", routing.Decision{Model: "member-a", Display: "member-a"})
	onDisk.AddDelivered(epB, "2026-12-05", "claude-code", "member-a")
	onDisk.AddDelivered(epA, "2026-12-07", "claude-code", "untouched-day")
	writeState(t, dir, onDisk, nil)

	// A round that only touches epA / 2026-12-05 and rewrites id-1.
	round := routing.State{}
	round.AddDelivered(epA, "2026-12-05", "claude-code", "member-a")
	round.SetDecision(epA, "2026-12-05", "id-1", routing.Decision{Model: "member-a", Display: "alias-a"})

	changed := writeState(t, dir, round, nil)
	if !changed {
		t.Errorf("changed = false for a round that rewrote a decision")
	}
	file := loadStateFile(t, dir)
	if got := file.DecisionsByEndpoint[epA]["2026-12-05"]["id-1"]; got.Display != "alias-a" {
		t.Errorf("decision = %+v, want this round's rewrite to land", got)
	}
	// Preserved: another endpoint, another day, another identity, another delivered key.
	if got := file.DecisionsByEndpoint[epB]["2026-12-05"]["id-b"]; got.Display != "member-a" {
		t.Errorf("the other endpoint's bucket was disturbed: %+v", got)
	}
	if got := file.DecisionsByEndpoint[epA]["2026-12-06"]["id-2"]; got.Display != "member-b" {
		t.Errorf("the other day's bucket was disturbed: %+v", got)
	}
	if got := file.DeliveredByEndpoint[epA]["2026-12-06"].Sources["claude-code"]; !contains(got, "member-b") {
		t.Errorf("delivered evidence lost: %v", got)
	}
	if got := file.DeliveredByEndpoint[epA]["2026-12-07"].Sources["claude-code"]; !contains(got, "untouched-day") {
		t.Errorf("a day this round never carried was dropped: %v", got)
	}

	// An identity disk has and this round lacks is left alone rather than cleared, and
	// shared ids still union.
	second := routing.State{}
	second.AddSharedID("msg_new")
	if changed := writeState(t, dir, second, nil); !changed {
		t.Errorf("changed = false for a new shared id")
	}
	file = loadStateFile(t, dir)
	if _, ok := file.DecisionsByEndpoint[epA]["2026-12-05"]["id-1"]; !ok {
		t.Errorf("a round that carried nothing for the bucket emptied it")
	}
	if !contains(file.SharedIDs, "msg_new") {
		t.Errorf("sharedIds = %v", file.SharedIDs)
	}
}

// TestStateShortCircuitWhenSetsAreEqual keeps the hook path from rewriting a
// megabyte-scale JSON every fifteen minutes. The short circuit skips the routing
// files only - the caller still commits cursors - so it must be exact: a set that
// differs in any endpoint, day, key, id or position has to be written.
func TestStateShortCircuitWhenSetsAreEqual(t *testing.T) {
	dir := t.TempDir()
	state := pairedState()
	state.AddSharedID("msg_x")
	marker := routing.EnabledMarker{Endpoints: []string{epA}}
	marker.Activate(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), time.UTC)
	writeState(t, dir, state, &marker)

	before := rawOrEmpty(t, dir, stateFileName) + rawOrEmpty(t, dir, markerName)
	info, err := os.Stat(filepath.Join(dir, stateFileName))
	if err != nil {
		t.Fatalf("stat: %v", err)
	}

	// Rebuilt from scratch, different insertion order, same content: still equal.
	again := routing.State{}
	again.AddDelivered(epA, "2026-12-06", "claude-code", "member-b")
	again.AddDelivered(epA, "2026-12-05", "claude-code", "alias-a")
	again.AddDelivered(epA, "2026-12-05", "claude-code", "member-a")
	again.SetDecision(epA, "2026-12-06", "id-2", routing.Decision{Model: "member-b", Display: "member-b"})
	again.SetDecision(epA, "2026-12-05", "id-1", routing.Decision{Model: "member-a", Display: "member-a"})
	again.AddSharedID("msg_x")
	againMarker := routing.EnabledMarker{
		FrozenThrough:       "2026-12-01",
		ActivatedAt:         marker.ActivatedAt,
		Endpoints:           []string{epA},
		BoundsReconstructed: false,
	}
	if changed := writeState(t, dir, again, &againMarker); changed {
		t.Errorf("changed = true for an equal set")
	}
	if after := rawOrEmpty(t, dir, stateFileName) + rawOrEmpty(t, dir, markerName); after != before {
		t.Errorf("an equal round rewrote the files")
	}
	if info2, _ := os.Stat(filepath.Join(dir, stateFileName)); !info.ModTime().Equal(info2.ModTime()) {
		t.Errorf("the file was replaced despite reporting no change")
	}

	// One new delivered key is enough to write again.
	withNew := cloneState(again)
	withNew.AddDelivered(epA, "2026-12-06", "claude-code", "member-new")
	if changed := writeState(t, dir, withNew, &againMarker); !changed {
		t.Errorf("changed = false after adding a delivered key")
	}
	// A new ledger position for an existing day counts too.
	withLedger := cloneState(loadStateValue(t, dir, epA))
	withLedger.LedgerState = routing.LedgerState{Dates: map[string]routing.LedgerPosition{
		"2026-12-06": {Volume: "active", Offset: 7, PrefixHash: "dd"},
	}}
	if changed := writeState(t, dir, withLedger, &againMarker); !changed {
		t.Errorf("changed = false after adding a ledger position")
	}
	// An empty marker must not be silently dropped: the caller forgot to activate.
	unactivated := routing.EnabledMarker{Endpoints: []string{epA}}
	if _, err := routing.WriteStateAtomic(dir, withLedger, &unactivated); err == nil {
		t.Errorf("WriteStateAtomic accepted a marker with no bound")
	}
}

func cloneState(in routing.State) routing.State {
	out := routing.State{}
	for endpoint, days := range in.DeliveredByEndpoint {
		for date, day := range days {
			for source, models := range day.Sources {
				for _, model := range models {
					out.AddDelivered(endpoint, date, source, model)
				}
			}
		}
	}
	for endpoint, days := range in.DecisionsByEndpoint {
		for date, entries := range days {
			for identity, decision := range entries {
				out.SetDecision(endpoint, date, identity, decision)
			}
		}
	}
	for _, id := range in.SharedIDs {
		out.AddSharedID(id)
	}
	out.LedgerState = routing.LedgerState{Dates: map[string]routing.LedgerPosition{}}
	for date, position := range in.LedgerState.Dates {
		out.LedgerState.Dates[date] = position
	}
	return out
}

func loadStateValue(t *testing.T, dir, endpoint string) routing.State {
	t.Helper()
	st, _, _ := mustLoad(t, dir, endpoint)
	return st
}

// TestStateWriteOrderKeepsTheMarkerLast pins the ordering that stops a machine from
// deadlocking on its own half-written activation: the main table lands first, so a run
// that dies in between reads next time as "marker missing, table has content", which
// is a repairable branch. The reverse order would be a permanent whole-source error.
func TestStateWriteOrderKeepsTheMarkerLast(t *testing.T) {
	t.Run("main table failure leaves no marker", func(t *testing.T) {
		dir := t.TempDir()
		// A directory in place of the file makes every create/rename of it fail.
		if err := os.Mkdir(filepath.Join(dir, stateFileName), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		st := pairedState()
		marker := routing.EnabledMarker{}
		marker.Activate(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), time.UTC)

		changed, err := routing.WriteStateAtomic(dir, st, &marker)
		if err == nil {
			t.Fatalf("write reported success against an unwriteable main table")
		}
		if errors.Is(err, routing.ErrMarkerWrite) {
			t.Errorf("a main-table failure must not be reported as a marker failure: %v", err)
		}
		if changed {
			t.Errorf("changed = true alongside an error")
		}
		if _, err := os.Stat(filepath.Join(dir, markerName)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("the marker was written although the main table failed")
		}
	})

	t.Run("marker failure keeps the main table", func(t *testing.T) {
		dir := t.TempDir()
		if err := os.Mkdir(filepath.Join(dir, markerName), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		st := pairedState()
		marker := routing.EnabledMarker{}
		marker.Activate(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), time.UTC)

		changed, err := routing.WriteStateAtomic(dir, st, &marker)
		if !errors.Is(err, routing.ErrMarkerWrite) {
			t.Fatalf("err = %v, want ErrMarkerWrite", err)
		}
		if !changed {
			t.Errorf("changed = false although the main table landed")
		}
		// The decisions are on disk, so the caller uploads claude as usual and the next
		// round rebuilds the bound from them.
		file := loadStateFile(t, dir)
		if _, ok := file.DecisionsByEndpoint[epA]["2026-12-05"]["id-1"]; !ok {
			t.Errorf("main table did not land: %v", file.DecisionsByEndpoint)
		}
		if strings.Contains(err.Error(), dir) {
			t.Errorf("error leaks the state directory: %v", err)
		}
	})

	t.Run("a nil marker writes only the main table", func(t *testing.T) {
		dir := t.TempDir()
		st := routing.State{}
		st.EnsureBucket(epA)
		st.AddDelivered(epA, "2026-12-05", "claude-code", "alias-a")
		if changed := writeState(t, dir, st, nil); !changed {
			t.Fatalf("changed = false for a never-enabled off round")
		}
		if _, err := os.Stat(filepath.Join(dir, markerName)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("an off round created the marker")
		}
		file := loadStateFile(t, dir)
		if _, ok := file.DecisionsByEndpoint[epA]; !ok {
			t.Errorf("off-round bucket pair is incomplete: %v", file.DecisionsByEndpoint)
		}
		if loadMarkerFileEmpty(t, dir) {
			t.Errorf("unexpected marker content")
		}
	})
}

func loadMarkerFileEmpty(t *testing.T, dir string) bool {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, markerName))
	return err == nil && len(raw) > 0
}

// TestMarkerBoundIsImmutableThroughTheWrite checks the two directions separately, at
// the place a write can actually move them. A bound pushed later puts already renamed
// days inside the "no new rename, prunable" zone, so the alias returns next to the row
// the server already holds; one pulled forward re-opens days whose evidence may have been
// pruned with the old bound, leaving nothing to pin. Neither is allowed to reach the file,
// and neither counts as a change worth writing.
func TestMarkerBoundIsImmutableThroughTheWrite(t *testing.T) {
	dir := t.TempDir()
	recorded := routing.EnabledMarker{Endpoints: []string{epA}, FrozenThrough: "2026-11-30"}
	recorded.Activate(time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC), time.UTC)
	writeState(t, dir, pairedState(), &recorded)

	for _, claim := range []string{"2027-01-05", "2026-05-01"} {
		attempt := routing.EnabledMarker{
			Endpoints:     []string{epA},
			FrozenThrough: claim,
			ActivatedAt:   recorded.ActivatedAt,
		}
		if changed := writeState(t, dir, pairedState(), &attempt); changed {
			t.Errorf("claim %q reported a change although it was rejected", claim)
		}
		if got := loadMarkerFile(t, dir).FrozenThrough; got != "2026-11-30" {
			t.Fatalf("claim %q moved the bound to %q", claim, got)
		}
	}

	// The only round entitled to write a bound is the one where none exists.
	fresh := t.TempDir()
	created := routing.EnabledMarker{Endpoints: []string{epA}}
	created.Activate(time.Date(2026, 12, 20, 0, 0, 0, 0, time.UTC), time.UTC)
	if changed := writeState(t, fresh, pairedState(), &created); !changed {
		t.Errorf("changed = false for the machine's first bound")
	}
	if got := loadMarkerFile(t, fresh).FrozenThrough; got != "2026-12-20" {
		t.Errorf("first bound = %q", got)
	}
}

// TestStatePruneOnlyFollowsTheBound checks the one deletion this layer performs. A day
// is the unit: delivered, decisions and the ledger position for that day go together in
// every endpoint bucket, because a half-deleted day either turns a delivered new name
// into an unreproducible one or leaves an anchor pointing at a bucket that is gone.
func TestStatePruneOnlyFollowsTheBound(t *testing.T) {
	build := func() routing.State {
		st := routing.State{}
		for _, endpoint := range []string{epA, epB} {
			st.EnsureBucket(endpoint)
			st.AddDelivered(endpoint, "2026-11-30", "claude-code", "old-name")
			st.SetDecision(endpoint, "2026-11-30", "id-old", routing.Decision{Model: "old-name", Display: "old-name"})
			st.AddDelivered(endpoint, "2026-12-05", "claude-code", "new-name")
			st.SetDecision(endpoint, "2026-12-05", "id-new", routing.Decision{Model: "new-name", Display: "new-name"})
		}
		// A day that only one table knows about still has to go as a whole.
		st.AddDelivered(epA, "2026-11-20", "claude-code", "no-decision")
		st.LedgerState = routing.LedgerState{Dates: map[string]routing.LedgerPosition{
			"2026-11-20": {Volume: "000001", Offset: 0, PrefixHash: "a"},
			"2026-11-30": {Volume: "000002", Offset: 0, PrefixHash: "b"},
			"2026-12-05": {Volume: "000003", Offset: 0, PrefixHash: "c"},
		}}
		return st
	}

	st := build()
	removed := st.Prune("2026-11-30", routing.PruneDatesAndLedger)
	if removed != 2 {
		t.Errorf("removed = %d, want the two dates inside the bound", removed)
	}
	for _, endpoint := range []string{epA, epB} {
		if _, ok := st.DeliveredByEndpoint[endpoint]["2026-11-30"]; ok {
			t.Errorf("%s kept a pruned delivered day", endpoint)
		}
		if _, ok := st.DecisionsByEndpoint[endpoint]["2026-11-30"]; ok {
			t.Errorf("%s kept a pruned decision day", endpoint)
		}
		if _, ok := st.DeliveredByEndpoint[endpoint]["2026-12-05"]; !ok {
			t.Errorf("%s lost the day outside the bound", endpoint)
		}
		// The bucket survives as an empty object: deleting the endpoint key would make
		// the next round read "endpoints[] has it, table does not" and fail the source.
		if st.DeliveredByEndpoint[endpoint] == nil || st.DecisionsByEndpoint[endpoint] == nil {
			t.Errorf("%s bucket key was dropped instead of left empty", endpoint)
		}
	}
	if _, ok := st.LedgerState.Position("2026-11-30"); ok {
		t.Errorf("ledger position inside the bound survived")
	}
	if _, ok := st.LedgerState.Position("2026-12-05"); !ok {
		t.Errorf("ledger position outside the bound was pruned")
	}

	// state-full stops new renames; it never gets to reclaim space by cutting the
	// positions that let an unfinished join find its row again.
	st2 := build()
	if removed := st2.Prune("2026-11-30", routing.PruneEntriesOnly); removed != 2 {
		t.Errorf("entries-only removal = %d, want 2", removed)
	}
	if _, ok := st2.LedgerState.Position("2026-11-30"); !ok {
		t.Errorf("entries-only prune cut the ledger positions")
	}

	// No bound means nothing is provably inside it, so nothing is deleted. An empty
	// frozenThrough is exactly the "not activated yet" state.
	st3 := build()
	if removed := st3.Prune("", routing.PruneDatesAndLedger); removed != 0 {
		t.Errorf("removal with no bound = %d, want 0", removed)
	}
	if len(st3.DeliveredByEndpoint[epA]) != 3 || len(st3.DecisionsByEndpoint[epA]) != 2 {
		t.Errorf("a boundless prune deleted days: %v", st3)
	}

	// Pruning is bound-driven, never retirement-driven: a key that simply stopped
	// appearing stays as evidence.
	st4 := build()
	before := len(st4.DeliveredByEndpoint[epA]["2026-12-05"].Sources["claude-code"])
	if got := st4.Prune("2026-12-04", routing.PruneDatesAndLedger); got != 2 {
		t.Errorf("removal = %d, want 2", got)
	}
	if len(st4.DeliveredByEndpoint[epA]["2026-12-05"].Sources["claude-code"]) != before {
		t.Errorf("a day outside the bound changed its key list")
	}

	// A ledger position whose day has no table entry left is inside the bound all the
	// same, and it must not be unreachable for reclamation.
	st5 := routing.State{}
	st5.EnsureBucket(epA)
	st5.LedgerState = routing.LedgerState{Dates: map[string]routing.LedgerPosition{
		"2026-11-15": {Volume: "000001", Offset: 0, PrefixHash: "z"},
		"2026-12-05": {Volume: "000002", Offset: 0, PrefixHash: "y"},
	}}
	if got := st5.Prune("2026-11-30", routing.PruneDatesAndLedger); got != 1 {
		t.Errorf("position-only removal = %d, want 1", got)
	}
	if _, ok := st5.LedgerState.Position("2026-11-15"); ok {
		t.Errorf("a position inside the bound with no table entry survived")
	}
	if _, ok := st5.LedgerState.Position("2026-12-05"); !ok {
		t.Errorf("a position outside the bound was cut")
	}
}

// TestStatePruneReachesTheDisk is the round-trip the design actually needs: a stage-2
// round is load -> classify -> prune -> write, and the write merges this round into the
// copy on disk. A merge only ever adds, so if the deletion is not carried into the write the
// pruned day comes straight back off the file and nothing is ever reclaimed - silently, with
// changed=false to prove it.
func TestStatePruneReachesTheDisk(t *testing.T) {
	seed := func(t *testing.T) string {
		t.Helper()
		dir := t.TempDir()
		st := routing.State{}
		marker := routing.EnabledMarker{Endpoints: []string{epA, epB}}
		marker.Activate(time.Date(2026, 11, 30, 0, 0, 0, 0, time.UTC), time.UTC)
		for _, endpoint := range []string{epA, epB} {
			st.AddDelivered(endpoint, "2026-11-20", "claude-code", "old-name")
			st.SetDecision(endpoint, "2026-11-20", "id-old", routing.Decision{Model: "old-name", Display: "old-name"})
			st.AddDelivered(endpoint, "2026-12-05", "claude-code", "new-name")
			st.SetDecision(endpoint, "2026-12-05", "id-new", routing.Decision{Model: "new-name", Display: "new-name"})
		}
		st.LedgerState = routing.LedgerState{Dates: map[string]routing.LedgerPosition{
			"2026-11-20": {Volume: "000001", Offset: 0, PrefixHash: "a"},
			"2026-12-05": {Volume: "000002", Offset: 0, PrefixHash: "b"},
		}}
		if changed := writeState(t, dir, st, &marker); !changed {
			t.Fatalf("seed write reported no change")
		}
		return dir
	}

	// The additive write must NOT delete, and must say so: a caller that pruned its copy and
	// then used WriteStateAtomic would otherwise believe the day was gone.
	additive := seed(t)
	st, marker, _ := mustLoad(t, additive, epA)
	if got := st.Prune("2026-11-30", routing.PruneDatesAndLedger); got != 1 {
		t.Fatalf("in-memory removal = %d, want 1", got)
	}
	if changed := writeState(t, additive, st, &marker); changed {
		t.Errorf("changed = true for an additive write of an equal set")
	}
	file := loadStateFile(t, additive)
	if _, ok := file.DeliveredByEndpoint[epA]["2026-11-20"]; !ok {
		t.Fatalf("the additive write deleted a day, which is not its contract")
	}

	// The prune-aware write is the deletion channel, and it has to cover every part of the
	// rule: both tables, every bucket, the ledger position, the reported change, and a
	// re-read that agrees.
	pruned := seed(t)
	st, marker, outcome := mustLoad(t, pruned, epA)
	if outcome.Class != routing.StateOK || outcome.FrozenThrough != "2026-11-30" {
		t.Fatalf("classify = %+v", outcome)
	}
	st.Prune(outcome.FrozenThrough, routing.PruneDatesAndLedger)
	changed, err := routing.WriteStateAtomicWithPrune(pruned, st, &marker, outcome.FrozenThrough, routing.PruneDatesAndLedger)
	if err != nil {
		t.Fatalf("pruned write: %v", err)
	}
	if !changed {
		t.Fatalf("changed = false although a whole day was deleted")
	}
	file = loadStateFile(t, pruned)
	for _, endpoint := range []string{epA, epB} {
		if _, ok := file.DeliveredByEndpoint[endpoint]["2026-11-20"]; ok {
			t.Errorf("%s still has the pruned delivered day", endpoint)
		}
		if _, ok := file.DecisionsByEndpoint[endpoint]["2026-11-20"]; ok {
			t.Errorf("%s still has the pruned decision day", endpoint)
		}
		// The bucket key survives as an empty object so the next read is not state-lost.
		if _, ok := file.DeliveredByEndpoint[endpoint]; !ok {
			t.Errorf("%s lost its delivered bucket key", endpoint)
		}
		if _, ok := file.DecisionsByEndpoint[endpoint]; !ok {
			t.Errorf("%s lost its decisions bucket key", endpoint)
		}
		if _, ok := file.DeliveredByEndpoint[endpoint]["2026-12-05"]; !ok {
			t.Errorf("%s lost the day outside the bound", endpoint)
		}
	}
	if _, ok := file.LedgerState.Dates["2026-11-20"]; ok {
		t.Errorf("the pruned day's ledger position is still on disk")
	}
	if _, ok := file.LedgerState.Dates["2026-12-05"]; !ok {
		t.Errorf("the ledger position outside the bound was cut")
	}
	// The next round finds the same state and nothing left to cut.
	if _, _, again := mustLoad(t, pruned, epA); again.Class != routing.StateOK {
		t.Errorf("read after the pruned write = %+v", again)
	}
	if changed, err := routing.WriteStateAtomicWithPrune(pruned, st, &marker, "2026-11-30", routing.PruneDatesAndLedger); err != nil || changed {
		t.Errorf("second pruned write = (%v, %v), want the idempotent no-op", changed, err)
	}

	// state-full: the same channel must not take the ledger positions with it.
	capRound := seed(t)
	if changed, err := routing.WriteStateAtomicWithPrune(capRound, func() routing.State {
		st, _, _ := mustLoad(t, capRound, epA)
		return st
	}(), nil, "2026-11-30", routing.PruneEntriesOnly); err != nil || !changed {
		t.Fatalf("entries-only pruned write = (%v, %v)", changed, err)
	}
	entries := loadStateFile(t, capRound)
	if _, ok := entries.DeliveredByEndpoint[epA]["2026-11-20"]; ok {
		t.Errorf("the entries-only write left the day's delivered entries")
	}
	if _, ok := entries.LedgerState.Dates["2026-11-20"]; !ok {
		t.Errorf("an entries-only prune cut the ledger position")
	}

	// A bound that is not a calendar date is refused instead of being compared as text:
	// "2026-11" would string-match every November day.
	if _, err := routing.WriteStateAtomicWithPrune(pruned, st, &marker, "2026-11", routing.PruneDatesAndLedger); err == nil {
		t.Errorf("a malformed prune bound was accepted")
	}
}

// TestStateDecisionsLimit is the accounting entry point the resolver consults before it
// books a new decision. The unit is the (endpoint, day, identity) triple over every
// bucket, because that is what actually grows the file, and delivered keys are
// deliberately uncounted: they are bounded by the model list of a day and must never be
// the reason renaming stops.
func TestStateDecisionsLimit(t *testing.T) {
	if routing.DecisionsLimit(nil) != routing.DefaultDecisionsLimit {
		t.Errorf("default limit = %d", routing.DecisionsLimit(nil))
	}
	env := func(key string) string {
		if key == "TOKENBOARD_ROUTING_DECISIONS_MAX" {
			return "2"
		}
		return ""
	}
	if routing.DecisionsLimit(env) != 2 {
		t.Errorf("override = %d, want 2", routing.DecisionsLimit(env))
	}
	// A garbage value must not disable the cap or make every round report full.
	for _, value := range []string{"abc", "0", "-1", "  ", "1e999"} {
		got := routing.DecisionsLimit(func(string) string { return value })
		if got != routing.DefaultDecisionsLimit {
			t.Errorf("TOKENBOARD_ROUTING_DECISIONS_MAX=%q resolved to %d, want the default", value, got)
		}
	}

	st := pairedState()
	if st.DecisionCount() != 2 {
		t.Errorf("count = %d, want the two epA entries", st.DecisionCount())
	}
	st.SetDecision(epB, "2026-12-07", "id-3", routing.Decision{Model: "m", Display: "m"})
	if st.DecisionCount() != 3 {
		t.Errorf("count across endpoints = %d, want 3", st.DecisionCount())
	}
	at := func(limit string) func(string) string {
		return func(key string) string {
			if key == "TOKENBOARD_ROUTING_DECISIONS_MAX" {
				return limit
			}
			return ""
		}
	}
	// Reaching the limit is already full: the next new decision would exceed it.
	if !st.DecisionsFull(at("3")) {
		t.Errorf("3 entries against a limit of 3 is not reported full")
	}
	if st.DecisionsFull(at("4")) {
		t.Errorf("3 entries against a limit of 4 is reported full")
	}

	// Delivered keys never trigger the cap.
	big := routing.State{}
	for i := 0; i < 5000; i++ {
		big.AddDelivered(epA, "2026-12-05", "claude-code", "model-"+strconv.Itoa(i))
	}
	if big.DecisionCount() != 0 || big.DecisionsFull(at("1")) {
		t.Errorf("delivered keys counted against the decision limit: %d", big.DecisionCount())
	}
}

// TestStateFilesStayPrivate keeps the two state files inside the same privacy contract
// as the rest of the state directory: the identity strings and delivered key lists are
// local-only, and a state directory reached through a link is refused outright rather
// than written through.
func TestStateFilesStayPrivate(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX mode bits are not expressable on Windows")
	}
	dir := t.TempDir()
	st := pairedState()
	marker := routing.EnabledMarker{}
	marker.Activate(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), time.UTC)
	writeState(t, dir, st, &marker)

	for _, name := range []string{stateFileName, markerName} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("stat %s: %v", name, err)
		}
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Errorf("%s mode = %o, want 600", name, perm)
		}
	}
	if info, err := os.Stat(dir); err == nil {
		if perm := info.Mode().Perm(); perm&0o077 != 0 {
			t.Errorf("state directory mode = %o", perm)
		}
	}

	// A missing directory is created with the private mode, so a fresh install that
	// points TOKENBOARD_STATE_DIR somewhere new still lands 0700/0600.
	fresh := filepath.Join(t.TempDir(), "nested", "state")
	env := func(key string) string {
		if key == "TOKENBOARD_STATE_DIR" {
			return fresh
		}
		return ""
	}
	resolved := state.ResolveDir(env, "/home/nobody")
	if resolved != fresh {
		t.Fatalf("ResolveDir = %q, want the injected directory", resolved)
	}
	if _, _, _, err := routing.LoadState(resolved, epA); err != nil {
		t.Fatalf("LoadState on a fresh directory: %v", err)
	}
	writeState(t, resolved, pairedState(), &marker)
	if info, err := os.Stat(resolved); err != nil || info.Mode().Perm()&0o077 != 0 {
		t.Errorf("created state directory mode = %v, %v", info, err)
	}

	// The link guard lives in the write path: reading through a link the user own
	// themselves is their business, writing collector state through one is not.
	linkDir := t.TempDir()
	target := filepath.Join(linkDir, "target")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	link := filepath.Join(linkDir, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatalf("symlink: %v", err)
	}
	if _, err := routing.WriteStateAtomic(link, pairedState(), &marker); err == nil {
		t.Errorf("a symlinked state directory was accepted")
	}
	// Same for the trailing-shape bypasses EnsurePrivateDir has to survive.
	if _, err := routing.WriteStateAtomic(link+"/.", pairedState(), &marker); err == nil {
		t.Errorf("link/. reached through the guard")
	}
	if _, err := os.Stat(filepath.Join(target, stateFileName)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the refused write still landed a file in the link target")
	}
}

// TestStateReadIsPathFree keeps the two failure classes printable: the sync log ends up
// in issue reports, and an identity string is a transcript-derived value that must stay
// inside the 0600 file.
func TestStateReadIsPathFree(t *testing.T) {
	dir := t.TempDir()
	putFile(t, dir, stateFileName, `{"version":1,"deliveredByEndpoint":{"https://a.example":{"2026-12-05":{"sources":{"claude-code":["secret-model-name"]}}}},`)
	putFile(t, dir, markerName, `{"version":1,"frozenThrough":"2026-11-01","endpoints":["https://a.example"]}`)
	_, _, outcome, err := routing.LoadState(dir, epA)
	if !outcome.Failed() || err == nil {
		t.Fatalf("want a failed read, got %+v / %v", outcome, err)
	}
	for _, leak := range []string{dir, "secret-model-name", "2026-11-01"} {
		if strings.Contains(err.Error(), leak) {
			t.Errorf("error text leaks %q: %v", leak, err)
		}
	}
}

// TestRotatedLedgerPositionReplacesTheActiveOneOnDisk is I1: routing.json is where a
// position has to survive, and "active" used to rank above every volume number, so the
// merge refused to let a relocated position land. Here the round does find the day in the
// volume it was rotated into - the archived volume is read because another day still
// claims it - and the write is what loses the answer. A position that names a volume is a
// generation, not a rank: volume N was frozen by rotation N, so it is later than any active
// observation that counted fewer than N volumes, and a round after this one would otherwise
// resume in a live file that no longer holds those bytes.
func TestRotatedLedgerPositionReplacesTheActiveOneOnDisk(t *testing.T) {
	dir := t.TempDir()
	f := newFixture(t)
	reference := time.Now().UTC()
	dayOne := reference.Add(-72 * time.Hour)
	dayTwo := reference.Add(-48 * time.Hour)

	// Round A: day one lives in volume 1, day two in the live file, so day two is
	// positioned as "active" with the volume count of that moment.
	// The prefix blocks are dated before the window, or they would become the day's own
	// start at offset zero and the round would have nothing to resume behind.
	f.volumes["usage-000001.jsonl"] = append(fillerRows(reference.Add(-200*time.Hour), 40),
		lines(baseRow(dayOne, "msg_day_one", "alias/1", "model-1", "served-1"))...)
	f.active = append(fillerRows(reference.Add(-200*time.Hour), 40),
		lines(baseRow(dayTwo, "msg_day_two", "alias/2", "model-2", "served-2"))...)
	f.write(t)

	options := loadOptions(f)
	options.Now = reference
	options.Since = dayOne
	options.Until = reference
	options.LedgerBudget = time.Minute
	first, err := routing.LoadMagpie(options)
	if err != nil {
		t.Fatalf("round A: %v", err)
	}
	seeded := first.State.Dates[dateKey(dayTwo)]
	if seeded.Volume != routing.MagpieVolumeActive || seeded.Base != 1 || seeded.Offset <= 0 {
		t.Fatalf("round A must position day two in the live file above its prefix: %+v", first.State.Dates)
	}

	st := pairedState()
	st.LedgerState = cloneLedger(first.State)
	marker := routing.EnabledMarker{Endpoints: []string{epA}}
	marker.Activate(time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC), time.UTC)
	if _, err := routing.WriteStateAtomicWithPrune(dir, st, &marker, "", routing.PruneDatesAndLedger); err != nil {
		t.Fatalf("round A write: %v", err)
	}

	// magpie rotates: the live file becomes volume 2 and a new one starts behind it.
	if err := os.Rename(filepath.Join(f.root, "usage.jsonl"),
		filepath.Join(f.root, "usage-archive", "usage-000002.jsonl")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(f.root, "usage.jsonl"),
		stagedPayload(t, lines(baseRow(reference.Add(-time.Hour), "msg_today",
			"alias/t", "model-t", "served-t")), true), 0o600); err != nil {
		t.Fatal(err)
	}

	// Round B resumes from the persisted positions and writes the state the way a sync
	// round does, through the prune-carrying path the scheduler uses.
	persisted, _, _, err := routing.LoadState(dir, epA)
	if err != nil {
		t.Fatalf("LoadState: %v", err)
	}
	secondOptions := options
	secondOptions.PriorPositions = persisted.LedgerState
	second, err := routing.LoadMagpie(secondOptions)
	if err != nil {
		t.Fatalf("round B: %v", err)
	}
	relocated, ok := second.State.Position(dateKey(dayTwo))
	if !ok || relocated.Volume != "2" {
		t.Fatalf("round B must read the rotated volume (volume 1 is still claimed) and position the day there: %+v ok=%v",
			second.State.Dates, ok)
	}

	out := pairedState()
	out.LedgerState = cloneLedger(second.State)
	if _, err := routing.WriteStateAtomicWithPrune(dir, out, &marker, "", routing.PruneDatesAndLedger); err != nil {
		t.Fatalf("round B write: %v", err)
	}

	file := loadStateFile(t, dir)
	if got := file.LedgerState.Dates[dateKey(dayTwo)]; got != stateLedgerPosition(relocated) {
		t.Errorf("the rotated day kept the pre-rotation position on disk: got %+v, want %+v", got, stateLedgerPosition(relocated))
	}
	reread, _, _, err := routing.LoadState(dir, epA)
	if err != nil {
		t.Fatalf("LoadState after rotation: %v", err)
	}
	if got := reread.LedgerState.Dates[dateKey(dayTwo)]; got.Volume == routing.MagpieVolumeActive {
		t.Errorf("a round after this one would resume in the live file again: %+v", got)
	}
	// Volume 1 is untouched by the rotation, so its position must not move either way.
	if got := file.LedgerState.Dates[dateKey(dayOne)]; got.Volume != "1" {
		t.Errorf("day one was repositioned off the volume it is on: %+v", got)
	}
}

func cloneLedger(in routing.LedgerState) routing.LedgerState {
	out := routing.LedgerState{Dates: map[string]routing.LedgerPosition{}}
	for date, position := range in.Dates {
		out.Dates[date] = position
	}
	return out
}

func stateLedgerPosition(p routing.LedgerPosition) ledgerPosShape {
	return ledgerPosShape{Volume: p.Volume, Offset: p.Offset, Base: p.Base, PrefixHash: p.PrefixHash}
}
