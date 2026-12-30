package sessionwalk

import "testing"

// MG2 in the round's mutation log renamed "rootcut" and this package stayed green: the words live
// here but were only pinned from the cursor package. They are a contract with `sync.mjs`, so they are
// pinned where they are produced.

func TestPruneCategoriesWordsAndOrder(t *testing.T) {
	cases := []struct {
		name string
		gap  Gap
		want []string
	}{
		{name: "depth only", gap: Gap{CutDirs: 1, DepthCuts: 1}, want: []string{"depth"}},
		{name: "entries only", gap: Gap{CutDirs: 1, EntryCuts: 1}, want: []string{"entries"}},
		{name: "root cut is its own word", gap: Gap{CutDirs: 1, EntryCuts: 1, RootCut: true}, want: []string{"entries", "rootcut"}},
		{name: "all three", gap: Gap{CutDirs: 4, DepthCuts: 3, EntryCuts: 1, RootCut: true}, want: []string{"depth", "entries", "rootcut"}},
		{name: "nothing cut", gap: Gap{}, want: []string{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := tc.gap.PruneCategories()
			if len(got) != len(tc.want) {
				t.Fatalf("categories = %q, want %q", got, tc.want)
			}
			for i := range got {
				if got[i] != tc.want[i] {
					t.Fatalf("categories = %q, want %q", got, tc.want)
				}
			}
		})
	}
}

func TestGapPartialDiagnosticNoPath(t *testing.T) {
	gap := &Gap{
		CutDirs: 2, DepthCuts: 1, EntryCuts: 1,
		ConfiguredRoot: `/Users/someone/.claude/projects`,
		ResolvedRoot:   "/Volumes/Ext/claude/projects",
		Samples:        []string{"d1/d2/deep-project"},
	}
	line := gap.PartialDiagnostic("claude-code")
	want := "Partial claude-code source: scan gap (2 subtree(s) pruned: depth|entries)"
	if line != want {
		t.Fatalf("got %q want %q", line, want)
	}
	var nilGap *Gap
	if nilGap.PartialDiagnostic("codex") != "" {
		t.Fatal("a nil gap renders nothing")
	}
}
