package kantel

import (
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Where a deployment has set no prices, a cost is worked out from placeholder rates: no text shows it, and --json is as
// Kantel answered.
func TestACostIsShownOnlyWhereTheDeploymentHasPrices(t *testing.T) {
	cost := map[string]any{"currency": "EUR", "total": 1.5, "ratePerHour": 0.25}
	unpriced := func(call) any { return map[string]any{"isolate": map[string]any{}} }
	priced := func(call) any {
		return map[string]any{"isolate": map[string]any{}, "rates": map[string]any{"currency": "EUR"}}
	}
	for name, argv := range map[string][]string{
		"info":      {"info", "sbx_test1"},
		"usage":     {"usage", "sbx_test1"},
		"org usage": {"org", "usage"},
	} {
		t.Run(name, func(t *testing.T) {
			ran := func(shapes func(call) any, more ...string) result {
				r := run(t, append(append([]string{}, argv...), more...), opts{routes: routes{
					"GET /v1/sandbox-shapes": shapes,
					"GET /v1/whoami": func(call) any {
						return map[string]any{"accountId": "acc_1", "accounts": []any{map[string]any{"id": "acc_1"}}}
					},
					"GET /v1/sandboxes/sbx_test1": func(call) any {
						return sandbox(map[string]any{"cost": cost})
					},
					"GET /v1/sandboxes/sbx_test1/usage": func(call) any {
						return map[string]any{"points": []any{}, "totals": map[string]any{"runningSeconds": 60, "cpuSeconds": 1, "cost": cost}}
					},
					"GET /v1/accounts/acc_1/usage": func(call) any {
						return map[string]any{"accountId": "acc_1", "since": 0, "running": 1, "runningSeconds": 60, "cost": cost, "limits": map[string]any{}}
					},
				}})
				eq(t, "exit", r.Code, 0)
				return r
			}
			for why, shapes := range map[string]func(call) any{
				"no prices": unpriced,
				"not known": func(call) any { return kantelError(403, "forbidden", "This key can't read sandboxes") },
			} {
				if out := ran(shapes).Stdout; strings.Contains(out, "cost") || strings.Contains(out, "EUR") {
					t.Errorf("%s: shows a cost:\n%s", why, out)
				}
			}
			contains(t, "priced", ran(priced).Stdout, "1.50 EUR")
			contains(t, "json", ran(unpriced, "--json").Stdout, `"ratePerHour": 0.25`)
		})
	}
}

func TestAsksForPricesBesideWhatItShows(t *testing.T) {
	for _, argv := range [][]string{{"info", "sbx_test1"}, {"usage", "sbx_test1"}} {
		asked := make(chan struct{})
		beside := func(answer any) func(call) any {
			return func(call) any {
				select {
				case <-asked:
				case <-time.After(5 * time.Second):
					t.Error("asked for one after the other")
				}
				return answer
			}
		}
		r := run(t, argv, opts{routes: routes{
			"GET /v1/sandbox-shapes":            func(call) any { close(asked); return map[string]any{"sizes": []any{}} },
			"GET /v1/sandboxes/sbx_test1":       beside(sandbox(nil)),
			"GET /v1/sandboxes/sbx_test1/usage": beside(map[string]any{"totals": map[string]any{"cost": map[string]any{"currency": "EUR"}}}),
		}})
		eq(t, argv[0], r.Code, 0)
	}
}

// Neither waits long for what it can do without, or asks for it twice, and it is dropped as the rest fails.
func TestNeverWaitsOnWhatItCanDoWithout(t *testing.T) {
	gone := make(chan struct{}, 8)
	never := func(call) any {
		return http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
			gone <- struct{}{}
		})
	}
	busy := func(call) any { return reply{Status: 503, Text: "<html>busy</html>"} }
	made := sandbox(map[string]any{"environmentIds": []any{"env_1"}})
	cost := map[string]any{"currency": "EUR", "total": 1.5}
	for why, without := range map[string]func(call) any{"slow": never, "failing": busy} {
		for _, argv := range [][]string{{"info", "sbx_test1"}, {"usage", "sbx_test1"}} {
			from := time.Now()
			r := run(t, argv, opts{routes: routes{
				"GET /v1/sandbox-shapes":                   without,
				"GET /v1/sandboxes/sbx_test1/environments": without,
				"GET /v1/sandboxes/sbx_test1":              func(call) any { return made },
				"GET /v1/sandboxes/sbx_test1/usage":        func(call) any { return map[string]any{"totals": map[string]any{"cost": cost}} },
			}})
			eq(t, why+" "+argv[0], r.Code, 0)
			if argv[0] == "info" {
				contains(t, "its environment by ID", r.Stdout, "env_1")
			}
			if took := time.Since(from); took > 2*extraWait {
				t.Errorf("%s %s took %v", why, argv[0], took)
			}
			eq(t, "waits to ask again", len(r.Slept), 0)
			want := map[string]int{"info": 3, "usage": 2}[argv[0]]
			eq(t, why+" "+argv[0]+" calls", len(r.Calls), want)
		}
	}
	for len(gone) > 0 {
		<-gone
	}
	r := run(t, []string{"info", "sbx_gone"}, opts{routes: routes{
		"GET /v1/sandbox-shapes":                  never,
		"GET /v1/sandboxes/sbx_gone/environments": never,
		"GET /v1/sandboxes/sbx_gone": func(call) any {
			time.Sleep(50 * time.Millisecond)
			return kantelError(404, "not_found", "No such sandbox")
		},
	}})
	eq(t, "gone", r.Code, 1)
	for range 2 {
		select {
		case <-gone:
		case <-time.After(5 * time.Second):
			t.Fatal("still asking after the command failed")
		}
	}
}

// kantel info asks for no more than it shows: no environments of a sandbox it knows has none, and whether there are prices
// once an hour for each Kantel.
func TestInfoAsksOnlyForWhatItShows(t *testing.T) {
	environments, refuse := []any{}, false
	f := newFake(t, routes{
		"GET /v1/sandboxes": func(call) any {
			return map[string]any{"items": []any{sandbox(map[string]any{"name": "web", "environmentIds": environments})}}
		},
		"GET /v1/sandboxes/sbx_test1": func(call) any { return sandbox(map[string]any{"environmentIds": environments}) },
		"GET /v1/sandboxes/sbx_test1/environments": func(call) any {
			return map[string]any{"sandboxId": "sbx_test1", "environments": []any{map[string]any{"id": "env_1", "name": "backend"}}}
		},
		"GET /v1/sandbox-shapes": func(call) any {
			if refuse {
				return kantelError(503, "unavailable", "No")
			}
			return map[string]any{"isolate": map[string]any{}, "rates": map[string]any{"currency": "USD"}}
		},
	})
	home := t.TempDir()
	asks := func(ref string) (string, string) {
		t.Helper()
		before := len(f.Calls())
		r := run(t, []string{"info", ref}, opts{configDir: home, env: cli.Env{"KANTEL_URL": f.server.URL, "KANTEL_API_KEY": "ksk_test"}})
		eq(t, "exit", r.Code, 0)
		lines := f.Lines()[before:]
		sort.Strings(lines)
		return strings.ReplaceAll(strings.Join(lines, " "), "GET /v1/", ""), r.Stdout
	}
	refuse = true
	got, out := asks("web")
	eq(t, "first", got, "sandbox-shapes sandboxes sandboxes/sbx_test1")
	eq(t, "no prices known", strings.Contains(out, "cost"), false)
	refuse = false
	got, _ = asks("web")
	eq(t, "after no answer", got, "sandbox-shapes sandboxes sandboxes/sbx_test1")
	got, out = asks("web")
	eq(t, "prices known", got, "sandboxes sandboxes/sbx_test1")
	contains(t, "prices known", out, "0.020 USD")
	environments = []any{"env_1"}
	for ref, want := range map[string]string{
		"web": "sandboxes sandboxes/sbx_test1 sandboxes/sbx_test1/environments",
		// By its ID nothing says beforehand whether it has any: asked beside, as waiting to see would take longer.
		"sbx_test1": "sandboxes/sbx_test1 sandboxes/sbx_test1/environments",
	} {
		got, out = asks(ref)
		eq(t, ref+" with one", got, want)
		contains(t, ref+" with one", out, "backend (env_1)")
	}

	path := filepath.Join(home, ".cache", "kantel", "prices.json")
	for why, kept := range map[string]string{
		"an hour old":  `{"` + f.server.URL + `/v1":{"priced":false,"askedAt":"` + time.Now().Add(-pricesKept).Format(time.RFC3339Nano) + `"}}`,
		"from later":   `{"` + f.server.URL + `/v1":{"priced":false,"askedAt":"` + time.Now().Add(time.Hour).Format(time.RFC3339Nano) + `"}}`,
		"another's":    `{"https://kantel.test/v1":{"priced":false,"askedAt":"` + time.Now().Format(time.RFC3339Nano) + `"}}`,
		"half damaged": `{"` + f.server.URL + `/v1":{"priced":"true","askedAt":"` + time.Now().Format(time.RFC3339Nano) + `"}}`,
		"null":         `null`,
		"cut short":    `{"`,
	} {
		if err := os.WriteFile(path, []byte(kept), 0o600); err != nil {
			t.Fatal(err)
		}
		got, out = asks("sbx_test1")
		contains(t, why, got, "sandbox-shapes")
		contains(t, why, out, "0.020 USD")
		got, _ = asks("sbx_test1")
		eq(t, why+", then", strings.Contains(got, "sandbox-shapes"), false)
	}
}
