package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// captureProvider records the collect.Options each run passes in, so the CLI's
// routing plumbing can be asserted without a real local store behind it.
type captureProvider struct {
	options []collect.Options
	snap    []contract.Snapshot
	err     error
	// onCollect runs with the captured options; it is where a fake hands over a
	// deferred hook cursor the way the real Claude provider does.
	onCollect func(collect.Options)
}

func (p *captureProvider) Collect(_ context.Context, options collect.Options) ([]contract.Snapshot, error) {
	p.options = append(p.options, options)
	if p.onCollect != nil {
		p.onCollect(options)
	}
	if p.err != nil {
		return nil, p.err
	}
	return p.snap, nil
}

// installFakeProvider swaps one source's provider for the duration of the test.
// The registry is process-global and this package's tests never run in parallel,
// so restoring it in t.Cleanup is enough.
func installFakeProvider(t *testing.T, source contract.Source, provider collect.Provider) {
	t.Helper()
	previous, existed := collect.Lookup(source)
	if !existed {
		t.Fatalf("source %s has no provider to restore", source)
	}
	collect.Register(source, provider)
	t.Cleanup(func() { collect.Register(source, previous) })
}

func routingTestEnv(overrides map[string]string) Env {
	return Env(func(key string) string {
		if value, ok := overrides[key]; ok {
			return value
		}
		return ""
	})
}

// TestCollectAllDerivesRoutingReadOnlyFromCommand pins the command gate every
// routing write hangs off: only sync may advance routing state or defer a hook
// cursor, and the direct collectAll callers (preview, the fixture goldens) land
// on the read-only side.
func TestCollectAllDerivesRoutingReadOnlyFromCommand(t *testing.T) {
	for _, testCase := range []struct {
		command string
		want    bool
	}{
		{command: "sync", want: false},
		{command: "preview", want: true},
		{command: "routing-status", want: true},
		// A caller that bypasses dispatch (the golden test) declares no command and
		// must not gain write access.
		{command: "", want: true},
	} {
		t.Run(testCase.command, func(t *testing.T) {
			fake := &captureProvider{snap: []contract.Snapshot{{Source: contract.SourceClaudeCode}}}
			installFakeProvider(t, contract.SourceClaudeCode, fake)
			_, err := collectAll(context.Background(), Options{
				Command:  testCase.command,
				Source:   string(contract.SourceClaudeCode),
				Timezone: "UTC",
				Since:    "all",
			}, routingTestEnv(nil), t.TempDir(), "", io.Discard)
			if err != nil {
				t.Fatal(err)
			}
			if len(fake.options) != 1 {
				t.Fatalf("provider calls = %d, want 1", len(fake.options))
			}
			if got := fake.options[0].RoutingReadOnly; got != testCase.want {
				t.Fatalf("RoutingReadOnly = %v, want %v for command %q", got, testCase.want, testCase.command)
			}
		})
	}
}

// TestCollectAllPassesEndpointOriginAndHome pins the plumbing the routing bucket
// key and the ledger roots depend on: an explicit origin travels untouched, a bare
// endpoint is reduced to its origin, and an endpoint that does not parse stays
// unset instead of aborting a read-only command.
func TestCollectAllPassesEndpointOriginAndHome(t *testing.T) {
	home := t.TempDir()
	t.Run("derived from endpoint", func(t *testing.T) {
		fake := &captureProvider{}
		installFakeProvider(t, contract.SourceClaudeCode, fake)
		_, err := collectAll(context.Background(), Options{
			Command:  "preview",
			Source:   string(contract.SourceClaudeCode),
			Endpoint: "https://TokenBoard.Example:8443/v1?token=redacted",
			HomeDir:  home,
			Timezone: "UTC",
			Since:    "all",
		}, routingTestEnv(nil), t.TempDir(), "", io.Discard)
		if err != nil {
			t.Fatal(err)
		}
		if got := fake.options[0].EndpointOrigin; got != "https://tokenboard.example:8443" {
			t.Fatalf("EndpointOrigin = %q, want the normalized origin", got)
		}
		if fake.options[0].HomeDir != home {
			t.Fatalf("HomeDir = %q, want %q", fake.options[0].HomeDir, home)
		}
	})
	t.Run("unparseable endpoint stays unset", func(t *testing.T) {
		fake := &captureProvider{}
		installFakeProvider(t, contract.SourceClaudeCode, fake)
		outcome, err := collectAll(context.Background(), Options{
			Command:  "preview",
			Source:   string(contract.SourceClaudeCode),
			Endpoint: "not a url",
			Timezone: "UTC",
			Since:    "all",
		}, routingTestEnv(nil), t.TempDir(), "", io.Discard)
		if err != nil {
			t.Fatalf("preview must tolerate an unparseable endpoint (it writes nothing): %v", err)
		}
		if len(outcome.collectedSources) != 1 {
			t.Fatalf("collected sources = %v", outcome.collectedSources)
		}
		if fake.options[0].EndpointOrigin != "" {
			t.Fatalf("EndpointOrigin = %q, want unset", fake.options[0].EndpointOrigin)
		}
	})
}

// routingHookFixture writes one changed Claude session file and returns a function
// that opens the two-phase cursor handle over it, the way the Claude provider does.
func routingHookFixture(t *testing.T) (sessionsDir, stateDir, cursorPath string, openHandle func(collect.Options) sessioncursor.HookIncrementalHandle) {
	t.Helper()
	sessionsDir = filepath.Join(t.TempDir(), "projects")
	stateDir = t.TempDir()
	if err := os.MkdirAll(filepath.Join(sessionsDir, "project-a"), 0o700); err != nil {
		t.Fatal(err)
	}
	row, err := json.Marshal(map[string]any{
		"type":      "assistant",
		"timestamp": "2026-05-22T02:00:00.000Z",
		"message": map[string]any{
			"id":    "msg_cli_hook",
			"model": "alias-model-x",
			"usage": map[string]any{"input_tokens": 10, "output_tokens": 2},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(sessionsDir, "project-a", "session.jsonl")
	if err := os.WriteFile(path, append(row, '\n'), 0o600); err != nil {
		t.Fatal(err)
	}
	cursorPath = filepath.Join(stateDir, "claude-code-cursor.json")
	openHandle = func(options collect.Options) sessioncursor.HookIncrementalHandle {
		handle, handleErr := sessioncursor.CollectHookRoutingIncremental(sessioncursor.HookInput{
			Source:      contract.SourceClaudeCode,
			SessionsDir: sessionsDir,
			StateDir:    stateDir,
			CursorName:  filepath.Base(cursorPath),
			Timezone:    "UTC",
			CollectedAt: "2026-05-22T10:00:00.000Z",
			Now:         func() time.Time { return time.Date(2026, 5, 22, 10, 0, 0, 0, time.UTC) },
		})
		if handleErr != nil {
			t.Fatalf("open hook cursor handle: %v", handleErr)
		}
		if options.RoutingCommit == nil {
			t.Fatalf("provider options carry no RoutingCommit: %+v", options)
		}
		return handle
	}
	return sessionsDir, stateDir, cursorPath, openHandle
}

// TestCollectAllClosesDeferredHandlesOnAbort pins the abort guard: a source that
// handed over its cursor must have that lock released when a later source aborts
// the run, even though the returned collection is the zero value.
func TestCollectAllClosesDeferredHandlesOnAbort(t *testing.T) {
	_, stateDir, cursorPath, openHandle := routingHookFixture(t)

	var live *sessioncursor.HookIncrementalHandle
	claude := &captureProvider{
		snap: []contract.Snapshot{{Source: contract.SourceClaudeCode, Model: "alias-model-x"}},
		onCollect: func(options collect.Options) {
			handle := openHandle(options)
			live = &handle
			options.RoutingCommit(&handle)
		},
	}
	installFakeProvider(t, contract.SourceClaudeCode, claude)
	installFakeProvider(t, contract.SourceCodex, &captureProvider{
		err: errors.New("codex session directory is missing"),
	})
	t.Cleanup(func() {
		if live != nil {
			_ = live.Close()
		}
	})

	outcome, err := collectAll(context.Background(), Options{
		Command:  "sync",
		Source:   "all",
		HookMode: true,
		Timezone: "UTC",
		Since:    "all",
	}, routingTestEnv(nil), stateDir, "", io.Discard)
	if err == nil {
		t.Fatal("hook mode must abort on the failing second source")
	}
	if outcome.routingHandles != nil {
		t.Fatalf("aborted run returned handles: %v", outcome.routingHandles)
	}
	if _, statErr := os.Stat(cursorPath + ".lock"); !os.IsNotExist(statErr) {
		t.Fatalf("the abort left the cursor lock held: %v", statErr)
	}
	if _, statErr := os.Stat(cursorPath); !os.IsNotExist(statErr) {
		t.Fatalf("the abort wrote the cursor it was supposed to release: %v", statErr)
	}
	if commitErr := live.Commit(); commitErr == nil {
		t.Fatal("Commit after the abort-time Close must fail: the cursor was released, not written")
	}
}

// TestCollectAllHandsDeferredHandleToTheCaller pins the other half of the contract:
// on a run that does not abort, collectAll keeps the handle for the caller, the
// cursor stays unwritten until the caller commits it, and the named snapshot is what
// lands. This is the collectAll -> upload -> Commit chain Task 10 hangs the routing
// write point on.
func TestCollectAllHandsDeferredHandleToTheCaller(t *testing.T) {
	_, stateDir, cursorPath, openHandle := routingHookFixture(t)

	claude := &captureProvider{
		snap: []contract.Snapshot{{Source: contract.SourceClaudeCode, Model: "named-model-y"}},
		onCollect: func(options collect.Options) {
			handle := openHandle(options)
			rows := handle.Rows()
			if len(rows) != 1 {
				t.Fatalf("phase-1 rows = %d, want 1", len(rows))
			}
			row := rows[0].Row
			sessionID := row.SessionID
			if sessionID == "" {
				sessionID = row.PathSessionID
			}
			identity := routing.ExactIdentity(row.MessageID, row.RequestID, sessionID, row.TimestampMs)
			if err := handle.NameRows(map[string]sessioncursor.HookRoutingClassTarget{
				identity: {Display: "named-model-y", UsageDate: "2026-05-22"},
			}); err != nil {
				t.Fatal(err)
			}
			options.RoutingCommit(&handle)
		},
	}
	installFakeProvider(t, contract.SourceClaudeCode, claude)

	outcome, err := collectAll(context.Background(), Options{
		Command:  "sync",
		Source:   string(contract.SourceClaudeCode),
		Timezone: "UTC",
		Since:    "all",
	}, routingTestEnv(nil), stateDir, "", io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if len(outcome.routingHandles) != 1 {
		t.Fatalf("deferred handles = %d, want 1", len(outcome.routingHandles))
	}
	t.Cleanup(func() {
		for _, handle := range outcome.routingHandles {
			_ = handle.Close()
		}
	})
	if _, statErr := os.Stat(cursorPath); !os.IsNotExist(statErr) {
		t.Fatalf("cursor was written before the caller committed it: %v", statErr)
	}

	handle := outcome.routingHandles[0]
	if err := handle.Commit(); err != nil {
		t.Fatal(err)
	}
	cursor, err := sessioncursor.Read(cursorPath, "claude-code")
	if err != nil {
		t.Fatalf("cursor missing after Commit: %v", err)
	}
	entry, ok := cursor.Files["project-a/session.jsonl"]
	if !ok || len(entry.Snapshots) != 1 || entry.Snapshots[0].Model != "named-model-y" {
		t.Fatalf("cursor entry = %+v, want the named snapshot", entry)
	}
	if _, statErr := os.Stat(cursorPath + ".lock"); !os.IsNotExist(statErr) {
		t.Fatalf("Commit left the lock behind: %v", statErr)
	}
	// Closing a committed handle is a no-op, so the caller's blanket defer cannot
	// undo the write.
	if err := handle.Close(); err != nil {
		t.Fatalf("Close after Commit = %v, want nil", err)
	}
}

// TestWithRunLockPropagatesOwnerToken pins the environment overlay the routing lock
// gate reads under a held collector-run.lock: the body sees the on-disk owner token
// and every other key unchanged.
func TestWithRunLockPropagatesOwnerToken(t *testing.T) {
	stateDir := t.TempDir()
	env := Env(func(key string) string {
		switch key {
		case "EXAMPLE_KEY":
			return "value"
		case collectorLockTokenEnv:
			return "stale"
		}
		return ""
	})
	var gotToken, gotOther string
	code := withRunLock(stateDir, &bytes.Buffer{}, env, func(runEnv Env) int {
		gotToken = runEnv(collectorLockTokenEnv)
		gotOther = runEnv("EXAMPLE_KEY")
		return ExitOK
	})
	if code != ExitOK {
		t.Fatalf("withRunLock body exit = %d, want %d", code, ExitOK)
	}
	if gotToken == "" || gotToken == "stale" {
		t.Fatalf("body token = %q, want the held lock owner token", gotToken)
	}
	if gotOther != "value" {
		t.Fatalf("other env key = %q, want value", gotOther)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "collector-run.lock")); !os.IsNotExist(err) {
		t.Fatalf("collector-run.lock must be released after withRunLock: stat err = %v", err)
	}
}
