package selfupdate

import (
	"regexp"
	"strings"
)

// Package managers whose layouts packageManagerForPath recognizes. The values
// appear in user-facing notices and in the self-update JSON payload, so they
// are stable identifiers, not display names.
const (
	PackageManagerHomebrew = "homebrew"
	PackageManagerScoop    = "scoop"
)

var (
	// Homebrew keeps every formula in a keg: <prefix>/Cellar/<formula>/<version>/
	// bin/<name>, under both the macOS prefixes and linuxbrew's. Anchoring on
	// the formula and the bin name keeps the match structural: a directory
	// merely named "cellar" elsewhere on disk no longer matches.
	homebrewKeg = regexp.MustCompile(`(^|/)cellar/tokenboard/[^/]+/bin/tokenboard$`)
	// Scoop keeps each app under <root>/apps/<app>/<version>/, with "current"
	// a junction to one of those directories. The root is user-configurable
	// (SCOOP/SCOOP_GLOBAL can point anywhere), so the layout — apps/<app>/
	// <version>/<binary> — is the pattern, not the default root's spelling.
	scoopApp = regexp.MustCompile(`(^|/)apps/tokenboard/[^/]+/tokenboard(\.exe)?$`)
)

// packageManagerForPath classifies the running executable's path. A binary a
// package manager installed must never be swapped by self-update: the
// manager's bookkeeping (Homebrew's linked keg, Scoop's version directories)
// would still point at the old file, leaving two owners for one install —
// the double-headed update this check exists to prevent. Detection matches
// the manager's directory layout (case-insensitively, with backslashes
// normalized, because Windows paths are either). The running executable is
// symlink-resolved by targetPath before this runs, so a shim such as
// /opt/homebrew/bin/tokenboard is classified by the keg it points at; an
// explicit Input.Target is resolved the same way. Resolution is best-effort:
// Go's EvalSymlinks errors on Windows junctions, and the pattern's
// version-or-"current" segment still covers that unresolved form.
func packageManagerForPath(path string) string {
	slashed := strings.ToLower(strings.ReplaceAll(path, `\`, "/"))
	switch {
	case homebrewKeg.MatchString(slashed):
		return PackageManagerHomebrew
	case scoopApp.MatchString(slashed):
		return PackageManagerScoop
	}
	return ""
}

// UpgradeHint names the command that updates a package-manager install, so a
// refused self-update can tell the operator exactly what to run instead.
func UpgradeHint(manager string) string {
	switch manager {
	case PackageManagerHomebrew:
		return "brew upgrade tokenboard"
	case PackageManagerScoop:
		return "scoop update tokenboard"
	}
	return ""
}
