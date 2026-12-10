package sessionwalk

import (
	"os"
	"testing"
)

// The classification is pure: every Windows reparse point is refused as a
// link, matching the TS walker's view through libuv (fs__scandir and
// fs__opendir report any FILE_ATTRIBUTE_REPARSE_POINT entry as UV__DT_LINK,
// including junctions and cloud placeholders). See isLinkLikeEntry.
func TestLinkLikeEntryClassification(t *testing.T) {
	for _, tc := range []struct {
		name string
		mode os.FileMode
		want bool
	}{
		{"plain file", 0, false},
		{"directory", os.ModeDir, false},
		{"real symlink", os.ModeSymlink, true},
		{"junction or cloud file placeholder", os.ModeIrregular, true},
		// A cloud directory placeholder keeps the directory attribute (a
		// cloud tag is not a name surrogate), so Go reports ModeDir too;
		// libuv still reports it as UV__DT_LINK.
		{"cloud directory placeholder", os.ModeDir | os.ModeIrregular, true},
	} {
		if got := isLinkLikeEntry(tc.mode); got != tc.want {
			t.Errorf("%s: isLinkLikeEntry(%v) = %v, want %v", tc.name, tc.mode, got, tc.want)
		}
	}
}
