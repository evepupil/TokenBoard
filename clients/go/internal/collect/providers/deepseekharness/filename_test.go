package deepseekharness

import (
	"strconv"
	"testing"
)

// DSH's canonical log filename grammar is
// `^session(?:\.v([1-9][0-9]*))?\.jsonl$` plus an optional `.zstd` suffix.
// `session.v0.*` and any leading zero are not canonical, and the format's
// migration writes `<canonical>.<hex>.tmp` temporaries that must never be
// read as a generation.
func TestParsesCanonicalSessionLogFilenames(t *testing.T) {
	cases := []struct {
		name       string
		generation int
		compressed bool
		canonical  bool
	}{
		{"session.jsonl", 0, false, true},
		{"session.jsonl.zstd", 0, true, true},
		{"session.v1.jsonl", 1, false, true},
		{"session.v4.jsonl", 4, false, true},
		{"session.v4.jsonl.zstd", 4, true, true},
		{"session.v10.jsonl", 10, false, true},
		{"session.v9007199254740992.jsonl", 0, false, false},
		{"session.v01.jsonl", 0, false, false},
		{"session.v0.jsonl", 0, false, false},
		{"session.V4.jsonl", 0, false, false},
		{"SESSION.jsonl", 0, false, false},
		{"session.v4.jsonl.tmp", 0, false, false},
		{"session.v4.jsonl.abc123def456.tmp", 0, false, false},
		{"session.v4.jsonl.zstd.tmp", 0, false, false},
		{"session.migration.0123456789abcdef.jsonl.tmp", 0, false, false},
		{"session.lock", 0, false, false},
		{"session.v4", 0, false, false},
	}
	if strconv.IntSize >= 64 {
		// 2^53-1 is the official safe-integer boundary and fits this build's
		// int; the value cannot be represented on a 32-bit build, which is
		// not a shipped target.
		generation, compressed, canonical := parseSessionLogFilename("session.v9007199254740991.jsonl")
		if !canonical || compressed || int64(generation) != 1<<53-1 {
			t.Errorf("the safe-integer boundary filename parsed as (%d, %v, %v)", generation, compressed, canonical)
		}
	}
	for _, test := range cases {
		generation, compressed, canonical := parseSessionLogFilename(test.name)
		if canonical != test.canonical {
			t.Errorf("parseSessionLogFilename(%q) canonical = %v, want %v", test.name, canonical, test.canonical)
			continue
		}
		if !canonical {
			continue
		}
		if generation != test.generation || compressed != test.compressed {
			t.Errorf(
				"parseSessionLogFilename(%q) = (%d, %v), want (%d, %v)",
				test.name, generation, compressed, test.generation, test.compressed,
			)
		}
	}
}
