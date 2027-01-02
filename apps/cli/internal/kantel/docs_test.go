package kantel

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// What the docs say to type has to work, and by the name that help and every other page call it: an older spelling still
// runs, but someone who looks it up finds nothing.

// docsPages is where the public docs' pages are. generatedPage, among them, is made from the command table itself.
const (
	docsPages     = "../../../../docs/site/src/content/docs"
	generatedPage = "tools/cli-reference.md"
	// commandsPage has a table of the commands, each without the program's name.
	commandsPage = "tools/cli.md"
)

// hiddenCommands are ones the help leaves out, as other programs run them, which the docs say so of.
var hiddenCommands = []string{"ssh-proxy"}

// olderSpellings are the ones the docs name only to say that they still work.
var olderSpellings = []string{"kantel sandbox create", "kantel sandbox get"}

var (
	codeSpan = regexp.MustCompile("`([^`]+)`")
	// programAt is where a command line of either program starts in a line of code.
	programAt = regexp.MustCompile(`(?:^|[\s($|;"'])(kantel(?:-admin)?) ([a-z].*)`)
	// shellEnds is where a command of a line of code ends: a comment, a pipe, the next command.
	shellEnds = regexp.MustCompile(`\s#.*|\s*(?:\||&&|;|\)).*`)
	// commandWord is a command's first word. Another, such as egress: in what the proxy answers, is in a program's output.
	commandWord = regexp.MustCompile(`^[a-z][a-z-]*$`)
)

// documented is a command line in the docs and where it is.
type documented struct {
	at, program string
	words       []string
}

func (d documented) String() string { return d.program + " " + strings.Join(d.words, " ") }

// commandsInPage is every command line in a page's code: in a block of shell lines, or between backticks in its text.
func commandsInPage(page, text string) []documented {
	var found []documented
	// read takes a command line out of code. In a table a | is written \|, and there separates a command's options.
	read := func(line int, code string) {
		code = strings.ReplaceAll(code, `\|`, " ")
		for {
			at := programAt.FindStringSubmatch(code)
			if at == nil {
				return
			}
			words := strings.Fields(strings.NewReplacer("[", " ", "]", " ").Replace(shellEnds.ReplaceAllString(at[2], "")))
			if commandWord.MatchString(words[0]) && !slices.Contains(notCommands, words[0]) {
				found = append(found, documented{fmt.Sprintf("%s:%d", page, line), at[1], words})
			}
			code = at[2]
		}
	}
	block, section := "", ""
	for i, line := range strings.Split(text, "\n") {
		fence, isFence := strings.CutPrefix(strings.TrimSpace(line), "```")
		switch {
		case isFence && block == "":
			block = "```" + fence
		case isFence:
			block = ""
		case block == "```sh" || block == "```bash":
			read(i+1, line)
		case block != "":
		default:
			if strings.HasPrefix(line, "## ") {
				section = line
			}
			for _, span := range codeSpan.FindAllStringSubmatch(line, -1) {
				if page == commandsPage && section == "## Commands" && strings.HasPrefix(line, "| ") && !strings.HasPrefix(span[1], "kantel ") {
					read(i+1, "kantel "+span[1])
				} else {
					read(i+1, span[1])
				}
			}
		}
	}
	return found
}

// wrongIn is what is wrong with a command line in the docs, or "".
func wrongIn(t *testing.T, d documented) string {
	t.Helper()
	p := programs[d.program]
	var command *cli.Command
	for _, c := range p.Commands() {
		if name := strings.Fields(c.Name); len(name) <= len(d.words) && slices.Equal(name, d.words[:len(name)]) &&
			(!c.Hidden || slices.Contains(hiddenCommands, c.Name)) &&
			(command == nil || len(c.Name) > len(command.Name)) {
			command = c
		}
	}
	if command == nil {
		if group := slices.ContainsFunc(p.Groups, func(g cli.Group) bool { return g.Name == d.words[0] }); group && len(d.words) == 1 {
			return ""
		}
		for n := min(3, len(d.words)); n > 0; n-- {
			if c := commandCalled(p, d.words[:n]); c != nil {
				return "its command goes by another name: say " + d.program + " " + c.Name
			}
		}
		return "there is no such command"
	}
	for _, word := range d.words[len(strings.Fields(command.Name)):] {
		if word == "--" {
			break
		}
		if !strings.HasPrefix(word, "--") {
			continue
		}
		switch flag := flagOf(p, command, word); {
		case flag == nil && word != "--help" && word != "--…":
			return word + " is no flag of it"
		case flag != nil && flag.Hidden:
			return word + " is hidden from its help"
		}
	}
	return ""
}

func TestTheDocsCommandsAreKantels(t *testing.T) {
	checked := map[string]bool{}
	err := filepath.WalkDir(docsPages, func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() || filepath.Ext(path) != ".md" {
			return err
		}
		page, _ := filepath.Rel(docsPages, path)
		if page == generatedPage {
			return nil
		}
		text, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, d := range commandsInPage(page, string(text)) {
			checked[d.String()] = true
			if slices.Contains(olderSpellings, d.String()) {
				continue
			}
			if wrong := wrongIn(t, d); wrong != "" {
				t.Errorf("%s says %q: %s", d.at, d, wrong)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range append([]string{"kantel hosts add my-laptop", "kantel new --name first", "kantel port expose <sandbox> <port>"}, olderSpellings...) {
		if !checked[want] {
			t.Errorf("%q wasn't found, so the pages aren't read as they should be", want)
		}
	}
}
