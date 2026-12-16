package deepseekharness

import (
	"regexp"
	"strconv"
)

// DSH names a session's log in a canonical generation grammar:
// `session.jsonl` for the unversioned (v0) log, `session.v<N>.jsonl` for
// generation N (N >= 1, no leading zeros), each optionally `.zstd`-compressed.
// The format migrates by writing a complete copy under the next generation and
// never rewriting the old one, so a session directory can briefly hold several
// generations; only the highest is a complete view of the session.
//
// Everything else a session directory may contain (migration temporaries named
// `<canonical>.<hex>.tmp`, `session.lock`) is not a log and must not be read.
var canonicalLogFilename = regexp.MustCompile(`^session(?:\.v([1-9][0-9]*))?\.jsonl(\.zstd)?$`)

// parseSessionLogFilename reports a canonical log's generation (0 for the
// unversioned name) and whether it is compressed.
func parseSessionLogFilename(name string) (generation int, compressed bool, ok bool) {
	match := canonicalLogFilename.FindStringSubmatch(name)
	if match == nil {
		return 0, false, false
	}
	if match[1] != "" {
		generation, err := strconv.Atoi(match[1])
		if err != nil || int64(generation) > 1<<53-1 {
			// DSH's parser rejects a generation that is not a safe integer,
			// and one too large to represent cannot be ordered against the
			// others; treating it as a log would let a broken directory name
			// shadow a real one.
			return 0, false, false
		}
		return generation, match[2] == ".zstd", true
	}
	return 0, match[2] == ".zstd", true
}
