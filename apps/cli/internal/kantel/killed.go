package kantel

import (
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// killFailed starts the note Kantel leaves in a command's stderr when a kill of it failed, and killRetry ends it, where
// another kill may do better (its host was out of reach, rather than too old to stop a command).
const (
	killFailed = "Kantel marked this command killed but couldn't stop it"
	killRetry  = "; kill it again to retry"
)

// killDoubt is why a killed command may still be running, and what to do about it, given what kills it again and what
// ends it by hand; "" where nothing says it may be. Kantel says so in mayBeRunning, only ever true or absent. A gateway
// from before the field leaves only the note in its stderr, which a current one keeps after a later kill arrived: the two
// can't be told apart, so what is said of a note alone holds for both.
func killDoubt(c *api.Command, again, byHand string) string {
	if c.State != api.CommandStateKilled {
		return ""
	}
	at := strings.LastIndex(c.Stderr, killFailed)
	switch {
	case !mayBeRunning(c) && at < 0:
		return ""
	case !mayBeRunning(c):
		return "its stderr says Kantel couldn't stop it: unless a later kill has, it may still be running. " +
			"Kill it again with " + again + ", and to be sure, end it with " + byHand
	case at >= 0 && !strings.Contains(c.Stderr[at:], killRetry):
		return "its host couldn't stop it, so it may still be running. End it with " + byHand
	}
	return "its sandbox hasn't been told yet, so it may still be running. Kill it again with " + again +
		"; on a paused sandbox, the kill goes as it resumes"
}

func mayBeRunning(c *api.Command) bool { return c.MayBeRunning != nil && *c.MayBeRunning }

// noteKilled says on stderr that a command was killed, or that it is marked so and may still be running.
func noteKilled(c *cli.Context, command *api.Command) {
	if doubt := cliKillDoubt(command); doubt != "" {
		c.Note("kantel: the command is marked killed, but " + doubt)
		return
	}
	c.Note("kantel: the command was killed")
}

func cliKillDoubt(command *api.Command) string {
	return killDoubt(command, "kantel kill "+command.SandboxID+" "+command.ID, "kantel exec "+command.SandboxID+" -- pkill -f <its name>")
}
