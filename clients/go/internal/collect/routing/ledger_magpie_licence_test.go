package routing

import (
	"testing"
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
