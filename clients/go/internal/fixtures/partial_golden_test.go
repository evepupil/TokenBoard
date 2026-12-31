package fixtures

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// moduleRoot walks up from the working directory to the directory holding go.mod, i.e. clients/go.
func moduleRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("working directory: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatal("no go.mod above the test working directory")
		}
		dir = parent
	}
}

// TestPartialLineGoldenMatchesFile keeps the committed golden honest: it must be byte-for-byte what
// `sessionscan.RenderPartialLine` produces for the case table today. Without this, the golden could
// drift from the renderer and the JavaScript consumer would keep passing against a format no released
// client emits.
//
// When this fails, the client's line format changed. Regenerate and review:
//
//	cd clients/go && go run ./cmd/gen-partial-golden -write
//
// then update `skills/tokenboard/scripts` in the same commit - the watch has to parse the new shape,
// and `skip-reasons.test.mjs` reads this file to prove it.
func TestPartialLineGoldenMatchesFile(t *testing.T) {
	const casesPath = "internal/collect/sessionscan/testdata/partial-golden-cases.txt"
	const goldenPath = "internal/collect/sessionscan/testdata/partial-line-golden.txt"

	// `go test` runs from the package directory, so walk up to the module root instead of guessing a
	// relative hop - the golden lives under a sibling package.
	root := moduleRoot(t)
	cases := filepath.Join(root, casesPath)
	golden := filepath.Join(root, goldenPath)

	want, err := os.ReadFile(golden)
	if err != nil {
		t.Fatalf("read golden file %s: %v", golden, err)
	}
	lines, err := RenderGoldenLines(cases)
	if err != nil {
		t.Fatalf("render golden from %s: %v", cases, err)
	}
	got := strings.Join(lines, "\n") + "\n"
	if got != string(want) {
		t.Fatalf("the committed partial-line golden no longer matches the renderer; run "+
			"go run ./cmd/gen-partial-golden -write and update the skill parser in the same commit\n"+
			"--- golden file ---\n%s--- freshly rendered ---\n%s", string(want), got)
	}
	// Each line must be a closed-set claim: a slug, a positive count, categories from the canonical
	// list, and no path characters.
	for _, line := range lines {
		if strings.ContainsAny(line, `/\`) || strings.Contains(line, "test/") {
			t.Fatalf("golden line carries a path: %q", line)
		}
	}
}
