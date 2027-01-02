package kantel

// kantel exec, and what a command came to: its output, and the exit code kantel exits with.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"unicode/utf8"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// exitCodeOf is the exit code kantel exits with for a command: its own, 124 when it timed out, 137 when killed, and
// kantel's own for a failure where it ended with none.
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
	return cli.ExitOwn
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

// terminatedReason says what limit an isolate stopped a command for.
func terminatedReason(why api.CommandTermination) string {
	switch why {
	case api.CommandTerminationMemory:
		return "too much memory"
	case api.CommandTerminationCPU:
		return "too much CPU time"
	case api.CommandTerminationWall:
		return "too much time"
	default:
		return "too much " + string(why)
	}
}

// noteIsolate says what an isolate did to a command: stopped it for its time or memory, or found it needs a microVM,
// and (when upgradeHint) what to do about that.
func noteIsolate(c *cli.Context, command *api.Command, upgradeHint bool) {
	if command.Terminated != nil {
		c.Note("kantel: the isolate stopped it: " + terminatedReason(*command.Terminated))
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

func execCommand() *cli.Command {
	return &cli.Command{
		Name:    "exec",
		Summary: "Run a command, with its output and exit code",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "command", Optional: true, Variadic: true}},
		Rest:    "command…",
		Usage:   "exec <sandbox> [flags] -- <command…>",
		Flags: []cli.Flag{
			{Name: "cwd", Type: cli.String, Value: "<dir>", Tried: []string{"w", "workdir", "dir"}, Description: "Run it here (default the sandbox user's home)"},
			{Name: "env", Type: cli.String, Short: "e", Multiple: true, Value: "<K=V>", Description: "An environment variable; repeat it"},
			{Name: "timeout", Type: cli.String, Value: "<time>",
				Description: "Kill it after this long, " + cli.SecondUnits + ", at most 24h; default no limit (an isolate stops one after 30 s unless this says longer, up to 10m)"},
			{Name: "detach", Type: cli.Bool, Short: "d",
				Description: "Start it and print its ID at once; it runs until it ends, its sandbox stops or --timeout"},
			{Name: "attach", Type: cli.String, Value: "<command>", Description: "Follow a detached command's output to its end"},
			{Name: "status", Type: cli.String, Value: "<command>", Description: "Show a command: its state and output so far"},
			{Name: "kill", Type: cli.String, Value: "<command>", Description: "Stop a detached command"},
			{Name: "stdin", Type: cli.Bool, Description: "Give the command our stdin, read to its end first: UTF-8 text only (kantel scp copies any file in)"},
		},
		Details: "One word is a shell command line: kantel exec <sandbox> 'make && make test'. Several are a command and its\n" +
			"arguments, quoted for the shell; put them after -- when they have flags of their own:\n" +
			"kantel exec <sandbox> -- ls -la. Its stdout and stderr come out on ours, and kantel exits with its exit\n" +
			"code (124 when it timed out), or 125 for a failure of kantel's own: a stopped sandbox, an unknown name, no\n" +
			"connection. Its output comes as it is written, and kantel follows it on through a reconnect; if it can't\n" +
			"reach Kantel for two minutes it prints the command's ID and how to attach.\n" +
			"Ctrl+C ends the command in the sandbox too, as does closing the terminal. If kantel can't say so (this\n" +
			"computer sleeps or loses its connection), the command runs on until it ends or its sandbox stops: kantel\n" +
			"ps <sandbox> lists it, and kantel kill ends it.\n" +
			"A server or a job to leave running: --detach, then kantel attach <sandbox> <command>. It ends when its\n" +
			"sandbox stops: kantel info says when that is, and kantel extend moves it.",
		Examples: []cli.Example{
			{What: "Run a shell command line", Line: "kantel exec web 'cd my-app && npm test'"},
			{What: "A command with flags of its own, after --", Line: "kantel exec web --cwd my-app -- npm run lint -- --fix"},
			{What: "A dev server, left running; attach follows it", Line: "kantel exec web -d -- npm run dev"},
			{What: "Tests that may hang, killed after five minutes", Line: "kantel exec web --timeout 5m -- npm test"},
		},
		PassesCode: func(c *cli.Context) bool { return !c.Parsed.Explicit["status"] && !c.Parsed.Explicit["kill"] },
		Check:      checkExec,
		Meant:      terminalMeant,
		Run:        runExec,
	}
}

// checkExec says what is wrong with where the command is, or that there is none.
func checkExec(c *cli.Context) error {
	if c.Parsed.Explicit["attach"] || c.Parsed.Explicit["status"] || c.Parsed.Explicit["kill"] {
		return nil
	}
	before := len(c.Args) > 1
	switch {
	case before && c.Parsed.HasRest && c.Parsed.LetterAt["env"] <= 1:
		line, _ := c.AfterDashes()
		return c.RunAs("part of the command is before the --: put all of it after", "Run it as", line)
	case !before && len(c.Rest) == 0:
		return cli.Usage("give the command: kantel exec <sandbox> -- <command…>")
	// perl -e 'x=1' has a flag of perl's own, which would otherwise be taken from it without a word, whatever a later -- is.
	case c.Parsed.LetterAt["env"] > 1:
		line, _ := c.AfterDashes()
		return c.RunAs("-e after the command may be the command's own: put the command after --, and exec's flags before it",
			"Run it as", line)
	}
	return nil
}

func runExec(c *cli.Context) error {
	attach, attaches := c.Str("attach")
	status, shows := c.Str("status")
	kill, kills := c.Str("kill")
	if !attaches && !shows && !kills {
		return runGiven(c)
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	sandboxID := c.Arg(0)
	if attaches {
		return follow(c, client, sandboxID, attach, followOptions{})
	}
	var raw json.RawMessage
	if shows {
		command, err := client.GetCommand(c.Ctx, sandboxID, status, api.Raw(&raw))
		if err != nil {
			return err
		}
		return showCommand(c, raw, command)
	}
	command, err := client.KillCommand(c.Ctx, sandboxID, kill, api.Raw(&raw))
	if err != nil {
		return err
	}
	return killed(c, raw, command)
}

// runGiven runs the command exec was given.
func runGiven(c *cli.Context) error {
	words := c.Args[1:]
	if c.Parsed.HasRest {
		words = c.Rest
	}
	seconds, err := Time(c, "timeout", 0, cli.Seconds)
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
	client, err := Client(c)
	if err != nil {
		return err
	}
	sandboxID := c.Arg(0)
	// Read once the sandbox is known to be there: what is piped in may take long to come.
	if c.Bool("stdin") {
		// One byte over is enough to tell that it is too big.
		input, err := io.ReadAll(io.LimitReader(c.IO.Stdin, maxBody+1))
		if err != nil {
			return err
		}
		if len(input) > maxBody {
			return &cli.Error{Message: fmt.Sprintf("The body is larger than %d bytes", maxBody), Code: "invalid",
				Hint: "Copy it in as a file with kantel scp, and have the command read that.", Exit: cli.ExitFailed}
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
			after = " after " + cli.Duration(float64(*seconds))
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
	c.Ctx, c.IO.Stdout, c.IO.Stderr = following, &pipeWriter{w: stdout, gone: gone}, &pipeWriter{w: stderr, gone: gone}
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

// pipeWriter is an output whose reader may go away, which gone is then told. The command's output and what kantel says of
// a signal are written to it side by side: one at a time.
type pipeWriter struct {
	mu   sync.Mutex
	w    io.Writer
	gone func()
}

func (w *pipeWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	n, err := w.w.Write(p)
	if err != nil {
		w.gone()
	}
	return n, err
}
