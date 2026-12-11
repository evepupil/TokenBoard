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

	// A junction in the MIDDLE of the root path — a `~/.codex` moved to another
	// drive with `mklink /J`, so the walker root is <link>\sessions — must be
	// resolved through, not reported as an uninstalled tool: EvalSymlinks
	// refuses middle junction components (ENOTDIR / ERROR_PATH_NOT_FOUND /
	// fs.ErrNotExist), which the old root resolution mapped to "not installed".
	middleRoot := filepath.Join(root, "middle")
	middleTarget := filepath.Join(root, "middle-target")
	sessions := filepath.Join(middleTarget, "sessions", "2026")
	if err := os.MkdirAll(sessions, 0o700); err != nil {
		t.Fatalf("create middle sessions: %v", err)
	}
	if err := os.WriteFile(filepath.Join(sessions, "session.jsonl"), nil, 0o600); err != nil {
		t.Fatalf("write middle fixture: %v", err)
	}
	if err := os.MkdirAll(middleRoot, 0o700); err != nil {
		t.Fatalf("create middle root: %v", err)
	}
	middleLink := filepath.Join(middleRoot, "codex")
	if output, err := exec.Command("cmd", "/c", "mklink", "/J", middleLink, middleTarget).CombinedOutput(); err != nil {
		t.Fatalf("create middle junction: %v (%s)", err, output)
	}
	middleFiles, middleOk, resolveErr := Resolve(filepath.Join(middleLink, "sessions"), Options{})
	if resolveErr != nil || !middleOk {
		t.Fatalf("Resolve through a middle junction = %v, %v; want the resolved tree", middleOk, resolveErr)
	}
	if len(middleFiles.Paths) != 1 || middleFiles.Paths[0] != "2026/session.jsonl" {
		t.Fatalf("middle junction paths = %q, want [2026/session.jsonl]", middleFiles.Paths)
	}

	// A junction inside the tree must be refused like a symlink (the TS walker
	// sees the same entry through libuv as a link). Skipping it as an ordinary
	// non-.jsonl entry would silently drop the subtree.
	treeRoot := filepath.Join(root, "tree")
	treeTarget := filepath.Join(root, "tree-target")
	for _, dir := range []string{treeRoot, treeTarget} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("create tree dir: %v", err)
		}
	}
	if err := os.WriteFile(filepath.Join(treeTarget, "inner.jsonl"), nil, 0o600); err != nil {
		t.Fatalf("write tree fixture: %v", err)
	}
	treeLink := filepath.Join(treeRoot, "child")
	if output, err := exec.Command("cmd", "/c", "mklink", "/J", treeLink, treeTarget).CombinedOutput(); err != nil {
		t.Fatalf("create tree junction: %v (%s)", err, output)
	}
	if _, _, err := Resolve(treeRoot, Options{}); err == nil || !strings.Contains(err.Error(), "symbolic links are not supported") {
		t.Fatalf("in-tree junction error = %v, want the symlink refusal", err)
	}

	// An allowlisted target may itself be a junction pointing at the same real
	// directory the root resolves to; the containment check must resolve both
	// sides through the junction, not compare a real path with a junction.
	aliasLink := filepath.Join(root, "alias")
	if output, err := exec.Command("cmd", "/c", "mklink", "/J", aliasLink, target).CombinedOutput(); err != nil {
		t.Fatalf("create alias junction: %v (%s)", err, output)
	}
	if files, ok, err := Resolve(link, Options{RejectRootSymlink: true, AllowedRootSymlinks: []string{aliasLink}}); err != nil || !ok || len(files.Paths) != 1 {
		t.Fatalf("junction allowlist resolve = %v, %v, %v; want the allowed target to match", files.Paths, ok, err)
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
