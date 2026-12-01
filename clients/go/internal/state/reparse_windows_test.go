//go:build windows

package state

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// A directory junction carries no ModeSymlink bit through os.Lstat, so the
// symlink check above cannot see it; the reparse attribute is what refuses it.
// Windows CI is the only place this branch runs, so the junction is created the
// way the platform makes it: `mklink /J`, which needs no elevation.
func TestEnsurePrivateDirRefusesAJunction(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	if err := os.MkdirAll(target, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "link")
	if output, err := exec.Command("cmd", "/c", "mklink", "/J", link, target).CombinedOutput(); err != nil {
		t.Skipf("cannot create a junction here: %v (%s)", err, strings.TrimSpace(string(output)))
	}
	if info, err := os.Lstat(link); err != nil {
		t.Fatal(err)
	} else if info.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("precondition: a junction must not report ModeSymlink through os.Lstat")
	}
	if err := EnsurePrivateDir(link); err == nil {
		t.Fatal("a junctioned state directory must be refused")
	}
	if err := EnsurePrivateDir(link + string(filepath.Separator) + "."); err == nil {
		t.Fatal("a junctioned state directory with a trailing dot segment must be refused")
	}
}
