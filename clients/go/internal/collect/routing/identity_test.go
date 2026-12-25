package routing_test

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/adapters/claude"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

func TestExactIdentityShapes(t *testing.T) {
	// A request id fixes the call, so neither the session nor the timestamp is
	// part of the identity (dedupe.go:276-285).
	if got := routing.ExactIdentity("msg_1", "req_1", "sess", 0); got != "msg_1\x00req_1" {
		t.Fatalf("with a request id: got %q", got)
	}
	if got := routing.ExactIdentity("other", "req_1", "sess", 123); got != "other\x00req_1" {
		t.Fatalf("with a request id and a non-Anthropic message id: got %q", got)
	}
	// Without a request id the session id takes its place, and an Anthropic
	// message id needs no timestamp because it is already unique per response.
	if got := routing.ExactIdentity("msg_1", "", "sess", 123); got != "msg_1\x00sess" {
		t.Fatalf("msg_ prefix without a request id: got %q", got)
	}
	// A placeholder id that a gateway reuses for every response only identifies
	// one call together with the event timestamp.
	if got := routing.ExactIdentity("other", "", "sess", 123); got != "other\x00sess\x00123" {
		t.Fatalf("non-Anthropic id without a request id: got %q", got)
	}
	// Zero and negative timestamps stay distinguishable from each other and
	// from a missing component.
	if got := routing.ExactIdentity("uuid", "", "sess", 0); got != "uuid\x00sess\x000" {
		t.Fatalf("zero timestamp: got %q", got)
	}
	if got := routing.ExactIdentity("uuid", "", "sess", -1); got != "uuid\x00sess\x00-1" {
		t.Fatalf("negative timestamp: got %q", got)
	}
	// Plain ids (no NUL inside a component) never serialize to the same string:
	// the separator cannot appear in a real id, so no field tuple can be shifted
	// into another.
	seen := map[string]string{}
	for _, tuple := range []struct {
		messageID, requestID, sessionID string
		timestampMs                     int64
	}{
		// An Anthropic id with a request id and one without are two different
		// calls, even though both name the same message.
		{"msg_1", "", "sess", 1},
		{"msg_1", "", "sess-2", 1},
		{"msg_1", "req_1", "sess", 1},
		{"msg_1", "req_2", "sess", 1},
		{"msg_2", "", "sess", 1},
		{"other", "", "sess", 1},
		{"other", "", "sess", 2},
		{"other", "", "sess-2", 1},
		{"other", "req_1", "sess", 1},
		{"other", "req_2", "sess", 1},
	} {
		identity := routing.ExactIdentity(tuple.messageID, tuple.requestID, tuple.sessionID, tuple.timestampMs)
		label := fmt.Sprintf("%+v", tuple)
		if previous, ok := seen[identity]; ok {
			t.Fatalf("%s and %s both produced %q", previous, label, identity)
		}
		seen[identity] = label
	}
	// An Anthropic id is unique per response, so the timestamp stays out of the
	// identity; a placeholder id keeps it.
	if routing.ExactIdentity("msg_a", "", "s", 1) != routing.ExactIdentity("msg_a", "", "s", 2) {
		t.Fatal("an Anthropic id must ignore the timestamp")
	}
	if routing.ExactIdentity("x", "", "s", 1) == routing.ExactIdentity("x", "", "s", 2) {
		t.Fatal("a placeholder id with another timestamp is another call")
	}
	// An entry with no message id has no identity at all: dedupe appends such a
	// line unindexed, so nothing about it can be remembered per call.
	if got := routing.ExactIdentity("", "req_1", "sess", 5); got != "" {
		t.Fatalf("empty message id: got %q, want the empty string", got)
	}
	if got := routing.ExactIdentity("", "", "sess", 5); got != "" {
		t.Fatalf("empty message id without a request id: got %q, want the empty string", got)
	}
}

func TestIsAnthropicMessageID(t *testing.T) {
	tests := []struct {
		messageID string
		want      bool
	}{
		{"msg_01ABC", true},
		{"msg_", true},
		{"msg_bdrk_01ABC", true},
		{"", false},
		{"msg", false},
		{"MSG_01ABC", false},
		{" a_msg_01", false},
		{"uuid-9d1c", false},
	}
	for _, tc := range tests {
		if got := routing.IsAnthropicMessageID(tc.messageID); got != tc.want {
			t.Errorf("IsAnthropicMessageID(%q) = %v, want %v", tc.messageID, got, tc.want)
		}
	}
}

// identityEntry is one dedupe input described only by the fields the exact
// identity is built from. The session id follows the dedupe rule: the serialized
// sessionId when the line carried one, otherwise the id derived from the path
// (dedupe.go:301-306), so identity() resolves it the way a caller must.
type identityEntry struct {
	messageID   string
	requestID   string
	sessionID   string
	pathSession string
	timestampMs int64
}

func (e identityEntry) session() string {
	if e.sessionID != "" {
		return e.sessionID
	}
	return e.pathSession
}

func (e identityEntry) identity() string {
	return routing.ExactIdentity(e.messageID, e.requestID, e.session(), e.timestampMs)
}

func (e identityEntry) entry() claude.Entry {
	return claude.Entry{
		MessageID:     e.messageID,
		RequestID:     e.requestID,
		SessionID:     e.sessionID,
		PathSessionID: e.pathSession,
		Timestamp:     time.UnixMilli(e.timestampMs).UTC(),
		Model:         "claude-fable-5",
	}
}

func dedupeSurvivors(t *testing.T, mode claude.DedupeMode, entries ...identityEntry) int {
	t.Helper()
	dedupe := claude.NewDedupe(mode)
	for _, e := range entries {
		dedupe.Add(e.entry())
	}
	return len(dedupe.Entries())
}

// TestExactIdentityMatchesDedupeExactKey pins the routing identity against the
// dedupe key it must reproduce. claude.exactKey is package-private and routing
// must not import the adapter (claude will import routing, so the other
// direction would be an import cycle), so the equivalence is pinned by behavior:
// every pair of non-sidechain entries that dedupe folds into one survivor must
// carry the same identity, and every pair dedupe keeps apart must carry
// different ones. Both chains run the same index, so the check is repeated for
// each DedupeMode.
func TestExactIdentityMatchesDedupeExactKey(t *testing.T) {
	tests := []struct {
		name     string
		a, b     identityEntry
		wantSame bool
	}{
		{
			name:     "the same call seen twice",
			a:        identityEntry{messageID: "msg_a", requestID: "req_1", sessionID: "sess", timestampMs: 1000},
			b:        identityEntry{messageID: "msg_a", requestID: "req_1", sessionID: "sess", timestampMs: 2000},
			wantSame: true,
		},
		{
			name:     "a requestless replay of an Anthropic response",
			a:        identityEntry{messageID: "msg_a", sessionID: "sess", timestampMs: 1000},
			b:        identityEntry{messageID: "msg_a", sessionID: "sess", timestampMs: 2000},
			wantSame: true,
		},
		{
			name:     "the same placeholder id at one timestamp",
			a:        identityEntry{messageID: "placeholder", sessionID: "sess", timestampMs: 1000},
			b:        identityEntry{messageID: "placeholder", sessionID: "sess", timestampMs: 1000},
			wantSame: true,
		},
		{
			name:     "a session id taken from the file path",
			a:        identityEntry{messageID: "msg_a", pathSession: "path-sess", timestampMs: 1000},
			b:        identityEntry{messageID: "msg_a", sessionID: "path-sess", timestampMs: 2000},
			wantSame: true,
		},
		{
			name: "a placeholder id reused across timestamps",
			a:    identityEntry{messageID: "placeholder", sessionID: "sess", timestampMs: 1000},
			b:    identityEntry{messageID: "placeholder", sessionID: "sess", timestampMs: 2000},
		},
		{
			name: "one response in two sessions",
			a:    identityEntry{messageID: "msg_a", sessionID: "sess-1", timestampMs: 1000},
			b:    identityEntry{messageID: "msg_a", sessionID: "sess-2", timestampMs: 1000},
		},
		{
			name: "one message answering two requests",
			a:    identityEntry{messageID: "msg_a", requestID: "req_1", sessionID: "sess", timestampMs: 1000},
			b:    identityEntry{messageID: "msg_a", requestID: "req_2", sessionID: "sess", timestampMs: 1000},
		},
		{
			name: "a request id appearing with another message id",
			a:    identityEntry{messageID: "msg_a", requestID: "req_1", sessionID: "sess", timestampMs: 1000},
			b:    identityEntry{messageID: "msg_b", requestID: "req_1", sessionID: "sess", timestampMs: 1000},
		},
		{
			name: "another message entirely",
			a:    identityEntry{messageID: "msg_a", sessionID: "sess", timestampMs: 1000},
			b:    identityEntry{messageID: "msg_b", sessionID: "sess", timestampMs: 1000},
		},
	}

	modes := []struct {
		name string
		mode claude.DedupeMode
	}{
		{"daily", claude.DedupeDaily},
		{"entry", claude.DedupeEntry},
	}
	for _, tc := range tests {
		for _, m := range modes {
			sameIdentity := tc.a.identity() == tc.b.identity()
			if sameIdentity != tc.wantSame {
				t.Errorf("%s/%s: identity equality = %v, want %v (%q vs %q)",
					m.name, tc.name, sameIdentity, tc.wantSame, tc.a.identity(), tc.b.identity())
				continue
			}
			wantSurvivors := 2
			if tc.wantSame {
				wantSurvivors = 1
			}
			if got := dedupeSurvivors(t, m.mode, tc.a, tc.b); got != wantSurvivors {
				t.Errorf("%s/%s: dedupe kept %d survivors, want %d", m.name, tc.name, got, wantSurvivors)
			}
		}
	}
}

// TestDedupeClassIsWiderThanIdentity records the one direction the identity does
// not decide: the daily chain folds a sidechain replay that carries a fresh
// request id into its parent, so two different identities share a class. A
// rename is therefore decided per class and stored per member identity, never by
// comparing identities alone.
func TestDedupeClassIsWiderThanIdentity(t *testing.T) {
	parent := identityEntry{messageID: "msg_a", sessionID: "sess", timestampMs: 1000}
	replay := identityEntry{messageID: "msg_a", requestID: "req_2", sessionID: "sess", timestampMs: 2000}
	if parent.identity() == replay.identity() {
		t.Fatalf("expected different identities, both %q", parent.identity())
	}
	replayEntry := replay.entry()
	replayEntry.Sidechain = true

	dedupe := claude.NewDedupe(claude.DedupeDaily)
	dedupe.Add(parent.entry())
	dedupe.Add(replayEntry)
	if got := len(dedupe.Entries()); got != 1 {
		t.Fatalf("daily dedupe kept %d survivors, want the replay folded into its parent", got)
	}
}

func TestExactIdentityWithoutMessageIDIsNotIndexed(t *testing.T) {
	a := identityEntry{requestID: "req_1", sessionID: "sess", timestampMs: 1000}
	b := identityEntry{requestID: "req_1", sessionID: "sess", timestampMs: 1000}
	if got := a.identity(); got != "" {
		t.Fatalf("identity for an empty message id = %q, want the empty string", got)
	}
	// Dedupe appends a message-id-less line unindexed, so it never shares a
	// class with anything and has no name to remember.
	if got := dedupeSurvivors(t, claude.DedupeDaily, a, b); got != 2 {
		t.Fatalf("dedupe kept %d survivors, want 2 for lines with no message id", got)
	}
}

func TestValidModelName(t *testing.T) {
	long := strings.Repeat("a", contract.MaxUsageModelNameLength)
	overLong := long + "a"
	cjk := strings.Repeat("模", contract.MaxUsageModelNameLength)
	cjkOverLong := cjk + "模"
	// Astral characters are two UTF-16 units each, which is what Zod's
	// .max(160) counts, so 80 of them fill the bound and 81 break it.
	emoji := strings.Repeat("\U0001F600", contract.MaxUsageModelNameLength/2)
	emojiOverLong := emoji + "\U0001F600"

	tests := []struct {
		name  string
		model string
		// valid is routing's verdict; contractAccepts is the wire schema's, so
		// the table shows where routing is deliberately stricter.
		valid           bool
		contractAccepts bool
	}{
		{name: "plain id", model: "deepseek-v4.1-flash", valid: true, contractAccepts: true},
		{name: "deployment path with punctuation", model: "us.anthropic.claude-sonnet-4:5 [1m]", valid: true, contractAccepts: true},
		{name: "non-ascii letters", model: "模型-flash", valid: true, contractAccepts: true},
		{name: "surrounded by spaces", model: "  claude-fable-5  ", valid: true, contractAccepts: true},
		{name: "exactly at the bound", model: long, valid: true, contractAccepts: true},
		// The bound is judged on the trimmed name, so padding a ledger stored does
		// not by itself turn an otherwise legal name into a whole-source failure.
		// The wire schema counts the padded spelling and refuses it, which is exactly
		// why the validator hands back the trimmed name it judged.
		{name: "padded at the bound", model: " \t" + long + "\n", valid: true, contractAccepts: false},
		{name: "one over the bound", model: overLong, valid: false, contractAccepts: false},
		{name: "padded over the bound", model: " " + overLong + " ", valid: false, contractAccepts: false},
		{name: "non-ascii at the bound", model: cjk, valid: true, contractAccepts: true},
		{name: "non-ascii over the bound", model: cjkOverLong, valid: false, contractAccepts: false},
		{name: "astral at the bound", model: emoji, valid: true, contractAccepts: true},
		{name: "astral over the bound", model: emojiOverLong, valid: false, contractAccepts: false},
		{name: "empty", model: "", contractAccepts: false},
		{name: "whitespace only", model: " \t\n ", valid: false, contractAccepts: true},
		{name: "interior newline", model: "claude\nfable", valid: false, contractAccepts: true},
		{name: "interior tab", model: "claude\tfable", valid: false, contractAccepts: true},
		{name: "nul byte", model: "claude\x00fable", valid: false, contractAccepts: true},
		{name: "delete", model: "claude\x7ffable", valid: false, contractAccepts: true},
		{name: "c1 control", model: "claude\u0085fable", valid: false, contractAccepts: true},
		{name: "line separator", model: "claude\u2028fable", valid: false, contractAccepts: true},
		{name: "paragraph separator", model: "claude\u2029fable", valid: false, contractAccepts: true},
	}
	for _, tc := range tests {
		trimmed, ok := routing.ValidModelName(tc.model)
		if ok != tc.valid {
			t.Errorf("ValidModelName(%q) accepted = %v, want %v", tc.model, ok, tc.valid)
		}
		// The name the predicate judged is the name it hands back, so a caller
		// cannot store one spelling while another was validated.
		wantTrimmed := ""
		if tc.valid {
			wantTrimmed = strings.TrimSpace(tc.model)
		}
		if trimmed != wantTrimmed {
			t.Errorf("ValidModelName(%q) = (%q, %v), want (%q, %v)",
				tc.model, trimmed, ok, wantTrimmed, tc.valid)
		}
		accepted := snapshotPriced(tc.model).Validate() == nil
		if accepted != tc.contractAccepts {
			t.Errorf("contract accepts %q = %v, want %v", tc.model, accepted, tc.contractAccepts)
		}
		if !ok {
			continue
		}
		// The value the validator returns is the value the upload path stores, so it
		// has to satisfy the wire schema on its own, not merely alongside the input.
		if err := snapshotPriced(trimmed).Validate(); err != nil {
			t.Errorf("ValidModelName returned %q for %q, which the upload contract rejects: %v",
				trimmed, tc.model, err)
		}
	}
}

// snapshotPriced is a snapshot that differs from a valid one only in its model name,
// so Validate's verdict on it is the wire schema's verdict on that name.
func snapshotPriced(model string) contract.Snapshot {
	return contract.Snapshot{
		Source:      contract.SourceClaudeCode,
		UsageDate:   "2026-12-20",
		Timezone:    "UTC",
		Model:       model,
		InputTokens: 1,
		TotalTokens: 1,
		CollectedAt: "2026-12-20T00:00:00Z",
	}
}

func TestIsGroupNameMatchesTheGatewayContract(t *testing.T) {
	// magpie spells the two namespaces exactly this way, with the trailing slash
	// part of the namespace: internal/provider/group.go:43 and
	// internal/provider/autoref.go:36.
	grouped := []string{"group/auto-dfmodel", "auto/efficient", "group/", "auto/", "group/a/b", "auto/deep/nested"}
	for _, name := range grouped {
		if !routing.IsGroupName(name) {
			t.Errorf("%q should read as a group or auto route name", name)
		}
	}
	// Anything outside those two namespaces stays a plain model name, so a wider or
	// narrower set cannot slip in unnoticed.
	plain := []string{
		"group", "auto", "groupd/x", "auto-x", "Group/auto", "Auto/", " claude-fable-5",
		"claude-fable-5", "", "x/group/", "members/auto", "route/x", "pool/deep",
		"swarm/fast", "vendor/model", "group-x/y", "auto-y", "groups/deep", "automatic/x",
	}
	for _, name := range plain {
		if routing.IsGroupName(name) {
			t.Errorf("%q should not read as a group or auto route name", name)
		}
	}
}

// TestExactIdentityEscapesEmbeddedNUL guards round 38 T-A F5: message/request/
// session ids come from local JSONL (external input, JSON allows \u0000), and the
// raw NUL join was not injective once a component could carry one. Two distinct
// tuples could collapse onto the same state key and cross-contaminate decisions.
//
// The scheme escapes only when a component contains NUL, so every historical key
// over ordinary ids is byte-identical; escaped mode is marked with a leading
// "%" and escapes % -> %25, then NUL -> %00, making escaped output disjoint from
// raw output for any component set.
func TestExactIdentityEscapesEmbeddedNUL(t *testing.T) {
	t.Run("different tuples that raw-concatenate identically stay distinct", func(t *testing.T) {
		cases := []struct {
			name  string
			left  [4]any // messageID, requestID, sessionID, timestampMs
			right [4]any
		}{
			{
				name:  "NUL shifted from message id into request id",
				left:  [4]any{"msg_a\x00", "req_b", "sess", int64(7)},
				right: [4]any{"msg_a", "req_b", "sess", int64(7)},
			},
			{
				name:  "NUL shifted from request id into session id",
				left:  [4]any{"msg_a", "req_b\x00sess", "", int64(7)},
				right: [4]any{"msg_a", "req_b", "sess", int64(7)},
			},
			{
				name:  "NUL moved across a three-component placeholder tuple",
				left:  [4]any{"uuid\x00sess", "", "sess", int64(7)},
				right: [4]any{"uuid", "", "sess", int64(7)},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				build := func(tuple [4]any) string {
					return routing.ExactIdentity(
						tuple[0].(string), tuple[1].(string), tuple[2].(string), tuple[3].(int64))
				}
				left, right := build(tc.left), build(tc.right)
				// Both tuples must be distinct inputs and at least one must carry a
				// NUL inside a component; the escaped branch still uses \x00 between
				// components, so only raw-concat equality is the failure here.
				if tc.left == tc.right {
					t.Fatalf("test setup: identical component tuples")
				}
				if left == right {
					t.Fatalf("distinct tuples collapsed into %q", left)
				}
			})
		}
	})

	t.Run("cross-boundary pair: raw literal %00 cannot impersonate escaped NUL", func(t *testing.T) {
		// A normal tuple whose session id literally contains the characters "%00"
		// must not equal a NUL-bearing tuple escaped into the same text.
		// Put the literal %00 in the *next* component: without %-escaping, the
		// previous component's NUL becomes %00 right before it, so the two
		// tuples raw-concatenate into the same string across the boundary.
		raw := routing.ExactIdentity("msg_a", "req_b%00", "sess", 7)
		escaped := routing.ExactIdentity("msg_a\x00", "req_b", "sess", 7)
		if raw == escaped {
			t.Fatalf("escaped NUL collided with a literal %%00 component: %q", raw)
		}
		if !strings.HasPrefix(escaped, "%") {
			t.Errorf("escaped output needs the mode marker: %q", escaped)
		}
		if !strings.Contains(escaped, "%00") || !strings.Contains(escaped, "\x00") {
			t.Errorf("escaped output should carry an escaped NUL plus raw component separators: %q", escaped)
		}
		if strings.Count(escaped, "\x00") != strings.Count(escaped[1:], "\x00") || strings.Contains(escaped[1:], "\x00\x00") {
			t.Errorf("escaped output has a missing or extra component separator: %q", escaped)
		}
		if strings.Contains(escaped[1:], "%00") && escaped[1:] != "msg_a%00\x00req_b" {
			// %00 in the escaped body may only come from an actual NUL, not a
			// literal '%' that failed to escape to %25.
			t.Errorf("a literal %% leaked across the escape boundary: %q", escaped)
		}

		// The symmetric direction: one escaped tuple must not impersonate another
		// escaped tuple whose literal '%' differs from an embedded NUL.
		first := routing.ExactIdentity("msg_a\x00", "req_b", "sess", 7)
		second := routing.ExactIdentity("msg_a", "req_b%00", "sess", 7)
		if first == second {
			t.Fatalf("escaped NUL and literal %%00 tuple collided: %q", first)
		}

		// Inside the escaped branch, "%00" may only stand for a real NUL: two
		// tuples whose literal %00 sits on opposite sides of the embedded NUL
		// differ exactly when the escape also covers the "%".
		left := routing.ExactIdentity("a%00b", "c\x00d", "sess", 7)
		right := routing.ExactIdentity("a\x00b", "c%00d", "sess", 7)
		if left == right {
			t.Fatalf("literal %%00 and escaped NUL swapped sides into %q", left)
		}

		// The marker itself must stay a branch fingerprint: a plain tuple whose
		// FIRST component starts with "%" would otherwise raw-print exactly the
		// string an escaped tuple begins with (re-review round 3 finding 2).
		marked := routing.ExactIdentity("%a", "b%00c", "sess", 7)
		clean := routing.ExactIdentity("a", "b\x00c", "sess", 7)
		if marked == clean {
			t.Fatalf("a %%-leading plain component impersonated the escaped branch: %q", marked)
		}
		if !strings.HasPrefix(marked, "%") {
			t.Errorf("%%-leading first component must route to the escaped branch: %q", marked)
		}
		if marked == "%a\x00b%00c" {
			t.Errorf("the %%-leading component was not escaped, leaving the collision string: %q", marked)
		}
	})

	t.Run("normal data keys stay byte-identical", func(t *testing.T) {
		for _, tc := range []struct {
			messageID, requestID, sessionID string
			timestampMs                     int64
			want                            string
		}{
			{"msg_1", "req_1", "sess", 0, "msg_1\x00req_1"},
			{"msg_1", "", "sess", 123, "msg_1\x00sess"},
			{"other", "", "sess", 123, "other\x00sess\x00123"},
			{"uuid", "", "sess", -1, "uuid\x00sess\x00-1"},
			{"msg_pct%00", "", "sess", 0, "msg_pct%00\x00sess"},
		} {
			if got := routing.ExactIdentity(tc.messageID, tc.requestID, tc.sessionID, tc.timestampMs); got != tc.want {
				t.Errorf("ExactIdentity(%q, %q, %q, %d) = %q, want historical %q",
					tc.messageID, tc.requestID, tc.sessionID, tc.timestampMs, got, tc.want)
			}
		}
	})
}
