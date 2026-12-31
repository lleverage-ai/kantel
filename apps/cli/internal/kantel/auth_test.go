package kantel

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// savedToken is a config directory with a personal token saved for the fake Kantel at url.
func savedToken(t *testing.T, url string) string {
	t.Helper()
	dir := t.TempDir()
	if _, err := cli.WriteStored(dir, cli.Stored{URL: url + "/v1", APIKey: "kpt_old"}); err != nil {
		t.Fatal(err)
	}
	return dir
}

// callerWith is GET /v1/whoami's answer to a personal token.
func callerWith(id, name string) map[string]any {
	return map[string]any{"accountId": "acc_1", "accounts": []any{}, "mode": "cloud", "superAdmin": false,
		"personalToken": map[string]any{"id": id, "name": name, "prefix": "kpt_x", "createdAt": 1, "expiresAt": 1_900_000_000_000}}
}

func TestLogoutSaysWhenTheTokenStillWorks(t *testing.T) {
	me := func(call) any { return callerWith("pat_1", "laptop") }
	down := func(call) any { return kantelError(503, "unavailable", "Down for a moment") }
	unknown := func(call) any { return kantelError(401, "unauthenticated", "Not signed in") }
	const until = "It still works until 2030-03-17 17:46 UTC"
	for _, c := range []struct {
		name    string
		routes  routes
		code    int
		says    []string
		revoked bool
	}{
		{"revoked", routes{"GET /v1/whoami": me, "DELETE /v1/personal-tokens/pat_1": func(call) any { return callerWith("pat_1", "laptop")["personalToken"] }}, 0, nil, true},
		{"no longer known", routes{"GET /v1/whoami": unknown}, 0, nil, true},
		// Revoked by a call whose answer was lost: asked again, Kantel no longer knows it.
		{"gone meanwhile", routes{"GET /v1/whoami": me, "DELETE /v1/personal-tokens/pat_1": unknown}, 0, nil, true},
		{"revoke fails", routes{"GET /v1/whoami": me, "DELETE /v1/personal-tokens/pat_1": down}, 1,
			[]string{"laptop (pat_1)", "Down for a moment", until, "kantel token revoke pat_1"}, false},
		{"can't be asked", routes{"GET /v1/whoami": down}, 1, []string{"Down for a moment", "still works until it expires", "kantel token list"}, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			for _, asJSON := range []bool{false, true} {
				f := newFake(t, c.routes)
				dir := savedToken(t, f.server.URL)
				argv := []string{"logout"}
				if asJSON {
					argv = append(argv, "--json")
				}
				r := run(t, argv, opts{configDir: dir, env: cli.Env{}})
				eq(t, "exit", r.Code, c.code)
				eq(t, "removed", readConfig(t, dir).APIKey, "")
				for _, want := range c.says {
					contains(t, "says", r.Stderr, want)
				}
				if c.code == 0 {
					eq(t, "quiet", r.Stderr, "")
				}
				if asJSON {
					var out struct {
						SignedOut, Revoked bool
						Unrevoked          *struct{ ID, Name, Why string }
					}
					if err := json.Unmarshal([]byte(r.Stdout), &out); err != nil {
						t.Fatal(err)
					}
					eq(t, "signedOut", out.SignedOut, true)
					eq(t, "revoked", out.Revoked, c.revoked)
					eq(t, "unrevoked", out.Unrevoked != nil, !c.revoked)
				}
			}
		})
	}
}

func TestLogoutOfAnAPIKeyLeavesItAlone(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(`{"url":"https://kantel.test/v1","apiKey":"ksk_x"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	r := run(t, []string{"logout"}, opts{configDir: dir, env: cli.Env{}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stderr", r.Stderr, "")
	contains(t, "says", r.Stdout, "Removed the saved key")
}

func TestLoginSaysWhenTheTokenItReplacesStillWorks(t *testing.T) {
	f := newFake(t, routes{
		"GET /v1/whoami": func(c call) any {
			if strings.HasSuffix(c.Auth, "kpt_old") {
				return callerWith("pat_1", "laptop")
			}
			return callerWith("pat_2", "new laptop")
		},
		"DELETE /v1/personal-tokens/pat_1": func(call) any { return kantelError(503, "unavailable", "Down for a moment") },
	})
	dir := savedToken(t, f.server.URL)
	r := run(t, []string{"login", "--key-stdin"}, opts{configDir: dir, env: cli.Env{}, stdin: "kpt_new"})
	eq(t, "exit", r.Code, 0)
	eq(t, "saved", readConfig(t, dir).APIKey, "kpt_new")
	contains(t, "signed in", r.Stdout, "Signed in to")
	contains(t, "says", r.Stderr, "couldn't revoke the personal token laptop (pat_1)")
	contains(t, "how", r.Stderr, "kantel token revoke pat_1")
	// The new sign-in may be to another Kantel: which one the old token still works at.
	contains(t, "where", r.Stderr, "the console of the Kantel it is for, "+f.server.URL+", or")
}
