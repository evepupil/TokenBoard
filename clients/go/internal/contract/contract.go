// Package contract mirrors packages/usage-core: the UsageSnapshot shape, its
// fail-closed validation, and the exact serialization the server's dedup hash
// is computed over. Byte-level drift here breaks ingest dedup and burns D1
// quota, so the goldens in goldens/ are produced by the TypeScript
// implementation and must never be edited by hand (see goldens/README.md).
package contract

import (
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf16"

	// Embedded so timezone validation works on Windows and in slim containers
	// that ship no system zone database.
	_ "time/tzdata"
)

// Source is one usage origin. The string values are wire-format: they appear
// in snapshots uploaded to the server and must stay in lockstep with
// usage-core's usageSources.
type Source string

const (
	SourceClaudeCode      Source = "claude-code"
	SourceCodex           Source = "codex"
	SourceAntigravityCLI  Source = "antigravity-cli"
	SourceAntigravity     Source = "antigravity"
	SourceAntigravityIDE  Source = "antigravity-ide"
	SourceOpenCode        Source = "opencode"
	SourcePi              Source = "pi"
	SourceGrokBuild       Source = "grok-build"
	SourceDeepSeekHarness Source = "deepseek-harness"

	// The ccusage tool family: each is collected by running the same pinned
	// ccusage runtime with the tool's own subcommand. They carry the same
	// report shape, so one parameterised provider serves all twelve.
	SourceAmp       Source = "amp"
	SourceDroid     Source = "droid"
	SourceCodebuff  Source = "codebuff"
	SourceHermes    Source = "hermes"
	SourceGoose     Source = "goose"
	SourceKilo      Source = "kilo"
	SourceCopilot   Source = "copilot"
	SourceGeminiCLI Source = "gemini-cli"
	SourceKimi      Source = "kimi"
	SourceQwen      Source = "qwen"
	SourceOpenclaw  Source = "openclaw"
	SourceZcode     Source = "zcode"
)

// Correction marks snapshots whose cost was re-derived from request-level
// token counts rather than taken from the tool's own cost figure.
type Correction string

const CorrectionCodexContextPricing Correction = "codex-context-pricing"

// UsageSources is the closed set of valid sources.
var usageSources = map[Source]bool{
	SourceClaudeCode: true, SourceCodex: true,
	SourceAntigravityCLI: true, SourceAntigravity: true, SourceAntigravityIDE: true,
	SourceOpenCode: true, SourcePi: true, SourceGrokBuild: true, SourceDeepSeekHarness: true,
	SourceAmp: true, SourceDroid: true, SourceCodebuff: true, SourceHermes: true,
	SourceGoose: true, SourceKilo: true, SourceCopilot: true, SourceGeminiCLI: true,
	SourceKimi: true, SourceQwen: true, SourceOpenclaw: true, SourceZcode: true,
}

// ccusageToolCommandNames maps each ccusage-tool source to the subcommand the
// pinned runtime answers. Every source is its own subcommand except
// gemini-cli, which runs `gemini` — ccusage has no `gemini-cli` command and
// exits 2 on it, which would fail the whole source instead of reporting an
// uninstalled tool as empty.
var ccusageToolCommandNames = map[Source]string{
	SourceAmp:       "amp",
	SourceDroid:     "droid",
	SourceCodebuff:  "codebuff",
	SourceHermes:    "hermes",
	SourceGoose:     "goose",
	SourceKilo:      "kilo",
	SourceCopilot:   "copilot",
	SourceGeminiCLI: "gemini",
	SourceKimi:      "kimi",
	SourceQwen:      "qwen",
	SourceOpenclaw:  "openclaw",
	SourceZcode:     "zcode",
}

// CcusageToolCommand returns the ccusage subcommand for a ccusage-tool source.
// ok is false for every other source.
func CcusageToolCommand(source Source) (string, bool) {
	command, ok := ccusageToolCommandNames[source]
	return command, ok
}

// CcusageToolSources returns the ccusage tool family in canonical order.
func CcusageToolSources() []Source {
	out := make([]Source, 0, len(ccusageToolCommandNames))
	for _, source := range allSources {
		if _, ok := ccusageToolCommandNames[source]; ok {
			out = append(out, source)
		}
	}
	return out
}

// costUnavailableSources are the sources whose local usage records carry no
// cost figure: the three Antigravity histories and Grok Build. Deriving one
// from a pricing table would be a guess, so the collector uploads costUsd=0
// and every reporting surface labels the cost as unavailable rather than
// "$0.00".
var costUnavailableSources = map[Source]string{
	SourceAntigravityCLI: "Antigravity source costs are unavailable; costUsd must be 0",
	SourceAntigravity:    "Antigravity source costs are unavailable; costUsd must be 0",
	SourceAntigravityIDE: "Antigravity source costs are unavailable; costUsd must be 0",
	SourceGrokBuild:      "Grok Build source costs are unavailable; costUsd must be 0",
}

// Ceilings mirror usage-core. Both guard server-side int64 SUMs: one extreme
// row would abort a leaderboard statement for every tenant.
const (
	MaxSnapshotTokens  = 1_000_000_000_000
	MaxSnapshotCostUSD = 1_000_000_000

	MaxUsageTimezoneLength  = 80
	MaxUsageModelNameLength = 160
)

// Snapshot is one normalized usage record. Field names follow the wire format
// (snake_case in JSON); the Go names drop the redundant Snapshot suffix.
type Snapshot struct {
	Source        Source     `json:"source"`
	UsageDate     string     `json:"usageDate"`
	Timezone      string     `json:"timezone"`
	Model         string     `json:"model"`
	InputTokens   int64      `json:"inputTokens"`
	OutputTokens  int64      `json:"outputTokens"`
	CacheCreation int64      `json:"cacheCreationTokens"`
	CacheRead     int64      `json:"cacheReadTokens"`
	TotalTokens   int64      `json:"totalTokens"`
	CostUSD       float64    `json:"costUsd"`
	SessionCount  int64      `json:"sessionCount"`
	Correction    Correction `json:"correction,omitempty"`
	// Unpriced marks a row whose usage includes tokens the pricing tables
	// could not price; CostUSD then covers only the priced part (possibly
	// nothing), so a zero is an unknown fallback rather than a free price.
	// True-only on the wire: omitempty keeps it absent for priced and free
	// snapshots alike, so their hash payload is unchanged from before the
	// field existed.
	Unpriced    bool   `json:"unpriced,omitempty"`
	CollectedAt string `json:"collectedAt"`
}

// allSources is the ordered source list, matching usage-core's usageSources.
var allSources = []Source{
	SourceClaudeCode, SourceCodex,
	SourceAntigravityCLI, SourceAntigravity, SourceAntigravityIDE,
	SourceOpenCode, SourcePi, SourceGrokBuild, SourceDeepSeekHarness,
	SourceAmp, SourceDroid, SourceCodebuff, SourceHermes, SourceGoose, SourceKilo,
	SourceCopilot, SourceGeminiCLI, SourceKimi, SourceQwen, SourceOpenclaw, SourceZcode,
}

// AllSources returns the usage sources in their canonical order.
func AllSources() []Source {
	out := make([]Source, len(allSources))
	copy(out, allSources)
	return out
}

// IsValidSource reports whether the value is one of the closed set of usage
// sources. Callers validating untrusted payloads use it before switching on a
// source.
func IsValidSource(source string) bool {
	return usageSources[Source(source)]
}

// SnapshotKey builds the server's upsert lookup key: source, date and model
// joined by NUL. It excludes timezone and every counter by design — those
// describe the row, not its identity.
func SnapshotKey(source Source, usageDate, model string) string {
	return string(source) + "\x00" + usageDate + "\x00" + model
}

// AckGroupKey is the cursor-side grouping of a snapshot: the source, day,
// timezone and model. It is what an upload acknowledgement names, because the
// cursor keys its pending entries by that group rather than by snapshot key.
func (s Snapshot) AckGroupKey() string {
	return string(s.Source) + "\x00" + s.UsageDate + "\x00" + s.Timezone + "\x00" + s.Model
}

// HashPayload serializes the snapshot exactly as TypeScript's
// JSON.stringify({source, usageDate, ...}) does: fixed key order, no
// whitespace, shortest round-trip float form, omitted only when correction is
// unset (JSON.stringify drops undefined). encoding/json is deliberately not
// used: its float formatting and map handling are not guaranteed stable
// across Go versions, and a byte of drift here defeats server-side dedup.
func (s Snapshot) HashPayload() string {
	var b strings.Builder
	b.WriteString(`{"source":`)
	b.WriteString(QuoteJSONString(string(s.Source)))
	b.WriteString(`,"usageDate":`)
	b.WriteString(QuoteJSONString(s.UsageDate))
	b.WriteString(`,"timezone":`)
	b.WriteString(QuoteJSONString(s.Timezone))
	b.WriteString(`,"model":`)
	b.WriteString(QuoteJSONString(s.Model))
	b.WriteString(`,"inputTokens":`)
	b.WriteString(strconv.FormatInt(s.InputTokens, 10))
	b.WriteString(`,"outputTokens":`)
	b.WriteString(strconv.FormatInt(s.OutputTokens, 10))
	b.WriteString(`,"cacheCreationTokens":`)
	b.WriteString(strconv.FormatInt(s.CacheCreation, 10))
	b.WriteString(`,"cacheReadTokens":`)
	b.WriteString(strconv.FormatInt(s.CacheRead, 10))
	b.WriteString(`,"totalTokens":`)
	b.WriteString(strconv.FormatInt(s.TotalTokens, 10))
	b.WriteString(`,"costUsd":`)
	b.WriteString(FormatJSONFloat(s.CostUSD))
	b.WriteString(`,"sessionCount":`)
	b.WriteString(strconv.FormatInt(s.SessionCount, 10))
	if s.Correction != "" {
		b.WriteString(`,"correction":`)
		b.WriteString(QuoteJSONString(string(s.Correction)))
	}
	if s.Unpriced {
		b.WriteString(`,"unpriced":true`)
	}
	b.WriteString("}")
	return b.String()
}

// FormatJSONFloat emits the string JavaScript's Number#toString (and thus
// JSON.stringify) produces for the same double: the shortest round-tripping
// decimal, written in fixed notation while 1e-6 <= |x| < 1e21 and in
// exponential notation outside that range, with a signed exponent that has no
// leading zeros ("1e-7", "1e+21"). Go's own formatters use different
// thresholds and pad the exponent, which would silently drift the dedup hash.
func FormatJSONFloat(f float64) string {
	if f == 0 {
		return "0" // also covers -0, which JS prints as "0"
	}
	abs := math.Abs(f)
	if abs >= 1e-6 && abs < 1e21 {
		return strconv.FormatFloat(f, 'f', -1, 64)
	}
	mantissa, exponent, found := strings.Cut(strconv.FormatFloat(f, 'e', -1, 64), "e")
	if !found {
		return strconv.FormatFloat(f, 'g', -1, 64)
	}
	sign := "+"
	if strings.HasPrefix(exponent, "-") {
		sign = "-"
		exponent = exponent[1:]
	}
	exponent = strings.TrimLeft(strings.TrimPrefix(exponent, "+"), "0")
	if exponent == "" {
		exponent = "0"
	}
	return mantissa + "e" + sign + exponent
}

// QuoteJSONString applies JSON escaping with the same rules as
// JSON.stringify: control characters as \u00XX except the short escapes,
// and the literal characters passed through unchanged. Go's
// encoding/json differs (it escapes <, >, & and U+2028/9), so strings are
// escaped by hand.
func QuoteJSONString(s string) string {
	var b strings.Builder
	b.WriteByte('"')
	for _, r := range s {
		switch r {
		case '"':
			b.WriteString(`\"`)
		case '\\':
			b.WriteString(`\\`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		case '\t':
			b.WriteString(`\t`)
		case '\b':
			b.WriteString(`\b`)
		case '\f':
			b.WriteString(`\f`)
		default:
			if r < 0x20 {
				fmt.Fprintf(&b, `\u%04x`, r)
			} else {
				b.WriteRune(r)
			}
		}
	}
	b.WriteByte('"')
	return b.String()
}

var (
	isoDateRe = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})$`)
	// Zod's z.string().datetime() with no options: uppercase T and Z, an
	// optional fractional part of one or more digits, and no numeric offset
	// or missing Z (both of which Go's RFC3339 parser would happily accept).
	dateTimeUTCRe = regexp.MustCompile(`^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d+)?Z$`)
)

// IsValidCollectedAt mirrors Zod's datetime() exactly: UTC-only, real
// calendar date, hour/minute/second in range.
func IsValidCollectedAt(value string) bool {
	match := dateTimeUTCRe.FindStringSubmatch(value)
	if match == nil {
		return false
	}
	if !IsValidIsoDate(match[1] + "-" + match[2] + "-" + match[3]) {
		return false
	}
	hour, _ := strconv.Atoi(match[4])
	minute, _ := strconv.Atoi(match[5])
	second, _ := strconv.Atoi(match[6])
	return hour <= 23 && minute <= 59 && second <= 59
}

// IsValidIsoDate mirrors usage-core isValidIsoDate: canonical YYYY-MM-DD and
// a real calendar date.
func IsValidIsoDate(value string) bool {
	m := isoDateRe.FindStringSubmatch(value)
	if m == nil {
		return false
	}
	year, _ := strconv.Atoi(m[1])
	month, _ := strconv.Atoi(m[2])
	day, _ := strconv.Atoi(m[3])
	if month < 1 || month > 12 || day < 1 {
		return false
	}
	// daysIn: the Go idiom for "did this calendar day exist" — roll to the
	// first of the next month and step back. time.Date normalizes overflow,
	// so December 32nd becomes January 1st and would fail the round-trip.
	t := time.Date(year, time.Month(month), day, 0, 0, 0, 0, time.UTC)
	return t.Year() == year && t.Month() == time.Month(month) && t.Day() == day
}

// MinUploadIsoDate is the earliest calendar date the server accepts, mirroring
// usage-core's minUploadIsoDate: a fixed floor rather than a function of the
// clock, so a legitimate historical backfill works whenever it runs.
const MinUploadIsoDate = "2023-01-01"

// UploadIsoDateIssue mirrors usage-core uploadIsoDateIssue. It returns "" when
// the date is acceptable, and names the violated bound otherwise.
//
// The caller is the upload path, not the ingestion validator: the server has the
// authoritative check, and this one exists so a client can drop a row the server
// would refuse before it poisons a whole batch. `now` is the caller's clock — the
// server's is authoritative but unreachable, so an upload-side ceiling uses the
// local clock plus the same one-day headroom the server grants.
func UploadIsoDateIssue(value string, now time.Time) string {
	if !IsValidIsoDate(value) {
		return "invalid"
	}
	if value > now.UTC().Add(24*time.Hour).Format("2006-01-02") {
		return "too-far-future"
	}
	if value < MinUploadIsoDate {
		return "before-history-window"
	}
	return ""
}

var (
	timezoneMu    sync.RWMutex
	timezoneValid = map[string]bool{}
)

// offsetZonePattern is the offset zone identifier Intl accepts: a sign, two
// digits of hour, and optional two digits of minutes with or without a colon
// — ±HH, ±HHMM, ±HH:MM. Exactly what ECMA-402's TimeZoneOffsetString allows
// for hours 00-23 and minutes 00-59.
var offsetZonePattern = regexp.MustCompile(`^[+-](\d{2})(?::?(\d{2}))?$`)

// goOnlyZoneNames are zone names Go's loader resolves but Intl rejects. `local`
// is the unnamed system zone and `factory` is tzdata's placeholder; `posixrules`
// ships with tzdata as a real file and loads fine, while Intl has no such zone —
// so accepting it here would collect successfully and then fail every upload,
// because the server validates with Intl.
var goOnlyZoneNames = map[string]bool{
	"local":      true,
	"factory":    true,
	"posixrules": true,
}

// LoadLocation resolves a timezone name the way the TS side's Intl.DateTimeFormat
// does: an IANA name through the zone database, or an offset identifier as a
// fixed-offset zone. Callers that format dates must go through this rather than
// time.LoadLocation, which knows nothing about offsets.
//
// The offset form exists because Intl accepts it and the TS collector
// therefore collects under it; refusing the run here would make the two
// clients disagree on a timezone one of them supports.
//
// Resolved locations are cached per exact input: time.LoadLocation re-reads the
// zone database on every call, and the date formatters call this once per
// usage entry. The zone database does not change under a running process, and
// a *time.Location is immutable and safe for concurrent use, so the cache is
// exact.
func LoadLocation(name string) (*time.Location, error) {
	if cached, ok := timezoneLocations.Load(name); ok {
		resolved := cached.(locationResult)
		return resolved.location, resolved.err
	}
	location, err := resolveLocation(name)
	timezoneLocations.Store(name, locationResult{location: location, err: err})
	return location, err
}

// locationResult carries both LoadLocation outcomes through the cache; a name
// that failed once fails the same way for the life of the process.
type locationResult struct {
	location *time.Location
	err      error
}

var timezoneLocations sync.Map

func resolveLocation(name string) (*time.Location, error) {
	if match := offsetZonePattern.FindStringSubmatch(name); match != nil {
		hours, _ := strconv.Atoi(match[1])
		minutes, _ := strconv.Atoi(match[2])
		// Intl rejects +24:00 and +08:60, so a value outside these bounds is
		// not a zone this client may accept.
		if hours > 23 || minutes > 59 {
			return nil, fmt.Errorf("unknown time zone %s", name)
		}
		offset := hours*3600 + minutes*60
		if name[0] == '-' {
			offset = -offset
		}
		// Intl canonicalizes "-00:00" to "+00:00"; FixedZone keeps the name
		// as given, which is what a caller round-tripping the label expects.
		return time.FixedZone(name, offset), nil
	}
	return time.LoadLocation(name)
}

// IsValidTimezone mirrors usage-core isValidTimezone: non-empty, no leading
// or trailing whitespace, within the length bound, and loadable as an IANA
// zone or an Intl offset identifier.
func IsValidTimezone(value string) bool {
	timezone := strings.TrimSpace(value)
	if timezone == "" || timezone != value || utf16Length(timezone) > MaxUsageTimezoneLength {
		return false
	}
	// Go's zone loader accepts these two names (Local is the unnamed system
	// zone, Factory is tzdata's placeholder); Intl rejects every case variant
	// of both, so a value the TS side would refuse must not slip through
	// here either. The lowercase comparison matches Intl's behavior, and on
	// case-insensitive filesystems LoadLocation("factory") would otherwise
	// resolve.
	if goOnlyZoneNames[strings.ToLower(timezone)] {
		return false
	}
	// Cache on the exact spelling. The TS cache lowercases because Intl
	// resolves zone names case-insensitively; LoadLocation does not on a
	// case-sensitive filesystem, so sharing a lowercase entry would make the
	// verdict depend on which spelling was validated first.
	timezoneMu.RLock()
	ok, cached := timezoneValid[timezone]
	timezoneMu.RUnlock()
	if cached {
		return ok
	}
	_, err := LoadLocation(timezone)
	// The TS side additionally caches the resolved canonical name; LoadLocation
	// resolves the same name the same way, so caching the requested one covers it.
	timezoneMu.Lock()
	timezoneValid[timezone] = err == nil
	timezoneMu.Unlock()
	return err == nil
}

// UTF16Length counts UTF-16 code units, matching Zod's z.string().max() and
// String.prototype.length. Exported so the provider parsers bound strings the
// same way.
func UTF16Length(s string) int {
	return utf16Length(s)
}

// utf16Length counts UTF-16 code units, matching Zod's z.string().max(),
// which measures JavaScript String#length. Byte counts would reject
// CJK-heavy names the TS side accepts.
func utf16Length(s string) int {
	return len(utf16.Encode([]rune(s)))
}

// Validate applies the full fail-closed rule set the server's Zod schema
// enforces, with the same error messages where they are semantic
// (cost-unavailability, cross-field rules).
func (s Snapshot) Validate() error {
	if !usageSources[s.Source] {
		return fmt.Errorf("source: unknown usage source %q", string(s.Source))
	}
	if !IsValidIsoDate(s.UsageDate) {
		return fmt.Errorf("usageDate: invalid ISO date %q", s.UsageDate)
	}
	if !IsValidTimezone(s.Timezone) {
		return fmt.Errorf("timezone: invalid timezone %q", s.Timezone)
	}
	if s.Model == "" || utf16Length(s.Model) > MaxUsageModelNameLength {
		return fmt.Errorf("model: length must be 1..%d", MaxUsageModelNameLength)
	}
	for _, check := range []struct {
		name  string
		value int64
	}{
		{"inputTokens", s.InputTokens},
		{"outputTokens", s.OutputTokens},
		{"cacheCreationTokens", s.CacheCreation},
		{"cacheReadTokens", s.CacheRead},
		{"totalTokens", s.TotalTokens},
		{"sessionCount", s.SessionCount},
	} {
		if check.value < 0 || check.value > MaxSnapshotTokens {
			return fmt.Errorf("%s: must be an integer in 0..%d", check.name, MaxSnapshotTokens)
		}
	}
	if s.CostUSD < 0 || s.CostUSD > MaxSnapshotCostUSD || math.IsNaN(s.CostUSD) || math.IsInf(s.CostUSD, 0) {
		return fmt.Errorf("costUsd: must be a finite number in 0..%d", MaxSnapshotCostUSD)
	}
	if s.CacheRead > s.TotalTokens {
		return errors.New("cacheReadTokens must not exceed totalTokens")
	}
	if msg, blocked := costUnavailableSources[s.Source]; blocked && s.CostUSD > 0 {
		return errors.New(msg)
	}
	// The unpriced marker says part of the row's usage has no price; the cost it keeps is
	// the priced part (or a fallback zero), so a non-zero cost is legitimate. It is only
	// rejected where no cost exists at all: a cost-unavailable source is governed by the
	// source's own rule, and marking it would be redundant.
	if s.Unpriced {
		if _, blocked := costUnavailableSources[s.Source]; blocked {
			return errors.New("unpriced is only valid for sources that report a cost")
		}
	}
	// An explicitly empty correction is not the same as absent: Zod's
	// z.literal rejects "".
	if s.Correction != "" && s.Correction != CorrectionCodexContextPricing {
		return fmt.Errorf("correction: unknown literal %q", string(s.Correction))
	}
	if !IsValidCollectedAt(s.CollectedAt) {
		return fmt.Errorf("collectedAt: must be an RFC3339 UTC timestamp (Z suffix)")
	}
	return nil
}
