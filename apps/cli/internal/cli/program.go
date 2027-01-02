// Package cli is what kantel and kantel-admin are built on: a table of commands, from which their help, their JSON
// description (help --json), their shell completion and their docs reference are all made, and the conventions they
// keep to: answers on stdout, everything else on stderr, the exit codes, --json errors,
// "did you mean", and colour only for a person at a terminal.
package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

// Arg is one of a command's arguments.
type Arg struct {
	Name     string
	Optional bool
	// Variadic takes the rest of the words.
	Variadic bool
	// Choices are the values it takes, where its name doesn't say them: for completion, and for the refusal without one.
	Choices []string
	// Secret is one whose value is never said again, as it lets in whoever has it.
	Secret bool
}

// Example is one of a command's examples: what it does, and the line to type.
type Example struct{ What, Line string }

// Command is one command.
type Command struct {
	// Name is its words, such as `snapshot save`.
	Name    string
	Summary string
	// Usage is its usage line, where its arguments say it badly, such as `env set <env> <NAME>[=<value>]`.
	Usage string
	// Hidden leaves it out of help: an older spelling, or the completion scripts' __complete.
	Hidden  bool
	Args    []Arg
	Flags   []Flag
	Details string
	// Rest is what it takes after --, such as exec's `command…`.
	Rest         string
	RestOptional bool
	Examples     []Example
	// PassesCode is whether, as it was typed, it exits with the code of a command it runs or follows; nil never does.
	PassesCode func(*Context) bool
	// Check says what is wrong with the line it was given that its table can't, before anything is asked or done; nil says
	// nothing.
	Check func(*Context) error
	// Meant is what was most likely meant by a line it can't take (an argument too many or missing, a flag it doesn't have),
	// as the lines to type: none where there is no telling. c has the line as far as it could be read.
	Meant func(c *Context) []Guess
	Run   func(*Context) error
}

// Section is a heading in the help and the commands under it.
type Section struct {
	Title    string
	Commands []*Command
}

// Group is a word that starts several commands, such as `snapshot`.
type Group struct{ Name, Summary string }

// Program is one command line.
type Program struct {
	Name    string
	Version string
	// Tagline follows the name and version at the top of the help.
	Tagline     string
	Sections    []Section
	Groups      []Group
	GlobalFlags []Flag
	// Everyday are the commands the help opens with, by name, the rest a flag away (help --all). None: it lists all.
	Everyday []string
	// Aliases are other names for commands: `ls` for `list`, `sandbox create` for `new`.
	Aliases map[string]string
	// GroupAliases are other names for groups: `sb` for `sandbox`.
	GroupAliases map[string]string
	// Deprecated are aliases kept for scripts, with what to use now, said on stderr each time.
	Deprecated map[string]string
	// Moved are commands by words they no longer have, or never had, with what to use: one or two words. They come before
	// any command or alias of the same words.
	Moved map[string]string
	// SubcommandAliases are other spellings of a subcommand's last word: `ls` for `list`, `rm` for `delete`.
	SubcommandAliases map[string]string
	// SandboxGroup is a group whose commands are top-level ones under another word (`sandbox` for new, list…).
	SandboxGroup string
	// Footer is the lines at the end of the main help.
	Footer []string
	// ExitCodes describe the exit codes, for help --json.
	ExitCodes map[int]string
	// Hint says what to do about one of Kantel's errors.
	Hint func(*api.Error) string
	// Complete answers the candidates for an argument, such as sandbox IDs, from Kantel; nil offers none.
	Complete func(c *Context, arg Arg) []Candidate
	// Instead are words people try that aren't commands, one or two of them, with what each most likely meant: the words of
	// commands or groups, such as ssh for shell, which what was typed after them is then put to. Two words may also be a
	// command and its first argument, such as `egress allow`, and count only once that command has refused the line.
	Instead map[string][]Guess
	// Before, when set, runs just before a command's Run, once its flags are parsed (c.Command, c.Parsed and c.JSON
	// are set), and After once the command has finished and any failure has been reported, with its exit code. After
	// runs only for a command that ran: not for help, --version, __complete or a usage mistake. They are for work around
	// every command, such as kantel's update check (started by Before, its notice printed by After). Neither may
	// write to stdout, and After must not keep the command waiting.
	Before func(c *Context)
	After  func(c *Context, code int)
}

// IO is what a run reads, writes and calls: the process's by default, a test's fakes otherwise.
type IO struct {
	Stdout, Stderr       io.Writer
	Stdin                io.Reader
	StdoutTTY, StderrTTY bool
	StdinTTY             bool
	// Columns is how wide the terminal stdout is, for help to wrap to: 0 where it isn't one.
	Columns              int
	Env                  Env
	Home, ConfigDir, Cwd string
	HTTP                 *http.Client
	Now                  func() time.Time
	Sleep                func(ctx context.Context, d time.Duration) error
	OpenURL              func(url string)
	// Self is this program's own path, for the agent setups and the self-update.
	Self string
	// notes keeps lines written at once, as when Ctrl+C is said to have been heard, from mixing, and guards spinning:
	// whether a spinner is on stderr's last line.
	notes    sync.Mutex
	spinning bool
}

// Context is what a command's Run gets.
type Context struct {
	Ctx     context.Context
	IO      *IO
	Program *Program
	Command *Command
	// JSON is --json: answers as JSON on stdout, a failure as JSON on stderr.
	JSON bool
	Args []string
	// Typed is Args as they were typed, whatever the program makes of them (a sandbox's name its ID).
	Typed  []string
	Rest   []string
	Parsed *Parsed
	// Style colours stdout's text, ErrStyle stderr's, each only at a terminal.
	Style, ErrStyle Styler
	// Values holds what a program keeps for one run, such as its settings and client.
	Values map[string]any
	// argv is what the command was given, as it was typed, and line the same with whose each word is.
	argv []string
	line Line
	// began is whether the command's Run started, so Program.After runs.
	began bool
}

// Arg is argument i, which the command's table says is there.
func (c *Context) Arg(i int) string {
	if i < len(c.Args) {
		return c.Args[i]
	}
	return ""
}

// Optional is argument i and whether it was given.
func (c *Context) Optional(i int) (string, bool) {
	if i < len(c.Args) {
		return c.Args[i], true
	}
	return "", false
}

// Str is a string flag's value and whether it was given.
func (c *Context) Str(name string) (string, bool) { return c.Parsed.Str(name) }

// StrOr is a string flag's value, or def.
func (c *Context) StrOr(name, def string) string {
	if v, ok := c.Parsed.Str(name); ok {
		return v
	}
	return def
}

// Bool is a boolean flag.
func (c *Context) Bool(name string) bool { return c.Parsed.Bool(name) }

// List is a repeatable flag's values.
func (c *Context) List(name string) []string { return c.Parsed.List(name) }

// AfterDashes is what was typed with a -- before the command it is to run, for one whose arguments but the last name what
// it runs in: kantel exec web -- ls -la. A flag of the program's own typed after that command, by its whole name, is read
// as the program's and so goes before the --, where a letter such as -d or -e stays with the command, whose it mostly is.
// It is false where there is no telling where the command starts: none was given before any --, or what comes before it has
// a mistake of its own, such as a mistyped flag, whose value would be taken for it.
func (c *Context) AfterDashes() (Line, bool) {
	at := c.commandAt()
	if at == len(c.argv) {
		return Line{}, false
	}
	if _, err := Parse(c.argv[:at], c.Program.flagsOf(c.Command)); err != nil {
		return Line{}, false
	}
	var own, command Line
	next := at
	for _, given := range c.Parsed.given {
		if given.from >= at && !given.letter {
			command = command.Then(c.line.part(next, given.from))
			own = own.Then(c.line.part(given.from, given.to))
			next = given.to
		}
	}
	command = command.Then(c.line.part(next, len(c.argv)))
	return Ours(c.Command.Name).Then(c.line.part(0, at), own, Ours("--"), command), true
}

// Out writes a line to stdout.
func (c *Context) Out(text string) { fmt.Fprintln(c.IO.Stdout, text) }

// Note writes a line to stderr, over a spinner there, which is drawn again under it.
func (c *Context) Note(text string) {
	c.IO.notes.Lock()
	defer c.IO.notes.Unlock()
	if c.IO.spinning {
		text = clearLine + text
	}
	fmt.Fprintln(c.IO.Stderr, text)
}

// Emit prints an answer: with --json the raw JSON Kantel sent (indented), or value as JSON when there is none; else
// human()'s text, if any.
func (c *Context) Emit(raw json.RawMessage, value any, human func() string) {
	if c.JSON {
		c.Out(IndentJSON(raw, value))
		return
	}
	if text := human(); text != "" {
		c.Out(text)
	}
}

// IndentJSON is raw indented two spaces, or value marshalled so when raw is empty.
func IndentJSON(raw json.RawMessage, value any) string {
	if len(raw) > 0 {
		var b bytes.Buffer
		if json.Indent(&b, raw, "", "  ") == nil {
			return b.String()
		}
	}
	return strings.TrimSuffix(string(Marshal(value, "  ")), "\n")
}

// Marshal is value as JSON as people and agents read it: `<`, `>` and `&` as they are, not escaped for HTML, and
// indented by indent when it isn't "".
func Marshal(value any, indent string) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if indent != "" {
		enc.SetIndent("", indent)
	}
	_ = enc.Encode(value)
	return bytes.TrimSuffix(b.Bytes(), []byte("\n"))
}

// Spin runs work behind a spinner on stderr, at a terminal only.
func (c *Context) Spin(text string, work func() error) error {
	spins := func(on bool) {
		c.IO.notes.Lock()
		defer c.IO.notes.Unlock()
		c.IO.spinning = on
	}
	spins(c.ErrStyle.On)
	defer spins(false)
	_, err := Spin(c.IO.Stderr, c.ErrStyle.On, text, func() (struct{}, error) { return struct{}{}, work() })
	return err
}

// Commands is every command, in the help's order.
func (p *Program) Commands() []*Command {
	var all []*Command
	for _, s := range p.Sections {
		all = append(all, s.Commands...)
	}
	return all
}

func (p *Program) byName(name string) *Command {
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

func (p *Program) group(name string) (Group, bool) {
	for _, g := range p.Groups {
		if g.Name == name {
			return g, true
		}
	}
	return Group{}, false
}

func (p *Program) flag(name string) *Flag { return findFlag(p.GlobalFlags, name) }

type resolution struct {
	kind    string // command, group, moved, unknown
	command *Command
	// named is where in what was resolved the command's own words are.
	named []int
	// argv is what its command is given, or the flags before a word that isn't a command, all there are where there is none.
	argv       []string
	deprecated string
	group      string
	unknown    string
	word       string
	moved      string
}

// wordsAt is where argv's first words are, at most this many: those that are no flag, nor a flag's value, before any --.
func (p *Program) wordsAt(argv []string, most int) []int {
	var words []int
	for i := 0; i < len(argv) && len(words) < most; i++ {
		token := argv[i]
		if token == "--" {
			break
		}
		if strings.HasPrefix(token, "-") && token != "-" {
			name := strings.TrimLeft(token, "-")
			if !strings.Contains(name, "=") {
				if f := p.flag(name); f != nil && f.Type == String {
					i++
				}
			}
			continue
		}
		words = append(words, i)
	}
	return words
}

// groupNamed is the group word is another name for (Program.GroupAliases), or word itself.
func (p *Program) groupNamed(word string) string {
	if group, ok := p.GroupAliases[word]; ok {
		return group
	}
	return word
}

// resolve finds the command argv names in its first one, two or three words (flags may come before them), and the
// rest of argv. The longest name wins: `env file rm` over `env file`, and `grant rm` over `grant`.
func (p *Program) resolve(argv []string) resolution {
	words := p.wordsAt(argv, 3)
	if len(words) == 0 {
		return resolution{kind: "unknown", argv: argv}
	}
	typed := argv[words[0]]
	if to, ok := p.Moved[typed]; ok && len(words) == 1 {
		return resolution{kind: "moved", word: typed, moved: to}
	}
	first := p.groupNamed(typed)
	second, pair := "", ""
	if len(words) > 1 {
		second = argv[words[1]]
		pair = first + " " + second
		if to, ok := p.Moved[pair]; ok {
			return resolution{kind: "moved", word: pair, moved: to}
		}
	}
	sub := func(prefix, word string) *Command {
		if c := p.byName(prefix + " " + word); c != nil {
			return c
		}
		if alias, ok := p.SubcommandAliases[word]; ok {
			return p.byName(prefix + " " + alias)
		}
		return nil
	}
	if len(words) > 2 {
		if c := sub(pair, argv[words[2]]); c != nil {
			return resolution{kind: "command", command: c, named: words, argv: without(argv, words...)}
		}
	}
	if single := p.byName(first); single != nil {
		if len(words) > 1 {
			if double := sub(first, second); double != nil {
				return resolution{kind: "command", command: double, named: words[:2], argv: without(argv, words[:2]...)}
			}
		}
		r := resolution{kind: "command", command: single, named: words[:1], argv: without(argv, words[0])}
		if _, ok := p.Deprecated[first]; ok {
			r.deprecated = first
		}
		return r
	}
	if _, ok := p.group(first); !ok {
		return resolution{kind: "unknown", argv: argv[:words[0]], word: typed}
	}
	if len(words) < 2 {
		return resolution{kind: "group", argv: without(argv, words[0]), group: first}
	}
	if c := sub(first, second); c != nil {
		return resolution{kind: "command", command: c, named: words[:2], argv: without(argv, words[:2]...)}
	}
	return resolution{kind: "group", argv: without(argv, words[0])[:words[1]-1], group: first, unknown: second}
}

// Run runs the program with argv (the words after its name) and answers its exit code.
func Run(p *Program, argv []string, io *IO) int {
	asJSON := WantsJSON(argv)
	c := &Context{
		Ctx: context.Background(), IO: io, Program: p, JSON: asJSON,
		Style:    Styler{On: ColourFor(io.StdoutTTY, io.Env, asJSON)},
		ErrStyle: Styler{On: ColourFor(io.StderrTTY, io.Env, asJSON)},
		Values:   map[string]any{},
		Parsed:   &Parsed{strings: map[string][]string{}, bools: map[string]bool{}},
	}
	code, err := p.dispatch(c, argv)
	if err != nil {
		code = p.report(c, err, "")
	}
	if c.began && p.After != nil {
		p.After(c, code)
	}
	return code
}

func (p *Program) report(c *Context, err error, usage string) int {
	var exit ExitCode
	if errors.As(err, &exit) {
		return int(exit)
	}
	f := FailureOf(err, p.Hint)
	if c.Command != nil && c.Command.PassesCode != nil && c.Command.PassesCode(c) {
		f.Exit = ExitOwn
	}
	f.Message = c.withoutValues(f.Message)
	if failed := (*Error)(nil); !errors.As(err, &failed) || !failed.clean {
		f.Hint = c.withoutValues(f.Hint)
	}
	fmt.Fprint(c.IO.Stderr, FailureText(p.Name, f, c.JSON, usage, c.ErrStyle))
	return f.Exit
}

// withoutValues is text, a failure's, with no value in it of a NAME=value the command was given, wherever it was given: a
// command that refuses one of its arguments mostly repeats it. Those of a command to run stay, as its line has them.
func (c *Context) withoutValues(text string) string {
	if c.Command == nil || c.Parsed == nil {
		return text
	}
	for i, said := range c.Program.sayable(c.Command, c.argv) {
		given := c.argv[i]
		if _, value, inline := strings.Cut(given, "="); inline && strings.HasPrefix(given, "--") {
			_, said, _ = strings.Cut(said, "=")
			given = value
		}
		if name, value, is := strings.Cut(given, "="); is && said != given {
			text = withoutValueOf(text, name, value)
		}
	}
	return text
}

// quotes are what a shell or Go quotes a word with, and what either has in a quoted word for one of them.
const quotes = `'"\`

// withoutValueOf is text with each name=value in it without its value, quoted in any way. Every quote stays where it is, the
// value's own too, and what takes its place means nothing to a shell: the text may have a command line in it, whose other
// words' quotes the same letters may run into.
func withoutValueOf(text, name, value string) string {
	isQuote := func(r rune) bool { return strings.ContainsRune(quotes, r) }
	anyQuotes := "[" + regexp.QuoteMeta(quotes) + "]*"
	quoted := func(s string) string {
		parts := strings.FieldsFunc(s, isQuote)
		for i := range parts {
			parts[i] = regexp.QuoteMeta(parts[i])
		}
		return strings.Join(parts, anyQuotes)
	}
	hidden := quoted(value)
	if hidden == "" {
		return text
	}
	given := regexp.MustCompile("(" + quoted(name) + anyQuotes + "=)(" + anyQuotes + hidden + ")")
	return given.ReplaceAllStringFunc(text, func(found string) string {
		parts := given.FindStringSubmatch(found)
		return parts[1] + "…" + strings.Map(func(r rune) rune {
			if isQuote(r) {
				return r
			}
			return -1
		}, parts[2])
	})
}

func (p *Program) movedText(r resolution) string {
	return `there is no command "` + p.Name + " " + r.word + `": use ` + r.moved
}

func (p *Program) helpHint() string { return `"` + p.Name + ` help" lists the commands.` }

// ownFlags reads argv, which has no command, against the flags the program takes without one.
func (p *Program) ownFlags(argv []string) (*Parsed, error) {
	return Parse(argv, append([]Flag{{Name: "version", Type: Bool, Short: "V"}}, p.GlobalFlags...))
}

func (p *Program) dispatch(c *Context, argv []string) (int, error) {
	if len(argv) == 0 || argv[0] == "--help" || argv[0] == "-h" {
		c.Out(p.mainHelp(c.Style, c.IO.Columns))
		return ExitOK, nil
	}
	if argv[0] == "--version" || argv[0] == "-V" {
		c.Out(p.Version)
		return ExitOK, nil
	}
	if argv[0] == "__complete" {
		typed := argv[1:]
		if len(typed) > 0 && typed[0] == "--" {
			typed = typed[1:]
		}
		current := ""
		if len(typed) > 0 {
			current = typed[len(typed)-1]
			typed = typed[:len(typed)-1]
		}
		fmt.Fprint(c.IO.Stdout, CandidateLines(p.completions(c, typed, current), current))
		return ExitOK, nil
	}
	r := p.resolve(argv)
	switch r.kind {
	case "moved":
		return 0, Usage(p.movedText(r))
	case "unknown":
		given, mistake := p.ownFlags(r.argv)
		if r.word == "" {
			switch {
			case mistake != nil:
				return 0, UsageHint(mistake.Error(), p.helpHint())
			case given.Bool("help"):
				c.Out(p.mainHelp(c.Style, c.IO.Columns))
				return ExitOK, nil
			case given.Bool("version"):
				c.Out(p.Version)
				return ExitOK, nil
			}
			return 0, UsageHint("give a command", p.helpHint())
		}
		guesses := p.guessCommand(c, argv)
		// What follows a mistyped flag is its value, not a command: --ulr http://127.0.0.1:58090 list.
		if len(guesses) == 0 && mistake != nil {
			return 0, UsageHint(mistake.Error(), p.helpHint())
		}
		return 0, p.noCommand([]string{r.word}, guesses, p.helpHint())
	case "group":
		_, mistake := Parse(r.argv, p.GlobalFlags)
		if r.unknown == "" && mistake == nil {
			c.Out(p.groupHelp(r.group, c.Style, c.IO.Columns))
			return ExitOK, nil
		}
		guesses := p.guessCommand(c, argv)
		if len(guesses) > 0 {
			return 0, p.noCommand([]string{r.group, r.unknown}, guesses, `"`+p.Name+" help "+r.group+`" lists its commands.`)
		}
		if mistake == nil {
			mistake = p.noCommand([]string{r.group, r.unknown}, nil, "")
		}
		code := p.report(c, mistake, "")
		if !c.JSON {
			fmt.Fprintln(c.IO.Stderr, "\n"+p.groupHelp(r.group, c.ErrStyle, c.IO.Columns))
		}
		return code, nil
	}
	if r.deprecated != "" {
		c.Note(fmt.Sprintf(`%s: "%s %s" is going: use %s`, p.Name, p.Name, r.deprecated, p.Deprecated[r.deprecated]))
	}
	code, err := p.execute(c, r.command, Typed(r.argv...))
	var failed *Error
	if !errors.As(err, &failed) {
		return code, err
	}
	refused := failed.Exit == ExitUsage
	if (refused && !c.began) || failed.Code == "not_found" {
		// The second word may be no sandbox's name but what to do: egress allow, get snapshots.
		if guesses := p.insteadOf(c, Typed(argv...)); len(guesses) > 0 {
			said := *failed
			said.Hint = p.guessText(guesses)
			if !refused && failed.Hint != "" {
				said.Hint = c.withoutValues(failed.Hint) + "\n" + said.Hint
			}
			said.clean = true
			err = &said
		}
	}
	if refused {
		return p.report(c, err, p.usageLine(r.command)), nil
	}
	return code, err
}

// noCommand is the refusal of words that are no command, with what was most likely meant, and where the commands are listed.
func (p *Program) noCommand(words []string, guesses []Guess, listed string) *Error {
	hint := strings.TrimPrefix(p.guessText(guesses)+"\n"+listed, "\n")
	said := make([]string, len(words))
	for i, word := range words {
		said[i] = withoutValue(word)
	}
	refused := UsageHint(`there is no command "`+strings.Join(said, " ")+`".`, strings.TrimSuffix(hint, "\n"))
	refused.clean = true
	return refused
}

// flagsOf are the flags cmd takes.
func (p *Program) flagsOf(cmd *Command) []Flag { return slices.Concat(p.GlobalFlags, cmd.Flags) }

// read makes line, what cmd was given, c's: or says what is wrong with it, and what was most likely meant.
func (p *Program) read(c *Context, cmd *Command, line Line) error {
	argv := line.Words()
	parsed, err := Parse(argv, p.flagsOf(cmd))
	c.Command, c.line, c.argv, c.Parsed = cmd, line, argv, parsed
	c.Args, c.Rest = parsed.Args, parsed.Rest
	if cmd.Rest == "" && parsed.HasRest {
		// A command that takes nothing after -- gets what follows as more arguments.
		c.Args, c.Rest = slices.Concat(parsed.Args, parsed.Rest), nil
	}
	c.Typed = slices.Clone(c.Args)
	// A flag without its value leaves no telling what the words around it are.
	wrongValue := err != nil && len(parsed.untaken) == 0
	if err == nil {
		if parsed.Bool("help") {
			return nil
		}
		err = c.countArgs()
	}
	if err == nil && cmd.Check != nil {
		err = cmd.Check(c)
	}
	if wrongValue {
		return err
	}
	if err = p.guessed(c, err); len(parsed.untaken) == 0 || cmd.Rest == "" {
		return err
	}
	var mistake *Error
	if errors.As(err, &mistake) && mistake.Hint == "" && strings.HasPrefix(mistake.Message, "unknown flag") {
		whose := "A flag of the " + strings.TrimSuffix(cmd.Rest, "…") + "'s own goes after --, and " + cmd.Name + "'s before it"
		if line, ok := c.AfterDashes(); ok {
			return c.RunAs(mistake.Message, whose, line)
		}
		return UsageHint(mistake.Message, whose+".")
	}
	return err
}

// countArgs says what is wrong with how many arguments the command was given.
func (c *Context) countArgs() error {
	cmd := c.Command
	var missing []string
	for i, a := range cmd.Args {
		if i >= len(c.Args) && !a.Optional {
			wanted := argUsage(a)
			if len(a.Choices) > 0 {
				wanted += ": " + oneOf(a.Choices)
			}
			missing = append(missing, wanted)
		}
	}
	if len(missing) > 0 {
		return Usage(cmd.Name + " needs " + strings.Join(missing, " "))
	}
	variadic := len(cmd.Args) > 0 && cmd.Args[len(cmd.Args)-1].Variadic
	if variadic || len(c.Args) <= len(cmd.Args) {
		return nil
	}
	if cmd.Rest != "" {
		line, _ := c.AfterDashes()
		return c.RunAs("put the "+cmd.Rest+" after --", "Run it as", line)
	}
	stray, at := len(cmd.Args), slices.Clone(c.Parsed.ArgAt)
	for n := range c.Parsed.Rest {
		at = append(at, len(c.argv)-len(c.Parsed.Rest)+n)
	}
	return Usage(fmt.Sprintf(`%s takes no "%s"`, cmd.Name, c.Program.sayable(cmd, c.argv)[at[stray]]))
}

func (p *Program) execute(c *Context, cmd *Command, line Line) (int, error) {
	if err := p.read(c, cmd, line); err != nil {
		return 0, err
	}
	if c.Parsed.Bool("help") {
		c.Out(p.commandHelp(cmd, c.Style, c.IO.Columns))
		return ExitOK, nil
	}
	if p.Before != nil {
		p.Before(c)
	}
	c.began = true
	if err := cmd.Run(c); err != nil {
		var exit ExitCode
		if errors.As(err, &exit) {
			return int(exit), nil
		}
		return 0, err
	}
	return ExitOK, nil
}

// firstWords is every word a command line may start with, for "did you mean".
func (p *Program) firstWords() []string {
	var words []string
	for _, c := range p.Commands() {
		if !c.Hidden {
			words = append(words, strings.Fields(c.Name)[0])
		}
	}
	for _, g := range p.Groups {
		words = append(words, g.Name)
	}
	return append(words, p.aliasesIn("")...)
}

// aliasesIn is every other name of a command that begins with prefix, without it, where the rest is one word: none that is
// going or has moved.
func (p *Program) aliasesIn(prefix string) []string {
	var words []string
	for alias := range p.Aliases {
		word, ok := strings.CutPrefix(alias, prefix)
		if p.Deprecated[alias] == "" && p.Moved[alias] == "" && ok && !strings.Contains(word, " ") {
			words = append(words, word)
		}
	}
	return words
}

func (p *Program) subcommands(group string) []string {
	var words []string
	for _, c := range p.Commands() {
		if rest, ok := strings.CutPrefix(c.Name, group+" "); ok && !c.Hidden {
			words = append(words, strings.Fields(rest)[0])
		}
	}
	return append(words, p.aliasesIn(group+" ")...)
}

// DefaultIO is the process's own streams and environment.
func DefaultIO() *IO {
	home, _ := os.UserHomeDir()
	cwd, _ := os.Getwd()
	env := EnvOf(os.Environ())
	self := invokedAs()
	// A question is asked only where stdin and stderr are terminals: with either /dev/null it would be seen or answered by
	// nobody. Stdout sent there is still a person's: kantel desktop opens the browser for them.
	columns, _ := terminalOf(os.Stdout)
	_, stderrTTY := terminalOf(os.Stderr)
	_, stdinTTY := terminalOf(os.Stdin)
	return &IO{
		Stdout: os.Stdout, Stderr: os.Stderr, Stdin: os.Stdin,
		StdoutTTY: isDevice(os.Stdout), StderrTTY: stderrTTY, StdinTTY: stdinTTY,
		Columns: columns,
		Env:     env, Home: home, ConfigDir: ConfigDir(env, home), Cwd: cwd,
		HTTP: api.DefaultHTTP, Now: time.Now, OpenURL: openInBrowser, Self: self,
	}
}

// isDevice is whether f is a character device: a terminal, or /dev/null and its like.
func isDevice(f *os.File) bool {
	info, err := f.Stat()
	return err == nil && info.Mode()&os.ModeCharDevice != 0
}

// sortedKeys is a map's keys in order.
func sortedKeys[V any](m map[string]V) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// invokedAs is the path this program was started by: the link on the PATH where it was started through one (as
// ~/.local/bin/kantel may be), so what sits beside it there (kantel-admin) can be found; else the executable itself.
func invokedAs() string {
	if arg := os.Args[0]; strings.ContainsRune(arg, filepath.Separator) {
		if abs, err := filepath.Abs(arg); err == nil {
			return abs
		}
	} else if found, err := exec.LookPath(arg); err == nil {
		if abs, err := filepath.Abs(found); err == nil {
			return abs
		}
	}
	self, _ := os.Executable()
	return self
}
