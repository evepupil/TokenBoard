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
// stored as a JSON object key in the routing state file.
//
// Components are joined with identitySeparator unless one carries a NUL. Normal
// ids are joined byte-for-byte as before, so keys already in routing.json stay
// reproducible. When any component contains a NUL, escapedIdentity takes over:
// the output starts with identityEscapedPrefix (a leading "%"), then every
// component escapes % -> %25 and NUL -> %00 (in that order) before the same
// separator is inserted. The leading "%" makes the escaped branch disjoint
// from the raw branch, because a normal message id beginning with "%" still
// emits that "%" raw followed by identitySeparator ("%\x00..."), never
// "%" plus an escaped body; and escaping "%" inside the escaped branch keeps
// its "%00" sequences traceable solely to actual NULs. No component tuple can
// then collide across the two branches or within the escaped one.
const identitySeparator = "\x00"

// identityEscapedPrefix marks an escaped exact identity. It is "%" so it can
// never begin a raw identity's first component that already contains NUL:
// raw identities with a normal leading "%" keep the separator in second place.
const identityEscapedPrefix = "%"

// escapedIdentity builds the NUL-safe exact identity for one component tuple.
func escapedIdentity(components ...string) string {
	var out strings.Builder
	out.WriteString(identityEscapedPrefix)
	for i, component := range components {
		if i > 0 {
			out.WriteString(identitySeparator)
		}
		// "%" first, then NUL: the resulting "%00" can only come from a real
		// NUL, and a literal "%00" in the input becomes "%2500".
		escaped := strings.ReplaceAll(component, "%", "%25")
		escaped = strings.ReplaceAll(escaped, "\x00", "%00")
		out.WriteString(escaped)
	}
	return out.String()
}

// hasIdentityNUL reports whether any exact-identity component carries a NUL.
func hasIdentityNUL(components ...string) bool {
	for _, component := range components {
		if strings.ContainsRune(component, '\x00') {
			return true
		}
	}
	return false
}

// The namespaces a gateway uses for a routed group rather than a single model:
// magpie writes `group/<id>` for an explicit group and `auto/<id>` for its
// auto-route member (magpie internal/provider/group.go:43,
// internal/provider/autoref.go:36). The trailing slash is part of the namespace.
const (
	groupNamespace = "group/"
	autoNamespace  = "auto/"
)

// IsGroupName reports whether a model name sits in one of the gateway's routed
// namespaces. Such a name never describes the model that actually answered, so the
// rename rule for it skips the same-price no-op and goes straight to the rename
// (spec L96, L92's prefix exception). The namespaces are constants rather than an
// exported slice so no caller can widen or reorder them, and the predicate is the
// single definition every call site shares.
func IsGroupName(name string) bool {
	return strings.HasPrefix(name, groupNamespace) || strings.HasPrefix(name, autoNamespace)
}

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
		if hasIdentityNUL(messageID, requestID) {
			return escapedIdentity(messageID, requestID)
		}
		return messageID + identitySeparator + requestID
	}
	components := []string{messageID, sessionID}
	if !IsAnthropicMessageID(messageID) {
		components = append(components, strconv.FormatInt(timestampMs, 10))
	}
	if hasIdentityNUL(components...) {
		return escapedIdentity(components...)
	}
	return strings.Join(components, identitySeparator)
}

// IdentityMessageID recovers the message id an ExactIdentity was built from.
// The message id is always the leading component, so a caller that has only the
// identity (a resolved class's MemberIdentities, a decision key) can still ask
// which ledger row it came from. An empty identity has no message id. For an
// escaped identity (round 38 I) the leading component is the "%" marker plus the
// escaped id: a NUL-bearing message id can never equal a real ledger response
// id, so it correctly stops matching instead of silently joining on the cut.
func IdentityMessageID(identity string) string {
	if identity == "" {
		return ""
	}
	mid, _, _ := strings.Cut(identity, identitySeparator)
	return mid
}

// IsAnthropicMessageID reports whether an id is a real Anthropic response id
// rather than a placeholder a gateway reuses. It is the same predicate as
// adapters/claude/dedupe.go:294 (is_anthropic_message_id, ccusage lib.rs:373-375);
// routing carries its own copy because it must not import the adapter, and
// TestExactIdentityMatchesDedupeExactKey pins the two against dedupe behavior.
func IsAnthropicMessageID(messageID string) bool {
	return strings.HasPrefix(messageID, "msg_")
}

// ValidModelName checks a name read out of a gateway ledger and returns the value
// to store, so the judged spelling and the kept spelling are the same string by
// construction rather than by convention: the caller assigns the result instead of
// re-deriving it.
//
// The bound is the wire schema's 1..160 UTF-16 units (contract.MaxUsageModelNameLength,
// what usage-core's usageModelSchema counts), applied to the trimmed name. Failing it
// is not one rejected row but a whole-source error, which is why the check runs before
// indexing: the full chain returns the error out of the entry walk
// (sessionusage/sessionusage.go:166-168) and the hook chain does the same
// (sessionfile/parser.go:196-198). One bad ledger name therefore drops claude-code for
// the whole round, which is what `name-invalid` at the index is there to prevent.
//
// On top of the wire bound it rejects control characters and the Unicode line and
// paragraph separators. That part is this design's own guard rather than the
// schema's: these names reach SVG, JSON, CSV and daily-report text, and one embedded
// newline forges a line in the sync log. The character set matches the repo's
// existing sanitizer (cli/cli.go sanitizeLogValue), so a name that passes here also
// prints verbatim wherever it lands.
func ValidModelName(name string) (string, bool) {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" {
		return "", false
	}
	if contract.UTF16Length(trimmed) > contract.MaxUsageModelNameLength {
		return "", false
	}
	for _, character := range trimmed {
		if unicode.IsControl(character) || character == '\u2028' || character == '\u2029' {
			return "", false
		}
	}
	return trimmed, true
}
