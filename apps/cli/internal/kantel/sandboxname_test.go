package kantel

import (
	"strings"
	"testing"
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

func TestAnIDAsksForNoNames(t *testing.T) {
	r := run(t, []string{"info", "sbx_web"}, opts{routes: named(routes{
		"GET /v1/sandboxes/sbx_web": func(call) any { return sandbox(map[string]any{"id": "sbx_web"}) },
	}, sandbox(map[string]any{"id": "sbx_other", "name": "sbx_web"}))})
	eq(t, "exit", r.Code, 0)
	eq(t, "calls", strings.Join(lines(r.Calls), "\n"), "GET /v1/sandboxes/sbx_web")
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
	contains(t, "more", isolate, "An isolate has no SSH, Docker or git: kantel upgrade sbx_test1 makes it a microVM")
	contains(t, "shell", made("microvm"), "kantel ssh sbx_test1")
}

func TestSuggestsTheCommandAWordIsTriedFor(t *testing.T) {
	r := run(t, []string{"shell", "sbx_1"}, opts{})
	eq(t, "exit", r.Code, 2)
	contains(t, "shell", r.Stderr, "Did you mean kantel ssh?")
	r = run(t, []string{"exec", "sbx_1", "ls", "-la"}, opts{})
	contains(t, "its own flag", r.Stderr, "A flag of the command's own goes after --.\nUsage: kantel exec <sandbox> [flags] -- <command…>\n")
}
