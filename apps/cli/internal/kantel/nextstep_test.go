package kantel

import (
	"strings"
	"sync/atomic"
	"testing"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

// The step Kantel names is the one offered; from an older Kantel that names none, its state says.
func TestNextStep(t *testing.T) {
	unresponsive := api.Ptr(api.SandboxHealthUnresponsive)
	for name, c := range map[string]struct {
		sandbox api.Sandbox
		want    api.SandboxNextStep
	}{
		"as Kantel says":       {api.Sandbox{State: api.SandboxStateError, NextStep: api.Ptr(api.SandboxNextStepDelete)}, "delete"},
		"older, in error":      {api.Sandbox{State: api.SandboxStateError}, "resume"},
		"older, not answering": {api.Sandbox{State: api.SandboxStateRunning, Health: unresponsive}, "recover"},
		"older, lost":          {api.Sandbox{State: api.SandboxStateLost}, "delete"},
		"running":              {api.Sandbox{State: api.SandboxStateRunning}, ""},
		"stopped":              {api.Sandbox{State: api.SandboxStateStopped}, ""},
	} {
		eq(t, name, nextStep(c.sandbox), c.want)
	}
}

func TestACommandOnASandboxInErrorSaysTheNextStep(t *testing.T) {
	refusal := func(details map[string]any) string {
		details["code"], details["sandboxId"] = "sandbox_error", "sbx_1"
		return Hint(&api.Error{Code: "conflict", Details: details})
	}
	contains(t, "older", refusal(map[string]any{}), "Resume it with: kantel resume sbx_1\n")
	contains(t, "resume", refusal(map[string]any{"nextStep": "resume"}), "kantel recover sbx_1")
	eq(t, "delete", refusal(map[string]any{"nextStep": "delete"}), "It can't be started again. Delete it with: kantel delete sbx_1 --yes")
	eq(t, "wait", refusal(map[string]any{"nextStep": "wait"}), "It can't start until its host has it again. If it has a snapshot, a new one starts from that with: kantel fork sbx_1")
	eq(t, "one from a later Kantel", refusal(map[string]any{"nextStep": "dance", "hint": "Dance with it"}), "Dance with it")
}

func TestForkOffersToResumeOnlyTheCopiesThatCanBe(t *testing.T) {
	copyOf := func(id, step string) any {
		return sandbox(map[string]any{"id": id, "state": "error", "nextStep": step, "usage": map[string]any{"runningSeconds": 0}})
	}
	r := run(t, []string{"fork", "sbx_test1", "--count", "2"}, opts{routes: routes{"POST /v1/sandboxes/sbx_test1/fork": func(call) any {
		return map[string]any{"items": []any{copyOf("sbx_b", "resume"), copyOf("sbx_c", "delete")}}
	}}})
	contains(t, "next", r.Stdout, "\n  sbx_c can't be started again.\n  Try again:  kantel resume sbx_b\n  Delete:     kantel delete sbx_b sbx_c --yes\n")
}

func TestMCPForkSaysWhichCopiesCouldntStart(t *testing.T) {
	rs := mcpRoutes(&atomic.Int64{})
	items := []any{}
	rs["POST /v1/sandboxes/sbx_mcp1/fork"] = func(call) any { return map[string]any{"items": items} }
	f := mcpOver(t, rs)
	fork := func(sandboxes ...any) string {
		items = sandboxes
		return resultOf(t, f.handle(t, toolCall(1, "sandbox_fork", map[string]any{"sandboxId": "sbx_mcp1"}), nil)).text
	}
	made := mcpSandbox(map[string]any{"id": "sbx_a"})
	failed := mcpSandbox(map[string]any{"id": "sbx_b", "state": "error", "reason": "No room", "placementReason": "insufficient_capacity"})
	never := mcpSandbox(map[string]any{"id": "sbx_c", "state": "error", "reason": "Never made", "nextStep": "delete"})
	some := fork(made, failed, never)
	contains(t, "made", some, "Made sbx_a.\n")
	contains(t, "failed", some, "sbx_b couldn't start: error (insufficient_capacity): No room\n"+placementSteps[api.PlacementReasonInsufficientCapacity].agent+"\nTry again with sandbox_resume")
	contains(t, "never made", some, "sbx_c couldn't start: error: Never made\nIt can't be started again: delete it with sandbox_delete.")
	notContains(t, "none made", fork(failed), "Made")
	notContains(t, "all made", fork(made), "couldn't")
}

func TestMCPSaysWhatToDoAboutASandboxThatIsntWorking(t *testing.T) {
	rs := mcpRoutes(&atomic.Int64{})
	var fields map[string]any
	rs["GET /v1/sandboxes/sbx_mcp1"] = func(call) any { return mcpSandbox(fields) }
	f := mcpOver(t, rs)
	for name, c := range map[string]struct {
		fields map[string]any
		want   string
	}{
		"error":         {map[string]any{"state": "error", "reason": "It broke"}, "is error: It broke\nTry again with sandbox_resume;"},
		"not answering": {map[string]any{"health": "unresponsive", "reason": "Out of memory"}, "is running, but its agent isn't answering: Out of memory\nRestart its machine with sandbox_resume and recover"},
		"lost":          {map[string]any{"state": "lost", "reason": "Its host went"}, "is lost: Its host went\nIt can't be started again"},
	} {
		fields = c.fields
		contains(t, name, resultOf(t, f.handle(t, toolCall(1, "sandbox_get", map[string]any{"sandboxId": "sbx_mcp1"}), nil)).text, c.want)
	}
	fields = map[string]any{"state": "error", "reason": "It broke", "hostReachable": false}
	fields["nextStep"] = "delete"
	fields["nextStep"], fields["hostReachable"] = "wait", true
	waits := resultOf(t, f.handle(t, toolCall(1, "sandbox_get", map[string]any{"sandboxId": "sbx_mcp1"}), nil)).text
	contains(t, "its host hasn't it", waits, "It can't start until its host has it again")
	notContains(t, "its host hasn't it", waits, "sandbox_resume")
	fields["nextStep"], fields["hostReachable"] = "delete", false
	contains(t, "its host revoked", resultOf(t, f.handle(t, toolCall(1, "sandbox_get", map[string]any{"sandboxId": "sbx_mcp1"}), nil)).text, "delete it with sandbox_delete")
	delete(fields, "nextStep")
	notContains(t, "its host away", resultOf(t, f.handle(t, toolCall(1, "sandbox_get", map[string]any{"sandboxId": "sbx_mcp1"}), nil)).text, "sandbox_resume")
}

func TestAMCPRefusalNamesTheNextToolWhateverTheGatewaySays(t *testing.T) {
	for name, c := range map[string]struct {
		code, step string
		want       api.SandboxNextStep
	}{
		"as Kantel says":       {"sandbox_error", "delete", "delete"},
		"older, in error":      {"sandbox_error", "", "resume"},
		"older, lost":          {"sandbox_lost", "", "delete"},
		"older, not answering": {"sandbox_unresponsive", "", "recover"},
	} {
		details := map[string]any{"code": c.code, "sandboxId": "sbx_1", "state": "error", "hint": "Do something"}
		if c.step != "" {
			details["nextStep"] = c.step
		}
		contains(t, name, kantelErrorResult(&api.Error{Code: "conflict", Message: "No", Details: details}).Content[0].Text, agentSteps[c.want])
	}
}

// A sandbox that isn't working, however it came to be shown, comes with the step the console offers for it.
func TestSaysWhatToTypeNextForASandboxThatIsntWorking(t *testing.T) {
	resume := "  Try again:      kantel resume sbx_test1\n  If that fails:  kantel recover sbx_test1\n"
	for name, c := range map[string]struct {
		fields map[string]any
		want   string
	}{
		"in error":                        {map[string]any{"state": "error"}, resume},
		"never ran":                       {map[string]any{"state": "error", "usage": map[string]any{"runningSeconds": 0}}, "  Try again:  kantel resume sbx_test1\n  Delete:     kantel delete sbx_test1 --yes\n"},
		"no room":                         {map[string]any{"state": "error", "placementReason": "insufficient_capacity"}, "  " + placementSteps[api.PlacementReasonInsufficientCapacity].person + "\n" + resume},
		"only deleted":                    {map[string]any{"state": "error", "nextStep": "delete"}, "  sbx_test1 can't be started again.\n  Delete:  kantel delete sbx_test1 --yes\n"},
		"its host hasn't it":              {map[string]any{"state": "error", "nextStep": "wait"}, "  sbx_test1 can't start until its host has it again.\n"},
		"nor has, but for its snapshot":   {map[string]any{"state": "error", "nextStep": "wait", "latestSnapshotId": "snp_1"}, "  sbx_test1 can't start until its host has it again.\n  Fork its snapshot:  kantel fork sbx_test1\n"},
		"lost":                            {map[string]any{"state": "lost", "hostReachable": false}, "  sbx_test1 can't be started again.\n  Delete:  kantel delete sbx_test1 --yes\n"},
		"not answering":                   {map[string]any{"health": "unresponsive"}, "  sbx_test1 isn't answering: a recovery restarts it on its disk, ending its programs.\n  Recover:  kantel recover sbx_test1\n"},
		"its host is away":                {map[string]any{"state": "error", "hostReachable": false}, "  Its host isn't connected: try again once it is.\n"},
		"running, as far as Kantel knows": {map[string]any{"hostReachable": false}, "  Its host isn't connected: try again once it is.\n"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			answer := func(call) any { return sandbox(c.fields) }
			for _, verb := range []string{"start", "resume", "recover", "info", "upgrade", "move"} {
				method, path := "POST", "/"+verb
				if verb == "info" {
					method, path = "GET", ""
				}
				r := run(t, []string{verb, "sbx_test1"}, opts{routes: routes{method + " /v1/sandboxes/sbx_test1" + path: answer}})
				if !strings.HasSuffix(r.Stdout, "\n"+c.want) {
					t.Errorf("%s: %q doesn't end with %q", verb, r.Stdout, c.want)
				}
				r = run(t, []string{verb, "sbx_test1", "--json"}, opts{routes: routes{method + " /v1/sandboxes/sbx_test1" + path: answer}})
				notContains(t, verb+" --json", r.Stdout, "kantel ")
			}
		})
	}
	health := run(t, []string{"info", "sbx_test1"}, opts{routes: routes{"GET /v1/sandboxes/sbx_test1": func(call) any {
		return sandbox(map[string]any{"health": "unresponsive"})
	}}})
	contains(t, "health", health.Stdout, "unresponsive\n")
	notContains(t, "one that works", run(t, []string{"info", "sbx_test1"}, opts{routes: routes{"GET /v1/sandboxes/sbx_test1": func(call) any {
		return sandbox(nil)
	}}}).Stdout, "kantel ")
}

func TestForksAreToldWhatToTypeNextForThoseThatArentWorking(t *testing.T) {
	r := run(t, []string{"fork", "sbx_test1", "--count", "3"}, opts{routes: routes{"POST /v1/sandboxes/sbx_test1/fork": func(call) any {
		return map[string]any{"items": []any{
			sandbox(map[string]any{"id": "sbx_a"}), sandbox(map[string]any{"id": "sbx_b", "health": "unresponsive"}), sandbox(map[string]any{"id": "sbx_c"}),
		}}
	}}})
	eq(t, "exit", r.Code, 0)
	contains(t, "says", r.Stdout, "\n  Recover:  kantel recover sbx_b\n")
}

func TestSeveralThatFailedAreToldOnceWhatToTypeNext(t *testing.T) {
	is := func(id, state string) func(call) any {
		return func(call) any { return sandbox(map[string]any{"id": id, "name": id, "state": state}) }
	}
	r := run(t, []string{"resume", "sbx_a", "sbx_b", "sbx_c"}, opts{routes: routes{
		"POST /v1/sandboxes/sbx_a/resume": is("sbx_a", "error"),
		"POST /v1/sandboxes/sbx_b/resume": is("sbx_b", "running"),
		"POST /v1/sandboxes/sbx_c/resume": is("sbx_c", "error"),
	}})
	eq(t, "exit", r.Code, 1)
	eq(t, "says", r.Stdout, "sbx_a (sbx_a) error\nsbx_b (sbx_b) running\nsbx_c (sbx_c) error\n"+
		"  Try again:      kantel resume sbx_a sbx_c\n  If that fails:  kantel recover sbx_a sbx_c\n")
}
