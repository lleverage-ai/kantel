// Package kantel is the kantel command line: a table of commands, from which its help, its JSON description, its
// completion and the docs' command reference are made. Each section of the help has a file of its own here,
// and a longer one's commands are in files by what they are about.
package kantel

import (
	"fmt"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// GlobalFlags are the flags every command takes.
var GlobalFlags = []cli.Flag{
	{Name: "url", Type: cli.String, Value: "<url>", Description: "Kantel's URL (KANTEL_URL; default " + cli.DefaultURL + ")"},
	{Name: "key", Type: cli.String, Value: "<key>", Description: "A personal access token or API key (KANTEL_API_KEY); also --api-key"},
	{Name: "api-key", Type: cli.String, Value: "<key>", Description: "The same as --key", Hidden: true},
	{Name: "account", Type: cli.String, Value: "<id|name>", Description: "The account to act in, by ID or name (KANTEL_ACCOUNT); default the one kantel org use saved"},
	{Name: "json", Type: cli.Bool, Description: "Print Kantel's JSON answer as it is"},
	{Name: "help", Type: cli.Bool, Short: "h", Description: "Show a command's help"},
}

// operatorsHosts follows a hosts command for those who meant a deployment's hosts.
const operatorsHosts = "(a deployment's operators: kantel-admin host)"

// Program is the kantel command line.
func Program() *cli.Program {
	p := &cli.Program{
		Name:        "kantel",
		Version:     Version,
		Tagline:     "Kantel's sandboxes from a terminal or a coding agent.",
		GlobalFlags: GlobalFlags,
		Everyday: []string{"login", "new", "list", "info", "exec", "logs", "ssh", "push", "scp", "sync", "port expose", "egress", "desktop", "stop", "resume",
			"recover", "fork", "delete", "update"},
		Groups: []cli.Group{
			{Name: "sandbox", Summary: "Create, inspect, stop and delete sandboxes (the same as kantel new, list, info, stop…)"},
			{Name: "files", Summary: "Read, write and list a sandbox's files"},
			{Name: "port", Summary: "Give a sandbox's ports HTTPS URLs"},
			{Name: "snapshot", Summary: "Take, save, browse and delete snapshots"},
			{Name: "template", Summary: "See the templates new microVMs can be made from (experimental)"},
			{Name: "env", Summary: "Environments: the variables, protected secrets, files, repos and grants new sandboxes start with"},
			{Name: "key", Summary: "Make, rotate and revoke scoped API keys"},
			{Name: "token", Summary: "Your personal access tokens, which act as you in every account"},
			{Name: "org", Summary: "Your accounts and organisations: which one commands act in, and their settings"},
			{Name: "member", Summary: "An organisation's members and their roles"},
			{Name: "invite", Summary: "Invite people to an organisation"},
			{Name: "webhook", Summary: "Send the account's events to a URL"},
			{Name: "telemetry", Summary: "Send the account's metrics and events to OpenTelemetry"},
			{Name: "runners", Summary: "GitHub Actions runners: their queue, and why jobs wait (experimental)"},
			{Name: "hosts", Summary: "Run your sandboxes on machines of your own (experimental)"},
			{Name: "pools", Summary: "Sets of your own hosts, each host in one (experimental)"},
			{Name: "agent", Summary: "Set up coding agents to use Kantel"},
		},
		SandboxGroup: "sandbox",
		GroupAliases: map[string]string{
			"sb": "sandbox", "sandboxes": "sandbox", "file": "files", "ports": "port", "snapshots": "snapshot", "templates": "template",
			"envs": "env", "environment": "env", "environments": "env", "keys": "key", "tokens": "token", "orgs": "org",
			"members": "member", "invites": "invite", "webhooks": "webhook", "runner": "runners", "pool": "pools",
		},
		Aliases: map[string]string{
			"ls": "list", "rm": "delete", "create": "new", "get": "info",
			"sandbox create": "new", "sandbox new": "new", "sandbox list": "list", "sandbox ls": "list",
			"sandbox get": "info", "sandbox info": "info", "sandbox stop": "stop", "sandbox resume": "resume",
			"sandbox fork": "fork", "sandbox delete": "delete", "sandbox rm": "delete", "sandbox extend": "extend",
			"sandbox usage": "usage", "sandbox start": "start", "sandbox recover": "recover", "sandbox restart": "restart", "sandbox upgrade": "upgrade",
			"sandbox move": "move", "sandbox rename": "rename", "put": "files put",
			// Its name before port expose, a letter from hosts: kept for scripts, and named only as its alias.
			"host": "port expose",
		},
		Deprecated: map[string]string{
			"put": "kantel files put <sandbox> <local> <remote> (a file of up to 1 MiB), or kantel scp <local> <sandbox>:<remote> for bigger files and directories",
		},
		// host is port expose's alias, and so can't be one of hosts: its commands are added below.
		Moved: map[string]string{
			"host":            "kantel hosts, for your own machines, or kantel port expose <sandbox> <port> for a port's URL",
			"host join-token": "kantel hosts add " + operatorsHosts,
		},
		SubcommandAliases: map[string]string{"ls": "list", "list": "ls", "rm": "delete", "delete": "rm"},
		ExitCodes: map[int]string{
			cli.ExitOK:     "it worked",
			cli.ExitFailed: "it failed: the error's code says why",
			cli.ExitUsage:  "it was used wrongly, and did nothing",
			cli.ExitSignIn: "it needs a credential that works: kantel login, or KANTEL_API_KEY",
			cli.ExitOwn: "exec, attach, logs or ssh -- <command> failed itself, in any of the ways above: otherwise they " +
				"exit with the command's own code (124 when it timed out)",
		},
		Hint:    Hint,
		Prepare: nameSandboxes,
		Instead: map[string]string{"shell": "ssh", "connect": "ssh", "run": "exec", "cp": "scp",
			"commands": "ps", "pause": "stop --pause", "unpause": "resume"},
		Complete: complete,
		// The update notice (notice.go): a check started as a command starts, its line printed when it is done.
		Before: beforeCommand,
		After:  afterCommand,
	}
	p.Sections = []cli.Section{
		signingIn(),
		sandboxes(),
		commandsAndFiles(),
		access(),
		snapshots(),
		templates(),
		environments(),
		keys(),
		accounts(),
		events(),
		runners(),
		ownHosts(),
		codingAgents(),
		{Title: "Help", Commands: []*cli.Command{
			cli.HelpCommand(p),
			cli.VersionCommand(p),
			cli.CompletionCommand(p, "kantel's commands, flags and sandboxes"),
			updateCommand(),
		}},
	}
	for _, command := range p.Commands() {
		if word, ok := strings.CutPrefix(command.Name, "hosts "); ok {
			p.Moved["host "+word] = "kantel " + command.Name + " " + operatorsHosts
			if other, ok := p.SubcommandAliases[word]; ok {
				p.Moved["host "+other] = p.Moved["host "+word]
			}
		}
	}
	p.Footer = []string{
		"<sandbox> is a sandbox's ID, or its name where only one in the account has it.",
		`Aliases: ls for list, rm for delete. "kantel help <command>" shows a command's flags and examples.`,
		"kantel help --json describes every command for a script or an agent; kantel completion sets up your shell.",
		"Exit codes: 0 it worked, 1 it failed, 2 it was used wrongly, 4 it needs kantel login. exec, attach, logs and",
		"ssh -- <command> exit with the command's own code, or 125 for a failure of kantel's own.",
		"Operators of a self-hosted Kantel (install, upgrade, hosts): kantel-admin help.",
		"kantel says when a newer release is out (kantel update installs it); KANTEL_NO_UPDATE_NOTIFIER=1 turns that off.",
	}
	return p
}

// completedSandboxes is how many sandboxes completion asks for: the most Kantel answers at once.
const completedSandboxes = 500

// complete offers the sandboxes for an argument that is one, by name and by ID: the account's, newest first, in one call
// within two seconds and with no retries, from the same settings the command would use, so a credential never goes to a
// URL it wasn't given for.
func complete(c *cli.Context, arg cli.Arg) []cli.Candidate {
	if arg.Name != sandboxWord {
		return nil
	}
	s, err := Settings(c)
	if err != nil || s.APIKey == "" {
		return nil
	}
	client := ClientFor(c, s)
	client.RetryDelays = []time.Duration{}
	ctx, cancel := withTimeout(c, 2*time.Second)
	defer cancel()
	c.Ctx = ctx
	account, err := Account(c)
	if err != nil {
		return nil
	}
	query := &api.ListSandboxesQuery{All: api.Ptr(true), Limit: api.Ptr(int64(completedSandboxes))}
	if account != "" {
		query.Account = &account
	}
	page, err := client.ListSandboxes(ctx, query)
	if err != nil {
		return nil
	}
	called := map[string]int{}
	for _, sb := range page.Items {
		called[sb.Name]++
	}
	var out []cli.Candidate
	for _, sb := range page.Items {
		// A name two share names neither, and with more sandboxes than these another may share it.
		if called[sb.Name] == 1 && page.NextCursor == nil && typedAsItIs(sb.Name) {
			out = append(out, cli.Candidate{Value: sb.Name, Description: fmt.Sprintf("%s (%s)", sb.ID, sb.State)})
		}
		out = append(out, cli.Candidate{Value: sb.ID, Description: fmt.Sprintf("%s (%s)", sb.Name, sb.State)})
	}
	return out
}

// typedAsItIs is whether a sandbox's name can be put on a command line as it is and still names it: bash puts a candidate
// there unquoted, a dash would start a flag, and sbx_ an ID.
func typedAsItIs(name string) bool {
	return ShellQuote(name) == name && !strings.HasPrefix(name, "-") && !isSandboxID(name)
}
