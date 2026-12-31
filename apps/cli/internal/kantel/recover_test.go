package kantel

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

func TestRecoverWaitsUntilItRunsOrFailed(t *testing.T) {
	is := func(state string) func(call) any {
		return func(call) any { return sandbox(map[string]any{"state": state}) }
	}
	recovery, read := "POST /v1/sandboxes/sbx_test1/recover", "GET /v1/sandboxes/sbx_test1"
	for name, c := range map[string]struct {
		args   []string
		routes routes
		body   string
		calls  int
		state  string
		code   int
	}{
		"runs":                       {nil, routes{recovery: is("running")}, `{"wait":true}`, 1, "running", 0},
		"failed":                     {nil, routes{recovery: is("error")}, `{"wait":true}`, 1, "error", 1},
		"doesn't wait":               {[]string{"--no-wait"}, routes{recovery: is("starting")}, `{}`, 1, "starting", 0},
		"an older Kantel, runs":      {nil, routes{recovery: is("starting"), read: is("running")}, `{"wait":true}`, 2, "running", 0},
		"an older Kantel, it failed": {nil, routes{recovery: is("starting"), read: is("error")}, `{"wait":true}`, 2, "error", 1},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			r := run(t, append([]string{"recover", "sbx_test1"}, c.args...), opts{routes: c.routes})
			eq(t, "exit", r.Code, c.code)
			eq(t, "calls", len(r.Calls), c.calls)
			eq(t, "body", string(r.Calls[0].Raw), c.body)
			contains(t, "says", r.Stdout, c.state)
		})
	}
}

func TestARecoveryStillStartingAfterItsWaitIsNoSuccess(t *testing.T) {
	starting := func(call) any { return sandbox(map[string]any{"state": "starting"}) }
	f := newFake(t, routes{"POST /v1/sandboxes/sbx_test1/recover": starting, "GET /v1/sandboxes/sbx_test1": starting})
	client := &api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}
	var raw json.RawMessage
	s, err := recoverAndWait(t.Context(), client, "sbx_test1", &raw, time.Millisecond)
	if s != nil || err == nil || !strings.Contains(err.Error(), "still starting") {
		t.Fatalf("answered %+v, %v", s, err)
	}
}
