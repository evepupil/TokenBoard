package cli

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/upload"
)

// A rate-limited upload records the server's own floor in the shared deferral file the
// skill's retry chain reads before re-collecting. The in-process retry only sleeps up to
// five seconds of it; the file is what keeps the scheduled runner from hitting the server
// again on its fixed cadence.
func TestSyncRateLimitedUploadRecordsTheServerFloor(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer server.Close()

	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	code, _, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitTransient {
		t.Fatalf("code = %d stderr=%q, want %d", code, stderr, ExitTransient)
	}
	if !strings.Contains(stderr, "server asked for a retry no earlier than") {
		t.Errorf("stderr %q lacks the deferral notice", stderr)
	}
	entry, ok := upload.LoadDeferral(stateDir, "grok-build")
	if !ok {
		t.Fatal("deferral entry missing")
	}
	resume, err := time.Parse(time.RFC3339, entry.ResumeNotBefore)
	if err != nil {
		t.Fatalf("unparseable resumeNotBefore %q: %v", entry.ResumeNotBefore, err)
	}
	if remaining := time.Until(resume); remaining <= 0 || remaining > 2*time.Second {
		t.Errorf("resumeNotBefore %s is not the 1s server floor", entry.ResumeNotBefore)
	}
}

func TestSyncSuccessClearsTheRecordedServerFloor(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/check") {
			_ = json.NewEncoder(w).Encode(map[string]any{"existing": []any{}})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"upserted": 1})
	}))
	defer server.Close()

	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	if _, err := upload.RecordDeferral(stateDir, "grok-build", time.Minute, "Upload failed with status 429", time.Now()); err != nil {
		t.Fatal(err)
	}
	code, _, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitOK {
		t.Fatalf("code = %d stderr=%q", code, stderr)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "upload-deferral.json")); !os.IsNotExist(err) {
		t.Errorf("deferral file still present after a delivered upload: %v", err)
	}
}
