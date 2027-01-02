package kantel

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Sandboxes by name. An argument or flag called sandbox is a sandbox's ID or its name; nameSandboxes makes each an ID
// as the command asks for its client (Client), so what it calls Kantel with is only ever an ID. scp's <sandbox>:<path> asks for itself, and
// the MCP server for each tool call (mcp.go).

// sandboxWord is what an argument or flag that is a sandbox is called.
const sandboxWord = "sandbox"

// SandboxArg is a command's one argument, a sandbox's ID or name.
var SandboxArg = []cli.Arg{{Name: sandboxWord}}

// SandboxArgs is the argument of a command that takes one or more of them.
var SandboxArgs = []cli.Arg{{Name: sandboxWord, Variadic: true}}

func nameSandboxes(c *cli.Context) error {
	if c.Command == nil {
		// Completion, which has no command to run.
		return nil
	}
	var refs []*string
	for i, arg := range c.Command.Args {
		if arg.Name != sandboxWord {
			continue
		}
		for at := i; at < len(c.Args) && (at == i || arg.Variadic); at++ {
			refs = append(refs, &c.Args[at])
		}
	}
	flagged := c.List(sandboxWord)
	for i := range flagged {
		refs = append(refs, &flagged[i])
	}
	typed := make([]string, len(refs))
	for i, ref := range refs {
		typed[i] = *ref
	}
	ids, err := sandboxIDs(c, typed)
	if err != nil {
		return err
	}
	for i, ref := range refs {
		*ref = ids[i]
	}
	return nil
}

// isSandboxID is whether ref is an ID, not a name.
func isSandboxID(ref string) bool { return strings.HasPrefix(ref, "sbx_") }

// sandboxIDs is the ID of the sandbox each of refs names: ref itself where it is an ID, which always wins and asks Kantel
// nothing, else its name looked up, each name once and several side by side. Of names that fail, the first's error.
func sandboxIDs(c *cli.Context, refs []string) ([]string, error) {
	var names []string
	for _, ref := range refs {
		if !isSandboxID(ref) && !slices.Contains(names, ref) {
			names = append(names, ref)
		}
	}
	if len(names) == 0 {
		return refs, nil
	}
	client, err := Client(c)
	if err != nil {
		return nil, err
	}
	account, err := AccountPtr(c)
	if err != nil {
		return nil, err
	}
	found, errs := make([]api.Sandbox, len(names)), make([]error, len(names))
	sideBySide(len(names), func(i int) { found[i], errs[i] = sandboxNamed(c.Ctx, client, account, names[i], now(c)) })
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	ids := slices.Clone(refs)
	for i, ref := range refs {
		if at := slices.Index(names, ref); at >= 0 {
			ids[i] = found[at].ID
			c.Values[lookedUp+found[at].ID] = found[at]
		}
	}
	return ids, nil
}

// lookedUp starts the key, in the command's Values, of a sandbox its name's lookup answered: the sandbox's ID follows.
const lookedUp = "sandbox "

// asLookedUp is the sandbox as its name's lookup answered it a moment ago, and false where it was given by its ID.
func asLookedUp(c *cli.Context, id string) (api.Sandbox, bool) {
	s, ok := c.Values[lookedUp+id].(api.Sandbox)
	return s, ok
}

// sandboxesNamed is the sandboxes called name in the account, stopped ones too: none, the one, or several, which aren't all
// read once there are two, and more says there may be others.
func sandboxesNamed(ctx context.Context, client *api.Client, account *string, name string) (found []api.Sandbox, more bool, err error) {
	query := &api.ListSandboxesQuery{Account: account, All: api.Ptr(true), Name: &name, Limit: api.Ptr(int64(100))}
	for {
		page, err := client.ListSandboxes(ctx, query)
		if err != nil {
			return nil, false, err
		}
		for _, s := range page.Items {
			// An older gateway answers every sandbox, whatever name is asked for.
			if s.Name == name {
				found = append(found, s)
			}
		}
		if page.NextCursor == nil || len(found) > 1 {
			return found, page.NextCursor != nil, nil
		}
		query.Cursor = page.NextCursor
	}
}

// hintsName is what to call a sandbox being made in the commands offered after it: the name it was given, quoted for a
// shell, where that will name it alone, which is asked beside the create; else its ID. --account's sandboxes go by ID, as
// a command without it looks a name up in another account. A name another sandbox has is said on stderr: from then on it
// names neither. Two are all that is asked for: itself, as it may be listed by then, and another.
func hintsName(c *cli.Context, beside *extras, client *api.Client, account, name *string) func(api.Sandbox) string {
	_, elsewhere := c.Str("account")
	if name == nil || *name == "" || strings.HasPrefix(*name, "-") || isSandboxID(*name) {
		return func(s api.Sandbox) string { return s.ID }
	}
	asked := extra(beside, func(ctx context.Context) (*api.SandboxPage, error) {
		return client.ListSandboxes(ctx, &api.ListSandboxesQuery{Account: account, All: api.Ptr(true), Name: name, Limit: api.Ptr(int64(2))}, api.NoRetry())
	})
	return func(s api.Sandbox) string {
		got := asked()
		if got == nil {
			return s.ID
		}
		called := func(o api.Sandbox) bool { return o.Name == *name }
		another := slices.ContainsFunc(got.Items, func(o api.Sandbox) bool { return called(o) && o.ID != s.ID })
		// An older gateway answers every sandbox, whatever name is asked for: with more of them to come, these don't say.
		known := got.NextCursor == nil || !slices.ContainsFunc(got.Items, func(o api.Sandbox) bool { return !called(o) })
		if another && s.Name == *name {
			c.Note(fmt.Sprintf(`Another sandbox is called "%s" too, so commands can't tell them apart by name: use this one's ID, %s, or `+
				"give it another name with kantel rename %s <name>.", s.Name, s.ID, s.ID))
		}
		if !known || another || elsewhere || s.Name != *name {
			return s.ID
		}
		return ShellQuote(s.Name)
	}
}

// sandboxNamed is the one sandbox called name in the account, stopped ones too. Of several, the newest are
// listed, for the caller to choose from.
func sandboxNamed(ctx context.Context, client *api.Client, account *string, name string, at time.Time) (api.Sandbox, error) {
	found, more, err := sandboxesNamed(ctx, client, account, name)
	if err != nil {
		return api.Sandbox{}, err
	}
	switch len(found) {
	case 0:
		return api.Sandbox{}, &cli.Error{Message: fmt.Sprintf(`there is no sandbox called "%s" in this account`, name), Code: "not_found",
			Hint: "kantel list --all shows its sandboxes, and --account another account's.", Exit: cli.ExitFailed}
	case 1:
		return found[0], nil
	}
	several := fmt.Sprint(len(found))
	if more {
		several = "At least " + several
	}
	lines := []string{fmt.Sprintf(`%s sandboxes are called "%s": give the ID of the one you mean`, several, name)}
	for _, s := range found {
		lines = append(lines, fmt.Sprintf("  %s  %s, %s, made %s", s.ID, KindOf(s), s.State, cli.Ago(s.CreatedAt, at)))
	}
	return api.Sandbox{}, cli.Fail(strings.Join(lines, "\n"))
}
