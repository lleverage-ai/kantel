package kantel

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

func TestListAndInfo(t *testing.T) {
	r := run(t, []string{"list"}, opts{routes: routes{
		"GET /v1/sandboxes": func(call) any { return map[string]any{"items": []any{sandbox(nil)}} },
	}})
	eq(t, "exit", r.Code, 0)
	contains(t, "list", r.Stdout, "sbx_test1  brisk-otter  isolate  running")
	if strings.Contains(r.Stdout, "\x1b[") {
		t.Errorf("colour in a pipe: %q", r.Stdout)
	}

	r = run(t, []string{"info", "sbx_test1", "--json"}, opts{routes: routes{
		"GET /v1/sandboxes/sbx_test1": func(call) any { return sandbox(map[string]any{"future": "kept"}) },
	}})
	// --json prints Kantel's answer as it is, fields this kantel doesn't know included.
	contains(t, "info --json", r.Stdout, `"future": "kept"`)
}

// A list of the running ones says what it leaves out, in one more request, on stderr: stdout is the table alone.
func TestListSaysWhatItLeavesOut(t *testing.T) {
	running := sandbox(nil)
	moving := sandbox(map[string]any{"id": "sbx_moving", "state": "moving"})
	failed := sandbox(map[string]any{"id": "sbx_failed", "state": "error"})
	stopped := sandbox(map[string]any{"id": "sbx_stopped", "state": "stopped"})
	const rule = "Stopped, paused and failed sandboxes aren't shown; --all shows them.\n"
	list := func(active, all any) routes {
		return routes{"GET /v1/sandboxes": func(c call) any {
			if len(c.Query["all"]) > 0 {
				return all
			}
			return active
		}}
	}
	page := func(items ...any) map[string]any { return map[string]any{"items": items} }
	longer := page(failed, stopped, running)
	longer["nextCursor"] = "next"

	r := run(t, []string{"list", "--label", "team=web", "--mine"}, opts{routes: list(page(running, moving), page(failed, running, stopped, moving))})
	eq(t, "says", r.Stderr, "2 not shown: 1 in error, 1 stopped; --all shows them.\n")
	notContains(t, "stdout", r.Stdout, "not shown")
	eq(t, "calls", len(r.Calls), 2)
	eq(t, "of the same list", r.Calls[1].Query["label.team"][0]+" "+r.Calls[1].Query["mine"][0], "web true")

	for name, tc := range map[string]struct {
		argv        []string
		active, all any
		stdout      string
		stderr      string
		calls       int
	}{
		"none running":       {[]string{"list"}, page(), page(stopped), "No running sandboxes. To make one: kantel new\n", "1 not shown: 1 stopped; --all shows them.\n", 2},
		"none at all":        {[]string{"list"}, page(), page(), "No running sandboxes. To make one: kantel new\n", "", 2},
		"more than a page":   {[]string{"list"}, page(running), longer, "", "At least 2 not shown: 1 in error, 1 stopped; --all shows them.\n", 2},
		"it can't be asked":  {[]string{"list"}, page(running), kantelError(503, "unavailable", "Busy"), "", rule, 2},
		"a later page":       {[]string{"list", "--cursor", "next"}, page(running), nil, "", rule, 1},
		"with --all":         {[]string{"list", "--all"}, nil, page(running, stopped), "", "", 1},
		"as JSON":            {[]string{"list", "--json"}, page(running), nil, "", "", 1},
		"with pages to come": {[]string{"list"}, longer, longer, "", "", 0},
	} {
		r := run(t, tc.argv, opts{routes: list(tc.active, tc.all)})
		eq(t, name+": exit", r.Code, 0)
		if tc.stdout != "" {
			eq(t, name+": stdout", r.Stdout, tc.stdout)
		}
		eq(t, name+": stderr", r.Stderr, tc.stderr)
		if tc.calls > 0 {
			eq(t, name+": calls", len(r.Calls), tc.calls)
		}
	}
}

// The hidden-count query flies beside the active list, not after it.
func TestListAsksForNotShownBesideTheList(t *testing.T) {
	running := sandbox(nil)
	stopped := sandbox(map[string]any{"id": "sbx_stopped", "state": "stopped"})
	allAsked := make(chan struct{})
	r := run(t, []string{"list"}, opts{routes: routes{
		"GET /v1/sandboxes": func(c call) any {
			if len(c.Query["all"]) > 0 {
				close(allAsked)
				return map[string]any{"items": []any{running, stopped}}
			}
			select {
			case <-allAsked:
			case <-time.After(5 * time.Second):
				t.Error("asked for all=true after the running list instead of beside it")
			}
			return map[string]any{"items": []any{running}}
		},
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stderr", r.Stderr, "1 not shown: 1 stopped; --all shows them.\n")
}

func TestErrorsAndExitCodes(t *testing.T) {
	r := run(t, []string{"info", "sbx_nope", "--json"}, opts{})
	eq(t, "exit", r.Code, 1)
	eq(t, "stdout", r.Stdout, "")
	var body map[string]map[string]any
	if err := json.Unmarshal([]byte(r.Stderr), &body); err != nil {
		t.Fatalf("stderr isn't JSON: %q", r.Stderr)
	}
	eq(t, "code", body["error"]["code"], any("not_found"))

	r = run(t, []string{"whoami"}, opts{routes: routes{
		"GET /v1/whoami": func(call) any { return kantelError(401, "unauthenticated", "A bearer is needed") },
	}})
	eq(t, "unauthenticated exit", r.Code, 4)
	contains(t, "hint", r.Stderr, "Sign in with: kantel login")

	r = run(t, []string{"info"}, opts{})
	eq(t, "usage exit", r.Code, 2)
	contains(t, "usage", r.Stderr, "kantel: info needs <sandbox>\nUsage: kantel info <sandbox> [flags]")

	r = run(t, []string{"nwe"}, opts{})
	eq(t, "typo exit", r.Code, 2)
	contains(t, "typo", r.Stderr, "there is no command \"nwe\".\nDid you mean: kantel new\n")

	r = run(t, []string{"new", "--tpye", "microvm"}, opts{})
	contains(t, "flag typo", r.Stderr, "unknown flag --tpye. Did you mean --type?")

	r = run(t, []string{"snapshot", "lsit"}, opts{})
	eq(t, "subcommand typo exit", r.Code, 2)
}

// Each command that takes a time reads it alike, and sends Kantel minutes: a bare number is minutes still.
func TestTimesAreMinutesOrHaveAUnit(t *testing.T) {
	r := routes{
		"POST /v1/sandboxes":               func(call) any { return sandbox(nil) },
		"PATCH /v1/sandboxes/sbx_test1":    func(call) any { return sandbox(nil) },
		"POST /v1/sandboxes/sbx_test1/ssh": func(call) any { return kantelError(404, "not_found", "No") },
	}
	for line, want := range map[string]string{
		"new --auto-stop 1d --idle-stop 30m":                 `{"autoStopMinutes":1440,"idleStopMinutes":30,"type":"auto","wait":true}`,
		"new --auto-stop never --idle-stop 90":               `{"autoStopMinutes":null,"idleStopMinutes":90,"type":"auto","wait":true}`,
		"extend sbx_test1 120":                               `{"extendMinutes":120}`,
		"extend sbx_test1 2h --idle-stop never":              `{"extendMinutes":120,"idleStopMinutes":null}`,
		"extend sbx_test1 never":                             `{"autoStopMinutes":null}`,
		"extend sbx_test1 never --idle-stop 30m":             `{"autoStopMinutes":null,"idleStopMinutes":30}`,
		"ssh sbx_test1 --public-key id.pub --ttl 1h --print": `{"publicKey":"ssh-ed25519 AAAA me","ttlMinutes":60}`,
	} {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "id.pub"), []byte("ssh-ed25519 AAAA me\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		got := run(t, strings.Fields(line), opts{routes: r, configDir: dir})
		if len(got.Calls) == 0 {
			t.Errorf("%s: no call, %s", line, got.Stderr)
			continue
		}
		jsonEq(t, line, got.Calls[0].Body, want)
	}
}

func TestExtendSaysTheAutoStop(t *testing.T) {
	said := func(answer map[string]any, argv ...string) result {
		return run(t, append([]string{"extend", "sbx_test1"}, argv...),
			opts{routes: routes{"PATCH /v1/sandboxes/sbx_test1": func(call) any { return sandbox(answer) }}})
	}
	in2h := time.Now().Add(2*time.Hour + 10*time.Second).UnixMilli()
	eq(t, "moved", said(map[string]any{"stopsAt": in2h}, "2h").Stdout, "sbx_test1 running\nauto-stop: stops in 2h\n")
	eq(t, "off", said(map[string]any{"autoStopMinutes": nil}, "never").Stdout, "sbx_test1 running\nauto-stop: never\n")
	eq(t, "not running", said(map[string]any{"state": "stopped"}, "--idle-stop", "never").Stdout, "sbx_test1 stopped\nauto-stop: after 1h\nidle stop: never\n")
	bare := said(nil)
	eq(t, "nothing asked", bare.Code, 2)
	eq(t, "no call", len(bare.Calls), 0)
}

func TestNewSendsWhatWasAsked(t *testing.T) {
	r := run(t, []string{"new", "--type", "microvm", "--vcpus", "8", "--memory", "16", "--auto-stop", "never", "-e", "A=1", "--label", "k=v"},
		opts{routes: routes{"POST /v1/sandboxes": func(c call) any { return sandbox(map[string]any{"type": "microvm"}) }}})
	eq(t, "exit", r.Code, 0)
	body := r.Calls[0].Body
	got, _ := json.Marshal(body)
	want := `{"autoStopMinutes":null,"env":{"A":"1"},"labels":{"k":"v"},"resources":{"memoryMb":16384,"vcpus":8},"type":"microvm","wait":true}`
	eq(t, "body", string(got), want)
	if r.Calls[0].Key == "" {
		t.Error("no Idempotency-Key on create")
	}
	contains(t, "out", r.Stdout, "Created sbx_test1 (brisk-otter)")

	r = run(t, []string{"new", "--type", "isolate", "--disk", "60"}, opts{})
	eq(t, "an isolate's disk", r.Code, 2)
	r = run(t, []string{"new", "--auto-upgrade", "--vcpus", "2", "--memory", "4"}, opts{})
	eq(t, "an isolate's shape", r.Code, 2)

	// From a snapshot (its type the snapshot's), --disk grows the snapshot's disk, beside --vcpus and --memory or alone.
	created := routes{"POST /v1/sandboxes": func(c call) any { return sandbox(map[string]any{"type": "microvm"}) }}
	r = run(t, []string{"new", "--from", "monorepo-dev", "--vcpus", "16", "--memory", "32", "--disk", "100"}, opts{routes: created})
	eq(t, "grown exit", r.Code, 0)
	got, _ = json.Marshal(r.Calls[0].Body)
	eq(t, "grown body", string(got), `{"from":"monorepo-dev","resources":{"diskGb":100,"memoryMb":32768,"vcpus":16},"wait":true}`)
	r = run(t, []string{"new", "--from", "monorepo-dev", "--disk", "100"}, opts{routes: created})
	eq(t, "grown alone exit", r.Code, 0)
	got, _ = json.Marshal(r.Calls[0].Body)
	eq(t, "grown alone body", string(got), `{"from":"monorepo-dev","resources":{"diskGb":100},"wait":true}`)
	r = run(t, []string{"new", "--type", "isolate", "--from", "snap_1", "--disk", "60"}, opts{})
	eq(t, "isolate disk from a snapshot", r.Code, 2)

	r = run(t, []string{"new", "--type", "microvm", "--pool", "ci"},
		opts{routes: routes{"POST /v1/sandboxes": func(c call) any { return sandbox(map[string]any{"type": "microvm", "poolId": "pool_ci"}) }}})
	eq(t, "pool exit", r.Code, 0)
	eq(t, "pool", r.Calls[0].Body["pool"], "ci")
}

// Without --type, kantel new has Kantel pick, in the one call that makes it, and says it made an isolate once it has.
func TestNewLeavesTheTypeToKantel(t *testing.T) {
	makes := func(typ string) routes {
		return routes{"POST /v1/sandboxes": func(call) any { return sandbox(map[string]any{"type": typ}) }}
	}
	r := run(t, []string{"new", "--pool", "ci", "--on", "box-b"}, opts{routes: makes("microvm")})
	eq(t, "exit", r.Code, 0)
	eq(t, "calls", len(r.Calls), 1)
	eq(t, "type", r.Calls[0].Body["type"], "auto")
	eq(t, "nothing to say", r.Stderr, "")

	r = run(t, []string{"new", "--json"}, opts{routes: makes("isolate")})
	eq(t, "exit", r.Code, 0)
	eq(t, "calls", len(r.Calls), 1)
	contains(t, "said", r.Stderr, "No host this sandbox may use offers microVMs now, so it is an isolate.")

	// Refused, it made nothing, so it says nothing of an isolate; and it isn't asked again.
	for _, refused := range []reply{kantelError(503, "unavailable", "No host can run a sandbox now"), kantelError(400, "invalid", "body name: too long")} {
		r = run(t, []string{"new"}, opts{routes: routes{"POST /v1/sandboxes": func(call) any { return refused }}})
		eq(t, "exit", r.Code, 1)
		if strings.Contains(r.Stderr, "it is an isolate") {
			t.Errorf("said an isolate was made: %s", r.Stderr)
		}
		for _, c := range r.Calls {
			eq(t, "asked", c.Method, "POST")
		}
	}

	// What only a microVM has asks for one: Kantel refuses it where none is offered.
	for _, argv := range [][]string{
		{"new", "--size", "large"}, {"new", "--disk", "60"}, {"new", "--vcpus", "8", "--memory", "16"}, {"new", "--image", "ubuntu"},
	} {
		r = run(t, argv, opts{routes: makes("microvm")})
		eq(t, "exit", r.Code, 0)
		eq(t, strings.Join(argv, " "), r.Calls[0].Body["type"], "microvm")
	}

	// Told what to make, or making what a snapshot is of, there is nothing to pick, or to say of it.
	for argv, want := range map[string]any{"new --type isolate": "isolate", "new --from snap_1": nil, "new --auto-upgrade": nil} {
		r = run(t, strings.Fields(argv), opts{routes: makes("isolate")})
		eq(t, "exit", r.Code, 0)
		eq(t, argv, r.Calls[0].Body["type"], want)
		eq(t, argv+" says", r.Stderr, "")
	}
}

// A Kantel from before auto refuses it, having made nothing: kantel new asks what its hosts offer, then says which.
func TestNewOnAKantelFromBeforeAuto(t *testing.T) {
	isolates := `{"isolate":{"memoryMb":{"min":128,"max":512,"step":64,"default":256},"enforced":true}`
	older := func(shapes any) routes {
		return routes{
			"GET /v1/sandbox-shapes": func(call) any { return shapes },
			"POST /v1/sandboxes": func(c call) any {
				if c.Body["type"] == "auto" {
					return kantelError(400, "invalid", "body type: must match a schema in anyOf")
				}
				made := c.Body["type"]
				if made == nil {
					made = "isolate"
				}
				return sandbox(map[string]any{"type": made})
			},
		}
	}
	microvms := older(json.RawMessage(isolates + `,"microvm":{"custom":false,"presets":[]}}`))
	none := older(json.RawMessage(isolates + `}`))

	r := run(t, []string{"new", "--pool", "ci", "--on", "box-b"}, opts{routes: microvms})
	eq(t, "exit", r.Code, 0)
	eq(t, "calls", len(r.Calls), 3)
	contains(t, "asked of its pool", strings.Join(r.Calls[1].Query["pool"], ","), "ci")
	contains(t, "asked of its host", strings.Join(r.Calls[1].Query["host"], ","), "box-b")
	eq(t, "type", r.Calls[2].Body["type"], "microvm")
	if r.Calls[0].Key == r.Calls[2].Key {
		t.Error("the second create has the first's Idempotency-Key")
	}
	eq(t, "nothing to say", r.Stderr, "")

	r = run(t, []string{"new", "--host-label", "site=home", "--json"}, opts{routes: none})
	eq(t, "exit", r.Code, 0)
	contains(t, "asked of its hosts", strings.Join(r.Calls[1].Query["hostLabel.site"], ","), "home")
	eq(t, "type", r.Calls[2].Body["type"], "isolate")
	contains(t, "said", r.Stderr, "No host this sandbox may use offers microVMs now, so it is an isolate.")

	// A key that may not read what the hosts offer leaves it to Kantel, and nothing is said of the hosts; one that
	// couldn't be asked makes nothing.
	r = run(t, []string{"new"}, opts{routes: older(kantelError(403, "forbidden", "no"))})
	eq(t, "exit", r.Code, 0)
	eq(t, "type", r.Calls[2].Body["type"], nil)
	eq(t, "nothing known", r.Stderr, "")
	r = run(t, []string{"new"}, opts{routes: older(kantelError(500, "internal", "broken"))})
	eq(t, "exit", r.Code, 1)
	for _, c := range r.Calls[1:] {
		eq(t, "asked only", c.Method, "GET")
	}
}

func TestDeleteNeedsYes(t *testing.T) {
	r := run(t, []string{"delete", "sbx_test1"}, opts{})
	eq(t, "exit", r.Code, 2)
	eq(t, "calls", len(r.Calls), 0)
	contains(t, "says how", r.Stderr, "kantel delete sbx_test1 --yes")
}

func TestRetriesAProxysFailureOnARead(t *testing.T) {
	n := 0
	r := run(t, []string{"info", "sbx_test1"}, opts{routes: routes{
		"GET /v1/sandboxes/sbx_test1": func(call) any {
			n++
			if n < 3 {
				return reply{Status: 502, Text: "bad gateway"}
			}
			return sandbox(nil)
		},
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "tries", n, 3)
}

func TestHelpJSONAndExamples(t *testing.T) {
	r := run(t, []string{"help", "--json"}, opts{})
	var schema cli.Schema
	if err := json.Unmarshal([]byte(r.Stdout), &schema); err != nil {
		t.Fatal(err)
	}
	eq(t, "calls", len(r.Calls), 0)
	eq(t, "version", schema.SchemaVersion, 1)
	// Every example names a real command and real flags.
	p := Program()
	for _, c := range p.Commands() {
		for _, e := range c.Examples {
			i := strings.Index(e.Line, "kantel ")
			part := e.Line[i+len("kantel "):]
			if j := strings.IndexAny(part, "|)"); j >= 0 {
				part = part[:j]
			}
			words := shellWords(part)
			argv := words
			if k := indexOf(words, "--"); k >= 0 {
				argv = append(append(append([]string{}, words[:k]...), "--help"), words[k:]...)
			} else {
				argv = append(argv, "--help")
			}
			r := run(t, argv, opts{})
			if r.Code != 0 || !strings.Contains(r.Stdout, "Usage: kantel "+c.Name) {
				t.Errorf("example %q: exit %d, %s", e.Line, r.Code, r.Stderr)
			}
		}
	}
}

// A command's help shows how it is typed before it explains anything: kantel new has pages to explain.
func TestCommandHelpOpensWithExamplesAndFlags(t *testing.T) {
	help := run(t, []string{"new", "--help"}, opts{}).Stdout
	at := -1
	for _, part := range []string{"Usage: kantel new", "Examples:", "Flags:", "  --type <isolate|microvm>", "Details:", "Flags on every command:"} {
		next := strings.Index(help, part)
		if next <= at {
			t.Errorf("%q is at %d, after %d", part, next, at)
		}
		at = next
	}
}

// Help fits the terminal it is read in, and what is used every day takes a line each at 80 columns.
func TestHelpFitsTheTerminal(t *testing.T) {
	p := Program()
	pages := [][]string{{"help"}, {"help", "--all"}}
	for _, g := range p.Groups {
		pages = append(pages, []string{"help", g.Name})
	}
	for _, columns := range []int{80, 120} {
		for _, argv := range pages {
			for _, line := range strings.Split(run(t, argv, opts{tty: true, columns: columns}).Stdout, "\n") {
				if cli.Width(line) > columns {
					t.Errorf("%v at %d columns: a line of %d: %q", argv, columns, cli.Width(line), line)
				}
			}
		}
		help := cli.Plain(run(t, []string{"help"}, opts{tty: true, columns: columns}).Stdout)
		_, everyday, _ := strings.Cut(help, "Everyday commands:\n")
		everyday, _, _ = strings.Cut(everyday, "\n\n")
		eq(t, "a line for each everyday command", len(strings.Split(everyday, "\n")), len(p.Everyday))
	}
	flags := cli.Plain(run(t, []string{"help", "delete"}, opts{tty: true, columns: 80}).Stdout)
	contains(t, "a flag's second line, under its first", flags, "\n             terminal, and refused anywhere else")
	// A script or an agent gets each command whole on a line.
	contains(t, "not a terminal", run(t, []string{"help"}, opts{}).Stdout,
		"  env                            Environments: variables, secrets, files, repos and egress rules for new sandboxes\n")
}

// The help opens with what people use every day and the groups; --all has every command.
func TestHelpOpensShort(t *testing.T) {
	short := run(t, nil, opts{}).Stdout
	// What someone new does, in the order they have to: a sandbox needs a host to run on.
	matches(t, "the first steps", short, `(?s)Everyday commands:\n  login .*\n  hosts add .*\n  new `)
	eq(t, "help is the same", run(t, []string{"help"}, opts{}).Stdout, short)
	if n := strings.Count(short, "\n"); n > 50 {
		t.Errorf("the help is %d lines", n)
	}
	all := run(t, []string{"help", "--all"}, opts{}).Stdout
	p := Program()
	for _, c := range p.Commands() {
		if !c.Hidden && !strings.Contains(all, "\n  "+c.Name) {
			t.Errorf("help --all leaves out %s", c.Name)
		}
	}
	for _, g := range p.Groups {
		if g.Name != p.SandboxGroup {
			contains(t, "group", short, "\n  "+g.Name+" ")
		}
	}
	contains(t, "the rest", short, `"kantel help --all" lists every command`)
	contains(t, "logs", short, "\n  logs <sandbox> [command] ")
	contains(t, "recover", short, "\n  recover <sandbox…>")
}

func TestHelpDescribesAGroupAsJSON(t *testing.T) {
	r := run(t, []string{"help", "files", "--json"}, opts{})
	eq(t, "exit", r.Code, 0)
	var group cli.GroupSchema
	if err := json.Unmarshal([]byte(r.Stdout), &group); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, c := range group.Commands {
		names = append(names, c.Name)
	}
	eq(t, "group", group.Name+": "+strings.Join(names, ", "), "files: files ls, files cat, files put, files get, files rm")
	eq(t, "unknown", run(t, []string{"help", "files", "nope", "--json"}, opts{}).Code, 2)
}

// A sandbox made is always said, with its ID, whatever becomes of its ports: then what failed, and how to try again.
func TestNewKeepsTheSandboxWhenAPortFails(t *testing.T) {
	made := func(state string) routes {
		return routes{
			"POST /v1/sandboxes": func(call) any { return sandbox(map[string]any{"state": state, "type": "microvm"}) },
			"POST /v1/sandboxes/sbx_test1/ports": func(c call) any {
				if c.Body["port"] == float64(3000) {
					return kantelError(503, "unavailable", "The tunnel isn't up")
				}
				return map[string]any{"port": c.Body["port"], "url": "https://p8080.kantel.test", "public": true, "createdAt": 1}
			},
		}
	}
	argv := []string{"new", "--port", "3000:public", "--port", "8080"}
	r := run(t, argv, opts{routes: made("running")})
	eq(t, "exit", r.Code, 1)
	contains(t, "the sandbox", r.Stdout, "Created sbx_test1 (brisk-otter)")
	contains(t, "the port that worked", r.Stdout, "https://p8080.kantel.test")
	contains(t, "why", r.Stderr, "unavailable: The tunnel isn't up")
	contains(t, "again", r.Stderr, "Try again with: kantel port expose sbx_test1 3000 --public\n")

	r = run(t, append(argv, "--json"), opts{routes: made("running")})
	eq(t, "json exit", r.Code, 1)
	var out struct {
		ID          string           `json:"id"`
		HostedPorts []map[string]any `json:"hostedPorts"`
	}
	if err := json.Unmarshal([]byte(r.Stdout), &out); err != nil {
		t.Fatal(err)
	}
	eq(t, "json id", out.ID, "sbx_test1")
	eq(t, "json ports", len(out.HostedPorts), 1)
	var failed struct{ Error cli.Failure }
	if err := json.Unmarshal([]byte(r.Stderr), &failed); err != nil {
		t.Fatal(err)
	}
	eq(t, "json code", failed.Error.Code, "unavailable")
	contains(t, "json again", failed.Error.Hint, "kantel port expose sbx_test1 3000 --public")

	// Still starting once its wait ran out: its ports were skipped without a word.
	r = run(t, argv, opts{routes: made("starting")})
	eq(t, "starting exit", r.Code, 1)
	contains(t, "starting", r.Stdout, "Created sbx_test1")
	contains(t, "starting why", r.Stderr, "sbx_test1 is still starting")
	contains(t, "starting again", r.Stderr, "kantel port expose sbx_test1 3000 --public; kantel port expose sbx_test1 8080")
}

// Distinct --port flags are exposed concurrently while preserving their order in output and errors.
func TestNewExposesDistinctPortsConcurrentlyInOrder(t *testing.T) {
	var inFlight, maxInFlight int64
	var mu sync.Mutex
	allStarted := make(chan struct{})
	const want = 4
	r := run(t, []string{"new", "--port", "3000", "--port", "5173:public", "--port", "8080", "--port", "9222"}, opts{routes: routes{
		"POST /v1/sandboxes": func(call) any { return sandbox(map[string]any{"state": "running"}) },
		"POST /v1/sandboxes/sbx_test1/ports": func(c call) any {
			mu.Lock()
			inFlight++
			if inFlight > maxInFlight {
				maxInFlight = inFlight
			}
			if inFlight == want {
				close(allStarted)
			}
			mu.Unlock()
			select {
			case <-allStarted:
			case <-time.After(2 * time.Second):
			}
			mu.Lock()
			inFlight--
			mu.Unlock()
			port := int(c.Body["port"].(float64))
			return map[string]any{"port": port, "url": fmt.Sprintf("https://p%d.kantel.test", port), "public": c.Body["public"] == true, "createdAt": 1}
		},
	}})
	eq(t, "exit", r.Code, 0)
	if maxInFlight < want {
		t.Fatalf("max concurrent ExposePort = %d, want %d", maxInFlight, want)
	}
	i3000 := strings.Index(r.Stdout, "Port 3000:")
	i5173 := strings.Index(r.Stdout, "Port 5173:")
	i8080 := strings.Index(r.Stdout, "Port 8080:")
	i9222 := strings.Index(r.Stdout, "Port 9222:")
	if !(i3000 > 0 && i3000 < i5173 && i5173 < i8080 && i8080 < i9222) {
		t.Fatalf("ports out of order:\n%s", r.Stdout)
	}
}

// Starting a paused sandbox drops its memory, so it takes saying so. Kantel decides, on the state it starts it from.
func TestStartAsksBeforeDroppingMemory(t *testing.T) {
	start := "POST /v1/sandboxes/sbx_test1/start"
	paused := func(call) any {
		return reply{Status: 409, Body: map[string]any{"error": map[string]any{"code": "conflict", "message": "The sandbox is paused",
			"details": map[string]any{"code": "sandbox_paused", "sandboxId": "sbx_test1", "state": "paused"}}}}
	}
	r := run(t, []string{"start", "sbx_test1"}, opts{routes: routes{start: paused}})
	eq(t, "exit", r.Code, 1)
	eq(t, "body", string(r.Calls[0].Raw), `{"dropMemory":false,"wait":true}`)
	contains(t, "resume", r.Stderr, "kantel resume sbx_test1")
	contains(t, "drop", r.Stderr, "kantel start sbx_test1 --drop-memory")

	started := func(call) any { return sandbox(nil) }
	r = run(t, []string{"start", "sbx_test1", "--drop-memory"}, opts{routes: routes{start: started}})
	eq(t, "dropped exit", r.Code, 0)
	eq(t, "dropped body", string(r.Calls[0].Raw), `{"dropMemory":true,"wait":true}`)
	// As a script starts a stopped one, today and before.
	r = run(t, []string{"start", "sbx_test1"}, opts{routes: routes{start: started}})
	eq(t, "stopped exit", r.Code, 0)
	eq(t, "stopped", r.Stdout, "sbx_test1 (brisk-otter) running\n")
}

func TestCompletion(t *testing.T) {
	complete := func(o opts, words ...string) string {
		return run(t, append([]string{"__complete", "--"}, words...), o).Stdout
	}
	eq(t, "group", complete(opts{}, "sn"), "snapshot\tTake, save, browse and delete snapshots\n")
	eq(t, "values", complete(opts{}, "new", "--type", ""), "isolate\t\nmicrovm\t\n")
	got := complete(opts{routes: routes{"GET /v1/sandboxes": func(call) any {
		return map[string]any{"items": []any{sandbox(nil)}}
	}}}, "info", "")
	eq(t, "sandboxes", got, "brisk-otter\tsbx_test1 (running)\nsbx_test1\tbrisk-otter (running)\n")
	for _, shell := range cli.Shells {
		contains(t, shell, run(t, []string{"completion", shell}, opts{}).Stdout, "kantel __complete --")
	}
}

func TestColourAtATerminalOnly(t *testing.T) {
	list := routes{"GET /v1/sandboxes": func(call) any { return map[string]any{"items": []any{sandbox(nil)}} }}
	r := run(t, []string{"list"}, opts{routes: list, tty: true})
	contains(t, "state", r.Stdout, "\x1b[32mrunning\x1b[39m")
	plain := run(t, []string{"list"}, opts{routes: list})
	eq(t, "same text", cli.Plain(r.Stdout), plain.Stdout)
	r = run(t, []string{"list"}, opts{routes: list, tty: true, env: cli.Env{"KANTEL_URL": "$FAKE", "KANTEL_API_KEY": "k", "NO_COLOR": "1"}})
	if strings.Contains(r.Stdout, "\x1b[") {
		t.Error("colour with NO_COLOR")
	}
}

func shellWords(line string) []string {
	var words []string
	var cur strings.Builder
	quote := rune(0)
	in := false
	for _, r := range line {
		switch {
		case quote != 0 && r == quote:
			quote = 0
		case quote != 0:
			cur.WriteRune(r)
		case r == '\'' || r == '"':
			quote, in = r, true
		case r == ' ':
			if in || cur.Len() > 0 {
				words = append(words, cur.String())
				cur.Reset()
				in = false
			}
		default:
			cur.WriteRune(r)
			in = true
		}
	}
	if in || cur.Len() > 0 {
		words = append(words, cur.String())
	}
	return words
}

func indexOf(words []string, w string) int {
	for i, x := range words {
		if x == w {
			return i
		}
	}
	return -1
}

// A flag that isn't there is named wherever it is, before a command, without one or on a group.
func TestNamesAnUnknownFlagWithNoCommand(t *testing.T) {
	for _, c := range []struct {
		line, says string
		code       int
	}{
		{"--verison", "kantel: unknown flag --verison. Did you mean --version?\n", 2},
		{"-v", "kantel: unknown flag -v. Did you mean --version?\n", 2},
		{"--url", "kantel: --url needs a value\n", 2},
		{"--ulr http://127.0.0.1:1 list", "kantel: unknown flag --ulr. Did you mean --url?\n", 2},
		{"--frobnicate http://127.0.0.1:1 list", "kantel: unknown flag --frobnicate\n", 2},
		{"port --ulr http://127.0.0.1:1 list", "kantel: unknown flag --ulr. Did you mean --url?\n", 2},
		{"port --url http://127.0.0.1:1 frobnicate", `kantel: there is no command "port frobnicate".`, 2},
		{"port --all lst", "kantel: there is no command \"port lst\".\nDid you mean: kantel port list <sandbox>\n", 2},
		{"port --jsn", "kantel: unknown flag --jsn. Did you mean --json?\n", 2},
		// A word near a command's is the likelier slip.
		{"--all lst", "kantel: there is no command \"lst\".\nDid you mean: kantel list --all\n", 2},
		{"--url http://127.0.0.1:1", "kantel: give a command\n", 2},
		{"--", "kantel: give a command\n", 2},
		{"--json --version", "", 0},
		{"--url http://127.0.0.1:1 --help", "", 0},
		{"port --help", "", 0},
	} {
		r := run(t, strings.Fields(c.line), opts{})
		eq(t, c.line, r.Code, c.code)
		contains(t, c.line, r.Stderr, c.says)
		eq(t, c.line+" calls", len(r.Calls), 0)
		if c.code == 0 && (r.Stdout == "" || r.Stderr != "") {
			t.Errorf("%s: %q, %q", c.line, r.Stdout, r.Stderr)
		}
	}
}

// A port is checked the same wherever one is given, before Kantel is asked.
func TestRefusesWhatIsntAPort(t *testing.T) {
	for _, port := range []string{"0", "65536", "99999", "-1", "web", "99999999999999999999"} {
		for _, argv := range [][]string{{"port", "expose", "sbx_1", port}, {"port", "hide", "sbx_1", port}, {"new", "--port", port}} {
			r := run(t, argv, opts{})
			eq(t, strings.Join(argv, " "), r.Code, 2)
			contains(t, strings.Join(argv, " "), r.Stderr, `not "`+port+`"`)
			eq(t, "calls", len(r.Calls), 0)
		}
	}
	r := run(t, []string{"port", "expose", "sbx_1", "65535"}, opts{routes: routes{
		"POST /v1/sandboxes/sbx_1/ports": func(call) any { return map[string]any{"port": 65535, "url": "https://x.test", "public": false} },
	}})
	eq(t, "the highest", r.Code, 0)
}
