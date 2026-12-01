package ccusage

import (
	"sort"
	"strings"
	"testing"
)

// TestCredentialEnvKeysAreTheDocumentedSet pins the exact scrub list on the Go
// side. The skill's child-env.test.mjs already cross-checks the skill list
// against the TypeScript collector list, but nothing compared the Go copy, so a
// key removed or renamed here would ship a silently weaker scrub with no red
// test. This closes that half of the three-way contract AGENTS.md describes.
func TestCredentialEnvKeysAreTheDocumentedSet(t *testing.T) {
	want := []string{
		"TOKENBOARD_ARCHIVE_URL",
		"TOKENBOARD_PAIRING_CODE",
		"TOKENBOARD_RELEASE_BASE_URL",
		"TOKENBOARD_REPO_URL",
		"TOKENBOARD_UPLOAD_TOKEN",
	}
	got := make([]string, 0, len(credentialEnvKeys))
	for key := range credentialEnvKeys {
		got = append(got, key)
	}
	sort.Strings(got)
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("credentialEnvKeys = %v, want %v (the key set must match the TS and skill lists)", got, want)
	}
}

// Windows environment names are case-insensitive: a credential exported under a
// different spelling is still the value flagOrEnv finds, so the scrub has to
// match the names case-insensitively too. The check runs on every platform
// because the five names are distinctive enough that a false positive would
// only ever take a variable no TokenBoard user plausibly has.
func TestScrubCredentialEnvMatchesAnyCasing(t *testing.T) {
	env := []string{
		"PATH=/usr/bin",
		"Tokenboard_Upload_Token=tb_upload_secret",
		"tokenboard_pairing_code=PAIR1",
		"TOKENBOARD_release_base_url=https://example.test",
		"TokenBoard_Repo_Url=https://github.com/x/y",
		"tokenboard_archive_url=https://example.test/a.tgz?sig=x",
		"HOME=/home/u",
	}
	got := ScrubCredentialEnv(env)
	want := []string{"PATH=/usr/bin", "HOME=/home/u"}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("ScrubCredentialEnv kept credential entries: got %v, want %v", got, want)
	}
}
