package upload

import (
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
)

// maxServerNamedRejects mirrors the server's maxIngestErrorDetails: one 400
// names at most that many rows, and the isolation round budget is derived from
// it. TestIsolationBudgetCoversAFullBatch pins the literals (32 and the
// 200-row batch arithmetic) exactly like the TypeScript collector's
// upload-batches.test.ts does; that TS test also guards this mirror by reading
// the server source, and it disappears with its package. This test carries the
// mirror comparison on the Go side so the cross-language guard survives
// (issue #59).
func TestErrorDetailCapMirrorsTheServer(t *testing.T) {
	source := readServerErrorDetailsSource(t)
	declared := regexp.MustCompile(`export const maxIngestErrorDetails = (\d+)`).FindStringSubmatch(source)
	if declared == nil {
		t.Fatal("server error-details.ts no longer declares `export const maxIngestErrorDetails = <n>` on one line")
	}
	declaredCap, err := strconv.Atoi(declared[1])
	if err != nil {
		t.Fatalf("parse maxIngestErrorDetails: %v", err)
	}
	if declaredCap != maxServerNamedRejects {
		t.Fatalf("server maxIngestErrorDetails = %d, want the client mirror %d", declaredCap, maxServerNamedRejects)
	}
}

// readServerErrorDetailsSource walks up from the test's working directory to
// the server's error-details module, failing (not skipping) when it is
// missing: a checkout without the server source cannot validate this mirror.
func readServerErrorDetailsSource(t *testing.T) string {
	t.Helper()
	directory, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	for depth := 0; depth < 8; depth++ {
		candidate := filepath.Join(directory, "apps", "web", "app", "features", "ingest", "error-details.ts")
		if content, err := os.ReadFile(candidate); err == nil {
			return string(content)
		}
		parent := filepath.Dir(directory)
		if parent == directory {
			break
		}
		directory = parent
	}
	t.Fatal("could not find apps/web/app/features/ingest/error-details.ts above the test working directory")
	return ""
}
