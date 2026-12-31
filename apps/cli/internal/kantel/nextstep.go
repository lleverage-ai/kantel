package kantel

import "github.com/lleverage-ai/kantel/apps/cli/internal/api"

// nextStep is what Kantel says to do first about a sandbox that isn't working, or "" where nothing is wrong with it. A
// Kantel from before it said is answered for by the sandbox's state.
func nextStep(s api.Sandbox) api.SandboxNextStep {
	switch {
	case s.NextStep != nil:
		return *s.NextStep
	case s.State == api.SandboxStateError:
		return api.SandboxNextStepResume
	case s.State == api.SandboxStateLost:
		return api.SandboxNextStepDelete
	case s.State == api.SandboxStateRunning && s.Health != nil && *s.Health == api.SandboxHealthUnresponsive:
		return api.SandboxNextStepRecover
	}
	return ""
}

// agentStep is a sandbox's next step as the MCP server's tools take it, or "" with none to take.
func agentStep(s api.Sandbox) string {
	step := nextStep(s)
	// Only a delete needs nothing of its host.
	if s.HostReachable != nil && !*s.HostReachable && step != api.SandboxNextStepDelete {
		return ""
	}
	return agentSteps[step]
}

// refusalStep is the next step in a refusal of a sandbox that isn't running, by its code from a Kantel that names none.
func refusalStep(details map[string]any) api.SandboxNextStep {
	if step, _ := details["nextStep"].(string); step != "" {
		return api.SandboxNextStep(step)
	}
	switch details["code"] {
	case "sandbox_error":
		return api.SandboxNextStepResume
	case "sandbox_lost":
		return api.SandboxNextStepDelete
	case "sandbox_unresponsive":
		return api.SandboxNextStepRecover
	}
	return ""
}

// agentSteps name the tool for each next step.
var agentSteps = map[api.SandboxNextStep]string{
	api.SandboxNextStepResume: "Try again with sandbox_resume; if that fails too, sandbox_resume with recover starts it " +
		"from its disk, without any memory it kept.",
	api.SandboxNextStepRecover: "Restart its machine with sandbox_resume and recover: its disk is kept.",
	api.SandboxNextStepDelete:  "It can't be started again: delete it with sandbox_delete.",
}
