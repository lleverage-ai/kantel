package kantel

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// guessed is the lines a refusal says were meant, each without what it is for.
func guessed(stderr string) []string {
	var lines []string
	for _, line := range strings.Split(stderr, "\n") {
		if one, ok := strings.CutPrefix(line, "Did you mean: "); ok {
			lines = append(lines, one)
		} else if at := strings.Index(line, "kantel "); at > 0 && strings.HasPrefix(line, "  ") && strings.Contains(stderr, "Did you mean one of these?\n") {
			lines = append(lines, line[at:])
		}
	}
	return lines
}

// What people type first is answered with the line to paste, filled in with what they typed, and nothing is asked of
// Kantel: a guess is said, never run.
func TestFirstGuessesAreAnsweredWithTheLine(t *testing.T) {
	rules := func(action, domain string) []string {
		return []string{"kantel grant <sandbox> " + action + " " + domain, "kantel env grant <env> " + action + " " + domain,
			"kantel egress policy " + action + " " + domain}
	}
	anyRule := []string{"kantel grant <sandbox> <allow|deny> <domain>", "kantel env grant <env> <allow|deny> <domain>",
		"kantel egress policy <allow|deny> <domain…>"}
	for typed, want := range map[string][]string{
		"new web":               {"kantel new --name web"},
		"create web --size big": {"kantel new --name web --size big"},
		"sandbox create web":    {"kantel new --name web"},
		"new snap_1":            {"kantel new --from snap_1"},
		"new web api":           nil,
		"new web --name api":    nil,
		"new -- web":            nil,
		"fork web copy":         {"kantel fork web --name copy"},

		// A kind or a size of sandbox is no name, beside a name or without one.
		"new isolate":                   {"kantel new --type isolate"},
		"new microvm --idle-stop 30m":   {"kantel new --type microvm --idle-stop 30m"},
		"create MicroVM":                {"kantel new --type microvm"},
		"new vm":                        {"kantel new --type microvm"},
		"new large":                     {"kantel new --size large"},
		"new isolate web":               {"kantel new --type isolate --name web"},
		"new web isolate":               {"kantel new --name web --type isolate"},
		"new isolate --name web":        {"kantel new --type isolate --name web"},
		"new large microvm web":         {"kantel new --size large --type microvm --name web"},
		"new --isolate":                 {"kantel new --type isolate"},
		"new --microvm web --no-wait":   {"kantel new --type microvm --name web --no-wait"},
		"new --kind isolate --mem 4":    {"kantel new --type isolate --memory 4"},
		"new isolate microvm":           nil,
		"new isolate --type microvm":    nil,
		"new large --size small":        nil,
		"new isolate web api":           nil,
		"new isolate -- web":            nil,
		"new --isolate --frobnicate":    nil,
		"new isolate sbx_1":             nil,
		"new isolates-of-web --size xs": {"kantel new --name isolates-of-web --size xs"},

		// A value that was to be secret is never one flag away from being a plain variable.
		"env set dev K=v --secret":                       {"kantel env set dev 'K=<value>' --protected --bind <domain>"},
		"env set dev --private K=v":                      {"kantel env set dev --protected 'K=<value>' --bind <domain>"},
		"env set dev K --sensitive --stdin":              {"kantel env set dev K --protected --value-stdin --bind <domain>"},
		"env set dev K=v --secret --bind api.test":       {"kantel env set dev 'K=<value>' --protected --bind api.test"},
		"env set dev K=v --secret --bind=api.test":       {"kantel env set dev 'K=<value>' --protected --bind=api.test"},
		"env set dev K=v --secret --domain api.test":     {"kantel env set dev 'K=<value>' --protected --bind api.test"},
		"env set dev K=v --secret=false":                 {"kantel env set dev 'K=<value>' --protected=false"},
		"env set dev K=v --protected --host api.test":    {"kantel env set dev 'K=<value>' --protected --bind api.test"},
		"env set --env dev --secret -- K=v":              {"kantel env set --bind <domain> --env dev --protected -- 'K=<value>'"},
		"env set dev K=v --public":                       {"kantel env set dev 'K=<value>' --plain"},
		"env set dev K=v --secret --plain":               nil,
		"env set dev K=v --secret --frobnicate api.test": nil,

		"exec -it web bash":                           {"kantel ssh web"},
		"exec -ti web -- /bin/sh":                     {"kantel ssh web"},
		"exec -it --account work web bash":            {"kantel ssh web --account work"},
		"exec -it web npm test":                       {"kantel ssh web", "kantel exec web -- npm test"},
		"exec -it --cwd /srv web npm test":            {"kantel exec --cwd /srv web -- npm test"},
		"exec -it --cwd /srv web bash":                nil,
		"exec -it web docker run -d x":                {"kantel ssh web", "kantel exec web -- docker run -d x"},
		"ssh -it web top":                             {"kantel ssh web", "kantel ssh web -- top"},
		"snapshot take web base --memory --label a.b": {"kantel snapshot save web base --memory --label a.b"},
		"snapshot create --memory":                    {"kantel snapshot take --memory <sandbox>", "kantel snapshot save --memory <sandbox> <name>"},
		"snapshot create web --replace":               {"kantel snapshot save --replace <sandbox> <name>"},
		"sizes big --on box":                          {"kantel new --size big --on box"},
		"scp -r web:/srv":                             {"kantel scp web:/srv . -r"},
		"stop --all --pause":                          {"kantel stop <sandbox…> --pause", "kantel list --all"},
		"ps -a web --cursor eyJhIjoxfQ==":             {"kantel ps web --cursor eyJhIjoxfQ=="},
		"ps --cursor abc":                             {"kantel ps <sandbox> --cursor abc"},
		"egress web allow github.com --denied":        nil,
		"run --rm web":                                {"kantel exec <sandbox> -- <command…>", "kantel new"},
		"exec -i web -- cat":                          {"kantel exec --stdin web -- cat"},
		"ssh -it web":                                 {"kantel ssh web"},
		"exec -w /srv web -- ls -la":                  {"kantel exec --cwd /srv web -- ls -la"},
		"exec web ls -it":                             nil,
		"run web ls":                                  {"kantel exec web ls"},
		"run web ls -la":                              {"kantel exec web -- ls -la"},
		"run -it web bash":                            {"kantel ssh web"},
		"run":                                         {"kantel exec <sandbox> -- <command…>", "kantel new"},
		"shell web":                                   {"kantel ssh web"},
		"--account work shell web":                    {"kantel ssh --account work web"},
		"logs web -n 20":                              {"kantel logs web --tail 20"},
		"rule":                                        anyRule,
		"rules":                                       anyRule,
		"allow github.com":                            rules("allow", "github.com"),
		"egress allow github.com":                     rules("allow", "github.com"),
		"egress deny github.com":                      rules("deny", "github.com"),
		"egress web allow github.com":                 {"kantel grant web allow github.com"},
		"allow web github.com":                        {"kantel grant <sandbox> allow <domain>", "kantel env grant <env> allow <domain>", "kantel egress policy allow <domain…>"},
		"grant add web allow github.com":              {"kantel grant web allow github.com"},
		"egress set nothing":                          {"kantel egress policy set nothing"},
		"snapshot create web":                         {"kantel snapshot take web"},
		"snapshots create web base":                   {"kantel snapshot save web base"},
		"snapshot create":                             {"kantel snapshot take <sandbox>", "kantel snapshot save <sandbox> <name>"},
		"create snapshot web":                         {"kantel snapshot take web"},
		"snapshot take web base":                      {"kantel snapshot save web base"},
		"snapshot restore snap_1":                     {"kantel new --from snap_1"},
		"restore":                                     {"kantel new --from <snapshot>"},
		"list snapshots":                              {"kantel snapshot list"},
		"port add web 3000":                           {"kantel port expose web 3000"},
		"port add":                                    {"kantel port expose <sandbox> <port>"},
		"port delete web 3000":                        {"kantel port hide web 3000"},
		"help port add":                               {"kantel port expose <sandbox> <port>"},
		"stop --all":                                  {"kantel stop <sandbox…>", "kantel list --all"},
		"rm -f web":                                   {"kantel delete --yes web"},
		"files rm -rf web /srv/old":                   {"kantel files rm --recursive web /srv/old"},
		"rm -f web --frobnicate":                      nil,
		"kill web":                                    {"kantel stop web", "kantel ps web"},
		"ps":                                          {"kantel list", "kantel ps <sandbox>"},
		"ps -a web":                                   {"kantel ps web"},
		"ls web":                                      {"kantel info web"},
		"ls -a":                                       {"kantel list --all"},
		"pause web":                                   {"kantel stop --pause web"},
		"pause":                                       {"kantel stop --pause <sandbox…>"},
		"unpause web":                                 {"kantel resume web"},
		"upgrade":                                     {"kantel update", "kantel upgrade <sandbox>"},
		"cp a.txt web:/srv/":                          {"kantel scp a.txt web:/srv/"},
		"download web:/srv/a.txt":                     {"kantel scp web:/srv/a.txt ."},
		"push web . /srv":                             {"kantel push web . --to /srv"},
		"account use work":                            {"kantel org use work"},
		"org invite a@b.test":                         {"kantel invite create --email a@b.test"},
		"key rm key_1":                                {"kantel key revoke key_1"},
		"env get backend":                             {"kantel env show backend"},
		"env add web backend":                         {"kantel env attach web backend", "kantel env set web backend"},
		"new --mem 8 --cpus 4":                        {"kantel new --memory 8 --vcpus 4"},
		"update 1.2.3":                                {"kantel update --version 1.2.3"},
		"config set url https://k.test":               {"kantel login --url <url>", "kantel org use <account>"},
		"crete web":                                   {"kantel new --name web"},
		"port lsit web":                               {"kantel port list web"},
		"snapshto take web":                           {"kantel snapshot take web"},
		"frobnicate web":                              nil,
		"delete files --url http://x.test/":           nil,
	} {
		r := run(t, strings.Fields(typed), opts{})
		if r.Code != cli.ExitUsage && r.Code != cli.ExitOwn {
			t.Errorf("%s: exit %d: %s", typed, r.Code, r.Stderr)
		}
		eq(t, typed+": calls", len(r.Calls), 0)
		eq(t, typed+": says", strings.Join(guessed(r.Stderr), "\n"), strings.Join(want, "\n"))
		// A whole line is one kantel takes, but for what only running it finds: here that nothing is there.
		for _, line := range want {
			if words := strings.Fields(line)[1:]; !strings.Contains(line, "<") {
				if wrong := usageError(t, "kantel", words); strings.Contains(wrong, "unknown flag") || strings.Contains(wrong, " takes no ") || strings.Contains(wrong, " needs ") {
					t.Errorf("%s says %q, which is refused: %s", typed, line, wrong)
				}
			}
		}
	}
	quoted := run(t, []string{"new", "it's mine"}, opts{}).Stderr
	contains(t, "quoted for a shell", quoted, `Did you mean: kantel new --name 'it'\''s mine'`+"\n")
	several := run(t, []string{"allow", "github.com"}, opts{}).Stderr
	contains(t, "what each is for", several, "\n  One sandbox:                   kantel grant <sandbox> allow github.com\n")
	asJSON := run(t, []string{"new", "web", "--json"}, opts{}).Stderr
	contains(t, "as JSON", asJSON, `"hint":"Did you mean: kantel new --name web --json"`)
}

// A word that is taken for a sandbox's name is looked up, as there may be one, and only then is what else it may mean said.
func TestAWordThatMayBeASandboxIsLookedUpFirst(t *testing.T) {
	none := routes{"GET /v1/sandboxes": func(call) any { return map[string]any{"items": []any{}} }}
	r := run(t, []string{"egress", "rules"}, opts{routes: none})
	eq(t, "exit", r.Code, 1)
	contains(t, "no such sandbox", r.Stderr, `there is no sandbox called "rules" in this account`)
	contains(t, "where they are", r.Stderr, "kantel list --all shows its sandboxes, and --account another account's.\nDid you mean one of these?\n")
	contains(t, "what it may mean", r.Stderr, "kantel grant <sandbox> <allow|deny> <domain>\n")
	contains(t, "kubectl's order", run(t, []string{"get", "snapshots"}, opts{routes: none}).Stderr, "Did you mean: kantel snapshot info <snapshot>\n")
	notContains(t, "no name to guess from", run(t, []string{"info", "web"}, opts{routes: none}).Stderr, "Did you mean")
	// One called files is only asked about, not taken for the group.
	notContains(t, "a sandbox with a group's name", run(t, []string{"delete", "files"}, opts{}).Stderr, "Did you mean")
}

// Whoever reads a refusal, in a CI job's log say, learns no key, invite's code, header or variable's value from it.
func TestARefusalRepeatsNothingSecret(t *testing.T) {
	for _, typed := range []string{
		"login ksk_hunter2", "login --token kpt_hunter2", "login --token=kpt_hunter2", "new ksk_hunter2", "fork web kpt_hunter2", "--key ksk_hunter2 new web",
		"new web --key=ksk_hunter2", "list web --api-key ksk_hunter2", "run web ls -la --key ksk_hunter2", "exec -it web -- ls --key ksk_hunter2",
		"exec -it --key ksk_hunter2 web ls", "env add web A=hunter2", "env set web A=b C=hunter2", "env set A=hunter2", "env sett web A=hunter2",
		"env sett --env web A=hunter2", "secrets set A=hunter2", "secret put web A=hunter2", "new A=hunter2", "ksk_hunter2",
		"telemetry add https://x.test --header authorization=hunter2", "telemetry sett https://x.test --header=authorization=hunter2",
		"org jion hunter2", "org jion -- hunter2", "org join a -- hunter2 b", "env delete -- --key hunter2", "port open -- --key hunter2", "help deny A=hunter2",
		"new isolate ksk_hunter2", "new isolate A=hunter2", "new --isolate A=hunter2", "env set web A=hunter2 --secret", "env set web --secret A=hunter2 --domain x.test",
		"env set web A=hunter2 --protected --plain", "org join hunter2 more", "invite accept hunter2", "port add web ksk_hunter2", "help ksk_hunter2",
		"new web --env A=hunter2", "new web --env=A=hunter2", "new web -e A=hunter2", "new --mem 8 --env A=hunter2", "new --mem 8 -e A=ksk_hunter2",
		"fork web copy --label A=hunter2", "exec -it -e A=hunter2 web ls", "exec --env=A=hunter2 web ls -la", "exec -it web -- kantel --key=ksk_hunter2 list",
		"exec web sh -c TOKEN=ksk_hunter2", "exec web curl -H x:ksk_hunter2", "run web -- env A=kpt_hunter2", "ssh web env A=ksk_hunter2",
		"env grant web A=hunter2 x.test", "grant web A=hunter2 x.test", "port expose web A=hunter2", "extend web A=hunter2", "delete A=hunter2",
		"new --memory ksk_hunter2", "new --env =hunter2", "telemetry set https://x.test --header X:hunter2",
		"env set web --bind A=hunter2 X=y", "new web --env =hunter2", "new web -e =hunter2", "new web --env a/b=hunter2", "exec -i web --env =hunter2 -- cat", "new --label ksk_hunter2", "stop --wait=A=hunter2 web", "new --ksk_hunter2", "env unset web A=hunter2 x",
	} {
		for _, asJSON := range []string{"", " --json"} {
			r := run(t, strings.Fields(typed+asJSON), opts{})
			notContains(t, typed+asJSON, r.Stderr+r.Stdout, "hunter2")
			eq(t, typed+asJSON+": calls", len(r.Calls), 0)
		}
	}
	twice := run(t, []string{"stop", "ksk_hunter2", "ksk_hunter2"}, opts{}).Stderr
	notContains(t, "as a sandbox's name", twice, "hunter2")
	contains(t, "a key as an argument", run(t, []string{"login", "ksk_hunter2"}, opts{}).Stderr,
		`Did you mean: printf %s "$KANTEL_API_KEY" | kantel login --key-stdin`+"\n")
}

// Every guess in the table names a command there is, for words that aren't one; and a flag's other names are no flag's own.
func TestTheGuessesAreOfCommandsAndFlagsThereAre(t *testing.T) {
	p := Program()
	groups := map[string]bool{}
	for _, g := range p.Groups {
		groups[g.Name] = true
	}
	for typed, guesses := range p.Instead {
		if words := strings.Fields(typed); commandCalled(p, words) != nil || len(words) == 1 && (groups[typed] || p.GroupAliases[typed] != "") {
			t.Errorf("%q is a command, and so is never guessed from", typed)
		}
		if first, second, two := strings.Cut(typed, " "); two && p.GroupAliases[first] != "" {
			t.Errorf("%q is never looked up: say %q", typed, p.GroupAliases[first]+" "+second)
		}
		for _, g := range guesses {
			words := g.Line.Words()
			for len(words) > 0 && commandCalled(p, words) == nil && !(len(words) == 1 && groups[words[0]]) {
				words = words[:len(words)-1]
			}
			if len(words) == 0 {
				t.Errorf("%q means %q, which starts with no command", typed, g.Line.Words())
			}
		}
	}
	for _, c := range p.Commands() {
		flags := slices.Concat(p.GlobalFlags, c.Flags)
		for _, f := range flags {
			if with := strings.Fields(f.TriedWith); len(with) > 0 && flagOf(p, c, with[0]) == nil {
				t.Errorf("%s: --%s goes with %s, which is no flag of it", c.Name, f.Name, with[0])
			}
			for _, name := range f.Tried {
				if slices.ContainsFunc(flags, func(o cli.Flag) bool { return o.Name == name || o.Short == name }) {
					t.Errorf("%s: --%s has the other name %s, which is a flag of its own", c.Name, f.Name, name)
				}
			}
		}
	}
}

// -f is how docker and kubectl follow, which kantel logs does anyway.
func TestLogsTakesFollow(t *testing.T) {
	show := func(typed string) (result, string) {
		var asked []string
		r := run(t, strings.Fields(typed), opts{routes: routes{
			commandFollow: followed(&asked, step{stdout: "one\n"}, step{stdout: "one\ntwo\n", end: map[string]any{"state": "exited", "exitCode": 3}}),
		}})
		return r, strings.Join(asked, ", ")
	}
	plain, asked := show("logs sbx_test1 cmd_1")
	eq(t, "its output and exit code", fmt.Sprintln(plain.Stdout, plain.Code), "one\ntwo\n 3\n")
	for _, typed := range []string{"logs -f sbx_test1 cmd_1", "logs sbx_test1 cmd_1 --follow", "attach sbx_test1 cmd_1 -f"} {
		got, as := show(typed)
		eq(t, typed, fmt.Sprintln(got.Stdout, got.Code, as), fmt.Sprintln(plain.Stdout, plain.Code, asked))
	}
	once, asked := show("logs sbx_test1 cmd_1 --no-follow")
	got, as := show("logs sbx_test1 cmd_1 --follow=false")
	eq(t, "--follow=false", fmt.Sprintln(got.Stdout, got.Code, as), fmt.Sprintln(once.Stdout, once.Code, asked))
	both := run(t, strings.Fields("logs sbx_1 -f --no-follow"), opts{})
	eq(t, "both", both.Code, cli.ExitOwn)
	contains(t, "both", both.Stderr, "give --follow or --no-follow, not both")
}

func TestCompletionNamesTheShells(t *testing.T) {
	r := run(t, []string{"completion"}, opts{})
	contains(t, "the shells", r.Stderr, "completion needs <shell>: bash, zsh or fish\nUsage:")
	r = run(t, []string{"completion"}, opts{env: cli.Env{"SHELL": "/usr/bin/fish"}})
	contains(t, "its own", r.Stderr, "Did you mean: kantel completion fish\n")
	eq(t, "offered", run(t, []string{"__complete", "--", "completion", ""}, opts{}).Stdout, "bash\t\nzsh\t\nfish\t\n")
}

// offeredFor is the lines kantel says for what was typed, and all it said.
func offeredFor(t *testing.T, typed ...string) ([]string, string) {
	t.Helper()
	r := run(t, typed, opts{})
	eq(t, strings.Join(typed, " ")+": calls", len(r.Calls), 0)
	return guessed(r.Stderr), r.Stderr
}

// commandOfLine is the command a suggested line is of.
func commandOfLine(line string) *cli.Command {
	words := strings.Fields(line)[1:]
	for n := min(3, len(words)); n > 0; n-- {
		if c := commandCalled(Program(), words[:n]); c != nil {
			return c
		}
	}
	return nil
}

// given is a flag as it is typed, with a value where it takes one.
func given(f cli.Flag) []string {
	if f.Type == cli.Bool {
		return []string{"--" + f.Name}
	}
	return []string{"--" + f.Name, "5"}
}

// Of every entry in the table, each line offered has the option that was given, where its command takes one, whether it is
// a whole line or its usage; and says so where it doesn't.
func TestEveryEntryKeepsTheOptionsItsCommandTakes(t *testing.T) {
	t.Parallel()
	checked := 0
	for typed, guesses := range Program().Instead {
		if commandCalled(Program(), strings.Fields(typed)[:1]) != nil {
			// Its first word is a command, whose own flags these then are.
			continue
		}
		for _, g := range guesses {
			to := commandOfLine("kantel " + strings.Join(g.Line.Words(), " "))
			if to == nil {
				continue
			}
			for _, f := range slices.Concat(Program().GlobalFlags, to.Flags) {
				if f.Name == "help" || f.Name == "json" {
					continue
				}
				lines, said := offeredFor(t, append(strings.Fields(typed), given(f)...)...)
				found := false
				for _, line := range lines {
					offered := commandOfLine(line)
					found = found || offered != nil && offered.Name == to.Name
					if offered == nil || flagOf(Program(), offered, "--"+f.Name) == nil {
						contains(t, typed+" --"+f.Name+" says", said, "takes --"+f.Name+".")
					} else if !strings.Contains(line, "--"+f.Name) {
						t.Errorf("%s --%s: %q has lost it", typed, f.Name, line)
					}
				}
				if !found {
					t.Errorf("%s --%s: %s isn't offered: %s", typed, f.Name, to.Name, said)
				}
				checked++
			}
		}
	}
	if checked < 500 {
		t.Errorf("only %d were checked", checked)
	}
}

// Of every command that says what its refused lines meant, each option it takes is in each line it then offers, or that
// line isn't offered. The ones let go of mean nothing to the other command.
func TestEveryRefusalKeepsTheOptionsGiven(t *testing.T) {
	t.Parallel()
	refused := map[string][]string{
		"new": {"new web", "new snap_1", "new isolate web", "new --microvm"}, "fork": {"fork web copy"}, "list": {"list web"}, "sizes": {"sizes big"},
		"ps": {"ps", "ps -a", "ps -a web"}, "kill": {"kill web"}, "scp": {"scp web:/srv"}, "push": {"push web . /srv"}, "sync": {"sync web . /srv"},
		"egress": {"egress web allow github.com"}, "snapshot take": {"snapshot take web base"}, "upgrade": {"upgrade"}, "update": {"update 1.2.3"},
		"invite create": {"invite create a@b.test"}, "login": {"login --token x", "login ksk_x"}, "completion": {"completion"},
		"exec": {"exec -it web bash", "exec -it web ls", "exec -i web -- cat", "exec -w /srv web -- ls"}, "ssh": {"ssh -it web", "ssh -it web ls"},
		"start": {"start --all"}, "stop": {"stop --all"}, "resume": {"resume --all"}, "recover": {"recover --all"}, "delete": {"delete --all"},
	}
	needless := map[string][]string{"list": {"all", "label", "on", "mine", "cursor"}}
	for _, c := range Program().Commands() {
		lines := refused[c.Name]
		if c.Meant != nil && len(lines) == 0 {
			t.Errorf("%s has guesses of its own, and none is tried here", c.Name)
		}
		for _, line := range lines {
			for _, f := range slices.Concat(Program().GlobalFlags, c.Flags) {
				if f.Name == "help" || f.Name == "json" {
					continue
				}
				name := strings.Fields(c.Name)
				typed := slices.Concat(name, given(f), strings.Fields(line)[len(name):])
				offered, _ := offeredFor(t, typed...)
				for _, got := range offered {
					to := commandOfLine(got)
					switch {
					case strings.Contains(got, "--"+f.Name) || strings.HasPrefix(got, "kantel list --all") && c.Name != "ps":
					case to.Name != c.Name && flagOf(Program(), to, "--"+f.Name) == nil && slices.Contains(needless[c.Name], f.Name):
					default:
						t.Errorf("%s: %q has lost --%s", strings.Join(typed, " "), got, f.Name)
					}
				}
			}
		}
	}
}

// A line that is suggested is, to a shell, exactly the words that were meant, whatever was typed.
func TestASuggestedLineIsSafeToPaste(t *testing.T) {
	// A kantel that only says what it was given.
	const words = "kantel() { for word; do printf '%s\\n' \"[$word]\"; done; }\n"
	for _, typed := range []string{"< x; touch PWNED #>", "<sandbox>", "<x>", "$(touch PWNED)", "`touch PWNED`", "a;touch PWNED", "it's", `back\slash\`, "two  words", "*",
		"~", "a&touch PWNED", "\"", "-", "$HOME", "!!", "{a,b}", "new\nline", "#", "", "=ls"} {
		for _, c := range []struct{ typed, want []string }{
			{[]string{"cp", typed, "web:/b"}, []string{"scp", typed, "web:/b"}},
			{[]string{"new", typed}, []string{"new", "--name", typed}},
			{[]string{"list", typed}, []string{"info", typed}},
			{[]string{"fork", "web", "--snapshot", typed, "copy"}, []string{"fork", "web", "--snapshot", typed, "--name", "copy"}},
			{[]string{"snapshot", "create", "--description", typed, "web"}, []string{"snapshot", "take", "--description", typed, "web"}},
			{[]string{"exec", "-t", "web", "echo", typed}, []string{"exec", "web", "--", "echo", typed}},
			{[]string{"exec", "web", "echo", typed, "-n"}, []string{"exec", "web", "--", "echo", typed, "-n"}},
		} {
			if typed == "-" && c.typed[0] == "new" {
				continue
			}
			said := run(t, c.typed, opts{}).Stderr
			line := ""
			for _, mark := range []string{"The command alone:  ", "Did you mean: ", "before it: "} {
				if _, after, ok := strings.Cut(said, mark); ok && line == "" {
					line, _, _ = strings.Cut(after, "\nUsage: ")
					line, _, _ = strings.Cut(line, "\n\"kantel help")
				}
			}
			dir := t.TempDir()
			for _, shell := range []string{"/bin/sh", "/bin/bash"} {
				if _, err := os.Stat(shell); err != nil {
					continue
				}
				sh := exec.Command(shell, "-c", words+line)
				sh.Dir = dir
				got, err := sh.Output()
				if want := "[" + strings.Join(c.want, "]\n[") + "]\n"; err != nil || string(got) != want {
					t.Errorf("%q: %s reads %s as %q, %v", c.typed, shell, line, got, err)
				}
			}
			eq(t, fmt.Sprintf("%q ran something", c.typed), namesIn(t, dir), "")
		}
	}
}

// What is taken out of a refusal is never taken out of the line it suggests too, where the same letters may be part of
// another word and its quotes.
func TestALineIsSafeToPasteWhateverItsValuesAre(t *testing.T) {
	const words = "kantel() { for word; do printf '%s\\n' \"[$word]\"; done; }\n"
	for _, c := range []struct{ typed, want []string }{
		{[]string{"exec", "-i", "--env", "A=b", "--cwd", "keep /tmp/A=boutput.txt", "web", "--", "cat"},
			[]string{"exec", "--stdin", "--env", "A=<value>", "--cwd", "keep /tmp/A=boutput.txt", "web", "--", "cat"}},
		{[]string{"exec", "-i", "--env=A=b", "--cwd", "keep /tmp/A=boutput.txt", "web", "--", "cat"},
			[]string{"exec", "--stdin", "--env=A=<value>", "--cwd", "keep /tmp/A=boutput.txt", "web", "--", "cat"}},
		{[]string{"exec", "-i", "--env", "A=b'", "web", "--", "echo", "x A=b", " $(touch PWNED)"},
			[]string{"exec", "--stdin", "--env", "A=<value>", "web", "--", "echo", "x A=b", " $(touch PWNED)"}},
		{[]string{"help", "--", "run", "--env", "A=b'", "web", "--", "echo", "x A=b", " $(touch PWNED)"},
			[]string{"exec", "--env", "A=<value>", "web", "--", "echo", "x A=b", " $(touch PWNED)"}},
	} {
		said := run(t, c.typed, opts{}).Stderr
		_, line, _ := strings.Cut(said, "Did you mean: ")
		line, _, _ = strings.Cut(line, "\nUsage: ")
		line, _, _ = strings.Cut(line, "\n\"kantel help")
		dir := t.TempDir()
		for _, name := range []string{"value", "output.txt"} {
			if err := os.WriteFile(filepath.Join(dir, name), []byte("kept"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		sh := exec.Command("/bin/sh", "-c", words+line)
		sh.Dir = dir
		got, err := sh.Output()
		if want := "[" + strings.Join(c.want, "]\n[") + "]\n"; err != nil || string(got) != want {
			t.Errorf("%q: %s is read as %q, %v", c.typed, line, got, err)
		}
		eq(t, fmt.Sprintf("%q: the files there", c.typed), namesIn(t, dir), "output.txt value")
		kept, _ := os.ReadFile(filepath.Join(dir, "output.txt"))
		eq(t, fmt.Sprintf("%q: what was in one", c.typed), string(kept), "kept")
	}
}
