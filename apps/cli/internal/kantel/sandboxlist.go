package kantel

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// kantel list, in one account or in each of them.

func listCommand() *cli.Command {
	return &cli.Command{
		Name:    "list",
		Summary: "List running sandboxes, or all of them",
		Meant:   cli.StrayFor("info", "all", "label", "on", "mine", "cursor"),
		Flags: []cli.Flag{
			{Name: "all", Type: cli.Bool, Tried: []string{"a"}, Description: "Include stopped, paused and errored ones"},
			{Name: "label", Type: cli.String, Multiple: true, Value: "<k=v>", Description: "Only those with this label"},
			{Name: "on", Type: cli.String, Value: "<host>", Description: "Only those on this host, its name or ID"},
			{Name: "mine", Type: cli.Bool, Description: "Only your own, not the ones others share in an organisation"},
			{Name: "every-account", Type: cli.Bool, Description: "In each of your accounts, with an ACCOUNT column (a personal token's)"},
			cursorFlag,
		},
		Examples: []cli.Example{
			{What: "The running ones", Line: "kantel list"},
			{What: "Every one of yours, stopped ones too, in all your accounts", Line: "kantel list --all --mine --every-account"},
			{What: "Those with a label, as JSON", Line: "kantel list --label team=web --json"},
		},
		Run: func(c *cli.Context) error {
			all, mine := c.Bool("all"), c.Bool("mine")
			labels, err := Pairs(c.List("label"), "--label")
			if err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			query := &api.ListSandboxesQuery{Label: labels, Host: StrPtr(c, "on"), Cursor: StrPtr(c, "cursor")}
			if all {
				query.All = api.Ptr(true)
			}
			if mine {
				query.Mine = api.Ptr(true)
			}
			if c.Bool("every-account") {
				return listEveryAccount(c, client, query)
			}
			if query.Account, err = AccountPtr(c); err != nil {
				return err
			}
			var waitAll func() allSandboxesResult
			if !all && !c.JSON && query.Cursor == nil {
				var stopAll func()
				waitAll, stopAll = allSandboxesMeanwhile(c, client, *query)
				defer stopAll()
			}
			var raw json.RawMessage
			page, err := client.ListSandboxes(c.Ctx, query, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, page, func() string {
				if len(page.Items) == 0 {
					if all {
						return noSandboxes
					}
					return noRunningSandboxes
				}
				// The next page's command keeps this one's filters: the cursor is an offset into the same filtered list.
				command := []string{"kantel list"}
				if all {
					command = append(command, "--all")
				}
				if mine {
					command = append(command, "--mine")
				}
				for _, l := range c.List("label") {
					command = append(command, "--label", ShellQuote(l))
				}
				if on, ok := c.Str("on"); ok {
					command = append(command, "--on", ShellQuote(on))
				}
				return SandboxTable(c, page.Items) + More(c, page.NextCursor, strings.Join(command, " "))
			})
			if !all && !c.JSON && page.NextCursor == nil {
				if note := notShown(waitAll, page.Items); note != "" {
					c.Note(note)
				}
			}
			return nil
		},
	}
}

// What an empty list says: how to make a sandbox too.
const (
	noSandboxes        = "No sandboxes. To make one: kantel new"
	noRunningSandboxes = "No running sandboxes. To make one: kantel new"
)

// onlyRunningShown is what a list without --all leaves out, where it can't say how many.
const onlyRunningShown = "Stopped, paused and failed sandboxes aren't shown; --all shows them."

type allSandboxesResult struct {
	page *api.SandboxPage
	err  error
}

// allSandboxesMeanwhile asks once for a page of the same list with all=true beside the running list, so kantel list
// doesn't wait a second round trip just to say what it left out. Callers must call stop so the goroutine finishes
// before returning.
func allSandboxesMeanwhile(c *cli.Context, client *api.Client, query api.ListSandboxesQuery) (wait func() allSandboxesResult, stop func()) {
	ctx, cancel := withTimeout(c, 2*time.Second)
	query.All = api.Ptr(true)
	answer := make(chan allSandboxesResult, 1)
	go func() {
		page, err := client.ListSandboxes(ctx, &query, api.NoRetry())
		answer <- allSandboxesResult{page, err}
	}()
	var once sync.Once
	var res allSandboxesResult
	finish := func() allSandboxesResult {
		once.Do(func() {
			res = <-answer
			cancel()
		})
		return res
	}
	return finish, func() {
		cancel()
		finish()
	}
}

// notShown is what the list query answered leaves out, by state: "2 not shown: 1 in error, 1 stopped; --all shows them."
// Where waitAll is nil (a later page) or failed, it gives no numbers.
func notShown(waitAll func() allSandboxesResult, shown []api.Sandbox) string {
	if waitAll == nil {
		return onlyRunningShown
	}
	got := waitAll()
	if got.err != nil {
		return onlyRunningShown
	}
	page := got.page
	listed := map[string]bool{}
	for _, s := range shown {
		listed[s.ID] = true
	}
	count, states := 0, map[string]int{}
	for _, s := range page.Items {
		if !listed[s.ID] {
			count++
			states[string(s.State)]++
		}
	}
	if count == 0 {
		if page.NextCursor != nil {
			return onlyRunningShown
		}
		return ""
	}
	var parts []string
	for _, state := range sortedKeys(states) {
		in := ""
		if state == string(api.SandboxStateError) {
			in = "in "
		}
		parts = append(parts, fmt.Sprintf("%d %s%s", states[state], in, state))
	}
	atLeast := ""
	if page.NextCursor != nil {
		atLeast = "At least "
	}
	return fmt.Sprintf("%s%d not shown: %s; --all shows them.", atLeast, count, strings.Join(parts, ", "))
}

// accountsAtOnce is how many accounts list --every-account asks about at once.
const accountsAtOnce = 6

// listEveryAccount lists the sandboxes in each account the caller may act in, every page of each, the accounts in their
// own order. An account it can't list in is named on stderr and left out, and the exit code is 1.
func listEveryAccount(c *cli.Context, client *api.Client, query *api.ListSandboxesQuery) error {
	if query.Cursor != nil {
		return cli.Usage("--every-account lists every page: leave out --cursor")
	}
	accounts, err := client.ListAccounts(c.Ctx)
	if err != nil {
		return err
	}
	type listed struct {
		items []api.Sandbox
		err   error
	}
	lists := make([]listed, len(accounts.Items))
	slots := make(chan struct{}, accountsAtOnce)
	var wg sync.WaitGroup
	for i, a := range accounts.Items {
		wg.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			q := *query
			q.Account = &a.ID
			for {
				page, err := client.ListSandboxes(c.Ctx, &q)
				if err != nil {
					lists[i].err = err
					return
				}
				lists[i].items = append(lists[i].items, page.Items...)
				if page.NextCursor == nil {
					return
				}
				q.Cursor = page.NextCursor
			}
		})
	}
	wg.Wait()
	found := []api.Sandbox{}
	failed := false
	names := map[string]string{}
	for i, a := range accounts.Items {
		names[a.ID] = a.Name
		if a.Kind == api.AccountKindPersonal {
			names[a.ID] = "personal"
		}
		found = append(found, lists[i].items...)
		if err := lists[i].err; err != nil {
			failed = true
			c.Note(fmt.Sprintf("kantel: couldn't list %s: %v", accountLabel(a), err))
		}
	}
	c.Emit(nil, map[string]any{"items": found}, func() string {
		if len(found) == 0 {
			if query.All != nil {
				return noSandboxes
			}
			return noRunningSandboxes
		}
		var rows [][]string
		for _, s := range found {
			name := names[s.AccountID]
			if name == "" {
				name = s.AccountID
			}
			by := s.CreatedBy.ID
			if s.CreatedBy.Name != nil {
				by = *s.CreatedBy.Name
			}
			rows = append(rows, []string{name, s.ID, s.Name, KindOf(s), c.Style.State(StateOf(s)), by})
		}
		return cli.Table(c.Style, []string{"ACCOUNT", "ID", "NAME", "TYPE", "STATE", "BY"}, rows)
	})
	if query.All == nil && !c.JSON {
		c.Note(onlyRunningShown)
	}
	if failed {
		return cli.ExitCode(cli.ExitFailed)
	}
	return nil
}

// accountLabel is an account as a person reads it: `Acme (acc_7f3k2m9q)`, or `your personal account (…)`.
func accountLabel(a api.Account) string {
	if a.Kind == api.AccountKindPersonal {
		return "your personal account (" + a.ID + ")"
	}
	return a.Name + " (" + a.ID + ")"
}
