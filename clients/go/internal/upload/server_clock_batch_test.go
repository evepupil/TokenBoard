package upload

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// The local clock must be sampled when the response headers arrive, not after
// the body has been parsed: a body that takes seconds to arrive would otherwise
// look like a clock that is seconds ahead, and the report would blame the
// operator's clock for a network delay.
func TestUploadSamplesLocalClockAtHeaderArrival(t *testing.T) {
	serverTime := time.Now().UTC().Truncate(time.Second)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/check") {
			_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
			return
		}
		w.Header().Set("Date", serverTime.UTC().Format(http.TimeFormat))
		w.WriteHeader(http.StatusOK)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		// The body arrives well after the headers.
		time.Sleep(1500 * time.Millisecond)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"upserted": 0,
			"outcomes": []map[string]any{{"index": 0, "status": "stale"}},
			"counts":   map[string]any{"received": 1, "written": 0, "same": 0, "protected": 0, "stale": 1, "unknown": 0},
		})
	}))
	defer server.Close()

	snapshot := baseSnapshot("gpt-5", 17)
	result, err := UploadSnapshots(t.Context(), testConfig(server.URL), []contract.Snapshot{snapshot}, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	if !result.ServerClock.Known {
		t.Fatal("server clock not captured")
	}
	// The body took 1.5s; the local sample must not have moved with it. The
	// bound matches the diagnostic's own 2s threshold: the server time is
	// floored to the whole second, so a correct pairing can still measure up
	// to ~1s of apparent skew from truncation alone (verified 3/300 red at 1s).
	if skew := result.ServerClock.Local.Sub(result.ServerClock.Server); skew > 2*time.Second {
		t.Fatalf("local clock sampled %s after the server's, so a slow body looks like clock skew", skew)
	}
}

// A stale row belongs to the response that classified it. When a run uploads
// several batches, the clock in the report must come from the batch that
// produced the stale rows, not from an earlier, unrelated one.
func TestUploadAttributesTheClockToTheBatchThatReportedStale(t *testing.T) {
	firstDate := time.Now().UTC().Truncate(time.Second)
	secondDate := firstDate.Add(30 * time.Second)
	var uploadCalls int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/check") {
			_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
			return
		}
		uploadCalls++
		if uploadCalls == 1 {
			w.Header().Set("Date", firstDate.UTC().Format(http.TimeFormat))
			_ = json.NewEncoder(w).Encode(map[string]any{
				"upserted": snapshotBatchSize,
				"counts": map[string]any{"received": snapshotBatchSize, "written": snapshotBatchSize,
					"same": 0, "protected": 0, "stale": 0, "unknown": 0},
			})
			return
		}
		w.Header().Set("Date", secondDate.UTC().Format(http.TimeFormat))
		_ = json.NewEncoder(w).Encode(map[string]any{
			"upserted": 0,
			"outcomes": []map[string]any{{"index": 0, "status": "stale"}},
			"counts":   map[string]any{"received": 1, "written": 0, "same": 0, "protected": 0, "stale": 1, "unknown": 0},
		})
	}))
	defer server.Close()

	// Enough rows to force two ingest batches: the first is fully accepted, the
	// second reports one stale row.
	snapshots := make([]contract.Snapshot, 0, snapshotBatchSize+1)
	for index := 0; index < snapshotBatchSize+1; index++ {
		snapshot := baseSnapshot("gpt-5", int64(17+index))
		snapshot.Model = strings.Repeat("m", 1) + string(rune('a'+index%26)) + "-" + itoa(index)
		snapshots = append(snapshots, snapshot)
	}

	result, err := UploadSnapshots(t.Context(), testConfig(server.URL), snapshots, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Withheld) != 1 || result.Withheld[0].Status != "stale" {
		t.Fatalf("expected one withheld stale row, got %+v", result.Withheld)
	}
	if !result.ServerClock.Known {
		t.Fatal("server clock not captured")
	}
	if !result.ServerClock.Server.Equal(secondDate) {
		t.Errorf("report clock came from %s, want the stale batch's %s",
			result.ServerClock.Server.Format(time.RFC3339Nano), secondDate.Format(time.RFC3339Nano))
	}
}

func itoa(value int) string {
	if value == 0 {
		return "0"
	}
	digits := ""
	for value > 0 {
		digits = string(rune('0'+value%10)) + digits
		value /= 10
	}
	return digits
}
