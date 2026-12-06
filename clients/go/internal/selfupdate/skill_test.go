package selfupdate

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/MisonL/TokenBoard/clients/go/internal/release"
)

// skillsReleaseServer serves the checksummed skills asset an updated client
// installs beside the binary. It intentionally does not serve the binary
// tarball: this channel is independent of the binary's own self-update.
func skillsReleaseServer(t *testing.T, tag string, asset []byte, checksums string) *httptest.Server {
	return skillsReleaseServerWithBinary(t, tag, asset, checksums, buildTarball(t, "tokenboard", stubBinary("9.9.9")))
}

func skillsReleaseServerWithBinary(t *testing.T, tag string, asset []byte, checksums string, binary []byte) *httptest.Server {
	t.Helper()
	sums := checksums
	if sums == "" {
		sums = skillsChecksums(asset)
	}
	if binary == nil {
		binary = buildTarball(t, "tokenboard", stubBinary("9.9.9"))
	}
	binarySum := sha256.Sum256(binary)
	sums += fmt.Sprintf("%x  %s\n", binarySum, release.ArchiveName("darwin_arm64"))
	mux := http.NewServeMux()
	mux.HandleFunc("/evepupil/TokenBoard/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/evepupil/TokenBoard/releases/tag/"+tag, http.StatusFound)
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/tag/"+tag, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("<html>release " + tag + "</html>"))
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/"+tag+"/"+SkillsArchiveName(),
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(asset) })
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/"+tag+"/"+release.ArchiveName("darwin_arm64"),
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write(binary) })
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/"+tag+"/"+release.ChecksumsName(),
		func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(sums)) })
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	return server
}

func skillsChecksums(asset []byte) string {
	sum := sha256.Sum256(asset)
	return fmt.Sprintf("%s  %s\n", hex.EncodeToString(sum[:]), SkillsArchiveName())
}

func skillsFixture(t *testing.T) []byte {
	t.Helper()
	return buildTarballWithFiles(t, map[string][]byte{
		"tokenboard/SKILL.md":         []byte("# TokenBoard skill\n"),
		"tokenboard/scripts/sync.mjs": []byte("export const version = 2\n"),
	})
}

func skillsInput(server *httptest.Server, target string) Input {
	return Input{
		Repo:       "evepupil/TokenBoard",
		Target:     target,
		Platform:   "darwin",
		Arch:       "arm64",
		HTTPClient: server.Client(),
		Env: func(key string) string {
			if key == "TOKENBOARD_RELEASE_BASE_URL" {
				return server.URL
			}
			return ""
		},
	}
}

func TestSelfUpdateSkillReplacesTheDirectoryAndKeepsABackup(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	old := filepath.Join(dir, "old-skill")
	if err := os.MkdirAll(filepath.Join(old, "scripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))

	result, err := SelfUpdateSkill(skillsInput(server, target), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkill: %v", err)
	}
	if result.Version != "1.2.3" || !result.Updated {
		t.Fatalf("result = %+v, want updated 1.2.3", result)
	}
	installed, err := os.ReadFile(filepath.Join(old, "scripts", "sync.mjs"))
	if err != nil || !strings.Contains(string(installed), "version = 2") {
		t.Fatalf("new skill tree missing: %q, %v", installed, err)
	}
	if _, err := os.Stat(result.BackupPath); err != nil {
		t.Fatalf("backup missing at %s: %v", result.BackupPath, err)
	}
	previous, err := os.ReadFile(filepath.Join(result.BackupPath, "SKILL.md"))
	if err != nil || string(previous) != "old\n" {
		t.Fatalf("backup does not hold the previous skill: %q, %v", previous, err)
	}
}

func TestSelfUpdateSkillNoOpsWhenTheTagMatches(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "tokenboard")
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := SelfUpdateSkill(skillsInput(server, target), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkill: %v", err)
	}
	if result.Updated {
		t.Fatal("same-version skill update must be a no-op")
	}
}

func TestSelfUpdateSkillRefusesBadChecksumsAndMalformedAssets(t *testing.T) {
	asset := skillsFixture(t)
	badAsset := buildTarballWithFiles(t, map[string][]byte{
		"tokenboard/README.md": []byte("no SKILL.md here\n"),
	})
	cases := []struct {
		name string
		body []byte
		sums string
	}{
		{"mismatched checksum", asset, fmt.Sprintf("%s  %s\n", strings.Repeat("0", 64), SkillsArchiveName())},
		{"malformed skill tree", badAsset, skillsChecksums(badAsset)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			old := filepath.Join(dir, "skill")
			if err := os.MkdirAll(old, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			server := skillsReleaseServer(t, "v1.2.3", tc.body, tc.sums)
			if _, err := SelfUpdateSkill(skillsInput(server, filepath.Join(dir, "tokenboard")), old); err == nil {
				t.Fatal("a release that fails verification or has no SKILL.md must be refused")
			}
			previous, err := os.ReadFile(filepath.Join(old, "SKILL.md"))
			if err != nil || string(previous) != "old\n" {
				t.Fatalf("failed update damaged the installed skill: %q, %v", previous, err)
			}
		})
	}
}

func TestSelfUpdateSkillRefusesAMissingAsset(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/evepupil/TokenBoard/releases/latest", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "/evepupil/TokenBoard/releases/tag/v1.2.3", http.StatusFound)
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/tag/v1.2.3", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("tag page"))
	})
	mux.HandleFunc("/evepupil/TokenBoard/releases/download/v1.2.3/"+SkillsArchiveName(), func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	if _, err := SelfUpdateSkill(skillsInput(server, filepath.Join(dir, "tokenboard")), old); err == nil {
		t.Fatal("a release without the skills asset must be refused, not leave the skill untouched silently")
	}
}

func TestSelfUpdateSkillRefusesAManagedTarget(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "Cellar", "tokenboard", "1.2.3", "bin", "tokenboard")
	server := skillsReleaseServer(t, "v1.9.9", skillsFixture(t), "")

	result, err := SelfUpdateSkill(skillsInput(server, target), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkill: %v", err)
	}
	if result.ManagedBy != PackageManagerHomebrew || result.Updated {
		t.Fatalf("managed target must be refused: %+v", result)
	}
}

func TestReadSkillArchiveRejectsTraversal(t *testing.T) {
	asset := buildTarballWithFiles(t, map[string][]byte{
		"tokenboard/../outside/SKILL.md": []byte("bad\n"),
	})
	if _, err := readSkillArchive(bytes.NewReader(asset)); err == nil {
		t.Fatal("a tarball entry escaping the skill root must be refused")
	}
}

// An automatic refresh must not swap a skill directory that belongs to a git
// checkout: that checkout is the operator's rollback, and a wholesale replace
// would leave it dirty with deleted/untracked files.
func TestSyncSkillAfterBinaryUpdateRefusesAGitCheckout(t *testing.T) {
	dir := t.TempDir()
	checkout := filepath.Join(dir, "TokenBoard")
	skillDir := filepath.Join(checkout, "skills", "tokenboard")
	if err := os.MkdirAll(filepath.Join(checkout, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	var warnings []string
	syncSkillAfterBinaryUpdate(Input{
		Env: func(key string) string {
			if key == "TOKENBOARD_SKILL_DIR" {
				return skillDir
			}
			return ""
		},
	}, "9.9.9", func(line string) { warnings = append(warnings, line) })
	if len(warnings) != 1 || !strings.Contains(warnings[0], "git checkout") {
		t.Fatalf("warnings = %q, want the checkout refusal", warnings)
	}
	installed, err := os.ReadFile(filepath.Join(skillDir, "SKILL.md"))
	if err != nil || string(installed) != "old\n" {
		t.Fatalf("skill tree changed despite the refusal: %q, %v", installed, err)
	}
}

func TestInsideGitWorktree(t *testing.T) {
	root := t.TempDir()
	nested := filepath.Join(root, "a", "b")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if insideGitWorktree(nested) {
		t.Fatal("a plain directory tree is not a git checkout")
	}
	if err := os.MkdirAll(filepath.Join(root, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !insideGitWorktree(nested) {
		t.Fatal("a nested directory inside a checkout must be detected")
	}
}

// An operator repairing a failed automatic refresh pins the tag explicitly:
// the equality gate is for unpinned runs, so a pinned run must still install
// the skill tree at the same binary version.
func TestSelfUpdateSkillPinnedRepairAtTheSameVersion(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })
	input := skillsInput(server, filepath.Join(dir, "tokenboard"))

	result, err := SelfUpdateSkill(input, old)
	if err != nil || result.Updated {
		t.Fatalf("unpinned same-version run should no-op: %+v, %v", result, err)
	}
	input.Tag = "v1.2.3"
	result, err = SelfUpdateSkill(input, old)
	if err != nil || !result.Updated {
		t.Fatalf("pinned repair should reinstall: %+v, %v", result, err)
	}
}

// A first install has no tree to move aside: the skill directory may not
// exist at all, and the swap must create it rather than fail on a missing
// source rename.
func TestSelfUpdateSkillInstallsIntoAMissingDirectory(t *testing.T) {
	dir := t.TempDir()
	missing := filepath.Join(dir, "not-yet-installed")
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))

	result, err := SelfUpdateSkillRepair(skillsInput(server, filepath.Join(dir, "tokenboard")), missing)
	if err != nil {
		t.Fatalf("SelfUpdateSkillRepair: %v", err)
	}
	if !result.Updated {
		t.Fatalf("result = %+v, want updated", result)
	}
	installed, err := os.ReadFile(filepath.Join(missing, "SKILL.md"))
	if err != nil || !strings.Contains(string(installed), "TokenBoard") {
		t.Fatalf("skill tree missing after first install: %q, %v", installed, err)
	}
}

// The repair variant exists for one case: the binary already runs the latest
// version but the skill tree is missing or damaged. It must reinstall then,
// and must still refuse to walk the feed backwards.
func TestSelfUpdateSkillRepairSameVersionReinstalls(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("old\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))
	SetCurrentVersion("1.2.3")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := SelfUpdateSkillRepair(skillsInput(server, filepath.Join(dir, "tokenboard")), old)
	if err != nil || !result.Updated {
		t.Fatalf("repair at the current version must reinstall: %+v, %v", result, err)
	}
	installed, err := os.ReadFile(filepath.Join(old, "SKILL.md"))
	if err != nil || !strings.Contains(string(installed), "TokenBoard") {
		t.Fatalf("skill tree not replaced: %q, %v", installed, err)
	}
}

func TestSelfUpdateSkillRepairStillRefusesADowngrade(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "skill")
	if err := os.MkdirAll(old, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(old, "SKILL.md"), []byte("newer\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	asset := skillsFixture(t)
	server := skillsReleaseServer(t, "v1.2.3", asset, skillsChecksums(asset))
	SetCurrentVersion("2.0.0")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := SelfUpdateSkillRepair(skillsInput(server, filepath.Join(dir, "tokenboard")), old)
	if err != nil {
		t.Fatalf("SelfUpdateSkillRepair: %v", err)
	}
	if result.Updated {
		t.Fatal("repair must not install an older release over a newer binary")
	}
	installed, err := os.ReadFile(filepath.Join(old, "SKILL.md"))
	if err != nil || string(installed) != "newer\n" {
		t.Fatalf("a refused downgrade must leave the tree alone: %q, %v", installed, err)
	}
}

// Backups are full directory copies: keeping one per update piles up forever
// beside the install. Only the newest survives.
func TestSelfUpdateSkillPrunesOlderBackups(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "skill")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(skillDir, "SKILL.md"), []byte("v1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	makeServer := func(tag string, body string) *httptest.Server {
		asset := buildTarballWithFiles(t, map[string][]byte{
			"tokenboard/SKILL.md": []byte(body),
		})
		return skillsReleaseServer(t, tag, asset, skillsChecksums(asset))
	}
	first := makeServer("v1.2.3", "v2\n")
	input := skillsInput(first, filepath.Join(dir, "tokenboard"))
	input.Tag = "v1.2.3"
	if _, err := SelfUpdateSkill(input, skillDir); err != nil {
		t.Fatalf("first update: %v", err)
	}
	second := makeServer("v1.2.4", "v3\n")
	input = skillsInput(second, filepath.Join(dir, "tokenboard"))
	input.Tag = "v1.2.4"
	if _, err := SelfUpdateSkillRepair(input, skillDir); err != nil {
		t.Fatalf("second update: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var backups []string
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "skill.tokenboard-skill-backup-") {
			backups = append(backups, entry.Name())
		}
	}
	if len(backups) != 1 {
		t.Fatalf("backups after two updates = %v, want exactly one", backups)
	}
}

// Two updates at the same instant (same clock stamp) must still get distinct
// backup directories; the second rename would otherwise land on the first.
func TestSkillBackupDirProbesForAFreeName(t *testing.T) {
	dir := t.TempDir()
	skillDir := filepath.Join(dir, "skill")
	if err := os.MkdirAll(skillDir, 0o755); err != nil {
		t.Fatal(err)
	}
	fixed := func() time.Time { return time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC) }
	first := skillBackupDir(skillDir, fixed)
	if err := os.MkdirAll(first, 0o755); err != nil {
		t.Fatal(err)
	}
	second := skillBackupDir(skillDir, fixed)
	if second == first {
		t.Fatalf("second backup name %q collides with the first", second)
	}
	if !strings.HasSuffix(second, "-2") {
		t.Fatalf("second backup name = %q, want a -2 suffix", second)
	}
}
