package kantel

// Kantel's MCP server for coding agents, over stdio and without an MCP library: newline-delimited JSON-RPC 2.0, one
// message a line. It answers initialize, ping, tools/list and tools/call; notifications get no reply. A tool call that
// carries a _meta.progressToken gets notifications/progress every 15 s while it works, and notifications/cancelled
// stops its wait (not what it started in the sandbox) and its answer. An error Kantel answers comes back as a tool
// result with isError, so the agent can read it. Nothing but JSON-RPC goes to stdout; logs go to stderr.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// protocolVersions are the protocol revisions this server speaks, newest first.
var protocolVersions = []string{"2025-06-18", "2025-03-26", "2024-11-05"}

// mcpInstructions is what initialize tells the agent about using the tools.
const mcpInstructions = "Kantel gives you sandboxes: machines of your own to run code in, away from the user's computer. Create one with " +
	"sandbox_create and keep its id. " + choosingAType + " Run commands in it with sandbox_exec, and move files with " +
	"file_write, file_read and file_list. port_expose gives a server in it a URL; sandbox_egress says why Kantel's egress proxy refused a request it made; snapshot_save keeps its state to " +
	"start new sandboxes from. Stop it with sandbox_stop when you are done: a stopped sandbox keeps its disk, " +
	"and sandbox_resume brings it back; sandbox_extend keeps one that stops by itself running longer. If a command may take longer than your MCP client waits " +
	"for a call, run sandbox_exec with detached, then wait for it with command_get; it runs with no time limit unless you " +
	"give it a timeoutMs, until its sandbox stops (a host whose kantel-host predates exec-control still ends it after about 2 minutes on a microVM). " +
	"If an isolate's command needs a microVM (its answer says so), upgrade it with sandbox_upgrade, which keeps its id, " +
	"files (in /home/user/workspace, with /workspace linked there), env and grants, and run the command again; create " +
	"an isolate with autoUpgrade to have that done for you."

const (
	// progressInterval is how often a tool call that waits tells the client it is still working.
	progressInterval = 15 * time.Second
	// maxWaitMs is the longest any one tool call waits: an exec's longest timeout, or command_get's longest waitMs.
	maxWaitMs = 600_000
	// maxMessage is the longest message taken, in bytes: the longest a tool has a use for is file_write's, of a 1 MiB file.
	maxMessage = 16 << 20
	// maxAtOnce is the most messages in a batch, and the most tool calls under way at once.
	maxAtOnce = 64
	// maxDetachedMs is the longest limit a detached command may be given.
	maxDetachedMs = 86_400_000
)

const (
	rpcParseError     = -32700
	rpcInvalidRequest = -32600
	rpcMethodNotFound = -32601
	rpcInvalidParams  = -32602
	rpcInternalError  = -32603
)

type rpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	JSONRPC string    `json:"jsonrpc"`
	ID      any       `json:"id"`
	Result  any       `json:"result,omitempty"`
	Error   *rpcError `json:"error,omitempty"`
}

type rpcNotification struct {
	JSONRPC string `json:"jsonrpc"`
	Method  string `json:"method"`
	Params  any    `json:"params"`
}

func success(id, result any) any { return rpcResponse{JSONRPC: "2.0", ID: id, Result: result} }

func failure(id any, code int, message string) any {
	return rpcResponse{JSONRPC: "2.0", ID: id, Error: &rpcError{Code: code, Message: message}}
}

// idOf is a request's ID, a string or a number, or nil.
func idOf(v any) any {
	switch v.(type) {
	case string, json.Number:
		return v
	}
	return nil
}

// callKey is a request ID as a key: "1" and 1 are two requests.
func callKey(id any) (string, bool) {
	switch v := id.(type) {
	case string:
		return "s:" + v, true
	case json.Number:
		return "n:" + v.String(), true
	}
	return "", false
}

// mcpServer answers JSON-RPC messages for one Kantel client.
type mcpServer struct {
	client  *api.Client
	version string
	// account is the account new sandboxes and lists are in; "" for the caller's.
	account string
	log     func(string)
	// progressEvery is how often a call with a progress token reports progress; pollEvery the longest command_get waits
	// between polls.
	progressEvery, pollEvery time.Duration
	tools                    map[string]*mcpTool

	mu sync.Mutex
	// calls are the tool calls under way, by request ID, to cancel on notifications/cancelled.
	calls map[string]context.CancelFunc
	// working is how many tools are at work, those of cancelled calls too until they have stopped.
	working int
}

func newMCPServer(client *api.Client, version, account string, log func(string)) *mcpServer {
	if log == nil {
		log = func(string) {}
	}
	s := &mcpServer{client: client, version: version, account: account, log: log, progressEvery: progressInterval,
		pollEvery: followQuietPoll, tools: map[string]*mcpTool{}, calls: map[string]context.CancelFunc{}}
	for i := range mcpTools {
		s.tools[mcpTools[i].Name] = &mcpTools[i]
	}
	return s
}

// decodeJSON is one JSON value, with numbers kept as json.Number.
func decodeJSON(raw []byte) (any, error) {
	if !json.Valid(raw) {
		return nil, errors.New("not JSON")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	err := dec.Decode(&v)
	return v, err
}

// handle answers one parsed message, or a batch; nil when it gets no reply, as a notification or a cancelled request
// doesn't. notify sends the client a notification while a request works, such as its progress.
func (s *mcpServer) handle(ctx context.Context, message any, notify func(any)) any {
	batch, ok := message.([]any)
	if !ok {
		return s.one(ctx, message, notify)
	}
	if len(batch) == 0 {
		return failure(nil, rpcInvalidRequest, "Invalid request: an empty batch")
	}
	if len(batch) > maxAtOnce {
		return failure(nil, rpcInvalidRequest, fmt.Sprintf("Invalid request: a batch of %d messages, and at most %d are taken", len(batch), maxAtOnce))
	}
	answers := make([]any, len(batch))
	var wg sync.WaitGroup
	for i, item := range batch {
		wg.Add(1)
		go func() {
			defer wg.Done()
			answers[i] = s.one(ctx, item, notify)
		}()
	}
	wg.Wait()
	var out []any
	for _, a := range answers {
		if a != nil {
			out = append(out, a)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func (s *mcpServer) one(ctx context.Context, message any, notify func(any)) (answer any) {
	m, ok := message.(map[string]any)
	if !ok {
		return failure(nil, rpcInvalidRequest, "Invalid request")
	}
	method, ok := m["method"].(string)
	if !ok {
		// A response from the client (this server sends no requests) gets no reply.
		_, result := m["result"]
		_, failed := m["error"]
		if result || failed {
			return nil
		}
		return failure(idOf(m["id"]), rpcInvalidRequest, "Invalid request: no method")
	}
	// A notification: no id, or one of MCP's. Only a cancellation needs anything from this server: the wait it names
	// stops, and its answer isn't sent.
	if _, hasID := m["id"]; !hasID || strings.HasPrefix(method, "notifications/") {
		if params, ok := m["params"].(map[string]any); ok && method == "notifications/cancelled" {
			if key, ok := callKey(idOf(params["requestId"])); ok {
				s.mu.Lock()
				cancel := s.calls[key]
				s.mu.Unlock()
				if cancel != nil {
					cancel()
				}
			}
		}
		return nil
	}
	id := idOf(m["id"])
	if m["jsonrpc"] != "2.0" {
		return failure(id, rpcInvalidRequest, `Invalid request: jsonrpc must be "2.0"`)
	}
	params, _ := m["params"].(map[string]any)
	if params == nil {
		params = map[string]any{}
	}
	defer func() {
		if r := recover(); r != nil {
			s.log(fmt.Sprintf("kantel mcp: %s failed: %v", method, r))
			answer = failure(id, rpcInternalError, "Internal error")
		}
	}()
	switch method {
	case "initialize":
		version := protocolVersions[0]
		if requested, ok := params["protocolVersion"].(string); ok && has(protocolVersions, requested) {
			version = requested
		}
		return success(id, map[string]any{
			"protocolVersion": version,
			"capabilities":    map[string]any{"tools": map[string]any{"listChanged": false}},
			"serverInfo":      map[string]any{"name": "kantel", "version": s.version},
			"instructions":    mcpInstructions,
		})
	case "ping":
		return success(id, map[string]any{})
	case "tools/list":
		return success(id, map[string]any{"tools": toolDefinitions()})
	case "tools/call":
		return s.callTool(ctx, id, params, notify)
	}
	return failure(id, rpcMethodNotFound, "Method not found: "+method)
}

func (s *mcpServer) callTool(parent context.Context, id any, params map[string]any, notify func(any)) any {
	name, ok := params["name"].(string)
	if !ok {
		return failure(id, rpcInvalidParams, "Invalid params: name is required")
	}
	tool := s.tools[name]
	if tool == nil {
		return failure(id, rpcInvalidParams, "Unknown tool: "+name)
	}
	var args toolArgs
	switch raw := params["arguments"].(type) {
	case nil:
		args = toolArgs{}
	case map[string]any:
		args = raw
	default:
		return success(id, errorResult("Invalid arguments: arguments must be an object"))
	}
	if problem := validateArguments(tool.Schema, args); problem != "" {
		return success(id, errorResult("Invalid arguments: "+problem))
	}
	if !s.startWork() {
		return success(id, errorResult(fmt.Sprintf("%d tool calls are under way, the most there may be at once: call again once one has ended", maxAtOnce)))
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	key, keyed := callKey(id)
	if keyed {
		s.mu.Lock()
		s.calls[key] = cancel
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			delete(s.calls, key)
			s.mu.Unlock()
		}()
	}
	// MCP's progress must go up with every notification, so it counts them; the time is in the message.
	meta, _ := params["_meta"].(map[string]any)
	token := idOf(meta["progressToken"])
	stopTicker := func() {}
	if notify != nil && token != nil {
		done := make(chan struct{})
		stopped := make(chan struct{})
		started := time.Now()
		go func() {
			defer close(stopped)
			ticker := time.NewTicker(s.progressEvery)
			defer ticker.Stop()
			for ticks := 1; ; ticks++ {
				select {
				case <-done:
					return
				case <-ctx.Done():
					return
				case <-ticker.C:
				}
				notify(rpcNotification{JSONRPC: "2.0", Method: "notifications/progress", Params: map[string]any{
					"progressToken": token, "progress": ticks,
					"message": fmt.Sprintf("%s: still working after %d s", name, int(math.Round(time.Since(started).Seconds()))),
				}})
			}
		}()
		stopTicker = func() {
			close(done)
			<-stopped
		}
	}
	type outcome struct {
		result toolResult
		err    error
	}
	finished := make(chan outcome, 1)
	go func() {
		defer s.endWork()
		defer func() {
			if r := recover(); r != nil {
				finished <- outcome{err: fmt.Errorf("%v", r)}
			}
		}()
		if err := s.nameSandbox(ctx, args); err != nil {
			finished <- outcome{err: err}
			return
		}
		result, err := tool.call(ctx, toolContext{client: s.client, account: s.account, poll: s.pollEvery}, args)
		finished <- outcome{result, err}
	}()
	// A cancellation ends the call at once, whatever its tool is waiting on: no more progress, and no answer.
	var o outcome
	select {
	case o = <-finished:
	case <-ctx.Done():
	}
	stopTicker()
	if ctx.Err() != nil {
		return nil
	}
	if o.err == nil {
		return success(id, o.result)
	}
	var apiErr *api.Error
	var argErr *argumentError
	switch {
	case errors.As(o.err, &apiErr):
		return success(id, kantelErrorResult(apiErr))
	case errors.As(o.err, &argErr):
		return success(id, errorResult("Invalid arguments: "+argErr.message))
	}
	s.log(fmt.Sprintf("kantel mcp: %s failed: %s", name, o.err))
	return success(id, errorResult(o.err.Error()))
}

// startWork counts a tool call in, and is false where as many as there may be are under way; endWork counts it out.
func (s *mcpServer) startWork() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.working >= maxAtOnce {
		return false
	}
	s.working++
	return true
}

func (s *mcpServer) endWork() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.working--
}

// nameSandbox makes a call's sandboxId an ID where it is a name, as nameSandboxes does for a command, so a tool only ever
// has an ID. An ID asks Kantel nothing.
func (s *mcpServer) nameSandbox(ctx context.Context, args toolArgs) error {
	ref := Deref(args.optText("sandboxId"))
	if ref == "" || isSandboxID(ref) {
		return nil
	}
	named, err := sandboxNamed(ctx, s.client, accountPtr(s.account), ref, time.Now())
	var unnamed *cli.Error
	if errors.As(err, &unnamed) {
		// In place of its hint, which names a command.
		return &argumentError{unnamed.Message + "\nsandbox_list with all lists the account's sandboxes."}
	}
	if err != nil {
		return err
	}
	args["sandboxId"] = named.ID
	return nil
}

// serveMCP serves s on stdio: one JSON-RPC message a line in, one answer (or notification) a line out. Requests are
// handled as they arrive, so a long command doesn't hold up a ping or its own cancellation. It returns once in ends
// and every answer is written.
func serveMCP(ctx context.Context, s *mcpServer, in io.Reader, out, errOut io.Writer) error {
	var mu sync.Mutex
	write := func(v any) {
		line := jsonText(v) + "\n"
		mu.Lock()
		defer mu.Unlock()
		_, _ = io.WriteString(out, line)
	}
	var wg sync.WaitGroup
	dispatch := func(line string) {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			return
		}
		message, err := decodeJSON([]byte(trimmed))
		if err != nil {
			write(failure(nil, rpcParseError, "Parse error"))
			return
		}
		// In the order they came: a notification (a cancellation) is handled before the next message is read, and a
		// tool call is registered before then too, so a cancellation sent straight after its call always finds it.
		m, _ := message.(map[string]any)
		method, _ := m["method"].(string)
		if _, hasID := m["id"]; m != nil && (!hasID || strings.HasPrefix(method, "notifications/")) {
			s.handle(ctx, message, write)
			return
		}
		callCtx, cancel := context.WithCancel(ctx)
		forget := func() {}
		if key, keyed := callKey(idOf(m["id"])); keyed && method == "tools/call" {
			s.mu.Lock()
			s.calls[key] = cancel
			s.mu.Unlock()
			forget = func() {
				s.mu.Lock()
				delete(s.calls, key)
				s.mu.Unlock()
			}
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer cancel()
			// Also for one refused before it began, which a server that runs for weeks would keep each of.
			defer forget()
			defer func() {
				if r := recover(); r != nil {
					fmt.Fprintf(errOut, "kantel mcp: %v\n", r)
					var id any
					if m, ok := message.(map[string]any); ok {
						id = idOf(m["id"])
					}
					write(failure(id, rpcInternalError, "Internal error"))
				}
			}()
			if answer := s.handle(callCtx, message, write); answer != nil {
				write(answer)
			}
		}()
	}
	r := bufio.NewReader(in)
	for {
		line, whole, err := readLine(r, maxMessage)
		if whole {
			dispatch(line)
		} else {
			// Which request it was isn't known, so the answer can't say.
			tooLong := fmt.Sprintf("a message is longer than %d MiB, the most that is taken", maxMessage>>20)
			s.log("kantel mcp: " + tooLong)
			write(failure(nil, rpcInvalidRequest, "Invalid request: "+tooLong))
		}
		if err != nil {
			break
		}
	}
	wg.Wait()
	return nil
}

// readLine is the next line of r, or what is left of it with the error that ended it. whole is false for one of more than
// most bytes, which is read to its end and not kept, so the line after it is a line still.
func readLine(r *bufio.Reader, most int) (line string, whole bool, err error) {
	var kept []byte
	whole = true
	for {
		part, err := r.ReadSlice('\n')
		if whole = whole && len(kept)+len(part) <= most; whole {
			kept = append(kept, part...)
		} else {
			kept = nil
		}
		if !errors.Is(err, bufio.ErrBufferFull) {
			return string(kept), whole, err
		}
	}
}
