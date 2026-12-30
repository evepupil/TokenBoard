package pricing

// Structural guard (review round 2 P3-1, hardened per round 3): the in-process
// prepare memo is keyed on the caller's clock value, and the production shape
// is "providers never pass Now". TestPrepareMemoHitsWithoutAnInjectedNow only
// pins the key shape inside this package — a provider injecting
// `Now: time.Now()` would split the round's key per call and silently kill F4
// while every memo test stayed green. This test walks the WHOLE module (not a
// hand-listed file set, which round 3 proved blind to a fifth call site), and
// requires each Prepare argument to be an inline `pricing.PrepareInput`
// composite literal — the round-3 B2 shape (build the input, set .Now, call)
// fails as "not an inline literal", and any NEW production site fails the
// exact-site-count assertion. Style follows the repo's other structural guards
// (cmd/tokenboard/main_test.go, ccusagetool/import_test.go).

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// productionPrepareSites is the COMPLETE expected set of non-test
// pricing.Prepare call sites, as "relative/file.go#Nth-call". Adding a call in
// production (any file) or moving one requires updating this list AND keeps
// the Now/literal checks.
var productionPrepareSites = []string{
	"internal/collect/providers/ccusagetool/ccusagetool.go",
	"internal/collect/providers/claudecode/native.go",
	"internal/collect/providers/codex/provider.go",
	"internal/collect/providers/deepseekharness/deepseekharness.go",
}

func TestProductionPrepareCallsAreInlineLiteralsWithoutNow(t *testing.T) {
	moduleRoot := filepath.Join("..", "..")
	var found []string
	err := filepath.WalkDir(moduleRoot, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() {
			if entry.Name() == "testdata" || entry.Name() == "goldens" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		source, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		// Cheap pre-filter before parsing.
		if !strings.Contains(string(source), "pricing.Prepare(") {
			return nil
		}
		fileSet := token.NewFileSet()
		parsed, err := parser.ParseFile(fileSet, path, source, 0)
		if err != nil {
			return err
		}
		ast.Inspect(parsed, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Prepare" {
				return true
			}
			if pkgIdent, ok := sel.X.(*ast.Ident); !ok || pkgIdent.Name != "pricing" {
				return true
			}
			rel, relErr := filepath.Rel(moduleRoot, path)
			if relErr != nil {
				t.Errorf("rel path for %s: %v", path, relErr)
				return true
			}
			found = append(found, filepath.ToSlash(rel))
			if len(call.Args) != 1 {
				t.Errorf("%s: pricing.Prepare takes %d args, want 1", rel, len(call.Args))
				return true
			}
			literal, ok := call.Args[0].(*ast.CompositeLit)
			if !ok {
				t.Errorf("%s: pricing.Prepare argument must be an inline pricing.PrepareInput composite literal — "+
					"a prebuilt input (input := ...; input.Now = ...; Prepare(input)) hides Now: from this guard", rel)
				return true
			}
			if typeIdent, ok := literal.Type.(*ast.SelectorExpr); !ok || typeIdent.Sel.Name != "PrepareInput" {
				t.Errorf("%s: pricing.Prepare argument type is not pricing.PrepareInput", rel)
				return true
			}
			for _, elt := range literal.Elts {
				keyValue, ok := elt.(*ast.KeyValueExpr)
				if !ok {
					continue
				}
				if key, ok := keyValue.Key.(*ast.Ident); ok && key.Name == "Now" {
					t.Errorf("%s: pricing.Prepare passes Now: — the production memo shape must stay Now-free (tests may inject)", rel)
				}
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("walk module: %v", err)
	}
	sort.Strings(found)
	want := append([]string{}, productionPrepareSites...)
	sort.Strings(want)
	if strings.Join(found, "\n") != strings.Join(want, "\n") {
		t.Fatalf("pricing.Prepare production sites =\n%s\nwant exactly\n%s\n(a new or moved call site must be listed here AND stays bound by the literal/Now rules)",
			strings.Join(found, "\n"), strings.Join(want, "\n"))
	}
}
