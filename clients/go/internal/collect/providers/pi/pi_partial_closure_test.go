package pi

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
)

// G6 closure F-A / items 1-3. The shapes that must reach the report layer:
//   - a directory over the entry ceiling (max-entries) and a directory whose listing is denied
//     (unreadable) are both counted, and neither may leak a path;
//   - the counted set and the item count come from `sessionscan.PartialTally`, not from a copy in
//     this provider (a per-provider copy could be mutated away while both packages stayed green);
//   - the emit sits on the delivered path only: neither a scan that found nothing nor an aggregate
//     the contract refuses may print a partial marker.

func TestCollectReportsEntriesCutAsPartialLine(t *testing.T) {
	agentDir := t.TempDir()
	sessions := filepath.Join(agentDir, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	nestAndWrite(t, sessions, 1, "keep.jsonl")
	wide := filepath.Join(sessions, "wide")
	if err := os.MkdirAll(wide, 0o700); err != nil {
		t.Fatal(err)
	}
	// sessionscan's default directory cap is 10_000 entries; one more trips it and skips the entire
	// directory (not just the last file). 10_001 empty files is cheap to create in a temp dir.
	for i := 0; i < 10001; i++ {
		if err := os.WriteFile(filepath.Join(wide, "f"+itoa(i)), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	lines := collectLines(t, func(o *Options) { o.AgentDir = agentDir })
	got := partialLines(lines)
	if len(got) != 1 {
		t.Fatalf("Partial lines = %q, want exactly one for the wide directory", got)
	}
	if !strings.HasSuffix(got[0], "pruned: entries)") || !strings.HasPrefix(got[0], "Partial pi source: scan gap (") {
		t.Fatalf("line = %q, want the compact entries form", got[0])
	}
	if strings.Contains(got[0], agentDir) || strings.Contains(got[0], "wide") {
		t.Fatalf("line leaked a path: %q", got[0])
	}
}

// TestCollectCountsDeniedFilesAsItems pins the unit of `<n>`. A mode 0400 directory can be listed but
// not searched, so every log under it fails its `lstat`/read: three files, three skipped items. The
// word in the line is `item(s)` rather than `subtree(s)` precisely because of this case - the spec
// calls `<n>` the number of pruned items, directory or single log, and a provider must not render a
// directory-only claim while counting files.
func TestCollectCountsDeniedFilesAsItems(t *testing.T) {
	agentDir := t.TempDir()
	sessions := filepath.Join(agentDir, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	nestAndWrite(t, sessions, 1, "keep.jsonl")
	locked := filepath.Join(sessions, "locked")
	if err := os.MkdirAll(locked, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"a.jsonl", "b.jsonl", "c.jsonl"} {
		if err := os.WriteFile(filepath.Join(locked, name), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Chmod(locked, 0o400); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })
	// Capability probe, so one condition covers every platform that ignores the mode bit (Windows,
	// where chmod only flips the read-only attribute) as well as a root user. If the read still
	// succeeds, nothing was denied and this case would assert nothing.
	//
	// The probe file must be closed before skipping: an open handle makes the deferred
	// `t.TempDir` removal fail on Windows (`unlinkat ... used by another process`), which turns a
	// skip into a red test - observed on win11-dev, not on CI's Linux/macOS legs.
	if _, err := os.ReadDir(locked); err == nil {
		probe, probeErr := os.Open(filepath.Join(locked, "a.jsonl"))
		if probeErr == nil {
			_ = probe.Close()
			t.Skip("filesystem does not deny reads under a 0400 directory for this user")
		}
	}

	lines := collectLines(t, func(o *Options) { o.AgentDir = agentDir })
	got := partialLines(lines)
	if len(got) != 1 {
		t.Fatalf("Partial lines = %q, want exactly one for the three denied logs", got)
	}
	if got[0] != "Partial pi source: scan gap (3 item(s) pruned: entries)" {
		t.Fatalf("line = %q, want the three-item entries form", got[0])
	}
	if strings.Contains(got[0], agentDir) || strings.Contains(got[0], "locked") {
		t.Fatalf("line leaked a path: %q", got[0])
	}
}

// TestCollectReportsUnreadableDirectoryAsPartialLine covers the other half of `unreadable`: the
// directory listing itself is denied (mode 000), which is one skipped item rather than one per file.
// It needs a filesystem that honours the mode bit, so it is capability-probed - a Windows host and a
// root user both skip it, and `TestPartialTallyCarriesTheRule` is what guarantees the category there.
func TestCollectReportsUnreadableDirectoryAsPartialLine(t *testing.T) {
	agentDir := t.TempDir()
	sessions := filepath.Join(agentDir, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	nestAndWrite(t, sessions, 1, "keep.jsonl")
	locked := filepath.Join(sessions, "locked")
	if err := os.MkdirAll(locked, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(locked, "hidden.jsonl"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(locked, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })
	// One probe instead of a GOOS+euid pair: it skips wherever the denial does not actually happen.
	if _, err := os.ReadDir(locked); err == nil {
		t.Skip("filesystem does not deny directory reads for this user")
	}

	lines := collectLines(t, func(o *Options) { o.AgentDir = agentDir })
	got := partialLines(lines)
	if len(got) != 1 {
		t.Fatalf("Partial lines = %q, want exactly one for the unreadable directory", got)
	}
	if got[0] != "Partial pi source: scan gap (1 item(s) pruned: entries)" {
		t.Fatalf("line = %q, want one item in the entries category", got[0])
	}
	if strings.Contains(got[0], agentDir) || strings.Contains(got[0], "locked") {
		t.Fatalf("line leaked a path: %q", got[0])
	}
}

// TestPartialTallyCarriesTheRule is the platform-independent tooth for the counted set. The chmod
// cases above can only run where a mode bit denies a read, so the rule itself is asserted here, and
// it runs on every platform: an unreadable directory or log lands in `entries`, `max-depth` lands in
// `depth`, and a policy/size/rotation skip contributes neither an item nor a category.
func TestPartialTallyCarriesTheRule(t *testing.T) {
	for reason, want := range map[string]string{
		"unreadable":  "entries",
		"max-entries": "entries",
		"max-depth":   "depth",
		"symlink":     "",
		"max-size":    "",
		"vanished":    "",
	} {
		if got := sessionscan.PartialCategoryForReason(reason); got != want {
			t.Fatalf("PartialCategoryForReason(%q) = %q, want %q", reason, got, want)
		}
	}

	tally := sessionscan.NewPartialTally()
	tally.Skip("unreadable")
	tally.Skip("unreadable")
	tally.Skip("symlink")
	tally.Skip("max-size")
	tally.Skip("vanished")
	if tally.Items() != 2 {
		t.Fatalf("Items = %d, want 2: only counted reasons may advance the number", tally.Items())
	}
	if line := tally.Line("pi"); line != "Partial pi source: scan gap (2 item(s) pruned: entries)" {
		t.Fatalf("line = %q, want the compact entries form", line)
	}

	policyOnly := sessionscan.NewPartialTally()
	policyOnly.Skip("symlink")
	policyOnly.Skip("max-size")
	if line := policyOnly.Line("pi"); line != "" {
		t.Fatalf("a policy refusal rendered a line: %q", line)
	}
}

// TestFailedSnapshotRoundPrintsNoPartialLine is the case the earlier placement missed. The emit used
// to sit before `aggregate.Snapshots()`, so a round whose row the contract refuses printed a partial
// marker and then failed; the existing failure cases all failed the *scan* (an empty tree), so none
// of them noticed the move. Here the scan succeeds and cuts a subtree, and only the aggregate fails.
func TestFailedSnapshotRoundPrintsNoPartialLine(t *testing.T) {
	agentDir := piAgentDir(t, map[string][]string{
		// One readable session whose input count is past the contract ceiling: `ReadTokenCount`
		// clamps it to MaxSnapshotTokens+1 and `Snapshot.Validate` then refuses the row.
		"keep.jsonl": {assistantEntry(map[string]any{
			"usage": usage(map[string]any{"input": 1e15}),
		}, nil)},
	})
	sessions := filepath.Join(agentDir, "sessions")
	nestAndWrite(t, sessions, 10, "deep.jsonl")

	var lines []string
	_, err := runCollectWithStderr(t, agentDir, &lines)
	if err == nil {
		t.Fatal("the oversized row has to fail the aggregate, or this case proves nothing")
	}
	if strings.Contains(err.Error(), "No Pi sessions found") {
		t.Fatalf("the fixture failed the empty-tree path instead of the aggregate: %v", err)
	}
	sawCut := false
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") {
			t.Fatalf("a round that delivers nothing must not claim partial success: %q", lines)
		}
		if strings.Contains(line, "(max-depth)") {
			sawCut = true
		}
	}
	if !sawCut {
		t.Fatalf("the fixture produced no counted cut, so the placement is not being tested: %q", lines)
	}
}

func itoa(value int) string {
	if value == 0 {
		return "0"
	}
	digits := ""
	for value > 0 {
		digits = string(rune('0'+value%10)) + digits
		value /= 10
	}
	return digits
}
