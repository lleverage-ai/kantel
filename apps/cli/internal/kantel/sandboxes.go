package kantel

import (
	"context"
	"encoding/json"
	"errors"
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
	noWaitFlag = cli.Flag{Name: "no-wait", Type: cli.Bool, Tried: []string{"d", "detach"}, Description: "Answer at once rather than once it runs"}
	cursorFlag = cli.Flag{Name: "cursor", Type: cli.String, Value: "<cursor>", Own: true, Description: "The next page, from a list's More"}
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

// shapeOf is the machine asked for: --size, or --vcpus and --memory, and --disk. Each is nil where it isn't given: one of
// --vcpus and --memory given alone is for wholeShape to make a machine of.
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
	if _, ok := c.Str("size"); ok && (vcpus != nil || memoryMb != nil) {
		return nil, nil, cli.Usage("give --size or --vcpus and --memory, not both")
	}
	size, err := sizeOf(c)
	if err != nil {
		return nil, nil, err
	}
	disk, err := Whole(c, "disk", 1)
	if err != nil || (disk == nil && vcpus == nil && memoryMb == nil) {
		return size, nil, err
	}
	return size, &api.SandboxShapeInput{VCPUs: vcpus, MemoryMb: memoryMb, DiskGb: disk}, nil
}

// halfShape is whether shape has one of vCPUs and memory and not the other, which Kantel refuses.
func halfShape(shape *api.SandboxShapeInput) bool {
	return shape != nil && (shape.VCPUs == nil) != (shape.MemoryMb == nil)
}

// wholeShape gives a shape with only one of vCPUs and memory the other: that of the default machine on the hosts asked
// about, or the nearest to it that goes with the one given, as the console's New sandbox does. It is Kantel that knows
// both, and is asked only then.
func wholeShape(ctx context.Context, client *api.Client, hosts *api.GetSandboxShapesQuery, shape *api.SandboxShapeInput) error {
	if !halfShape(shape) {
		return nil
	}
	shapes, err := client.GetSandboxShapes(ctx, hosts)
	var refused *api.Error
	if errors.As(err, &refused) && (refused.Status == 403 || refused.Status == 404) {
		return cli.Fail("couldn't read the default machine, for the one of --vcpus and --memory left out (" + err.Error() + "): give both")
	}
	if err != nil {
		return err
	}
	m := shapes.Microvm
	if m == nil {
		return cli.Fail("no host this sandbox may use offers microVMs now, and --vcpus and --memory are a microVM's")
	}
	if !m.Custom {
		return presetShape(m, shape)
	}
	if shape.VCPUs == nil {
		least, most := roundUp(*shape.MemoryMb, m.MemoryMbPerVCPU.Max), *shape.MemoryMb/max(m.MemoryMbPerVCPU.Min, 1)
		shape.VCPUs = api.Ptr(max(1, least, min(m.VCPUs.Default, most)))
		return nil
	}
	step := max(m.MemoryMb.Step, 1)
	least, most := roundUp(*shape.VCPUs*m.MemoryMbPerVCPU.Min, step)*step, *shape.VCPUs*m.MemoryMbPerVCPU.Max/step*step
	shape.MemoryMb = api.Ptr(max(least, min(m.MemoryMb.Default, most)))
	return nil
}

// presetShape is wholeShape where the hosts make only the machines they name: of those with what was given, the nearest
// to the default.
func presetShape(m *api.MicrovmShapes, shape *api.SandboxShapeInput) error {
	var nearest *api.ShapePreset
	var best int64
	for _, p := range m.Presets {
		off := max(p.VCPUs-m.VCPUs.Default, m.VCPUs.Default-p.VCPUs)
		if shape.VCPUs != nil {
			off = max(p.MemoryMb-m.MemoryMb.Default, m.MemoryMb.Default-p.MemoryMb)
		}
		fits := shape.VCPUs != nil && *shape.VCPUs == p.VCPUs || shape.MemoryMb != nil && *shape.MemoryMb == p.MemoryMb
		if fits && (nearest == nil || off < best) {
			nearest, best = &p, off
		}
	}
	if nearest == nil {
		return cli.Fail("these hosts make only their named sizes, and none has that: kantel sizes lists them, and --size takes one")
	}
	shape.VCPUs, shape.MemoryMb = &nearest.VCPUs, &nearest.MemoryMb
	return nil
}

// roundUp is how many of each n comes to, the last of them maybe not whole.
func roundUp(n, each int64) int64 {
	each = max(each, 1)
	return (n + each - 1) / each
}

// mbOf is GB in MB, to the nearest one.
func mbOf(gb float64) int64 { return int64(gb*1024 + 0.5) }

func sizesCommand() *cli.Command {
	return &cli.Command{
		Name:    "sizes",
		Summary: "The sizes and shapes a new microVM may be, from the hosts it may use",
		Meant:   cli.StrayFor("new --size"),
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
