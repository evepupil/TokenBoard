// Package routing attributes a Claude request that a local routing gateway
// (magpie, CC Switch) served with a different model than the transcript records.
//
// The gateway rewrites the model name in the response back to the alias the
// agent asked for, so the transcript only ever carries the alias while the true
// member name lives in the gateway's own ledger. TokenBoard prices the alias,
// which is usually a much more expensive model, so the collector joins the two
// on the response id and renames before pricing.
//
// This package must not import adapters/claude: the adapter calls into routing to
// resolve a rename, so the other direction would close an import cycle. The
// shapes it needs from that package (the dedupe identity, the msg_ prefix rule)
// are reproduced here and pinned by an equivalence test that lives in the
// external routing_test package.
package routing

import (
	"strconv"
	"strings"
	"unicode"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// identitySeparator joins the components of an exact identity, following the
// composite-key convention the cursor layer already uses
// (sessioncursor/merge.go:55, sessionfile/parser.go:482). Unlike the dedupe key,
// which is a Go struct compared by value, this one is serialized because it is
// stored as a JSON object key in the routing state file. A NUL cannot appear in a
// message, request or session id, so no two distinct field tuples serialize to the
// same string.
const identitySeparator = "\x00"

// GroupPrefixes are the model-name namespaces a gateway uses for a routed group
// rather than a single model: magpie writes `group/<id>` for an explicit group and
// `auto/<id>` for its auto-route member (magpie internal/provider/group.go:43,
// internal/provider/autoref.go:36). A name in one of them never describes the
// model that answered, so the rename rule for it skips the same-price no-op. One
// exported list keeps the decision and the diagnostics counting the same names.
var GroupPrefixes = []string{"group/", "auto/"}

// ExactIdentity returns the canonical string that names one Claude API response,
// shaped exactly like the dedupe exact key (adapters/claude/dedupe.go:276-285):
// a request id fixes the call on its own, otherwise the session id does, and a
// message id that is not an Anthropic one needs the event timestamp because
// gateways reuse placeholder ids for every response.
//
// The caller resolves the session id the same way dedupe does - the serialized
// sessionId, falling back to the one derived from the file path
// (dedupe.go:301-306) - otherwise the two collector chains compute different
// strings for the same entry.
//
// An entry with no message id has no identity and returns "": dedupe appends such
// a line unindexed, so nothing about it can be remembered per call, and the
// rename state must not carry an empty key that every such line would share.
func ExactIdentity(messageID, requestID, sessionID string, timestampMs int64) string {
	if messageID == "" {
		return ""
	}
	if requestID != "" {
		return messageID + identitySeparator + requestID
	}
	identity := messageID + identitySeparator + sessionID
	if !IsAnthropicMessageID(messageID) {
		identity += identitySeparator + strconv.FormatInt(timestampMs, 10)
	}
	return identity
}

// IsAnthropicMessageID reports whether an id is a real Anthropic response id
// rather than a placeholder a gateway reuses. It is the same predicate as
// adapters/claude/dedupe.go:294 (is_anthropic_message_id, ccusage lib.rs:373-375);
// routing carries its own copy because it must not import the adapter, and
// TestExactIdentityMatchesDedupeExactKey pins the two against dedupe behavior.
func IsAnthropicMessageID(messageID string) bool {
	return strings.HasPrefix(messageID, "msg_")
}

// ValidModelName reports whether a name read out of a gateway ledger may be used
// as a model name. The wire schema bounds it at 1..160 UTF-16 units, which is
// what the server's Zod check counts, and an over-long or empty name is not a
// dropped row but a whole-source failure, so the guard runs before indexing.
//
// On top of the wire bound it rejects control characters and the Unicode line and
// paragraph separators. That part is this design's own guard rather than the
// schema's: these names reach SVG, JSON, CSV and daily-report text, and one
// embedded newline forges a line in the sync log. The character set matches the
// repo's existing sanitizer (cli/cli.go sanitizeLogValue), so a name that passes
// here also prints verbatim wherever it lands.
//
// The bounds are applied to the trimmed name, so a caller that accepts a name has
// to store the trimmed value; that is the value this predicate judged.
func ValidModelName(name string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return false
	}
	if contract.UTF16Length(trimmed) > contract.MaxUsageModelNameLength {
		return false
	}
	for _, character := range trimmed {
		if unicode.IsControl(character) || character == '\u2028' || character == '\u2029' {
			return false
		}
	}
	return true
}
