package kantel

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func templatesOff(call) any {
	return kantelError(501, "not_supported", "Templates are off on this deployment (KANTEL_TEMPLATES)")
}

func TestTemplateList(t *testing.T) {
	webDev := map[string]any{"id": "tpl_web1", "accountId": "acc_1", "name": "web-dev", "version": 3, "sandboxCount": 2,
		"spec":  map[string]any{"resources": map[string]any{"vcpus": 4, "memoryMb": 8192}, "env": map[string]any{"A": "1"}},
		"build": map[string]any{"state": "ready"}, "createdBy": map[string]any{"kind": "user", "id": "usr_1"},
		"createdAt": 1, "updatedAt": time.Now().Add(-2 * time.Hour).UnixMilli()}
	answers := func(items ...any) routes {
		return routes{"GET /v1/templates": func(call) any { return map[string]any{"items": append([]any{}, items...)} }}
	}
	for _, name := range []string{"list", "ls"} {
		r := run(t, []string{"template", name, "--account", "acc_1"}, opts{routes: answers(webDev)})
		eq(t, "exit", r.Code, 0)
		matches(t, "header", r.Stdout, `^ID\s+NAME\s+VERSION\s+MACHINE\s+BUILD\s+SANDBOXES\s+UPDATED\n`)
		matches(t, "row", r.Stdout, `tpl_web1\s+web-dev\s+3\s+4 vCPU, 8 GB memory\s+ready\s+2\s+2h`)
		eq(t, "account", strings.Join(last(r).Query["account"], ","), "acc_1")
	}
	asJSON := run(t, []string{"template", "list", "--json"}, opts{routes: answers(webDev)})
	var got struct{ Items []map[string]any }
	if err := json.Unmarshal([]byte(asJSON.Stdout), &got); err != nil {
		t.Fatal(err)
	}
	eq(t, "its spec too", len(got.Items[0]["spec"].(map[string]any)), 2)
	none := run(t, []string{"template", "list"}, opts{routes: answers()})
	eq(t, "none", none.Stdout, "No templates. Make one in the console, under Templates.\n")
}

// Where the deployment has them off, both say so in one line.
func TestTemplatesOff(t *testing.T) {
	const off = "kantel: not_supported: Templates are off on this deployment (KANTEL_TEMPLATES)\n"
	listed := run(t, []string{"template", "list"}, opts{routes: routes{"GET /v1/templates": templatesOff}})
	eq(t, "list exit", listed.Code, 1)
	eq(t, "list", listed.Stderr, off)
	made := run(t, []string{"new", "--template", "web-dev"}, opts{routes: routes{"POST /v1/sandboxes": templatesOff}})
	eq(t, "new exit", made.Code, 1)
	eq(t, "new", made.Stderr, off)
	eq(t, "new asks once", len(made.Calls), 1)
}

func TestNewFromATemplate(t *testing.T) {
	made := routes{"POST /v1/sandboxes": func(call) any { return sandbox(map[string]any{"type": "microvm"}) }}
	for line, want := range map[string]string{
		"--template web-dev": `{"template":"web-dev","type":"microvm","wait":true}`,
		"--template web-dev --type microvm --size large --disk 60":    `{"template":"web-dev","type":"microvm","size":"large","resources":{"diskGb":60},"wait":true}`,
		"--template tpl_web1 --vcpus 8 --memory 16 --env A=1 --env b": `{"template":"tpl_web1","type":"microvm","resources":{"vcpus":8,"memoryMb":16384},"env":{"A":"1"},"environment":"b","wait":true}`,
	} {
		r := run(t, append([]string{"new"}, strings.Fields(line)...), opts{routes: made})
		eq(t, line, r.Code, 0)
		jsonEq(t, line, r.Calls[0].Body, want)
	}
	for line, why := range map[string]string{
		"--from ci":                           "give --template or --from, not both",
		"--image ubuntu-26.04":                "a template names its own image: leave out --image",
		"--type isolate":                      "--template makes a microVM, not an isolate",
		"--auto-upgrade":                      "--auto-upgrade is an isolate's: --template makes a microVM",
		"--auto-upgrade-from ci":              "--auto-upgrade is an isolate's: --template makes a microVM",
		"--auto-upgrade --vcpus 2 --memory 4": "--auto-upgrade is an isolate's: --template makes a microVM",
	} {
		r := run(t, append([]string{"new", "--template", "web-dev"}, strings.Fields(line)...), opts{routes: made})
		eq(t, line, r.Code, 2)
		contains(t, line, r.Stderr, why)
		eq(t, line+" calls", len(r.Calls), 0)
	}
}
