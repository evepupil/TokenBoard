package cli

import (
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/fixtures"
)

// TestPreviewGoldensMatchFixtures is the Go-only replacement for the shadow
// job's fixture coverage (issue #59 stage 2): each file-backed source, the two
// hook paths, and antigravity-cli collect from the shared fixture corpus and
// must reproduce the committed snapshot exactly. The goldens live under
// testdata/ and are minted with UPDATE_PREVIEW_GOLDENS=1; the shadow job still
// runs until v0.7.0, and this gate keeps the coverage after it goes.
//
// The GUI sources are not covered: they need a language server, which CI does
// not run (the shadow job skips them for the same reason).
func TestPreviewGoldensMatchFixtures(t *testing.T) {
	cases := []struct {
		name        string
		source      string
		hook        bool
		antigravity bool
	}{
		{name: "claude-code", source: "claude-code"},
		{name: "codex", source: "codex"},
		{name: "opencode", source: "opencode"},
		{name: "pi", source: "pi"},
		{name: "grok-build", source: "grok-build"},
		{name: "deepseek-harness", source: "deepseek-harness"},
		{name: "claude-code-hook", source: "claude-code", hook: true},
		{name: "codex-hook", source: "codex", hook: true},
		{name: "antigravity-cli", source: "antigravity-cli", antigravity: true},
	}

	root := t.TempDir()
	assignments, err := fixtures.Write(root)
	if err != nil {
		t.Fatalf("write fixtures: %v", err)
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			envValues := map[string]string{"TOKENBOARD_HOOK_MODE": ""}
			for _, assignment := range assignments {
				envValues[assignment.Name] = assignment.Value
			}
			if testCase.hook {
				// The providers branch on the variable, not on Options.
				envValues["TOKENBOARD_HOOK_MODE"] = "1"
			}
			if testCase.antigravity {
				// antigravity-cli has no environment override for its
				// conversations directory; both implementations resolve it
				// under the home directory, so the fixture home replaces HOME
				// for the duration of the subtest.
				home := t.TempDir()
				if err := fixtures.WriteAntigravityCLI(filepath.Join(home, ".gemini", "antigravity-cli")); err != nil {
					t.Fatalf("write antigravity fixture: %v", err)
				}
				t.Setenv("HOME", home)
				t.Setenv("USERPROFILE", home)
			}
			env := func(key string) string {
				if value, ok := envValues[key]; ok {
					return value
				}
				return os.Getenv(key)
			}
			options := Options{Source: testCase.source, Since: "all", Timezone: "UTC", HookMode: testCase.hook}
			outcome, err := collectAll(context.Background(), options, env, t.TempDir(), "", io.Discard)
			if err != nil {
				t.Fatalf("collect %s: %v", testCase.source, err)
			}
			if len(outcome.failures) > 0 {
				t.Fatalf("collect %s reported failures: %+v", testCase.source, outcome.failures)
			}
			if len(outcome.snapshots) == 0 {
				t.Fatalf("collect %s produced no snapshots from the fixtures", testCase.source)
			}
			got := normalizePreviewSnapshots(t, outcome.snapshots)
			goldenPath := filepath.Join("testdata", "preview-goldens", testCase.name+".json")
			if os.Getenv("UPDATE_PREVIEW_GOLDENS") != "" {
				if err := os.MkdirAll(filepath.Dir(goldenPath), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(goldenPath, got, 0o644); err != nil {
					t.Fatal(err)
				}
				return
			}
			want, err := os.ReadFile(goldenPath)
			if err != nil {
				t.Fatalf("read golden (mint it with UPDATE_PREVIEW_GOLDENS=1): %v", err)
			}
			if string(got) != string(want) {
				t.Fatalf("snapshots differ from %s (regenerate with UPDATE_PREVIEW_GOLDENS=1 and review the diff):\n%s", goldenPath, diffPreview(got, want))
			}
		})
	}
}

// normalizePreviewSnapshots strips wall-clock fields and sorts rows into a
// canonical order so the comparison pins semantics, not run time or map order.
func normalizePreviewSnapshots(t *testing.T, snapshots []contract.Snapshot) []byte {
	t.Helper()
	encoded, err := json.Marshal(snapshots)
	if err != nil {
		t.Fatal(err)
	}
	var rows []map[string]any
	if err := json.Unmarshal(encoded, &rows); err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		delete(row, "collectedAt")
	}
	sort.Slice(rows, func(left, right int) bool {
		leftKey, _ := json.Marshal(rows[left])
		rightKey, _ := json.Marshal(rows[right])
		return string(leftKey) < string(rightKey)
	})
	rendered, err := json.MarshalIndent(rows, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return append(rendered, '\n')
}

func diffPreview(got, want []byte) string {
	const limit = 20
	gotLines := strings.Split(strings.TrimSuffix(string(got), "\n"), "\n")
	wantLines := strings.Split(strings.TrimSuffix(string(want), "\n"), "\n")
	for index := 0; index < len(gotLines) && index < len(wantLines) && index < limit; index++ {
		if gotLines[index] != wantLines[index] {
			return "first difference at line " + strconv.Itoa(index+1) +
				":\n  got:  " + gotLines[index] + "\n  want: " + wantLines[index] + "\n"
		}
	}
	return "lengths differ: got " + strconv.Itoa(len(gotLines)) + " lines, want " + strconv.Itoa(len(wantLines)) + " lines"
}
