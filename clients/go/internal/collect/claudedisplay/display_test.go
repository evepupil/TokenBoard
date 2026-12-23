package claudedisplay

import "testing"

func TestDisplayNameSharedBetweenChains(t *testing.T) {
	t.Setenv("CCUSAGE_MODEL_ALIASES", "claude-fable-5=alias-fable")
	// fast + alias: both chains produce alias-fable-fast
	got, ok := DisplayName("claude-fable-5", true)
	if !ok || got != "alias-fable-fast" {
		t.Fatalf("got %q, %v", got, ok)
	}
	if _, ok := DisplayName("<synthetic>", false); ok {
		t.Fatal("synthetic must be dropped")
	}
	if _, ok := DisplayName("", false); ok {
		t.Fatal("empty model must be dropped")
	}
}

func TestDisplayNameResolvesAliasAndFastSuffix(t *testing.T) {
	t.Setenv("CCUSAGE_MODEL_ALIASES", "claude-fable-5=alias-fable")
	if got, ok := DisplayName("claude-fable-5", false); !ok || got != "alias-fable" {
		t.Fatalf("alias without fast = %q, %v", got, ok)
	}
	if got, ok := DisplayName("plain-model", true); !ok || got != "plain-model-fast" {
		t.Fatalf("fast without alias = %q, %v", got, ok)
	}
}

func TestRawDisplayNameDoesNotFilterSynthetic(t *testing.T) {
	t.Setenv("CCUSAGE_MODEL_ALIASES", "")
	if got := RawDisplayName("<synthetic>", false); got != "<synthetic>" {
		t.Fatalf("RawDisplayName(<synthetic>) = %q", got)
	}
	if got := RawDisplayName("", false); got != "" {
		t.Fatalf("RawDisplayName(empty) = %q", got)
	}
	if got := RawDisplayName("model-a", true); got != "model-a-fast" {
		t.Fatalf("RawDisplayName(model-a, true) = %q", got)
	}
}
