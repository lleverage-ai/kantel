package kantel

import (
	"strings"
	"testing"
	"time"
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
