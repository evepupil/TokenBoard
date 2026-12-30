package codex

// Wave G2: the two Codex call sites of the session walker. A tree that trips a scan
// ceiling is now cut and reported instead of failing the source, so each caller has
// to keep its own completeness promise with the signal it already has.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func nestPastTheWalkDepth(t *testing.T, root string, levels int) string {
	t.Helper()
	current := root
	for level := 1; level <= levels; level++ {
		current = filepath.Join(current, "deep"+string(rune('a'+level)))
		if err := os.Mkdir(current, 0o700); err != nil {
			t.Fatalf("create cut chain: %v", err)
		}
	}
	return current
}

// The context-pricing inventory carries one completeness signal, Overflow, and the
// provider turns it into "do not correct costs against a file list you did not
// finish". A cut subtree is exactly that state: the discovery must not hand back a
// short list that reads as complete.
func TestDiscoverCodexContextPricingFilesReportsACutSubtreeAsOverflow(t *testing.T) {
	home := t.TempDir()
	sessions := filepath.Join(home, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	visible := filepath.Join(sessions, "rollout-visible.jsonl")
	if err := os.WriteFile(visible, []byte(`{"type":"event_msg"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	hidden := filepath.Join(nestPastTheWalkDepth(t, sessions, 9), "rollout-hidden.jsonl")
	if err := os.WriteFile(hidden, []byte(`{"type":"event_msg"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	inventory, err := DiscoverCodexContextPricingFiles(DiscoverInput{
		CodexHomes:          []string{home},
		CaptureFingerprints: true,
		AllowFileOverflow:   true,
	})
	if err != nil {
		t.Fatalf("a cut subtree must not fail the collect outright: %v", err)
	}
	if !inventory.Overflow {
		t.Fatalf("overflow = false with %d files discovered, want the short list marked incomplete",
			len(inventory.FilePaths))
	}
	if len(inventory.FilePaths) != 1 {
		t.Fatalf("file paths = %v, want the reachable session still listed", inventory.FilePaths)
	}

	// Control: the same discovery with the offending subtree removed is complete, so
	// the flag above is answering the gap and not something else in the fixture.
	if err := os.RemoveAll(filepath.Join(sessions, "deepb")); err != nil {
		t.Fatal(err)
	}
	clean, err := DiscoverCodexContextPricingFiles(DiscoverInput{
		CodexHomes:          []string{home},
		CaptureFingerprints: true,
		AllowFileOverflow:   true,
	})
	if err != nil {
		t.Fatalf("clean discovery: %v", err)
	}
	if clean.Overflow {
		t.Fatalf("overflow = true for a tree the walk read completely: %+v", clean.FilePaths)
	}
	if len(clean.FilePaths) != 1 {
		t.Fatalf("file paths = %v, want the same one session", clean.FilePaths)
	}
}

// The scoped collection reads whole session roots. Cutting a subtree shortens the
// candidate set, so it has to surface on the run's diagnostics rather than turning
// into a quietly smaller Codex report.
func TestReadSessionRootsReportsACutSubtreeAndKeepsScanning(t *testing.T) {
	home := t.TempDir()
	sessions := filepath.Join(home, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessions, "rollout-visible.jsonl"),
		[]byte(`{"type":"event_msg"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nestPastTheWalkDepth(t, sessions, 9), "rollout-hidden.jsonl"),
		[]byte(`{"type":"event_msg"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	var lines []string
	runner := newScopeRunner(SessionScopeOptions{
		CodexHome:              &home,
		OnProjectionDiagnostic: func(message string) { lines = append(lines, message) },
	})
	roots, pathsByRoot, err := runner.readSessionRoots(home, 0)
	if err != nil {
		t.Fatalf("a cut subtree must not fail the scope: %v", err)
	}
	if len(roots) == 0 {
		t.Fatal("the sessions root must still be usable")
	}
	var listed []string
	for _, paths := range pathsByRoot {
		listed = append(listed, paths...)
	}
	if len(listed) != 1 || listed[0] != "rollout-visible.jsonl" {
		t.Fatalf("paths = %q, want only the reachable session", listed)
	}
	// G6 added a second line to this run: the compact per-source `Partial codex source:` form the
	// skill parses, next to the long diagnostic that already lived here. The assertions below select
	// each line by shape rather than by position, so neither form can silently replace the other.
	long := []string{}
	partial := []string{}
	for _, line := range lines {
		if strings.HasPrefix(line, "Partial ") {
			partial = append(partial, line)
			continue
		}
		long = append(long, line)
	}
	if len(long) != 1 {
		t.Fatalf("long diagnostics = %q, want one scan-gap line", long)
	}
	if !strings.Contains(long[0], "codex:") || !strings.Contains(long[0], "skipped") {
		t.Fatalf("diagnostic = %q, want the gap reported on the run's stderr sink", long[0])
	}
	if !strings.Contains(long[0], "-mindepth 9 -type d") {
		t.Fatalf("diagnostic = %q, want the locating-hint template", long[0])
	}
	if len(partial) != 1 {
		t.Fatalf("Partial lines = %q, want exactly one per source", partial)
	}
	if partial[0] != "Partial codex source: scan gap (1 subtree(s) pruned: depth)" {
		t.Fatalf("Partial line = %q, want the compact path-free form", partial[0])
	}
	if strings.Contains(partial[0], home) || strings.Contains(partial[0], "rollout") {
		t.Fatalf("Partial line leaked a path: %q", partial[0])
	}
}

// The helper the CLI asks before it warms a Codex hook cursor: it must answer with the
// same roots and the same symlink policy the scoped collection uses, or the warm and the
// collection disagree about what "covered" means.
func TestCodexHomeHasPrunedSessionsAnswersForTheSameRootsTheScopeWalks(t *testing.T) {
	home := t.TempDir()
	sessions := filepath.Join(home, "sessions")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessions, "rollout-visible.jsonl"),
		[]byte(`{"type":"event_msg"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// A home whose sessions all sit inside the cap is not pruned.
	pruned, err := CodexHomeHasPrunedSessions(home, nil)
	if err != nil {
		t.Fatalf("clean home: %v", err)
	}
	if pruned {
		t.Fatal("a tree the walk read completely must not report a cut")
	}

	hidden := filepath.Join(nestPastTheWalkDepth(t, sessions, 9), "rollout-hidden.jsonl")
	if err := os.WriteFile(hidden, []byte(`{"type":"event_msg"}`+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	pruned, err = CodexHomeHasPrunedSessions(home, nil)
	if err != nil {
		t.Fatalf("pruned home: %v", err)
	}
	if !pruned {
		t.Fatal("the subtree the walker cut must reach the caller that decides about warming")
	}

	// A home with no session directories at all is "no history", not "cut history".
	empty, err := CodexHomeHasPrunedSessions(filepath.Join(home, "absent"), nil)
	if err != nil {
		t.Fatalf("absent home: %v", err)
	}
	if empty {
		t.Fatal("a home nothing was skipped from must not report a cut")
	}
}

// The CLI's warm probe resolves Codex homes from the environment only, while the scoped
// collection prefers explicit options (SessionScopeOptions.CodexHomes / CodexHome) and only
// then falls back to the same two variables. Nothing in the CLI sets those fields today, so
// the two agree - and if a caller ever starts passing them, the warm would probe one tree
// and advance a cursor belonging to another. This is the guard that makes that dependency
// visible instead of implicit.
func TestWarmHomesAndTheCollectionResolveTheSameHomesFromTheEnvironment(t *testing.T) {
	first := t.TempDir()
	second := t.TempDir()
	encoded := `["` + filepath.ToSlash(first) + `","` + filepath.ToSlash(second) + `"]`
	env := func(key string) string {
		if key == "TOKENBOARD_CODEX_HOMES_JSON" {
			return encoded
		}
		return ""
	}

	viaEnvironment, err := ResolveHomes(ResolveHomesInput{JSONValue: encoded})
	if err != nil {
		t.Fatalf("ResolveHomes: %v", err)
	}
	runner := newScopeRunner(SessionScopeOptions{Env: env})
	viaCollection, err := runner.resolveHomes()
	if err != nil {
		t.Fatalf("scopeRunner.resolveHomes: %v", err)
	}
	if len(viaEnvironment) != len(viaCollection) {
		t.Fatalf("homes = %q vs %q, want the same count", viaEnvironment, viaCollection)
	}
	for index := range viaEnvironment {
		if viaEnvironment[index] != viaCollection[index] {
			t.Fatalf("homes = %q vs %q, want identical entries", viaEnvironment, viaCollection)
		}
	}

	// And the divergence this guards: explicit options are honoured by the collection and
	// are not visible to an environment-only read, which is exactly the shape a future CLI
	// caller would introduce.
	explicit := t.TempDir()
	options := SessionScopeOptions{CodexHomes: []string{explicit}, Env: env}
	preferringOptions, err := newScopeRunner(options).resolveHomes()
	if err != nil {
		t.Fatalf("explicit resolveHomes: %v", err)
	}
	if len(preferringOptions) != 1 || preferringOptions[0] != explicit {
		t.Fatalf("homes = %q, want the explicit list to win in the collection", preferringOptions)
	}
	// Deliberately no extra assertion that the explicit home is "absent from viaEnvironment":
	// with a fresh TempDir that condition can never be violated, so it would be a test that
	// cannot fail. The discriminating guard for that seam is
	// TestWarmCannotSeeTheHomeDirAxisTheCollectionHonours below, which does go red when the
	// HomeDir axis is dropped (verified by mutation).
}

// The second axis with the same shape, and the more likely one to be tripped: the scoped
// collection honours SessionScopeOptions.HomeDir, while the warm calls ResolveHomes with the
// two environment variables and no HomeDir at all. With nothing configured, the two
// therefore resolve different defaults for the same machine.
func TestWarmCannotSeeTheHomeDirAxisTheCollectionHonours(t *testing.T) {
	home := t.TempDir()
	empty := func(string) string { return "" }

	viaCollection, err := newScopeRunner(SessionScopeOptions{HomeDir: home, Env: empty}).resolveHomes()
	if err != nil {
		t.Fatalf("collection resolveHomes: %v", err)
	}
	if len(viaCollection) != 1 || !strings.HasPrefix(viaCollection[0], home) {
		t.Fatalf("homes = %q, want the collection to resolve under the supplied HomeDir %q", viaCollection, home)
	}

	viaEnvironment, err := ResolveHomes(ResolveHomesInput{})
	if err != nil {
		t.Fatalf("environment-only ResolveHomes: %v", err)
	}
	if len(viaEnvironment) == len(viaCollection) && viaEnvironment[0] == viaCollection[0] {
		t.Fatalf("homes = %q on both sides; either the warm gained the HomeDir axis (update this guard "+
			"and cli/warm_hooks.go) or HomeDir is no longer honoured by the collection", viaEnvironment)
	}
}
