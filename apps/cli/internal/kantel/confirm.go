package kantel

import (
	"bufio"
	"fmt"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// What can't be undone needs --yes, or a yes from a person at a terminal. Anyone else is told what to run, and nothing is
// asked of Kantel first.

// yesFlag is the --yes of a command that does what, such as `delete it: this can't be undone`.
func yesFlag(what string) cli.Flag {
	return cli.Flag{Name: "yes", Type: cli.Bool, Short: "y", Tried: []string{"f", "force", "rf", "fr"},
		Description: "Yes, " + what + ". Without it you're asked at a terminal, and refused anywhere else"}
}

// attended is whether a person is there to be asked: not with --json, in CI or under a coding agent, which may run a
// command at a terminal of its own and would wait on a question for good.
func attended(c *cli.Context) bool {
	return c.IO.StdinTTY && c.IO.StderrTTY && !c.JSON && c.IO.Env.Get("CI") == "" && agentIn(c.IO.Env) == ""
}

// refusedUnasked is refusal where --yes wasn't given and there is nobody to ask, for a command to answer before it asks
// Kantel anything; else nil.
func refusedUnasked(c *cli.Context, refusal error) error {
	if c.Bool("yes") || attended(c) {
		return nil
	}
	return refusal
}

// confirm asks question, which names what it is about, and answers nil for a yes, or where --yes was given. Anything else
// is a no, but for an input that ends with no answer (/dev/null, say): nobody was there, which is refusal.
func confirm(c *cli.Context, question string, refusal error) error {
	if c.Bool("yes") {
		return nil
	}
	if !attended(c) {
		return refusal
	}
	fmt.Fprint(c.IO.Stderr, question+" [y/N] ")
	answer, err := bufio.NewReader(c.IO.Stdin).ReadString('\n')
	if err != nil {
		fmt.Fprintln(c.IO.Stderr)
		if answer == "" {
			return refusal
		}
	}
	if yes.MatchString(strings.TrimSpace(answer)) {
		return nil
	}
	return &cli.Error{Message: "changed nothing", Code: "declined", Exit: cli.ExitFailed}
}
