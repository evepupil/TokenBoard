package pricing

import (
	"net/http"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// A catalogue id whose every published row says $0 still emits a $0 override
// (it is the key that stops a priced variant from answering for it), and that
// override replaces the built-in corpus's positive rate — costs for that model
// then read as $0 with no signal anywhere. The controller ruled that the
// billing semantics stay as they are this round: the flip must become VISIBLE,
// not different. One stderr line per prepare, model names only, no user paths.

// zeroRow builds a catalogue row whose published prices are both $0.
func zeroRow(modelID string) map[string]any {
	return modelRow(modelID, map[string]any{
		"inputCostPerMillion":  0,
		"outputCostPerMillion": 0,
	})
}

// zeroFlipFixture serves a catalogue with a corpus-masked $0 id (gpt-5.6-luna),
// a genuinely new free id, and one normally-priced control.
func zeroFlipFixture(t *testing.T) func(*http.Request) (*http.Response, error) {
	t.Helper()
	page := cataloguePage([]map[string]any{
		zeroRow("gpt-5.6-luna"),      // corpus says positive -> must be reported
		zeroRow("brand-new-free-9"),  // genuinely new free model -> silent
		modelRow("gpt-6-astra", nil), // priced normally -> unrelated control
	}, nil)
	return func(*http.Request) (*http.Response, error) {
		return jsonResponse(t, page, nil), nil
	}
}

// flipLines returns the zero-flip diagnostic lines in a captured log.
func flipLines(lines []string) []string {
	found := []string{}
	for _, line := range lines {
		if strings.Contains(line, "priced above $0 in the built-in corpus") {
			found = append(found, line)
		}
	}
	return found
}

// armZeroFlipReport clears the once-per-process guard before the test and on
// cleanup, so these tests do not depend on run order. The setter lives in the
// test file (round-2 P3-5): production only ever claims.
func armZeroFlipReport(t *testing.T) {
	t.Helper()
	setZeroFlipReported(false)
	t.Cleanup(func() { setZeroFlipReported(false) })
}

func setZeroFlipReported(value bool) {
	zeroFlipReportMu.Lock()
	defer zeroFlipReportMu.Unlock()
	zeroFlipReported = value
}

func TestWarnsWhenTheCatalogueZeroesACorpusPricedModel(t *testing.T) {
	resetPrepareMemo(t)
	armZeroFlipReport(t)
	// Guard the fixture itself: the corpus must price this id above zero.
	corpus, err := nativepricing.LoadEmbeddedCorpus()
	if err != nil {
		t.Fatalf("load corpus: %v", err)
	}
	if entry, ok := corpus.FindExact("gpt-5.6-luna"); !ok || entry.Input <= 0 {
		t.Fatalf("corpus gpt-5.6-luna = %+v, %v; the fixture needs a positively-priced primary id", entry, ok)
	}

	log := &diagnosticLog{}
	prepared := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: t.TempDir(),
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  zeroFlipFixture(t),
		Stderr:   log.write,
	})
	lines := flipLines(log.lines)
	if len(lines) != 1 {
		t.Fatalf("zero-flip lines = %v, want exactly one in stderr = %q", lines, log.text())
	}
	line := lines[0]
	if !strings.Contains(line, "gpt-5.6-luna") {
		t.Fatalf("warning = %q, want gpt-5.6-luna listed", line)
	}
	if strings.Contains(line, "brand-new-free-9") {
		t.Fatalf("warning = %q, must not name a model the corpus does not price", line)
	}
	if !strings.HasPrefix(line, "TokenBoard model pricing: 1 model(s) are priced $0 by the catalogue") {
		t.Fatalf("warning = %q, want exactly one reported model with the standard prefix", line)
	}
	// The controller's ruling: visibility only, billing unchanged. The $0
	// override must still be the one the run bills from.
	override := overrideOf(t, prepared.Overrides, "gpt-5.6-luna")
	requireNumber(t, override, "inputCostPerToken", 0)
	requireNumber(t, override, "outputCostPerToken", 0)
}

func TestStaysSilentWhenZeroIsANewFreeModel(t *testing.T) {
	resetPrepareMemo(t)
	armZeroFlipReport(t)
	stateDir := t.TempDir()
	page := cataloguePage([]map[string]any{
		zeroRow("brand-new-free-9"),
		modelRow("gpt-6-astra", nil),
	}, nil)
	fetcher := func(*http.Request) (*http.Response, error) {
		return jsonResponse(t, page, nil), nil
	}
	log := &diagnosticLog{}
	mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  fetcher,
		Stderr:   log.write,
	})
	requireNotContains(t, log.text(), "priced above $0 in the built-in corpus")
}

// TestZeroFlipWarningIsPrintedOncePerProcess pins the review round-1 P3-5: the
// "at most one line per run" property must NOT lean on the prepare memo. Two
// prepares under different keys (two state directories — hook vs sync, or a
// diverging explicit config) must still yield a single line across the process.
func TestZeroFlipWarningIsPrintedOncePerProcess(t *testing.T) {
	resetPrepareMemo(t)
	armZeroFlipReport(t)
	first := &diagnosticLog{}
	mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: t.TempDir(),
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  zeroFlipFixture(t),
		Stderr:   first.write,
	})
	if len(flipLines(first.lines)) != 1 {
		t.Fatalf("first prepare lines = %v, want one", flipLines(first.lines))
	}
	// A different key: separate state dir forces a fresh build.
	second := &diagnosticLog{}
	mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: t.TempDir(),
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  zeroFlipFixture(t),
		Stderr:   second.write,
	})
	if lines := flipLines(second.lines); len(lines) != 0 {
		t.Fatalf("second divergent-key prepare lines = %v, want none (once per process)", lines)
	}
}
