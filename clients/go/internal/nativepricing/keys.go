package nativepricing

import "strings"

// The exact-only escape upstream v20.1.3 added to its pricing resolver
// (rust/crates/ccusage-core/src/pricing/keys.rs; see ../../THIRD_PARTY_NOTICES.md).
//
// ccusage v20.1.3 rewrote pricing.rs into a pricing/ module directory and let
// an exact-only key keep answering a name that key still names with a
// price-neutral suffix - a release date, a reasoning-effort level, a "[1m]"
// block, a deployment revision, or a family word such as claude's "thinking"
// (pricing/keys.rs:44 names_pricing_key, pricing/resolve.rs:942). The corpus
// here is the ccusage 20.0.33 snapshot, but the catalogue gate mirrors the
// 20.1.3 rule: without the escape a dated or effort-level spelling of a
// stamped id would lose the price it had before the gate existed.

// priceNeutralSuffixWords mirrors PRICE_NEUTRAL_SUFFIX_WORDS
// (pricing/data.rs:197): a reasoning-effort level selects how a listed model
// runs, "latest"/"default" selects which snapshot answers, and OpenRouter's
// :beta variant routes to the same listing - all bill at that model's rates.
// Any other word after a listed id names a different model.
var priceNeutralSuffixWords = []string{
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"extra-low",
	"extra-high",
	"latest",
	"default",
	"beta",
}

// familyPriceNeutralSuffixWords mirrors FAMILY_PRICE_NEUTRAL_SUFFIX_WORDS
// (pricing/data.rs:211): vendors that bill a thinking or reasoning run as
// ordinary output tokens at the model's own rates, so the word names the same
// model only for that vendor's ids.
var familyPriceNeutralSuffixWords = []struct {
	family string
	words  []string
}{
	{"claude-", []string{"thinking"}},
	{"gemini-", []string{"thinking"}},
	{"deepseek-", []string{"thinking"}},
	{"glm-", []string{"thinking"}},
	{"grok-", []string{"non-reasoning", "reasoning"}},
	{"kimi-", []string{"thinking"}},
	{"mistral-", []string{"thinking"}},
	{"qwen4-max", []string{"thinking"}},
	{"qwen3.8-max", []string{"thinking"}},
	{"qwen3.7-max", []string{"thinking"}},
	{"qwen3.6-max", []string{"thinking"}},
	{"qwen3-max", []string{"thinking"}},
	{"qwen3.7-plus", []string{"thinking"}},
	{"qwen3.6-plus", []string{"thinking"}},
	{"qwen3.5-plus", []string{"thinking"}},
	{"qwen3.8-flash", []string{"thinking"}},
	{"qwen3.7-flash", []string{"thinking"}},
	{"qwen3.6-flash", []string{"thinking"}},
	{"qwen3.5-flash", []string{"thinking"}},
	{"qwen-flash", []string{"thinking"}},
	{"qwen3-vl-plus", []string{"thinking"}},
	{"qwen3-vl-flash", []string{"thinking"}},
	{"qwen3.8-27b", []string{"thinking"}},
	{"qwen3.6-35b-a3b", []string{"thinking"}},
	{"qwen3.6-27b", []string{"thinking"}},
	{"qwen3.5-397b-a17b", []string{"thinking"}},
	{"qwen3.5-122b-a10b", []string{"thinking"}},
	{"qwen3.5-35b-a3b", []string{"thinking"}},
	{"qwen3.5-27b", []string{"thinking"}},
	{"qwen3-32b", []string{"thinking"}},
}

// namesPricingKey mirrors names_pricing_key (pricing/keys.rs:44): the request
// names the candidate key when the key occurs in the request at a qualifier
// boundary and only a price-neutral suffix follows it, compared both as
// written and with '.'/'@' normalized to '-'.
func namesPricingKey(candidate, model, normalizedModel string) bool {
	return containsPricingKeyNeutral(model, model, candidate, false) ||
		containsPricingKeyNeutral(normalizedModel, model, candidate, true)
}

// containsPricingKeyNeutral mirrors contains_pricing_key (pricing/keys.rs:62).
// value is the text searched (the model, or its normalized spelling); rawValue
// is always the model as written, because the qualifier byte before the match
// is read from it. normalize compares normalized bytes only, as the const
// generic does upstream.
//
// The occurrences are the non-overlapping ones str::match_indices yields, and
// the family vocabulary is only read once an occurrence has to be judged:
// most candidates do not occur in the request at all, and the request is
// scanned once per candidate.
func containsPricingKeyNeutral(value, rawValue, key string, normalize bool) bool {
	searchKey := key
	if normalize {
		searchKey = normalizePricingKey(key)
	}
	if len(searchKey) == 0 {
		// An empty key names nothing here. Upstream v20.1.3 would walk the
		// value one character at a time and judge each remainder, and for some
		// values (a "-high" remainder) that comes out true; no corpus key is
		// empty, and an unbounded scan is not worth the divergence.
		return false
	}
	var family []string
	familyKnown := false
	for start := 0; start+len(searchKey) <= len(value); {
		offset := strings.Index(value[start:], searchKey)
		if offset < 0 {
			return false
		}
		index := start + offset
		start = index + len(searchKey)
		if index > 0 && !isQualifierEnd(rawValue[index-1]) {
			continue
		}
		if !familyKnown {
			family = familyWords(key)
			familyKnown = true
		}
		if isPriceNeutralSuffix(value[index+len(searchKey):], family) {
			return true
		}
	}
	return false
}

// isQualifierEnd mirrors is_qualifier_end (pricing/keys.rs:117): a byte that
// ends a provider or host qualifier in front of the key. '-' and '_' keep the
// qualifier glued to an id, so they do not end one.
func isQualifierEnd(char byte) bool {
	return !isASCIIAlphanumeric(char) && char != '-' && char != '_'
}

// startsPriceNeutralSuffix mirrors starts_price_neutral_suffix
// (pricing/keys.rs:121): the bytes that open a price-neutral suffix.
func startsPriceNeutralSuffix(char byte) bool {
	switch char {
	case '[', '-', '.', '_', ':', '@':
		return true
	}
	return false
}

// isPriceNeutralSuffix mirrors is_price_neutral_suffix (pricing/keys.rs:125):
// the suffix is a run of separator-led pieces - a "[...]" block, a release
// date, a deployment revision, or a price-neutral word - and nothing else.
func isPriceNeutralSuffix(suffix string, family []string) bool {
	rest := suffix
	for len(rest) > 0 {
		separator := rest[0]
		if separator == '[' {
			end := strings.IndexByte(rest, ']')
			if end < 0 {
				return false
			}
			rest = rest[end+1:]
			continue
		}
		if !startsPriceNeutralSuffix(separator) {
			return false
		}
		body := rest[1:]
		wordLen := asciiAlphanumericPrefixLen(body)
		word := body[:wordLen]
		after := body[wordLen:]
		if next, ok := dateSuffixEnd(word, after); ok {
			rest = next
			continue
		}
		if next, ok := deploymentRevisionEnd(word, after); ok {
			rest = next
			continue
		}
		if next, ok := priceNeutralWordEnd(body, family); ok {
			rest = next
			continue
		}
		return false
	}
	return true
}

// dateSuffixEnd mirrors date_suffix_end (pricing/keys.rs:192): an eight-digit
// run is a release date (YYYYMMDD), and a four-digit year followed by -MM-DD
// is the same date written out.
func dateSuffixEnd(word, after string) (string, bool) {
	if isDigitsOfLength(word, modelDateSuffixDigits) {
		return after, true
	}
	if len(after) < 6 || after[0] != '-' || after[3] != '-' {
		return "", false
	}
	month := after[1:3]
	day := after[4:6]
	rest := after[6:]
	if !isDigitsOfLength(word, 4) || !isDigitsOfLength(month, 2) || !isDigitsOfLength(day, 2) {
		return "", false
	}
	if len(rest) > 0 && isASCIIAlphanumeric(rest[0]) {
		return "", false
	}
	return rest, true
}

// deploymentRevisionEnd mirrors deployment_revision_end (pricing/keys.rs:209):
// a "v<digits>" word followed by ":<digits>" is a deployment revision.
func deploymentRevisionEnd(word, after string) (string, bool) {
	if len(word) < 2 || word[0] != 'v' {
		return "", false
	}
	if !isAllASCIIDigits(word[1:]) {
		return "", false
	}
	if len(after) < 2 || after[0] != ':' {
		return "", false
	}
	minor := after[1:]
	digits := asciiDigitPrefixLen(minor)
	if digits == 0 {
		return "", false
	}
	return minor[digits:], true
}

// priceNeutralWordEnd mirrors price_neutral_word_end (pricing/keys.rs:178):
// rest opens with a price-neutral word from the shared list or the key's
// family, and the byte after the word is not more id text.
func priceNeutralWordEnd(rest string, family []string) (string, bool) {
	for _, word := range priceNeutralSuffixWords {
		if after, ok := stripNeutralWord(rest, word); ok {
			return after, true
		}
	}
	for _, word := range family {
		if after, ok := stripNeutralWord(rest, word); ok {
			return after, true
		}
	}
	return "", false
}

func stripNeutralWord(rest, word string) (string, bool) {
	if !strings.HasPrefix(rest, word) {
		return "", false
	}
	after := rest[len(word):]
	if len(after) > 0 && isASCIIAlphanumeric(after[0]) {
		return "", false
	}
	return after, true
}

// familyWords mirrors family_words (pricing/keys.rs:156): the key's last
// segment - or a '.'-suffix of it - names a family whose words also count as
// price-neutral for this key.
func familyWords(key string) []string {
	segment := key
	if index := strings.LastIndexByte(key, '/'); index >= 0 {
		segment = key[index+1:]
	}
	names := []string{segment}
	for index := 0; index < len(segment); index++ {
		if segment[index] == '.' {
			names = append(names, segment[index+1:])
		}
	}
	for _, entry := range familyPriceNeutralSuffixWords {
		for _, name := range names {
			if namesFamily(name, entry.family) {
				return entry.words
			}
		}
	}
	return nil
}

// namesFamily mirrors names_family (pricing/keys.rs:170): a '.' in the family
// name also matches the '-' or '.'/'@' spelling of that separator.
func namesFamily(name, family string) bool {
	if len(name) < len(family) {
		return false
	}
	for index := 0; index < len(family); index++ {
		actual := name[index]
		expected := family[index]
		if actual == expected {
			continue
		}
		if expected == '.' && (actual == '-' || actual == '.' || actual == '@') {
			continue
		}
		return false
	}
	return true
}

// isDigitsOfLength reports whether value is exactly length ASCII digits.
func isDigitsOfLength(value string, length int) bool {
	return len(value) == length && isAllASCIIDigits(value)
}

// isAllASCIIDigits reports whether every byte of value is '0'-'9' (an empty
// value passes here; callers check the length they expect).
func isAllASCIIDigits(value string) bool {
	for index := 0; index < len(value); index++ {
		if !isASCIIDigit(value[index]) {
			return false
		}
	}
	return true
}

// asciiAlphanumericPrefixLen counts the leading ASCII alphanumerics of value.
func asciiAlphanumericPrefixLen(value string) int {
	length := 0
	for length < len(value) && isASCIIAlphanumeric(value[length]) {
		length++
	}
	return length
}

// asciiDigitPrefixLen counts the leading ASCII digits of value.
func asciiDigitPrefixLen(value string) int {
	length := 0
	for length < len(value) && isASCIIDigit(value[length]) {
		length++
	}
	return length
}

// isASCIIAlphanumeric reports whether char is an ASCII letter or digit.
func isASCIIAlphanumeric(char byte) bool {
	return isASCIIDigit(char) || (char >= 'a' && char <= 'z') || (char >= 'A' && char <= 'Z')
}
