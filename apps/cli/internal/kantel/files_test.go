package kantel

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// command is a command as Kantel answers it, with fields changed; a nil value leaves the field out.
func command(fields map[string]any) map[string]any {
	c := map[string]any{
		"id": "cmd_1", "sandboxId": "sbx_test1", "command": "true", "state": "exited", "exitCode": 0,
		"stdout": "", "stderr": "", "truncated": false, "startedAt": time.Now().UnixMilli(),
	}
	for k, v := range fields {
		if v == nil {
			delete(c, k)
		} else {
			c[k] = v
		}
	}
	return c
}

func running(fields map[string]any) map[string]any {
	f := map[string]any{"state": "running", "exitCode": nil}
	for k, v := range fields {
		f[k] = v
	}
	return command(f)
}

// drop ends the connection without an answer, as a reset would.
func drop() any { panic(http.ErrAbortHandler) }

// views answers each in turn, then the last again; a func is called (drop, say).
func views(answers ...any) func(call) any {
	var mu sync.Mutex
	return func(call) any {
		mu.Lock()
		next := answers[0]
		if len(answers) > 1 {
			answers = answers[1:]
		}
		mu.Unlock()
		if f, ok := next.(func() any); ok {
			return f()
		}
		return next
	}
}

func jsonOf(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func methods(calls []call) string {
	var out []string
	for _, c := range calls {
		out = append(out, c.Method)
	}
	return strings.Join(out, " ")
}

func sum(ds []time.Duration) time.Duration {
	var total time.Duration
	for _, d := range ds {
		total += d
	}
	return total
}

const commands = "POST /v1/sandboxes/sbx_test1/commands"
const commandOne = "GET /v1/sandboxes/sbx_test1/commands/cmd_1"

func TestExecRoutesOutputAndExitsWithItsCode(t *testing.T) {
	r := run(t, []string{"exec", "sbx_test1", "--cwd", "/app", "--env", "A=1", "--timeout", "5", "--", "sh", "-c", "echo hi; exit 3"},
		opts{routes: routes{commands: func(call) any { return command(map[string]any{"exitCode": 3, "stdout": "out\n", "stderr": "err\n"}) }}})
	eq(t, "exit", r.Code, 3)
	eq(t, "stdout", r.Stdout, "out\n")
	eq(t, "stderr", r.Stderr, "err\n")
	// Started with its limit and followed by its ID (here it had ended by its start's answer).
	eq(t, "body", string(r.Calls[0].Raw), `{"command":"sh -c 'echo hi; exit 3'","cwd":"/app","detached":true,"env":{"A":"1"},"timeoutMs":5000,"waitMs":500}`)
	// Its start said all there is: nothing more is asked.
	eq(t, "calls", len(r.Calls), 1)
	eq(t, "auth", r.Calls[0].Auth, "Bearer ksk_test")
}

func TestExecExitsZeroOr124(t *testing.T) {
	ok := run(t, []string{"exec", "sbx_test1", "--", "true"}, opts{routes: routes{commands: func(call) any {
		return command(map[string]any{"stdout": "fine\n"})
	}}})
	eq(t, "ok exit", ok.Code, 0)
	eq(t, "ok stdout", ok.Stdout, "fine\n")
	slow := run(t, []string{"exec", "sbx_test1", "--timeout", "10", "--", "sleep 5"}, opts{routes: routes{commands: func(call) any {
		return command(map[string]any{"state": "timed_out", "exitCode": nil})
	}}})
	eq(t, "slow exit", slow.Code, 124)
	contains(t, "slow stderr", slow.Stderr, "timed out after 10s")
	notContains(t, "a limit they gave", slow.Stderr, "--timeout")
	eq(t, "slow body", string(slow.Calls[0].Raw), `{"command":"sleep 5","detached":true,"timeoutMs":10000,"waitMs":500}`)
	// Given none, it met its sandbox's own, which they may not know of: it says how to give it longer.
	plain := run(t, []string{"exec", "sbx_test1", "--", "sleep 50"}, opts{routes: routes{commands: func(call) any {
		return command(map[string]any{"state": "timed_out", "exitCode": nil})
	}}})
	eq(t, "plain exit", plain.Code, 124)
	contains(t, "plain stderr", plain.Stderr, "timed out and was killed: an isolate, or a host with an old kantel-host, has a limit of its own. kantel exec --timeout <time> allows it longer, up to 10m")
}

func TestExecTakesItsTimeoutInAnyUnit(t *testing.T) {
	for given, want := range map[string]any{"300": 300000.0, "90s": 90000.0, "5m": 300000.0, "10m": 600000.0, "0": nil, "0m": nil} {
		r := run(t, []string{"exec", "sbx_test1", "--timeout", given, "--", "true"}, opts{routes: routes{commands: func(call) any { return command(nil) }}})
		eq(t, given+" exit", r.Code, 0)
		eq(t, given, r.Calls[0].Body["timeoutMs"], want)
	}
	r := run(t, []string{"exec", "sbx_test1", "--timeout", "soon", "--", "true"}, opts{})
	eq(t, "refused", r.Code, 125)
	contains(t, "why", r.Stderr, `--timeout must be a time, in seconds, or as 90s or 5m, not "soon"`)
	eq(t, "calls", len(r.Calls), 0)
}

func TestExecJSONKeepsItsExitCode(t *testing.T) {
	answer := command(map[string]any{"exitCode": 2, "stdout": "x"})
	r := run(t, []string{"exec", "sbx_test1", "--json", "--", "false"}, opts{routes: routes{commands: func(call) any { return answer }}})
	eq(t, "exit", r.Code, 2)
	var got map[string]any
	if err := json.Unmarshal([]byte(r.Stdout), &got); err != nil {
		t.Fatal(err)
	}
	eq(t, "json", jsonOf(t, got), jsonOf(t, answer))
	eq(t, "calls", len(r.Calls), 1)
}

func TestReadsOnFromAStartWhoseRecordIsntAllOfIt(t *testing.T) {
	// Bytes that aren't UTF-8, which its record can't hold, and a kill, whose output may still come.
	for _, record := range []map[string]any{{"stdout": "\uFFFD"}, {"state": "killed", "exitCode": 137, "stdout": "a"}} {
		r := run(t, []string{"exec", "sbx_test1", "--", "./tool"}, opts{routes: routes{
			commands:      func(call) any { return command(record) },
			commandOutput: func(c call) any { return keptOutput("\xff\xfe", "", true)(c) },
		}})
		eq(t, "stdout", r.Stdout, "\xff\xfe")
	}
}

func TestExecNeedsACommandWhichMayComeWithoutDashes(t *testing.T) {
	none := run(t, []string{"exec", "sbx_test1"}, opts{})
	eq(t, "exit", none.Code, 125)
	contains(t, "stderr", none.Stderr, "give the command")
	eq(t, "calls", len(none.Calls), 0)
	r := run(t, []string{"exec", "sbx_test1", "make && make test"}, opts{routes: routes{commands: func(call) any { return command(nil) }}})
	eq(t, "exit", r.Code, 0)
	// With no limit.
	eq(t, "body", string(r.Calls[0].Raw), `{"command":"make \u0026\u0026 make test","detached":true,"waitMs":500}`)
}

func TestExecDetachesAndAttachFollows(t *testing.T) {
	start := routes{commands: func(call) any { return running(nil) }}
	started := run(t, []string{"exec", "sbx_test1", "-d", "--", "npm", "run", "dev"}, opts{routes: start})
	eq(t, "exit", started.Code, 0)
	eq(t, "stdout", started.Stdout, "cmd_1\n")
	contains(t, "stderr", started.Stderr, "kantel attach sbx_test1 cmd_1")
	eq(t, "body", string(started.Calls[0].Raw), `{"command":"npm run dev","detached":true}`)

	// --timeout still limits a detached one.
	limited := run(t, []string{"exec", "sbx_test1", "-d", "--timeout", "5", "--", "sleep", "60"}, opts{routes: start})
	eq(t, "limited body", string(limited.Calls[0].Raw), `{"command":"sleep 60","detached":true,"timeoutMs":5000}`)

	attached := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{commandOne: views(
		running(map[string]any{"stdout": "one\n"}),
		running(map[string]any{"stdout": "one\ntwo\n", "stderr": "warn\n"}),
		command(map[string]any{"exitCode": 4, "stdout": "one\ntwo\nthree\n", "stderr": "warn\n"}),
	)}})
	eq(t, "attach exit", attached.Code, 4)
	eq(t, "attach stdout", attached.Stdout, "one\ntwo\nthree\n")
	eq(t, "attach stderr", attached.Stderr, "warn\n")
}

func TestExecTimeoutZeroIsNoLimitAsWithout(t *testing.T) {
	r := run(t, []string{"exec", "sbx_test1", "--timeout", "0", "--", "make"}, opts{routes: routes{
		commands:   func(call) any { return running(nil) },
		commandOne: func(call) any { return command(map[string]any{"stdout": "built\n"}) },
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stdout", r.Stdout, "built\n")
	eq(t, "body", string(r.Calls[0].Raw), `{"command":"make","detached":true,"waitMs":500}`)
}

const killOne = "DELETE /v1/sandboxes/sbx_test1/commands/cmd_1"

// brokenPipe is an output whose reader has gone.
type brokenPipe struct{}

func (brokenPipe) Write([]byte) (int, error) { return 0, syscall.EPIPE }

func TestExecEndsItsCommandWhenKantelIsEnded(t *testing.T) {
	if signal.Ignored(os.Interrupt) {
		t.Skip("run in the background by a shell, which has it ignore Ctrl+C")
	}
	kill := func(s syscall.Signal) { _ = syscall.Kill(os.Getpid(), s) }
	for name, tc := range map[string]struct {
		// starting and following happen as the command starts, and once it is followed.
		starting, following func()
		stdout, stderr      io.Writer
		kill                any
		exit                int
		says                string
	}{
		"Ctrl+C":                   {following: func() { kill(syscall.SIGINT) }, exit: 130, says: "Press Ctrl+C again to leave it running"},
		"Ctrl+C before its ID":     {starting: func() { kill(syscall.SIGINT); time.Sleep(100 * time.Millisecond) }, exit: 130},
		"a termination signal":     {following: func() { kill(syscall.SIGTERM) }, exit: 143},
		"its terminal closed":      {following: func() { kill(syscall.SIGHUP) }, exit: 129},
		"its stdout's reader gone": {stdout: brokenPipe{}, exit: 141},
		"its stderr's reader gone": {stderr: brokenPipe{}, exit: 141},
		"a kill refused": {following: func() { kill(syscall.SIGINT) }, kill: kantelError(403, "forbidden", "No"), exit: 130,
			says: "couldn't end the command (forbidden: No): kantel kill sbx_test1 cmd_1 tries again"},
		"a kill its host didn't take": {following: func() { kill(syscall.SIGINT) },
			kill: command(map[string]any{"state": "killed", "mayBeRunning": true}), exit: 130,
			says: "its sandbox hasn't been told yet, so it may still be running. Kill it again with kantel kill sbx_test1 cmd_1"},
		"a kill an older gateway's host didn't take": {following: func() { kill(syscall.SIGINT) },
			kill: command(map[string]any{"state": "killed", "stderr": killNote}), exit: 130,
			says: "unless a later kill has, it may still be running"},
	} {
		t.Run(name, func(t *testing.T) {
			killed := make(chan struct{})
			var once sync.Once
			r := run(t, []string{"exec", "sbx_test1", "--", "make"}, opts{stdout: tc.stdout, stderr: tc.stderr, routes: routes{
				commands: func(call) any {
					if tc.starting != nil {
						tc.starting()
					}
					return running(nil)
				},
				commandFollow: func(call) any {
					if tc.following != nil {
						once.Do(tc.following)
					}
					select {
					case <-killed:
					case <-time.After(50 * time.Millisecond):
					}
					wrote := func(stream string) any {
						return map[string]any{"commandId": "cmd_1", "stream": stream, "content": base64.StdEncoding.EncodeToString([]byte("a")),
							"encoding": "base64", "offset": 0, "size": 1, "limit": maxFile}
					}
					return map[string]any{"command": running(nil), "stdout": wrote("stdout"), "stderr": wrote("stderr")}
				},
				killOne: func(call) any {
					close(killed)
					if tc.kill != nil {
						return tc.kill
					}
					return command(map[string]any{"state": "killed", "exitCode": 137})
				},
			}})
			eq(t, "exit", r.Code, tc.exit)
			contains(t, "stderr", r.Stderr, tc.says)
			select {
			case <-killed:
			default:
				t.Error("its command was left running")
			}
		})
	}
}

func TestFollowsOnWhileKantelIsOutOfReach(t *testing.T) {
	r := run(t, []string{"exec", "sbx_test1", "--timeout", "0", "--", "apt-get install -y gcc"}, opts{routes: routes{
		commands: func(call) any { return running(nil) },
		commandOne: views(
			running(map[string]any{"stdout": "Reading package lists...\n"}),
			drop,
			kantelError(503, "unavailable", "The gateway is restarting"),
			kantelError(502, "bad_gateway", "Bad gateway"),
			running(map[string]any{"stdout": "Reading package lists...\nSetting up gcc\n"}),
			command(map[string]any{"stdout": "Reading package lists...\nSetting up gcc\nDone\n"}),
		),
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stdout", r.Stdout, "Reading package lists...\nSetting up gcc\nDone\n")
	// The dropped connection was read again at once (the client's retry); Kantel's own 503 is follow's to wait out.
	if strings.Contains(r.Stderr, "couldn't reach") {
		t.Errorf("the client's retry was follow's: %q", r.Stderr)
	}
	contains(t, "stderr", r.Stderr, "kantel: Kantel can't answer for now (The gateway is restarting); trying again")
}

func TestFollowsOnWhenABusyKantelSays(t *testing.T) {
	busy := func(retryAfter string) reply {
		answer := kantelError(503, "unavailable", "Kantel is restarting or busy")
		answer.RetryAfter = retryAfter
		return answer
	}
	// Waited out between two looks, so the second has all of its time.
	r := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne: views(busy("20"), command(map[string]any{"stdout": "Done\n"})),
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stdout", r.Stdout, "Done\n")
	contains(t, "stderr", r.Stderr, "kantel: Kantel can't answer for now (Kantel is restarting or busy); trying again")
	if len(r.Slept) != 1 || r.Slept[0] < 20*time.Second || r.Slept[0] > 30*time.Second {
		t.Errorf("waited %v", r.Slept)
	}
	// One that asks for longer than follow goes on isn't asked sooner.
	long := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne: func(call) any { return busy("3600") },
	}})
	eq(t, "exit", long.Code, 125)
	eq(t, "waits", len(long.Slept), 0)
	contains(t, "stderr", long.Stderr, "cmd_1 may still be running: kantel attach sbx_test1 cmd_1")
}

func TestGivesUpFollowingAfterTwoMinutes(t *testing.T) {
	r := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne: func(call) any { return kantelError(503, "unavailable", "The gateway is down") },
	}})
	eq(t, "exit", r.Code, 125)
	contains(t, "stderr", r.Stderr, "Kantel can't answer for now (The gateway is down); cmd_1 may still be running: kantel attach sbx_test1 cmd_1")
	// Asked again for two minutes of waits, then no more: the last wait is cut to what is left.
	eq(t, "waited", sum(r.Slept), 120*time.Second)
	if len(r.Calls) >= 30 {
		t.Errorf("%d calls", len(r.Calls))
	}
}

func TestFollowsAPlainExecByItsID(t *testing.T) {
	r := run(t, []string{"exec", "sbx_test1", "--", "apt-get install -y gcc"}, opts{routes: routes{
		commands: func(call) any { return running(nil) },
		commandOne: views(
			running(map[string]any{"stdout": "Reading package lists...\n"}),
			running(map[string]any{"stdout": "Reading package lists...\nSetting up gcc\n"}),
			command(map[string]any{"exitCode": 3, "stdout": "Reading package lists...\nSetting up gcc\n", "stderr": "E: broken\n"}),
		),
	}})
	eq(t, "exit", r.Code, 3)
	eq(t, "stdout", r.Stdout, "Reading package lists...\nSetting up gcc\n")
	// Nothing of kantel's own on a plain exec's stderr: only the command's.
	eq(t, "stderr", r.Stderr, "E: broken\n")
	// A gateway with no followCommand (this fake's 404) is asked once, and one with no readCommandOutput once a stream,
	// then its record is shown.
	eq(t, "calls", methods(r.Calls), "POST GET GET GET GET GET GET")
	// Looked at soon after its start, so a short command's end comes quickly.
	if r.Slept[0] > 100*time.Millisecond {
		t.Errorf("first wait %v", r.Slept[0])
	}
}

func TestGivesAPlainExecsIDWhenItsConnectionResets(t *testing.T) {
	r := run(t, []string{"exec", "sbx_test1", "--timeout", "600", "--", "pnpm install"}, opts{routes: routes{
		commands:   func(call) any { return running(nil) },
		commandOne: views(running(map[string]any{"stdout": "Progress: 10%\n"}), drop),
	}})
	eq(t, "exit", r.Code, 125)
	eq(t, "stdout", r.Stdout, "Progress: 10%\n")
	contains(t, "stderr", r.Stderr, "; trying again")
	contains(t, "stderr", r.Stderr, "cmd_1 may still be running: kantel attach sbx_test1 cmd_1")
	// In JSON too: the ID on stderr, and not a success.
	j := run(t, []string{"exec", "sbx_test1", "--json", "--", "pnpm install"}, opts{routes: routes{
		commands:   func(call) any { return running(nil) },
		commandOne: func(call) any { return drop() },
	}})
	eq(t, "json exit", j.Code, 125)
	contains(t, "json stderr", j.Stderr, "cmd_1 may still be running: kantel attach sbx_test1 cmd_1")
}

func TestSaysHowToFindACommandWhoseStartWentUnanswered(t *testing.T) {
	r := run(t, []string{"exec", "sbx_test1", "--", "pnpm install"}, opts{routes: routes{commands: func(call) any { return drop() }}})
	eq(t, "exit", r.Code, 125)
	// Sent five times under one key (Go's transport may send a keyed request once more on a reused connection),
	// then given up on.
	if len(r.Calls) < 5 {
		t.Errorf("%d calls", len(r.Calls))
	}
	for _, c := range r.Calls {
		eq(t, "one key", c.Key, r.Calls[0].Key)
	}
	contains(t, "stderr", r.Stderr, "couldn't reach Kantel")
	contains(t, "stderr", r.Stderr, "it may have started: kantel ps sbx_test1 lists it")
}

func TestLeavesAPlainExecsLimitToKantel(t *testing.T) {
	looks := 0
	killed := false
	r := run(t, []string{"exec", "sbx_test1", "--timeout", "10", "--", "sleep 9999"}, opts{routes: routes{
		commands: func(call) any { return running(nil) },
		commandOne: func(call) any {
			looks++
			if looks < 120 {
				return running(map[string]any{"stdout": "a"})
			}
			return command(map[string]any{"state": "timed_out", "exitCode": nil, "stdout": "ab"})
		},
		"DELETE /v1/sandboxes/sbx_test1/commands/cmd_1": func(call) any {
			killed = true
			return command(map[string]any{"state": "killed", "exitCode": 137})
		},
	}})
	if sum(r.Slept) <= 100*time.Second {
		t.Errorf("waited %v", sum(r.Slept))
	}
	eq(t, "killed", killed, false)
	eq(t, "exit", r.Code, 124)
	eq(t, "stdout", r.Stdout, "ab")
	contains(t, "stderr", r.Stderr, "timed out after 10s")
}

func TestAnswersAPlainExecAsJSONOnceItHasEnded(t *testing.T) {
	j := run(t, []string{"exec", "sbx_test1", "--json", "--", "false"}, opts{routes: routes{
		commands:   func(call) any { return running(nil) },
		commandOne: func(call) any { return command(map[string]any{"exitCode": 2, "stdout": "x"}) },
	}})
	eq(t, "exit", j.Code, 2)
	var got map[string]any
	if err := json.Unmarshal([]byte(j.Stdout), &got); err != nil {
		t.Fatal(err)
	}
	eq(t, "id", got["id"], any("cmd_1"))
	eq(t, "state", got["state"], any("exited"))
	eq(t, "stdout", got["stdout"], any("x"))
	eq(t, "stderr", j.Stderr, "")
	// A detached start is a success.
	started := run(t, []string{"exec", "sbx_test1", "--json", "-d", "--", "./serve"}, opts{routes: routes{commands: func(call) any { return running(nil) }}})
	eq(t, "detached exit", started.Code, 0)
}

func TestFollowsOnAfterADroppedConnection(t *testing.T) {
	r := run(t, []string{"attach", "sbx_test1", "cmd_1"}, opts{routes: routes{
		commandOne: views(drop, command(map[string]any{"stdout": "Done\n"})),
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stdout", r.Stdout, "Done\n")
}

func TestDoesntAskAgainAfterAnAnswerThatWontChange(t *testing.T) {
	r := run(t, []string{"attach", "sbx_test1", "cmd_9"}, opts{routes: routes{
		"GET /v1/sandboxes/sbx_test1/commands/cmd_9": func(call) any { return kantelError(404, "not_found", "No such command") },
	}})
	eq(t, "exit", r.Code, 125)
	// Followed, which an older gateway answers the same way, then asked for by itself, which says it is unknown.
	eq(t, "calls", len(r.Calls), 2)
	contains(t, "stderr", r.Stderr, "No such command")
}

func TestSaysWhenAListHasOnlyTheEndOfTheOutput(t *testing.T) {
	list := func(extra map[string]any) routes {
		return routes{"GET /v1/sandboxes/sbx_test1/commands": func(call) any { return map[string]any{"items": []any{command(extra)}} }}
	}
	// The table shows none of it, so asks for none.
	table := run(t, []string{"ps", "sbx_test1"}, opts{routes: list(nil)})
	eq(t, "table query", url.Values(table.Calls[0].Query).Encode(), "outputBytes=0")
	eq(t, "table note", table.Stderr, "")
	cut := run(t, []string{"ps", "sbx_test1", "--json"}, opts{routes: list(map[string]any{"stdout": "the end", "outputCut": true})})
	contains(t, "stdout", cut.Stdout, `"stdout": "the end"`)
	contains(t, "stderr", cut.Stderr, "kantel attach sbx_test1 <command> prints them whole")
	// All of it there, as from a gateway that never cuts it.
	whole := run(t, []string{"ps", "sbx_test1", "--json"}, opts{routes: list(map[string]any{"stdout": "all"})})
	eq(t, "whole note", whole.Stderr, "")
}

func TestListsCommandsAndKillsOne(t *testing.T) {
	rs := routes{
		"GET /v1/sandboxes/sbx_test1/commands": func(call) any {
			return map[string]any{"items": []any{command(map[string]any{"command": "npm run dev"})}}
		},
		"DELETE /v1/sandboxes/sbx_test1/commands/cmd_1": func(call) any { return command(map[string]any{"state": "killed", "exitCode": nil}) },
	}
	listed := run(t, []string{"ps", "sbx_test1"}, opts{routes: rs})
	if !regexp.MustCompile(`cmd_1\s+exited 0`).MatchString(listed.Stdout) {
		t.Errorf("ps: %q", listed.Stdout)
	}
	contains(t, "ps", listed.Stdout, "npm run dev")
	k := run(t, []string{"kill", "sbx_test1", "cmd_1"}, opts{routes: rs})
	eq(t, "kill exit", k.Code, 0)
	eq(t, "kill", k.Stdout, "cmd_1 killed\n")
	eq(t, "kill stderr", k.Stderr, "")
	// exec --status and --kill.
	status := run(t, []string{"exec", "sbx_test1", "--status", "cmd_1"}, opts{routes: routes{commandOne: func(call) any {
		return running(map[string]any{"command": "npm run dev", "stdout": "ready\n"})
	}}})
	eq(t, "status exit", status.Code, 0)
	eq(t, "status stdout", status.Stdout, "ready\n")
	eq(t, "status stderr", status.Stderr, "kantel: cmd_1 running: npm run dev\n")
	k = run(t, []string{"exec", "sbx_test1", "--kill", "cmd_1"}, opts{routes: rs})
	eq(t, "exec --kill", k.Stdout, "cmd_1 killed\n")
}

// killNote is what Kantel leaves in a command's stderr when its host was out of reach of a kill.
const killNote = "Kantel marked this command killed but couldn't stop it, so it may still be running: the host disconnected; kill it again to retry\n"

func TestSaysWhenAKilledCommandMayStillRun(t *testing.T) {
	killed := func(fields map[string]any) map[string]any {
		fields["state"], fields["exitCode"] = "killed", 137
		return command(fields)
	}
	may := killed(map[string]any{"mayBeRunning": true})
	rs := routes{
		"GET /v1/sandboxes/sbx_test1/commands": func(call) any {
			return map[string]any{"items": []any{may, killed(map[string]any{"id": "cmd_2"})}}
		},
		killOne:       func(call) any { return may },
		commandOne:    func(call) any { return may },
		commandFollow: func(call) any { return map[string]any{"command": may} },
	}
	listed := run(t, []string{"ps", "sbx_test1"}, opts{routes: rs}).Stdout
	if !regexp.MustCompile(`cmd_1\s+killed 137 \(may still be running\)`).MatchString(listed) || strings.Count(listed, "may still") != 1 {
		t.Errorf("ps: %q", listed)
	}
	for _, args := range [][]string{{"kill", "sbx_test1", "cmd_1"}, {"exec", "sbx_test1", "--kill", "cmd_1"},
		{"exec", "sbx_test1", "--status", "cmd_1"}, {"attach", "sbx_test1", "cmd_1"}} {
		contains(t, strings.Join(args, " "), run(t, args, opts{routes: rs}).Stderr, "marked killed, but its sandbox hasn't been told yet, "+
			"so it may still be running. Kill it again with kantel kill sbx_test1 cmd_1; on a paused sandbox, the kill goes as it resumes\n")
	}
	// Ended itself as its sandbox was upgraded, and run again there: the kill is of that run.
	ended := map[string]any{"state": "exited", "exitCode": 126, "rerunAs": "cmd_2"}
	may = command(ended)
	for _, args := range [][]string{{"kill", "sbx_test1", "cmd_1"}, {"exec", "sbx_test1", "--status", "cmd_1"}} {
		eq(t, "run again, told", strings.Contains(run(t, args, opts{routes: rs}).Stderr, "may still be running"), false)
	}
	ended["mayBeRunning"] = true
	may = command(ended)
	for _, args := range [][]string{{"kill", "sbx_test1", "cmd_1"}, {"exec", "sbx_test1", "--status", "cmd_1"}} {
		contains(t, strings.Join(args, " "), run(t, args, opts{routes: rs}).Stderr, "kantel: the command has ended, but its run again, cmd_2, "+
			"hasn't been told it is killed yet, so it may still be running. Kill it again with kantel kill sbx_test1 cmd_1")
	}
	j := run(t, []string{"kill", "sbx_test1", "cmd_1", "--json"}, opts{routes: rs})
	contains(t, "json", j.Stdout, `"mayBeRunning": true`)
	eq(t, "json stderr", j.Stderr, "")
}

func TestPutStillWorksAsFilesPut(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	put := run(t, []string{"put", "sbx_test1", "notes.txt", "/home/user/notes.txt"}, opts{configDir: dir, routes: routes{
		"PUT /v1/sandboxes/sbx_test1/files": func(call) any { return map[string]any{"path": "/home/user/notes.txt", "kind": "file", "size": 6} },
	}})
	eq(t, "exit", put.Code, 0)
	eq(t, "calls", strings.Join((&fake{calls: put.Calls}).Lines(), ","), "PUT /v1/sandboxes/sbx_test1/files")
	eq(t, "path", put.Calls[0].Body["path"], any("/home/user/notes.txt"))
	eq(t, "content", put.Calls[0].Body["content"], any("hello\n"))
	contains(t, "stdout", put.Stdout, "Wrote /home/user/notes.txt")
	eq(t, "stderr", put.Stderr, `kantel: "kantel put" is going: use kantel files put <sandbox> <local> <remote> (a file of up to 1 MiB), or kantel scp <local> <sandbox>:<remote> for bigger files and directories`+"\n")
	if regexp.MustCompile(`(?m)^ {2}put `).MatchString(run(t, []string{"help", "--all"}, opts{}).Stdout) {
		t.Error("put in the help")
	}
	contains(t, "help put", run(t, []string{"help", "put"}, opts{}).Stdout, "Usage: kantel files put <sandbox> <local> <remote>")
	missing := run(t, []string{"put", "sbx_test1"}, opts{})
	eq(t, "missing exit", missing.Code, 2)
	contains(t, "missing", missing.Stderr, "Usage: kantel files put")
}

func TestFilesPutWritesAgainWhenKantelCantBeReached(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("hello\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	writes := 0
	r := run(t, []string{"files", "put", "sbx_test1", "notes.txt", "/home/user/notes.txt"}, opts{configDir: dir, routes: routes{
		"PUT /v1/sandboxes/sbx_test1/files": func(call) any {
			writes++
			switch writes {
			case 1:
				return drop()
			case 2:
				return reply{Status: 502, Text: "Bad gateway"}
			}
			return map[string]any{"name": "notes.txt", "path": "/home/user/notes.txt", "kind": "file", "size": 6}
		},
	}})
	eq(t, "exit", r.Code, 0)
	if len(r.Calls) < 3 {
		t.Fatalf("%d calls", len(r.Calls))
	}
	// Each try sends the same body.
	for _, c := range r.Calls {
		eq(t, "same body", string(c.Raw), string(r.Calls[0].Raw))
	}
	eq(t, "content", r.Calls[0].Body["content"], any("hello\n"))
	eq(t, "slept", fmt.Sprint(r.Slept), fmt.Sprint([]time.Duration{500 * time.Millisecond, time.Second}))

	// Kantel's own refusal is final.
	refused := run(t, []string{"files", "put", "sbx_test1", "notes.txt", "/home/user/notes.txt"}, opts{configDir: dir, routes: routes{
		"PUT /v1/sandboxes/sbx_test1/files": func(call) any { return kantelError(503, "unavailable", "The compute API failed") },
	}})
	if refused.Code == 0 {
		t.Error("refused exit 0")
	}
	eq(t, "refused calls", len(refused.Calls), 1)
	eq(t, "refused slept", len(refused.Slept), 0)
}

func TestFilesPutRefusesOverOneMiBAndSendsBinaryAsBase64(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "big"), make([]byte, maxFile+1), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "bin"), []byte{0xff, 0, 0xfe}, 0o755)
	big := run(t, []string{"files", "put", "sbx_test1", "big", "x"}, opts{configDir: dir})
	eq(t, "big exit", big.Code, 1)
	contains(t, "big", big.Stderr, "kantel: big is over 1 MiB, the most files put sends. For a file of any size: kantel scp big sbx_test1:x\n")
	piped := run(t, []string{"files", "put", "sbx_test1", "-", "x"}, opts{stdin: strings.Repeat("x", maxFile+1)})
	contains(t, "big stdin", piped.Stderr, "kantel: stdin is over 1 MiB, the most files put sends. For a file of any size: kantel scp <file> sbx_test1:x\n")
	bin := run(t, []string{"files", "put", "sbx_test1", "bin", "x"}, opts{configDir: dir, routes: routes{
		"PUT /v1/sandboxes/sbx_test1/files": func(call) any { return map[string]any{"path": "/home/user/x", "kind": "file", "size": 3} },
	}})
	eq(t, "bin body", string(bin.Calls[0].Raw), `{"content":"/wD+","encoding":"base64","mode":"0755","path":"x"}`)
	eq(t, "bin stdout", bin.Stdout, "Wrote /home/user/x (3 B).\n")
	stdin := run(t, []string{"files", "put", "sbx_test1", "-", "x"}, opts{stdin: "from stdin", routes: routes{
		"PUT /v1/sandboxes/sbx_test1/files": func(call) any { return map[string]any{"path": "/home/user/x", "kind": "file", "size": 10} },
	}})
	eq(t, "stdin body", string(stdin.Calls[0].Raw), `{"content":"from stdin","encoding":"utf8","path":"x"}`)
}

// endless is a stdin that never ends, and how much of it was read.
type endless struct{ read int }

func (e *endless) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = 'x'
	}
	e.read += len(p)
	return len(p), nil
}

// Stdin too big to send is refused at the first byte over, before anything is changed.
func TestStdinIsReadNoFurtherThanCanBeSent(t *testing.T) {
	over := "kantel: stdin is over 1 MiB, more than Kantel takes"
	for line, want := range map[string]struct {
		read int
		says string
	}{
		"files put sbx_test1 - x":                             {maxFile + 1, "kantel: stdin is over 1 MiB, the most files put sends."},
		"exec sbx_test1 --stdin -- cat":                       {maxBody + 1, "kantel: The body is larger than 2097152 bytes"},
		"login --key-stdin":                                   {maxFile + 1, over},
		"env set env_work1 TOKEN --value-stdin":               {maxFile + 1, over},
		"env file env_work1 /etc/key":                         {maxFile + 1, over},
		"env signing env_work1 --allow-email dev@example.com": {maxFile + 1, over},
		"env signing env_work1 --keep-key --passphrase-stdin": {maxFile + 1, over},
	} {
		in := &endless{}
		got := run(t, strings.Fields(line), opts{routes: envRoutes(nil), stdinFrom: in})
		exit := 1
		if strings.HasPrefix(line, "exec ") {
			exit = 125
		}
		eq(t, line+": exit", got.Code, exit)
		eq(t, line+": read", in.read, want.read)
		for _, call := range got.Calls {
			eq(t, line+": only asks", call.Method, "GET")
		}
		contains(t, line, got.Stderr, want.says)
	}
}

func TestExecRefusesStdinThatIsNotText(t *testing.T) {
	r := run(t, []string{"exec", "sbx_test1", "--stdin", "--", "tar", "x"}, opts{stdin: "a\xff\x00b"})
	eq(t, "exit", r.Code, 125)
	contains(t, "says", r.Stderr, "isn't UTF-8 text")
	contains(t, "names", r.Stderr, "kantel scp")
	eq(t, "nothing ran", len(r.Calls), 0)

	// Text goes as it is, a replacement character of its own included.
	text := "héllo \ufffd\n"
	r = run(t, []string{"exec", "sbx_test1", "--stdin", "--", "cat"}, opts{stdin: text, routes: routes{
		"POST /v1/sandboxes/sbx_test1/commands": func(c call) any {
			return map[string]any{"id": "cmd_1", "sandboxId": "sbx_test1", "command": "cat", "cwd": "/", "state": "exited", "exitCode": 0,
				"startedAt": 1, "stdout": c.Body["stdin"], "stderr": ""}
		},
		"GET /v1/sandboxes/sbx_test1/commands/cmd_1/output": func(c call) any { return kantelError(404, "not_found", "none") },
	}})
	eq(t, "text", r.Stdout, text)
}

func TestFilesLsCatGetAndRm(t *testing.T) {
	dir := t.TempDir()
	rs := routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any {
			return map[string]any{"path": "/home/user", "nextCursor": "c2", "items": []any{
				map[string]any{"name": "app", "path": "/home/user/app", "kind": "directory", "size": 0},
				map[string]any{"name": "a.txt", "path": "/home/user/a.txt", "kind": "file", "size": 2048},
			}}
		},
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			return map[string]any{"path": "/home/user/a.txt", "encoding": "base64", "content": base64.StdEncoding.EncodeToString([]byte("hi\n")), "size": 3, "offset": 0}
		},
		"DELETE /v1/sandboxes/sbx_test1/files": func(call) any { return nil },
	}
	ls := run(t, []string{"files", "ls", "sbx_test1"}, opts{routes: rs})
	eq(t, "ls", ls.Stdout, "KIND  SIZE     MODIFIED  NAME\ndir                      app/\nfile  2.0 KiB            a.txt\n\nMore: kantel files ls sbx_test1 /home/user --cursor c2\n")
	cat := run(t, []string{"files", "cat", "sbx_test1", "a.txt"}, opts{routes: rs})
	eq(t, "cat", cat.Stdout, "hi\n")
	get := run(t, []string{"files", "get", "sbx_test1", "a.txt"}, opts{configDir: dir, routes: rs})
	eq(t, "get", get.Stdout, "Wrote "+filepath.Join(dir, "a.txt")+" (3 B).\n")
	got, _ := os.ReadFile(filepath.Join(dir, "a.txt"))
	eq(t, "got", string(got), "hi\n")
	stdout := run(t, []string{"files", "get", "sbx_test1", "a.txt", "-"}, opts{routes: rs})
	eq(t, "get -", stdout.Stdout, "hi\n")
	rm := run(t, []string{"files", "rm", "sbx_test1", "a.txt"}, opts{routes: rs})
	eq(t, "rm", rm.Stdout, "Deleted a.txt.\n")
	eq(t, "rm query", rm.Calls[1].Query["path"][0], "a.txt")
	nothing := run(t, []string{"files", "rm", "sbx_test1", "gone.txt"}, opts{routes: rs})
	eq(t, "rm of nothing", nothing.Stdout, "There was nothing at gone.txt.\n")
	notContains(t, "rm of nothing", methods(nothing.Calls), "DELETE")
	// A directory, however it is named, only with -r.
	for _, dir := range []string{"app", "app/", "/home/user/app", ".", "app/..", "/"} {
		refused := run(t, []string{"files", "rm", "sbx_test1", dir}, opts{routes: rs})
		eq(t, dir+" exit", refused.Code, 2)
		contains(t, dir, refused.Stderr, dir+" is a directory: add -r")
		notContains(t, dir, methods(refused.Calls), "DELETE")
	}
	all := run(t, []string{"files", "rm", "-r", "sbx_test1", "app"}, opts{routes: rs})
	eq(t, "rm -r", all.Stdout, "Deleted app.\n")
	eq(t, "rm -r calls", methods(all.Calls), "DELETE")
}

type written struct {
	Path     string `json:"path"`
	Content  string `json:"content"`
	Encoding string `json:"encoding"`
	Mode     string `json:"mode"`
}

func bodyOf(c call) written {
	var w written
	_ = json.Unmarshal(c.Raw, &w)
	return w
}

func decoded(w written) []byte {
	if w.Encoding == "base64" {
		b, _ := base64.StdEncoding.DecodeString(w.Content)
		return b
	}
	return []byte(w.Content)
}

// joinsParts is whether a command is the one that puts a file sent in base64 parts in place. What it does to the files is in
// placing_test.go.
func joinsParts(line string) bool { return strings.Contains(line, " && mv -f ") }

func TestScpSendsAFileOverOneMiBInParts(t *testing.T) {
	dir := t.TempDir()
	big := bytes.Repeat([]byte{7}, 1024*1024+10)
	_ = os.WriteFile(filepath.Join(dir, "big.bin"), big, 0o644)
	var mu sync.Mutex
	var parts []written
	r := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
		"PUT /v1/sandboxes/sbx_test1/files": func(c call) any {
			mu.Lock()
			parts = append(parts, bodyOf(c))
			mu.Unlock()
			return map[string]any{"path": "x", "size": 1}
		},
		commands: func(call) any { return command(nil) },
	}})
	eq(t, "exit", r.Code, 0)
	// The parts' names are this upload's own: a random suffix, then the part's number.
	partName := regexp.MustCompile(`^/srv/big\.bin\.kantel-part-([0-9a-f]{8})-([01])$`)
	m0, m1 := partName.FindStringSubmatch(parts[0].Path), partName.FindStringSubmatch(parts[1].Path)
	if m0 == nil || m1 == nil || m0[1] != m1[1] || m0[2] != "0" || m1[2] != "1" {
		t.Fatalf("parts: %s %s", parts[0].Path, parts[1].Path)
	}
	p0, p1 := parts[0].Path, parts[1].Path
	eq(t, "joined", bytes.Equal(append(decoded(parts[0]), decoded(parts[1])...), big), true)
	joined := slices.ContainsFunc(r.Calls, func(c call) bool {
		line, _ := c.Body["command"].(string)
		return joinsParts(line) && strings.Contains(line, p0+" "+p1)
	})
	eq(t, "the command that joins them", joined, true)
	contains(t, "stdout", r.Stdout, "Copied big.bin (1.0 MiB) to /srv/big.bin.")
}

func TestScpLeavesTheTargetWhenTheFileChangesOnTheWay(t *testing.T) {
	dir := t.TempDir()
	file := filepath.Join(dir, "big.bin")
	_ = os.WriteFile(file, bytes.Repeat([]byte{7}, 1024*1024+10), 0o644)
	var mu sync.Mutex
	var parts []string
	r := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
		"PUT /v1/sandboxes/sbx_test1/files": func(c call) any {
			mu.Lock()
			defer mu.Unlock()
			if parts = append(parts, bodyOf(c).Path); len(parts) == 1 {
				// Written over in place, as long as it was.
				_ = os.WriteFile(file, bytes.Repeat([]byte{8}, 1024*1024+10), 0o644)
			}
			return map[string]any{"path": "x", "size": 1}
		},
		commands: func(call) any { return command(nil) },
	}})
	eq(t, "exit", r.Code, 1)
	contains(t, "stderr", r.Stderr, "changed while it was uploaded")
	var ran []string
	for _, c := range r.Calls {
		if strings.HasSuffix(c.Path, "/commands") {
			line, _ := c.Body["command"].(string)
			ran = append(ran, line)
		}
	}
	eqList(t, "commands", ran, "rm -f "+strings.TrimSuffix(parts[0], "-0")+" "+strings.Join(parts, " "))
}

func TestScpTakesItsPartsAwayWhenStoppedOrNotJoined(t *testing.T) {
	for _, test := range []struct {
		name string
		exit int
		// part and joined are what happens at the second part, and at the command that joins them.
		part, joined func() any
	}{
		{"stopped with Ctrl+C", 130, func() any {
			_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
			time.Sleep(200 * time.Millisecond)
			return map[string]any{"path": "x", "size": 1}
		}, nil},
		{"not joined", 1, nil, func() any { return command(map[string]any{"exitCode": 1, "stderr": "No space left on device"}) }},
	} {
		t.Run(test.name, func(t *testing.T) {
			dir := t.TempDir()
			_ = os.WriteFile(filepath.Join(dir, "big.bin"), bytes.Repeat([]byte{7}, 1024*1024+10), 0o644)
			var mu sync.Mutex
			var parts, ran []string
			r := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
				"PUT /v1/sandboxes/sbx_test1/files": func(c call) any {
					mu.Lock()
					defer mu.Unlock()
					if parts = append(parts, bodyOf(c).Path); len(parts) == 2 && test.part != nil {
						return test.part()
					}
					return map[string]any{"path": "x", "size": 1}
				},
				commands: func(c call) any {
					line, _ := c.Body["command"].(string)
					mu.Lock()
					defer mu.Unlock()
					ran = append(ran, line)
					if joinsParts(line) {
						return test.joined()
					}
					return command(nil)
				},
			}})
			eq(t, "exit", r.Code, test.exit)
			eq(t, "the last command", ran[len(ran)-1], "rm -f "+strings.TrimSuffix(parts[0], "-0")+" "+strings.Join(parts, " "))
		})
	}
}

// Cancelling a request doesn't stop its command: taking its files away could leave the target empty.
func TestScpTakesNothingFromAJoinThatMayStillRun(t *testing.T) {
	for name, c := range map[string]struct {
		join func() any
		exit int
	}{
		"Ctrl+C while it joins": {func() any {
			_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
			time.Sleep(200 * time.Millisecond)
			return command(nil)
		}, 130},
		"its answer lost": {func() any { return kantelError(500, "internal", "Something went wrong") }, 1},
		// As one sent again is told, its first try still at it.
		"refused":       {func() any { return kantelError(409, "conflict", "The first request is still running") }, 1},
		"killed":        {func() any { return command(map[string]any{"state": "killed", "exitCode": 137}) }, 1},
		"still running": {func() any { return command(map[string]any{"state": "running", "exitCode": nil}) }, 1},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			_ = os.WriteFile(filepath.Join(dir, "big.bin"), bytes.Repeat([]byte{7}, 1024*1024+10), 0o644)
			var ran []string
			r := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
				"PUT /v1/sandboxes/sbx_test1/files":      func(call) any { return map[string]any{"path": "x", "size": 1} },
				commands: func(asked call) any {
					ran = append(ran, asked.Body["command"].(string))
					return c.join()
				},
			}})
			eq(t, "exit", r.Code, c.exit)
			for _, line := range ran {
				if !joinsParts(line) {
					t.Errorf("ran %q", line)
				}
			}
		})
	}
}

// The join, in a real shell: whichever step fails, only a whole file is written to the target and nothing is left beside it.
func TestTheJoinOfAnUploadCleansUpAfterItself(t *testing.T) {
	for name, c := range map[string]struct {
		missing bool
		exit    int
		target  string
	}{
		"joined":         {false, 0, "one two"},
		"a part missing": {true, 1, "original"},
	} {
		t.Run(name, func(t *testing.T) {
			dir, there := t.TempDir(), t.TempDir()
			target := filepath.Join(there, "big.bin")
			_ = os.WriteFile(target, []byte("original"), 0o644)
			_ = os.WriteFile(filepath.Join(dir, "big.bin"), bytes.Repeat([]byte{7}, 1024*1024+10), 0o644)
			sent := 0
			var mu sync.Mutex
			r := run(t, []string{"scp", "big.bin", "sbx_test1:" + target}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": there, "items": []any{}} },
				"PUT /v1/sandboxes/sbx_test1/files": func(asked call) any {
					mu.Lock()
					defer mu.Unlock()
					if sent++; sent == 1 {
						_ = os.WriteFile(bodyOf(asked).Path, []byte("one "), 0o644)
					} else if !c.missing {
						_ = os.WriteFile(bodyOf(asked).Path, []byte("two"), 0o644)
					}
					return map[string]any{"path": "x", "size": 1}
				},
				commands: func(asked call) any {
					line := asked.Body["command"].(string)
					if err := exec.Command("sh", "-c", line).Run(); err != nil {
						return command(map[string]any{"exitCode": 1, "stderr": err.Error()})
					}
					return command(nil)
				},
			}})
			eq(t, "exit", r.Code, c.exit)
			got, _ := os.ReadFile(target)
			eq(t, "target", string(got), c.target)
			entries, _ := os.ReadDir(there)
			eq(t, "files there", len(entries), 1)
		})
	}
}

func TestScpSendsALargeFileInRawParts(t *testing.T) {
	dir := t.TempDir()
	big := make([]byte, rawPartSize+1024*1024+10)
	for i := range big {
		big[i] = byte(i * 31)
	}
	_ = os.WriteFile(filepath.Join(dir, "big.bin"), big, 0o644)
	var mu sync.Mutex
	got := make([]byte, len(big))
	uploads := map[string]bool{}
	r := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
		"PUT /v1/sandboxes/sbx_test1/files/parts": func(c call) any {
			q := url.Values(c.Query)
			offset, _ := strconv.Atoi(q.Get("offset"))
			mu.Lock()
			copy(got[offset:], c.Raw)
			uploads[q.Get("upload")] = true
			mu.Unlock()
			return map[string]any{"path": q.Get("path"), "upload": q.Get("upload"), "offset": offset, "size": len(c.Raw)}
		},
		"POST /v1/sandboxes/sbx_test1/files/parts/complete": func(c call) any {
			return map[string]any{"name": "big.bin", "path": "/srv/big.bin", "kind": "file", "size": len(big)}
		},
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "the parts make the file", bytes.Equal(got, big), true)
	eq(t, "one upload", len(uploads), 1)
	sum := sha256.Sum256(big)
	for _, c := range r.Calls {
		if strings.HasSuffix(c.Path, "/complete") {
			eq[any](t, "size", c.Body["size"], float64(len(big)))
			eq[any](t, "sha256", c.Body["sha256"], hex.EncodeToString(sum[:]))
			eq[any](t, "path", c.Body["path"], "/srv/big.bin")
		}
		if c.Method == "PUT" && strings.HasSuffix(c.Path, "/files") {
			t.Fatal("a base64 write was sent")
		}
	}

	// A sandbox that doesn't take parts (an isolate, an older host): the base64 parts and a joining command instead.
	var joined bool
	old := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
		"PUT /v1/sandboxes/sbx_test1/files/parts": func(call) any {
			return kantelError(501, "not_supported", "This sandbox's host can't take files in parts")
		},
		"PUT /v1/sandboxes/sbx_test1/files": func(call) any { return map[string]any{"path": "x", "size": 1} },
		commands: func(c call) any {
			joined = joinsParts(c.Body["command"].(string))
			return command(nil)
		},
	}})
	eq(t, "fallback exit", old.Code, 0)
	eq(t, "joined by a command", joined, true)

	// A self-hosted gateway from before parts reads the first part whole and refuses one over 4 MiB: the first is
	// smaller, and a 413 falls back too.
	joined = false
	var first int
	tooLarge := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
		"PUT /v1/sandboxes/sbx_test1/files/parts": func(c call) any {
			first = len(c.Raw)
			return kantelError(413, "invalid", "Request body too large")
		},
		"PUT /v1/sandboxes/sbx_test1/files": func(call) any { return map[string]any{"path": "x", "size": 1} },
		commands: func(c call) any {
			joined = joinsParts(c.Body["command"].(string))
			return command(nil)
		},
	}})
	eq(t, "413 exit", tooLarge.Code, 0)
	eq(t, "the first part fits", first <= 1024*1024, true)
	eq(t, "413 joined", joined, true)

	// A part that fails, the first or a later one: the upload is aborted, once no part is under way.
	for _, failAt := range []string{"0", strconv.Itoa(1024 * 1024)} {
		var order []string
		failed := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
			"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
			"PUT /v1/sandboxes/sbx_test1/files/parts": func(c call) any {
				mu.Lock()
				order = append(order, "part")
				mu.Unlock()
				if url.Values(c.Query).Get("offset") == failAt {
					return kantelError(507, "exhausted", "the sandbox's disk is full")
				}
				return map[string]any{"path": "/srv/big.bin", "upload": "u", "offset": 0, "size": len(c.Raw)}
			},
			"DELETE /v1/sandboxes/sbx_test1/files/parts": func(call) any {
				mu.Lock()
				order = append(order, "abort")
				mu.Unlock()
				return nil
			},
		}})
		eq(t, "failed exit "+failAt, failed.Code != 0, true)
		eq(t, "aborted last "+failAt, len(order) > 0 && order[len(order)-1] == "abort", true)
	}
}

// A Kantel with no room for a part says when to come back: the part is sent again, whole, the first or a later one.
func TestScpSendsAPartAgainWhenToldToComeBack(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(rawPartSize + 1024*1024 + 10)
	_ = os.WriteFile(filepath.Join(dir, "big.bin"), big, 0o644)
	var mu sync.Mutex
	got := make([]byte, len(big))
	asked := map[int]int{}
	r := run(t, []string{"scp", "big.bin", "sbx_test1:/srv/big.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
		"PUT /v1/sandboxes/sbx_test1/files/parts": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			mu.Lock()
			defer mu.Unlock()
			if asked[offset]++; asked[offset] == 1 {
				return reply{Status: 429, Body: map[string]any{"error": map[string]any{
					"code": "exhausted", "message": "Too many files", "details": map[string]any{"retryAfterSeconds": 0.01},
				}}}
			}
			copy(got[offset:], c.Raw)
			return map[string]any{"path": "/srv/big.bin", "upload": "u", "offset": offset, "size": len(c.Raw)}
		},
		"POST /v1/sandboxes/sbx_test1/files/parts/complete": func(c call) any {
			return map[string]any{"name": "big.bin", "path": "/srv/big.bin", "kind": "file", "size": len(big)}
		},
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "the parts make the file", bytes.Equal(got, big), true)
	for offset, times := range asked {
		eq(t, fmt.Sprintf("the part at %d was sent", offset), times, 2)
	}
}

// A pipe's size is 0 and it is read once, so what is sent is what came out of it, in raw parts and in base64 ones.
func TestScpSendsAllOfAPipe(t *testing.T) {
	big := bigPattern(maxFile + rawPartSize + 10)
	sum := sha256.Sum256(big)
	for name, raw := range map[string]bool{"raw parts": true, "base64 parts": false} {
		t.Run(name, func(t *testing.T) {
			dir, temp := t.TempDir(), t.TempDir()
			t.Setenv("TMPDIR", temp)
			pipe := filepath.Join(dir, "pipe")
			if err := syscall.Mkfifo(pipe, 0o600); err != nil {
				t.Skip(err)
			}
			go func() { _ = os.WriteFile(pipe, big, 0) }()
			var mu sync.Mutex
			got := make([]byte, len(big))
			var parts []byte
			r := run(t, []string{"scp", "pipe", "sbx_test1:/srv/x"}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
				"PUT /v1/sandboxes/sbx_test1/files/parts": func(c call) any {
					if !raw {
						return kantelError(501, "not_supported", "This sandbox's host can't take files in parts")
					}
					offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
					mu.Lock()
					defer mu.Unlock()
					copy(got[offset:], c.Raw)
					return map[string]any{"path": "/srv/x", "upload": "u", "offset": offset, "size": len(c.Raw)}
				},
				"POST /v1/sandboxes/sbx_test1/files/parts/complete": func(c call) any {
					eq[any](t, "size", c.Body["size"], float64(len(big)))
					eq[any](t, "sha256", c.Body["sha256"], hex.EncodeToString(sum[:]))
					return map[string]any{"name": "x", "path": "/srv/x", "kind": "file", "size": len(big)}
				},
				"PUT /v1/sandboxes/sbx_test1/files": func(c call) any {
					part, _ := base64.StdEncoding.DecodeString(c.Body["content"].(string))
					parts = append(parts, part...)
					return map[string]any{"path": "x", "size": len(part)}
				},
				commands: func(call) any { return command(nil) },
			}})
			if !raw {
				got = parts
			}
			eq(t, "exit", r.Code, 0)
			eq(t, "all of it was sent", bytes.Equal(got, big), true)
			left, _ := os.ReadDir(temp)
			eq(t, "left behind", len(left), 0)
		})
	}
}

func TestScpDownloadsAFileIntoADirectoryAndADirectoryWithR(t *testing.T) {
	dir := t.TempDir()
	rs := routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(c call) any {
			if url.Values(c.Query).Get("path") == "out" {
				return map[string]any{"path": "/home/user/out", "items": []any{map[string]any{"name": "a.txt", "path": "/home/user/out/a.txt", "kind": "file", "size": 2}}}
			}
			return map[string]any{"path": "/home/user", "items": []any{
				map[string]any{"name": "out", "path": "/home/user/out", "kind": "directory", "size": 0},
				map[string]any{"name": "note.txt", "path": "/home/user/note.txt", "kind": "file", "size": 2},
			}}
		},
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			p := url.Values(c.Query).Get("path")
			return map[string]any{"path": p, "content": base64.StdEncoding.EncodeToString([]byte(p + "!")), "encoding": "base64", "size": 2}
		},
	}
	one := run(t, []string{"scp", "sbx_test1:note.txt", "."}, opts{configDir: dir, routes: rs})
	eq(t, "one exit", one.Code, 0)
	got, _ := os.ReadFile(filepath.Join(dir, "note.txt"))
	eq(t, "one", string(got), "note.txt!")
	refused := run(t, []string{"scp", "sbx_test1:out", "."}, opts{configDir: dir, routes: rs})
	eq(t, "refused exit", refused.Code, 2)
	contains(t, "refused", refused.Stderr, "add -r")
	tree := run(t, []string{"scp", "-r", "sbx_test1:out", "."}, opts{configDir: dir, routes: rs})
	eq(t, "tree exit", tree.Code, 0)
	got, _ = os.ReadFile(filepath.Join(dir, "out", "a.txt"))
	eq(t, "tree", string(got), "out/a.txt!")
	contains(t, "tree stdout", tree.Stdout, "Copied 1 file (10 B) to "+filepath.Join(dir, "out")+".")
}

func TestScpRRefusesAListingThatLeadsOutside(t *testing.T) {
	dir := t.TempDir()
	r := run(t, []string{"scp", "-r", "sbx_test1:out", "got"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(c call) any {
			if url.Values(c.Query).Get("path") == "out" {
				return map[string]any{"path": "/home/user/out", "items": []any{
					map[string]any{"name": "a.txt", "path": "/home/user/out/a.txt", "kind": "file", "size": 2},
					map[string]any{"name": "../../evil.txt", "path": "/home/evil.txt", "kind": "file", "size": 2},
				}}
			}
			return map[string]any{"path": "/home/user", "items": []any{map[string]any{"name": "out", "path": "/home/user/out", "kind": "directory", "size": 0}}}
		},
		"GET /v1/sandboxes/sbx_test1/files": func(call) any { return map[string]any{"path": "x", "content": "eA==", "encoding": "base64", "size": 1} },
	}})
	eq(t, "exit", r.Code, 1)
	contains(t, "stderr", r.Stderr, "which isn't safe here")
	if _, err := os.Stat(filepath.Join(dir, "evil.txt")); err == nil {
		t.Error("wrote evil.txt")
	}
	if _, err := os.Stat(filepath.Join(dir, "got")); err == nil {
		t.Error("made got")
	}
}

func bigPattern(n int) []byte {
	b := make([]byte, n)
	for i := range b {
		b[i] = byte(i % 251)
	}
	return b
}

// What is at one path is asked for alone, however much is beside it; an older Kantel, which has no such cursor, lists it all.
func TestOnePathIsAskedForAlone(t *testing.T) {
	names := []string{"é", "zz"}
	for n := range 1200 {
		names = append(names, fmt.Sprintf("f%04d", n))
	}
	sort.Strings(names)
	for _, c := range []struct {
		old        bool
		path       string
		exit, asks int
	}{
		{false, "/srv/f1100", 2, 1}, {false, "/srv/é", 2, 1}, {false, "/srv/f110", 0, 1}, {false, "/srv/zzz", 0, 1},
		{true, "/srv/f1100", 2, 4}, {true, "/srv/f110", 0, 4},
	} {
		t.Run(fmt.Sprintf("%s old=%v", c.path, c.old), func(t *testing.T) {
			asks := 0
			r := run(t, []string{"files", "rm", "sbx_test1", c.path}, opts{routes: routes{
				"GET /v1/sandboxes/sbx_test1/files/list": func(asked call) any {
					asks++
					q := url.Values(asked.Query)
					limit, _ := strconv.Atoi(q.Get("limit"))
					from := 0
					if name, named := strings.CutPrefix(q.Get("cursor"), "n."); named && !c.old {
						after, err := base64.RawURLEncoding.DecodeString(name)
						eq(t, "cursor", err, nil)
						from = sort.Search(len(names), func(i int) bool { return names[i] > string(after) })
					} else if at, err := strconv.Atoi(q.Get("cursor")); err == nil {
						from = at
					} else if q.Has("cursor") {
						return kantelError(400, "invalid", "The cursor is not valid")
					}
					to := min(from+limit, len(names))
					items := []any{}
					for _, name := range names[from:to] {
						items = append(items, map[string]any{"name": name, "path": "/srv/" + name, "kind": "directory", "size": 0})
					}
					page := map[string]any{"path": "/srv", "items": items}
					if to < len(names) {
						page["nextCursor"] = strconv.Itoa(to)
					}
					return page
				},
				"DELETE /v1/sandboxes/sbx_test1/files": func(call) any { return nil },
			}})
			eq(t, "exit", r.Code, c.exit)
			eq(t, "asks", asks, c.asks)
		})
	}
}

func TestScpReadsAFileOverOneMiBInRangedReads(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(2*1024*1024 + 300)
	r := run(t, []string{"scp", "sbx_test1:/srv/big.bin", "got.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any {
			return map[string]any{"path": "/srv", "items": []any{map[string]any{"name": "big.bin", "path": "/srv/big.bin", "kind": "file", "size": len(big)}}}
		},
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			length, _ := strconv.Atoi(url.Values(c.Query).Get("length"))
			return map[string]any{"path": "/srv/big.bin", "encoding": "base64", "size": len(big), "offset": offset,
				"content": base64.StdEncoding.EncodeToString(big[offset:min(offset+length, len(big))])}
		},
	}})
	eq(t, "exit", r.Code, 0)
	got, _ := os.ReadFile(filepath.Join(dir, "got.bin"))
	eq(t, "same", bytes.Equal(got, big), true)
	var reads []string
	for _, c := range r.Calls {
		if strings.HasSuffix(c.Path, "/commands") {
			t.Error("a command in the sandbox")
		}
		if strings.HasSuffix(c.Path, "/files") {
			reads = append(reads, url.Values(c.Query).Get("offset")+":"+url.Values(c.Query).Get("length"))
		}
	}
	// The first ranged read establishes the size; the remaining parts may land in any order as they run side by side.
	eq(t, "first read", reads[0], "0:1048576")
	rest := append([]string(nil), reads[1:]...)
	sort.Strings(rest)
	eq(t, "remaining reads", strings.Join(rest, " "), "1048576:1048576 2097152:300")
}

// ranged answers ranged reads of content, as GET /files does.
func ranged(path string, content []byte) func(call) any {
	return func(c call) any {
		offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
		length, _ := strconv.Atoi(url.Values(c.Query).Get("length"))
		return map[string]any{"path": path, "encoding": "base64", "size": len(content), "offset": offset,
			"content": base64.StdEncoding.EncodeToString(content[offset:min(offset+length, len(content))])}
	}
}

// signedOrigin is what signed URLs name in these tests: an address no request from here reaches, as a deployment's public
// one may be. Their files come from the Kantel the command talks to.
const signedOrigin = "https://kantel.invalid"

// answeredBy answers a call with a stream's own writes.
func answeredBy(stream http.HandlerFunc) func(call) any { return func(call) any { return stream } }

func TestScpStreamsALargeFileFromASignedDownloadURL(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(2*1024*1024 + 513)
	var authSeen string
	var streamHits atomic.Int32
	stream := func(w http.ResponseWriter, r *http.Request) {
		streamHits.Add(1)
		authSeen = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(len(big)))
		_, _ = w.Write(big)
	}

	r := run(t, []string{"scp", "sbx_test1:/srv/big.bin", "got.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any {
			return map[string]any{"path": "/srv", "items": []any{map[string]any{"name": "big.bin", "path": "/srv/big.bin", "kind": "file", "size": len(big)}}}
		},
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			length, _ := strconv.Atoi(url.Values(c.Query).Get("length"))
			return map[string]any{"path": "/srv/big.bin", "encoding": "base64", "size": len(big), "offset": offset,
				"content": base64.StdEncoding.EncodeToString(big[offset:min(offset+length, len(big))])}
		},
		"GET /v1/file-urls/kfu_tok": answeredBy(stream),
		"POST /v1/sandboxes/sbx_test1/files/download-url": func(c call) any {
			eq[any](t, "download-url path", c.Body["path"], "/srv/big.bin")
			return map[string]any{"url": signedOrigin + "/v1/file-urls/kfu_tok", "method": "GET", "path": "/srv/big.bin", "expiresAt": time.Now().Add(time.Hour).UnixMilli()}
		},
	}})
	eq(t, "exit", r.Code, 0)
	got, err := os.ReadFile(filepath.Join(dir, "got.bin"))
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "same", bytes.Equal(got, big), true)
	eq(t, "stream hits", streamHits.Load(), int32(1))
	eq(t, "no auth on signed url", authSeen, "")
	// Its size was in the listing, so none of it is read before its stream.
	ranged := 0
	for _, c := range r.Calls {
		if c.Method == "GET" && strings.HasSuffix(c.Path, "/files") {
			ranged++
		}
	}
	eq(t, "ranged calls", ranged, 0)
}

func TestDownloadGoesOnInRangedReadsFromWhereItsStreamWasCut(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(3*1024*1024 + 100)
	const sent = maxFile + 128*1024
	stream := func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(big)))
		_, _ = w.Write(big[:sent])
		panic(http.ErrAbortHandler)
	}
	signed := func(call) any {
		return map[string]any{"url": signedOrigin + "/v1/file-urls/kfu_secret", "method": "GET", "path": "/srv/big.bin", "expiresAt": time.Now().Add(time.Hour).UnixMilli()}
	}
	r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", "got.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files":               ranged("/srv/big.bin", big),
		"GET /v1/file-urls/kfu_secret":                    answeredBy(stream),
		"POST /v1/sandboxes/sbx_test1/files/download-url": signed,
	}})
	eq(t, "exit", r.Code, 0)
	got, _ := os.ReadFile(filepath.Join(dir, "got.bin"))
	eq(t, "same", bytes.Equal(got, big), true)
	for _, c := range r.Calls {
		offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
		if c.Method == "GET" && offset > 0 && offset < maxFile {
			t.Errorf("read again from %d", offset)
		}
	}

	// With those failing too, the file there stays as it was, nothing is left beside it, and the URL isn't told.
	existing := filepath.Join(dir, "keep.bin")
	if err := os.WriteFile(existing, []byte("original"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"keep.bin", "fresh.bin"} {
		r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", name}, opts{configDir: dir, routes: routes{
			"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
				if url.Values(c.Query).Get("offset") != "0" {
					return kantelError(503, "unavailable", "host went away")
				}
				return ranged("/srv/big.bin", big)(c)
			},
			"GET /v1/file-urls/kfu_secret":                    answeredBy(stream),
			"POST /v1/sandboxes/sbx_test1/files/download-url": signed,
		}})
		eq(t, "exit", r.Code, 1)
		contains(t, "says why", r.Stderr, "host went away")
		if strings.Contains(r.Stderr+r.Stdout, "kfu_secret") {
			t.Errorf("the signed URL was told: %s", r.Stderr)
		}
	}
	kept, _ := os.ReadFile(existing)
	eq(t, "existing untouched", string(kept), "original")
	entries, _ := os.ReadDir(dir)
	for _, entry := range entries {
		if entry.Name() == "fresh.bin" || strings.Contains(entry.Name(), ".kantel-") {
			t.Errorf("left behind: %s", entry.Name())
		}
	}
}

// The file changed between its first read and its stream, which is then what the download is.
func TestCtrlCDuringADownloadLeavesNothingBehind(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(3*1024*1024 + 100)
	file := filepath.Join(dir, "got.bin")
	_ = os.WriteFile(file, []byte("original"), 0o644)
	stream := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(big)))
		_, _ = w.Write(big[:maxFile+1024])
		w.(http.Flusher).Flush()
		_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
		<-r.Context().Done()
	}
	r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", "got.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files": ranged("/srv/big.bin", big),
		"GET /v1/file-urls/kfu_tok":         answeredBy(stream),
		"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any {
			return map[string]any{"url": signedOrigin + "/v1/file-urls/kfu_tok", "method": "GET", "path": "/srv/big.bin", "expiresAt": time.Now().Add(time.Hour).UnixMilli()}
		},
	}})
	eq(t, "exit", r.Code, 130)
	eq(t, "stderr", r.Stderr, "kantel: stopping. Press Ctrl+C again to stop without clearing up\n")
	kept, _ := os.ReadFile(file)
	eq(t, "the file there", string(kept), "original")
	left, _ := filepath.Glob(filepath.Join(dir, ".got.bin.kantel-*"))
	eq(t, "left beside it", len(left), 0)
}

func TestCtrlCEndsEveryFileOfADirectorysDownload(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(3*1024*1024 + 100)
	_ = os.MkdirAll(filepath.Join(dir, "out", "srv"), 0o755)
	waiting := filepath.Join(dir, "out", "srv", "a.txt")
	_ = os.WriteFile(waiting, []byte("original"), 0o644)
	stopped := make(chan struct{})
	stream := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(big)))
		_, _ = w.Write(big[:maxFile+1024])
		w.(http.Flusher).Flush()
		_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
		<-r.Context().Done()
		close(stopped)
	}
	r := run(t, []string{"scp", "-r", "sbx_test1:/srv", "out"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(c call) any {
			if url.Values(c.Query).Get("path") == "/" {
				return map[string]any{"path": "/", "items": []any{map[string]any{"name": "srv", "path": "/srv", "kind": "directory", "size": 0}}}
			}
			return map[string]any{"path": "/srv", "items": []any{
				map[string]any{"name": "a.txt", "path": "/srv/a.txt", "kind": "file", "size": 3},
				map[string]any{"name": "b.bin", "path": "/srv/b.bin", "kind": "file", "size": len(big)},
			}}
		},
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			if url.Values(c.Query).Get("path") == "/srv/a.txt" {
				// Answered only once the other file's download was stopped.
				<-stopped
				return ranged("/srv/a.txt", []byte("new"))(c)
			}
			return ranged("/srv/b.bin", big)(c)
		},
		"GET /v1/file-urls/kfu_tok": answeredBy(stream),
		"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any {
			return map[string]any{"url": signedOrigin + "/v1/file-urls/kfu_tok", "method": "GET", "path": "/srv/b.bin", "expiresAt": time.Now().Add(time.Hour).UnixMilli()}
		},
	}})
	eq(t, "exit", r.Code, 130)
	kept, _ := os.ReadFile(waiting)
	eq(t, "the file there", string(kept), "original")
	entries, _ := os.ReadDir(filepath.Dir(waiting))
	eq(t, "files there", len(entries), 1)
}

func TestDownloadIsAllOfWhatItsStreamDeclares(t *testing.T) {
	was := bigPattern(2 * 1024 * 1024)
	for name, c := range map[string]struct {
		now  []byte
		sent int
		// undeclared sends no length. after is the file once the stream has ended.
		undeclared bool
		after      []byte
		exit       int
	}{
		"grown":                            {now: bigPattern(4 * 1024 * 1024), sent: 4 * 1024 * 1024, after: bigPattern(4 * 1024 * 1024)},
		"shrunk":                           {now: bigPattern(1000), sent: 1000, after: bigPattern(1000)},
		"grown, cut past its old size":     {now: bigPattern(4 * 1024 * 1024), sent: 3 * 1024 * 1024, after: bigPattern(4 * 1024 * 1024)},
		"grown, cut, then changed again":   {now: bigPattern(4 * 1024 * 1024), sent: 3 * 1024 * 1024, after: bigPattern(5 * 1024 * 1024), exit: 1},
		"cut at its old size, then as was": {now: bigPattern(4 * 1024 * 1024), sent: 2 * 1024 * 1024, after: was, exit: 1},
		"undeclared length, and cut":       {now: was, sent: 100, undeclared: true, after: was},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "got.bin"), []byte("original"), 0o644); err != nil {
				t.Fatal(err)
			}
			stream := func(w http.ResponseWriter, _ *http.Request) {
				if !c.undeclared {
					w.Header().Set("Content-Length", strconv.Itoa(len(c.now)))
				}
				_, _ = w.Write(c.now[:c.sent])
				w.(http.Flusher).Flush()
			}
			first := true
			r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", "got.bin"}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files": func(call call) any {
					if first {
						first = false
						return ranged("/srv/big.bin", was)(call)
					}
					return ranged("/srv/big.bin", c.after)(call)
				},
				"GET /v1/file-urls/kfu_secret": answeredBy(stream),
				"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any {
					return map[string]any{"url": signedOrigin + "/v1/file-urls/kfu_secret", "method": "GET", "path": "/srv/big.bin", "expiresAt": time.Now().Add(time.Hour).UnixMilli()}
				},
			}})
			eq(t, "exit", r.Code, c.exit)
			want := c.after
			if c.exit != 0 {
				want = []byte("original")
				contains(t, "says why", r.Stderr, "changed size")
			}
			got, _ := os.ReadFile(filepath.Join(dir, "got.bin"))
			eq(t, "the file", bytes.Equal(got, want), true)
			if strings.Contains(r.Stderr+r.Stdout, "kfu_secret") {
				t.Errorf("the signed URL was told: %s", r.Stderr)
			}
		})
	}
}

func TestDownloadWritesThroughLinks(t *testing.T) {
	dir := t.TempDir()
	real := filepath.Join(dir, "real.txt")
	if err := os.WriteFile(real, []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real.txt", filepath.Join(dir, "link.txt")); err != nil {
		t.Skip("no links here")
	}
	get := func(target string) result {
		return run(t, []string{"files", "get", "sbx_test1", "/srv/a.txt", target}, opts{configDir: dir, routes: routes{
			"GET /v1/sandboxes/sbx_test1/files": ranged("/srv/a.txt", []byte("new")),
		}})
	}
	eq(t, "exit", get("link.txt").Code, 0)
	got, _ := os.ReadFile(real)
	eq(t, "the file linked to", string(got), "new")
	link, err := os.Lstat(filepath.Join(dir, "link.txt"))
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "still a link", link.Mode()&os.ModeSymlink != 0, true)
	// One whose file isn't there yet, in a directory reached through a link of its own.
	if err := os.MkdirAll(filepath.Join(dir, "far", "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	for link, to := range map[string]string{"near": "far/data", "far/report.txt": "data/../new.txt", "out.txt": "near/../report.txt", "loop": "loop"} {
		if err := os.Symlink(to, filepath.Join(dir, link)); err != nil {
			t.Fatal(err)
		}
	}
	eq(t, "exit", get("out.txt").Code, 0)
	got, _ = os.ReadFile(filepath.Join(dir, "far", "new.txt"))
	eq(t, "the missing file linked to", string(got), "new")
	for _, name := range []string{"out.txt", "far/report.txt"} {
		link, err := os.Lstat(filepath.Join(dir, name))
		eq(t, name+" still a link", err == nil && link.Mode()&os.ModeSymlink != 0, true)
	}
	eq(t, "a loop is refused", get("loop").Code, 1)
	if err := os.Chmod(real, 0o440); err != nil {
		t.Fatal(err)
	}
	if os.Geteuid() != 0 {
		eq(t, "a read-only file is refused", get("link.txt").Code, 1)
	}
}

func TestFilesGetStreamsParallelRangedReadsToStdout(t *testing.T) {
	big := bigPattern(3*1024*1024 + 77)
	var inFlight, maxInFlight atomic.Int32
	r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", "-"}, opts{routes: routes{
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			length, _ := strconv.Atoi(url.Values(c.Query).Get("length"))
			if offset > 0 {
				cur := inFlight.Add(1)
				for {
					prev := maxInFlight.Load()
					if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
						break
					}
				}
				time.Sleep(25 * time.Millisecond)
				inFlight.Add(-1)
			}
			return map[string]any{"path": "/srv/big.bin", "encoding": "base64", "size": len(big), "offset": offset,
				"content": base64.StdEncoding.EncodeToString(big[offset:min(offset+length, len(big))])}
		},
		"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any {
			return kantelError(501, "not_supported", "mounts off")
		},
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stdout matches", bytes.Equal([]byte(r.Stdout), big), true)
	if maxInFlight.Load() < 2 {
		t.Errorf("expected parallel ranged reads, max in-flight was %d", maxInFlight.Load())
	}
}

func TestCopyRemoteWritesToAPipeAndWhereAFileIs(t *testing.T) {
	big := bigPattern(2*1024*1024 + 123)
	f := newFake(t, routes{
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			length, _ := strconv.Atoi(url.Values(c.Query).Get("length"))
			return map[string]any{"path": "/srv/big.bin", "encoding": "base64", "size": len(big), "offset": offset,
				"content": base64.StdEncoding.EncodeToString(big[offset:min(offset+length, len(big))])}
		},
		"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any {
			return kantelError(501, "not_supported", "mounts off")
		},
	})
	client := &api.Client{BaseURL: f.server.URL + "/v1", HTTP: f.server.Client()}

	// Real pipe (*os.File implements io.WriterAt, which would fail with ESPIPE on a pipe).
	pr, pw, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	var gotPipe []byte
	var readErr error
	done := make(chan struct{})
	go func() {
		defer close(done)
		gotPipe, readErr = io.ReadAll(pr)
	}()
	if err := copyRemote(context.Background(), client, "sbx_test1", "/srv/big.bin", pw); err != nil {
		t.Fatalf("download to pipe: %v", err)
	}
	_ = pw.Close()
	<-done
	if readErr != nil {
		t.Fatal(readErr)
	}
	eq(t, "pipe bytes", bytes.Equal(gotPipe, big), true)

	// Redirected regular file with an existing prefix and trailing footer: WriteAt would overwrite offset 0.
	outPath := filepath.Join(t.TempDir(), "redirected.bin")
	outFile, err := os.Create(outPath)
	if err != nil {
		t.Fatal(err)
	}
	prefix := []byte("HEADER:")
	footer := []byte(":FOOTER")
	if _, err := outFile.Write(prefix); err != nil {
		t.Fatal(err)
	}
	if err := copyRemote(context.Background(), client, "sbx_test1", "/srv/big.bin", outFile); err != nil {
		t.Fatalf("download to redirected file: %v", err)
	}
	if _, err := outFile.Write(footer); err != nil {
		t.Fatal(err)
	}
	_ = outFile.Close()
	gotFile, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatal(err)
	}
	want := append(append(append([]byte(nil), prefix...), big...), footer...)
	eq(t, "redirected file preserves prefix and position", bytes.Equal(gotFile, want), true)
}

func TestDownloadPreservesExistingPermissionsWithoutBroadTempFile(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(1024*1024 + 64)
	for _, wantMode := range []os.FileMode{0o600, 0o640, 0o755} {
		name := fmt.Sprintf("file-%04o", wantMode)
		target := filepath.Join(dir, name)
		// Longer than what takes its place, so nothing of it may be left after.
		if err := os.WriteFile(target, bytes.Repeat([]byte("old"), len(big)), wantMode); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(target, wantMode); err != nil {
			t.Fatal(err)
		}
		before, _ := os.Stat(target)
		var tempPermSeen os.FileMode
		r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", name}, opts{configDir: dir, routes: routes{
			"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
				offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
				length, _ := strconv.Atoi(url.Values(c.Query).Get("length"))
				if offset > 0 {
					// Inspect temporary file permissions mid-transfer.
					entries, _ := os.ReadDir(dir)
					for _, e := range entries {
						if strings.HasPrefix(e.Name(), "."+name+".kantel-") {
							if info, err := e.Info(); err == nil {
								tempPermSeen = info.Mode().Perm()
							}
						}
					}
				}
				return map[string]any{"path": "/srv/big.bin", "encoding": "base64", "size": len(big), "offset": offset,
					"content": base64.StdEncoding.EncodeToString(big[offset:min(offset+length, len(big))])}
			},
			"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any {
				return kantelError(501, "not_supported", "mounts off")
			},
		}})
		eq(t, fmt.Sprintf("exit %04o", wantMode), r.Code, 0)
		eq(t, fmt.Sprintf("temp mode %04o", wantMode), tempPermSeen, os.FileMode(0o600))
		info, err := os.Stat(target)
		if err != nil {
			t.Fatal(err)
		}
		eq(t, fmt.Sprintf("committed mode %04o", wantMode), info.Mode().Perm(), wantMode)
		// The same file, so its group and access list are as they were too.
		eq(t, "the same file", os.SameFile(before, info), true)
		got, _ := os.ReadFile(target)
		eq(t, "the new contents", bytes.Equal(got, big), true)
	}
}

// What is at the path once the download has arrived is what it takes the place of, not what was there when it began.
func TestDownloadGoesToWhatIsAtItsPathWhenItArrives(t *testing.T) {
	big := bigPattern(1024*1024 + 64)
	for name, meanwhile := range map[string]func(file string){
		"saved by an editor": func(file string) {
			_ = os.WriteFile(file+".new", []byte("edited"), 0o644)
			_ = os.Rename(file, file+".bak")
			_ = os.Rename(file+".new", file)
		},
		"moved away": func(file string) { _ = os.Rename(file, file+".bak") },
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			file := filepath.Join(dir, "got.bin")
			_ = os.WriteFile(file, []byte("original"), 0o644)
			var once sync.Once
			r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", "got.bin"}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
					if url.Values(c.Query).Get("offset") != "0" {
						once.Do(func() { meanwhile(file) })
					}
					return ranged("/srv/big.bin", big)(c)
				},
				"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any { return kantelError(501, "not_supported", "mounts off") },
			}})
			eq(t, "exit", r.Code, 0)
			got, _ := os.ReadFile(file)
			eq(t, "the download", bytes.Equal(got, big), true)
			before, _ := os.ReadFile(file + ".bak")
			eq(t, "the file moved away", string(before), "original")
			entries, _ := os.ReadDir(dir)
			eq(t, "files there", len(entries), 2)
		})
	}
}

// A link is followed once the download has arrived: to where it leads then, there already or not.
func TestDownloadGoesWhereItsLinkLeadsWhenItArrives(t *testing.T) {
	big := bigPattern(1024*1024 + 64)
	for name, there := range map[string]bool{"to a file": true, "to nothing yet": false} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			link, first, then := filepath.Join(dir, "got.bin"), filepath.Join(dir, "a", "first"), filepath.Join(dir, "b", "then")
			for _, file := range []string{first, then} {
				_ = os.Mkdir(filepath.Dir(file), 0o755)
				if there || file == first {
					_ = os.WriteFile(file, []byte("original"), 0o644)
				}
			}
			if err := os.Symlink(first, link); err != nil {
				t.Fatal(err)
			}
			var once sync.Once
			r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", "got.bin"}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
					if url.Values(c.Query).Get("offset") != "0" {
						once.Do(func() { _, _ = os.Remove(link), os.Symlink(then, link) })
					}
					return ranged("/srv/big.bin", big)(c)
				},
				"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any { return kantelError(501, "not_supported", "mounts off") },
			}})
			eq(t, "exit", r.Code, 0)
			got, _ := os.ReadFile(then)
			eq(t, "the download", bytes.Equal(got, big), true)
			before, _ := os.ReadFile(first)
			eq(t, "where it led before", string(before), "original")
			to, _ := os.Readlink(link)
			eq(t, "the link", to, then)
			left, _ := os.ReadDir(filepath.Dir(first))
			eq(t, "files where it led before", len(left), 1)
		})
	}
}

// A folder's files stay below where it is copied to, whatever comes there while they arrive.
func TestScpOfAFolderFollowsNoLinkThatComesAsItRuns(t *testing.T) {
	big := bigPattern(1024*1024 + 64)
	for name, linked := range map[string]string{"the file": "sub/big.bin", "its folder": "sub"} {
		for was, existed := range map[string]bool{"over a file": true, "a new file": false} {
			t.Run(name+", "+was, func(t *testing.T) {
				dir, elsewhere := t.TempDir(), t.TempDir()
				outside, sub := filepath.Join(elsewhere, "big.bin"), filepath.Join(dir, "out", "srv", "sub")
				_ = os.WriteFile(outside, []byte("original"), 0o644)
				_ = os.MkdirAll(sub, 0o755)
				if existed {
					_ = os.WriteFile(filepath.Join(sub, "big.bin"), []byte("before"), 0o644)
				}
				at, to := filepath.Join(dir, "out", "srv", linked), outside
				if linked == "sub" {
					to = elsewhere
				}
				var once sync.Once
				r := run(t, []string{"scp", "-r", "sbx_test1:/srv", "out"}, opts{configDir: dir, routes: routes{
					"GET /v1/sandboxes/sbx_test1/files/list": func(c call) any {
						items := map[string][]any{
							"/":        {map[string]any{"name": "srv", "path": "/srv", "kind": "directory", "size": 0}},
							"/srv":     {map[string]any{"name": "sub", "path": "/srv/sub", "kind": "directory", "size": 0}},
							"/srv/sub": {map[string]any{"name": "big.bin", "path": "/srv/sub/big.bin", "kind": "file", "size": len(big)}},
						}
						path := url.Values(c.Query).Get("path")
						return map[string]any{"path": path, "items": items[path]}
					},
					"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
						if url.Values(c.Query).Get("offset") != "0" {
							once.Do(func() {
								_ = os.Rename(at, filepath.Join(dir, "moved"))
								_ = os.Symlink(to, at)
							})
						}
						return ranged("/srv/sub/big.bin", big)(c)
					},
					"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any { return kantelError(501, "not_supported", "mounts off") },
				}})
				eq(t, "exit", r.Code, 1)
				contains(t, "stderr", r.Stderr, "is a link, which kantel doesn't write through")
				got, _ := os.ReadFile(outside)
				eq(t, "the file outside", string(got), "original")
				left, _ := os.ReadDir(elsewhere)
				eq(t, "files outside", len(left), 1)
				// The folder that was moved is still the user's: nothing is left in it either.
				_ = filepath.WalkDir(dir, func(p string, e fs.DirEntry, err error) error {
					if err == nil && strings.Contains(e.Name(), ".kantel-") {
						t.Errorf("a download left at %s", p)
					}
					return nil
				})
			})
		}
	}
}

// Nothing here ends a write to a pipe nobody reads but leaving it.
func TestCtrlCEndsADownloadThatWaitsOnAPipe(t *testing.T) {
	big := bigPattern(3 * 1024 * 1024)
	for name, reads := range map[string]bool{"nobody opened it": false, "nobody reads on": true} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			pipe := filepath.Join(dir, "pipe")
			if err := syscall.Mkfifo(pipe, 0o600); err != nil {
				t.Skip(err)
			}
			if reads {
				held, err := os.OpenFile(pipe, os.O_RDWR, 0)
				if err != nil {
					t.Fatal(err)
				}
				defer held.Close()
			}
			time.AfterFunc(300*time.Millisecond, func() { _ = syscall.Kill(os.Getpid(), syscall.SIGINT) })
			began := time.Now()
			r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", "pipe"}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files":               ranged("/srv/big.bin", big),
				"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any { return kantelError(501, "not_supported", "mounts off") },
			}})
			eq(t, "exit", r.Code, 130)
			if took := time.Since(began); took > 5*time.Second {
				t.Errorf("took %s", took)
			}
		})
	}
}

func TestCtrlCEndsAnUploadThatWaitsOnAPipe(t *testing.T) {
	// Written -1 is a pipe nobody opened to write.
	for name, written := range map[string]int{"nobody opened it": -1, "nobody writes": 0, "it stops past 1 MiB": maxFile + 1000} {
		t.Run(name, func(t *testing.T) {
			dir, temp := t.TempDir(), t.TempDir()
			t.Setenv("TMPDIR", temp)
			pipe := filepath.Join(dir, "pipe")
			if err := syscall.Mkfifo(pipe, 0o600); err != nil {
				t.Skip(err)
			}
			if written >= 0 {
				held, err := os.OpenFile(pipe, os.O_RDWR, 0)
				if err != nil {
					t.Fatal(err)
				}
				defer held.Close()
				go func() { _, _ = held.Write(make([]byte, written)) }()
			}
			time.AfterFunc(300*time.Millisecond, func() { _ = syscall.Kill(os.Getpid(), syscall.SIGINT) })
			r := run(t, []string{"scp", "pipe", "sbx_test1:/srv/x"}, opts{configDir: dir, routes: routes{
				"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
			}})
			eq(t, "exit", r.Code, 130)
			left, _ := os.ReadDir(temp)
			eq(t, "left behind", len(left), 0)
		})
	}
}

func TestCtrlCWhileADownloadIsPutInPlaceFinishesItAndExits130(t *testing.T) {
	dir := t.TempDir()
	target, big := filepath.Join(dir, "got.bin"), bigPattern(1024*1024)
	_ = os.WriteFile(target, []byte("original"), 0o644)
	f, err := stage(target, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.Write(big)
	var stderr bytes.Buffer
	c := &cli.Context{Ctx: context.Background(), IO: &cli.IO{Stderr: &stderr}}
	err = interruptible(func(c *cli.Context) error {
		_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
		<-c.Ctx.Done()
		return place(f, target, int64(len(big)), throughLinks)
	})(c)
	eq(t, "exit", err, error(cli.ExitCode(130)))
	got, _ := os.ReadFile(target)
	eq(t, "the download", bytes.Equal(got, big), true)
	entries, _ := os.ReadDir(dir)
	eq(t, "files there", len(entries), 1)
}

// A limit on a file's size stands in for a disk that fills: writes past it fail in the same way.
func TestDownloadOverAFileThatRunsOutOfRoom(t *testing.T) {
	signal.Ignore(syscall.SIGXFSZ)
	defer signal.Reset(syscall.SIGXFSZ)
	const mib = 1024 * 1024
	for name, c := range map[string]struct {
		had   int
		whole bool
	}{
		"growing it":           {1 * mib, true},
		"writing what it held": {6 * mib, false},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			target := filepath.Join(dir, "got.bin")
			old := bytes.Repeat([]byte{1}, c.had)
			_ = os.WriteFile(target, old, 0o640)
			big := bigPattern(5 * mib)
			f, err := stage(target, 0o600)
			if err != nil {
				t.Fatal(err)
			}
			_, _ = f.Write(big)
			var was syscall.Rlimit
			_ = syscall.Getrlimit(syscall.RLIMIT_FSIZE, &was)
			_ = syscall.Setrlimit(syscall.RLIMIT_FSIZE, &syscall.Rlimit{Cur: 3 * mib, Max: was.Max})
			err = place(f, target, int64(len(big)), throughLinks)
			_ = syscall.Setrlimit(syscall.RLIMIT_FSIZE, &was)
			if err == nil {
				t.Fatal("placed with no room for it")
			}
			got, _ := os.ReadFile(target)
			eq(t, "the file as it was", bytes.Equal(got, old), c.whole)
			staged, _ := os.ReadFile(f.Name())
			if c.whole {
				eq(t, "the download is gone", len(staged), 0)
				return
			}
			eq(t, "the download is kept", bytes.Equal(staged, big), true)
			contains(t, "error", err.Error(), "The whole download is in "+f.Name())
		})
	}
}

func TestDownloadThatCantBeWrittenHereStopsAndSaysWhy(t *testing.T) {
	if _, err := os.Stat("/dev/full"); err != nil {
		t.Skip("no /dev/full here")
	}
	big := bigPattern(3 * 1024 * 1024)
	stream := func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(big)))
		_, _ = w.Write(big)
	}
	r := run(t, []string{"files", "get", "sbx_test1", "/srv/big.bin", "/dev/full"}, opts{configDir: t.TempDir(), routes: routes{
		"GET /v1/sandboxes/sbx_test1/files": ranged("/srv/big.bin", big),
		"GET /v1/file-urls/kfu_tok":         answeredBy(stream),
		"POST /v1/sandboxes/sbx_test1/files/download-url": func(call) any {
			return map[string]any{"url": signedOrigin + "/v1/file-urls/kfu_tok", "method": "GET", "path": "/srv/big.bin", "expiresAt": time.Now().Add(time.Hour).UnixMilli()}
		},
	}})
	eq(t, "exit", r.Code, 1)
	contains(t, "stderr", r.Stderr, "no space left on device")
	eq(t, "calls", len(r.Calls), 3)
}

func TestFilesGetStopsWhenAFileChangesSize(t *testing.T) {
	dir := t.TempDir()
	size := 1024*1024 + 10
	r := run(t, []string{"files", "get", "sbx_test1", "/srv/log", "log"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			part := bytes.Repeat([]byte{1}, min(1024*1024, size-offset))
			answer := map[string]any{"path": "/srv/log", "encoding": "base64", "content": base64.StdEncoding.EncodeToString(part), "size": size, "offset": offset}
			size += 5
			return answer
		},
	}})
	eq(t, "exit", r.Code, 1)
	contains(t, "stderr", r.Stderr, "changed size")
}

func TestScpReadsWithCommandsFromAnOlderControlPlane(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(1024*1024 + 300)
	window := regexp.MustCompile(`tail -c \+(\d+) .* head -c (\d+)`)
	r := run(t, []string{"scp", "sbx_test1:/srv/big.bin", "got.bin"}, opts{configDir: dir, routes: routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any {
			return map[string]any{"path": "/srv", "items": []any{map[string]any{"name": "big.bin", "path": "/srv/big.bin", "kind": "file", "size": len(big)}}}
		},
		"GET /v1/sandboxes/sbx_test1/files": func(call) any { return kantelError(400, "invalid", "/srv/big.bin is larger than 1 MiB") },
		commands: func(c call) any {
			line, _ := c.Body["command"].(string)
			if strings.HasPrefix(line, "stat ") {
				return command(map[string]any{"stdout": fmt.Sprintf("%d\n", len(big))})
			}
			m := window.FindStringSubmatch(line)
			from, _ := strconv.Atoi(m[1])
			n, _ := strconv.Atoi(m[2])
			from--
			return command(map[string]any{"stdout": base64.StdEncoding.EncodeToString(big[from:min(from+n, len(big))])})
		},
	}})
	eq(t, "exit", r.Code, 0)
	got, _ := os.ReadFile(filepath.Join(dir, "got.bin"))
	eq(t, "same", bytes.Equal(got, big), true)
	n := 0
	for _, c := range r.Calls {
		if strings.HasSuffix(c.Path, "/commands") {
			n++
		}
	}
	eq(t, "commands", n, 4)
}

func TestScpNeedsTheSandboxOnOneSideOnly(t *testing.T) {
	neither := run(t, []string{"scp", "a", "b"}, opts{})
	eq(t, "neither", neither.Code, 2)
	both := run(t, []string{"scp", "sbx_1:a", "sbx_2:b"}, opts{})
	eq(t, "both", both.Code, 2)
	eq(t, "calls", len(both.Calls), 0)
	// A Windows drive is a local path.
	_, ok := parseRemote(`C:\x`)
	eq(t, "drive", ok, false)
}

// A download never writes through a link already in the target, wherever the link goes.
func TestDownloadRefusesALinkInTheTarget(t *testing.T) {
	target := t.TempDir()
	elsewhere := t.TempDir()
	if err := os.Symlink(elsewhere, filepath.Join(target, "cache")); err != nil {
		t.Skip(err)
	}
	if err := noLinkBelow(target, filepath.Join(target, "cache", "authorized_keys")); err == nil {
		t.Error("wrote through a link")
	}
	if err := noLinkBelow(target, filepath.Join(target, "fresh", "file")); err != nil {
		t.Errorf("a new path: %v", err)
	}
}

// partsInto are the routes that take a file of size bytes in parts, putting them in got.
func partsInto(got []byte) routes {
	var mu sync.Mutex
	return routes{
		"GET /v1/sandboxes/sbx_test1/files/list": func(call) any { return map[string]any{"path": "/srv", "items": []any{}} },
		"PUT /v1/sandboxes/sbx_test1/files/parts": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			mu.Lock()
			defer mu.Unlock()
			copy(got[offset:], c.Raw)
			return map[string]any{"path": "/srv/big", "upload": "u", "offset": offset, "size": len(c.Raw)}
		},
		"POST /v1/sandboxes/sbx_test1/files/parts/complete": func(c call) any {
			return map[string]any{"name": "big", "path": "/srv/big", "kind": "file", "size": len(got)}
		},
	}
}

// signedUpload signs an upload URL as Kantel does, saying the mode it was asked for with.
func signedUpload(c call) any {
	signed := map[string]any{"url": signedOrigin + "/v1/file-urls/kfu_secret", "method": "PUT", "path": "/srv/big", "expiresAt": 1}
	if mode, asked := c.Body["mode"]; asked {
		signed["mode"] = mode
	}
	return signed
}

func TestALargeFileGoesUpInOneStream(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(2*1024*1024 + 513)
	_ = os.WriteFile(filepath.Join(dir, "big"), big, 0o644)
	_ = os.WriteFile(filepath.Join(dir, "run"), big, 0o755)
	inParts, streamed := make([]byte, len(big)), []byte(nil)
	rs := partsInto(inParts)
	rs["POST /v1/sandboxes/sbx_test1/files/upload-url"] = signedUpload
	rs["PUT /v1/file-urls/kfu_secret"] = func(c call) any {
		eq(t, "authorization", c.Auth, "")
		streamed = c.Raw
		return map[string]any{"path": "/srv/big", "size": len(c.Raw)}
	}
	r := run(t, []string{"scp", "big", "sbx_test1:/srv/big"}, opts{configDir: dir, routes: rs})
	eq(t, "exit", r.Code, 0)
	eq(t, "streamed", bytes.Equal(streamed, big), true)
	eq(t, "none in parts", inParts[0], byte(0))
	// An executable's mode goes with its URL.
	rs["PUT /v1/file-urls/kfu_secret"] = func(c call) any {
		streamed = c.Raw
		return map[string]any{"path": "/srv/big", "size": len(c.Raw), "mode": "0755"}
	}
	streamed = nil
	r = run(t, []string{"scp", "run", "sbx_test1:/srv/big"}, opts{configDir: dir, routes: rs})
	eq(t, "exit", r.Code, 0)
	eq(t, "an executable, streamed", bytes.Equal(streamed, big), true)
	eq(t, "none in parts", inParts[0], byte(0))
}

// A Kantel from before a URL took a mode ignores it: the executable goes in parts, with its mode, and isn't sent to a
// URL that says no mode.
func TestAnExecutableGoesInPartsWhereItsModeIsntHeeded(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(2*1024*1024 + 37)
	_ = os.WriteFile(filepath.Join(dir, "run"), big, 0o755)
	unheeded := func(call) any { return signedUpload(call{}) }
	for name, c := range map[string]struct {
		sign func(call) any
		sent bool
	}{"by the URL's maker": {unheeded, false}, "by the gateway it is sent to": {signedUpload, true}} {
		t.Run(name, func(t *testing.T) {
			got, sent, mode := make([]byte, len(big)), false, any(nil)
			rs := partsInto(got)
			complete := rs["POST /v1/sandboxes/sbx_test1/files/parts/complete"]
			rs["POST /v1/sandboxes/sbx_test1/files/parts/complete"] = func(c call) any { mode = c.Body["mode"]; return complete(c) }
			rs["POST /v1/sandboxes/sbx_test1/files/upload-url"] = c.sign
			rs["PUT /v1/file-urls/kfu_secret"] = func(c call) any {
				sent = true
				return map[string]any{"path": "/srv/big", "size": len(c.Raw)}
			}
			r := run(t, []string{"scp", "run", "sbx_test1:/srv/big"}, opts{configDir: dir, routes: rs})
			eq(t, "exit", r.Code, 0)
			eq(t, "sent to the URL", sent, c.sent)
			eq(t, "whole, in parts", bytes.Equal(got, big), true)
			eq(t, "mode", mode, any("0755"))
		})
	}
}

func TestAnUploadThatCantStreamGoesInParts(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(2*1024*1024 + 37)
	_ = os.WriteFile(filepath.Join(dir, "big"), big, 0o644)
	for name, c := range map[string]struct{ sign, put func(call) any }{
		"no signed URLs":     {sign: func(call) any { return kantelError(501, "not_supported", "No streams") }},
		"an older Kantel":    {sign: func(call) any { return kantelError(404, "not_found", "No such route") }},
		"too many at once":   {signedUpload, func(call) any { return kantelError(429, "exhausted", "Too many files") }},
		"too long for proxy": {signedUpload, func(call) any { return reply{Status: 413, Text: "<html>Too large</html>"} }},
		"a redirect": {signedUpload, answeredBy(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "https://elsewhere.invalid/", http.StatusTemporaryRedirect)
		})},
		"a connection that broke": {signedUpload, answeredBy(func(http.ResponseWriter, *http.Request) { panic(http.ErrAbortHandler) })},
		"not all of it there":     {signedUpload, func(c call) any { return map[string]any{"path": "/srv/big", "size": len(c.Raw) - 1} }},
	} {
		t.Run(name, func(t *testing.T) {
			got := make([]byte, len(big))
			rs := partsInto(got)
			rs["POST /v1/sandboxes/sbx_test1/files/upload-url"] = c.sign
			rs["PUT /v1/file-urls/kfu_secret"] = c.put
			r := run(t, []string{"scp", "big", "sbx_test1:/srv/big"}, opts{configDir: dir, routes: rs})
			eq(t, "exit", r.Code, 0)
			eq(t, "whole", bytes.Equal(got, big), true)
			notContains(t, "the URL said", r.Stdout+r.Stderr, "kfu_secret")
		})
	}
}

// Refused by its length, or as too many are streaming, a file isn't sent before it goes in parts.
func TestAnUploadRefusedAtOnceSendsNothing(t *testing.T) {
	path := filepath.Join(t.TempDir(), "big")
	big := bigPattern(2 * 1024 * 1024)
	_ = os.WriteFile(path, big, 0o644)
	f, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	was, _ := f.Stat()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusRequestEntityTooLarge) }))
	defer server.Close()
	client := &api.Client{BaseURL: server.URL + "/v1"}
	body := &steadyFile{f: f, size: int64(len(big)), was: was}
	req, _ := signedRequest(t.Context(), client, http.MethodPut, "https://kantel.invalid/v1/file-urls/kfu_1", body)
	req.ContentLength = int64(len(big))
	req.Header.Set("Expect", "100-continue")
	res, err := signedClient(client).Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	eq(t, "status", res.StatusCode, http.StatusRequestEntityTooLarge)
	eq(t, "read of the file", body.at, int64(0))
}

func TestAnUploadOfAFileThatChangesIsNeverWhole(t *testing.T) {
	big := bigPattern(3 * 1024 * 1024)
	for name, change := range map[string]func(path string){
		"written over": func(path string) {
			f, _ := os.OpenFile(path, os.O_WRONLY, 0)
			_, _ = f.WriteAt([]byte("changed"), 10)
			f.Close()
		},
		"cut short": func(path string) { _ = os.Truncate(path, 1024) },
		"added to": func(path string) {
			f, _ := os.OpenFile(path, os.O_WRONLY|os.O_APPEND, 0)
			_, _ = f.WriteString("more")
			f.Close()
		},
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "big")
			_ = os.WriteFile(path, big, 0o644)
			// Told apart from how it was, whatever the clock's step.
			_ = os.Chtimes(path, time.Unix(1, 0), time.Unix(1, 0))
			whole := make(chan bool, 1)
			rs := partsInto(make([]byte, len(big)))
			rs["POST /v1/sandboxes/sbx_test1/files/upload-url"] = func(c call) any { change(path); return signedUpload(c) }
			rs["PUT /v1/file-urls/kfu_secret"] = func(c call) any {
				whole <- len(c.Raw) >= len(big)
				return map[string]any{"path": "/srv/big", "size": len(c.Raw)}
			}
			r := run(t, []string{"scp", "big", "sbx_test1:/srv/big"}, opts{configDir: dir, routes: rs})
			eq(t, "exit", r.Code, 1)
			contains(t, "stderr", r.Stderr, "changed while it was uploaded")
			eq(t, "whole", <-whole, false)
		})
	}
}
