package kantel

// What someone who knows docker, kubectl, fly or the like types first, and the kantel command for it. cli/guess.go says
// them, filled in with what was typed after the words.

import (
	"path"
	"slices"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// instead is Program.Instead: each word or pair of words, a pair by its group's own name, and what it most likely meant.
func instead() map[string][]cli.Guess {
	guesses := map[string][]cli.Guess{}
	// means has each of typed, separated by commas, mean the commands lines begin with.
	means := func(typed string, lines ...string) {
		for _, words := range strings.Split(typed, ", ") {
			for _, line := range lines {
				guesses[words] = append(guesses[words], cli.Guess{Line: line})
			}
		}
	}
	// offers is means for words that may be for several things, each said before its line.
	offers := func(typed string, lines ...cli.Guess) {
		for _, words := range strings.Split(typed, ", ") {
			guesses[words] = lines
		}
	}

	means("shell, connect, console, terminal, bash, sh, enter, ssh console", "ssh")
	offers("run", cli.Guess{What: "In a sandbox you have", Line: "exec"}, cli.Guess{What: "In a new one", Line: "new"})
	means("up, launch, spawn, make", "new")
	means("machine, machines, vm, vms, container, containers, instances", "list")
	means("inspect, describe, show, get sandbox", "info")
	offers("status", cli.Guess{What: "One sandbox", Line: "info"}, cli.Guess{What: "All that run", Line: "list"})
	means("top, stats, metrics", "usage")
	means("pause, suspend, hibernate, sleep", "stop --pause")
	means("unpause, unsuspend, wake, continue", "resume")
	means("halt, shutdown, down", "stop")
	means("destroy, remove, terminate", "delete")
	means("reboot", "restart")
	means("boot", "start")
	means("clone, duplicate", "fork")
	means("copy", "scp", "fork")
	means("timeout, ttl", "extend")

	means("commands, jobs, history", "ps")
	means("tail, watch, output", "logs")
	means("cp, upload, download", "scp")
	means("cat, files read", "files cat")
	means("files write, files upload, files create, files add", "files put")
	means("files download", "files get")

	means("port add, port create, port new, port open, port publish, port forward", "port expose")
	means("expose, publish, forward, port-forward, tunnel, url, open", "port expose")
	means("port rm, port remove, port close, unexpose", "port hide")
	means("env vars, env variables", "env show")
	means("vnc", "desktop")
	means("chrome, chromium", "browser")

	means("snapshot create, snapshot add, snapshot new, snapshot make", "snapshot take", "snapshot save")
	means("commit, save", "snapshot save")
	means("snapshot show, snapshot get, snapshot inspect, snapshot describe", "snapshot info")
	means("snapshot remove", "snapshot rm")
	means("snapshot restore, snapshot start, snapshot run, snapshot use, restore", "new --from")
	offers("image, images", cli.Guess{What: "Saved snapshots", Line: "snapshot list --saved"},
		cli.Guess{What: "Templates", Line: "template list"})

	means("env add", "env create", "env attach", "env set")
	means("env new, env make", "env create")
	means("env get, env info, env inspect, env describe", "env show")
	means("env remove", "env delete")
	means("env use", "env attach")
	means("var, vars, variable, variables, secret, secrets", "env")
	means("secret add, secrets add, secret create, secrets create, secret put, secrets put", "env set")

	// An egress rule is one sandbox's, an environment's or the account's: whoever types it has to say which.
	rules := func(typed, action string) {
		offers(typed, cli.Guess{What: "One sandbox", Line: "grant <sandbox> " + action},
			cli.Guess{What: "An environment's sandboxes", Line: "env grant <env> " + action},
			cli.Guess{What: "Every sandbox in the account", Line: "egress policy " + action})
	}
	rules("allow, egress allow, egress add, rule allow, rules allow, rule add, rules add", "allow")
	rules("deny, block, egress deny, egress block, rule deny, rules deny", "deny")
	offers("rule, rules, egress rule, egress rules, firewall", cli.Guess{What: "One sandbox", Line: "grant"},
		cli.Guess{What: "An environment's sandboxes", Line: "env grant"},
		cli.Guess{What: "Every sandbox in the account", Line: "egress policy <allow|deny> <domain…>"})
	means("egress grant, grant add", "grant")
	means("egress set", "egress policy set")
	offers("egress list, egress ls, egress show", cli.Guess{What: "One sandbox", Line: "egress"},
		cli.Guess{What: "An environment", Line: "env show"}, cli.Guess{What: "The account", Line: "egress policy"})

	means("auth, signin, sign-in, signup, auth login", "login")
	means("signout, sign-out, auth logout", "logout")
	means("me, user, auth status, auth whoami", "whoami")
	means("account, accounts, team, teams, workspace, workspaces, context", "org")
	offers("config", cli.Guess{What: "Which Kantel", Line: "login --url <url>"},
		cli.Guess{What: "Which account", Line: "org use <account>"})
	means("org switch, org select", "org use")
	means("org new, org add", "org create")
	means("org member, org members", "member list")
	means("org invite, member add, member invite, member create, invite new, invite add, invite send", "invite create")
	means("invite accept, invite join", "org join")
	means("invite rm, invite remove", "invite revoke")
	means("billing, cost, costs, limits, quota", "org usage")
	means("apikey, apikeys, api-key, api-keys", "key")
	means("key new, key add", "key create")
	means("key rm, key remove", "key revoke")
	means("token new, token add", "token create")
	means("token rm, token remove", "token revoke")

	means("webhook add, webhook new", "webhook create")
	means("webhook remove", "webhook rm")
	means("telemetry show, telemetry status", "telemetry get")
	means("telemetry add", "telemetry set")
	means("audit, activity", "events")
	means("hosts new, hosts create, hosts join", "hosts add")
	means("hosts show, hosts get, hosts inspect, hosts describe", "hosts info")
	means("hosts remove", "hosts rm")
	means("node, nodes", "hosts")
	means("pools new, pools create", "pools add")
	means("pools remove", "pools rm")

	means("setup, skill, skills, agent install, agent add, agent init, mcp install, mcp add", "agent setup")
	means("self-update, selfupdate", "update")
	return guesses
}

// terminalMeant is the Meant of exec and ssh for docker's and kubectl's -it: kantel ssh is what gives a terminal, and exec
// runs a command without one.
func terminalMeant(c *cli.Context) []cli.Guess {
	asked := c.Untaken()
	terminal := false
	for _, flag := range asked {
		if !slices.Contains([]string{"i", "t", "it", "ti", "interactive", "tty", "stdin"}, flag) {
			return nil
		}
		terminal = terminal || strings.Contains(flag, "t") && flag != "interactive" && flag != "stdin"
	}
	if len(asked) == 0 {
		return nil
	}
	if len(c.Args) == 0 {
		return []cli.Guess{{Line: "kantel ssh <sandbox>"}}
	}
	sandbox, command := c.Args[0], slices.Concat(c.Args[1:], c.Rest)
	shells := []string{"sh", "bash", "zsh", "fish", "ash"}
	shell := len(command) == 0 || len(command) == 1 && slices.Contains(shells, path.Base(command[0]))
	ssh := cli.Guess{What: "A terminal there", Line: c.Line("ssh", sandbox)}
	if terminal && shell {
		return []cli.Guess{ssh}
	}
	if len(command) == 0 {
		return nil
	}
	run := cli.Guess{What: "The command alone", Line: c.Line(slices.Concat([]string{"exec", sandbox, "--"}, command)...)}
	if !terminal {
		return []cli.Guess{{Line: c.Line(slices.Concat([]string{"exec", sandbox, "--stdin", "--"}, command)...)}}
	}
	return []cli.Guess{ssh, run}
}

// scpMeant is the Meant of kantel scp for a file copied out with nowhere said to put it: here.
func scpMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) != 1 || !strings.Contains(c.Args[0], ":") || len(c.Untaken()) > 0 {
		return nil
	}
	return []cli.Guess{{Line: c.Line("scp", c.Args[0], ".")}}
}

// eachByName is the Meant of a command for several sandboxes that has no --all.
func eachByName(c *cli.Context) []cli.Guess {
	if !slices.Equal(c.Untaken(), []string{"all"}) && !slices.Equal(c.Untaken(), []string{"a"}) {
		return nil
	}
	return []cli.Guess{{What: "Name each one", Line: "kantel " + c.Command.Name + " <sandbox…>"},
		{What: "See which there are", Line: c.Line("list", "--all")}}
}

// newMeant is the Meant of kantel new, which takes no argument: a name, or the snapshot to start from.
func newMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) == 1 && strings.HasPrefix(c.Args[0], "snap_") {
		return cli.StrayIs("from")(c)
	}
	if len(c.Args) == 1 && isSandboxID(c.Args[0]) {
		return nil
	}
	return cli.StrayIs("name")(c)
}

// psMeant is the Meant of kantel ps, which lists one sandbox's commands where docker ps lists the containers.
func psMeant(c *cli.Context) []cli.Guess {
	all := false
	for _, flag := range c.Untaken() {
		if flag != "a" && flag != "all" {
			return nil
		}
		all = true
	}
	if all && len(c.Args) == 1 {
		return []cli.Guess{{Line: c.Line("ps", c.Args[0])}}
	}
	if len(c.Args) > 0 {
		return nil
	}
	list := []string{"list"}
	if all {
		list = append(list, "--all")
	}
	return []cli.Guess{{What: "The sandboxes", Line: c.Line(list...)}, {What: "One's commands", Line: "kantel ps <sandbox>"}}
}

// killMeant is the Meant of kantel kill, which ends a command where docker kill ends a container.
func killMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) != 1 || len(c.Untaken()) > 0 {
		return nil
	}
	return []cli.Guess{{What: "Stop the sandbox", Line: c.Line("stop", c.Args[0])},
		{What: "See its commands", Line: c.Line("ps", c.Args[0])}}
}

// upgradeMeant is the Meant of kantel upgrade, which is an isolate's, where others' upgrade is of the program itself.
func upgradeMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) > 0 || len(c.Untaken()) > 0 {
		return nil
	}
	return []cli.Guess{{What: "This program", Line: "kantel update"},
		{What: "An isolate, to a microVM", Line: "kantel upgrade <sandbox>"}}
}

// egressMeant is the Meant of kantel egress for a rule given after the sandbox: egress web allow github.com.
func egressMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) != 3 || c.Args[1] != "allow" && c.Args[1] != "deny" || len(c.Untaken()) > 0 {
		return nil
	}
	return []cli.Guess{{Line: c.Line(append([]string{"grant"}, c.Args...)...)}}
}

// loginMeant is the Meant of kantel login for a key given as an argument, which stays in the shell's history.
func loginMeant(c *cli.Context) []cli.Guess {
	given := slices.ContainsFunc(c.Args, cli.IsKey)
	for _, flag := range c.Untaken() {
		given = given || flag == "token" || flag == "with-token"
	}
	if !given {
		return nil
	}
	return []cli.Guess{{Line: `printf %s "$KANTEL_API_KEY" | ` + c.Line("login", "--key-stdin")}}
}
