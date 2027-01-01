package kantel

import (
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
}

func TestForkOffersToResumeOnlyTheCopiesThatCanBe(t *testing.T) {
	copyOf := func(id, step string) any {
		return sandbox(map[string]any{"id": id, "state": "error", "nextStep": step})
	}
	r := run(t, []string{"fork", "sbx_test1", "--count", "2"}, opts{routes: routes{"POST /v1/sandboxes/sbx_test1/fork": func(call) any {
		return map[string]any{"items": []any{copyOf("sbx_b", "resume"), copyOf("sbx_c", "delete")}}
	}}})
	contains(t, "next", r.Stdout, "\n  Try again:  kantel resume sbx_b\n  Delete:     kantel delete sbx_b sbx_c --yes\n")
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
