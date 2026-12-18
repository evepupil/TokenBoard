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

// A stale verdict is a comparison between the server's stored timestamp and the
// snapshot's collectedAt. To say whether a clock fault could explain it, the
// report needs the server's own time at response time — captured with the
// response, not recomputed later after retries and body reads.
func TestUploadCapturesServerClockForWithheldRows(t *testing.T) {
	// The Date header carries whole seconds and net/http formats it by TRUNCATING,
	// so the server reading sits up to 1s in the past of the instant that produced
	// it, and `Local` is sampled after that. A bound tighter than ~1s + latency is
	// not a property of the code, and asserting one makes this test flaky.
	serverTime := time.Now().UTC().Truncate(time.Second)
	// A /check response carries its own Date header (httptest adds one to every
	// response), deliberately a hour off: only the INGEST response's Date is the
	// clock this diagnostic reports.
	checkTime := serverTime.Add(-time.Hour)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/check") {
			w.Header().Set("Date", checkTime.Format(http.TimeFormat))
			_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
			return
		}
		w.Header().Set("Date", serverTime.Format(http.TimeFormat))
		_ = json.NewEncoder(w).Encode(map[string]any{
			"upserted": 0,
			"outcomes": []map[string]any{{"index": 0, "status": "stale"}},
			"counts":   map[string]any{"received": 1, "written": 0, "same": 0, "protected": 0, "stale": 1, "unknown": 0},
		})
	}))
	defer server.Close()

	snapshot := baseSnapshot("gpt-5", 17)
	snapshot.Source = contract.SourceClaudeCode
	result, err := UploadSnapshots(t.Context(), testConfig(server.URL), []contract.Snapshot{snapshot}, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Withheld) != 1 || result.Withheld[0].Status != "stale" {
		t.Fatalf("expected one withheld stale row, got %+v", result.Withheld)
	}
	clock := result.Withheld[0].Clock
	if !clock.Known {
		t.Fatal("server clock not captured from the response Date header")
	}
	if !clock.Server.Equal(serverTime) {
		t.Errorf("server clock = %s, want the ingest response's %s (a /check Date of %s means the clock was taken from the wrong response)",
			clock.Server.Format(time.RFC3339Nano), serverTime.Format(time.RFC3339Nano), checkTime.Format(time.RFC3339Nano))
	}
	// Direction carries information the magnitude alone does not: because Date is
	// floored, the pair's bias is one-way (Local can only sit at or after Server).
	// A Local earlier than Server therefore means the reading was not paired with
	// the response that produced it.
	if clock.Local.Before(clock.Server) {
		t.Errorf("local clock %s precedes the server's floored %s, so the pair was not taken from this response",
			clock.Local.Format(time.RFC3339Nano), clock.Server.Format(time.RFC3339Nano))
	}
	if clock.Local.Sub(clock.Server) > 2*time.Second {
		t.Errorf("local clock %s sits more than the 2s the diagnostic claims to resolve from the server's %s",
			clock.Local.Format(time.RFC3339Nano), clock.Server.Format(time.RFC3339Nano))
	}
}

// A malformed Date header is not a clock reading. It must leave the clock
// unknown rather than injecting a zero time into the diagnostic.
func TestUploadIgnoresMalformedServerDate(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/check") {
			_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
			return
		}
		w.Header().Set("Date", "not-a-date")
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
	if len(result.Withheld) != 1 {
		t.Fatalf("expected one withheld row, got %+v", result.Withheld)
	}
	if result.Withheld[0].Clock.Known {
		t.Fatalf("a malformed Date header was accepted as a clock reading: %+v", result.Withheld[0].Clock)
	}
}

// A proxy can strip Date entirely. That is an absent measurement, not an
// agreement, so the diagnostic flag must stay off.
func TestUploadWithoutServerDateLeavesClockUnknown(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/check") {
			_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
			return
		}
		w.Header()["Date"] = nil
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
	if len(result.Withheld) != 1 {
		t.Fatalf("expected one withheld row, got %+v", result.Withheld)
	}
	if result.Withheld[0].Clock.Known {
		t.Fatalf("a missing Date header was accepted as a clock reading: %+v", result.Withheld[0].Clock)
	}
}
