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
