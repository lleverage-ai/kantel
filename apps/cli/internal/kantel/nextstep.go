package kantel

import (
	"slices"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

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

// waitsForHost is whether a sandbox's next step can't be taken yet, its host not connected. Only a delete needs nothing
// of its host.
func waitsForHost(s api.Sandbox) bool {
	return s.HostReachable != nil && !*s.HostReachable && nextStep(s) != api.SandboxNextStepDelete
}

// whatNext is what to do about those of sandboxes that aren't working, and what to type, or "" where there is nothing
// to do, or only a step this CLI doesn't know. One that has run before may hold memory a resume can't bring back, so a recovery comes after it; one that
// never has holds nothing yet, so it may as well go.
func whatNext(c *cli.Context, sandboxes ...api.Sandbox) string {
	var steps, resumed, restarted, recovered, forked, deleted []string
	say := func(step string) {
		if !slices.Contains(steps, step) {
			steps = append(steps, step)
		}
	}
	for _, s := range sandboxes {
		step := nextStep(s)
		if step == "" && !hostUnreachable(s) {
			continue
		}
		placement := ""
		if s.PlacementReason != nil {
			placement = placementSteps[*s.PlacementReason].person
		}
		switch {
		case placement != "":
			say(placement)
		case waitsForHost(s):
			say("Its host isn't connected: try again once it is.")
		}
		if waitsForHost(s) {
			continue
		}
		switch step {
		case api.SandboxNextStepRecover:
			say(s.ID + " isn't answering: a recovery restarts it on its disk, ending its programs.")
			recovered = append(recovered, s.ID)
		case api.SandboxNextStepDelete:
			say(s.ID + " can't be started again.")
			deleted = append(deleted, s.ID)
		case api.SandboxNextStepWait:
			say(s.ID + " can't start until its host has it again.")
			if s.LatestSnapshotID != nil {
				forked = append(forked, s.ID)
			}
		case api.SandboxNextStepResume:
			resumed = append(resumed, s.ID)
			if s.Usage.RunningSeconds > 0 {
				restarted = append(restarted, s.ID)
			} else {
				deleted = append(deleted, s.ID)
			}
		}
	}
	var commands [][2]string
	offer := func(label, command string, ids []string, flags ...string) {
		if len(ids) > 0 {
			commands = append(commands, [2]string{label + ":", commandFor(command, ids, flags...)})
		}
	}
	offer("Try again", "kantel resume", resumed)
	offer("If that fails", "kantel recover", restarted)
	offer("Recover", "kantel recover", recovered)
	// A fork is of one sandbox: there is no command for several.
	for _, id := range forked {
		offer("Fork its snapshot", "kantel fork", []string{id})
	}
	offer("Delete", "kantel delete", deleted, "--yes")
	lines := steps
	width := 0
	for _, command := range commands {
		width = max(width, len(command[0]))
	}
	for _, command := range commands {
		lines = append(lines, c.Style.Paint(cli.Dim, command[0])+strings.Repeat(" ", width-len(command[0])+2)+command[1])
	}
	if len(lines) == 0 {
		return ""
	}
	return "  " + strings.Join(lines, "\n  ")
}

// thenNext is what became of a sandbox, with what to do next under it where it isn't working.
func thenNext(c *cli.Context, text string, s api.Sandbox) string {
	if next := whatNext(c, s); next != "" {
		return text + "\n" + next
	}
	return text
}

// agentStep is a sandbox's next step as the MCP server's tools take it, or "" with none to take.
func agentStep(s api.Sandbox) string {
	if waitsForHost(s) {
		return ""
	}
	return agentSteps[nextStep(s)]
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
	api.SandboxNextStepWait: "It can't start until its host has it again, which is for whoever runs the host to put right. " +
		"If it has a snapshot, sandbox_fork starts a new one from that.",
}
