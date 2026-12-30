package sessioncursor

import (
	"path/filepath"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
)

// AcknowledgeInput names one source cursor to acknowledge after a successful
// upload.
type AcknowledgeInput struct {
	StateDir    string
	Source      contract.Source
	CursorScope string
	// AcknowledgedGroups are the daily snapshot groups the server accepted.
	AcknowledgedGroups map[string]bool
	// AcknowledgedFiles are the (relativePath, sha256) pairs a Codex hook run
	// uploaded. Codex acknowledges per file rather than per group because a
	// hook run can upload a partial group (one file's share of a date/model)
	// and the file is the only thing that proves which part reached the
	// server. When set, AcknowledgedGroups is ignored, matching the TS rule
	// that the two cannot be supplied together.
	AcknowledgedFiles []AcknowledgedFile
	// Now is the clock the rewritten entries are stamped from; zero uses the
	// wall clock.
	Now time.Time
}

// AcknowledgedFile is one uploaded session file, identified by the digest the
// cursor recorded for it.
type AcknowledgedFile struct {
	RelativePath string
	SHA256       string
}

// AcknowledgePendingUploads ports the non-Antigravity half of
// clearPendingUploadCursors: mark the pending entries the upload covered as
// uploaded so the next hook run stops re-emitting them.
//
// The Antigravity sources keep their own acknowledgement (their cursor key
// families carry session markers and compaction rules this function does not
// model); this one covers the session-file sources, whose pending entries are
// acknowledged only when every snapshot they carry was in an uploaded group.
func AcknowledgePendingUploads(input AcknowledgeInput) error {
	if input.Source == contract.SourceAntigravityCLI ||
		input.Source == contract.SourceAntigravity ||
		input.Source == contract.SourceAntigravityIDE {
		return &AcknowledgeError{Message: "Antigravity cursors use their own acknowledgement"}
	}
	if input.AcknowledgedFiles != nil {
		if input.Source != contract.SourceCodex {
			return &AcknowledgeError{Message: "Acknowledged snapshot files are only supported for Codex cursors"}
		}
		if input.AcknowledgedGroups != nil {
			return &AcknowledgeError{Message: "Acknowledged snapshot files and groups cannot be supplied together"}
		}
	}
	now := input.Now
	if now.IsZero() {
		now = time.Now()
	}
	updatedAt := now.UTC().Format("2006-01-02T15:04:05.000Z")
	cursorPath := filepath.Join(input.StateDir, FileName(input.Source, input.CursorScope))
	lock, err := state.Acquire(cursorPath+".lock", 35*time.Second)
	if err != nil {
		return err
	}
	if lock == nil {
		return &AcknowledgeError{Message: "could not acquire the " + string(input.Source) + " cursor lock"}
	}
	defer func() { _ = lock.Release() }()

	cursor, err := Read(cursorPath, string(input.Source))
	if err != nil {
		return err
	}
	var acknowledgedFiles map[string]bool
	if input.AcknowledgedFiles != nil {
		acknowledgedFiles = make(map[string]bool, len(input.AcknowledgedFiles))
		for _, file := range input.AcknowledgedFiles {
			acknowledgedFiles[file.RelativePath+"\x00"+file.SHA256] = true
		}
	}
	changed := false
	for _, key := range sortedEntryKeys(cursor.Files) {
		entry := cursor.Files[key]
		if entry.PendingUpload == nil || !*entry.PendingUpload {
			continue
		}
		if acknowledgedFiles != nil {
			// A file acknowledgement names the exact revision that uploaded;
			// a file that changed since keeps its pending flag so the new
			// bytes still upload.
			if !acknowledgedFiles[key+"\x00"+entry.SHA256] {
				continue
			}
		} else if len(entry.Snapshots) > 0 && !entryFullyAcknowledged(entry, input.AcknowledgedGroups) {
			continue
		}
		pending := false
		entry.PendingUpload = &pending
		entry.UpdatedAt = updatedAt
		if input.Source == contract.SourceCodex {
			// The TS clears the pending-correction marker once the cost is
			// uploaded; leaving it set would make the next run treat an
			// acknowledged snapshot as unresolved again.
			for index := range entry.Snapshots {
				entry.Snapshots[index].CodexContextPricingPending = false
			}
		}
		cursor.Files[key] = entry
		changed = true
	}
	if !changed {
		return nil
	}
	return Write(cursorPath, cursor)
}

// entryFullyAcknowledged reports whether every snapshot in the entry belongs
// to a group the server accepted. An entry with no snapshots has nothing to
// match and is acknowledged by the caller.
func entryFullyAcknowledged(entry Entry, groups map[string]bool) bool {
	for _, snapshot := range entry.Snapshots {
		if !groups[CursorSnapshotGroupKey(snapshot)] {
			return false
		}
	}
	return true
}

// AcknowledgeError reports an acknowledgement that cannot be applied.
type AcknowledgeError struct{ Message string }

func (e *AcknowledgeError) Error() string { return e.Message }

// WarmInput names one hook cursor whose scan high-water mark is advanced.
type WarmInput struct {
	StateDir    string
	Source      contract.Source
	CursorScope string
	HighWaterMs float64
	// OnSkip reports why the warm declined to advance, when it declines. Optional: a
	// caller that does not pass it still gets the protection, only without a line to
	// the operator.
	OnSkip func(reason string)
	// Now is injectable for tests; zero uses the wall clock.
	Now func() time.Time
}

// WarmHookCursorHighWater ports warmHookCursorHighWater: record that a full
// scan covered everything up to highWaterMs, so the next hook scan starts
// there instead of re-reading the whole tree.
//
// The value is clamped to the current clock for the same reason the per-file
// mark is: a caller-supplied time ahead of the clock would hide files the next
// scan has not read yet.
//
// What the marker does and does not say (Wave G2 re-review): it records only "the previous
// scan of this cursor cut part of the tree". It does not assert that everything below the
// stored mark was ever read. A file that was buried, then moved back to a shallow path with
// an mtime below the watermark, is cleared by the next complete scan (`treeFullyRead` deletes
// the marker) and still skipped by the window - that recovery belongs to a real
// `--since all` collection, not to the hook cursor, and it is a property of the watermark
// design that predates this wave (docs/specs/go-client-spec.md hard contract 9).
//
// A cursor that declares an unread region is left where it is. `lastScanIncomplete`
// means the last scan of this very file cut part of the tree out, and the claim
// "covered up to highWaterMs" cannot be made over a region nothing read - even when
// the tree looks complete now, because the files that were buried behind the
// obstacle have still never been read. The check lives here rather than at the call
// site so it holds for every source and every future caller; the caller that asks the
// walker about today's tree is a second, independent gate on top of it.
func WarmHookCursorHighWater(input WarmInput) error {
	now := time.Now
	if input.Now != nil {
		now = input.Now
	}
	cursorPath := filepath.Join(input.StateDir, FileName(input.Source, input.CursorScope))
	lock, err := state.Acquire(cursorPath+".lock", 35*time.Second)
	if err != nil {
		return err
	}
	if lock == nil {
		return &AcknowledgeError{Message: "could not acquire the " + string(input.Source) + " cursor lock"}
	}
	defer func() { _ = lock.Release() }()

	cursor, err := Read(cursorPath, string(input.Source))
	if err != nil {
		return err
	}
	if scanGapMarker(cursor) {
		if input.OnSkip != nil {
			input.OnSkip("the cursor records that its last scan did not read the whole session tree")
		}
		return nil
	}
	highWaterMs := float64(now().UnixMilli())
	if input.HighWaterMs < highWaterMs {
		highWaterMs = input.HighWaterMs
	}
	if existing, ok := numericExtra(cursor, highWaterKey); ok && existing > highWaterMs {
		highWaterMs = existing
	}
	if existing, ok := numericExtra(cursor, highWaterKey); ok && existing == highWaterMs {
		return nil
	}
	if err := cursor.SetExtra(highWaterKey, highWaterMs); err != nil {
		return err
	}
	return Write(cursorPath, cursor)
}
