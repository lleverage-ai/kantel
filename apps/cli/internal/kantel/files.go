package kantel

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

const (
	// followRetry is how long follow keeps asking again while Kantel can't be reached, from the start of the first
	// look that failed, before it gives up and says how to follow again.
	followRetry = 120 * time.Second
	// followLook is how long one look at a followed command may take before it counts as Kantel out of reach.
	followLook = 30 * time.Second
	// followHold is how long Kantel is asked to hold a look (followCommand), and followShortHold how long once looks held
	// that long keep being cut off.
	followHold      = 20 * time.Second
	followShortHold = 5 * time.Second
	// followPoll and followQuietPoll are the longest waits between looks Kantel can't hold (a gateway from before
	// followCommand): while output comes, and while none does.
	followPoll      = time.Second
	followQuietPoll = 5 * time.Second
	// execHold is how long Kantel is asked to hold a command's start for its end, so a short one is a single call. A longer
	// one's first output waits for this, so it is no more than a person takes for at once.
	execHold = 500 * time.Millisecond
)

// exitCodeOf is the exit code kantel exits with for a command: its own, 124 when it timed out, 137 when killed.
func exitCodeOf(command *api.Command) int {
	switch {
	case command.State == api.CommandStateTimedOut:
		return 124
	case command.ExitCode != nil:
		return int(*command.ExitCode)
	case command.State == api.CommandStateKilled:
		return 137
	case command.State == api.CommandStateRunning:
		return 0
	}
	return 1
}

// exitWith ends a command with code.
func exitWith(code int) error {
	if code == 0 {
		return nil
	}
	return cli.ExitCode(code)
}

// printOutput puts a finished command's output on our stdout and stderr, and what became of it on stderr.
func printOutput(c *cli.Context, command *api.Command) {
	if command.Stdout != "" {
		fmt.Fprint(c.IO.Stdout, command.Stdout)
	}
	if command.Stderr != "" {
		fmt.Fprint(c.IO.Stderr, command.Stderr)
	}
	if command.Truncated {
		c.Note("kantel: this shows its first 1 MiB of output; kantel attach " + command.SandboxID + " " + command.ID +
			" reads all Kantel kept")
	}
	noteKilled(c, command)
	noteIsolate(c, command, true)
}

// noteIsolate says what an isolate did to a command: stopped it for its time or memory, or found it needs a microVM,
// and (when upgradeHint) what to do about that.
func noteIsolate(c *cli.Context, command *api.Command, upgradeHint bool) {
	if command.Terminated != nil {
		c.Note("kantel: the isolate stopped it: too much " + string(*command.Terminated) + " time")
	}
	if upgradeHint && command.NeedsMicrovm != nil && command.RerunAs == nil {
		c.Note("kantel: " + command.NeedsMicrovm.Command + " needs a microVM. kantel upgrade " + command.SandboxID +
			" turns this isolate into one, its files and settings kept; then run it again")
	}
}

// showCommand is exec --status: the command as JSON, or its state and output so far.
func showCommand(c *cli.Context, raw json.RawMessage, command *api.Command) error {
	if c.JSON {
		c.Out(cli.IndentJSON(raw, command))
		return nil
	}
	code := ""
	if command.ExitCode != nil {
		code = fmt.Sprintf(" %d", *command.ExitCode)
	}
	c.Note(fmt.Sprintf("kantel: %s %s%s: %s", command.ID, command.State, code, command.Command))
	printOutput(c, command)
	return nil
}

func killed(c *cli.Context, raw json.RawMessage, command *api.Command) error {
	c.Emit(raw, command, func() string { return command.ID + " " + string(command.State) })
	if !c.JSON && cliKillDoubt(command) != "" {
		noteKilled(c, command)
	}
	return nil
}

// transient is why a failure to reach Kantel, or Kantel unable to answer for now, may be got past by asking again; ""
// for an answer that won't change.
func transient(err error) string {
	var apiErr *api.Error
	if errors.As(err, &apiErr) {
		if apiErr.Status >= 500 || apiErr.Status == 429 || apiErr.Code == "unavailable" {
			return "Kantel can't answer for now (" + apiErr.Message + ")"
		}
		return ""
	}
	var unreachable *api.UnreachableError
	if errors.As(err, &unreachable) {
		return unreachable.Error()
	}
	return ""
}

// cantHold is whether followCommand was refused for want of it, so the command is looked at with getCommand instead: a
// gateway from before it answers 404, as it does for an unknown command (which getCommand then says), and one with too
// many held already 429.
func cantHold(err error) bool {
	var apiErr *api.Error
	if !errors.As(err, &apiErr) {
		return false
	}
	switch apiErr.Status {
	case 404, 405, 429, 501:
		return true
	}
	return false
}

// followOptions say how follow follows a command.
type followOptions struct {
	// first is the command as its start answered, and raw that answer.
	first *api.Command
	raw   json.RawMessage
	// limitSeconds is its limit, said when it timed out.
	limitSeconds *int64
	// noLimit: it was given none, so one that timed out met a limit of its sandbox's own.
	noLimit bool
	// marker: its stdout is shown up to this, and what follows held back (the pseudo-shell's trailer, shell.go).
	marker string
	// onRerun, when set, is told its sandbox upgraded itself and ran it again, and says so instead of follow.
	onRerun func(*api.Command)
	// quietNeedsMicrovm says nothing of a command that needed a microVM: the caller asks about it.
	quietNeedsMicrovm bool
	// onEnd is given the command it came to, once it ends.
	onEnd func(*api.Command)
	// tail, where it isn't nil, is how many of its last lines each stream is shown from.
	tail *int64
	// once: what there is now is shown, and a command still running is left.
	once bool
}

// follow follows a command by its ID: prints what it writes as it comes, until it ends, and answers its exit code.
// Kantel holds each look until there is more output or the command ends (followCommand). A gateway that can't is looked
// at every second while output comes, slowing to every 5 s while none does, reading the output by range
// (readCommandOutput, output.go), or from the command's record (its first 1 MiB) where it can't. Either way it is all
// Kantel keeps (64 MiB a stream in a microVM on a current kantel-host). Kantel out of reach for a while (a gateway
// restarting, a network blip, this connection reset) is asked again; given up on, it says the command may still be
// running and how to follow it again.
func follow(c *cli.Context, client *api.Client, sandboxID, commandID string, o followOptions) error {
	away := false
	f := &follower{c: c, client: client, sandboxID: sandboxID, commandID: commandID, o: o, raw: o.raw,
		out:  &outputTail{stream: api.CommandStreamStdout, away: &away, once: o.once},
		errs: &outputTail{stream: api.CommandStreamStderr, away: &away, once: o.once}}
	// Its output is read by range (output.go), all Kantel keeps of it; a pseudo-shell's (marker) as text, or from its
	// record, which holds back its trailer.
	if o.marker != "" || wholeRecord(o.first) {
		f.out.record, f.errs.record = true, true
	}
	if o.tail != nil {
		if err := f.last(f.out, c.IO.Stdout, *o.tail); err != nil {
			return err
		}
		if err := f.last(f.errs, c.IO.Stderr, *o.tail); err != nil {
			return err
		}
	}
	command := o.first
	// In JSON, a look is all there is to show of what is there now.
	if (command == nil || command.State == api.CommandStateRunning) && !(o.once && c.JSON) {
		held, err := f.hold()
		if err != nil {
			return err
		}
		if o.once && held != nil && held.State == api.CommandStateRunning {
			// All there is now.
			f.printEnd(held)
			return nil
		}
		command = cmp.Or(held, command)
	}
	if command == nil {
		var err error
		if command, err = f.look(); err != nil {
			return err
		}
	}
	command, err := f.poll(command)
	if err != nil {
		return err
	}
	// Its isolate upgraded itself to a microVM (autoUpgrade) and ran it again there: that one is what it came to.
	if command.RerunAs != nil {
		if o.onRerun != nil {
			o.onRerun(command)
		} else if !c.JSON {
			what := ""
			if command.NeedsMicrovm != nil {
				what = " (" + command.NeedsMicrovm.Command + ")"
			}
			c.Note("kantel: it needed a microVM" + what + "; " + sandboxID + " is one now, and it runs again there as " + *command.RerunAs)
		}
		o.first, o.raw = nil, nil
		return follow(c, client, sandboxID, *command.RerunAs, o)
	}
	if o.onEnd != nil {
		o.onEnd(command)
	}
	f.printEnd(command)
	return exitWith(exitCodeOf(command))
}

// follower is one command being followed (follow).
type follower struct {
	c                    *cli.Context
	client               *api.Client
	sandboxID, commandID string
	o                    followOptions
	// raw is Kantel's answer with the command's record, as last read.
	raw json.RawMessage
	// out and errs are how far its stdout and stderr have been shown.
	out, errs *outputTail
}

// ask is one look, asked again while Kantel is out of reach; an error that is final is answered as it is. A look
// waits for no busy Kantel itself (api.OwnWait): that would leave less of its time than Kantel is asked to hold it.
func (f *follower) ask(once func(ctx context.Context, retry bool) error, final func(error) bool) error {
	c := f.c
	// An outage's time so far: from the start of its first failed look, each look's time and each wait's. (The
	// waits are counted too, as asked for, since a test's sleep returns at once.)
	var outageFrom time.Time
	var waited time.Duration
	backoff := time.Second
	for {
		lookFrom := time.Now()
		elapsed := func() time.Duration {
			from := lookFrom
			if !outageFrom.IsZero() {
				from = outageFrom
			}
			return max(time.Since(from), waited)
		}
		limit := followLook
		if !outageFrom.IsZero() {
			limit = min(followLook, followRetry-elapsed())
		}
		// At least a second: a look with less would end on its deadline before Kantel could answer, and say so
		// rather than why Kantel was out of reach.
		limit = max(limit, time.Second)
		ctx, cancel := context.WithTimeout(c.Ctx, limit)
		err := once(ctx, !outageFrom.IsZero())
		// This look's own deadline, whatever the error it ended with.
		deadline := ctx.Err() != nil
		cancel()
		if err == nil {
			return nil
		}
		if c.Ctx.Err() != nil || (final != nil && final(err)) {
			return err
		}
		why := transient(err)
		if deadline {
			why = fmt.Sprintf("Kantel didn't answer within %d s", int(math.Round(limit.Seconds())))
		}
		if why == "" {
			return err
		}
		if outageFrom.IsZero() {
			outageFrom = lookFrom
			if !c.JSON {
				c.Note("kantel: " + why + "; trying again")
			}
		}
		// A Kantel that says when to come back isn't asked sooner.
		var apiErr *api.Error
		asked := time.Duration(0)
		if errors.As(err, &apiErr) {
			asked = apiErr.RetryAfter
		}
		left := followRetry - elapsed()
		if left <= 0 || asked > left {
			return cli.Fail(why + "; " + f.commandID + " may still be running: " + attachTo(f.sandboxID, f.commandID))
		}
		pause := max(min(backoff, left), api.Spread(asked))
		if err := sleep(c, pause); err != nil {
			return err
		}
		waited += pause
		backoff = min(backoff*2, 10*time.Second)
	}
}

// look reads the command's record.
func (f *follower) look() (*api.Command, error) {
	var command *api.Command
	err := f.ask(func(ctx context.Context, _ bool) error {
		var answer json.RawMessage
		got, err := f.client.GetCommand(ctx, f.sandboxID, f.commandID, api.Raw(&answer), api.OwnWait())
		if err == nil {
			command, f.raw = got, answer
		}
		return err
	}, nil)
	return command, err
}

// hold follows it with looks Kantel holds, to its end, or with once to what there is now; nil where Kantel can't hold
// them.
func (f *follower) hold() (*api.Command, error) {
	c, out, errs := f.c, f.out, f.errs
	// Looks held long that were cut off after a while with no answer, as by a proxy that allows a request less.
	cutOff := 0
	for {
		var from time.Time
		var answer *api.CommandFollow
		err := f.ask(func(ctx context.Context, retry bool) error {
			from = time.Now()
			wait := followHold
			if f.o.once {
				wait = 0
			} else if retry || cutOff > 1 {
				wait = followShortHold
			}
			query := &api.FollowCommandQuery{WaitMs: api.Ptr(wait.Milliseconds())}
			// In JSON, only its end is waited for: its record is printed then.
			if !c.JSON {
				query.StdoutOffset, query.StderrOffset = api.Ptr(int64(out.read)), api.Ptr(int64(errs.read))
			}
			got, err := f.client.FollowCommand(ctx, f.sandboxID, f.commandID, query, api.OwnWait())
			if err != nil && wait == followHold && time.Since(from) > followShortHold {
				cutOff++
			}
			answer = got
			return err
		}, cantHold)
		if err != nil {
			if cantHold(err) {
				return nil, nil
			}
			return nil, err
		}
		more := out.take(c.IO.Stdout, answer.Stdout)
		more = errs.take(c.IO.Stderr, answer.Stderr) || more
		if f.o.marker != "" {
			f.showText(string(out.text), string(errs.text))
		}
		if answer.Command.State == api.CommandStateRunning {
			if f.o.once && caughtUp(answer.Stdout, out) && caughtUp(answer.Stderr, errs) {
				return f.now(answer)
			}
			// Answered early with nothing new (a gateway closing): not asked again at once.
			if !more && time.Since(from) < followPoll {
				if err := sleep(c, followPoll); err != nil {
					return nil, err
				}
			}
			continue
		}
		// A killed one's own record, as what was shown of its stderr isn't kept: a kill that failed says there what to do.
		if c.JSON || (out.ended && errs.ended && answer.Command.State == api.CommandStateKilled) {
			return f.look()
		}
		if out.ended && errs.ended {
			return commandOf(answer.Command, string(out.text), string(errs.text)), nil
		}
		// More of it than one answer holds; else some of it can't be read this way, and is read as poll does.
		if !more {
			return f.look()
		}
	}
}

// now shows what hold kept of a running command's output as text, and answers the command. A stream its look left out, none
// of which was read, couldn't be read from its host, or has nothing yet, which a gateway from before it said so leaves out
// too: it is read by range, which says why it can't be, and then what its record has of it is shown.
func (f *follower) now(answer *api.CommandFollow) (*api.Command, error) {
	out, errs := f.out, f.errs
	noOut, noErrs := answer.Stdout == nil && out.unread(), answer.Stderr == nil && errs.unread()
	if noOut {
		out.more(f.c, f.client, f.sandboxID, f.commandID, f.c.IO.Stdout, false)
	}
	if noErrs {
		// The same host, not asked again where it couldn't answer.
		errs.record = errs.record || noOut && out.record
		errs.more(f.c, f.client, f.sandboxID, f.commandID, f.c.IO.Stderr, false)
	}
	command, stdout, stderr := commandOf(answer.Command, "", ""), string(out.text), string(errs.text)
	if noOut && out.record || noErrs && errs.record {
		record, err := f.look()
		// One that has ended since is read as any that has (poll).
		if err != nil || record.State != api.CommandStateRunning {
			return record, err
		}
		command = record
		if noOut {
			stdout = record.Stdout
		}
		if noErrs {
			stderr = record.Stderr
		}
	}
	f.showText(stdout, stderr)
	return command, nil
}

// caughtUp is whether a look's part of a stream, or none as it had nothing new, is all there was of it.
func caughtUp(part *api.CommandOutput, t *outputTail) bool {
	return part == nil || int64(t.read) >= part.Size
}

// poll follows it from command, its record as last read, with looks Kantel doesn't hold, to its end, or with once to what
// there is now.
func (f *follower) poll(command *api.Command) (*api.Command, error) {
	c, out, errs := f.c, f.out, f.errs
	// Soon after its start, so a short command's end comes quickly, then less and less often.
	wait := 100 * time.Millisecond
	for {
		shown := out.shown + errs.shown
		ended := command.State != api.CommandStateRunning
		if !c.JSON {
			out.more(c, f.client, f.sandboxID, command.ID, c.IO.Stdout, ended)
			errs.more(c, f.client, f.sandboxID, command.ID, c.IO.Stderr, ended)
			f.showText(command.Stdout, command.Stderr)
		}
		if ended || f.o.once {
			return command, nil
		}
		if out.shown+errs.shown > shown {
			wait = min(wait, followPoll)
		}
		if err := sleep(c, wait); err != nil {
			return nil, err
		}
		wait = min(wait*2, followQuietPoll)
		var err error
		if command, err = f.look(); err != nil {
			return nil, err
		}
	}
}

// showText prints what is new of its output as text, where that is what it is shown from, up to the marker.
func (f *follower) showText(stdout, stderr string) {
	end := len(stdout)
	if f.o.marker != "" {
		end = shownLength(stdout, f.o.marker)
	}
	f.out.fromRecord(f.c.IO.Stdout, stdout, end)
	f.errs.fromRecord(f.c.IO.Stderr, stderr, len(stderr))
}

// printEnd prints what became of the command: its record as JSON, or on stderr what its output doesn't say itself.
func (f *follower) printEnd(command *api.Command) {
	c := f.c
	if c.JSON {
		c.Out(cli.IndentJSON(f.raw, command))
		return
	}
	if note := cutNote(command, f.out, f.errs); note != "" {
		c.Note(note)
	}
	if command.State == api.CommandStateRunning {
		c.Note("kantel: " + command.ID + " is still running: " + attachTo(f.sandboxID, f.commandID) + " follows it")
		return
	}
	if command.State == api.CommandStateTimedOut {
		after := ""
		if f.o.limitSeconds != nil {
			after = fmt.Sprintf(" after %d s", *f.o.limitSeconds)
		}
		note := "kantel: the command timed out" + after + " and was killed"
		if f.o.noLimit {
			note += ": an isolate, or a host with an old kantel-host, has a limit of its own. kantel exec --timeout <seconds> " +
				"allows it longer, up to 600"
		}
		c.Note(note)
	}
	noteKilled(c, command)
	noteIsolate(c, command, !f.o.quietNeedsMicrovm)
}

// wholeRecord is whether a command's record holds all it wrote, as its bytes: it ended by itself or at its limit (a
// kill's output may still be coming), nothing was cut, and no U+FFFD may stand for bytes that weren't UTF-8.
func wholeRecord(command *api.Command) bool {
	return command != nil && (command.State == api.CommandStateExited || command.State == api.CommandStateTimedOut) &&
		!command.Truncated && !strings.ContainsRune(command.Stdout+command.Stderr, utf8.RuneError)
}

// commandOf is a command as its last held look gave it, with the text of its output where that was kept.
func commandOf(s api.CommandStatus, stdout, stderr string) *api.Command {
	return &api.Command{Command: s.Command, Cwd: s.Cwd, DurationMs: s.DurationMs, EndedAt: s.EndedAt, ExitCode: s.ExitCode,
		ID: s.ID, MayBeRunning: s.MayBeRunning, NeedsMicrovm: s.NeedsMicrovm, RerunAs: s.RerunAs, RerunOf: s.RerunOf, SandboxID: s.SandboxID,
		StartedAt: s.StartedAt, State: s.State, Terminated: s.Terminated, Stdout: stdout, Stderr: stderr}
}

// fileTable is a directory's listing: its kind, size, age and name, a directory's with a slash.
func fileTable(c *cli.Context, list *api.FileList) string {
	if len(list.Items) == 0 {
		return list.Path + " is empty."
	}
	var rows [][]string
	for _, e := range list.Items {
		kind, size, modified, name := "file", "", "", e.Name
		switch e.Kind {
		case api.FileEntryKindDirectory:
			kind, name = "dir", e.Name+"/"
		case api.FileEntryKindSymlink:
			kind = "link"
		case api.FileEntryKindFile:
			size = cli.Bytes(float64(e.Size))
		}
		if e.ModifiedAt != nil {
			modified = cli.Ago(*e.ModifiedAt, now(c))
		}
		rows = append(rows, []string{kind, size, modified, name})
	}
	return cli.Table(c.Style, []string{"KIND", "SIZE", "MODIFIED", "NAME"}, rows)
}

func fileCount(n int) string {
	if n == 1 {
		return "1 file"
	}
	return fmt.Sprintf("%d files", n)
}

// noteSkipped names on stderr what push or sync left out, and how to send it.
func noteSkipped(c *cli.Context, left []skipped) {
	byDefault := false
	for _, s := range left {
		c.Note("kantel: left out " + s.Path + " (" + s.Why + ")")
		byDefault = byDefault || s.ByDefault
	}
	if byDefault && !c.JSON {
		c.Note("kantel: --no-default-excludes sends credentials, sign-ins and .env files too")
	}
}

// logPath names a copied file on stderr, unless --json.
func logPath(c *cli.Context) func(string) {
	return func(p string) {
		if !c.JSON {
			c.Note(p)
		}
	}
}

// shortLine is a command line cut to fit a table's row.
func shortLine(line string) string {
	if utf8.RuneCountInString(line) > 60 {
		return string([]rune(line)[:59]) + "…"
	}
	return line
}

// outputFlags are how much of a command's output logs and attach print.
var outputFlags = []cli.Flag{
	{Name: "no-follow", Type: cli.Bool, Description: "Print what there is now and stop"},
	{Name: "tail", Type: cli.String, Value: "<n>", Description: "Start from the last n lines of its stdout, and of its stderr (at most 1 MiB of each)"},
}

const outputFlagsDetails = "--no-follow exits with the code of a command that has ended, and 0 for one still running, which it says on\n" +
	"stderr. For a script, --no-follow --json has its state and exitCode."

func outputOptions(c *cli.Context) (followOptions, error) {
	tail, err := Whole(c, "tail", 0)
	if err == nil && tail != nil && c.JSON {
		err = cli.Usage("--json prints the command's whole record: leave out --tail")
	}
	return followOptions{tail: tail, once: c.Bool("no-follow")}, err
}

var commandArgs = []cli.Arg{{Name: "sandbox"}, {Name: "command"}}

func commandsAndFiles() cli.Section {
	return cli.Section{Title: "Commands and files", Commands: []*cli.Command{
		execCommand(),
		{
			Name:    "attach",
			Summary: "Follow a detached command's output until it ends, and exit with its code",
			Args:    commandArgs,
			Flags:   outputFlags,
			Details: "Ctrl-C stops following; the command carries on. Its output from the start, or its last lines with --tail, is\n" +
				"printed first.\n\n" + outputFlagsDetails,
			Run: func(c *cli.Context) error {
				o, err := outputOptions(c)
				if err != nil {
					return err
				}
				client, err := Client(c)
				if err != nil {
					return err
				}
				return follow(c, client, c.Arg(0), c.Arg(1), o)
			},
		},
		{
			Name:    "logs",
			Summary: "A command's output, the newest one's by default, following it while it runs",
			Args:    []cli.Arg{{Name: "sandbox"}, {Name: "command", Optional: true}},
			Flags:   outputFlags,
			Details: "kantel ps lists a sandbox's commands. As kantel attach does, it prints the output from the start and exits with the\n" +
				"command's code; Ctrl-C stops following, and the command carries on.\n\n" + outputFlagsDetails,
			Examples: []cli.Example{
				{What: "What the newest command has written, and what it writes next", Line: "kantel logs sbx_4kq9x2mt"},
				{What: "Its last 50 lines, without waiting for more", Line: "kantel logs sbx_4kq9x2mt --tail 50 --no-follow"},
				{What: "An earlier one's", Line: "kantel logs sbx_4kq9x2mt cmd_9a8b7c"},
			},
			Run: func(c *cli.Context) error {
				id := c.Arg(0)
				o, err := outputOptions(c)
				if err != nil {
					return err
				}
				client, err := Client(c)
				if err != nil {
					return err
				}
				if command, ok := c.Optional(1); ok {
					return follow(c, client, id, command, o)
				}
				page, err := client.ListCommands(c.Ctx, id, &api.ListCommandsQuery{Limit: intp(1), OutputBytes: intp(0)})
				if err != nil {
					return err
				}
				if len(page.Items) == 0 {
					return &cli.Error{Message: id + " has run no commands yet", Code: "not_found",
						Hint: "Run one with: kantel exec " + id + " -- <command>", Exit: cli.ExitFailed}
				}
				newest := page.Items[0]
				if !c.JSON {
					c.Note("kantel: " + newest.ID + ": " + shortLine(newest.Command))
				}
				return follow(c, client, id, newest.ID, o)
			},
		},
		{
			Name:    "ps",
			Summary: "A sandbox's commands, newest first, running ones included",
			Args:    SandboxArg,
			Flags:   []cli.Flag{cursorFlag},
			Run: func(c *cli.Context) error {
				id := c.Arg(0)
				client, err := Client(c)
				if err != nil {
					return err
				}
				var raw json.RawMessage
				query := &api.ListCommandsQuery{Cursor: StrPtr(c, "cursor")}
				if !c.JSON {
					// The table has none of their output.
					query.OutputBytes = intp(0)
				}
				page, err := client.ListCommands(c.Ctx, id, query, api.Raw(&raw))
				if err != nil {
					return err
				}
				if c.JSON && slices.ContainsFunc(page.Items, func(command api.Command) bool {
					return command.OutputCut != nil && *command.OutputCut
				}) {
					c.Note("kantel: where outputCut is true, stdout and stderr are only their ends; kantel attach " + id + " <command> prints them whole")
				}
				c.Emit(raw, page, func() string {
					if len(page.Items) == 0 {
						return "No commands yet."
					}
					var rows [][]string
					for _, command := range page.Items {
						state := string(command.State)
						if command.ExitCode != nil {
							state = fmt.Sprintf("%s %d", command.State, *command.ExitCode)
						}
						if mayBeRunning(&command) {
							state += " (may still be running)"
						}
						took := ""
						if command.DurationMs != nil {
							took = cli.Duration(float64(*command.DurationMs) / 1000)
						}
						rows = append(rows, []string{command.ID, c.Style.State(state), cli.Ago(command.StartedAt, now(c)), took, shortLine(command.Command)})
					}
					return cli.Table(c.Style, []string{"ID", "STATE", "STARTED", "TOOK", "COMMAND"}, rows) +
						More(page.NextCursor, "kantel ps "+id)
				})
				return nil
			},
		},
		{
			Name:    "kill",
			Summary: "Stop a running command, and everything it started",
			Args:    commandArgs,
			Run: func(c *cli.Context) error {
				client, err := Client(c)
				if err != nil {
					return err
				}
				var raw json.RawMessage
				command, err := client.KillCommand(c.Ctx, c.Arg(0), c.Arg(1), api.Raw(&raw))
				if err != nil {
					return err
				}
				return killed(c, raw, command)
			},
		},
		{
			Name:    "files ls",
			Summary: "List a directory in a sandbox",
			Args:    []cli.Arg{{Name: "sandbox"}, {Name: "path", Optional: true}},
			Flags:   []cli.Flag{cursorFlag},
			Run: func(c *cli.Context) error {
				id := c.Arg(0)
				client, err := Client(c)
				if err != nil {
					return err
				}
				query := &api.ListFilesQuery{Cursor: StrPtr(c, "cursor")}
				if p, ok := c.Optional(1); ok {
					query.Path = &p
				}
				var raw json.RawMessage
				list, err := client.ListFiles(c.Ctx, id, query, api.Raw(&raw))
				if err != nil {
					return err
				}
				c.Emit(raw, list, func() string {
					return fileTable(c, list) + More(list.NextCursor, "kantel files ls "+id+" "+list.Path)
				})
				return nil
			},
		},
		{
			Name:    "files cat",
			Summary: "Print a file from a sandbox",
			Args:    []cli.Arg{{Name: "sandbox"}, {Name: "path"}},
			Run: func(c *cli.Context) error {
				client, err := Client(c)
				if err != nil {
					return err
				}
				if c.JSON {
					p := c.Arg(1)
					var raw json.RawMessage
					file, err := client.ReadFile(c.Ctx, c.Arg(0), &api.ReadFileQuery{Path: &p}, api.Raw(&raw))
					if err != nil {
						return err
					}
					c.Out(cli.IndentJSON(raw, file))
					return nil
				}
				return copyRemote(c.Ctx, client, c.Arg(0), c.Arg(1), c.IO.Stdout)
			},
		},
		{
			Name:    "files put",
			Summary: "Copy a local file (up to 1 MiB) into a sandbox",
			Args:    []cli.Arg{{Name: "sandbox"}, {Name: "local"}, {Name: "remote"}},
			Details: "A local path of - reads stdin. A binary file is sent as base64; an executable keeps its mode. kantel scp\n" +
				"copies a bigger file.",
			Run: func(c *cli.Context) error {
				local := c.Arg(1)
				p := resolvePath(c.IO.Cwd, local)
				var content []byte
				var err error
				if local == "-" {
					content, err = io.ReadAll(c.IO.Stdin)
				} else {
					content, err = os.ReadFile(p)
				}
				if err != nil {
					return err
				}
				if len(content) > maxFile {
					what, from := local, ShellQuote(local)
					if local == "-" {
						what, from = "stdin", "<file>"
					}
					return cli.Fail(what + " is over 1 MiB, the most files put sends. For a file of any size: kantel scp " + from + " " +
						ShellQuote(c.Arg(0)+":"+c.Arg(2)))
				}
				mode := ""
				if local != "-" {
					if mode, err = executableMode(p); err != nil {
						return err
					}
				}
				client, err := Client(c)
				if err != nil {
					return err
				}
				var raw json.RawMessage
				entry, err := client.WriteFile(c.Ctx, c.Arg(0), writeBody(c.Arg(2), content, mode), api.Raw(&raw))
				if err != nil {
					return err
				}
				c.Emit(raw, entry, func() string {
					return "Wrote " + entry.Path + " (" + cli.Bytes(float64(entry.Size)) + ")."
				})
				return nil
			},
		},
		{
			Name:    "files get",
			Summary: "Copy a file out of a sandbox",
			Args:    []cli.Arg{{Name: "sandbox"}, {Name: "remote"}, {Name: "local", Optional: true}},
			Details: "The local path defaults to the file's name here; - writes it to stdout.",
			Examples: []cli.Example{
				{What: "Print a file", Line: "kantel files get sbx_4kq9x2mt /home/user/app/out.log -"},
				{What: "Copy one here", Line: "kantel files get sbx_4kq9x2mt /home/user/app/report.json"},
			},
			Run: interruptible(func(c *cli.Context) error {
				remote := c.Arg(1)
				local, hasLocal := c.Optional(2)
				client, err := Client(c)
				if err != nil {
					return err
				}
				if local == "-" {
					return copyRemote(c.Ctx, client, c.Arg(0), remote, c.IO.Stdout)
				}
				filePath, target, size, err := downloadToFile(c.Ctx, client, c.Arg(0), remote, false, func(filePath string) (string, error) {
					name := filePath
					if name == "" {
						name = remote
					}
					name = baseName(name)
					if !hasLocal && name == "" {
						return "", cli.Usage("give a local path to write it to")
					}
					into := local
					if !hasLocal {
						into = name
					}
					target := resolvePath(c.IO.Cwd, into)
					if isDirectory(target) {
						target = filepath.Join(target, name)
					}
					return target, nil
				}, throughLinks)
				if err != nil {
					return err
				}
				written := struct {
					Path   string `json:"path"`
					Remote string `json:"remote"`
					Size   int64  `json:"size"`
				}{target, filePath, size}
				c.Emit(nil, written, func() string {
					return "Wrote " + target + " (" + cli.Bytes(float64(size)) + ")."
				})
				return nil
			}),
		},
		{
			Name:    "files rm",
			Summary: "Delete a file, or with -r a directory and everything in it",
			Args:    []cli.Arg{{Name: "sandbox"}, {Name: "path"}},
			Flags:   []cli.Flag{{Name: "recursive", Type: cli.Bool, Short: "r", Description: "Delete a directory and everything in it"}},
			Run: func(c *cli.Context) error {
				p := c.Arg(1)
				client, err := Client(c)
				if err != nil {
					return err
				}
				if !c.Bool("recursive") {
					// As the files API has it, app/.. is where it starts from, and .. what holds that.
					named := path.Clean(p)
					isDir := named == "." || path.Base(named) == ".."
					missing := false
					if !isDir {
						entry, err := remoteEntry(c.Ctx, client, c.Arg(0), named)
						if err != nil {
							return err
						}
						missing, isDir = entry.Kind == "", entry.Kind == api.FileEntryKindDirectory
					}
					if isDir {
						return cli.Usage(p + " is a directory: add -r to delete it and everything in it")
					}
					if missing {
						c.Emit(nil, map[string]any{"deleted": nil}, func() string { return "There was nothing at " + p + "." })
						return nil
					}
				}
				if err := client.DeleteFile(c.Ctx, c.Arg(0), &api.DeleteFileQuery{Path: &p}); err != nil {
					return err
				}
				c.Emit(nil, map[string]string{"deleted": p}, func() string { return "Deleted " + p + "." })
				return nil
			},
		},
		scpCommand(),
		pushCommand(),
		syncCommand(),
	}}
}

func execCommand() *cli.Command {
	return &cli.Command{
		Name:    "exec",
		Summary: "Run a command in a sandbox, with its output and exit code",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "command", Optional: true, Variadic: true}},
		Rest:    "command…",
		Usage:   "exec <sandbox> [flags] -- <command…>",
		Flags: []cli.Flag{
			{Name: "cwd", Type: cli.String, Value: "<dir>", Description: "Run it here (default the sandbox user's home)"},
			{Name: "env", Type: cli.String, Multiple: true, Value: "<K=V>", Description: "An environment variable; repeat it"},
			{Name: "timeout", Type: cli.String, Value: "<seconds>",
				Description: "Kill it after this long, at most 600; default no limit (an isolate stops one after 30 s unless this says longer)"},
			{Name: "detach", Type: cli.Bool, Short: "d",
				Description: "Start it and print its ID at once, with no time limit unless --timeout gives one"},
			{Name: "attach", Type: cli.String, Value: "<command>", Description: "Follow a detached command's output to its end"},
			{Name: "status", Type: cli.String, Value: "<command>", Description: "Show a command: its state and output so far"},
			{Name: "kill", Type: cli.String, Value: "<command>", Description: "Stop a detached command"},
			{Name: "stdin", Type: cli.Bool, Description: "Give the command our stdin, read to its end first: UTF-8 text only (kantel scp copies any file in)"},
		},
		Details: "One word is a shell command line: kantel exec <sandbox> 'make && make test'. Several are a command and its\n" +
			"arguments, quoted for the shell; put them after -- when they have flags of their own:\n" +
			"kantel exec <sandbox> -- ls -la. Its stdout and stderr come out on ours, and kantel exits with its exit\n" +
			"code (124 when it timed out). Its output comes as it is written, and kantel follows it on through a\n" +
			"reconnect; if it can't reach Kantel for two minutes it prints the command's ID and how to attach.\n" +
			"Ctrl+C ends the command in the sandbox too, as does closing the terminal. If kantel can't say so (this\n" +
			"computer sleeps or loses its connection), the command runs on until it ends or its sandbox stops: kantel\n" +
			"ps <sandbox> lists it, and kantel kill ends it.\n" +
			"A server or a job to leave running: --detach, then kantel attach <sandbox> <command>.",
		Examples: []cli.Example{
			{What: "Run a shell command line", Line: "kantel exec sbx_4kq9x2mt 'cd my-app && npm test'"},
			{What: "A command with flags of its own, after --", Line: "kantel exec sbx_4kq9x2mt --cwd my-app -- npm run lint -- --fix"},
			{What: "A dev server, left running; attach follows it", Line: "kantel exec sbx_4kq9x2mt -d -- npm run dev"},
			{What: "Tests that may hang, killed after five minutes", Line: "kantel exec sbx_4kq9x2mt --timeout 300 -- npm test"},
		},
		Run: runExec,
	}
}

func runExec(c *cli.Context) error {
	sandboxID := c.Arg(0)
	client, err := Client(c)
	if err != nil {
		return err
	}
	if attach, ok := c.Str("attach"); ok {
		return follow(c, client, sandboxID, attach, followOptions{})
	}
	if status, ok := c.Str("status"); ok {
		var raw json.RawMessage
		command, err := client.GetCommand(c.Ctx, sandboxID, status, api.Raw(&raw))
		if err != nil {
			return err
		}
		return showCommand(c, raw, command)
	}
	if kill, ok := c.Str("kill"); ok {
		var raw json.RawMessage
		command, err := client.KillCommand(c.Ctx, sandboxID, kill, api.Raw(&raw))
		if err != nil {
			return err
		}
		return killed(c, raw, command)
	}
	words := c.Args[1:]
	if c.Parsed.HasRest {
		words = c.Rest
	}
	if len(words) == 0 {
		return cli.Usage("give the command: kantel exec <sandbox> -- <command…>")
	}
	seconds, err := Whole(c, "timeout", 0)
	if err != nil {
		return err
	}
	body := api.RunCommandBody{Command: CommandLine(words), Cwd: StrPtr(c, "cwd")}
	if body.Env, err = Pairs(c.List("env"), "--env"); err != nil {
		return err
	}
	// --timeout 0 is no limit, as is leaving it out.
	if seconds != nil && *seconds > 0 {
		body.TimeoutMs = api.Ptr(*seconds * 1000)
	}
	if c.Bool("stdin") {
		input, err := io.ReadAll(c.IO.Stdin)
		if err != nil {
			return err
		}
		// The API takes it as text, so any other byte would reach the command changed.
		if !utf8.Valid(input) {
			return cli.Usage("what is on stdin isn't UTF-8 text, all that --stdin can send: copy it in as a file with kantel scp, " +
				"and have the command read that")
		}
		body.Stdin = api.Ptr(string(input))
	}
	if !c.Bool("detach") {
		return runFollowed(c, client, sandboxID, body, nil)
	}
	result, raw, err := startDetached(c, client, sandboxID, body)
	if err != nil {
		return err
	}
	if c.JSON {
		c.Out(cli.IndentJSON(raw, result))
		return exitWith(exitCodeOf(result))
	}
	if result.State == api.CommandStateRunning {
		c.Out(result.ID)
		c.Note(fmt.Sprintf("kantel: started %s. Follow it: kantel attach %s %s; stop it: kantel kill %s %s",
			result.ID, sandboxID, result.ID, sandboxID, result.ID))
		return nil
	}
	printOutput(c, result)
	if result.State == api.CommandStateTimedOut {
		after := ""
		if seconds != nil {
			after = fmt.Sprintf(" after %d s", *seconds)
		}
		c.Note("kantel: the command timed out" + after + " and was killed")
	}
	return exitWith(exitCodeOf(result))
}

// startDetached starts a command that outlives this connection: its ID is what follows or ends it.
func startDetached(c *cli.Context, client *api.Client, sandboxID string, body api.RunCommandBody) (*api.Command, json.RawMessage, error) {
	body.Detached = api.Ptr(true)
	var raw json.RawMessage
	result, err := client.RunCommand(c.Ctx, sandboxID, body, api.Raw(&raw))
	if why := transient(err); why != "" {
		// Sent, and retried under its key, with no answer: whether it started is unknown, and its ID with it.
		err = cli.Fail(why + "; it may have started: kantel ps " + sandboxID + " lists it")
	}
	return result, raw, err
}

// runFollowed runs a command as one here: with its output as it is written, and its exit code. It is started detached, so
// a reconnect or a reset connection on the way loses neither it nor its ID; and as it may have no limit, what ends kantel
// ends it too: Ctrl+C, a termination signal, its terminal closing, or its output's reader going away (| head).
func runFollowed(c *cli.Context, client *api.Client, sandboxID string, body api.RunCommandBody, onRerun func(*api.Command)) error {
	whole, stdout, stderr := c.Ctx, c.IO.Stdout, c.IO.Stderr
	following, stop := context.WithCancel(whole)
	signals := make(chan os.Signal, 1)
	for _, s := range []os.Signal{os.Interrupt, syscall.SIGTERM, syscall.SIGHUP} {
		// One ignored from the start stays so, as nohup has SIGHUP.
		if !signal.Ignored(s) {
			signal.Notify(signals, s)
		}
	}
	// SIGPIPE itself won't do for the reader's going: a connection to Kantel that closes sends it too.
	signal.Ignore(syscall.SIGPIPE)
	gone := func() {
		select {
		case signals <- syscall.SIGPIPE:
		default:
		}
	}
	c.Ctx, c.IO.Stdout, c.IO.Stderr = following, &pipeWriter{stdout, gone}, &pipeWriter{stderr, gone}
	defer func() {
		signal.Stop(signals)
		signal.Reset(syscall.SIGPIPE)
		c.Ctx, c.IO.Stdout, c.IO.Stderr = whole, stdout, stderr
	}()

	started, listening := make(chan string, 1), make(chan struct{})
	var by syscall.Signal
	go func() {
		defer close(listening)
		select {
		case s := <-signals:
			by, _ = s.(syscall.Signal)
		case <-following.Done():
			return
		}
		if by == syscall.SIGINT {
			// The second ends kantel at once.
			signal.Reset(os.Interrupt)
			c.Note("kantel: ending the command. Press Ctrl+C again to leave it running")
		}
		select {
		case id := <-started:
			endCommand(c, client, sandboxID, id)
			stop()
		case <-following.Done():
		}
	}()
	// A short one is a single call.
	body.WaitMs = api.Ptr(execHold.Milliseconds())
	first, raw, err := startDetached(c, client, sandboxID, body)
	if err == nil {
		started <- first.ID
		o := followOptions{first: first, raw: raw, noLimit: body.TimeoutMs == nil, onRerun: onRerun}
		if body.TimeoutMs != nil {
			o.limitSeconds = api.Ptr(*body.TimeoutMs / 1000)
		}
		err = follow(c, client, sandboxID, first.ID, o)
	}
	stop()
	<-listening
	if by != 0 {
		if first == nil {
			c.Note("kantel: " + err.Error())
		}
		return cli.ExitCode(128 + int(by))
	}
	return err
}

// endCommand kills a command kantel is to stop following, and says when it may run on.
func endCommand(c *cli.Context, client *api.Client, sandboxID, commandID string) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(c.Ctx), followLook)
	defer cancel()
	killed, err := client.KillCommand(ctx, sandboxID, commandID)
	if err != nil {
		c.Note("kantel: couldn't end the command (" + err.Error() + "): kantel kill " + sandboxID + " " + commandID + " tries again")
	} else if cliKillDoubt(killed) != "" {
		noteKilled(c, killed)
	}
}

// pipeWriter is an output whose reader may go away, which gone is then told.
type pipeWriter struct {
	io.Writer
	gone func()
}

func (w *pipeWriter) Write(p []byte) (int, error) {
	n, err := w.Writer.Write(p)
	if err != nil {
		w.gone()
	}
	return n, err
}

func scpCommand() *cli.Command {
	return &cli.Command{
		Name:    "scp",
		Summary: "Copy files to or from a sandbox: <sandbox>:<path> names a path in it",
		Args:    []cli.Arg{{Name: "from"}, {Name: "to"}},
		Flags:   []cli.Flag{{Name: "recursive", Type: cli.Bool, Short: "r", Description: "Copy a directory and everything in it"}},
		Details: "  kantel scp ./report.txt sbx_123:/home/user/      upload a file into a directory\n" +
			"  kantel scp sbx_123:out.zip .                      download one (relative paths are under a microVM's /home/user, an isolate's /workspace)\n" +
			"  kantel scp -r ./site sbx_123:/srv/site            upload a directory\n" +
			"It goes through Kantel's files API, so it works on isolates too, and copies files of any size. A directory\n" +
			"goes to a microVM as one gzipped tar, and the small files of one come back as one; to and from an isolate it\n" +
			"goes file by file. Links in a directory aren't copied.",
		Examples: []cli.Example{
			{What: "A file into a sandbox", Line: "kantel scp ./data.csv sbx_4kq9x2mt:/home/user/"},
			{What: "A directory out of one", Line: "kantel scp -r sbx_4kq9x2mt:/home/user/app/dist ./dist"},
		},
		Run: interruptible(runScp),
	}
}

func runScp(c *cli.Context) error {
	from, to := c.Arg(0), c.Arg(1)
	source, fromSandbox := parseRemote(from)
	target, toSandbox := parseRemote(to)
	if fromSandbox == toSandbox {
		return cli.Usage("name the sandbox on one side, and only one: kantel scp ./file sbx_123:/home/user/")
	}
	for _, spec := range []*remoteSpec{&source, &target} {
		if spec.SandboxID == "" {
			continue
		}
		ids, err := sandboxIDs(c, []string{spec.SandboxID})
		if err != nil {
			return err
		}
		spec.SandboxID = ids[0]
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	recursive := c.Bool("recursive")
	if toSandbox {
		// Uploading.
		local := resolvePath(c.IO.Cwd, from)
		name := baseName(local)
		into := remotePath(target.Path)
		intoDirectory := into == "" || strings.HasSuffix(into, "/")
		if !intoDirectory {
			if intoDirectory, err = remoteIsDirectory(c.Ctx, client, target.SandboxID, into); err != nil {
				return err
			}
		}
		remote := into
		if intoDirectory {
			remote = remoteJoin(into, name)
		}
		if isDirectory(local) {
			if !recursive {
				return cli.Usage(from + " is a directory: add -r to copy it")
			}
			files, err := walk(local)
			if err != nil {
				return err
			}
			done, where, err := uploadTreeTo(c, client, target.SandboxID, local, files, remote, logPath(c))
			if err != nil {
				return err
			}
			c.Emit(nil, copiedTo{done, where}, func() string {
				return fmt.Sprintf("Copied %s (%s) to %s.", fileCount(done.Files), cli.Bytes(float64(done.Bytes)), where)
			})
			return nil
		}
		size, err := uploadFile(c.Ctx, client, target.SandboxID, local, remote)
		if err != nil {
			return err
		}
		c.Emit(nil, copiedTo{copied{1, size}, remote}, func() string {
			return fmt.Sprintf("Copied %s (%s) to %s.", from, cli.Bytes(float64(size)), remote)
		})
		return nil
	}
	// Downloading.
	remote := remotePath(source.Path)
	local := resolvePath(c.IO.Cwd, to)
	name := path.Base(strings.TrimRight(remote, "/"))
	if name == "." || name == "/" || name == "" {
		name = "home"
	}
	here := local
	if isDirectory(local) {
		here = filepath.Join(local, name)
	}
	there, err := remoteEntry(c.Ctx, client, source.SandboxID, remote)
	if err != nil {
		return err
	}
	if there.Kind == api.FileEntryKindDirectory {
		if !recursive {
			return cli.Usage(from + " is a directory: add -r to copy it")
		}
		done, err := downloadTree(c.Ctx, client, source.SandboxID, remote, here, logPath(c), c.Note)
		if err != nil {
			return err
		}
		c.Emit(nil, copiedTo{done, here}, func() string {
			return fmt.Sprintf("Copied %s (%s) to %s.", fileCount(done.Files), cli.Bytes(float64(done.Bytes)), here)
		})
		return nil
	}
	_, _, size, err := downloadToFile(c.Ctx, client, source.SandboxID, remote, there.Size > maxFile, func(string) (string, error) {
		if err := os.MkdirAll(filepath.Dir(here), 0o777); err != nil {
			return "", err
		}
		return here, nil
	}, throughLinks)
	if err != nil {
		return err
	}
	c.Emit(nil, copiedTo{copied{1, size}, here}, func() string {
		return fmt.Sprintf("Copied %s (%s) to %s.", from, cli.Bytes(float64(size)), here)
	})
	return nil
}

// copiedTo is what scp copied, and where.
type copiedTo struct {
	copied
	To string `json:"to"`
}

var (
	allowHomeFlag = func(what string) cli.Flag {
		return cli.Flag{Name: "allow-home", Type: cli.Bool, Description: what}
	}
	noDefaultExcludesFlag = func(what string) cli.Flag {
		return cli.Flag{Name: "no-default-excludes", Type: cli.Bool, Description: what}
	}
)

func pushCommand() *cli.Command {
	return &cli.Command{
		Name:    "push",
		Summary: "Copy a local directory into a sandbox (in git, the files git would commit)",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "dir", Optional: true}},
		Flags: []cli.Flag{
			{Name: "to", Type: cli.String, Value: "<path>", Description: "Where in the sandbox (default <dir name>, under a microVM's /home/user or an isolate's /workspace)"},
			allowHomeFlag("Push your home directory, or one holding it, leaving Kantel's config out"),
			noDefaultExcludesFlag("Send credentials, agents' sign-ins and .env files too"),
		},
		Details: "In a git repository it sends the files git tracks and the new ones .gitignore doesn't leave out, so\n" +
			"node_modules, build output and .git stay here. Elsewhere it sends everything but .git. Into a microVM it\n" +
			"goes as one gzipped tar that the microVM's tar extracts; into an isolate, file by file. Files already\n" +
			"there are replaced; files you deleted here stay there. Executable bits are kept.\n" +
			"It leaves out, at any depth, .ssh, .gnupg, .aws, .azure, .kube, .netrc, .pypirc and .docker/config.json,\n" +
			"and, unless git tracks them, .claude, .codex, .cursor, .npmrc and .env files (not .env.example),\n" +
			"naming each on stderr; --no-default-excludes sends them. Links to outside the directory stay here.\n" +
			"It refuses your home directory, or a directory holding it or Kantel's config, without --allow-home,\n" +
			"and a directory inside one it leaves out, such as ~/.ssh, without --no-default-excludes.",
		Examples: []cli.Example{
			{What: "This repository's files (what git would commit), to /home/user/<its name>", Line: "kantel push sbx_4kq9x2mt ."},
			{What: "Somewhere else in the sandbox", Line: "kantel push sbx_4kq9x2mt ./web --to /srv/web"},
		},
		Run: interruptible(runPush),
	}
}

func runPush(c *cli.Context) error {
	sandboxID := c.Arg(0)
	dir, ok := c.Optional(1)
	if !ok {
		dir = "."
	}
	root := resolvePath(c.IO.Cwd, dir)
	if !isDirectory(root) {
		return cli.Usage(root + " isn't a directory: use kantel scp for a file")
	}
	git := gitFiles(root)
	defaultExcludes := !c.Bool("no-default-excludes")
	config, err := checkPushRoot(root, pushRoot{
		Home: c.IO.Home, ConfigDir: c.IO.ConfigDir, AllowHome: c.Bool("allow-home"),
		DefaultExcludes: defaultExcludes, InRepository: git != nil,
	})
	if err != nil {
		return err
	}
	o := pushOptions{DefaultExcludes: defaultExcludes}
	var files []string
	top := ""
	if git != nil {
		files, o.Tracked, top = git.Files, git.Tracked, git.Top
	} else if files, err = walk(root); err != nil {
		return err
	}
	if config != "" {
		o.Keep = []string{config}
	}
	o.Contexts = rootContexts(root, top)
	sent, left := pushPlan(root, files, o)
	noteSkipped(c, left)
	to, ok := c.Str("to")
	if !ok {
		to = baseName(root)
	}
	target := remotePath(to)
	client, err := Client(c)
	if err != nil {
		return err
	}
	done, where, err := uploadTreeTo(c, client, sandboxID, root, sent, target, logPath(c))
	if err != nil {
		return err
	}
	c.Emit(nil, struct {
		copied
		To      string    `json:"to"`
		Skipped []skipped `json:"skipped"`
	}{done, where, left}, func() string {
		return fmt.Sprintf("Pushed %s (%s) to %s.", fileCount(done.Files), cli.Bytes(float64(done.Bytes)), where)
	})
	return nil
}

func syncCommand() *cli.Command {
	return &cli.Command{
		Name:    "sync",
		Summary: "Bring a git checkout in a microVM to this working tree, sending only a patch (--git)",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "dir", Optional: true}},
		Flags: []cli.Flag{
			{Name: "git", Type: cli.Bool, Description: "As a git patch against the checkout's base commit (the one way sync works)"},
			{Name: "to", Type: cli.String, Value: "<path>", Description: "The checkout in the sandbox (default /home/user/<repository's directory name>)"},
			{Name: "base", Type: cli.String, Value: "<commit>", Description: "Diff against this commit, not the one the sandbox records"},
			allowHomeFlag("Sync a repository that is your home directory, or holds it, leaving Kantel's config out"),
			noDefaultExcludesFlag("Send changed credentials, agents' sign-ins and .env files too"),
		},
		Details: "For a sandbox that already has a clone of this repository, such as one made from a snapshot with its\n" +
			"dependencies installed: only the difference from the clone's base commit goes over, where kantel push\n" +
			"sends every file. The base is --base, else the checkout's .kantel-base-sha, else the git.base label on\n" +
			"the snapshot the sandbox was made from, else the checkout's HEAD; your repository must have it too.\n" +
			"Here, in a copy of your index (yours isn't touched), it stages your tracked changes and the new files\n" +
			".gitignore doesn't leave out, and diffs that tree against the base, binary files and all. There, it\n" +
			"runs git clean -fd, which keeps ignored files such as node_modules, and git reset --hard <base>, applies\n" +
			"the patch with git apply --index and checks that git write-tree names the same tree on both sides.\n" +
			"Anything else in the checkout (commits, changes, new files) is lost. A changed or new file push would\n" +
			"leave out (credentials; untracked .claude, .codex, .cursor, .npmrc and .env files) stays at the base's\n" +
			"version, named on stderr; --no-default-excludes sends it. It refuses a repository as push refuses a\n" +
			"directory (in Kantel's config, in .ssh and the like, or your home without --allow-home), and never sends\n" +
			"Kantel's config. The whole repository goes, whichever of its directories you name. Submodules' and Git\n" +
			"LFS files' contents don't.",
		Examples: []cli.Example{
			{What: "Bring the sandbox's clone to this working tree, sending only a patch", Line: "kantel sync sbx_4kq9x2mt --git"},
		},
		Run: runSync,
	}
}

func runSync(c *cli.Context) error {
	if !c.Bool("git") {
		return cli.Usage("sync works as a git patch for now: add --git (kantel push copies a directory without git)")
	}
	sandboxID := c.Arg(0)
	named, ok := c.Optional(1)
	if !ok {
		named = "."
	}
	dir := resolvePath(c.IO.Cwd, named)
	if !isDirectory(dir) {
		return cli.Usage(dir + " isn't a directory")
	}
	top, err := repositoryTop(dir)
	if err != nil {
		return err
	}
	defaultExcludes := !c.Bool("no-default-excludes")
	// The whole repository goes, so push's checks apply to its top: not in Kantel's config or .ssh, not the home
	// without --allow-home, and Kantel's config, where the repository holds it, always left out.
	config, err := checkPushRoot(top, pushRoot{
		Home: c.IO.Home, ConfigDir: c.IO.ConfigDir, AllowHome: c.Bool("allow-home"),
		DefaultExcludes: defaultExcludes, InRepository: true, Verb: "sync",
	})
	if err != nil {
		return err
	}
	o := syncOptions{Top: top, Base: c.StrOr("base", ""), DefaultExcludes: defaultExcludes, Contexts: rootContexts(top, top)}
	if to, ok := c.Str("to"); ok {
		o.To = checkoutPath(to)
	} else {
		o.To = defaultCheckout(top)
	}
	if config != "" {
		o.Keep = []string{config}
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	s, err := syncGit(c.Ctx, client, sandboxID, o)
	if err != nil {
		return err
	}
	noteSkipped(c, s.Skipped)
	c.Emit(nil, s, func() string {
		from := map[baseSource]string{baseFromFlag: "--base", baseFromFile: ".kantel-base-sha", baseFromLabel: "its snapshot's git.base", baseFromHead: "HEAD"}
		patch := "no changes"
		if s.Files > 0 {
			patch = fmt.Sprintf("%s changed: a %s patch, %s sent", fileCount(s.Files), cli.Bytes(float64(s.PatchBytes)), cli.Bytes(float64(s.SentBytes)))
		}
		return fmt.Sprintf("Synced %s in %s (%s) on %s (%s) in %.1f s. Both trees are %s.",
			s.Path, sandboxID, patch, short(s.Base), from[s.BaseSource], float64(s.Timings.TotalMs)/1000, short(s.Tree))
	})
	return nil
}
