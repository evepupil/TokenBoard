package deepseekharness

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Only skips that can hide usage of the selected generation are fatal: a
// migrated session keeps older copies around, and those are never read, so an
// unreadable one must not lower the source's totals.
func TestClassifiesScanSkipsAgainstTheSelectedGeneration(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "sessions", "project", "session-a")
	otherDir := filepath.Join(root, "sessions", "project", "session-b")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"session.v4.jsonl", "session.v3.jsonl", "session.jsonl"} {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	groups := map[string]*generationGroup{
		dir: {generation: 4},
	}
	cases := []struct {
		name string
		skip scanSkip
		want bool
	}{
		{"selected generation unreadable", scanSkip{path: filepath.Join(dir, "session.v4.jsonl"), reason: "unreadable"}, true},
		{"lower generation unreadable", scanSkip{path: filepath.Join(dir, "session.v3.jsonl"), reason: "unreadable"}, false},
		{"unversioned lower generation unreadable", scanSkip{path: filepath.Join(dir, "session.jsonl"), reason: "unreadable"}, false},
		{"directory we could not list", scanSkip{path: dir, reason: "unreadable"}, true},
		{"canonical file in an unseen directory", scanSkip{path: filepath.Join(otherDir, "session.v4.jsonl"), reason: "unreadable"}, true},
		{"canonical path that cannot be statted", scanSkip{path: filepath.Join(dir, "session.v2.jsonl"), reason: "unreadable"}, true},
		{"depth cap", scanSkip{path: dir, reason: "max-depth"}, true},
		{"entry cap", scanSkip{path: dir, reason: "max-entries"}, true},
		{"size cap", scanSkip{path: filepath.Join(dir, "session.v4.jsonl"), reason: "max-size"}, true},
		{"symlink", scanSkip{path: filepath.Join(dir, "session.v4.jsonl"), reason: "symlink"}, false},
		{"vanished", scanSkip{path: filepath.Join(dir, "session.v4.jsonl"), reason: "vanished"}, false},
	}
	for _, c := range cases {
		if got := scanSkipTruncates(c.skip, groups); got != c.want {
			t.Errorf("%s: scanSkipTruncates = %v, want %v", c.name, got, c.want)
		}
	}
}

// A subtree the depth cap never visited can hold whole sessions. Reporting
// the rest would silently lower the source's totals, so the source fails.
func TestFailsWhenTheScanDepthCapHidesSessions(t *testing.T) {
	home := dshHome(t, map[string]dshFile{
		"project/session-a/session.jsonl": {lines: []string{
			sessionHeaderLine(t, 0, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 7, 1, 0, 0),
		}},
		"deep/a/b/c/d/e/f/g/h/session.jsonl": {lines: []string{
			sessionHeaderLine(t, 0, nil),
			usageMessageLine(t, 1, eventMs, 1, 0, "deepseek-v4-pro", 9, 1, 0, 0),
		}},
	})

	_, err := runCollect(t, home, nil)
	if err == nil || !strings.Contains(err.Error(), "truncated (max-depth)") {
		t.Errorf("err = %v, want the depth-cap truncation reported", err)
	}
}

func TestClassifiesHeaderlessVersionedLogs(t *testing.T) {
	cases := []struct {
		name     string
		facts    logReadFacts
		statSize int64
		want     headerlessLogState
	}{
		{"zero-byte compressed pending empty", logReadFacts{compressed: true, compressedBytes: 0}, 0, headerlessLogEmpty},
		{"zero-byte plain pending empty", logReadFacts{}, 0, headerlessLogEmpty},
		{"partial first frame", logReadFacts{compressed: true, compressedBytes: 100}, 100, headerlessLogUnreadable},
		{"compressed grew while read", logReadFacts{compressed: true, compressedBytes: 100}, 150, headerlessLogGrewWhileRead},
		{"plain grew while read", logReadFacts{}, 5, headerlessLogGrewWhileRead},
		{"plain oversized line only", logReadFacts{sawSkippedLine: true}, 64<<20 + 1, headerlessLogUnreadable},
		{"plain whitespace only", logReadFacts{sawAnyLine: true}, 5, headerlessLogUnreadable},
	}
	for _, c := range cases {
		if got := classifyHeaderlessLog(c.facts, c.statSize); got != c.want {
			t.Errorf("%s: classifyHeaderlessLog = %v, want %v", c.name, got, c.want)
		}
	}
}
