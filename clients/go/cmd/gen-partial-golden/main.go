// Command gen-partial-golden renders the cross-language partial-line golden: it feeds the case table
// in internal/collect/sessionscan/testdata/partial-golden-cases.txt through the *real* renderer
// (`sessionscan.RenderPartialLine`) and writes the exact lines that renderer produces today. Not a
// capture from a shipped build: no release through v0.10.0 prints this line yet (the tally and the
// renderer landed after that tag), so the golden pins the *shape*, and its first real producer ships
// with the next client release.
//
// The golden is consumed twice: `sessionscan`'s TestPartialLineGoldenMatchesFile keeps this file in
// step with the renderer, and `skills/tokenboard/scripts/skip-reasons.test.mjs` parses every line with
// the shipped watch. That second consumer is the point - the format is written by Go and matched by a
// hand-written regular expression in JavaScript, and before this golden a rename of the unit word on
// the Go side left both test suites green while pruning silently stopped being reported.
//
// Usage:
//
//	cd clients/go && go run ./cmd/gen-partial-golden -write
//	go test ./internal/collect/sessionscan -run TestPartialLineGolden -count=1
//
// Review the diff before committing: a changed golden means the skill parser has to change in the
// same commit.
package main

import (
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/MisonL/TokenBoard/clients/go/internal/fixtures"
)

const casesPath = "internal/collect/sessionscan/testdata/partial-golden-cases.txt"
const goldenPath = "internal/collect/sessionscan/testdata/partial-line-golden.txt"

func main() {
	write := flag.Bool("write", false, "write the golden file instead of printing it")
	cases := flag.String("cases", casesPath, "case table to render")
	out := flag.String("out", goldenPath, "golden file to write with -write")
	flag.Parse()

	lines, err := fixtures.RenderGoldenLines(*cases)
	if err != nil {
		fmt.Fprintln(os.Stderr, "gen-partial-golden:", err)
		os.Exit(1)
	}
	body := strings.Join(lines, "\n") + "\n"
	if !*write {
		fmt.Print(body)
		return
	}
	if err := os.WriteFile(*out, []byte(body), 0o644); err != nil {
		fmt.Fprintln(os.Stderr, "gen-partial-golden:", err)
		os.Exit(1)
	}
	fmt.Printf("wrote %d lines to %s\n", len(lines), *out)
}
