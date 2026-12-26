package routing

import (
	"testing"
	"time"
)

// These internal tests pin the shape of the skipping licence itself (N6 from the fix-3
// re-review). The external suite sees planReads' output, where an unlicensed round early-
// returns before any clamp is consulted, so the sentinel mistakes N6 warns about - "no
// witness" carrying dropFloor 0, which reads elsewhere as "drop nothing", and byBoundDay
// travelling beside a refusal - are invisible from outside. Keying on the typed fields here
// means a caller that later reorders the checks cannot silently reinterpret them.

func TestSkippingLicenceSentinels(t *testing.T) {
	streams := []ledgerStream{{volume: "1"}, {volume: MagpieVolumeActive}}

	t.Run("an unlicensed round carries no clamp", func(t *testing.T) {
		l := &magpieLoader{
			options:   LoadOptions{PriorPositions: LedgerState{Dates: map[string]LedgerPosition{}}},
			sinceDate: "2026-12-20",
			untilDate: "2026-12-23",
		}
		licensed, byBoundDay := l.positionsCoverWindow()
		if licensed || byBoundDay {
			t.Fatalf("an empty state licensed the round: licensed=%v byBoundDay=%v", licensed, byBoundDay)
		}
		licence := l.skippingLicence(streams)
		if licence.licensed || licence.dropFloor != dropUnclamped || licence.resumeAtHeads {
			t.Errorf("unlicensed skipLicence = %+v, want {false, dropUnclamped, false}", licence)
		}
	})

	t.Run("a refusal is never reported as a bound-day round", func(t *testing.T) {
		// The state carries only an entry older than the bound: neither a needed-date witness
		// nor the bound day's own entry. N6's bug shape was this refusal returning
		// byBoundDay = true, which skippingLicence would have to second-guess.
		l := &magpieLoader{
			options: LoadOptions{PriorPositions: LedgerState{Dates: map[string]LedgerPosition{
				"2026-12-10": {Volume: "1", Offset: 0},
			}}},
			sinceDate:   "2026-12-20",
			untilDate:   "2026-12-23",
			skipThrough: "2026-12-19",
		}
		licensed, byBoundDay := l.positionsCoverWindow()
		if licensed || byBoundDay {
			t.Errorf("positionsCoverWindow = (%v, %v), want an unlicensed round reported as neither",
				licensed, byBoundDay)
		}
	})

	t.Run("a needed-date witness keeps the unclamped drop and the resume", func(t *testing.T) {
		l := &magpieLoader{
			options: LoadOptions{PriorPositions: LedgerState{Dates: map[string]LedgerPosition{
				"2026-12-20": {Volume: "1", Offset: 0},
			}}},
			sinceDate: "2026-12-20",
			untilDate: "2026-12-23",
		}
		licensed, byBoundDay := l.positionsCoverWindow()
		if !licensed || byBoundDay {
			t.Fatalf("the needed date's own start must witness without the bound flag: (%v, %v)",
				licensed, byBoundDay)
		}
		licence := l.skippingLicence(streams)
		if !licence.licensed || licence.dropFloor != dropUnclamped || licence.resumeAtHeads {
			t.Errorf("(a) skipLicence = %+v, want {true, dropUnclamped, false}", licence)
		}
	})

	t.Run("the bound-day witness floors the drop and mandates head reads", func(t *testing.T) {
		l := &magpieLoader{
			options: LoadOptions{PriorPositions: LedgerState{Dates: map[string]LedgerPosition{
				"2026-12-19": {Volume: MagpieVolumeActive, Offset: 0},
				"2026-12-22": {Volume: MagpieVolumeActive, Offset: 120},
			}}},
			sinceDate:   "2026-12-21",
			untilDate:   "2026-12-23",
			skipThrough: "2026-12-19",
		}
		licence := l.skippingLicence(streams)
		if !licence.licensed || !licence.resumeAtHeads || licence.dropFloor != 1 {
			t.Errorf("(b) skipLicence = %+v, want licensed, head reads, floor on the active stream", licence)
		}
	})

	t.Run("a bound witness into a gone volume drops nothing but still head-reads", func(t *testing.T) {
		l := &magpieLoader{
			options: LoadOptions{PriorPositions: LedgerState{Dates: map[string]LedgerPosition{
				"2026-12-19": {Volume: "7", Offset: 0},
				"2026-12-22": {Volume: MagpieVolumeActive, Offset: 120},
			}}},
			sinceDate:   "2026-12-21",
			untilDate:   "2026-12-23",
			skipThrough: "2026-12-19",
		}
		licence := l.skippingLicence(streams)
		if !licence.licensed || !licence.resumeAtHeads || licence.dropFloor != 0 {
			t.Errorf("(b) with an unlocatable witness = %+v, want licensed, head reads, floor 0", licence)
		}
	})

	t.Run("planReads never consults the floor of an unlicensed round", func(t *testing.T) {
		l := &magpieLoader{
			options: LoadOptions{PriorPositions: LedgerState{Dates: map[string]LedgerPosition{}}},
		}
		reads := l.planReads(streams)
		if len(reads) != len(streams) {
			t.Fatalf("an unlicensed round dropped a stream: %+v", reads)
		}
		for index, read := range reads {
			if read.resumeAt != 0 || read.hash != "" {
				t.Errorf("unlicensed stream %d was entered behind its head: %+v", index, read)
			}
		}
	})
}

// TestMagpieWindowBoundsRaisesTheLeftEdgeToTheBound pins the rule that a bounded round never
// asks the ledger for dates that cannot rename. neededDate is inWindowDate && date >
// skipThrough, so a window that starts at or behind the bound indexes the same rows as
// one that starts the day after it - which is what makes raising `since` provably
// candidate-neutral. What the rise buys is the rest of the pass: the volume mtime floor
// moves off dates the index drops anyway (a wide window no longer opens the archive up to
// its own first day), and a needed date's own start can reach the left end, which is the
// only witness that licenses resume instead of head reads (positionsCoverWindow).
func TestMagpieWindowBoundsRaisesTheLeftEdgeToTheBound(t *testing.T) {
	loc := time.UTC
	location := func(day string) time.Time {
		t.Helper()
		parsed, err := time.ParseInLocation(dateLayout, day, loc)
		if err != nil {
			t.Fatalf("fixture day %q: %v", day, err)
		}
		return parsed
	}
	cases := []struct {
		name      string
		since     string
		bound     string
		wantSince string
	}{
		{name: "no bound keeps the caller's window", since: "2026-12-20", wantSince: "2026-12-20"},
		{name: "a bound newer than the window raises the left edge", since: "2026-12-20", bound: "2026-12-22", wantSince: "2026-12-23"},
		{name: "a bound older than the window leaves it alone", since: "2026-12-20", bound: "2026-12-18", wantSince: "2026-12-20"},
		{name: "a bound on an open left end gives the window one", bound: "2026-12-22", wantSince: "2026-12-23"},
		{name: "the day after the bound crosses a month end", since: "2026-12-01", bound: "2026-12-31", wantSince: "2027-01-01"},
		{name: "an unparseable bound leaves the window as it was", since: "2026-12-20", bound: "not-a-day", wantSince: "2026-12-20"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			options := LoadOptions{Now: time.Date(2026, 12, 26, 9, 0, 0, 0, loc), SkipThrough: tc.bound}
			if tc.since != "" {
				options.Since = location(tc.since)
			}
			since, until := options.magpieWindowBounds()
			if since != tc.wantSince {
				t.Errorf("since = %q, want %q", since, tc.wantSince)
			}
			if until != "2026-12-26" {
				t.Errorf("until = %q, want the round's own day 2026-12-26", until)
			}
		})
	}
}

// TestLedgerBudgetEnvOverridesTheDefault pins the operator knob on budget(): a positive
// millisecond value raises the safety valve for a machine whose ledger outgrew the
// two-second default (measured here: 1.6M rows, one ledger-budget stop on a wide
// window). The field still wins over the environment, and a typo must not disable the
// valve - garbage falls back to the default, an oversized ask is capped.
func TestLedgerBudgetEnvOverridesTheDefault(t *testing.T) {
	envReturning := func(value string) func(string) string {
		return func(key string) string {
			if key == LedgerBudgetEnvKey {
				return value
			}
			return ""
		}
	}
	cases := []struct {
		name  string
		value string
		want  time.Duration
	}{
		{name: "a positive millisecond value is honoured", value: "5000", want: 5 * time.Second},
		{name: "surrounding space is trimmed", value: " 2500 ", want: 2500 * time.Millisecond},
		{name: "garbage falls back to the default", value: "soon", want: defaultLedgerBudget},
		{name: "zero falls back to the default", value: "0", want: defaultLedgerBudget},
		{name: "a negative value falls back to the default", value: "-5", want: defaultLedgerBudget},
		{name: "a value below the default falls back to the default", value: "1500", want: defaultLedgerBudget},
		{name: "an oversized ask is capped", value: "999999999", want: maxLedgerBudget},
		{name: "a value that would wrap the nanosecond product is capped", value: "9223372036855", want: maxLedgerBudget},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := (LoadOptions{Env: envReturning(tc.value)}).budget()
			if got != tc.want {
				t.Errorf("budget() with %q = %v, want %v", tc.value, got, tc.want)
			}
		})
	}

	t.Run("the explicit field wins over the environment", func(t *testing.T) {
		options := LoadOptions{Env: envReturning("5000"), LedgerBudget: -time.Second}
		if got := options.budget(); got != -time.Second {
			t.Errorf("an already-expired field must survive the env override, got %v", got)
		}
	})

	t.Run("a nil env reads as empty", func(t *testing.T) {
		if got := (LoadOptions{}).budget(); got != defaultLedgerBudget {
			t.Errorf("budget() without env = %v, want %v", got, defaultLedgerBudget)
		}
	})
}
