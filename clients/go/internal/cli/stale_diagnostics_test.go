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

// A `stale` verdict is actionable only if the log says WHICH rows it covers: the
// usageDate spread is what separates an in-flight race (today's rows, recurring a
// few at a time) from the cursor's pending-retry rotation (ancient dates replayed
// up to the 30-group limit). Cap the listing so one bad run cannot bury the sync
// log, and name the overflow instead of hiding it.
func TestReportWithheldOutcomesNamesStaleRows(t *testing.T) {
	withheld := make([]upload.WithheldSnapshot, 0, 12)
	for index := 0; index < 12; index++ {
		withheld = append(withheld, upload.WithheldSnapshot{
			Status: "stale",
			Snapshot: contract.Snapshot{
				Source:      contract.SourceClaudeCode,
				UsageDate:   "2026-12-17",
				Model:       "claude-sonnet-4-5",
				CollectedAt: "2026-12-17T08:06:27.507Z",
			},
		})
	}

	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, withheld, upload.ServerClock{
		Local:  time.Date(2026, 12, 17, 8, 16, 27, 807_000_000, time.UTC),
		Server: time.Date(2026, 12, 17, 8, 16, 27, 507_000_000, time.UTC),
		Known:  true,
	})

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
// The rows are deliberately distinct so the assertion can tell "the first ten
// stale rows" from "any ten stale rows".
func TestReportWithheldOutcomesCapsOnlyStaleRowsInOrder(t *testing.T) {
	withheld := make([]upload.WithheldSnapshot, 0, 16)
	for index := 0; index < 8; index++ {
		withheld = append(withheld, upload.WithheldSnapshot{
			Status: "unknown",
			Snapshot: contract.Snapshot{
				Source:    contract.SourceClaudeCode,
				UsageDate: "2026-12-17",
				Model:     "other-row",
			},
		})
	}
	for index := 0; index < 13; index++ {
		withheld = append(withheld, upload.WithheldSnapshot{
			Status: "stale",
			Snapshot: contract.Snapshot{
				Source:    contract.SourceClaudeCode,
				UsageDate: "2026-12-17",
				Model:     fmt.Sprintf("stale-row-%02d", index),
			},
		})
	}

	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, withheld, upload.ServerClock{})

	out := buffer.String()
	if strings.Contains(out, "other-row") {
		t.Fatalf("a non-stale row was listed as stale:\n%s", out)
	}
	for index := 0; index < 10; index++ {
		want := fmt.Sprintf("stale-row-%02d", index)
		if !strings.Contains(out, want+" collectedAt=") {
			t.Fatalf("stale row %s was not listed:\n%s", want, out)
		}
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
// The tolerance has to be wider than the header's own resolution. `Date` is
// second-granular and the pair also carries one-way network latency, so a
// reading inside ~2s proves nothing about a sub-second clock fault — claiming a
// tighter agreement would be an over-claim, not a diagnosis.
func TestReportWithheldOutcomesClockAdviceFollowsTheObservedSkew(t *testing.T) {
	stale := []upload.WithheldSnapshot{{
		Status:   "stale",
		Snapshot: contract.Snapshot{Source: contract.SourceClaudeCode, UsageDate: "2026-10-03", Model: "m"},
	}}

	server := time.Date(2026, 12, 17, 8, 16, 27, 507_000_000, time.UTC)

	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, stale, upload.ServerClock{
		Local:  server.Add(300 * time.Millisecond),
		Server: server,
		Known:  true,
	})
	out := buffer.String()
	if strings.Contains(out, "check this machine's clock") {
		t.Fatalf("a 0.3s skew still told the operator to check the clock:\n%s", out)
	}
	if !strings.Contains(out, "no clock fault larger than about 2s is excluded") {
		t.Fatalf("the report does not state the band the measurement excludes:\n%s", out)
	}
	// The clock being in sync rules the clock out. It does NOT identify what did
	// write the newer row, and naming one candidate as the cause is what this
	// diagnostic got wrong before: same-machine run overlap was measured away
	// (240 runs, zero overlap), yet the log kept blaming a concurrent run.
	// The clock being in sync rules out a LARGE fault, but the band is ~2s wide
	// (second-granular Date plus latency), so a sub-2s difference cannot be
	// measured and cannot be excluded as the thing that decided a close race.
	// The message must claim only the exclusion it measured.
	if strings.Contains(out, "not the cause") {
		t.Fatalf("the report claimed more than the band can exclude:\n%s", out)
	}
	if !strings.Contains(out, "excluded") {
		t.Fatalf("the report does not say what the measurement excludes:\n%s", out)
	}
	if !strings.Contains(out, "newer collectedAt") {
		t.Fatalf("the report does not say what the server actually holds:\n%s", out)
	}
	// The band branch reports no direction: a sub-2s reading is dominated by the
	// Date header's floor and network latency, and both bias the measurement in
	// one direction (positive), so a small "ahead of" is not a signal.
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
	buffer.Reset()
	reportWithheldOutcomes(&buffer, stale, upload.ServerClock{
		Local:  server.Add(-1200 * time.Millisecond),
		Server: server,
		Known:  true,
	})
	if strings.Contains(buffer.String(), "check this machine's clock") {
		t.Fatalf("a 1.2s reading, inside the Date header's resolution, raised the clock warning:\n%s", buffer.String())
	}

	buffer.Reset()
	reportWithheldOutcomes(&buffer, stale, upload.ServerClock{
		Local:  server.Add(-45 * time.Second),
		Server: server,
		Known:  true,
	})
	if !strings.Contains(buffer.String(), "check this machine's clock") {
		t.Fatalf("a 45s skew must still raise the clock warning:\n%s", buffer.String())
	}
	// A real fault must not fall through to the in-band message: the skew branch
	// names the fault and its direction, the band branch only hedges. Asserting
	// the band message's own marker stays absent keeps the two branches distinct
	// even if their wording drifts apart later.
	if strings.Contains(buffer.String(), "no clock fault larger than about 2s") {
		t.Fatalf("a 45s skew was still hedged as in-band:\n%s", buffer.String())
	}
	// Direction is the actionable half: a stale verdict means the timestamp this
	// machine sent looked OLD to the server, so a clock running behind is the
	// matching fault. A fast clock produces the opposite verdict, so the two
	// must not read the same.
	if !strings.Contains(buffer.String(), "behind") {
		t.Fatalf("a clock reading behind the server was not reported as such:\n%s", buffer.String())
	}

	buffer.Reset()
	reportWithheldOutcomes(&buffer, stale, upload.ServerClock{
		Local:  server.Add(45 * time.Second),
		Server: server,
		Known:  true,
	})
	if !strings.Contains(buffer.String(), "ahead of") {
		t.Fatalf("a clock reading ahead of the server was not reported as such:\n%s", buffer.String())
	}
	if strings.Contains(buffer.String(), "behind") {
		t.Fatalf("a clock reading ahead of the server was reported as behind:\n%s", buffer.String())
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
		reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{{
			Status:   "stale",
			Snapshot: contract.Snapshot{Source: contract.SourceClaudeCode, UsageDate: "2026-12-17", Model: model},
		}}, upload.ServerClock{})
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
		reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{{
			Status:   "stale",
			Snapshot: contract.Snapshot{Source: contract.SourceClaudeCode, UsageDate: "2026-12-17", Model: name},
		}}, upload.ServerClock{})

		if !strings.Contains(buffer.String(), " "+name+" collectedAt=") {
			t.Errorf("a %d-rune model name within the contract bound was altered:\n%s", length, buffer.String())
		}
		if strings.Contains(buffer.String(), "...") {
			t.Errorf("a %d-rune model name was marked truncated:\n%s", length, buffer.String())
		}
	}

	long := strings.Repeat("m", 200)
	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{{
		Status:   "stale",
		Snapshot: contract.Snapshot{Source: contract.SourceClaudeCode, UsageDate: "2026-12-17", Model: long},
	}}, upload.ServerClock{})

	out := buffer.String()
	if strings.Contains(out, long) {
		t.Fatalf("a 200-rune model name was printed whole:\n%s", out)
	}
	if !strings.Contains(out, "...") {
		t.Fatalf("truncation is not visible:\n%s", out)
	}
}

// Without the server's own time there is nothing to measure against, so the
// report must not claim agreement it cannot show — and it must say the check
// could not be made, otherwise an operator reading the log cannot tell a
// confirmed-good clock from an unmeasured one.
func TestReportWithheldOutcomesWithoutAServerClockMakesNoClaim(t *testing.T) {
	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{{Status: "stale"}}, upload.ServerClock{})

	out := buffer.String()
	if strings.Contains(out, "local clock agrees with the server") {
		t.Fatalf("claimed a clock agreement with no server time to compare:\n%s", out)
	}
	if !strings.Contains(out, "check this machine's clock") {
		t.Fatalf("without a measurement the clock hint must remain:\n%s", out)
	}
	if !strings.Contains(out, "no usable server Date") {
		t.Fatalf("the report does not say the clock check could not be made:\n%s", out)
	}
}

// A model name comes from a local session file, so it can carry a newline and
// forge lines in the sync log. The rejected-rows report prints the same fields
// unescaped; the stale listing must not add a second forge point.
func TestReportWithheldOutcomesNeutralizesRowValues(t *testing.T) {
	var buffer bytes.Buffer
	reportWithheldOutcomes(&buffer, []upload.WithheldSnapshot{{
		Status: "stale",
		Snapshot: contract.Snapshot{
			Source:    contract.SourceClaudeCode,
			UsageDate: "2026-12-17",
			Model:     "model\nTokenBoard upload: forged line",
		},
	}}, upload.ServerClock{
		Local:  time.Date(2026, 12, 17, 8, 16, 27, 807_000_000, time.UTC),
		Server: time.Date(2026, 12, 17, 8, 16, 27, 507_000_000, time.UTC),
		Known:  true,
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
