package kantel

// What the MCP server's tools answer: Kantel's answers and errors, as an agent reads them.

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

// About 64 KiB of a command's stdout or stderr reaches the agent; the middle of a longer one is cut.
const (
	outputLimit = 64 * 1024
	outputHead  = 16 * 1024
)

// readDefault is how much of a file file_read answers unless asked for more, in bytes.
const readDefault = 64 * 1024

type textContent struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// toolResult is what tools/call answers: text alone. No tool declares an output schema, so none owes structuredContent,
// and a client given both shows its model one of them: Codex the structured content, without the text's word on what
// failed or how to go on.
type toolResult struct {
	Content []textContent `json:"content"`
	IsError bool          `json:"isError,omitempty"`
}

// compact is a JSON answer on one line, as it came.
func compact(raw json.RawMessage) string {
	var b bytes.Buffer
	if json.Compact(&b, raw) != nil {
		return string(raw)
	}
	return b.String()
}

// jsonResult is Kantel's answer as a tool's result: its JSON as text, after lead if there is one. A sandbox's cost
// is left out: where the deployment has set no prices it is worked out from made-up ones, which an agent would quote.
func jsonResult(raw json.RawMessage, lead string) toolResult {
	raw = withoutCost(raw)
	text := compact(raw)
	if lead != "" {
		text = lead + "\n" + text
	}
	return toolResult{Content: []textContent{{Type: "text", Text: text}}}
}

// valueResult is a value of the server's own as a tool's result.
func valueResult(value any, lead string) toolResult {
	return jsonResult(json.RawMessage(jsonText(value)), lead)
}

// pageResult is a page of a list as tool's result: when more items follow it says so, and how to ask for them.
func pageResult(tool string, raw json.RawMessage, next *string) toolResult {
	lead := ""
	if next != nil {
		lead = fmt.Sprintf("There are more: call %s again with cursor %s for them.", tool, *next)
	}
	return jsonResult(raw, lead)
}

// wholeRunes is the UTF-8 text in data, a part of a file, less the characters its ends cut, and how many bytes of it come
// before that text.
func wholeRunes(data []byte) (text []byte, before int) {
	for before < min(len(data), utf8.UTFMax-1) && !utf8.RuneStart(data[before]) {
		before++
	}
	text = data[before:]
	for back := 1; back <= min(len(text), utf8.UTFMax-1); back++ {
		if last := text[len(text)-back:]; utf8.RuneStart(last[0]) {
			if !utf8.FullRune(last) {
				text = text[:len(text)-back]
			}
			break
		}
	}
	return text, before
}

// readResult is the part of a file read from offset, as text or, with asBase64, in base64. A second text says when that isn't all of the file, and how to go on.
func readResult(path string, data []byte, offset, size int64, asBase64 bool) toolResult {
	var shown string
	if asBase64 {
		shown = base64.StdEncoding.EncodeToString(data)
	} else {
		first, end := offset == 0, offset+int64(len(data)) >= size
		text, before := wholeRunes(data)
		// At the file's own ends nothing was cut: a character that isn't whole there isn't text.
		if first && before > 0 || end && before+len(text) < len(data) || !utf8.Valid(text) {
			return errorResult(path + " is not UTF-8 text: read it with encoding base64")
		}
		data, offset, shown = text, offset+int64(before), string(text)
	}
	result := toolResult{Content: []textContent{{Type: "text", Text: shown}}}
	next := offset + int64(len(data))
	note := ""
	switch {
	case offset >= size && offset > 0:
		note = fmt.Sprintf("[kantel: %s is %d bytes, so there is nothing at that offset]", path, size)
	case next < size:
		note = fmt.Sprintf("[kantel: bytes %d to %d of %d; there is more: call file_read again with offset %d]", offset, next, size, next)
	case offset > 0:
		note = fmt.Sprintf("[kantel: bytes %d to %d of %d, the end of the file]", offset, next, size)
	}
	if note != "" {
		result.Content = append(result.Content, textContent{Type: "text", Text: note})
	}
	return result
}

func errorResult(message string) toolResult {
	return toolResult{Content: []textContent{{Type: "text", Text: message}}, IsError: true}
}

// stateLine is a sandbox's state for a tool's answer: running, or that its host can't be reached, or for one in error,
// why; then what to do about one that isn't working.
func stateLine(s api.Sandbox) string {
	if hostUnreachable(s) {
		return string(s.State) + " as far as Kantel knows: its host isn't connected, so it can't be reached until the host is back"
	}
	step := agentStep(s)
	if step != "" {
		step = "\n" + step
	}
	if s.State != api.SandboxStateError {
		said := string(s.State)
		if nextStep(s) == api.SandboxNextStepRecover {
			said += ", but its agent isn't answering"
		}
		if s.Reason != nil && step != "" {
			said += ": " + *s.Reason
		}
		return said + step
	}
	why, reason, hint := "", "", ""
	if s.PlacementReason != nil {
		why = " (" + string(*s.PlacementReason) + ")"
		if h, ok := placementHints[string(*s.PlacementReason)]; ok {
			hint = "\n" + h
		}
	}
	if s.Reason != nil {
		reason = ": " + *s.Reason
	}
	return "error" + why + reason + hint + step
}

// outputResult is the part of a command's stream read from part's offset, as text. A second text says which part it is, and how to go on.
func outputResult(part *api.CommandOutput, data []byte) toolResult {
	offset, end := part.Offset, part.Offset+int64(len(data))
	text, before := wholeRunes(data)
	next := offset + int64(before+len(text))
	if part.Ended && end >= part.Size {
		// Nothing more will come to make its last character whole.
		text, next = data, end
	}
	which := fmt.Sprintf("bytes %d to %d of the %d of its %s", offset, next, part.Size, part.Stream)
	note := ""
	switch {
	case next < part.Size:
		note = fmt.Sprintf("[kantel: %s; there is more: call command_get again with stream %s and offset %d]", which, part.Stream, next)
	case !part.Ended:
		note = fmt.Sprintf("[kantel: %s so far; it is still running: call command_get again with stream %s and offset %d, and waitMs to wait for its end]", which, part.Stream, next)
	case part.Truncated:
		note = fmt.Sprintf("[kantel: %s, all Kantel kept: it may have written more]", which)
	default:
		note = fmt.Sprintf("[kantel: %s, the end of it]", which)
	}
	return toolResult{Content: []textContent{{Type: "text", Text: strings.ToValidUTF8(string(text), "\uFFFD")}, {Type: "text", Text: note}}}
}

// clipOutput is a command's stream, its middle cut to keep it near 64 KiB of characters, with a note saying so.
func clipOutput(output, commandID string, stream api.CommandStream) string {
	n := utf8.RuneCountInString(output)
	if n <= outputLimit {
		return output
	}
	runes := []rune(output)
	tail := outputLimit - outputHead
	cut := n - outputLimit
	head := string(runes[:outputHead])
	return head +
		fmt.Sprintf("\n[kantel: %d characters cut here: command_get with commandId %s, stream %s and offset %d reads on from here]\n",
			cut, commandID, stream, len(head)) +
		string(runes[n-tail:])
}

// pickUp says how to pick up a command still running when the answer goes back.
func pickUp(c api.Command) string {
	return fmt.Sprintf("Wait for it and read its output with command_get (sandboxId %s, commandId %s, waitMs up to %d), "+
		"or end it with command_kill.", c.SandboxID, c.ID, maxWaitMs)
}

// commandResult is a command as a tool answers it: its state, exit code and output, cut to about 64 KiB each.
func commandResult(c api.Command) toolResult {
	stdout, stderr := clipOutput(c.Stdout, c.ID, api.CommandStreamStdout), clipOutput(c.Stderr, c.ID, api.CommandStreamStderr)
	var lines []string
	switch c.State {
	case api.CommandStateRunning:
		lines = append(lines, fmt.Sprintf("The command %s is still running. %s", c.ID, pickUp(c)))
	case "timed_out":
		lines = append(lines, fmt.Sprintf("The command timed out and was killed. Give it a longer timeoutMs, up to %d.", maxWaitMs))
	case "killed":
		if strings.Contains(c.Stderr, "may still be running") {
			lines = append(lines, "The command is marked killed, but its host couldn't stop it (its stderr says why): to be sure, end it "+
				"with sandbox_exec, such as pkill -f.")
		} else {
			lines = append(lines, "The command was killed, and the processes it started with it.")
		}
	default:
		code := "unknown"
		if c.ExitCode != nil {
			code = fmt.Sprint(*c.ExitCode)
		}
		lines = append(lines, "The command "+c.ID+" exited with code "+code+".")
	}
	if c.RerunOf != nil {
		lines = append(lines, fmt.Sprintf("Its isolate needed a microVM for it (%s said so): Kantel upgraded %s to a microVM, "+
			"its files in /home/user/workspace (/workspace links there), and this is the command run again there.", *c.RerunOf, c.SandboxID))
	}
	if c.RerunAs != nil {
		lines = append(lines, fmt.Sprintf("It needed a microVM: Kantel upgraded %s and runs it again there as %s. Read that one "+
			"with command_get (sandboxId %s, commandId %s).", c.SandboxID, *c.RerunAs, c.SandboxID, *c.RerunAs))
	} else if c.NeedsMicrovm != nil {
		lead := "It needs a microVM"
		if c.NeedsMicrovm.Inferred != nil && *c.NeedsMicrovm.Inferred {
			lead = "It looks like it needs a microVM (read from its output)"
		}
		lines = append(lines, fmt.Sprintf("%s: %s Call sandbox_upgrade with sandboxId %s (it keeps the id, files, "+
			"env and grants), then run it again.", lead, c.NeedsMicrovm.Reason, c.SandboxID))
	}
	if c.Terminated != nil {
		lines = append(lines, "The isolate stopped it for using too much "+string(*c.Terminated)+" time.")
	}
	if c.Truncated {
		lines = append(lines, fmt.Sprintf("It wrote more than the 1 MiB of a stream answered here: command_get with commandId %s, its stream "+
			"and offset %d reads on, where Kantel kept more.", c.ID, maxFile))
	}
	if c.State != api.CommandStateRunning || stdout != "" || stderr != "" {
		shown := stdout
		if shown == "" {
			shown = "(empty)"
		}
		lines = append(lines, "stdout:", shown)
		if stderr != "" {
			lines = append(lines, "stderr:", stderr)
		}
	}
	return toolResult{Content: []textContent{{Type: "text", Text: strings.Join(lines, "\n")}}}
}

var errorHints = map[string]string{
	"unauthenticated": "Kantel needs an API key: set KANTEL_API_KEY in this MCP server's environment (make one with kantel key create " +
		"agent --preset agent).",
	"forbidden": "The API key lacks the scope this needs.",
}

// notRunningHints say what to do about a 409 over a sandbox that isn't running, by its details.code; agentSteps has the
// rest. Any other conflict gets no advice to resume one.
var notRunningHints = map[string]string{
	"sandbox_starting": "The sandbox is still starting: call the tool again in a moment.",
	"sandbox_stopping": "Once it has stopped, resume it with sandbox_resume.",
	"sandbox_stopped":  "Resume it with sandbox_resume first.",
	"sandbox_paused":   "Resume it with sandbox_resume first.",
}

// snapshotNameTaken starts the conflict over a saved snapshot's name, which has no details to tell it by.
const snapshotNameTaken = "A saved snapshot is already named "

// idempotencyHints say what to do about a 409 over an Idempotency-Key, by its details.idempotencyKey. Each tool call
// sends a new key, so calling the tool again never meets the same key: these say whether that is safe.
var idempotencyHints = map[string]string{
	"in_progress": "The same call is still running: check its result (command_list for a command) before calling again.",
	"held": "The first call didn't finish, so it may have taken effect: check (command_list, sandbox_list) before calling the " +
		"tool again.",
	"withheld": "The call was done, but its secret isn't kept for a retry: look the record up instead.",
}

// placementHints say what to do about a sandbox that can't be placed, by its reason.
var placementHints = map[string]string{
	"no_host":                 "No host is connected to run it. Try again once one is, or tell the user.",
	"no_host_for_type":        "No host runs this type. Try the other type (isolate or microvm), or tell the user.",
	"no_host_with_labels":     "No host has those host labels. Ask for others, or none.",
	"no_host_offers_size":     "No host offers that size or resources. Ask for a smaller size or other resources.",
	"no_host_enforces_egress": "No host that could take it enforces egress grants. Tell the user to upgrade kantel-host.",
	"no_host_for_template":    "No host runs this template. Create the sandbox without it, or tell the user.",
	"insufficient_capacity":   "The hosts are full now. Try again in a minute, or ask for a smaller size.",
	"host_unavailable": "The host this sandbox is on, or was asked to go on, can't take it now. Try again later, or create a new " +
		"sandbox.",
	"account_limit": "The account runs as many sandboxes as it may. Stop or delete one first.",
}

// notRunningOf is a conflict's details when it says a sandbox isn't running: its stable code, ID, state and hint.
func notRunningOf(e *api.Error) map[string]any {
	if e.Code != "conflict" || e.Details == nil {
		return nil
	}
	code, _ := e.Details["code"].(string)
	if !strings.HasPrefix(code, "sandbox_") {
		return nil
	}
	for _, k := range []string{"sandboxId", "state", "hint"} {
		if _, ok := e.Details[k].(string); !ok {
			return nil
		}
	}
	return e.Details
}

// kantelErrorResult is one of Kantel's errors as a tool's result, with a hint where it helps.
func kantelErrorResult(e *api.Error) toolResult {
	notRunning := notRunningOf(e)
	hint := ""
	code, _ := notRunning["code"].(string)
	if h, ok := notRunningHints[code]; ok {
		hint = h
	} else if h, ok := agentSteps[refusalStep(notRunning)]; ok {
		hint = h
	} else if held, ok := e.Details["idempotencyKey"].(string); ok {
		hint = idempotencyHints[held]
	} else if h, ok := placementHints[e.Reason]; ok && e.Reason != "" {
		hint = h
	} else if e.Code == "conflict" && strings.HasPrefix(e.Message, snapshotNameTaken) {
		hint = "Choose another name, or pass replace to replace that snapshot."
	} else {
		hint = errorHints[e.Code]
	}
	message := e.Code
	if e.Reason != "" {
		message += " (" + e.Reason + ")"
	}
	message += ": " + e.Message
	if hint != "" {
		message += "\n" + hint
	}
	return errorResult(message)
}

func sandboxAnswer(raw json.RawMessage, s *api.Sandbox) toolResult {
	return jsonResult(raw, fmt.Sprintf("Sandbox %s is %s.", s.ID, stateLine(*s)))
}
