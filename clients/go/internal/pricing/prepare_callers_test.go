package pricing

// Structural guard (round 2 P3-1, module-wide per round 3, calibrated per
// round 4 N4/N3): the in-process prepare memo is keyed on the caller's clock
// value, and the production shape is "providers never pass Now". A provider
// that started injecting `Now: time.Now()` would split the round's memo key
// per call and silently kill F4 while every memo test stayed green; this test
// walks the WHOLE module and flags the Now-bearing shapes it can see.
//
// What it catches:
//   - an inline pricing.PrepareInput literal carrying a Now: key;
//   - a prebuilt input (p := pricing.PrepareInput{...}; p.Now = ...;
//     pricing.Prepare(p)) where the .Now assignment sits in the same function.
//
// What it deliberately does NOT catch — this is a REMINDER guard, not a hard
// gate (round 4 N3, measured bypasses): an aliased import (tp "…/internal/
// pricing"; tp.Prepare(tp.PrepareInput{Now: …})), a same-package bare
// Prepare(PrepareInput{…}), and a function value (f := pricing.Prepare) all
// evade name-based matching, and a prebuilt input built in a different
// function evades the .Now scan. Tightening past this turns into an import
// graph; the cheap property we want is that the known sites and the
// guard's own file stay under review when someone touches them.
// Legitimate prebuilt inputs WITHOUT Now stay green (cmd/parity and
// cmd/bench-collect style): needing a conditional or staged input is not a
// violation — passing Now is. If a future production site genuinely needs a
// non-inline input, no guard change is required; if it needs Now, that is the
// F4 regression this guard exists to point at.
//
// The exact production SITE SET is also pinned: adding a new pricing.Prepare
// call anywhere fails the set comparison and forces the author (and review)
// to see the memo-shape rule. Style follows the repo's other source-scanning
// guards (cmd/tokenboard/main_test.go, ccusagetool/import_test.go).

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

// productionPrepareSites is the complete expected set of non-test
// pricing.Prepare call sites, one entry PER CALL (a file holding two calls
// appears twice). Adding, removing, or moving a call site must update this
// list AND keeps the Now rules above.
var productionPrepareSites = []string{
	"internal/cli/cli.go",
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
		if !strings.Contains(string(source), "pricing.Prepare(") {
			return nil
		}
		fileSet := token.NewFileSet()
		parsed, err := parser.ParseFile(fileSet, path, source, 0)
		if err != nil {
			return err
		}
		rel, relErr := filepath.Rel(moduleRoot, path)
		if relErr != nil {
			t.Errorf("rel path for %s: %v", path, relErr)
			return nil
		}
		rel = filepath.ToSlash(rel)
		inspectPrepareCalls(parsed, func(call *ast.CallExpr, enclosing *ast.FuncDecl) {
			found = append(found, rel)
			if len(call.Args) != 1 {
				t.Errorf("%s: pricing.Prepare takes %d args, want 1", rel, len(call.Args))
				return
			}
			switch arg := call.Args[0].(type) {
			case *ast.CompositeLit:
				if typeIdent, ok := arg.Type.(*ast.SelectorExpr); !ok || typeIdent.Sel.Name != "PrepareInput" {
					t.Errorf("%s: pricing.Prepare argument type is not pricing.PrepareInput", rel)
					return
				}
				for _, elt := range arg.Elts {
					keyValue, ok := elt.(*ast.KeyValueExpr)
					if !ok {
						continue
					}
					if key, ok := keyValue.Key.(*ast.Ident); ok && key.Name == "Now" {
						t.Errorf("%s: pricing.Prepare passes Now: — the production memo shape must stay Now-free (tests may inject)", rel)
					}
				}
			case *ast.Ident:
				// Prebuilt input (legitimate without Now — round-4 N4). Only
				// a same-function `argName.Now = ...` assignment trips it.
				if enclosing == nil {
					return
				}
				ast.Inspect(enclosing, func(node ast.Node) bool {
					assign, ok := node.(*ast.AssignStmt)
					if !ok || len(assign.Lhs) != 1 {
						return true
					}
					target, ok := assign.Lhs[0].(*ast.SelectorExpr)
					if !ok {
						return true
					}
					base, ok := target.X.(*ast.Ident)
					if !ok || base.Name != arg.Name {
						return true
					}
					if target.Sel.Name == "Now" {
						t.Errorf("%s: the pricing.Prepare argument %s has %s.Now assigned in this function — "+
							"the production memo shape must stay Now-free (tests may inject)", rel, arg.Name, arg.Name)
					}
					return true
				})
			}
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
		t.Fatalf("pricing.Prepare production sites =\n%s\nwant exactly\n%s\n(a new or moved call site must be listed here AND stays bound by the Now rules)",
			strings.Join(found, "\n"), strings.Join(want, "\n"))
	}
}

// inspectPrepareCalls visits every pricing.Prepare(...) call in the file and
// hands the visitor the enclosing function (nil at package level) so the
// prebuilt-input .Now scan stays function-local.
func inspectPrepareCalls(parsed *ast.File, visit func(call *ast.CallExpr, enclosing *ast.FuncDecl)) {
	for _, decl := range parsed.Decls {
		fn, ok := decl.(*ast.FuncDecl)
		if ok {
			ast.Inspect(fn, func(node ast.Node) bool {
				if call := prepareCall(node); call != nil {
					visit(call, fn)
				}
				return true
			})
			continue
		}
		if gen, ok := decl.(*ast.GenDecl); ok {
			ast.Inspect(gen, func(node ast.Node) bool {
				if call := prepareCall(node); call != nil {
					visit(call, nil)
				}
				return true
			})
		}
	}
}

func prepareCall(node ast.Node) *ast.CallExpr {
	call, ok := node.(*ast.CallExpr)
	if !ok {
		return nil
	}
	sel, ok := call.Fun.(*ast.SelectorExpr)
	if !ok || sel.Sel.Name != "Prepare" {
		return nil
	}
	pkgIdent, ok := sel.X.(*ast.Ident)
	if !ok || pkgIdent.Name != "pricing" {
		return nil
	}
	return call
}
