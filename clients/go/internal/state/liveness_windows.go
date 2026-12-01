//go:build windows

package state

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"strings"
	"syscall"
	"time"
)

// platformSignalZero probes existence via tasklist: signal 0 is unreliable
// for other processes' pids on Windows, so existence is answered by listing
// the pid, mirroring probeWindowsProcess.
func platformSignalZero(pid int) error {
	out, err := tasklistOutput(pid)
	if err != nil {
		return err
	}
	if !tasklistContainsPid(out, pid) {
		return fmt.Errorf("tasklist: %w", errProcessGone)
	}
	return nil
}

// platformProcessStartIdentity is unavailable on Windows. The verbose CSV has no
// creation-time column, and the TS side reads it by spawning PowerShell
// (`cursor-process-liveness.ts` → `Get-Process … StartTime.ToUniversalTime().Ticks`),
// which costs a process launch on every liveness probe. Go deliberately does not
// pay that: a lock written here carries no identity, and the TS reader falls back
// to liveness alone when a record has none (its documented degradation).
//
// The consequence is a deliberate trade, not a correctness hole: a lock written
// by TS carries an identity Go cannot recompute, so Go treats it as
// indeterminate — i.e. alive — and a Windows lock whose PID was reused is not
// reclaimed while that PID lives. Each Acquire times out and the run is
// skipped, so a crashed lock stays in the way until the reusing process exits
// (or the file is removed by hand). Erring toward "alive" can never steal a
// live lock, which is the failure this side is willing to pay for.
func platformProcessStartIdentity(int) (string, error) {
	return "", errors.New("identity unsupported on windows")
}

// tasklistTimeout bounds the probe. Without it a `tasklist` that blocks — EDR
// interference, a policy prompt, a loaded machine — hangs the caller forever,
// and the caller is the stale-lock check: the lock's own timeout would stop
// protecting anything because this path never returns. TS bounds the same probe
// at 2 s; a timeout here means "liveness unknown", which the caller treats the
// same way as an unanswered probe.
const tasklistTimeout = 2 * time.Second

func tasklistOutput(pid int) (string, error) {
	systemRoot := "C:\\Windows"
	if root := strings.TrimSpace(osGetenv("SystemRoot")); root != "" {
		systemRoot = root
	}
	tasklist := systemRoot + "\\System32\\tasklist.exe"
	ctx, cancel := context.WithTimeout(context.Background(), tasklistTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, tasklist, "/FI", fmt.Sprintf("PID eq %d", pid), "/FO", "CSV", "/NH")
	cmd.SysProcAttr = hideWindow()
	// A killed child leaves its pipes open until the OS reaps it; WaitDelay keeps
	// Output from blocking on them after the deadline.
	cmd.WaitDelay = tasklistTimeout
	// Measured on Windows 10 22H2: tasklist exits 0 whether or not the filter
	// matched, and a missing pid prints a localized "no tasks match" line to
	// stdout instead. So a zero exit says nothing about existence — the CSV
	// line is the only signal, and tasklistContainsPid is what decides. Only a
	// non-zero exit (tasklist itself failed: missing binary, policy block) is
	// returned as an error here, which the caller treats as unknown liveness.
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	return string(out), nil
}

func hideWindow() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
}
