package kantel

// What kantel env show, kantel env list and kantel egress print. A protected variable's value is never printed: Kantel
// doesn't answer one, and should it ever, WithoutProtectedValues drops it before anything is shown.

import (
	"fmt"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

func indentLines(text string) string {
	lines := strings.Split(text, "\n")
	for i, l := range lines {
		lines[i] = "  " + l
	}
	return strings.Join(lines, "\n")
}

func envSection(c *cli.Context, title string, header []string, rows [][]string) string {
	if len(rows) == 0 {
		return title + ": none"
	}
	return title + ":\n" + indentLines(cli.Table(c.Style, header, rows))
}

// shownValue is a plain variable's value on one line.
func shownValue(value *string) string {
	if value == nil {
		return ""
	}
	if strings.ContainsAny(*value, "\n\r") {
		return string(marshalKey(*value))
	}
	return *value
}

// octal is a file's mode as octal, such as 0600.
func octal(mode int64) string { return fmt.Sprintf("%04o", mode) }

// describeEnvironment is kantel env show: the environment, its variables (a protected one's bindings, never its
// value), files, repos and grants.
func describeEnvironment(c *cli.Context, e api.Environment) string {
	var variables, files, repos, grants [][]string
	for _, v := range e.Variables {
		if v.Protected {
			variables = append(variables, []string{v.Name, "protected", bindingsText(v.Bindings)})
		} else {
			variables = append(variables, []string{v.Name, shownValue(v.Value), ""})
		}
	}
	for _, f := range e.Files {
		files = append(files, []string{f.Path, octal(f.Mode), cli.Bytes(float64(f.SizeBytes)), cli.Ago(f.UpdatedAt, now(c))})
	}
	for _, r := range e.Repos {
		repos = append(repos, []string{r.URL, Deref(r.Path), Deref(r.Ref)})
	}
	for _, g := range e.Grants {
		grants = append(grants, []string{g.ID, grantRule(g)})
	}
	lines := []string{
		cli.Fields(c.Style, []cli.Field{
			{"id", e.ID},
			{"name", e.Name},
			{"description", Deref(e.Description)},
			{"sandboxes", fmt.Sprint(e.SandboxCount)},
			{"updated", cli.Timestamp(e.UpdatedAt) + " (" + cli.Ago(e.UpdatedAt, now(c)) + ")"},
		}),
		"",
		envSection(c, "Variables", []string{"NAME", "VALUE", "SENT ONLY TO"}, variables),
		envSection(c, "Files", []string{"PATH", "MODE", "SIZE", "UPDATED"}, files),
		envSection(c, "Repos", []string{"URL", "PATH", "REF"}, repos),
		envSection(c, "Grants", []string{"ID", "RULE"}, grants),
	}
	if e.GitSigning != nil {
		s := e.GitSigning
		lines = append(lines, envSection(c, "Git signing",
			[]string{"FORMAT", "KEY ID", "FINGERPRINT", "ALLOWED EMAILS", "UPDATED"},
			[][]string{{string(s.Format), s.KeyID, s.Fingerprint, strings.Join(s.AllowedEmails, ", "), cli.Ago(s.UpdatedAt, now(c))}}))
	}
	return strings.Join(lines, "\n")
}

// environmentTable is kantel env list.
func environmentTable(c *cli.Context, environments []api.Environment) string {
	var rows [][]string
	for _, e := range environments {
		rows = append(rows, []string{e.ID, e.Name, fmt.Sprint(len(e.Variables)), fmt.Sprint(len(e.Files)),
			fmt.Sprint(len(e.Repos)), fmt.Sprint(len(e.Grants)), fmt.Sprint(e.SandboxCount), cli.Ago(e.UpdatedAt, now(c))})
	}
	return cli.Table(c.Style, []string{"ID", "NAME", "VARIABLES", "FILES", "REPOS", "GRANTS", "SANDBOXES", "UPDATED"}, rows)
}

// destination is where a request went: its host, a port other than 443 or 80, and its path (never the query).
func destination(e api.EgressEntry) string {
	port := ""
	if e.Port != 443 && e.Port != 80 {
		port = fmt.Sprintf(":%d", e.Port)
	}
	return e.Host + port + Deref(e.Path)
}

// describeEgress is kantel egress: what the sandbox has, then its log as a table, newest first as Kantel answers it.
func describeEgress(c *cli.Context, egress api.SandboxEgress, entries []api.EgressEntry, deniedOnly bool) string {
	// Its environments in order; from an older Kantel, the one it was made from.
	var ids []string
	names := map[string]string{}
	for _, e := range egress.Environments {
		ids = append(ids, e.ID)
		names[e.ID] = e.Name
	}
	if len(ids) == 0 && egress.Environment != nil {
		ids = []string{egress.Environment.ID}
		names[egress.Environment.ID] = egress.Environment.Name
	}
	var protected, grants []string
	for _, v := range egress.ProtectedVariables {
		from := ""
		// With more than one environment, which of them the value comes from.
		if v.EnvironmentID != nil && len(ids) > 1 {
			from = " from " + environmentsText([]string{*v.EnvironmentID}, names)
		}
		protected = append(protected, fmt.Sprintf("%s (%s…) to %s%s", v.Name, v.PlaceholderPrefix, bindingsText(v.Bindings), from))
	}
	for _, g := range egress.EnvironmentGrants {
		grants = append(grants, fmt.Sprintf("%s (environment, %s)", grantRule(g), g.ID))
	}
	for _, g := range egress.Grants {
		grants = append(grants, fmt.Sprintf("%s (sandbox, %s)", grantRule(g), g.ID))
	}
	head := cli.Fields(c.Style, []cli.Field{
		{"sandbox", egress.SandboxID + " (" + egress.SandboxName + ")"},
		{"environments", environmentsText(ids, names)},
		{"protected", strings.Join(protected, "; ")},
		{"grants", strings.Join(grants, "; ")},
	})
	if len(entries) == 0 {
		if deniedOnly {
			return head + "\n\nNo refused requests."
		}
		return head + "\n\nNo requests yet."
	}
	var rows [][]string
	for _, e := range entries {
		decision := string(e.Decision)
		if e.Status != nil {
			decision += fmt.Sprintf(" %d", *e.Status)
		}
		var why []string
		if e.Code != nil && *e.Code != "" {
			why = append(why, *e.Code)
		}
		rule := e.Rule
		if rule == nil {
			rule = e.Reason
		}
		if rule != nil && *rule != "" {
			why = append(why, *rule)
		}
		at := cliTime(e.At)
		rows = append(rows, []string{at, e.Method, destination(e), decision, strings.Join(why, ": "), strings.Join(e.Swapped, ",")})
	}
	return head + "\n\n" + cli.Table(c.Style, []string{"TIME", "METHOD", "DESTINATION", "DECISION", "CODE/RULE", "SWAPPED"}, rows)
}

// cliTime is a log entry's time, to the second: 2026-11-03 14:05:09.
func cliTime(at int64) string { return time.UnixMilli(at).UTC().Format("2006-01-02 15:04:05") }
