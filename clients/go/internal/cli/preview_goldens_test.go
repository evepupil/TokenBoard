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
// testdata/ and are minted with UPDATE_PREVIEW_GOLDENS=1; the shadow job was
// removed in v0.7.0, and this gate is now the only fixture coverage.
//
// The GUI sources are not covered: they need a language server, which CI does
// not run (the retired shadow job skipped them for the same reason).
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

	// A hostile ambient value for the reader selector: every SQLite-backed
	// provider must consult the injected environment, so a machine (or CI
	// image) that exports TOKENBOARD_SQLITE_BIN cannot fail the gate or point
	// it at a different executable.
	t.Setenv("TOKENBOARD_SQLITE_BIN", "/nonexistent-sqlite")

	// Seal every configuration key the providers read. The injected map below
	// is the only environment the providers see — an unlisted (or non-sealed)
	// key would still resolve to "" here, so the list is documentation of what
	// the corpus depends on, not a switch. CI is clean, but the mint command
	// is documented for developer machines, where an inherited TOKENBOARD_UNTIL
	// or TOKENBOARD_CCUSAGE_CONFIG would fail an otherwise green run (or,
	// worse, read the real environment). The fixture assignments below fill
	// the keys that must point somewhere.
	sealed := map[string]string{"TOKENBOARD_HOOK_MODE": ""}
	for _, key := range []string{
		"TOKENBOARD_ENDPOINT", "TOKENBOARD_UPLOAD_TOKEN",
		"TOKENBOARD_CCUSAGE_CONFIG", "TOKENBOARD_CCUSAGE_TIMEOUT_MS",
		"TOKENBOARD_CODEX_BATCH_SIZE", "TOKENBOARD_CODEX_HOMES_JSON",
		"TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON", "TOKENBOARD_CODEX_DAILY_TIMEOUT_MS",
		"TOKENBOARD_CODEX_SESSION_TIMEOUT_MS",
		"TOKENBOARD_DSH_SESSION_ROOT", "TOKENBOARD_DEFAULT_SINCE",
		"TOKENBOARD_DYNAMIC_CCUSAGE_CONFIG", "TOKENBOARD_SINCE", "TOKENBOARD_UNTIL",
		"TOKENBOARD_SQLITE_BIN", "TOKENBOARD_CONFIG_DIR", "TOKENBOARD_STATE_DIR",
		"TOKENBOARD_COLLECTOR_DIAGNOSTICS",
		"TOKENBOARD_ANTIGRAVITY_LANGUAGE_SERVER", "TOKENBOARD_ANTIGRAVITY_READY_TIMEOUT_MS",
		// The five routing knobs, because they are part of the configuration surface
		// the claude provider reads (spec L231): the switch turns renaming on, the
		// diagnostics switch mounts the stage-1 scan, the decisions cap decides when
		// renaming stops, the ledger budget raises the pass deadline on a machine whose
		// ledger outgrew the default, and the lock token decides whether claude-code runs.
		// Listing them keeps the inventory honest - and the leak they cannot seal is
		// the home directory, which no env key controls, so that one gets an injected
		// Options.HomeDir below.
		"TOKENBOARD_ROUTING", "TOKENBOARD_ROUTING_DIAGNOSTICS",
		"TOKENBOARD_ROUTING_DECISIONS_MAX", "TOKENBOARD_ROUTING_LEDGER_BUDGET_MS",
		"TOKENBOARD_COLLECTOR_LOCK_TOKEN",
	} {
		sealed[key] = ""
	}

	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			envValues := make(map[string]string, len(sealed)+len(assignments))
			for key, value := range sealed {
				envValues[key] = value
			}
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
				// The writer must lay out every database and the ignore bait;
				// deleting a row or a file from the corpus without noticing is
				// exactly the drift the goldens cannot see on their own.
				conversations := filepath.Join(home, ".gemini", "antigravity-cli", "conversations")
				entries, err := os.ReadDir(conversations)
				if err != nil {
					t.Fatalf("read antigravity fixture: %v", err)
				}
				databases := 0
				for _, entry := range entries {
					if strings.HasSuffix(entry.Name(), ".db") {
						databases++
					}
				}
				if databases != 6 {
					t.Fatalf("antigravity fixture has %d databases, want 6", databases)
				}
				if _, err := os.Stat(filepath.Join(conversations, "README.txt")); err != nil {
					t.Fatalf("antigravity fixture is missing the ignore bait: %v", err)
				}
			}
			env := func(key string) string { return envValues[key] }
			options := Options{Source: testCase.source, Since: "all", Timezone: "UTC", HookMode: testCase.hook}
			if testCase.source == "claude-code" {
				// Claude is the one source whose plumbing reaches the operator's home:
				// the gateway ledger roots the routing loader probes are
				// $XDG_CONFIG_HOME/magpie and ~/.config/magpie, and no fixture
				// assignment points them anywhere (spec L231). Sealing
				// TOKENBOARD_ROUTING is what keeps this round from consulting a
				// ledger at all, so the injection is a boundary rather than an
				// observable difference today - and it is the boundary that has to
				// hold the day a home-read is added ahead of the switch. HOME is
				// sealed to the same directory so nothing resolves the real one
				// beside Options.HomeDir.
				home := t.TempDir()
				options.HomeDir = home
				t.Setenv("HOME", home)
				t.Setenv("USERPROFILE", home)
			}
			stateDir := t.TempDir()
			outcome, err := collectAll(context.Background(), options, env, stateDir, "", io.Discard)
			if err != nil {
				t.Fatalf("collect %s: %v", testCase.source, err)
			}
			if len(outcome.failures) > 0 {
				t.Fatalf("collect %s reported failures: %+v", testCase.source, outcome.failures)
			}
			if len(outcome.snapshots) == 0 {
				t.Fatalf("collect %s produced no snapshots from the fixtures", testCase.source)
			}
			if testCase.hook {
				// The snapshots alone cannot tell the hook path from a full
				// preview on this corpus (both cold starts yield the same
				// rows), so the gate asserts the hook run's own side effects:
				// it acknowledges through cursors, and the cursor file lands
				// in the state directory. Without these, routing hook mode to
				// the preview path would leave every assertion green.
				// The cursor file names are spelled out rather than imported
				// from the providers so the artifact names are pinned as well.
				cursor := map[string]string{"claude-code": "claude-code-cursor.json", "codex": "codex-cursor.json"}[testCase.source]
				if cursor == "" {
					t.Fatalf("no hook cursor known for %s", testCase.source)
				}
				if _, err := os.Stat(filepath.Join(stateDir, cursor)); err != nil {
					t.Fatalf("hook run did not write %s: %v", cursor, err)
				}
				if testCase.source == "codex" && len(outcome.codexAcknowledgement) == 0 {
					t.Fatalf("hook run for codex acknowledged no cursor scopes")
				}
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
	gotLines := strings.Split(strings.TrimSuffix(string(got), "\n"), "\n")
	wantLines := strings.Split(strings.TrimSuffix(string(want), "\n"), "\n")
	common := len(gotLines)
	if len(wantLines) < common {
		common = len(wantLines)
	}
	for index := 0; index < common; index++ {
		if gotLines[index] != wantLines[index] {
			return "first difference at line " + strconv.Itoa(index+1) +
				":\n  got:  " + gotLines[index] + "\n  want: " + wantLines[index] + "\n"
		}
	}
	if len(gotLines) != len(wantLines) {
		longer, side := gotLines, "got"
		if len(wantLines) > len(gotLines) {
			longer, side = wantLines, "want"
		}
		end := common + 3
		if end > len(longer) {
			end = len(longer)
		}
		return "common " + strconv.Itoa(common) + " lines are identical; " + side + " has " +
			strconv.Itoa(len(longer)-common) + " extra line(s) starting at line " +
			strconv.Itoa(common+1) + ":\n  " + strings.Join(longer[common:end], "\n  ") + "\n"
	}
	return "no difference in " + strconv.Itoa(len(gotLines)) + " lines\n"
}
