package pi

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
)

// G6 closure F-A / item 1. Two shapes of "a whole subtree was not read" that the round still
// succeeds over: a directory with 10,001 entries (max-entries) and a directory whose listing fails
// with EACCES (unreadable = chmod 000). Both must be reported as a Partial line, and neither may
// leak a path. Item 1 also requires that a round which fails to deliver does NOT emit Partial.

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

func TestCollectReportsUnreadableDirectoryAsPartialLine(t *testing.T) {
	if runtime.GOOS == "windows" {
		// `os.Chmod(dir, 0o000)` only clears the read-only attribute there; the listing still
		// succeeds, so no subtree is actually lost and no line can be expected. The mapping this
		// case exists to prove is asserted on every platform by
		// TestPartialCategoryMappingIsPlatformIndependent below.
		t.Skip("chmod 000 does not deny reads on Windows")
	}
	if os.Geteuid() == 0 {
		t.Skip("root can read a 000-mode file")
	}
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

	lines := collectLines(t, func(o *Options) { o.AgentDir = agentDir })
	got := partialLines(lines)
	if len(got) != 1 {
		t.Fatalf("Partial lines = %q, want exactly one for the unreadable directory", got)
	}
	if !strings.HasSuffix(got[0], "pruned: entries)") {
		t.Fatalf("line = %q, want the entries category for an unreadable directory", got[0])
	}
	if strings.Contains(got[0], agentDir) || strings.Contains(got[0], "locked") {
		t.Fatalf("line leaked a path: %q", got[0])
	}
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	buf := make([]byte, 0, 8)
	for n > 0 {
		buf = append([]byte{byte('0' + n%10)}, buf...)
		n /= 10
	}
	return string(buf)
}

// TestPartialCategoryMappingIsPlatformIndependent is the Windows tooth for the `unreadable` class.
// A 000-mode directory can only be produced where POSIX permissions are honoured, so the end-to-end
// case above skips there; the mapping it demonstrates must not skip with it, because an unreadable
// directory reaching the report as anything other than `entries` - or a policy refusal suddenly
// becoming a cut - is exactly the drift the category list exists to catch.
func TestPartialCategoryMappingIsPlatformIndependent(t *testing.T) {
	for reason, want := range map[string]string{
		"unreadable":  "entries",
		"max-entries": "entries",
		"max-depth":   "depth",
		"symlink":     "",
		"max-size":    "",
		"vanished":    "",
	} {
		if got := partialCategoryForReason(reason); got != want {
			t.Fatalf("partialCategoryForReason(%q) = %q, want %q", reason, got, want)
		}
	}
	// Rendered through the shared entry point, using only the mapping: an unreadable directory must
	// produce the compact `entries` line, with no path and no reason string in it.
	line := sessionscan.PartialLine("pi", 2, map[string]bool{partialCategoryForReason("unreadable"): true})
	if line != "Partial pi source: scan gap (2 subtree(s) pruned: entries)" {
		t.Fatalf("line = %q, want the compact entries form", line)
	}
	if empty := sessionscan.PartialLine("pi", 2, map[string]bool{partialCategoryForReason("symlink"): true}); empty != "" {
		t.Fatalf("a policy refusal rendered a line: %q", empty)
	}
}
