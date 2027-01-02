package kantel

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"math/big"
	"slices"
	"strconv"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// toFixed is x to digits places as JavaScript's toFixed has it: of the two nearest, the larger on a tie, from x's
// exact value (where Go's %.1f rounds a tie to even).
func toFixed(x float64, digits int) string {
	if math.IsNaN(x) || math.IsInf(x, 0) {
		return strconv.FormatFloat(x, 'f', -1, 64)
	}
	sign := ""
	if x < 0 {
		sign, x = "-", -x
	}
	scaled := new(big.Float).SetPrec(256).SetFloat64(x)
	scaled.Mul(scaled, new(big.Float).SetPrec(256).SetInt(new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(digits)), nil)))
	scaled.Add(scaled, big.NewFloat(0.5))
	n, _ := scaled.Int(nil)
	text := n.String()
	if digits == 0 {
		return sign + text
	}
	if len(text) <= digits {
		text = strings.Repeat("0", digits-len(text)+1) + text
	}
	out := text[:len(text)-digits] + "." + text[len(text)-digits:]
	if strings.Trim(out, "0.") == "" {
		sign = ""
	}
	return sign + out
}

// hostMemoryFields is a host's memory for kantel hosts info: what sandboxes were given and count for against what it
// has for them, what they use, and the machine's own figures.
func hostMemoryFields(m *api.HostMemory) []cli.Field {
	if m == nil {
		return nil
	}
	gb := func(mib int64) string { return toFixed(float64(mib)/1024, 1) + " GB" }
	share := func(mib int64) string {
		if m.CapacityMiB == 0 {
			return ""
		}
		return fmt.Sprintf(" (%d%%)", int64(math.Round(float64(mib)/float64(m.CapacityMiB)*100)))
	}
	ratio := strconv.FormatFloat(m.MaxRatio, 'f', -1, 64)
	mode := "by reservation, at most " + ratio + "x"
	if m.Mode == api.HostMemoryModeUsed {
		mode = "by use (over-commit, experimental), at most " + ratio + "x given"
	}
	return []cli.Field{
		{"memory", fmt.Sprintf("%s for sandboxes of %s, %s kept for the host", gb(m.CapacityMiB), gb(m.TotalMiB), gb(m.ReserveMiB))},
		{"admits", mode},
		{"reserved", gb(m.ReservedMiB) + share(m.ReservedMiB)},
		{"committed", gb(m.CommittedMiB) + share(m.CommittedMiB)},
		{"guest used", gb(m.GuestUsedMiB)},
		{"resident", gb(m.ResidentMiB)},
		{"available", fmt.Sprintf("%s, swap %s, pressure %s%% some, %s%% full", gb(m.AvailableMiB), gb(m.SwapUsedMiB),
			toFixed(m.PressureSome, 1), toFixed(m.PressureFull, 1))},
		{"memory state", string(m.State)},
	}
}

// describeHost is one of an account's own hosts, for kantel hosts info.
func describeHost(c *cli.Context, h api.Host) string {
	var labels []string
	for _, k := range sortedKeys(h.Labels) {
		labels = append(labels, k+"="+h.Labels[k])
	}
	var machine []string
	if h.OS != nil && *h.OS != "" {
		machine = append(machine, *h.OS)
	}
	if h.Arch != nil && *h.Arch != "" {
		machine = append(machine, string(*h.Arch))
	}
	tiers := make([]string, len(h.Tiers))
	for i, t := range h.Tiers {
		tiers[i] = string(t)
	}
	kvm := "no"
	if h.KVM {
		kvm = "yes"
	}
	lastSeen := ""
	if h.LastSeenAt != nil {
		lastSeen = cli.Ago(*h.LastSeenAt, now(c))
	}
	drained := ""
	if h.State == api.HostStateDraining && h.DrainedAt != nil {
		drained = cli.Timestamp(*h.DrainedAt) + " (" + cli.Ago(*h.DrainedAt, now(c)) + ")"
	}
	rows := []cli.Field{
		{"id", h.ID},
		{"name", h.Name},
		{"state", c.Style.State(string(h.State))},
		{"drained", drained},
		{"account", Deref(h.AccountID)},
		{"pool", Deref(h.PoolID)},
		{"version", Deref(h.Version)},
		{"machine", strings.Join(machine, "/")},
		{"tiers", strings.Join(tiers, ", ")},
		{"kvm", kvm},
		{"capacity", machineText(h.Capacity.VCPUs, h.Capacity.MemoryMb, h.Capacity.DiskGb)},
		{"sandboxes", fmt.Sprint(h.Allocated.Sandboxes)},
	}
	rows = append(rows, hostMemoryFields(h.Memory)...)
	rows = append(rows,
		cli.Field{"labels", strings.Join(labels, ", ")},
		cli.Field{"joined", cli.Timestamp(h.JoinedAt)},
		cli.Field{"last seen", lastSeen},
	)
	return cli.Fields(c.Style, rows)
}

// poolID is a pool's ID from its ID or name: a name is looked up in the account acted in, which the API does itself
// only for the caller's own account.
func poolID(c *cli.Context, client *api.Client, ref string) (string, error) {
	account, err := AccountPtr(c)
	if err != nil || account == nil || strings.HasPrefix(ref, "pool_") {
		return ref, err
	}
	pools, err := client.ListAccountPools(c.Ctx, &api.ListAccountPoolsQuery{Account: account})
	if err != nil {
		return "", err
	}
	for _, p := range pools.Items {
		if p.Name == ref {
			return p.ID, nil
		}
	}
	return "", cli.Fail("no pool named " + ref + " in account " + *account + ": kantel pools list")
}

// hostID is a host's ID from its name or ID, among the account's own hosts and, for a super-admin, the deployment's:
// the API takes an ID alone, but for a create.
func hostID(c *cli.Context, client *api.Client, ref string) (string, error) {
	if strings.HasPrefix(ref, "host_") {
		return ref, nil
	}
	account, err := AccountPtr(c)
	if err != nil {
		return "", err
	}
	var found []api.Host
	named := func(hosts *api.HostList, err error) error {
		var refused *api.Error
		if errors.As(err, &refused) && (refused.Code == "forbidden" || refused.Code == "not_supported" || refused.Code == "not_found") {
			// Not theirs to list, or no account has hosts here, or this Kantel has no hosts at all.
			return nil
		}
		if err != nil {
			return err
		}
		for _, h := range hosts.Items {
			if (h.ID == ref || h.Name == ref) && !slices.ContainsFunc(found, func(f api.Host) bool { return f.ID == h.ID }) {
				found = append(found, h)
			}
		}
		return nil
	}
	if err := named(client.ListAccountHosts(c.Ctx, &api.ListAccountHostsQuery{Account: account})); err != nil {
		return "", err
	}
	if err := named(client.ListHosts(c.Ctx)); err != nil {
		return "", err
	}
	// A removed host is still listed, by the name its replacement may have taken.
	if slices.ContainsFunc(found, func(h api.Host) bool { return h.State != api.HostStateRevoked }) {
		found = slices.DeleteFunc(found, func(h api.Host) bool { return h.State == api.HostStateRevoked })
	}
	ids := make([]string, len(found))
	for i, h := range found {
		ids[i] = h.ID
	}
	switch len(ids) {
	case 0:
		return "", cli.Fail(`there is no host called "` + ref + `" that you can see: kantel hosts list shows your own`)
	case 1:
		return ids[0], nil
	}
	return "", cli.Fail(fmt.Sprintf("%d hosts are called %s: give one's ID (%s)", len(ids), ref, strings.Join(ids, ", ")))
}

// hostArg is a command's one argument, a host's ID or name.
var hostArg = []cli.Arg{{Name: "host"}}

// hostCommand runs a call that answers a host on the one its first argument names, and prints it.
func hostCommand(c *cli.Context, call func(client *api.Client, id string, raw *json.RawMessage) (*api.Host, error),
	human func(api.Host) string) error {
	client, err := Client(c)
	if err != nil {
		return err
	}
	id, err := hostID(c, client, c.Arg(0))
	if err != nil {
		return err
	}
	var raw json.RawMessage
	host, err := call(client, id, &raw)
	if err != nil {
		return err
	}
	c.Emit(raw, host, func() string { return human(*host) })
	return nil
}

// poolTable is pools as a table.
func poolTable(c *cli.Context, pools []api.Pool) string {
	var rows [][]string
	for _, p := range pools {
		def, sync := "", ""
		if p.Default {
			def = "yes"
		}
		if p.Sync {
			sync = "on"
		}
		vcpus := ""
		if p.VCPUsPerCPU != nil {
			vcpus = strconv.FormatFloat(*p.VCPUsPerCPU, 'f', -1, 64)
		}
		rows = append(rows, []string{p.ID, p.Name, def, sync, string(p.Placement), vcpus, fmt.Sprint(p.Hosts)})
	}
	return cli.Table(c.Style, []string{"ID", "NAME", "DEFAULT", "SYNC", "PLACEMENT", "VCPUS/CPU", "HOSTS"}, rows)
}

// poolCommand runs a call that answers a pool on the pool its first argument names, and prints it.
func poolCommand(c *cli.Context, call func(client *api.Client, id string, raw *json.RawMessage) (*api.Pool, error),
	human func(api.Pool) string) error {
	client, err := Client(c)
	if err != nil {
		return err
	}
	id, err := poolID(c, client, c.Arg(0))
	if err != nil {
		return err
	}
	var raw json.RawMessage
	pool, err := call(client, id, &raw)
	if err != nil {
		return err
	}
	c.Emit(raw, pool, func() string { return human(*pool) })
	return nil
}

// ownHosts is the "Your own hosts (experimental)" section.
func ownHosts() cli.Section {
	return cli.Section{Title: "Your own hosts (experimental)", Commands: []*cli.Command{
		hostsAddCommand(),
		hostsListCommand(),
		hostsInfoCommand(),
		hostsDrainCommand(),
		hostsMoveCommand(),
		hostsRmCommand(),
		poolsListCommand(),
		poolsAddCommand(),
		poolsRenameCommand(),
		poolsDefaultCommand(),
		poolsSyncCommand(),
		poolsPlacementCommand(),
		poolsVcpusCommand(),
		poolsRmCommand(),
	}}
}

func hostsAddCommand() *cli.Command {
	return &cli.Command{
		Name: "hosts add", Summary: "Add a Linux machine of your own: only your account's sandboxes will run on it",
		Args: []cli.Arg{{Name: "name", Optional: true}},
		Flags: []cli.Flag{
			{Name: "label", Type: cli.String, Multiple: true, Value: "<K=V>", Description: "A label for the host; repeat it"},
			{Name: "pool", Type: cli.String, Value: "<pool>", Description: "The pool it joins, an ID or name; default the account's default pool"},
			{Name: "expires", Type: cli.String, Value: "<time>", Description: "How long the token lasts, " + cli.TimeUnits + ": 5m to 7d (default 60)"},
		},
		Details: "It prints a one-line command to run on the machine, as root. kantel-host installs, dials out to\n" +
			"Kantel and keeps that connection open: the machine needs no inbound port and may sit behind NAT.\n" +
			"The host joins the account you act in (your personal account, or --account <org>); from then on that\n" +
			"account's new sandboxes go on its own hosts, and no other account's ever do. The deployment must\n" +
			"have account hosts turned on (KANTEL_ACCOUNT_HOSTS=experimental).",
		Run: func(c *cli.Context) error {
			labels, err := Pairs(c.List("label"), "--label")
			if err != nil {
				return err
			}
			expires, err := Minutes(c, "expires", 5)
			if err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			account, err := AccountPtr(c)
			if err != nil {
				return err
			}
			var name, pool *string
			if n, ok := c.Optional(0); ok {
				name = &n
			}
			if p, ok := c.Str("pool"); ok {
				id, err := poolID(c, client, p)
				if err != nil {
					return err
				}
				pool = &id
			}
			var raw json.RawMessage
			token, err := client.CreateAccountJoinToken(c.Ctx, api.CreateAccountJoinTokenBody{
				Account: account, Name: name, Labels: labels, Pool: pool, ExpiresInMinutes: expires,
			}, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, token, func() string {
				return strings.Join([]string{
					"Run this on the machine, as root, before " + cli.Timestamp(token.ExpiresAt) + ":",
					"",
					"  " + token.Command,
					"",
					"It joins account " + token.AccountID + "; the token works once. Then: kantel hosts list",
				}, "\n")
			})
			return nil
		},
	}
}

func hostsListCommand() *cli.Command {
	return &cli.Command{
		Name: "hosts list", Summary: "The hosts added to your account",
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
			hosts, err := client.ListAccountHosts(c.Ctx, &api.ListAccountHostsQuery{Account: account}, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, hosts, func() string {
				if len(hosts.Items) == 0 {
					return "No hosts of your own. Add one with: kantel hosts add"
				}
				var rows [][]string
				for _, h := range hosts.Items {
					tiers := make([]string, len(h.Tiers))
					for i, t := range h.Tiers {
						tiers[i] = string(t)
					}
					seen := ""
					if h.LastSeenAt != nil {
						seen = cli.Ago(*h.LastSeenAt, now(c))
					}
					state := string(h.State)
					if h.State == api.HostStateDraining && h.DrainedAt != nil {
						state = fmt.Sprintf("%s (%s)", h.State, cli.Ago(*h.DrainedAt, now(c)))
					}
					rows = append(rows, []string{h.ID, h.Name, c.Style.State(state), strings.Join(tiers, ","),
						fmt.Sprint(h.Allocated.Sandboxes), seen})
				}
				return cli.Table(c.Style, []string{"ID", "NAME", "STATE", "TIERS", "SANDBOXES", "LAST SEEN"}, rows)
			})
			return nil
		},
	}
}

func hostsInfoCommand() *cli.Command {
	return &cli.Command{
		Name: "hosts info", Summary: "One of your hosts", Args: hostArg,
		Run: func(c *cli.Context) error {
			return hostCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Host, error) {
				return client.GetAccountHost(c.Ctx, id, api.Raw(raw))
			}, func(h api.Host) string { return describeHost(c, h) })
		},
	}
}

func hostsDrainCommand() *cli.Command {
	return &cli.Command{
		Name: "hosts drain", Summary: "Stop placing new sandboxes on one of your hosts (--off to take them again)", Args: hostArg,
		Flags: []cli.Flag{{Name: "off", Type: cli.Bool, Description: "Take new sandboxes again"}},
		Run: func(c *cli.Context) error {
			return hostCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Host, error) {
				return client.UpdateAccountHost(c.Ctx, id, api.UpdateHostBody{Draining: api.Ptr(!c.Bool("off"))}, api.Raw(raw))
			}, func(h api.Host) string { return fmt.Sprintf("%s (%s) is %s.", h.ID, h.Name, h.State) })
		},
	}
}

func hostsMoveCommand() *cli.Command {
	return &cli.Command{
		Name: "hosts move", Summary: "Move one of your hosts to another of your pools: a drained host with no sandboxes",
		Args: []cli.Arg{{Name: "host"}, {Name: "pool"}},
		Details: "Drain it first (kantel hosts drain <host>) and let its sandboxes go; it stays draining in its new\n" +
			"pool until you take it out of the drain with kantel hosts drain <host> --off.",
		Run: func(c *cli.Context) error {
			return hostCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Host, error) {
				pool, err := poolID(c, client, c.Arg(1))
				if err != nil {
					return nil, err
				}
				return client.UpdateAccountHost(c.Ctx, id, api.UpdateHostBody{Pool: &pool}, api.Raw(raw))
			}, func(h api.Host) string {
				return fmt.Sprintf("%s (%s) is in %s; it is %s.", h.ID, h.Name, Deref(h.PoolID), h.State)
			})
		},
	}
}

func hostsRmCommand() *cli.Command {
	return &cli.Command{
		Name: "hosts rm", Summary: "Remove one of your hosts: revoke its credential and close its connection", Args: hostArg,
		Flags: []cli.Flag{yesFlag("remove it: it can't join again")},
		Details: "Its sandboxes keep their disks on the machine but can't be reached. To take kantel-host off the\n" +
			"machine too, run on it: sudo kantel-host uninstall",
		Run: func(c *cli.Context) error {
			refusal := cli.Usage(fmt.Sprintf("removing a host revokes its credential, and its sandboxes can't be reached. "+
				"To remove it, run: %s (or %s stops new sandboxes going there)",
				commandFor("kantel hosts rm", c.Args, "--yes"), commandFor("kantel hosts drain", c.Args)))
			if err := refusedUnasked(c, refusal); err != nil {
				return err
			}
			return hostCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Host, error) {
				if err := confirm(c, "Remove "+idAndName(id, c.Arg(0))+"? It can't join again, and its sandboxes can't be reached.", refusal); err != nil {
					return nil, err
				}
				return client.RemoveAccountHost(c.Ctx, id, api.Raw(raw))
			}, func(h api.Host) string { return fmt.Sprintf("Removed %s (%s); it is %s.", h.ID, h.Name, h.State) })
		},
	}
}

func poolsListCommand() *cli.Command {
	return &cli.Command{
		Name: "pools list", Summary: "Your account's pools: sets of its hosts, each host in one",
		Details: "A sandbox goes on a host of a pool, and a host joins the default pool unless its token names another.",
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
			pools, err := client.ListAccountPools(c.Ctx, &api.ListAccountPoolsQuery{Account: account}, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, pools, func() string { return poolTable(c, pools.Items) })
			return nil
		},
	}
}

func poolsAddCommand() *cli.Command {
	return &cli.Command{
		Name: "pools add", Summary: "Make an empty pool in your account", Args: []cli.Arg{{Name: "name"}},
		Details: "Put hosts in it with kantel hosts add --pool <name>, or kantel hosts move <host> <name>.",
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
			pool, err := client.CreateAccountPool(c.Ctx, api.CreateAccountPoolBody{Account: account, Name: c.Arg(0)}, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, pool, func() string { return fmt.Sprintf("Made pool %s (%s).", pool.Name, pool.ID) })
			return nil
		},
	}
}

func poolsRenameCommand() *cli.Command {
	return &cli.Command{
		Name: "pools rename", Summary: "Rename one of your pools", Args: []cli.Arg{{Name: "pool"}, {Name: "name"}},
		Run: func(c *cli.Context) error {
			name := c.Arg(1)
			return poolCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Pool, error) {
				return client.UpdateAccountPool(c.Ctx, id, api.UpdatePoolBody{Name: &name}, api.Raw(raw))
			}, func(p api.Pool) string { return fmt.Sprintf("%s is now %s.", p.ID, p.Name) })
		},
	}
}

func poolsDefaultCommand() *cli.Command {
	return &cli.Command{
		Name: "pools default", Summary: "Make one of your pools the default: where hosts join and sandboxes go, naming none",
		Args: []cli.Arg{{Name: "pool"}},
		Run: func(c *cli.Context) error {
			return poolCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Pool, error) {
				return client.UpdateAccountPool(c.Ctx, id, api.UpdatePoolBody{Default: api.Ptr(true)}, api.Raw(raw))
			}, func(p api.Pool) string { return fmt.Sprintf("%s (%s) is the default pool.", p.Name, p.ID) })
		},
	}
}

func poolsSyncCommand() *cli.Command {
	return &cli.Command{
		Name: "pools sync", Summary: "Turn one of your pools' sync on or off: its hosts that can join the pool's mesh",
		Args:    []cli.Arg{{Name: "pool"}, {Name: "on|off"}},
		Details: "The mesh is a WireGuard network between a pool's hosts alone. Off by default; turned off, its hosts leave it.",
		Run: func(c *cli.Context) error {
			var sync bool
			switch c.Arg(1) {
			case "on":
				sync = true
			case "off":
			default:
				return cli.Usage("sync is on or off, not " + c.Arg(1))
			}
			return poolCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Pool, error) {
				return client.UpdateAccountPool(c.Ctx, id, api.UpdatePoolBody{Sync: &sync}, api.Raw(raw))
			}, func(p api.Pool) string {
				if p.Sync {
					return fmt.Sprintf("%s (%s) syncs: its hosts join its mesh.", p.Name, p.ID)
				}
				return fmt.Sprintf("%s (%s) doesn't sync.", p.Name, p.ID)
			})
		},
	}
}

func poolsPlacementCommand() *cli.Command {
	return &cli.Command{
		Name: "pools placement", Summary: "Choose how one of your pools places sandboxes: warm (the default) or balanced",
		Args: []cli.Arg{{Name: "pool"}, {Name: "warm|balanced"}},
		Details: "warm prefers a host that already holds what a create needs (its sticky disks' newest versions, its " +
			"template's snapshot) until it is half full and a quarter fuller than the emptiest. balanced spreads sandboxes " +
			"evenly over the pool's hosts: such a host wins only over hosts as full as it. Choose balanced for work whose " +
			"time is set by the CPUs it shares more than by a warm cache.",
		Run: func(c *cli.Context) error {
			mode := api.UpdatePoolBodyPlacement(c.Arg(1))
			if mode != "warm" && mode != "balanced" {
				return cli.Usage("placement is warm or balanced, not " + c.Arg(1))
			}
			return poolCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Pool, error) {
				return client.UpdateAccountPool(c.Ctx, id, api.UpdatePoolBody{Placement: &mode}, api.Raw(raw))
			}, func(p api.Pool) string {
				if p.Placement == "balanced" {
					return fmt.Sprintf("%s (%s) balances its sandboxes evenly over its hosts.", p.Name, p.ID)
				}
				return fmt.Sprintf("%s (%s) prefers hosts that already hold what a sandbox needs.", p.Name, p.ID)
			})
		},
	}
}

func poolsVcpusCommand() *cli.Command {
	return &cli.Command{
		Name: "pools vcpus", Summary: "Cap the vCPUs each host in one of your pools may book for each of its CPUs, or remove the cap",
		Args: []cli.Arg{{Name: "pool"}, {Name: "vcpus-per-cpu|off"}},
		Details: "A microVM that would take a host past the cap goes on another host of the pool, or waits for room, as one " +
			"that doesn't fit its memory does: a GitHub runner's job waits for it. A host with no microVM booked always " +
			"takes one. 1 books no more vCPUs than a host has threads; from 0.25 to 16. Off by default: vCPUs then only " +
			"decide which host is emptiest.",
		Run: func(c *cli.Context) error {
			limit := api.Null[float64]()
			if c.Arg(1) != "off" {
				v, err := strconv.ParseFloat(c.Arg(1), 64)
				if err != nil || !(v >= 0.25 && v <= 16) {
					return cli.Usage("vcpus-per-cpu is a number from 0.25 to 16, or off, not " + c.Arg(1))
				}
				limit = api.Of(v)
			}
			return poolCommand(c, func(client *api.Client, id string, raw *json.RawMessage) (*api.Pool, error) {
				return client.UpdateAccountPool(c.Ctx, id, api.UpdatePoolBody{VCPUsPerCPU: limit}, api.Raw(raw))
			}, func(p api.Pool) string {
				if p.VCPUsPerCPU == nil {
					return fmt.Sprintf("%s (%s) has no vCPU cap.", p.Name, p.ID)
				}
				return fmt.Sprintf("%s (%s) books at most %s vCPUs for each CPU of a host.", p.Name, p.ID,
					strconv.FormatFloat(*p.VCPUsPerCPU, 'f', -1, 64))
			})
		},
	}
}

func poolsRmCommand() *cli.Command {
	return &cli.Command{
		Name: "pools rm", Summary: "Delete one of your pools: an empty one that isn't the default", Args: []cli.Arg{{Name: "pool"}},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			id, err := poolID(c, client, c.Arg(0))
			if err != nil {
				return err
			}
			if err := client.DeleteAccountPool(c.Ctx, id); err != nil {
				return err
			}
			c.Emit(nil, map[string]string{"deleted": id}, func() string { return "Deleted pool " + c.Arg(0) + "." })
			return nil
		},
	}
}
