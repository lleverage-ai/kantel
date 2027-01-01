package kantel

import (
	"fmt"
	"net/url"
	"strconv"
	"strings"
	"testing"
)

// rangedOutput answers readCommandOutput from stdout and stderr, by last where the gateway knows it, counting the bytes it
// answers in sent.
func rangedOutput(stdout, stderr string, ended, knowsLast bool, sent *int) func(call) any {
	return func(c call) any {
		q := url.Values(c.Query)
		kept := stdout
		if q.Get("stream") == "stderr" {
			kept = stderr
		}
		if last, err := strconv.Atoi(q.Get("last")); err == nil && knowsLast {
			q = url.Values{"stream": q["stream"], "offset": {fmt.Sprint(max(0, len(kept)-last))}}
		}
		length, err := strconv.Atoi(q.Get("length"))
		if err != nil {
			length = 1 << 20
		}
		offset, _ := strconv.Atoi(q.Get("offset"))
		answer := keptOutput(kept[:min(offset+length, len(kept))], "", ended)(call{Query: url.Values{"offset": {fmt.Sprint(offset)}}})
		answer.(map[string]any)["size"] = len(kept)
		*sent += min(length, len(kept)-offset)
		return answer
	}
}

func TestLastLines(t *testing.T) {
	for _, c := range []struct {
		data string
		n    int64
		want string
		held bool
	}{
		{"a\nb\nc\n", 2, "b\nc\n", true},
		{"a\nb\nc", 2, "b\nc", true},
		{"a\nb\n", 2, "a\nb\n", false},
		{"a\nb\n", 0, "", true},
		{"\n\n", 1, "\n", true},
		{"", 3, "", false},
	} {
		start, held := lastLines([]byte(c.data), c.n)
		if got := c.data[start:]; got != c.want || held != c.held {
			t.Errorf("last %d of %q: %q (held %v), want %q (%v)", c.n, c.data, got, held, c.want, c.held)
		}
	}
}

// What a command still running has written, without waiting: it exits 0, saying on stderr that the command runs on.
func TestLogsNoFollowStops(t *testing.T) {
	var asked []string
	r := run(t, []string{"logs", "sbx_test1", "cmd_1", "--no-follow"}, opts{routes: routes{
		commandFollow: followed(&asked, step{stdout: "one\ntwo\n", stderr: "warn\n"}),
	}})
	eq(t, "exit", r.Code, 0)
	eq(t, "stdout", r.Stdout, "one\ntwo\n")
	eq(t, "stderr", r.Stderr, "warn\nkantel: cmd_1 is still running: kantel attach sbx_test1 cmd_1 follows it\n")
	eq(t, "asked once, for what there is", strings.Join(asked, ", "), "0 0 0")

	// More than one answer holds is all read.
	asked = nil
	large := strings.Repeat("a", 1<<20) + "end\n"
	r = run(t, []string{"attach", "sbx_test1", "cmd_1", "--no-follow"}, opts{routes: routes{commandFollow: followed(&asked, step{stdout: large})}})
	eq(t, "large", len(r.Stdout), len(large))
	eq(t, "looks", len(asked), 2)

	// One that has ended exits as following it does.
	r = run(t, []string{"logs", "sbx_test1", "cmd_1", "--no-follow"}, opts{routes: routes{
		commandFollow: followed(&asked, step{stdout: "done\n", end: map[string]any{"exitCode": 4}}),
	}})
	eq(t, "ended exit", r.Code, 4)
	eq(t, "ended stderr", r.Stderr, "")

	// From a gateway that can't hold a look, and in JSON, its record is read once.
	for _, argv := range [][]string{{"logs", "sbx_test1", "cmd_1", "--no-follow"}, {"logs", "sbx_test1", "cmd_1", "--no-follow", "--json"}} {
		r = run(t, argv, opts{routes: routes{commandOne: func(call) any { return running(map[string]any{"stdout": "one\n"}) }}})
		eq(t, "old exit", r.Code, 0)
		contains(t, "old stdout", r.Stdout, "one")
		eq(t, "old waits", len(r.Slept), 0)
	}
	contains(t, "json", r.Stdout, `"state": "running"`)

	// A killed one whose output hasn't ended isn't waited for.
	r = run(t, []string{"logs", "sbx_test1", "cmd_1", "--no-follow"}, opts{routes: routes{
		commandOne:    func(call) any { return command(map[string]any{"state": "killed", "exitCode": 137}) },
		commandOutput: keptOutput("first\n", "", false),
	}})
	eq(t, "killed exit", r.Code, 137)
	eq(t, "killed stdout", r.Stdout, "first\n")
	eq(t, "killed waits", len(r.Slept), 0)
}

// The last lines of a long output are read from its end, and followed from there.
func TestLogsTailReadsOnlyTheEnd(t *testing.T) {
	var lines strings.Builder
	for i := range 400_000 {
		fmt.Fprintf(&lines, "line %d\n", i)
	}
	stdout := lines.String()
	want := "line 399998\nline 399999\n"
	for _, knowsLast := range []bool{true, false} {
		var asked []string
		sent := 0
		r := run(t, []string{"logs", "sbx_test1", "cmd_1", "--tail", "2"}, opts{routes: routes{
			commandOutput: rangedOutput(stdout, "warn\n", false, knowsLast, &sent),
			commandFollow: followed(&asked, step{stdout: stdout + "next\n", stderr: "warn\n", end: map[string]any{"exitCode": 3}}),
		}})
		eq(t, "exit", r.Code, 3)
		eq(t, "stdout", r.Stdout, want+"next\n")
		eq(t, "stderr", r.Stderr, "warn\n")
		eq(t, "follows on from its end", asked[0], fmt.Sprintf("%d 5 20000", len(stdout)))
		if most := 2*tailFirst + len("warn\n"); sent > most {
			t.Errorf("read %d bytes of %d, want at most %d", sent, len(stdout), most)
		}
	}

	// Lines longer than were first read: more of the end, up to a MiB, then only what is there of them.
	long := strings.Repeat(strings.Repeat("x", 300_000)+"\n", 5)
	sent := 0
	tail := func(n string) string {
		var asked []string
		return run(t, []string{"logs", "sbx_test1", "cmd_1", "--no-follow", "--tail", n}, opts{routes: routes{
			commandOutput: rangedOutput(long, "", true, true, &sent),
			commandFollow: followed(&asked, step{stdout: long, end: map[string]any{"exitCode": 0}}),
		}}).Stdout
	}
	eq(t, "two long lines", len(tail("2")), 2*300_001)
	eq(t, "as many whole lines as a MiB holds", len(tail("5")), 3*300_001)
	eq(t, "none", tail("0"), "")
}

// Where its output can't be read by range, its record's last lines are shown.
func TestLogsTailFromItsRecord(t *testing.T) {
	record := routes{commandOne: func(call) any { return command(map[string]any{"stdout": "a\nb\nc\n", "exitCode": 0}) }}
	r := run(t, []string{"logs", "sbx_test1", "cmd_1", "--tail", "1"}, opts{routes: record})
	eq(t, "before readCommandOutput", r.Stdout, "c\n")
	record[commandOutput] = func(call) any { return kantelError(409, "conflict", "The sandbox is stopped; resume it first") }
	r = run(t, []string{"logs", "sbx_test1", "cmd_1", "--tail", "1"}, opts{routes: record})
	eq(t, "stopped", r.Stdout, "c\n")
	contains(t, "stopped says", r.Stderr, "resume it, then kantel attach sbx_test1 cmd_1")

	r = run(t, []string{"logs", "sbx_test1", "cmd_1", "--tail", "1", "--json"}, opts{})
	eq(t, "json exit", r.Code, 2)
	contains(t, "json", r.Stderr, "leave out --tail")
	r = run(t, []string{"logs", "sbx_test1", "cmd_gone", "--tail", "1"}, opts{})
	eq(t, "no such command", r.Code, 1)
	contains(t, "no such command", r.Stderr, "not_found")
}

// A command given to paste is the one meant, whatever is in the names it is made of.
func TestQuotesTheCommandsItGives(t *testing.T) {
	r := run(t, []string{"snapshot", "save", "sbx_test1", "my app"}, opts{routes: routes{
		"POST /v1/snapshots": func(call) any {
			return map[string]any{"id": "snap_1", "name": "my app", "kind": "saved", "state": "ready", "sandboxId": "sbx_test1", "createdAt": 1}
		},
	}})
	contains(t, "saved", r.Stdout, "kantel new --from 'my app'")
	r = run(t, []string{"snapshot", "files", "snap_1", "/home/user/My Files"}, opts{routes: routes{
		"GET /v1/snapshots/snap_1/files": func(call) any {
			return map[string]any{"path": "/home/user/My Files", "items": []any{}, "nextCursor": "it's"}
		},
	}})
	contains(t, "files", r.Stdout, `More: kantel snapshot files snap_1 '/home/user/My Files' --cursor 'it'\''s'`)
	r = run(t, []string{"events", "--sandbox", "sbx_test1", "--type", "sandbox.error"}, opts{routes: routes{
		"GET /v1/events": func(call) any {
			return map[string]any{"items": []any{map[string]any{"id": "evt_1", "type": "sandbox.error", "createdAt": 1, "data": map[string]any{}}}, "nextCursor": "c2"}
		},
	}})
	contains(t, "events keep their filters", r.Stdout, "More: kantel events --sandbox sbx_test1 --type sandbox.error --cursor c2")
}
