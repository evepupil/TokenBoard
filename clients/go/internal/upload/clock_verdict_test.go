package upload

import (
	"testing"
	"time"
)

// The reading's error is one-signed: the Date header is truncated to the whole
// second and the local sample is taken only after the response has travelled
// back, both inflating local-minus-server. So a "behind" claim never needs a
// latency allowance (a negative reading can only understate the fault), while
// "ahead" may only be claimed once the skew exceeds everything the exchange
// itself can add — a slow response must stay in-band.
func TestServerClockVerdictAllowsForTheOneSidedBias(t *testing.T) {
	server := time.Date(2026, 12, 17, 8, 16, 27, 0, time.UTC)
	cases := []struct {
		name  string
		local time.Time
		rtt   time.Duration
		want  ClockVerdict
	}{
		{"in sync", server, 60 * time.Millisecond, ClockInBand},
		{"slow response, in-sync clock", server.Add(2500 * time.Millisecond), 4 * time.Second, ClockInBand},
		{"2.5s ahead on a fast link stays band-limited", server.Add(2500 * time.Millisecond), 100 * time.Millisecond, ClockInBand},
		{"3.5s ahead on a fast link", server.Add(3500 * time.Millisecond), 100 * time.Millisecond, ClockLocalAhead},
		{"10s ahead on a slow link", server.Add(10 * time.Second), 4 * time.Second, ClockLocalAhead},
		{"2.5s behind", server.Add(-2500 * time.Millisecond), 60 * time.Millisecond, ClockLocalBehind},
		{"2.5s behind on a very slow link", server.Add(-2500 * time.Millisecond), 10 * time.Second, ClockLocalBehind},
		{"exactly at the behind edge", server.Add(-2 * time.Second), 0, ClockInBand},
		{"exactly at the ahead edge", server.Add(3*time.Second + 100*time.Millisecond), 100 * time.Millisecond, ClockInBand},
		{"one millisecond past the ahead edge", server.Add(3*time.Second + 100*time.Millisecond + time.Millisecond), 100 * time.Millisecond, ClockLocalAhead},
	}
	for _, testCase := range cases {
		clock := ServerClock{Server: server, Local: testCase.local, RoundTrip: testCase.rtt, Known: true}
		if got := clock.Verdict(); got != testCase.want {
			t.Errorf("%s: Verdict() = %v, want %v", testCase.name, got, testCase.want)
		}
	}
}

func TestServerClockResolutionCoversBandFloorAndRoundTrip(t *testing.T) {
	clock := ServerClock{Known: true, RoundTrip: 150 * time.Millisecond}
	if got, want := clock.Resolution(), 2*time.Second+time.Second+150*time.Millisecond; got != want {
		t.Fatalf("Resolution() = %s, want %s", got, want)
	}
	zero := ServerClock{Known: true}
	if got, want := zero.Resolution(), 3*time.Second; got != want {
		t.Fatalf("Resolution() without a round trip = %s, want %s", got, want)
	}
}
