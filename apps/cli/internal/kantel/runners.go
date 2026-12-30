package kantel

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// GitHub Actions runners, to read: whether they work, their queue and why jobs wait. They are set up in the console,
// where GitHub can send the browser back to (Settings, Runners).

const runnersSetUp = "Connect GitHub in the console, under Settings, Runners."

// runners is the "GitHub Actions runners (experimental)" section.
func runners() cli.Section {
	return cli.Section{Title: "GitHub Actions runners (experimental)", Commands: []*cli.Command{
		{
			Name: "runners list", Summary: "The GitHub organisations the account runs jobs for",
			Run: func(c *cli.Context) error {
				var raw json.RawMessage
				list, err := listRunners(c, &raw)
				if err != nil {
					return err
				}
				c.Emit(raw, list, func() string {
					if len(list) == 0 {
						return "No runners. " + runnersSetUp
					}
					var rows [][]string
					for _, r := range list {
						labels := make([]string, len(r.Pools))
						for i, kind := range r.Pools {
							labels[i] = kind.Label
						}
						rows = append(rows, []string{r.ID, r.Owner, runnersState(c, r), lastWebhook(c, r), strings.Join(labels, ", ")})
					}
					return cli.Table(c.Style, []string{"ID", "GITHUB", "STATE", "LAST WEBHOOK", "RUNS-ON"}, rows)
				})
				return nil
			},
		},
		{
			Name: "runners show", Summary: "Its queue, its runners and why jobs wait",
			Args: []cli.Arg{{Name: "github", Optional: true}},
			Details: "Give a connection's ID or its GitHub organisation; with only one, neither. Problems are what GitHub says\n" +
				"keeps jobs from getting runners. --json has the connection, the problems and its jobs, newest first.",
			Examples: []cli.Example{
				{What: "The only connection", Line: "kantel runners show"},
				{What: "One of several, by its organisation", Line: "kantel runners show octo-org"},
			},
			Run: showRunners,
		},
	}}
}

func listRunners(c *cli.Context, raw *json.RawMessage) ([]api.GithubRunners, error) {
	client, err := Client(c)
	if err != nil {
		return nil, err
	}
	account, err := AccountPtr(c)
	if err != nil {
		return nil, err
	}
	list, err := client.ListGithubRunners(c.Ctx, &api.ListGithubRunnersQuery{Account: account}, api.Raw(raw))
	if err != nil {
		return nil, err
	}
	return list.Items, nil
}

// runnersID is the connection the command names, by ID or GitHub organisation, or the account's only one.
func runnersID(c *cli.Context) (string, error) {
	ref, named := c.Optional(0)
	if strings.HasPrefix(ref, "ghr_") {
		return ref, nil
	}
	list, err := listRunners(c, new(json.RawMessage))
	if err != nil {
		return "", err
	}
	var found, owners []string
	for _, r := range list {
		owners = append(owners, r.Owner+" ("+r.ID+")")
		if !named || strings.EqualFold(r.Owner, ref) {
			found = append(found, r.ID)
		}
	}
	switch {
	case len(list) == 0:
		return "", cli.Fail("the account has no runners. " + runnersSetUp)
	case len(found) == 1:
		return found[0], nil
	case len(found) == 0:
		return "", cli.Fail(fmt.Sprintf(`no runners for "%s": there are %s`, ref, strings.Join(owners, ", ")))
	}
	return "", cli.Usage("say which: " + strings.Join(owners, ", "))
}

func showRunners(c *cli.Context) error {
	id, err := runnersID(c)
	if err != nil {
		return err
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	var raw, rawJobs json.RawMessage
	r, err := client.GetGithubRunners(c.Ctx, id, api.Raw(&raw))
	if err != nil {
		return err
	}
	jobs, err := client.ListGithubRunnerJobs(c.Ctx, id, api.Raw(&rawJobs))
	if err != nil {
		return err
	}
	problems := runnerProblems(c, client, *r)
	shown := map[string]any{"githubRunners": raw, "problems": problems, "jobs": rawJobs}
	c.Emit(nil, shown, func() string { return describeRunners(c, *r, problems, jobs.Items) })
	return nil
}

// runnerProblems is what GitHub says keeps jobs from getting runners; none known where Kantel can't say, as a gateway
// from before the check can't.
func runnerProblems(c *cli.Context, client *api.Client, r api.GithubRunners) []string {
	check, err := client.CheckGithubRunners(c.Ctx, r.ID)
	if err != nil {
		var apiErr *api.Error
		if !errors.As(err, &apiErr) || apiErr.Status != 404 {
			c.Note("kantel: couldn't check with GitHub: " + err.Error())
		}
		return []string{}
	}
	problems := append([]string{}, check.Problems...)
	if check.InstallURL != nil {
		problems = append(problems, "The App isn't installed on "+r.Owner+". Install it: "+*check.InstallURL)
	}
	return problems
}

func runnersState(c *cli.Context, r api.GithubRunners) string {
	if !r.Enabled {
		return c.Style.State("paused")
	}
	return c.Style.State("on")
}

func lastWebhook(c *cli.Context, r api.GithubRunners) string {
	if r.LastWebhookAt == nil {
		return "never"
	}
	return cli.Ago(*r.LastWebhookAt, now(c))
}

func describeRunners(c *cli.Context, r api.GithubRunners, problems []string, jobs []api.GithubRunnerJob) string {
	failure := ""
	if r.LastError != nil {
		failure = r.LastError.Message + ", " + cli.Ago(r.LastError.At, now(c))
	}
	parts := []string{cli.Fields(c.Style, []cli.Field{
		{"github", r.Owner}, {"id", r.ID}, {"state", runnersState(c, r)}, {"last webhook", lastWebhook(c, r)}, {"last failure", failure},
	})}
	if len(problems) > 0 {
		parts = append(parts, c.Style.Paint(cli.Bold, "Problems")+"\n  "+strings.Join(problems, "\n  "))
	}
	if len(r.Status) == 0 {
		return strings.Join(append(parts, "No runners yet: add one in the console, then name its label in a job's runs-on."), "\n\n")
	}
	why := map[string]string{}
	var rows [][]string
	for _, kind := range r.Status {
		waiting := ""
		if kind.WaitingSince != nil {
			waiting = waited(c, *kind.WaitingSince)
		}
		why[kind.Label] = Deref(kind.WaitingFor)
		rows = append(rows, []string{kind.Label, fmt.Sprint(kind.Queued), waiting, fmt.Sprint(kind.Starting), fmt.Sprint(kind.Idle),
			fmt.Sprint(kind.Busy), Deref(kind.WaitingFor)})
	}
	parts = append(parts, cli.Table(c.Style, []string{"RUNS-ON", "WAITING", "LONGEST", "STARTING", "IDLE", "BUSY", "WHY"}, rows))
	rows = nil
	// Those waiting first, the oldest at the top, as they are served; then those running.
	for i := len(jobs) - 1; i >= 0; i-- {
		if j := jobs[i]; j.State == api.GithubRunnerJobStateQueued {
			rows = append(rows, []string{j.Name, j.Repository, Deref(j.Pool), "waiting", waited(c, j.QueuedAt), why[Deref(j.Pool)]})
		}
	}
	for _, j := range jobs {
		if j.State == api.GithubRunnerJobStateInProgress {
			since := j.QueuedAt
			if j.StartedAt != nil {
				since = *j.StartedAt
			}
			rows = append(rows, []string{j.Name, j.Repository, Deref(j.Pool), "running", waited(c, since), Deref(j.SandboxID)})
		}
	}
	if len(rows) == 0 {
		return strings.Join(append(parts, "No jobs waiting or running."), "\n\n")
	}
	return strings.Join(append(parts, cli.Table(c.Style, []string{"JOB", "REPOSITORY", "RUNS-ON", "STATE", "FOR", ""}, rows)), "\n\n")
}

// waited is how long it is since at: "14m".
func waited(c *cli.Context, at int64) string {
	return cli.Duration(max(0, float64(now(c).UnixMilli()-at)/1000))
}
