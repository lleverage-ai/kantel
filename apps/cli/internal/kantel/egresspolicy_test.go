package kantel

import (
	"encoding/json"
	"strings"
	"testing"
)

// proxyOf is an account's settings as Kantel answers them.
func proxyOf(fields map[string]any) map[string]any {
	settings := map[string]any{"accountId": "acc_1", "enabled": true, "defaultAction": "deny", "allow": []any{"github.com"}, "deny": []any{},
		"attribution": false, "updatedAt": 1}
	for k, v := range fields {
		settings[k] = v
	}
	return settings
}

func TestEgressPolicyShowsWhatTheConsoleDoes(t *testing.T) {
	for want, settings := range map[string]map[string]any{
		"may reach     allowed domains\nallowed       github.com\n":                                           nil,
		"may reach     anything\ndenied        example.com\n":                                                 {"defaultAction": "allow", "allow": []any{}, "deny": []any{"example.com"}},
		"may reach     nothing\n":                                                                             {"allow": []any{}},
		"may reach     anything: the proxy is off, so the rules here don't apply\nallowed       github.com\n": {"enabled": false},
	} {
		r := run(t, []string{"egress", "policy"}, opts{routes: routes{"GET /v1/proxy": func(call) any { return proxyOf(settings) }}})
		eq(t, "exit", r.Code, 0)
		// What it can't change itself, it gives the address of: the console's page, where this Kantel is.
		says, page, _ := strings.Cut(r.Stdout, "change it at  ")
		eq(t, "says", says, want)
		matches(t, "page", page, `^http://127\.0\.0\.1:\d+/egress\?account=acc_1\n$`)
	}
}

// A write replaces the settings, so all that isn't changed is sent as it was read, with what was read beside it.
func TestEgressPolicyAllowKeepsTheRest(t *testing.T) {
	settings := proxyOf(map[string]any{"attribution": true, "deny": []any{"example.com"},
		"upstream": map[string]any{"url": "https://gateway.example", "headerNames": []any{"X-Key"}}})
	writes := 0
	rs := routes{
		"GET /v1/proxy": func(call) any { return settings },
		"PUT /v1/proxy": func(c call) any {
			if writes++; writes == 1 {
				// Someone else's change, made between the read and this write.
				settings["allow"] = []any{"github.com", "npmjs.org"}
				return kantelError(409, "conflict", "The proxy settings changed since you read them")
			}
			settings["allow"] = c.Body["allow"]
			return settings
		},
	}
	r := run(t, []string{"egress", "policy", "allow", "PyPI.org", "github.com", "--account", "acc_1"}, opts{routes: rs})
	eq(t, "exit", r.Code, 0)
	eq(t, "says", r.Stdout, "Allowed for every sandbox: pypi.org, github.com.\nSandboxes may reach allowed domains.\n")
	eq(t, "stderr", r.Stderr, "")
	jsonEq(t, "body", r.Calls[len(r.Calls)-1].Body, `{"account":"acc_1","enabled":true,"defaultAction":"deny","attribution":true,
		"allow":["github.com","npmjs.org","pypi.org"],"deny":["example.com"],"upstream":{"url":"https://gateway.example"},
		"expected":{"enabled":true,"defaultAction":"deny","attribution":true,"allow":["github.com","npmjs.org"],"deny":["example.com"],
		"upstream":{"url":"https://gateway.example","headerNames":["X-Key"]}}}`)
}

func TestEgressPolicyListsSayWhatTheyCameTo(t *testing.T) {
	edit := func(fields map[string]any, argv ...string) (result, map[string]any) {
		settings := proxyOf(fields)
		r := run(t, append([]string{"egress", "policy"}, argv...), opts{routes: routes{
			"GET /v1/proxy": func(call) any { return settings },
			"PUT /v1/proxy": func(c call) any {
				settings["allow"], settings["deny"] = c.Body["allow"], c.Body["deny"]
				return settings
			},
		}})
		return r, settings
	}
	r, after := edit(nil, "allow", "github.com", "--remove")
	eq(t, "the last one", r.Stdout, "No longer on the list of allowed domains: github.com.\nSandboxes may reach nothing.\n")
	emptied, _ := json.Marshal(after["allow"])
	eq(t, "sent empty", string(emptied), "[]")

	r, _ = edit(nil, "deny", "example.com")
	eq(t, "denied", r.Stdout, "Denied for every sandbox: example.com.\nSandboxes may reach allowed domains.\n")

	r, _ = edit(nil, "allow", "github.com")
	contains(t, "there already", r.Stdout, "Nothing to change: already allowed: github.com.")
	eq(t, "only read", len(r.Calls), 1)

	r, _ = edit(map[string]any{"enabled": false}, "deny", "example.com")
	eq(t, "off", r.Stdout, "Denied for every sandbox: example.com.\n")
	contains(t, "off", r.Stderr, "The proxy is off, so this doesn't apply yet. Turn it on at http://127.0.0.1:")
	contains(t, "off, in this account", r.Stderr, "/egress?account=acc_1.")

	r, _ = edit(map[string]any{"deny": []any{"*.example.com"}}, "allow", "api.example.com")
	contains(t, "denied too", r.Stderr, "deny wins: *.example.com.")
	r, _ = edit(map[string]any{"deny": []any{"api.example.com", "*.eu.example.com", "example.com", "example.org"}}, "allow", "*.example.com")
	contains(t, "some of it denied", r.Stderr, "deny wins: api.example.com, *.eu.example.com. ")
	r, _ = edit(map[string]any{"defaultAction": "allow"}, "allow", "api.example.com")
	contains(t, "anything", r.Stderr, "They may reach anything as it is: the list counts once you run kantel egress policy set allowed.")

	r, _ = edit(nil, "allow", "https://example.com")
	eq(t, "a URL", r.Code, 2)
	eq(t, "nothing asked", len(r.Calls), 0)
	// A sandbox's log is there still.
	r = run(t, []string{"help", "egress"}, opts{})
	contains(t, "egress", r.Stdout, "kantel egress <sandbox>")
}

func TestEgressPolicySetChoosesWhatTheConsoleDoes(t *testing.T) {
	set := func(fields map[string]any, argv ...string) (result, map[string]any) {
		settings := proxyOf(fields)
		r := run(t, append([]string{"egress", "policy", "set"}, argv...), opts{routes: routes{
			"GET /v1/proxy": func(call) any { return settings },
			"PUT /v1/proxy": func(c call) any {
				for _, k := range []string{"enabled", "defaultAction", "allow", "deny"} {
					settings[k] = c.Body[k]
				}
				return settings
			},
		}})
		return r, settings
	}
	is := func(what string, settings map[string]any, enabled bool, action, allow, deny string) {
		t.Helper()
		got, _ := json.Marshal([]any{settings["enabled"], settings["defaultAction"], settings["allow"], settings["deny"]})
		want, _ := json.Marshal([]any{enabled, action, json.RawMessage(allow), json.RawMessage(deny)})
		eq(t, what, string(got), string(want))
	}

	r, after := set(map[string]any{"deny": []any{"example.com"}}, "anything")
	eq(t, "anything", r.Stdout, "Sandboxes may reach anything.\n")
	is("anything keeps the lists", after, true, "allow", `["github.com"]`, `["example.com"]`)

	r, after = set(map[string]any{"defaultAction": "allow"}, "allowed")
	eq(t, "allowed", r.Stdout, "Sandboxes may reach allowed domains.\n")
	is("allowed", after, true, "deny", `["github.com"]`, `[]`)

	r, after = set(map[string]any{"allow": []any{"github.com", "*.github.com"}, "deny": []any{"example.com"}}, "nothing", "--account", "acc_1")
	eq(t, "nothing", r.Stdout, "Sandboxes may reach nothing.\n")
	is("nothing", after, true, "deny", `[]`, `["example.com"]`)
	eq(t, "how to undo it", r.Stderr, "No longer on the list of allowed domains: github.com, *.github.com. To put them back: "+
		"kantel egress policy allow github.com '*.github.com' --account acc_1\n")

	// An account that never saved any has the proxy off, which would refuse nothing.
	never := map[string]any{"enabled": false, "defaultAction": "allow", "allow": []any{}}
	r, after = set(never, "nothing")
	eq(t, "turned on", r.Stdout, "Sandboxes may reach nothing. The proxy was off, and is on now.\n")
	is("turned on", after, true, "deny", `[]`, `[]`)
	r, _ = set(never, "anything")
	eq(t, "off is anything", len(r.Calls), 1)

	// Kantel would read no allowed domains as nothing.
	r, _ = set(map[string]any{"defaultAction": "allow", "allow": []any{}}, "allowed")
	eq(t, "none allowed yet", r.Code, 1)
	contains(t, "none allowed yet", r.Stderr, "Allow one first: kantel egress policy allow <domain>.")
	eq(t, "none allowed yet, only read", len(r.Calls), 1)

	r, _ = set(nil, "allowed")
	eq(t, "as it was", r.Stdout, "Sandboxes may reach allowed domains.\n")
	eq(t, "as it was, only read", len(r.Calls), 1)
}
