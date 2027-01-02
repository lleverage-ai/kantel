package cli

import (
	"fmt"
	"strings"
)

func argUsage(a Arg) string {
	name := a.Name
	if a.Variadic {
		name += "…"
	}
	if a.Optional {
		return "[" + name + "]"
	}
	return "<" + name + ">"
}

// synopsis is a command's usage line without the program's name: `exec <id> [command…] -- <command…>`.
func (p *Program) synopsis(c *Command) string {
	if c.Usage != "" {
		return c.Usage
	}
	parts := []string{c.Name}
	for _, a := range c.Args {
		parts = append(parts, argUsage(a))
	}
	line := strings.Join(parts, " ")
	if c.Rest != "" {
		if c.RestOptional {
			line += " [-- <" + c.Rest + ">]"
		} else {
			line += " -- <" + c.Rest + ">"
		}
	}
	return line
}

// usageLine is a command's usage: its synopsis, with [flags] at the end where its own usage doesn't place them.
func (p *Program) usageLine(c *Command) string {
	line := p.Name + " " + p.synopsis(c)
	if strings.Contains(line, "[flags]") {
		return line
	}
	return line + " [flags]"
}

func flagRows(flags []Flag) []Field {
	var rows []Field
	for _, f := range flags {
		if f.Hidden {
			continue
		}
		name := "--" + f.Name
		if f.Short != "" {
			name = "-" + f.Short + ", " + name
		}
		if f.Value != "" {
			name += " " + f.Value
		}
		if f.Multiple {
			name += "…"
		}
		rows = append(rows, Field{name, f.Description})
	}
	return rows
}

// leastRoom is the least a list's second column is wrapped to, however narrow the terminal.
const leastRoom = 30

// wrap is text in lines of at most room columns, broken between words, the ones after the first indented by hang. A room
// of 0 or less is no limit.
func wrap(text string, room, hang int) string {
	if room <= 0 {
		return text
	}
	var lines []string
	line := ""
	for i, word := range strings.Split(text, " ") {
		switch {
		case i == 0:
			line = word
		case Width(line)+1+Width(word) > room:
			lines = append(lines, line)
			line = word
		default:
			line += " " + word
		}
	}
	return strings.Join(append(lines, line), "\n"+strings.Repeat(" ", hang))
}

// list is rows indented two columns, what each is of beside it in a second column that starts after the longest of all,
// wrapped to a terminal of columns columns (0: it isn't one, and a script's or an agent's lines stay whole).
func list(columns int, all ...[]Field) []string {
	width := 0
	for _, rows := range all {
		for _, row := range rows {
			width = max(width, Width(row[0]))
		}
	}
	hang, room := 2+width+2, 0
	if columns > 0 {
		room = max(columns-hang, leastRoom)
	}
	lists := make([]string, len(all))
	for i, rows := range all {
		lines := make([]string, len(rows))
		for j, row := range rows {
			lines[j] = "  " + Pad(row[0], width) + "  " + wrap(row[1], room, hang)
		}
		lists[i] = strings.Join(lines, "\n")
	}
	return lists
}

// commandRows is commands as a list has them, without where their flags go: the help says that of them all.
func (p *Program) commandRows(commands []*Command) []Field {
	var rows []Field
	for _, c := range commands {
		rows = append(rows, Field{strings.Replace(p.synopsis(c), " [flags]", "", 1), c.Summary})
	}
	return rows
}

func visible(commands []*Command) []*Command {
	var out []*Command
	for _, c := range commands {
		if !c.Hidden {
			out = append(out, c)
		}
	}
	return out
}

// mainHelp is the help a program opens with: its everyday commands and its groups, where it names some, else all of it.
func (p *Program) mainHelp(s Styler, columns int) string {
	if len(p.Everyday) == 0 {
		return p.allHelp(s, columns)
	}
	var everyday []*Command
	for _, name := range p.Everyday {
		everyday = append(everyday, p.byName(name))
	}
	var groups []Field
	for _, g := range p.Groups {
		if g.Name != p.SandboxGroup {
			groups = append(groups, Field{g.Name, g.Summary})
		}
	}
	lists := list(columns, p.commandRows(everyday), groups)
	return strings.Join([]string{
		p.heading(columns), "",
		s.Paint(Bold, "Usage:") + " " + p.Name + " <command> [flags]", "",
		s.Paint(Bold, "Everyday commands:"), lists[0], "",
		s.Paint(Bold, "Groups of commands:"), lists[1], "",
		wrap(fmt.Sprintf(`"%s help <command>" shows a command's flags and examples, or a group's commands.`, p.Name), columns, 0),
		wrap(fmt.Sprintf(`"%s help --all" lists every command, and the flags they all take.`, p.Name), columns, 0),
	}, "\n")
}

func (p *Program) heading(columns int) string {
	return wrap(fmt.Sprintf("%s %s: %s", p.Name, p.Version, p.Tagline), columns, 0)
}

func (p *Program) allHelp(s Styler, columns int) string {
	var titles []string
	var rows [][]Field
	for _, sec := range p.Sections {
		if shown := visible(sec.Commands); len(shown) > 0 {
			titles, rows = append(titles, sec.Title), append(rows, p.commandRows(shown))
		}
	}
	sections := list(columns, rows...)
	for i, title := range titles {
		if title != "" {
			sections[i] = s.Paint(Bold, title+":") + "\n" + sections[i]
		}
	}
	lines := []string{
		p.heading(columns), "",
		s.Paint(Bold, "Usage:") + " " + p.Name + " <command> [flags]", "",
		strings.Join(sections, "\n\n"), "",
		s.Paint(Bold, "Flags on every command:") + "\n" + list(columns, flagRows(p.GlobalFlags))[0],
	}
	if len(p.Footer) > 0 {
		lines = append(lines, "")
		for _, line := range p.Footer {
			lines = append(lines, wrap(line, columns, 0))
		}
	}
	return strings.Join(lines, "\n")
}

// groupCommands is a group's commands, in the help's order: for the sandbox group, the ones its words stand for.
func (p *Program) groupCommands(group string) []*Command {
	var commands []*Command
	if group == p.SandboxGroup && p.SandboxGroup != "" {
		seen := map[string]bool{}
		for _, alias := range sortedKeys(p.Aliases) {
			if strings.HasPrefix(alias, group+" ") && !seen[p.Aliases[alias]] {
				seen[p.Aliases[alias]] = true
			}
		}
		for _, c := range p.Commands() {
			if seen[c.Name] {
				commands = append(commands, c)
			}
		}
	} else {
		for _, c := range p.Commands() {
			if strings.HasPrefix(c.Name, group+" ") && !c.Hidden {
				commands = append(commands, c)
			}
		}
	}
	return commands
}

func (p *Program) groupHelp(group string, s Styler, columns int) string {
	g, _ := p.group(group)
	return strings.Join([]string{
		wrap(s.Paint(Bold, p.Name+" "+group+":")+" "+g.Summary+".", columns, 0), "",
		list(columns, p.commandRows(p.groupCommands(group)))[0], "",
		wrap(fmt.Sprintf(`"%s help %s <command>" shows a command's flags.`, p.Name, group), columns, 0),
	}, "\n")
}

// commandHelp is a command's help: how it is typed, by example and flag, then the rest of what there is to know of it.
func (p *Program) commandHelp(c *Command, s Styler, columns int) string {
	lines := []string{s.Paint(Bold, "Usage:") + " " + p.usageLine(c), "", wrap(c.Summary+".", columns, 0)}
	if len(c.Examples) > 0 {
		var shown []string
		for _, e := range c.Examples {
			shown = append(shown, "  "+s.Paint(Dim, "# "+e.What)+"\n  "+e.Line)
		}
		lines = append(lines, "", s.Paint(Bold, "Examples:")+"\n"+strings.Join(shown, "\n\n"))
	}
	if own := flagRows(c.Flags); len(own) > 0 {
		lines = append(lines, "", s.Paint(Bold, "Flags:")+"\n"+list(columns, own)[0])
	}
	if c.Details != "" {
		lines = append(lines, "", s.Paint(Bold, "Details:")+"\n"+c.Details)
	}
	lines = append(lines, "", s.Paint(Bold, "Flags on every command:")+"\n"+list(columns, flagRows(p.GlobalFlags))[0])
	return strings.Join(lines, "\n")
}

// FlagSchema is a flag as help --json describes it.
type FlagSchema struct {
	Name        string   `json:"name"`
	Short       string   `json:"short,omitempty"`
	Type        string   `json:"type"`
	Value       string   `json:"value,omitempty"`
	Repeatable  bool     `json:"repeatable,omitempty"`
	Choices     []string `json:"choices,omitempty"`
	Description string   `json:"description"`
}

// ArgSchema is an argument as help --json describes it.
type ArgSchema struct {
	Name     string `json:"name"`
	Required bool   `json:"required"`
	Variadic bool   `json:"variadic,omitempty"`
}

// CommandSchema is a command as help --json describes it, made from the same table as its help.
type CommandSchema struct {
	Name     string       `json:"name"`
	Section  string       `json:"section"`
	Summary  string       `json:"summary"`
	Usage    string       `json:"usage"`
	Args     []ArgSchema  `json:"args"`
	Rest     *ArgSchema   `json:"rest,omitempty"`
	Flags    []FlagSchema `json:"flags"`
	Details  string       `json:"details,omitempty"`
	Examples []Example    `json:"examples"`
	Aliases  []string     `json:"aliases,omitempty"`
}

// Schema is every command, its arguments and flags, the flags every command takes and the exit codes: what
// help --json prints, for an agent or a tool to read rather than parse help. It needs no sign-in and no network, and
// SchemaVersion changes only when a field's meaning does.
type Schema struct {
	SchemaVersion int               `json:"schemaVersion"`
	Program       string            `json:"program"`
	Version       string            `json:"version"`
	ExitCodes     map[string]string `json:"exitCodes"`
	Errors        string            `json:"errors"`
	GlobalFlags   []FlagSchema      `json:"globalFlags"`
	Groups        []Group           `json:"groups"`
	Commands      []CommandSchema   `json:"commands"`
}

// GroupSchema is a group as help --json describes it: its commands, each as it is on its own.
type GroupSchema struct {
	Name     string          `json:"name"`
	Summary  string          `json:"summary"`
	Commands []CommandSchema `json:"commands"`
}

func (e Example) MarshalJSON() ([]byte, error) {
	return Marshal(struct {
		What string `json:"what"`
		Line string `json:"line"`
	}{e.What, e.Line}, ""), nil
}

func (g Group) MarshalJSON() ([]byte, error) {
	return Marshal(struct {
		Name    string `json:"name"`
		Summary string `json:"summary"`
	}{g.Name, g.Summary}, ""), nil
}

func flagsSchema(flags []Flag) []FlagSchema {
	out := []FlagSchema{}
	for _, f := range flags {
		if f.Hidden {
			continue
		}
		t := "string"
		if f.Type == Bool {
			t = "boolean"
		}
		fs := FlagSchema{Name: "--" + f.Name, Type: t, Value: f.Value, Repeatable: f.Multiple, Choices: f.Choices,
			Description: f.Description}
		if f.Short != "" {
			fs.Short = "-" + f.Short
		}
		out = append(out, fs)
	}
	return out
}

// CommandSchemaOf is one command's description.
func (p *Program) CommandSchemaOf(c *Command) CommandSchema {
	section := ""
	for _, s := range p.Sections {
		for _, sc := range s.Commands {
			if sc == c {
				section = s.Title
			}
		}
	}
	args := []ArgSchema{}
	for _, a := range c.Args {
		args = append(args, ArgSchema{Name: a.Name, Required: !a.Optional, Variadic: a.Variadic})
	}
	var rest *ArgSchema
	if c.Rest != "" {
		rest = &ArgSchema{Name: c.Rest, Required: !c.RestOptional}
	}
	var aliases []string
	for _, alias := range sortedKeys(p.Aliases) {
		if _, deprecated := p.Deprecated[alias]; p.Aliases[alias] == c.Name && !deprecated {
			aliases = append(aliases, alias)
		}
	}
	examples := c.Examples
	if examples == nil {
		examples = []Example{}
	}
	return CommandSchema{Name: c.Name, Section: section, Summary: c.Summary, Usage: p.usageLine(c),
		Args: args, Rest: rest, Flags: flagsSchema(c.Flags), Details: c.Details, Examples: examples, Aliases: aliases}
}

// SchemaOf is the whole program's description.
func (p *Program) SchemaOf() Schema {
	codes := map[string]string{}
	for code, meaning := range p.ExitCodes {
		codes[fmt.Sprint(code)] = meaning
	}
	var commands []CommandSchema
	for _, c := range visible(p.Commands()) {
		commands = append(commands, p.CommandSchemaOf(c))
	}
	return Schema{SchemaVersion: 1, Program: p.Name, Version: p.Version, ExitCodes: codes,
		Errors:      `With --json a failure is the last line on stderr, as JSON: {"error": {"code", "message", "hint"?, "exitCode", …}}.`,
		GlobalFlags: flagsSchema(p.GlobalFlags), Groups: p.Groups, Commands: commands}
}

// HelpCommand is `help [command…]`, and help --json.
func HelpCommand(p *Program) *Command {
	help := &Command{
		Name:    "help",
		Summary: "Every command, or one command's flags and examples",
		Args:    []Arg{{Name: "command", Optional: true, Variadic: true}},
		Details: "With --json it prints every command, its arguments, flags and examples, and the exit codes, as JSON\n" +
			"(or one command's or group's, given its name): for an agent or a tool, with no sign-in and no network.",
		Run: func(c *Context) error {
			if len(c.Args) == 0 {
				switch {
				case c.JSON:
					c.Out(IndentJSON(nil, p.SchemaOf()))
				case c.Bool("all"):
					c.Out(p.allHelp(c.Style, c.IO.Columns))
				default:
					c.Out(p.mainHelp(c.Style, c.IO.Columns))
				}
				return nil
			}
			r := p.resolve(c.Args)
			switch {
			case r.kind == "command" && c.JSON:
				c.Out(IndentJSON(nil, p.CommandSchemaOf(r.command)))
			case r.kind == "command":
				c.Out(p.commandHelp(r.command, c.Style, c.IO.Columns))
			case r.kind == "group" && r.unknown == "" && c.JSON:
				g, _ := p.group(r.group)
				schema := GroupSchema{Name: g.Name, Summary: g.Summary, Commands: []CommandSchema{}}
				for _, command := range p.groupCommands(r.group) {
					schema.Commands = append(schema.Commands, p.CommandSchemaOf(command))
				}
				c.Out(IndentJSON(nil, schema))
			case r.kind == "group" && r.unknown == "":
				c.Out(p.groupHelp(r.group, c.Style, c.IO.Columns))
			case r.kind == "moved" && !c.JSON:
				c.Out(p.movedText(r))
			default:
				return p.noCommand(strings.Join(c.Args, " "), p.guessCommand(c, c.Args), p.helpHint())
			}
			return nil
		},
	}
	if len(p.Everyday) > 0 {
		help.Summary = "The everyday commands (--all: every one), or one command's flags and examples"
		help.Flags = []Flag{{Name: "all", Type: Bool, Description: "Every command, by section"}}
	}
	return help
}

// VersionCommand is `version`, and version --json.
func VersionCommand(p *Program) *Command {
	return &Command{
		Name:    "version",
		Summary: "The version (also --version)",
		Run: func(c *Context) error {
			c.Emit(nil, map[string]string{"version": p.Version}, func() string { return p.Version })
			return nil
		},
	}
}
