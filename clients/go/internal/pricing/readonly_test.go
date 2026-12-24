package pricing

import (
	"errors"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// ReadOnlyPrepare is the seam the stage-1 routing detection needs: it must see
// the directory the round is billed from - the same overrides, exact-only set
// and resolved scope Prepare produces - without writing any file, because
// `tokenboard routing-status` is a read-only command. These tests pin both
// halves: parity with Prepare on a dynamic catalogue plus an explicit config,
// and zero filesystem effects.

// TestReadOnlyPrepareMatchesPrepare proves the read-only entry computes with
// the same code Prepare uses, by seeding a real dynamic catalogue cache through
// Prepare and then resolving the same scope through both entries.
func TestReadOnlyPrepareMatchesPrepare(t *testing.T) {
	explicit := map[string]any{
		"defaults": map[string]any{
			"mode": "calculate",
			"pricingOverrides": map[string]any{
				"tb-readonly-only-model": map[string]any{"inputCostPerToken": 0.001},
			},
		},
	}
	explicitPath := filepath.Join(t.TempDir(), "explicit.json")
	writeJSONFile(t, explicitPath, explicit)

	// router-auto has no version digit, so the catalogue layer marks it
	// exact-only; a mismatched exact-only set is the cheapest observable drift
	// between the two entries.
	stateDir := filepath.Join(t.TempDir(), "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatalf("mkdir state: %v", err)
	}
	fetcher := func(*http.Request) (*http.Response, error) {
		return jsonResponse(t, cataloguePage([]map[string]any{
			modelRow("gpt-6-astra", nil),
			modelRow("router-auto", nil),
		}, nil), nil), nil
	}
	now := time.Now()
	prepared := mustPrepare(t, PrepareInput{
		Endpoint:       "https://tokenboard.example",
		StateDir:       stateDir,
		ExplicitConfig: explicitPath,
		Fetcher:        fetcher,
		Stderr:         func(string) {},
		Now:            now,
	})

	// The cache Prepare just wrote is the dynamic catalogue ReadOnlyPrepare
	// reads: same endpoint, same explicit config, no fetcher of its own.
	readOnly, err := ReadOnlyPrepare(ReadOnlyPrepareInput{
		Endpoint:       "https://tokenboard.example",
		StateDir:       stateDir,
		ExplicitConfig: explicitPath,
		Now:            now,
	})
	if err != nil {
		t.Fatalf("ReadOnlyPrepare: %v", err)
	}

	if readOnly.Catalogue.Source != "cache" {
		t.Fatalf("ReadOnlyPrepare source = %q, want the seeded cache", readOnly.Catalogue.Source)
	}
	if !reflect.DeepEqual(readOnly.MergedPricingOverrides, prepared.MergedPricingOverrides) {
		t.Fatal("MergedPricingOverrides differs between ReadOnlyPrepare and Prepare")
	}
	if !reflect.DeepEqual(readOnly.CatalogueExactOnlyModelIDs, prepared.CatalogueExactOnlyModelIDs) {
		t.Fatalf("CatalogueExactOnlyModelIDs = %v, want Prepare's %v",
			readOnly.CatalogueExactOnlyModelIDs, prepared.CatalogueExactOnlyModelIDs)
	}
	if !readOnly.CatalogueExactOnlyModelIDs["router-auto"] {
		t.Fatalf("CatalogueExactOnlyModelIDs lost the exact-only row: %v", readOnly.CatalogueExactOnlyModelIDs)
	}
	if !reflect.DeepEqual(readOnly.CoveredModelIDs, prepared.CoveredModelIDs) {
		t.Fatal("CoveredModelIDs differs between ReadOnlyPrepare and Prepare")
	}

	// The scope a claude report resolves must be identical: these are the
	// rates and the mode the round actually bills with.
	scopeWant := prepared.ResolveScope(Scope{Agent: "claude", Report: "daily"})
	scopeGot := readOnly.ResolveScope(Scope{Agent: "claude", Report: "daily"})
	if !reflect.DeepEqual(scopeGot.Overrides, scopeWant.Overrides) {
		t.Fatal("ResolveScope.Overrides differs between ReadOnlyPrepare and Prepare")
	}
	if scopeGot.Mode != scopeWant.Mode {
		t.Fatalf("ResolveScope.Mode = %q, want %q", scopeGot.Mode, scopeWant.Mode)
	}
	if _, ok := scopeGot.Overrides["tb-readonly-only-model"]; !ok {
		t.Fatalf("the explicit config's model is missing from the resolved scope: %v", scopeGot.Overrides)
	}
	if _, ok := scopeGot.Overrides["gpt-6-astra"]; !ok {
		t.Fatal("the dynamic catalogue's model is missing from the resolved scope")
	}
}

// TestReadOnlyPrepareWritesNothing pins the read half of the contract: on a
// state directory that does not exist, ReadOnlyPrepare neither creates it nor
// writes the bundled or dynamic ccusage config, the cache or any temp file.
func TestReadOnlyPrepareWritesNothing(t *testing.T) {
	explicitPath := filepath.Join(t.TempDir(), "explicit.json")
	writeJSONFile(t, explicitPath, map[string]any{
		"defaults": map[string]any{
			"pricingOverrides": map[string]any{
				"tb-readonly-only-model": map[string]any{"inputCostPerToken": 0.001},
			},
		},
	})
	parent := t.TempDir()
	stateDir := filepath.Join(parent, "state")

	readOnly, err := ReadOnlyPrepare(ReadOnlyPrepareInput{
		StateDir:       stateDir,
		ExplicitConfig: explicitPath,
		Now:            time.Now(),
	})
	if err != nil {
		t.Fatalf("ReadOnlyPrepare: %v", err)
	}
	if _, statErr := os.Stat(stateDir); !errors.Is(statErr, fs.ErrNotExist) {
		t.Fatalf("ReadOnlyPrepare created %s (stat error %v)", stateDir, statErr)
	}
	entries, readErr := os.ReadDir(parent)
	if readErr != nil {
		t.Fatalf("read %s: %v", parent, readErr)
	}
	if len(entries) != 0 {
		t.Fatalf("ReadOnlyPrepare wrote entries under %s: %v", parent, entries)
	}
	if readOnly.ConfigPath != "" {
		t.Fatalf("ConfigPath = %q, want empty: nothing was materialized", readOnly.ConfigPath)
	}
}
