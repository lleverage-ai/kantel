package kantel

import (
	"context"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/admin"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// What kantel says to type has to work. These read every string in the two programs' source, help and advice alike, so a
// new one is checked without being listed anywhere: the commands and flags it names must exist, and a command it makes for
// someone to run, with a sandbox's ID in it, is run.

// made stands in for a value a text has only once it is printed, such as a sandbox's ID.
const made = "sbx_made"

// notCommands follow "kantel" where the program itself is meant. Any other word there has to be a command.
var notCommands = []string{"acts", "and", "at", "by", "command", "commands", "description", "entry", "exits", "follows", "for",
	"has", "in", "is", "on", "otherwise", "says", "sign-in", "skill", "starts", "to", "where", "yourself"}

var programs = map[string]*cli.Program{"kantel": Program(), "kantel-admin": admin.Program(admin.System{})}

// othersFlags are git's, gpg's and kantel-host's, which help names too, and --version, which both programs take alone.
var othersFlags = []string{"--hard", "--index", "--armor", "--export-secret-keys", "--tiers", "--isolate-runtime", "--version"}

// sources are the packages whose strings are read.
var sources = []string{".", "../admin", "../cli"}

// said is a string in the source, and where it is. refusal is whether it is what a command refuses with.
type said struct {
	at, text string
	refusal  bool
}

// saidIn is every string in a package's source, one put together with + or by commandFor as the one it makes.
func saidIn(t *testing.T, dir string) []said {
	t.Helper()
	files, _ := filepath.Glob(filepath.Join(dir, "*.go"))
	set := token.NewFileSet()
	var found []said
	refusals := map[ast.Node]bool{}
	var visit func(ast.Node) bool
	// textOf is a string expression's text. What can't be read is made, and looked through for strings of its own.
	var textOf func(ast.Expr) string
	textOf = func(e ast.Expr) string {
		switch e := e.(type) {
		case *ast.BasicLit:
			if s, err := strconv.Unquote(e.Value); err == nil && e.Kind == token.STRING {
				return s
			}
		case *ast.BinaryExpr:
			if e.Op == token.ADD {
				return textOf(e.X) + textOf(e.Y)
			}
		case *ast.CallExpr:
			if f, ok := e.Fun.(*ast.Ident); ok && f.Name == "ShellQuote" {
				return textOf(e.Args[0])
			}
			if parts := commandParts(e); parts != nil {
				words := make([]string, len(parts))
				for i, part := range parts {
					words[i] = textOf(part)
				}
				return strings.Join(words, " ")
			}
		}
		ast.Inspect(e, func(n ast.Node) bool { return n == e || visit(n) })
		return made
	}
	visit = func(n ast.Node) bool {
		switch e := n.(type) {
		case *ast.ImportSpec:
			return false
		case *ast.CallExpr:
			if f, ok := e.Fun.(*ast.SelectorExpr); ok && slices.Contains([]string{"Usage", "UsageHint", "Fail"}, f.Sel.Name) {
				for _, arg := range e.Args {
					refusals[arg] = true
				}
			}
			if commandParts(e) == nil {
				return true
			}
		case *ast.BasicLit, *ast.BinaryExpr:
		default:
			return true
		}
		at := set.Position(n.Pos())
		found = append(found, said{fmt.Sprintf("%s:%d", at.Filename, at.Line), textOf(n.(ast.Expr)), refusals[n]})
		return false
	}
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		parsed, err := parser.ParseFile(set, file, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(parsed, visit)
	}
	return found
}

// commandParts are the words of the command line a call makes: commandFor's, or those of whatNext's offer. Nil: another call.
func commandParts(call *ast.CallExpr) []ast.Expr {
	args := call.Args
	switch f := call.Fun.(type) {
	case *ast.Ident:
		if f.Name == "offer" {
			args = args[1:]
		} else if f.Name != "commandFor" {
			return nil
		}
	case *ast.SelectorExpr:
		if f.Sel.Name != "CommandFor" {
			return nil
		}
	default:
		return nil
	}
	parts := []ast.Expr{args[0]}
	if refs, ok := args[1].(*ast.CompositeLit); ok {
		parts = append(parts, refs.Elts...)
	} else {
		parts = append(parts, args[1])
	}
	return append(parts, args[2:]...)
}

var (
	// commandNamed is kantel and the words after it, where it is no path's and no contraction (isn't) follows.
	commandNamed = regexp.MustCompile("(?:^|[^\\w/.@-])(kantel(?:-admin)?) ([a-z][a-z-]*(?:(?:'s)?[^\\w'’][^\n]*)?)(?:\n|$)")
	flagNamed    = regexp.MustCompile("(?:^|[\\s(`])(--[a-z][a-z-]*)")
	plainWord    = regexp.MustCompile(`^[A-Za-z'’]+$`)
	// endOfLine is where a line of help was wrapped, and no indented line or paragraph follows.
	endOfLine = regexp.MustCompile(`([^\n])\n([^\s])`)
)

// mention is a command line in a text: its program, its command's words and what is given to it.
type mention struct {
	program     string
	name, given []string
}

func (m mention) String() string {
	return strings.Join(slices.Concat([]string{m.program}, m.name, m.given), " ")
}

func (m mention) command() *cli.Command { return commandCalled(programs[m.program], m.name) }

func commandCalled(p *cli.Program, words []string) *cli.Command {
	name := strings.Join(words, " ")
	if alias, ok := p.Aliases[name]; ok {
		name = alias
	}
	for _, c := range p.Commands() {
		if c.Name == name {
			return c
		}
	}
	return nil
}

// mentionsIn is every command line in text, each as far as the sentence it is in goes on: to a plain word that is no
// flag's value, or to punctuation.
func mentionsIn(text string) []mention {
	text = endOfLine.ReplaceAllString(text, "$1 $2")
	text = strings.NewReplacer("%s", made, "%d", "1", `"$id"`, made, "`", " ` ", `"`, ` " `).Replace(text)
	var found []mention
	for {
		at := commandNamed.FindStringSubmatchIndex(text)
		if at == nil {
			return found
		}
		program, rest := text[at[2]:at[3]], text[at[4]:at[5]]
		text = text[at[4]:]
		if m := mentionOf(program, strings.Fields(rest)); !slices.Contains(notCommands, m.name[0]) {
			found = append(found, m)
		}
	}
}

func mentionOf(program string, words []string) mention {
	p := programs[program]
	bare := make([]string, len(words))
	for i, word := range words {
		if bare[i] = strings.TrimSuffix(strings.TrimRight(word, ",;:.)"), "'s"); word == "." {
			bare[i] = word
		}
	}
	n := min(3, len(words))
	for n > 1 && commandCalled(p, bare[:n]) == nil {
		n--
	}
	group := slices.ContainsFunc(p.Groups, func(g cli.Group) bool { return g.Name == bare[0] })
	if n == 1 && len(words) > 1 && commandCalled(p, bare[:1]) == nil && group && bare[0] == words[0] {
		// The word after a group has to be one of its commands.
		n = 2
	}
	m := mention{program: program, name: bare[:n]}
	value := false
	for i := n; i < len(words) && bare[i-1] == words[i-1]; i++ {
		switch flag := flagOf(p, m.command(), bare[i]); {
		case value:
			value = false
		case strings.HasPrefix(bare[i], "-"):
			value = flag != nil && flag.Type == cli.String && !strings.Contains(bare[i], "=")
		case bare[i] == "" || strings.ContainsAny(bare[i][:1], "(`\"'") || plainWord.MatchString(bare[i]):
			return m
		}
		m.given = append(m.given, bare[i])
	}
	return m
}

func flagOf(p *cli.Program, c *cli.Command, word string) *cli.Flag {
	name, _, _ := strings.Cut(strings.TrimLeft(word, "-"), "=")
	flags := p.GlobalFlags
	if c != nil {
		flags = slices.Concat(flags, c.Flags)
	}
	for _, f := range flags {
		if strings.HasPrefix(word, "-") && (f.Name == name || f.Short == name || "no-"+f.Name == name) {
			return &f
		}
	}
	return nil
}

// nothingThere answers every request that there is no such thing, so a command run here ends at its first call and none
// leaves this machine.
type nothingThere struct{}

func (nothingThere) RoundTrip(*http.Request) (*http.Response, error) {
	w := httptest.NewRecorder()
	w.WriteHeader(http.StatusNotFound)
	_, _ = w.WriteString(`{"error":{"code":"not_found","message":"Nothing is there"}}`)
	return w.Result(), nil
}

// usageError is what the program says of words it can't take, or "".
func usageError(t *testing.T, program string, words []string) string {
	t.Helper()
	dir := t.TempDir()
	var stderr strings.Builder
	code := cli.Run(programs[program], words, &cli.IO{Stdout: io.Discard, Stderr: &stderr, Stdin: strings.NewReader(""),
		Env: cli.Env{"KANTEL_URL": "https://kantel.test", "KANTEL_API_KEY": "ksk_test"}, Home: dir, ConfigDir: dir, Cwd: dir,
		HTTP: &http.Client{Transport: nothingThere{}}, Now: time.Now, OpenURL: func(string) {},
		Sleep: func(context.Context, time.Duration) error { return nil }})
	if code != cli.ExitUsage {
		return ""
	}
	return strings.TrimSpace(stderr.String())
}

func TestCommandsKantelNamesWork(t *testing.T) {
	// Nothing on this machine is started by a command run here.
	t.Setenv("PATH", "")
	checked := map[string]bool{}
	for _, dir := range sources {
		for _, s := range saidIn(t, dir) {
			for _, m := range mentionsIn(s.text) {
				if checked[m.String()] {
					continue
				}
				checked[m.String()] = true
				for _, word := range m.given {
					if flag := flagOf(programs[m.program], m.command(), word); flag != nil && flag.Hidden {
						t.Errorf("%s says %q, whose %s is hidden from help", s.at, m, word)
					}
				}
				words := slices.Concat(m.name, m.given)
				// One with nothing made in it is only named, and kantel-admin's act on a machine: their help takes the
				// same flags.
				if m.program != "kantel" || !strings.Contains(strings.Join(m.given, " "), made) {
					if at := slices.Index(words, "--"); at >= 0 {
						words = words[:at]
					}
					words = append(words, "--help")
				}
				if wrong := usageError(t, m.program, words); wrong != "" {
					t.Errorf("%s says %q, which is a usage error: %s", s.at, m, wrong)
				}
			}
		}
	}
	for _, want := range []string{"kantel restart sbx_made --latest --yes", "kantel delete sbx_made --yes",
		"kantel attach sbx_made sbx_made", "kantel new --vcpus 8 --memory 16", "kantel-admin host add"} {
		if !checked[want] {
			t.Errorf("%q wasn't found, so the source isn't read as it should be", want)
		}
	}
}

func TestFlagsKantelNamesExist(t *testing.T) {
	// missing is the flags text names that neither commands nor one it names takes.
	missing := func(text string, commands []*cli.Command) []string {
		for _, m := range mentionsIn(text) {
			if c := m.command(); c != nil {
				commands = append(commands, c)
			}
		}
		var out []string
		for _, flag := range flagNamed.FindAllStringSubmatch(text, -1) {
			if !slices.Contains(othersFlags, flag[1]) && !slices.ContainsFunc(commands, func(c *cli.Command) bool {
				return flagOf(programs["kantel"], c, flag[1]) != nil || flagOf(programs["kantel-admin"], c, flag[1]) != nil
			}) {
				out = append(out, flag[1])
			}
		}
		return out
	}
	var every []*cli.Command
	for name, p := range programs {
		every = append(every, p.Commands()...)
		for _, c := range p.Commands() {
			texts := []string{c.Summary, c.Details}
			for _, f := range c.Flags {
				texts = append(texts, f.Description)
			}
			for _, text := range texts {
				if flags := missing(text, []*cli.Command{c}); len(flags) > 0 {
					t.Errorf("%s %s's help names %s, which it doesn't take: %q", name, c.Name, strings.Join(flags, ", "), text)
				}
			}
		}
	}
	for _, dir := range sources {
		for _, s := range saidIn(t, dir) {
			if flags := missing(s.text, every); s.refusal && len(flags) > 0 {
				t.Errorf("%s names %s, which no command takes: %q", s.at, strings.Join(flags, ", "), s.text)
			}
		}
	}
}
