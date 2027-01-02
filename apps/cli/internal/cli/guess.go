package cli

import (
	"errors"
	"regexp"
	"slices"
	"strings"
)

// What someone most likely meant by a line the program can't take, and the line to type instead. Every refusal of a line
// says it the same way, whether its command is unknown, an argument is one too many or missing, or a flag isn't the
// command's. The guesses come from four places, asked in this order: Program.Instead for words that aren't commands,
// Flag.Tried for other tools' names of a flag, Command.Meant for the rest, and names a typo away. A guess is only ever
// said, never run.

// Guess is a line someone most likely meant, and what it is for where there are several to choose from.
type Guess struct{ What, Line string }

// guessText is how guesses are said: one on the line that says so, several under it, each ready to copy.
func guessText(guesses []Guess) string {
	switch len(guesses) {
	case 0:
		return ""
	case 1:
		return "Did you mean: " + guesses[0].Line
	}
	wide := 0
	for _, g := range guesses {
		wide = max(wide, Width(g.What))
	}
	lines := []string{"Did you mean one of these?"}
	for _, g := range guesses {
		what := ""
		if wide > 0 {
			what = g.What + ":" + strings.Repeat(" ", wide-Width(g.What)+2)
		}
		lines = append(lines, "  "+what+g.Line)
	}
	return strings.Join(lines, "\n")
}

// RunAs is a refusal of a line whose meaning is plain: why says what is wrong with it, and line is how to type it.
func RunAs(message, why, line string) *Error {
	return &Error{Message: message, Code: "usage", Hint: why + ": " + line, Exit: ExitUsage, guesses: []Guess{{Line: line}}}
}

// placeholder is an argument a line leaves for someone to fill in, such as <sandbox>.
var placeholder = regexp.MustCompile(`^<[^<>]+>$`)

// aKey is how one of Kantel's keys or tokens starts: whoever reads one could sign in with it.
var aKey = regexp.MustCompile(`^(ksk|kpt|kth)_`)

// IsKey is whether word is one of Kantel's keys or tokens.
func IsKey(word string) bool { return aKey.MatchString(word) }

// assignment is NAME=value, whose value may be a secret.
var assignment = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*=`)

// sayable is a word as a message may have it: a key only as its kind.
func sayable(word string) string {
	if kind := aKey.FindString(word); kind != "" {
		return kind + "…"
	}
	return word
}

// sayableAs is what was given for an argument as a message may have it: nothing of a secret one, and no value of
// NAME=value.
func sayableAs(arg Arg, word string) string {
	if arg.Secret {
		return "<" + arg.Name + ">"
	}
	if name := assignment.FindString(word); name != "" {
		return name + "<value>"
	}
	return sayable(word)
}

// argAt is the argument that the word i of those given is.
func (cmd *Command) argAt(i int) Arg {
	last := len(cmd.Args) - 1
	if i <= last {
		return cmd.Args[i]
	}
	if last >= 0 && cmd.Args[last].Variadic {
		return cmd.Args[last]
	}
	return Arg{}
}

// toRun is whether arg is the command that cmd runs, exec's, in which any word may be.
func (cmd *Command) toRun(arg Arg) bool { return cmd.Rest != "" && arg.Variadic }

// maskSecrets is argv, which p was read from, with each secret flag's placeholder in place of its value, and no key.
func (p *Parsed) maskSecrets(argv []string) []string {
	argv = slices.Clone(argv)
	for i := range argv {
		argv[i] = sayable(argv[i])
	}
	for _, given := range p.long {
		if !given.flag.Secret {
			continue
		}
		last := given.to - 1
		if name, _, inline := strings.Cut(argv[last], "="); inline && last == given.from {
			argv[last] = name + "=" + given.flag.Value
		} else {
			argv[last] = given.flag.Value
		}
	}
	return argv
}

// shown is the line that gives cmd argv, quoted for a shell, with nothing secret in it.
func (p *Program) shown(cmd *Command, argv []string) string {
	parsed, _ := Parse(argv, p.flagsOf(cmd))
	masked := parsed.maskSecrets(argv)
	for i, at := range parsed.ArgAt {
		if arg := cmd.argAt(i); !cmd.toRun(arg) {
			masked[at] = sayableAs(arg, argv[at])
		}
	}
	words := append([]string{p.Name}, strings.Fields(cmd.Name)...)
	for i, word := range masked {
		if !placeholder.MatchString(word) || !slices.Contains(parsed.ArgAt, i) && word != argv[i] {
			word = ShellQuote(word)
		}
		words = append(words, word)
	}
	return strings.Join(words, " ")
}

// Line is the line that gives words, a command's and its arguments, in the same account and Kantel as the line c is for:
// with the flags every command takes that were given there.
func (c *Context) Line(words ...string) string {
	r := c.Program.resolve(words)
	end := slices.Index(r.argv, "--")
	if end < 0 {
		end = len(r.argv)
	}
	argv := slices.Clone(r.argv[:end])
	for _, given := range c.Parsed.long {
		if given.flag.Name != "help" && c.Program.flag(given.flag.Name) != nil {
			argv = append(argv, c.argv[given.from:given.to]...)
		}
	}
	return c.Program.shown(r.command, append(argv, r.argv[end:]...))
}

// commandAt is where in argv the command that cmd is to run starts, for exec and ssh, or argv's end. The flags from there
// on are most likely that command's own.
func (c *Context) commandAt() int {
	first := 0
	for _, a := range c.Command.Args {
		if !a.Variadic {
			first++
		}
	}
	if c.Command.Rest == "" || first >= len(c.Parsed.ArgAt) {
		return len(c.argv)
	}
	return c.Parsed.ArgAt[first]
}

// Untaken are the flags given that the command doesn't take, without their dashes or value: none where one of them is most
// likely a flag of the command it is to run.
func (c *Context) Untaken() []string {
	var names []string
	for _, u := range c.Parsed.untaken {
		if u.at > c.commandAt() {
			return nil
		}
		names = append(names, u.name)
	}
	return names
}

// StrayIs is the Meant of a command that is most likely given flag's value as an argument too many: new web for
// new --name web.
func StrayIs(flag string) func(*Context) []Guess {
	return func(c *Context) []Guess {
		stray := len(c.Command.Args)
		if len(c.Parsed.ArgAt) != stray+1 || c.Parsed.HasRest || len(c.Parsed.untaken) > 0 || c.Parsed.Explicit[flag] {
			return nil
		}
		if IsKey(c.Args[stray]) || assignment.MatchString(c.Args[stray]) {
			return nil
		}
		argv := slices.Insert(slices.Clone(c.argv), c.Parsed.ArgAt[stray], "--"+flag)
		return []Guess{{Line: c.Program.shown(c.Command, argv)}}
	}
}

// StrayFor is the Meant of a command whose arguments, with one too many, are most likely for another: list web for
// info web.
func StrayFor(command string) func(*Context) []Guess {
	return func(c *Context) []Guess {
		if len(c.Parsed.ArgAt) != len(c.Command.Args)+1 || len(c.Parsed.untaken) > 0 {
			return nil
		}
		return []Guess{{Line: c.Line(append(strings.Fields(command), c.Args...)...)}}
	}
}

// guessed is err, a mistake in the line c was read from, with what was most likely meant, where that can be told.
func (p *Program) guessed(c *Context, err error) error {
	var mistake *Error
	if !errors.As(err, &mistake) || mistake.Hint != "" {
		return err
	}
	guesses := p.triedFlags(c)
	if len(guesses) == 0 && c.Command.Meant != nil {
		guesses = c.Command.Meant(c)
	}
	if len(guesses) == 0 {
		return err
	}
	said := *mistake
	if len(c.Parsed.untaken) > 0 {
		// The line says which flag was meant.
		name, _, _ := strings.Cut(c.Parsed.untaken[0].typed, "=")
		said.Message = "unknown flag " + name
	}
	said.Hint, said.guesses = guessText(guesses), guesses
	return &said
}

// triedFlags is the line with each flag the command doesn't take as the one it is another name for (Flag.Tried): none where
// one of them isn't, or the line would still be refused with nothing better to say.
func (p *Program) triedFlags(c *Context) []Guess {
	if len(c.Untaken()) == 0 {
		return nil
	}
	argv := slices.Clone(c.argv)
	for _, u := range c.Parsed.untaken {
		flag := triedFor(p.flagsOf(c.Command), u.name)
		if flag == nil {
			return nil
		}
		_, value, inline := strings.Cut(u.typed, "=")
		argv[u.at] = "--" + flag.Name
		if inline {
			argv[u.at] += "=" + value
		}
	}
	_, guesses := p.try(c, append(strings.Fields(c.Command.Name), argv...))
	return guesses
}

// try reads words as a command line without running it. It answers the line, and that the program takes it; or what that
// line's own refusal would guess.
func (p *Program) try(c *Context, words []string) (taken bool, guesses []Guess) {
	r := p.resolve(words)
	if r.kind == "group" {
		return r.unknown == "", []Guess{{Line: p.Name + " " + r.group}}
	}
	if r.kind != "command" {
		return false, nil
	}
	tried := &Context{Ctx: c.Ctx, IO: c.IO, Program: p, Values: map[string]any{}}
	err := p.read(tried, r.command, r.argv)
	if err == nil && tried.misplacesValue() {
		return false, nil
	}
	if err == nil {
		return true, []Guess{{Line: p.shown(r.command, r.argv)}}
	}
	var mistake *Error
	if errors.As(err, &mistake) {
		guesses = mistake.guesses
	}
	return false, guesses
}

// misplacesValue is whether NAME=value was given for an argument that isn't one, such as an environment's name.
func (c *Context) misplacesValue() bool {
	for i, word := range c.Parsed.Args {
		arg := c.Command.argAt(i)
		if assignment.MatchString(word) && !c.Command.toRun(arg) && !strings.Contains(arg.Name, "=") {
			return true
		}
	}
	return false
}

// usageAfter is the line that begins with words, a command's, and what it is still to be given.
func (p *Program) usageAfter(words []string) string {
	r := p.resolve(words)
	if r.command == nil {
		return p.Name + " " + strings.Join(words, " ")
	}
	parsed, _ := Parse(r.argv, p.flagsOf(r.command))
	line := p.Name + " " + strings.Join(words, " ")
	if flag := p.lastFlag(r); flag != nil {
		line += " " + flag.Value
	}
	usage := strings.TrimPrefix(strings.Replace(p.synopsis(r.command), " [flags]", "", 1), r.command.Name)
	if given := len(parsed.Args); given > 0 {
		usage = ""
		for _, a := range r.command.Args[min(given, len(r.command.Args)):] {
			usage += " " + argUsage(a)
		}
	}
	return line + usage
}

// lastFlag is the flag a line ends with the name of, where that flag takes a value.
func (p *Program) lastFlag(r resolution) *Flag {
	if len(r.argv) == 0 {
		return nil
	}
	flag := findFlag(p.flagsOf(r.command), strings.TrimPrefix(r.argv[len(r.argv)-1], "--"))
	if flag == nil || flag.Type != String {
		return nil
	}
	return flag
}

// choose makes candidates, each the words a line may have begun with, whole lines: with rest, what was given after the
// words they stand for, where that fits any of them, and only those. Where it fits none, they are the candidates' usage.
func (p *Program) choose(c *Context, candidates []Guess, rest []string) []Guess {
	var takes, nearly, usages []Guess
	add := func(to *[]Guess, what, line string) {
		if !slices.ContainsFunc(*to, func(g Guess) bool { return g.Line == line }) {
			*to = append(*to, Guess{what, line})
		}
	}
	for _, candidate := range candidates {
		begin := strings.Fields(candidate.Line)
		taken, lines := p.try(c, slices.Concat(begin, rest))
		if len(candidates) > 1 && p.takesAnyNumber(begin) && len(p.wordsAt(rest, 2)) > 1 {
			// It would take them whatever they are: of allow web github.com, a sandbox's name as a domain.
			taken, lines = false, nil
		}
		for _, g := range lines {
			if taken {
				add(&takes, candidate.What, g.Line)
			} else {
				add(&nearly, g.What, g.Line)
			}
		}
		if taken && len(rest) == 0 {
			add(&usages, candidate.What, lines[0].Line)
			continue
		}
		// A group's candidate is used as far as it names a command: account create for org create <name>.
		if r := p.resolve(slices.Concat(begin, rest)); r.command != nil && p.resolve(begin).command == nil {
			begin = strings.Fields(r.command.Name)
		}
		add(&usages, candidate.What, p.usageAfter(begin))
	}
	switch {
	case len(rest) > 0 && len(takes) > 0:
		return takes
	case len(rest) > 0 && len(nearly) > 0:
		return nearly
	}
	return usages
}

// takesAnyNumber is whether the command words begin with takes any number of arguments, none of them a command to run.
func (p *Program) takesAnyNumber(words []string) bool {
	command := p.resolve(words).command
	return command != nil && command.Rest == "" && len(command.Args) > 0 && command.Args[len(command.Args)-1].Variadic
}

// insteadOf is what Program.Instead has for the words argv starts with: two that go together, either way round (create
// snapshot), or one that is no command. None: nil.
func (p *Program) insteadOf(c *Context, argv []string) []Guess {
	at := p.wordsAt(argv, 2)
	if len(at) == 0 {
		return nil
	}
	first := p.groupNamed(argv[at[0]])
	if len(at) > 1 {
		second := argv[at[1]]
		rest := without(argv, at[0], at[1])
		for _, word := range []string{second, p.SubcommandAliases[second]} {
			if guesses, ok := p.Instead[first+" "+word]; ok {
				return p.choose(c, guesses, rest)
			}
		}
		if noun := p.groupNamed(second); p.byName(second) == nil {
			if _, ok := p.group(noun); ok {
				if guesses, ok := p.Instead[noun+" "+first]; ok {
					return p.choose(c, guesses, rest)
				}
				if turned := noun + " " + first; p.resolve([]string{noun, first}).command != nil {
					return p.choose(c, []Guess{{Line: turned}}, rest)
				}
			}
		}
	}
	if _, ok := p.group(first); ok || p.byName(first) != nil {
		return nil
	}
	return p.choose(c, p.Instead[first], without(argv, at[0]))
}

// nearest is the commands, and groups of them, whose names are a typo from the words argv starts with, as whole lines.
func (p *Program) nearest(c *Context, argv []string) []Guess {
	at := p.wordsAt(argv, 2)
	if len(at) == 0 {
		return nil
	}
	lines := func(names []string, rest []string) []Guess {
		candidates := make([]Guess, len(names))
		for i, name := range names {
			candidates[i] = Guess{Line: name}
		}
		return p.choose(c, candidates, rest)
	}
	first := p.groupNamed(argv[at[0]])
	if _, ok := p.group(first); ok && len(at) > 1 {
		near := Nearest(argv[at[1]], p.subcommands(first), 3)
		for i := range near {
			near[i] = first + " " + near[i]
		}
		return lines(near, without(argv, at[0], at[1]))
	}
	if len(at) > 1 {
		// Two words that are nearly a two-word command (`hots list`) are more likely that than the first word's command.
		var names []string
		for _, command := range visible(p.Commands()) {
			if strings.Contains(command.Name, " ") {
				names = append(names, command.Name)
			}
		}
		if near := Nearest(first+" "+argv[at[1]], names, 3); len(near) > 0 {
			return lines(near, without(argv, at[0], at[1]))
		}
	}
	return lines(Nearest(first, p.firstWords(), 3), without(argv, at[0]))
}

// guessCommand is what was most likely meant by argv, whose first words aren't a command.
func (p *Program) guessCommand(c *Context, argv []string) []Guess {
	if guesses := p.insteadOf(c, argv); len(guesses) > 0 {
		return guesses
	}
	return p.nearest(c, argv)
}

// without is argv without the words at these places.
func without(argv []string, places ...int) []string {
	var left []string
	for i, word := range argv {
		if !slices.Contains(places, i) {
			left = append(left, word)
		}
	}
	return left
}
