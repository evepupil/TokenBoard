// Package sessionscan ports bounded-session-scan.ts: bounded, symlink-safe
// scanning for session logs under a user's home directory.
//
// These roots are outside TokenBoard's control, so a scan must not be able to
// hang or exhaust memory: recursion is depth-capped, symlinked directories are
// never followed (a cycle would otherwise recurse forever), directory
// listings are bounded before they are sorted, and oversized files are
// skipped. Session logs are read line by line because a single one can be
// tens of megabytes.
package sessionscan

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"syscall"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/mtime"
	"github.com/MisonL/TokenBoard/clients/go/internal/contract"
)

const (
	// MaxScanDepth caps recursion below each root.
	MaxScanDepth = 8
	// MaxSessionFileBytes skips files too large to be a session log.
	MaxSessionFileBytes = 256 * 1024 * 1024
	// MaxScanDirectoryEntries rejects a listing that is too large to sort
	// in one go, matching the TS scanner's ceiling: a single abnormal
	// directory must not be able to exhaust memory just by existing.
	MaxScanDirectoryEntries = 10_000
	// maxLineBytes caps one JSONL line. The TS readerline has no cap; this
	// one fails loudly instead of growing without bound on a pathological
	// line. Real session events are far below it.
	maxLineBytes = 64 * 1024 * 1024
)

// ScannedSessionFile is one accepted session log.
type ScannedSessionFile struct {
	Path    string
	MtimeMs float64
	Size    int64
}

// Options configures a scan. Zero values select the Max* defaults.
type Options struct {
	// Matches accepts a file name and returns whether it is a session log.
	Matches func(fileName string) bool
	// MaxDepth caps recursion; the root itself is depth 0.
	MaxDepth int
	// MaxFileBytes skips larger files.
	MaxFileBytes int64
	// MaxDirectoryEntries rejects larger listings.
	MaxDirectoryEntries int
	// OnSkipped reports a path the scan deliberately passed over. Reasons:
	// max-depth, symlink, max-size, max-entries, unreadable, vanished. A path is a directory for
	// max-depth/max-entries and a denied listing, and a single log for a denied read, so callers must
	// not assume a uniform granularity - `PartialTally` counts each event as one item.
	OnSkipped func(path, reason string)
}

// Scan walks rootDir in a stable order (directories depth-first, entries by
// name) and calls visit for every accepted session log. A missing root is not
// an error: the tool simply is not installed.
func Scan(rootDir string, options Options, visit func(ScannedSessionFile) error) error {
	return scanDirectory(rootDir, options, 0, visit)
}

func scanDirectory(currentDir string, options Options, depth int, visit func(ScannedSessionFile) error) error {
	maxDepth := options.MaxDepth
	if maxDepth == 0 {
		maxDepth = MaxScanDepth
	}
	if depth > maxDepth {
		options.OnSkipped(currentDir, "max-depth")
		return nil
	}

	entries, ok, err := readDirectoryEntries(currentDir, options)
	if err != nil {
		return err
	}
	if !ok {
		return nil
	}

	for _, entry := range entries {
		entryPath := filepath.Join(currentDir, entry.Name())
		if isLinkLikeEntry(entry.Type()) {
			// Never follow a link: a cycle under the root would recurse
			// forever.
			options.OnSkipped(entryPath, "symlink")
			continue
		}
		if entry.IsDir() {
			if err := scanDirectory(entryPath, options, depth+1, visit); err != nil {
				return err
			}
			continue
		}
		if !options.Matches(entry.Name()) {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			// A session log can be rotated away mid-scan; that is not a
			// failure. A file the scan is not allowed to read is reported
			// rather than dropped.
			if reason, ignorable := ignorableScanError(err); ignorable {
				options.OnSkipped(entryPath, reason)
				continue
			}
			return err
		}
		// Info().Mode() rather than entry.Type(): a dirent classified as
		// unknown is reported by Go with a sentinel ModeType and then
		// lstat-backed by newUnixDirent, so the authoritative type comes
		// from Info(). Reparse points were already refused as links above,
		// so anything that is not a regular file here (a FIFO, socket or
		// device) is skipped.
		if !info.Mode().IsRegular() {
			continue
		}
		maxBytes := options.MaxFileBytes
		if maxBytes == 0 {
			maxBytes = MaxSessionFileBytes
		}
		if info.Size() > maxBytes {
			options.OnSkipped(entryPath, "max-size")
			continue
		}
		if err := visit(ScannedSessionFile{
			Path:    entryPath,
			MtimeMs: mtime.Millis(info.ModTime()),
			Size:    info.Size(),
		}); err != nil {
			return err
		}
	}
	return nil
}

// readDirectoryEntries lists a directory, bounding the listing before it is sorted. ok=false means
// the directory was skipped (reported via OnSkipped).
func readDirectoryEntries(currentDir string, options Options) ([]os.DirEntry, bool, error) {
	maxEntries := options.MaxDirectoryEntries
	if maxEntries == 0 {
		maxEntries = MaxScanDirectoryEntries
	}
	// Open and read both sit inside the error handling: opening succeeds on
	// an unreadable directory on some platforms and the EACCES surfaces on
	// the first read.
	directory, err := os.Open(currentDir)
	if err != nil {
		if reason, ignorable := ignorableScanError(err); ignorable {
			// A directory the scan cannot read is skipped, but never
			// silently: a whole root that is unreadable would otherwise look
			// like an uninstalled tool and its usage would vanish without a
			// trace.
			options.OnSkipped(currentDir, reason)
			return nil, false, nil
		}
		return nil, false, scanDirectoryError(currentDir, err)
	}
	defer directory.Close()

	var entries []os.DirEntry
	for {
		batch, readErr := directory.ReadDir(256)
		entries = append(entries, batch...)
		// Bound the listing before sorting it, so a directory with an
		// unbounded number of entries cannot be loaded whole. The cap is a
		// hard ceiling: exceeding it is reported and the directory skipped,
		// the same way an oversized file is.
		if len(entries) > maxEntries {
			options.OnSkipped(currentDir, "max-entries")
			return nil, false, nil
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			if reason, ignorable := ignorableScanError(readErr); ignorable {
				options.OnSkipped(currentDir, reason)
				return nil, false, nil
			}
			return nil, false, scanDirectoryError(currentDir, readErr)
		}
	}
	// Stable order keeps repeated scans and their diagnostics reproducible.
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	return entries, true, nil
}

// isLinkLikeEntry reports whether the entry must be skipped like a symbolic
// link. Every Windows reparse point is one: libuv 1.49.2+ (the version
// shipped by the supported Node 22.23.4/24.22.1) classifies any entry with
// FILE_ATTRIBUTE_REPARSE_POINT as UV__DT_LINK in both fs__scandir and
// fs__opendir (the reparse check short-circuits the directory check), so the
// TS scanner skips symlinks, junctions, volume mount points and cloud
// placeholders (OneDrive/Dropbox Files On-Demand) all alike — and so does
// this scanner, so a shadow comparison cannot diverge on such a tree. Go
// maps the reparse entries this scanner cares about to a mode this predicate
// catches: symlinks carry ModeSymlink; junctions and cloud files carry
// ModeIrregular; cloud
// directories carry ModeDir|ModeIrregular (a cloud tag is not a name
// surrogate, so the directory attribute survives, and the unknown tag adds
// ModeIrregular), which is why the test must not require the directory bit
// to be absent. Mirrored by sessionwalk.isLinkLikeEntry.
func isLinkLikeEntry(mode os.FileMode) bool {
	return mode&os.ModeSymlink != 0 || mode&os.ModeIrregular != 0
}

func scanDirectoryError(currentDir string, err error) error {
	message := err.Error()
	var pathErr *fs.PathError
	if errors.As(err, &pathErr) {
		message = pathErr.Err.Error()
	}
	return fmt.Errorf("Unable to read session directory %s: %s", currentDir, message)
}

// ignorableScanError maps an OS error to the skip reason, mirroring the TS
// isIgnorableScanError: ENOENT (removed mid-scan), EACCES/EPERM (not ours to
// read), ENOTDIR (raced).
func ignorableScanError(err error) (string, bool) {
	switch {
	case errors.Is(err, fs.ErrPermission):
		return "unreadable", true
	case errors.Is(err, fs.ErrNotExist):
		return "vanished", true
	case errors.Is(err, syscall.ENOTDIR):
		return "vanished", true
	}
	return "", false
}

// OversizedLineReporter builds the callback ReadLines calls for a line longer
// than maxLineBytes, formatting the same message the TS providers pass to
// their `onSkippedLine`: `Skipping an oversized line (<bytes> bytes) in <label>
// session <path>`. A nil `stderr` yields a nil reporter, which ReadLines
// accepts.
func OversizedLineReporter(label, filePath string, stderr func(string)) func(int) {
	if stderr == nil {
		return nil
	}
	return func(bytes int) {
		stderr(fmt.Sprintf("Skipping an oversized line (%d bytes) in %s session %s", bytes, label, filePath))
	}
}

// ReadLines reads a session log line by line so a large file never lands in
// memory. yield returning an error stops the read.
//
// A line longer than maxLineBytes is skipped and the read continues with the
// next line, the way the TS `readSessionLinesBounded` behaves: it drops the
// single oversized line, reports it through onSkippedLine, and keeps whatever
// follows. `bufio.Scanner` cannot do this — it stops the whole read with
// `bufio.Scanner: token too long`, which would discard every usage event after
// the oversized row. The scan is byte-oriented (lines are decoded by the
// caller's parser), and only the line's length is tracked while it is
// discarded, so a pathological multi-gigabyte line cannot grow the buffer.
func ReadLines(filePath string, onSkippedLine func(bytes int), yield func(line string) error) error {
	file, err := os.Open(filePath)
	if err != nil {
		return err
	}
	defer file.Close()

	reader := bufio.NewReaderSize(file, 64*1024)
	var pending []byte
	skipping := false

	// flushLine hands the accumulated line to the caller once its terminator is
	// reached. CRLF is normalized the way the scanner used to strip it: a
	// trailing '\r' is removed so the yielded text has no carriage return.
	flushLine := func() error {
		if skipping {
			skipping = false
			pending = nil
			return nil
		}
		line := pending
		if len(line) > 0 && line[len(line)-1] == '\r' {
			line = line[:len(line)-1]
		}
		pending = pending[:0]
		return yield(string(line))
	}

	for {
		chunk, readErr := reader.ReadSlice('\n')

		// Peel complete lines out of the chunk. A chunk normally ends in '\n';
		// when it does not (a partial line, ErrBufferFull) whatever is left is
		// carried in `pending` for the next read.
		for len(chunk) > 0 {
			if skipping {
				// Discard up to the terminator without buffering the line, so a
				// pathological multi-gigabyte row cannot grow memory. The bytes
				// are still counted for the diagnostic.
				index := bytes.IndexByte(chunk, '\n')
				if index < 0 {
					pending = nil
					break
				}
				chunk = chunk[index+1:]
				if err := flushLine(); err != nil {
					return err
				}
				continue
			}

			index := bytes.IndexByte(chunk, '\n')
			if index < 0 {
				pending = append(pending, chunk...)
				if len(pending) > maxLineBytes {
					skipping = true
					if onSkippedLine != nil {
						onSkippedLine(len(pending))
					}
					pending = nil
				}
				break
			}
			pending = append(pending, chunk[:index]...)
			chunk = chunk[index+1:]
			if len(pending) > maxLineBytes {
				// Report the oversized line at the moment it is known to be too
				// long, then drop it: `flushLine` takes the skip path while
				// `skipping` is set, so the bytes never reach the caller.
				if onSkippedLine != nil {
					onSkippedLine(len(pending))
				}
				skipping = true
				if err := flushLine(); err != nil {
					return err
				}
				continue
			}
			if err := flushLine(); err != nil {
				return err
			}
		}

		if readErr != nil {
			if errors.Is(readErr, bufio.ErrBufferFull) {
				continue
			}
			if errors.Is(readErr, io.EOF) {
				// A final line with no terminator still counts, unless the file
				// ended inside an oversized line that was being skipped.
				if !skipping && len(pending) > 0 {
					if err := flushLine(); err != nil {
						return err
					}
				}
				return nil
			}
			return readErr
		}
	}
}

// G6 closure: the single source of truth for the three compact-line category words. All three
// renderers (sessionwalk, this scanner, and the tool-source discovery walk) go through
// `RenderPartialLine`, so renaming a word here changes them together instead of
// leaving one green while the skill's closed set silently drops its line. Any word outside this list
// is rejected by the skill's `partialSourceReasons`, which reads as `complete: true` - the exact
// failure mode the closed-set guards exist to prevent.
var PartialCategoryWords = []string{"depth", "entries", "rootcut"}

// RenderPartialLine renders the compact, path-free per-source line from a set of categories.
// Called by `sessionwalk.PartialDiagnostic` (cursor/walker gaps) and through `PartialTally` below
// (bounded scan gaps: the session scanners and the tool-source discovery walk), so there is one
// definition of the format and one place to change it.
//
// `<n>` is the number of **items** the walk passed over, not the number of directories: a skipped
// directory and a single session log the scan could not even `lstat` are each one item. That is
// deliberate - a directory the listing was denied on hides many logs, while a file whose read was
// denied hides exactly one, and neither case may go unreported. It is therefore a magnitude hint on
// a floor, never a count of lost usage. `sessionwalk` only ever reports directory items, so its
// number is `Gap.CutDirs`; `PartialTally` counts whatever the scan skipped.
func RenderPartialLine(source string, cuts int, categories map[string]bool) string {
	if cuts <= 0 || len(categories) == 0 {
		return ""
	}
	// G6 closure 8(d): the slug must be a contract.Source member. A display label ("Pi",
	// "Grok Build") or an ad-hoc name would be dropped whole by the skill's closed set, so the line
	// would vanish without a trace - refuse it here where the producer can be found.
	if !isContractSource(source) {
		return ""
	}
	words := make([]string, 0, len(PartialCategoryWords))
	for _, word := range PartialCategoryWords {
		if categories[word] {
			words = append(words, word)
		}
	}
	if len(words) == 0 {
		return ""
	}
	return fmt.Sprintf("Partial %s source: scan gap (%d item(s) pruned: %s)",
		source, cuts, strings.Join(words, "|"))
}

// PartialLine is the low-level sessionscan entry point, kept for callers that already hold a count.
// A provider that receives `Options.OnSkipped` should use `PartialTally` instead: that is where the
// counted reason set lives, so a new skip reason cannot silently change what the number means.
func PartialLine(source string, cuts int, categories map[string]bool) string {
	return RenderPartialLine(source, cuts, categories)
}

// PartialCategoryForReason maps one `Options.OnSkipped` reason to the category it belongs to, or ""
// when the reason must not appear in the report at all.
//
// Counted: `max-depth` (recursion ceiling), `max-entries` (listing ceiling) and `unreadable` (a read
// the OS denied - either a directory whose listing failed or a single log that could not be opened).
// Not counted: `symlink` is the scanner refusing a link by policy, `vanished` means the log rotated
// away mid-scan (including a path that stopped being a directory, which `ignorableScanError` maps
// here rather than to `unreadable`), and `max-size` is the per-file byte budget. What separates
// `max-size` from the counted reasons is the size of the hole it leaves: the check drops exactly one
// named file whose byte size was just read, while a depth or entries ceiling stops the walk early and
// a denied read drops a log or a whole listing, each with an unknown amount of history behind it.
// Counting a bounded budget the same way would keep any machine that permanently holds one oversized
// log reporting "never fully collected", which is what makes this line actionable at all. (Every
// reason also gets a path-carrying human diagnostic, so that is not part of the distinction.)
// TestGrokBuildDoesNotCallASymlinkSkipAPartial and TestCollectDoesNotCallASymlinkSkipAPartial
// (providers/pi) hold the symlink line; TestGrokBuildDoesNotCallAMaxSizeFileAPartial the max-size one.
func PartialCategoryForReason(reason string) string {
	switch reason {
	case "max-depth":
		return "depth"
	case "max-entries", "unreadable":
		return "entries"
	default:
		return ""
	}
}

// PartialTally is the single counting rule behind every provider's partial line. Before this existed
// each provider repeated the reason test and the mapping (`providers/pi` and `providers/grokbuild`
// had byte-identical copies), so a change on one side left the other green - a mutation that cut
// `max-entries` and `unreadable` out of the grok copy kept both packages passing.
type PartialTally struct {
	items      int
	categories map[string]bool
}

func NewPartialTally() *PartialTally {
	return &PartialTally{categories: map[string]bool{}}
}

// Skip records one `Options.OnSkipped` event. The item count and the category set advance together
// from the same predicate, so they cannot drift: an uncounted reason adds neither.
func (t *PartialTally) Skip(reason string) {
	if t == nil {
		return
	}
	category := PartialCategoryForReason(reason)
	if category == "" {
		return
	}
	t.items++
	t.categories[category] = true
}

// Items is how many skipped entries were counted, for tests and diagnostics.
func (t *PartialTally) Items() int {
	if t == nil {
		return 0
	}
	return t.items
}

// Line renders the compact line, or "" when nothing counted happened.
func (t *PartialTally) Line(source string) string {
	if t == nil {
		return ""
	}
	return RenderPartialLine(source, t.items, t.categories)
}

func isContractSource(source string) bool {
	for _, candidate := range contract.AllSources() {
		if string(candidate) == source {
			return true
		}
	}
	return false
}
