package selfupdate

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestPackageManagerForPath(t *testing.T) {
	cases := []struct {
		name string
		path string
		want string
	}{
		{"homebrew apple silicon cellar", "/opt/homebrew/Cellar/tokenboard/0.4.0/bin/tokenboard", PackageManagerHomebrew},
		{"homebrew intel cellar", "/usr/local/Cellar/tokenboard/0.4.0/bin/tokenboard", PackageManagerHomebrew},
		{"homebrew linux", "/home/linuxbrew/.linuxbrew/Cellar/tokenboard/0.4.0/bin/tokenboard", PackageManagerHomebrew},
		{"homebrew custom prefix", "/srv/homebrew/Cellar/tokenboard/0.4.0/bin/tokenboard", PackageManagerHomebrew},
		{"scoop user dir", `C:\Users\dev\scoop\apps\tokenboard\current\tokenboard.exe`, PackageManagerScoop},
		{"scoop global dir", `C:\ProgramData\scoop\apps\tokenboard\current\tokenboard.exe`, PackageManagerScoop},
		{"scoop custom root", `D:\pkg\apps\tokenboard\current\tokenboard.exe`, PackageManagerScoop},
		{"scoop resolved version dir", `D:\pkg\apps\tokenboard\1.2.3\tokenboard.exe`, PackageManagerScoop},
		{"scoop with different casing", `C:\Users\dev\Scoop\Apps\tokenboard\Current\tokenboard.exe`, PackageManagerScoop},
		{"skill-installed binary", "/Users/dev/.tokenboard/bin/tokenboard", ""},
		{"skill-installed binary on windows", `C:\Users\dev\.tokenboard\bin\tokenboard.exe`, ""},
		{"bare name", "tokenboard", ""},
		{"unrelated build tree", "/srv/builds/mytool/bin/tokenboard", ""},
		// The layout must be the tokenboard keg/app: a directory merely named
		// cellar, or another scoop app that happens to hold a tokenboard
		// binary, must not classify as a package-manager install.
		{"cellar-named dir without keg layout", "/home/dev/cellar/tokenboard/bin/tokenboard", ""},
		{"other scoop app holding a tokenboard binary", "/tmp/scoop/apps/other/current/tokenboard.exe", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := packageManagerForPath(tc.path); got != tc.want {
				t.Fatalf("packageManagerForPath(%q) = %q, want %q", tc.path, got, tc.want)
			}
		})
	}
}

func TestUpgradeHint(t *testing.T) {
	if got := UpgradeHint(PackageManagerHomebrew); got != "brew upgrade tokenboard" {
		t.Fatalf("homebrew hint = %q", got)
	}
	if got := UpgradeHint(PackageManagerScoop); got != "scoop update tokenboard" {
		t.Fatalf("scoop hint = %q", got)
	}
	if got := UpgradeHint(""); got != "" {
		t.Fatalf("empty hint = %q, want empty", got)
	}
	// Every manager constant must carry a hint: a manager the updater can
	// report but not explain leaves operators without the command to run.
	for _, manager := range []string{PackageManagerHomebrew, PackageManagerScoop} {
		if UpgradeHint(manager) == "" {
			t.Fatalf("manager %q has no upgrade hint", manager)
		}
	}
}

// refusingTransport fails the test if the update ever reaches the network: a
// package-manager install must be turned away before any release lookup.
type refusingTransport struct{ t *testing.T }

func (r refusingTransport) RoundTrip(*http.Request) (*http.Response, error) {
	r.t.Error("self-update made a network request for a package-manager install")
	return nil, errors.New("network disabled in this test")
}

func TestRunRefusesAPackageManagerTargetBeforeAnyNetworkCall(t *testing.T) {
	SetCurrentVersion("0.4.0")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	for _, tc := range []struct {
		name    string
		target  string
		product string
		manager string
	}{
		{"homebrew", filepath.Join(t.TempDir(), "Cellar", "tokenboard", "0.4.0", "bin", "tokenboard"), "0.4.0", PackageManagerHomebrew},
		{"scoop", filepath.Join(t.TempDir(), "scoop", "apps", "tokenboard", "current", "tokenboard.exe"), "0.4.0", PackageManagerScoop},
	} {
		t.Run(tc.name, func(t *testing.T) {
			result, err := Run(Input{
				Target:     tc.target,
				HTTPClient: &http.Client{Transport: refusingTransport{t: t}},
				Stderr:     func(string) {},
			})
			if err != nil {
				t.Fatalf("Run returned error for a package-manager target: %v", err)
			}
			if result.ManagedBy != tc.manager {
				t.Fatalf("ManagedBy = %q, want %q", result.ManagedBy, tc.manager)
			}
			if result.Updated {
				t.Fatal("Updated = true for a package-manager target")
			}
			if result.Version != tc.product {
				t.Fatalf("Version = %q, want %q", result.Version, tc.product)
			}
		})
	}
}

// A pinned --tag must not bypass the refusal: installing a tag over a
// package-manager install is the same double-headed update the guard exists
// to stop, and the pinned path runs before any lookup the guard would miss.
func TestRunRefusesAPinnedUpdateOnAPackageManagerTarget(t *testing.T) {
	SetCurrentVersion("0.4.0")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := Run(Input{
		Target:     filepath.Join(t.TempDir(), "Cellar", "tokenboard", "0.4.0", "bin", "tokenboard"),
		Tag:        "v9.9.9",
		HTTPClient: &http.Client{Transport: refusingTransport{t: t}},
		Stderr:     func(string) {},
	})
	if err != nil {
		t.Fatalf("Run returned error for a pinned package-manager target: %v", err)
	}
	if result.ManagedBy != PackageManagerHomebrew || result.Updated {
		t.Fatalf("pinned run was not refused: %+v", result)
	}
}

// An explicit target handed in as a shim must be classified by the file
// behind the link: Homebrew's opt links and Scoop's current junctions are how
// those installs are normally reached.
func TestRunResolvesASymlinkedTargetBeforeClassifying(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation needs privileges on windows CI")
	}
	SetCurrentVersion("0.4.0")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	root := t.TempDir()
	keg := filepath.Join(root, "Cellar", "tokenboard", "0.4.0", "bin")
	if err := os.MkdirAll(keg, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(keg, "tokenboard"), []byte("stub"), 0o755); err != nil {
		t.Fatal(err)
	}
	opt := filepath.Join(root, "opt")
	if err := os.MkdirAll(opt, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(root, "Cellar", "tokenboard", "0.4.0"), filepath.Join(opt, "tokenboard")); err != nil {
		t.Fatal(err)
	}

	result, err := Run(Input{
		Target:     filepath.Join(opt, "tokenboard", "bin", "tokenboard"),
		HTTPClient: &http.Client{Transport: refusingTransport{t: t}},
		Stderr:     func(string) {},
	})
	if err != nil {
		t.Fatalf("Run returned error: %v", err)
	}
	if result.ManagedBy != PackageManagerHomebrew {
		t.Fatalf("ManagedBy = %q, want homebrew", result.ManagedBy)
	}
}

// The managed refusal outranks release-configuration errors: a bad repo in
// the environment must not mask the answer the operator needs.
func TestRunRefusesAPackageManagerTargetEvenWithABadRepo(t *testing.T) {
	SetCurrentVersion("0.4.0")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := Run(Input{
		Target:     filepath.Join(t.TempDir(), "Cellar", "tokenboard", "0.4.0", "bin", "tokenboard"),
		Repo:       "not a repo",
		HTTPClient: &http.Client{Transport: refusingTransport{t: t}},
		Stderr:     func(string) {},
	})
	if err != nil {
		t.Fatalf("Run returned error instead of the managed refusal: %v", err)
	}
	if result.ManagedBy != PackageManagerHomebrew {
		t.Fatalf("ManagedBy = %q, want homebrew", result.ManagedBy)
	}
}

// A binary built without a version stamp reports "dev" rather than dropping
// the field: the JSON payload keeps a non-empty version for every build.
func TestRunReportsDevForAnUnstampedPackageManagerInstall(t *testing.T) {
	SetCurrentVersion("dev")
	t.Cleanup(func() { SetCurrentVersion("dev") })

	result, err := Run(Input{
		Target:     filepath.Join(t.TempDir(), "Cellar", "tokenboard", "dev", "bin", "tokenboard"),
		HTTPClient: &http.Client{Transport: refusingTransport{t: t}},
		Stderr:     func(string) {},
	})
	if err != nil {
		t.Fatalf("Run returned error: %v", err)
	}
	if result.Version != "dev" {
		t.Fatalf("Version = %q, want dev", result.Version)
	}
}
