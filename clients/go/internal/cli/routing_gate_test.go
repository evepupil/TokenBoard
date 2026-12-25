package cli

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
)

// The final-review fix wave pins two cost gates on the stage-1 mount.
//
// C1 (spec L63 "每日一次"): recordRoutingDiagnostics may run a full detection at
// most once per endpoint per run date. The exception is a day whose rounds were
// all "both ledgers absent" - those rounds are cheap directory probes now that
// C2 short-circuits the transcript rescan, so they re-run and a gateway installed
// mid-day is found on the next sync. Every uncertain read (missing file, damaged
// JSON, unknown version, foreign bucket) is fail-open: re-detect.
//
// C2: detectRouting may not pay for the claude corpus when neither ledger has a
// presence beyond absent. The scanned counter dropping to 0 on such machines is
// the accepted, intended shape change.

// gateOptions is the sync-shaped Options both the mount and the direct
// detectRouting tests run under. The endpoint matches routingLedgerEnv's
// TOKENBOARD_ENDPOINT so the bucket key is the one the tests seed.
const gateEndpoint = "https://tokenboard.example"

func gateOptions(timezone string) Options {
	return Options{
		Timezone: timezone,
		Since:    "2026-05-22",
		Until:    "2026-05-22",
		Endpoint: gateEndpoint,
	}
}

// gateBareHome is a machine with no gateway at all: the magpie root this
// platform probes first exists but holds no ledger, and HOME has no .cc-switch.
// A detection round there must end in the cheap both-absent shape (C2), which is
// exactly the shape the C1 day gate lets through for a re-run.
func gateBareHome(t *testing.T) (home, claudeHome, ledgerRoot, stateDir string, env func(string) string) {
	t.Helper()
	home = t.TempDir()
	claudeHome = filepath.Join(home, "claude-config")
	stateDir = filepath.Join(home, "state")
	// The claude adapter demands a real config root: an existing projects/
	// directory with nothing in it is the empty-corpus shape ResolveRoots takes.
	for _, dir := range []string{filepath.Join(claudeHome, "projects"), stateDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	env = routingLedgerEnv(home, claudeHome, stateDir)
	ledgerRoot, _ = magpieLedgerRoot(t, home, env)
	return home, claudeHome, ledgerRoot, stateDir, env
}

// gateWriteBucket files one round's report the way the mount itself would, so
// the gate reads a bucket it was built to read (same partition key, same run
// date folding), not a hand-written file shape the writer could never produce.
func gateWriteBucket(t *testing.T, stateDir string, d *routing.Diagnostics, now time.Time) {
	t.Helper()
	if err := routing.WriteDiagnostics(stateDir, gateEndpoint, *d, false, now); err != nil {
		t.Fatalf("seed diagnostics bucket: %v", err)
	}
}

func gateEvidence(t *testing.T, magpie, ccSwitch routing.Presence) *routing.Diagnostics {
	t.Helper()
	d := routing.NewDiagnostics()
	d.SetPresence(routing.LedgerMagpie, magpie)
	d.SetPresence(routing.LedgerCCSwitch, ccSwitch)
	// A count the bare-home detection can never reproduce, so "the file is
	// still this" proves no round overwrote it - not just that a round chose
	// not to rewrite an equal bucket.
	d.AddCount(routing.CounterScanned, 7)
	return d
}

// gateReadBuckets parses routing-diagnostics.json into endpoint -> date ->
// presence, failing if the file is unreadable: the tests ask "what does the
// bucket for (endpoint, day) say now".
func gateReadBuckets(t *testing.T, stateDir string) map[string]map[string]struct {
	Presence map[string]string `json:"presence"`
	Counts   map[string]int    `json:"counts"`
} {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(stateDir, "routing-diagnostics.json"))
	if err != nil {
		t.Fatalf("read diagnostics file: %v", err)
	}
	var file struct {
		Version   int `json:"version"`
		Endpoints map[string]map[string]struct {
			Presence map[string]string `json:"presence"`
			Counts   map[string]int    `json:"counts"`
		} `json:"endpoints"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatalf("parse diagnostics file: %v\n%s", err, raw)
	}
	return file.Endpoints
}

func gateBucketPresence(t *testing.T, stateDir string, now time.Time) map[string]string {
	t.Helper()
	date := now.UTC().Format("2006-01-02")
	endpoint, ok := gateReadBuckets(t, stateDir)[gateEndpoint]
	if !ok {
		t.Fatalf("no bucket for endpoint %q (all: %+v)", gateEndpoint, gateReadBuckets(t, stateDir))
	}
	bucket, ok := endpoint[date]
	if !ok {
		t.Fatalf("no bucket for run date %s (days: %+v)", date, endpoint)
	}
	return bucket.Presence
}

// TestStage1MountSkipsWhenTheDayHasEvidence is C1's tooth: with an `ok`
// bucket for today the mount must not start a detection at all. The bare-home
// fixture guarantees any round that DID run would overwrite the seeded bucket
// with an absent shape, so "the file is byte-identical" is a falsifiable claim,
// not the unchanged-drop short circuit masquerading as a pass.
func TestStage1MountSkipsWhenTheDayHasEvidence(t *testing.T) {
	_, _, _, stateDir, env := gateBareHome(t)
	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	gateWriteBucket(t, stateDir, gateEvidence(t, routing.PresenceOK, routing.PresenceAbsent), now)
	before, err := os.ReadFile(filepath.Join(stateDir, "routing-diagnostics.json"))
	if err != nil {
		t.Fatal(err)
	}

	var stderr strings.Builder
	recordRoutingDiagnostics(context.Background(), gateOptions("UTC"), env, stateDir, now, &stderr)

	after, err := os.ReadFile(filepath.Join(stateDir, "routing-diagnostics.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(before) {
		t.Errorf("the day already had ok evidence but the mount re-ran detection:\nbefore: %s\nafter:  %s", before, after)
	}
	if stderr.Len() != 0 {
		t.Errorf("a gated skip must be silent, got stderr: %q", stderr.String())
	}
}

// TestStage1MountSkipsOnUnreadableEvidence pins the other half of the rule:
// `unreadable` is evidence too - the gateway is there, its shape is already
// recorded, re-scanning per sync would not refine it within the day.
func TestStage1MountSkipsOnUnreadableEvidence(t *testing.T) {
	_, _, _, stateDir, env := gateBareHome(t)
	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	gateWriteBucket(t, stateDir, gateEvidence(t, routing.PresenceUnreadable, routing.PresenceAbsent), now)
	before, err := os.ReadFile(filepath.Join(stateDir, "routing-diagnostics.json"))
	if err != nil {
		t.Fatal(err)
	}

	recordRoutingDiagnostics(context.Background(), gateOptions("UTC"), env, stateDir, now, &strings.Builder{})

	after, err := os.ReadFile(filepath.Join(stateDir, "routing-diagnostics.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(before) {
		t.Errorf("unreadable evidence should also gate the day, but the bucket was rewritten:\nbefore: %s\nafter:  %s", before, after)
	}
}

// TestStage1MountRerunsAfterAbsentRounds is C1's exception: every earlier round
// today saw both ledgers absent, so the cheap probe runs again and a gateway
// installed mid-day lands in the file on the very next sync. A gate that
// skipped on "any bucket today" would leave this file showing `absent`.
func TestStage1MountRerunsAfterAbsentRounds(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, "claude-config")
	if err := os.MkdirAll(filepath.Join(claudeHome, "projects"), 0o700); err != nil {
		t.Fatal(err)
	}
	stateDir := filepath.Join(home, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	// The earlier rounds' shape: both absent. Written through the real writer
	// so it sits on the writer's bucket date.
	gateWriteBucket(t, stateDir, gateEvidence(t, routing.PresenceAbsent, routing.PresenceAbsent), now)

	// Now a magpie ledger appears under the XDG root the round probes.
	env := routingLedgerEnv(home, claudeHome, stateDir)
	routingMagpieLedger(t, home, env, now, "msg_gate_midday", routingPricedByConfigOnly)

	var stderr strings.Builder
	recordRoutingDiagnostics(context.Background(), gateOptions("UTC"), env, stateDir, now, &stderr)

	presence := gateBucketPresence(t, stateDir, now)
	if presence[routing.LedgerMagpie] != string(routing.PresenceOK) {
		t.Errorf("a gateway installed mid-day must be found the same day, presence = %v (stderr %q)", presence, stderr.String())
	}
}

// TestStage1MountGateUsesTheWritersRunDate pins the date caliber on the one
// instant where the two candidate foldings disagree: 16:30Z is already the
// next calendar day in Asia/Shanghai. The bucket was filed by WriteDiagnostics
// (UTC folding) and the gate must look it up under the same key; a gate that
// folded options.Timezone would miss the bucket and re-run.
func TestStage1MountGateUsesTheWritersRunDate(t *testing.T) {
	_, _, _, stateDir, env := gateBareHome(t)
	now := time.Date(2026, 12, 24, 16, 30, 0, 0, time.UTC)
	if now.In(mustGateLocation(t, "Asia/Shanghai")).Format("2006-01-02") == now.UTC().Format("2006-01-02") {
		t.Fatal("fixture broken: the two date foldings do not differ at this instant")
	}
	gateWriteBucket(t, stateDir, gateEvidence(t, routing.PresenceOK, routing.PresenceAbsent), now)
	before, err := os.ReadFile(filepath.Join(stateDir, "routing-diagnostics.json"))
	if err != nil {
		t.Fatal(err)
	}

	recordRoutingDiagnostics(context.Background(), gateOptions("Asia/Shanghai"), env, stateDir, now, &strings.Builder{})

	after, err := os.ReadFile(filepath.Join(stateDir, "routing-diagnostics.json"))
	if err != nil {
		t.Fatal(err)
	}
	if string(after) != string(before) {
		t.Errorf("the gate must fold the run date exactly like WriteDiagnostics (UTC); it re-ran and rewrote the bucket:\nbefore: %s\nafter:  %s", before, after)
	}
}

func mustGateLocation(t *testing.T, zone string) *time.Location {
	t.Helper()
	location, err := time.LoadLocation(zone)
	if err != nil {
		t.Fatalf("load location %q: %v", zone, err)
	}
	return location
}

// TestStage1MountCrossDayEvidenceDoesNotSkip is the other side of the same
// calendar: yesterday's evidence says nothing about today.
func TestStage1MountCrossDayEvidenceDoesNotSkip(t *testing.T) {
	_, _, _, stateDir, env := gateBareHome(t)
	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	gateWriteBucket(t, stateDir, gateEvidence(t, routing.PresenceOK, routing.PresenceAbsent), now.AddDate(0, 0, -1))

	recordRoutingDiagnostics(context.Background(), gateOptions("UTC"), env, stateDir, now, &strings.Builder{})

	presence := gateBucketPresence(t, stateDir, now)
	if presence[routing.LedgerMagpie] != string(routing.PresenceAbsent) {
		t.Fatalf("today must get its own round even when yesterday saw ok, presence = %v", presence)
	}
	if presence[routing.LedgerCCSwitch] != string(routing.PresenceAbsent) {
		t.Fatalf("the fresh round must record both families, presence = %v", presence)
	}
}

// TestStage1MountGateFailsOpen pins the four "uncertain means measure" shapes:
// no file, damaged file, a version this reader does not know, and evidence
// filed under a different endpoint. None of them may silence the mount.
func TestStage1MountGateFailsOpen(t *testing.T) {
	for _, testCase := range []struct {
		name  string
		setup func(t *testing.T, stateDir string, now time.Time)
	}{
		{"no file", func(*testing.T, string, time.Time) {}},
		{"damaged file", func(t *testing.T, stateDir string, _ time.Time) {
			if err := os.WriteFile(filepath.Join(stateDir, "routing-diagnostics.json"), []byte("{ not json"), 0o600); err != nil {
				t.Fatal(err)
			}
		}},
		{"unknown version", func(t *testing.T, stateDir string, _ time.Time) {
			payload := []byte(`{"version":2,"lastWriteAt":"2026-05-22T12:00:00Z","endpoints":{}}` + "\n")
			if err := os.WriteFile(filepath.Join(stateDir, "routing-diagnostics.json"), payload, 0o600); err != nil {
				t.Fatal(err)
			}
		}},
		{"foreign endpoint", func(t *testing.T, stateDir string, now time.Time) {
			if err := routing.WriteDiagnostics(stateDir, "https://other.example", *gateEvidence(t, routing.PresenceOK, routing.PresenceOK), false, now); err != nil {
				t.Fatal(err)
			}
		}},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			_, _, _, stateDir, env := gateBareHome(t)
			now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
			testCase.setup(t, stateDir, now)

			recordRoutingDiagnostics(context.Background(), gateOptions("UTC"), env, stateDir, now, &strings.Builder{})

			presence := gateBucketPresence(t, stateDir, now)
			if presence[routing.LedgerMagpie] != string(routing.PresenceAbsent) {
				t.Fatalf("an uncertain file must not silence the mount, presence = %v", presence)
			}
		})
	}
}

// TestRoutingStatusIsNeverGated pins C1's boundary from the other side: the
// on-demand surface runs the full detection every invocation and still writes
// nothing. The discriminating step is appending a ledger row between the two
// runs: a genuine re-detection sees one more usable id, so a same-day cache or
// replay of the first block would report the old number and turn red. The third
// run over the unchanged fixture restores the determinism claim (byte-equal to
// the second), and the read-only assertions stay as they were.
func TestRoutingStatusIsNeverGated(t *testing.T) {
	home := t.TempDir()
	claudeHome := filepath.Join(home, "claude-config")
	if err := os.MkdirAll(filepath.Join(claudeHome, "projects"), 0o700); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 5, 22, 12, 0, 0, 0, time.UTC)
	stateDir := filepath.Join(t.TempDir(), "untouched-state")
	env := routingLedgerEnvMap(home, claudeHome, stateDir)
	ledgerDir, ledgerRootName := routingMagpieLedger(t, home, func(key string) string { return env[key] },
		now, "msg_status_never_gated", routingPricedByConfigOnly)

	firstCode, firstOut, firstErr := run(t, env, "routing-status")
	if firstCode != ExitOK || strings.Contains(firstErr, "routing status failed") {
		t.Fatalf("first routing-status exit=%d err=%q", firstCode, firstErr)
	}
	if !strings.Contains(firstOut, "magpie=ok") || !strings.Contains(firstOut, "ids=1") {
		t.Fatalf("first routing-status did not report the present ledger with its one id: %q", firstOut)
	}
	// The roots label comes from the same candidate table the fixture wrote
	// through, so a platform whose first root is not the XDG one still pins it.
	if !strings.Contains(firstOut, "roots=magpie:"+ledgerRootName) {
		t.Fatalf("first routing-status did not name the probed magpie root %q: %q", ledgerRootName, firstOut)
	}

	// Grow the ledger between invocations: only a fresh detection can see it.
	row := `{"t":"2026-05-22T11:30:00Z","agent":"claude","provider":"uplink",` +
		`"model":"` + routingPricedByConfigOnly + `","served":"",` +
		`"response_id":"msg_status_second","req":"` + routingUnpricedAlias + `",` +
		`"in":1000,"out":200,"cache_read":4000,"cache_write":500,"status":200}` + "\n"
	handle, err := os.OpenFile(filepath.Join(ledgerDir, "usage.jsonl"), os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := handle.WriteString(row); err != nil {
		handle.Close()
		t.Fatal(err)
	}
	if err := handle.Close(); err != nil {
		t.Fatal(err)
	}

	secondCode, secondOut, secondErr := run(t, env, "routing-status")
	if secondCode != ExitOK || strings.Contains(secondErr, "routing status failed") {
		t.Fatalf("second routing-status exit=%d err=%q", secondCode, secondErr)
	}
	if !strings.Contains(secondOut, "ids=2") {
		t.Errorf("the second invocation must detect again and see the appended row, got: %q (first: %q)", secondOut, firstOut)
	}

	// Determinism, on the unchanged fixture this time: two runs over the same
	// ledgers print the same block.
	thirdCode, thirdOut, thirdErr := run(t, env, "routing-status")
	if thirdCode != ExitOK || strings.Contains(thirdErr, "routing status failed") {
		t.Fatalf("third routing-status exit=%d err=%q", thirdCode, thirdErr)
	}
	if thirdOut != secondOut {
		t.Errorf("runs over an unchanged fixture must agree:\nsecond: %q\nthird:  %q", secondOut, thirdOut)
	}

	if _, err := os.Stat(stateDir); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("routing-status created %s (stat error %v); it must stay read-only", stateDir, err)
	}
}
