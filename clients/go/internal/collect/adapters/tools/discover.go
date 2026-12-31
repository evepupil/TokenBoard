package tools

import (
	"os"
	"path/filepath"
	"sort"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
)

// CollectFiles is collect_files_matching (adapters/common/src/lib.rs:18-46): a
// recursive walk under root that keeps regular files whose base name satisfies
// accept, returns them as full paths sorted by byte order, and never follows a
// symlink. A missing or unreadable root yields nil: the tool is simply not
// installed.
//
// The Rust walk is unbounded; this one carries explicit ceilings for the same
// reason sessionwalk does (the tree belongs to another program, so a walk must
// not be able to hang or exhaust memory on it).
//
// They are not free, and no measurement says a real install stays under them -
// #117 measured that claim false for the session walk at smaller ceilings. A
// tree deeper than maxWalkDepth loses everything below the cut, and a directory
// with more than maxWalkEntries entries loses the tail of its listing. The tail
// is the *last* part in name order, because the listing is sorted before it is
// truncated: for date-named directories that is the newest data.
//
// So every cut is reported instead of assumed away. `gaps` receives one item per
// pruned directory - the same rule and the same `sessionscan.PartialTally` the
// session walkers use - which the tool provider renders into the path-free
// `Partial <source> source: scan gap (…)` line. Whether these two numbers are
// ever reached becomes an observable fact; resizing them is a separate decision
// (pinned by TestWalkCeilingsKeepTheirShippedValues).
const (
	maxWalkDepth   = 16
	maxWalkEntries = 100_000
)

// IsDirectory reports whether path names a directory (the keep predicate the
// Rust adapters give collect_files_with_extension callers resolving roots).
func IsDirectory(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.IsDir()
}

// walkLimits are the two ceilings one discovery walk applies. They exist so a
// test can drive the entries branch without creating 100_001 directory entries;
// production always walks with defaultWalkLimits.
type walkLimits struct {
	depth   int
	entries int
}

var defaultWalkLimits = walkLimits{depth: maxWalkDepth, entries: maxWalkEntries}

// CollectFiles walks root and returns the accepted files. gaps, which may be nil,
// records each ceiling the walk had to cut against, in the sessionscan reason
// vocabulary so the category words have one owner: `max-depth` for the recursion
// ceiling, `max-entries` for a truncated listing and `unreadable` for a directory
// the OS refused to list.
func CollectFiles(root string, accept func(name string) bool, gaps *sessionscan.PartialTally) []string {
	return collectFiles(root, accept, gaps, defaultWalkLimits)
}

func collectFiles(root string, accept func(name string) bool, gaps *sessionscan.PartialTally, limits walkLimits) []string {
	info, err := os.Stat(root)
	if err != nil || !info.IsDir() {
		return nil
	}
	files := []string{}
	walk(root, 0, accept, gaps, limits, &files)
	sort.Strings(files)
	return files
}

func walk(dir string, depth int, accept func(string) bool, gaps *sessionscan.PartialTally, limits walkLimits, files *[]string) {
	if depth > limits.depth {
		// Skipped, but never silently: the subtree below here is usage this
		// round will not report, and nothing else says so.
		gaps.Skip("max-depth")
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		// `unreadable` maps to the `entries` category, the same way a denied
		// listing does for the session walkers. A tree the process cannot read
		// is exactly the case that would otherwise look like an uninstalled tool.
		gaps.Skip("unreadable")
		return
	}
	// Sorted by name: os.ReadDir's order is a filesystem order, and the
	// adapters' reports depend on a stable walk (the Rust collector sorts the
	// files it collects too).
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	if len(entries) > limits.entries {
		// One item for the directory whose listing was cut, not one per dropped
		// entry: `PartialTally` counts items the walk passed over in the same
		// units the session walkers use, and the number is a magnitude hint on a
		// floor, never a count of lost usage.
		gaps.Skip("max-entries")
		entries = entries[:limits.entries]
	}
	for _, entry := range entries {
		path := filepath.Join(dir, entry.Name())
		switch {
		case entry.IsDir():
			walk(path, depth+1, accept, gaps, limits, files)
		case entry.Type().IsRegular() && accept(entry.Name()):
			*files = append(*files, path)
		}
	}
}
