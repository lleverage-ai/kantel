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
				guesses[words] = append(guesses[words], cli.Guess{Line: cli.Ours(line)})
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
	offers("run", cli.Guess{What: "In a sandbox you have", Line: cli.Ours("exec")},
		cli.Guess{What: "In a new one", Line: cli.Ours("new")})
	means("up, launch, spawn, make", "new")
	means("machine, machines, vm, vms, container, containers, instances", "list")
	means("inspect, describe, show, get sandbox", "info")
	offers("status", cli.Guess{What: "One sandbox", Line: cli.Ours("info")},
		cli.Guess{What: "All that run", Line: cli.Ours("list")})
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
	offers("image, images", cli.Guess{What: "Saved snapshots", Line: cli.Ours("snapshot list --saved")},
		cli.Guess{What: "Templates", Line: cli.Ours("template list")})

	means("env add", "env create", "env attach", "env set")
	means("env new, env make", "env create")
	means("env get, env info, env inspect, env describe", "env show")
	means("env remove", "env delete")
	means("env use", "env attach")
	means("var, vars, variable, variables, secret, secrets", "env")
	means("secret add, secrets add, secret create, secrets create, secret put, secrets put", "env set")

	// An egress rule is one sandbox's, an environment's or the account's: whoever types it has to say which.
	rules := func(typed, action string) {
		offers(typed, cli.Guess{What: "One sandbox", Line: cli.Ours("grant <sandbox> " + action)},
			cli.Guess{What: "An environment's sandboxes", Line: cli.Ours("env grant <env> " + action)},
			cli.Guess{What: "Every sandbox in the account", Line: cli.Ours("egress policy " + action)})
	}
	rules("allow, egress allow, egress add, rule allow, rules allow, rule add, rules add", "allow")
	rules("deny, block, egress deny, egress block, rule deny, rules deny", "deny")
	offers("rule, rules, egress rule, egress rules, firewall", cli.Guess{What: "One sandbox", Line: cli.Ours("grant")},
		cli.Guess{What: "An environment's sandboxes", Line: cli.Ours("env grant")},
		cli.Guess{What: "Every sandbox in the account", Line: cli.Ours("egress policy <allow|deny> <domain…>")})
	means("egress grant, grant add", "grant")
	means("egress set", "egress policy set")
	offers("egress list, egress ls, egress show", cli.Guess{What: "One sandbox", Line: cli.Ours("egress")},
		cli.Guess{What: "An environment", Line: cli.Ours("env show")},
		cli.Guess{What: "The account", Line: cli.Ours("egress policy")})

	means("auth, signin, sign-in, signup, auth login", "login")
	means("signout, sign-out, auth logout", "logout")
	means("me, user, auth status, auth whoami", "whoami")
	means("account, accounts, team, teams, workspace, workspaces, context", "org")
	offers("config", cli.Guess{What: "Which Kantel", Line: cli.Ours("login --url <url>")},
		cli.Guess{What: "Which account", Line: cli.Ours("org use <account>")})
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
	sandbox := cli.Ours("<sandbox>")
	var command []string
	if len(c.Args) > 0 {
		sandbox, command = c.ArgWords(0), slices.Concat(c.Args[1:], c.Rest)
	}
	shells := []string{"sh", "bash", "zsh", "fish", "ash"}
	shell := len(command) == 0 || len(command) == 1 && slices.Contains(shells, path.Base(command[0]))
	if terminal && shell {
		return offered(turned(c, "", "ssh", sandbox))
	}
	if len(command) == 0 {
		return nil
	}
	if !terminal && c.Command.Name == "exec" {
		line, ok := c.Retyped("--stdin")
		return offered(guessIf(ok, "", line))
	}
	line, ok := c.Retyped("")
	return offered(turned(c, "A terminal there", "ssh", sandbox), guessIf(ok, "The command alone", line))
}

// guessIf is the one guess, or none where it isn't ok.
func guessIf(ok bool, what string, line cli.Line) []cli.Guess {
	if !ok {
		return nil
	}
	return []cli.Guess{{What: what, Line: line}}
}

// turned is cli.Context.Turned as a guess for what, or none.
func turned(c *cli.Context, what, command string, args cli.Line, needless ...string) []cli.Guess {
	line, ok := c.Turned(command, args, needless...)
	return guessIf(ok, what, line)
}

// offered is all the guesses there are.
func offered(guesses ...[]cli.Guess) []cli.Guess { return slices.Concat(guesses...) }

// scpMeant is the Meant of kantel scp for a file copied out with nowhere said to put it: here.
func scpMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) != 1 || c.Parsed.HasRest || !strings.Contains(c.Args[0], ":") || len(c.Untaken()) > 0 {
		return nil
	}
	return turned(c, "", "scp", c.ArgWords(0).Then(cli.Ours(".")))
}

// eachByName is the Meant of a command for several sandboxes that has no --all.
func eachByName(c *cli.Context) []cli.Guess {
	if !slices.Equal(c.Untaken(), []string{"all"}) && !slices.Equal(c.Untaken(), []string{"a"}) {
		return nil
	}
	return offered(turned(c, "Name each one", c.Command.Name, cli.Ours("<sandbox…>")),
		turned(c, "See which there are", "list --all", cli.Line{}, cli.AnyOption))
}

// newMeant is the Meant of kantel new, which takes no argument. Each word given to it is put to the flag it is most likely
// for (newFlagFor), and so is a flag that is such a word, as --isolate is. There is no guess where two words are for one
// flag, or that flag was given too: nothing then says which of them was meant.
func newMeant(c *cli.Context) []cli.Guess {
	var flags cli.Line
	given := map[string]bool{}
	// put adds flag with value to the line, and answers whether it may be there.
	put := func(flag string, value cli.Line) bool {
		if given[flag] || c.Parsed.Explicit[flag] {
			return false
		}
		given[flag], flags = true, flags.Then(cli.Ours("--"+flag), value)
		return true
	}
	for _, typed := range c.Untaken() {
		flag, value := newFlagFor(typed)
		if value == "" || !put(flag, cli.Ours(value)) {
			return nil
		}
	}
	if c.Parsed.HasRest {
		return nil
	}
	for i, typed := range c.Args {
		flag, value := newFlagFor(typed)
		words := c.ArgWords(i)
		if value != "" {
			words = cli.Ours(value)
		}
		if flag == "" || !put(flag, words) {
			return nil
		}
	}
	if len(given) == 0 {
		return nil
	}
	return turned(c, "", "new", flags)
}

// newFlagFor is the flag of kantel new that a word is most likely for, and the value it stands for where that isn't the
// word itself. A word that is none of the kinds and sizes of sandbox is a name. One that can't be a name, such as a
// sandbox's ID, a key or a variable, is for no flag.
func newFlagFor(typed string) (flag, value string) {
	switch word := strings.ToLower(typed); {
	case slices.Contains([]string{"isolate", "isolates"}, word):
		return "type", "isolate"
	case slices.Contains([]string{"microvm", "microvms", "micro-vm", "vm"}, word):
		return "type", "microvm"
	case slices.Contains(Sizes, word):
		return "size", word
	case strings.HasPrefix(typed, "snap_"):
		return "from", ""
	case isSandboxID(typed), cli.HasKey(typed), cli.IsAssignment(typed):
		return "", ""
	}
	return "name", ""
}

// psMeant is the Meant of kantel ps, which lists one sandbox's commands where docker ps lists the containers.
func psMeant(c *cli.Context) []cli.Guess {
	sandboxes := "list"
	for _, flag := range c.Untaken() {
		if flag != "a" && flag != "all" {
			return nil
		}
		sandboxes = "list --all"
	}
	switch {
	case len(c.Args) == 0:
		return offered(turned(c, "The sandboxes", sandboxes, cli.Line{}), turned(c, "One's commands", "ps", cli.Ours("<sandbox>")))
	case len(c.Parsed.ArgAt) == 1 && sandboxes != "list":
		return turned(c, "", "ps", c.ArgWords(0))
	}
	return nil
}

// killMeant is the Meant of kantel kill, which ends a command where docker kill ends a container.
func killMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) != 1 || c.Parsed.HasRest || len(c.Untaken()) > 0 {
		return nil
	}
	return offered(turned(c, "Stop the sandbox", "stop", c.ArgWords(0)), turned(c, "See its commands", "ps", c.ArgWords(0)))
}

// upgradeMeant is the Meant of kantel upgrade, which is an isolate's, where others' upgrade is of the program itself.
func upgradeMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) > 0 || len(c.Untaken()) > 0 {
		return nil
	}
	return offered(turned(c, "This program", "update", cli.Line{}),
		turned(c, "An isolate, to a microVM", "upgrade", cli.Ours("<sandbox>")))
}

// egressMeant is the Meant of kantel egress for a rule given after the sandbox: egress web allow github.com.
func egressMeant(c *cli.Context) []cli.Guess {
	if len(c.Args) != 3 || c.Parsed.HasRest || c.Args[1] != "allow" && c.Args[1] != "deny" || len(c.Untaken()) > 0 {
		return nil
	}
	return turned(c, "", "grant", c.ArgWords(0).Then(c.ArgWords(1), c.ArgWords(2)))
}

// loginMeant is the Meant of kantel login for a key given as an argument, which stays in the shell's history.
func loginMeant(c *cli.Context) []cli.Guess {
	given := slices.ContainsFunc(c.Args, cli.HasKey)
	for _, flag := range c.Untaken() {
		given = given || flag == "token" || flag == "with-token"
	}
	if !given {
		return nil
	}
	line, ok := c.Turned("login --key-stdin", cli.Line{})
	return guessIf(ok, "", line.PipedFrom(`printf %s "$KANTEL_API_KEY"`))
}
