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
		{"junction or cloud placeholder", os.ModeIrregular, true},
		{"irregular with dir bit", os.ModeDir | os.ModeIrregular, false},
	} {
		if got := isLinkLikeEntry(tc.mode); got != tc.want {
			t.Errorf("%s: isLinkLikeEntry(%v) = %v, want %v", tc.name, tc.mode, got, tc.want)
		}
	}
}
