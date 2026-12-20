package nativepricing

import "testing"

// The verdict classifies a catalogue id. Grouping, aliasing and the tier-prefix
// match all read the trimmed spelling, and the server's modelId pattern admits
// surrounding whitespace, so the classification has to trim as well: an id
// published as " glm-5.3-flash" is the same tier variant of glm-5.3.
func TestIsExactOnlyModelIDTrimsTheSpelling(t *testing.T) {
	rules := NewCatalogRules(nil, nil, []string{"glm-5.3"})
	if !rules.IsExactOnlyModelID(" glm-5.3-flash") {
		t.Fatal("a tier variant published with a leading space was not classified exact-only")
	}
	if !rules.IsExactOnlyModelID(" auto ") {
		t.Fatal("an unversioned id published with surrounding space was not classified exact-only")
	}
	if rules.IsExactOnlyModelID(" gpt-5.2-codex") {
		t.Fatal("a versioned id that names no authored model must not be classified exact-only")
	}
}
