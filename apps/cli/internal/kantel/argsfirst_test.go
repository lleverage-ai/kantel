package kantel

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Signed out, a command says so and how to sign in, and asks Kantel nothing.
func TestSignedOutIsSaidBeforeAnyCall(t *testing.T) {
	signedOut := func() opts { return opts{env: cli.Env{"KANTEL_URL": "$FAKE"}} }
	for line, want := range map[string]int{
		"whoami": 4, "list": 4, "new": 4, "info web": 4, "stop web": 4, "org list": 4, "exec web -- true": 125,
		"list --account work": 4, "scp a.txt web:/srv/": 4,
	} {
		r := run(t, strings.Fields(line), signedOut())
		eq(t, line, r.Code, want)
		contains(t, line, r.Stderr, "you aren't signed in to http://127.0.0.1")
		contains(t, line, r.Stderr, "kantel login")
		eq(t, line+" calls", len(r.Calls), 0)
	}
	r := run(t, []string{"list", "--json"}, signedOut())
	var body struct{ Error cli.Failure }
	if err := json.Unmarshal([]byte(r.Stderr), &body); err != nil {
		t.Fatal(err)
	}
	eq(t, "json", body.Error.Code, "unauthenticated")
	// A mistake in the command line is said first: signing in wouldn't mend it.
	eq(t, "mistake", run(t, strings.Fields("extend web"), signedOut()).Code, 2)
}

// What is wrong with a command line is said before a sandbox's name is looked up, or anything else is asked.
func TestMistakesAreSaidBeforeAnyCall(t *testing.T) {
	for line, want := range map[string]int{
		"exec web":                              125,
		"exec web --timeout soon -- true":       125,
		"exec web --env novalue -- true":        125,
		"delete web":                            2,
		"delete web api":                        2,
		"stop web --wait --no-wait":             2,
		"start web --size huge":                 2,
		"resume web --size huge":                2,
		"restart web --latest":                  2,
		"extend web":                            2,
		"extend web soon":                       2,
		"upgrade web --vcpus 2 --from a":        2,
		"new --vcpus 2 --from a":                2,
		"new --memory 8 --template a":           2,
		"new --memory 8 --size large":           2,
		"new --memory 8 --type isolate":         2,
		"egress policy set some":                2,
		"move web --wait --no-wait":             2,
		"fork web --count none":                 2,
		"logs web --tail x":                     125,
		"attach web cmd_1 --tail x":             125,
		"push web ./nowhere":                    2,
		"port expose web http":                  2,
		"desktop web --ttl soon":                2,
		"ssh web --ttl soon":                    2,
		"ssh web --print -- true":               125,
		"egress web --limit x":                  2,
		"grant web maybe example.com":           2,
		"env attach web npm --position x":       2,
		"snapshot take web --label x":           2,
		"snapshot save web a --label x":         2,
		"events --sandbox web --type x":         2,
		"key create a --sandbox web --preset x": 2,
	} {
		r := run(t, strings.Fields(line), opts{})
		eq(t, line+": "+r.Stderr, r.Code, want)
		eq(t, line+" calls: "+strings.Join(lines(r.Calls), ", "), len(r.Calls), 0)
	}
}

// Every command that takes a sandbox asks for its name's ID before it calls for anything else, and never sends the name
// where an ID goes.
func TestEveryCommandSendsASandboxsIDNotItsName(t *testing.T) {
	web := sandbox(map[string]any{"id": "sbx_web", "name": "web", "type": "microvm"})
	local := t.TempDir()
	values := map[string]string{"sandbox": "web", "time|never": "2h", "port": "3000", "dir": local, "local": "-", "remote": "out.txt",
		"path": "out.txt", "allow|deny": "allow", "domain": "example.com"}
	flags := map[string][]string{"delete": {"--yes"}, "extend": {"2h"}, "files rm": {"-r"}, "sync": nil}
	for _, c := range Program().Commands() {
		// sync needs a repository, and is covered by its own tests.
		if c.Name == "sync" {
			continue
		}
		takes := false
		argv := strings.Fields(c.Name)
		for _, a := range c.Args {
			takes = takes || a.Name == sandboxWord
			if a.Name == "time|never" || c.Name == "exec" && a.Name == "command" {
				continue
			}
			value, ok := values[a.Name]
			if !ok {
				value = "thing"
			}
			argv = append(argv, value)
		}
		for _, f := range c.Flags {
			if f.Name == sandboxWord && !takes {
				takes, argv = true, append(argv, "--sandbox", "web")
			}
		}
		if !takes {
			continue
		}
		argv = append(argv, flags[c.Name]...)
		if c.Name == "exec" {
			argv = append(argv, "--", "true")
		}
		line := strings.Join(argv, " ")
		r := run(t, argv, opts{routes: named(nil, web), cwd: local})
		if len(r.Calls) < 2 || lines(r.Calls)[0] != "GET /v1/sandboxes" {
			t.Errorf("%s: calls %v, stderr %s", line, lines(r.Calls), r.Stderr)
			continue
		}
		sent := false
		for _, call := range r.Calls[1:] {
			query, _ := json.Marshal(call.Query)
			whole := call.Path + " " + string(query) + " " + string(call.Raw)
			sent = sent || strings.Contains(whole, "sbx_web")
			if strings.Contains(whole, "/sandboxes/web") || strings.Contains(whole, `"web"`) {
				t.Errorf("%s: sent its name: %s", line, whole)
			}
		}
		eq(t, line+": its ID sent", sent, true)
	}
}
