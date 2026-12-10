package sessionwalk

import (
	"errors"
	"io/fs"
	"os"
	"testing"
	"time"
)

type classifiedInfo struct{ dir bool }

func (info classifiedInfo) Name() string       { return "fixture" }
func (info classifiedInfo) Size() int64        { return 0 }
func (info classifiedInfo) Mode() os.FileMode  { return 0 }
func (info classifiedInfo) ModTime() time.Time { return time.Time{} }
func (info classifiedInfo) IsDir() bool        { return info.dir }
func (info classifiedInfo) Sys() any           { return nil }

func TestLinkLikeEntryClassification(t *testing.T) {
	original := statFollowedEntry
	t.Cleanup(func() { statFollowedEntry = original })
	statFollowedEntry = func(path string) (os.FileInfo, error) {
		switch path {
		case "junction":
			return classifiedInfo{dir: true}, nil
		case "dangling":
			return nil, fs.ErrNotExist
		case "denied":
			return nil, fs.ErrPermission
		default:
			return classifiedInfo{}, nil
		}
	}

	for _, tc := range []struct {
		name string
		path string
		mode os.FileMode
		want bool
	}{
		{"plain file", "plain", 0, false},
		{"directory", "plain", os.ModeDir, false},
		{"real symlink", "plain", os.ModeSymlink, true},
		{"junction", "junction", os.ModeIrregular, true},
		// Cloud placeholders report as irregular non-directories too, but the
		// TS walker reads them as regular files; only a directory target makes
		// the entry a link.
		{"cloud placeholder", "cloud", os.ModeIrregular, false},
		{"dangling reparse", "dangling", os.ModeIrregular, true},
		{"unreadable reparse", "denied", os.ModeIrregular, false},
	} {
		if got := isLinkLikeEntry(tc.path, tc.mode); got != tc.want {
			t.Errorf("%s: isLinkLikeEntry(%q, %v) = %v, want %v", tc.name, tc.path, tc.mode, got, tc.want)
		}
	}
	if !errors.Is(fs.ErrNotExist, fs.ErrNotExist) {
		t.Fatal("unreachable")
	}
}
