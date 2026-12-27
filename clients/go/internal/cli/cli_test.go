package cli

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
)

func run(t *testing.T, env map[string]string, args ...string) (int, string, string) {
	t.Helper()
	if env == nil {
		env = map[string]string{}
	}
	// Every command takes the run lock in the state directory; without an
	// override that would be the real ~/.tokenboard, so tests would contend
	// with the machine's own collector and pollute its state.
	if _, ok := env["TOKENBOARD_STATE_DIR"]; !ok {
		stateDir := t.TempDir()
		_ = os.Chmod(stateDir, 0o700)
		env["TOKENBOARD_STATE_DIR"] = stateDir
	}
	lookup := func(key string) string { return env[key] }
	var stdout, stderr bytes.Buffer
	code := RunWithEnv(context.Background(), args, lookup, &stdout, &stderr)
	return code, stdout.String(), stderr.String()
}

// grokHomeFixture writes a minimal Grok Build session tree and returns its
// home, so a sync/preview run has a source that actually collects. Tests that
// exercise upload, lock and pause behaviour use it instead of a source with no
// provider, which would fail fast as unimplemented.
func grokHomeFixture(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	dir := filepath.Join(home, "sessions", "enc-cwd", "session-1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	event := `{"method":"_x.ai/session/update","timestamp":1785498182,"params":{"update":{"sessionUpdate":"turn_completed","usage":{"inputTokens":1000,"outputTokens":10,"cachedReadTokens":0,"modelUsage":{"grok-4.5":{"inputTokens":1000,"outputTokens":10,"cachedReadTokens":0}}}}}}`
	if err := os.WriteFile(filepath.Join(dir, "updates.jsonl"), []byte(event+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return home
}

// dshHomeFixture writes one plain-text DSH session whose assistant/message
// carries usage, so a preview/sync run exercises the registered provider
// through the real --source resolution rather than the provider's own tests.
func dshHomeFixture(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	dir := filepath.Join(home, "sessions", "project", "session-1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	event := `{"type":"assistant/message","seq":1,"time":1786702920000,` +
		`"data":{"turn":1,"step":0,` +
		`"message":{"id":"m","role":"assistant","source":{"kind":"model","model":"deepseek-v4-pro"}},` +
		`"usage":{"inputTokens":1000,"outputTokens":10,"cacheReadTokens":0,"cacheWriteTokens":0}}}`
	if err := os.WriteFile(filepath.Join(dir, "session.jsonl"), []byte(event+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return home
}

func buildSkillsTarball(t *testing.T) []byte {
	t.Helper()
	var buffer bytes.Buffer
	gz := gzip.NewWriter(&buffer)
	archive := tar.NewWriter(gz)
	for name, body := range map[string][]byte{
		"tokenboard/SKILL.md":         []byte("# TokenBoard\n"),
		"tokenboard/scripts/sync.mjs": []byte("export default 1\n"),
	} {
		if err := archive.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := archive.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if err := archive.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func TestSelfUpdateSkillCommandInstallsTheSkillTree(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "TokenBoard", "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := buildSkillsTarball(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/evepupil/TokenBoard/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/evepupil/TokenBoard/releases/tag/v9.9.9", http.StatusFound)
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/tag/v9.9.9", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("tag page"))
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/v9.9.9/tokenboard_skills.tar.gz", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(asset)
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/v9.9.9/checksums.txt", func(w http.ResponseWriter, r *http.Request) {
		sum := sha256.Sum256(asset)
		_, _ = fmt.Fprintf(w, "%x  tokenboard_skills.tar.gz\n", sum)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	var stdout, stderr bytes.Buffer
	code := RunWithEnv(context.Background(), []string{"self-update", "skill"}, func(key string) string {
		switch key {
		case "TOKENBOARD_CONFIG_DIR":
			return dir
		case "TOKENBOARD_RELEASE_BASE_URL":
			return server.URL
		}
		return ""
	}, &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("exit %d, stderr: %s", code, stderr.String())
	}
	installed, err := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
	if err != nil || string(installed) != "# TokenBoard\n" {
		t.Fatalf("skill tree not installed: %q, %v", installed, err)
	}
	if !strings.Contains(stdout.String(), `"updated": true`) {
		t.Fatalf("JSON payload missing updated: %s", stdout.String())
	}
}

func TestSelfUpdateSkillCommandRefusesACheckoutTreeWithoutForce(t *testing.T) {
	dir := t.TempDir()
	checkout := filepath.Join(dir, "TokenBoard")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	code := RunWithEnv(context.Background(), []string{"self-update", "skill"}, func(key string) string {
		if key == "TOKENBOARD_CONFIG_DIR" {
			return dir
		}
		return ""
	}, &stdout, &stderr)
	if code != ExitFailure {
		t.Fatalf("exit = %d, want failure; stderr: %s", code, stderr.String())
	}
	if !strings.Contains(stderr.String(), "inside a git checkout") || !strings.Contains(stderr.String(), "--force") {
		t.Fatalf("stderr does not explain the checkout gate: %s", stderr.String())
	}
}

func TestSelfUpdateSkillCommandRefusesAScheduledAfterTheSubcommand(t *testing.T) {
	var stdout, stderr bytes.Buffer
	code := RunWithEnv(context.Background(), []string{"self-update", "skill", "--scheduled"}, func(string) string {
		return ""
	}, &stdout, &stderr)
	if code != ExitUsage {
		t.Fatalf("exit = %d, want usage error; stderr: %s", code, stderr.String())
	}
}

// skillsReleaseServerForCLI serves a release carrying only the skills asset.
// The binary archive is deliberately absent: these tests exercise the repair
// subcommand, which never downloads the binary.
func skillsReleaseServerForCLI(t *testing.T, tag string) (*httptest.Server, []byte) {
	t.Helper()
	asset := buildSkillsTarball(t)
	mux := http.NewServeMux()
	mux.HandleFunc("/evepupil/TokenBoard/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/evepupil/TokenBoard/releases/tag/"+tag, http.StatusFound)
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/tag/"+tag, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("tag page"))
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/"+tag+"/tokenboard_skills.tar.gz", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(asset)
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/"+tag+"/checksums.txt", func(w http.ResponseWriter, r *http.Request) {
		sum := sha256.Sum256(asset)
		_, _ = fmt.Fprintf(w, "%x  tokenboard_skills.tar.gz\n", sum)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server, asset
}

// --force is the documented override for a checkout-resident tree, so it has
// to actually reach the install path — the refusal test alone would stay green
// if --force were parsed and then dropped. --force=true is accepted too: the
// bare-flag spellings are what scripts write.
func TestSelfUpdateSkillForceReplacesACheckoutTree(t *testing.T) {
	for _, flag := range []string{"--force", "--force=true"} {
		dir := t.TempDir()
		checkout := filepath.Join(dir, "TokenBoard")
		skillDir := filepath.Join(checkout, "skills", "tokenboard")
		if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(skillDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		server, _ := skillsReleaseServerForCLI(t, "v9.9.9")
		var stdout, stderr bytes.Buffer
		code := RunWithEnv(context.Background(), []string{"self-update", "skill", flag}, func(key string) string {
			switch key {
			case "TOKENBOARD_CONFIG_DIR":
				return dir
			case "TOKENBOARD_RELEASE_BASE_URL":
				return server.URL
			}
			return ""
		}, &stdout, &stderr)
		if code != ExitOK {
			t.Fatalf("%s: exit = %d, stderr: %s", flag, code, stderr.String())
		}
		installed, err := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
		if err != nil || string(installed) != "# TokenBoard\n" {
			t.Fatalf("%s: the forced repair did not replace the tree: %q, %v", flag, installed, err)
		}
	}
}

func TestSelfUpdateSkillRejectsAnInvalidForceValue(t *testing.T) {
	code, _, stderr := run(t, nil, "self-update", "skill", "--force=maybe")
	if code != ExitUsage {
		t.Fatalf("exit = %d, want usage error; stderr: %s", code, stderr)
	}
	if !strings.Contains(stderr, "Invalid --force value") {
		t.Fatalf("stderr = %q, want the invalid value named", stderr)
	}
}

// `self-update --force skill` used to dispatch as a plain binary update and
// swallow the subcommand word; the operator thought they had forced a skill
// repair while the binary itself was being swapped.
func TestSelfUpdateRejectsAPositionalSkillArgument(t *testing.T) {
	code, _, stderr := run(t, nil, "self-update", "--force", "skill")
	if code != ExitUsage {
		t.Fatalf("exit = %d, want usage error; stderr: %s", code, stderr)
	}
	if !strings.Contains(stderr, "self-update skill --force") {
		t.Fatalf("stderr = %q, want the working spelling named", stderr)
	}
}

// Two skill writers at once can prune each other's only backup; the repair
// takes the same self-update.lock the automatic path holds, and a contender
// yields without touching the network. Yielding is a failed repair, not a
// success: the lock holder only syncs the skill when the binary changed, so
// the report is transient and tells the caller to retry.
func TestSelfUpdateSkillYieldsToAnotherUpdateHoldingItsLock(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "TokenBoard", "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	lock, err := state.Acquire(filepath.Join(dir, "self-update.lock"), time.Second)
	if err != nil || lock == nil {
		t.Fatalf("could not take the lock for the test: %v", err)
	}
	defer func() { _ = lock.Release() }()

	var requests int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		http.NotFound(w, r)
	}))
	defer server.Close()

	var stdout, stderr bytes.Buffer
	code := RunWithEnv(context.Background(), []string{"self-update", "skill"}, func(key string) string {
		switch key {
		case "TOKENBOARD_CONFIG_DIR":
			return dir
		case "TOKENBOARD_RELEASE_BASE_URL":
			return server.URL
		}
		return ""
	}, &stdout, &stderr)
	if code != ExitTransient {
		t.Fatalf("exit = %d, want %d; stderr: %s", code, ExitTransient, stderr.String())
	}
	if requests != 0 {
		t.Errorf("the yielding repair made %d release requests, want none", requests)
	}
	if !strings.Contains(stderr.String(), "already in progress") || !strings.Contains(stderr.String(), "did not run") {
		t.Errorf("stderr = %q, want a note that the repair did not run", stderr.String())
	}
}

// A repair resolves the feed's latest release; when that is ahead of the
// running binary the tree now carries scripts the binary was not built
// against. The warning names the skew and the pin that avoids it.
func TestSelfUpdateSkillWarnsWhenTheRepairIsAheadOfTheBinary(t *testing.T) {
	previous := Version
	Version = "1.2.3"
	defer func() { Version = previous }()

	dir := t.TempDir()
	skillDir := filepath.Join(dir, "TokenBoard", "skills", "tokenboard")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	server, _ := skillsReleaseServerForCLI(t, "v9.9.9")
	var stdout, stderr bytes.Buffer
	code := RunWithEnv(context.Background(), []string{"self-update", "skill"}, func(key string) string {
		switch key {
		case "TOKENBOARD_CONFIG_DIR":
			return dir
		case "TOKENBOARD_RELEASE_BASE_URL":
			return server.URL
		}
		return ""
	}, &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("exit = %d, stderr: %s", code, stderr.String())
	}
	if !strings.Contains(stderr.String(), "runs 1.2.3") {
		t.Fatalf("stderr = %q, want the version skew named", stderr.String())
	}
}

func TestVersionExitsOK(t *testing.T) {
	code, stdout, _ := run(t, nil, "version")
	if code != ExitOK || !strings.Contains(stdout, "tokenboard") {
		t.Errorf("code=%d stdout=%q", code, stdout)
	}
}

func TestUnknownCommandIsUsageError(t *testing.T) {
	code, stdout, stderr := run(t, nil, "nonsense")
	if code != ExitUsage {
		t.Errorf("exit = %d, want %d", code, ExitUsage)
	}
	if stdout != "" {
		t.Errorf("usage must not touch stdout: %q", stdout)
	}
	if !strings.Contains(stderr, "Usage:") {
		t.Errorf("stderr %q lacks usage", stderr)
	}
	// The usage line already starts with "Usage: "; wrapping it in another
	// prefix printed "Usage: Usage: tokenboard ..." on every unknown command.
	if strings.Contains(stderr, "Usage: Usage:") {
		t.Errorf("stderr %q repeats the Usage prefix", stderr)
	}
}

// TestTransientExitCodeMatchesTheSkillContract pins the literal the skill
// scripts mirror (scheduled-retry.mjs transientSyncExitCode): a change on one
// side without the other turns every transient failure into a plain failure
// (or retries something permanent).
func TestTransientExitCodeMatchesTheSkillContract(t *testing.T) {
	if ExitTransient != 75 {
		t.Fatalf("ExitTransient = %d, want 75 (skills/tokenboard/scripts/scheduled-retry.mjs)", ExitTransient)
	}
}

func TestShadowCommandIsGone(t *testing.T) {
	// The dual-run comparison was retired with the TypeScript collector
	// (issue #59, v0.7.0): `shadow` must be rejected like any other unknown
	// word, and the usage line must stop advertising it.
	code, stdout, stderr := run(t, nil, "shadow", "--source", "claude-code")
	if code != ExitUsage {
		t.Errorf("exit = %d, want %d", code, ExitUsage)
	}
	if stdout != "" {
		t.Errorf("usage must not touch stdout: %q", stdout)
	}
	if !strings.Contains(stderr, "Usage:") {
		t.Errorf("stderr %q lacks usage", stderr)
	}
	if strings.Contains(stderr, "shadow") {
		t.Errorf("stderr %q still names the retired command", stderr)
	}
	if strings.Contains(usageLine(), "shadow") {
		t.Errorf("usage line still advertises shadow: %q", usageLine())
	}
}

func TestNoArgsShowsUsageOnStderr(t *testing.T) {
	code, stdout, stderr := run(t, nil)
	if code != ExitUsage {
		t.Errorf("exit = %d", code)
	}
	if stdout != "" || !strings.Contains(stderr, "Usage:") {
		t.Errorf("stdout=%q stderr=%q", stdout, stderr)
	}
}

func TestInvalidSourceIsUsageError(t *testing.T) {
	// A literal that cannot become a source name; "kimi" joined the closed
	// set with the ccusage tool family.
	code, _, stderr := run(t, nil, "preview", "--source", "not-a-source")
	if code != ExitUsage || !strings.Contains(stderr, "Invalid source") {
		t.Errorf("code=%d stderr=%q", code, stderr)
	}
}

// A concrete --source whose provider is not implemented in this client fails
// fast, the way the TS CLI fails when a single source cannot be collected.
// Every contract source now has a provider, so the case is driven by removing
// one from the registry.
func TestPreviewUnimplementedConcreteSourceFailsFast(t *testing.T) {
	// Every source in the contract now has a provider, so the path is driven
	// by unregistering one: running the real Codex provider here would scan the
	// machine's own session store.
	restore := collect.Unregister(contract.SourceCodex)
	t.Cleanup(restore)
	code, _, stderr := run(t, map[string]string{"TOKENBOARD_TIMEZONE": "UTC"}, "preview", "--source", "codex")
	if code != ExitFailure || !strings.Contains(stderr, "not implemented") {
		t.Errorf("code=%d stderr=%q", code, stderr)
	}
}

// Every source the contract declares must have a registered provider, because
// the failure mode without one is silent: an all-source run skips a source
// with no provider as "not implemented in this client yet" and still exits 0.
// That is exactly how the twelve ccusage tool sources drifted out of this
// client after upstream PR #25 added them TS-side — adding a source to
// contract without a provider must fail here, not ship.
func TestEveryContractSourceHasAProvider(t *testing.T) {
	for _, source := range contract.AllSources() {
		if _, ok := collect.Lookup(source); !ok {
			t.Errorf("source %q has no registered provider", source)
		}
	}
}

// An all-source preview over a home with no sessions prints an empty array:
// every missing store is skipped as unavailable, not reported as a failure.
func TestPreviewAllSourcesWithNoSessionsPrintsEmptyArray(t *testing.T) {
	// Every provider home is pointed at an empty temp directory: a developer
	// machine that has real sessions would otherwise be read by the all-source
	// run and this would stop being a test of the empty case. Claude Code,
	// Codex and the ccusage tool family have no local directory to point at
	// (ccusage owns those scans), so their providers are stubbed instead of
	// running a real ccusage over the machine's home — the tools now include
	// widely used ones (amp, kimi, zcode) that a developer machine may well
	// have data for.
	stubSource(t, contract.SourceClaudeCode, stubProvider{})
	stubSource(t, contract.SourceCodex, stubProvider{})
	for _, source := range contract.CcusageToolSources() {
		stubSource(t, source, stubProvider{})
	}
	code, stdout, _ := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_GROK_HOME":    t.TempDir(),
		"TOKENBOARD_DSH_HOME":     t.TempDir(),
		"TOKENBOARD_PI_AGENT_DIR": t.TempDir(),
		"TOKENBOARD_OPENCODE_DB":  filepath.Join(t.TempDir(), "absent.db"),
	}, "preview")
	if code != ExitOK {
		t.Fatalf("code = %d", code)
	}
	if strings.TrimSpace(stdout) != "[]" {
		t.Errorf("preview output %q, want []", stdout)
	}
}

// The DeepSeek Harness provider is reachable through the real --source
// resolution: an installed session previews its snapshot, and with no session
// present the source is skipped rather than reported as collected with zero
// usage.
func TestPreviewDeepSeekHarnessSource(t *testing.T) {
	code, stdout, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE": "UTC",
		"TOKENBOARD_DSH_HOME": dshHomeFixture(t),
	}, "preview", "--source", "deepseek-harness")
	if code != ExitOK {
		t.Fatalf("code = %d stderr=%q", code, stderr)
	}
	var snapshots []map[string]any
	if err := json.Unmarshal([]byte(stdout), &snapshots); err != nil {
		t.Fatalf("stdout not JSON: %q", stdout)
	}
	if len(snapshots) != 1 {
		t.Fatalf("snapshots = %v, want 1", snapshots)
	}
	// The fixture event (2026-08-14) predates the deepseek-v4 schedule cutoff
	// (2026-08-16 16:00Z), so it bills at the old rates:
	// 1000*0.435e-6 + 10*0.87e-6 = 0.0004437.
	if snapshots[0]["source"] != "deepseek-harness" || snapshots[0]["model"] != "deepseek-v4-pro" {
		t.Errorf("snapshot = %v", snapshots[0])
	}
	if costUsd, ok := snapshots[0]["costUsd"].(float64); !ok || math.Abs(costUsd-0.0004437) > 1e-12 {
		t.Errorf("costUsd = %v, want 0.0004437", snapshots[0]["costUsd"])
	}

	code, _, stderr = run(t, map[string]string{
		"TOKENBOARD_TIMEZONE": "UTC",
		"TOKENBOARD_DSH_HOME": t.TempDir(),
	}, "preview", "--source", "deepseek-harness")
	if code != ExitFailure || !strings.Contains(stderr, "No DeepSeek Harness sessions found") {
		t.Errorf("empty DSH home: code=%d stderr=%q", code, stderr)
	}
}

func TestSyncRequiresEndpointAndToken(t *testing.T) {
	code, _, stderr := run(t, map[string]string{"TOKENBOARD_TIMEZONE": "UTC"}, "sync")
	if code != ExitFailure {
		t.Errorf("code = %d", code)
	}
	if !strings.Contains(stderr, "TOKENBOARD_ENDPOINT") || !strings.Contains(stderr, "TOKENBOARD_UPLOAD_TOKEN") {
		t.Errorf("stderr %q lacks both missing names", stderr)
	}
}

func TestSyncUploadsAndReportsCounts(t *testing.T) {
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
	code, stdout, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitOK {
		t.Fatalf("code = %d stderr=%q", code, stderr)
	}
	var result map[string]any
	if err := json.Unmarshal([]byte(stdout), &result); err != nil {
		t.Fatalf("stdout not JSON: %q", stdout)
	}
	if _, ok := result["upserted"]; !ok {
		t.Errorf("result lacks upserted: %v", result)
	}
	// The TS collector prints per-phase timings next to the upload result and
	// the skill's notify forwards them into the coordinator run record; a Go
	// sync that printed none would silently lose the phase attribution once
	// the client switch happens.
	timings, ok := result["timings"].(map[string]any)
	if !ok {
		t.Fatalf("result lacks timings: %v", result)
	}
	for _, phase := range []string{"collect", "upload", "cursorAck"} {
		if value, ok := timings[phase].(float64); !ok || value < 0 {
			t.Errorf("timings[%s] = %v, want a non-negative number", phase, timings[phase])
		}
	}
}

func TestSyncDeepSeekHarnessUploadsAndReportsCounts(t *testing.T) {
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
	code, stdout, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_DSH_HOME":     dshHomeFixture(t),
	}, "sync", "--source", "deepseek-harness")
	if code != ExitOK {
		t.Fatalf("code = %d stderr=%q", code, stderr)
	}
	var result map[string]any
	if err := json.Unmarshal([]byte(stdout), &result); err != nil {
		t.Fatalf("stdout not JSON: %q", stdout)
	}
	if _, ok := result["upserted"]; !ok {
		t.Errorf("result lacks upserted: %v", result)
	}
}

func TestSyncTransientFailureExits75(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer server.Close()

	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	code, _, _ := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitTransient {
		t.Errorf("transient 503 must exit %d, got %d", ExitTransient, code)
	}
}

func TestSyncHookModeTransientFailureExits1(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer server.Close()

	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	code, _, _ := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_HOOK_MODE":    "1",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitFailure {
		t.Errorf("hook mode must not defer: got %d", code)
	}
}

func TestSyncNonTransientFailureExits1AndRecordsBackoff(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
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
	if code != ExitFailure {
		t.Errorf("401 must be a plain failure, got %d", code)
	}
	if !strings.Contains(stderr, "consecutive non-transient failures") {
		t.Errorf("stderr %q lacks backoff note", stderr)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "upload-backoff.json")); err != nil {
		t.Errorf("backoff state not recorded: %v", err)
	}
}

func TestSyncReportsActivePause(t *testing.T) {
	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	// Five consecutive failures create a pause.
	for i := 0; i < 5; i++ {
		viaUploadFailure(t, stateDir)
	}
	code, _, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     "http://127.0.0.1:1",
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitOK {
		t.Errorf("paused run should not fail the sync: %d", code)
	}
	if !strings.Contains(stderr, "paused until") {
		t.Errorf("stderr %q lacks pause notice", stderr)
	}
}

// A hook run reports 0, and the coordinator treats 0 as "this source is
// covered": it clears the queued signal and schedules no retry. While uploads
// are paused nothing was uploaded, so 0 would strand the queue until some
// later, unrelated trigger happened to cover the source again. The pause is
// the collector saying "not now", which is what the transient code means.
func TestHookSyncReportsAPausedUploadAsTransient(t *testing.T) {
	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	for i := 0; i < 5; i++ {
		viaUploadFailure(t, stateDir)
	}
	code, _, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     "http://127.0.0.1:1",
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
		"TOKENBOARD_HOOK_MODE":    "1",
	}, "sync", "--source", "grok-build")
	if code != ExitTransient {
		t.Errorf("a paused hook run must defer (exit %d), got %d; stderr=%q", ExitTransient, code, stderr)
	}
}

func viaUploadFailure(t *testing.T, stateDir string) {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusForbidden)
	}))
	defer server.Close()
	code, _, _ := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitFailure {
		t.Fatalf("seed failure run exited %d", code)
	}
}

func TestHookModeScansOnlyHookSources(t *testing.T) {
	sources := expandSources("all", true)
	if len(sources) != 2 {
		t.Fatalf("hook mode sources %v", sources)
	}
	for _, source := range sources {
		if source != "claude-code" && source != "codex" {
			t.Errorf("hook mode must not scan %s", source)
		}
	}
}

func TestUntilRejectedForWarmHooksAndHookMode(t *testing.T) {
	env := map[string]string{"TOKENBOARD_TIMEZONE": "UTC"}
	code, _, stderr := run(t, env, "warm-hooks", "--source", "codex", "--until", "2026-05-09")
	if code != ExitUsage || !strings.Contains(stderr, "until") {
		t.Errorf("warm-hooks --until: code=%d stderr=%q", code, stderr)
	}
	env["TOKENBOARD_HOOK_MODE"] = "1"
	code, _, stderr = run(t, env, "sync", "--source", "codex", "--until", "2026-05-09")
	if code != ExitUsage || !strings.Contains(stderr, "until") {
		t.Errorf("hook --until: code=%d stderr=%q", code, stderr)
	}
	// A non-Claude/Codex source rejects it too.
	delete(env, "TOKENBOARD_HOOK_MODE")
	code, _, stderr = run(t, env, "preview", "--source", "grok-build", "--until", "2026-05-09")
	if code != ExitUsage || !strings.Contains(stderr, "until") {
		t.Errorf("pi --until: code=%d stderr=%q", code, stderr)
	}
}

func TestInvalidTimezoneIsUsageError(t *testing.T) {
	code, _, stderr := run(t, map[string]string{"TOKENBOARD_TIMEZONE": "Mars/Olympus"}, "preview", "--source", "grok-build")
	if code != ExitUsage || !strings.Contains(stderr, "Invalid timezone") {
		t.Errorf("code=%d stderr=%q", code, stderr)
	}
}

func TestWarmHooksReportsPlannedSources(t *testing.T) {
	code, stdout, _ := run(t, map[string]string{"TOKENBOARD_TIMEZONE": "UTC"}, "warm-hooks")
	if code != ExitOK {
		t.Fatalf("code=%d", code)
	}
	if !strings.Contains(stdout, "claude-code") || !strings.Contains(stdout, "codex") {
		t.Errorf("warm-hooks output %q", stdout)
	}
}

// HOOK_MODE is a no-op for the warm: the run returns before touching a cursor, yet the command
// still printed `{"warmed":[...]}` and exited 0 — the same success a real warm reports. An
// operator reading that output has no way to tell "cursors are warm" from "nothing happened",
// and only an inspection of the state directory would reveal it. The combination is also
// meaningless (a hook run never warms: it consumes the cursors the scheduled run warmed), so it
// is rejected the same way warm-hooks already rejects --until instead of silently ignoring it.
func TestWarmHooksRejectedInHookMode(t *testing.T) {
	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	code, stdout, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":    "UTC",
		"TOKENBOARD_HOOK_MODE":   "1",
		"TOKENBOARD_STATE_DIR":   stateDir,
		"TOKENBOARD_CLAUDE_HOME": t.TempDir(),
		"TOKENBOARD_CODEX_HOME":  t.TempDir(),
	}, "warm-hooks")

	if code != ExitUsage {
		t.Fatalf("code=%d, want ExitUsage", code)
	}
	if strings.Contains(stdout, "warmed") {
		t.Errorf("a rejected run must not report warmed sources, got %q", stdout)
	}
	if !strings.Contains(stderr, "hook mode") {
		t.Errorf("stderr %q does not explain the hook-mode rejection", stderr)
	}
}

// withRunLock re-execs the command through a context flag so the recursive run
// does not retake the lock it already holds. Without that, a hook sync that
// could not get collector-run.lock inside its window failed; the coordinator
// saw a plain failure, cleared the source's queued signal and scheduled no
// retry, so the usage stayed uncollected until the next scheduled sync. The
// hook wrapper is entitled to one whole 35s lock wait on top of its own 60s
// coordinator wait, the same way the TS collector's recursive call does.
func TestLockTimeoutDefersInsteadOfFailing(t *testing.T) {
	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	held, err := state.Acquire(filepath.Join(stateDir, "collector-run.lock"), time.Second)
	if err != nil || held == nil {
		t.Fatalf("holding lock: lock=%v err=%v", held, err)
	}
	defer func() { _ = held.Release() }()

	code, _, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     "https://tokenboard.example",
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
	}, "sync", "--source", "grok-build")
	if code != ExitTransient {
		t.Fatalf("code = %d stderr=%q, want %d", code, stderr, ExitTransient)
	}
	// The message stays the TS collector's literal: the skill's dual-run
	// harness classifies "collector lock timed out" as busy, not a failure.
	if !strings.Contains(stderr, "TokenBoard collector lock timed out") {
		t.Fatalf("stderr = %q, want the lock timeout message", stderr)
	}
}

// A late hook run behaves exactly like a second invocation of the same
// command: the warm mark is stamped at process start either way, so it may
// continue under the held lock instead of waiting for it again.
func TestHeldLockContinuesWarmHooks(t *testing.T) {
	code, stdout, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":            "UTC",
		"TOKENBOARD_COLLECTOR_LOCK_HELD": "1",
	}, "warm-hooks")
	if code != ExitOK {
		t.Fatalf("code = %d stderr=%q", code, stderr)
	}
	if !strings.Contains(stdout, "claude-code") || !strings.Contains(stdout, "codex") {
		t.Errorf("warm-hooks output %q", stdout)
	}
}

// A request deadline must defer (75), not count as a plain failure: the
// scheduled runner retries transient exits on its next tick.
func TestSyncRequestTimeoutExits75(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(400 * time.Millisecond)
		_ = json.NewEncoder(w).Encode(map[string]any{"upserted": 0})
	}))
	defer server.Close()

	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	t.Setenv("TOKENBOARD_FETCH_TIMEOUT_MS", "80")
	code, _, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     server.URL,
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
		"TOKENBOARD_GROK_HOME":    grokHomeFixture(t),
	}, "sync", "--source", "grok-build")
	if code != ExitTransient {
		t.Errorf("timeout must exit %d, got %d (stderr %q)", ExitTransient, code, stderr)
	}
	if !strings.Contains(stderr, "request timed out") {
		t.Errorf("stderr must name the timeout: %q", stderr)
	}
}

// warm-hooks reports every concrete source as warmed, matching the TS
// expandSources — including non-hook sources whose warm step is a no-op.
func TestWarmHooksReportsConcreteNonHookSource(t *testing.T) {
	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	code, stdout, _ := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":  "UTC",
		"TOKENBOARD_STATE_DIR": stateDir,
	}, "warm-hooks", "--source", "grok-build")
	if code != ExitOK {
		t.Fatalf("code=%d", code)
	}
	if !strings.Contains(stdout, `"grok-build"`) || strings.Contains(stdout, "null") {
		t.Errorf("warm-hooks output %q", stdout)
	}
}

// A bare flag with no value must be a usage error, never a silent fallback
// to the environment default.
func TestBareFlagIsMissingValueError(t *testing.T) {
	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	code, _, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":  "UTC",
		"TOKENBOARD_STATE_DIR": stateDir,
		"TOKENBOARD_SOURCE":    "pi",
	}, "preview", "--source")
	if code != ExitUsage || !strings.Contains(stderr, "Missing value for --source") {
		t.Errorf("code=%d stderr=%q", code, stderr)
	}
}

// cursorScopeFromEndpoint mirrors the TS new URL(endpoint).origin: lowercased
// host, default port dropped, path/query stripped; empty for no endpoint.
func TestCursorScopeFromEndpoint(t *testing.T) {
	cases := []struct {
		endpoint string
		want     string
		wantErr  bool
	}{
		{"https://TB.Example/a/b?x=1", "https://tb.example", false},
		{"https://tokenboard.example", "https://tokenboard.example", false},
		{"https://h.example:8443/x", "https://h.example:8443", false},
		{"http://h.example:80/x", "http://h.example", false},
		{"https://h.example:443", "https://h.example", false},
		{"", "", false},
		{"not a url", "", true},
		{"/only/a/path", "", true},
		// new URL() throws on a host UTS #46 rejects (a lone zero-width joiner).
		{"https://\u200d.example", "", true},
	}
	for _, tc := range cases {
		got, err := cursorScopeFromEndpoint(tc.endpoint)
		if (err != nil) != tc.wantErr {
			t.Errorf("%q: err=%v wantErr=%v", tc.endpoint, err, tc.wantErr)
			continue
		}
		if !tc.wantErr && got != tc.want {
			t.Errorf("%q: got %q want %q", tc.endpoint, got, tc.want)
		}
	}
}

// An unparseable endpoint aborts the sync rather than silently unscooping the
// cursor, matching the TS new URL() throw.
func TestSyncRejectsInvalidEndpoint(t *testing.T) {
	stateDir := t.TempDir()
	_ = os.Chmod(stateDir, 0o700)
	code, _, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":     "UTC",
		"TOKENBOARD_STATE_DIR":    stateDir,
		"TOKENBOARD_ENDPOINT":     "not a url",
		"TOKENBOARD_UPLOAD_TOKEN": "tb_x",
	}, "sync", "--source", "grok-build")
	if code != ExitFailure || !strings.Contains(stderr, "Invalid endpoint URL") {
		t.Errorf("code=%d stderr=%q", code, stderr)
	}
}

// The endpoint origin keeps IPv6 brackets and normalizes default ports the
// way new URL().origin does; both feed the cursor-filename scope hash, so a
// mismatch would fork cursor files across implementations.
func TestCursorScopeFromEndpointEdgeForms(t *testing.T) {
	cases := []struct {
		endpoint string
		want     string
	}{
		{"https://[2001:db8::1]:8443/x", "https://[2001:db8::1]:8443"},
		{"https://[2001:db8::1]/x", "https://[2001:db8::1]"},
		{"https://h.example:0443/x", "https://h.example"},
		{"http://h.example:0080", "http://h.example"},
		{"https://h.example:443", "https://h.example"},
		{"https://user:pw@H.example:8443/x?q=1", "https://h.example:8443"},
		{"https://\u00fcnicode.example", "https://xn--nicode-2ya.example"},
		{"https://B\u00fccher.EXAMPLE:443/x", "https://xn--bcher-kva.example"},
		{"https://\u4f8b\u5b50.\u6d4b\u8bd5:8443/api", "https://xn--fsqu00a.xn--0zwm56d:8443"},
	}
	for _, tc := range cases {
		got, err := cursorScopeFromEndpoint(tc.endpoint)
		if err != nil {
			t.Errorf("%q: unexpected error %v", tc.endpoint, err)
			continue
		}
		if got != tc.want {
			t.Errorf("%q: got %q want %q", tc.endpoint, got, tc.want)
		}
	}
}

// Windows has neither /etc/timezone nor an /etc/localtime symlink, and Go
// reports the system zone as the literal "Local" there, so the Unix
// last-resort UTC fallback would silently shift every usageDate by the host's
// real offset and fork the server's dedup key against a TS collector on the
// same machine. The fallback has to fail closed instead of guessing.
func TestFallbackTimezoneFailsClosedOnWindows(t *testing.T) {
	name, err := fallbackTimezone("windows")
	if err == nil {
		t.Fatalf("fallbackTimezone(windows) = %q, want an error", name)
	}
	if !strings.Contains(err.Error(), "TOKENBOARD_TIMEZONE") {
		t.Errorf("err = %q, want it to name TOKENBOARD_TIMEZONE", err)
	}
}

// The UTC fallback stays correct where the conventional files are the whole
// story: a Unix host with no TZ, no named Local and no system zone file is a
// container running UTC.
func TestFallbackTimezoneKeepsUTCOnUnix(t *testing.T) {
	for _, goos := range []string{"linux", "darwin"} {
		name, err := fallbackTimezone(goos)
		if err != nil {
			t.Fatalf("fallbackTimezone(%s): %v", goos, err)
		}
		if name != "UTC" {
			t.Errorf("fallbackTimezone(%s) = %q, want UTC", goos, name)
		}
	}
}

// systemTimezoneName resolves the conventional locations; the test only
// asserts the shape (empty or a valid IANA name) so it holds on hosts
// without either file.
func TestSystemTimezoneNameResolvesValidOrEmpty(t *testing.T) {
	name := systemTimezoneName()
	if name != "" && !contract.IsValidTimezone(name) {
		t.Fatalf("systemTimezoneName returned an invalid zone %q", name)
	}
	if name == "Local" || name == "Factory" {
		t.Fatalf("systemTimezoneName must not return %q", name)
	}
}

// The CLI validates the timezone before any provider runs, so an offset zone
// Intl accepts has to survive that gate and actually shift the calendar day.
// The fixture's event is at 2026-07-31T20:00:00Z, which is 2026-08-01 in
// +08:00 and still 2026-07-31 in UTC — so a UTC fallback would fail this.
func TestPreviewAcceptsAnOffsetTimezone(t *testing.T) {
	home := t.TempDir()
	dir := filepath.Join(home, "sessions", "enc-cwd", "session-1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	crossing := `{"method":"_x.ai/session/update","timestamp":1785528000,"params":{"update":{"sessionUpdate":"turn_completed","usage":{"inputTokens":1000,"outputTokens":10,"cachedReadTokens":0,"modelUsage":{"grok-4.5":{"inputTokens":1000,"outputTokens":10,"cachedReadTokens":0}}}}}}`
	if err := os.WriteFile(filepath.Join(dir, "updates.jsonl"), []byte(crossing+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, stdout, stderr := run(t, map[string]string{
		"TOKENBOARD_TIMEZONE":  "+08:00",
		"TOKENBOARD_GROK_HOME": home,
	}, "preview", "--source", "grok-build")
	if code != ExitOK {
		t.Fatalf("code = %d, stderr = %s", code, stderr)
	}
	var snapshots []contract.Snapshot
	if err := json.Unmarshal([]byte(stdout), &snapshots); err != nil {
		t.Fatalf("decode %q: %v", stdout, err)
	}
	if len(snapshots) != 1 {
		t.Fatalf("snapshots = %d, want 1", len(snapshots))
	}
	if snapshots[0].Timezone != "+08:00" {
		t.Errorf("timezone = %q, want the offset as given", snapshots[0].Timezone)
	}
	if snapshots[0].UsageDate != "2026-08-01" {
		t.Errorf("usageDate = %q, want 2026-08-01 (the next day in +08:00)", snapshots[0].UsageDate)
	}
	if err := snapshots[0].Validate(); err != nil {
		t.Errorf("snapshot fails the upload contract: %v", err)
	}
}
