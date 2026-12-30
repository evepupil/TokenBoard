package cli

import (
	"fmt"
	"io"
	"path/filepath"
	"strings"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/providers/codex"
	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessioncursor"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

// Port of warmHookCursors: after a full scan, advance the hook cursors'
// high-water mark so the next hook run does not rescan the whole session
// tree. A bounded or hook-mode run never warms — the high-water mark claims
// "everything up to here was covered", which is only true for a full scan.
func warmHookCursors(
	sources []string,
	stateDir string,
	startedAt time.Time,
	options Options,
	env Env,
	since, until string,
	stderr io.Writer,
) error {
	if options.HookMode {
		return nil
	}
	if !isAllDateFilter(since) || until != "" {
		return nil
	}
	for _, source := range sources {
		switch contract.Source(source) {
		case contract.SourceClaudeCode:
			// Claude Code's full collection walks adapters/claude, which is
			// deliberately unbounded in depth (paths.go: collectJSONLFiles - "ccusage
			// has no depth cap"), so a completed full scan saw the tree in the *depth*
			// dimension. That is not the whole claim: if the hook cursor still declares
			// an unread region, WarmHookCursorHighWater declines on its own, because a
			// file that was buried behind a cut subtree has never been read by anything
			// that records it here.
			if err := sessioncursor.WarmHookCursorHighWater(sessioncursor.WarmInput{
				StateDir:    stateDir,
				Source:      contract.SourceClaudeCode,
				HighWaterMs: float64(startedAt.UnixMilli()),
				OnSkip: func(reason string) {
					warnWarm(stderr, fmt.Sprintf("%s hook cursor warm skipped: %s", source, reason))
				},
			}); err != nil {
				return fmt.Errorf("%s hook cursor warm failed: %w", source, err)
			}
		case contract.SourceCodex:
			// Codex warms one cursor per configured profile scope. The plan
			// decides whether that is the legacy cursor or a hashed profile
			// cursor, and it must be the same plan the hook runs use, or the
			// warm would advance a cursor nothing reads.
			if err := warmCodexHookCursors(stateDir, startedAt, env, stderr); err != nil {
				return fmt.Errorf("%s hook cursor warm failed: %w", source, err)
			}
		}
	}
	return nil
}

// warmCodexHookCursors ports the Codex branch of warmHookCursors: resolve the
// homes, resolve the cursor plan for this state directory, and advance each
// home's cursor.
//
// Advancing is conditional. The Codex full collection reads the same two roots
// through the same bounded walker the hooks use, and that walker now cuts a
// subtree past its ceiling instead of failing the source. A warm that ran after
// such a scan would write "everything up to here was covered" over ground nothing
// read, and a session that only becomes reachable once the obstacle is gone would
// then sit below the hook's scan window for good. So: ask the walker the same
// question it asked itself, and where it cannot prove it read the whole tree, leave
// the mark where it is. Skipping the warm is cheap - the next hook scan re-reads a
// wider window - and wrong claiming is not.
func warmCodexHookCursors(stateDir string, startedAt time.Time, env Env, stderr io.Writer) error {
	// Precondition worth knowing before adding a caller: the collection resolves homes by
	// preferring explicit options and only then these two variables, while warm reads the
	// environment alone. Nothing in the CLI sets explicit Codex homes today, so both see the
	// same tree; a caller that starts passing them would make this probe inspect one home and
	// advance a cursor belonging to another. providers/codex/scan_gap_test.go pins both the
	// agreement and the shape of that divergence.
	homes, err := codex.ResolveHomes(codex.ResolveHomesInput{
		JSONValue:   env("TOKENBOARD_CODEX_HOMES_JSON"),
		LegacyValue: env("CODEX_HOME"),
	})
	if err != nil {
		return err
	}
	plan, err := codex.ResolveHookCursorPlan(homes, stateDir)
	if err != nil {
		return err
	}
	configuredRoots := env("TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON")
	var symlinkRoots []string
	// Same reading as the collection: an unset variable means "no allowed roots", not
	// a malformed one (resolveSymlinkRootsFromOptions in the provider).
	if strings.TrimSpace(configuredRoots) != "" {
		var err error
		symlinkRoots, err = codex.ParseSymlinkRootsJSON(configuredRoots)
		if err != nil {
			// The collection itself has already failed on a malformed value before this
			// point; here it only costs the optimisation, so refuse the claim rather than
			// fail the sync over it.
			warnWarm(stderr, "codex hook cursor warm skipped: could not read the configured Codex symlink roots")
			return nil
		}
	}
	for index := range homes {
		// A machine can run several Codex profiles and warm one cursor each, so each
		// line has to say which profile it is about or the operator cannot act on it.
		label := filepath.Base(homes[index])
		pruned, err := codex.CodexHomeHasPrunedSessions(homes[index], symlinkRoots)
		if err != nil {
			// Same rule: a root the walker refuses is a root nothing can claim about.
			warnWarm(stderr, fmt.Sprintf("codex hook cursor warm skipped for profile %s: the session tree could not be read", label))
			continue
		}
		if pruned {
			warnWarm(stderr, fmt.Sprintf("codex hook cursor warm skipped for profile %s: the session scan cut subtrees past a scan ceiling", label))
			continue
		}
		if err := sessioncursor.WarmHookCursorHighWater(sessioncursor.WarmInput{
			StateDir:    stateDir,
			Source:      contract.SourceCodex,
			CursorScope: plan.CursorScopes[index],
			HighWaterMs: float64(startedAt.UnixMilli()),
			OnSkip: func(reason string) {
				warnWarm(stderr, fmt.Sprintf("codex hook cursor warm skipped for profile %s: %s", label, reason))
			},
		}); err != nil {
			return err
		}
	}
	return nil
}

// warnWarm reports a skipped warm. The writer is the run's stderr, which the CLI has
// already wrapped in the path redactor.
func warnWarm(stderr io.Writer, message string) {
	if stderr == nil {
		return
	}
	fmt.Fprintln(stderr, message)
}

// isAllDateFilter ports iso-calendar-date.ts isAllDateFilter.
func isAllDateFilter(value string) bool {
	return strings.TrimSpace(value) == "all"
}

func sourceNames(sources []contract.Source) []string {
	names := make([]string, 0, len(sources))
	for _, source := range sources {
		names = append(names, string(source))
	}
	return names
}
