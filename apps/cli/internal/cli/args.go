package cli

import (
	"fmt"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// FlagType is what a flag takes.
type FlagType int

const (
	String FlagType = iota
	Bool
)

// Flag is one flag a command takes.
type Flag struct {
	Name string
	Type FlagType
	// Multiple keeps each value, in order.
	Multiple bool
	// Short is a one-letter alias, such as h for -h.
	Short string
	// Value is the value's placeholder in help, such as <minutes>.
	Value       string
	Description string
	// Hidden leaves it out of help, such as an old spelling.
	Hidden bool
	// Choices are the values it takes, for completion (and help's schema).
	Choices []string
	// Secret is a value never shown again, as it lets in whoever has it.
	Secret bool
	// Own is one whose value means something to its own command alone, as the cursor of a list does.
	Own bool
	// Tried are names people give it that it doesn't have, without their dashes: force and f for --yes.
	Tried []string
	// TriedWith is an option that whoever gave it one of those names needs too, such as --bind <domain> beside --protected:
	// it is in the line that is suggested.
	TriedWith string
}

// Parsed is a command line read against its flags.
type Parsed struct {
	strings  map[string][]string
	bools    map[string]bool
	Args     []string
	Rest     []string
	HasRest  bool
	Explicit map[string]bool
	// ArgAt is where in argv each of Args is.
	ArgAt []int
	// given is where in argv each flag is, with its value.
	given []givenFlag
	// LetterAt is how many arguments came before the one-letter flag last given for a flag that takes a value.
	LetterAt map[string]int
	// untaken are the flags given that aren't among its flags.
	untaken []untakenFlag
}

// untakenFlag is a flag the command line doesn't take: where in argv it is, the word it is given by, and its name without
// dashes or value.
type untakenFlag struct {
	at          int
	typed, name string
}

// givenFlag is a flag as it was given: the index of its first word in argv, and the one after its last, and whether by its
// one letter.
type givenFlag struct {
	from, to int
	flag     *Flag
	letter   bool
}

// Str is a string flag's last value, and whether it was given.
func (p *Parsed) Str(name string) (string, bool) {
	v := p.strings[name]
	if len(v) == 0 {
		return "", false
	}
	return v[len(v)-1], true
}

// List is a repeatable flag's values, in order.
func (p *Parsed) List(name string) []string { return p.strings[name] }

// Bool is a boolean flag's value; false when it wasn't given.
func (p *Parsed) Bool(name string) bool { return p.bools[name] }

// BoolSet is a boolean flag's value and whether it was given (--no-wait sets it false).
func (p *Parsed) BoolSet(name string) (bool, bool) {
	v, ok := p.bools[name]
	return v, ok
}

func findFlag(specs []Flag, name string) *Flag {
	for i := range specs {
		if specs[i].Name == name {
			return &specs[i]
		}
	}
	return nil
}

// triedFor is the flag that name, which none of specs has, is another name for (Flag.Tried); nil for none.
func triedFor(specs []Flag, name string) *Flag {
	for i := range specs {
		if slices.Contains(specs[i].Tried, name) {
			return &specs[i]
		}
	}
	return nil
}

// longFlags are the flags a one-letter one that isn't there may be short for, such as --env for -e.
func longFlags(specs []Flag, short string) []string {
	letter, _, _ := strings.Cut(short[1:], "=")
	var long []string
	for _, f := range specs {
		if len(letter) == 1 && !f.Hidden && strings.HasPrefix(f.Name, letter) {
			long = append(long, "--"+f.Name)
		}
	}
	return long
}

// nearestFlags are the flags whose names are a typo from name. Dashes aren't counted: with them, every name of three
// letters would be a typo from every other (--all from --url).
func nearestFlags(name string, specs []Flag) []string {
	var names []string
	for _, f := range specs {
		if !f.Hidden {
			names = append(names, f.Name)
		}
	}
	near := Nearest(name, names, 3)
	for i := range near {
		near[i] = "--" + near[i]
	}
	return near
}

// unknownFlag is the refusal of a flag the command doesn't take, with those it may have meant.
func unknownFlag(typed string, near []string) *Error {
	message := "unknown flag " + typed
	if hint := DidYouMean(near); hint != "" {
		message += "." + hint
	}
	return Usage(message)
}

// Parse reads argv against specs: `--flag value`, `--flag=value`, repeats, booleans (`--flag`, `--flag=false`,
// `--no-flag`), one-letter aliases, and `--`, after which everything is left as it is. An unknown flag or a missing
// value is a usage error: the first is answered, with what the rest of argv says, as what a mistake exits with can turn on
// the flags around it (Command.PassesCode).
func Parse(argv []string, specs []Flag) (*Parsed, error) {
	p := &Parsed{strings: map[string][]string{}, bools: map[string]bool{}, Explicit: map[string]bool{}, LetterAt: map[string]int{}}
	var mistake error
	wrong := func(err error) {
		if mistake == nil {
			mistake = err
		}
	}
	set := func(f *Flag, value string) {
		p.Explicit[f.Name] = true
		if f.Multiple {
			p.strings[f.Name] = append(p.strings[f.Name], value)
		} else {
			p.strings[f.Name] = []string{value}
		}
	}
	valueAfter := func(i int, label string) (string, error) {
		if i+1 >= len(argv) || strings.HasPrefix(argv[i+1], "--") {
			return "", Usage(label + " needs a value")
		}
		return argv[i+1], nil
	}
	for i := 0; i < len(argv); i++ {
		token := argv[i]
		if token == "--" {
			p.Rest, p.HasRest = argv[i+1:], true
			break
		}
		if strings.HasPrefix(token, "--") {
			name, inline, hasInline := strings.Cut(token[2:], "=")
			f := findFlag(specs, name)
			if f == nil {
				if positive := findFlag(specs, strings.TrimPrefix(name, "no-")); strings.HasPrefix(name, "no-") &&
					positive != nil && positive.Type == Bool && !hasInline {
					p.bools[positive.Name] = false
					p.Explicit[positive.Name] = true
					p.given = append(p.given, givenFlag{i, i + 1, positive, false})
					continue
				}
				p.untaken = append(p.untaken, untakenFlag{i, token, name})
				var near []string
				if tried := triedFor(specs, name); tried != nil {
					near = []string{"--" + tried.Name}
				} else {
					near = nearestFlags(name, specs)
				}
				wrong(unknownFlag("--"+name, near))
				continue
			}
			if f.Type == Bool || hasInline {
				p.given = append(p.given, givenFlag{i, i + 1, f, false})
			}
			if f.Type == Bool {
				switch {
				case !hasInline || inline == "true":
					p.bools[f.Name] = true
				case inline == "false":
					p.bools[f.Name] = false
				default:
					wrong(Usage("--" + name + ` takes no value (or true or false), not "` + inline + `"`))
				}
				p.Explicit[f.Name] = true
				continue
			}
			if hasInline {
				set(f, inline)
				continue
			}
			v, err := valueAfter(i, "--"+name)
			if err != nil {
				wrong(err)
				p.Explicit[f.Name] = true
				continue
			}
			set(f, v)
			p.given = append(p.given, givenFlag{i, i + 2, f, false})
			i++
			continue
		}
		if len(token) > 1 && token[0] == '-' && !(token[1] >= '0' && token[1] <= '9') {
			var f *Flag
			for j := range specs {
				if specs[j].Short != "" && specs[j].Short == token[1:] {
					f = &specs[j]
				}
			}
			if f == nil {
				name, _, _ := strings.Cut(token[1:], "=")
				p.untaken = append(p.untaken, untakenFlag{i, token, name})
				near := longFlags(specs, token)
				if tried := triedFor(specs, name); tried != nil {
					near = []string{"--" + tried.Name}
				}
				wrong(unknownFlag("-"+name, near))
				continue
			}
			if f.Type == Bool {
				p.bools[f.Name] = true
				p.Explicit[f.Name] = true
				p.given = append(p.given, givenFlag{i, i + 1, f, true})
				continue
			}
			p.LetterAt[f.Name] = len(p.Args)
			v, err := valueAfter(i, token)
			if err != nil {
				wrong(err)
				p.Explicit[f.Name] = true
				continue
			}
			set(f, v)
			p.given = append(p.given, givenFlag{i, i + 2, f, true})
			i++
			continue
		}
		p.Args, p.ArgAt = append(p.Args, token), append(p.ArgAt, i)
	}
	return p, mistake
}

// How a time is given, for help, by the unit a bare number is in: TimeUnits to a flag or argument that Minutes reads,
// SecondUnits to one Seconds does, and so on.
const (
	SecondUnits = "in seconds, or as 90s or 5m"
	TimeUnits   = "in minutes, or as 30m, 2h or 1d"
	HourUnits   = "in whole hours, or as 12h or 7d"
	DayUnits    = "in whole days, or as 48h or 30d"
)

var timeGiven = regexp.MustCompile(`^(\d+)([smhd]?)$`)

// timeUnit is a unit a time is read in: what a bare number is in, and what it must come to a whole number of.
type timeUnit struct {
	suffix  string
	seconds int64
	// units is how a time is given in it, for the refusal.
	units string
}

// read is a time a person gives, in whole units, of at least min: a bare number, or one with s, m, h or d after it, for
// seconds, minutes, hours and days. Seconds are only for what is read in them. what is the flag or argument.
func (u timeUnit) read(value, what string, min int64) (int64, error) {
	if given := timeGiven.FindStringSubmatch(value); given != nil && (given[2] != "s" || u.suffix == "s") {
		each := map[string]int64{"": u.seconds, "s": 1, "m": 60, "h": 3600, "d": 24 * 3600}[given[2]]
		n, err := strconv.ParseInt(given[1], 10, 64)
		if err == nil && n <= math.MaxInt64/each && n*each%u.seconds == 0 && n*each/u.seconds >= min {
			return n * each / u.seconds, nil
		}
	}
	atLeast := ""
	if min > 0 {
		atLeast = fmt.Sprintf(" of at least %d%s", min, u.suffix)
	}
	return 0, Usage(fmt.Sprintf(`%s must be a time%s, %s, not "%s"`, what, atLeast, u.units, value))
}

// Seconds is a time a person gives, in whole seconds, of at least min: a bare number is seconds.
func Seconds(value, what string, min int64) (int64, error) {
	return timeUnit{"s", 1, SecondUnits}.read(value, what, min)
}

// Minutes is a time a person gives, in whole minutes, of at least min: a bare number is minutes.
func Minutes(value, what string, min int64) (int64, error) {
	return timeUnit{"m", 60, TimeUnits}.read(value, what, min)
}

// Hours is a time a person gives, in whole hours, of at least min: a bare number is hours.
func Hours(value, what string, min int64) (int64, error) {
	return timeUnit{"h", 3600, HourUnits}.read(value, what, min)
}

// Days is a time a person gives, in whole days, of at least min: a bare number is days.
func Days(value, what string, min int64) (int64, error) {
	return timeUnit{"d", 24 * 3600, DayUnits}.read(value, what, min)
}
