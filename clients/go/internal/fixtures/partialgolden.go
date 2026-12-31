package fixtures

import (
	"bufio"
	"fmt"
	"os"
	"strconv"
	"strings"

	"github.com/MisonL/TokenBoard/clients/go/internal/collect/sessionscan"
)

// RenderGoldenLines turns a case table into the exact partial lines the current renderer produces.
// It is the format contract, not a capture from a shipped build — see cmd/gen-partial-golden.
//
// The golden exists because the line format is a contract between two languages that each spell it
// out by hand: Go builds it in `sessionscan.RenderPartialLine`, `skills/tokenboard/scripts/sync.mjs`
// matches a regular expression. Nothing forces those two literals to agree, and the failure is
// silent - an unparseable line is not recorded as partial and (before the shell anchor) not even
// counted, so a pruned round reads `complete: true`. The generator is here so the *renderer* produces
// the golden rather than a person retyping it; the JavaScript side then has to keep parsing whatever
// Go actually emits.
//
// Case format, one per line, `#` starts a comment:
//
//	<slug>|<cut count>|<category>[,<category>...]
//
// Categories are members of `sessionscan.PartialCategoryWords`; the renderer orders them, so the
// input order is irrelevant and duplicate spellings of the same set still collapse.
func RenderGoldenLines(casesPath string) ([]string, error) {
	file, err := os.Open(casesPath)
	if err != nil {
		return nil, fmt.Errorf("open case table: %w", err)
	}
	defer file.Close()

	var lines []string
	scanner := bufio.NewScanner(file)
	for row := 0; scanner.Scan(); {
		row++
		text := strings.TrimSpace(scanner.Text())
		if text == "" || strings.HasPrefix(text, "#") {
			continue
		}
		parts := strings.Split(text, "|")
		if len(parts) != 3 {
			return nil, fmt.Errorf("case %d: want slug|count|categories, got %q", row, text)
		}
		count, err := strconv.Atoi(strings.TrimSpace(parts[1]))
		if err != nil || count <= 0 {
			return nil, fmt.Errorf("case %d: count must be a positive integer, got %q", row, parts[1])
		}
		categories := map[string]bool{}
		for _, category := range strings.Split(strings.TrimSpace(parts[2]), ",") {
			category = strings.TrimSpace(category)
			if category == "" {
				continue
			}
			if !knownPartialCategory(category) {
				return nil, fmt.Errorf("case %d: unknown category %q (PartialCategoryWords is the source)", row, category)
			}
			categories[category] = true
		}
		if len(categories) == 0 {
			return nil, fmt.Errorf("case %d: no categories listed", row)
		}
		line := sessionscan.RenderPartialLine(strings.TrimSpace(parts[0]), count, categories)
		if line == "" {
			return nil, fmt.Errorf("case %d: the renderer refused this case (is the slug a contract.Source member?)", row)
		}
		lines = append(lines, line)
	}
	if err := scanner.Err(); err != nil {
		return nil, fmt.Errorf("read case table: %w", err)
	}
	if len(lines) == 0 {
		return nil, fmt.Errorf("case table %s produced no lines", casesPath)
	}
	return lines, nil
}

func knownPartialCategory(category string) bool {
	for _, known := range sessionscan.PartialCategoryWords {
		if known == category {
			return true
		}
	}
	return false
}
