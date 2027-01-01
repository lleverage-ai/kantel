package kantel

import (
	"encoding/json"
	"fmt"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Templates, to read: kantel new --template makes a sandbox from one. They are made and changed in the console.

// templates is the "Templates (experimental)" section.
func templates() cli.Section {
	return cli.Section{Title: "Templates (experimental)", Commands: []*cli.Command{
		templateListCommand(),
	}}
}

func templateListCommand() *cli.Command {
	return &cli.Command{
		Name: "template list", Summary: "The account's templates, which new microVMs can be made from",
		Details: "A template is a microVM's image, vCPUs and memory, variables, setup script and egress grants, which Kantel\n" +
			"builds once so that sandboxes made from it start quickly: kantel new --template <name> makes one. BUILD is how\n" +
			"its build stands. Templates are made and changed in the console, under Templates; a deployment may have them\n" +
			"off.",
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
			list, err := client.ListTemplates(c.Ctx, &api.ListTemplatesQuery{Account: account}, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, list, func() string {
				if len(list.Items) == 0 {
					return "No templates. Make one in the console, under Templates."
				}
				return templateTable(c, list.Items)
			})
			return nil
		},
	}
}

func templateTable(c *cli.Context, templates []api.Template) string {
	var rows [][]string
	for _, t := range templates {
		machine := ""
		if r := t.Spec.Resources; r != nil {
			machine = fmt.Sprintf("%d vCPU, %d MB", r.VCPUs, r.MemoryMb)
		}
		rows = append(rows, []string{t.ID, t.Name, fmt.Sprint(t.Version), machine, c.Style.State(string(t.Build.State)),
			fmt.Sprint(t.SandboxCount), cli.Ago(t.UpdatedAt, now(c))})
	}
	return cli.Table(c.Style, []string{"ID", "NAME", "VERSION", "MACHINE", "BUILD", "SANDBOXES", "UPDATED"}, rows)
}
