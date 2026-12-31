// Package sessionwalk ports session-file-walk.ts and the root-resolution half
// of codex-symlink-policy.ts: bounded enumeration of the JSONL files under an
// AI tool's session tree.
//
// The tree belongs to another program, so the walk carries the same ceilings
// its sibling scanners use: depth 8, 10k entries per directory, and no
// symlinks anywhere inside. A symlink would either escape the tree or form a
// cycle; both are refused rather than followed.
//
// Tripping a *ceiling* is different from tripping a policy: a subtree that
// nests too deep or lists too wide is cut out of the walk and reported in
// Files.Gap, while the rest of the tree is still enumerated. The sibling
// scanner sessionscan has always behaved this way (OnSkipped, reasons
// "max-depth"/"max-entries"); refusing the whole source instead turned one
// repository copy dropped inside a project directory into a collection outage.
// Callers must treat a non-nil Files.Gap as "this scan did not see everything":
// sessioncursor keys its cursor-entry reclamation and its scan watermark on it.
//
// A ceiling is the only thing that yields a Gap here. A listing this walk is not
// allowed to read is not a budget event: readDirectoryEntries tolerates only
// fs.ErrNotExist, so a denied open or read returns an error, and the callers that
// walk a session root (sessioncursor's scan loop, the Codex discovery paths) fail
// the whole round instead of reporting a pruned region. That asymmetry with
// sessionscan and adapters/tools/discover.go, which count a denied listing as a
// gap and keep collecting, is recorded, not resolved - the per-path split into
// "fails the source / reports a gap / treats it as absent" lives in
// docs/specs/go-client-spec.md §3 item 5 (the F-B paragraph).
package sessionwalk

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
	"github.com/MisonL/TokenBoard/clients/go/internal/redact"
)

// MaxWalkDepth caps recursion below the root (the root itself is depth 0).
//
// Where the number comes from, and how much it is actually worth. The layouts are
// shallow but not one level deep. Codex keeps
// `sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl`: three directories under the root. Claude
// Code keeps `projects/<project>/<session>.jsonl` for the ordinary case, but that is the
// *shallowest* shape, not the deepest one: `PathSessionParts` (adapters/claude/paths.go)
// documents subagent transcripts at `<session>/subagents/<file>` and workflow transcripts
// at `<session>/subagents/workflows/<workflow>/<file>`, which is already five directories
// under `projects` (project, session, subagents, workflows, workflow id) with the file at
// six, and its catch-all branch attributes "anything else" by position rather than by a
// known depth. So eight is roughly three spare levels over the deepest *documented* shape,
// not five over a one-level tree, and the claim that legitimate data can never reach nine
// is not something measured here - the same repository's full-path scanner refuses to assume
// it at all, walking `collectJSONLFiles` unbounded in depth because "a transcript tree nests
// as deep as the subagent/workflow layout does".
//
// That asymmetry is the real reason this number needs the pruning behaviour rather than the
// old hard failure. If a future layout does nest past eight, the hook path must degrade to
// under-collecting with a loud report, not to failing the source for 41 hours; and what stops
// the under-collection from becoming permanent is not the depth maths, it is Files.Gap plus
// the cursor's lastScanIncomplete (which also blocks the warm from claiming the skipped
// region). Disposal when someone reports a cut that looks legitimate: read the diagnostic's
// find hint to see the shape, and only then raise this constant - with a measurement of the
// real layout, keeping sessionscan.MaxScanDepth equal (TestDefaultWalkBounds pins both
// numbers and the shared reason strings), and remembering that raising the cap does not by
// itself re-read the buried history.
const MaxWalkDepth = 8

// MaxWalkEntries caps one directory listing.
//
// The cap bounds the listing before it is sorted, so the cost it prevents is one
// abnormal directory exhausting memory just by existing — which is why it is a
// per-directory ceiling and not a total one, and why it matches
// sessionscan.MaxScanDirectoryEntries at 10,000 (TestDefaultWalkBounds pins the
// agreement). A project directory with that many session files in it is not a shape
// anyone has measured; the callers that need a bigger number ask for it explicitly
// (DiscoverCodexContextPricingFiles passes MaxCodexContextPricingFiles = 100,000 as
// its own total budget, which is a different quantity and is why it overrides the
// per-directory cap rather than sharing it).
//
// What the change to pruning costs: a legitimate session that nests past the cap, or
// sits in a directory wider than the cap, is now cut out of the scan instead of
// failing it, so its usage goes missing quietly unless someone reads the report. That
// is the trade this makes, and Files.Gap plus its Diagnostic line are what keep it
// visible: the counts, the deepest cut, and a find command naming the offenders are
// printed on every run that cut something, and the cursor records that the run was
// short (see sessioncursor) so the gap cannot also be mistaken for deleted files.
const MaxWalkEntries = 10_000

// maxGapSamples bounds how many cut directories a report names. The count
// carries the magnitude; the samples only have to be recognisable, and a tree
// can hide a thousand offenders behind one another.
const maxGapSamples = 3

// sampleTailSegments is how many trailing path segments a diagnostic sample
// keeps. The leading segment under a session root is the project or profile
// directory, and Claude Code names that directory after the checkout it belongs
// to (`-Users-alice-proj`), so echoing it would write the account name into a
// long-lived log — neither redactor rewrites that dashed spelling.
const sampleTailSegments = 3

// Skip reasons name the ceiling that cut a subtree. They are deliberately the same
// strings sessionscan reports for the same two ceilings (its Options.OnSkipped
// documents "max-depth" and "max-entries"), so one vocabulary covers both session
// walkers in the client and a diagnostic can be filtered without knowing which one
// produced it. sessionscan also reports "symlink" and "max-size": this walker has no
// file-size ceiling, and a symlink below the session root stays a hard refusal rather
// than a skip, because a link can escape the tree the caller pointed at.
const (
	ReasonMaxDepth   = "max-depth"
	ReasonMaxEntries = "max-entries"
)

// Options mirrors SessionJsonlResolutionOptions.
type Options struct {
	// RejectRootSymlink refuses a root that is itself a symlink unless it
	// resolves inside one of AllowedRootSymlinks.
	RejectRootSymlink bool
	// RootBoundary, when set, is a path the resolved root must stay inside.
	RootBoundary string
	// AllowedRootSymlinks are absolute targets a symlinked root may resolve to.
	AllowedRootSymlinks []string
	MaxDepth            int
	MaxEntries          int
	// OnSkipped reports each cut subtree as it happens, with the absolute path and
	// one of the Reason* strings above, the way sessionscan.Options.OnSkipped does.
	// Unlike sessionscan this may be nil: the walkers' existing callers were written
	// before the callback existed, and a gap is still reported through Files.Gap.
	OnSkipped func(path, reason string)
}

// SymlinkRootsHint is the TS symlinkRootsConfigHint, printed with every
// symlink refusal so an operator knows which variable fixes it.
const SymlinkRootsHint = "Set TOKENBOARD_CODEX_SYMLINK_ROOTS_JSON to a JSON array of absolute allowed target paths"

// Files is a resolved session tree.
type Files struct {
	RootDir string
	// Paths yields root-relative paths with forward slashes, in the TS walk's
	// sorted order (directories sort as `name/`).
	Paths []string
	// Gap is nil when Paths is the whole tree. A non-nil value means the walk
	// cut subtrees it refused to read, so Paths is short by however much lives
	// below Gap.CutDirs: callers must not treat a path missing from this scan
	// as a deleted file.
	Gap *Gap
}

// Gap records the part of the tree a bounded walk did not read.
type Gap struct {
	// ConfiguredRoot is the root exactly as the caller named it, before any
	// symlink was resolved. On the machine this was written for the session home
	// is a link onto an external volume, so this is the spelling an operator can
	// act on at home and the resolved one may name nothing they typed.
	ConfiguredRoot string
	// ResolvedRoot is the directory the walk actually descended.
	ResolvedRoot string
	// ResolvedRootDepth is the absolute path depth of ResolvedRoot, counted as path
	// separators. It is context for reading the cut depths (the walk starts at 0 below
	// this directory, so a symlink hop never adds to a cut depth); it is deliberately
	// not described as "levels below the volume root", which a `/Volumes/...` or
	// symlinked-home layout would make untrue.
	ResolvedRootDepth int
	// DepthLimit and EntryLimit are the ceilings this walk ran with.
	DepthLimit int
	EntryLimit int
	// CutDirs is the number of directories the walk refused to read, split by the
	// ceiling that fired.
	CutDirs   int
	DepthCuts int
	EntryCuts int
	// RootCut is set when the scan root's own listing was over the entry limit. It matters
	// because "everything below the root" hints (`-mindepth 1`) cannot find the root, so a
	// cut root needs its own command rather than an empty result set.
	RootCut bool
	// DeepestCutDepth is the deepest cut, in directories below ResolvedRoot.
	DeepestCutDepth int
	// Samples names up to maxGapSamples of the deepest cuts, as root-relative
	// paths with forward slashes, deepest first. Diagnostic is the sink meant for
	// an operator; the raw paths stay local to the process because the leading
	// segment can name the account.
	Samples []string
}

// Diagnostic renders one line the operator can act on: what was skipped, how
// deep it went, and the command that lists the offenders under the root they
// configured. It is the only supported way to put a gap report in front of a
// human, and it redacts the account segment itself rather than trusting every
// sink to wrap stderr.
func (g *Gap) Diagnostic(source string) string {
	if g == nil {
		return ""
	}
	line := fmt.Sprintf(
		"%s: the session scan skipped %d %s it was not allowed to read (%d past the %d-level depth limit, %d past the %d-entry limit; %s)",
		source, g.CutDirs, pluralDirs(g.CutDirs), g.DepthCuts, g.DepthLimit, g.EntryCuts, g.EntryLimit, g.cutDepthText())
	if len(g.Samples) > 0 {
		tails := make([]string, 0, len(g.Samples))
		for _, sample := range g.Samples {
			tails = append(tails, sampleTail(sample))
		}
		line += fmt.Sprintf("; deepest cuts: %s", strings.Join(tails, ", "))
	}
	if g.ResolvedRoot != "" && g.ResolvedRoot != g.ConfiguredRoot {
		// Naming both matters on a machine whose session home is a link onto another
		// volume: the resolved path is what the walker actually descended, the
		// configured one is what the operator typed. The number is the absolute depth of
		// the resolved path, not its distance below a volume root - on macOS `/Volumes/X`
		// and the symlink hop make any "below the volume" phrasing wrong.
		line += fmt.Sprintf("; the configured root %s resolves to %s (%d path levels deep)",
			quotePath(g.ConfiguredRoot), g.ResolvedRoot, g.ResolvedRootDepth)
	} else {
		line += fmt.Sprintf("; under %s", quotePath(g.ConfiguredRoot))
	}
	// One hint per ceiling that fired. Handing out only the depth hint would be worse
	// than saying nothing on an entries-only cut: the operator runs it, sees an empty
	// result, and concludes nothing was skipped, while a directory of tens of thousands
	// of entries was just dropped whole.
	//
	// These are templates, not guaranteed copy-paste. A root under the account home is
	// *always* rewritten by redact.LocalPaths before printing (its pattern matches
	// `/Users|x` and `/home|x`), so that spelling is a shape to retype, not a command to
	// paste; a root outside the home (a `/Volumes/...` mount, `C:\...`) prints untouched
	// and runs as-is. A root holding a single quote is deliberately left unquoted rather
	// than half-quoted into a command that silently targets the wrong path.
	if g.DepthCuts > 0 {
		line += fmt.Sprintf("; template for the deep ones: find %s -mindepth %d -type d",
			quotePath(g.ConfiguredRoot), g.DepthLimit+1)
	}
	if g.EntryCuts > 0 {
		if g.RootCut {
			// The scan root's own listing was the one that tripped the cap, and every
			// "below the root" form (`-mindepth 1`) excludes it by construction - handing
			// that out here would print an empty result and read as "nothing was skipped".
			line += fmt.Sprintf("; template for the root listing (limit %d): ls -1A %s | wc -l",
				g.EntryLimit, quotePath(g.ConfiguredRoot))
		}
		if g.DeepestCutDepth > 0 {
			line += fmt.Sprintf("; template for the wide ones below it: find %s -mindepth 1 -type d | "+
				"while read -r d; do n=$(ls -1A \"$d\" | wc -l); [ \"$n\" -gt %d ] && echo \"$n $d\"; done",
				quotePath(g.ConfiguredRoot), g.EntryLimit)
		}
	}
	return redact.LocalPaths(line)
}

// PruneCategories names which ceilings cut this tree, in the order `PartialCategoryWords` fixes.
// Only the two reasons in record() can create a cut, so a gap with CutDirs > 0 always yields at
// least one category; no path, count, or limit appears here.
func (g *Gap) PruneCategories() []string {
	if g == nil {
		return nil
	}
	categories := []string{}
	if g.DepthCuts > 0 {
		categories = append(categories, "depth")
	}
	if g.EntryCuts > 0 {
		categories = append(categories, "entries")
	}
	if g.RootCut {
		categories = append(categories, "rootcut")
	}
	return categories
}

// PartialDiagnostic is the machine-readable sibling of Diagnostic: one short line, no path, no
// command template, safe to forward into a status report that gets pasted into an issue. Diagnostic
// stays the human-facing one (it names the root and hands out the find/ls templates); the two are
// deliberately different lengths because they have different readers.
func (g *Gap) PartialDiagnostic(source string) string {
	if g == nil {
		return ""
	}
	return PartialDiagnostic(source, []*Gap{g})
}

// PartialDiagnostic is the shared renderer behind the per-root and per-source forms: one short line,
// the sum of pruned directories, and the union of categories in a fixed order. Every renderer of this
// line (sessionwalk, sessionscan, and the tool-source discovery walk) goes through
// `sessionscan.RenderPartialLine`, so the category vocabulary has one owner.
func PartialDiagnostic(source string, gaps []*Gap) string {
	cut := 0
	seen := map[string]bool{}
	for _, gap := range gaps {
		if gap == nil {
			continue
		}
		cut += gap.CutDirs
		for _, category := range gap.PruneCategories() {
			seen[category] = true
		}
	}
	return sessionscan.RenderPartialLine(source, cut, seen)
}

// quotePath makes a root safe to paste into a shell when it holds spaces. A path holding a
// single quote is returned bare: half-quoting it would emit a command that silently does the
// wrong thing, and that is worse than an obvious one.
func quotePath(path string) string {
	if path == "" {
		return "''"
	}
	if strings.ContainsAny(path, " \t") || strings.Contains(path, "'") {
		if strings.Contains(path, "'") {
			return path
		}
		return "'" + path + "'"
	}
	return path
}

// cutDepthText describes how deep the deepest cut sits. A cut at depth 0 is the scan root
// itself, and saying "0 levels below the scan root" sends an operator looking for a child
// directory that does not exist.
func (g *Gap) cutDepthText() string {
	if g.DeepestCutDepth == 0 {
		return "the scan root's own listing was over the limit"
	}
	return fmt.Sprintf("deepest cut %d levels below the scan root", g.DeepestCutDepth)
}

func pluralDirs(count int) string {
	if count == 1 {
		return "directory"
	}
	return "directories"
}

// sampleTail renders a root-relative cut path without its leading directory. The drop is
// unconditional, not a truncation rule: under a session root the first segment is the
// project or profile directory, and Claude Code names that directory after the checkout it
// belongs to (`-Users-alice-proj`), so echoing it writes the account name into a long-lived
// log - and `redact.LocalPaths` cannot catch that spelling because its pattern needs a real
// separator before `Users`. An entry cut can land at any depth from 1, so a
// "keep the last three segments" rule alone still leaks the slug for a two- or three-segment
// path; that shape is what the depth-2 fixture in the tests pins.
//
// ASCII only: this text lands in logs the operator pastes into issues.
func sampleTail(relative string) string {
	segments := strings.Split(relative, "/")
	if len(segments) <= 1 {
		// Rel against the walk's own root is ".": that is the root, not a child of it.
		if relative == "." {
			return "(the scan root itself)"
		}
		return "(a directory directly under the scan root)"
	}
	segments = segments[1:]
	if len(segments) > sampleTailSegments {
		segments = segments[len(segments)-sampleTailSegments:]
	}
	return ".../" + strings.Join(segments, "/")
}

// cutTracker accumulates a bounded report while the walk descends. Only the
// deepest few paths are kept, so a tree with a thousand offenders costs the walk
// three strings rather than a thousand.
type cutTracker struct {
	configuredRoot string
	resolvedRoot   string
	depthLimit     int
	entryLimit     int
	cutDirs        int
	depthCuts      int
	entryCuts      int
	rootCut        bool
	deepest        int
	worst          []cutSample
}

type cutSample struct {
	relative string
	depth    int
}

func (t *cutTracker) record(rootDir, currentDir string, depth int, reason string) {
	relative, err := filepath.Rel(rootDir, currentDir)
	if err != nil {
		// The walk is below the root by construction; a rel that cannot be
		// computed means an unusual platform path, and losing the sample is
		// better than losing the count.
		relative = ""
	}
	t.cutDirs++
	switch reason {
	case ReasonMaxDepth:
		t.depthCuts++
	case ReasonMaxEntries:
		t.entryCuts++
	}
	if depth == 0 {
		t.rootCut = true
	}
	if depth > t.deepest {
		t.deepest = depth
	}
	if relative == "" {
		return
	}
	sample := cutSample{relative: NormalizeRelativePath(relative), depth: depth}
	if len(t.worst) < maxGapSamples {
		t.worst = append(t.worst, sample)
		return
	}
	shallowest := 0
	for index, held := range t.worst {
		if held.depth < t.worst[shallowest].depth {
			shallowest = index
		}
	}
	if sample.depth > t.worst[shallowest].depth {
		t.worst[shallowest] = sample
	}
}

// report returns nil for a walk that cut nothing, which is what keeps every
// caller that never looks at the field behaving as it did before.
func (t *cutTracker) report() *Gap {
	if t == nil || t.cutDirs == 0 {
		return nil
	}
	sort.SliceStable(t.worst, func(i, j int) bool { return t.worst[i].depth > t.worst[j].depth })
	samples := make([]string, 0, len(t.worst))
	for _, held := range t.worst {
		samples = append(samples, held.relative)
	}
	return &Gap{
		ConfiguredRoot: t.configuredRoot,
		ResolvedRoot:   t.resolvedRoot,
		ResolvedRootDepth: strings.Count(strings.TrimSuffix(t.resolvedRoot, string(filepath.Separator)),
			string(filepath.Separator)),
		DepthLimit:      t.depthLimit,
		EntryLimit:      t.entryLimit,
		CutDirs:         t.cutDirs,
		DepthCuts:       t.depthCuts,
		EntryCuts:       t.entryCuts,
		RootCut:         t.rootCut,
		DeepestCutDepth: t.deepest,
		Samples:         samples,
	}
}

// Resolve enumerates the .jsonl files under rootDir. A missing root yields
// (Files{}, false, nil): the tool is simply not installed. A tree that trips the
// depth or listing ceiling yields the files it could reach plus a Gap report;
// a root that cannot be inspected at all still fails.
func Resolve(rootDir string, options Options) (Files, bool, error) {
	resolvedRoot, ok, err := resolveRoot(rootDir, options)
	if err != nil || !ok {
		return Files{}, false, err
	}
	maxDepth := options.MaxDepth
	if maxDepth == 0 {
		maxDepth = MaxWalkDepth
	}
	maxEntries := options.MaxEntries
	if maxEntries == 0 {
		maxEntries = MaxWalkEntries
	}
	cuts := &cutTracker{
		configuredRoot: rootDir,
		resolvedRoot:   resolvedRoot,
		depthLimit:     maxDepth,
		entryLimit:     maxEntries,
	}
	paths := []string{}
	if err := walkDirectory(resolvedRoot, resolvedRoot, options, maxDepth, maxEntries, 0, &paths, cuts); err != nil {
		return Files{}, false, err
	}
	return Files{RootDir: resolvedRoot, Paths: paths, Gap: cuts.report()}, true, nil
}

// ResolveRoot exposes the root half of Resolve without walking the tree. The
// Codex legacy-cursor migration needs the resolved root alone: it addresses one
// known relative path under it rather than enumerating.
func ResolveRoot(rootDir string, options Options) (string, bool, error) {
	return resolveRoot(rootDir, options)
}

func resolveRoot(rootPath string, options Options) (string, bool, error) {
	details, err := os.Lstat(rootPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("Unable to inspect session directory %s: %s", rootPath, errorText(err))
	}
	isRootSymlink := details.Mode()&os.ModeSymlink != 0
	// A Windows junction or volume mount point carries no ModeSymlink bit through
	// Lstat (Go reports reparse points that are not symlinks as ModeIrregular), and
	// it is not a directory either, so the plain file check below would refuse it
	// as "not a directory" before the link policies ever ran. The TS collector sees
	// the same root through libuv, which reports a junction as a link, and accepts
	// it — so an irregular entry whose target resolves to a directory is treated as
	// a link root: the RejectRootSymlink / AllowedRootSymlinks policy applies to it
	// exactly as it does to a symlink.
	if !isRootSymlink && !details.IsDir() && details.Mode()&os.ModeIrregular != 0 {
		if target, statErr := os.Stat(rootPath); statErr == nil && target.IsDir() {
			isRootSymlink = true
		} else if errors.Is(statErr, fs.ErrNotExist) {
			// The reparse link outlived its target. Treat it as a link root so the
			// refusal names the missing link target (and the RejectRootSymlink
			// policy runs first) instead of misreporting "not a directory" — the
			// TS side sees the same state as a dangling link.
			isRootSymlink = true
		}
	}
	if isRootSymlink && options.RejectRootSymlink && len(options.AllowedRootSymlinks) == 0 {
		return "", false, fmt.Errorf(
			"Unable to inspect session directory %s: symbolic links are not supported. %s",
			rootPath, SymlinkRootsHint)
	}
	if !details.IsDir() && !isRootSymlink {
		return "", false, fmt.Errorf("Unable to inspect session directory %s: path is not a directory", rootPath)
	}

	resolved, err := resolveRootLinks(rootPath)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && !isRootSymlink {
			return "", false, nil
		}
		if errors.Is(err, fs.ErrNotExist) && isRootSymlink {
			return "", false, fmt.Errorf(
				"Unable to resolve session directory %s: configured symbolic link target does not exist", rootPath)
		}
		return "", false, fmt.Errorf("Unable to resolve session directory %s: %s", rootPath, errorText(err))
	}
	resolvedDetails, err := os.Stat(resolved)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) && !isRootSymlink {
			return "", false, nil
		}
		return "", false, fmt.Errorf("Unable to inspect resolved session directory %s: %s", resolved, errorText(err))
	}
	if !resolvedDetails.IsDir() {
		return "", false, fmt.Errorf("Unable to inspect session directory %s: resolved path is not a directory", rootPath)
	}

	if isRootSymlink && options.RejectRootSymlink {
		allowedTargets := make([]string, 0, len(options.AllowedRootSymlinks))
		for _, allowedRoot := range options.AllowedRootSymlinks {
			// resolveRootLinks, not filepath.EvalSymlinks: an allowlisted target can be a
			// junction too, and EvalSymlinks leaves those in place — the comparison
			// below would then compare the root's real target against the junction
			// itself and refuse a root the policy allows.
			resolvedAllowed, err := resolveRootLinks(allowedRoot)
			if err != nil {
				if errors.Is(err, fs.ErrNotExist) {
					return "", false, fmt.Errorf("Configured Codex symlink root does not exist: %s", allowedRoot)
				}
				return "", false, fmt.Errorf("Unable to resolve configured Codex symlink root %s: %s", allowedRoot, errorText(err))
			}
			allowedTargets = append(allowedTargets, resolvedAllowed)
		}
		allowed := false
		for _, target := range allowedTargets {
			if isPathInside(target, resolved) {
				allowed = true
				break
			}
		}
		if !allowed {
			return "", false, fmt.Errorf(
				"Unable to inspect session directory %s: symlink target is outside configured Codex symlink roots. %s",
				rootPath, SymlinkRootsHint)
		}
		return resolved, true, nil
	}

	if options.RootBoundary != "" {
		boundary, err := resolveRootLinks(options.RootBoundary)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return "", false, fmt.Errorf(
					"Unable to resolve session root boundary %s: configured boundary does not exist", options.RootBoundary)
			}
			return "", false, fmt.Errorf("Unable to resolve session root boundary %s: %s", options.RootBoundary, errorText(err))
		}
		if !isPathInside(boundary, resolved) {
			return "", false, fmt.Errorf(
				"Unable to inspect session directory %s: resolved path escapes its configured boundary", rootPath)
		}
	}
	return resolved, true, nil
}

// isLinkLikeEntry reports whether the entry must be handled like a symbolic
// link. Every Windows reparse point is refused: libuv 1.49.2+ (the version
// shipped by the supported Node 22.23.4/24.22.1) classifies any entry with
// FILE_ATTRIBUTE_REPARSE_POINT as UV__DT_LINK in both fs__scandir and
// fs__opendir (the reparse check short-circuits the directory check), so the
// TS walker sees symlinks, junctions, volume mount points and cloud
// placeholders (OneDrive/Dropbox Files On-Demand) all as links and refuses
// every one of them; this walker keeps the same rule so a shadow comparison
// cannot diverge on such a tree. Go maps the reparse entries this walker
// cares about to a mode this predicate catches: symlinks carry ModeSymlink; junctions and
// cloud file placeholders carry ModeIrregular; a cloud directory placeholder
// carries ModeDir|ModeIrregular (the directory attribute survives because a
// cloud tag is not a name surrogate, and the unknown tag still adds
// ModeIrregular), so the test must not require the directory bit to be
// absent. On Unix the irregular branch is effectively unreachable: Lstat
// sets it only for mode bits the platform does not classify.
func isLinkLikeEntry(mode os.FileMode) bool {
	return mode&os.ModeSymlink != 0 || mode&os.ModeIrregular != 0
}

// resolveRootLinks resolves the root through symlinks and Windows junctions
// alike, component by component. filepath.EvalSymlinks cannot do this job on
// Windows: it only follows ModeSymlink components, and a junction is
// ModeIrregular with IsDir() false, so a junction in the middle of the path
// makes EvalSymlinks fail with ENOTDIR — which Windows maps to
// ERROR_PATH_NOT_FOUND, i.e. fs.ErrNotExist — and a layout as ordinary as a
// `~/.codex` junction would surface as "tool is not installed" instead of a
// resolved root (upstream golang/go#82447). os.Readlink returns the target of
// any reparse point, so every reparse component is expanded in place until no
// component is one; the cap mirrors the kernel's own ELOOP bound.
func resolveRootLinks(rootPath string) (string, error) {
	current, err := filepath.Abs(rootPath)
	if err != nil {
		return "", err
	}
	for hop := 0; hop < 32; hop++ {
		expanded, found, err := expandFirstReparseComponent(current)
		if err != nil {
			return "", err
		}
		if !found {
			// Canonicalize with EvalSymlinks now that no junction component is
			// left: on Windows it is a handle-level realpath that also expands
			// 8.3 short names (C:\Users\RUNNER~1 -> C:\Users\runneradmin),
			// and callers compare resolved roots against configured paths that
			// may be spelled either way. A path whose remaining components are
			// unreadable to EvalSymlinks (a cloud directory placeholder in the
			// middle) keeps the expanded form instead of failing: the caller's
			// Stat decides what it is.
			if canonical, evalErr := filepath.EvalSymlinks(current); evalErr == nil {
				return canonical, nil
			}
			return current, nil
		}
		current = expanded
	}
	return "", errors.New("too many links while resolving the session directory")
}

// expandFirstReparseComponent walks the components of an absolute path from
// the volume root and expands the first one that is a reparse point (a
// symlink, a junction, or a volume mount point) into its Readlink target,
// restarting the scan afterwards because the target may itself pass through
// reparse components. found=false means the path holds no reparse component
// and is returned as the resolved form. A component os.Readlink cannot read
// (a cloud directory placeholder, say) is left in place rather than refused:
// it is not a path alias, and the caller's Stat decides what it is.
func expandFirstReparseComponent(path string) (string, bool, error) {
	volume := filepath.VolumeName(path)
	remainder := strings.TrimPrefix(path, volume)
	if remainder == "" {
		return path, false, nil
	}
	separator := string(filepath.Separator)
	prefix := volume + separator
	parts := strings.Split(strings.TrimPrefix(remainder, separator), separator)
	for index, part := range parts {
		if part == "" || part == "." {
			continue
		}
		prefix = filepath.Join(prefix, part)
		info, err := os.Lstat(prefix)
		if err != nil {
			return "", false, err
		}
		if info.Mode()&os.ModeSymlink == 0 && info.Mode()&os.ModeIrregular == 0 {
			continue
		}
		target, err := os.Readlink(prefix)
		if err != nil {
			// Not a resolvable link (a cloud placeholder, DEDUP tag, ...):
			// leave the component alone and keep scanning below it.
			continue
		}
		if !filepath.IsAbs(target) {
			target = filepath.Join(filepath.Dir(prefix), target)
		}
		// Replace the expanded component inside the full path: everything
		// after it still belongs to the root being resolved.
		expanded := target
		for _, rest := range parts[index+1:] {
			if rest == "" || rest == "." {
				continue
			}
			expanded = filepath.Join(expanded, rest)
		}
		return filepath.Clean(expanded), true, nil
	}
	return path, false, nil
}

func isPathInside(parent, child string) bool {
	relative, err := filepath.Rel(parent, child)
	if err != nil {
		return false
	}
	return !filepath.IsAbs(relative) && relative != ".." && !strings.HasPrefix(relative, ".."+string(filepath.Separator))
}

type directoryEntry struct {
	name  string
	isDir bool
}

func walkDirectory(
	rootDir, currentDir string,
	options Options,
	maxDepth, maxEntries, depth int,
	paths *[]string,
	cuts *cutTracker,
) error {
	if depth > maxDepth {
		// The ceiling is about what this walk is willing to read, not about the
		// tree being untrustworthy: cut this subtree, keep going, and let the
		// caller see the gap.
		cuts.record(rootDir, currentDir, depth, ReasonMaxDepth)
		if options.OnSkipped != nil {
			options.OnSkipped(currentDir, ReasonMaxDepth)
		}
		return nil
	}
	ok, err := assertSessionDirectory(currentDir)
	if err != nil || !ok {
		return err
	}
	entries, ok, truncated, err := readDirectoryEntries(currentDir, maxEntries)
	if err != nil || !ok {
		return err
	}
	if truncated {
		// A listing that ran past the cap says nothing about what else it holds,
		// so the whole directory is cut rather than the part that was not read.
		cuts.record(rootDir, currentDir, depth, ReasonMaxEntries)
		if options.OnSkipped != nil {
			options.OnSkipped(currentDir, ReasonMaxEntries)
		}
		return nil
	}
	sort.SliceStable(entries, func(i, j int) bool {
		return entrySortPath(rootDir, currentDir, entries[i]) < entrySortPath(rootDir, currentDir, entries[j])
	})
	for _, entry := range entries {
		entryPath := filepath.Join(currentDir, entry.name)
		info, err := os.Lstat(entryPath)
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return fmt.Errorf("Unable to inspect session entry %s: %s", entryPath, errorText(err))
		}
		if isLinkLikeEntry(info.Mode()) {
			return fmt.Errorf("Unable to read session entry %s: symbolic links are not supported", entryPath)
		}
		if entry.isDir {
			if err := walkDirectory(rootDir, entryPath, options, maxDepth, maxEntries, depth+1, paths, cuts); err != nil {
				return err
			}
			continue
		}
		if strings.HasSuffix(entry.name, ".jsonl") {
			relative, err := filepath.Rel(rootDir, entryPath)
			if err != nil {
				return err
			}
			*paths = append(*paths, NormalizeRelativePath(relative))
		}
	}
	return nil
}

func assertSessionDirectory(path string) (bool, error) {
	details, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("Unable to inspect session directory %s: %s", path, errorText(err))
	}
	if details.Mode()&os.ModeSymlink != 0 {
		return false, fmt.Errorf("Unable to inspect session directory %s: symbolic links are not supported", path)
	}
	if !details.IsDir() {
		return false, fmt.Errorf("Unable to inspect session directory %s: path is not a directory", path)
	}
	return true, nil
}

// readDirectoryEntries lists a directory in bounded batches. Reading it whole
// first (`os.ReadDir`) would allocate one entry per dirent before the caller's
// entry cap could refuse the directory, which is the situation the cap exists
// for — a session tree that picked up a directory with millions of children.
//
// The cap firing is a budget event, not a broken environment: the listing comes
// back marked truncated and the caller cuts that directory instead of losing the
// run. A directory that cannot be opened at all still fails.
func readDirectoryEntries(
	currentDir string,
	maxEntries int,
) (entries []directoryEntry, exists bool, truncated bool, err error) {
	directory, err := os.Open(currentDir)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, false, false, nil
		}
		return nil, false, false, fmt.Errorf("Unable to read session directory %s: %s", currentDir, errorText(err))
	}
	defer directory.Close()

	result := []directoryEntry{}
	for {
		batch, readErr := directory.ReadDir(256)
		for _, entry := range batch {
			isDir := entry.IsDir()
			if entry.Type()&os.ModeSymlink != 0 {
				// Keep the dirent classification but let the lstat below
				// surface the symlink refusal with the entry's full path.
				isDir = false
			}
			result = append(result, directoryEntry{name: entry.Name(), isDir: isDir})
		}
		if maxEntries > 0 && len(result) > maxEntries {
			return nil, true, true, nil
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			if errors.Is(readErr, fs.ErrNotExist) {
				return nil, false, false, nil
			}
			return nil, false, false, fmt.Errorf("Unable to read session directory %s: %s", currentDir, errorText(readErr))
		}
	}
	if maxEntries > 0 && len(result) > maxEntries {
		return nil, true, true, nil
	}
	return result, true, false, nil
}

func entrySortPath(rootDir, currentDir string, entry directoryEntry) string {
	relative, err := filepath.Rel(rootDir, filepath.Join(currentDir, entry.name))
	if err != nil {
		relative = entry.name
	}
	normalized := NormalizeRelativePath(relative)
	if entry.isDir {
		return normalized + "/"
	}
	return normalized
}

// NormalizeRelativePath converts the platform separator to "/" so cursor keys
// are identical on every platform, the way the TS normalizeSessionRelativePath
// does on Windows.
func NormalizeRelativePath(value string) string {
	if filepath.Separator == '\\' {
		return strings.ReplaceAll(value, "\\", "/")
	}
	return value
}

func errorText(err error) string {
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		return pathErr.Err.Error()
	}
	return err.Error()
}
