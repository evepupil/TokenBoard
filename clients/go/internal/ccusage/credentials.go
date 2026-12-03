package ccusage

import (
	"os"
	"strings"
)

// credentialEnvKeys are the variables a ccusage child must never inherit.
//
// ccusage runs as a child process, and on a machine with no bundled binary it is
// fetched and executed through the package runner (`npx`, `pnpm dlx`, `bunx`). A
// downloaded package must not be handed the upload token: that token authorizes
// writes as this device, so a compromised or merely careless third-party build
// could read it from its own environment and upload as the user.
//
// The client never passes the token to a child for any other reason — ccusage
// prices usage from its own catalogue and has no use for it — so the fix is to
// strip credentials from the child environment rather than to add a new channel.
//
// TOKENBOARD_PAIRING_CODE is included for the same reason: it is a short-lived
// credential that redeems a device, and nothing ccusage does needs it.
//
// TOKENBOARD_RELEASE_BASE_URL can carry `user:token@host` — install-collector
// documents exactly that shape for a private feed — so it is scrubbed too. The
// client reads it itself when updating; the child never has a use for it.
//
// TOKENBOARD_REPO_URL is the same shape for a private checkout mirror. The
// collector has no use for it either: only the skill's install and upgrade
// steps consume it, and they do so in their own process.
//
// TOKENBOARD_ARCHIVE_URL can carry a signed-token query parameter for a private
// release archive. The skill reads it itself to fetch the archive; a child it
// downloads and runs has no use for it, so it is scrubbed like the feed URLs.
var credentialEnvKeys = map[string]bool{
	"TOKENBOARD_UPLOAD_TOKEN":     true,
	"TOKENBOARD_PAIRING_CODE":     true,
	"TOKENBOARD_RELEASE_BASE_URL": true,
	"TOKENBOARD_REPO_URL":         true,
	"TOKENBOARD_ARCHIVE_URL":      true,
}

// ScrubCredentialEnv returns env with credential-bearing entries removed. A nil
// or empty env means "inherit the process environment", which is what
// exec.Cmd does; that inherited environment is the one that carries the token,
// so it is materialized here and scrubbed rather than left implicit.
//
// Exported because selfupdate probes a freshly downloaded binary the same way:
// any locally installed third-party executable must see the same scrubbed
// environment, and one list is what keeps the two from drifting apart.
func ScrubCredentialEnv(env []string) []string {
	source := env
	if len(source) == 0 {
		source = os.Environ()
	}
	out := make([]string, 0, len(source))
	for _, entry := range source {
		name, _, _ := strings.Cut(entry, "=")
		if isCredentialEnvKey(name) {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// isCredentialEnvKey matches the canonical spelling first, then falls back to a
// case-insensitive comparison. Windows environment names are case-insensitive:
// a credential exported as `Tokenboard_Upload_Token` is still the value the
// process reads there, but an exact-name scrub would pass it to child
// processes. Matching case-insensitively on every platform is deliberate — the
// five names are distinctive enough that an unrelated POSIX variable would not
// collide — and keeps one code path testable everywhere.
func isCredentialEnvKey(name string) bool {
	if credentialEnvKeys[name] {
		return true
	}
	for key := range credentialEnvKeys {
		if strings.EqualFold(key, name) {
			return true
		}
	}
	return false
}
