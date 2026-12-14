// Package selfupdate implements the spec §8 upgrade path: download a release
// tarball, verify it against the release's checksums.txt, and swap it into
// place with the previous binary kept until the new one has proved it runs.
//
// The order is load-bearing and mirrors the TS archive fallback's
// replace-with-rollback: stage beside the target, verify, then swap. A swap
// that replaced first and verified second would leave a machine whose
// collector cannot run at all — and the scheduled sync would never repair it,
// because the thing that upgrades is the thing that broke.
package selfupdate

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/ccusage"
	"github.com/MisonL/TokenBoard/clients/go/internal/release"
	"github.com/MisonL/TokenBoard/clients/go/internal/renameatomic"
)

// maxBinaryBytes bounds the executable inside the tarball. The tarball itself
// is bounded by release.Download's maxDownloadBytes.
const maxBinaryBytes = 128 * 1024 * 1024

// binaryName is the executable the tarball ships.
func binaryName(goos string) string {
	if goos == "windows" {
		return "tokenboard.exe"
	}
	return "tokenboard"
}

// bundledConfigDir resolves the state/config directory the launcher uses.
func bundledConfigDir(env func(string) string) string {
	if env == nil {
		env = os.Getenv
	}
	if dir := strings.TrimSpace(env("TOKENBOARD_STATE_DIR")); dir != "" {
		return dir
	}
	if dir := strings.TrimSpace(env("TOKENBOARD_CONFIG_DIR")); dir != "" {
		return dir
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".tokenboard"
	}
	return filepath.Join(home, ".tokenboard")
}

// configFileDir mirrors the launcher's configDir(): config.json lives under
// TOKENBOARD_CONFIG_DIR, never the state directory, which holds only runtime
// state. The two differ on a split install (TOKENBOARD_STATE_DIR set alone).
func configFileDir(env func(string) string) string {
	if env != nil {
		if dir := strings.TrimSpace(env("TOKENBOARD_CONFIG_DIR")); dir != "" {
			return dir
		}
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ".tokenboard"
	}
	return filepath.Join(home, ".tokenboard")
}

// collectorCheckoutConfig models only what the pull guard reads. The file also
// holds credentials (the upload token lives there), so it is parsed and
// discarded and never logged. The Node config normalization drops
// profile-scoped root keys when the active server profile is an object, so
// collectorDir/repoRef resolve from that profile; malformed containers (a
// non-object servers/profile) leave the root values in place, exactly as the
// Node side does.
type collectorCheckoutConfig struct {
	CollectorDir string
	RepoRef      string
}

func readCollectorCheckoutConfig(env func(string) string) collectorCheckoutConfig {
	body, err := os.ReadFile(filepath.Join(configFileDir(env), "config.json"))
	if err != nil {
		return collectorCheckoutConfig{}
	}
	// Node strips a UTF-8 BOM before JSON.parse.
	body = bytes.TrimPrefix(body, []byte{0xEF, 0xBB, 0xBF})
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		return collectorCheckoutConfig{}
	}
	config := collectorCheckoutConfig{
		CollectorDir: rawStringField(raw, "collectorDir"),
		RepoRef:      rawStringField(raw, "repoRef"),
	}
	activeServer := rawStringField(raw, "activeServer")
	if activeServer == "" {
		return config
	}
	servers, ok := rawObjectField(raw, "servers")
	if !ok {
		return config
	}
	profileRaw, ok := servers[activeServer]
	if !ok {
		return config
	}
	profile, ok := rawObject(profileRaw)
	if !ok {
		return config
	}
	config.CollectorDir = rawStringField(profile, "collectorDir")
	config.RepoRef = rawStringField(profile, "repoRef")
	return config
}

func rawStringField(raw map[string]json.RawMessage, key string) string {
	value, ok := raw[key]
	if !ok {
		return ""
	}
	var text string
	if err := json.Unmarshal(value, &text); err != nil {
		return ""
	}
	return text
}

func rawObjectField(raw map[string]json.RawMessage, key string) (map[string]json.RawMessage, bool) {
	value, ok := raw[key]
	if !ok {
		return nil, false
	}
	return rawObject(value)
}

func rawObject(value json.RawMessage) (map[string]json.RawMessage, bool) {
	var object map[string]json.RawMessage
	if err := json.Unmarshal(value, &object); err != nil || object == nil {
		return nil, false
	}
	return object, true
}

// resolveCollectorCheckout mirrors the launcher's resolution order: the
// checkout the config recorded (upgrade.mjs uses config.collectorDir before
// the environment), then the TOKENBOARD_COLLECTOR_DIR override, then
// <configDir>/TokenBoard. A pinned ref resolves like upgrade.mjs's
// resolveRepoRef: the TOKENBOARD_REPO_REF environment first, the recorded
// repoRef second; the automatic pull may target a branch-pinned ref only.
func resolveCollectorCheckout(env func(string) string) (string, string) {
	config := readCollectorCheckoutConfig(env)
	checkout := strings.TrimSpace(config.CollectorDir)
	if checkout == "" {
		checkout = strings.TrimSpace(envValue(env, "TOKENBOARD_COLLECTOR_DIR"))
	}
	if checkout == "" {
		checkout = filepath.Join(configFileDir(env), "TokenBoard")
	}
	repoRef := strings.TrimSpace(envValue(env, "TOKENBOARD_REPO_REF"))
	if repoRef == "" {
		repoRef = config.RepoRef
	}
	return checkout, repoRef
}

// bundledBinDir is where the client keeps binaries beside itself: the config
// directory's bin when one is configured, ~/.tokenboard/bin otherwise. It is
// the location earlier releases installed ccusage into.
func bundledBinDir(env func(string) string) string {
	if env == nil {
		env = os.Getenv
	}
	if dir := strings.TrimSpace(env("TOKENBOARD_CONFIG_DIR")); dir != "" {
		return filepath.Join(dir, "bin")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return filepath.Join(".tokenboard", "bin")
	}
	return filepath.Join(home, ".tokenboard", "bin")
}

// ccusageBinaryName is the ccusage entry name an earlier release installed.
func ccusageBinaryName() string {
	if runtime.GOOS == "windows" {
		return "ccusage.exe"
	}
	return "ccusage"
}

// Input configures one update.
type Input struct {
	// Repo is the GitHub repository; empty uses release.DefaultRepo.
	Repo string
	// Tag pins a release; empty takes the latest.
	Tag string
	// Target is the executable to replace. Empty uses the running binary.
	Target string
	// Platform and Arch default to the runtime values; tests pin them.
	Platform string
	Arch     string
	// HTTPClient overrides the client; nil uses the release package's bounded
	// client (a 15s lookup budget and a 120s per-download budget).
	HTTPClient *http.Client
	// Env resolves TOKENBOARD_RELEASE_REPO, and the lookup cache's identity
	// (STATE_DIR/CONFIG_DIR, release base URL); nil means none — no lookup of
	// the process environment.
	Env func(string) string
	// Stderr receives progress and diagnostics. Nil discards them.
	Stderr func(line string)
	// Now stamps the backup name; nil uses time.Now.
	Now func() time.Time
}

// Result reports what one update did.
type Result struct {
	Version string
	// Updated is false when the installed version already matched.
	Updated bool
	// BackupPath names the previous binary, kept as the rollback until the
	// next successful update replaces it.
	BackupPath string
	// ManagedBy names the package manager that owns the target binary
	// (PackageManagerHomebrew or PackageManagerScoop). Non-empty means Run
	// refused to swap it — the update has to go through the manager — and
	// Version reports the installed version with Updated left false.
	ManagedBy string
}

// Run performs one update: resolve, download, verify, swap.
func Run(input Input) (Result, error) {
	stderr := input.Stderr
	if stderr == nil {
		stderr = func(string) {}
	}
	// Resolve and classify the target first: a package-manager install is not
	// self-update's to replace, and that answer stands even when the release
	// configuration (platform, repo) would not — a bad TOKENBOARD_RELEASE_REPO
	// must not mask the managed refusal behind a config error.
	current, err := targetPath(input.Target)
	if err != nil {
		return Result{}, err
	}
	if manager := packageManagerForPath(current); manager != "" {
		return Result{Version: release.Version(CurrentVersion()), ManagedBy: manager}, nil
	}

	goos := input.Platform
	if goos == "" {
		goos = runtime.GOOS
	}
	goarch := input.Arch
	if goarch == "" {
		goarch = runtime.GOARCH
	}
	// Refuse an unbuildable platform before any network call; the archive name
	// is derived from the same pair inside release.Resolve.
	if _, ok := release.Platform(goos, goarch); !ok {
		return Result{}, fmt.Errorf("TokenBoard has no release for %s/%s", goos, goarch)
	}
	repo, err := release.Repo(input.Repo)
	if err != nil {
		return Result{}, err
	}

	// The lookup and the download get their own budgets: a release lookup is a
	// few hundred bytes and should fail fast, while a multi-megabyte tarball
	// needs room for a slow link. A nil client lets each layer apply its own
	// default; a caller-supplied one (tests, an operator's proxy client) is
	// used as-is for both.
	client := input.HTTPClient
	check := newReleaseCheck(input, repo)
	assets, fromCache, err := resolveAssets(input, check, goos, goarch, client)
	// The lookup cache is only recorded for a run that finished — an up-to-date
	// no-op, a downgrade guard or an installed update — and a cached entry is
	// dropped when the release it names could not be installed. A downloaded
	// but broken release (yanked, truncated, failing its probe) therefore costs
	// one failed run, not every run until the TTL lapses.
	finished := false
	defer func() {
		switch {
		case pinned(input.Tag):
			// A pinned run neither reads nor writes the lookup cache.
		case !finished && fromCache:
			check.drop(stderr)
		case finished && !fromCache:
			check.record(assets.Tag, stderr)
		}
	}()
	if err != nil {
		return Result{}, err
	}
	version := release.Version(assets.Tag)
	if version == "" {
		return Result{}, fmt.Errorf("TokenBoard release %s has no usable version", assets.Tag)
	}
	currentVersion := release.Version(CurrentVersion())
	// Already this version is a no-op, pinned or not. The equality check and
	// the downgrade guard are different questions: a pinned tag that *equals*
	// the installed version has nothing to install, while a pinned tag below
	// it is the operator's explicit downgrade and falls through to the
	// comparison branch below. Skipping the equality check for pinned runs
	// meant a TOKENBOARD_RELEASE_TAG left in the scheduler's environment
	// re-downloaded and re-swapped the same 6MB on every scheduled run.
	if currentVersion == version {
		// A scheduled run must stay quiet when there is nothing to do: the
		// log is long-lived and an "already current" line every hour is noise.
		finished = true
		return Result{Version: version}, nil
	}
	// A feed whose "latest" points below the installed version is not an
	// update. Installing it would silently reintroduce whatever the newer
	// version fixed, on every scheduled run, without anyone asking — a tag
	// rolled back or a release yanked is exactly when that happens. A pinned
	// --tag is the operator's explicit choice and still installs.
	if !pinned(input.Tag) && compareReleaseVersions(version, currentVersion) < 0 {
		stderr(fmt.Sprintf(
			"TokenBoard %s is newer than the published release %s; leaving the installed binary in place",
			currentVersion, version))
		finished = true
		return Result{Version: currentVersion}, nil
	}
	// Two releases that share a numeric core but carry different suffixes
	// cannot be ordered. Installing "whichever the feed says" would let a feed
	// pointed at 1.2.3-rc1 replace an installed 1.2.3-rc2 on every run, so an
	// unpinned update leaves the installed binary alone. A pinned --tag is
	// still the operator's explicit choice.
	if !pinned(input.Tag) && ambiguousSameCoreRelease(version, currentVersion) {
		stderr(fmt.Sprintf(
			"TokenBoard %s and the published release %s share a version core and cannot be ordered; leaving the installed binary in place",
			currentVersion, version))
		return Result{Version: currentVersion}, nil
	}

	archiveData, err := release.Download(client, assets.Archive)
	if err != nil {
		return Result{}, err
	}
	checksumData, err := release.Download(client, assets.Checksums)
	if err != nil {
		return Result{}, err
	}
	checksums, err := release.Checksums(checksumData)
	if err != nil {
		return Result{}, err
	}
	if err := release.Verify(archiveData, assets.Archive.Name, checksums); err != nil {
		return Result{}, err
	}
	binary, err := extractBinary(archiveData, binaryName(goos))
	if err != nil {
		return Result{}, err
	}
	dir := filepath.Dir(current)
	staged := filepath.Join(dir, binaryName(goos)+".new")
	// Registered before the write so a partial `WriteFile` (disk full, quota)
	// cannot leave a half-written `.new` behind on the error path. On success
	// the swap renames it away and the remove finds nothing.
	defer func() { _ = os.Remove(staged) }()
	if err := writeExecutable(staged, binary); err != nil {
		return Result{}, err
	}
	if err := verifyStaged(staged, version); err != nil {
		_ = os.Remove(staged)
		return Result{}, fmt.Errorf("the downloaded TokenBoard binary does not run: %w", err)
	}

	backup := backupPath(current, input.Now)
	if err := swap(staged, current, backup); err != nil {
		return Result{}, err
	}
	// One backup is the rollback; the ones before it are only disk. Each is a
	// full copy of the binary, so a machine that updates on every scheduled
	// sync would otherwise accumulate one per release, forever.
	pruneBackups(current, backup)
	// Releases from the ccusage era also carried a ccusage binary beside the
	// client. The native sources do not use it. Whatever an earlier release
	// installed is left on disk - a downgrade or rollback may still want it -
	// but nothing here installs or refreshes one.
	if stalePath := filepath.Join(bundledBinDir(input.Env), ccusageBinaryName()); fileExists(stalePath) {
		stderr(fmt.Sprintf(
			"TokenBoard updated to %s; the client no longer bundles or uses ccusage, so the existing %s is left in place",
			version, stalePath))
	}
	stderr(fmt.Sprintf("TokenBoard updated to %s (previous binary kept at %s)", version, backup))
	finished = true
	// The skill's Node orchestration layer ships in the same release. Refresh
	// it after the binary swap so a new collector never runs with scripts
	// built for the previous release. A missing asset is normal on releases
	// predating the skill channel and only draws a warning: the binary update
	// already succeeded and collection must not be interrupted by it.
	syncSkillAfterBinaryUpdate(input, version, assets.Tag, stderr)
	return Result{Version: version, Updated: true, BackupPath: backup}, nil
}

// syncSkillAfterBinaryUpdate installs the skill tree from the release the
// binary just reached. It reuses the updated binary's feed (repo / base URL /
// pinned tag) and refuses to touch a package-manager install. The skill dir
// follows the launcher's resolution: TOKENBOARD_SKILL_DIR wins, otherwise
// <configDir>/TokenBoard/skills/tokenboard. A binary-only install has no
// checkout, so this is the only path that keeps its scripts current.
func syncSkillAfterBinaryUpdate(input Input, version, tag string, stderr func(string)) {
	skillDir := strings.TrimSpace(envValue(input.Env, "TOKENBOARD_SKILL_DIR"))
	if skillDir == "" {
		skillDir = filepath.Join(bundledConfigDir(input.Env), "TokenBoard", "skills", "tokenboard")
	}
	if !fileExists(filepath.Join(skillDir, "SKILL.md")) {
		return
	}
	// A skill tree inside a git checkout is the checkout's own property:
	// replacing it wholesale would dirty the worktree the operator keeps as
	// the rollback and could destroy uncommitted edits. The checkout is its
	// update channel instead — every official install clones the repository
	// and runs setup from it, and after the GA migration nothing else keeps
	// that checkout moving. Fast-forward it so the scripts follow the
	// repository; only the TokenBoard checkout itself is touched, never some
	// other repository the skill directory merely sits inside.
	if insideGitWorktree(skillDir) {
		if err := pullTokenBoardCheckout(input, skillDir); err != nil {
			stderr(fmt.Sprintf(
				"TokenBoard skill update skipped: the installed skill is inside a git checkout that could not be fast-forwarded (%v); run 'tokenboard self-update skill --force' to replace the tree anyway", err))
		}
		return
	}
	// Pin the skill install to the release the binary just reached instead of
	// resolving "latest" a second time: a release published between the two
	// resolutions would install scripts built for a newer tag than the binary,
	// and a transient lookup failure would skip a refresh whose tag is known.
	skillInput := input
	skillInput.Tag = tag
	result, err := SelfUpdateSkill(skillInput, skillDir)
	if err != nil {
		stderr(fmt.Sprintf("TokenBoard skill update skipped: %v", err))
		return
	}
	if result.Updated {
		stderr(fmt.Sprintf("TokenBoard skill updated to %s", version))
	}
}

// pullTokenBoardCheckout fast-forwards the checkout the skill tree lives in.
// It acts only on the configured checkout (TOKENBOARD_COLLECTOR_DIR, the
// launcher's recorded collectorDir, or <configDir>/TokenBoard): a skill
// directory that sits inside some other repository (a dotfiles $HOME, say)
// must never cause this process to pull that repository. Fast-forward only —
// a dirty, diverged or detached checkout fails cleanly and the caller warns;
// nothing is forced.
func pullTokenBoardCheckout(input Input, skillDir string) error {
	checkout, repoRef := resolveCollectorCheckout(input.Env)
	top, err := gitOutput(skillDir, "rev-parse", "--show-toplevel")
	if err != nil {
		return err
	}
	// git answers the canonical path (on macOS /var is a symlink to
	// /private/var), and the config directory itself may be a symlink too, so
	// the comparison resolves both sides before deciding they differ.
	top = strings.TrimSpace(top)
	if resolved, resolveErr := filepath.EvalSymlinks(top); resolveErr == nil {
		top = resolved
	}
	expected := checkout
	if resolved, resolveErr := filepath.EvalSymlinks(checkout); resolveErr == nil {
		expected = resolved
	}
	if !sameFileOrPath(top, expected) {
		return fmt.Errorf("the skill directory is inside the repository at %s, not the TokenBoard checkout %s", top, checkout)
	}
	// Mirror the guards of the checkout upgrade that upgrade.mjs ran until
	// v0.7.0 (the implementation was deleted; the file itself is now
	// --to-binary only): a dirty worktree is
	// the operator's — on the documented installs this checkout is also the
	// development repository — and pulling a non-default branch would pair
	// unreleased skill code with a release binary. Fast-forwarding a clean
	// default-branch checkout stays allowed.
	status, err := gitOutput(checkout, "status", "--porcelain", "--untracked-files=all")
	if err != nil {
		return err
	}
	if strings.TrimSpace(status) != "" {
		return fmt.Errorf("refusing to pull %s: the checkout has uncommitted changes", checkout)
	}
	branch, err := gitOutput(checkout, "symbolic-ref", "--short", "--quiet", "HEAD")
	if err != nil {
		return fmt.Errorf("refusing to pull %s: HEAD is detached", checkout)
	}
	targetBranch, err := automaticUpgradeBranch(checkout, repoRef)
	if err != nil {
		return err
	}
	if current := strings.TrimSpace(branch); current != targetBranch {
		if strings.TrimSpace(repoRef) != "" {
			return fmt.Errorf("refusing to pull %s on branch %s: not the configured branch %s", checkout, current, targetBranch)
		}
		return fmt.Errorf("refusing to pull %s on branch %s: not the origin default branch", checkout, current)
	}
	// Pull the verified branch by name: a stray branch.<name>.merge entry in the
	// checkout's config would otherwise redirect a bare `git pull` to some other
	// ref while the guards above still passed.
	_, err = gitOutput(checkout, "pull", "--ff-only", "--no-rebase", "--quiet", "origin", targetBranch)
	return err
}

// automaticUpgradeBranch is the branch the automatic pull may fast-forward to,
// mirroring the branch resolution the retired Node checkout upgrade used (its
// resolveAutomaticUpgradeBranch, deleted in v0.7.0): the recorded repoRef
// when it names a branch, the origin default branch otherwise. A repoRef that
// is not a branch (a tag or raw commit) disables the automatic path entirely.
func automaticUpgradeBranch(checkout, repoRef string) (string, error) {
	if ref := strings.TrimSpace(repoRef); ref != "" {
		if strings.HasPrefix(ref, "refs/heads/") {
			return strings.TrimPrefix(ref, "refs/heads/"), nil
		}
		if strings.HasPrefix(ref, "refs/") {
			return "", fmt.Errorf("refusing to pull %s: the configured ref %s is not a branch", checkout, ref)
		}
		return ref, nil
	}
	// symbolic-ref reads the stored target even while the remote-tracking ref it
	// names is gone (a dangling origin/HEAD makes rev-parse fail instead); the
	// Node side reads the same way, and the subsequent fetch/pull repairs the
	// missing ref.
	// The full ref, not --short: --short abbreviates a local refs/heads/origin/x
	// to "origin/x", which would pass a prefix check meant for remote-tracking
	// refs and let the pull fast-forward a local branch the launcher never
	// resolves. Refs outside refs/remotes/origin/ are refused below.
	defaultRef, err := gitOutput(checkout, "symbolic-ref", "--quiet", "refs/remotes/origin/HEAD")
	if err != nil {
		return "", fmt.Errorf("refusing to pull %s: cannot resolve the origin default branch", checkout)
	}
	// symbolic-ref succeeds even when origin/HEAD points somewhere unusual
	// (refs/heads/..., a bare name). The Node side only accepts an origin
	// branch and treats anything else as unresolvable, so the pull refuses
	// rather than fast-forwarding a branch the launcher would have skipped.
	ref := strings.TrimSpace(defaultRef)
	if !strings.HasPrefix(ref, "refs/remotes/origin/") || len(ref) == len("refs/remotes/origin/") {
		return "", fmt.Errorf("refusing to pull %s: origin/HEAD does not name an origin branch", checkout)
	}
	return strings.TrimPrefix(ref, "refs/remotes/origin/"), nil
}

// gitCommandTimeout bounds each git invocation, matching the per-step git
// budget the retired Node upgrade path used. A black-holed network or a
// credential helper waiting on a prompt must fail the pull, not stall the
// scheduled sync that holds sync.lock.
var gitCommandTimeout = 10 * time.Minute

// gitOutput runs one git command and folds a failure into a single line: the
// message ends up in a scheduled log through sinks that redact URLs, so the
// full stderr would only add noise.
func gitOutput(dir string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), gitCommandTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	// git runs the checkout's hooks and credential helpers, so it counts as a
	// third party: the upload token and feed variables this process inherited
	// must not reach it (the same scrub the other child spawns apply). A
	// terminal prompt would hang a scheduled run with no terminal to answer.
	cmd.Env = append(ccusage.ScrubCredentialEnv(os.Environ()), "GIT_TERMINAL_PROMPT=0")
	cmd.WaitDelay = gitCommandTimeout
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return "", fmt.Errorf("git %s timed out after %s", strings.Join(args, " "), gitCommandTimeout)
		}
		message := gitFailureLine(stderr.String())
		if message == "" {
			message = err.Error()
		}
		return "", errors.New(message)
	}
	return stdout.String(), nil
}

// gitFailureLine picks the line a scheduled log should carry. git often leads
// with warnings (redirect notices, advice) before the fatal/error line that
// says why the command actually failed, so the first line alone can hide the
// cause from whoever reads the sync log.
func gitFailureLine(stderr string) string {
	fallback := ""
	for _, line := range strings.Split(strings.TrimSpace(stderr), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if fallback == "" {
			fallback = line
		}
		if strings.HasPrefix(line, "fatal:") || strings.HasPrefix(line, "error:") {
			return line
		}
	}
	return fallback
}

// InsideGitWorktree reports whether dir sits inside a git checkout. The
// automatic sync refuses to replace such a skill tree; the explicit
// subcommand requires --force to do the same, because the swap would dirty a
// worktree the operator may depend on.
func InsideGitWorktree(dir string) bool { return insideGitWorktree(dir) }

// insideGitWorktree reports whether any ancestor of dir (including dir
// itself) holds a .git entry. Walking ancestors means a skill nested several
// levels below the checkout root is caught too; the walk stops at the
// filesystem root.
func insideGitWorktree(dir string) bool {
	cleaned, err := filepath.Abs(dir)
	if err != nil {
		return false
	}
	// The walk must see the directory the process will actually write to: a
	// skill path that is (or sits under) a symlink into a checkout would
	// otherwise walk the link's own ancestors, miss the checkout's .git, and
	// replace the tree the guard exists to protect. A failed resolution keeps
	// the literal path, the same way targetPath treats it.
	if resolved, resolveErr := filepath.EvalSymlinks(cleaned); resolveErr == nil {
		cleaned = resolved
	}
	for {
		if _, err := os.Lstat(filepath.Join(cleaned, ".git")); err == nil {
			return true
		}
		parent := filepath.Dir(cleaned)
		if parent == cleaned {
			return false
		}
		cleaned = parent
	}
}

// pruneBackups removes the stale backups beside current, keeping the one this
// update just made. Cleanup never fails the update: the new binary is already
// in place and verified, and a leftover file is not worth reporting an upgrade
// as failed for.
//
// The directory is listed and compared by name rather than globbed. A glob
// pattern has to encode the directory too, and no spelling works on every
// platform: filepath.Glob reads `[`, `*` and `?` as syntax, while on Windows it
// disables escaping altogether and treats `\` as a path separator, so escaping
// a metacharacter there rewrites the path instead of neutralising it. Listing
// sidesteps both: a directory named `[cfg]` is just a directory.
func pruneBackups(current, keep string) {
	dir := filepath.Dir(current)
	prefix := filepath.Base(current) + ".backup-"
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !strings.HasPrefix(name, prefix) {
			continue
		}
		if entry.IsDir() {
			continue
		}
		path := filepath.Join(dir, name)
		if samePath(path, keep) {
			continue
		}
		_ = os.Remove(path)
	}
}

// samePath reports whether two paths name the same file. Windows paths compare
// case-insensitively, as the filesystem does.
func samePath(left, right string) bool {
	left = filepath.Clean(left)
	right = filepath.Clean(right)
	if runtime.GOOS == "windows" {
		return strings.EqualFold(left, right)
	}
	return left == right
}

// sameFileOrPath compares two paths by filesystem identity where both exist:
// os.SameFile sees through macOS's case-insensitive volumes, where
// EvalSymlinks keeps the spelling the caller used but git reports the on-disk
// spelling, so a config directory typed with different casing would otherwise
// be misreported as a foreign repository. Falls back to the platform path
// comparison when either side cannot be stat'ed.
func sameFileOrPath(left, right string) bool {
	leftInfo, leftErr := os.Stat(left)
	rightInfo, rightErr := os.Stat(right)
	if leftErr == nil && rightErr == nil {
		return os.SameFile(leftInfo, rightInfo)
	}
	return samePath(left, right)
}

// fileExists reports whether path is an existing regular file.
func fileExists(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}

func pinned(tag string) bool { return strings.TrimSpace(tag) != "" }

// compareReleaseVersions orders two release versions by their leading dotted
// numeric components, then by suffix presence. It returns 0 when either side is
// not a plain version (an unstamped "dev" build, a snapshot stamp): an
// unparseable version cannot establish that the feed went backwards, and
// refusing the update on a guess would freeze a machine on a broken build.
//
// When the numeric cores are equal, a version carrying a pre-release/build
// suffix ("1.2.3-rc1", "1.2.3+build") is ordered below the plain "1.2.3":
// without this, a feed whose "latest" was pointed at the same core's
// pre-release would satisfy the downgrade guard (0) and be installed over the
// stable release. Two differently-suffixed builds of the same core (rc1 vs
// rc2) still compare equal (0) — ordering them would need a SemVer-aware
// comparator, and a conservative 0 keeps the guard from guessing.
func compareReleaseVersions(left, right string) int {
	leftParts, ok := numericVersionParts(left)
	if !ok {
		return 0
	}
	rightParts, ok := numericVersionParts(right)
	if !ok {
		return 0
	}
	for index := 0; index < len(leftParts) || index < len(rightParts); index++ {
		var leftPart, rightPart int
		if index < len(leftParts) {
			leftPart = leftParts[index]
		}
		if index < len(rightParts) {
			rightPart = rightParts[index]
		}
		switch {
		case leftPart < rightPart:
			return -1
		case leftPart > rightPart:
			return 1
		}
	}
	leftSuffix := versionSuffix(left)
	rightSuffix := versionSuffix(right)
	switch {
	case leftSuffix == "" && rightSuffix == "":
		return 0
	case leftSuffix == "":
		return 1
	case rightSuffix == "":
		return -1
	default:
		return 0
	}
}

// versionSuffix returns what follows the dotted numeric prefix ("1.2.3-rc1"
// → "-rc1"), empty when the version is plain.
func versionSuffix(version string) string {
	for index, char := range strings.TrimSpace(version) {
		if (char >= '0' && char <= '9') || char == '.' {
			continue
		}
		return strings.TrimSpace(version)[index:]
	}
	return ""
}

// ambiguousSameCoreRelease reports whether two different versions parse to the
// same numeric core with no order between them — differently-suffixed
// pre-releases of one release. An unparseable version ("dev") is not
// ambiguous: it must still be able to follow the feed.
func ambiguousSameCoreRelease(left, right string) bool {
	if left == right {
		return false
	}
	if _, ok := numericVersionParts(left); !ok {
		return false
	}
	if _, ok := numericVersionParts(right); !ok {
		return false
	}
	return compareReleaseVersions(left, right) == 0
}

// numericVersionParts reads the dotted numeric prefix of a version, stopping at
// the first character that is neither a digit nor a dot ("1.2.3-rc1" and
// "1.2.3-rc.1" both → [1 2 3]). The suffix has to be cut before splitting on
// dots: a suffix that itself contains dots ("-rc.1") would otherwise turn the
// last numeric component into "3-rc", fail Atoi, and silently drop it — making
// "1.2.3-rc.1" sort below "1.2.2". A version whose prefix is not a number is
// not a release version.
func numericVersionParts(version string) ([]int, bool) {
	trimmed := strings.TrimSpace(version)
	core := trimmed
	for index, char := range trimmed {
		if (char >= '0' && char <= '9') || char == '.' {
			continue
		}
		core = trimmed[:index]
		break
	}
	fields := strings.Split(core, ".")
	parts := make([]int, 0, len(fields))
	for _, field := range fields {
		number, err := strconv.Atoi(field)
		if err != nil || number < 0 {
			break
		}
		parts = append(parts, number)
	}
	if len(parts) == 0 {
		return nil, false
	}
	return parts, true
}

// envValue reads a key through the input's environment, empty when unset.
func envValue(env func(string) string, key string) string {
	if env == nil {
		return ""
	}
	return env(key)
}

// currentVersionValue is the running binary's build-stamped version. The CLI
// records it with SetCurrentVersion; "dev" means unstamped, which never
// compares equal to a release and so always updates.
var currentVersionValue = "dev"

// SetCurrentVersion records the running binary's version.
func SetCurrentVersion(version string) {
	version = strings.TrimSpace(version)
	if version == "" {
		version = "dev"
	}
	currentVersionValue = version
}

// CurrentVersion returns the version SetCurrentVersion recorded, defaulting
// to "dev" for a binary built without a stamp.
func CurrentVersion() string { return currentVersionValue }

func targetPath(explicit string) (string, error) {
	if strings.TrimSpace(explicit) != "" {
		path := filepath.Clean(explicit)
		// Resolution is best-effort, exactly as for the running binary below:
		// a target handed in as a shim (Homebrew's opt links) must be
		// classified — and replaced — by the file behind the link, not the
		// link itself. When resolution fails (Go reports Windows junctions
		// as errors), the original path stands and the detection patterns
		// still accept both the version directory and "current".
		if resolved, err := filepath.EvalSymlinks(path); err == nil && resolved != "" {
			path = resolved
		}
		return path, nil
	}
	path, err := os.Executable()
	if err != nil {
		return "", fmt.Errorf("cannot resolve the running TokenBoard binary: %w", err)
	}
	// os.Executable resolves symlinks on most platforms; a binary reached
	// through one must still update the file behind it.
	if resolved, err := filepath.EvalSymlinks(path); err == nil && resolved != "" {
		path = resolved
	}
	return path, nil
}

// backupPath names the previous binary, which is the rollback until the next
// successful update replaces it.
//
// The stamp is second-precision, and the name is the target of a rename that
// replaces what it lands on: two swaps inside one second would otherwise
// destroy the only rollback copy. The CLI serializes self-update runs with
// self-update.lock, so the supported path has one swap at a time; the
// per-process sequence number still keeps two same-second swaps in one
// process — or two processes that resolved different lock directories — apart.
// It is zero-padded and follows the stamp, so the newest backup still sorts
// last — `recoverOrphanedBinary` in the skill picks the newest by sorting
// names.
func backupPath(current string, now func() time.Time) string {
	return backupPathWith(current, now, nextBackupSequence)
}

// backupPathWith exposes the sequence source so the exists-check can be tested
// with a fixed sequence: with the process-wide counter every call already
// gets a fresh name, which would make the check untestable.
func backupPathWith(current string, now func() time.Time, next func() uint64) string {
	stamp := time.Now().UTC()
	if now != nil {
		stamp = now().UTC()
	}
	formatted := stamp.Format("20060102T150405Z")
	// The sequence only orders names made by this process; it says nothing
	// about a backup the skill's bootstrap install wrote in the same second.
	// The rename that follows replaces its target, so a name that already
	// exists must be skipped rather than overwritten.
	for {
		candidate := fmt.Sprintf("%s.backup-%s-%06d", current, formatted, next())
		if _, err := os.Lstat(candidate); err != nil {
			return candidate
		}
	}
}

// backupSequence orders backups made by this process. Its first value is 1 so
// a name from this change always sorts after a plain `<stamp>` name written by
// an earlier release with the same second, and it never resets: a long-running
// process that updates twice in the same second must still get two names.
var backupSequence atomic.Uint64

func nextBackupSequence() uint64 { return backupSequence.Add(1) }

// swap replaces current with staged, keeping the old file as backup.
//
// The two renames are not atomic as a pair: between them the target path does
// not exist. The original is never lost — it is at `backup` — but a process
// killed in that window leaves the machine with no client at `current`, and
// the next scheduled sync reports "client is not installed". The skill's
// binary path therefore restores from the backup before spawning (see
// `recoverOrphanedBinary` in client-binary.mjs); a manual run can always
// rename the backup back by hand.
//
// The renames go through swapRename (renameatomic in production): on Windows a
// scanner or backup tool can hold the freshly written staged file long enough
// for MoveFileEx to answer EBUSY, and a short retry clears it where a plain
// os.Rename would fail an update that was about to succeed.
func swap(staged, current, backup string) error {
	return swapWith(staged, current, backup, renameatomic.Rename)
}

// swapWith is swap with its rename seam exposed, so the rollback branches —
// the ones that decide whether a failed install leaves a working client — can
// be exercised without provoking a real filesystem failure.
func swapWith(staged, current, backup string, rename func(from, to string) error) error {
	if err := rename(current, backup); err != nil {
		return fmt.Errorf("cannot back up the current TokenBoard binary: %w", err)
	}
	if err := rename(staged, current); err != nil {
		// Put the original back before reporting: a failed swap must not
		// leave the machine without a collector.
		if restoreErr := rename(backup, current); restoreErr != nil {
			return fmt.Errorf("cannot install the new TokenBoard binary: %v; "+
				"and the original could not be restored from %s: %w", err, backup, restoreErr)
		}
		return fmt.Errorf("cannot install the new TokenBoard binary: %w", err)
	}
	// Make the two renames durable. Failure here means only that a power loss
	// could undo the swap (the files are already in place), so it is not
	// reported as an install failure; the Go client prints nothing extra.
	_ = syncDir(filepath.Dir(current))
	return nil
}

func writeExecutable(path string, data []byte) error {
	if err := os.RemoveAll(path); err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o755)
	if err != nil {
		return err
	}
	if _, err := file.Write(data); err != nil {
		file.Close()
		return err
	}
	// The umask may have stripped the execute bit; without it the new binary
	// cannot run at all, and the verification below would fail for a reason
	// that has nothing to do with the download. The chmod happens before the
	// sync so the durable copy carries the final mode, not the umask's.
	if err := os.Chmod(path, 0o755); err != nil {
		file.Close()
		return err
	}
	// The staged copy is renamed over the running binary, and on a power loss
	// the rename can be durable while the file contents are not. Syncing the
	// file first means the swap can never publish a truncated executable.
	if err := file.Sync(); err != nil {
		file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	return nil
}

// verifyStaged is the executable verification Run performs. It is a variable
// so a test on a host that cannot run the fixture (Windows rejects a shell
// script as "%1 is not a valid Win32 application") can substitute a check with
// the same contract; production code never assigns it.
var verifyStaged = verifyExecutable

// versionProbeTimeout bounds the staged binary's version check.
const versionProbeTimeout = 10 * time.Second

// maxVersionProbeOutput mirrors the TS probe's 64 MiB child output cap. The
// staged binary is untrusted until this probe passes; cmd.Output() would
// buffer whatever it prints without bound and let a misbehaving artifact
// exhaust the updater's memory before verification fails.
const maxVersionProbeOutput = 64 * 1024 * 1024

var errVersionProbeOutputTooLarge = errors.New("the binary printed more than 64 MiB during the version probe")

// boundedOutput collects a child's stdout up to a cap and refuses the rest.
type boundedOutput struct {
	buf        bytes.Buffer
	max        int
	overflowed bool
}

func (b *boundedOutput) Write(p []byte) (int, error) {
	if b.buf.Len()+len(p) > b.max {
		b.overflowed = true
		return 0, errVersionProbeOutputTooLarge
	}
	return b.buf.Write(p)
}

// verifyExecutable runs the staged binary's version check. A binary that
// cannot answer is not installed: swapping it in would break the next
// scheduled sync with no way to notice.
//
// The printed line must name the expected version as a whole token. A
// substring test would accept "1.2.30" for "1.2.3", and the staged binary is
// the only thing standing between a truncated download and a broken install.
func verifyExecutable(path, want string) error {
	// A freshly staged binary can block on first run — Gatekeeper quarantine,
	// antivirus scanning, a broken loader — and an unbounded wait here hangs
	// self-update entirely (the `--scheduled` exit-zero fallback never runs
	// because the error branch is never reached). The probe gets a bound, the
	// same way ccusage's version probe does.
	ctx, cancel := context.WithTimeout(context.Background(), versionProbeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, path, "version")
	cmd.WaitDelay = versionProbeTimeout
	// The staged binary is a freshly downloaded release artifact and is trusted only after this
	// probe; the TS side scrubs the same probe (`runsVersion` → `scrubbedChildEnv`). If it were
	// handed the inherited environment, a tampered feed could read the upload token (or the
	// release feed's own `user:token@host`) by answering `version` and never touching a run path.
	cmd.Env = ccusage.ScrubCredentialEnv(os.Environ())
	var stdout boundedOutput
	stdout.max = maxVersionProbeOutput
	cmd.Stdout = &stdout
	cmd.Stderr = io.Discard
	if err := cmd.Run(); err != nil {
		if stdout.overflowed || errors.Is(err, errVersionProbeOutputTooLarge) {
			return errVersionProbeOutputTooLarge
		}
		return err
	}
	printed := strings.TrimSpace(stdout.buf.String())
	if printed == "" {
		return errors.New("the binary printed no version")
	}
	if !namesVersion(printed, want) {
		return fmt.Errorf("version check printed %q, want %q", printed, want)
	}
	return nil
}

// namesVersion reports whether the output names version as a standalone
// token, delimited by anything that is not part of a version number.
func namesVersion(output, version string) bool {
	start := 0
	for {
		index := strings.Index(output[start:], version)
		if index < 0 {
			return false
		}
		index += start
		end := index + len(version)
		before := byte(' ')
		if index > 0 {
			before = output[index-1]
		}
		after := byte(' ')
		if end < len(output) {
			after = output[end]
		}
		if !isVersionContinuation(before) && !isVersionContinuation(after) {
			return true
		}
		start = index + 1
	}
}

// isVersionContinuation reports whether a byte continues a version number, so
// "1.2.3" is not found inside "1.2.30", "v1.2.3.1", "1.2.3-rc1" or
// "1.2.3+build". A pre-release or build-metadata suffix is part of the
// version's identity: a release tagged v1.2.3 whose asset self-reports
// 1.2.3-rc1 is mis-stamped and must be refused before it is swapped in.
func isVersionContinuation(char byte) bool {
	return (char >= '0' && char <= '9') || char == '.' || char == '-' || char == '+'
}

// extractBinary pulls the executable out of the release tarball. A tarball
// that ships anything else is refused rather than installed blindly.
func extractBinary(tarball []byte, name string) ([]byte, error) {
	reader, err := gzip.NewReader(bytes.NewReader(tarball))
	if err != nil {
		return nil, fmt.Errorf("invalid TokenBoard release tarball: %w", err)
	}
	defer reader.Close()
	data, found, err := readTarballEntry(tar.NewReader(reader), name)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, fmt.Errorf("TokenBoard release tarball does not contain %s", name)
	}
	return data, nil
}

// maxTarballEntries bounds how many members extractBinary steps over before
// the binary is found; a var so a test can lower it without constructing a
// sixteen-thousand-member fixture.
var maxTarballEntries = 1 << 14

// readTarballEntry reads the first regular file whose base name matches. The
// entry is bounded and must be non-empty; anything else is a malformed archive.
func readTarballEntry(archive *tar.Reader, name string) ([]byte, bool, error) {
	for entries := 0; entries < maxTarballEntries; entries++ {
		header, err := archive.Next()
		if err == io.EOF {
			return nil, false, nil
		}
		if err != nil {
			return nil, false, fmt.Errorf("invalid TokenBoard release tarball: %w", err)
		}
		if filepath.Base(header.Name) != name {
			continue
		}
		if header.Typeflag != tar.TypeReg {
			return nil, false, fmt.Errorf("TokenBoard release tarball entry %s is not a file", header.Name)
		}
		if header.Size > maxBinaryBytes {
			return nil, false, fmt.Errorf("TokenBoard binary exceeds %d bytes", maxBinaryBytes)
		}
		data, err := io.ReadAll(io.LimitReader(archive, header.Size))
		if err != nil {
			return nil, false, err
		}
		if len(data) == 0 {
			return nil, false, fmt.Errorf("TokenBoard release tarball entry %s is empty", header.Name)
		}
		return data, true, nil
	}
	// An archive holding exactly the cap runs out of loop budget without
	// reaching EOF; one more step tells that shape apart from an archive that
	// really carries more members (and the name may simply be absent). A parse
	// error at that step is neither shape: it is a malformed archive.
	if _, err := archive.Next(); err == io.EOF {
		return nil, false, nil
	} else if err != nil {
		return nil, false, fmt.Errorf("invalid TokenBoard release tarball: %w", err)
	}
	return nil, false, fmt.Errorf("TokenBoard release tarball has more than %d entries", maxTarballEntries)
}
