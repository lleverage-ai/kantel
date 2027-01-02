package cli

import (
	"regexp"
	"slices"
	"strings"
)

// A line to suggest, and the one place where it becomes text (Program.text). Each word knows whose it is from where it was
// made, never from how it looks: one of ours is written as it is, and one someone typed is always quoted for a shell, with
// nothing secret in it. So a line that is pasted does what it says, whatever was typed.

// word is a word of a Line.
type word struct {
	text string
	// ours is a word this program chose, such as a command's name, or <sandbox> for someone to fill in.
	ours bool
}

// Line is a command line to suggest, without the program's name.
type Line struct {
	words []word
	// before is what goes before the program's name: a command of ours that pipes into it.
	before string
}

// Ours is a line of this program's own words, split at the spaces. Never give it anything someone typed.
func Ours(words string) Line {
	var l Line
	for _, text := range strings.Fields(words) {
		l.words = append(l.words, word{text, true})
	}
	return l
}

// Typed is a line of words someone typed, each one argument whatever is in it.
func Typed(words ...string) Line {
	var l Line
	for _, text := range words {
		l.words = append(l.words, word{text, false})
	}
	return l
}

// Then is l with more after it.
func (l Line) Then(more ...Line) Line {
	l.words = slices.Clone(l.words)
	for _, m := range more {
		l.words = append(l.words, m.words...)
	}
	return l
}

// PipedFrom is l with the output of command, which is ours, on its stdin.
func (l Line) PipedFrom(command string) Line {
	l.before = command + " | "
	return l
}

// part is l's words from one place up to another.
func (l Line) part(from, to int) Line { return Line{words: l.words[from:to]} }

// without is l without the words at places.
func (l Line) without(places ...int) Line {
	return Line{words: without(l.words, places...), before: l.before}
}

// Words is l's words as a program would be given them.
func (l Line) Words() []string {
	argv := make([]string, len(l.words))
	for i, w := range l.words {
		argv[i] = w.text
	}
	return argv
}

// without is words without those at places.
func without[T any](words []T, places ...int) []T {
	var left []T
	for i, w := range words {
		if !slices.Contains(places, i) {
			left = append(left, w)
		}
	}
	return left
}

// aKey is one of Kantel's keys, tokens, codes or signed URLs' tokens, wherever in a text it is: whoever reads it could use
// it. A kph_… isn't one: it stands for a value, and is no use without its sandbox.
var aKey = regexp.MustCompile(`(ksk|kpt|kth|khc|ktk|kts|ktt|hbr|hbs|hbt|kji|kdc|kfu|whsec)_[A-Za-z0-9_+/=-]+`)

// HasKey is whether one of Kantel's keys or tokens is in text.
func HasKey(text string) bool { return aKey.MatchString(text) }

// withoutKeys is text with no more of each of Kantel's keys in it than its kind.
func withoutKeys(text string) string { return aKey.ReplaceAllString(text, "${1}_…") }

// assignment is how NAME=value starts, whose value may be a secret. A path or a URL may have a = later on, and a list's
// cursor end with some.
var assignment = regexp.MustCompile(`^[^=/]+=`)

// IsAssignment is whether text is NAME=value, whose value may be a secret.
func IsAssignment(text string) bool { return assignment.MatchString(text) }

// withoutValue is text with no value of NAME=value in it, nor a key.
func withoutValue(text string) string {
	if name := assignment.FindString(text); strings.Trim(text[len(name):], "=") != "" && name != "" {
		return withoutKeys(name) + "<value>"
	}
	return withoutKeys(text)
}

// sayArg is what was given for an argument as a message may have it.
func sayArg(arg Arg, given string) string {
	if arg.Secret {
		return "<" + arg.Name + ">"
	}
	return withoutValue(given)
}

// sayValue is what was given for a flag as a message may have it.
func sayValue(flag *Flag, given string) string {
	if flag.Secret {
		return flag.Value
	}
	if name, value, is := strings.Cut(given, "="); is && value != "" && strings.Contains(flag.Value, "=") {
		// Whatever the name is, or where there is none.
		return withoutKeys(name) + "=<value>"
	}
	return withoutValue(given)
}

// argAt is the argument that the word i of those given is. One too many is taken for the last where that is a secret: an
// invite's code after the organisation's name, say.
func (cmd *Command) argAt(i int) Arg {
	last := len(cmd.Args) - 1
	if i <= last {
		return cmd.Args[i]
	}
	if last >= 0 && (cmd.Args[last].Variadic || cmd.Args[last].Secret) {
		return cmd.Args[last]
	}
	return Arg{}
}

// toRun is whether arg is the command that cmd runs, exec's, in which any word may be.
func (cmd *Command) toRun(arg Arg) bool { return cmd.Rest != "" && arg.Variadic }

// sayable is argv, what cmd was given, as a message may have it, a word for each. A command to run is shown as it was
// typed, for its line to be of use, but for Kantel's keys.
func (p *Program) sayable(cmd *Command, argv []string) []string {
	parsed, _ := Parse(argv, p.flagsOf(cmd))
	said := make([]string, len(argv))
	for i := range argv {
		said[i] = withoutValue(argv[i])
	}
	starts := cmd.startsAt(parsed, len(argv))
	for _, given := range parsed.given {
		last := given.to - 1
		if given.letter && given.from > starts {
			// As perl -e x=1 has it: read as cmd's, but the command's that it is to run.
			said[last] = withoutKeys(argv[last])
			continue
		}
		if name, value, inline := strings.Cut(argv[last], "="); last > given.from {
			said[last] = sayValue(given.flag, argv[last])
		} else if inline {
			said[last] = withoutKeys(name) + "=" + sayValue(given.flag, value)
		}
	}
	for i, at := range parsed.ArgAt {
		if arg := cmd.argAt(i); cmd.toRun(arg) {
			said[at] = withoutKeys(argv[at])
		} else {
			said[at] = sayArg(arg, argv[at])
		}
	}
	for n := range parsed.Rest {
		i := len(argv) - len(parsed.Rest) + n
		switch {
		case cmd.Rest != "":
			said[i] = withoutKeys(argv[i])
		case p.isSecretFlag(cmd, argv[i-1]):
			// After a -- it is no flag, and what follows it still a secret.
			said[i] = "<value>"
		default:
			said[i] = sayArg(cmd.argAt(len(parsed.ArgAt)+n), argv[i])
		}
	}
	return said
}

// isSecretFlag is whether typed is the name of a flag whose value is a secret, which is then the word after it.
func (p *Program) isSecretFlag(cmd *Command, typed string) bool {
	flag := findFlag(p.flagsOf(cmd), strings.TrimPrefix(typed, "--"))
	return flag != nil && flag.Secret && strings.HasPrefix(typed, "--")
}

// text is l as it is said: the program's name, and its words, ours as they are and the rest quoted, with nothing secret.
func (p *Program) text(l Line) string {
	r := p.resolve(l.Words())
	said := make([]string, 0, len(l.words)+1)
	say := func(w word, sayable string) {
		if w.ours {
			said = append(said, w.text)
		} else {
			said = append(said, ShellQuote(sayable))
		}
	}
	said = append(said, p.Name)
	if r.command == nil {
		for _, w := range l.words {
			say(w, withoutValue(w.text))
		}
		return l.before + strings.Join(said, " ")
	}
	said = append(said, strings.Fields(r.command.Name)...)
	sayable := p.sayable(r.command, r.argv)
	for i, w := range l.without(r.named...).words {
		say(w, sayable[i])
	}
	return l.before + strings.Join(said, " ")
}

// whole is whether l has nothing left for someone to fill in.
func (l Line) whole() bool {
	return !slices.ContainsFunc(l.words, func(w word) bool { return w.ours && strings.Contains(w.text, "<") })
}
