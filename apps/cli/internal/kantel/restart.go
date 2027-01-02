package kantel

import (
	"context"
	"encoding/json"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// How far behind its base image a sandbox is, and kantel restart, which with --latest moves it on.

// outdatedText is what is said of a base image a newer one is out for, or "" of one that is current or not known.
func outdatedText(b *api.SandboxBase) string {
	switch {
	case b == nil || !b.Outdated:
		return ""
	case b.Security != nil && *b.Security:
		return "outdated, with security fixes waiting"
	}
	return "outdated"
}

// imageText is a sandbox's image and, where its base is outdated, that and the command that moves it on, while it can be.
func imageText(s api.Sandbox) string {
	image := Deref(s.Image)
	outdated := outdatedText(s.Base)
	if outdated == "" {
		return image
	}
	if image == "" {
		image = s.Base.Image
	}
	text := image + " (base " + outdated
	if canRestartOnLatest(s) {
		text += ": kantel restart " + s.ID + " --latest --yes moves it on, ending its programs"
	}
	return text + ")"
}

// canRestartOnLatest is whether to offer it, as the console does: not for a paused one, whose memory it would let go, nor
// for one in error that nothing starts now.
func canRestartOnLatest(s api.Sandbox) bool {
	if s.HostReachable != nil && !*s.HostReachable {
		return false
	}
	switch s.State {
	case api.SandboxStateRunning, api.SandboxStateStopped:
		return true
	case api.SandboxStateError:
		step := nextStep(s)
		return step == api.SandboxNextStepResume || step == api.SandboxNextStepRecover
	}
	return false
}

// restartAndWait restarts a sandbox on the latest base image and answers it once it runs or has failed: Kantel answers
// while it is starting.
func restartAndWait(ctx context.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
	sandbox, err := client.RestartSandboxOnLatest(ctx, id, api.Raw(raw))
	if err != nil {
		return nil, err
	}
	return onceStarted(ctx, client, sandbox, raw, stateWait)
}

// stopThenStart restarts a sandbox on the base image it has: stops it, and boots it on its disk. A paused one is refused, as
// a start refuses it, for the memory it would lose; one that isn't running is only started.
func stopThenStart(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
	sandbox, err := client.GetSandbox(c.Ctx, id)
	if err != nil {
		return nil, err
	}
	stopped := false
	switch sandbox.State {
	case api.SandboxStatePaused:
		return nil, &cli.Hinted{Err: cli.Fail("sandbox " + id + " is paused, and a restart would lose the memory it was paused with"),
			Hint: pausedHint(id)}
	case api.SandboxStateRunning:
		if sandbox, err = stopAndWait(c.Ctx, client, id, nil, raw, stateWait); err != nil || sandbox.State == api.SandboxStateError {
			return sandbox, err
		}
		stopped = true
	}
	wait := !c.Bool("no-wait")
	sandbox, err = client.StartSandbox(c.Ctx, id, api.StartSandboxBody{Wait: &wait, DropMemory: api.Ptr(false)}, api.Raw(raw))
	if err != nil && stopped {
		return nil, &cli.Hinted{Err: err, Hint: "It is stopped now. Start it with: kantel start " + id}
	}
	if err != nil || !wait {
		return sandbox, err
	}
	return onceStarted(c.Ctx, client, sandbox, raw, stateWait)
}

func restartCommand() *cli.Command {
	return &cli.Command{
		Name: "restart", Summary: "Stop sandboxes and start them again, on the base image they have or the latest", Args: SandboxArgs,
		Flags: []cli.Flag{
			{Name: "latest", Type: cli.Bool, Description: "On the latest base image, with its security fixes: asks first, or needs --yes"},
			yesFlag("move it to the latest base image: its programs end and its memory is lost"),
			noWaitFlag,
		},
		Details: "It stops a sandbox and boots it again on its disk: its files and exposed ports stay, and its running\n" +
			"programs end. A stopped one is started. A paused one is refused, as it would lose its memory: kantel resume\n" +
			"carries it on.\n\n" +
			"A running sandbox's base image is never changed under it: kantel info says when it is outdated, and\n" +
			"--latest --yes moves it on. It saves the sandbox's disk, stops it and boots it on that disk with the latest\n" +
			"base image. Its files and exposed ports stay; its running programs end, and its memory is lost, a paused\n" +
			"one's too. It is refused, and the sandbox left as it was, where its host doesn't have the latest base image\n" +
			"yet.\n\n" + whichToRun,
		Examples: []cli.Example{
			{What: "Restart a sandbox", Line: "kantel restart web"},
			{What: "Move a sandbox to the latest base image", Line: "kantel restart web --latest --yes"},
		},
		Run: func(c *cli.Context) error {
			if !c.Bool("latest") {
				return eachSandbox(c, "Restarting", stopThenStart)
			}
			if err := confirmSandboxes(c, "Restart %s on the latest base image? Its running programs end and its memory is lost.",
				"Restart these %d on the latest base image? Their running programs end and their memory is lost.",
				cli.Usage("a restart on the latest base image ends a sandbox's running programs and loses "+
					"its memory, a paused one's too; the files on its disk stay. To do it, run: "+commandFor("kantel restart", c.Typed, "--latest", "--yes")+
					" ("+commandFor("kantel restart", c.Typed)+" keeps the base image it has)")); err != nil {
				return err
			}
			return eachSandbox(c, "Restarting", func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
				if c.Bool("no-wait") {
					return client.RestartSandboxOnLatest(c.Ctx, id, api.Raw(raw))
				}
				return restartAndWait(c.Ctx, client, id, raw)
			})
		},
	}
}
