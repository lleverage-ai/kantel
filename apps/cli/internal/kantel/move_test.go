package kantel

import (
	"encoding/json"
	"testing"
)

// Moving a stopped sandbox to another host: kantel move, with --to, --drop-memory and --no-wait, and how a sandbox
// that is moving reads.

func TestMoveSendsWhatWasAsked(t *testing.T) {
	moved := func(call) any {
		return sandbox(map[string]any{"type": "microvm", "hostId": "host_b", "hostName": "box-b"})
	}
	r := run(t, []string{"move", "sbx_test1", "--to", "host_b"},
		opts{routes: routes{"POST /v1/sandboxes/sbx_test1/move": moved}})
	eq(t, "exit", r.Code, 0)
	got, _ := json.Marshal(r.Calls[0].Body)
	eq(t, "body", string(got), `{"hostId":"host_b","wait":true}`)
	if r.Calls[0].Key == "" {
		t.Error("no Idempotency-Key on move")
	}
	contains(t, "out", r.Stdout, "Moved sbx_test1 (brisk-otter) to box-b")

	moving := func(call) any {
		return sandbox(map[string]any{"type": "microvm", "state": "moving", "move": map[string]any{"phase": "copying", "keepMemory": false, "startedAt": 1}})
	}
	r = run(t, []string{"move", "sbx_test1", "--drop-memory", "--no-wait"},
		opts{routes: routes{"POST /v1/sandboxes/sbx_test1/move": moving}})
	eq(t, "exit", r.Code, 0)
	got, _ = json.Marshal(r.Calls[0].Body)
	eq(t, "no-wait body", string(got), `{"keepMemory":false,"wait":false}`)
	contains(t, "out", r.Stdout, "sbx_test1 moving (copying)")

	r = run(t, []string{"move", "sbx_test1", "--wait", "--no-wait"}, opts{})
	eq(t, "refused", r.Code, 2)
	eq(t, "calls", len(r.Calls), 0)
}

// A host's name goes to Kantel as its ID, which is all a move takes; an ID goes as it is, with nothing looked up.
func TestMoveTakesAHostsName(t *testing.T) {
	named := func(items ...any) func(call) any {
		return func(call) any { return map[string]any{"items": items} }
	}
	host := func(id, name string) any { return map[string]any{"id": id, "name": name} }
	moved := func(call) any {
		return sandbox(map[string]any{"type": "microvm", "hostId": "host_b", "hostName": "box-b"})
	}
	forbidden := func(call) any { return kantelError(403, "forbidden", "Super-admins only") }
	move := "POST /v1/sandboxes/sbx_test1/move"
	to := func(ref string, r routes) result {
		return run(t, []string{"move", "sbx_test1", "--to", ref}, opts{routes: r})
	}

	r := to("box-b", routes{"GET /v1/hosts": named(host("host_a", "box-a"), host("host_b", "box-b")), "GET /v1/admin/hosts": forbidden, move: moved})
	eq(t, "exit", r.Code, 0)
	last := r.Calls[len(r.Calls)-1]
	eq(t, "the ID", last.Body["hostId"], any("host_b"))

	// A super-admin's: the deployment's own, where accounts have no hosts. One in both lists is one host.
	off := func(call) any { return kantelError(501, "not_supported", "No account hosts") }
	r = to("box-b", routes{"GET /v1/hosts": off, "GET /v1/admin/hosts": named(host("host_b", "box-b")), move: moved})
	eq(t, "admin exit", r.Code, 0)
	r = to("box-b", routes{"GET /v1/hosts": named(host("host_b", "box-b")), "GET /v1/admin/hosts": named(host("host_b", "box-b")), move: moved})
	eq(t, "in both", r.Code, 0)

	r = to("host_b", routes{move: moved})
	eq(t, "by ID exit", r.Code, 0)
	eq(t, "by ID calls", len(r.Calls), 1)

	// Neither moves anything.
	r = to("box-z", routes{"GET /v1/hosts": named(host("host_b", "box-b")), "GET /v1/admin/hosts": forbidden})
	eq(t, "unknown exit", r.Code, 1)
	contains(t, "unknown", r.Stderr, `there is no host called "box-z"`)
	r = to("box", routes{"GET /v1/hosts": named(host("host_b", "box"), host("host_c", "box")), "GET /v1/admin/hosts": forbidden})
	eq(t, "two exit", r.Code, 1)
	contains(t, "two", r.Stderr, "2 hosts are called box: give one's ID (host_b, host_c)")
}

// A move that kept its memory says so; one that restarted says why; a dry run lists each host's way and pause.
func TestMoveSaysWhatBecameOfItsMemory(t *testing.T) {
	kept := func(call) any {
		return sandbox(map[string]any{"type": "microvm", "hostId": "host_b", "hostName": "box-b", "moved": map[string]any{"at": 1, "keptMemory": true}})
	}
	r := run(t, []string{"move", "sbx_test1"}, opts{routes: routes{"POST /v1/sandboxes/sbx_test1/move": kept}})
	eq(t, "exit", r.Code, 0)
	contains(t, "kept", r.Stdout, "Its memory moved with it")

	restarted := func(call) any {
		return sandbox(map[string]any{"type": "microvm", "hostId": "host_b", "moved": map[string]any{"at": 1, "keptMemory": false, "restartReason": "The new host has another CPU than its host"}})
	}
	r = run(t, []string{"move", "sbx_test1"}, opts{routes: routes{"POST /v1/sandboxes/sbx_test1/move": restarted}})
	contains(t, "restarted", r.Stdout, "Its memory couldn't move: The new host has another CPU than its host.")

	plan := func(call) any {
		return map[string]any{"targets": []any{
			map[string]any{"hostId": "host_b", "keepsMemory": true, "pauseMs": 4300, "memoryBytes": 536870912, "bytesPerSecond": 125000000, "rateMeasured": false},
			map[string]any{"hostId": "host_c", "keepsMemory": false, "restartReason": "The new host has another CPU than its host"},
		}}
	}
	r = run(t, []string{"move", "sbx_test1", "--dry-run"}, opts{routes: routes{"GET /v1/sandboxes/sbx_test1/move": plan}})
	eq(t, "exit", r.Code, 0)
	eq(t, "dry-run calls", len(r.Calls), 1)
	contains(t, "keeps", r.Stdout, "keeps memory")
	contains(t, "pause", r.Stdout, "about 4s (rate assumed)")
	contains(t, "restarts", r.Stdout, "restarts: The new host has another CPU than its host")
}
