package kantel

import (
	"strings"
	"sync/atomic"
	"testing"
)

const restartPath = "POST /v1/sandboxes/sbx_test1/restart-on-latest"

func TestInfoSaysABaseIsOutdatedAndWhatMovesItOn(t *testing.T) {
	base := func(more map[string]any) map[string]any {
		b := map[string]any{"image": "host", "version": "host-images-1", "outdated": true}
		for k, v := range more {
			b[k] = v
		}
		return b
	}
	for name, c := range map[string]struct {
		fields map[string]any
		want   string
	}{
		"security":           {map[string]any{"image": "ubuntu-26.04", "base": base(map[string]any{"security": true})}, "ubuntu-26.04 (base outdated, with security fixes waiting: kantel restart sbx_test1 --latest --yes moves it on, ending its programs)"},
		"outdated":           {map[string]any{"image": "ubuntu-26.04", "base": base(nil)}, "ubuntu-26.04 (base outdated: kantel restart sbx_test1 --latest --yes moves it on, ending its programs)"},
		"in error":           {map[string]any{"state": "error", "base": base(nil)}, "host (base outdated: kantel restart sbx_test1 --latest --yes moves it on, ending its programs)"},
		"its host hasn't it": {map[string]any{"state": "error", "nextStep": "wait", "base": base(nil)}, "host (base outdated)"},
		"only deleted":       {map[string]any{"state": "error", "nextStep": "delete", "base": base(nil)}, "host (base outdated)"},
		"no image name":      {map[string]any{"base": base(nil)}, "host (base outdated: kantel restart sbx_test1 --latest --yes moves it on, ending its programs)"},
		"paused":             {map[string]any{"image": "ubuntu-26.04", "state": "paused", "base": base(nil)}, "ubuntu-26.04 (base outdated)"},
		"host away":          {map[string]any{"image": "ubuntu-26.04", "hostReachable": false, "base": base(nil)}, "ubuntu-26.04 (base outdated)"},
		"current":            {map[string]any{"image": "ubuntu-26.04", "base": base(map[string]any{"outdated": false})}, "ubuntu-26.04"},
		"not known":          {map[string]any{"image": "ubuntu-26.04"}, "ubuntu-26.04"},
	} {
		r := run(t, []string{"info", "sbx_test1"}, opts{routes: routes{"GET /v1/sandboxes/sbx_test1": func(call) any { return sandbox(c.fields) }}})
		got := ""
		for _, line := range strings.Split(r.Stdout, "\n") {
			if rest, ok := strings.CutPrefix(line, "image "); ok {
				got = strings.TrimSpace(rest)
			}
		}
		eq(t, name, got, c.want)
	}
}

func TestARestartSaysWhatItEndsBeforeItDoesAnything(t *testing.T) {
	r := run(t, []string{"restart", "sbx_test1", "--latest"}, opts{})
	eq(t, "exit", r.Code, 2)
	eq(t, "calls", len(r.Calls), 0)
	contains(t, "memory", r.Stderr, "loses its memory")
	contains(t, "how", r.Stderr, "run: kantel restart sbx_test1 --latest --yes")
	contains(t, "or", r.Stderr, "(kantel restart sbx_test1 keeps the base image it has)")
}

func TestAPlainRestartStopsAndStartsOnTheSameBase(t *testing.T) {
	const get, stop, start = "GET /v1/sandboxes/sbx_test1", "POST /v1/sandboxes/sbx_test1/stop", "POST /v1/sandboxes/sbx_test1/start"
	is := func(state string) func(call) any {
		return func(call) any { return sandbox(map[string]any{"state": state}) }
	}
	full := func(call) any { return kantelError(503, "unavailable", "The hosts are full") }
	for name, c := range map[string]struct {
		flags []string
		was   string
		stop  func(call) any
		start func(call) any
		calls string
		code  int
		says  string
	}{
		"running":              {nil, "running", is("stopped"), is("running"), get + "\n" + stop + "\n" + start, 0, "sbx_test1 (brisk-otter) running"},
		"stopped":              {nil, "stopped", nil, is("running"), get + "\n" + start, 0, "sbx_test1 (brisk-otter) running"},
		"doesn't wait":         {[]string{"--no-wait"}, "running", is("stopped"), is("starting"), get + "\n" + stop + "\n" + start, 0, "sbx_test1 (brisk-otter) starting"},
		"paused":               {nil, "paused", nil, nil, get, 1, "kantel resume sbx_test1"},
		"couldn't be stopped":  {nil, "running", is("error"), nil, get + "\n" + stop, 1, "sbx_test1 (brisk-otter) error"},
		"stopped, not started": {nil, "running", is("stopped"), full, get + "\n" + stop + "\n" + start, 1, "It is stopped now. Start it with: kantel start sbx_test1"},
	} {
		t.Run(name, func(t *testing.T) {
			r := run(t, append([]string{"restart", "sbx_test1"}, c.flags...), opts{routes: routes{get: is(c.was), stop: c.stop, start: c.start}})
			eq(t, "exit", r.Code, c.code)
			eq(t, "calls", strings.Join(lines(r.Calls), "\n"), c.calls)
			contains(t, "says", r.Stdout+r.Stderr, c.says)
			if c.start != nil {
				// One paused meanwhile keeps its memory.
				eq[any](t, "drops no memory", r.Calls[len(r.Calls)-1].Body["dropMemory"], false)
			}
		})
	}
}

func TestRestartsOnTheLatestBaseAndWaitsUntilItRunsOrFailed(t *testing.T) {
	is := func(state string) func(call) any {
		return func(call) any { return sandbox(map[string]any{"state": state}) }
	}
	for name, c := range map[string]struct {
		flags []string
		then  string
		code  int
		calls int
	}{
		"runs":         {nil, "running", 0, 2},
		"failed":       {nil, "error", 1, 2},
		"doesn't wait": {[]string{"--no-wait"}, "starting", 0, 1},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			r := run(t, append([]string{"restart", "sbx_test1", "--latest", "--yes"}, c.flags...),
				opts{routes: routes{restartPath: is("starting"), "GET /v1/sandboxes/sbx_test1": is(c.then)}})
			eq(t, "exit", r.Code, c.code)
			eq(t, "calls", len(r.Calls), c.calls)
			contains(t, "says", r.Stdout, "sbx_test1 (brisk-otter) "+c.then)
		})
	}
	off := run(t, []string{"restart", "sbx_test1", "--latest", "--yes"}, opts{routes: routes{restartPath: func(call) any {
		return kantelError(501, "not_supported", "Image patching is off on this deployment")
	}}})
	eq(t, "refused", off.Code, 1)
	contains(t, "why", off.Stderr, "Image patching is off")
}

func TestMCPRestartsASandboxOnTheLatestBase(t *testing.T) {
	rs := mcpRoutes(&atomic.Int64{})
	rs["POST /v1/sandboxes/sbx_mcp1/restart-on-latest"] = func(call) any { return mcpSandbox(map[string]any{"state": "starting"}) }
	rs["GET /v1/sandboxes/sbx_mcp1"] = func(call) any { return mcpSandbox(nil) }
	f := mcpOver(t, rs)
	resume := func(args map[string]any) string {
		args["sandboxId"] = "sbx_mcp1"
		return resultOf(t, f.handle(t, toolCall(1, "sandbox_resume", args), nil)).text
	}
	contains(t, "once it runs", resume(map[string]any{"latestBase": true}), "Sandbox sbx_mcp1 is running.")
	contains(t, "both", resume(map[string]any{"latestBase": true, "recover": true}), "not both")
}
