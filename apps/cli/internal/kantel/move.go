package kantel

import (
	"encoding/json"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Commands that put a sandbox on another machine: kantel move, and kantel upgrade.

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
			{What: "Move a sandbox to whichever host the scheduler picks, with its memory where it can", Line: "kantel move web"},
			{What: "See where it may go, and whether each keeps its memory", Line: "kantel move web --dry-run"},
			{What: "To a host of your choosing", Line: "kantel move web --to box-b"},
			{What: "Move a running sandbox, restarting it on the new host", Line: "kantel move web --drop-memory"},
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
		Meant: upgradeMeant,
		Flags: []cli.Flag{
			sizeFlag,
			{Name: "vcpus", Type: cli.String, Value: "<n>", Description: "The microVM's vCPUs, in place of --size (default: the default size's, or the nearest --memory goes with)"},
			{Name: "memory", Type: cli.String, Value: "<GB>", Description: "The microVM's memory in GB, in place of --size (default: the default size's, or the nearest --vcpus goes with)"},
			{Name: "disk", Type: cli.String, Value: "<GB>", Description: "The microVM's disk in GB (default: its size's)"},
			imageFlag,
			{Name: "from", Type: cli.String, Value: "<snapshot>", Description: "Start the microVM from a microVM's snapshot, its ID or a saved one's name"},
			{Name: "wait", Type: cli.Bool, Description: "Answer once the microVM runs (the default)"},
			noWaitFlag,
		},
		Details: "Upgrade when a command says it needs a microVM, or before work an isolate can't do: git, npm or pip\n" +
			"packages, a build, a server, Docker. The sandbox keeps its ID, name, labels, env, environments, egress\n" +
			"rules and protected variables. Its /workspace files are in the microVM at /home/user/workspace, and\n" +
			"/workspace links there, so its paths still work. A stopped isolate comes back as a running microVM. If the microVM can't be made, the\n" +
			"isolate is left as it was. Commands sent meanwhile wait for it.\n\n" +
			"--from starts the microVM from a snapshot of a microVM, as kantel new --from does, such as one with a\n" +
			"repository cloned and its dependencies installed. The isolate's files are laid over what the snapshot has\n" +
			"in /home/user/workspace: where both have a file the isolate's wins, and nothing of the snapshot's is\n" +
			"deleted. It keeps the snapshot's disk, so not with --disk. A snapshot saved with an older guest agent is\n" +
			"refused: save it again from a sandbox started afresh on a current host, and upgrade into that.",
		Examples: []cli.Example{
			{What: "Make an isolate a microVM of the default size", Line: "kantel upgrade web"},
			{What: "A bigger one", Line: "kantel upgrade web --vcpus 8 --memory 16"},
			{What: "One from a saved snapshot with the project in it", Line: "kantel upgrade web --from monorepo-ci"},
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
			if body.From != nil && halfShape(resources) {
				return halfOfAnother
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			if halfShape(resources) {
				// The default is that of the hosts it may go on: its own account's, in the pool it stays in.
				isolate, err := client.GetSandbox(c.Ctx, c.Arg(0))
				if err != nil {
					return err
				}
				if err := wholeShape(c.Ctx, client, &api.GetSandboxShapesQuery{Account: &isolate.AccountID, Pool: isolate.PoolID}, resources); err != nil {
					return err
				}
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
					machine := ""
					if r := sandbox.Resources; r != nil {
						machine = " of " + machineText(r.VCPUs, r.MemoryMb, r.DiskGb)
					}
					said = "Upgraded " + sandbox.ID + " (" + sandbox.Name + ") to a microVM" + machine + ", " + c.Style.State(StateOf(*sandbox)) + ".\n" +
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
