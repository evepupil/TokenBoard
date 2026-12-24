package cli

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestCollectAllDerivesRoutingReadOnlyFromCommand pins the command gate that
// keeps preview (and the direct collectAll golden call, whose Command is "")
// read-only while sync may advance routing state and cursor commits.
func TestCollectAllDerivesRoutingReadOnlyFromCommand(t *testing.T) {
	home := grokHomeFixture(t)
	stateDir := t.TempDir()
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	env := Env(func(key string) string {
		switch key {
		case "GROK_HOME":
			return home
		case "TOKENBOARD_STATE_DIR":
			return stateDir
		}
		return ""
	})
	base := Options{Source: "grok-build", Timezone: "UTC", Since: "all", HomeDir: home}

	syncOutcome, err := collectAll(context.Background(), func() Options {
		options := base
		options.Command = "sync"
		options.Endpoint = "not a url"
		return options
	}(), env, stateDir, "", io.Discard)
	if err == nil || !strings.Contains(err.Error(), "Invalid endpoint URL") {
		t.Fatalf("sync with an invalid endpoint must fail: outcome=%+v err=%v", syncOutcome, err)
	}

	previewOutcome, err := collectAll(context.Background(), func() Options {
		options := base
		options.Command = "preview"
		options.Endpoint = "not a url"
		return options
	}(), env, stateDir, "", io.Discard)
	if err != nil {
		t.Fatalf("preview must tolerate an invalid endpoint for routing (treats it as unset): %v", err)
	}
	if len(previewOutcome.snapshots) == 0 {
		t.Fatalf("preview produced no snapshots from the Grok fixture")
	}
}

// TestWithRunLockPropagatesOwnerToken pins the environment overlay the routing
// lock gate reads under a held collector-run.lock: the body sees the on-disk
// owner token and every other key unchanged.
func TestWithRunLockPropagatesOwnerToken(t *testing.T) {
	stateDir := t.TempDir()
	if err := os.Chmod(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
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
