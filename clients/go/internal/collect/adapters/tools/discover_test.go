package tools

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
)

// These tests hold the one promise the discovery walk makes about its ceilings: a walk that passed
// over part of a tool's tree says so, on the cross-language partial line, and says nothing when it
// did not. They do NOT assert that the ceilings are a good size - the values are pinned separately
// by TestWalkCeilingsKeepTheirShippedValues, because the numbers are deliberately untouched here.
//
// The line format has exactly one owner (`sessionscan.RenderPartialLine`, pinned by the golden in
// internal/fixtures), so these tests check the producer: which cut lands in which category, how many
// items a cut is, and that nothing but the slug and the category words leaves this package.

// deepTree nests maxWalkDepth+1 single-child directories under root and returns the deepest one plus
// a matching file inside it. The last directory is the one the depth ceiling refuses to read, so the
// file is present on disk and absent from the walk - the shape the signal exists to expose.
func deepTree(t *testing.T, root, fileName string) (string, string) {
	t.Helper()
	deepest := root
	for level := 0; level <= maxWalkDepth; level++ {
		deepest = filepath.Join(deepest, "level")
		if err := os.MkdirAll(deepest, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	hidden := filepath.Join(deepest, fileName)
	if err := os.WriteFile(hidden, []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return deepest, hidden
}

// assertNoPath is the privacy half of the contract: `status.mjs` prints what the client wrote to
// stderr and operators paste that into issues, so a gap line may carry a slug, a count and category
// words, and nothing that names a location.
func assertNoPath(t *testing.T, line, root string) {
	t.Helper()
	for _, forbidden := range []string{root, "/", "\\", "level"} {
		if strings.Contains(line, forbidden) {
			t.Fatalf("gap line %q leaks a path component %q", line, forbidden)
		}
	}
}

// TestCollectFilesDepthCutRendersADepthLine is case (a): the recursion ceiling trips, the file below
// it is not collected, and the tally says one pruned item in the `depth` category. It runs against
// the real ceiling, not an injected one, so it also proves the shipped constant still bites.
func TestCollectFilesDepthCutRendersADepthLine(t *testing.T) {
	root := t.TempDir()
	deepTree(t, root, "deep.json")
	gaps := sessionscan.NewPartialTally()

	files := CollectFiles(root, func(name string) bool { return strings.HasSuffix(name, ".json") }, gaps)
	if len(files) != 0 {
		t.Fatalf("CollectFiles = %q, want nothing: the only file sits under the pruned directory", files)
	}

	if got, want := gaps.Line("amp"), "Partial amp source: scan gap (1 item(s) pruned: depth)"; got != want {
		t.Fatalf("depth gap line = %q, want %q", got, want)
	}
}

// TestCollectFilesEntriesCutRendersAnEntriesLine is case (b). The listing is truncated rather than
// refused, so the walk keeps the first `entries` names in sort order and passes over the rest. The
// ceiling is injected because creating 100_001 real entries in a test is not a cheap way to prove
// the same branch.
func TestCollectFilesEntriesCutRendersAnEntriesLine(t *testing.T) {
	root := t.TempDir()
	// Date-named files make the ordering consequence visible: the truncated tail is the newest ones.
	for _, name := range []string{"2026-01.json", "2026-02.json", "2026-03.json", "2026-04.json", "2026-05.json"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	gaps := sessionscan.NewPartialTally()

	files := collectFiles(root, func(name string) bool { return strings.HasSuffix(name, ".json") }, gaps,
		walkLimits{depth: maxWalkDepth, entries: 3})
	if len(files) != 3 {
		t.Fatalf("CollectFiles = %q, want the 3 entries inside the ceiling", files)
	}
	if got, want := gaps.Line("droid"), "Partial droid source: scan gap (1 item(s) pruned: entries)"; got != want {
		t.Fatalf("entries gap line = %q, want %q", got, want)
	}
}

// TestCollectFilesUnreadableDirectoryRendersAnEntriesLine is case (c): a listing the OS denies is a
// gap too, and it belongs to `entries` exactly as sessionscan maps `unreadable` there. Capability-
// probed rather than gated on GOOS+euid, so it skips wherever the denial does not actually happen.
func TestCollectFilesUnreadableDirectoryRendersAnEntriesLine(t *testing.T) {
	root := t.TempDir()
	locked := filepath.Join(root, "locked")
	if err := os.MkdirAll(locked, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(locked, "hidden.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(locked, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })
	if _, err := os.ReadDir(locked); err == nil {
		t.Skip("filesystem does not deny directory reads for this user")
	}
	gaps := sessionscan.NewPartialTally()

	files := CollectFiles(root, func(name string) bool { return strings.HasSuffix(name, ".json") }, gaps)
	if len(files) != 0 {
		t.Fatalf("CollectFiles = %q, want nothing: the only file sits behind the denied listing", files)
	}
	if got, want := gaps.Line("qwen"), "Partial qwen source: scan gap (1 item(s) pruned: entries)"; got != want {
		t.Fatalf("unreadable gap line = %q, want %q", got, want)
	}
}

// TestCollectFilesWithinTheCeilingsRendersNoLine is case (d): an ordinary tool tree - shallow, small,
// readable - must produce silence. A line printed on a healthy round would train operators to ignore
// it, which is worse than no line at all.
func TestCollectFilesWithinTheCeilingsRendersNoLine(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "projects", "one")
	if err := os.MkdirAll(nested, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{filepath.Join(root, "a.json"), filepath.Join(nested, "b.json")} {
		if err := os.WriteFile(path, []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	gaps := sessionscan.NewPartialTally()

	files := CollectFiles(root, func(name string) bool { return strings.HasSuffix(name, ".json") }, gaps)
	if len(files) != 2 {
		t.Fatalf("CollectFiles = %q, want both files", files)
	}
	if gaps.Items() != 0 {
		t.Fatalf("Items = %d, want 0: a walk that pruned nothing may not count an item", gaps.Items())
	}
	for _, slug := range []string{"amp", "droid", "gemini-cli", "openclaw"} {
		if line := gaps.Line(slug); line != "" {
			t.Fatalf("clean round rendered %q for %s, want no line", line, slug)
		}
	}
}

// TestCollectFilesGapLinesCarryNoPath is case (e), run over all three cut shapes at once.
func TestCollectFilesGapLinesCarryNoPath(t *testing.T) {
	deepRoot := t.TempDir()
	deepGaps := sessionscan.NewPartialTally()
	deepTree(t, deepRoot, "deep.json")
	CollectFiles(deepRoot, func(string) bool { return true }, deepGaps)

	entriesRoot := t.TempDir()
	entriesGaps := sessionscan.NewPartialTally()
	for _, name := range []string{"one.json", "two.json", "three.json"} {
		if err := os.WriteFile(filepath.Join(entriesRoot, name), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	collectFiles(entriesRoot, func(string) bool { return true }, entriesGaps,
		walkLimits{depth: maxWalkDepth, entries: 1})

	deniedRoot := t.TempDir()
	denied := filepath.Join(deniedRoot, "locked")
	if err := os.MkdirAll(denied, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(denied, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(denied, 0o700) })
	deniedGaps := sessionscan.NewPartialTally()
	if _, err := os.ReadDir(denied); err == nil {
		t.Skip("filesystem does not deny directory reads for this user")
	}
	CollectFiles(deniedRoot, func(string) bool { return true }, deniedGaps)

	for name, testCase := range map[string]struct {
		gaps *sessionscan.PartialTally
		root string
	}{
		"depth":      {deepGaps, deepRoot},
		"entries":    {entriesGaps, entriesRoot},
		"unreadable": {deniedGaps, deniedRoot},
	} {
		line := testCase.gaps.Line("amp")
		if line == "" {
			t.Fatalf("%s cut rendered no line, so the walk stayed silent about it", name)
		}
		assertNoPath(t, line, testCase.root)
	}
}

// TestCollectFilesWithoutATallyStillCollects pins that a nil tally is a silent walk rather than a
// panic: the direct adapter calls from other packages' tests do not care about gaps.
func TestCollectFilesWithoutATallyStillCollects(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "a.json"), []byte("{}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if files := CollectFiles(root, func(name string) bool { return strings.HasSuffix(name, ".json") }, nil); len(files) != 1 {
		t.Fatalf("CollectFiles = %q, want the one file with a nil tally", files)
	}
	_, hidden := deepTree(t, filepath.Join(t.TempDir(), "chain"), "deep.json")
	if files := CollectFiles(filepath.Dir(hidden), func(string) bool { return true }, nil); len(files) == 0 {
		t.Fatal("a nil tally changed what the walk collects")
	}
}

// TestWalkCeilingsKeepTheirShippedValues is a guard, not a new behaviour: this round reports the
// ceilings and deliberately does not resize them, because whether a real install ever hits them is
// exactly what the new line is there to find out. The same two constants also sit in the frozen v0.5.0
// rollback tree (its discover.go:19-20), so resizing them changes what the shipped client and the
// rollback point count as pruned at the same boundary. What retired in v0.7.0 was the shadow dual-run
// that used to *detect* such a divergence, not the constraint itself — a resize must therefore be a
// decision recorded somewhere else, with this test changed on purpose.
func TestWalkCeilingsKeepTheirShippedValues(t *testing.T) {
	if maxWalkDepth != 16 {
		t.Fatalf("maxWalkDepth = %d, want 16: changing a ceiling is out of scope for the signal", maxWalkDepth)
	}
	if maxWalkEntries != 100_000 {
		t.Fatalf("maxWalkEntries = %d, want 100000: changing a ceiling is out of scope for the signal", maxWalkEntries)
	}
}

// TestOpenclawWalkSharesTheSameGapSignal covers the second implementation in this package. It walks
// its own tree (the Rust walk propagates read errors, so it cannot share CollectFiles), and the hole
// it leaves is the same shape, so both ceilings have to land on the same line.
func TestOpenclawWalkSharesTheSameGapSignal(t *testing.T) {
	root := t.TempDir()
	deepest, _ := deepTree(t, root, "session.jsonl")
	gaps := sessionscan.NewPartialTally()

	files, err := openclawCollectSessionFiles(root, gaps, defaultWalkLimits)
	if err != nil {
		t.Fatal(err)
	}
	if len(files) != 0 {
		t.Fatalf("openclawCollectSessionFiles = %q, want nothing below the pruned directory", files)
	}
	if got, want := gaps.Line("openclaw"), "Partial openclaw source: scan gap (1 item(s) pruned: depth)"; got != want {
		t.Fatalf("openclaw depth line = %q, want %q", got, want)
	}
	assertNoPath(t, gaps.Line("openclaw"), deepest)

	entriesRoot := t.TempDir()
	for _, name := range []string{"a.jsonl", "b.jsonl", "c.jsonl", "d.jsonl"} {
		if err := os.WriteFile(filepath.Join(entriesRoot, name), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	entriesGaps := sessionscan.NewPartialTally()
	kept, err := openclawCollectSessionFiles(entriesRoot, entriesGaps, walkLimits{depth: maxWalkDepth, entries: 2})
	if err != nil {
		t.Fatal(err)
	}
	if len(kept) != 2 {
		t.Fatalf("openclawCollectSessionFiles = %q, want the 2 entries inside the ceiling", kept)
	}
	if got, want := entriesGaps.Line("openclaw"), "Partial openclaw source: scan gap (1 item(s) pruned: entries)"; got != want {
		t.Fatalf("openclaw entries line = %q, want %q", got, want)
	}
}

// TestOpenclawWalkStillPropagatesAReadError keeps the one difference this walk has: a denied listing
// is an error here, not a counted gap, because the Rust original returns it. The signal must not turn
// a loud failure into a soft one.
func TestOpenclawWalkStillPropagatesAReadError(t *testing.T) {
	root := t.TempDir()
	locked := filepath.Join(root, "locked")
	if err := os.MkdirAll(locked, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(locked, 0o000); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o700) })
	if _, err := os.ReadDir(locked); err == nil {
		t.Skip("filesystem does not deny directory reads for this user")
	}
	gaps := sessionscan.NewPartialTally()
	if _, err := openclawCollectSessionFiles(root, gaps, defaultWalkLimits); err == nil {
		t.Fatal("an unreadable directory stopped being an error once the tally arrived")
	}
}
