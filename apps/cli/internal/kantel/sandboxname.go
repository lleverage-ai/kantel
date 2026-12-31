package kantel

import (
	"fmt"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Sandboxes by name. An argument or flag called sandbox is a sandbox's ID or its name; nameSandboxes makes each an ID
// before the command runs (Program.Prepare), so a command only ever has an ID. scp's <sandbox>:<path> asks for itself.

// sandboxWord is what an argument or flag that is a sandbox is called.
const sandboxWord = "sandbox"

// SandboxArg is a command's one argument, a sandbox's ID or name.
var SandboxArg = []cli.Arg{{Name: sandboxWord}}

// SandboxArgs is the argument of a command that takes one or more of them.
var SandboxArgs = []cli.Arg{{Name: sandboxWord, Variadic: true}}

func nameSandboxes(c *cli.Context) error {
	for i, arg := range c.Command.Args {
		if arg.Name != sandboxWord {
			continue
		}
		for at := i; at < len(c.Args) && (at == i || arg.Variadic); at++ {
			id, err := sandboxID(c, c.Args[at])
			if err != nil {
				return err
			}
			c.Args[at] = id
		}
	}
	named := c.List(sandboxWord)
	for i, ref := range named {
		id, err := sandboxID(c, ref)
		if err != nil {
			return err
		}
		named[i] = id
	}
	return nil
}

// sandboxID is the ID of the sandbox ref names: ref itself where it is an ID, which always wins and asks Kantel nothing;
// else the one sandbox of that name in the account, stopped ones too. Several are listed, for the caller to choose from.
func sandboxID(c *cli.Context, ref string) (string, error) {
	if strings.HasPrefix(ref, "sbx_") {
		return ref, nil
	}
	client, err := Client(c)
	if err != nil {
		return "", err
	}
	account, err := AccountPtr(c)
	if err != nil {
		return "", err
	}
	var found []api.Sandbox
	query := &api.ListSandboxesQuery{Account: account, All: api.Ptr(true), Name: &ref, Limit: api.Ptr(int64(100))}
	for {
		page, err := client.ListSandboxes(c.Ctx, query)
		if err != nil {
			return "", err
		}
		for _, s := range page.Items {
			// An older gateway answers every sandbox, whatever name is asked for.
			if s.Name == ref {
				found = append(found, s)
			}
		}
		if page.NextCursor == nil {
			break
		}
		query.Cursor = page.NextCursor
	}
	switch len(found) {
	case 0:
		return "", &cli.Error{Message: fmt.Sprintf(`there is no sandbox called "%s" in this account`, ref), Code: "not_found",
			Hint: "kantel list --all shows its sandboxes, and --account another account's.", Exit: cli.ExitFailed}
	case 1:
		return found[0].ID, nil
	}
	lines := []string{fmt.Sprintf(`%d sandboxes are called "%s": give the ID of the one you mean`, len(found), ref)}
	for _, s := range found {
		lines = append(lines, fmt.Sprintf("  %s  %s, %s, made %s", s.ID, KindOf(s), s.State, cli.Ago(s.CreatedAt, now(c))))
	}
	return "", cli.Fail(strings.Join(lines, "\n"))
}
