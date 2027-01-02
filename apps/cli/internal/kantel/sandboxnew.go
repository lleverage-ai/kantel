package kantel

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Commands that make sandboxes: kantel new, and kantel fork.

func newCommand() *cli.Command {
	return &cli.Command{
		Name:    "new",
		Summary: "Create a sandbox and wait until it runs",
		Meant:   newMeant,
		Flags: []cli.Flag{
			{Name: "type", Type: cli.String, Value: "<isolate|microvm>", Choices: []string{"isolate", "microvm"}, Tried: []string{"kind", "tier"},
				Description: "microvm (default where a host offers one): a full Linux with Docker and SSH; isolate: starts in milliseconds"},
			sizeFlag,
			{Name: "disk", Type: cli.String, Value: "<GB>", Description: "A microVM's disk in GB, whatever its size (default: its size's); within the hosts' limits"},
			{Name: "vcpus", Type: cli.String, Value: "<n>", Tried: []string{"cpu", "cpus"}, Description: "A microVM's vCPUs, in place of --size (default: the default size's, or the nearest --memory goes with)"},
			{Name: "memory", Type: cli.String, Value: "<GB>", Tried: []string{"m", "mem", "ram"}, Description: "A microVM's memory in GB, in place of --size (default: the default size's, or the nearest --vcpus goes with)"},
			{Name: "name", Type: cli.String, Value: "<name>", Tried: []string{"n"}, Description: "Default: a generated name"},
			{Name: "from", Type: cli.String, Value: "<snapshot>", Description: "Start from a snapshot's ID or a saved one's name"},
			{Name: "template", Type: cli.String, Value: "<template>", Description: "Make a microVM from a template, its name or ID (experimental; kantel template list shows them). " +
				"Not with --from, --type isolate, --auto-upgrade or --auto-upgrade-from"},
			imageFlag,
			{Name: "auto-stop", Type: cli.String, Value: "<time|never>", Tried: []string{"ttl", "timeout"}, Description: "Stop by itself this long after it starts, " + cli.TimeUnits + " (default 60)"},
			{Name: "idle-stop", Type: cli.String, Value: idleStop.Value, Description: idleStop.Description + " (default never)"},
			{Name: "label", Type: cli.String, Multiple: true, Value: "<k=v>", Description: "A label; repeat for more"},
			{Name: "env", Type: cli.String, Short: "e", Multiple: true, Value: "<K=V|env>",
				Description: "K=V: a variable every command sees (not a secret); or an environment to start from. Repeat it for more"},
			{Name: "port", Type: cli.String, Multiple: true, Value: "<port[:public]>", Tried: []string{"p", "publish"}, Description: "Give this port an HTTPS URL once it runs; repeat it"},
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
			"environment gives the sandbox its variables, secret files, repos and egress rules: a protected variable\n" +
			"arrives as a kph_… placeholder that the egress proxy swaps for the value only where it is bound.\n\n" +
			"Give --env <env> more than once for several environments, in order (up to 10): where two set the same\n" +
			"variable, secret file or repo path, the later one wins, and the K=V variables win over them all. Their\n" +
			"egress rules add up. kantel env attach and kantel env detach change a sandbox's environments later.\n\n" +
			"--disk sizes a microVM's disk apart from its vCPUs and memory (kantel new --size large --disk 60). A\n" +
			"sandbox made from a snapshot has the snapshot's disk; with --disk, that disk grown to --disk GB once it\n" +
			"runs (kantel new --from monorepo-dev --vcpus 16 --memory 32 --disk 100). It is never smaller than the\n" +
			"snapshot's, and one that holds its sandbox's memory keeps its disk as it is.\n\n" +
			"--size takes one of the named sizes the hosts offer; kantel sizes lists them, and the most --vcpus and\n" +
			"--memory may ask for. --vcpus and --memory size a microVM beyond the named sizes (kantel new --vcpus 8\n" +
			"--memory 16), within what a host offers; with one of them, the other is the default size's, or the nearest\n" +
			"to it that goes with the one given. A large monorepo's type-check needs about 16 GB, and its tests about 32.\n\n" +
			"--from with --size, or --vcpus and --memory, starts a snapshot of the disk alone (the default for kantel\n" +
			"snapshot save) on that machine: kantel new --from monorepo-ci --vcpus 8 --memory 16. A snapshot that\n" +
			"holds its sandbox's memory (saved with --memory) has that sandbox's machine, and Kantel refuses another.\n" +
			"Without them, a sandbox from a snapshot is the machine the snapshot was taken of.\n\n" +
			"--template makes a microVM from one of the account's templates: its image, vCPUs and memory, variables,\n" +
			"setup and egress rules. --size, or --vcpus and --memory, gives it another machine; its --env variables and\n" +
			"environments win over the template's variables. It can't go with --from, as a sandbox is made from a\n" +
			"snapshot or a template, nor with what is an isolate's: --type isolate, --auto-upgrade, --auto-upgrade-from.\n\n" +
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
			{What: "One from a template, where the deployment has them on", Line: "kantel new --template web-dev"},
			{What: "One with two environments, where npm wins over backend", Line: "kantel new --env backend --env npm"},
		},
		Run: runNew,
	}
}

// hostedPort is --port's port[:public].
func hostedPort(value string) (api.ExposePortBody, error) {
	port, public, _ := strings.Cut(value, ":")
	n, ok := portNumber(port)
	if !ok || (public != "" && public != "public") {
		return api.ExposePortBody{}, cli.Usage(`--port takes a port, or port:public, not "` + value + `" (--on names the host to run it on)`)
	}
	body := api.ExposePortBody{Port: n}
	if public == "public" {
		body.Public = api.Ptr(true)
	}
	return body, nil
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

func runNew(c *cli.Context) error {
	n, err := newSandboxOf(c)
	if err != nil {
		return err
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	hosts := &api.GetSandboxShapesQuery{Account: n.body.Account, Host: n.body.Host, Pool: n.body.Pool, HostLabel: n.body.HostLabels}
	if err := wholeShape(c.Ctx, client, hosts, n.body.Resources); err != nil {
		return err
	}
	beside := extrasOf(c)
	defer beside.drop()
	called := hintsName(c, beside, client, n.body.Account, n.body.Name)
	var raw json.RawMessage
	sandbox, err := n.create(c, client, &raw)
	if err != nil {
		return err
	}
	ref := called(*sandbox)
	return reportNew(c, sandbox, ref, raw, exposeNew(c, client, sandbox, ref, n.ports))
}

// newSandbox is what kantel new was asked for.
type newSandbox struct {
	body api.CreateSandboxBody
	// auto: no type was asked for, and nothing else says which, so Kantel picks it as it places the sandbox: a microVM
	// where a host it may go on offers one, or an isolate.
	auto bool
	// ports are given URLs once it runs.
	ports []api.ExposePortBody
}

// newSandboxOf is what kantel new's flags ask for, or a usage error where one is wrong or two don't go together.
func newSandboxOf(c *cli.Context) (*newSandbox, error) {
	n := &newSandbox{body: api.CreateSandboxBody{Name: StrPtr(c, "name"), Image: StrPtr(c, "image"), From: StrPtr(c, "from"),
		Template: StrPtr(c, "template"), Host: StrPtr(c, "on"), Pool: StrPtr(c, "pool"), Wait: api.Ptr(!c.Bool("no-wait"))}}
	for _, h := range append(c.List("port"), c.List("host")...) {
		port, err := hostedPort(h)
		if err != nil {
			return nil, err
		}
		n.ports = append(n.ports, port)
	}
	body := &n.body
	into := StrPtr(c, "auto-upgrade-from")
	upgrades := c.Bool("auto-upgrade") || into != nil
	if err := newMachine(c, body, upgrades); err != nil {
		return nil, err
	}
	if len(n.ports) > 0 && c.Bool("no-wait") {
		return nil, cli.Usage("--port needs the sandbox running")
	}
	if upgrades {
		if body.Type != nil && *body.Type == api.NewSandboxTypeMicrovm {
			return nil, cli.Usage("--auto-upgrade is an isolate's: a microVM is one already")
		}
		body.AutoUpgrade = api.Ptr(true)
		body.AutoUpgradeFrom = into
	}
	if onLost, ok := c.Str("on-host-lost"); ok {
		if onLost != "recreate" && onLost != "lost" {
			return nil, cli.Usage(fmt.Sprintf("--on-host-lost takes recreate or lost, not %q", onLost))
		}
		body.OnHostLost = api.Ptr(api.SandboxOnHostLost(onLost))
	}
	if err := newSettings(c, body); err != nil {
		return nil, err
	}
	// From a snapshot, its type is the snapshot's, which Kantel knows. A size or an image is a microVM's alone, so one is
	// meant.
	if body.Type == nil && body.From == nil && !upgrades {
		n.auto = body.Resources == nil && body.Size == nil && body.Image == nil
		body.Type = api.Ptr(api.NewSandboxTypeMicrovm)
		if n.auto {
			body.Type = api.Ptr(api.NewSandboxTypeAuto)
		}
	}
	return n, nil
}

// halfOfAnother refuses one of --vcpus and --memory for a sandbox made from something with a machine of its own: the other
// would be thought to be that machine's, not the default's.
var halfOfAnother = cli.Usage("a snapshot or a template has a machine of its own: give both --vcpus and --memory for another, " +
	"such as --vcpus 8 --memory 16")

// newMachine puts the type and the size asked for in body.
func newMachine(c *cli.Context, body *api.CreateSandboxBody, upgrades bool) error {
	typ, hasType := c.Str("type")
	if hasType {
		if _, err := Choice(typ, "--type", "isolate", "microvm"); err != nil {
			return err
		}
		body.Type = api.Ptr(api.NewSandboxType(typ))
	}
	if body.Template != nil {
		// As Kantel refuses them, before it is asked.
		switch {
		case body.From != nil:
			return cli.Usage("give --template or --from, not both")
		case body.Image != nil:
			return cli.Usage("a template names its own image: leave out --image")
		case typ == "isolate":
			return cli.Usage("--template makes a microVM, not an isolate")
		case upgrades:
			return cli.Usage("--auto-upgrade is an isolate's: --template makes a microVM")
		}
		body.Type = api.Ptr(api.NewSandboxTypeMicrovm)
	}
	var err error
	if body.Size, body.Resources, err = shapeOf(c); err != nil || body.Resources == nil {
		return err
	}
	// An isolate was asked for by name, or with --auto-upgrade, which only an isolate does.
	if typ != "isolate" && (!upgrades || body.From != nil) {
		if halfShape(body.Resources) && (body.From != nil || body.Template != nil) {
			return halfOfAnother
		}
		return nil
	}
	if body.Resources.DiskGb != nil {
		return cli.Usage("--disk is a microVM's: an isolate has no disk of its own")
	}
	return cli.Usage("--vcpus and --memory are a microVM's, not an isolate's")
}

// newSettings puts in body what a sandbox of either type may be given: its environments and variables, when it stops, its
// labels, and the account it is made in.
func newSettings(c *cli.Context, body *api.CreateSandboxBody) error {
	// A variable has an =; an environment's name or ID never does.
	var vars, environments []string
	for _, e := range c.List("env") {
		if strings.Contains(e, "=") {
			vars = append(vars, e)
		} else {
			environments = append(environments, e)
		}
	}
	startWith(body, environments)
	var err error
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
	body.Account, err = AccountPtr(c)
	return err
}

// create makes the sandbox, asking a Kantel too old to pick its type what the hosts offer first.
func (n *newSandbox) create(c *cli.Context, client *api.Client, raw *json.RawMessage) (*api.Sandbox, error) {
	body, auto := n.body, n.auto
	var sandbox *api.Sandbox
	err := c.Spin(n.doing(), func() error {
		var err error
		sandbox, err = client.CreateSandbox(c.Ctx, body, api.Raw(raw))
		if auto && refusesAuto(err) {
			if body.Type, err = typeOffered(c, client, body); err != nil {
				return err
			}
			auto = body.Type != nil
			sandbox, err = client.CreateSandbox(c.Ctx, body, api.Raw(raw))
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	if auto && sandbox.Type == api.SandboxTypeIsolate {
		c.Note("No host this sandbox may use offers microVMs now, so it is an isolate. --type microvm makes a microVM or fails.")
	}
	return sandbox, nil
}

// doing is what the spinner says while the sandbox is made.
func (n *newSandbox) doing() string {
	what := "a sandbox"
	switch Deref(n.body.Type) {
	case "microvm":
		what = "a microVM"
	case "isolate":
		what = "an isolate"
	}
	if !*n.body.Wait {
		return "Creating " + what + "…"
	}
	if n.body.From != nil {
		what += " from " + *n.body.From
	} else if n.body.Template != nil {
		what += " from template " + *n.body.Template
	}
	return "Starting " + what + "…"
}

// newPorts is what became of a new sandbox's ports.
type newPorts struct {
	exposed []api.ExposedPort
	// err is the first failure, and again the commands that try each that failed again.
	err   error
	again []string
}

// exposeNew gives each of a new sandbox's ports its URL; ref is what to call the sandbox in a command. One in error has
// said so already, and its ports are left.
func exposeNew(c *cli.Context, client *api.Client, sandbox *api.Sandbox, ref string, ports []api.ExposePortBody) newPorts {
	var done newPorts
	if sandbox.State == api.SandboxStateError || len(ports) == 0 {
		return done
	}
	type outcome struct {
		port *api.ExposedPort
		err  error
	}
	outcomes := make([]outcome, len(ports))
	if sandbox.State != api.SandboxStateRunning {
		err := cli.Fail(fmt.Sprintf("%s is still %s, so its ports have no URLs yet", sandbox.ID, sandbox.State))
		for i := range outcomes {
			outcomes[i].err = err
		}
	} else if len(ports) == 1 || hasDuplicatePort(ports) {
		for i, p := range ports {
			outcomes[i].port, outcomes[i].err = client.ExposePort(c.Ctx, sandbox.ID, p)
		}
	} else {
		var wg sync.WaitGroup
		sem := make(chan struct{}, transferConcurrency)
		for i, p := range ports {
			wg.Add(1)
			go func() {
				defer wg.Done()
				sem <- struct{}{}
				defer func() { <-sem }()
				outcomes[i].port, outcomes[i].err = client.ExposePort(c.Ctx, sandbox.ID, p)
			}()
		}
		wg.Wait()
	}
	for i, p := range ports {
		if outcomes[i].err == nil {
			done.exposed = append(done.exposed, *outcomes[i].port)
			continue
		}
		if done.err == nil {
			done.err = outcomes[i].err
		}
		command := fmt.Sprintf("kantel port expose %s %d", ref, p.Port)
		if p.Public != nil {
			command += " --public"
		}
		done.again = append(done.again, command)
	}
	return done
}

func hasDuplicatePort(ports []api.ExposePortBody) bool {
	seen := make(map[int64]struct{}, len(ports))
	for _, p := range ports {
		if _, ok := seen[p.Port]; ok {
			return true
		}
		seen[p.Port] = struct{}{}
	}
	return false
}

// reportNew prints a new sandbox, called ref in the commands to go on with, and its ports' URLs. The sandbox is there
// whatever became of its ports, so it is printed first, then the first failure and how to try each again.
func reportNew(c *cli.Context, sandbox *api.Sandbox, ref string, raw json.RawMessage, ports newPorts) error {
	var value any = sandbox
	if len(ports.exposed) > 0 {
		// The sandbox with its ports' URLs beside it.
		var merged map[string]any
		_ = json.Unmarshal(raw, &merged)
		merged["hostedPorts"] = ports.exposed
		value, raw = merged, nil
	}
	c.Emit(raw, value, func() string { return newText(c, *sandbox, ref, ports.exposed) })
	if ports.err != nil {
		return &cli.Hinted{Err: ports.err, Hint: sandbox.ID + " is made, without a URL for every port. Try again with: " +
			strings.Join(ports.again, "; ")}
	}
	if sandbox.State == api.SandboxStateError {
		return cli.ExitCode(cli.ExitFailed)
	}
	return nil
}

// newText is a new sandbox as a person reads it: what it is, its ports' URLs, and the commands to go on with, which call
// it ref.
func newText(c *cli.Context, sandbox api.Sandbox, ref string, ports []api.ExposedPort) string {
	s := c.Style
	what := fmt.Sprintf("%s (%s): %s, %s.", s.Paint(cli.Bold, sandbox.ID), sandbox.Name, machineOf(sandbox), s.State(StateOf(sandbox)))
	if sandbox.State == api.SandboxStateError {
		return "Couldn't start " + what + "\n" + whatNext(c, sandbox)
	}
	tick := ""
	if s.On {
		tick = s.Paint(cli.Green, "✓") + " "
	}
	lines := []string{tick + "Created " + what}
	// Each line's text starts in the same column.
	line := func(label, text string) {
		lines = append(lines, "  "+s.Paint(cli.Dim, label)+strings.Repeat(" ", max(1, 16-len(label)))+text)
	}
	if text := startupText(sandbox); text != "" {
		line("Started in:", text)
	}
	for _, p := range ports {
		line(fmt.Sprintf("Port %d:", p.Port), p.URL)
	}
	line("Run a command:", "kantel exec "+ref+" -- echo hello")
	line("Open a shell:", "kantel ssh "+ref)
	if sandbox.Type == api.SandboxTypeIsolate {
		line("Need more?", "An isolate has no Docker, git or package manager: kantel upgrade "+ref+" makes it a microVM")
	}
	if left := stopsIn(sandbox, now(c)); left > 0 {
		when := stopsText(sandbox, now(c))
		// One that has longer was given it by whoever made it, and 4h would be less.
		if left < 4*time.Hour {
			when += "; to keep it on: kantel extend " + ref + " 4h, or never"
		}
		line("Auto-stop:", when)
	}
	line("Stop it:", "kantel stop "+ref)
	return strings.Join(lines, "\n")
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

func forkCommand() *cli.Command {
	return &cli.Command{
		Name: "fork", Summary: "Copy a sandbox into new ones", Args: SandboxArg,
		Meant: cli.StrayIs("name"),
		Flags: []cli.Flag{
			{Name: "count", Type: cli.String, Value: "<n>", Description: "How many copies (default 1)"},
			{Name: "name", Type: cli.String, Value: "<name>", Tried: []string{"n"}, Description: "The copies' name"},
			{Name: "snapshot", Type: cli.String, Value: "<id>", Description: "Copy this snapshot of it; default its newest"},
			noWaitFlag,
		},
		Examples: []cli.Example{{What: "Three copies of a sandbox as it is now", Line: "kantel fork web --count 3"}},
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
	}
}
