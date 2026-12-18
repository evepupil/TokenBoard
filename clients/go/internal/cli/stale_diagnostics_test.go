package cli

import (
	"bytes"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/upload"
)

// The clock threshold used to live in this report as a fixed ±2s. It now has
// to allow for the exchange that produced the reading: `Date` is truncated to
// the second and the local sample is taken after the response has travelled
// back, so both errors point the same way (local reads ahead of the server)
// and only a reading beyond the measured round trip can prove a fast clock.
// A slow response must therefore read as in-band, not as "ahead of".

func knownClock(offset, roundTrip time.Duration) upload.ServerClock {
	server := time.Date(2026, 12, 17, 8, 16, 27, 507_000_000, time.UTC)
	return upload.ServerClock{Local: server.Add(offset), Server: server, RoundTrip: roundTrip, Known: true}
}

func staleRow(model string, clock upload.ServerClock) upload.WithheldSnapshot {
	return upload.WithheldSnapshot{
		Status: "stale",
		Snapshot: contract.Snapshot{
			Source:      contract.SourceClaudeCode,
			UsageDate:   "2026-12-17",
			Model:       model,
			CollectedAt: "2026-12-17T08:06:27.507Z",
		},
		Clock: clock,
	}
}

// A `stale` verdict is actionable only if the log says WHICH rows it covers: the
// usageDate spread is what separates an in-flight race (today's rows, recurring a
// few at a time) from the cursor's pending-retry rotation (ancient dates replayed
// up to the 30-group limit). Cap the listing so one bad run cannot bury the sync
// log, and name the overflow instead of hiding it.
func TestReportWithheldOutcomesNamesStaleRows(t *testing.T) {
	withheld := make([]upload.WithheldSnapshot, 0, 12)
	for index := 0; index < 12; index++ {
		withheld = append(withheld, staleRow("claude-sonnet-4-5", knownClock(300*time.Millisecond, 60*time.Millisecond)))
	}

	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, withheld)

	out := buffer.String()
	if got := strings.Count(out, "claude-code 2026-12-17 claude-sonnet-4-5 collectedAt=2026-12-17T08:06:27.507Z"); got != 10 {
		t.Fatalf("stale rows listed %d times, want the first 10:\n%s", got, out)
	}
	if !strings.Contains(out, "2 more stale row(s) not listed") {
		t.Fatalf("overflow past the 10-row cap not reported:\n%s", out)
	}
}

// The cap must count only STALE rows, and must list the stale rows in the order
// they were withheld. Both matter when the other statuses are interleaved: a
// count that included them would report a wrong overflow, and a listing that
// skipped ahead would hide which key is actually stuck.
//
// The rows are deliberately distinct and truly interleaved — other statuses sit
// before the first stale row, between stale rows, and after the last one — so
// the assertion can tell "the first ten stale rows in withheld order" from
// "any ten stale rows".
func TestReportWithheldOutcomesCapsOnlyStaleRowsInOrder(t *testing.T) {
	unknownRow := func() upload.WithheldSnapshot {
		return upload.WithheldSnapshot{
			Status:   "unknown",
			Snapshot: contract.Snapshot{Source: contract.SourceClaudeCode, UsageDate: "2026-12-17", Model: "other-row"},
		}
	}
	withheld := make([]upload.WithheldSnapshot, 0, 21)
	unknowns := 0
	for index := 0; index < 13; index++ {
		if index == 0 || index == 5 || index == 11 {
			withheld = append(withheld, unknownRow())
			unknowns++
		}
		withheld = append(withheld, upload.WithheldSnapshot{
			Status: "stale",
			Snapshot: contract.Snapshot{
				Source:    contract.SourceClaudeCode,
				UsageDate: "2026-12-17",
				Model:     fmt.Sprintf("stale-row-%02d", index),
			},
		})
		if index%2 == 1 && unknowns < 8 {
			withheld = append(withheld, unknownRow())
			unknowns++
		}
	}
	for ; unknowns < 8; unknowns++ {
		withheld = append(withheld, unknownRow())
	}

	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, withheld)

	out := buffer.String()
	if strings.Contains(out, "other-row") {
		t.Fatalf("a non-stale row was listed as stale:\n%s", out)
	}
	previous := -1
	for index := 0; index < 10; index++ {
		want := fmt.Sprintf("stale-row-%02d", index)
		position := strings.Index(out, want+" collectedAt=")
		if position < 0 {
			t.Fatalf("stale row %s was not listed:\n%s", want, out)
		}
		if position <= previous {
			t.Fatalf("stale row %s was listed out of withheld order:\n%s", want, out)
		}
		previous = position
	}
	for index := 10; index < 13; index++ {
		skipped := fmt.Sprintf("stale-row-%02d", index)
		if strings.Contains(out, skipped+" collectedAt=") {
			t.Fatalf("stale row %s was listed past the cap:\n%s", skipped, out)
		}
	}
	if !strings.Contains(out, "3 more stale row(s) not listed") {
		t.Fatalf("the overflow count did not exclude the non-stale rows:\n%s", out)
	}
}

// The clock is only the right suspect when the local clock disagrees with the
// server's. Given the server's own receipt time, an in-sync clock has to be told
// so: pointing every operator at `date and time settings` for a race they cannot
// fix there is how this issue stayed open for six weeks.
//
// The tolerance has to be wider than the header's own resolution AND the
// exchange's round trip, because both inflate the reading in one direction. The
// band claims only what the measurement supports.
func TestReportWithheldOutcomesClockAdviceFollowsTheObservedSkew(t *testing.T) {
	server := time.Date(2026, 12, 17, 8, 16, 27, 507_000_000, time.UTC)
	clockAt := func(offset, roundTrip time.Duration) upload.ServerClock {
		return upload.ServerClock{Local: server.Add(offset), Server: server, RoundTrip: roundTrip, Known: true}
	}
	report := func(clock upload.ServerClock) string {
		var buffer bytes.Buffer
		reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{staleRow("m", clock)})
		return buffer.String()
	}

	// In-band: a clock fault larger than the measured resolution is excluded,
	// but the exclusion stops there — a sub-resolution difference cannot be
	// measured here and can still decide a close race.
	out := report(clockAt(300*time.Millisecond, 60*time.Millisecond))
	if strings.Contains(out, "check this machine's clock") {
		t.Fatalf("a 0.3s skew still told the operator to check the clock:\n%s", out)
	}
	if !strings.Contains(out, "within the measured resolution") {
		t.Fatalf("the report does not state the band the measurement excludes:\n%s", out)
	}
	if !strings.Contains(out, "larger than the resolution is excluded") {
		t.Fatalf("the report does not say what the measurement excludes:\n%s", out)
	}
	if strings.Contains(out, "not the cause") {
		t.Fatalf("the report claimed more than the band can exclude:\n%s", out)
	}
	if !strings.Contains(out, "newer collectedAt") {
		t.Fatalf("the report does not say what the server actually holds:\n%s", out)
	}
	if strings.Contains(out, "ahead of") || strings.Contains(out, "behind") {
		t.Fatalf("the in-band report claimed a direction the band cannot measure:\n%s", out)
	}
	// The one thing the verdict DOES pin down is the writer's device, not the
	// exact token string: the server keys rows by (user, device, source, date,
	// model) and the device id comes from the upload token's own row, so a
	// different device id means a different key and cannot have written this
	// row — but a rotated token keeps the device id with a new hash.
	if !strings.Contains(out, "bound to this same device id") {
		t.Fatalf("the report does not point at the device id as the shared identity:\n%s", out)
	}
	// usageDate identifies which day's usage the row covers, not when the row
	// got stuck: a historical date can hit a stale verdict on its very first
	// retry. Reading it as a stuck-duration exaggerates the fault.
	if strings.Contains(out, "how long these rows have been stuck") {
		t.Fatalf("the report read usageDate as a stuck duration:\n%s", out)
	}
	if !strings.Contains(out, "usage dates the rows cover") {
		t.Fatalf("the report does not say what the listed dates mean:\n%s", out)
	}

	// Inside the header's own resolution the reading is not a clock fault.
	if out := report(clockAt(-1200*time.Millisecond, 60*time.Millisecond)); strings.Contains(out, "check this machine's clock") {
		t.Fatalf("a 1.2s reading, inside the Date header's resolution, raised the clock warning:\n%s", out)
	}

	// A response that took seconds on the wire inflates the reading toward
	// "ahead" without any clock fault at all: a 2.5s skew on a 4s round trip is
	// still inside the band and must not be reported as a fast clock.
	out = report(clockAt(2500*time.Millisecond, 4*time.Second))
	if strings.Contains(out, "ahead of") {
		t.Fatalf("a slow response was reported as a fast local clock:\n%s", out)
	}
	if strings.Contains(out, "check this machine's clock") {
		t.Fatalf("a slow response raised the clock warning:\n%s", out)
	}
	if !strings.Contains(out, "within the measured resolution") {
		t.Fatalf("a slow response was not placed in-band:\n%s", out)
	}

	// Behind: the measurement's error is one-signed (it can only make the
	// local clock look ahead), so a reading that far behind proves the fault
	// regardless of latency.
	out = report(clockAt(-45*time.Second, 60*time.Millisecond))
	if !strings.Contains(out, "check this machine's clock") {
		t.Fatalf("a 45s skew must still raise the clock warning:\n%s", out)
	}
	if !strings.Contains(out, "behind") {
		t.Fatalf("a clock reading behind the server was not reported as such:\n%s", out)
	}
	// The reading's own latency adds to the true offset, so |skew| is the
	// floor of the fault, not its size: the line must say "at least".
	if !strings.Contains(out, "at least about") {
		t.Fatalf("the behind branch printed the lower bound as the magnitude:\n%s", out)
	}
	if strings.Contains(out, "reads about 45.0s behind") {
		t.Fatalf("the behind branch claimed an exact magnitude:\n%s", out)
	}
	if !strings.Contains(out, "bound to this same device id") {
		t.Fatalf("the behind branch lost the device attribution:\n%s", out)
	}
	// A real fault must not fall through to the in-band message.
	if strings.Contains(out, "within the measured resolution") {
		t.Fatalf("a 45s skew was still hedged as in-band:\n%s", out)
	}

	// Ahead: a fast clock is a real clock fault, but it cannot produce a stale
	// verdict — the server clamps a future collectedAt to its own receipt
	// time — so the advice must not tell the operator to fix their clock as
	// if that explained the stale rows.
	out = report(clockAt(45*time.Second, 60*time.Millisecond))
	if !strings.Contains(out, "ahead of") {
		t.Fatalf("a clock reading ahead of the server was not reported as such:\n%s", out)
	}
	// The threshold only proves the true offset exceeds the base band; the
	// resolution is wider still (band + truncation + round trip), so the line
	// must not claim the clock is ahead by the whole resolution.
	if !strings.Contains(out, "by more than the measurement band") {
		t.Fatalf("the ahead branch does not name the bound the threshold proves:\n%s", out)
	}
	if strings.Contains(out, "ahead of the server's by more than the measurement resolution") {
		t.Fatalf("the ahead branch overstated the proven magnitude as the resolution:\n%s", out)
	}
	if strings.Contains(out, "behind") {
		t.Fatalf("a clock reading ahead of the server was reported as behind:\n%s", out)
	}
	if strings.Contains(out, "check this machine's clock") {
		t.Fatalf("a fast clock was offered as the fix for a stale verdict it cannot cause:\n%s", out)
	}
	if !strings.Contains(out, "cannot cause") || !strings.Contains(out, "clamps a future collectedAt") {
		t.Fatalf("the ahead branch does not say why a fast clock is not the explanation:\n%s", out)
	}
	if !strings.Contains(out, "bound to this same device id") {
		t.Fatalf("the ahead branch lost the device attribution:\n%s", out)
	}

	// Just past the padded threshold the ahead claim is allowed again.
	if out := report(clockAt(3500*time.Millisecond, 100*time.Millisecond)); !strings.Contains(out, "ahead of") {
		t.Fatalf("a 3.5s skew on a fast link was not reported as ahead:\n%s", out)
	}
}

// Batches can be minutes apart and the server's clock can be fixed in between.
// Each stale row carries the reading from the response that reported IT, so a
// run whose stale rows disagree must say so per group instead of borrowing one
// batch's verdict for every row.
func TestReportWithheldOutcomesGroupsStaleRowsByTheirOwnClockReading(t *testing.T) {
	withheld := []upload.WithheldSnapshot{
		staleRow("behind-a", knownClock(-45*time.Second, 60*time.Millisecond)),
		staleRow("behind-b", knownClock(-50*time.Second, 60*time.Millisecond)),
		staleRow("in-band", knownClock(300*time.Millisecond, 60*time.Millisecond)),
		staleRow("unknown", upload.ServerClock{}),
	}

	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, withheld)

	out := buffer.String()
	lines := strings.Split(strings.TrimRight(out, "\n"), "\n")
	// Summary line, four listed rows, and one cause line per verdict group.
	if len(lines) != 8 {
		t.Fatalf("report spans %d lines, want 8:\n%s", len(lines), out)
	}
	if !strings.HasPrefix(lines[5], "TokenBoard upload: 2 stale row(s):") || !strings.Contains(lines[5], "behind") {
		t.Fatalf("behind group line wrong (count or direction):\n%s", lines[5])
	}
	if !strings.HasPrefix(lines[6], "TokenBoard upload: 1 stale row(s):") || !strings.Contains(lines[6], "within the measured resolution") {
		t.Fatalf("in-band group line wrong:\n%s", lines[6])
	}
	if !strings.HasPrefix(lines[7], "TokenBoard upload: 1 stale row(s):") || !strings.Contains(lines[7], "no usable server Date") {
		t.Fatalf("unknown-clock group line wrong:\n%s", lines[7])
	}
	// The unknown group covers only the rows whose OWN response had no usable
	// Date. Another batch in the same run did produce a reading, so the line
	// must not tell the operator the whole run lacked one.
	if strings.Contains(out, "this run saw no usable server Date header") {
		t.Fatalf("the unknown group made a run-wide claim the known groups contradict:\n%s", out)
	}
	if !strings.Contains(lines[7], "carried no usable server Date header") {
		t.Fatalf("the unknown line does not scope the missing reading to its own rows:\n%s", lines[7])
	}
}

// A verdict group can hold rows whose measured resolutions differ (a slow
// batch inflates the round trip). The group line must not print one row's
// numbers as if they applied to every row: a 4s skew on a 5s round trip is
// excluded only above 8s, not above another row's 3.1s.
func TestReportWithheldOutcomesStatesTheRangeOfReadingsWithinAGroup(t *testing.T) {
	withheld := []upload.WithheldSnapshot{
		staleRow("fast-link", knownClock(300*time.Millisecond, 60*time.Millisecond)),
		staleRow("slow-link", knownClock(4*time.Second, 5*time.Second)),
	}
	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, withheld)

	out := buffer.String()
	if strings.Contains(out, "resolution 3.1s)") {
		t.Fatalf("the group line printed one row's resolution as the whole group's:\n%s", out)
	}
	if !strings.Contains(out, "2 stale row(s):") || !strings.Contains(out, "skew +0.30s to +4.00s") {
		t.Fatalf("the group line does not span both rows' skews:\n%s", out)
	}
	if !strings.Contains(out, "resolution 3.1s to 8.0s") {
		t.Fatalf("the group line does not span both rows' resolutions:\n%s", out)
	}
	if !strings.Contains(out, "each row's resolution") {
		t.Fatalf("a multi-resolution group claims a single exclusion threshold:\n%s", out)
	}

	// Behind readings keep their own magnitudes too.
	var behind bytes.Buffer
	reportWithheldOutcomes(&behind, []upload.WithheldSnapshot{
		staleRow("less-behind", knownClock(-45*time.Second, 60*time.Millisecond)),
		staleRow("more-behind", knownClock(-50*time.Second, 60*time.Millisecond)),
	})
	if !strings.Contains(behind.String(), "about 45.0s to 50.0s behind") {
		t.Fatalf("the behind group printed one row's magnitude for both:\n%s", behind.String())
	}
}

// Past the 10-row listing cap the sentence "the usage dates the rows cover are
// listed above" is false — only the first rows are listed. The group line has
// to say which rows it is describing.
func TestReportWithheldOutcomesScopesTheListedDatesToTheCap(t *testing.T) {
	withheld := make([]upload.WithheldSnapshot, 0, 12)
	for index := 0; index < 12; index++ {
		withheld = append(withheld, staleRow(fmt.Sprintf("m%02d", index), knownClock(300*time.Millisecond, 60*time.Millisecond)))
	}

	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, withheld)

	out := buffer.String()
	if !strings.Contains(out, "listed above for 10 of 12 stale rows") {
		t.Fatalf("the group line claims every row's usage date was listed:\n%s", out)
	}
	if strings.Contains(out, "listed above\n") {
		t.Fatalf("the uncapped sentence survived the truncation:\n%s", out)
	}
}

// A model name is the row's identity in the leaderboard and in D1, and real ones
// legitimately contain brackets, slashes, dots and hyphens (`[openclaw] gpt-5`,
// `deepseek-ai/deepseek-v4.1-flash`). Mangling them defeats the point of naming
// the row, and a silent cut at a shorter bound than the contract's own makes two
// long distinct names print identically.
func TestReportWithheldOutcomesKeepsLegitimateModelNames(t *testing.T) {
	for _, model := range []string{
		"[openclaw] gpt-5",
		"deepseek-ai/deepseek-v4.1-flash",
		"claude-3-5-sonnet+thinking",
		"qwen3:32b",
	} {
		var buffer bytes.Buffer
		reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{staleRow(model, upload.ServerClock{})})
		if !strings.Contains(buffer.String(), " "+model+" collectedAt=") {
			t.Errorf("model %q was altered:\n%s", model, buffer.String())
		}
	}
}

// The bound is the contract's own (160 UTF-16 units), and a cut must be visible
// so a reader knows the name is not complete. A name that FITS the contract
// bound must be printed whole: the ellipsis budget belongs to over-long values,
// not to a legal 160-rune name.
func TestReportWithheldOutcomesMarksTruncation(t *testing.T) {
	for _, length := range []int{157, 158, 159, 160} {
		name := strings.Repeat("m", length)
		var buffer bytes.Buffer
		reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{staleRow(name, upload.ServerClock{})})

		if !strings.Contains(buffer.String(), " "+name+" collectedAt=") {
			t.Errorf("a %d-rune model name within the contract bound was altered:\n%s", length, buffer.String())
		}
		if strings.Contains(buffer.String(), "...") {
			t.Errorf("a %d-rune model name was marked truncated:\n%s", length, buffer.String())
		}
	}

	long := strings.Repeat("m", 200)
	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{staleRow(long, upload.ServerClock{})})

	out := buffer.String()
	if strings.Contains(out, long) {
		t.Fatalf("a 200-rune model name was printed whole:\n%s", out)
	}
	if !strings.Contains(out, " "+strings.Repeat("m", 157)+"... collectedAt=") {
		t.Fatalf("a long model name was not cut to the 157-rune prefix plus an ellipsis:\n%s", out)
	}

	// 161 is the first length past the bound: the printed name is exactly the
	// 157-rune prefix plus the ellipsis, and nothing of rune 158 survives.
	cut := strings.Repeat("m", 161)
	buffer.Reset()
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{staleRow(cut, upload.ServerClock{})})
	if !strings.Contains(buffer.String(), " "+strings.Repeat("m", 157)+"... collectedAt=") {
		t.Fatalf("a 161-rune name was not cut to 157 runes plus an ellipsis:\n%s", buffer.String())
	}
	if strings.Contains(buffer.String(), strings.Repeat("m", 158)) {
		t.Fatalf("a 161-rune name leaked more than the 157-rune prefix:\n%s", buffer.String())
	}

	// The cap counts runes, not bytes: a multibyte name inside the bound prints
	// whole and one past it is cut at the same rune count.
	wide := strings.Repeat("模", 160)
	buffer.Reset()
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{staleRow(wide, upload.ServerClock{})})
	if !strings.Contains(buffer.String(), " "+wide+" collectedAt=") {
		t.Fatalf("a 160-rune multibyte name was altered:\n%s", buffer.String())
	}
	buffer.Reset()
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{staleRow(strings.Repeat("模", 161), upload.ServerClock{})})
	if !strings.Contains(buffer.String(), " "+strings.Repeat("模", 157)+"... collectedAt=") {
		t.Fatalf("a 161-rune multibyte name was not cut at rune 157:\n%s", buffer.String())
	}
}

// Without the server's own time there is nothing to measure against, so the
// report must not claim agreement it cannot show — and it must say the check
// could not be made, otherwise an operator reading the log cannot tell a
// confirmed-good clock from an unmeasured one. The device attribution still
// holds: it comes from the server's key, not from the clock.
func TestReportWithheldOutcomesWithoutAServerClockMakesNoClaim(t *testing.T) {
	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{{Status: "stale"}})

	out := buffer.String()
	if strings.Contains(out, "local clock agrees with the server") || strings.Contains(out, "within the measured resolution") {
		t.Fatalf("claimed a clock agreement with no server time to compare:\n%s", out)
	}
	if !strings.Contains(out, "check this machine's clock") {
		t.Fatalf("without a measurement the clock hint must remain:\n%s", out)
	}
	if !strings.Contains(out, "no usable server Date") {
		t.Fatalf("the report does not say the clock check could not be made:\n%s", out)
	}
	if !strings.Contains(out, "bound to this same device id") {
		t.Fatalf("the unknown-clock branch lost the device attribution:\n%s", out)
	}
}

// A model name comes from a local session file, so it can carry a newline and
// forge lines in the sync log. The rejected-rows report prints the same fields
// unescaped; the stale listing must not add a second forge point.
func TestReportWithheldOutcomesNeutralizesRowValues(t *testing.T) {
	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{
		staleRow("model\nTokenBoard upload: forged line", knownClock(300*time.Millisecond, 60*time.Millisecond)),
	})

	out := buffer.String()
	for _, line := range strings.Split(strings.TrimRight(out, "\n"), "\n") {
		if strings.HasPrefix(line, "TokenBoard upload: forged line") {
			t.Fatalf("a model name forged its own log line:\n%s", out)
		}
	}
	if strings.Count(out, "\n") != 3 {
		t.Fatalf("the stale listing produced %d lines, want summary + row + clock:\n%s",
			strings.Count(out, "\n"), out)
	}
}

// A newline is not the only thing a log viewer treats as a line break. The C1
// block carries NEL (U+0085, a line break) and CSI (U+009B, an escape-sequence
// introducer), and U+2028/U+2029 are Unicode line/paragraph separators; the
// sanitizer must neutralize them the same way.
func TestReportWithheldOutcomesNeutralizesUnicodeLineBreaks(t *testing.T) {
	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{
		staleRow("model\u0085x\u009by\u2028z\u2029w", knownClock(300*time.Millisecond, 60*time.Millisecond)),
	})

	out := buffer.String()
	for _, forged := range []string{"\u0085", "\u009b", "\u2028", "\u2029"} {
		if strings.Contains(out, forged) {
			t.Fatalf("model name kept line-breaking control %q:\n%q", forged, out)
		}
	}
	if !strings.Contains(out, "model_x_y_z_w collectedAt=") {
		t.Fatalf("unicode controls were not replaced one-for-one:\n%q", out)
	}
	if got := strings.Count(out, "\n"); got != 3 {
		t.Fatalf("the stale report spans %d lines, want summary + row + clock:\n%q", got, out)
	}
}
