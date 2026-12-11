package upload

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
)

// The server's own floor between upload attempts (Retry-After), kept across runs.
// The in-process retry sleeps at most maxRetryDelayMs of it; the rest is persisted here
// for the scheduled runner to read before it re-collects. The file is shared with the TS
// collector (packages/collector/src/upload-deferral.ts — same name, same shape) and read
// by the skill scripts (`upload-deferral.mjs`).
//
// The record is advisory: the collector never refuses to upload because of it (that
// would let one malformed header stall a machine). A successful upload clears it.
//
// The read-modify-write has no lock of its own: every writer runs under the collector-run
// lock, or two writers could each keep their own snapshot's floor and lose the later one.
const deferralFileName = "upload-deferral.json"

// DeferralEntry is one source's record: the earliest instant the server named, plus a
// display-only reason.
type DeferralEntry struct {
	ResumeNotBefore string `json:"resumeNotBefore"`
	Reason          string `json:"reason"`
}

type deferralFile struct {
	Version int                      `json:"version"`
	Sources map[string]DeferralEntry `json:"sources"`
}

// LoadDeferral returns the recorded entry for the source. An unparseable instant counts
// as absent, like the TS loader treats it; the caller decides whether it is still active.
func LoadDeferral(stateDir string, source string) (DeferralEntry, bool) {
	file := loadDeferralFile(stateDir)
	if file == nil {
		return DeferralEntry{}, false
	}
	entry, exists := file.Sources[source]
	if !exists {
		return DeferralEntry{}, false
	}
	if _, err := time.Parse(time.RFC3339, entry.ResumeNotBefore); err != nil {
		return DeferralEntry{}, false
	}
	return entry, true
}

// RecordDeferral stores now+retryAfter for the source. Two runs can race (a hook and a
// scheduled pass); the strictest active floor wins, so a later report can only move the
// instant forward. A write failure is returned, not swallowed: a silent failure would
// leave the retry chain ignoring a floor it thinks it recorded.
func RecordDeferral(stateDir string, source string, retryAfter time.Duration, reason string, now time.Time) (DeferralEntry, error) {
	file := loadDeferralFile(stateDir)
	if file == nil {
		file = &deferralFile{}
	}
	if file.Sources == nil {
		file.Sources = map[string]DeferralEntry{}
	}
	if retryAfter < 0 {
		retryAfter = 0
	}
	resume := now.Add(retryAfter).UTC()
	if previous, exists := file.Sources[source]; exists {
		if previousAt, err := time.Parse(time.RFC3339, previous.ResumeNotBefore); err == nil && !previousAt.Before(resume) {
			return previous, nil
		}
	}
	// RFC3339Nano, like the pausedUntil record: the TS collector writes millisecond
	// ISO strings, and truncating the fraction here would end a Go-written floor up to
	// a second before the instant the server named.
	entry := DeferralEntry{ResumeNotBefore: resume.Format(time.RFC3339Nano), Reason: reason}
	// Rewrite only the entries LoadDeferral would accept: an unparseable instant can
	// never become active again, so carrying it forward would leave a dead line in a
	// file that is a shared three-way protocol. The TS side validates entries the
	// same way before it rewrites.
	pruned := make(map[string]DeferralEntry, len(file.Sources)+1)
	for name, existing := range file.Sources {
		if _, err := time.Parse(time.RFC3339, existing.ResumeNotBefore); err == nil {
			pruned[name] = existing
		}
	}
	pruned[source] = entry
	file.Sources = pruned
	file.Version = 1
	return entry, writeDeferralFile(stateDir, file)
}

// ClearDeferral drops the source's entry, removing the file once no entries remain.
func ClearDeferral(stateDir string, source string) error {
	file := loadDeferralFile(stateDir)
	if file == nil {
		return nil
	}
	if _, exists := file.Sources[source]; !exists {
		return nil
	}
	delete(file.Sources, source)
	// Same rule as RecordDeferral: an unparseable instant can never become
	// active again, and this file is a shared three-way protocol — carry
	// forward only what LoadDeferral would accept.
	pruned := make(map[string]DeferralEntry, len(file.Sources))
	for name, existing := range file.Sources {
		if _, err := time.Parse(time.RFC3339, existing.ResumeNotBefore); err == nil {
			pruned[name] = existing
		}
	}
	file.Sources = pruned
	if len(file.Sources) == 0 {
		err := os.Remove(filepath.Join(stateDir, deferralFileName))
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	file.Version = 1
	return writeDeferralFile(stateDir, file)
}

// loadDeferralFile reads the state file; any read or parse problem yields nil (absent
// state), matching the backoff loader's fail-open behaviour.
func loadDeferralFile(stateDir string) *deferralFile {
	data, err := os.ReadFile(filepath.Join(stateDir, deferralFileName))
	if err != nil {
		return nil
	}
	var file deferralFile
	if json.Unmarshal(data, &file) != nil {
		return nil
	}
	return &file
}

func writeDeferralFile(stateDir string, file *deferralFile) error {
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		return err
	}
	payload, err := json.MarshalIndent(file, "", "  ")
	if err != nil {
		return err
	}
	tmp := filepath.Join(stateDir, fmt.Sprintf("%s.tmp-go-%d-%s", deferralFileName, os.Getpid(), randomHexSuffix()))
	if err := os.WriteFile(tmp, payload, 0o600); err != nil {
		return err
	}
	if err := renameatomic.Rename(tmp, filepath.Join(stateDir, deferralFileName)); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
