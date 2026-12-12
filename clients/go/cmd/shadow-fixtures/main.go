// Command shadow-fixtures writes a self-contained home tree for each collector
// source that reads local files, so `tokenboard shadow` can run in CI without
// touching a real user's data.
//
// The writers live in internal/fixtures: the Go-only preview golden test uses
// the same corpus directly (issue #59 stage 2), so this command is a thin CLI
// over that package.
//
// Usage:
//
//	go run ./cmd/shadow-fixtures -root /tmp/fixtures > env.sh
//	. /tmp/fixtures/env.sh
//	tokenboard shadow --source pi
package main

import (
	"flag"
	"fmt"
	"os"
	"strings"

	"github.com/MisonL/TokenBoard/clients/go/internal/fixtures"
)

func main() {
	root := flag.String("root", "", "directory to write the six file-source fixtures under")
	antigravityRoot := flag.String("antigravity-root", "", "directory to write the antigravity-cli fixture under (the .gemini/antigravity-cli directory)")
	format := flag.String("format", "shell", `output format: "shell" (export lines) or "env" (NAME=value, for $GITHUB_ENV)`)
	flag.Parse()
	if strings.TrimSpace(*root) == "" && strings.TrimSpace(*antigravityRoot) == "" {
		fmt.Fprintln(os.Stderr, "usage: shadow-fixtures [-root <dir>] [-antigravity-root <dir>]")
		os.Exit(2)
	}
	if *format != "shell" && *format != "env" {
		fmt.Fprintf(os.Stderr, "unknown -format %q\n", *format)
		os.Exit(2)
	}

	var assignments []fixtures.Assignment
	if *root != "" {
		written, err := fixtures.Write(*root)
		if err != nil {
			fmt.Fprintln(os.Stderr, "shadow-fixtures:", err)
			os.Exit(1)
		}
		assignments = written
	}
	if *antigravityRoot != "" {
		// The conversations directory resolves under HOME for both
		// implementations, so this writer only lays out files; the shadow step
		// supplies the HOME override.
		if err := fixtures.WriteAntigravityCLI(*antigravityRoot); err != nil {
			fmt.Fprintln(os.Stderr, "shadow-fixtures:", err)
			os.Exit(1)
		}
	}

	var out strings.Builder
	for _, assignment := range assignments {
		switch *format {
		case "shell":
			fmt.Fprintf(&out, "export %s=%q\n", assignment.Name, assignment.Value)
		case "env":
			fmt.Fprintf(&out, "%s=%s\n", assignment.Name, assignment.Value)
		}
	}
	fmt.Print(out.String())
}
