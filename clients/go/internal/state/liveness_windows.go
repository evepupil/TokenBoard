//go:build windows

package state

import (
	"context"
	"fmt"
	"os/exec"
	"strings"
	"syscall"
	"time"

	"golang.org/x/sys/windows"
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

// dotNetEpochOffset is the tick distance between 0001-01-01 and 1601-01-01 in
// 100ns units — DateTime(1601, 1, 1).Ticks — which turns a FILETIME into the
// DateTime.Ticks value the TS probe prints. (Not the FILETIME-to-Unix offset,
// 116444736000000000: that lands on 1970, 369 years short.)
const dotNetEpochOffset = 504911232000000000

// platformProcessStartIdentity returns "windows:<ticks>" — byte-identical to
// cursor-process-liveness.ts, which reads
// `(Get-Process -Id $pid).StartTime.ToUniversalTime().Ticks` from PowerShell.
// GetProcessTimes reports the same creation time as a FILETIME (100ns units
// since 1601-01-01 UTC); shifting it onto the .NET epoch yields the identical
// decimal, without spawning a process per probe.
//
// The formats must match exactly: the TS reader compares its own probe against
// the recorded value and treats a mismatch as a dead owner, so a formatting
// drift here would mark live Go locks stale. TestPlatformProcessStartIdentity
// MatchesDotNetTicks pins the two together on a real Windows host.
//
// With the identity recorded, a lock whose pid was reused by another process
// now probes dead and is reclaimed; a pid the probe cannot open (elevated or
// system process) errors, which the caller treats as indeterminate — alive —
// the same conservative outcome as before.
func platformProcessStartIdentity(pid int) (string, error) {
	if pid <= 0 {
		return "", fmt.Errorf("invalid pid %d", pid)
	}
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return "", err
	}
	defer windows.CloseHandle(handle)
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
		return "", err
	}
	ticks := uint64(creation.HighDateTime)<<32 | uint64(creation.LowDateTime)
	return fmt.Sprintf("windows:%d", ticks+dotNetEpochOffset), nil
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
