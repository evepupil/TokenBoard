//go:build windows

package state

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// windowsPowerShellPath mirrors the TS probe's resolution
// (cursor-process-liveness.ts): SystemRoot\System32\WindowsPowerShell\v1.0,
// not whatever `powershell` PATH happens to resolve to under Git Bash.
func windowsPowerShellPath() string {
	root := strings.TrimSpace(os.Getenv("SystemRoot"))
	if root == "" {
		root = `C:\Windows`
	}
	return filepath.Join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
}

// The recorded identity must be byte-identical to the TS probe's value: the TS
// lock reader compares its own probe against the record and treats a mismatch
// as a dead owner, so a formatting drift here would mark live Go locks stale.
func TestPlatformProcessStartIdentityMatchesDotNetTicks(t *testing.T) {
	identity, err := platformProcessStartIdentity(os.Getpid())
	if err != nil {
		t.Fatalf("identity: %v", err)
	}
	if !strings.HasPrefix(identity, "windows:") {
		t.Fatalf("identity = %q, want a windows: prefix", identity)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	script := fmt.Sprintf("[Console]::Out.Write((Get-Process -Id %d).StartTime.ToUniversalTime().Ticks)", os.Getpid())
	out, err := exec.CommandContext(ctx, windowsPowerShellPath(), "-NoProfile", "-NonInteractive", "-Command", script).Output()
	if err != nil {
		t.Fatalf("powershell probe: %v", err)
	}
	if got, want := identity, "windows:"+strings.TrimSpace(string(out)); got != want {
		t.Fatalf("identity = %q, PowerShell ticks = %q", got, want)
	}
}

// Catching a reused pid is the whole point of the identity: two different
// processes must never share one.
func TestPlatformProcessStartIdentityDistinguishesProcesses(t *testing.T) {
	self, err := platformProcessStartIdentity(os.Getpid())
	if err != nil {
		t.Fatalf("self identity: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	child := exec.CommandContext(ctx, "ping.exe", "-n", "30", "127.0.0.1")
	if err := child.Start(); err != nil {
		t.Fatalf("start child: %v", err)
	}
	t.Cleanup(func() {
		_ = child.Process.Kill()
		_, _ = child.Process.Wait()
	})
	childIdentity, err := platformProcessStartIdentity(child.Process.Pid)
	if err != nil {
		t.Fatalf("child identity: %v", err)
	}
	if childIdentity == self {
		t.Fatalf("child shares the parent's identity %q", childIdentity)
	}
}

func TestPlatformProcessStartIdentityReportsMissingPids(t *testing.T) {
	if _, err := platformProcessStartIdentity(0x7ffffff0); err == nil {
		t.Fatal("expected an error for a pid that cannot be opened")
	}
}
