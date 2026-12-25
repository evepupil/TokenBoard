package routing

import (
	"testing"
	"time"
)

// TestDiagnosticsRunDateFoldsUTC anchors the calendar convention the C1 day
// gate and the writer share: the run date is folded on UTC, never on the
// value's own zone and never on the machine's local zone.
//
// Without this direct anchor the gate and writer tests only pin "the two agree
// with each other" - the controller's measured injection (now.UTC() -> .Local()
// under TZ=Asia/Shanghai) kept every one of them green, because both sides
// moved together. FixedZone inputs make each case independent of where the
// test runs, and the pair of cases kills both mutations at once: the +14 value
// kills a fold that reads the instant's own zone, the -10 value kills a
// .Local() fold under the machine zones the feature's users run in (Shanghai:
// that instant is already the next day at +8).
func TestDiagnosticsRunDateFoldsUTC(t *testing.T) {
	for _, testCase := range []struct {
		name string
		at   time.Time
		want string
	}{
		{
			"value zone must not fold",
			time.Date(2026, 12, 25, 2, 30, 0, 0, time.FixedZone("+14", 14*3600)), // 2026-12-24T12:30Z
			"2026-12-24",
		},
		{
			"machine zone must not fold",
			time.Date(2026, 12, 24, 12, 45, 0, 0, time.FixedZone("-10", -10*3600)), // 2026-12-24T22:45Z, +8 => the 25th
			"2026-12-24",
		},
		{
			"UTC instants round, not flip",
			time.Date(2026, 12, 24, 23, 59, 59, 0, time.UTC),
			"2026-12-24",
		},
	} {
		if got := diagnosticsRunDate(testCase.at); got != testCase.want {
			t.Errorf("diagnosticsRunDate(%s) = %s, want %s", testCase.at.Format(time.RFC3339), got, testCase.want)
		}
	}
}
