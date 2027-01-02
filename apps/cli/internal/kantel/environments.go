package kantel

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

type deletedFrom struct {
	Deleted       string `json:"deleted"`
	EnvironmentID string `json:"environmentId"`
}

var envArg = cli.Arg{Name: "env"}

// environments is the "Environments and egress" section.
func environments() cli.Section {
	return cli.Section{Title: "Environments and egress", Commands: []*cli.Command{
		envListCommand(),
		envCreateCommand(),
		envShowCommand(),
		envDeleteCommand(),
		envAttachCommand(),
		envDetachCommand(),
		envSetCommand(),
		envUnsetCommand(),
		envFileCommand(),
		envFileRmCommand(),
		envSigningCommand(),
		envSigningRmCommand(),
		envRepoAddCommand(),
		envRepoRmCommand(),
		envGrantCommand(),
		envGrantRmCommand(),
		egressCommand(),
		egressPolicyCommand(),
		egressSetCommand(),
		egressListCommand("allow"),
		egressListCommand("deny"),
		grantCommand(),
		grantRmCommand(),
	}}
}

func envListCommand() *cli.Command {
	return &cli.Command{
		Name: "env list", Summary: "The account's environments, or a sandbox's in order",
		Args: []cli.Arg{{Name: sandboxWord, Optional: true}},
		// How a sandbox was given before it was the argument.
		Flags: []cli.Flag{{Name: sandboxWord, Type: cli.String, Value: "<sandbox>", Hidden: true, Description: "As the argument"}},
		Details: "Given a sandbox, it lists that one's instead: what each loses to a later one, and what is pending.\n\n" +
			sandboxEnvironmentsDetails,
		Examples: []cli.Example{
			{What: "The account's environments", Line: "kantel env list"},
			{What: "A sandbox's, in order", Line: "kantel env list web"},
		},
		Run: func(c *cli.Context) error {
			_, asArg := c.Optional(0)
			if _, asFlag := c.Str(sandboxWord); asArg && asFlag {
				return cli.Usage("give the sandbox once: kantel env list <sandbox>")
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			if id := cmp.Or(c.Arg(0), c.StrOr(sandboxWord, "")); id != "" {
				var raw json.RawMessage
				list, err := client.ListSandboxEnvironments(c.Ctx, id, api.Raw(&raw))
				if err != nil {
					return err
				}
				c.Emit(raw, list, func() string { return sandboxEnvironmentTable(c, *list) })
				return nil
			}
			account, err := AccountPtr(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			list, err := client.ListEnvironments(c.Ctx, &api.ListEnvironmentsQuery{Account: account}, api.Raw(&raw))
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, list, func() string {
				if len(list.Items) == 0 {
					return "No environments. Make one: kantel env create <name>"
				}
				return environmentTable(c, list.Items)
			})
			return nil
		},
	}
}

func envCreateCommand() *cli.Command {
	return &cli.Command{
		Name: "env create", Summary: "Make an environment: variables, secret files, repos and egress rules for new sandboxes",
		Args:    []cli.Arg{{Name: "name"}},
		Flags:   []cli.Flag{{Name: "description", Type: cli.String, Value: "<text>", Description: "What it is for"}},
		Details: "A name is lower-case letters, digits and hyphens, unique in the account.",
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			account, err := AccountPtr(c)
			if err != nil {
				return err
			}
			// Asked too, so whoever makes one for a protected value hears before setting it that it can't be.
			beside := extrasOf(c)
			defer beside.drop()
			offered := extra(beside, func(ctx context.Context) (*bool, error) {
				return protectedValuesOffered(ctx, client, api.NoRetry()), nil
			})
			var raw json.RawMessage
			environment, err := client.CreateEnvironment(c.Ctx, api.CreateEnvironmentBody{
				Account: account, Name: c.Arg(0), Description: StrPtr(c, "description"),
			}, api.Raw(&raw))
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, environment, func() string {
				lines := []string{
					fmt.Sprintf("Created %s (%s).", environment.ID, environment.Name),
					"  Add a variable:  kantel env set " + environment.Name + " NAME=value",
					"  Use it:          kantel new --env " + environment.Name,
					"  Attach it:       kantel env attach <sandbox> " + environment.Name,
				}
				if keeps := offered(); keeps != nil && !*keeps {
					lines = append(lines, "Note: "+NoProtectedValues+".")
				}
				return strings.Join(lines, "\n")
			})
			return nil
		},
	}
}

func envShowCommand() *cli.Command {
	return &cli.Command{
		Name: "env show", Summary: "Show an environment: its variables (never a protected one's value), files, repos and egress rules",
		Args: []cli.Arg{envArg},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			environment, err := loadEnvironment(c, client, c.Arg(0), &raw)
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, environment, func() string { return describeEnvironment(c, *environment) })
			return nil
		},
	}
}

func envDeleteCommand() *cli.Command {
	return &cli.Command{
		Name: "env delete", Summary: "Delete an environment for good, with its sealed values and files",
		Args:  []cli.Arg{envArg},
		Flags: []cli.Flag{yesFlag("delete it: this can't be undone")},
		Run: func(c *cli.Context) error {
			wanted := c.Arg(0)
			refusal := cli.Usage(fmt.Sprintf("deleting an environment is permanent: it erases %s, its sealed values and its files. "+
				"To delete it, run: %s", wanted, commandFor("kantel env delete", []string{wanted}, "--yes")))
			if err := refusedUnasked(c, refusal); err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			id, err := environmentIDOf(c, client, wanted)
			if err != nil {
				return err
			}
			if err := confirm(c, "Delete "+idAndName(id, wanted)+" for good, with its sealed values and files?", refusal); err != nil {
				return err
			}
			if err := client.DeleteEnvironment(c.Ctx, id); err != nil {
				return err
			}
			c.Emit(nil, map[string]string{"deleted": id}, func() string { return "Deleted " + idAndName(id, wanted) + "." })
			return nil
		},
	}
}

func envUnsetCommand() *cli.Command {
	return &cli.Command{
		Name: "env unset", Summary: "Remove a variable from an environment",
		Args: []cli.Arg{envArg, {Name: "NAME"}},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			id, err := environmentIDOf(c, client, c.Arg(0))
			if err != nil {
				return err
			}
			name := c.Arg(1)
			if _, err := client.DeleteEnvironmentVariable(c.Ctx, id, name); err != nil {
				return err
			}
			c.Emit(nil, deletedFrom{name, id}, func() string { return "Removed " + name + " from " + c.Arg(0) + "." })
			return nil
		},
	}
}

func envFileRmCommand() *cli.Command {
	return &cli.Command{
		Name: "env file rm", Summary: "Remove a secret file from an environment",
		Args: []cli.Arg{envArg, {Name: "path"}},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			id, err := environmentIDOf(c, client, c.Arg(0))
			if err != nil {
				return err
			}
			p := c.Arg(1)
			if _, err := client.DeleteEnvironmentFile(c.Ctx, id, &api.DeleteEnvironmentFileQuery{Path: &p}); err != nil {
				return err
			}
			c.Emit(nil, deletedFrom{p, id}, func() string { return "Removed " + p + " from " + c.Arg(0) + "." })
			return nil
		},
	}
}

func envSigningRmCommand() *cli.Command {
	return &cli.Command{
		Name: "env signing rm", Summary: "Remove an environment's host-side Git signing key",
		Args: []cli.Arg{envArg},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			id, err := environmentIDOf(c, client, c.Arg(0))
			if err != nil {
				return err
			}
			var raw json.RawMessage
			updated, err := client.DeleteEnvironmentGitSigning(c.Ctx, id, api.Raw(&raw))
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, updated, func() string {
				return "Removed Git signing key from " + c.Arg(0) + "."
			})
			return nil
		},
	}
}

func envRepoAddCommand() *cli.Command {
	return &cli.Command{
		Name: "env repo add", Summary: "Clone a git repository into each new sandbox once it runs",
		Args: []cli.Arg{envArg, {Name: "url"}},
		Flags: []cli.Flag{
			{Name: "path", Type: cli.String, Value: "<dir>", Description: "Where in the sandbox to clone it"},
			{Name: "ref", Type: cli.String, Value: "<ref>", Description: "The branch or tag (default the repository's default)"},
		},
		Details: "The URL is https://. It is cloned through the egress proxy, after the secret files are written, and a\n" +
			"failed clone is an event on the sandbox, not an error. Adding a URL again replaces its --path and --ref.",
		Run: func(c *cli.Context) error {
			u := c.Arg(1)
			if !strings.HasPrefix(u, "https://") {
				return cli.Usage("a repository's URL starts with https://")
			}
			repo := api.EnvironmentRepo{URL: u, Path: StrPtr(c, "path"), Ref: StrPtr(c, "ref")}
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			var environment *api.Environment
			updated, err := editAsRead(func() (*api.Environment, error) {
				var err error
				if environment, err = loadEnvironment(c, client, c.Arg(0), nil); err != nil {
					return nil, err
				}
				var repos []api.EnvironmentRepo
				for _, r := range environment.Repos {
					if r.URL != u {
						repos = append(repos, r)
					}
				}
				return putRepos(c, client, environment.ID, append(repos, repo), environment.Repos, &raw)
			})
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, updated, func() string { return "Added " + u + " to " + environment.Name + "." })
			return nil
		},
	}
}

func envRepoRmCommand() *cli.Command {
	return &cli.Command{
		Name: "env repo rm", Summary: "Stop cloning a repository into new sandboxes",
		Args: []cli.Arg{envArg, {Name: "url"}},
		Run: func(c *cli.Context) error {
			u := c.Arg(1)
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			var environment *api.Environment
			updated, err := editAsRead(func() (*api.Environment, error) {
				var err error
				if environment, err = loadEnvironment(c, client, c.Arg(0), nil); err != nil {
					return nil, err
				}
				repos := []api.EnvironmentRepo{}
				for _, r := range environment.Repos {
					if r.URL != u {
						repos = append(repos, r)
					}
				}
				if len(repos) == len(environment.Repos) {
					return nil, cli.Fail(u + " isn't one of " + environment.Name + "'s repositories")
				}
				return putRepos(c, client, environment.ID, repos, environment.Repos, &raw)
			})
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, updated, func() string { return "Removed " + u + " from " + environment.Name + "." })
			return nil
		},
	}
}

func envGrantCommand() *cli.Command {
	return &cli.Command{
		Name: "env grant", Summary: "Allow or refuse requests to a domain, by method and path, for every sandbox made from it",
		Args:    []cli.Arg{envArg, {Name: "allow|deny"}, {Name: "domain"}},
		Flags:   grantFlags,
		Details: grantDetails + "\n  kantel env grant work deny api.github.com --method DELETE --path '/repos/**'",
		Run: func(c *cli.Context) error {
			grant, err := parseGrant(c.Arg(1), c.Arg(2), c.List("method"), c.List("path"))
			if err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			var environment *api.Environment
			updated, err := editAsRead(func() (*api.Environment, error) {
				var err error
				if environment, err = loadEnvironment(c, client, c.Arg(0), nil); err != nil {
					return nil, err
				}
				expected := grantInputs(environment.Grants)
				var out api.Environment
				err = putGrants(c, client, "/environments/"+url.PathEscape(environment.ID)+"/grants",
					append(append([]api.EgressGrantInput{}, expected...), grant), expected, &out, &raw)
				return &out, err
			})
			if err != nil {
				return err
			}
			id := addedGrantID(environment.Grants, updated.Grants)
			emitWithoutProtectedValues(c, raw, updated, func() string {
				return fmt.Sprintf(`Added "%s"%s to %s.`, grantInputText(grant), id, environment.Name)
			})
			return nil
		},
	}
}

func envGrantRmCommand() *cli.Command {
	return &cli.Command{
		Name: "env grant rm", Summary: "Remove one of an environment's egress rules",
		Args: []cli.Arg{envArg, {Name: "rule-id"}},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			var environment *api.Environment
			updated, err := editAsRead(func() (*api.Environment, error) {
				var err error
				if environment, err = loadEnvironment(c, client, c.Arg(0), nil); err != nil {
					return nil, err
				}
				grants, err := withoutGrant(environment.Grants, c.Arg(1), environment.Name)
				if err != nil {
					return nil, err
				}
				var out api.Environment
				err = putGrants(c, client, "/environments/"+url.PathEscape(environment.ID)+"/grants",
					grants, grantInputs(environment.Grants), &out, &raw)
				return &out, err
			})
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, updated, func() string { return "Removed " + c.Arg(1) + " from " + environment.Name + "." })
			return nil
		},
	}
}

func egressCommand() *cli.Command {
	return &cli.Command{
		Name: "egress", Summary: "A sandbox's outbound requests, refused ones too",
		Meant: egressMeant,
		Args:  []cli.Arg{{Name: "sandbox"}},
		Flags: []cli.Flag{
			{Name: "denied", Type: cli.Bool, Description: "Only the refused requests, of all Kantel keeps"},
			{Name: "limit", Type: cli.String, Value: "<n>", Description: "At most this many, newest first (default 100, or with --denied all; Kantel keeps 1000)"},
		},
		Details: "It says whether each was allowed, and which protected variables were swapped in. CODE/RULE is the\n" +
			"X-Kantel-Proxy-Error code the sandbox saw, and the rule or setting that decided.\n" +
			"Paths are kept without their query. An HTTPS tunnel the proxy doesn't open shows as one CONNECT, with no\n" +
			"status: an HTTP error inside it (a 503, say) is the site's. The proxy's own failures show as upstream-failed.\n" +
			"kantel egress policy shows what the account's sandboxes may reach.",
		Run: func(c *cli.Context) error {
			limit, err := Whole(c, "limit", 1)
			if err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			denied := c.Bool("denied")
			egress, raw, err := readEgress(c.Ctx, client, c.Arg(0), denied, limit)
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, egress, func() string { return describeEgress(c, *egress, denied) })
			return nil
		},
	}
}

// egressKept is the most of a sandbox's egress log Kantel keeps, and answers at once.
const egressKept = 1000

// readEgress is a sandbox's egress with at most limit of its log's entries (default Kantel's), newest first: with denied,
// only the refused ones, of all that Kantel keeps.
func readEgress(ctx context.Context, client *api.Client, id string, denied bool, limit *int64) (*api.SandboxEgress, json.RawMessage, error) {
	query := &api.GetSandboxEgressQuery{Limit: limit}
	if denied {
		query.Limit = intp(egressKept)
	}
	var raw json.RawMessage
	egress, err := client.GetSandboxEgress(ctx, id, query, api.Raw(&raw))
	if err != nil || !denied {
		return egress, raw, err
	}
	items, _ := arrayItems(memberOf(raw, "entries"))
	entries, kept := []api.EgressEntry{}, []json.RawMessage{}
	for i, e := range egress.Entries {
		if e.Decision == api.EgressEntryDecisionDenied && i < len(items) && (limit == nil || int64(len(kept)) < *limit) {
			entries, kept = append(entries, e), append(kept, items[i])
		}
	}
	egress.Entries = entries
	return egress, withMember(raw, "entries", joinArray(kept)), nil
}

func grantCommand() *cli.Command {
	return &cli.Command{
		Name: "grant", Summary: "Allow or refuse one sandbox's requests to a domain, by method and path",
		Args:  []cli.Arg{{Name: "sandbox"}, {Name: "allow|deny"}, {Name: "domain"}},
		Flags: grantFlags,
		Details: grantDetails + "\n  kantel grant web deny api.github.com --method DELETE --path '/repos/**'\n" +
			"A running sandbox has it once this answers, or is said to get it shortly where its host is slow or away.\n" +
			"kantel egress <sandbox> shows its rules.",
		Run: func(c *cli.Context) error {
			grant, err := parseGrant(c.Arg(1), c.Arg(2), c.List("method"), c.List("path"))
			if err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			var sandbox *api.Sandbox
			updated, err := editAsRead(func() (*grantsAnswer, error) {
				var err error
				if sandbox, err = client.GetSandbox(c.Ctx, c.Arg(0)); err != nil {
					return nil, err
				}
				expected := grantInputs(sandbox.Grants)
				var out grantsAnswer
				err = putGrants(c, client, "/sandboxes/"+url.PathEscape(sandbox.ID)+"/grants",
					append(append([]api.EgressGrantInput{}, expected...), grant), expected, &out, &raw)
				return &out, err
			})
			if err != nil {
				return err
			}
			id := addedGrantID(sandbox.Grants, updated.Grants)
			c.Emit(raw, updated, func() string {
				return fmt.Sprintf(`Added "%s"%s to %s.`, grantInputText(grant), id, sandbox.ID) + hostPendingText(updated.Pending)
			})
			return nil
		},
	}
}

func grantRmCommand() *cli.Command {
	return &cli.Command{
		Name: "grant rm", Summary: "Remove one of a sandbox's own egress rules",
		Args: []cli.Arg{{Name: "sandbox"}, {Name: "rule-id"}},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			var sandbox *api.Sandbox
			updated, err := editAsRead(func() (*grantsAnswer, error) {
				var err error
				if sandbox, err = client.GetSandbox(c.Ctx, c.Arg(0)); err != nil {
					return nil, err
				}
				grants, err := withoutGrant(sandbox.Grants, c.Arg(1), sandbox.ID)
				if err != nil {
					return nil, err
				}
				var out grantsAnswer
				err = putGrants(c, client, "/sandboxes/"+url.PathEscape(sandbox.ID)+"/grants", grants, grantInputs(sandbox.Grants), &out, &raw)
				return &out, err
			})
			if err != nil {
				return err
			}
			c.Emit(raw, updated, func() string {
				return "Removed " + c.Arg(1) + " from " + sandbox.ID + "." + hostPendingText(updated.Pending)
			})
			return nil
		},
	}
}

// grantsAnswer is what a sandbox's grants' write answers, as far as the command reads it.
type grantsAnswer struct {
	Grants  []api.EgressGrant `json:"grants"`
	Pending bool              `json:"pending"`
}

// hostPendingText follows what a command says it did to a sandbox's rules, while its host hasn't them yet.
func hostPendingText(pending bool) string {
	if !pending {
		return ""
	}
	return " Its host hasn't taken that yet; Kantel keeps sending it."
}
