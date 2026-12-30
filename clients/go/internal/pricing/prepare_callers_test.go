package pricing

// Structural guard (review round 2, P3-1): the in-process prepare memo is
// keyed on the caller's clock value, and the production shape is "providers
// never pass Now". TestPrepareMemoHitsWithoutAnInjectedNow only pins the KEY
// SHAPE inside this package — if a provider later starts injecting
// `Now: time.Now()`, every memo test here stays green while the real round
// silently re-splits its key per call and F4 dies. This test reads the four
// production Prepare call sites from source, in the style of the repo's other
// structural guards (cmd/tokenboard/main_test.go, ccusagetool/import_test.go).

import (
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"testing"
)

// productionPrepareSites lists every non-test caller of pricing.Prepare. The
// test fails on a MISSING site (call moved to a new file: re-enumerate here)
// as well as on a Now: field.
var productionPrepareSites = []string{
	filepath.Join("..", "..", "internal", "collect", "providers", "claudecode", "native.go"),
	filepath.Join("..", "..", "internal", "collect", "providers", "codex", "provider.go"),
	filepath.Join("..", "..", "internal", "collect", "providers", "deepseekharness", "deepseekharness.go"),
	filepath.Join("..", "..", "internal", "collect", "providers", "ccusagetool", "ccusagetool.go"),
}

func TestProductionPrepareCallsNeverPassNow(t *testing.T) {
	for _, path := range productionPrepareSites {
		source, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v (if Prepare moved to a new file, re-enumerate productionPrepareSites)", path, err)
		}
		fileSet := token.NewFileSet()
		parsed, err := parser.ParseFile(fileSet, path, source, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", path, err)
		}
		found := 0
		ast.Inspect(parsed, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "Prepare" {
				return true
			}
			pkgIdent, ok := sel.X.(*ast.Ident)
			if !ok || pkgIdent.Name != "pricing" {
				return true
			}
			found++
			for _, arg := range call.Args {
				literal, ok := arg.(*ast.CompositeLit)
				if !ok {
					continue
				}
				for _, elt := range literal.Elts {
					keyValue, ok := elt.(*ast.KeyValueExpr)
					if !ok {
						continue
					}
					key, ok := keyValue.Key.(*ast.Ident)
					if ok && key.Name == "Now" {
						t.Errorf("%s: pricing.Prepare passes Now: — the production memo shape must stay Now-free (tests may inject)", path)
					}
				}
			}
			return true
		})
		if found == 0 {
			t.Fatalf("%s: no pricing.Prepare call found (if Prepare moved, re-enumerate productionPrepareSites)", path)
		}
	}
}
