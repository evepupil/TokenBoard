//go:build windows

package sessionwalk

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveJunctionRootPolicy(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	if err := os.MkdirAll(target, 0o700); err != nil {
		t.Fatalf("create target: %v", err)
	}
	if err := os.WriteFile(filepath.Join(target, "session.jsonl"), nil, 0o600); err != nil {
		t.Fatalf("write fixture: %v", err)
	}
	link := filepath.Join(root, "junction")
	if output, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Fatalf("create junction: %v (%s)", err, output)
	}
	if info, err := os.Lstat(link); err != nil {
		t.Fatalf("lstat: %v", err)
	} else if stat, statErr := os.Stat(link); statErr != nil {
		t.Fatalf("precondition: Stat(%q) must follow the junction: %v (lstat mode %v)", link, statErr, info.Mode())
	} else {
		t.Logf("precondition: lstat mode=%v irregular=%v; stat dir=%v", info.Mode(), info.Mode()&os.ModeIrregular != 0, stat.IsDir())
	}
	for _, tc := range []struct {
		name      string
		options   Options
		wantError string
	}{
		{"allowed", Options{}, ""},
		{"rejected", Options{RejectRootSymlink: true}, "symbolic links are not supported"},
		{"allowlisted", Options{RejectRootSymlink: true, AllowedRootSymlinks: []string{target}}, ""},
		{"outside", Options{RejectRootSymlink: true, AllowedRootSymlinks: []string{t.TempDir()}}, "outside configured Codex symlink roots"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files, ok, err := Resolve(link, tc.options)
			if tc.wantError != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantError) {
					t.Fatalf("error = %v, want %s", err, tc.wantError)
				}
				return
			}
			if err != nil || !ok {
				t.Fatalf("Resolve = %v, %v", ok, err)
			}
			if len(files.Paths) != 1 || files.Paths[0] != "session.jsonl" {
				t.Fatalf("paths = %q, want [session.jsonl]", files.Paths)
			}
		})
	}

	// A reparse link that outlived its target must be refused as a dangling
	// link (the TS view of the same state), not misreported as "not a directory".
	if err := os.RemoveAll(target); err != nil {
		t.Fatalf("remove junction target: %v", err)
	}
	_, _, err := Resolve(link, Options{})
	if err == nil || !strings.Contains(err.Error(), "configured symbolic link target does not exist") {
		t.Fatalf("dangling junction error = %v, want the missing-target refusal", err)
	}
}
