package sessioncursor

import (
	"errors"
	"fmt"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/adapters/claude"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/claudedisplay"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/routing"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionfile"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
	"github.com/MisonL/TokenBoard/clients/go/internal/state"
)

// HookRoutingRow is one changed row captured by the first phase of the
// two-phase Claude hook path. The row keeps its raw model and identity fields
// until the provider's recompute produces the round's class map.
type HookRoutingRow struct {
	RelativePath string
	Row          sessionfile.RoutingRow
}

// HookRoutingClassTarget is what one recomputed survivor class contributes to
// the naming pass: the delivery name and the day the class belongs to. A row
// whose own usageDate differs from UsageDate falls back to displayName instead
// of taking Display; the same day boundary applies to the class's decision
// bucket.
type HookRoutingClassTarget struct {
	Display   string
	UsageDate string
}

type hookRoutingFile struct {
	file          ChangedFile
	pathSessionID string
	parsed        sessionfile.RoutingParseResult
}

// HookIncrementalHandle is the deferred cursor state of the two-phase Claude
// hook path. The cursor lock is held from the scan until Commit succeeds or
// Close releases it without writing; the provider names the captured rows from
// the recomputed class map, then hands the handle to the pre-upload routing
// write point through collect.Options.RoutingCommit.
//
// Both methods are idempotent. Commit after a successful commit returns nil;
// Commit after Close returns an error and writes nothing. Inline handles (the
// no-changed-dates and cursor-maintenance exceptions) are already committed
// when returned, and both calls are no-ops.
type HookIncrementalHandle struct {
	input  HookInput
	lock   *state.Lock
	scan   *ScanResult
	files  []hookRoutingFile
	result HookIncrementalResult

	pendingUploadPaths           []string
	skippedOversizedRows         int
	largestSkippedOversizedBytes int64

	inline    bool
	named     bool
	committed bool
	closed    bool
	commitErr error
}

// CollectHookRoutingIncremental is the Claude-specific two-phase entry. It does
// not name changed rows, mergeMetric or commit the cursor: the scan, lock and
// changed rows are packaged into a HookIncrementalHandle the provider names
// after its window recompute and commits only after the routing state write.
//
// The paths that have no changed dates to name (no changed files, cursor
// maintenance only, SkipSessionScan, or changed files with no parsed rows)
// still commit the cursor inline, exactly as CollectHookIncremental does;
// their handle is already committed and its Commit/Close are no-ops.
func CollectHookRoutingIncremental(input HookInput) (HookIncrementalHandle, error) {
	cursorPath := input.CursorPath()
	now := time.Now
	if input.Now != nil {
		now = input.Now
	}
	lock, err := state.Acquire(cursorPath+".lock", cursorLockTimeout)
	if err != nil {
		return HookIncrementalHandle{}, err
	}
	if lock == nil {
		return HookIncrementalHandle{}, fmt.Errorf("Timed out waiting for cursor lock: %s", cursorPath+".lock")
	}
	handedOff := false
	defer func() {
		if !handedOff {
			_ = lock.Release()
		}
	}()

	if input.SkipSessionScan {
		result, err := collectPendingHookCursorLocked(input, cursorPath)
		if err != nil {
			return HookIncrementalHandle{}, err
		}
		return inlineHookHandle(result), nil
	}

	scan, err := CollectChangedSessionFiles(ScanInput{
		Source:                   input.Source,
		SessionsDir:              input.SessionsDir,
		SessionDirs:              input.SessionDirs,
		CursorPath:               cursorPath,
		CursorProfileHash:        input.CursorProfileHash,
		HasCursorProfileHash:     input.CursorProfileHash != "",
		AllowedRootSymlinks:      input.AllowedRootSymlinks,
		ScanSinceMs:              input.ScanSinceMs,
		ForcePendingUploadRescan: input.ForcePendingUploadRescan,
		Stderr:                   input.Stderr,
		Now:                      now,
	})
	if err != nil {
		return HookIncrementalHandle{}, err
	}
	if scan.HasUnreadableChangedFile {
		return HookIncrementalHandle{}, fmt.Errorf("%s hook has changed session files that are not readable", input.Source)
	}
	if scan.HasUnreadablePendingUpload {
		return HookIncrementalHandle{}, fmt.Errorf("%s hook has pending upload entries that are not readable", input.Source)
	}
	if migrated := migrateScanPendingSnapshots(scan, input.Source); migrated > 0 {
		scan.HasCursorSnapshotMigration = true
		reportMigratedPendingSnapshots(input, migrated)
	}

	restoredPendingSnapshots := restoreCachedPendingSnapshots(scan.MissingPendingSnapshots, input.CollectedAt)
	reusableEntries := restoreReusablePendingEntries(scan.ReusablePendingFiles, input.CollectedAt)
	restoredEntries := append(
		append([]HookPendingSnapshotEntry{}, reusableEntries...),
		restorePendingSnapshotEntries(scan.MissingPendingSnapshotEntries, input.CollectedAt)...)
	cachedSnapshots := make([]Snapshot, 0, len(reusableEntries)+len(restoredPendingSnapshots))
	for _, entry := range reusableEntries {
		cachedSnapshots = append(cachedSnapshots, cursorSnapshotOf(entry.Snapshot))
	}
	for _, snapshot := range restoredPendingSnapshots {
		cachedSnapshots = append(cachedSnapshots, restoreCursorSnapshot(snapshot))
	}
	unresolved := make([]contract.Snapshot, 0)
	for _, entry := range reusableEntries {
		if entry.ContextPricingPending {
			unresolved = append(unresolved, entry.Snapshot)
		}
	}
	for _, snapshot := range restoredPendingSnapshots {
		if snapshot.CodexContextPricingPending {
			unresolved = append(unresolved, SnapshotsOf([]Snapshot{snapshot}, input.CollectedAt)[0])
		}
	}
	var pendingEntries []HookPendingSnapshotEntry
	if input.IncludePendingSnapshotEntries {
		pendingEntries = restoredEntries
	}

	if len(scan.Files) == 0 {
		if len(cachedSnapshots) > 0 {
			if hasCursorMaintenance(scan) {
				if err := scan.Commit(input.Source); err != nil {
					return HookIncrementalHandle{}, err
				}
			}
			return inlineHookHandle(withPendingSnapshotEntries(HookIncrementalResult{
				RangeArgs:                         []string{},
				Changed:                           true,
				ChangedDates:                      []string{},
				ChangedKeys:                       []HookKey{},
				CachedSnapshots:                   cachedSnapshots,
				UnresolvedContextPricingSnapshots: unresolved,
			}, input, pendingEntries, nil)), nil
		}
		if scan.HasPendingUpload {
			return HookIncrementalHandle{}, fmt.Errorf(
				"%s hook has pending upload entries but no readable changed session files", input.Source)
		}
		if hasCursorMaintenance(scan) {
			if err := scan.Commit(input.Source); err != nil {
				return HookIncrementalHandle{}, err
			}
		}
		return inlineHookHandle(withPendingSnapshotEntries(HookIncrementalResult{
			RangeArgs:                         []string{},
			Changed:                           false,
			ChangedDates:                      []string{},
			ChangedKeys:                       []HookKey{},
			CachedSnapshots:                   []Snapshot{},
			UnresolvedContextPricingSnapshots: unresolved,
		}, input, pendingEntries, nil)), nil
	}

	parsed, files, err := parseChangedFilesRouting(input, scan)
	if err != nil {
		return HookIncrementalHandle{}, err
	}
	if parsed.malformedRows > 0 {
		return HookIncrementalHandle{}, fmt.Errorf("%s hook found %d malformed JSONL rows", input.Source, parsed.malformedRows)
	}
	if parsed.unparsedTokenLikeRows > 0 {
		return HookIncrementalHandle{}, fmt.Errorf(
			"%s hook found %d unparsed token-like rows", input.Source, parsed.unparsedTokenLikeRows)
	}
	if parsed.pendingFilesWithoutSnapshots > 0 {
		return HookIncrementalHandle{}, fmt.Errorf(
			"%s hook has %d pending upload files with no parsed usage snapshots",
			input.Source, parsed.pendingFilesWithoutSnapshots)
	}

	if len(parsed.changedDates) == 0 {
		// No changed rows need naming: finish the cursor update inline, the
		// same exception CollectHookIncremental takes on this path.
		for _, item := range files {
			parseInput := sessionfile.ParseInput{
				Source:        input.Source,
				Timezone:      input.Timezone,
				CollectedAt:   input.CollectedAt,
				SessionID:     item.file.RelativePath,
				PathSessionID: item.pathSessionID,
			}
			resolved, err := sessionfile.ResolveRoutingRows(parseInput, item.parsed, nil)
			if err != nil {
				return HookIncrementalHandle{}, err
			}
			if err := UpdateCursorFile(&scan.Cursor, item.file, ParsedFile{
				Snapshots:             cursorSnapshotsOf(resolved.Snapshots),
				MissingCost:           resolved.MissingCost,
				IgnoredUploadSafeRows: resolved.IgnoredUploadSafeRows,
				ContextPricingMarker:  input.ContextPricingMarker,
			}, input.CollectedAt); err != nil {
				return HookIncrementalHandle{}, err
			}
		}
		if err := scan.Commit(input.Source); err != nil {
			return HookIncrementalHandle{}, err
		}
		reportSkippedOversizedRows(input, parsed)
		return inlineHookHandle(hookResultWithReusable(HookIncrementalResult{
			RangeArgs:                         buildDateRangeArgs(parsed.changedDates),
			Changed:                           len(parsed.changedDates) > 0 || len(cachedSnapshots) > 0,
			ChangedDates:                      sortedDates(parsed.changedDates),
			ChangedKeys:                       sortedKeys(parsed.changedKeys),
			CachedSnapshots:                   cachedSnapshots,
			UnresolvedContextPricingSnapshots: unresolved,
		}, reusableEntries, input, pendingEntries, parsed.reconciliationFileEntries)), nil
	}

	result := hookResultWithReusable(HookIncrementalResult{
		RangeArgs:                         buildDateRangeArgs(parsed.changedDates),
		Changed:                           len(parsed.changedDates) > 0 || len(cachedSnapshots) > 0,
		ChangedDates:                      sortedDates(parsed.changedDates),
		ChangedKeys:                       []HookKey{},
		CachedSnapshots:                   cachedSnapshots,
		UnresolvedContextPricingSnapshots: unresolved,
	}, reusableEntries, input, pendingEntries, parsed.reconciliationFileEntries)
	handle := HookIncrementalHandle{
		input:                        input,
		lock:                         lock,
		scan:                         scan,
		files:                        files,
		result:                       result,
		pendingUploadPaths:           parsed.pendingUploadPaths,
		skippedOversizedRows:         parsed.skippedOversizedRows,
		largestSkippedOversizedBytes: parsed.largestSkippedOversizedBytes,
	}
	handedOff = true
	return handle, nil
}

func hookResultWithReusable(
	result HookIncrementalResult,
	reusableEntries []HookPendingSnapshotEntry,
	input HookInput,
	pendingEntries []HookPendingSnapshotEntry,
	reconciliationEntries []HookReconciliationFileEntry,
) HookIncrementalResult {
	for _, entry := range reusableEntries {
		result.ReusablePendingSnapshots = append(result.ReusablePendingSnapshots, entry.Snapshot)
	}
	return withPendingSnapshotEntries(result, input, pendingEntries, reconciliationEntries)
}

func inlineHookHandle(result HookIncrementalResult) HookIncrementalHandle {
	return HookIncrementalHandle{
		result:    result,
		inline:    true,
		named:     true,
		committed: true,
		closed:    true,
	}
}

func parseChangedFilesRouting(input HookInput, scan *ScanResult) (parsedFiles, []hookRoutingFile, error) {
	parsed := parsedFiles{
		changedDates: map[string]bool{},
		changedKeys:  map[string]HookKey{},
	}
	files := make([]hookRoutingFile, 0, len(scan.Files))
	for _, file := range scan.Files {
		pathSessionID, _ := claude.PathSessionParts(file.AbsolutePath)
		routingParsed, err := sessionfile.ParseRoutingLines(sessionfile.ParseInput{
			Source:        input.Source,
			Timezone:      input.Timezone,
			CollectedAt:   input.CollectedAt,
			SessionID:     file.RelativePath,
			PathSessionID: pathSessionID,
		}, file.ReadLines)
		if err != nil {
			return parsedFiles{}, nil, err
		}
		for _, row := range routingParsed.Rows {
			parsed.changedDates[row.UsageDate] = true
		}
		if len(routingParsed.Rows) > 0 {
			parsed.pendingUploadPaths = append(parsed.pendingUploadPaths, file.RelativePath)
			parsed.reconciliationFileEntries = append(parsed.reconciliationFileEntries, HookReconciliationFileEntry{
				RelativePath: file.RelativePath,
				SHA256:       file.SHA256,
			})
		}
		if file.PendingUpload && len(routingParsed.Rows) == 0 && routingParsed.IgnoredUploadSafeRows == 0 {
			parsed.pendingFilesWithoutSnapshots++
		}
		parsed.malformedRows += routingParsed.MalformedRows
		parsed.unparsedTokenLikeRows += routingParsed.UnparsedTokenLikeRows
		parsed.skippedOversizedRows += routingParsed.SkippedOversizedRows
		if routingParsed.LargestSkippedOversizedRow > parsed.largestSkippedOversizedBytes {
			parsed.largestSkippedOversizedBytes = routingParsed.LargestSkippedOversizedRow
		}
		files = append(files, hookRoutingFile{
			file:          file,
			pathSessionID: pathSessionID,
			parsed:        routingParsed,
		})
	}
	return parsed, files, nil
}

// Rows returns the raw changed rows captured by the first phase, in scan
// order, for inspection and tests.
func (h *HookIncrementalHandle) Rows() []HookRoutingRow {
	if h == nil {
		return nil
	}
	out := make([]HookRoutingRow, 0)
	for _, file := range h.files {
		for _, row := range file.parsed.Rows {
			out = append(out, HookRoutingRow{RelativePath: file.file.RelativePath, Row: row})
		}
	}
	return out
}

// Result returns the current incremental result. Before NameRows the
// ChangedKeys set is empty: the key names only exist after the naming pass.
func (h *HookIncrementalHandle) Result() HookIncrementalResult {
	if h == nil {
		return HookIncrementalResult{}
	}
	return HookIncrementalResult{
		RangeArgs:                         cloneSlice(h.result.RangeArgs),
		Changed:                           h.result.Changed,
		ChangedDates:                      cloneSlice(h.result.ChangedDates),
		ChangedKeys:                       cloneSlice(h.result.ChangedKeys),
		CachedSnapshots:                   cloneSlice(h.result.CachedSnapshots),
		ReusablePendingSnapshots:          cloneSlice(h.result.ReusablePendingSnapshots),
		UnresolvedContextPricingSnapshots: cloneSlice(h.result.UnresolvedContextPricingSnapshots),
		PendingSnapshotEntries:            cloneSlice(h.result.PendingSnapshotEntries),
		ReconciliationFileEntries:         cloneSlice(h.result.ReconciliationFileEntries),
	}
}

func cloneSlice[T any](in []T) []T {
	if in == nil {
		return nil
	}
	out := make([]T, len(in))
	copy(out, in)
	return out
}

// NameRows resolves the captured rows' final model names from the round's
// class map and folds them into the cursor through the same UpdateCursorFile
// and mergeMetric path the single-pass parser uses. It performs no disk write
// and does not release the cursor lock.
func (h *HookIncrementalHandle) NameRows(classMap map[string]HookRoutingClassTarget) error {
	if h == nil {
		return errors.New("sessioncursor: nil hook routing handle")
	}
	if h.inline {
		return nil
	}
	if h.named {
		return nil
	}
	if h.committed || h.closed {
		return errors.New("sessioncursor: hook routing handle is closed")
	}
	changedDates := map[string]bool{}
	changedKeys := map[string]HookKey{}
	pendingPaths := make([]string, 0, len(h.files))
	reconciliation := make([]HookReconciliationFileEntry, 0, len(h.files))
	for index := range h.files {
		item := &h.files[index]
		parseInput := sessionfile.ParseInput{
			Source:        h.input.Source,
			Timezone:      h.input.Timezone,
			CollectedAt:   h.input.CollectedAt,
			SessionID:     item.file.RelativePath,
			PathSessionID: item.pathSessionID,
		}
		resolved, err := sessionfile.ResolveRoutingRows(parseInput, item.parsed, func(row sessionfile.RoutingRow) string {
			return hookRoutingRowName(row, classMap)
		})
		if err != nil {
			return err
		}
		for _, snapshot := range resolved.Snapshots {
			changedDates[snapshot.UsageDate] = true
			changedKeys[snapshotKeyOf(snapshot.UsageDate, snapshot.Model)] = HookKey{
				UsageDate: snapshot.UsageDate,
				Model:     snapshot.Model,
			}
		}
		if len(resolved.Snapshots) > 0 {
			pendingPaths = append(pendingPaths, item.file.RelativePath)
			reconciliation = append(reconciliation, HookReconciliationFileEntry{
				RelativePath: item.file.RelativePath,
				SHA256:       item.file.SHA256,
			})
		}
		if err := UpdateCursorFile(&h.scan.Cursor, item.file, ParsedFile{
			Snapshots:             cursorSnapshotsOf(resolved.Snapshots),
			MissingCost:           resolved.MissingCost,
			IgnoredUploadSafeRows: resolved.IgnoredUploadSafeRows,
			ContextPricingMarker:  h.input.ContextPricingMarker,
		}, h.input.CollectedAt); err != nil {
			return err
		}
	}
	h.result.ChangedDates = sortedDates(changedDates)
	h.result.ChangedKeys = sortedKeys(changedKeys)
	h.result.RangeArgs = buildDateRangeArgs(changedDates)
	h.result.Changed = len(changedDates) > 0 || len(h.result.CachedSnapshots) > 0
	h.pendingUploadPaths = pendingPaths
	if h.input.IncludeReconciliationFileEntries {
		h.result.ReconciliationFileEntries = cloneSlice(reconciliation)
	}
	h.named = true
	return nil
}

func hookRoutingRowName(row sessionfile.RoutingRow, classMap map[string]HookRoutingClassTarget) string {
	if row.RawModel != "" && row.RawModel != "<synthetic>" && row.RawModel != "all" && len(classMap) > 0 {
		sessionID := row.SessionID
		if sessionID == "" {
			sessionID = row.PathSessionID
		}
		if identity := routing.ExactIdentity(row.MessageID, row.RequestID, sessionID, row.TimestampMs); identity != "" {
			if target, ok := classMap[identity]; ok && target.Display != "" && target.UsageDate == row.UsageDate {
				return target.Display
			}
		}
	}
	if name, ok := claudedisplay.DisplayName(row.RawModel, row.Fast); ok {
		return name
	}
	return row.RawModel
}

// Commit applies the pending upload flag and writes the cursor, releasing the
// lock it held from the scan. It is idempotent: a repeated call after success
// returns nil; a call after Close returns an error without writing.
func (h *HookIncrementalHandle) Commit() error {
	if h == nil {
		return errors.New("sessioncursor: nil hook routing handle")
	}
	if h.inline {
		return nil
	}
	if h.committed {
		return nil
	}
	if h.commitErr != nil {
		return h.commitErr
	}
	if h.closed {
		return errors.New("sessioncursor: hook routing handle is closed")
	}
	if !h.named {
		h.commitErr = errors.New("sessioncursor: hook routing rows must be named before commit")
		h.closed = true
		h.releaseLock()
		return h.commitErr
	}
	if len(h.result.ChangedDates) > 0 {
		h.scan.MarkPendingUpload(h.pendingUploadPaths)
	}
	if err := h.scan.Commit(h.input.Source); err != nil {
		h.commitErr = err
		h.closed = true
		h.releaseLock()
		return err
	}
	reportSkippedOversizedRows(h.input, parsedFiles{
		skippedOversizedRows:         h.skippedOversizedRows,
		largestSkippedOversizedBytes: h.largestSkippedOversizedBytes,
	})
	h.committed = true
	h.closed = true
	h.releaseLock()
	return nil
}

// Close releases the cursor lock without writing anything. It is idempotent
// and a no-op for an inline or already-finished handle.
func (h *HookIncrementalHandle) Close() error {
	if h == nil {
		return nil
	}
	if h.inline || h.committed || h.closed {
		return nil
	}
	h.closed = true
	h.releaseLock()
	return nil
}

func (h *HookIncrementalHandle) releaseLock() {
	if h.lock == nil {
		return
	}
	_ = h.lock.Release()
	h.lock = nil
}
