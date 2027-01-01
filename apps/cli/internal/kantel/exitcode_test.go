package kantel

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// What exits with a command's own code exits 125 for any failure of kantel's, and no other command does.
func TestAFailureOfKantelsOwnIsntTakenForTheCommands(t *testing.T) {
	sandboxPath := "/v1/sandboxes/sbx_test1"
	refusing := func(status int, code string) routes {
		refuse := func(call) any { return kantelError(status, code, "No") }
		return routes{"GET /v1/sandboxes": refuse, "GET " + sandboxPath: refuse, "POST " + sandboxPath + "/ssh": refuse,
			commands: refuse, "GET " + sandboxPath + "/commands": refuse, commandOne: refuse, commandFollow: refuse,
			"DELETE " + sandboxPath + "/commands/cmd_1": refuse}
	}
	failures := map[string]struct {
		opts opts
		// other is what a command that passes no code on exits with.
		other int
	}{
		"a stopped sandbox": {opts{routes: refusing(409, "conflict")}, 1},
		"an unknown one":    {opts{routes: refusing(404, "not_found")}, 1},
		"a bad key":         {opts{routes: refusing(401, "unauthenticated")}, 4},
		"no connection":     {opts{env: cli.Env{"KANTEL_URL": "http://127.0.0.1:1", "KANTEL_API_KEY": "ksk_test"}}, 1},
	}
	passes := []string{"exec sbx_test1 -- true", "exec sbx_test1 true", "exec sbx_test1 -d -- true", "exec sbx_test1 --attach cmd_1",
		"attach sbx_test1 cmd_1", "logs sbx_test1", "logs sbx_test1 cmd_1 --no-follow", "ssh sbx_test1 -- true"}
	others := []string{"ps sbx_test1", "kill sbx_test1 cmd_1", "exec sbx_test1 --status cmd_1", "exec sbx_test1 --kill cmd_1", "ssh sbx_test1"}
	for name, failure := range failures {
		for _, line := range passes {
			r := run(t, strings.Fields(line), failure.opts)
			eq(t, name+": "+line, r.Code, 125)
			contains(t, name+": "+line, r.Stderr, "kantel:")
		}
		for _, line := range others {
			eq(t, name+": "+line, run(t, strings.Fields(line), failure.opts).Code, failure.other)
		}
	}

	// A mistake in the command line too, wherever it is; and a name no sandbox has.
	for line, want := range map[string]int{
		"exec sbx_test1 --tiemout 5 -- true": 125, "exec": 125, "attach sbx_test1": 125, "logs sbx_test1 --tail x": 125,
		"ssh sbx_test1 --tll 5 -- true": 125, "ssh sbx_test1 --tll 5": 2, "ps": 2,
		"exec sbx_test1 --status cmd_1 --tiemout 5": 2, "exec sbx_test1 --tiemout 5 --kill cmd_1": 2, "exec sbx_test1 --status": 2,
		"exec sbx_test1 --tiemout 5 -- ls --status x": 125, "exec sbx_test1 --tail --status cmd_1": 2,
	} {
		eq(t, line, run(t, strings.Fields(line), opts{}).Code, want)
	}
	nobody := routes{"GET /v1/sandboxes": func(call) any { return map[string]any{"items": []any{}, "nextCursor": nil} }}
	eq(t, "unknown name", run(t, []string{"exec", "nobody", "--", "true"}, opts{routes: nobody}).Code, 125)

	// The JSON error says the code it exits with.
	r := run(t, []string{"exec", "sbx_test1", "--json", "--", "true"}, opts{routes: refusing(409, "conflict")})
	var body struct{ Error cli.Failure }
	if err := json.Unmarshal([]byte(r.Stderr), &body); err != nil {
		t.Fatal(err)
	}
	eq(t, "json", body.Error.Exit, 125)
	eq(t, "json code", body.Error.Code, "conflict")
}

// A command's own code is passed on whatever it is: 1, 2 and 4, which are kantel's elsewhere, and 125 too.
func TestPassesOnEveryCodeOfTheCommands(t *testing.T) {
	for _, code := range []int{0, 1, 2, 4, 125, 255} {
		ended := routes{commands: func(call) any { return command(map[string]any{"exitCode": code}) },
			commandOne: func(call) any { return command(map[string]any{"exitCode": code}) }}
		for _, line := range []string{"exec sbx_test1 -- true", "attach sbx_test1 cmd_1", "logs sbx_test1 cmd_1"} {
			r := run(t, strings.Fields(line), opts{routes: ended})
			eq(t, line, r.Code, code)
			eq(t, line+" says", r.Stderr, "")
		}
	}
}

// ssh's own code is passed on, its 255 for no connection included; no ssh, or one that was killed, is kantel's failure.
func TestSSHsCodeIsPassedOnAndItsWantIsKantels(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	line := []string{"ssh", "sbx_4kq9x2mt", "--", "true"}
	r := run(t, line, opts{routes: sshRoutes})
	eq(t, "no ssh", r.Code, 125)
	contains(t, "no ssh says", r.Stderr, "kantel: couldn't run ssh: ")
	eq(t, "no ssh for a shell", run(t, line[:2], opts{routes: sshRoutes}).Code, 127)
	for script, want := range map[string]int{"exit 255": 255, "exit 1": 1, "kill -9 $$": 125} {
		if err := os.WriteFile(filepath.Join(dir, "ssh"), []byte("#!/bin/sh\n"+script+"\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		eq(t, script, run(t, line, opts{routes: sshRoutes}).Code, want)
	}
}
