package upload

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestRecordDeferralWritesTheSharedFileShape(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	entry, err := RecordDeferral(dir, "all", 60*time.Second, "Upload failed with status 429", now)
	if err != nil {
		t.Fatal(err)
	}
	if entry.ResumeNotBefore != "2026-11-29T10:01:00Z" {
		t.Errorf("resumeNotBefore %q", entry.ResumeNotBefore)
	}
	raw, err := os.ReadFile(filepath.Join(dir, deferralFileName))
	if err != nil {
		t.Fatal(err)
	}
	want := `{
  "version": 1,
  "sources": {
    "all": {
      "resumeNotBefore": "2026-11-29T10:01:00Z",
      "reason": "Upload failed with status 429"
    }
  }
}`
	if string(raw) != want {
		t.Errorf("file %s, want %s", raw, want)
	}
	if runtime.GOOS != "windows" {
		// Windows synthesizes 0666 for any writable file, so the POSIX mode is not a
		// meaningful assertion there.
		info, err := os.Stat(filepath.Join(dir, deferralFileName))
		if err != nil {
			t.Fatal(err)
		}
		if info.Mode().Perm() != 0o600 {
			t.Errorf("mode %o", info.Mode().Perm())
		}
	}
}

func TestRecordDeferralKeepsTheLaterFloorAndOtherSources(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	if _, err := RecordDeferral(dir, "all", 120*time.Second, "first", now); err != nil {
		t.Fatal(err)
	}
	if _, err := RecordDeferral(dir, "codex", 30*time.Second, "codex", now); err != nil {
		t.Fatal(err)
	}
	entry, err := RecordDeferral(dir, "all", 30*time.Second, "second", now)
	if err != nil {
		t.Fatal(err)
	}
	if entry.ResumeNotBefore != "2026-11-29T10:02:00Z" || entry.Reason != "first" {
		t.Errorf("kept %+v, want the 120s floor", entry)
	}
	if got, ok := LoadDeferral(dir, "codex"); !ok || got.ResumeNotBefore != "2026-11-29T10:00:30Z" {
		t.Errorf("codex entry %+v ok=%v", got, ok)
	}
}

func TestClearDeferralPrunesUnparseableEntries(t *testing.T) {
	dir := t.TempDir()
	stamp := "2026-01-02T03:04:05.000Z"
	payload := `{"version":1,"sources":{"alive":{"resumeNotBefore":"` + stamp + `","reason":"ok"},"corrupt":{"resumeNotBefore":"not-a-date","reason":"bad"}}}`
	if err := os.WriteFile(filepath.Join(dir, "upload-deferral.json"), []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := ClearDeferral(dir, "corrupt"); err != nil {
		t.Fatal(err)
	}
	if alive, ok := LoadDeferral(dir, "alive"); !ok || alive.Reason != "ok" {
		t.Fatal("a valid entry must survive clearing a different source")
	}
	if _, ok := LoadDeferral(dir, "corrupt"); ok {
		t.Fatal("a cleared entry must be gone")
	}
	data, err := os.ReadFile(filepath.Join(dir, "upload-deferral.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "not-a-date") {
		t.Fatalf("an unparseable entry must be dropped from the shared file: %s", data)
	}
}

func TestClearDeferralRemovesTheFileOnceTheLastSourceIsGone(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 0, time.UTC)
	if _, err := RecordDeferral(dir, "all", time.Minute, "rate limited", now); err != nil {
		t.Fatal(err)
	}
	if _, err := RecordDeferral(dir, "codex", time.Minute, "rate limited", now); err != nil {
		t.Fatal(err)
	}
	if err := ClearDeferral(dir, "all"); err != nil {
		t.Fatal(err)
	}
	if _, ok := LoadDeferral(dir, "all"); ok {
		t.Error("all still present")
	}
	if _, ok := LoadDeferral(dir, "codex"); !ok {
		t.Error("codex dropped")
	}
	if err := ClearDeferral(dir, "codex"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, deferralFileName)); !os.IsNotExist(err) {
		t.Errorf("file still present: %v", err)
	}
	// Clearing an absent entry is a no-op.
	if err := ClearDeferral(dir, "all"); err != nil {
		t.Fatal(err)
	}
}

func TestLoadDeferralParsesTheCollectorSpellingAndIgnoresGarbage(t *testing.T) {
	dir := t.TempDir()
	if _, ok := LoadDeferral(dir, "all"); ok {
		t.Error("missing file must load as absent")
	}
	payload := `{"version":1,"sources":{"all":{"resumeNotBefore":"not-a-date","reason":"x"},"codex":{"resumeNotBefore":"2026-11-29T10:01:00.000Z"}}}`
	if err := os.WriteFile(filepath.Join(dir, deferralFileName), []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok := LoadDeferral(dir, "all"); ok {
		t.Error("unparseable entry must be ignored")
	}
	entry, ok := LoadDeferral(dir, "codex")
	if !ok {
		t.Fatal("codex entry missing")
	}
	if entry.ResumeNotBefore != "2026-11-29T10:01:00.000Z" || entry.Reason != "" {
		t.Errorf("entry %+v", entry)
	}
}

// The floor must keep sub-second precision: the TS collector writes millisecond ISO
// strings, and a Go write truncated to whole seconds would end the floor up to a second
// before the instant the server named.
func TestRecordDeferralKeepsSubSecondPrecision(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 29, 10, 0, 0, 250*int(time.Millisecond), time.UTC)
	entry, err := RecordDeferral(dir, "codex", 1500*time.Millisecond, "rate limited", now)
	if err != nil {
		t.Fatal(err)
	}
	if entry.ResumeNotBefore != "2026-11-29T10:00:01.75Z" {
		t.Errorf("resumeNotBefore %q, want the fractional instant", entry.ResumeNotBefore)
	}
	loaded, ok := LoadDeferral(dir, "codex")
	if !ok {
		t.Fatal("entry missing after write")
	}
	at, err := time.Parse(time.RFC3339Nano, loaded.ResumeNotBefore)
	if err != nil {
		t.Fatal(err)
	}
	if !at.Equal(now.Add(1500 * time.Millisecond)) {
		t.Errorf("round trip %v, want %v", at, now.Add(1500*time.Millisecond))
	}
}

func TestRecordDeferralDropsUnparseableEntries(t *testing.T) {
	stateDir := t.TempDir()
	seed := `{"version":1,"sources":{"broken":{"resumeNotBefore":"not-a-time","reason":"x"},"valid":{"resumeNotBefore":"2026-01-01T00:00:00Z","reason":"y"}}}`
	if err := os.WriteFile(filepath.Join(stateDir, "upload-deferral.json"), []byte(seed), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := RecordDeferral(stateDir, "codex", time.Minute, "", time.Date(2026, 1, 2, 0, 0, 0, 0, time.UTC)); err != nil {
		t.Fatalf("record: %v", err)
	}
	data, err := os.ReadFile(filepath.Join(stateDir, "upload-deferral.json"))
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Sources map[string]struct {
			ResumeNotBefore string `json:"resumeNotBefore"`
		} `json:"sources"`
	}
	if err := json.Unmarshal(data, &file); err != nil {
		t.Fatal(err)
	}
	if _, exists := file.Sources["broken"]; exists {
		t.Fatalf("unparseable entry survived the rewrite: %s", data)
	}
	if _, exists := file.Sources["valid"]; !exists {
		t.Fatalf("valid sibling entry was dropped: %s", data)
	}
	if _, exists := file.Sources["codex"]; !exists {
		t.Fatalf("new entry missing: %s", data)
	}
}

// A structurally malformed sibling (an entry that is not an object, an instant that is
// not a string) must drop only that entry. The old whole-file unmarshal voided every
// floor in the file, and the next RecordDeferral then rebuilt it without them — the TS
// loader filters entry by entry and keeps the rest.
func TestLoadDeferralDropsOnlyTheMalformedEntries(t *testing.T) {
	dir := t.TempDir()
	payload := `{"version":1,"sources":{"scalar":42,"instant":{"resumeNotBefore":123},"good":{"resumeNotBefore":"2026-11-29T10:01:00Z","reason":"ok"}}}`
	if err := os.WriteFile(filepath.Join(dir, deferralFileName), []byte(payload), 0o600); err != nil {
		t.Fatal(err)
	}
	entry, ok := LoadDeferral(dir, "good")
	if !ok || entry.ResumeNotBefore != "2026-11-29T10:01:00Z" || entry.Reason != "ok" {
		t.Fatalf("good entry lost: %+v ok=%v", entry, ok)
	}
	if _, err := RecordDeferral(dir, "codex", time.Minute, "r", time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)); err != nil {
		t.Fatal(err)
	}
	if _, ok := LoadDeferral(dir, "good"); !ok {
		t.Error("good sibling was not carried through the rewrite")
	}
}
