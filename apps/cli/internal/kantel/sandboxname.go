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
// before the command runs (Program.Prepare), so a command only ever has an ID. scp's <sandbox>:<path> asks for itself, and
// the MCP server for each tool call (mcp.go).

// sandboxWord is what an argument or flag that is a sandbox is called.
const sandboxWord = "sandbox"

// SandboxArg is a command's one argument, a sandbox's ID or name.
var SandboxArg = []cli.Arg{{Name: sandboxWord}}

// SandboxArgs is the argument of a command that takes one or more of them.
var SandboxArgs = []cli.Arg{{Name: sandboxWord, Variadic: true}}

func nameSandboxes(c *cli.Context) error {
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
	found, errs := make([]string, len(names)), make([]error, len(names))
	sideBySide(len(names), func(i int) { found[i], errs[i] = sandboxNamed(c.Ctx, client, account, names[i], now(c)) })
	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	ids := slices.Clone(refs)
	for i, ref := range refs {
		if at := slices.Index(names, ref); at >= 0 {
			ids[i] = found[at]
		}
	}
	return ids, nil
}

// sandboxesNamed is every sandbox called name in the account, stopped ones too.
func sandboxesNamed(ctx context.Context, client *api.Client, account *string, name string, opts ...api.CallOption) ([]api.Sandbox, error) {
	var found []api.Sandbox
	query := &api.ListSandboxesQuery{Account: account, All: api.Ptr(true), Name: &name, Limit: api.Ptr(int64(100))}
	for {
		page, err := client.ListSandboxes(ctx, query, opts...)
		if err != nil {
			return nil, err
		}
		for _, s := range page.Items {
			// An older gateway answers every sandbox, whatever name is asked for.
			if s.Name == name {
				found = append(found, s)
			}
		}
		if page.NextCursor == nil {
			return found, nil
		}
		query.Cursor = page.NextCursor
	}
}

// hintsName is what to call a sandbox being made in the commands offered after it: the name it was given, quoted for a
// shell, where that will name it alone, which is asked beside the create; else its ID. --account's sandboxes go by ID, as
// a command without it looks a name up in another account. A name another sandbox has is said on stderr: from then on it
// names neither.
func hintsName(c *cli.Context, beside *extras, client *api.Client, account, name *string) func(api.Sandbox) string {
	_, elsewhere := c.Str("account")
	if name == nil || *name == "" || strings.HasPrefix(*name, "-") || isSandboxID(*name) {
		return func(s api.Sandbox) string { return s.ID }
	}
	type answer struct {
		known bool
		named []api.Sandbox
	}
	asked := extra(beside, func(ctx context.Context) (answer, error) {
		named, err := sandboxesNamed(ctx, client, account, *name, api.NoRetry())
		return answer{true, named}, err
	})
	return func(s api.Sandbox) string {
		// It may be among them itself, as it is made meanwhile.
		got := asked()
		another := slices.ContainsFunc(got.named, func(o api.Sandbox) bool { return o.ID != s.ID })
		if another && s.Name == *name {
			c.Note(fmt.Sprintf(`Another sandbox is called "%s" too, so commands can't tell them apart by name: use this one's ID, %s, or `+
				"give it another name with kantel rename %s <name>.", s.Name, s.ID, s.ID))
		}
		if !got.known || another || elsewhere || s.Name != *name {
			return s.ID
		}
		return ShellQuote(s.Name)
	}
}

// sandboxNamed is the ID of the one sandbox called name in the account, stopped ones too. Several are listed, for the
// caller to choose from.
func sandboxNamed(ctx context.Context, client *api.Client, account *string, name string, at time.Time) (string, error) {
	found, err := sandboxesNamed(ctx, client, account, name)
	if err != nil {
		return "", err
	}
	switch len(found) {
	case 0:
		return "", &cli.Error{Message: fmt.Sprintf(`there is no sandbox called "%s" in this account`, name), Code: "not_found",
			Hint: "kantel list --all shows its sandboxes, and --account another account's.", Exit: cli.ExitFailed}
	case 1:
		return found[0].ID, nil
	}
	lines := []string{fmt.Sprintf(`%d sandboxes are called "%s": give the ID of the one you mean`, len(found), name)}
	for _, s := range found {
		lines = append(lines, fmt.Sprintf("  %s  %s, %s, made %s", s.ID, KindOf(s), s.State, cli.Ago(s.CreatedAt, at)))
	}
	return "", cli.Fail(strings.Join(lines, "\n"))
}
