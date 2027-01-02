package kantel

import (
	"encoding/json"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

func TestStopWaitsUntilItHasStopped(t *testing.T) {
	is := func(state string) func(call) any {
		return func(call) any { return sandbox(map[string]any{"state": state}) }
	}
	refuses := func(call) any { return kantelError(503, "unavailable", "Its host is away") }
	stop, read := "POST /v1/sandboxes/sbx_test1/stop", "GET /v1/sandboxes/sbx_test1"
	for name, c := range map[string]struct {
		args   []string
		routes routes
		body   string
		calls  int
		code   int
		// The sandbox is said on stdout, and why there is none on stderr.
		stdout, stderr string
	}{
		"stops":                      {nil, routes{stop: is("stopped")}, `{"wait":true}`, 1, 0, "sbx_test1 (brisk-otter) stopped\n", ""},
		"pauses":                     {[]string{"--pause"}, routes{stop: is("paused")}, `{"keepMemory":true,"wait":true}`, 1, 0, "sbx_test1 (brisk-otter) paused\n", ""},
		"as --wait always had it":    {[]string{"--wait"}, routes{stop: is("stopped")}, `{"wait":true}`, 1, 0, "stopped", ""},
		"doesn't wait":               {[]string{"--no-wait"}, routes{stop: is("stopping")}, `{}`, 1, 0, "stopping", ""},
		"still stopping as answered": {nil, routes{stop: is("stopping"), read: is("stopped")}, `{"wait":true}`, 2, 0, "stopped", ""},
		"refused":                    {nil, routes{stop: refuses}, `{"wait":true}`, 1, 1, "", "Its host is away"},
		"failed while waited for":    {nil, routes{stop: is("stopping"), read: is("error")}, `{"wait":true}`, 2, 1, "error", ""},
		"left running":               {nil, routes{stop: is("running")}, `{"wait":true}`, 1, 1, "", "sandbox sbx_test1 is running, not stopped"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			r := run(t, append([]string{"stop", "sbx_test1"}, c.args...), opts{routes: c.routes})
			eq(t, "exit", r.Code, c.code)
			eq(t, "calls", len(r.Calls), c.calls)
			eq(t, "body", string(r.Calls[0].Raw), c.body)
			contains(t, "stdout", r.Stdout, c.stdout)
			contains(t, "stderr", r.Stderr, c.stderr)
		})
	}
	r := run(t, []string{"stop", "sbx_test1", "--wait", "--no-wait"}, opts{})
	eq(t, "both", r.Code, 2)
	eq(t, "nothing asked", len(r.Calls), 0)
}

// A state soon passed is seen soon: the looks begin 0.2 s apart, not a second.
func TestLooksSoonerAtFirst(t *testing.T) {
	var looks atomic.Int64
	from := time.Now()
	r := run(t, []string{"stop", "sbx_test1"}, opts{routes: routes{
		"POST /v1/sandboxes/sbx_test1/stop": func(call) any { return sandbox(map[string]any{"state": "stopping"}) },
		"GET /v1/sandboxes/sbx_test1": func(call) any {
			if looks.Add(1) < 3 {
				return sandbox(map[string]any{"state": "stopping"})
			}
			return sandbox(map[string]any{"state": "stopped"})
		},
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "looks", looks.Load(), 3)
	if took := time.Since(from); took < time.Second || took > 2500*time.Millisecond {
		t.Errorf("three looks took %v, and are 1 s in all", took)
	}
}

// A key with sandboxes:write alone may make each change, and can't read how it goes on.
func TestAKeyThatCantReadGetsWhatItsCallWasAnswered(t *testing.T) {
	for verb, state := range map[string]string{"stop": "stopping", "start": "starting", "resume": "starting", "recover": "starting"} {
		t.Run(verb, func(t *testing.T) {
			t.Parallel()
			at := routes{
				"POST /v1/sandboxes/sbx_test1/" + verb: func(call) any { return sandbox(map[string]any{"state": state}) },
				"GET /v1/sandboxes/sbx_test1":          func(call) any { return kantelError(403, "forbidden", "This key can't read sandboxes") },
			}
			r := run(t, []string{verb, "sbx_test1"}, opts{routes: at})
			eq(t, "exit", r.Code, 0)
			says := "sbx_test1 (brisk-otter) " + state
			if state == "starting" {
				says += ", auto-stop 1h after it starts"
			}
			eq(t, "says", r.Stdout, says+"\n")
			r = run(t, []string{verb, "sbx_test1", "--json"}, opts{routes: at})
			contains(t, "json", r.Stdout, `"state": "`+state+`"`)
		})
	}
}

func TestAStopNotDoneWithinItsWaitIsNoSuccess(t *testing.T) {
	stopping := func(call) any { return sandbox(map[string]any{"state": "stopping"}) }
	f := newFake(t, routes{"POST /v1/sandboxes/sbx_test1/stop": stopping, "GET /v1/sandboxes/sbx_test1": stopping})
	client := &api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}
	var raw json.RawMessage
	s, err := stopAndWait(t.Context(), client, "sbx_test1", nil, &raw, time.Millisecond)
	if s != nil || err == nil || !strings.Contains(err.Error(), "still stopping after 0s") {
		t.Fatalf("answered %+v, %v", s, err)
	}
}

// One another call was starting already is answered while it starts, however it was asked to wait.
func TestStartAndResumeWaitForAnothersStart(t *testing.T) {
	is := func(state string) func(call) any {
		return func(call) any { return sandbox(map[string]any{"state": state}) }
	}
	for _, verb := range []string{"start", "resume"} {
		t.Run(verb, func(t *testing.T) {
			t.Parallel()
			at := routes{"POST /v1/sandboxes/sbx_test1/" + verb: is("starting"), "GET /v1/sandboxes/sbx_test1": is("running")}
			r := run(t, []string{verb, "sbx_test1"}, opts{routes: at})
			eq(t, "says", r.Stdout, "sbx_test1 (brisk-otter) running\n")
			r = run(t, []string{verb, "sbx_test1", "--no-wait"}, opts{routes: at})
			eq(t, "without waiting", r.Stdout, "sbx_test1 (brisk-otter) starting, auto-stop 1h after it starts\n")
		})
	}
}

func TestMCPStopsAndDeletesOnceDone(t *testing.T) {
	rs := mcpRoutes(&atomic.Int64{})
	rs["POST /v1/sandboxes/sbx_mcp1/stop"] = func(c call) any {
		if c.Body["wait"] == true {
			return mcpSandbox(map[string]any{"state": "stopped"})
		}
		return mcpSandbox(map[string]any{"state": "stopping"})
	}
	rs["DELETE /v1/sandboxes/sbx_mcp1"] = func(call) any { return mcpSandbox(map[string]any{"state": "deleted"}) }
	f := newFake(t, rs)
	fixture := &mcpFixture{server: newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "", nil), fake: f}
	says := func(tool string, args map[string]any, want string) {
		t.Helper()
		args["sandboxId"] = "sbx_mcp1"
		contains(t, tool, resultOf(t, fixture.handle(t, toolCall(1, tool, args), nil)).text, want)
	}
	says("sandbox_stop", map[string]any{}, "Sandbox sbx_mcp1 is stopped.")
	says("sandbox_stop", map[string]any{"wait": true}, "Sandbox sbx_mcp1 is stopped.")
	says("sandbox_stop", map[string]any{"wait": false}, "Sandbox sbx_mcp1 is stopping.")
	says("sandbox_delete", map[string]any{}, "Sandbox sbx_mcp1 is deleted.")
}
