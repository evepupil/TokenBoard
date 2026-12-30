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

func TestWarnsWhenTheCatalogueZeroesACorpusPricedModel(t *testing.T) {
	// Guard the fixture itself: the corpus must price this id above zero.
	corpus, err := nativepricing.LoadEmbeddedCorpus()
	if err != nil {
		t.Fatalf("load corpus: %v", err)
	}
	if entry, ok := corpus.FindExact("gpt-5.6-luna"); !ok || entry.Input <= 0 {
		t.Fatalf("corpus gpt-5.6-luna = %+v, %v; the fixture needs a positively-priced primary id", entry, ok)
	}

	stateDir := t.TempDir()
	page := cataloguePage([]map[string]any{
		zeroRow("gpt-5.6-luna"),      // corpus says positive -> must be reported
		zeroRow("brand-new-free-9"),  // genuinely new free model -> silent
		modelRow("gpt-6-astra", nil), // priced normally -> unrelated control
	}, nil)
	fetcher := func(*http.Request) (*http.Response, error) {
		return jsonResponse(t, page, nil), nil
	}
	log := &diagnosticLog{}
	prepared := mustPrepare(t, PrepareInput{
		Endpoint: "https://tokenboard.example",
		StateDir: stateDir,
		Now:      mustTime(t, "2026-09-10T00:00:00.000Z"),
		Fetcher:  fetcher,
		Stderr:   log.write,
	})

	line := ""
	for _, entry := range log.lines {
		if strings.Contains(entry, "priced above $0 in the built-in corpus") {
			if line != "" {
				t.Fatalf("more than one zero-flip line in one prepare:\n%s", log.text())
			}
			line = entry
		}
	}
	if line == "" {
		t.Fatalf("stderr = %q, want the zero-override warning line", log.text())
	}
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
