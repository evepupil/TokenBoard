package sessionwalk

// Wave G2, part 2: the pruning report itself. A bounded walk that cuts a subtree
// has to say so, in numbers and in paths an operator can act on, because the
// caller decides what a gap means for cursor state.

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
	"github.com/MisonL/TokenBoard/clients/go/internal/redact"
)

// The ceilings guard against a runaway tree, not against a tree that merely
// nests past the cap while staying small. Cutting a subtree has to be visible to
// the caller, or "skipped" turns into silent data loss.
func TestResolveReportsThePrunedSubtrees(t *testing.T) {
	root := t.TempDir()
	deep := root
	for level := 1; level <= 11; level++ {
		deep = filepath.Join(deep, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(deep, 0o700); err != nil {
			t.Fatalf("create depth fixture: %v", err)
		}
	}
	writeFixtureFile(t, filepath.Join(deep, "deep.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "shallow.jsonl"))

	files, _, err := Resolve(root, Options{MaxDepth: 8})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if files.Gap == nil {
		t.Fatal("a walk that cut a subtree must report it; the zero value means nothing was cut")
	}
	if files.Gap.DepthCuts != 1 {
		t.Errorf("DepthCuts = %d, want 1", files.Gap.DepthCuts)
	}
	if files.Gap.CutDirs != 1 {
		t.Errorf("CutDirs = %d, want 1", files.Gap.CutDirs)
	}
	if files.Gap.DeepestCutDepth != 9 {
		t.Errorf("DeepestCutDepth = %d, want 9 (the ninth directory below the root is the first cut one)", files.Gap.DeepestCutDepth)
	}
	if files.Gap.DepthLimit != 8 || files.Gap.EntryLimit != MaxWalkEntries {
		t.Errorf("limits = %+v, want the ones the walk ran with", files.Gap)
	}
	if len(files.Gap.Samples) != 1 || files.Gap.Samples[0] != "d1/d2/d3/d4/d5/d6/d7/d8/d9" {
		t.Errorf("Samples = %q, want the root-relative path of the cut directory", files.Gap.Samples)
	}
}

func TestResolveReportsEntryCapCuts(t *testing.T) {
	root := t.TempDir()
	writeFixtureFile(t, filepath.Join(root, "a.jsonl"))
	for _, name := range []string{"b1.jsonl", "b2.jsonl", "b3.jsonl"} {
		writeFixtureFile(t, filepath.Join(root, "big", name))
	}

	files, _, err := Resolve(root, Options{MaxEntries: 2})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if files.Gap == nil {
		t.Fatal("a truncated listing must be reported as a gap")
	}
	if files.Gap.EntryCuts != 1 || files.Gap.CutDirs != 1 {
		t.Errorf("cuts = %+v, want one entry cut", files.Gap)
	}
	if files.Gap.DeepestCutDepth != 1 {
		t.Errorf("DeepestCutDepth = %d, want 1", files.Gap.DeepestCutDepth)
	}
	if len(files.Gap.Samples) != 1 || files.Gap.Samples[0] != "big" {
		t.Errorf("Samples = %q, want the cut directory itself", files.Gap.Samples)
	}
}

// A clean tree must not fabricate a gap: the zero value of the report is what
// keeps every caller that does not look at it behaving exactly as before.
func TestResolveReportsNoPruningForAWholeTree(t *testing.T) {
	root := t.TempDir()
	writeFixtureFile(t, filepath.Join(root, "a", "nested.jsonl"))

	files, _, err := Resolve(root, Options{})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if files.Gap != nil {
		t.Fatalf("Gap = %+v, want none for a tree the walk read completely", files.Gap)
	}
}

// The field shape: the scan root is reached through a symlink, so the path the
// walker names is on another volume and carries no account segment for the
// redactor to strip. The report has to keep both spellings — the configured one
// is the path the operator can actually run `find` on — and the cut depth must
// count the tree that was walked, not the link layers that reached it.
func TestResolveCountsPruningBelowASymlinkedRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating a symlink on Windows needs developer mode or an elevated process")
	}
	outer := t.TempDir()
	configured := filepath.Join(outer, ".claude", "projects")
	realRoot := filepath.Join(outer, "volume", "projects")
	if err := os.MkdirAll(realRoot, 0o700); err != nil {
		t.Fatalf("create the linked volume tree: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(configured), 0o700); err != nil {
		t.Fatalf("create configured parent: %v", err)
	}
	if err := os.Symlink(realRoot, configured); err != nil {
		t.Fatalf("link the configured root: %v", err)
	}

	// 14 levels under the volume root, matching the tree that tripped the field
	// report: projects/<slug>/evidence/<repo>/frontend/src/i18n/locales/en-US.
	deep := realRoot
	for _, segment := range []string{
		"-Users-Zoeslug--somewhere-TokenBoard", "evidence", "repo", "frontend", "src",
		"i18n", "locales", "en-US", "extra1", "extra2", "extra3", "extra4", "extra5", "extra6",
	} {
		deep = filepath.Join(deep, segment)
		if err := os.Mkdir(deep, 0o700); err != nil {
			t.Fatalf("create deep fixture: %v", err)
		}
	}

	files, _, err := Resolve(configured, Options{MaxDepth: 8})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if files.Gap == nil {
		t.Fatal("the cut subtrees must be reported")
	}
	// Depth is counted from the resolved root: the slug directory is level 1, so
	// the ninth directory below it is the first cut one — the link hop adds
	// nothing to the traversal depth.
	if files.Gap.DeepestCutDepth != 9 {
		t.Errorf("DeepestCutDepth = %d, want 9", files.Gap.DeepestCutDepth)
	}
	if files.Gap.ConfiguredRoot != configured {
		t.Errorf("ConfiguredRoot = %q, want the path the caller named (%q)", files.Gap.ConfiguredRoot, configured)
	}
	if files.Gap.ResolvedRoot != files.RootDir {
		t.Errorf("ResolvedRoot = %q, want the walked root (%q)", files.Gap.ResolvedRoot, files.RootDir)
	}
	if files.Gap.ResolvedRootDepth != strings.Count(files.RootDir, string(filepath.Separator)) {
		t.Errorf("ResolvedRootDepth = %d, want the absolute separator count of %q",
			files.Gap.ResolvedRootDepth, files.RootDir)
	}

	line := files.Gap.Diagnostic("claude-code")
	// The sink redacts the account segment of a home-directory root, so the assertion is
	// against the redacted spelling: identical under a /var TMPDIR and still true when
	// TMPDIR sits under /Users/<account>, which is how other runners configure it.
	if !strings.Contains(line, redact.LocalPaths(configured)) {
		t.Errorf("diagnostic %q must name the configured root, in the spelling the sink prints", line)
	}
	if !strings.Contains(line, "find ") || !strings.Contains(line, "-mindepth 9 -type d") {
		t.Errorf("diagnostic %q must carry the locating-hint template", line)
	}
	// The slug directory encodes an absolute home path, and neither redactor
	// rewrites that spelling, so the sample must not echo the leading project
	// directory.
	if strings.Contains(line, "Zoeslug") {
		t.Errorf("diagnostic %q must not carry the account name held in the project directory", line)
	}
	if !strings.Contains(line, "en-US") {
		t.Errorf("diagnostic %q must still name the deepest cut so the operator can spot it", line)
	}
}

// Budget overruns are what gets pruned. Everything else about the environment
// still has to fail loudly, and a cut subtree must not swallow a refusal that
// comes after it.
func TestResolveStillFailsLoudlyOnEnvironmentProblems(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating a symlink on Windows needs developer mode or an elevated process")
	}
	root := t.TempDir()
	deep := filepath.Join(root, "a")
	if err := os.Mkdir(deep, 0o700); err != nil {
		t.Fatalf("create the deep chain's first directory: %v", err)
	}
	for level := 1; level <= 9; level++ {
		deep = filepath.Join(deep, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(deep, 0o700); err != nil {
			t.Fatalf("create depth fixture: %v", err)
		}
	}
	escape := filepath.Join(root, "elsewhere")
	if err := os.Mkdir(escape, 0o700); err != nil {
		t.Fatalf("create escape directory: %v", err)
	}
	if err := os.Symlink(escape, filepath.Join(root, "linked.jsonl")); err != nil {
		t.Fatalf("link out of the tree: %v", err)
	}

	_, _, err := Resolve(root, Options{MaxDepth: 8})
	if err == nil {
		t.Fatal("a symlinked entry below the root must still be refused")
	}
	if !strings.Contains(err.Error(), "symbolic links are not supported") {
		t.Fatalf("error = %q, want the symlink refusal", err.Error())
	}
}

// The default ceilings are what protect a real session tree; the options above
// are only a test seam, so the signed-off values are asserted directly.
func TestDefaultWalkBounds(t *testing.T) {
	if MaxWalkDepth != 8 {
		t.Errorf("MaxWalkDepth = %d, want 8", MaxWalkDepth)
	}
	if MaxWalkEntries != 10_000 {
		t.Errorf("MaxWalkEntries = %d, want 10000", MaxWalkEntries)
	}
	// The client has two session walkers, and they used to disagree on more than the
	// numbers: same ceilings, opposite behaviour when one tripped. The ceilings and
	// the reason strings agreeing is what makes one operator-facing vocabulary cover
	// both packages, so a reader (and a log filter) need not know which walker spoke.
	if MaxWalkDepth != sessionscan.MaxScanDepth {
		t.Errorf("depth ceilings differ: sessionwalk %d, sessionscan %d", MaxWalkDepth, sessionscan.MaxScanDepth)
	}
	if MaxWalkEntries != sessionscan.MaxScanDirectoryEntries {
		t.Errorf("entry ceilings differ: sessionwalk %d, sessionscan %d", MaxWalkEntries, sessionscan.MaxScanDirectoryEntries)
	}
}

// The shared-reason claim, checked against the other walker's behaviour rather than
// against a constant it would have to export first: feed both scanners the same two
// offending shapes and require the same two words out of each.
func TestSkipReasonsMatchTheOtherSessionWalker(t *testing.T) {
	root := t.TempDir()
	deep := root
	for level := 1; level <= 9; level++ {
		deep = filepath.Join(deep, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(deep, 0o700); err != nil {
			t.Fatalf("create depth fixture: %v", err)
		}
	}
	writeFixtureFile(t, filepath.Join(deep, "deep.jsonl"))
	for _, name := range []string{"b1.jsonl", "b2.jsonl", "b3.jsonl"} {
		writeFixtureFile(t, filepath.Join(root, "wide", name))
	}

	var walkReasons []string
	if _, _, err := Resolve(root, Options{
		MaxDepth:   8,
		MaxEntries: 2,
		OnSkipped:  func(_ string, reason string) { walkReasons = append(walkReasons, reason) },
	}); err != nil {
		t.Fatalf("Resolve: %v", err)
	}

	var scanReasons []string
	if err := sessionscan.Scan(root, sessionscan.Options{
		MaxDepth:            8,
		MaxDirectoryEntries: 2,
		Matches:             func(name string) bool { return strings.HasSuffix(name, ".jsonl") },
		OnSkipped:           func(_ string, reason string) { scanReasons = append(scanReasons, reason) },
	}, func(sessionscan.ScannedSessionFile) error { return nil }); err != nil {
		t.Fatalf("sessionscan.Scan: %v", err)
	}

	if len(walkReasons) != len(scanReasons) || len(walkReasons) == 0 {
		t.Fatalf("reasons = %q vs %q, want both walkers to report the same skips", walkReasons, scanReasons)
	}
	sort.Strings(walkReasons)
	sort.Strings(scanReasons)
	for index := range walkReasons {
		if walkReasons[index] != scanReasons[index] {
			t.Fatalf("reasons = %q vs %q, want identical vocabulary", walkReasons, scanReasons)
		}
	}
	// And the words are the two ceilings, not something incidental.
	if walkReasons[0] != ReasonMaxDepth || walkReasons[1] != ReasonMaxEntries {
		t.Fatalf("reasons = %q, want [%s %s]", walkReasons, ReasonMaxDepth, ReasonMaxEntries)
	}
}

// The contract this walk now shares with sessionscan: the same reason strings and
// an absolute path per cut subtree, so one filter works across both session
// scanners in the client. sessionscan calls its callback unconditionally; this one
// has to tolerate nil because its callers were written before the hook existed.
func TestOnSkippedReportsTheSameReasonsSessionscanUses(t *testing.T) {
	type skip struct {
		path   string
		reason string
	}
	root := t.TempDir()
	deep := root
	for level := 1; level <= 9; level++ {
		deep = filepath.Join(deep, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(deep, 0o700); err != nil {
			t.Fatalf("create depth fixture: %v", err)
		}
	}
	writeFixtureFile(t, filepath.Join(deep, "deep.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "wide", "a.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "wide", "b.jsonl"))
	writeFixtureFile(t, filepath.Join(root, "wide", "c.jsonl"))

	var skips []skip
	files, _, err := Resolve(root, Options{
		MaxDepth:   8,
		MaxEntries: 2,
		OnSkipped: func(path, reason string) {
			skips = append(skips, skip{path: path, reason: reason})
		},
	})
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	reasons := map[string]int{}
	for _, entry := range skips {
		reasons[entry.reason]++
		if !filepath.IsAbs(entry.path) {
			t.Fatalf("skip path = %q, want the absolute directory sessionscan reports", entry.path)
		}
	}
	// The root listing holds two entries (deep, wide) and passes; `wide` holds
	// three and is cut, and the ninth directory under `deep` is cut too.
	if reasons[ReasonMaxEntries] != 1 || reasons[ReasonMaxDepth] != 1 || len(skips) != 2 {
		t.Fatalf("skips = %+v, want one %q and one %q", skips, ReasonMaxDepth, ReasonMaxEntries)
	}
	if files.Gap == nil || files.Gap.DepthCuts != 1 || files.Gap.EntryCuts != 1 {
		t.Fatalf("Gap = %+v, want the callback and the report to agree", files.Gap)
	}
	if files.Gap.CutDirs != len(skips) {
		t.Errorf("CutDirs = %d, want the number of callbacks (%d)", files.Gap.CutDirs, len(skips))
	}
}

// A caller that never asks for the callback still cannot miss the gap: the report
// on Files is what the cursor keys its reclamation off, and it must be there even
// when nothing was listening.
func TestGapIsReportedWithoutASkipCallback(t *testing.T) {
	root := t.TempDir()
	deep := root
	for level := 1; level <= 9; level++ {
		deep = filepath.Join(deep, fmt.Sprintf("d%d", level))
		if err := os.Mkdir(deep, 0o700); err != nil {
			t.Fatalf("create depth fixture: %v", err)
		}
	}
	files, _, err := Resolve(root, Options{OnSkipped: nil})
	if err != nil {
		t.Fatalf("Resolve with no callback: %v", err)
	}
	if files.Gap == nil {
		t.Fatal("a nil callback must not swallow the gap report")
	}
}

// The leak the depth-only fixture missed: an entry cut can land at any depth from 1, and
// at depth 2 or 3 the root-relative sample is only two or three segments long, so a
// "truncate to the last three" rule keeps the leading project directory verbatim. For
// Claude Code that directory is an encoded absolute path, and neither redactor rewrites
// the dashed spelling (redact.homePattern needs a separator before Users).
func TestDiagnosticNeverEchoesTheLeadingDirectoryOfAShallowCut(t *testing.T) {
	for _, depth := range []int{1, 2, 3, 4} {
		root := t.TempDir()
		segments := make([]string, depth)
		segments[0] = "-Users-Zoeslug-proj"
		for level := 1; level < depth; level++ {
			segments[level] = "mid"
		}
		cut := filepath.Join(append([]string{root}, segments...)...)
		if err := os.MkdirAll(cut, 0o700); err != nil {
			t.Fatalf("depth %d: create cut directory: %v", depth, err)
		}
		// Three entries against a cap of two: this is the directory that gets cut, and
		// its root-relative path is exactly `depth` segments long.
		for _, name := range []string{"a.jsonl", "b.jsonl", "c.jsonl"} {
			writeFixtureFile(t, filepath.Join(cut, name))
		}

		files, _, err := Resolve(root, Options{MaxEntries: 2})
		if err != nil {
			t.Fatalf("depth %d: Resolve: %v", depth, err)
		}
		if files.Gap == nil || files.Gap.EntryCuts != 1 {
			t.Fatalf("depth %d: Gap = %+v, want one entry cut", depth, files.Gap)
		}
		line := files.Gap.Diagnostic("claude-code")
		if strings.Contains(line, "Zoeslug") {
			t.Errorf("depth %d: diagnostic %q leaks the account name held in the leading directory", depth, line)
		}
		// Control: the cut still has to be findable in the text.
		if !strings.Contains(line, "skipped 1 directory") {
			t.Errorf("depth %d: diagnostic %q lost the count", depth, line)
		}
	}
}

// The hint has to match the ceiling that fired. A cut caused by a wide directory is
// invisible to `-mindepth <DepthLimit+1> -type d`: the operator runs it, gets nothing, and
// concludes nothing was skipped, while a directory of tens of thousands of entries was just
// dropped whole - the half of "loud diagnostic" that this wave's trade rests on.
func TestDiagnosticHintsMatchTheCeilingThatFired(t *testing.T) {
	buildWide := func(t *testing.T) string {
		t.Helper()
		root := t.TempDir()
		wide := filepath.Join(root, "cache")
		if err := os.MkdirAll(wide, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"a.jsonl", "b.jsonl", "c.jsonl"} {
			writeFixtureFile(t, filepath.Join(wide, name))
		}
		writeFixtureFile(t, filepath.Join(root, "shallow.jsonl"))
		return root
	}

	t.Run("entries only", func(t *testing.T) {
		root := buildWide(t)
		files, _, err := Resolve(root, Options{MaxEntries: 2, MaxDepth: 8})
		if err != nil {
			t.Fatal(err)
		}
		if files.Gap.DepthCuts != 0 || files.Gap.EntryCuts != 1 {
			t.Fatalf("Gap = %+v, want an entries-only cut", files.Gap)
		}
		line := files.Gap.Diagnostic("claude-code")
		if strings.Contains(line, "-mindepth 9 -type d") {
			t.Errorf("diagnostic = %q, want no depth hint for a tree with no depth cut", line)
		}
		if !strings.Contains(line, "2-entry") || !strings.Contains(line, "template for the wide ones") {
			t.Errorf("diagnostic = %q, want a hint that actually finds a wide directory", line)
		}
	})

	t.Run("both ceilings", func(t *testing.T) {
		// Two siblings under a root that holds exactly the capped number of entries, so
		// the root itself is not what gets cut.
		root := t.TempDir()
		wide := filepath.Join(root, "wide")
		if err := os.MkdirAll(wide, 0o700); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"a.jsonl", "b.jsonl", "c.jsonl"} {
			writeFixtureFile(t, filepath.Join(wide, name))
		}
		deep := filepath.Join(root, "deep")
		for level := 1; level <= 8; level++ {
			deep = filepath.Join(deep, fmt.Sprintf("d%d", level))
			if err := os.MkdirAll(deep, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		files, _, err := Resolve(root, Options{MaxEntries: 2, MaxDepth: 8})
		if err != nil {
			t.Fatal(err)
		}
		if files.Gap.DepthCuts == 0 || files.Gap.EntryCuts == 0 {
			t.Fatalf("Gap = %+v, want both ceilings to fire", files.Gap)
		}
		line := files.Gap.Diagnostic("claude-code")
		if !strings.Contains(line, "-mindepth 9 -type d") || !strings.Contains(line, "template for the wide ones") {
			t.Errorf("diagnostic = %q, want a hint for each ceiling that fired", line)
		}
	})
}

// The root's own listing can be the thing that trips the entry cap (the walk starts at
// depth 0), and every "below the root" form excludes it by construction. A hint that
// prints an empty result on a real cut is the failure this wave is defined by.
func TestDiagnosticHandlesACutScanRoot(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"a.jsonl", "b.jsonl", "c.jsonl", "d.jsonl"} {
		writeFixtureFile(t, filepath.Join(root, name))
	}

	files, _, err := Resolve(root, Options{MaxEntries: 2})
	if err != nil {
		t.Fatal(err)
	}
	gap := files.Gap
	if gap == nil || gap.EntryCuts != 1 || !gap.RootCut {
		t.Fatalf("Gap = %+v, want the root listing itself recorded as cut", gap)
	}
	if gap.DeepestCutDepth != 0 {
		t.Errorf("DeepestCutDepth = %d, want 0", gap.DeepestCutDepth)
	}
	line := gap.Diagnostic("claude-code")
	if !strings.Contains(line, "the scan root itself") {
		t.Errorf("diagnostic = %q, want the sample to say the cut is the root", line)
	}
	if !strings.Contains(line, "the scan root's own listing was over the limit") {
		t.Errorf("diagnostic = %q, want the depth phrase to describe a root cut", line)
	}
	if strings.Contains(line, "-mindepth 1 -type d") {
		t.Errorf("diagnostic = %q, want no below-the-root listing form for a root-only cut", line)
	}
	if !strings.Contains(line, "): ls -1A") || !strings.Contains(line, "template for the root listing (limit 2)") {
		t.Errorf("diagnostic = %q, want a command that can actually measure the root", line)
	}

	// Run the emitted command, and require it to actually measure the root. Two earlier
	// versions of this assertion were weak in ways the re-review caught: "output is
	// non-empty" can never fail (`wc -l` always prints a number, including 0 when the path
	// does not resolve), and the emitted path is itself rewritten by redact.LocalPaths when
	// TMPDIR sits under an account home - so the command as printed would count a
	// nonexistent path and still look green. Both are fixed: the redacted spelling is
	// restored to the real root (that is exactly what an operator retypes), stderr must be
	// clean, and the number must equal the entries that are really there.
	if runtime.GOOS == "windows" {
		t.Skip("the hint is a POSIX shell template")
	}
	index := strings.Index(line, "): ls -1A ")
	if index < 0 {
		t.Fatalf("no runnable root hint in %q", line)
	}
	command := strings.TrimSpace(line[index+3:])
	printed := redact.LocalPaths(root)
	if printed != root {
		if !strings.Contains(command, printed) {
			t.Fatalf("command %q lost the redacted root %q", command, printed)
		}
		command = strings.ReplaceAll(command, printed, root)
	}
	cmd := exec.Command("sh", "-c", command)
	var stdout, stderr strings.Builder
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("running the emitted hint %q: %v (stderr=%q)", command, err, stderr.String())
	}
	if strings.TrimSpace(stderr.String()) != "" {
		t.Fatalf("hint %q wrote to stderr: %q", command, stderr.String())
	}
	count, err := strconv.Atoi(strings.TrimSpace(stdout.String()))
	if err != nil {
		t.Fatalf("hint %q output %q is not a count", command, stdout.String())
	}
	// Four .jsonl children against a cap of two: a hint that cannot see the root yields 0.
	if count != 4 {
		t.Fatalf("hint %q counted %d entries, want the 4 that are really in the root - a below-the-root form returns 0 here",
			command, count)
	}
}
