package routing_test

import (
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/nativepricing"
)

// testCorpus builds the corpus shape the routing helpers read. Every name used
// below is an exact pricing key, so the fuzzy stage never moves a lookup to
// another row, and the miss names are spelled so that no candidate key is
// contained in them at a price-key boundary.
func testCorpus(rows map[string]nativepricing.CorpusModel) *nativepricing.Corpus {
	return &nativepricing.Corpus{
		Models:         rows,
		ExactOnlyNames: map[string]bool{},
		ContextLimits:  map[string]int64{},
	}
}

// flatRates is a row with the four base rates and no tiers, which is what a
// catalogue entry looks like before models.dev cost.tiers grafts above bands.
// Both service-tier multipliers default to one, meaning no multiplier.
func flatRates(input, output, cacheRead, cacheCreate float64) nativepricing.CorpusModel {
	return nativepricing.CorpusModel{
		Input:          input,
		Output:         output,
		CacheRead:      cacheRead,
		CacheCreate:    cacheCreate,
		FastMultiplier: 1,
		FlexMultiplier: 1,
	}
}

func band(value float64) *float64 { return &value }

func threshold(value int64) *int64 { return &value }

// TestSamePriceTrivalent pins the three-value verdict of the design: only
// "both sides answered and every rate the claude cost path reads is equal" is
// same-price. Anything else - one side missing, both sides missing, a different
// band or a different threshold - is not, so the caller renames and the row lands
// on `unpriced` instead of keeping a wrong alias price.
func TestSamePriceTrivalent(t *testing.T) {
	t.Setenv(nativepricing.ModelAliasesEnv, "")

	const (
		left       = "bailian/deepseek-v4.1-flash"
		right      = "deepseek-v4-1-flash"
		missLeft   = "zzqx-missing-91f3"
		missRight  = "zzqx-missing-92f4"
		atPrefixed = "@cf/deepseek-v4.1-flash"
		emptyName  = ""
		atMillis   = int64(1_766_000_000_000)
	)

	base := func() nativepricing.CorpusModel {
		return flatRates(3.1e-7, 1.23e-6, 1e-8, 3.875e-7)
	}

	tests := []struct {
		name       string
		mutate     func(rows map[string]nativepricing.CorpusModel)
		lhs, rhs   string
		fast       bool
		wantSame   bool
		wantLhsHit bool
		wantRhsHit bool
	}{
		{
			name: "both sides answer with the same rates",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
				rows[right] = base()
			},
			lhs: left, rhs: right,
			wantSame: true, wantLhsHit: true, wantRhsHit: true,
		},
		{
			name: "the left side has no price",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[right] = base()
			},
			lhs: missLeft, rhs: right,
			wantSame: false, wantLhsHit: false, wantRhsHit: true,
		},
		{
			name: "the right side has no price",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
			},
			lhs: left, rhs: missRight,
			wantSame: false, wantLhsHit: true, wantRhsHit: false,
		},
		{
			// Two unpriced members are the rename case, not a no-op: the alias
			// price the row carries is the wrong one either way.
			name: "neither side has a price",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
			},
			lhs: missLeft, rhs: missRight,
			wantSame: false, wantLhsHit: false, wantRhsHit: false,
		},
		{
			name: "an input rate differs",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
				other := base()
				other.Input = 1.5e-7
				rows[right] = other
			},
			lhs: left, rhs: right,
			wantSame: false, wantLhsHit: true, wantRhsHit: true,
		},
		{
			name: "a cache rate differs",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
				other := base()
				other.CacheCreate = 5e-7
				rows[right] = other
			},
			lhs: left, rhs: right,
			wantSame: false, wantLhsHit: true, wantRhsHit: true,
		},
		{
			// The grok-4-20 pair from the design: identical base rates, one row
			// carries the long-context gradient and the other does not.
			name: "the above bands differ while the base rates match",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				withBands := base()
				withBands.InputAbove = band(6.2e-7)
				withBands.OutputAbove = band(2.46e-6)
				withBands.CacheReadAbove = band(2e-8)
				withBands.CacheCreateAbove = band(7.75e-7)
				withBands.LongContextThreshold = threshold(200000)
				rows[left] = withBands
				rows[right] = base()
			},
			lhs: left, rhs: right,
			wantSame: false, wantLhsHit: true, wantRhsHit: true,
		},
		{
			// A nil band bills that bucket at the base rate, yet it is still a
			// different published row, so the design counts it as different.
			name: "a nil band against a band equal to the base rate",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
				explicit := base()
				explicit.InputAbove = band(3.1e-7)
				rows[right] = explicit
			},
			lhs: left, rhs: right,
			wantSame: false, wantLhsHit: true, wantRhsHit: true,
		},
		{
			name: "the long-context threshold differs",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				lhsRow := base()
				lhsRow.InputAbove = band(6.2e-7)
				lhsRow.LongContextThreshold = threshold(200000)
				rhsRow := base()
				rhsRow.InputAbove = band(6.2e-7)
				rhsRow.LongContextThreshold = threshold(272000)
				rows[left] = lhsRow
				rows[right] = rhsRow
			},
			lhs: left, rhs: right,
			wantSame: false, wantLhsHit: true, wantRhsHit: true,
		},
		{
			name: "the fast multiplier is ignored for non-fast usage",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
				slow := base()
				slow.FastMultiplier = 2
				rows[right] = slow
			},
			lhs: left, rhs: right, fast: false,
			wantSame: true, wantLhsHit: true, wantRhsHit: true,
		},
		{
			name: "the fast multiplier decides a fast row",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
				slow := base()
				slow.FastMultiplier = 2
				rows[right] = slow
			},
			lhs: left, rhs: right, fast: true,
			wantSame: false, wantLhsHit: true, wantRhsHit: true,
		},
		{
			// Flex is the Codex service tier, applied per bucket by that adapter,
			// so a claude same-price verdict must not move with it.
			name: "the flex multiplier is ignored",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
				flex := base()
				flex.FlexMultiplier = 3
				rows[right] = flex
			},
			lhs: left, rhs: right, fast: true,
			wantSame: true, wantLhsHit: true, wantRhsHit: true,
		},
		{
			// These four describe how a row was found or where it came from, not
			// what a request costs. The design's qwen pair turns on exactly this:
			// a derived cache rate and an explicit one at the same number are the
			// same price, so comparing the flags would rename for nothing.
			name: "the lookup-only flags are ignored",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[left] = base()
				other := base()
				other.ExactOnly = true
				other.ExactOnlyOverride = true
				other.Source = nativepricing.SourceBuiltin
				other.CacheReadExplicit = true
				other.CacheCreateExplicit = true
				rows[right] = other
			},
			lhs: left, rhs: right, fast: true,
			wantSame: true, wantLhsHit: true, wantRhsHit: true,
		},
		{
			// Corpus.Find treats the empty name as contained in an `@`-prefixed
			// models.dev key, and the prepared corpus has those, so an unnamed
			// candidate has to read as a miss instead of borrowing that row.
			name: "an empty name does not borrow an at-prefixed row",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[atPrefixed] = base()
			},
			lhs: emptyName, rhs: atPrefixed,
			wantSame: false, wantLhsHit: false, wantRhsHit: true,
		},
		{
			// A name that is only whitespace is a miss, judged on the same trimmed
			// value the lookup uses, so the two can never disagree about what counts
			// as a name.
			name: "a whitespace-only name is not a lookup",
			mutate: func(rows map[string]nativepricing.CorpusModel) {
				rows[atPrefixed] = base()
			},
			lhs: " \t", rhs: atPrefixed,
			wantSame: false, wantLhsHit: false, wantRhsHit: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rows := map[string]nativepricing.CorpusModel{}
			tc.mutate(rows)
			corpus := testCorpus(rows)
			same, lhsHit, rhsHit := routing.SamePrice(corpus, tc.lhs, tc.rhs, atMillis, tc.fast)
			if same != tc.wantSame || lhsHit != tc.wantLhsHit || rhsHit != tc.wantRhsHit {
				t.Fatalf("SamePrice(%q, %q, fast=%v) = (%v, %v, %v), want (%v, %v, %v)",
					tc.lhs, tc.rhs, tc.fast, same, lhsHit, rhsHit,
					tc.wantSame, tc.wantLhsHit, tc.wantRhsHit)
			}
		})
	}
}

// TestSamePriceUsesTheEventTimestamp pins that the verdict is taken at the time
// the caller supplies rather than from a static row: the two scheduled DeepSeek
// ids change rates with the instant a request ran, so the same pair of names can
// only be same-price while the schedule says so.
func TestSamePriceUsesTheEventTimestamp(t *testing.T) {
	t.Setenv(nativepricing.ModelAliasesEnv, "")

	corpus := testCorpus(map[string]nativepricing.CorpusModel{
		"deepseek-v4-flash": flatRates(1e-7, 2e-7, 3e-7, 4e-7),
	})

	// A weekday inside the scheduled window: the peak hours and a following
	// off-peak hour are the pair whose rates differ.
	peak := time.Date(2026, 12, 28, 2, 30, 0, 0, time.UTC).UnixMilli()
	offPeak := time.Date(2026, 12, 28, 5, 30, 0, 0, time.UTC).UnixMilli()
	peakRow, ok := corpus.FindAt("deepseek-v4-flash", peak)
	if !ok {
		t.Fatal("the scheduled model does not answer at the peak instant")
	}
	offPeakRow, ok := corpus.FindAt("deepseek-v4-flash", offPeak)
	if !ok {
		t.Fatal("the scheduled model does not answer at the off-peak instant")
	}
	if peakRow.Input == offPeakRow.Input {
		t.Fatal("the fixture instants carry the same rates, so they cannot pin the time basis")
	}

	corpus.Models["flash-peak-copy"] = peakRow

	if same, lhsHit, rhsHit := routing.SamePrice(corpus, "deepseek-v4-flash", "flash-peak-copy", peak, false); !same || !lhsHit || !rhsHit {
		t.Fatalf("same-price at the peak instant = (%v, %v, %v), want true for all", same, lhsHit, rhsHit)
	}
	if same, _, _ := routing.SamePrice(corpus, "deepseek-v4-flash", "flash-peak-copy", offPeak, false); same {
		t.Fatal("the scheduled row moved at the off-peak instant, so the pair is no longer same-price")
	}

	// The same name surrounded by whitespace has to reach the scheduled identity
	// rather than the static row: the schedule is picked by an exact normalized
	// name, not by a price-key boundary, so an untrimmed spelling would quietly
	// price a different set of rates.
	if same, lhsHit, rhsHit := routing.SamePrice(corpus, " deepseek-v4-flash ", "flash-peak-copy", peak, false); !same || !lhsHit || !rhsHit {
		t.Fatalf("padded name at the peak instant = (%v, %v, %v), want true for all", same, lhsHit, rhsHit)
	}
	if same, _, _ := routing.SamePrice(corpus, " deepseek-v4-flash ", "flash-peak-copy", offPeak, false); same {
		t.Fatal("the padded name did not follow the schedule, so the lookup skipped the trim")
	}
}

func TestSamePriceRejectsANilCorpus(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("SamePrice with no corpus must panic instead of reporting a verdict")
		}
	}()
	routing.SamePrice(nil, "a-model", "b-model", 1, false)
}

// TestPickTargetMemberIdIsPreferred pins the fallback order: the member id the
// user configured, then the vendor's own spelling, then the member id again with
// no price, which is the direction magpie's own pricing chain takes.
func TestPickTargetMemberIdIsPreferred(t *testing.T) {
	t.Setenv(nativepricing.ModelAliasesEnv, "")

	const (
		memberId   = "deepseek-v4.1-flash"
		vendorName = "deepseek-v4-1-flash-261017"
		missName   = "zzqx-missing-93f5"
	)
	const atMillis = int64(1_766_000_000_000)

	tests := []struct {
		name       string
		rows       map[string]nativepricing.CorpusModel
		model      string
		served     string
		wantTarget string
		wantPriced bool
	}{
		{
			name: "the member id is priced",
			rows: map[string]nativepricing.CorpusModel{
				memberId:   flatRates(3.1e-7, 1.23e-6, 1e-8, 3.875e-7),
				vendorName: flatRates(1e-6, 2e-6, 1e-7, 5e-7),
			},
			model: memberId, served: vendorName,
			wantTarget: memberId, wantPriced: true,
		},
		{
			name: "only the vendor spelling is priced",
			rows: map[string]nativepricing.CorpusModel{
				vendorName: flatRates(1e-6, 2e-6, 1e-7, 5e-7),
			},
			model: missName, served: vendorName,
			wantTarget: vendorName, wantPriced: true,
		},
		{
			name:  "neither spelling is priced",
			rows:  map[string]nativepricing.CorpusModel{},
			model: missName, served: "zzqx-missing-94f6",
			wantTarget: missName, wantPriced: false,
		},
		{
			// A published zero rate is a price: the row exists, so the model is
			// not unpriced.
			name: "a free row still counts as priced",
			rows: map[string]nativepricing.CorpusModel{
				memberId: flatRates(0, 0, 0, 0),
			},
			model: memberId, served: vendorName,
			wantTarget: memberId, wantPriced: true,
		},
		{
			name: "an empty member id falls through to the vendor spelling",
			rows: map[string]nativepricing.CorpusModel{
				vendorName: flatRates(1e-6, 2e-6, 1e-7, 5e-7),
			},
			model: "", served: vendorName,
			wantTarget: vendorName, wantPriced: true,
		},
		{
			// Nothing usable stays nothing usable, and it must not borrow the
			// price of an `@`-prefixed row that Find hands out for an empty
			// name: the helper never invents a target, and the caller keeps its
			// own fail-closed checks.
			name: "no usable spelling at all",
			rows: map[string]nativepricing.CorpusModel{
				"@cf/deepseek-v4.1-flash": flatRates(1e-6, 2e-6, 1e-7, 5e-7),
			},
			model: "", served: "",
			wantTarget: "", wantPriced: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			target, priced := routing.PickTarget(testCorpus(tc.rows), tc.model, tc.served, atMillis)
			if target != tc.wantTarget || priced != tc.wantPriced {
				t.Fatalf("PickTarget(%q, %q) = (%q, %v), want (%q, %v)",
					tc.model, tc.served, target, priced, tc.wantTarget, tc.wantPriced)
			}
		})
	}
}

func TestPickTargetRejectsANilCorpus(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("PickTarget with no corpus must panic instead of reporting a target")
		}
	}()
	routing.PickTarget(nil, "a-model", "b-model", 1)
}
