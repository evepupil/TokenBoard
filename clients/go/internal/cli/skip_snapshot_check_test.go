package cli

import (
	"os"
	"testing"
)

// The switch is opt-in and takes exactly "1": any other value keeps the /check
// pre-filter, so a stray env value can never change delivery behaviour by accident.
func TestSkipSnapshotCheckEnv(t *testing.T) {
	t.Setenv("TOKENBOARD_SKIP_SNAPSHOT_CHECK", "1")
	if !skipSnapshotCheckEnv(Env(os.Getenv)) {
		t.Fatal(`"1" must enable the switch`)
	}
	for _, value := range []string{"", "0", "true", "yes", " 1"} {
		t.Setenv("TOKENBOARD_SKIP_SNAPSHOT_CHECK", value)
		if skipSnapshotCheckEnv(Env(os.Getenv)) {
			t.Fatalf("%q must keep the /check pre-filter", value)
		}
	}
}

// The config constructor is the only place the switch reaches the uploader; a test
// of the helper and a test of the uploader each left this wiring unguarded (deleting
// the field kept everything green).
func TestUploadConfigCarriesSkipSnapshotCheck(t *testing.T) {
	options := Options{Endpoint: "https://tokenboard.example.com/api/v1/ingest", UploadToken: "tb_test_token"}
	t.Setenv("TOKENBOARD_SKIP_SNAPSHOT_CHECK", "1")
	if !uploadConfigFor(options, Env(os.Getenv)).SkipSnapshotCheck {
		t.Fatal(`the config must carry the env switch ("1")`)
	}
	t.Setenv("TOKENBOARD_SKIP_SNAPSHOT_CHECK", "0")
	if uploadConfigFor(options, Env(os.Getenv)).SkipSnapshotCheck {
		t.Fatal("the config must keep /check without the exact opt-in")
	}
}

// uploadConfigFor wires the binary's own identity into the upload: the version stamped at
// build time and the install type the skill records in its config. An unrecognised type is
// dropped rather than sent.
func TestUploadConfigCarriesClientIdentity(t *testing.T) {
	// Pin a distinctive version for the duration of the test: comparing against Version
	// while it holds the "dev" default would pass for a hardcoded "dev" too.
	previous := Version
	Version = "9.9.9-test"
	defer func() { Version = previous }()
	options := Options{Endpoint: "https://tokenboard.example.com/api/v1/ingest", UploadToken: "tb_test_token"}
	t.Setenv("TOKENBOARD_CLIENT_TYPE", "binary")
	config := uploadConfigFor(options, Env(os.Getenv))
	if config.ClientVersion != "9.9.9-test" {
		t.Fatalf("ClientVersion = %q, want 9.9.9-test", config.ClientVersion)
	}
	if config.ClientType != "binary" {
		t.Fatalf("ClientType = %q, want binary", config.ClientType)
	}
	t.Setenv("TOKENBOARD_CLIENT_TYPE", "cargo")
	if got := uploadConfigFor(options, Env(os.Getenv)).ClientType; got != "" {
		t.Fatalf("ClientType = %q, want empty for an unknown install type", got)
	}
}
