package sessionscan

import (
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// G6 closure 8(d) / 12: the compact line's slug must be a member of contract's closed set, so no
// provider can print a display label or an ad-hoc name that `sync.mjs` would silently drop.

func TestPartialLineRefusesNonContractSlug(t *testing.T) {
	for _, label := range []string{"Pi", "Grok Build", "DeepSeek Harness", "codex-session", "not-a-source", ""} {
		if got := PartialLine(label, 3, map[string]bool{"depth": true}); got != "" {
			t.Fatalf("PartialLine(%q) = %q, want no line for a slug outside contract.Source", label, got)
		}
	}
	for _, source := range contract.AllSources() {
		if source == contract.SourceDeepSeekHarness {
			continue // DSH turns truncation into a source failure and never emits this line
		}
		got := PartialLine(string(source), 2, map[string]bool{"depth": true, "entries": true})
		if !strings.HasPrefix(got, "Partial "+string(source)+" source: scan gap (2 subtree(s) pruned: depth|entries)") {
			t.Fatalf("PartialLine(%q) = %q, want the closed-set slug and canonical categories", source, got)
		}
	}
}

func TestPartialLineCountAndCategoriesCannotDrift(t *testing.T) {
	if got := PartialLine("pi", 0, map[string]bool{"depth": true}); got != "" {
		t.Fatalf("zero cuts with a category must not print: %q", got)
	}
	if got := PartialLine("pi", 5, map[string]bool{"symlink": true}); got != "" {
		t.Fatalf("a category outside %q must not print: %q", PartialCategoryWords, got)
	}
}
