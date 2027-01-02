package kantel

import (
	"fmt"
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

		"exec -it web bash":                 {"kantel ssh web"},
		"exec -ti web -- /bin/sh":           {"kantel ssh web"},
		"exec -it --account work web bash":  {"kantel ssh web --account work"},
		"exec -it web npm test":             {"kantel ssh web", "kantel exec web -- npm test"},
		"exec -i web -- cat":                {"kantel exec web --stdin -- cat"},
		"ssh -it web":                       {"kantel ssh web"},
		"exec -w /srv web -- ls -la":        {"kantel exec --cwd /srv web -- ls -la"},
		"exec web ls -it":                   nil,
		"run web ls":                        {"kantel exec web ls"},
		"run web ls -la":                    {"kantel exec web -- ls -la"},
		"run -it web bash":                  {"kantel ssh web"},
		"run":                               {"kantel exec <sandbox> -- <command…>", "kantel new"},
		"shell web":                         {"kantel ssh web"},
		"--account work shell web":          {"kantel ssh --account work web"},
		"logs web -n 20":                    {"kantel logs web --tail 20"},
		"rule":                              anyRule,
		"rules":                             anyRule,
		"allow github.com":                  rules("allow", "github.com"),
		"egress allow github.com":           rules("allow", "github.com"),
		"egress deny github.com":            rules("deny", "github.com"),
		"egress web allow github.com":       {"kantel grant web allow github.com"},
		"allow web github.com":              {"kantel grant <sandbox> allow <domain>", "kantel env grant <env> allow <domain>", "kantel egress policy allow <domain…>"},
		"grant add web allow github.com":    {"kantel grant web allow github.com"},
		"egress set nothing":                {"kantel egress policy set nothing"},
		"snapshot create web":               {"kantel snapshot take web"},
		"snapshots create web base":         {"kantel snapshot save web base"},
		"snapshot create":                   {"kantel snapshot take <sandbox>", "kantel snapshot save <sandbox> <name>"},
		"create snapshot web":               {"kantel snapshot take web"},
		"snapshot take web base":            {"kantel snapshot save web base"},
		"snapshot restore snap_1":           {"kantel new --from snap_1"},
		"restore":                           {"kantel new --from <snapshot>"},
		"list snapshots":                    {"kantel snapshot list"},
		"port add web 3000":                 {"kantel port expose web 3000"},
		"port add":                          {"kantel port expose <sandbox> <port>"},
		"port delete web 3000":              {"kantel port hide web 3000"},
		"help port add":                     {"kantel port expose <sandbox> <port>"},
		"stop --all":                        {"kantel stop <sandbox…>", "kantel list --all"},
		"rm -f web":                         {"kantel delete --yes web"},
		"files rm -rf web /srv/old":         {"kantel files rm --recursive web /srv/old"},
		"rm -f web --frobnicate":            nil,
		"kill web":                          {"kantel stop web", "kantel ps web"},
		"ps":                                {"kantel list", "kantel ps <sandbox>"},
		"ps -a web":                         {"kantel ps web"},
		"ls web":                            {"kantel info web"},
		"ls -a":                             {"kantel list --all"},
		"pause web":                         {"kantel stop --pause web"},
		"pause":                             {"kantel stop --pause <sandbox…>"},
		"unpause web":                       {"kantel resume web"},
		"upgrade":                           {"kantel update", "kantel upgrade <sandbox>"},
		"cp a.txt web:/srv/":                {"kantel scp a.txt web:/srv/"},
		"download web:/srv/a.txt":           {"kantel scp web:/srv/a.txt ."},
		"push web . /srv":                   {"kantel push web . --to /srv"},
		"account use work":                  {"kantel org use work"},
		"org invite a@b.test":               {"kantel invite create --email a@b.test"},
		"key rm key_1":                      {"kantel key revoke key_1"},
		"env get backend":                   {"kantel env show backend"},
		"env add web backend":               {"kantel env attach web backend", "kantel env set web backend"},
		"new --mem 8 --cpus 4":              {"kantel new --memory 8 --vcpus 4"},
		"update 1.2.3":                      {"kantel update --version 1.2.3"},
		"config set url https://k.test":     {"kantel login --url <url>", "kantel org use <account>"},
		"crete web":                         {"kantel new --name web"},
		"port lsit web":                     {"kantel port list web"},
		"snapshto take web":                 {"kantel snapshot take web"},
		"frobnicate web":                    nil,
		"delete files --url http://x.test/": nil,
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
		"org jion hunter2", "org join hunter2 more", "invite accept hunter2", "port add web ksk_hunter2", "help ksk_hunter2",
	} {
		for _, asJSON := range []string{"", " --json"} {
			r := run(t, strings.Fields(typed+asJSON), opts{})
			notContains(t, typed+asJSON, r.Stderr+r.Stdout, "hunter2")
			eq(t, typed+asJSON+": calls", len(r.Calls), 0)
		}
	}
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
			words := strings.Fields(g.Line)
			for len(words) > 0 && commandCalled(p, words) == nil && !(len(words) == 1 && groups[words[0]]) {
				words = words[:len(words)-1]
			}
			if len(words) == 0 {
				t.Errorf("%q means %q, which starts with no command", typed, g.Line)
			}
		}
	}
	for _, c := range p.Commands() {
		flags := slices.Concat(p.GlobalFlags, c.Flags)
		for _, f := range flags {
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
