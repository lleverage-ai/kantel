package kantel

// The MCP server's tools.

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

// choosingAType is how to choose between an isolate and a microVM, for the instructions and sandbox_create alike.
const choosingAType = "Choose its type. An isolate starts in milliseconds: a shell (just-bash) over files in " +
	"/workspace with curl, jq, grep, rg, sed, awk, sort, diff and gzip, plus `node` (JavaScript or TypeScript, with " +
	"fs, path, crypto, fetch and relative imports, but no npm packages) and `python` (Pyodide: the standard library " +
	"and numpy, but no pip install). Each command runs at most 30 s unless you give a timeoutMs. It has no git, " +
	"package manager, Docker, browser, ports or SSH. Use one for calling HTTP APIs, working on text, JSON or CSV, and " +
	"short scripts that need only what's built in, such as reading issues or logs with a token, reshaping an export, " +
	"or checking many items in forks. Use a microvm, a full Linux with root, Docker, a desktop and a browser, for " +
	"anything touching a codebase (clone, install, build, test, run), packages, a server or a long job. If unsure, " +
	"use a microvm."

type toolAnnotations struct {
	Title           string `json:"title"`
	ReadOnlyHint    *bool  `json:"readOnlyHint,omitempty"`
	DestructiveHint *bool  `json:"destructiveHint,omitempty"`
	IdempotentHint  *bool  `json:"idempotentHint,omitempty"`
	OpenWorldHint   *bool  `json:"openWorldHint,omitempty"`
}

// waitForEnd waits until a command ends or deadline, with calls Kantel holds. With output, it answers the command with its
// output where the answer that says it ended has all its record would, else nil. It returns false at once where Kantel
// can't hold a call (a gateway from before followCommand), for the caller to ask on a timer.
func waitForEnd(ctx context.Context, client *api.Client, sandbox, command string, deadline time.Time, output bool) (*api.Command, bool, error) {
	for {
		from := time.Now()
		left := deadline.Sub(from).Milliseconds()
		if left <= 0 {
			return nil, true, nil
		}
		query := &api.FollowCommandQuery{WaitMs: api.Ptr(min(left, followHold.Milliseconds()))}
		if output {
			query.StdoutOffset, query.StderrOffset, query.OutputAtEnd = intp(0), intp(0), api.Ptr(true)
		}
		followed, err := client.FollowCommand(ctx, sandbox, command, query)
		if err != nil {
			if cantHold(err) {
				return nil, false, nil
			}
			return nil, false, err
		}
		if followed.Command.State != api.CommandStateRunning {
			return endedWith(followed), true, nil
		}
		// A gateway from before outputAtEnd answers with output so far: its end alone is waited for from then on.
		if followed.Stdout != nil || followed.Stderr != nil {
			output = false
			continue
		}
		// Answered early while it runs (a gateway closing): not asked again at once.
		if time.Since(from) < followPoll {
			timer := time.NewTimer(max(0, min(followPoll, time.Until(deadline))))
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, false, ctx.Err()
			case <-timer.C:
			}
		}
	}
}

// endedWith is an ended command with the output that came with its end, or nil where its record has to be read: some of
// its output couldn't be, or it was killed, and a kill that failed says in its record what to do.
func endedWith(followed *api.CommandFollow) *api.Command {
	stdout, stderr := followed.Stdout, followed.Stderr
	if followed.Command.State == api.CommandStateKilled || stdout == nil || stderr == nil || !stdout.Ended || !stderr.Ended {
		return nil
	}
	truncated := false
	var texts []string
	for _, part := range []*api.CommandOutput{stdout, stderr} {
		data, err := base64.StdEncoding.DecodeString(part.Content)
		if err != nil {
			return nil
		}
		truncated = truncated || part.Truncated || int64(len(data)) < part.Size
		texts = append(texts, strings.ToValidUTF8(string(data), "\uFFFD"))
	}
	command := commandOf(followed.Command, texts[0], texts[1])
	command.Truncated = truncated
	return command
}

type toolContext struct {
	client  *api.Client
	account string
	// poll is the longest command_get waits between polls, where Kantel can't hold its calls.
	poll time.Duration
}

type mcpTool struct {
	Name        string
	Description string
	Schema      inputSchema
	Annotations toolAnnotations
	call        func(ctx context.Context, t toolContext, args toolArgs) (toolResult, error)
}

// toolDefinition is a tool as tools/list describes it.
type toolDefinition struct {
	Name        string          `json:"name"`
	Title       string          `json:"title"`
	Description string          `json:"description"`
	InputSchema inputSchema     `json:"inputSchema"`
	Annotations toolAnnotations `json:"annotations"`
}

var (
	sandboxTypes = []string{"isolate", "microvm"}
	encodings    = []string{"utf8", "base64"}
	streams      = []string{string(api.CommandStreamStdout), string(api.CommandStreamStderr)}
)

var (
	sandboxIDProp = str("sandboxId", "The sandbox's ID, such as sbx_4kq9x2mt, or its name.")
	commandIDProp = str("commandId", "The command's ID, such as cmd_9a8b7c.")
	limitProp     = integer("limit", "At most this many; default 50.", intp(1), intp(500))
	cursorProp    = str("cursor", "A previous answer's nextCursor, for the page after it.")
)

// shapeProps are the machine to make beside size, as the CLI's --vcpus, --memory and --disk; diskNote ends what diskGb says.
func shapeProps(diskNote string) []property {
	return []property{
		integer("vcpus", "A microVM's vCPUs, in place of size; with memoryGb.", intp(1), nil),
		number("memoryGb", "A microVM's memory in GB, such as 16, in place of size; with vcpus."),
		integer("diskGb", "A microVM's disk in GB, whatever its size; default its size's."+diskNote, intp(1), nil),
	}
}

// shape is the size and resources asked for (shapeProps), each nil where it isn't.
func (a toolArgs) shape() (*api.SandboxSizeName, *api.SandboxShapeInput, error) {
	var size *api.SandboxSizeName
	if v := a.optChoice("size", Sizes); v != nil {
		size = api.Ptr(api.SandboxSizeName(*v))
	}
	vcpus, memory, disk := a.optInt("vcpus"), a.optNumber("memoryGb"), a.optInt("diskGb")
	switch {
	case (vcpus == nil) != (memory == nil):
		return nil, nil, &argumentError{"give vcpus and memoryGb together"}
	case size != nil && vcpus != nil:
		return nil, nil, &argumentError{"give size, or vcpus and memoryGb, not both"}
	case memory != nil && *memory <= 0:
		return nil, nil, &argumentError{"memoryGb must be more than 0"}
	case vcpus == nil && disk == nil:
		return size, nil, nil
	}
	resources := &api.SandboxShapeInput{VCPUs: vcpus, DiskGb: disk}
	if memory != nil {
		resources.MemoryMb = api.Ptr(mbOf(*memory))
	}
	return size, resources, nil
}

// readOutput answers length bytes of a command's stream from offset.
func readOutput(ctx context.Context, client *api.Client, sandbox, id string, stream api.CommandStream, offset, length int64) (toolResult, error) {
	part, err := client.ReadCommandOutput(ctx, sandbox, id, &api.ReadCommandOutputQuery{Stream: &stream,
		Encoding: api.Ptr(api.FileEncodingBase64), Offset: &offset, Length: &length})
	var refused *api.Error
	if errors.As(err, &refused) && refused.Status == 404 {
		// A Kantel from before the route has the command's own record; one that doesn't know the command says so here.
		command, err := client.GetCommand(ctx, sandbox, id)
		if err != nil {
			return toolResult{}, err
		}
		kept := []byte(command.Stdout)
		if stream == api.CommandStreamStderr {
			kept = []byte(command.Stderr)
		}
		size := int64(len(kept))
		offset = min(offset, size)
		return outputResult(&api.CommandOutput{Stream: stream, Offset: offset, Size: size, Truncated: command.Truncated,
			Ended: command.State != api.CommandStateRunning}, kept[offset:min(offset+length, size)]), nil
	}
	if err != nil {
		return toolResult{}, err
	}
	data, err := base64.StdEncoding.DecodeString(part.Content)
	if err != nil {
		return toolResult{}, err
	}
	return outputResult(part, data), nil
}

func accountPtr(account string) *string {
	if account == "" {
		return nil
	}
	return &account
}

// retiredImage is the image a microVM boots, which an agent can't choose: an agent that still names it isn't refused here.
var retiredImage = property{name: "image", Type: "string", hidden: true}

var mcpTools = []mcpTool{
	{
		Name: "sandbox_create",
		Description: "Create a sandbox and wait until it runs; answers it, with its id. " + choosingAType +
			" Stop it with sandbox_stop when you are done.",
		Schema: schema(slices.Concat(properties{
			enum("type", "isolate or microvm. Needed unless from names a snapshot, whose type it takes, or template a template, which makes a microvm.", sandboxTypes),
			enum("size", "A microVM's size; default the deployment's.", Sizes),
		}, shapeProps(" From a snapshot, its disk grown to this."), properties{
			str("name", "Default: a generated name."),
			str("from", "Start from this snapshot: its ID, or a saved snapshot's name."),
			str("template", "Make a microvm from this template of the account's, a name or ID the user gives you: its image, size, variables, "+
				"setup and grants. Not with from, type isolate or autoUpgrade."),
			retiredImage,
			integer("autoStopMinutes", "Stop by itself this many minutes after starting; default 60.", intp(1), nil),
			integer("idleStopMinutes", "Also stop by itself once it has gone this many minutes without use: no command, SSH, desktop, browser or "+
				"hosted-port traffic. Default: no idle stop.", intp(1), nil),
			stringsProp("labels", "Labels to find it by, such as { task: 'PROJ-12' }."),
			stringsProp("env", "Environment variables every command sees. Not for secrets: anyone who may exec sees them."),
			listProp("environments", "Start with these of the account's environments, each a name or ID the user gives you: their variables, "+
				"protected secrets, files, repositories and grants. Where two set the same thing, the later wins."),
			str("host", "Run it on this host, its name or ID. Only when the user asks for a host; default: Kantel picks."),
			boolean("autoUpgrade", "For an isolate: when a command needs a microVM, Kantel upgrades it (as sandbox_upgrade does) and "+
				"runs the command again there, once, answering that run. Use it when a task may turn out to need more than a shell."),
			str("autoUpgradeFrom", "With autoUpgrade: the microVM's snapshot it upgrades into (its ID, or a saved snapshot's name), such "+
				"as one with the project cloned and installed."),
		})),
		Annotations: toolAnnotations{Title: "Create a sandbox", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(false)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			body := api.CreateSandboxBody{
				Account: accountPtr(t.account), Name: a.optText("name"), From: a.optText("from"), Template: a.optText("template"), Image: a.optText("image"),
				Labels: a.optStrings("labels"), Env: a.optStrings("env"), Host: a.optText("host"), Wait: api.Ptr(true),
			}
			// The API makes an isolate when no type is given, which an agent that left it out rarely wants: it has to
			// choose. A null from is no snapshot either, and a template makes a microVM.
			v := a.optChoice("type", sandboxTypes)
			if v == nil && body.From == nil && body.Template == nil {
				return toolResult{}, &argumentError{"type is required: microvm for anything touching code, a runtime or a server; " +
					"isolate only for HTTP calls and text or JSON work."}
			}
			if v != nil {
				body.Type = api.Ptr(api.NewSandboxType(*v))
			}
			var err error
			if body.Size, body.Resources, err = a.shape(); err != nil {
				return toolResult{}, err
			}
			if n := a.optInt("autoStopMinutes"); n != nil {
				body.AutoStopMinutes = api.Of(*n)
			}
			if n := a.optInt("idleStopMinutes"); n != nil {
				body.IdleStopMinutes = api.Of(*n)
			}
			if a.isTrue("autoUpgrade") {
				body.AutoUpgrade = api.Ptr(true)
			}
			body.AutoUpgradeFrom = a.optText("autoUpgradeFrom")
			startWith(&body, a.optList("environments"))
			var raw json.RawMessage
			s, err := t.client.CreateSandbox(ctx, body, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return jsonResult(raw, fmt.Sprintf("Sandbox %s (%s) is %s.", s.ID, s.Name, stateLine(*s))), nil
		},
	},
	{
		Name:        "sandbox_list",
		Description: "List the account's sandboxes, newest first: running ones, or all of them with all.",
		Schema: schema(properties{
			boolean("all", "Include stopped, paused and errored ones."),
			boolean("mine", "Only the key's person's own, not ones others share in an organisation."),
			stringsProp("labels", "Only those with all of these labels, such as { task: 'PROJ-12' }."),
			limitProp,
			cursorProp,
		}),
		Annotations: toolAnnotations{Title: "List sandboxes", ReadOnlyHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			var raw json.RawMessage
			page, err := t.client.ListSandboxes(ctx, &api.ListSandboxesQuery{Account: accountPtr(t.account), All: a.optBool("all"),
				Mine: a.optBool("mine"), Label: a.optStrings("labels"), Limit: a.optInt("limit"), Cursor: a.optText("cursor")}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return pageResult("sandbox_list", raw, page.NextCursor), nil
		},
	},
	{
		Name:        "sandbox_get",
		Description: "Get a sandbox: its state, type, what it can do, and when it stops by itself.",
		Schema:      schema(properties{sandboxIDProp}, "sandboxId"),
		Annotations: toolAnnotations{Title: "Get a sandbox", ReadOnlyHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			s, err := t.client.GetSandbox(ctx, id, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return sandboxAnswer(raw, s), nil
		},
	},
	{
		Name: "sandbox_stop",
		Description: "Stop a sandbox and wait until it has stopped: its disk is kept as a snapshot and running programs end; " +
			"sandbox_resume brings it back. With pause, a microVM keeps its memory too.",
		Schema: schema(properties{
			sandboxIDProp,
			boolean("pause", "Keep its memory as well (microVMs only)."),
			boolean("wait", "Default true; false answers while it is stopping."),
		}, "sandboxId"),
		Annotations: toolAnnotations{Title: "Stop a sandbox", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			var s *api.Sandbox
			if wait := a.optBool("wait"); wait == nil || *wait {
				s, err = stopAndWait(ctx, t.client, id, a.optBool("pause"), &raw, stateWait)
			} else {
				s, err = t.client.StopSandbox(ctx, id, api.StopSandboxBody{KeepMemory: a.optBool("pause")}, api.Raw(&raw))
			}
			if err != nil {
				return toolResult{}, err
			}
			return sandboxAnswer(raw, s), nil
		},
	},
	{
		Name: "sandbox_resume",
		Description: "Resume a stopped or paused sandbox, or one in error, and wait until it runs. Same id; files are as they were. With " +
			"recover, restart the machine of one whose agent isn't answering, or that a resume couldn't start. With latestBase, " +
			"restart one whose base image is outdated (sandbox_get's base says) on the latest.",
		Schema: schema(properties{
			sandboxIDProp,
			boolean("recover", "Restart its machine, for one that is running or in error: its disk is kept and its programs end."),
			boolean("latestBase", "Restart it on the latest base image: its disk is kept, but its programs end and its "+
				"memory is lost. Ask the user first if it is running something of theirs."),
		}, "sandboxId"),
		Annotations: toolAnnotations{Title: "Resume a sandbox", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(false)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			if a.isTrue("latestBase") {
				if a.isTrue("recover") {
					return toolResult{}, &argumentError{"give recover or latestBase, not both"}
				}
				s, err := restartAndWait(ctx, t.client, id, &raw)
				if err != nil {
					return toolResult{}, err
				}
				return sandboxAnswer(raw, s), nil
			}
			if a.isTrue("recover") {
				s, err := recoverAndWait(ctx, t.client, id, &raw, stateWait)
				if err != nil {
					return toolResult{}, err
				}
				return sandboxAnswer(raw, s), nil
			}
			s, err := resumeAndWait(ctx, t.client, id, api.ResumeSandboxBody{Wait: api.Ptr(true)}, &raw)
			if err != nil {
				return toolResult{}, err
			}
			return sandboxAnswer(raw, s), nil
		},
	},
	{
		Name:        "sandbox_extend",
		Description: "Have a running sandbox stop by itself this many minutes from now, instead of when it was going to.",
		Schema:      schema(properties{sandboxIDProp, integer("minutes", "Minutes from now.", intp(1), nil)}, "sandboxId", "minutes"),
		Annotations: toolAnnotations{Title: "Extend a sandbox", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(false)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			minutes := a.optInt("minutes")
			var raw json.RawMessage
			s, err := t.client.UpdateSandbox(ctx, id, api.UpdateSandboxBody{ExtendMinutes: minutes}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return sandboxAnswer(raw, s), nil
		},
	},
	{
		Name:        "sandbox_rename",
		Description: "Give a sandbox another name; its id stays.",
		Schema:      schema(properties{sandboxIDProp, str("name", "Its new name.")}, "sandboxId", "name"),
		Annotations: toolAnnotations{Title: "Rename a sandbox", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			name, err := a.text("name")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			s, err := t.client.UpdateSandbox(ctx, id, api.UpdateSandboxBody{Name: &name}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return jsonResult(raw, fmt.Sprintf("Sandbox %s is now called %s.", s.ID, s.Name)), nil
		},
	},
	{
		Name: "sandbox_upgrade",
		Description: "Turn an isolate into a microVM and wait until it runs: the same id, name, labels, env, environments, grants " +
			"and protected variables, and its /workspace files in /home/user/workspace, with /workspace a link there, so " +
			"its paths still work. Use it when an isolate's command needs a microVM (git, a package manager, npm or pip " +
			"packages, a build, Docker), then run the command again; a stopped isolate comes back running. If the microVM can't be made, the isolate is left as it was.",
		Schema: schema(slices.Concat(properties{
			sandboxIDProp,
			enum("size", "The microVM's size; default the deployment's.", Sizes),
		}, shapeProps(" Not with from, which keeps its snapshot's disk."), properties{
			retiredImage,
			str("from", "Start the microVM from this snapshot of a microVM (its ID, or a saved snapshot's name), such as one with "+
				"the project cloned and installed; the isolate's files are laid over its /home/user/workspace."),
		}), "sandboxId"),
		Annotations: toolAnnotations{Title: "Upgrade an isolate to a microVM", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			body := api.UpgradeSandboxBody{Image: a.optText("image"), From: a.optText("from"), Wait: api.Ptr(true)}
			if body.Size, body.Resources, err = a.shape(); err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			s, err := t.client.UpgradeSandbox(ctx, id, body, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return jsonResult(raw, fmt.Sprintf("Sandbox %s is a %s now, %s. Its files are in /home/user/workspace (/workspace links "+
				"there): run the command again.", s.ID, s.Type, stateLine(*s))), nil
		},
	},
	{
		Name:        "sandbox_fork",
		Description: "Make copies of a sandbox and wait until they run: of a running one as it is now, of a stopped one from its newest snapshot. The source is unchanged. The answer says which copies couldn't start.",
		Schema: schema(properties{
			sandboxIDProp,
			integer("count", "How many copies; default 1.", intp(1), intp(50)),
			str("name", "The copies' name; default generated."),
		}, "sandboxId"),
		Annotations: toolAnnotations{Title: "Fork a sandbox", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(false)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			forked, err := t.client.ForkSandbox(ctx, id, api.ForkSandboxBody{Count: a.optInt("count"), Name: a.optText("name"),
				Wait: api.Ptr(true)}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			var made, failed []string
			for _, s := range forked.Items {
				if s.State == api.SandboxStateError {
					failed = append(failed, fmt.Sprintf("%s couldn't start: %s", s.ID, stateLine(s)))
				} else {
					made = append(made, s.ID)
				}
			}
			var lines []string
			if len(made) > 0 {
				lines = append(lines, "Made "+strings.Join(made, ", ")+".")
			}
			return jsonResult(raw, strings.Join(append(lines, failed...), "\n")), nil
		},
	},
	{
		Name: "sandbox_delete",
		Description: "Delete a sandbox for good, with its automatic snapshots; saved snapshots of it stay. It can't be undone: " +
			"for a sandbox you may want again, use sandbox_stop.",
		Schema:      schema(properties{sandboxIDProp}, "sandboxId"),
		Annotations: toolAnnotations{Title: "Delete a sandbox", ReadOnlyHint: boolp(false), DestructiveHint: boolp(true), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			s, err := t.client.DeleteSandbox(ctx, id, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return sandboxAnswer(raw, s), nil
		},
	},
	{
		Name: "sandbox_exec",
		Description: "Run a shell command line in a running sandbox (bash -lc on a microVM) and wait for it to end; answers its " +
			"exit code, stdout and stderr, each cut to about 64 KiB (command_get reads the rest). Default timeout 30 s, at most 10 minutes unless detached: past it the " +
			"command is killed. With detached it starts and answers its commandId at once, for when your MCP client " +
			"gives up on a call sooner than the command takes; then wait for it with command_get. A detached command has " +
			"no time limit unless you give it a timeoutMs, but ends when its sandbox stops; a host whose kantel-host predates exec-control still ends it after " +
			"about 2 minutes on a microVM, and an isolate runs a command for at most 30 s unless its timeoutMs says otherwise.",
		Schema: schema(properties{
			sandboxIDProp,
			str("command", "A shell command line, such as 'npm test 2>&1 | tail -50'."),
			str("cwd", "The directory to run it in; default the sandbox user's home."),
			integer("timeoutMs", "Kill it after this many milliseconds; default 30000, and none for a detached command. At most 600000, or "+
				"86400000 (24 hours) for a detached command in a microVM.", intp(1), intp(maxDetachedMs)),
			boolean("detached", "Start it and answer its commandId at once; it runs until it ends, its timeoutMs, command_kill, or its sandbox stops."),
			stringsProp("env", "Environment variables for this command."),
		}, "sandboxId", "command"),
		Annotations: toolAnnotations{Title: "Run a command", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), OpenWorldHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			line, err := a.text("command")
			if err != nil {
				return toolResult{}, err
			}
			detached := a.isTrue("detached")
			if n := a.optInt("timeoutMs"); !detached && n != nil && *n > maxWaitMs {
				return toolResult{}, &argumentError{fmt.Sprintf("timeoutMs is at most %d for a command that is waited for: start a longer one "+
					"with detached, then wait for it with command_get", maxWaitMs)}
			}
			body := api.RunCommandBody{Command: line, Cwd: a.optText("cwd"), TimeoutMs: a.optInt("timeoutMs"), Env: a.optStrings("env")}
			if detached {
				body.Detached = api.Ptr(true)
			}
			// RunCommand sends one Idempotency-Key per tool call, which its retries share: the command runs once.
			cmd, err := t.client.RunCommand(ctx, id, body)
			if err != nil {
				return toolResult{}, err
			}
			if !detached || cmd.State != api.CommandStateRunning {
				return commandResult(*cmd), nil
			}
			return valueResult(struct {
				CommandID string           `json:"commandId"`
				State     api.CommandState `json:"state"`
			}{cmd.ID, cmd.State}, fmt.Sprintf("Started %s. %s", cmd.ID, pickUp(*cmd))), nil
		},
	},
	{
		Name: "command_get",
		Description: "A command's state, exit code and output so far, each cut to about 64 KiB. With waitMs, waits up to that long " +
			"for it to end first; if it is still running then, call command_get again. With offset, answers that part of one " +
			"stream alone, and the offset to go on from.",
		Schema: schema(properties{
			sandboxIDProp,
			commandIDProp,
			integer("waitMs", "Wait up to this many milliseconds for it to end; default 0, at most 600000.", intp(0), intp(maxWaitMs)),
			integer("offset", "Read a stream from this byte, such as where an answer says it was cut.", intp(0), nil),
			enum("stream", "With offset: stdout (default) or stderr.", streams),
			integer("length", "With offset: read about this many bytes; default 65536, at most 1048576.", intp(1), intp(maxFile)),
		}, "sandboxId", "commandId"),
		Annotations: toolAnnotations{Title: "Get a command", ReadOnlyHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			sandbox, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			id, err := a.text("commandId")
			if err != nil {
				return toolResult{}, err
			}
			wait := int64(0)
			if n := a.optInt("waitMs"); n != nil {
				wait = *n
			}
			read := func() (toolResult, error) {
				offset, length := int64(0), int64(readDefault)
				if n := a.optInt("offset"); n != nil {
					offset = *n
				}
				if n := a.optInt("length"); n != nil {
					// Room for a whole character, so a next read always gets further.
					length = max(*n, utf8.UTFMax)
				}
				return readOutput(ctx, t.client, sandbox, id, api.CommandStream(cmp.Or(Deref(a.optText("stream")), streams[0])), offset, length)
			}
			reads := a["offset"] != nil || a["stream"] != nil || a["length"] != nil
			if reads && wait == 0 {
				return read()
			}
			deadline := time.Now().Add(time.Duration(wait) * time.Millisecond)
			ended, waited, err := waitForEnd(ctx, t.client, sandbox, id, deadline, !reads)
			if err != nil {
				return toolResult{}, err
			}
			if waited && reads {
				return read()
			}
			if ended != nil {
				return commandResult(*ended), nil
			}
			cmd, err := t.client.GetCommand(ctx, sandbox, id)
			if err != nil {
				return toolResult{}, err
			}
			pause := min(250*time.Millisecond, t.poll)
			for cmd.State == api.CommandStateRunning && time.Now().Before(deadline) {
				timer := time.NewTimer(max(0, min(pause, time.Until(deadline))))
				select {
				case <-ctx.Done():
					timer.Stop()
					return toolResult{}, ctx.Err()
				case <-timer.C:
				}
				pause = min(pause*2, t.poll)
				if cmd, err = t.client.GetCommand(ctx, sandbox, id); err != nil {
					return toolResult{}, err
				}
			}
			if reads {
				return read()
			}
			return commandResult(*cmd), nil
		},
	},
	{
		Name: "command_list",
		Description: "A sandbox's commands, newest first, with their state and exit code but not their output (command_get has " +
			"it). Finds a command whose call your MCP client gave up on. When there are more, nextCursor is set: pass it " +
			"as cursor for the next, older page.",
		Schema: schema(properties{
			sandboxIDProp,
			integer("limit", "At most this many; default 20.", intp(1), intp(100)),
			cursorProp,
		}, "sandboxId"),
		Annotations: toolAnnotations{Title: "List commands", ReadOnlyHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			limit := a.optInt("limit")
			if limit == nil {
				limit = intp(20)
			}
			page, err := t.client.ListCommands(ctx, id, &api.ListCommandsQuery{Limit: limit, Cursor: a.optText("cursor"), OutputBytes: intp(0)})
			if err != nil {
				return toolResult{}, err
			}
			type item struct {
				CommandID    string           `json:"commandId"`
				Command      string           `json:"command"`
				State        api.CommandState `json:"state"`
				MayBeRunning *bool            `json:"mayBeRunning,omitempty"`
				ExitCode     *int64           `json:"exitCode"`
				StartedAt    int64            `json:"startedAt"`
				DurationMs   *int64           `json:"durationMs"`
			}
			items := make([]item, len(page.Items))
			for i, c := range page.Items {
				items[i] = item{c.ID, c.Command, c.State, c.MayBeRunning, c.ExitCode, c.StartedAt, c.DurationMs}
			}
			if page.NextCursor == nil {
				return valueResult(struct {
					Items []item `json:"items"`
				}{items}, ""), nil
			}
			return valueResult(struct {
				Items      []item `json:"items"`
				NextCursor string `json:"nextCursor"`
			}{items, *page.NextCursor}, fmt.Sprintf("There are older commands: call command_list again with cursor %s for them.", *page.NextCursor)), nil
		},
	},
	{
		Name: "command_kill",
		Description: "Kill a running command and the processes it started. One that has ended is answered as it is. Where its " +
			"sandbox can't be told, as one that is paused, it is only marked killed: the answer says it may still be running, " +
			"and what to do.",
		Schema:      schema(properties{sandboxIDProp, commandIDProp}, "sandboxId", "commandId"),
		Annotations: toolAnnotations{Title: "Kill a command", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			sandbox, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			id, err := a.text("commandId")
			if err != nil {
				return toolResult{}, err
			}
			cmd, err := t.client.KillCommand(ctx, sandbox, id)
			if err != nil {
				return toolResult{}, err
			}
			return commandResult(*cmd), nil
		},
	},
	{
		Name: "file_read",
		Description: "Read a file from a sandbox, as UTF-8 text, or base64 for a binary file: its first 64 KiB, or length bytes " +
			"from offset. When there is more, the answer says so, and the offset to go on from.",
		Schema: schema(properties{
			sandboxIDProp,
			str("path", "An absolute path, or one relative to the sandbox user's home."),
			enum("encoding", "utf8 (default) or base64.", encodings),
			integer("offset", "Read from this byte; default 0.", intp(0), nil),
			integer("length", "Read about this many bytes; default 65536, at most 1048576.", intp(1), intp(maxFile)),
		}, "sandboxId", "path"),
		Annotations: toolAnnotations{Title: "Read a file", ReadOnlyHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			path, err := a.text("path")
			if err != nil {
				return toolResult{}, err
			}
			offset, length := int64(0), int64(readDefault)
			if n := a.optInt("offset"); n != nil {
				offset = *n
			}
			if n := a.optInt("length"); n != nil {
				// Room for a whole character, so a next read always gets further.
				length = max(*n, utf8.UTFMax)
			}
			// In base64 whatever was asked for, as a part of a text may be cut inside a character.
			file, err := t.client.ReadFile(ctx, id, &api.ReadFileQuery{Path: &path, Encoding: api.Ptr(api.FileEncodingBase64),
				Offset: &offset, Length: &length})
			if err != nil {
				return toolResult{}, err
			}
			data, err := base64.StdEncoding.DecodeString(file.Content)
			if err != nil {
				return toolResult{}, err
			}
			size := file.Size
			if file.Offset == nil {
				// A Kantel from before ranged reads answers the whole file.
				size = int64(len(data))
				data = data[min(offset, size):min(offset+length, size)]
			}
			return readResult(file.Path, data, offset, size, Deref(a.optText("encoding")) == string(api.FileEncodingBase64)), nil
		},
	},
	{
		Name: "file_write",
		Description: "Write a file in a sandbox, making its directories and replacing what was there, or with ifAbsent only where " +
			"nothing is: pass it for a file you mean to be new.",
		Schema: schema(properties{
			sandboxIDProp,
			str("path", "An absolute path, or one relative to the sandbox user's home."),
			str("content", "The file's content: text, or base64 with encoding base64."),
			enum("encoding", "utf8 (default) or base64.", encodings),
			str("mode", "Octal permissions, such as 0755."),
			boolean("ifAbsent", "Write only if nothing is at path: otherwise what is there stays, and the call fails."),
		}, "sandboxId", "path", "content"),
		Annotations: toolAnnotations{Title: "Write a file", ReadOnlyHint: boolp(false), DestructiveHint: boolp(true), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			path, err := a.text("path")
			if err != nil {
				return toolResult{}, err
			}
			content, err := a.text("content")
			if err != nil {
				return toolResult{}, err
			}
			body := api.WriteFileBody{Path: path, Content: content, Mode: a.optText("mode")}
			if v := a.optChoice("encoding", encodings); v != nil {
				body.Encoding = api.Ptr(api.FileEncoding(*v))
			}
			var raw json.RawMessage
			var entry *api.FileEntry
			if absent := a.optBool("ifAbsent"); absent != nil && *absent {
				entry, err = createFile(ctx, t.client, id, body, &raw)
			} else {
				entry, err = t.client.WriteFile(ctx, id, body, api.Raw(&raw))
			}
			if err != nil {
				return toolResult{}, err
			}
			return jsonResult(raw, fmt.Sprintf("Wrote %s (%d bytes).", entry.Path, entry.Size)), nil
		},
	},
	{
		Name:        "file_list",
		Description: "List a directory in a sandbox: each entry's name, kind and size.",
		Schema: schema(properties{
			sandboxIDProp,
			str("path", "The directory; default the sandbox user's home."),
			limitProp,
			cursorProp,
		}, "sandboxId"),
		Annotations: toolAnnotations{Title: "List a directory", ReadOnlyHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			page, err := t.client.ListFiles(ctx, id, &api.ListFilesQuery{Path: a.optText("path"), Limit: a.optInt("limit"),
				Cursor: a.optText("cursor")}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return pageResult("file_list", raw, page.NextCursor), nil
		},
	},
	{
		Name: "port_expose",
		Description: "Give a port in a sandbox an HTTPS URL, for a web server running in it (listening on 0.0.0.0 or localhost). " +
			"Unless public, the URL carries a token: share it only with whoever should open it.",
		Schema: schema(properties{
			sandboxIDProp,
			integer("port", "The port the server listens on.", intp(1), intp(maxPort)),
			boolean("public", "Anyone with the URL may open it, with no token. Default false."),
		}, "sandboxId", "port"),
		Annotations: toolAnnotations{Title: "Expose a port", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			port := int64(0)
			if n := a.optInt("port"); n != nil {
				port = *n
			}
			var raw json.RawMessage
			exposed, err := t.client.ExposePort(ctx, id, api.ExposePortBody{Port: port, Public: a.optBool("public")}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return jsonResult(raw, fmt.Sprintf("Port %d is at %s", exposed.Port, exposed.URL)), nil
		},
	},
	{
		Name: "sandbox_egress",
		Description: "What a sandbox's outbound requests came to, newest first: each allowed or denied by Kantel's egress proxy, with the " +
			"rule or reason, and the grants that apply to it. Use it when a request in the sandbox fails with a 403 that has " +
			"X-Kantel-Egress: denied, or over HTTPS with \"CONNECT tunnel failed, response 403\": the proxy refused it, not the site. " +
			"The code placeholder-unbound is a protected variable sent to a domain it isn't bound to.",
		Schema: schema(properties{
			sandboxIDProp,
			boolean("denied", "Only the refused requests."),
			limitProp,
		}, "sandboxId"),
		Annotations: toolAnnotations{Title: "See a sandbox's outbound requests", ReadOnlyHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			limit, denied := a.optInt("limit"), a.isTrue("denied")
			if limit == nil {
				limit = intp(50)
			}
			egress, raw, err := readEgress(ctx, t.client, id, denied, limit)
			if err != nil {
				return toolResult{}, err
			}
			return jsonResult(WithoutProtectedValues(raw), egressLead(egress, denied)), nil
		},
	},
	{
		Name: "snapshot_save",
		Description: "Save a sandbox's state now under a name, kept until deleted. New sandboxes start from it with " +
			"sandbox_create's from.",
		Schema: schema(properties{
			sandboxIDProp,
			str("name", "Unique in the account."),
			str("description", "What it holds."),
			boolean("replace", "Replace a saved snapshot of the same name."),
			boolean("memory", "Keep a running microVM's memory as well as its disk, so a sandbox made from it carries on where it was, "+
				"on the same size only. Default false: the disk alone, much smaller."),
		}, "sandboxId", "name"),
		Annotations: toolAnnotations{Title: "Save a snapshot", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(false)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			name, err := a.text("name")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			snap, err := t.client.SaveSnapshot(ctx, api.SaveSnapshotBody{SandboxID: id, Name: name, Description: a.optText("description"),
				Replace: a.optBool("replace"), Memory: a.optBool("memory")}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			label := snap.ID
			if snap.Name != nil {
				label = *snap.Name
			}
			return jsonResult(raw, fmt.Sprintf("Saved %s (%s).", label, snap.ID)), nil
		},
	},
	{
		Name:        "snapshot_list",
		Description: "List snapshots, newest first: the account's saved ones, or one sandbox's history.",
		Schema: schema(properties{
			str("sandboxId", "Only this sandbox's snapshots, by its ID or name."),
			boolean("saved", "Only saved snapshots."),
			limitProp,
			cursorProp,
		}),
		Annotations: toolAnnotations{Title: "List snapshots", ReadOnlyHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			query := &api.ListSnapshotsQuery{Account: accountPtr(t.account), SandboxID: a.optText("sandboxId"),
				Limit: a.optInt("limit"), Cursor: a.optText("cursor")}
			if a.isTrue("saved") {
				query.Kind = api.Ptr(api.SnapshotKind("saved"))
			}
			var raw json.RawMessage
			page, err := t.client.ListSnapshots(ctx, query, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return pageResult("snapshot_list", raw, page.NextCursor), nil
		},
	},
	{
		Name: "browser_open",
		Description: "Start a microVM sandbox's Chromium; answers a URL a person can watch and drive it at, and a CDP URL for " +
			"Playwright's connectOverCDP or Puppeteer.",
		Schema:      schema(properties{sandboxIDProp, boolean("viewOnly", "Watch only: no keyboard or mouse.")}, "sandboxId"),
		Annotations: toolAnnotations{Title: "Open the browser", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			access, err := t.client.OpenBrowser(ctx, id, api.ViewAccessBody{ViewOnly: a.optBool("viewOnly")}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return jsonResult(raw, fmt.Sprintf("Live view: %s\nCDP: %s", access.URL, access.CDPURL)), nil
		},
	},
	{
		Name:        "desktop_open",
		Description: "A short-lived URL that shows a microVM sandbox's Linux desktop in a browser, to watch or drive.",
		Schema:      schema(properties{sandboxIDProp, boolean("viewOnly", "Watch only: no keyboard or mouse.")}, "sandboxId"),
		Annotations: toolAnnotations{Title: "Open the desktop", ReadOnlyHint: boolp(false), DestructiveHint: boolp(false), IdempotentHint: boolp(true)},
		call: func(ctx context.Context, t toolContext, a toolArgs) (toolResult, error) {
			id, err := a.text("sandboxId")
			if err != nil {
				return toolResult{}, err
			}
			var raw json.RawMessage
			access, err := t.client.OpenDesktop(ctx, id, api.ViewAccessBody{ViewOnly: a.optBool("viewOnly")}, api.Raw(&raw))
			if err != nil {
				return toolResult{}, err
			}
			return jsonResult(raw, "Desktop: "+access.URL), nil
		},
	},
}

// toolDefinitions are the tools as tools/list describes them.
func toolDefinitions() []toolDefinition {
	defs := make([]toolDefinition, len(mcpTools))
	for i, t := range mcpTools {
		defs[i] = toolDefinition{Name: t.Name, Title: t.Annotations.Title, Description: t.Description, InputSchema: t.Schema,
			Annotations: t.Annotations}
	}
	return defs
}
