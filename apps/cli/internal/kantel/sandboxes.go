package kantel

import (
	"encoding/json"
	"regexp"
	"strconv"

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

func sandboxes() cli.Section {
	return cli.Section{Title: "Sandboxes", Commands: []*cli.Command{
		newCommand(),
		sizesCommand(),
		listCommand(),
		infoCommand(),
		renameCommand(),
		startCommand(),
		stopCommand(),
		resumeCommand(),
		recoverCommand(),
		restartCommand(),
		upgradeCommand(),
		moveCommand(),
		forkCommand(),
		deleteCommand(),
		extendCommand(),
		usageCommand(),
	}}
}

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

func sizesCommand() *cli.Command {
	return &cli.Command{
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
	}
}

func infoCommand() *cli.Command {
	return &cli.Command{
		Name: "info", Summary: "Show a sandbox", Args: SandboxArg,
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			beside := extrasOf(c)
			defer beside.drop()
			isPriced := priced(c, beside, client)
			// Asked beside, so they take no time of their own, but for a sandbox its name's lookup has said has none.
			names := func() map[string]string { return nil }
			if s, ok := asLookedUp(c, c.Arg(0)); !ok || len(environmentIDsOf(s)) > 0 {
				names = sandboxEnvironmentNames(beside, client, c.Arg(0))
			}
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
	}
}

func renameCommand() *cli.Command {
	return &cli.Command{
		Name: "rename", Summary: "Give a sandbox another name", Args: []cli.Arg{{Name: sandboxWord}, {Name: "name"}},
		Examples: []cli.Example{{What: "Call it lab, which then names it in any command", Line: "kantel rename web lab"}},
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
	}
}

func usageCommand() *cli.Command {
	return &cli.Command{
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
			isPriced := priced(c, beside, client)
			var raw json.RawMessage
			usage, err := client.GetSandboxUsage(c.Ctx, c.Arg(0), nil, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, usage, func() string {
				t := usage.Totals
				peakMemory := ""
				if usage.PeakMemoryBytes != nil {
					peakMemory = memoryUsedText(*usage.PeakMemoryBytes, usage.MemLimitBytes)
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
					{"cpu", cli.Tenths(t.CPUSeconds)},
					{"memory", GuestMemoryText(usage.Memory)},
					{"cost", costText(t.Cost, isPriced())},
					{"peak memory", peakMemory},
					{"peak cpu", peakCPU},
				})
			})
			return nil
		},
	}
}
