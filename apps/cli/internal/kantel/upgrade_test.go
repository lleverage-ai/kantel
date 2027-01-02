package kantel

import (
	"encoding/json"
	"maps"
	"strings"
	"testing"
)

// Upgrading an isolate to a microVM: kantel upgrade, kantel new
// --auto-upgrade and --auto-upgrade-from, and what kantel exec says of a command that needed a microVM.

func TestUpgradeSendsWhatWasAsked(t *testing.T) {
	microvm := func(call) any {
		return sandbox(map[string]any{"type": "microvm", "size": "large", "upgradedFrom": map[string]any{"type": "isolate", "at": 1}})
	}
	r := run(t, []string{"upgrade", "sbx_test1", "--size", "large", "--image", "ubuntu-26.04"},
		opts{routes: routes{"POST /v1/sandboxes/sbx_test1/upgrade": microvm}})
	eq(t, "exit", r.Code, 0)
	got, _ := json.Marshal(r.Calls[0].Body)
	eq(t, "body", string(got), `{"image":"ubuntu-26.04","size":"large","wait":true}`)
	if r.Calls[0].Key == "" {
		t.Error("no Idempotency-Key on upgrade")
	}
	contains(t, "out", r.Stdout, "Upgraded sbx_test1 (brisk-otter) to a microVM")
	contains(t, "out", r.Stdout, "/home/user/workspace (/workspace links there)")

	r = run(t, []string{"upgrade", "sbx_test1", "--vcpus", "8", "--memory", "16", "--disk", "60", "--no-wait"},
		opts{routes: routes{"POST /v1/sandboxes/sbx_test1/upgrade": microvm}})
	got, _ = json.Marshal(r.Calls[0].Body)
	eq(t, "shaped body", string(got), `{"resources":{"diskGb":60,"memoryMb":16384,"vcpus":8},"wait":false}`)

	r = run(t, []string{"upgrade", "sbx_test1", "--from", "monorepo-ci"},
		opts{routes: routes{"POST /v1/sandboxes/sbx_test1/upgrade": microvm}})
	eq(t, "exit", r.Code, 0)
	got, _ = json.Marshal(r.Calls[0].Body)
	eq(t, "from body", string(got), `{"from":"monorepo-ci","wait":true}`)

	for _, argv := range [][]string{
		{"upgrade", "sbx_test1", "--from", "monorepo-ci", "--disk", "60"},
		{"upgrade", "sbx_test1", "--from", "monorepo-ci", "--vcpus", "2"},
		{"upgrade", "sbx_test1", "--size", "large", "--vcpus", "2", "--memory", "4"},
		{"upgrade", "sbx_test1", "--wait", "--no-wait"},
	} {
		r := run(t, argv, opts{})
		eq(t, "refused", r.Code, 2)
		eq(t, "calls", len(r.Calls), 0)
	}
}

// One of --vcpus and --memory has the other of the default machine, or the nearest to it that goes with the one given.
func TestHalfAMachineIsMadeWhole(t *testing.T) {
	shapes := map[string]any{"isolate": map[string]any{}, "microvm": map[string]any{"custom": true, "presets": []any{},
		"vcpus":           map[string]any{"min": 1, "max": 16, "step": 1, "default": 4},
		"memoryMb":        map[string]any{"min": 512, "max": 65536, "step": 512, "default": 2048},
		"memoryMbPerVcpu": map[string]any{"min": 512, "max": 8192}}}
	made := func(call) any {
		return sandbox(map[string]any{"type": "microvm", "resources": map[string]any{"vcpus": 4, "memoryMb": 8192, "diskGb": 50}})
	}
	rs := func(answer any) routes {
		return routes{"GET /v1/sandbox-shapes": func(call) any { return answer }, "POST /v1/sandboxes": made, "POST /v1/sandboxes/sbx_test1/upgrade": made,
			"GET /v1/sandboxes/sbx_test1": func(call) any {
				return sandbox(map[string]any{"accountId": "acc_team", "poolId": "pool_ci"})
			}}
	}
	for line, want := range map[string]string{
		"new --memory 8":              `{"memoryMb":8192,"vcpus":4}`,
		"new --memory 64":             `{"memoryMb":65536,"vcpus":8}`,
		"new --memory 1":              `{"memoryMb":1024,"vcpus":2}`,
		"new --memory 0.25":           `{"memoryMb":256,"vcpus":1}`, // Less than any has: Kantel's to refuse.
		"new --vcpus 2 --disk 60":     `{"diskGb":60,"memoryMb":2048,"vcpus":2}`,
		"new --vcpus 16":              `{"memoryMb":8192,"vcpus":16}`,
		"upgrade sbx_test1 --vcpus 8": `{"memoryMb":4096,"vcpus":8}`,
	} {
		r := run(t, strings.Fields(line), opts{routes: rs(shapes)})
		eq(t, line+": "+r.Stderr, r.Code, 0)
		got, _ := json.Marshal(r.Calls[len(r.Calls)-1].Body["resources"])
		eq(t, line, string(got), want)
		contains(t, line+" says", r.Stdout, "4 vCPU, 8 GB memory, 50 GB disk")
	}
	// The default is that of the hosts it may go on, and nothing is asked where both are given.
	r := run(t, strings.Fields("new --memory 8 --on box --pool ci --host-label site=home --account acc_1"), opts{routes: rs(shapes)})
	query, _ := json.Marshal(r.Calls[0].Query)
	eq(t, "asked of", string(query), `{"account":["acc_1"],"host":["box"],"hostLabel.site":["home"],"pool":["ci"]}`)
	eq(t, "both given", len(run(t, strings.Fields("new --vcpus 4 --memory 8"), opts{routes: rs(shapes)}).Calls), 1)

	// An upgrade's are its own account's and pool's, whatever account this command acts in.
	r = run(t, strings.Fields("upgrade sbx_test1 --memory 8 --account acc_1"), opts{routes: rs(shapes)})
	query, _ = json.Marshal(r.Calls[1].Query)
	eq(t, "an upgrade's", string(query), `{"account":["acc_team"],"pool":["pool_ci"]}`)

	// Hosts that make only what they name have the other from there.
	named := maps.Clone(shapes["microvm"].(map[string]any))
	named["custom"] = false
	preset := func(name string, vcpus, memoryMb int) any {
		return map[string]any{"name": name, "vcpus": vcpus, "memoryMb": memoryMb, "diskGb": 20}
	}
	named["presets"] = []any{preset("small", 1, 1024), preset("default", 4, 2048), preset("large", 4, 8192), preset("xlarge", 16, 8192)}
	only := map[string]any{"isolate": map[string]any{}, "microvm": named}
	for line, want := range map[string]string{
		"new --memory 1": `{"memoryMb":1024,"vcpus":1}`,
		"new --memory 8": `{"memoryMb":8192,"vcpus":4}`,
		"new --vcpus 4":  `{"memoryMb":2048,"vcpus":4}`,
	} {
		r := run(t, strings.Fields(line), opts{routes: rs(only)})
		got, _ := json.Marshal(r.Calls[len(r.Calls)-1].Body["resources"])
		eq(t, line+" of the named", string(got), want)
	}
	r = run(t, strings.Fields("new --vcpus 3"), opts{routes: rs(only)})
	contains(t, "none named", r.Stderr, "these hosts make only their named sizes, and none has that: kantel sizes lists them")
	eq(t, "none named: nothing made", len(r.Calls), 1)

	for why, answer := range map[string]any{
		"no host this sandbox may use offers microVMs now": map[string]any{"isolate": map[string]any{}},
		"(forbidden: No): give both":                       kantelError(403, "forbidden", "No"),
	} {
		r := run(t, strings.Fields("new --memory 8"), opts{routes: rs(answer)})
		eq(t, why, r.Code, 1)
		contains(t, why, r.Stderr, why)
		eq(t, why+": nothing made", len(r.Calls), 1)
	}
}

func TestNewAutoUpgrade(t *testing.T) {
	made := routes{"POST /v1/sandboxes": func(call) any { return sandbox(map[string]any{"autoUpgrade": true}) }}
	r := run(t, []string{"new", "--auto-upgrade"}, opts{routes: made})
	eq(t, "exit", r.Code, 0)
	got, _ := json.Marshal(r.Calls[0].Body)
	eq(t, "body", string(got), `{"autoUpgrade":true,"wait":true}`)
	r = run(t, []string{"new", "--type", "microvm", "--auto-upgrade"}, opts{routes: made})
	eq(t, "microvm", r.Code, 2)
	eq(t, "calls", len(r.Calls), 0)

	// Naming what it upgrades into turns it on.
	r = run(t, []string{"new", "--auto-upgrade-from", "monorepo-ci"}, opts{routes: made})
	eq(t, "exit", r.Code, 0)
	got, _ = json.Marshal(r.Calls[0].Body)
	eq(t, "into body", string(got), `{"autoUpgrade":true,"autoUpgradeFrom":"monorepo-ci","wait":true}`)
	r = run(t, []string{"new", "--type", "microvm", "--auto-upgrade-from", "monorepo-ci"}, opts{routes: made})
	eq(t, "microvm into", r.Code, 2)
	eq(t, "calls", len(r.Calls), 0)
}

func TestExecSaysACommandNeedsAMicrovm(t *testing.T) {
	needs := command(map[string]any{
		"exitCode": 127, "stderr": "tar: not available in an isolate, which runs only its shell's own commands. Use a microVM.\n",
		"needsMicrovm": map[string]any{"command": "tar", "reason": "An isolate runs only its shell's own commands, and tar isn't one."},
	})
	r := run(t, []string{"exec", "sbx_test1", "--", "tar", "-xf", "a.tar"}, opts{routes: routes{
		commands:   func(call) any { return running(nil) },
		commandOne: func(call) any { return needs },
	}})
	eq(t, "exit", r.Code, 127)
	contains(t, "stderr", r.Stderr, "kantel: tar needs a microVM. kantel upgrade sbx_test1 turns this isolate into one")
}

func TestExecFollowsTheRunAgainAfterAnAutomaticUpgrade(t *testing.T) {
	r := run(t, []string{"exec", "sbx_test1", "--", "git", "status"}, opts{routes: routes{
		commands: func(call) any { return running(nil) },
		commandOne: views(running(nil), command(map[string]any{
			"exitCode": 127, "stderr": "bash: git: command not found\n", "rerunAs": "cmd_2",
			"needsMicrovm": map[string]any{"command": "git", "reason": "An isolate has no git; a microVM does."},
		})),
		"GET /v1/sandboxes/sbx_test1/commands/cmd_2": func(call) any {
			return command(map[string]any{"id": "cmd_2", "stdout": "On branch main\n", "rerunOf": "cmd_1"})
		},
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stdout", r.Stdout, "On branch main\n")
	contains(t, "stderr", r.Stderr, "it needed a microVM (git); sbx_test1 is one now, and it runs again there as cmd_2")
}
