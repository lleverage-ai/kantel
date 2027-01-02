package kantel

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os/exec"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// named routes a list that holds sandboxes, as an older gateway answers it: every one, whatever name is asked for.
func named(more routes, sandboxes ...map[string]any) routes {
	r := routes{"GET /v1/sandboxes": func(c call) any {
		if len(c.Query["cursor"]) > 0 {
			return map[string]any{"items": sandboxes[1:]}
		}
		if len(sandboxes) < 2 {
			return map[string]any{"items": sandboxes}
		}
		return map[string]any{"items": sandboxes[:1], "nextCursor": "more"}
	}}
	for k, v := range more {
		r[k] = v
	}
	return r
}

func TestTakesASandboxesNameForItsID(t *testing.T) {
	web := sandbox(map[string]any{"id": "sbx_web", "name": "web", "state": "stopped"})
	other := sandbox(map[string]any{"id": "sbx_other", "name": "web-2"})
	stopped := func(call) any { return web }
	r := run(t, []string{"stop", "web"}, opts{routes: named(routes{"POST /v1/sandboxes/sbx_web/stop": stopped}, other, web)})
	eq(t, "exit", r.Code, 0)
	asked := r.Calls[0].Query
	eq(t, "asked", asked["name"][0]+" "+asked["all"][0], "web true")

	// scp's path, and a flag.
	list := func(call) any { return map[string]any{"path": "/", "items": []any{}} }
	r = run(t, []string{"scp", "-r", "web:/srv", t.TempDir()}, opts{routes: named(routes{"GET /v1/sandboxes/sbx_web/files": list}, web)})
	contains(t, "scp", strings.Join(lines(r.Calls), "\n"), "GET /v1/sandboxes/sbx_web/files")
	events := func(call) any { return map[string]any{"items": []any{}} }
	r = run(t, []string{"events", "--sandbox", "web"}, opts{routes: named(routes{"GET /v1/events": events}, web)})
	eq(t, "flag", r.Calls[len(r.Calls)-1].Query["sandboxId"][0], "sbx_web")
}

// typedBy is what a shell gives kantel for the command said after "run: ".
func typedBy(t *testing.T, said string) []string {
	t.Helper()
	_, command, _ := strings.Cut(said, "run: ")
	command, _, _ = strings.Cut(command, " (or ")
	command, _, _ = strings.Cut(command, "\n")
	out, err := exec.Command("sh", "-c", "kantel() { for word; do printf '%s\\0' \"$word\"; done; }\n"+command).Output()
	if err != nil {
		t.Fatalf("%s: %v", command, err)
	}
	return strings.Split(strings.TrimSuffix(string(out), "\x00"), "\x00")
}

func TestADeleteIsSaidToBeRunOnJustWhatWasTyped(t *testing.T) {
	names := []string{"web api", "web", "api", "it's; echo $HOME `id`", "-dash", "--yes"}
	var all []map[string]any
	gone := routes{}
	for i, name := range names {
		box := sandbox(map[string]any{"id": fmt.Sprintf("sbx_%d", i), "name": name})
		all = append(all, box)
		gone[fmt.Sprintf("DELETE /v1/sandboxes/sbx_%d", i)] = func(call) any { return box }
	}
	for _, refs := range [][]int{{0}, {1, 2}, {3}, {4}, {5}, {0, 3, 4}} {
		argv, want := []string{"delete", "--"}, []string{}
		for _, i := range refs {
			argv = append(argv, names[i])
			want = append(want, fmt.Sprintf("DELETE /v1/sandboxes/sbx_%d", i))
		}
		asked := run(t, argv, opts{routes: named(gone, all...)})
		eq(t, "exit", asked.Code, 2)
		notContains(t, "deletes nothing", strings.Join(lines(asked.Calls), "\n"), "DELETE")
		done := run(t, typedBy(t, asked.Stderr), opts{routes: named(gone, all...)})
		eq(t, "exit", done.Code, 0)
		var deleted []string
		for _, line := range lines(done.Calls) {
			if strings.HasPrefix(line, "DELETE") {
				deleted = append(deleted, line)
			}
		}
		slices.Sort(deleted)
		eq(t, "deleted", strings.Join(deleted, "\n"), strings.Join(want, "\n"))
	}
}

func TestAnIDAsksForNoNames(t *testing.T) {
	r := run(t, []string{"info", "sbx_web"}, opts{routes: named(routes{
		"GET /v1/sandboxes/sbx_web": func(call) any { return sandbox(map[string]any{"id": "sbx_web"}) },
	}, sandbox(map[string]any{"id": "sbx_other", "name": "sbx_web"}))})
	eq(t, "exit", r.Code, 0)
	if slices.Contains(lines(r.Calls), "GET /v1/sandboxes") {
		t.Errorf("looked its name up: %v", lines(r.Calls))
	}
}

func TestListsTheSandboxesOfASharedNameAndDoesNothing(t *testing.T) {
	a, b := sandbox(map[string]any{"id": "sbx_a", "name": "web"}), sandbox(map[string]any{"id": "sbx_b", "name": "web", "state": "stopped"})
	r := run(t, []string{"delete", "web", "--yes"}, opts{routes: named(nil, a, b)})
	eq(t, "exit", r.Code, 1)
	contains(t, "says", r.Stderr, `2 sandboxes are called "web"`)
	contains(t, "lists", r.Stderr, "sbx_a  isolate, running")
	contains(t, "lists", r.Stderr, "sbx_b  isolate, stopped")
	if strings.Contains(strings.Join(lines(r.Calls), "\n"), "DELETE") {
		t.Errorf("deleted one: %s", strings.Join(lines(r.Calls), "\n"))
	}
	// Two are enough to know: the pages after them aren't read.
	r = run(t, []string{"stop", "web"}, opts{routes: routes{"GET /v1/sandboxes": func(call) any {
		return map[string]any{"items": []any{a, b}, "nextCursor": "next"}
	}}})
	contains(t, "more", r.Stderr, `At least 2 sandboxes are called "web"`)
	eq(t, "reads", len(r.Calls), 1)
	r = run(t, []string{"stop", "wbe"}, opts{routes: named(nil, a, b)})
	eq(t, "exit", r.Code, 1)
	contains(t, "none", r.Stderr, `there is no sandbox called "wbe"`)
	contains(t, "hint", r.Stderr, "kantel list --all")
}

func TestNewSaysWhatItMadeAndWhatToTypeNext(t *testing.T) {
	made := func(typ string) string {
		r := run(t, []string{"new"}, opts{routes: routes{"POST /v1/sandboxes": func(call) any { return sandbox(map[string]any{"type": typ}) }}})
		eq(t, "exit", r.Code, 0)
		return r.Stdout
	}
	isolate := made("isolate")
	contains(t, "what", isolate, "Created sbx_test1 (brisk-otter): isolate, running.")
	contains(t, "next", isolate, "kantel exec sbx_test1 -- echo hello")
	contains(t, "more", isolate, "An isolate has no Docker, git or package manager: kantel upgrade sbx_test1 makes it a microVM")
	contains(t, "isolate's shell", isolate, "kantel ssh sbx_test1")
	contains(t, "shell", made("microvm"), "kantel ssh sbx_test1")

	machine := routes{"POST /v1/sandboxes": func(call) any {
		return sandbox(map[string]any{"type": "microvm", "size": "default", "resources": map[string]any{"vcpus": 4, "memoryMb": 8192, "diskGb": 60}})
	}, "GET /v1/sandboxes": func(call) any {
		return map[string]any{"items": []any{sandbox(map[string]any{"type": "microvm", "size": "default", "resources": map[string]any{"vcpus": 4, "memoryMb": 8192, "diskGb": 60}})}}
	}}
	contains(t, "its machine", run(t, []string{"new"}, opts{routes: machine}).Stdout, "(brisk-otter): microvm, 4 vCPU, 8 GB memory, 60 GB disk, running.")
	contains(t, "listed", run(t, []string{"list"}, opts{routes: machine}).Stdout, "brisk-otter  microvm, 4 vCPU, 8 GB  running")
}

// One that couldn't start isn't said to be made and ready: only what helps is offered. JSON is Kantel's answer as before.
func TestSaysWhenANewSandboxCouldntStart(t *testing.T) {
	full := func(id string) map[string]any {
		return sandbox(map[string]any{"id": id, "type": "microvm", "state": "error", "placementReason": "insufficient_capacity",
			"reason": "No host has room for it", "usage": map[string]any{"runningSeconds": 0}})
	}
	notMade := routes{"POST /v1/sandboxes": func(call) any { return full("sbx_test1") }}
	r := run(t, []string{"new"}, opts{routes: notMade, tty: true})
	eq(t, "exit", r.Code, 1)
	said := regexp.MustCompile("\x1b\\[[0-9;]*m").ReplaceAllString(r.Stdout, "")
	eq(t, "says", said, "Couldn't start sbx_test1 (brisk-otter): microvm, error (the hosts are full): No host has room for it.\n"+
		"  The hosts are full now: try again in a minute, or ask for less.\n  Try again:  kantel resume sbx_test1\n  Delete:     kantel delete sbx_test1 --yes\n")
	r = run(t, []string{"new", "--json"}, opts{routes: notMade})
	eq(t, "json exit", r.Code, 1)
	contains(t, "json", r.Stdout, `"state": "error"`)

	forks := routes{"POST /v1/sandboxes/sbx_test1/fork": func(call) any {
		return map[string]any{"items": []any{sandbox(map[string]any{"id": "sbx_a"}), full("sbx_b"), full("sbx_c")}}
	}}
	r = run(t, []string{"fork", "sbx_test1", "--count", "3"}, opts{routes: forks})
	eq(t, "fork exit", r.Code, 1)
	contains(t, "every copy", r.Stdout, "sbx_a")
	contains(t, "fork next", r.Stdout, "\n\n  The hosts are full now: try again in a minute, or ask for less.\n  Try again:  kantel resume sbx_b sbx_c\n  Delete:     kantel delete sbx_b sbx_c --yes\n")
	r = run(t, []string{"fork", "sbx_test1", "--json"}, opts{routes: forks})
	eq(t, "fork json exit", r.Code, 1)
	notContains(t, "fork json", r.Stdout, "Try again")
}

func TestRenames(t *testing.T) {
	r := run(t, []string{"rename", "sbx_test1", "lab"}, opts{routes: routes{
		"PATCH /v1/sandboxes/sbx_test1": func(c call) any { return sandbox(map[string]any{"name": c.Body["name"]}) },
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "says", r.Stdout, "sbx_test1 is now called lab.\n")
	eq(t, "body", string(r.Calls[0].Raw), `{"name":"lab"}`)
}

func TestSuggestsTheCommandAWordIsTriedFor(t *testing.T) {
	r := run(t, []string{"shell", "sbx_1"}, opts{})
	eq(t, "exit", r.Code, 2)
	contains(t, "shell", r.Stderr, "Did you mean kantel ssh?")
	contains(t, "pause", run(t, []string{"pause", "sbx_1"}, opts{}).Stderr, "Did you mean kantel stop --pause?")
	contains(t, "unpause", run(t, []string{"unpause", "sbx_1"}, opts{}).Stderr, "Did you mean kantel resume?")
}

// A command given without its -- is answered with the line to paste, unless where the command starts can't be told.
func TestSaysTheLineWithTheCommandAfterDashes(t *testing.T) {
	own := "A flag of the command's own goes after --, and exec's before it"
	for _, c := range []struct {
		typed []string
		says  string
	}{
		{[]string{"exec", "web", "ls", "-la"}, own + ": kantel exec web -- ls -la\nUsage: kantel exec <sandbox> [flags] -- <command…>\n"},
		{[]string{"exec", "--account", "work", "web", "-d", "grep", "two words", "-rn", "it's"},
			own + `: kantel exec --account work web -d -- grep 'two words' -rn 'it'\''s'` + "\n"},
		{[]string{"exec", "web", "perl", "-e", "x=1"}, "Run it as: kantel exec web -- perl -e x=1\n"},
		// Read as exec's own, they stay so; a letter is the command's more often than not.
		{[]string{"exec", "web", "ls", "--timeout", "5m", "-la", "--cwd=/srv", "here"}, own + ": kantel exec web --timeout 5m --cwd=/srv -- ls -la here\n"},
		{[]string{"exec", "web", "docker", "run", "-d", "--rm", "img"}, own + ": kantel exec web -- docker run -d --rm img\n"},
		// A key is never said, wherever and however it was given.
		{[]string{"exec", "--key", "ksk_secret", "web", "ls", "-la"}, own + ": kantel exec --key '<key>' web -- ls -la\n"},
		{[]string{"exec", "--json", "--api-key=ksk_secret", "web", "ls", "-la"}, own + `: kantel exec --json '--api-key=<key>' web -- ls -la"`},
		{[]string{"exec", "web", "ls", "-la", "--api-key", "ksk_secret"}, own + ": kantel exec web --api-key '<key>' -- ls -la\n"},
		{[]string{"exec", "web", "ls", "-la", "--key", "--json"}, own + ": kantel exec web --json -- ls -la --key"},
		{[]string{"ssh", "web", "uname", "--key=ksk_secret"}, "Run it as: kantel ssh web '--key=<key>' -- uname\n"},
		// The rest after -- alone would have run --fix.
		{[]string{"exec", "web", "npm", "run", "lint", "--", "--fix"}, "Run it as: kantel exec web -- npm run lint -- --fix\n"},
		{[]string{"ssh", "web", "uname"}, "Run it as: kantel ssh web -- uname\n"},
		{[]string{"exec", "web", "--tiemout", "5", "ls"}, "Did you mean --timeout?\n" + own + ".\n"},
	} {
		line := strings.Join(c.typed, " ")
		r := run(t, c.typed, opts{})
		contains(t, line, r.Stderr, c.says)
		eq(t, line+": says no key", strings.Contains(r.Stderr+r.Stdout, "ksk_secret"), false)
		eq(t, line+": calls", len(r.Calls), 0)
	}
	// Flags exec knows are still its own after the command.
	r := run(t, []string{"exec", "sbx_1", "make", "test", "--timeout", "5m"}, opts{routes: routes{
		"POST /v1/sandboxes/sbx_1/commands": func(call) any { return command(nil) }}})
	contains(t, "trailing --timeout", string(r.Calls[0].Raw), `"command":"make test"`)
	contains(t, "trailing --timeout", string(r.Calls[0].Raw), `"timeoutMs":300000`)
}

func TestStopsAndDeletesSeveral(t *testing.T) {
	web, api := sandbox(map[string]any{"id": "sbx_web", "name": "web"}), sandbox(map[string]any{"id": "sbx_api", "name": "api"})
	gone := func(id string) func(call) any {
		return func(call) any {
			return sandbox(map[string]any{"id": id, "name": strings.TrimPrefix(id, "sbx_"), "state": "stopped"})
		}
	}
	r := run(t, []string{"stop", "web", "sbx_b", "api"}, opts{routes: named(routes{
		"POST /v1/sandboxes/sbx_web/stop": gone("sbx_web"),
		"POST /v1/sandboxes/sbx_b/stop":   func(call) any { return kantelError(409, "conflict", "It is moving") },
		"POST /v1/sandboxes/sbx_api/stop": gone("sbx_api"),
	}, web, api)})
	eq(t, "one failed", r.Code, 1)
	eq(t, "the rest, in the order given", r.Stdout, "sbx_web (web) stopped\nsbx_api (api) stopped\n")
	contains(t, "says which, and why", r.Stderr, "sbx_b: It is moving")
	r = run(t, []string{"stop", "web", "sbx_api"}, opts{routes: named(routes{
		"POST /v1/sandboxes/sbx_web/stop": func(call) any { return kantelError(409, "conflict", "It is moving") },
		"POST /v1/sandboxes/sbx_api/stop": gone("sbx_api"),
	}, web, api)})
	contains(t, "as it was typed", r.Stderr, " web: It is moving")

	several := routes{}
	args := []string{"delete", "--yes", "--json"}
	for i := range 20 {
		id := fmt.Sprintf("sbx_%02d", i)
		args = append(args, id)
		several["DELETE /v1/sandboxes/"+id] = gone(id)
	}
	r = run(t, args, opts{routes: several})
	eq(t, "all of them", r.Code, 0)
	eq(t, "calls", len(r.Calls), 20)
	var out struct{ Items []struct{ ID string } }
	if err := json.Unmarshal([]byte(r.Stdout), &out); err != nil {
		t.Fatal(err)
	}
	eq(t, "items", len(out.Items), 20)
	eq(t, "in order", out.Items[19].ID, "sbx_19")

	r = run(t, []string{"delete", "sbx_a", "sbx_a", "--yes"}, opts{})
	eq(t, "twice", r.Code, 2)
	eq(t, "nothing done", len(r.Calls), 0)
	r = run(t, []string{"stop", "web", "sbx_web"}, opts{routes: named(nil, web)})
	eq(t, "by name and ID", r.Code, 2)
	contains(t, "says so", r.Stderr, "web and sbx_web are the same sandbox")
	r = run(t, []string{"delete", "web", "sbx_b"}, opts{routes: named(nil, web)})
	contains(t, "says how, as typed", r.Stderr, "kantel delete web sbx_b --yes")
}

func TestLooksSeveralNamesUpSideBySide(t *testing.T) {
	// Each lookup waits for another to be under way, so one after another would leave the first waiting.
	var mu sync.Mutex
	now, most := 0, 0
	together := make(chan struct{})
	list := func(missing ...string) func(call) any {
		return func(c call) any {
			name := c.Query["name"][0]
			mu.Lock()
			now++
			if most = max(most, now); now == 2 && most == 2 {
				select {
				case <-together:
				default:
					close(together)
				}
			}
			mu.Unlock()
			select {
			case <-together:
			case <-time.After(5 * time.Second):
			}
			mu.Lock()
			now--
			mu.Unlock()
			if slices.Contains(missing, name) {
				return map[string]any{"items": []any{}}
			}
			return map[string]any{"items": []any{sandbox(map[string]any{"id": "sbx_" + name, "name": name})}}
		}
	}
	args, routed := []string{"stop"}, routes{"GET /v1/sandboxes": list()}
	for i := range 20 {
		name := fmt.Sprintf("box-%02d", i)
		args = append(args, name)
		routed["POST /v1/sandboxes/sbx_"+name+"/stop"] = func(call) any { return sandbox(map[string]any{"id": "sbx_" + name, "name": name, "state": "stopped"}) }
	}
	r := run(t, args, opts{routes: routed})
	eq(t, "exit", r.Code, 0)
	contains(t, "in order", r.Stdout, "sbx_box-00 (box-00) stopped\nsbx_box-01 (box-01) stopped\n")
	if most < 2 || most > 8 {
		t.Errorf("%d lookups at once, want 2 to 8", most)
	}

	// Two that fail: the first typed is the one said, whichever answered first. Nothing is stopped.
	r = run(t, []string{"stop", "web", "nope", "neither"}, opts{routes: routes{"GET /v1/sandboxes": list("nope", "neither")}})
	eq(t, "exit", r.Code, 1)
	contains(t, "first", r.Stderr, `there is no sandbox called "nope"`)
	eq(t, "calls", len(r.Calls), 3)

	r = run(t, []string{"stop", "web", "web"}, opts{routes: routes{"GET /v1/sandboxes": list()}})
	eq(t, "twice", r.Code, 2)
	eq(t, "one call", len(r.Calls), 1)
}

// The commands offered after kantel new call the sandbox by the name it was given, where that names it alone.
func TestNewOffersCommandsByName(t *testing.T) {
	const byID = "sbx_test1"
	for what, c := range map[string]struct {
		args   []string
		name   string
		others []any
		list   func(call) any
		want   string
		asked  int
		taken  bool
		// more is that the answer isn't all there are.
		more bool
	}{
		"a name":                   {args: []string{"--name", "first"}, name: "first", want: "first", asked: 1},
		"one to quote":             {args: []string{"--name", "my box"}, name: "my box", want: "'my box'", asked: 1},
		"listed itself already":    {args: []string{"--name", "first"}, name: "first", others: []any{sandbox(map[string]any{"name": "first"})}, want: "first", asked: 1},
		"one another has":          {args: []string{"--name", "first"}, name: "first", others: []any{sandbox(map[string]any{"id": "sbx_2", "name": "first"})}, want: byID, asked: 1, taken: true},
		"others an old list adds":  {args: []string{"--name", "first"}, name: "first", others: []any{sandbox(map[string]any{"id": "sbx_2"})}, want: "first", asked: 1},
		"an old list's first few":  {args: []string{"--name", "first"}, name: "first", others: []any{sandbox(map[string]any{"id": "sbx_2"})}, more: true, want: byID, asked: 1},
		"many others have":         {args: []string{"--name", "first"}, name: "first", others: []any{sandbox(map[string]any{"name": "first"}), sandbox(map[string]any{"id": "sbx_2", "name": "first"})}, more: true, want: byID, asked: 1, taken: true},
		"a key that can't list":    {args: []string{"--name", "first"}, name: "first", list: func(call) any { return kantelError(403, "forbidden", "No") }, want: byID, asked: 1},
		"none given":               {name: "brisk-otter", want: byID},
		"one like a flag":          {args: []string{"--name=-first"}, name: "-first", want: byID},
		"one like an ID":           {args: []string{"--name", "sbx_first"}, name: "sbx_first", want: byID},
		"another account's":        {args: []string{"--name", "first", "--account", "acc_2"}, name: "first", want: byID, asked: 1},
		"another account's, taken": {args: []string{"--name", "first", "--account", "acc_2"}, name: "first", others: []any{sandbox(map[string]any{"id": "sbx_2", "name": "first"})}, want: byID, asked: 1, taken: true},
	} {
		t.Run(what, func(t *testing.T) {
			list := c.list
			if list == nil {
				list = func(asked call) any {
					eq(t, "asked for", strings.Join(asked.Query["limit"], ","), "2")
					answer := map[string]any{"items": append([]any{}, c.others...)}
					if c.more {
						answer["nextCursor"] = "next"
					}
					return answer
				}
			}
			rs := routes{
				"GET /v1/sandboxes":                  list,
				"POST /v1/sandboxes":                 func(call) any { return sandbox(map[string]any{"name": c.name}) },
				"POST /v1/sandboxes/sbx_test1/ports": func(call) any { return kantelError(503, "unavailable", "No tunnel") },
			}
			argv := append([]string{"new", "--port", "3000"}, c.args...)
			r := run(t, argv, opts{routes: rs})
			contains(t, "made", r.Stdout, "Created sbx_test1 ("+c.name+")")
			for _, command := range []string{"kantel exec " + c.want + " -- echo hello\n", "kantel ssh " + c.want + "\n",
				"kantel upgrade " + c.want + " makes it", "kantel stop " + c.want + "\n"} {
				contains(t, "offers", r.Stdout, command)
			}
			contains(t, "again", r.Stderr, "kantel port expose "+c.want+" 3000\n")
			eq(t, "says the name is taken", strings.Contains(r.Stderr, `Another sandbox is called "first" too`), c.taken)
			asked := 0
			for _, line := range r.Calls {
				if line.Method == "GET" {
					asked++
				}
			}
			eq(t, "lookups", asked, c.asked)
			// JSON has no commands to offer, so nothing is looked up.
			for _, line := range run(t, append(argv, "--json"), opts{routes: rs}).Calls {
				eq(t, "json call", line.Method, "POST")
			}
		})
	}
}

func TestCompletesTheNamesThatNameOneSandbox(t *testing.T) {
	var all []any
	for i, name := range []string{"api", "web", "web", "web api", "$(id)", "-web", "sbx_web"} {
		all = append(all, sandbox(map[string]any{"id": fmt.Sprintf("sbx_%d", i), "name": name}))
	}
	names := func(typed string, list func(call) any) string {
		r := run(t, []string{"__complete", "--", "ssh", typed}, opts{routes: routes{"GET /v1/sandboxes": list}})
		eq(t, "exit", r.Code, 0)
		eq(t, "stderr", r.Stderr, "")
		eq(t, "calls", len(r.Calls), 1)
		var out []string
		for _, line := range strings.Split(strings.TrimSpace(r.Stdout), "\n") {
			value, _, _ := strings.Cut(line, "\t")
			out = append(out, value)
		}
		return strings.Join(out, " ")
	}
	whole := func(call) any { return map[string]any{"items": all} }
	eq(t, "every one", names("", whole), "api sbx_0 sbx_1 sbx_2 sbx_3 sbx_4 sbx_5 sbx_6")
	eq(t, "by its start", names("a", whole), "api")
	eq(t, "one that two share", names("w", whole), "")
	eq(t, "where there are more", names("", func(call) any { return map[string]any{"items": all[:2], "nextCursor": "more"} }), "sbx_0 sbx_1")
	eq(t, "refused", names("a", func(call) any { return kantelError(403, "forbidden", "No") }), "")
	eq(t, "unavailable", names("a", func(call) any { return kantelError(503, "unavailable", "No") }), "")
}

func TestCompletesEverySandboxOfSeveral(t *testing.T) {
	web := sandbox(map[string]any{"id": "sbx_web", "name": "web"})
	r := run(t, []string{"__complete", "--", "stop", "sbx_a", "sbx_b", "sbx_w"}, opts{routes: named(nil, web)})
	contains(t, "the third too", r.Stdout, "sbx_web")
}

// When a sandbox stops by itself is said as it is made and as it starts again, by what Kantel answered: never a time of
// kantel's own, and nothing where there is none.
func TestSaysWhenASandboxStopsByItself(t *testing.T) {
	in := func(d time.Duration) int64 { return time.Now().Add(d).UnixMilli() }
	for name, c := range map[string]struct {
		fields map[string]any
		want   string
	}{
		"soon":            {map[string]any{"stopsAt": in(time.Hour)}, "\n  Auto-stop:      in 1h; to keep it on: kantel extend sbx_test1 4h, or never\n"},
		"in 90 minutes":   {map[string]any{"stopsAt": in(90 * time.Minute), "autoStopMinutes": 90}, "Auto-stop:      in 1h 30m; to"},
		"by its own flag": {map[string]any{"stopsAt": in(12 * time.Hour), "autoStopMinutes": 720}, "Auto-stop:      in 12h\n"},
		"still starting":  {map[string]any{"state": "starting", "autoStopMinutes": 30}, "Auto-stop:      30m after it starts; to"},
		"never":           {map[string]any{"autoStopMinutes": nil}, ""},
		"not said":        {map[string]any{}, ""},
	} {
		r := run(t, []string{"new"}, opts{routes: routes{"POST /v1/sandboxes": func(call) any { return sandbox(c.fields) }}})
		contains(t, name, r.Stdout, c.want)
		if c.want == "" {
			notContains(t, name, r.Stdout, "Auto-stop")
		}
	}
	r := run(t, []string{"resume", "sbx_test1"}, opts{routes: routes{"POST /v1/sandboxes/sbx_test1/resume": func(call) any {
		return sandbox(map[string]any{"stopsAt": in(time.Hour)})
	}}})
	eq(t, "resumed", r.Stdout, "sbx_test1 (brisk-otter) running, auto-stop in 1h\n")
	for state, want := range map[string]string{"starting": "starting, auto-stop 1h after it starts\n", "stopped": "stopped\n"} {
		r = run(t, []string{"start", "sbx_test1", "--no-wait"}, opts{routes: routes{"POST /v1/sandboxes/sbx_test1/start": func(call) any {
			return sandbox(map[string]any{"state": state})
		}}})
		eq(t, state, r.Stdout, "sbx_test1 (brisk-otter) "+want)
	}
	contains(t, "help", run(t, []string{"help"}, opts{}).Stdout, "\n  extend <sandbox> [time|never]")
	contains(t, "the agents' sheet", cheatSheet, "`kantel extend \"$id\" 4h`")
}

// exec takes -e as new does; after the command's first word it may be the command's own, and isn't taken from it.
func TestExecTakesEnvShort(t *testing.T) {
	r := run(t, []string{"exec", "sbx_1", "-e", "A=b", "--json", "-d", "--", "env"}, opts{routes: routes{
		"POST /v1/sandboxes/sbx_1/commands": func(call) any {
			return map[string]any{"id": "cmd_1", "sandboxId": "sbx_1", "command": "env", "state": "exited", "exitCode": 0, "startedAt": 1}
		}}})
	eq(t, "exit", r.Code, 0)
	contains(t, "env", string(r.Calls[0].Raw), `"env":{"A":"b"}`)
	for _, after := range [][]string{nil, {"--", "env"}} {
		r = run(t, append([]string{"exec", "sbx_1", "perl", "-e", "x=1"}, after...), opts{})
		eq(t, "perl's exit", r.Code, 125)
		contains(t, "perl's", r.Stderr, "-e after the command may be the command's own: put the command after --")
		eq(t, "perl's calls", len(r.Calls), 0)
	}
}

func TestSaysItIsTryingAgainOnce(t *testing.T) {
	// An address nothing listens at.
	gone := httptest.NewServer(nil)
	gone.Close()
	signedIn := func() cli.Env { return cli.Env{"KANTEL_URL": gone.URL, "KANTEL_API_KEY": "ksk_test"} }
	r := run(t, []string{"stop", "web", "api"}, opts{env: signedIn()})
	eq(t, "exit", r.Code, 1)
	eq(t, "notes", strings.Count(r.Stderr, "; trying again\n"), 1)
	contains(t, "note", r.Stderr, "kantel: no answer from "+gone.URL+"; trying again\n")
	// Then why, once, and what to do.
	eq(t, "whys", strings.Count(r.Stderr, "nothing is listening there"), 1)
	contains(t, "hint", r.Stderr, "start it with: kantel-admin apply")
	contains(t, "hint", r.Stderr, "--url or KANTEL_URL")
	notContains(t, "stderr", r.Stderr, "dial tcp")
	r = run(t, []string{"list", "--json"}, opts{env: signedIn()})
	eq(t, "json exit", r.Code, 1)
	notContains(t, "json", r.Stderr, "trying again")
	eq(t, "json waits", len(r.Slept), 2)
}
