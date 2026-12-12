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
// it. The TypeScript collector's upload-batches.test.ts used to guard the
// mirror by reading the server source; this test carries the same guard on the
// Go side so it survives that package's deletion (issue #59).
func TestErrorDetailCapMirrorsTheServer(t *testing.T) {
	// Pin the literals too: reading the file back only proves the two sides
	// agree, not that the isolation budget still covers a full batch. This
	// mirrors the TS test's first assertion pair.
	if maxServerNamedRejects != 32 {
		t.Fatalf("maxServerNamedRejects = %d, want the server's documented 32", maxServerNamedRejects)
	}
	if maxIsolationRounds != (snapshotBatchSize+31)/32 {
		t.Fatalf("maxIsolationRounds = %d, want ceil(%d/32)", maxIsolationRounds, snapshotBatchSize)
	}
	if maxIsolationRounds*maxServerNamedRejects < snapshotBatchSize {
		t.Fatalf("isolation budget %d rows cannot drain one full batch of %d", maxIsolationRounds*maxServerNamedRejects, snapshotBatchSize)
	}

	source := readServerErrorDetailsSource(t)
	declared := regexp.MustCompile(`export const maxIngestErrorDetails = (\d+)`).FindStringSubmatch(source)
	if declared == nil {
		t.Fatal("server error-details.ts no longer declares `export const maxIngestErrorDetails = <n>` on one line")
	}
	cap, err := strconv.Atoi(declared[1])
	if err != nil {
		t.Fatalf("parse maxIngestErrorDetails: %v", err)
	}
	if cap != maxServerNamedRejects {
		t.Fatalf("server maxIngestErrorDetails = %d, want the client mirror %d", cap, maxServerNamedRejects)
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
