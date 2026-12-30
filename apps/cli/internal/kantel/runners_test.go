package kantel

import (
	"encoding/json"
	"testing"
	"time"
)

func githubRunners(id, owner string) map[string]any {
	at := time.Now().UnixMilli()
	kind := map[string]any{"label": "kantel-8vcpu", "template": "ci", "resources": map[string]any{"vcpus": 8, "memoryMb": 16384}}
	return map[string]any{"id": id, "accountId": "acc_1", "name": "ci", "appId": 7, "owner": owner, "scope": "organization",
		"pools": []any{kind}, "enabled": true, "webhookUrl": "https://kantel.test/hook", "createdAt": at, "updatedAt": at,
		"status": []any{map[string]any{"label": "kantel-8vcpu", "queued": 1, "starting": 0, "idle": 0, "busy": 1,
			"waitingSince": at - 14*60_000, "waitingFor": "No host has room"}}}
}

func runnerRoutes(connections ...map[string]any) routes {
	at := time.Now().UnixMilli()
	job := func(name, state string, more map[string]any) map[string]any {
		j := map[string]any{"id": name, "runId": 1, "repository": "octo-org/app", "name": name, "labels": []any{"kantel-8vcpu"},
			"pool": "kantel-8vcpu", "state": state, "queuedAt": at - 14*60_000}
		for k, v := range more {
			j[k] = v
		}
		return j
	}
	r := routes{"GET /v1/github-runners": func(call) any { return map[string]any{"items": connections} }}
	for _, c := range connections {
		path := "GET /v1/github-runners/" + c["id"].(string)
		r[path] = func(call) any { return c }
		r[path+"/jobs"] = func(call) any {
			return map[string]any{"items": []any{job("lint", "completed", nil), job("build", "in_progress", map[string]any{"sandboxId": "sbx_9"}),
				job("tests", "queued", nil)}}
		}
	}
	return r
}

func TestShowsTheRunnersQueueAndWhyJobsWait(t *testing.T) {
	r := runnerRoutes(githubRunners("ghr_1", "octo-org"))
	r["GET /v1/github-runners/ghr_1/check"] = func(call) any {
		return map[string]any{"problems": []any{"The App's webhook is off."}, "installUrl": "https://github.com/apps/x/installations/new"}
	}
	got := run(t, []string{"runners", "show"}, opts{routes: r})
	eq(t, "exit", got.Code, 0)
	for _, want := range []string{"octo-org", "The App's webhook is off.", "Install it: https://github.com/apps/x/installations/new",
		"No host has room", "tests  octo-org/app  kantel-8vcpu  waiting  14", "build  octo-org/app  kantel-8vcpu  running", "sbx_9"} {
		contains(t, "show", got.Stdout, want)
	}
	var shown struct {
		GithubRunners struct{ ID string }
		Problems      []string
		Jobs          struct{ Items []any }
	}
	if err := json.Unmarshal([]byte(run(t, []string{"runners", "show", "--json"}, opts{routes: r}).Stdout), &shown); err != nil {
		t.Fatal(err)
	}
	if shown.GithubRunners.ID != "ghr_1" || len(shown.Problems) != 2 || len(shown.Jobs.Items) != 3 {
		t.Errorf("json: %+v", shown)
	}
}

func TestPicksTheRunnersToShow(t *testing.T) {
	// From a gateway with no check: shown without it.
	r := runnerRoutes(githubRunners("ghr_1", "octo-org"), githubRunners("ghr_2", "hexa-org"))
	list := run(t, []string{"runners", "list"}, opts{routes: r})
	contains(t, "list", list.Stdout, "ghr_2  hexa-org  on")
	contains(t, "by owner", run(t, []string{"runners", "show", "Hexa-Org"}, opts{routes: r}).Stdout, "ghr_2")
	which := run(t, []string{"runners", "show"}, opts{routes: r})
	eq(t, "which", which.Code, 2)
	contains(t, "which", which.Stderr, "octo-org (ghr_1), hexa-org (ghr_2)")
	none := run(t, []string{"runners", "show"}, opts{routes: runnerRoutes()})
	contains(t, "none", none.Stderr, "Connect GitHub in the console")
}
