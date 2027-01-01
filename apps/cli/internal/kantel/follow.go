package kantel

// Following a command in a sandbox to its end, through a Kantel or a host that goes away meanwhile.

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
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
