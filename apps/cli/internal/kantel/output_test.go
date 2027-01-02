package kantel

import (
	"encoding/base64"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

const commandOutput = "GET /v1/sandboxes/sbx_test1/commands/cmd_1/output"

// keptOutput answers readCommandOutput from stdout and stderr as Kantel keeps them, a MiB at most a part.
func keptOutput(stdout, stderr string, ended bool) func(call) any {
	return func(c call) any {
		kept := stdout
		if url.Values(c.Query).Get("stream") == "stderr" {
			kept = stderr
		}
		offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
		offset = min(offset, len(kept))
		end := min(offset+1<<20, len(kept))
		return map[string]any{
			"commandId": "cmd_1", "stream": url.Values(c.Query).Get("stream"), "encoding": "base64",
			"content": base64.StdEncoding.EncodeToString([]byte(kept[offset:end])),
			"offset":  offset, "size": len(kept), "ended": ended, "truncated": false, "limit": 64 << 20,
		}
	}
}

func TestAttachReadsOutputPastOneMiB(t *testing.T) {
	mib := strings.Repeat("a", 1<<20)
	whole := mib + strings.Repeat("b", 1<<20) + "end\n"
	r := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne: views(
			running(map[string]any{"stdout": mib[:100]}),
			running(map[string]any{"stdout": mib, "truncated": true}),
			command(map[string]any{"stdout": mib, "stderr": "warn\n", "truncated": true}),
		),
		commandOutput: keptOutput(whole, "warn\n", true),
	}})
	eq(t, "exit", r.Code, 0)
	if r.Stdout != whole {
		t.Fatalf("stdout: %d bytes, want all %d", len(r.Stdout), len(whole))
	}
	eq(t, "stderr", r.Stderr, "warn\n")
	// Read on from what its record showed, in base64.
	var offsets []string
	for _, c := range r.Calls {
		if c.Method+" "+c.Path == commandOutput && url.Values(c.Query).Get("stream") == "stdout" {
			offsets = append(offsets, url.Values(c.Query).Get("offset"))
			eq(t, "encoding", url.Values(c.Query).Get("encoding"), "base64")
		}
	}
	// From its start, a MiB at a time, never from its record.
	if strings.Join(offsets, " ") != "0 1048576 2097152" {
		t.Fatalf("stdout read from %v", offsets)
	}
}

func TestAttachSaysWhereTheRestOfItsOutputIs(t *testing.T) {
	mib := strings.Repeat("a", 1<<20)
	ended := command(map[string]any{"stdout": mib, "truncated": true})
	// Its sandbox stopped: resume it to read on.
	stopped := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne:    func(call) any { return ended },
		commandOutput: func(call) any { return kantelError(409, "conflict", "The sandbox is stopped; resume it first") },
	}})
	eq(t, "exit", stopped.Code, 0)
	eq(t, "stdout", len(stopped.Stdout), 1<<20)
	contains(t, "stderr", stopped.Stderr, "the rest of its output is kept in the sandbox, which isn't running: resume it, then kantel attach sbx_test1 cmd_1")
	if strings.Count(stopped.Stderr, "kept in the sandbox") != 1 {
		t.Errorf("said more than once: %q", stopped.Stderr)
	}
	// Or nothing resumes it, by the step its refusal names.
	for step, want := range map[string]string{
		"resume":  "which isn't running: resume it, then kantel attach sbx_test1 cmd_1\n",
		"recover": "which doesn't answer: kantel recover sbx_test1, then kantel attach sbx_test1 cmd_1\n",
		"wait":    "which can't start until its host has it again\n",
		"delete":  "which can't be started again\n",
		"later":   "which isn't running\n",
	} {
		r := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
			commandOne: func(call) any { return ended },
			commandOutput: func(call) any {
				return reply{Status: 409, Body: map[string]any{"error": map[string]any{"code": "conflict", "message": "It is in error",
					"details": map[string]any{"code": "sandbox_error", "sandboxId": "sbx_test1", "state": "error", "nextStep": step}}}}
			},
		}})
		contains(t, step, r.Stderr, want)
	}
	// A gateway from before readCommandOutput: its record is all there is.
	old := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{commandOne: func(call) any { return ended }}})
	eq(t, "exit", old.Code, 0)
	eq(t, "stdout", len(old.Stdout), 1<<20)
	eq(t, "stderr", old.Stderr, "kantel: the output was cut at 1 MiB\n")
	// Cut where Kantel keeps it.
	cut := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne: func(call) any { return ended },
		commandOutput: func(c call) any {
			answer := keptOutput(mib+"more", "", true)(c).(map[string]any)
			answer["truncated"] = url.Values(c.Query).Get("stream") == "stdout"
			return answer
		},
	}})
	eq(t, "stdout", cut.Stdout, mib+"more")
	// Short of its limit: it may be missing its end (it ended with its machine).
	contains(t, "stderr", cut.Stderr, "kantel: the end of its stdout may be missing")
}

func TestAttachDrainsOutputPastItsRecordsEnd(t *testing.T) {
	ended := command(map[string]any{"state": "killed", "exitCode": 137})
	// Killed in its record, its sandbox's output ends a look later, with more.
	looks := 0
	r := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne: func(call) any { return ended },
		commandOutput: func(c call) any {
			if url.Values(c.Query).Get("stream") == "stderr" {
				return keptOutput("", "", true)(c)
			}
			looks++
			if looks < 3 {
				return keptOutput("first\n", "", false)(c)
			}
			return keptOutput("first\nlast\n", "", true)(c)
		},
	}})
	eq(t, "exit", r.Code, 137)
	eq(t, "stdout", r.Stdout, "first\nlast\n")
	// One that never ends is given up on, saying so.
	never := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne: func(call) any { return ended },
		commandOutput: func(c call) any {
			return keptOutput("first\n", "", url.Values(c.Query).Get("stream") == "stderr")(c)
		},
	}})
	eq(t, "stdout", never.Stdout, "first\n")
	contains(t, "stderr", never.Stderr, "kantel: more of its stdout may still come: kantel attach sbx_test1 cmd_1")
}

const commandFollow = "GET /v1/sandboxes/sbx_test1/commands/cmd_1/follow"

// step is one of a command's answers to followCommand: its streams so far, and how it ended, if it has.
type step struct {
	stdout, stderr string
	end            map[string]any
}

// followed answers followCommand a step a call, the last again and again, noting what each asked.
func followed(asked *[]string, steps ...step) func(call) any {
	n := 0
	return func(c call) any {
		q := url.Values(c.Query)
		*asked = append(*asked, q.Get("stdoutOffset")+" "+q.Get("stderrOffset")+" "+q.Get("waitMs"))
		s := steps[min(n, len(steps)-1)]
		n++
		status := running(nil)
		if s.end != nil {
			status = command(s.end)
		}
		answer := map[string]any{"command": status}
		for stream, kept := range map[string]string{"stdout": s.stdout, "stderr": s.stderr} {
			offset, err := strconv.Atoi(q.Get(stream + "Offset"))
			if err != nil || (s.end == nil && offset >= len(kept)) {
				continue
			}
			end := min(offset+1<<20, len(kept))
			answer[stream] = map[string]any{
				"commandId": "cmd_1", "stream": stream, "encoding": "base64",
				"content": base64.StdEncoding.EncodeToString([]byte(kept[offset:end])),
				"offset":  offset, "size": len(kept), "ended": s.end != nil, "truncated": false, "limit": 64 << 20,
			}
		}
		return answer
	}
}

func TestFollowsWithLooksKantelHolds(t *testing.T) {
	var asked []string
	r := run(t, []string{"exec", "sbx_test1", "--", "./build"}, opts{routes: routes{
		commands: func(call) any { return running(nil) },
		commandFollow: followed(&asked, step{stdout: "one\n"}, step{stdout: "one\n"}, step{stdout: "one\ntwo\n", stderr: "warn\n"},
			step{stdout: "one\ntwo\nthree\n", stderr: "warn\n", end: map[string]any{"exitCode": 4}}),
	}})
	eq(t, "exit", r.Code, 4)
	eq(t, "stdout", r.Stdout, "one\ntwo\nthree\n")
	eq(t, "stderr", r.Stderr, "warn\n")
	// Asked for from where each stream was, and for nothing else.
	eq(t, "asked", strings.Join(asked, ", "), "0 0 20000, 4 0 20000, 4 0 20000, 8 5 20000")
	eq(t, "calls", len(r.Calls), 5)
	// One answered at once with nothing new (a gateway closing) isn't asked again at once.
	eq(t, "slept", sum(r.Slept), followPoll)
}

func TestSaysHowToEndACommandItFollowedToAKillThatFailed(t *testing.T) {
	note := "Kantel marked this command killed but couldn't stop it, so it may still be running: upgrade its kantel-host\n"
	end := map[string]any{"state": "killed", "exitCode": 137, "mayBeRunning": true}
	record := map[string]any{"state": "killed", "exitCode": 137, "mayBeRunning": true, "stdout": "one\n", "stderr": note}
	var asked []string
	r := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne:    views(running(nil), command(record)),
		commandFollow: followed(&asked, step{stdout: "one\n"}, step{stdout: "one\n", stderr: note, end: end}),
	}})
	eq(t, "stdout", r.Stdout, "one\n")
	eq(t, "stderr", r.Stderr, note+"kantel: the command is marked killed, but its host couldn't stop it, so it may still be running. "+
		"End it with kantel exec sbx_test1 -- pkill -f <its name>\n")
}

const commandList = "GET /v1/sandboxes/sbx_test1/commands"

// logs is attach for whoever has no command's ID: the newest one's output, followed while it runs.
func TestLogsFollowsTheNewestCommand(t *testing.T) {
	var asked []string
	newest := func(call) any {
		return map[string]any{"items": []any{running(map[string]any{"command": "npm run dev"})}, "nextCursor": "older"}
	}
	following := routes{
		commandList:   newest,
		commandFollow: followed(&asked, step{stdout: "one\n"}, step{stdout: "one\ntwo\n", stderr: "warn\n", end: map[string]any{"exitCode": 4}}),
	}
	r := run(t, []string{"logs", "sbx_test1"}, opts{routes: following})
	eq(t, "exit", r.Code, 4)
	eq(t, "stdout", r.Stdout, "one\ntwo\n")
	eq(t, "stderr", r.Stderr, "kantel: cmd_1: npm run dev\nwarn\n")
	eq(t, "asked for one", url.Values(r.Calls[0].Query).Encode(), "limit=1&outputBytes=0")

	// One that is named, which has ended: its output, with no list.
	asked = nil
	r = run(t, []string{"logs", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandFollow: followed(&asked, step{stdout: "done\n", end: map[string]any{"exitCode": 0}}),
	}})
	eq(t, "named exit", r.Code, 0)
	eq(t, "named stdout", r.Stdout, "done\n")
	eq(t, "named stderr", r.Stderr, "")
	eq(t, "named calls", len(r.Calls), 1)

	asked = nil
	following[commandFollow] = followed(&asked, step{end: map[string]any{"exitCode": 0}})
	following[commandOne] = func(call) any { return command(map[string]any{"stdout": "x"}) }
	r = run(t, []string{"logs", "sbx_test1", "--json"}, opts{routes: following})
	contains(t, "json", r.Stdout, `"stdout": "x"`)
	eq(t, "json stderr", r.Stderr, "")

	none := run(t, []string{"logs", "sbx_test1"}, opts{routes: routes{commandList: func(call) any { return map[string]any{"items": []any{}} }}})
	eq(t, "none exit", none.Code, 125)
	contains(t, "none", none.Stderr, "sbx_test1 has run no commands yet\nRun one with: kantel exec sbx_test1 -- <command>")
}

func TestFollowsPastOneAnswerAndInJSONToTheEndAlone(t *testing.T) {
	var asked []string
	large := strings.Repeat("a", 1<<20) + strings.Repeat("b", 1<<20) + "end\n"
	big := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandFollow: followed(&asked, step{stdout: large, end: map[string]any{}}),
	}})
	eq(t, "exit", big.Code, 0)
	if big.Stdout != large {
		t.Fatalf("stdout: %d bytes, want all %d", len(big.Stdout), len(large))
	}
	asked = nil
	record := command(map[string]any{"exitCode": 2, "stdout": "x"})
	j := run(t, []string{"attach", "sbx_test1", "cmd_1", "--json"}, opts{routes: routes{
		commandFollow: followed(&asked, step{stdout: "x"}, step{stdout: "x", end: map[string]any{"exitCode": 2}}),
		commandOne:    func(call) any { return record },
	}})
	eq(t, "json exit", j.Code, 2)
	contains(t, "json", j.Stdout, `"stdout": "x"`)
	eq(t, "json asked", asked[0], "  20000")
}

func TestFollowsOnWhereAGatewayStopsHolding(t *testing.T) {
	var asked []string
	hold := followed(&asked, step{stdout: "one\n"})
	r := run(t, []string{"exec", "sbx_test1", "--", "./build"}, opts{routes: routes{
		commands: func(call) any { return running(nil) },
		commandFollow: func(c call) any {
			if len(asked) > 0 {
				return kantelError(404, "not_found", "No such route")
			}
			return hold(c)
		},
		commandOne:    func(call) any { return command(map[string]any{"stdout": "one\ntwo\n"}) },
		commandOutput: keptOutput("one\ntwo\n", "", true),
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stdout", r.Stdout, "one\ntwo\n")
}

func TestSlowsItsLooksAtAQuietCommandKantelCantHold(t *testing.T) {
	var views []any
	for range 12 {
		views = append(views, running(nil))
	}
	for _, out := range []string{"a", "ab", "abc"} {
		views = append(views, running(map[string]any{"stdout": out}))
	}
	n := 0
	r := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{commandOne: func(call) any {
		n++
		if n > len(views) {
			return command(map[string]any{"stdout": "abc"})
		}
		return views[n-1]
	}}})
	eq(t, "stdout", r.Stdout, "abc")
	for _, d := range r.Slept {
		if d > followQuietPoll {
			t.Errorf("slept %v", d)
		}
	}
	eq(t, "slowed to", r.Slept[len(r.Slept)-5], followQuietPoll)
	eq(t, "while output comes", r.Slept[len(r.Slept)-1], followPoll)
}

func TestExecSaysWhyAnIsolateStoppedACommand(t *testing.T) {
	for why, want := range map[string]string{
		"memory": "kantel: the isolate stopped it: too much memory",
		"cpu":    "kantel: the isolate stopped it: too much CPU time",
		"wall":   "kantel: the isolate stopped it: too much time",
	} {
		t.Run(why, func(t *testing.T) {
			r := run(t, []string{"exec", "sbx_test1", "--", "node", "run.js"}, opts{routes: routes{
				commands: func(call) any {
					return command(map[string]any{"state": "killed", "exitCode": 137, "terminated": why})
				},
			}})
			eq(t, "exit", r.Code, 137)
			contains(t, "stderr", r.Stderr, want)
			notContains(t, "stderr", r.Stderr, "memory time")
		})
	}
}
