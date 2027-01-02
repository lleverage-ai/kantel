package cli

import (
	"errors"
	"slices"
	"strings"
)

// What someone most likely meant by a line the program can't take, and the line to type instead. Every refusal of a line
// says it the same way, whether its command is unknown, an argument is one too many or missing, or a flag isn't the
// command's. The guesses come from four places, asked in this order: Program.Instead for words that aren't commands,
// Flag.Tried for other tools' names of a flag, Command.Meant for the rest, and names a typo away. A guess is only ever
// said, never run. It keeps every option that was given and that its command takes too; where one would be lost that says
// what is to be done, there is no guess. What its line looks like as text is line.go's.

// Guess is a line someone most likely meant, and what it is for where there are several to choose from.
type Guess struct {
	What string
	Line Line
	// lacks are the flags given that the line's command doesn't take, without their dashes, for one that only shows its usage.
	lacks []string
}

// guessText is how guesses are said: one on the line that says so, several under it, each ready to copy.
func (p *Program) guessText(guesses []Guess) string {
	if len(guesses) == 0 {
		return ""
	}
	lines, lacks, it := []string{"Did you mean: " + p.text(guesses[0].Line)}, guesses[0].lacks, "It takes"
	if len(guesses) > 1 {
		wide := 0
		for _, g := range guesses {
			wide = max(wide, Width(g.What))
		}
		lines, it = []string{"Did you mean one of these?"}, "None of them takes"
		for _, g := range guesses {
			what := ""
			if wide > 0 {
				what = g.What + ":" + strings.Repeat(" ", wide-Width(g.What)+2)
			}
			lines = append(lines, "  "+what+p.text(g.Line))
		}
	}
	if len(lacks) > 0 {
		lines = append(lines, it+" --"+withoutKeys(strings.Join(lacks, ", --"))+".")
	}
	return strings.Join(lines, "\n")
}

// RunAs is a refusal of a line whose meaning is plain: why says what is wrong with it, and line is how to type it.
func (c *Context) RunAs(message, why string, line Line) *Error {
	hint := why + ": " + c.Program.text(line)
	return &Error{Message: message, Code: "usage", Hint: hint, Exit: ExitUsage, guesses: []Guess{{Line: line}}, clean: true}
}

// commandAt is where in argv the command that the line's own is to run starts, for exec and ssh, or argv's end. The flags
// from there on are most likely that command's.
func (c *Context) commandAt() int { return c.Command.startsAt(c.Parsed, len(c.argv)) }

// startsAt is commandAt for cmd's arguments as parsed has them, of end words.
func (cmd *Command) startsAt(parsed *Parsed, end int) int {
	first := 0
	for _, a := range cmd.Args {
		if !a.Variadic {
			first++
		}
	}
	if cmd.Rest == "" || first >= len(parsed.ArgAt) {
		return end
	}
	return parsed.ArgAt[first]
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

// ArgWords is the argument at i as it was typed, for a line to suggest.
func (c *Context) ArgWords(i int) Line {
	at := c.Parsed.ArgAt[i]
	return c.line.part(at, at+1)
}

// AnyOption is for Turned where a line isn't one that was typed put right, but another to look at.
const AnyOption = "*"

// Turned is what was typed made a line of another command, or of the same one: command, whose words are ours, then args,
// then each option that was given and that it takes too. It is false where it doesn't take one, as the line would then do
// something else than was asked, unless that one is among needless: those that mean nothing to it.
func (c *Context) Turned(command string, args Line, needless ...string) (Line, bool) {
	line := Ours(command).Then(args)
	to := c.Program.resolve(line.Words()).command
	for _, given := range c.Parsed.given {
		if given.letter && given.from > c.commandAt() {
			// It is the command's that is to be run.
			continue
		}
		flag := findFlag(c.Program.flagsOf(to), given.flag.Name)
		if flag == nil || flag.Type != given.flag.Type || given.flag.Own && to != c.Command {
			if !slices.Contains(needless, given.flag.Name) && !slices.Contains(needless, AnyOption) {
				return Line{}, false
			}
			continue
		}
		option := c.line.part(given.from, given.to)
		if given.letter && flag.Short != given.flag.Short {
			option = Ours("--" + flag.Name).Then(c.line.part(given.from+1, given.to))
		}
		line = line.Then(option)
	}
	return line, true
}

// turned is Turned as the one guess, or none.
func (c *Context) turned(command string, args Line, needless ...string) []Guess {
	line, ok := c.Turned(command, args, needless...)
	if !ok {
		return nil
	}
	return []Guess{{Line: line}}
}

// Retyped is the line again without the flags its command doesn't take, with flags of ours in their place, and with the
// command it is to run after a --. It is false where that still leaves something wrong with it.
func (c *Context) Retyped(flags string) (Line, bool) {
	var places []int
	for _, u := range c.Parsed.untaken {
		places = append(places, u.at)
	}
	line := Ours(flags).Then(c.line.without(places...))
	parsed, err := Parse(line.Words(), c.Program.flagsOf(c.Command))
	if err != nil {
		return Line{}, false
	}
	again := &Context{Program: c.Program, Command: c.Command, line: line, argv: line.Words(), Parsed: parsed}
	if again.commandAt() == len(again.argv) {
		return Ours(c.Command.Name).Then(line), true
	}
	return again.AfterDashes()
}

// StrayIs is the Meant of a command that is most likely given flag's value as an argument too many: new web for
// new --name web.
func StrayIs(flag string) func(*Context) []Guess {
	return func(c *Context) []Guess {
		stray := len(c.Command.Args)
		if len(c.Parsed.ArgAt) != stray+1 || c.Parsed.HasRest || len(c.Parsed.untaken) > 0 || c.Parsed.Explicit[flag] {
			return nil
		}
		if HasKey(c.Args[stray]) || IsAssignment(c.Args[stray]) {
			return nil
		}
		at := c.Parsed.ArgAt[stray]
		return []Guess{{Line: Ours(c.Command.Name).Then(c.line.part(0, at), Ours("--"+flag), c.line.part(at, len(c.argv)))}}
	}
}

// StrayFor is the Meant of a command whose arguments, with one too many, are most likely for another, whose words are ours:
// list web for info web. needless are options that mean nothing to it.
func StrayFor(command string, needless ...string) func(*Context) []Guess {
	return func(c *Context) []Guess {
		if len(c.Parsed.ArgAt) != len(c.Command.Args)+1 || c.Parsed.HasRest || len(c.Parsed.untaken) > 0 {
			return nil
		}
		var args Line
		for i := range c.Parsed.ArgAt {
			args = args.Then(c.ArgWords(i))
		}
		return c.turned(command, args, needless...)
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
	said.Hint, said.guesses, said.clean = p.guessText(guesses), guesses, true
	return &said
}

// triedFlags is the line with each flag the command doesn't take as the one it is another name for (Flag.Tried): none where
// one of them isn't, or the line would still be refused with nothing better to say.
func (p *Program) triedFlags(c *Context) []Guess {
	if len(c.Untaken()) == 0 {
		return nil
	}
	line := Line{words: slices.Clone(c.line.words)}
	// with is what one of them goes with, which is added where the line doesn't have it.
	var with Line
	for _, u := range c.Parsed.untaken {
		flag := triedFor(p.flagsOf(c.Command), u.name)
		if flag == nil {
			return nil
		}
		line.words[u.at] = word{"--" + flag.Name, true}
		_, value, inline := strings.Cut(u.typed, "=")
		if inline {
			line.words[u.at] = word{"--" + flag.Name + "=" + value, false}
		}
		if flag.TriedWith != "" && value != "false" {
			with = Ours(flag.TriedWith)
		}
	}
	if len(with.words) > 0 && !slices.ContainsFunc(line.Words(), func(typed string) bool {
		name, _, _ := strings.Cut(typed, "=")
		return name == with.words[0].text
	}) {
		if c.Parsed.HasRest {
			line = with.Then(line)
		} else {
			line = line.Then(with)
		}
	}
	_, guesses := p.try(c, Ours(c.Command.Name).Then(line))
	return guesses
}

// try reads a line without running it. It answers the line, and that the program takes it; or what that line's own refusal
// would guess.
func (p *Program) try(c *Context, line Line) (taken bool, guesses []Guess) {
	r := p.resolve(line.Words())
	if r.kind == "group" {
		return r.unknown == "", []Guess{{Line: Ours(r.group)}}
	}
	if r.kind != "command" {
		return false, nil
	}
	tried := &Context{Ctx: c.Ctx, IO: c.IO, Program: p, Values: map[string]any{}}
	err := p.read(tried, r.command, line.without(r.named...))
	if err == nil && tried.misplacesValue() {
		return false, nil
	}
	if err == nil {
		return true, []Guess{{Line: line}}
	}
	var mistake *Error
	if errors.As(err, &mistake) {
		guesses = mistake.guesses
	}
	return false, guesses
}

// misplacesValue is whether NAME=value was given for an argument that isn't one, such as an environment's name.
func (c *Context) misplacesValue() bool {
	for i, given := range c.Parsed.Args {
		arg := c.Command.argAt(i)
		if IsAssignment(given) && !c.Command.toRun(arg) && !strings.Contains(arg.Name, "=") {
			return true
		}
	}
	return false
}

// usageAfter is the line that begins with begin, ours, with the options in rest that its command takes and what it is still
// to be given; and the flags in rest that it doesn't take.
func (p *Program) usageAfter(begin, rest Line) (Line, []string) {
	r := p.resolve(begin.Words())
	if r.command == nil {
		return begin, nil
	}
	flags := p.flagsOf(r.command)
	given, _ := Parse(r.argv, flags)
	line := begin
	if n := len(r.argv); n > 0 {
		if last := findFlag(flags, strings.TrimPrefix(r.argv[n-1], "--")); last != nil && last.Type == String {
			line = line.Then(Ours(last.Value))
		}
	}
	after, _ := Parse(rest.Words(), flags)
	for _, option := range after.given {
		if option.flag.Name != "help" {
			line = line.Then(rest.part(option.from, option.to))
		}
	}
	var lacks []string
	for _, u := range after.untaken {
		lacks = append(lacks, u.name)
	}
	if len(given.Args) == 0 {
		usage := strings.Replace(p.synopsis(r.command), " [flags]", "", 1)
		return line.Then(Ours(strings.TrimPrefix(usage, r.command.Name))), lacks
	}
	for _, a := range r.command.Args[min(len(given.Args), len(r.command.Args)):] {
		line = line.Then(Ours(argUsage(a)))
	}
	return line, lacks
}

// choose makes candidates, each the words a line may have begun with, whole lines: with rest, what was given beside the
// words they stand for. Where rest has arguments that fit some of them, it is those alone. Where it has none, which fit any,
// or they fit none, it is the usage of each, with the options given.
func (p *Program) choose(c *Context, candidates []Guess, rest Line) []Guess {
	hasArgs := !slices.ContainsFunc(candidates, func(g Guess) bool { return !p.hasArgs(g.Line, rest) })
	var takes, nearly, usages []Guess
	add := func(to *[]Guess, added Guess) {
		if !slices.ContainsFunc(*to, func(g Guess) bool { return p.text(g.Line) == p.text(added.Line) }) {
			*to = append(*to, added)
		}
	}
	for _, candidate := range candidates {
		begin := candidate.Line
		taken, lines := p.try(c, begin.Then(rest))
		if len(candidates) > 1 && p.takesAnyNumber(begin) && len(p.wordsAt(rest.Words(), 2)) > 1 {
			// It would take them whatever they are: of allow web github.com, a sandbox's name as a domain.
			taken, lines = false, nil
		}
		for _, g := range lines {
			if taken {
				add(&takes, Guess{What: candidate.What, Line: g.Line})
			} else {
				add(&nearly, g)
			}
		}
		if taken && !hasArgs {
			add(&usages, Guess{What: candidate.What, Line: lines[0].Line})
			continue
		}
		// A group's candidate is used as far as it names a command: account create for org create <name>.
		left := rest
		if r := p.resolve(begin.Then(rest).Words()); r.command != nil && p.resolve(begin.Words()).command == nil {
			left = begin.Then(rest).without(r.named...)
			begin = Ours(r.command.Name)
		}
		usage, lacks := p.usageAfter(begin, left)
		add(&usages, Guess{What: candidate.What, Line: usage, lacks: lacks})
	}
	// One that takes every option given is likelier than one that doesn't.
	takesAll := slices.DeleteFunc(slices.Clone(usages), func(g Guess) bool { return len(g.lacks) > 0 })
	switch {
	case hasArgs && len(takes) > 0:
		return takes
	case hasArgs && len(nearly) > 0:
		return nearly
	case len(takesAll) > 0:
		return takesAll
	case len(nearly) > 0:
		return nearly
	}
	return usages
}

// hasArgs is whether rest has more than options for the command begin names.
func (p *Program) hasArgs(begin, rest Line) bool {
	command := p.resolve(begin.Words()).command
	if command == nil {
		return len(p.wordsAt(rest.Words(), 1)) > 0
	}
	given, _ := Parse(rest.Words(), p.flagsOf(command))
	return len(given.Args) > 0 || given.HasRest
}

// takesAnyNumber is whether the command begin names takes any number of arguments, none of them a command to run.
func (p *Program) takesAnyNumber(begin Line) bool {
	command := p.resolve(begin.Words()).command
	return command != nil && command.Rest == "" && len(command.Args) > 0 && command.Args[len(command.Args)-1].Variadic
}

// insteadOf is what Program.Instead has for the words line starts with: two that go together, either way round (create
// snapshot), or one that is no command. None: nil.
func (p *Program) insteadOf(c *Context, line Line) []Guess {
	argv := line.Words()
	at := p.wordsAt(argv, 2)
	if len(at) == 0 {
		return nil
	}
	first := p.groupNamed(argv[at[0]])
	if len(at) > 1 {
		second := argv[at[1]]
		rest := line.without(at[0], at[1])
		for _, last := range []string{second, p.SubcommandAliases[second]} {
			if guesses, ok := p.Instead[first+" "+last]; ok {
				return p.choose(c, guesses, rest)
			}
		}
		if noun := p.groupNamed(second); p.byName(second) == nil {
			if _, ok := p.group(noun); ok {
				if guesses, ok := p.Instead[noun+" "+first]; ok {
					return p.choose(c, guesses, rest)
				}
				if turned := p.resolve([]string{noun, first}); turned.command != nil && len(turned.named) == 2 {
					return p.choose(c, []Guess{{Line: Ours(turned.command.Name)}}, rest)
				}
			}
		}
	}
	if _, ok := p.group(first); ok || p.byName(first) != nil {
		return nil
	}
	return p.choose(c, p.Instead[first], line.without(at[0]))
}

// nearest is the commands, and groups of them, whose names are a typo from the words line starts with, as whole lines.
func (p *Program) nearest(c *Context, line Line) []Guess {
	argv := line.Words()
	at := p.wordsAt(argv, 2)
	if len(at) == 0 {
		return nil
	}
	lines := func(names []string, rest Line) []Guess {
		candidates := make([]Guess, len(names))
		for i, name := range names {
			candidates[i] = Guess{Line: Ours(name)}
		}
		return p.choose(c, candidates, rest)
	}
	first := p.groupNamed(argv[at[0]])
	if _, ok := p.group(first); ok && len(at) > 1 {
		near := Nearest(argv[at[1]], p.subcommands(first), 3)
		for i := range near {
			near[i] = first + " " + near[i]
		}
		return lines(near, line.without(at[0], at[1]))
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
			return lines(near, line.without(at[0], at[1]))
		}
	}
	return lines(Nearest(first, p.firstWords(), 3), line.without(at[0]))
}

// guessCommand is what was most likely meant by argv, whose first words aren't a command.
func (p *Program) guessCommand(c *Context, argv []string) []Guess {
	line := Typed(argv...)
	if guesses := p.insteadOf(c, line); len(guesses) > 0 {
		return guesses
	}
	return p.nearest(c, line)
}
