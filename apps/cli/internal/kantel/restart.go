package kantel

import (
	"context"
	"encoding/json"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// How far behind its base image a sandbox is, and kantel restart --latest, which moves it on.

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

// canRestartOnLatest is whether to offer it, as the console does: not for a paused one, whose memory it would let go.
func canRestartOnLatest(s api.Sandbox) bool {
	if s.HostReachable != nil && !*s.HostReachable {
		return false
	}
	switch s.State {
	case api.SandboxStateRunning, api.SandboxStateStopped, api.SandboxStateError:
		return true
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
	return onceStarted(ctx, client, sandbox, raw, startWait)
}

func restartCommand() *cli.Command {
	return &cli.Command{
		Name: "restart", Summary: "Restart sandboxes on the latest base image (needs --latest and --yes)", Args: SandboxArgs,
		Flags: []cli.Flag{
			{Name: "latest", Type: cli.Bool, Description: "On the latest base image, with its security fixes"},
			{Name: "yes", Type: cli.Bool, Short: "y", Description: "Yes, restart it: its programs end and its memory is lost"},
			noWaitFlag,
		},
		Details: "A running sandbox's base image is never changed under it: kantel info says when it is outdated, and this\n" +
			"moves it on. It saves the sandbox's disk, stops it and boots it on that disk with the latest base image. Its\n" +
			"files stay; its running programs end, its memory is lost, a paused one's too, and its exposed ports end:\n" +
			"expose them again. It is refused, and the sandbox left as it was, where its host doesn't have the latest\n" +
			"base image yet.\n\n" +
			"kantel stop and then kantel start restarts one on the base image it has.",
		Examples: []cli.Example{{What: "Move a sandbox to the latest base image", Line: "kantel restart sbx_4kq9x2mt --latest --yes"}},
		Run: func(c *cli.Context) error {
			if !c.Bool("latest") || !c.Bool("yes") {
				return cli.Usage("a restart on the latest base image ends a sandbox's running programs and its exposed ports, and loses " +
					"its memory; the files on its disk stay. To do it, run: " + commandFor("kantel restart", c.Typed, "--latest", "--yes") +
					" (kantel stop and then kantel start keeps the base image it has)")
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
