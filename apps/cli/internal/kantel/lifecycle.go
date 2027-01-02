package kantel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Commands that start, stop and delete sandboxes, and the waits for what they begin.

var lifecycleDoing = map[string]string{"start": "Starting", "stop": "Stopping", "resume": "Resuming", "recover": "Recovering", "upgrade": "Upgrading"}

// whichToRun is the end of the help of each command that gets a sandbox running again: which of them is for what.
const whichToRun = "Which one to use:\n" +
	"  kantel resume   a paused or stopped sandbox, and the first to try for one in error: it keeps what memory\n" +
	"                  there is\n" +
	"  kantel recover  one that runs and isn't answering, or that resume couldn't start: its memory goes\n" +
	"  kantel start    a stopped one, or with --drop-memory a paused one without its memory\n" +
	"  kantel restart  a running one: its programs end, and --latest moves it to the latest base image\n" +
	"All four keep its ID and its files."

// lifecycle is the start, stop, resume and recover commands, alike but for the call.
func lifecycle(verb, summary, details string, flags []cli.Flag, examples []cli.Example,
	call func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error)) *cli.Command {
	return &cli.Command{
		Name: verb, Summary: summary, Args: SandboxArgs, Flags: flags, Details: details, Examples: examples, Meant: eachByName,
		Run: func(c *cli.Context) error {
			if _, err := waits(c); err != nil {
				return err
			}
			if _, err := sizeOf(c); err != nil {
				return err
			}
			return eachSandbox(c, lifecycleDoing[verb], call)
		},
	}
}

func startCommand() *cli.Command {
	return lifecycle("start", "Boot a stopped sandbox fresh from its newest snapshot", whichToRun,
		[]cli.Flag{
			{Name: "drop-memory", Type: cli.Bool, Description: "Start a paused sandbox too, booting it on its disk (its memory is lost)"},
			noWaitFlag, sizeFlag,
		},
		[]cli.Example{
			{What: "Boot a stopped sandbox", Line: "kantel start web"},
			{What: "Boot a paused one afresh, letting go of the memory it was paused with", Line: "kantel start web --drop-memory"},
		},
		func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
			body, err := resumeBody(c)
			if err != nil {
				return nil, err
			}
			sandbox, err := client.StartSandbox(c.Ctx, id, api.StartSandboxBody{Size: body.Size, Wait: body.Wait,
				DropMemory: api.Ptr(c.Bool("drop-memory"))}, api.Raw(raw))
			var refused *api.Error
			if errors.As(err, &refused) && refused.Details["code"] == "sandbox_paused" {
				err = &cli.Hinted{Err: err, Hint: pausedHint(id)}
			}
			if err != nil || !*body.Wait {
				return sandbox, err
			}
			// One another call was starting already is answered as it is, still starting.
			return onceStarted(c.Ctx, client, sandbox, raw, stateWait)
		})
}

// pausedHint is what to do with a paused sandbox that wasn't started, for the memory it would lose.
func pausedHint(id string) string {
	return "Carry on where it left off with: kantel resume " + id + "\nOr let its memory go with: kantel start " + id + " --drop-memory"
}

func stopCommand() *cli.Command {
	return lifecycle("stop", "Stop sandboxes, keeping their disks",
		"A stopped sandbox costs nothing to run; kantel resume gets it running again.",
		[]cli.Flag{
			{Name: "pause", Type: cli.Bool, Description: "Pause instead, keeping its memory too (microVMs only)"},
			{Name: "wait", Type: cli.Bool, Description: "Answer once it has stopped (the default)"},
			{Name: "no-wait", Type: cli.Bool, Description: "Answer at once rather than once it has stopped"},
		},
		[]cli.Example{
			{What: "Stop it, keeping its disk", Line: "kantel stop web"},
			{What: "Stop several", Line: "kantel stop web api worker"},
			{What: "Pause a microVM, keeping its memory too", Line: "kantel stop web --pause"},
		},
		func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
			wait, err := waits(c)
			if err != nil {
				return nil, err
			}
			if !wait {
				return client.StopSandbox(c.Ctx, id, api.StopSandboxBody{KeepMemory: TruePtr(c, "pause")}, api.Raw(raw))
			}
			return stopAndWait(c.Ctx, client, id, TruePtr(c, "pause"), raw, stateWait)
		})
}

func resumeCommand() *cli.Command {
	return lifecycle("resume", "Carry on a paused or stopped sandbox", whichToRun, []cli.Flag{noWaitFlag, sizeFlag}, nil,
		func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
			body, err := resumeBody(c)
			if err != nil {
				return nil, err
			}
			if !*body.Wait {
				return client.ResumeSandbox(c.Ctx, id, body, api.Raw(raw))
			}
			return resumeAndWait(c.Ctx, client, id, body, raw)
		})
}

func recoverCommand() *cli.Command {
	return lifecycle("recover", "Restart a sandbox that isn't answering", whichToRun, []cli.Flag{noWaitFlag},
		[]cli.Example{{What: "Restart one that stopped answering (one in error: try kantel resume first, which keeps its memory)", Line: "kantel recover web"}},
		func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
			if c.Bool("no-wait") {
				return client.RecoverSandbox(c.Ctx, id, api.RecoverSandboxBody{}, api.Raw(raw))
			}
			return recoverAndWait(c.Ctx, client, id, raw, stateWait)
		})
}

func deleteCommand() *cli.Command {
	return &cli.Command{
		Name: "delete", Summary: "Delete sandboxes for good", Args: SandboxArgs, Meant: eachByName,
		Flags:   []cli.Flag{yesFlag("delete it: this can't be undone")},
		Details: "It erases the sandbox and its automatic snapshots; saved snapshots of it stay.",
		Examples: []cli.Example{
			{What: "Delete a sandbox for good", Line: "kantel delete web"},
			{What: "Delete several, without being asked", Line: "kantel delete web api worker --yes"},
		},
		Run: func(c *cli.Context) error {
			refusal := cli.Usage(fmt.Sprintf("deleting a sandbox is permanent: it erases %s and its automatic snapshots. "+
				"To delete it, run: %s (or %s keeps it)", strings.Join(c.Typed, " and "),
				commandFor("kantel delete", c.Typed, "--yes"), commandFor("kantel stop", c.Typed)))
			if err := confirmSandboxes(c, "Delete %s for good, with its automatic snapshots?",
				"Delete these %d for good, with their automatic snapshots?", refusal); err != nil {
				return err
			}
			return eachSandbox(c, "Deleting", func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
				return client.DeleteSandbox(c.Ctx, id, api.Raw(raw))
			})
		},
	}
}

// confirmSandboxes is confirm for the sandboxes the command was given: question of the one, by its ID and the name it was
// given by, or several of how many, listed above it. What is then done is to those IDs, whoever has the names by then.
func confirmSandboxes(c *cli.Context, question, several string, refusal error) error {
	if c.Bool("yes") {
		return nil
	}
	if err := refusedUnasked(c, refusal); err != nil {
		return err
	}
	if _, err := Client(c); err != nil {
		return err
	}
	if len(c.Args) == 1 {
		return confirm(c, fmt.Sprintf(question, idAndName(c.Args[0], c.Typed[0])), refusal)
	}
	for i, id := range c.Args {
		c.Note("  " + idAndName(id, c.Typed[i]))
	}
	return confirm(c, fmt.Sprintf(several, len(c.Args)), refusal)
}

func extendCommand() *cli.Command {
	return &cli.Command{
		Name:    "extend",
		Summary: "Change when a sandbox stops by itself",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "time|never", Optional: true}},
		Flags:   []cli.Flag{idleStop},
		Details: "A time is " + cli.TimeUnits + ": kantel extend <sandbox> 2h moves its auto-stop to two hours from now,\n" +
			"for this run. kantel extend <sandbox> never turns its auto-stop off, for the runs after this one too.\n" +
			"kantel extend <sandbox> --idle-stop 30m stops it once it goes 30 minutes unused, counting from now;\n" +
			"--idle-stop never turns that off. Both may be given.",
		Examples: []cli.Example{
			{What: "Stop two hours from now", Line: "kantel extend web 2h"},
			{What: "Run until it is stopped, or has gone 30 minutes unused", Line: "kantel extend web never --idle-stop 30m"},
		},
		Run: func(c *cli.Context) error {
			body := api.UpdateSandboxBody{}
			m, given := c.Optional(1)
			if m == "never" {
				body.AutoStopMinutes = api.Null[int64]()
			} else if given {
				n, err := cli.Minutes(m, "the auto-stop", 1)
				if err != nil {
					return err
				}
				body.ExtendMinutes = &n
			}
			idle, err := MinutesOrNever(c, "idle-stop")
			if err != nil {
				return err
			}
			body.IdleStopMinutes = idle
			if !given && !idle.Set {
				return cli.Usage("give how long from now it is to auto-stop, or never; or --idle-stop <time|never>")
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			sandbox, err := client.UpdateSandbox(c.Ctx, c.Arg(0), body, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, sandbox, func() string {
				autoStop := "never"
				if sandbox.StopsAt != nil {
					autoStop = "stops " + cli.Until(*sandbox.StopsAt, now(c))
				} else if m, ok := sandbox.AutoStopMinutes.Get(); ok {
					autoStop = "after " + cli.Duration(float64(m)*60)
				}
				line := sandbox.ID + " " + string(sandbox.State) + "\nauto-stop: " + autoStop
				if idle.Set {
					text := idleStopText(c, *sandbox)
					if text == "" {
						text = "never"
					}
					line += "\nidle stop: " + text
				}
				return line
			})
			return nil
		},
	}
}

func resumeBody(c *cli.Context) (api.ResumeSandboxBody, error) {
	size, err := sizeOf(c)
	return api.ResumeSandboxBody{Wait: api.Ptr(!c.Bool("no-wait")), Size: size}, err
}

// statePoll is how often a sandbox is asked after, where Kantel answered while it was still starting or stopping, and
// stateWait the longest it is. The looks in its first second are at firstLooks, as a stop or a resume may take no more than
// 0.2 s, while a boot of 40 s is asked after twice more for them.
const (
	statePoll = time.Second
	stateWait = 10 * time.Minute
)

var firstLooks = []time.Duration{200 * time.Millisecond, 300 * time.Millisecond, 500 * time.Millisecond}

// waits is whether a command of --wait and --no-wait is to wait, as it does unless told not to.
func waits(c *cli.Context) (bool, error) {
	if c.Bool("wait") && c.Bool("no-wait") {
		return false, cli.Usage("give --wait or --no-wait, not both")
	}
	return !c.Bool("no-wait"), nil
}

// recoverAndWait recovers a sandbox and answers it once it runs or has failed. A Kantel from before a recovery could wait
// answers at once.
func recoverAndWait(ctx context.Context, client *api.Client, id string, raw *json.RawMessage, longest time.Duration) (*api.Sandbox, error) {
	sandbox, err := client.RecoverSandbox(ctx, id, api.RecoverSandboxBody{Wait: api.Ptr(true)}, api.Raw(raw))
	if err != nil {
		return nil, err
	}
	return onceStarted(ctx, client, sandbox, raw, longest)
}

// resumeAndWait resumes a sandbox and answers it once it runs or has failed: one another call was starting already is
// answered as it is, still starting.
func resumeAndWait(ctx context.Context, client *api.Client, id string, body api.ResumeSandboxBody, raw *json.RawMessage) (*api.Sandbox, error) {
	sandbox, err := client.ResumeSandbox(ctx, id, body, api.Raw(raw))
	if err != nil {
		return nil, err
	}
	return onceStarted(ctx, client, sandbox, raw, stateWait)
}

// onceStarted reads a sandbox until it is no longer starting: still so after longest, it is an error.
func onceStarted(ctx context.Context, client *api.Client, sandbox *api.Sandbox, raw *json.RawMessage, longest time.Duration) (*api.Sandbox, error) {
	return onceNot(ctx, client, api.SandboxStateStarting, "it may yet run", sandbox, raw, longest)
}

// stopAndWait stops a sandbox and answers it once it is stopped or paused, or in error. One left in any other state
// wasn't stopped, and is an error, but for one still stopping that its key can't follow.
func stopAndWait(ctx context.Context, client *api.Client, id string, keepMemory *bool, raw *json.RawMessage, longest time.Duration) (*api.Sandbox, error) {
	sandbox, err := client.StopSandbox(ctx, id, api.StopSandboxBody{KeepMemory: keepMemory, Wait: api.Ptr(true)}, api.Raw(raw))
	if err != nil {
		return nil, err
	}
	sandbox, err = onceNot(ctx, client, api.SandboxStateStopping, "it may yet stop", sandbox, raw, longest)
	if err != nil {
		return nil, err
	}
	switch sandbox.State {
	case api.SandboxStateStopped, api.SandboxStatePaused, api.SandboxStateError, api.SandboxStateStopping:
		return sandbox, nil
	}
	return nil, fmt.Errorf("sandbox %s is %s, not stopped", sandbox.ID, sandbox.State)
}

// onceNot reads a sandbox until it is no longer in passing: still so after longest, it is an error, saying what may yet be.
// A key that may change sandboxes and not read them gets it as its own call was answered: that was done, or is under way.
func onceNot(ctx context.Context, client *api.Client, passing api.SandboxState, yet string, sandbox *api.Sandbox, raw *json.RawMessage,
	longest time.Duration) (*api.Sandbox, error) {
	id := sandbox.ID
	deadline := time.Now().Add(longest)
	for look := 0; sandbox.State == passing; look++ {
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("sandbox %s is still %s after %s: %s", id, passing, cli.Duration(longest.Seconds()), yet)
		}
		wait := statePoll
		if look < len(firstLooks) {
			wait = firstLooks[look]
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(wait):
		}
		var read json.RawMessage
		now, err := client.GetSandbox(ctx, id, api.Raw(&read))
		var refused *api.Error
		if errors.As(err, &refused) && refused.Code == "forbidden" {
			return sandbox, nil
		}
		if err != nil {
			return nil, err
		}
		sandbox, *raw = now, read
	}
	return sandbox, nil
}
