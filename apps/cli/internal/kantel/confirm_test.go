package kantel

import (
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// permanent is each command that needs --yes: what it asks at a terminal, and the call it makes for a yes.
var permanent = []struct{ line, asks, does string }{
	{"delete web", "Delete sbx_test1 (web) for good, with its automatic snapshots? [y/N] ", "DELETE /v1/sandboxes/sbx_test1"},
	{"delete sbx_test1", "Delete sbx_test1 for good, with its automatic snapshots? [y/N] ", "DELETE /v1/sandboxes/sbx_test1"},
	{"delete web sbx_b", "  sbx_test1 (web)\n  sbx_b\nDelete these 2 for good, with their automatic snapshots? [y/N] ", "DELETE /v1/sandboxes/sbx_b"},
	{"restart web --latest", "Restart sbx_test1 (web) on the latest base image? Its running programs end and its memory is lost. [y/N] ",
		"POST /v1/sandboxes/sbx_test1/restart-on-latest"},
	{"env delete work", "Delete env_work1 (work) for good, with its sealed values and files? [y/N] ", "DELETE /v1/environments/env_work1"},
	{"snapshot rm checks-warm", "Delete snap_1 (checks-warm) for good? [y/N] ", "DELETE /v1/snapshots/snap_1"},
	{"hosts rm tom-box", "Remove host_own1 (tom-box)? It can't join again, and its sandboxes can't be reached. [y/N] ", "DELETE /v1/hosts/host_own1"},
	{"org leave --account acc_org", "Leave Acme (acc_org)? You need an invite to come back. [y/N] ", "DELETE /v1/accounts/acc_org/members/usr_1"},
	{"org delete --account acc_org", "Delete Acme (acc_org) for good, with its members, invites, API keys and webhooks? [y/N] ", "DELETE /v1/accounts/acc_org"},
}

func permanentRoutes() routes {
	web := sandbox(map[string]any{"name": "web"})
	r := accountRoutes(routes{
		"GET /v1/sandboxes":                         func(call) any { return map[string]any{"items": []any{web}} },
		"DELETE /v1/sandboxes/sbx_test1":            func(call) any { return web },
		"DELETE /v1/sandboxes/sbx_b":                func(call) any { return web },
		restartPath:                                 func(call) any { return web },
		"GET /v1/snapshots":                         func(call) any { return map[string]any{"items": []any{savedSnapshot}} },
		"DELETE /v1/snapshots/snap_1":               func(call) any { return nil },
		"GET /v1/hosts":                             func(call) any { return map[string]any{"items": []any{ownHost(nil)}} },
		"DELETE /v1/hosts/host_own1":                func(call) any { return ownHost(nil) },
		"DELETE /v1/accounts/acc_org/members/usr_1": func(call) any { return nil },
		"DELETE /v1/accounts/acc_org":               func(call) any { return nil },
	})
	for route, answer := range envRoutes(routes{"DELETE /v1/environments/env_work1": func(call) any { return nil }}) {
		if r[route] == nil {
			r[route] = answer
		}
	}
	return r
}

func changes(r result) (made []string) {
	for _, c := range r.Calls {
		if c.Method != "GET" {
			made = append(made, c.Method+" "+c.Path)
		}
	}
	return made
}

func TestAsksAtATerminalBeforeWhatCantBeUndone(t *testing.T) {
	for _, c := range permanent {
		answer := func(stdin string) result {
			return run(t, strings.Fields(c.line), opts{routes: permanentRoutes(), tty: true, stdinTTY: true, stdin: stdin})
		}
		for _, no := range []string{"\n", "n\n", "yep\n"} {
			r := answer(no)
			eq(t, c.line+": no", r.Code, 1)
			if asked, _, _ := strings.Cut(r.Stderr, "\x1b"); asked != c.asks {
				t.Errorf("%s asks %q, want %q", c.line, asked, c.asks)
			}
			contains(t, c.line, r.Stderr, "changed nothing")
			eqList(t, c.line+": no", changes(r))
		}
		for _, yes := range []string{"y\n", "YES\n"} {
			r := answer(yes)
			eq(t, c.line+": yes", r.Code, 0)
			if !strings.Contains(strings.Join(changes(r), "\n"), c.does) {
				t.Errorf("%s: yes did %v, not %s", c.line, changes(r), c.does)
			}
		}
		// An input that ends unanswered is nobody's no: it says what to run.
		r := answer("")
		eq(t, c.line+": no answer", r.Code, 2)
		contains(t, c.line+": no answer", cli.Plain(r.Stderr), "run: kantel ")
		contains(t, c.line+": no answer", r.Stderr, "--yes")
		eqList(t, c.line+": no answer", changes(r))
	}
}

func TestAsksNobodyButAPersonAtATerminal(t *testing.T) {
	for _, c := range permanent {
		for name, o := range map[string]opts{
			"neither a terminal": {},
			"stdin piped":        {tty: true},
			"stderr piped":       {stdinTTY: true},
			"--json":             {tty: true, stdinTTY: true},
			"an agent":           {tty: true, stdinTTY: true, env: cli.Env{"KANTEL_URL": "$FAKE", "KANTEL_API_KEY": "ksk_test", "GEMINI_CLI": "1"}},
			"CI":                 {tty: true, stdinTTY: true, env: cli.Env{"KANTEL_URL": "$FAKE", "KANTEL_API_KEY": "ksk_test", "CI": "true"}},
		} {
			argv := strings.Fields(c.line)
			if name == "--json" {
				argv = append(argv, "--json")
			}
			// A yes that is waiting there is no one's.
			o.routes, o.stdin = permanentRoutes(), "y\n"
			r := run(t, argv, o)
			eq(t, c.line+": "+name, r.Code, 2)
			contains(t, c.line+": "+name, r.Stderr, "--yes")
			if strings.Contains(r.Stderr, "[y/N]") {
				t.Errorf("%s: %s is asked: %q", c.line, name, r.Stderr)
			}
			eqList(t, c.line+": "+name, changes(r))
			if !strings.HasPrefix(c.line, "org ") {
				eq(t, c.line+": "+name+" calls", len(r.Calls), 0)
			}
		}
	}
}
