package cli

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

func TestParse(t *testing.T) {
	specs := []Flag{
		{Name: "name", Type: String}, {Name: "label", Type: String, Multiple: true},
		{Name: "all", Type: Bool}, {Name: "wait", Type: Bool}, {Name: "help", Type: Bool, Short: "h"},
	}
	p, err := Parse([]string{"a", "--name", "x", "--label=k=v", "--label", "j=w", "--all", "--no-wait", "-h", "b", "--", "ls", "--all"}, specs)
	if err != nil {
		t.Fatal(err)
	}
	if name, _ := p.Str("name"); name != "x" {
		t.Errorf("name %q", name)
	}
	if got := strings.Join(p.List("label"), ","); got != "k=v,j=w" {
		t.Errorf("labels %q", got)
	}
	if wait, set := p.BoolSet("wait"); wait || !set {
		t.Errorf("--no-wait: %v %v", wait, set)
	}
	if !p.Bool("all") || !p.Bool("help") {
		t.Error("booleans")
	}
	if strings.Join(p.Args, " ") != "a b" || strings.Join(p.Rest, " ") != "ls --all" || !p.HasRest {
		t.Errorf("args %v rest %v", p.Args, p.Rest)
	}
	for argv, want := range map[string]string{
		"--nmae x":    "unknown flag --nmae. Did you mean --name?",
		"--name":      "--name needs a value",
		"--all=maybe": `--all takes no value (or true or false), not "maybe"`,
		"-q":          "unknown flag -q",
		"-n x":        "unknown flag -n. Did you mean --name?",
	} {
		_, err := Parse(strings.Fields(argv), specs)
		var e *Error
		if !errors.As(err, &e) || e.Message != want || e.Exit != ExitUsage {
			t.Errorf("%s: %v", argv, err)
		}
	}
	// A negative number is a value, not a flag.
	if p, err := Parse([]string{"-5"}, specs); err != nil || p.Args[0] != "-5" {
		t.Errorf("-5: %v %v", p, err)
	}
}

func TestMinutes(t *testing.T) {
	for given, want := range map[string]int64{"5": 5, "30": 30, "30m": 30, "2h": 120, "1d": 1440, "30d": 43200} {
		if got, err := Minutes(given, "--idle-stop", 5); err != nil || got != want {
			t.Errorf("%s: %d, %v", given, got, err)
		}
	}
	for _, given := range []string{"", "0", "4m", "-5", "1.5h", "30s", "1h30m", "2 h", "never", "99999999999999999999", "9223372036854775807d"} {
		_, err := Minutes(given, "--idle-stop", 5)
		var refused *Error
		want := `--idle-stop must be a time of at least 5m, in minutes, or as 30m, 2h or 1d, not "` + given + `"`
		if !errors.As(err, &refused) || refused.Exit != ExitUsage || refused.Message != want {
			t.Errorf("%q: %v", given, err)
		}
	}
}

// A bare number is in the flag's own unit, and a time with a unit must come to a whole number of it.
func TestTimesInOtherUnits(t *testing.T) {
	type reader = func(value, what string, min int64) (int64, error)
	for name, c := range map[string]struct {
		read  reader
		min   int64
		given map[string]int64
		bad   []string
		says  string
	}{
		"seconds": {Seconds, 0, map[string]int64{"0": 0, "300": 300, "90s": 90, "5m": 300, "10m": 600, "1h": 3600},
			[]string{"", "5 m", "1.5m", "-1", "5M", "9223372036854775807m"}, "--x must be a time, in seconds, or as 90s or 5m, not "},
		"hours": {Hours, 1, map[string]int64{"168": 168, "12h": 12, "7d": 168, "120m": 2},
			[]string{"0", "90m", "3600s", "never"}, "--x must be a time of at least 1h, in whole hours, or as 12h or 7d, not "},
		"days": {Days, 1, map[string]int64{"30": 30, "30d": 30, "48h": 2},
			[]string{"0", "0d", "36h", "86400s"}, "--x must be a time of at least 1d, in whole days, or as 48h or 30d, not "},
	} {
		for given, want := range c.given {
			if got, err := c.read(given, "--x", c.min); err != nil || got != want {
				t.Errorf("%s %s: %d, %v", name, given, got, err)
			}
		}
		for _, given := range c.bad {
			_, err := c.read(given, "--x", c.min)
			var refused *Error
			if !errors.As(err, &refused) || refused.Exit != ExitUsage || refused.Message != c.says+`"`+given+`"` {
				t.Errorf("%s %q: %v", name, given, err)
			}
		}
	}
}

func TestNearest(t *testing.T) {
	words := []string{"new", "list", "info", "snapshot", "sizes", "stop", "start"}
	for typed, want := range map[string]string{"nwe": "new", "lsit": "list", "snap": "snapshot", "stpo": "stop"} {
		if got := Nearest(typed, words, 3); len(got) == 0 || got[0] != want {
			t.Errorf("%s: %v", typed, got)
		}
	}
	if got := Nearest("frobnicate", words, 3); len(got) != 0 {
		t.Errorf("frobnicate: %v", got)
	}
	if got := DidYouMean([]string{"a", "b", "c"}); got != " Did you mean a, b or c?" {
		t.Error(got)
	}
}

func TestFailures(t *testing.T) {
	apiErr := &api.Error{Status: 401, Code: "unauthenticated", Message: "A bearer is needed"}
	f := FailureOf(apiErr, func(*api.Error) string { return "Sign in" })
	if f.Exit != ExitSignIn || f.Hint != "Sign in" {
		t.Errorf("%+v", f)
	}
	if got := FailureText("kantel", f, false, "", Styler{}); got != "kantel: unauthenticated: A bearer is needed\nSign in\n" {
		t.Errorf("%q", got)
	}
	var line map[string]Failure
	if err := json.Unmarshal([]byte(FailureText("kantel", f, true, "", Styler{})), &line); err != nil || line["error"].Code != "unauthenticated" {
		t.Errorf("json: %v %+v", err, line)
	}
	usage := FailureOf(Usage("info needs <id>"), nil)
	if got := FailureText("kantel", usage, false, "kantel info <id> [flags]", Styler{}); got != "kantel: info needs <id>\nUsage: kantel info <id> [flags]\n" {
		t.Errorf("%q", got)
	}
	unreachable := FailureOf(&api.UnreachableError{Origin: "https://k.test", Err: errors.New("refused")}, nil)
	if unreachable.Code != "unreachable" || unreachable.Exit != ExitFailed {
		t.Errorf("%+v", unreachable)
	}
	if !WantsJSON([]string{"list", "--json"}) || WantsJSON([]string{"exec", "x", "--", "jq", "--json"}) {
		t.Error("WantsJSON")
	}
}

func TestColourAndTables(t *testing.T) {
	if !ColourFor(true, Env{}, false) || ColourFor(false, Env{}, false) || ColourFor(true, Env{"NO_COLOR": "1"}, false) ||
		ColourFor(true, Env{"TERM": "dumb"}, false) || ColourFor(true, Env{}, true) || !ColourFor(false, Env{"FORCE_COLOR": "1"}, false) {
		t.Error("ColourFor")
	}
	s := Styler{On: true}
	table := Table(s, []string{"A", "B"}, [][]string{{s.State("running"), "x"}, {"longer", "y"}})
	if got := Plain(table); got != "A        B\nrunning  x\nlonger   y" {
		t.Errorf("%q", got)
	}
	if tone, ok := StateTone("running (host unreachable)"); !ok || tone != Yellow {
		t.Errorf("a running sandbox whose host is away: %v %v", tone, ok)
	}
	if tone, ok := StateTone("error: out of memory"); !ok || tone != Red {
		t.Error("error tone")
	}
	if got := Fields(Styler{}, []Field{{"id", "x"}, {"empty", ""}, {"longer", "y"}}); got != "id      x\nlonger  y" {
		t.Errorf("%q", got)
	}
}

func TestNormaliseURL(t *testing.T) {
	for in, want := range map[string]string{
		"kantel.example":           "https://kantel.example/v1",
		"https://kantel.example/":  "https://kantel.example/v1",
		"http://localhost:8080/v1": "http://localhost:8080/v1",
		"localhost:8080":           "http://localhost:8080/v1",
	} {
		if got, err := NormaliseURL(in); err != nil || got != want {
			t.Errorf("%s: %s %v", in, got, err)
		}
	}
	if _, err := NormaliseURL("ftp://x"); err == nil {
		t.Error("ftp")
	}
}

func TestCompletionScripts(t *testing.T) {
	for _, shell := range Shells {
		script := CompletionScript("kantel-admin", shell)
		if !strings.Contains(script, "kantel-admin __complete --") || !strings.Contains(script, "_kantel_admin") {
			t.Errorf("%s: %s", shell, script)
		}
	}
	if got := CandidateLines([]Candidate{{"save", "Keep  it"}, {"take", ""}, {"save", "again"}}, "s"); got != "save\tKeep it\n" {
		t.Errorf("%q", got)
	}
}

// A note while a spinner turns has a line of its own.
func TestANoteGoesOverASpinner(t *testing.T) {
	var said bytes.Buffer
	c := &Context{IO: &IO{Stderr: &said}, ErrStyle: Styler{On: true}}
	_ = c.Spin("Starting…", func() error {
		c.Note("trying again")
		return nil
	})
	c.Note("done")
	if got := said.String(); !strings.Contains(got, clearLine+"trying again\n") || !strings.HasSuffix(got, clearLine+"done\n") {
		t.Errorf("%q", got)
	}
}
