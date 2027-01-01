package agent

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The README's table of where things are names files by hand: one renamed or removed since is caught here.
func TestReadmeNamesOnlyFilesThereAre(t *testing.T) {
	readme, err := os.ReadFile("../../README.md")
	if err != nil {
		t.Fatal(err)
	}
	_, table, _ := strings.Cut(string(readme), "## Where things are")
	table, _, _ = strings.Cut(table, "\n## ")
	named := 0
	for _, row := range strings.Split(table, "\n") {
		cells := strings.Split(row, "|")
		if len(cells) != 5 {
			continue
		}
		for i, dir := range []string{".", "../microvm"} {
			for _, file := range regexp.MustCompile("`([^`]+\\.go)`").FindAllStringSubmatch(cells[i+2], -1) {
				named++
				if _, err := os.Stat(filepath.Join(dir, file[1])); err != nil {
					t.Errorf("%s: %v", strings.TrimSpace(cells[1]), err)
				}
			}
		}
	}
	if named < 50 {
		t.Errorf("found only %d files in the table", named)
	}
}
