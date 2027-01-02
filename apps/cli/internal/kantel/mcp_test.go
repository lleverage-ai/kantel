package kantel

// The MCP server: its JSON-RPC handshake, its tools and their arguments, and Kantel's errors as tool results.

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

func mcpSandbox(fields map[string]any) map[string]any {
	s := map[string]any{
		"id": "sbx_mcp1", "accountId": "acc_1", "name": "calm-heron", "subdomain": "calm-heron", "type": "isolate",
		"state": "running", "visibility": "private", "grants": []any{},
		"capabilities": map[string]any{"exec": true, "files": true, "ssh": false, "desktop": false, "browser": false,
			"ports": true, "docker": false, "kvm": false, "pause": false},
		"labels": map[string]any{}, "autoStopMinutes": 60, "createdBy": map[string]any{"kind": "api_key", "id": "key_1"},
		"createdAt": 0, "cost": map[string]any{"currency": "USD", "total": 0, "ratePerHour": 0},
		"usage": map[string]any{"runningSeconds": 0, "cpuSeconds": 0, "recentCpu": []any{}, "recentMemory": []any{}},
	}
	for k, v := range fields {
		s[k] = v
	}
	return s
}

func mcpCommandJSON(fields map[string]any) map[string]any {
	c := map[string]any{"id": "cmd_1", "sandboxId": "sbx_mcp1", "command": "echo hi", "state": "exited", "exitCode": 0,
		"stdout": "hi\n", "stderr": "", "truncated": false, "startedAt": 0, "durationMs": 12}
	for k, v := range fields {
		if v == nil {
			delete(c, k)
			continue
		}
		c[k] = v
	}
	return c
}

func runningCommand(fields map[string]any) map[string]any {
	base := map[string]any{"id": "cmd_long", "command": "make", "state": "running", "stdout": "", "exitCode": nil}
	for k, v := range fields {
		base[k] = v
	}
	return mcpCommandJSON(base)
}

func conflict(details map[string]any, message string) reply {
	return reply{Status: 409, Body: map[string]any{"error": map[string]any{"code": "conflict", "message": message, "details": details}}}
}

// mcpRoutes is a fake Kantel for the server; pollsUntilDone is how many polls cmd_long runs for.
func mcpRoutes(pollsUntilDone *atomic.Int64) routes {
	full := mcpSandbox(map[string]any{"id": "sbx_full", "state": "error",
		"reason": "No host can take a microVM of size default (full)", "placementReason": "insufficient_capacity"})
	return routes{
		"POST /v1/sandboxes": func(call) any { return mcpSandbox(nil) },
		"POST /v1/sandboxes/sbx_mcp1/upgrade": func(call) any {
			return mcpSandbox(map[string]any{"type": "microvm", "size": "default"})
		},
		"POST /v1/sandboxes/sbx_mcp1/commands": func(c call) any {
			if c.Body["detached"] == true {
				return runningCommand(nil)
			}
			return mcpCommandJSON(nil)
		},
		"POST /v1/sandboxes/sbx_slow/commands": func(call) any {
			time.Sleep(120 * time.Millisecond)
			return mcpCommandJSON(nil)
		},
		// Slow, like a request that can't be aborted.
		"POST /v1/sandboxes/sbx_slow/browser": func(call) any {
			time.Sleep(300 * time.Millisecond)
			return map[string]any{"url": "https://view.test", "cdpUrl": "wss://cdp.test", "embedUrl": "", "surface": "browser",
				"expiresAt": 0, "viewOnly": false}
		},
		"GET /v1/sandboxes/sbx_mcp1/commands/cmd_long": func(call) any {
			if pollsUntilDone.Add(-1) > 0 {
				return runningCommand(nil)
			}
			return runningCommand(map[string]any{"state": "exited", "exitCode": 0, "stdout": "built\n"})
		},
		"GET /v1/sandboxes/sbx_mcp1/commands": func(call) any {
			return map[string]any{"items": []any{runningCommand(map[string]any{"stdout": "lots"}), mcpCommandJSON(nil)}}
		},
		"GET /v1/sandboxes/sbx_many/commands": func(c call) any {
			if url.Values(c.Query).Get("cursor") == "c2" {
				return map[string]any{"items": []any{mcpCommandJSON(map[string]any{"id": "cmd_old"})}}
			}
			return map[string]any{"items": []any{mcpCommandJSON(map[string]any{"id": "cmd_new"})}, "nextCursor": "c2"}
		},
		"DELETE /v1/sandboxes/sbx_mcp1/commands/cmd_long": func(call) any {
			return runningCommand(map[string]any{"state": "killed", "exitCode": 137})
		},
		"GET /v1/sandboxes/sbx_gone": func(call) any { return kantelError(404, "not_found", "No such sandbox") },
		"POST /v1/sandboxes/sbx_held/commands": func(call) any {
			return conflict(map[string]any{"idempotencyKey": "held"},
				"A call with this Idempotency-Key didn't finish, so whether it took effect is unknown")
		},
		"POST /v1/sandboxes/sbx_stopped/commands": func(call) any {
			return conflict(map[string]any{"code": "sandbox_stopped", "sandboxId": "sbx_stopped", "state": "stopped",
				"stopReason": "auto-stop", "hint": "Resume it with kantel resume sbx_stopped or POST /v1/sandboxes/sbx_stopped/resume, then try again"},
				"The sandbox is stopped (auto-stop); resume it first")
		},
		"POST /v1/sandboxes/sbx_away/resume": func(call) any {
			return reply{Status: 503, Body: map[string]any{"error": map[string]any{"code": "unavailable",
				"message": "No host can run a microvm sandbox now", "details": map[string]any{"reason": "host_unavailable"}}}}
		},
		"GET /v1/sandboxes/sbx_full":         func(call) any { return full },
		"POST /v1/sandboxes/sbx_full/resume": func(call) any { return full },
		"POST /v1/sandboxes/sbx_starting/commands": func(call) any {
			return conflict(map[string]any{"code": "sandbox_starting", "sandboxId": "sbx_starting", "state": "starting",
				"hint": "It is still starting: send the call again in a moment"},
				"The sandbox is still starting after 60 seconds; send the call again")
		},
	}
}

type mcpFixture struct {
	server *mcpServer
	fake   *fake
	polls  *atomic.Int64
}

func newMCPFixture(t *testing.T, poll time.Duration) *mcpFixture {
	polls := &atomic.Int64{}
	f := newFake(t, mcpRoutes(polls))
	client := &api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_agent", HTTP: f.server.Client(),
		Sleep: func(context.Context, time.Duration) error { return nil }}
	s := newMCPServer(client, "1.2.3", "", nil)
	s.progressEvery, s.pollEvery = 20*time.Millisecond, poll
	return &mcpFixture{server: s, fake: f, polls: polls}
}

// reached waits until the API has had a request for this path, so a test can cancel a call that is surely under way.
func (f *mcpFixture) reached(t *testing.T, path string) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(time.Millisecond) {
		for _, c := range f.fake.Calls() {
			if strings.HasSuffix(c.Path, path) {
				return
			}
		}
	}
	t.Fatalf("no request for %s", path)
}

// message is v as the server gets it from a line of JSON.
func message(t *testing.T, v any) any {
	t.Helper()
	m, err := decodeJSON([]byte(jsonText(v)))
	if err != nil {
		t.Fatal(err)
	}
	return m
}

func request(id any, method string, params any) map[string]any {
	r := map[string]any{"jsonrpc": "2.0", "id": id, "method": method}
	if params != nil {
		r["params"] = params
	}
	return r
}

func toolCall(id any, name string, args map[string]any) map[string]any {
	return request(id, "tools/call", map[string]any{"name": name, "arguments": args})
}

// generic is an answer as its JSON says it.
func generic(v any) map[string]any {
	if v == nil {
		return nil
	}
	var out map[string]any
	_ = json.Unmarshal([]byte(jsonText(v)), &out)
	return out
}

func (f *mcpFixture) handle(t *testing.T, v any, notify func(any)) any {
	return f.server.handle(context.Background(), message(t, v), notify)
}

type callResult struct {
	text string
	// record is the JSON in the text, after what leads it.
	record  map[string]any
	isError bool
}

func resultOf(t *testing.T, answer any) callResult {
	t.Helper()
	m := generic(answer)
	result, ok := m["result"].(map[string]any)
	if !ok || m["jsonrpc"] != "2.0" {
		t.Fatalf("not a result: %s", jsonText(answer))
	}
	var r callResult
	if content, ok := result["content"].([]any); ok && len(content) > 0 {
		r.text, _ = content[0].(map[string]any)["text"].(string)
	}
	if _, twice := result["structuredContent"]; twice {
		t.Error("the answer is sent again as structured content")
	}
	if at := strings.Index(r.text, "{"); at >= 0 {
		_ = json.Unmarshal([]byte(r.text[at:]), &r.record)
	}
	r.isError, _ = result["isError"].(bool)
	return r
}

// jsonAt is a value inside parsed JSON, by keys and indexes.
func jsonAt(v any, keys ...any) any {
	for _, k := range keys {
		switch key := k.(type) {
		case string:
			m, _ := v.(map[string]any)
			v = m[key]
		case int:
			a, _ := v.([]any)
			if key >= len(a) {
				return nil
			}
			v = a[key]
		}
	}
	return v
}

func TestMCPInitialize(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	answer := generic(f.handle(t, request(1, "initialize", map[string]any{"protocolVersion": "2025-03-26", "capabilities": map[string]any{},
		"clientInfo": map[string]any{"name": "test", "version": "0"}}), nil))
	eq(t, "id", answer["id"], any(float64(1)))
	eq(t, "protocol", jsonAt(answer, "result", "protocolVersion"), any("2025-03-26"))
	if jsonAt(answer, "result", "capabilities", "tools") == nil {
		t.Error("no tools capability")
	}
	eq(t, "name", jsonAt(answer, "result", "serverInfo", "name"), any("kantel"))
	eq(t, "version", jsonAt(answer, "result", "serverInfo", "version"), any("1.2.3"))
	contains(t, "instructions", jsonAt(answer, "result", "instructions").(string), "sandbox_create")
	unknown := generic(f.handle(t, request(2, "initialize", map[string]any{"protocolVersion": "1999-01-01"}), nil))
	eq(t, "newest", jsonAt(unknown, "result", "protocolVersion"), any(protocolVersions[0]))
}

func TestMCPNotificationsAndUnknownMethods(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	if a := f.handle(t, map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}, nil); a != nil {
		t.Errorf("a notification got %s", jsonText(a))
	}
	eq(t, "unknown", jsonAt(generic(f.handle(t, request(3, "resources/list", nil), nil)), "error", "code"), any(float64(-32601)))
	eq(t, "ping", jsonText(f.handle(t, request(4, "ping", nil), nil)), `{"jsonrpc":"2.0","id":4,"result":{}}`)
	// A response from the client gets nothing.
	if a := f.handle(t, map[string]any{"jsonrpc": "2.0", "id": 9, "result": map[string]any{}}, nil); a != nil {
		t.Errorf("a response got %s", jsonText(a))
	}
	eq(t, "not jsonrpc 2.0", jsonAt(generic(f.handle(t, map[string]any{"id": 5, "method": "ping"}, nil)), "error", "code"), any(float64(-32600)))
}

func TestMCPListsItsTools(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	tools, _ := jsonAt(generic(f.handle(t, request(5, "tools/list", nil), nil)), "result", "tools").([]any)
	var names, destructive []string
	for _, tool := range tools {
		names = append(names, jsonAt(tool, "name").(string))
		eq(t, "schema", jsonAt(tool, "inputSchema", "type"), any("object"))
		if jsonAt(tool, "annotations", "destructiveHint") == true {
			destructive = append(destructive, jsonAt(tool, "name").(string))
		}
	}
	want := []string{"sandbox_create", "sandbox_list", "sandbox_get", "sandbox_stop", "sandbox_resume", "sandbox_extend", "sandbox_rename", "sandbox_upgrade", "sandbox_fork",
		"sandbox_delete", "sandbox_exec", "command_get", "command_list", "command_kill", "file_read", "file_write", "file_list",
		"port_expose", "sandbox_egress", "snapshot_save", "snapshot_list", "browser_open", "desktop_open"}
	eq(t, "tools", strings.Join(names, " "), strings.Join(want, " "))
	eq(t, "destructive", strings.Join(destructive, " "), "sandbox_delete file_write")
	// Properties keep their order.
	listed := jsonText(f.handle(t, request(6, "tools/list", nil), nil))
	eq(t, "order", strings.Index(listed, `"type":{`) < strings.Index(listed, `"size":{`), true)
}

func TestMCPCreatesASandboxAndRunsACommand(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	// An agent has to choose a type: the API's default, an isolate, is rarely what one that left it out wants. A null
	// from is no snapshot either.
	untyped := resultOf(t, f.handle(t, toolCall(4, "sandbox_create", map[string]any{"labels": map[string]any{"task": "T-1"}}), nil))
	eq(t, "untyped isError", untyped.isError, true)
	contains(t, "untyped text", untyped.text, "type is required")
	nullFrom := resultOf(t, f.handle(t, toolCall(5, "sandbox_create", map[string]any{"from": nil}), nil))
	eq(t, "null from isError", nullFrom.isError, true)
	eq(t, "no calls", len(f.fake.Calls()), 0)
	created := resultOf(t, f.handle(t, toolCall(6, "sandbox_create", map[string]any{"type": "microvm", "labels": map[string]any{"task": "T-1"}}), nil))
	eq(t, "isError", created.isError, false)
	eq(t, "id", created.record["id"], any("sbx_mcp1"))
	eq(t, "state", created.record["state"], any("running"))
	contains(t, "lead", created.text, "Sandbox sbx_mcp1 (calm-heron) is running.")
	calls := f.fake.Calls()
	eq(t, "path", calls[0].Method+" "+calls[0].Path, "POST /v1/sandboxes")
	eq(t, "body", string(calls[0].Raw), `{"labels":{"task":"T-1"},"type":"microvm","wait":true}`)
	eq(t, "auth", calls[0].Auth, "Bearer ksk_agent")
	ran := resultOf(t, f.handle(t, toolCall(7, "sandbox_exec", map[string]any{"sandboxId": "sbx_mcp1", "command": "echo hi"}), nil))
	eq(t, "isError", ran.isError, false)
	eq(t, "text", ran.text, "The command cmd_1 exited with code 0.\nstdout:\nhi\n")
	calls = f.fake.Calls()
	eq(t, "exec", calls[1].Path, "/v1/sandboxes/sbx_mcp1/commands")
	eq(t, "exec body", string(calls[1].Raw), `{"command":"echo hi"}`)
	// One made from a snapshot takes the snapshot's type, so it needs none.
	fromSnapshot := resultOf(t, f.handle(t, toolCall(8, "sandbox_create", map[string]any{"from": "base"}), nil))
	eq(t, "from isError", fromSnapshot.isError, false)
	eq(t, "from body", string(f.fake.Calls()[2].Raw), `{"from":"base","wait":true}`)
}

// A command waited for is held for at most 10 minutes; a detached one may be given a day.
func TestMCPLimitsACommandItWaitsFor(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	exec := func(more map[string]any) callResult {
		args := map[string]any{"sandboxId": "sbx_mcp1", "command": "make", "timeoutMs": 7_200_000}
		for k, v := range more {
			args[k] = v
		}
		return resultOf(t, f.handle(t, toolCall(1, "sandbox_exec", args), nil))
	}
	waited := exec(nil)
	eq(t, "waited isError", waited.isError, true)
	contains(t, "waited", waited.text, "start a longer one with detached")
	eq(t, "no calls", len(f.fake.Calls()), 0)
	eq(t, "detached isError", exec(map[string]any{"detached": true}).isError, false)
	eq(t, "detached", f.fake.Calls()[0].Body["timeoutMs"], any(float64(7_200_000)))
	eq(t, "over a day", exec(map[string]any{"detached": true, "timeoutMs": 86_400_001}).isError, true)
}

func TestMCPSaysWhyARequestWasRefused(t *testing.T) {
	entries := []any{}
	r := routes{"GET /v1/sandboxes/sbx_mcp1/egress": func(call) any {
		return map[string]any{"sandboxId": "sbx_mcp1", "sandboxName": "calm-heron", "accountId": "acc_1", "environments": []any{},
			"protectedVariables": []any{}, "environmentGrants": []any{}, "grants": []any{}, "entries": entries}
	}}
	fake := newFake(t, r)
	f := &mcpFixture{server: newMCPServer(&api.Client{BaseURL: fake.server.URL + "/v1", Token: "ksk_test"}, "", "", nil), fake: fake}
	egress := func(args map[string]any) callResult {
		args["sandboxId"] = "sbx_mcp1"
		answer := resultOf(t, f.handle(t, toolCall(1, "sandbox_egress", args), nil))
		eq(t, "isError", answer.isError, false)
		return answer
	}
	contains(t, "none", egress(map[string]any{}).text, "It has made no requests yet.")
	eq(t, "limit", fake.Calls()[0].Query["limit"][0], "50")

	// The refused one is older than all a page would have.
	for i := range 200 {
		entries = append(entries, map[string]any{"id": "egr_" + strconv.Itoa(i), "at": 0, "method": "CONNECT", "host": "api.github.com",
			"port": 443, "decision": "allowed", "swapped": []any{}, "inspected": false, "bytesUp": 0, "bytesDown": 0})
	}
	contains(t, "none refused", egress(map[string]any{"denied": true}).text, "None of its requests was refused.")
	entries = append(entries, map[string]any{"id": "egr_no", "at": 0, "method": "CONNECT", "host": "pypi.org", "port": 443, "decision": "denied",
		"code": "denied", "reason": "not on the account's allow list", "swapped": []any{}, "inspected": false, "bytesUp": 0, "bytesDown": 0})
	refused := egress(map[string]any{"denied": true})
	eq(t, "asked", fake.Calls()[2].Query["limit"][0], "1000")
	eq(t, "only it", len(refused.record["entries"].([]any)), 1)
	eq(t, "why", jsonAt(refused.record, "entries", 0, "reason"), any("not on the account's allow list"))
	contains(t, "who may allow it", refused.text, "kantel grant <sandbox> allow <domain>")
}

// What sandbox_create labels, sandbox_list finds by it.
func TestMCPListsByLabel(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	f.handle(t, toolCall(1, "sandbox_list", map[string]any{"labels": map[string]any{"task": "T-1", "team": "web"}}), nil)
	query := f.fake.Calls()[0].Query
	eq(t, "query", strings.Join(append(query["label.task"], query["label.team"]...), " "), "T-1 web")
}

func TestMCPSendsANewIdempotencyKeyForEachExec(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	for i := 1; i <= 2; i++ {
		f.handle(t, toolCall(i, "sandbox_exec", map[string]any{"sandboxId": "sbx_mcp1", "command": "ls"}), nil)
	}
	calls := f.fake.Calls()
	uuid := regexp.MustCompile(`^[0-9a-f-]{36}$`)
	if len(calls) != 2 || !uuid.MatchString(calls[0].Key) || !uuid.MatchString(calls[1].Key) || calls[0].Key == calls[1].Key {
		t.Errorf("keys: %+v", calls)
	}
}

func TestMCPHeldKeySaysToCheckFirst(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	held := resultOf(t, f.handle(t, toolCall(11, "sandbox_exec", map[string]any{"sandboxId": "sbx_held", "command": "make"}), nil))
	eq(t, "isError", held.isError, true)
	contains(t, "text", held.text, "may have taken effect")
	if strings.Contains(held.text, "sandbox_resume") {
		t.Error("says to resume")
	}
}

func TestMCPKantelErrorsAreToolResults(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	missing := resultOf(t, f.handle(t, toolCall(8, "sandbox_get", map[string]any{"sandboxId": "sbx_gone"}), nil))
	eq(t, "isError", missing.isError, true)
	contains(t, "text", missing.text, "not_found: No such sandbox")
	stopped := resultOf(t, f.handle(t, toolCall(9, "sandbox_exec", map[string]any{"sandboxId": "sbx_stopped", "command": "ls"}), nil))
	eq(t, "isError", stopped.isError, true)
	contains(t, "text", stopped.text, "sandbox_resume")
	contains(t, "code, state and why", stopped.text, "conflict: The sandbox is stopped (auto-stop)")
	starting := resultOf(t, f.handle(t, toolCall(12, "sandbox_exec", map[string]any{"sandboxId": "sbx_starting", "command": "ls"}), nil))
	eq(t, "isError", starting.isError, true)
	contains(t, "text", starting.text, "call the tool again in a moment")
	if strings.Contains(starting.text, "sandbox_resume") {
		t.Error("says to resume a starting sandbox")
	}
}

func TestAConflictsHintIsForWhatConflicts(t *testing.T) {
	details := func(code, state string) map[string]any {
		return map[string]any{"code": code, "sandboxId": "sbx_1", "state": state, "hint": "for the CLI"}
	}
	for name, tc := range map[string]struct {
		message string
		details map[string]any
		hint    string
	}{
		"stopped":       {"The sandbox is stopped", details("sandbox_stopped", "stopped"), "Resume it with sandbox_resume first."},
		"paused":        {"The sandbox is paused", details("sandbox_paused", "paused"), "Resume it with sandbox_resume first."},
		"stopping":      {"The sandbox is stopping", details("sandbox_stopping", "stopping"), "Once it has stopped, resume it with sandbox_resume."},
		"deleting":      {"The sandbox is being deleted", details("sandbox_deleting", "deleting"), ""},
		"lost":          {"The sandbox is lost", details("sandbox_lost", "lost"), agentSteps[api.SandboxNextStepDelete]},
		"a name taken":  {"A saved snapshot is already named base", nil, "Choose another name, or pass replace to replace that snapshot."},
		"a mount":       {"/data/x is in the read-only mount at /data", nil, ""},
		"other details": {"It changed meanwhile", map[string]any{"code": "pool_in_use"}, ""},
	} {
		want := "conflict: " + tc.message
		if tc.hint != "" {
			want += "\n" + tc.hint
		}
		eq(t, name, kantelErrorResult(&api.Error{Status: 409, Code: "conflict", Message: tc.message, Details: tc.details}).Content[0].Text, want)
	}
}

func TestMCPTakesASandboxesNameForItsID(t *testing.T) {
	web := mcpSandbox(map[string]any{"id": "sbx_web", "name": "web"})
	twins := []any{mcpSandbox(map[string]any{"id": "sbx_a", "name": "twin"}), mcpSandbox(map[string]any{"id": "sbx_b", "name": "twin"})}
	f := newFake(t, routes{
		"GET /v1/sandboxes":         func(call) any { return map[string]any{"items": append([]any{web}, twins...)} },
		"GET /v1/sandboxes/sbx_web": func(call) any { return web },
		"GET /v1/snapshots":         func(call) any { return map[string]any{"items": []any{}} },
	})
	fixture := &mcpFixture{server: newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "acc_1", nil), fake: f}
	asked := 0
	call := func(tool, ref string) (callResult, string) {
		answer := resultOf(t, fixture.handle(t, toolCall(asked, tool, map[string]any{"sandboxId": ref}), nil))
		calls := f.Lines()[asked:]
		asked += len(calls)
		return answer, strings.Join(calls, ", ")
	}
	_, calls := call("sandbox_get", "web")
	eq(t, "by name", calls, "GET /v1/sandboxes, GET /v1/sandboxes/sbx_web")
	query := url.Values(f.Calls()[0].Query)
	eq(t, "looked up", query.Get("name")+" "+query.Get("all")+" "+query.Get("account"), "web true acc_1")
	_, calls = call("sandbox_get", "sbx_web")
	eq(t, "an ID asks nothing more", calls, "GET /v1/sandboxes/sbx_web")
	call("snapshot_list", "web")
	eq(t, "a filter", url.Values(f.Calls()[asked-1].Query).Get("sandboxId"), "sbx_web")

	none, calls := call("sandbox_delete", "wbe")
	eq(t, "none", none.isError, true)
	contains(t, "none", none.text, `there is no sandbox called "wbe" in this account`)
	contains(t, "none", none.text, "sandbox_list with all")
	eq(t, "none calls", calls, "GET /v1/sandboxes")
	several, calls := call("sandbox_delete", "twin")
	contains(t, "several", several.text, `2 sandboxes are called "twin": give the ID of the one you mean`)
	contains(t, "several", several.text, "sbx_b")
	eq(t, "several calls", calls, "GET /v1/sandboxes")
}

func TestMCPNamesWhyASandboxCantBePlaced(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	away := resultOf(t, f.handle(t, toolCall(20, "sandbox_resume", map[string]any{"sandboxId": "sbx_away"}), nil))
	eq(t, "isError", away.isError, true)
	contains(t, "text", away.text, "unavailable (host_unavailable): No host can run a microvm sandbox now")
	contains(t, "hint", away.text, "Try again later")
	full := resultOf(t, f.handle(t, toolCall(21, "sandbox_resume", map[string]any{"sandboxId": "sbx_full"}), nil))
	eq(t, "isError", full.isError, false)
	contains(t, "text", full.text, "Sandbox sbx_full is error (insufficient_capacity): No host can take a microVM of size default (full)")
	contains(t, "hint", full.text, "The hosts are full now")
	got := resultOf(t, f.handle(t, toolCall(22, "sandbox_get", map[string]any{"sandboxId": "sbx_full"}), nil))
	contains(t, "text", got.text, "Sandbox sbx_full is error (insufficient_capacity)")
	contains(t, "hint", got.text, "The hosts are full now")
	eq(t, "id", got.record["id"], any("sbx_full"))
	eq(t, "placement", got.record["placementReason"], any("insufficient_capacity"))
}

func TestASandboxWhoseHostIsAwayIsSaidToBe(t *testing.T) {
	no, yes := false, true
	for _, c := range []struct {
		state     api.SandboxState
		reachable *bool
		said      string
	}{
		{api.SandboxStateRunning, &no, "running (host unreachable)"},
		{api.SandboxStatePaused, &no, "paused (host unreachable)"},
		{api.SandboxStateRunning, &yes, "running"},
		{api.SandboxStateRunning, nil, "running"},
		// Nothing on its host changes these.
		{api.SandboxStateStopped, &no, "stopped"},
		{api.SandboxStateError, &no, "error"},
		{api.SandboxStateLost, &no, "lost"},
	} {
		s := api.Sandbox{State: c.state, HostReachable: c.reachable}
		eq(t, "state", StateOf(s), c.said)
		if away := strings.Contains(c.said, "unreachable"); strings.Contains(stateLine(s), "its host isn't connected") != away {
			t.Errorf("%s: %q", c.said, stateLine(s))
		}
	}
}

// An agent told of a tool's argument before it was taken out still has its call taken, and the image is Kantel's to refuse.
func TestMCPTakesAnImageItDoesNotList(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	listed := jsonText(f.handle(t, request(1, "tools/list", nil), nil))
	if strings.Contains(listed, `"image"`) {
		t.Error("tools/list offers an image")
	}
	f.handle(t, toolCall(2, "sandbox_create", map[string]any{"type": "microvm", "image": "ubuntu-26.04"}), nil)
	f.handle(t, toolCall(3, "sandbox_upgrade", map[string]any{"sandboxId": "sbx_mcp1", "image": "ubuntu-26.04"}), nil)
	calls := f.fake.Calls()
	eq(t, "calls", len(calls), 2)
	for _, c := range calls {
		eq(t, c.Path, c.Body["image"], any("ubuntu-26.04"))
	}
}

func TestMCPRefusesBadArguments(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	missing := resultOf(t, f.handle(t, toolCall(10, "sandbox_exec", map[string]any{}), nil))
	eq(t, "isError", missing.isError, true)
	contains(t, "text", missing.text, "sandboxId is required")
	extra := resultOf(t, f.handle(t, toolCall(11, "sandbox_get", map[string]any{"sandboxId": "x", "nope": 1}), nil))
	eq(t, "extra", extra.isError, true)
	wrongType := resultOf(t, f.handle(t, toolCall(12, "sandbox_create", map[string]any{"type": "vm"}), nil))
	eq(t, "wrong type", wrongType.isError, true)
	fraction := resultOf(t, f.handle(t, toolCall(14, "sandbox_fork", map[string]any{"sandboxId": "x", "count": 1.5}), nil))
	contains(t, "fraction", fraction.text, "count must be a whole number")
	tooMany := resultOf(t, f.handle(t, toolCall(15, "sandbox_fork", map[string]any{"sandboxId": "x", "count": 51}), nil))
	contains(t, "maximum", tooMany.text, "count must be at most 50")
	notObject := resultOf(t, f.handle(t, request(16, "tools/call", map[string]any{"name": "sandbox_list", "arguments": []any{}}), nil))
	contains(t, "not an object", notObject.text, "arguments must be an object")
	eq(t, "calls", len(f.fake.Calls()), 0)
	eq(t, "unknown tool", jsonAt(generic(f.handle(t, request(13, "tools/call", map[string]any{"name": "no_such_tool"}), nil)), "error", "code"),
		any(float64(-32602)))
}

func TestMCPAnswersABatch(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	answers := f.handle(t, []any{request(14, "ping", nil), map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"},
		request(15, "ping", nil)}, nil)
	eq(t, "batch", jsonText(answers), `[{"jsonrpc":"2.0","id":14,"result":{}},{"jsonrpc":"2.0","id":15,"result":{}}]`)
	eq(t, "empty", jsonAt(generic(f.handle(t, []any{}, nil)), "error", "code"), any(float64(-32600)))
}

type notes struct {
	mu   sync.Mutex
	list []map[string]any
}

func (n *notes) add(v any) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.list = append(n.list, generic(v))
}

func (n *notes) count() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return len(n.list)
}

func TestMCPReportsProgressWithAToken(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	var got notes
	answer := f.handle(t, request(30, "tools/call", map[string]any{"name": "sandbox_exec",
		"arguments": map[string]any{"sandboxId": "sbx_slow", "command": "make"}, "_meta": map[string]any{"progressToken": "tok-1"}}), got.add)
	contains(t, "answer", resultOf(t, answer).text, "exited with code 0")
	if got.count() < 2 {
		t.Fatalf("progress notes: %d", got.count())
	}
	last := 0.0
	for _, n := range got.list {
		eq(t, "method", n["method"], any("notifications/progress"))
		eq(t, "token", jsonAt(n, "params", "progressToken"), any("tok-1"))
		p := jsonAt(n, "params", "progress").(float64)
		if p <= last {
			t.Errorf("progress %v after %v", p, last)
		}
		last = p
	}
	contains(t, "message", jsonAt(got.list[0], "params", "message").(string), "sandbox_exec")
	sent := got.count()
	time.Sleep(60 * time.Millisecond)
	eq(t, "none after the answer", got.count(), sent)
}

func TestMCPEndsACancelledCallAtOnce(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	var got notes
	started := time.Now()
	done := make(chan any)
	go func() {
		done <- f.handle(t, request(40, "tools/call", map[string]any{"name": "browser_open",
			"arguments": map[string]any{"sandboxId": "sbx_slow"}, "_meta": map[string]any{"progressToken": "b"}}), got.add)
	}()
	f.reached(t, "/sbx_slow/browser")
	if a := f.handle(t, map[string]any{"jsonrpc": "2.0", "method": "notifications/cancelled", "params": map[string]any{"requestId": 40}}, nil); a != nil {
		t.Errorf("the cancellation got %s", jsonText(a))
	}
	if a := <-done; a != nil {
		t.Errorf("a cancelled call got %s", jsonText(a))
	}
	if d := time.Since(started); d > 250*time.Millisecond {
		t.Errorf("took %v", d)
	}
	sent := got.count()
	time.Sleep(60 * time.Millisecond)
	eq(t, "no progress after", got.count(), sent)
}

func TestMCPCancelStopsCommandGetBetweenPolls(t *testing.T) {
	f := newMCPFixture(t, time.Second)
	f.polls.Store(1000)
	started := time.Now()
	done := make(chan any)
	go func() {
		done <- f.handle(t, toolCall(41, "command_get", map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_long", "waitMs": 60000}), nil)
	}()
	// Its first pause between polls is 250 ms: cancel in the middle of it.
	time.Sleep(50 * time.Millisecond)
	f.handle(t, map[string]any{"jsonrpc": "2.0", "method": "notifications/cancelled", "params": map[string]any{"requestId": 41}}, nil)
	if a := <-done; a != nil {
		t.Errorf("a cancelled call got %s", jsonText(a))
	}
	if d := time.Since(started); d > 200*time.Millisecond {
		t.Errorf("took %v", d)
	}
	time.Sleep(300 * time.Millisecond)
	n := 0
	for _, c := range f.fake.Calls() {
		if strings.HasSuffix(c.Path, "/cmd_long") {
			n++
		}
	}
	eq(t, "polls", n, 1)
}

func TestMCPNoProgressWithoutAToken(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	var got notes
	f.handle(t, toolCall(31, "sandbox_exec", map[string]any{"sandboxId": "sbx_slow", "command": "make"}), got.add)
	eq(t, "notes", got.count(), 0)
}

func TestMCPCancelledStopsTheWaitNotTheCommand(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	var got notes
	done := make(chan any)
	go func() {
		done <- f.handle(t, request(32, "tools/call", map[string]any{"name": "sandbox_exec",
			"arguments": map[string]any{"sandboxId": "sbx_slow", "command": "make"}, "_meta": map[string]any{"progressToken": 7}}), got.add)
	}()
	f.reached(t, "/sbx_slow/commands")
	f.handle(t, map[string]any{"jsonrpc": "2.0", "method": "notifications/cancelled", "params": map[string]any{"requestId": 32, "reason": "timeout"}}, nil)
	if a := <-done; a != nil {
		t.Errorf("a cancelled call got %s", jsonText(a))
	}
	after := got.count()
	time.Sleep(50 * time.Millisecond)
	eq(t, "no progress after", got.count(), after)
	for _, c := range f.fake.Calls() {
		if c.Method == "DELETE" {
			t.Error("killed the command")
		}
	}
}

func TestMCPDetachedCommand(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	started := resultOf(t, f.handle(t, toolCall(33, "sandbox_exec", map[string]any{"sandboxId": "sbx_mcp1", "command": "make", "detached": true}), nil))
	eq(t, "isError", started.isError, false)
	eq(t, "record", jsonText(started.record), `{"commandId":"cmd_long","state":"running"}`)
	contains(t, "text", started.text, "command_get")
	eq(t, "body", string(f.fake.Calls()[0].Raw), `{"command":"make","detached":true}`)
	capped := resultOf(t, f.handle(t, toolCall(34, "sandbox_exec", map[string]any{"sandboxId": "sbx_mcp1", "command": "make", "detached": true, "timeoutMs": 1000}), nil))
	eq(t, "isError", capped.isError, false)
	got := map[string]any{}
	_ = json.Unmarshal(f.fake.Calls()[1].Raw, &got)
	eq(t, "capped body", jsonText(got), `{"command":"make","detached":true,"timeoutMs":1000}`)
	described := map[string]string{}
	for _, d := range toolDefinitions() {
		described[d.Name] = d.Description
	}
	contains(t, "exec", described["sandbox_exec"], "no time limit unless you give it a timeoutMs")
	contains(t, "exec", described["sandbox_exec"], "ends when its sandbox stops")
	contains(t, "exec", described["sandbox_exec"], "predates exec-control still ends it after about 2 minutes")
	contains(t, "kill", described["command_kill"], "Kill a running command and the processes it started")
	contains(t, "kill", described["command_kill"], "it is only marked killed: the answer says it may still be running")
}

func TestMCPCommandGetWaits(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	f.polls.Store(3)
	done := resultOf(t, f.handle(t, toolCall(35, "command_get", map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_long", "waitMs": 5000}), nil))
	eq(t, "text", done.text, "The command cmd_long exited with code 0.\nstdout:\nbuilt\n")
	n := 0
	for _, c := range f.fake.Calls() {
		if strings.HasSuffix(c.Path, "/cmd_long") {
			n++
		}
	}
	eq(t, "polls", n, 3)
}

func TestMCPCommandGetWaitsWithACallKantelHolds(t *testing.T) {
	polls := &atomic.Int64{}
	rs := mcpRoutes(polls)
	var waits []string
	rs["GET /v1/sandboxes/sbx_mcp1/commands/cmd_long/follow"] = func(c call) any {
		q := url.Values(c.Query)
		waits = append(waits, q.Encode())
		answer := map[string]any{"command": command(map[string]any{"id": "cmd_long"})}
		if q.Get("outputAtEnd") == "true" {
			answer["stdout"] = keptOutput("built\n", "", true)(c)
			answer["stderr"] = keptOutput("", "", true)(c)
		}
		return answer
	}
	f := newFake(t, rs)
	s := newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "", nil)
	done := resultOf(t, (&mcpFixture{server: s, fake: f, polls: polls}).handle(t,
		toolCall(37, "command_get", map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_long", "waitMs": 60000}), nil))
	eq(t, "text", done.text, "The command cmd_long exited with code 0.\nstdout:\nbuilt\n")
	// The call that waited for its end has its output too: output alone is no reason to answer sooner.
	eq(t, "waits", strings.Join(waits, " "), "outputAtEnd=true&stderrOffset=0&stdoutOffset=0&waitMs=20000")
	eq(t, "calls", len(f.Calls()), 1)

	// Asked for a part of its output, the wait and that part are all it takes.
	rs["GET /v1/sandboxes/sbx_mcp1/commands/cmd_long/output"] = keptOutput("built\n", "", true)
	f = newFake(t, rs)
	s = newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "", nil)
	part := resultOf(t, (&mcpFixture{server: s, fake: f, polls: polls}).handle(t, toolCall(38, "command_get",
		map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_long", "waitMs": 60000, "offset": 2}), nil))
	contains(t, "part", part.text, "ilt\n")
	eq(t, "part calls", strings.Join(f.Lines(), " "), "GET /v1/sandboxes/sbx_mcp1/commands/cmd_long/follow "+
		"GET /v1/sandboxes/sbx_mcp1/commands/cmd_long/output")
}

// Where the answer that says it ended doesn't have all its record would, the record is read.
func TestMCPCommandGetReadsTheRecordWhereItMust(t *testing.T) {
	ended := map[string]any{"id": "cmd_long"}
	long := strings.Repeat("a", 1<<20)
	for name, c := range map[string]struct {
		answers []any
		text    string
		calls   int
	}{
		"its output can't be read now": {[]any{map[string]any{"command": command(ended)}}, "built", 2},
		"killed": {[]any{map[string]any{"command": command(map[string]any{"id": "cmd_long", "state": "killed"}),
			"stdout": keptOutput("x", "", true)(call{}), "stderr": keptOutput("", "", true)(call{})}}, "built", 2},
		// A gateway from before outputAtEnd answers at once with what there is.
		"an older gateway": {[]any{
			map[string]any{"command": command(map[string]any{"id": "cmd_long", "state": "running", "exitCode": nil}), "stdout": keptOutput("x", "", false)(call{})},
			map[string]any{"command": command(ended)}}, "built", 3},
		"cut at a MiB": {[]any{map[string]any{"command": command(ended),
			"stdout": keptOutput(long+"more", "", true)(call{}), "stderr": keptOutput("", "", true)(call{})}}, "It wrote more than the 1 MiB", 1},
	} {
		t.Run(name, func(t *testing.T) {
			rs := mcpRoutes(&atomic.Int64{})
			rs["GET /v1/sandboxes/sbx_mcp1/commands/cmd_long/follow"] = views(c.answers...)
			f := newFake(t, rs)
			s := newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "", nil)
			done := resultOf(t, (&mcpFixture{server: s, fake: f}).handle(t,
				toolCall(37, "command_get", map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_long", "waitMs": 60000}), nil))
			contains(t, "text", done.text, c.text)
			eq(t, "calls", len(f.Calls()), c.calls)
		})
	}
}

func TestMCPCommandStillRunning(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	f.polls.Store(1000)
	running := resultOf(t, f.handle(t, toolCall(36, "command_get", map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_long", "waitMs": 30}), nil))
	eq(t, "isError", running.isError, false)
	for _, want := range []string{"The command cmd_long is still running", "command_get", "command_kill"} {
		contains(t, "text", running.text, want)
	}
}

func TestMCPPagesThroughCommands(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	first := resultOf(t, f.handle(t, toolCall(42, "command_list", map[string]any{"sandboxId": "sbx_many", "limit": 1}), nil))
	eq(t, "first", jsonAt(first.record, "items", 0, "commandId"), any("cmd_new"))
	eq(t, "cursor", first.record["nextCursor"], any("c2"))
	contains(t, "text", first.text, "cursor c2")
	second := resultOf(t, f.handle(t, toolCall(43, "command_list", map[string]any{"sandboxId": "sbx_many", "limit": 1, "cursor": "c2"}), nil))
	eq(t, "second", second.text,
		`{"items":[{"commandId":"cmd_old","command":"echo hi","state":"exited","exitCode":0,"startedAt":0,"durationMs":12}]}`)
	if strings.Contains(second.text, "older commands") {
		t.Error("says there are more")
	}
	calls := f.fake.Calls()
	eq(t, "first query", url.Values(calls[0].Query).Encode(), "limit=1&outputBytes=0")
	eq(t, "second query", url.Values(calls[1].Query).Encode(), "cursor=c2&limit=1&outputBytes=0")
}

func TestMCPListsAndKillsCommands(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	listed := resultOf(t, f.handle(t, toolCall(37, "command_list", map[string]any{"sandboxId": "sbx_mcp1"}), nil))
	eq(t, "listed", listed.text, `{"items":[`+
		`{"commandId":"cmd_long","command":"make","state":"running","exitCode":null,"startedAt":0,"durationMs":12},`+
		`{"commandId":"cmd_1","command":"echo hi","state":"exited","exitCode":0,"startedAt":0,"durationMs":12}]}`)
	killed := resultOf(t, f.handle(t, toolCall(38, "command_kill", map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_long"}), nil))
	contains(t, "text", killed.text, "The command was killed, and the processes it started with it.")
	eq(t, "calls", strings.Join(f.fake.Lines(), ", "), "GET /v1/sandboxes/sbx_mcp1/commands, DELETE /v1/sandboxes/sbx_mcp1/commands/cmd_long")
	eq(t, "default limit", url.Values(f.fake.Calls()[0].Query).Get("limit"), "20")
}

func TestClipOutput(t *testing.T) {
	long := "HEAD" + strings.Repeat("x", 200_000) + "TAIL"
	clip := func(output string) string { return clipOutput(output, "cmd_1", api.CommandStreamStderr) }
	clipped := clip(long)
	if len(clipped) >= 70_000 || !strings.HasPrefix(clipped, "HEAD") || !strings.HasSuffix(clipped, "TAIL") {
		t.Errorf("clipped to %d", len(clipped))
	}
	// It says how to read what was cut, from the first byte of it.
	contains(t, "note", clipped, "characters cut here: command_get with commandId cmd_1, stream stderr and offset 16384 reads on from here")
	contains(t, "in bytes", clip(strings.Repeat("é", 100_000)), "offset 32768 ")
	eq(t, "short", clip("short"), "short")
}

func TestKilledCommandsAnswer(t *testing.T) {
	base := api.Command{ID: "cmd_k", SandboxID: "sbx_mcp1", Command: "./serve", State: "killed", ExitCode: api.Ptr(int64(137)), StartedAt: 1}
	unsupported := "Kantel marked this command killed but couldn't stop it, so it may still be running: upgrade its kantel-host\n"
	const killed, again, byHand = "The command was killed, and the processes it started with it.",
		"Kill it again with command_kill", "nd it with sandbox_exec, such as pkill -f"
	rerun := base
	rerun.State, rerun.ExitCode, rerun.RerunAs = api.CommandStateExited, api.Ptr(int64(126)), api.Ptr("cmd_again")
	contains(t, "run again, told", commandResult(rerun).Content[0].Text, "exited with code 126.\nIt needed a microVM")
	rerun.MayBeRunning = api.Ptr(true)
	contains(t, "run again, untold", commandResult(rerun).Content[0].Text, "exited with code 126.\nThe command has ended, but its run "+
		"again, cmd_again, hasn't been told it is killed yet, so it may still be running. Kill it again with command_kill")
	for name, tc := range map[string]struct {
		may    bool
		stderr string
		says   []string
	}{
		"told":                {says: []string{killed}},
		"paused":              {may: true, says: []string{"its sandbox hasn't been told yet", again, "on a paused sandbox, the kill goes as it resumes"}},
		"failed":              {may: true, stderr: killNote, says: []string{"its sandbox hasn't been told yet", again}},
		"a host that can't":   {may: true, stderr: killNote + unsupported, says: []string{"its host couldn't stop it", byHand}},
		"its own words alone": {stderr: "it may still be running\n", says: []string{killed}},
		// The same answer from a current gateway whose retry arrived and from an older one whose kill didn't.
		"a note alone":              {stderr: killNote, says: []string{"unless a later kill has, it may still be running", again, byHand}},
		"a note alone, can't again": {stderr: unsupported, says: []string{"unless a later kill has, it may still be running", byHand}},
	} {
		c := base
		c.Stderr = tc.stderr
		if tc.may {
			c.MayBeRunning = api.Ptr(true)
		}
		said, _, _ := strings.Cut(commandResult(c).Content[0].Text, "\n")
		for _, want := range tc.says {
			contains(t, name, said, want)
		}
		if tc.says[0] != killed && strings.Contains(said, killed) {
			t.Errorf("%s: says it was killed: %q", name, said)
		}
	}
}

// Serving on stdio.

func stdioLines(messages ...any) string {
	var b strings.Builder
	for _, m := range messages {
		b.WriteString(jsonText(m) + "\n")
	}
	return b.String()
}

type lockedBuffer struct {
	mu sync.Mutex
	b  strings.Builder
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

func (l *lockedBuffer) lines() []map[string]any {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(l.b.String()), "\n") {
		if line == "" {
			continue
		}
		var m map[string]any
		_ = json.Unmarshal([]byte(line), &m)
		out = append(out, m)
	}
	return out
}

func TestServeStdioAnswersEachRequest(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	var out lockedBuffer
	text := stdioLines(request(1, "initialize", map[string]any{"protocolVersion": "2025-06-18"}),
		map[string]any{"jsonrpc": "2.0", "method": "notifications/initialized"}, request(2, "tools/list", nil))
	// Split across writes, as a pipe may deliver it.
	r, w := io.Pipe()
	go func() {
		_, _ = io.WriteString(w, text[:len(text)/2])
		time.Sleep(5 * time.Millisecond)
		_, _ = io.WriteString(w, text[len(text)/2:])
		_ = w.Close()
	}()
	_ = serveMCP(context.Background(), f.server, r, &out, io.Discard)
	var ids []float64
	for _, m := range out.lines() {
		ids = append(ids, m["id"].(float64))
	}
	if len(ids) != 2 || ids[0]+ids[1] != 3 {
		t.Errorf("answers: %v", ids)
	}
}

func TestServeStdioProgressAndCancellation(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	var out lockedBuffer
	call := func(id int) map[string]any {
		return request(id, "tools/call", map[string]any{"name": "sandbox_exec", "arguments": map[string]any{"sandboxId": "sbx_slow", "command": "make"},
			"_meta": map[string]any{"progressToken": "p" + string(rune('0'+id))}})
	}
	r, w := io.Pipe()
	go func() {
		_, _ = io.WriteString(w, stdioLines(call(1), call(2)))
		time.Sleep(30 * time.Millisecond)
		_, _ = io.WriteString(w, stdioLines(map[string]any{"jsonrpc": "2.0", "method": "notifications/cancelled", "params": map[string]any{"requestId": 2}}))
		_ = w.Close()
	}()
	_ = serveMCP(context.Background(), f.server, r, &out, io.Discard)
	var answered []any
	progress := false
	for _, m := range out.lines() {
		if id, ok := m["id"]; ok {
			answered = append(answered, id)
		}
		if m["method"] == "notifications/progress" && jsonAt(m, "params", "progressToken") == "p1" {
			progress = true
		}
	}
	eq(t, "answered", jsonText(answered), "[1]")
	eq(t, "progress", progress, true)
}

func TestServeStdioParseError(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	var out lockedBuffer
	_ = serveMCP(context.Background(), f.server, strings.NewReader("not json\n"), &out, io.Discard)
	lines := out.lines()
	if len(lines) != 1 || lines[0]["id"] != nil || jsonAt(lines[0], "error", "code") != float64(-32700) {
		t.Errorf("answer: %v", lines)
	}
}

func TestKantelMCPRunsOnStdio(t *testing.T) {
	polls := &atomic.Int64{}
	r := run(t, []string{"mcp"}, opts{routes: mcpRoutes(polls), stdin: stdioLines(
		request(1, "initialize", map[string]any{"protocolVersion": "2025-06-18"}),
		request(2, "tools/call", map[string]any{"name": "sandbox_create", "arguments": map[string]any{"type": "isolate"}}),
	)})
	eq(t, "exit", r.Code, 0)
	var answers []map[string]any
	for _, line := range strings.Split(strings.TrimSpace(r.Stdout), "\n") {
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("stdout isn't JSON-RPC: %q", line)
		}
		answers = append(answers, m)
	}
	eq(t, "answers", len(answers), 2)
	for _, a := range answers {
		if a["id"] == float64(2) {
			contains(t, "created", jsonAt(a, "result", "content", 0, "text").(string), `"id":"sbx_mcp1"`)
		}
	}
	eq(t, "auth", r.Calls[0].Auth, "Bearer ksk_test")
	eq(t, "stderr", r.Stderr, "")

	// With no key it says so on stderr, and still serves.
	r = run(t, []string{"mcp"}, opts{env: map[string]string{"KANTEL_URL": "$FAKE"}, stdin: stdioLines(request(1, "ping", nil))})
	eq(t, "exit", r.Code, 0)
	contains(t, "note", r.Stderr, "no API key is set")
	eq(t, "ping", strings.TrimSpace(r.Stdout), `{"jsonrpc":"2.0","id":1,"result":{}}`)
}

// A cancellation sent straight after its call, in the same read, always finds it: the call gets no answer.
func TestMCPCancellationRightAfterItsCall(t *testing.T) {
	for i := 0; i < 30; i++ {
		f := newMCPFixture(t, 5*time.Millisecond)
		in := jsonText(request(40, "tools/call", map[string]any{"name": "browser_open",
			"arguments": map[string]any{"sandboxId": "sbx_slow"}})) + "\n" +
			jsonText(map[string]any{"jsonrpc": "2.0", "method": "notifications/cancelled", "params": map[string]any{"requestId": 40}}) + "\n"
		var out bytes.Buffer
		if err := serveMCP(context.Background(), f.server, strings.NewReader(in), &out, io.Discard); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(out.String(), `"id":40`) {
			t.Fatalf("try %d: the cancelled call was answered: %s", i, out.String())
		}
	}
}

func TestMCPUpgradesAnIsolate(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	upgraded := resultOf(t, f.handle(t, toolCall(1, "sandbox_upgrade", map[string]any{"sandboxId": "sbx_mcp1", "size": "large"}), nil))
	eq(t, "isError", upgraded.isError, false)
	eq(t, "type", upgraded.record["type"], any("microvm"))
	contains(t, "text", upgraded.text, "/home/user/workspace")
	calls := f.fake.Calls()
	eq(t, "path", calls[0].Method+" "+calls[0].Path, "POST /v1/sandboxes/sbx_mcp1/upgrade")
	eq(t, "body", string(calls[0].Raw), `{"size":"large","wait":true}`)
	created := resultOf(t, f.handle(t, toolCall(2, "sandbox_create", map[string]any{"type": "isolate", "autoUpgrade": true}), nil))
	eq(t, "isError", created.isError, false)
	calls = f.fake.Calls()
	eq(t, "create body", string(calls[1].Raw), `{"autoUpgrade":true,"type":"isolate","wait":true}`)

	// Into a snapshot, by hand and by itself.
	resultOf(t, f.handle(t, toolCall(3, "sandbox_upgrade", map[string]any{"sandboxId": "sbx_mcp1", "from": "monorepo-ci"}), nil))
	resultOf(t, f.handle(t, toolCall(4, "sandbox_create", map[string]any{"type": "isolate", "autoUpgrade": true,
		"autoUpgradeFrom": "monorepo-ci"}), nil))
	calls = f.fake.Calls()
	eq(t, "from body", string(calls[2].Raw), `{"from":"monorepo-ci","wait":true}`)
	eq(t, "into body", string(calls[3].Raw), `{"autoUpgrade":true,"autoUpgradeFrom":"monorepo-ci","type":"isolate","wait":true}`)
}

func TestMCPSaysACommandNeedsAMicrovm(t *testing.T) {
	needs := commandResult(api.Command{ID: "cmd_1", SandboxID: "sbx_mcp1", State: api.CommandStateExited, ExitCode: api.Ptr(int64(127)),
		NeedsMicrovm: &api.CommandNeedsMicrovm{Command: "git", Reason: "An isolate has no git; a microVM does."}})
	contains(t, "needs", needs.Content[0].Text, "Call sandbox_upgrade with sandboxId sbx_mcp1")
	rerun := commandResult(api.Command{ID: "cmd_2", SandboxID: "sbx_mcp1", State: api.CommandStateExited, RerunOf: api.Ptr("cmd_1")})
	contains(t, "rerun", rerun.Content[0].Text, "this is the command run again there")
	handedOn := commandResult(api.Command{ID: "cmd_1", SandboxID: "sbx_mcp1", State: api.CommandStateExited, RerunAs: api.Ptr("cmd_2"),
		NeedsMicrovm: &api.CommandNeedsMicrovm{Command: "git", Reason: "x"}})
	contains(t, "handed on", handedOn.Content[0].Text, "runs it again there as cmd_2")
}

func TestMCPSaysWhyAnIsolateStoppedACommand(t *testing.T) {
	for why, want := range map[api.CommandTermination]string{
		api.CommandTerminationMemory: "The isolate stopped it for using too much memory.",
		api.CommandTerminationCPU:    "The isolate stopped it for using too much CPU time.",
		api.CommandTerminationWall:   "The isolate stopped it for using too much time.",
	} {
		res := commandResult(api.Command{ID: "cmd_1", SandboxID: "sbx_mcp1", State: api.CommandStateKilled,
			Terminated: api.Ptr(why)})
		contains(t, string(why), res.Content[0].Text, want)
		notContains(t, string(why), res.Content[0].Text, "memory time")
	}
}

func TestMCPLeavesCostOut(t *testing.T) {
	rs := mcpRoutes(&atomic.Int64{})
	rs["GET /v1/sandboxes/sbx_mcp1"] = func(call) any { return mcpSandbox(map[string]any{"labels": map[string]any{"cost": "kept"}}) }
	rs["GET /v1/sandboxes"] = func(call) any { return map[string]any{"items": []any{mcpSandbox(nil)}, "nextCursor": "c2"} }
	f := newFake(t, rs)
	fixture := &mcpFixture{server: newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "", nil), fake: f}
	for tool, args := range map[string]map[string]any{"sandbox_list": {}, "sandbox_get": {"sandboxId": "sbx_mcp1"}, "sandbox_create": {"type": "isolate"}} {
		answer := jsonText(fixture.handle(t, toolCall(1, tool, args), nil))
		contains(t, tool, answer, "calm-heron")
		notContains(t, tool, answer, "ratePerHour")
	}
	// Only the sandbox's own: a label of that name is the user's.
	contains(t, "label", resultOf(t, fixture.handle(t, toolCall(2, "sandbox_get", map[string]any{"sandboxId": "sbx_mcp1"}), nil)).text, `"labels":{"cost":"kept"}`)
	said := mcpInstructions + jsonText(toolDefinitions())
	if found := regexp.MustCompile(`(?i)\b(costs?|price|pay)`).FindString(said); found != "" {
		t.Errorf("the tools speak of %q", found)
	}
}

func TestMCPExtendsAndRecovers(t *testing.T) {
	rs := mcpRoutes(&atomic.Int64{})
	rs["PATCH /v1/sandboxes/sbx_mcp1"] = func(call) any {
		return mcpSandbox(map[string]any{"stopsAt": time.Now().Add(2 * time.Hour).UnixMilli()})
	}
	rs["POST /v1/sandboxes/sbx_mcp1/recover"] = func(call) any { return mcpSandbox(map[string]any{"state": "error", "reason": "No room"}) }
	f := newFake(t, rs)
	fixture := &mcpFixture{server: newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "", nil), fake: f}
	extended := resultOf(t, fixture.handle(t, toolCall(1, "sandbox_extend", map[string]any{"sandboxId": "sbx_mcp1", "minutes": 120}), nil))
	contains(t, "extended", extended.text, "Sandbox sbx_mcp1 is running, and stops by itself in 2h, ending what runs in it (sandbox_extend moves that).")
	eq(t, "extend body", string(f.Calls()[0].Raw), `{"extendMinutes":120}`)
	recovered := resultOf(t, fixture.handle(t, toolCall(2, "sandbox_resume", map[string]any{"sandboxId": "sbx_mcp1", "recover": true}), nil))
	contains(t, "recovered", recovered.text, "Sandbox sbx_mcp1 is error: No room")
	eq(t, "recover body", string(f.Calls()[1].Raw), `{"wait":true}`)
	eq(t, "recover call", f.Lines()[1], "POST /v1/sandboxes/sbx_mcp1/recover")
}

// The machine asked for is the one the CLI's --vcpus, --memory and --disk ask for, on a create and an upgrade alike.
func TestMCPTakesAMachinesShape(t *testing.T) {
	rs := mcpRoutes(&atomic.Int64{})
	rs["POST /v1/sandboxes/sbx_mcp1/upgrade"] = func(call) any { return mcpSandbox(nil) }
	rs["PATCH /v1/sandboxes/sbx_mcp1"] = func(call) any { return mcpSandbox(map[string]any{"name": "lab"}) }
	f := newFake(t, rs)
	fixture := &mcpFixture{server: newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "", nil), fake: f}
	said := func(tool string, args map[string]any) string {
		return resultOf(t, fixture.handle(t, toolCall(1, tool, args), nil)).text
	}
	said("sandbox_create", map[string]any{"type": "microvm", "vcpus": 8, "memoryGb": 16, "diskGb": 60})
	said("sandbox_create", map[string]any{"type": "microvm", "size": "large", "diskGb": 60})
	said("sandbox_upgrade", map[string]any{"sandboxId": "sbx_mcp1", "vcpus": 1, "memoryGb": 0.5})
	contains(t, "renamed", said("sandbox_rename", map[string]any{"sandboxId": "sbx_mcp1", "name": "lab"}), "Sandbox sbx_mcp1 is now called lab.")
	var bodies []string
	for _, c := range f.Calls() {
		bodies = append(bodies, string(c.Raw))
	}
	eq(t, "bodies", strings.Join(bodies, "\n"), `{"resources":{"diskGb":60,"memoryMb":16384,"vcpus":8},"type":"microvm","wait":true}
{"resources":{"diskGb":60},"size":"large","type":"microvm","wait":true}
{"resources":{"memoryMb":512,"vcpus":1},"wait":true}
{"name":"lab"}`)

	for want, args := range map[string]map[string]any{
		"give vcpus and memoryGb together":           {"vcpus": 8},
		"give size, or vcpus and memoryGb, not both": {"vcpus": 8, "memoryGb": 16, "size": "large"},
		"memoryGb must be a number":                  {"vcpus": 8, "memoryGb": "16"},
		"memoryGb must be more than 0":               {"vcpus": 8, "memoryGb": 0},
		"vcpus must be a whole number":               {"vcpus": 1.5, "memoryGb": 16},
	} {
		args["type"] = "microvm"
		contains(t, "refused", said("sandbox_create", args), want)
	}
	eq(t, "nothing sent", len(f.Calls()), 4)
}

func TestMCPCreatesWithEnvironments(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	create := func(environments any) callResult {
		return resultOf(t, f.handle(t, toolCall(1, "sandbox_create", map[string]any{"type": "microvm", "environments": environments}), nil))
	}
	create([]any{"backend"})
	create([]any{"backend", "npm"})
	// One as every Kantel takes it.
	eq(t, "one", string(f.fake.Calls()[0].Raw), `{"environment":"backend","type":"microvm","wait":true}`)
	eq(t, "two", string(f.fake.Calls()[1].Raw), `{"environments":["backend","npm"],"type":"microvm","wait":true}`)
	contains(t, "not a list", create("backend").text, "environments must be a list")
	contains(t, "not strings", create([]any{1}).text, "environments must be a list of strings")
	eq(t, "calls", len(f.fake.Calls()), 2)
}

// A template makes a microVM, so no type need be said.
func TestMCPCreatesFromATemplate(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	f.handle(t, toolCall(1, "sandbox_create", map[string]any{"template": "web-dev"}), nil)
	eq(t, "body", string(f.fake.Calls()[0].Raw), `{"template":"web-dev","wait":true}`)
}

func TestMCPReadsACommandsOutputFromAnOffset(t *testing.T) {
	const kept = "0123456789é"
	size := int64(len(kept))
	for name, older := range map[string]bool{"by range": false, "an older Kantel": true} {
		t.Run(name, func(t *testing.T) {
			ended := true
			rs := mcpRoutes(&atomic.Int64{})
			rs["GET /v1/sandboxes/sbx_mcp1/commands/cmd_1"] = func(call) any {
				state := "running"
				if ended {
					state = "exited"
				}
				return mcpCommandJSON(map[string]any{"state": state, "stdout": "other", "stderr": kept})
			}
			if !older {
				rs["GET /v1/sandboxes/sbx_mcp1/commands/cmd_1/output"] = func(c call) any {
					q := url.Values(c.Query)
					eq(t, "stream", q.Get("stream"), "stderr")
					offset, _ := strconv.ParseInt(q.Get("offset"), 10, 64)
					length, _ := strconv.ParseInt(q.Get("length"), 10, 64)
					offset = min(offset, size)
					return map[string]any{"commandId": "cmd_1", "stream": "stderr", "encoding": "base64", "offset": offset, "size": size,
						"ended": ended, "limit": maxFile, "content": base64.StdEncoding.EncodeToString([]byte(kept[offset:min(offset+length, size)]))}
				}
			}
			f := newFake(t, rs)
			fixture := &mcpFixture{server: newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test"}, "", "", nil), fake: f}
			read := func(args map[string]any) (text, note string) {
				args["sandboxId"], args["commandId"], args["stream"] = "sbx_mcp1", "cmd_1", "stderr"
				answer := generic(fixture.handle(t, toolCall(1, "command_get", args), nil))
				text, _ = jsonAt(answer, "result", "content", 0, "text").(string)
				note, _ = jsonAt(answer, "result", "content", 1, "text").(string)
				return text, note
			}
			// Cut inside é, which the next read has whole.
			text, note := read(map[string]any{"offset": 2, "length": 9})
			eq(t, "part", text, "23456789")
			contains(t, "part note", note, "bytes 2 to 10 of the 12 of its stderr; there is more: call command_get again with stream stderr and offset 10")
			text, note = read(map[string]any{"offset": 10})
			eq(t, "rest", text, "é")
			contains(t, "rest note", note, "the end of it")
			text, _ = read(map[string]any{"offset": 99})
			eq(t, "past it", text, "")
			ended = false
			_, note = read(map[string]any{})
			contains(t, "running", note, "it is still running: call command_get again with stream stderr and offset 12")
		})
	}
	f := newMCPFixture(t, 5*time.Millisecond)
	gone := resultOf(t, f.handle(t, toolCall(9, "command_get", map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_none", "offset": 0}), nil))
	eq(t, "unknown", gone.isError, true)
	far := resultOf(t, f.handle(t, toolCall(9, "command_get", map[string]any{"sandboxId": "sbx_mcp1", "commandId": "cmd_1", "length": maxFile + 1}), nil))
	contains(t, "bounded", far.text, "length must be at most 1048576")
}

// A message too long to keep, or a batch too long to start, is refused in words, and what comes after it is answered.
func TestMCPRefusesMoreThanItCanHold(t *testing.T) {
	f := newMCPFixture(t, 5*time.Millisecond)
	batch := func(n int) []any {
		var all []any
		for i := range n {
			all = append(all, request(fmt.Sprintf("b%d", i), "ping", nil))
		}
		return all
	}
	long := jsonText(request(1, "ping", map[string]any{"x": strings.Repeat("a", maxMessage)})) + "\n"
	var out, errOut lockedBuffer
	f.server.log = func(line string) { _, _ = io.WriteString(&errOut, line) }
	if err := serveMCP(context.Background(), f.server, strings.NewReader(long+stdioLines(request(2, "ping", nil))), &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	said := out.String()
	contains(t, "too long", said, `"id":null,"error":{"code":-32600,"message":"Invalid request: a message is longer than 16 MiB, the most that is taken"}`)
	contains(t, "the next one", said, `{"jsonrpc":"2.0","id":2,"result":{}}`)
	contains(t, "logged", errOut.String(), "longer than 16 MiB")

	eq(t, "a full batch", len(f.handle(t, batch(maxAtOnce), nil).([]any)), maxAtOnce)
	contains(t, "one more", jsonText(f.handle(t, batch(maxAtOnce+1), nil)), "a batch of 65 messages, and at most 64 are taken")
}

func TestMCPRunsSoManyToolsAtOnce(t *testing.T) {
	var held atomic.Int64
	release := make(chan struct{})
	rs := mcpRoutes(&atomic.Int64{})
	rs["GET /v1/sandboxes/sbx_mcp1"] = func(call) any {
		held.Add(1)
		<-release
		return mcpSandbox(nil)
	}
	f := newFake(t, rs)
	s := newMCPServer(&api.Client{BaseURL: f.server.URL + "/v1", Token: "ksk_test", HTTP: f.server.Client()}, "", "", nil)
	r, w := io.Pipe()
	var out lockedBuffer
	served := make(chan struct{})
	go func() { defer close(served); _ = serveMCP(context.Background(), s, r, &out, io.Discard) }()
	ask := func(id int) {
		_, _ = io.WriteString(w, stdioLines(toolCall(id, "sandbox_get", map[string]any{"sandboxId": "sbx_mcp1"})))
	}
	until := func(what string, done func() bool) {
		t.Helper()
		for end := time.Now().Add(10 * time.Second); !done(); time.Sleep(time.Millisecond) {
			if time.Now().After(end) {
				t.Fatal("never: " + what)
			}
		}
	}
	for i := range maxAtOnce {
		ask(i)
	}
	until("all at work", func() bool { return held.Load() == maxAtOnce })
	ask(100)
	until("one more refused", func() bool { return strings.Contains(out.String(), `"id":100`) })
	contains(t, "says so", out.String(), "64 tool calls are under way, the most there may be at once: call again once one has ended")
	close(release)
	until("the rest answered", func() bool { return len(out.lines()) == maxAtOnce+1 })
	ask(101)
	_ = w.Close()
	<-served
	last := out.lines()[maxAtOnce+1]
	eq(t, "room again", resultOf(t, last).isError, false)
	eq(t, "calls remembered", len(s.calls), 0)
}
