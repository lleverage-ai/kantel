package kantel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// IDArg is a command's one argument, the ID of something other than a sandbox.
var IDArg = []cli.Arg{{Name: "id"}}

// Sizes are the API's size names, which the hosts may offer fewer of (kantel sizes).
var Sizes = []string{"small", "default", "large", "xlarge"}

var (
	sizeFlag = cli.Flag{Name: "size", Type: cli.String, Value: "<size>", Choices: Sizes,
		Description: "A microVM's named size, such as small, default or large (kantel sizes lists the hosts')"}
	// imageFlag chooses nothing, as only the image microVMs are on is taken: hidden, and still parsed for the scripts that
	// name it.
	imageFlag = cli.Flag{Name: "image", Type: cli.String, Value: "<image>", Hidden: true,
		Description: "The image microVMs are on; no other is taken"}
	noWaitFlag = cli.Flag{Name: "no-wait", Type: cli.Bool, Description: "Answer at once rather than once it runs"}
	cursorFlag = cli.Flag{Name: "cursor", Type: cli.String, Value: "<cursor>", Description: "The next page, from a list's More"}
	idleStop   = cli.Flag{Name: "idle-stop", Type: cli.String, Value: "<time|never>",
		Description: "Also stop once it goes this long unused, " + cli.TimeUnits + ": no command, SSH, desktop, browser or port traffic"}
)

// sizeOf is --size: one of the API's size names.
func sizeOf(c *cli.Context) (*api.SandboxSizeName, error) {
	value, ok := c.Str("size")
	if !ok {
		return nil, nil
	}
	for _, s := range Sizes {
		if s == value {
			name := api.SandboxSizeName(value)
			return &name, nil
		}
	}
	return nil, cli.Usage(`--size takes a named size, such as small, default or large, not "` + value +
		`": kantel sizes lists the hosts' sizes, and --vcpus with --memory makes another shape`)
}

var memoryGB = regexp.MustCompile(`^\d+(\.\d+)?$`)

// shapeOf is the machine asked for: --size, or --vcpus and --memory, and --disk. Each is nil where it isn't given.
func shapeOf(c *cli.Context) (*api.SandboxSizeName, *api.SandboxShapeInput, error) {
	vcpus, err := Whole(c, "vcpus", 1)
	if err != nil {
		return nil, nil, err
	}
	var memoryMb *int64
	if memory, ok := c.Str("memory"); ok {
		gb, err := strconv.ParseFloat(memory, 64)
		if !memoryGB.MatchString(memory) || err != nil || gb <= 0 {
			return nil, nil, cli.Usage(`--memory is in GB, such as 16 or 0.5, not "` + memory + `"`)
		}
		memoryMb = api.Ptr(mbOf(gb))
	}
	if (vcpus == nil) != (memoryMb == nil) {
		return nil, nil, cli.Usage("give --vcpus and --memory together")
	}
	if _, ok := c.Str("size"); ok && vcpus != nil {
		return nil, nil, cli.Usage("give --size or --vcpus and --memory, not both")
	}
	size, err := sizeOf(c)
	if err != nil {
		return nil, nil, err
	}
	disk, err := Whole(c, "disk", 1)
	if err != nil || (disk == nil && vcpus == nil) {
		return size, nil, err
	}
	return size, &api.SandboxShapeInput{VCPUs: vcpus, MemoryMb: memoryMb, DiskGb: disk}, nil
}

// mbOf is GB in MB, to the nearest one.
func mbOf(gb float64) int64 { return int64(gb*1024 + 0.5) }

// hostedPort is --port's port[:public].
func hostedPort(value string) (api.ExposePortBody, error) {
	port, public, _ := strings.Cut(value, ":")
	n, err := strconv.ParseInt(port, 10, 64)
	if err != nil || n < 1 || n > 65535 || (public != "" && public != "public") {
		return api.ExposePortBody{}, cli.Usage(`--port takes a port, or port:public, not "` + value + `" (--on names the host to run it on)`)
	}
	body := api.ExposePortBody{Port: n}
	if public == "public" {
		body.Public = api.Ptr(true)
	}
	return body, nil
}

var lifecycleDoing = map[string]string{"start": "Starting", "stop": "Stopping", "resume": "Resuming", "recover": "Recovering", "upgrade": "Upgrading"}

// lifecycle is the start, stop, resume and recover commands, alike but for the call.
func lifecycle(verb, summary string, flags []cli.Flag, examples []cli.Example,
	call func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error)) *cli.Command {
	return &cli.Command{
		Name: verb, Summary: summary, Args: SandboxArgs, Flags: flags, Examples: examples,
		Run: func(c *cli.Context) error { return eachSandbox(c, lifecycleDoing[verb], call) },
	}
}

// statePoll is how often a sandbox is asked after, where Kantel answered while it was still starting or stopping, and
// stateWait the longest it is.
const (
	statePoll = time.Second
	stateWait = 10 * time.Minute
)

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
	for deadline := time.Now().Add(longest); sandbox.State == passing; {
		if !time.Now().Before(deadline) {
			return nil, fmt.Errorf("sandbox %s is still %s after %s: %s", id, passing, longest, yet)
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(statePoll):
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

func resumeBody(c *cli.Context) (api.ResumeSandboxBody, error) {
	size, err := sizeOf(c)
	return api.ResumeSandboxBody{Wait: api.Ptr(!c.Bool("no-wait")), Size: size}, err
}

func sandboxes() cli.Section {
	return cli.Section{Title: "Sandboxes", Commands: []*cli.Command{
		newCommand(),
		{
			Name:    "sizes",
			Summary: "The sizes and shapes a new microVM may be, from the hosts it may use",
			Flags:   []cli.Flag{{Name: "on", Type: cli.String, Value: "<host>", Description: "Only what this host offers, its name or ID"}},
			Details: "Each deployment's hosts decide which named sizes there are and what each holds, and may offer fewer than\n" +
				"small, default, large and xlarge. kantel new --size takes one of these; --vcpus and --memory any other\n" +
				"shape in the ranges shown.",
			Run: func(c *cli.Context) error {
				client, err := Client(c)
				if err != nil {
					return err
				}
				account, err := AccountPtr(c)
				if err != nil {
					return err
				}
				var raw json.RawMessage
				shapes, err := client.GetSandboxShapes(c.Ctx, &api.GetSandboxShapesQuery{Account: account, Host: StrPtr(c, "on")}, api.Raw(&raw))
				if err != nil {
					return err
				}
				c.Emit(raw, shapes, func() string { return describeShapes(c, *shapes) })
				return nil
			},
		},
		listCommand(),
		{
			Name: "info", Summary: "Show a sandbox", Args: SandboxArg,
			Run: func(c *cli.Context) error {
				client, err := Client(c)
				if err != nil {
					return err
				}
				beside := extrasOf(c)
				defer beside.drop()
				isPriced, names := priced(beside, client), sandboxEnvironmentNames(beside, client, c.Arg(0))
				var raw json.RawMessage
				sandbox, err := client.GetSandbox(c.Ctx, c.Arg(0), api.Raw(&raw))
				if err != nil {
					return err
				}
				c.Emit(raw, sandbox, func() string {
					var named map[string]string
					if len(environmentIDsOf(*sandbox)) > 0 {
						named = names()
					}
					text := DescribeSandbox(c, *sandbox, named, isPriced())
					if next := whatNext(c, *sandbox); next != "" {
						text += "\n\n" + next
					}
					return text
				})
				return nil
			},
		},
		{
			Name: "rename", Summary: "Give a sandbox another name", Args: []cli.Arg{{Name: sandboxWord}, {Name: "name"}},
			Examples: []cli.Example{{What: "Call it lab, which then names it in any command", Line: "kantel rename sbx_4kq9x2mt lab"}},
			Run: func(c *cli.Context) error {
				client, err := Client(c)
				if err != nil {
					return err
				}
				var raw json.RawMessage
				sandbox, err := client.UpdateSandbox(c.Ctx, c.Arg(0), api.UpdateSandboxBody{Name: api.Ptr(c.Arg(1))}, api.Raw(&raw))
				if err != nil {
					return err
				}
				c.Emit(raw, sandbox, func() string { return sandbox.ID + " is now called " + sandbox.Name + "." })
				return nil
			},
		},
		lifecycle("start", "Boot a stopped sandbox fresh from its newest snapshot",
			[]cli.Flag{
				{Name: "drop-memory", Type: cli.Bool, Description: "Start a paused sandbox too, booting it on its disk (its memory is lost)"},
				noWaitFlag, sizeFlag,
			},
			[]cli.Example{
				{What: "Boot a stopped sandbox", Line: "kantel start sbx_4kq9x2mt"},
				{What: "Boot a paused one afresh, letting go of the memory it was paused with", Line: "kantel start sbx_4kq9x2mt --drop-memory"},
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
					err = &cli.Hinted{Err: err, Hint: "Carry on where it left off with: kantel resume " + id +
						"\nOr let its memory go with: kantel start " + id + " --drop-memory"}
				}
				if err != nil || !*body.Wait {
					return sandbox, err
				}
				// One another call was starting already is answered as it is, still starting.
				return onceStarted(c.Ctx, client, sandbox, raw, stateWait)
			}),
		lifecycle("stop", "Stop sandboxes, keeping their disks; they then cost nothing to run",
			[]cli.Flag{
				{Name: "pause", Type: cli.Bool, Description: "Pause instead, keeping its memory too (microVMs only)"},
				{Name: "wait", Type: cli.Bool, Description: "Answer once it has stopped (the default)"},
				{Name: "no-wait", Type: cli.Bool, Description: "Answer at once rather than once it has stopped"},
			},
			[]cli.Example{
				{What: "Stop it, keeping its disk", Line: "kantel stop sbx_4kq9x2mt"},
				{What: "Stop several", Line: "kantel stop web api worker"},
				{What: "Pause a microVM, keeping its memory too", Line: "kantel stop sbx_4kq9x2mt --pause"},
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
			}),
		lifecycle("resume", "Carry on a paused or stopped sandbox, with the same ID", []cli.Flag{noWaitFlag, sizeFlag}, nil,
			func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
				body, err := resumeBody(c)
				if err != nil {
					return nil, err
				}
				if !*body.Wait {
					return client.ResumeSandbox(c.Ctx, id, body, api.Raw(raw))
				}
				return resumeAndWait(c.Ctx, client, id, body, raw)
			}),
		lifecycle("recover", "Restart the machine of a sandbox that is stuck or in error", []cli.Flag{noWaitFlag}, nil,
			func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
				if c.Bool("no-wait") {
					return client.RecoverSandbox(c.Ctx, id, api.RecoverSandboxBody{}, api.Raw(raw))
				}
				return recoverAndWait(c.Ctx, client, id, raw, stateWait)
			}),
		restartCommand(),
		upgradeCommand(),
		moveCommand(),
		{
			Name: "fork", Summary: "Copy a sandbox into new ones", Args: SandboxArg,
			Flags: []cli.Flag{
				{Name: "count", Type: cli.String, Value: "<n>", Description: "How many copies (default 1)"},
				{Name: "name", Type: cli.String, Value: "<name>", Description: "The copies' name"},
				{Name: "snapshot", Type: cli.String, Value: "<id>", Description: "Copy this snapshot of it; default its newest"},
				noWaitFlag,
			},
			Examples: []cli.Example{{What: "Three copies of a sandbox as it is now", Line: "kantel fork sbx_4kq9x2mt --count 3"}},
			Run: func(c *cli.Context) error {
				count, err := Whole(c, "count", 1)
				if err != nil {
					return err
				}
				client, err := Client(c)
				if err != nil {
					return err
				}
				var raw json.RawMessage
				var forked *api.ForkedSandboxes
				err = c.Spin("Forking "+c.Arg(0)+"…", func() error {
					forked, err = client.ForkSandbox(c.Ctx, c.Arg(0), api.ForkSandboxBody{
						Count: count, Name: StrPtr(c, "name"), SnapshotID: StrPtr(c, "snapshot"), Wait: api.Ptr(!c.Bool("no-wait")),
					}, api.Raw(&raw))
					return err
				})
				if err != nil {
					return err
				}
				c.Emit(raw, forked, func() string {
					table := SandboxTable(c, forked.Items)
					if next := whatNext(c, forked.Items...); next != "" {
						return table + "\n\n" + next
					}
					return table
				})
				if slices.ContainsFunc(forked.Items, func(s api.Sandbox) bool { return s.State == api.SandboxStateError }) {
					return cli.ExitCode(cli.ExitFailed)
				}
				return nil
			},
		},
		{
			Name: "delete", Summary: "Delete sandboxes for good (needs --yes)", Args: SandboxArgs,
			Flags:   []cli.Flag{{Name: "yes", Type: cli.Bool, Short: "y", Description: "Yes, delete it: this can't be undone"}},
			Details: "It erases the sandbox and its automatic snapshots; saved snapshots of it stay.",
			Examples: []cli.Example{
				{What: "Delete a sandbox for good", Line: "kantel delete sbx_4kq9x2mt --yes"},
				{What: "Delete several", Line: "kantel delete web api worker --yes"},
			},
			Run: func(c *cli.Context) error {
				if !c.Bool("yes") {
					return cli.Usage(fmt.Sprintf("deleting a sandbox is permanent: it erases %s and its automatic snapshots. "+
						"To delete it, run: %s (or %s keeps it)", strings.Join(c.Typed, " and "),
						commandFor("kantel delete", c.Typed, "--yes"), commandFor("kantel stop", c.Typed)))
				}
				return eachSandbox(c, "Deleting", func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error) {
					return client.DeleteSandbox(c.Ctx, id, api.Raw(raw))
				})
			},
		},
		{
			Name:    "extend",
			Summary: "Move a sandbox's auto-stop to this long from now, or change its idle stop",
			Args:    []cli.Arg{{Name: "sandbox"}, {Name: "time", Optional: true}},
			Flags:   []cli.Flag{idleStop},
			Details: "<time> is " + cli.TimeUnits + ": kantel extend <sandbox> 2h moves its stop to two hours from now.\n" +
				"kantel extend <sandbox> --idle-stop 30m stops it once it goes 30 minutes unused, counting from now;\n" +
				"--idle-stop never turns that off. Both may be given.",
			Run: func(c *cli.Context) error {
				body := api.UpdateSandboxBody{}
				if m, ok := c.Optional(1); ok {
					n, err := cli.Minutes(m, "<time>", 1)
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
				if body.ExtendMinutes == nil && !idle.Set {
					return cli.Usage("give the time to extend it by, or --idle-stop <time|never>")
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
					line := sandbox.ID + " " + string(sandbox.State)
					if sandbox.StopsAt != nil {
						line = sandbox.ID + " stops " + cli.Until(*sandbox.StopsAt, now(c))
					}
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
		},
		{
			Name:    "usage",
			Summary: "A sandbox's running time and CPU over the last day, and its peak memory and CPU",
			Args:    SandboxArg,
			Details: "The peaks are its highest single readings since it was made, kept after the readings themselves are gone and\n" +
				"after it is deleted: size a sandbox from them, as a mean can be half its peak or less. Its cost is there too\n" +
				"where the deployment has set prices.",
			Run: func(c *cli.Context) error {
				client, err := Client(c)
				if err != nil {
					return err
				}
				beside := extrasOf(c)
				defer beside.drop()
				isPriced := priced(beside, client)
				var raw json.RawMessage
				usage, err := client.GetSandboxUsage(c.Ctx, c.Arg(0), nil, api.Raw(&raw))
				if err != nil {
					return err
				}
				c.Emit(raw, usage, func() string {
					t := usage.Totals
					peakMemory := ""
					if usage.PeakMemoryBytes != nil {
						peakMemory = cli.Bytes(float64(*usage.PeakMemoryBytes))
						if usage.MemLimitBytes != nil {
							peakMemory += " of " + cli.Bytes(float64(*usage.MemLimitBytes))
						}
						if usage.PeakMemoryAt != nil {
							peakMemory += ", " + cli.Ago(*usage.PeakMemoryAt, now(c))
						}
					}
					peakCPU := ""
					if usage.PeakCPU != nil {
						peakCPU = percent(*usage.PeakCPU)
					}
					return cli.Fields(c.Style, []cli.Field{
						{"running", cli.Duration(t.RunningSeconds)},
						{"cpu", fmt.Sprintf("%.1f s", t.CPUSeconds)},
						{"memory", GuestMemoryText(usage.Memory)},
						{"cost", costText(t.Cost, isPriced())},
						{"peak memory", peakMemory},
						{"peak cpu", peakCPU},
					})
				})
				return nil
			},
		},
	}}
}

// startWith has a sandbox start with environments: one goes as environment, which every Kantel takes; several as
// environments, in order.
func startWith(body *api.CreateSandboxBody, environments []string) {
	if len(environments) == 1 {
		body.Environment = &environments[0]
	} else {
		body.Environments = environments
	}
}

func newCommand() *cli.Command {
	return &cli.Command{
		Name:    "new",
		Summary: "Create a sandbox and wait until it runs",
		Flags: []cli.Flag{
			{Name: "type", Type: cli.String, Value: "<isolate|microvm>", Choices: []string{"isolate", "microvm"},
				Description: "microvm (default where a host offers one): a full Linux with Docker and SSH; isolate: starts in milliseconds"},
			sizeFlag,
			{Name: "disk", Type: cli.String, Value: "<GB>", Description: "A microVM's disk in GB, whatever its size (default: its size's); within the hosts' limits"},
			{Name: "vcpus", Type: cli.String, Value: "<n>", Description: "A microVM's vCPUs, in place of --size; with --memory"},
			{Name: "memory", Type: cli.String, Value: "<GB>", Description: "A microVM's memory in GB, in place of --size; with --vcpus"},
			{Name: "name", Type: cli.String, Value: "<name>", Description: "Default: a generated name"},
			{Name: "from", Type: cli.String, Value: "<snapshot>", Description: "Start from a snapshot's ID or a saved one's name"},
			imageFlag,
			{Name: "auto-stop", Type: cli.String, Value: "<time|never>", Description: "Stop by itself this long after it starts, " + cli.TimeUnits + " (default 60)"},
			{Name: "idle-stop", Type: cli.String, Value: idleStop.Value, Description: idleStop.Description + " (default never)"},
			{Name: "label", Type: cli.String, Multiple: true, Value: "<k=v>", Description: "A label; repeat for more"},
			{Name: "env", Type: cli.String, Short: "e", Multiple: true, Value: "<K=V|env>",
				Description: "K=V: a variable every command sees (not a secret); or an environment to start from. Repeat it for more"},
			{Name: "port", Type: cli.String, Multiple: true, Value: "<port[:public]>", Description: "Give this port an HTTPS URL once it runs; repeat it"},
			// What --port was called, before a machine was a host too.
			{Name: "host", Type: cli.String, Multiple: true, Hidden: true, Value: "<port[:public]>", Description: "As --port"},
			{Name: "on", Type: cli.String, Value: "<host>", Description: "Run it on this host, its name or ID (kantel hosts list shows them)"},
			{Name: "pool", Type: cli.String, Value: "<pool>", Description: "Run it in this pool, its name or ID (kantel pools list shows them); default the account's default pool"},
			{Name: "host-label", Type: cli.String, Multiple: true, Value: "<k=v>", Description: "Run it only on a host with this label; repeat for more"},
			{Name: "auto-upgrade", Type: cli.Bool, Description: "An isolate that becomes a microVM by itself when a command needs one, and runs it again"},
			{Name: "auto-upgrade-from", Type: cli.String, Value: "<snapshot>", Description: "With --auto-upgrade (which it implies), become a microVM from this snapshot, its ID or a saved one's name"},
			{Name: "on-host-lost", Type: cli.String, Value: "<recreate|lost>", Choices: []string{"recreate", "lost"},
				Description: "If its host is lost: recreate makes a microVM again on another host in its pool from its newest saved snapshot; lost (default) leaves it lost"},
			noWaitFlag,
		},
		Details: "It makes a microVM where a host you may use offers one, or an isolate where none does, and says so. From\n" +
			"a snapshot it makes what the snapshot is of. A microVM is a whole Linux machine, which starts in\n" +
			"seconds. An isolate starts in milliseconds and runs shell commands, Node.js and Python; it has no\n" +
			"Docker, git or package manager: ask for one with --type isolate. kantel ssh opens a shell in either, and\n" +
			"kantel upgrade turns an isolate into a microVM.\n\n" +
			"--auto-upgrade makes an isolate, which upgrades itself to a microVM (as kantel upgrade does) when a\n" +
			"command needs something an isolate doesn't have (a program such as tar, a package manager, Docker), and\n" +
			"runs that command again there, once. Without it the command says it needs a microVM, and the isolate\n" +
			"stays one. --auto-upgrade-from names a microVM's snapshot to upgrade into (kantel upgrade --from does\n" +
			"the same by hand), such as one with a project cloned and installed: a saved name is read again at the\n" +
			"upgrade, so saving the snapshot again under it gives the newest.\n\n" +
			"--env takes a variable (K=V) or an environment (its name or env_… ID; kantel env list shows them). An\n" +
			"environment gives the sandbox its variables, secret files, repos and grants: a protected variable\n" +
			"arrives as a kph_… placeholder that the egress proxy swaps for the value only where it is bound.\n\n" +
			"Give --env <env> more than once for several environments, in order (up to 10): where two set the same\n" +
			"variable, secret file or repo path, the later one wins, and the K=V variables win over them all. Their\n" +
			"grants add up. kantel env attach and kantel env detach change a sandbox's environments later.\n\n" +
			"--disk sizes a microVM's disk apart from its vCPUs and memory (kantel new --size large --disk 60). A\n" +
			"sandbox made from a snapshot has the snapshot's disk; with --disk, that disk grown to --disk GB once it\n" +
			"runs (kantel new --from monorepo-dev --vcpus 16 --memory 32 --disk 100). It is never smaller than the\n" +
			"snapshot's, and one that holds its sandbox's memory keeps its disk as it is.\n\n" +
			"--size takes one of the named sizes the hosts offer; kantel sizes lists them, and the most --vcpus and\n" +
			"--memory may ask for. --vcpus and --memory size a microVM beyond the named sizes (kantel new --vcpus 8\n" +
			"--memory 16), within what a host offers. A large monorepo's type-check needs about 16 GB, and its tests\n" +
			"about 32.\n\n" +
			"--from with --size, or --vcpus and --memory, starts a snapshot of the disk alone (the default for kantel\n" +
			"snapshot save) on that machine: kantel new --from monorepo-ci --vcpus 8 --memory 16. A snapshot that\n" +
			"holds its sandbox's memory (saved with --memory) has that sandbox's machine, and Kantel refuses another.\n" +
			"Without them, a sandbox from a snapshot is the machine the snapshot was taken of.\n\n" +
			"--idle-stop stops it once nobody has used it for that long, beside --auto-stop's lifetime: with\n" +
			"--auto-stop never --idle-stop 30m it runs while people use it, and stops 30 minutes after they stop. Its\n" +
			"disk is kept; kantel resume starts it again. A request to a hosted port of a stopped sandbox gets a page\n" +
			"saying it is stopped and why: it doesn't wake it.\n\n" +
			"--on puts it on one host: one of the account's own hosts, or for a super-admin any host. It stays there,\n" +
			"as every sandbox stays on the host it was placed on. Without it, Kantel picks the host.",
		Examples: []cli.Example{
			{What: "A microVM: a full Linux with root, Docker and SSH", Line: "kantel new"},
			{What: "A bigger one, with a name, that stops after 30 minutes unused", Line: "kantel new --vcpus 8 --memory 16 --name ci --idle-stop 30m"},
			{What: "An isolate, for commands that need no more than a shell, Node.js or Python", Line: "kantel new --type isolate"},
			{What: "One from a saved snapshot, keeping only its ID for a script", Line: "id=$(kantel new --from monorepo-ci --json | jq -r .id)"},
			{What: "One with two environments, where npm wins over backend", Line: "kantel new --env backend --env npm"},
		},
		Run: runNew,
	}
}

func runNew(c *cli.Context) error {
	var hosts []api.ExposePortBody
	for _, h := range append(c.List("port"), c.List("host")...) {
		body, err := hostedPort(h)
		if err != nil {
			return err
		}
		hosts = append(hosts, body)
	}
	body := api.CreateSandboxBody{Name: StrPtr(c, "name"), Image: StrPtr(c, "image"), From: StrPtr(c, "from"), Host: StrPtr(c, "on"),
		Pool: StrPtr(c, "pool")}
	typ, hasType := c.Str("type")
	if hasType {
		if _, err := Choice(typ, "--type", "isolate", "microvm"); err != nil {
			return err
		}
		body.Type = api.Ptr(api.NewSandboxType(typ))
	}
	_, from := c.Str("from")
	into := StrPtr(c, "auto-upgrade-from")
	// An isolate was asked for by name, or with --auto-upgrade, which only an isolate does.
	upgrades := c.Bool("auto-upgrade") || into != nil
	isolate := typ == "isolate" || (upgrades && !from)
	var err error
	if body.Size, body.Resources, err = shapeOf(c); err != nil {
		return err
	}
	if isolate && body.Resources != nil {
		if body.Resources.DiskGb != nil {
			return cli.Usage("--disk is a microVM's: an isolate has no disk of its own")
		}
		return cli.Usage("--vcpus and --memory are a microVM's, not an isolate's")
	}
	if len(hosts) > 0 && c.Bool("no-wait") {
		return cli.Usage("--port needs the sandbox running")
	}
	if upgrades {
		if typ == "microvm" {
			return cli.Usage("--auto-upgrade is an isolate's: a microVM is one already")
		}
		body.AutoUpgrade = api.Ptr(true)
		body.AutoUpgradeFrom = into
	}
	if onLost, ok := c.Str("on-host-lost"); ok {
		if onLost != "recreate" && onLost != "lost" {
			return cli.Usage(fmt.Sprintf("--on-host-lost takes recreate or lost, not %q", onLost))
		}
		body.OnHostLost = api.Ptr(api.SandboxOnHostLost(onLost))
	}
	// A variable has an =; an environment's name or ID never does.
	var vars, environments []string
	for _, e := range c.List("env") {
		if strings.Contains(e, "=") {
			vars = append(vars, e)
		} else {
			environments = append(environments, e)
		}
	}
	startWith(&body, environments)
	if body.AutoStopMinutes, err = MinutesOrNever(c, "auto-stop"); err != nil {
		return err
	}
	if body.IdleStopMinutes, err = MinutesOrNever(c, "idle-stop"); err != nil {
		return err
	}
	if body.Labels, err = Pairs(c.List("label"), "--label"); err != nil {
		return err
	}
	if body.Env, err = Pairs(vars, "--env"); err != nil {
		return err
	}
	if body.HostLabels, err = Pairs(c.List("host-label"), "--host-label"); err != nil {
		return err
	}
	body.Wait = api.Ptr(!c.Bool("no-wait"))
	if body.Account, err = AccountPtr(c); err != nil {
		return err
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	// From a snapshot, its type is the snapshot's, which Kantel knows. These are a microVM's alone, so one is meant. Else
	// Kantel picks as it places it: a microVM where a host it may go on offers one, or an isolate.
	auto := false
	if !hasType && !from && !upgrades {
		if body.Resources != nil || body.Size != nil || body.Image != nil {
			body.Type = api.Ptr(api.NewSandboxTypeMicrovm)
		} else {
			auto = true
			body.Type = api.Ptr(api.NewSandboxTypeAuto)
		}
	}
	if body.Type != nil {
		typ = string(*body.Type)
	}
	what := "a sandbox"
	switch typ {
	case "microvm":
		what = "a microVM"
	case "isolate":
		what = "an isolate"
	}
	doing := "Creating " + what + "…"
	if *body.Wait {
		doing = "Starting " + what
		if from {
			doing += " from " + *body.From
		}
		doing += "…"
	}
	var raw json.RawMessage
	var sandbox *api.Sandbox
	if err := c.Spin(doing, func() error {
		sandbox, err = client.CreateSandbox(c.Ctx, body, api.Raw(&raw))
		if auto && refusesAuto(err) {
			if body.Type, err = typeOffered(c, client, body); err != nil {
				return err
			}
			auto = body.Type != nil
			sandbox, err = client.CreateSandbox(c.Ctx, body, api.Raw(&raw))
		}
		return err
	}); err != nil {
		return err
	}
	if auto && sandbox.Type == api.SandboxTypeIsolate {
		c.Note("No host this sandbox may use offers microVMs now, so it is an isolate. --type microvm makes a microVM or fails.")
	}
	// The sandbox is there whatever becomes of its ports, so it is printed first, then the first failure and how to try
	// each again. One in error has said so already.
	var ports []api.ExposedPort
	var portErr error
	var again []string
	if sandbox.State != api.SandboxStateError {
		for _, h := range hosts {
			var port *api.ExposedPort
			err := error(cli.Fail(fmt.Sprintf("%s is still %s, so its ports have no URLs yet", sandbox.ID, sandbox.State)))
			if sandbox.State == api.SandboxStateRunning {
				port, err = client.ExposePort(c.Ctx, sandbox.ID, h)
			}
			if err == nil {
				ports = append(ports, *port)
				continue
			}
			if portErr == nil {
				portErr = err
			}
			command := fmt.Sprintf("kantel port expose %s %d", sandbox.ID, h.Port)
			if h.Public != nil {
				command += " --public"
			}
			again = append(again, command)
		}
	}
	var value any = sandbox
	if len(ports) > 0 {
		// The sandbox with its ports' URLs beside it.
		var merged map[string]any
		_ = json.Unmarshal(raw, &merged)
		merged["hostedPorts"] = ports
		value, raw = merged, nil
	}
	s := c.Style
	c.Emit(raw, value, func() string {
		if sandbox.State == api.SandboxStateError {
			return fmt.Sprintf("Couldn't start %s (%s): %s%s, %s.\n", s.Paint(cli.Bold, sandbox.ID), sandbox.Name,
				KindOf(*sandbox), diskOf(*sandbox), s.State(StateOf(*sandbox))) + whatNext(c, *sandbox)
		}
		tick := ""
		if s.On {
			tick = s.Paint(cli.Green, "✓") + " "
		}
		lines := []string{fmt.Sprintf("%sCreated %s (%s): %s%s, %s.", tick, s.Paint(cli.Bold, sandbox.ID), sandbox.Name,
			KindOf(*sandbox), diskOf(*sandbox), s.State(StateOf(*sandbox)))}
		if text := startupText(*sandbox); text != "" {
			lines = append(lines, "  "+s.Paint(cli.Dim, "Started in:")+"     "+text)
		}
		for _, p := range ports {
			label := fmt.Sprintf("Port %d:", p.Port)
			lines = append(lines, "  "+s.Paint(cli.Dim, label)+strings.Repeat(" ", max(1, 16-len(label)))+p.URL)
		}
		lines = append(lines, "  "+s.Paint(cli.Dim, "Run a command:")+"  kantel exec "+sandbox.ID+" -- echo hello")
		lines = append(lines, "  "+s.Paint(cli.Dim, "Open a shell:")+"   kantel ssh "+sandbox.ID)
		if sandbox.Type == api.SandboxTypeIsolate {
			lines = append(lines, "  "+s.Paint(cli.Dim, "Need more?")+"      An isolate has no Docker, git or package manager: kantel upgrade "+sandbox.ID+" makes it a microVM")
		}
		lines = append(lines, "  "+s.Paint(cli.Dim, "Stop it:")+"        kantel stop "+sandbox.ID)
		return strings.Join(lines, "\n")
	})
	if portErr != nil {
		return &cli.Hinted{Err: portErr, Hint: sandbox.ID + " is made, without a URL for every port. Try again with: " +
			strings.Join(again, "; ")}
	}
	if sandbox.State == api.SandboxStateError {
		return cli.ExitCode(cli.ExitFailed)
	}
	return nil
}

// refusesAuto is whether a create of type auto was refused by a Kantel from before it, which checks the body before
// anything else and so made nothing.
func refusesAuto(err error) bool {
	var refused *api.Error
	return errors.As(err, &refused) && refused.Status == 400 && strings.HasPrefix(refused.Message, "body type: ")
}

// typeOffered is what auto comes to, asked of a Kantel too old to pick it: a microVM where a host the sandbox may go on
// offers one, or else an isolate. It is nil, leaving the type to Kantel, where the caller may not read what the hosts
// offer or Kantel is too old to say that too; a host or pool that isn't there is the create's to refuse.
func typeOffered(c *cli.Context, client *api.Client, body api.CreateSandboxBody) (*api.NewSandboxType, error) {
	shapes, err := client.GetSandboxShapes(c.Ctx, &api.GetSandboxShapesQuery{
		Account: body.Account, Host: body.Host, Pool: body.Pool, HostLabel: body.HostLabels,
	})
	var refused *api.Error
	if errors.As(err, &refused) && (refused.Status == 403 || refused.Status == 404) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if shapes.Microvm != nil {
		return api.Ptr(api.NewSandboxTypeMicrovm), nil
	}
	return api.Ptr(api.NewSandboxTypeIsolate), nil
}

func listCommand() *cli.Command {
	return &cli.Command{
		Name:    "list",
		Summary: "List running sandboxes, or all of them",
		Flags: []cli.Flag{
			{Name: "all", Type: cli.Bool, Description: "Include stopped, paused and errored ones"},
			{Name: "label", Type: cli.String, Multiple: true, Value: "<k=v>", Description: "Only those with this label"},
			{Name: "on", Type: cli.String, Value: "<host>", Description: "Only those on this host, its name or ID"},
			{Name: "mine", Type: cli.Bool, Description: "Only your own, not the ones others share in an organisation"},
			{Name: "every-account", Type: cli.Bool, Description: "In each of your accounts, with an ACCOUNT column (a personal token's)"},
			cursorFlag,
		},
		Examples: []cli.Example{
			{What: "The running ones", Line: "kantel list"},
			{What: "Every one of yours, stopped ones too, in all your accounts", Line: "kantel list --all --mine --every-account"},
			{What: "Those with a label, as JSON", Line: "kantel list --label team=web --json"},
		},
		Run: func(c *cli.Context) error {
			all, mine := c.Bool("all"), c.Bool("mine")
			labels, err := Pairs(c.List("label"), "--label")
			if err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			query := &api.ListSandboxesQuery{Label: labels, Host: StrPtr(c, "on"), Cursor: StrPtr(c, "cursor")}
			if all {
				query.All = api.Ptr(true)
			}
			if mine {
				query.Mine = api.Ptr(true)
			}
			if c.Bool("every-account") {
				return listEveryAccount(c, client, query)
			}
			if query.Account, err = AccountPtr(c); err != nil {
				return err
			}
			var waitAll func() allSandboxesResult
			if !all && !c.JSON && query.Cursor == nil {
				var stopAll func()
				waitAll, stopAll = allSandboxesMeanwhile(c, client, *query)
				defer stopAll()
			}
			var raw json.RawMessage
			page, err := client.ListSandboxes(c.Ctx, query, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, page, func() string {
				if len(page.Items) == 0 {
					if all {
						return "No sandboxes."
					}
					return "No running sandboxes."
				}
				// The next page's command keeps this one's filters: the cursor is an offset into the same filtered list.
				command := []string{"kantel list"}
				if all {
					command = append(command, "--all")
				}
				if mine {
					command = append(command, "--mine")
				}
				for _, l := range c.List("label") {
					command = append(command, "--label", ShellQuote(l))
				}
				if on, ok := c.Str("on"); ok {
					command = append(command, "--on", ShellQuote(on))
				}
				return SandboxTable(c, page.Items) + More(page.NextCursor, strings.Join(command, " "))
			})
			if !all && !c.JSON && page.NextCursor == nil {
				if note := notShown(waitAll, page.Items); note != "" {
					c.Note(note)
				}
			}
			return nil
		},
	}
}

// onlyRunningShown is what a list without --all leaves out, where it can't say how many.
const onlyRunningShown = "Stopped, paused and failed sandboxes aren't shown; --all shows them."

type allSandboxesResult struct {
	page *api.SandboxPage
	err  error
}

// allSandboxesMeanwhile asks once for a page of the same list with all=true beside the running list, so kantel list
// doesn't wait a second round trip just to say what it left out. Callers must call stop so the goroutine finishes
// before returning.
func allSandboxesMeanwhile(c *cli.Context, client *api.Client, query api.ListSandboxesQuery) (wait func() allSandboxesResult, stop func()) {
	ctx, cancel := withTimeout(c, 2*time.Second)
	query.All = api.Ptr(true)
	answer := make(chan allSandboxesResult, 1)
	go func() {
		page, err := client.ListSandboxes(ctx, &query, api.NoRetry())
		answer <- allSandboxesResult{page, err}
	}()
	var once sync.Once
	var res allSandboxesResult
	finish := func() allSandboxesResult {
		once.Do(func() {
			res = <-answer
			cancel()
		})
		return res
	}
	return finish, func() {
		cancel()
		finish()
	}
}

// notShown is what the list query answered leaves out, by state: "2 not shown: 1 in error, 1 stopped; --all shows them."
// Where waitAll is nil (a later page) or failed, it gives no numbers.
func notShown(waitAll func() allSandboxesResult, shown []api.Sandbox) string {
	if waitAll == nil {
		return onlyRunningShown
	}
	got := waitAll()
	if got.err != nil {
		return onlyRunningShown
	}
	page := got.page
	listed := map[string]bool{}
	for _, s := range shown {
		listed[s.ID] = true
	}
	count, states := 0, map[string]int{}
	for _, s := range page.Items {
		if !listed[s.ID] {
			count++
			states[string(s.State)]++
		}
	}
	if count == 0 {
		if page.NextCursor != nil {
			return onlyRunningShown
		}
		return ""
	}
	var parts []string
	for _, state := range sortedKeys(states) {
		in := ""
		if state == string(api.SandboxStateError) {
			in = "in "
		}
		parts = append(parts, fmt.Sprintf("%d %s%s", states[state], in, state))
	}
	atLeast := ""
	if page.NextCursor != nil {
		atLeast = "At least "
	}
	return fmt.Sprintf("%s%d not shown: %s; --all shows them.", atLeast, count, strings.Join(parts, ", "))
}

// accountsAtOnce is how many accounts list --every-account asks about at once.
const accountsAtOnce = 6

// listEveryAccount lists the sandboxes in each account the caller may act in, every page of each, the accounts in their
// own order. An account it can't list in is named on stderr and left out, and the exit code is 1.
func listEveryAccount(c *cli.Context, client *api.Client, query *api.ListSandboxesQuery) error {
	if query.Cursor != nil {
		return cli.Usage("--every-account lists every page: leave out --cursor")
	}
	accounts, err := client.ListAccounts(c.Ctx)
	if err != nil {
		return err
	}
	type listed struct {
		items []api.Sandbox
		err   error
	}
	lists := make([]listed, len(accounts.Items))
	slots := make(chan struct{}, accountsAtOnce)
	var wg sync.WaitGroup
	for i, a := range accounts.Items {
		wg.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			q := *query
			q.Account = &a.ID
			for {
				page, err := client.ListSandboxes(c.Ctx, &q)
				if err != nil {
					lists[i].err = err
					return
				}
				lists[i].items = append(lists[i].items, page.Items...)
				if page.NextCursor == nil {
					return
				}
				q.Cursor = page.NextCursor
			}
		})
	}
	wg.Wait()
	found := []api.Sandbox{}
	failed := false
	names := map[string]string{}
	for i, a := range accounts.Items {
		names[a.ID] = a.Name
		if a.Kind == api.AccountKindPersonal {
			names[a.ID] = "personal"
		}
		found = append(found, lists[i].items...)
		if err := lists[i].err; err != nil {
			failed = true
			c.Note(fmt.Sprintf("kantel: couldn't list %s: %v", accountLabel(a), err))
		}
	}
	c.Emit(nil, map[string]any{"items": found}, func() string {
		if len(found) == 0 {
			if query.All != nil {
				return "No sandboxes."
			}
			return "No running sandboxes."
		}
		var rows [][]string
		for _, s := range found {
			name := names[s.AccountID]
			if name == "" {
				name = s.AccountID
			}
			by := s.CreatedBy.ID
			if s.CreatedBy.Name != nil {
				by = *s.CreatedBy.Name
			}
			rows = append(rows, []string{name, s.ID, s.Name, KindOf(s), c.Style.State(StateOf(s)), by})
		}
		return cli.Table(c.Style, []string{"ACCOUNT", "ID", "NAME", "TYPE", "STATE", "BY"}, rows)
	})
	if query.All == nil && !c.JSON {
		c.Note(onlyRunningShown)
	}
	if failed {
		return cli.ExitCode(cli.ExitFailed)
	}
	return nil
}

// accountLabel is an account as a person reads it: `Acme (acc_7f3k2m9q)`, or `your personal account (…)`.
func accountLabel(a api.Account) string {
	if a.Kind == api.AccountKindPersonal {
		return "your personal account (" + a.ID + ")"
	}
	return a.Name + " (" + a.ID + ")"
}

// moveCommand is kantel move: a microVM moved to another host in its pool, and started there.
func moveCommand() *cli.Command {
	return &cli.Command{
		Name: "move", Summary: "Move a sandbox to another host in its pool, and start it there", Args: SandboxArg,
		Flags: []cli.Flag{
			{Name: "to", Type: cli.String, Value: "<host>", Description: "The host to move it to, its name or ID (default: the scheduler's pick)"},
			{Name: "drop-memory", Type: cli.Bool, Description: "Restart a running or paused sandbox on the new host, booting it on its disk (its memory is lost)"},
			{Name: "dry-run", Type: cli.Bool, Description: "Move nothing: list the hosts it may move to, whether each keeps its memory, and the pause expected"},
			{Name: "wait", Type: cli.Bool, Description: "Answer once it runs on the new host (the default)"},
			noWaitFlag,
		},
		Details: "Its disk and its sticky disks' copies (their uncommitted writes too) are copied to the new host, it starts\n" +
			"there, and only then is it placed there and its copy on the old host deleted. It keeps its ID, name,\n" +
			"settings and URLs, and never leaves its pool. If it can't be moved, it is left where it was.\n\n" +
			"A running or paused one keeps its memory where both hosts' CPU and runtime match, and a host where it\n" +
			"can is picked first: a running one is copied as it runs, stopped keeping its memory, and what it wrote\n" +
			"since and its memory are copied and restored there, its programs carrying on after a pause of about its\n" +
			"memory's copy. Elsewhere, or with --drop-memory, it restarts: copied as it runs, stopped (its processes\n" +
			"end), what it wrote since copied, and booted on the new host, unavailable for seconds. --dry-run says\n" +
			"which each host does before you move it. If a move fails after the stop, it starts again where it was.\n" +
			"Its automatic snapshots from before stay on the old host.",
		Examples: []cli.Example{
			{What: "Move a sandbox to whichever host the scheduler picks, with its memory where it can", Line: "kantel move sbx_4kq9x2mt"},
			{What: "See where it may go, and whether each keeps its memory", Line: "kantel move sbx_4kq9x2mt --dry-run"},
			{What: "To a host of your choosing", Line: "kantel move sbx_4kq9x2mt --to box-b"},
			{What: "Move a running sandbox, restarting it on the new host", Line: "kantel move sbx_4kq9x2mt --drop-memory"},
		},
		Run: func(c *cli.Context) error {
			wait, err := waits(c)
			if err != nil {
				return err
			}
			body := api.MoveSandboxBody{HostID: StrPtr(c, "to"), Wait: &wait}
			if c.Bool("drop-memory") {
				body.KeepMemory = api.Ptr(false)
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			if body.HostID != nil {
				id, err := hostID(c, client, *body.HostID)
				if err != nil {
					return err
				}
				body.HostID = &id
			}
			var raw json.RawMessage
			if c.Bool("dry-run") {
				var plan *api.SandboxMovePlan
				err = c.Spin("Asking where "+c.Arg(0)+" may move…", func() error {
					plan, err = client.PlanSandboxMove(c.Ctx, c.Arg(0), api.Raw(&raw))
					return err
				})
				if err != nil {
					return err
				}
				c.Emit(raw, plan, func() string { return moveTargetsText(c, c.Arg(0), *plan) })
				return nil
			}
			var sandbox *api.Sandbox
			err = c.Spin("Moving "+c.Arg(0)+" to another host…", func() error {
				sandbox, err = client.MoveSandbox(c.Ctx, c.Arg(0), body, api.Raw(&raw))
				return err
			})
			if err != nil {
				return err
			}
			said := func() string {
				if sandbox.State != api.SandboxStateRunning {
					out := sandbox.ID + " " + c.Style.State(StateOf(*sandbox))
					if m := sandbox.Move; m != nil && m.RestartReason != nil {
						out += "\n  It restarts there: " + *m.RestartReason + "."
					}
					return out
				}
				out := "Moved " + sandbox.ID + " (" + sandbox.Name + ") to " + hostOf(*sandbox) + ", " + c.Style.State(StateOf(*sandbox)) + ".\n"
				if m := sandbox.Moved; m != nil && m.KeptMemory {
					return out + "  Its memory moved with it: what ran before carries on."
				}
				out += "  It booted on its disk there: what ran before it stopped isn't running."
				if m := sandbox.Moved; m != nil && m.RestartReason != nil {
					out += "\n  Its memory couldn't move: " + *m.RestartReason + "."
				}
				return out
			}
			c.Emit(raw, sandbox, func() string { return thenNext(c, said(), *sandbox) })
			if sandbox.State == api.SandboxStateError {
				return cli.ExitCode(cli.ExitFailed)
			}
			return nil
		},
	}
}

// moveTargetsText is a move's dry run as a table: each host it may move to, whether its memory goes too (and why
// not), and the pause expected where it does.
func moveTargetsText(c *cli.Context, id string, plan api.SandboxMovePlan) string {
	if len(plan.Targets) == 0 {
		return "No other host in its pool can take " + id + " now, as far as Kantel can say."
	}
	var rows [][]string
	for _, t := range plan.Targets {
		memory, pause := "restarts", ""
		if t.KeepsMemory {
			memory = "keeps memory"
			if t.PauseMs != nil {
				pause = "about " + cli.Duration(float64(*t.PauseMs)/1000)
				if t.RateMeasured == nil || !*t.RateMeasured {
					pause += " (rate assumed)"
				}
			}
		} else if t.RestartReason != nil {
			memory += ": " + *t.RestartReason
		}
		rows = append(rows, []string{t.HostID, memory, pause})
	}
	return cli.Table(c.Style, []string{"HOST", "MEMORY", "PAUSE"}, rows)
}

// upgradeCommand is kantel upgrade: an isolate made a microVM with the same ID, files and settings.
func upgradeCommand() *cli.Command {
	return &cli.Command{
		Name: "upgrade", Summary: "Turn an isolate into a microVM, with the same ID, files and settings", Args: SandboxArg,
		Flags: []cli.Flag{
			sizeFlag,
			{Name: "vcpus", Type: cli.String, Value: "<n>", Description: "The microVM's vCPUs, in place of --size; with --memory"},
			{Name: "memory", Type: cli.String, Value: "<GB>", Description: "The microVM's memory in GB, in place of --size; with --vcpus"},
			{Name: "disk", Type: cli.String, Value: "<GB>", Description: "The microVM's disk in GB (default: its size's)"},
			imageFlag,
			{Name: "from", Type: cli.String, Value: "<snapshot>", Description: "Start the microVM from a microVM's snapshot, its ID or a saved one's name"},
			{Name: "wait", Type: cli.Bool, Description: "Answer once the microVM runs (the default)"},
			noWaitFlag,
		},
		Details: "Upgrade when a command says it needs a microVM, or before work an isolate can't do: git, npm or pip\n" +
			"packages, a build, a server, Docker. The sandbox keeps its ID, name, labels, env, environments, grants and protected\n" +
			"variables. Its /workspace files are in the microVM at /home/user/workspace, and /workspace links there, so\n" +
			"its paths still work. A stopped isolate comes back as a running microVM. If the microVM can't be made, the\n" +
			"isolate is left as it was. Commands sent meanwhile wait for it.\n\n" +
			"--from starts the microVM from a snapshot of a microVM, as kantel new --from does, such as one with a\n" +
			"repository cloned and its dependencies installed. The isolate's files are laid over what the snapshot has\n" +
			"in /home/user/workspace: where both have a file the isolate's wins, and nothing of the snapshot's is\n" +
			"deleted. It keeps the snapshot's disk, so not with --disk. A snapshot saved with an older guest agent is\n" +
			"refused: save it again from a sandbox started afresh on a current host, and upgrade into that.",
		Examples: []cli.Example{
			{What: "Make an isolate a microVM of the default size", Line: "kantel upgrade sbx_4kq9x2mt"},
			{What: "A bigger one", Line: "kantel upgrade sbx_4kq9x2mt --vcpus 8 --memory 16"},
			{What: "One from a saved snapshot with the project in it", Line: "kantel upgrade sbx_4kq9x2mt --from monorepo-ci"},
		},
		Run: func(c *cli.Context) error {
			size, resources, err := shapeOf(c)
			if err != nil {
				return err
			}
			wait, err := waits(c)
			if err != nil {
				return err
			}
			body := api.UpgradeSandboxBody{Image: StrPtr(c, "image"), From: StrPtr(c, "from"), Size: size, Resources: resources,
				Wait: &wait}
			if body.From != nil && resources != nil && resources.DiskGb != nil {
				return cli.Usage("a microVM made from a snapshot keeps the snapshot's disk: leave out --disk")
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			var sandbox *api.Sandbox
			err = c.Spin("Upgrading "+c.Arg(0)+" to a microVM…", func() error {
				sandbox, err = client.UpgradeSandbox(c.Ctx, c.Arg(0), body, api.Raw(&raw))
				return err
			})
			if err != nil {
				return err
			}
			c.Emit(raw, sandbox, func() string {
				said := sandbox.ID + " " + c.Style.State(StateOf(*sandbox))
				if sandbox.State == api.SandboxStateRunning {
					said = "Upgraded " + sandbox.ID + " (" + sandbox.Name + ") to a microVM, " + c.Style.State(StateOf(*sandbox)) + ".\n" +
						"  Its files:      /home/user/workspace (/workspace links there)\n" +
						"  Run a command:  kantel exec " + sandbox.ID + " -- ls /workspace"
				}
				return thenNext(c, said, *sandbox)
			})
			if sandbox.State == api.SandboxStateError {
				return cli.ExitCode(cli.ExitFailed)
			}
			return nil
		},
	}
}
