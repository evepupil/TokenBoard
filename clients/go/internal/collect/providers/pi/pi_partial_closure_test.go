package pi

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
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
	if os.Geteuid() == 0 {
		t.Skip("root bypasses chmod 000")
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
