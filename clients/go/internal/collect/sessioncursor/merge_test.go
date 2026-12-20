package sessioncursor

import (
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

func mergeRow(model string, cost float64, unpriced bool) contract.Snapshot {
	return contract.Snapshot{
		Source:       contract.SourceClaudeCode,
		UsageDate:    "2026-05-09",
		Timezone:     "UTC",
		Model:        model,
		InputTokens:  10,
		TotalTokens:  10,
		CostUSD:      cost,
		Unpriced:     unpriced,
		SessionCount: 1,
		CollectedAt:  "2026-05-09T10:00:00.000Z",
	}
}

// The merge folds cached and fresh snapshots for the same day/model by summing their
// counters. The unpriced marker is the OR of the parts: if any contributing share had no
// price, the merged cost is a lower bound even though it is now non-zero — the hook path
// routinely merges a priced fresh share with a cached one priced under an older catalogue.
func TestMergeSnapshotsOrsTheUnpricedMarker(t *testing.T) {
	merged := MergeSnapshots([]contract.Snapshot{
		mergeRow("gpt-5", 1, false),
		mergeRow("gpt-5", 0, true),
	})
	if len(merged) != 1 {
		t.Fatalf("merged = %+v", merged)
	}
	if merged[0].CostUSD != 1 || !merged[0].Unpriced {
		t.Fatalf("merged row must keep the priced part and the marker: %+v", merged[0])
	}
	if err := merged[0].Validate(); err != nil {
		t.Fatalf("merged snapshot must validate: %v", err)
	}

	priced := MergeSnapshots([]contract.Snapshot{
		mergeRow("gpt-5", 1, false),
		mergeRow("gpt-5", 2, false),
	})
	if priced[0].Unpriced {
		t.Fatalf("fully priced merge must not carry the marker: %+v", priced[0])
	}
}
