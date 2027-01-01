package guest

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// Running commands: to their end, streamed, or detached. What is kept of one with an ID is in commands.go and output.go.

func (s *Server) commandEnv(req *ExecRequest, home string, username string) []string {
	shell := Shell("/")
	if shell == "" {
		shell = "/bin/sh"
	}
	env := map[string]string{
		"PATH":  "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		"HOME":  home,
		"USER":  username,
		"LANG":  "C.UTF-8",
		"TERM":  "xterm-256color",
		"SHELL": shell,
	}
	if s.Injected {
		env["PATH"] += ":" + InjectedBin
	}
	if raw, err := os.ReadFile("/etc/kantel/proxy.env"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if k, v, ok := strings.Cut(line, "="); ok && k != "" {
				env[k] = v
			}
		}
	}
	if raw, err := os.ReadFile(EnvFile); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			if k, v, ok := strings.Cut(line, "="); ok && k != "" {
				if unq, err := strconv.Unquote(v); err == nil {
					v = unq
				}
				env[k] = v
			}
		}
	}
	if req.ProxyUser != "" {
		for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"} {
			if v, ok := env[k]; ok {
				if i := strings.Index(v, "://"); i >= 0 {
					rest := v[i+3:]
					if at := strings.LastIndex(rest, "@"); at >= 0 {
						rest = rest[at+1:]
					}
					env[k] = v[:i+3] + req.ProxyUser + "@" + rest
				}
			}
		}
	}
	for k, v := range req.Env {
		env[k] = v
	}
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

func (s *Server) buildCommand(ctx context.Context, req *ExecRequest) (*exec.Cmd, error) {
	u, err := LoginUser(req.User)
	if err != nil {
		return nil, err
	}
	username := u.Username
	uid, _ := strconv.Atoi(u.Uid)
	gid, _ := strconv.Atoi(u.Gid)
	var cmd *exec.Cmd
	if len(req.Argv) > 0 {
		cmd = exec.CommandContext(ctx, req.Argv[0], req.Argv[1:]...)
	} else if shell := Shell("/"); shell != "" {
		cmd = exec.CommandContext(ctx, shell, "-lc", req.Command)
	} else {
		return nil, errors.New("this image has no shell (/bin/sh): run the command as argv")
	}
	cmd.Env = s.commandEnv(req, u.HomeDir, username)
	cmd.Dir = req.Cwd
	if cmd.Dir != "" {
		// Said here, as otherwise the failed chdir reads as the shell missing ("fork/exec /bin/sh: no such file").
		if info, err := os.Stat(cmd.Dir); err != nil || !info.IsDir() {
			return nil, fmt.Errorf("no directory %s in the sandbox", cmd.Dir)
		}
	} else {
		cmd.Dir = u.HomeDir
		if _, err := os.Stat(cmd.Dir); err != nil {
			// A stock image's account whose home was never made.
			cmd.Dir = "/"
		}
	}
	attr := &syscall.SysProcAttr{Setpgid: true}
	if uid != 0 {
		groups := []uint32{}
		if ids, err := u.GroupIds(); err == nil {
			for _, g := range ids {
				if n, err := strconv.Atoi(g); err == nil {
					groups = append(groups, uint32(n))
				}
			}
		}
		attr.Credential = &syscall.Credential{Uid: uint32(uid), Gid: uint32(gid), Groups: groups}
	}
	cmd.SysProcAttr = attr
	if s.Trampoline != "" && cmd.Err == nil {
		cmd.Args = append([]string{cmd.Args[0], ExecCommandVerb, cmd.Path}, cmd.Args...)
		cmd.Path = s.Trampoline
	}
	// Kill the whole process group on timeout or a kill, not just bash.
	cmd.Cancel = func() error { return killGroup(cmd.Process.Pid) }
	cmd.WaitDelay = 2 * time.Second
	if req.Stdin != "" {
		raw, err := base64.StdEncoding.DecodeString(req.Stdin)
		if err != nil {
			return nil, fmt.Errorf("stdin: %w", err)
		}
		cmd.Stdin = strings.NewReader(string(raw))
	}
	return cmd, nil
}

type cappedBuffer struct {
	mu        sync.Mutex
	buf       []byte
	max       int
	truncated bool
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	room := b.max - len(b.buf)
	if room <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > room {
		b.buf = append(b.buf, p[:room]...)
		b.truncated = true
		return len(p), nil
	}
	b.buf = append(b.buf, p...)
	return len(p), nil
}

func (b *cappedBuffer) bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf
}

func (b *cappedBuffer) size() int64 {
	b.mu.Lock()
	defer b.mu.Unlock()
	return int64(len(b.buf))
}

func (b *cappedBuffer) cut() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.truncated
}

func (s *Server) exec(w http.ResponseWriter, r *http.Request) {
	var req ExecRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		fail(w, 400, err)
		return
	}
	if req.Command == "" && len(req.Argv) == 0 {
		fail(w, 400, errors.New("command or argv is required"))
		return
	}
	started := time.Now()
	if req.Detached {
		cmd, err := s.buildCommand(context.Background(), &req)
		if err != nil {
			fail(w, 400, err)
			return
		}
		var logFile *os.File
		logPath := fmt.Sprintf("/tmp/kantel-detached-%d.log", time.Now().UnixNano())
		if f, err := os.Create(logPath); err == nil {
			logFile = f
			cmd.Stdout, cmd.Stderr = f, f
			uid, gid := s.owner(req.User)
			_ = os.Chown(logPath, uid, gid)
		}
		cmd.Cancel = nil
		err = cmd.Start()
		// Start duplicates logFile into the child's stdout and stderr; close the agent's copy on both success and failure.
		if logFile != nil {
			_ = logFile.Close()
		}
		if err != nil {
			if logFile != nil {
				_ = os.Remove(logPath)
			}
			fail(w, 500, err)
			return
		}
		oomBefore := OOMKills()
		go func() {
			_ = cmd.Wait()
			if note := OOMNote(oomBefore); note != "" {
				if f, err := os.OpenFile(logPath, os.O_APPEND|os.O_WRONLY, 0); err == nil {
					_, _ = f.WriteString(note)
					_ = f.Close()
				}
			}
		}()
		writeJSON(w, 200, ExecResult{Pid: cmd.Process.Pid, Stdout: logPath})
		return
	}
	timeout := time.Duration(req.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 120 * time.Second
	}
	// The rest of the body read, so the server notices the host closing the request (its context ends, and with it
	// the command): a host stops a command of an older guest, which has no kill route, that way. One kept past its
	// connection (Keep, with an ID, not streamed) runs on instead, to its own limit or a kill.
	_, _ = io.Copy(io.Discard, r.Body)
	keep := req.Keep && req.ID != "" && !req.Stream
	base := r.Context()
	if keep {
		base = context.Background()
	}
	ctx, cancel := context.WithTimeout(base, timeout)
	defer cancel()
	cmd, err := s.buildCommand(ctx, &req)
	if err != nil {
		fail(w, 400, err)
		return
	}
	max := req.MaxOutputBytes
	if max <= 0 {
		max = 1 << 20
	}
	stdout, stderr := &cappedBuffer{max: max}, &cappedBuffer{max: max}
	// With an ID it can be killed (POST /exec/{id}/kill) while it runs, and its status (GET /exec/{id}) has its output
	// so far, as a detached one's has: what attach shows of a command whose call outlived its host's connection.
	var run *command
	var output *commandOutput
	if req.ID != "" {
		if !validCommandID(req.ID) {
			fail(w, 400, errors.New("a command's id is letters, digits, _, - and ."))
			return
		}
		run = &command{cancel: cancel, done: make(chan struct{})}
		if !req.Stream {
			run.stdout, run.stderr = stdout, stderr
		}
		if !s.commands.add(req.ID, run) {
			fail(w, 409, errors.New("a command with this id is already known, or was killed before it started"))
			return
		}
		// Its whole output kept on the disk too, past what its answer holds (output.go), and ended there before it reads
		// as ended.
		output = s.openOutput(req.ID)
		run.output.Store(output)
		defer func() {
			output.finish()
			if run != nil {
				s.commands.end(req.ID, run, ExecResult{}, false)
			}
		}()
	}
	outLog, errLog := output.streams()
	killed := func() bool {
		if run == nil {
			return false
		}
		s.commands.mu.Lock()
		defer s.commands.mu.Unlock()
		return run.killed
	}
	oomBefore := OOMKills()
	if req.Stream {
		s.execStream(ctx, w, cmd, killed, oomBefore, outLog, errLog)
		return
	}
	cmd.Stdout, cmd.Stderr = tee(stdout, outLog), tee(stderr, errLog)
	if run != nil {
		cmd.Stdout, cmd.Stderr = ringing{cmd.Stdout, &run.more}, ringing{cmd.Stderr, &run.more}
	}
	err = cmd.Run()
	if note := OOMNote(oomBefore); note != "" {
		_, _ = cmd.Stderr.Write([]byte(note))
	}
	output.finish()
	result := ExecResult{Stdout: string(stdout.buf), Stderr: string(stderr.buf), Truncated: stdout.truncated || stderr.truncated, DurationMs: time.Since(started).Milliseconds()}
	result.ExitCode = exitCode(err)
	failed := false
	if killed() {
		result.ExitCode = 137
	} else if ctx.Err() == context.DeadlineExceeded {
		result.TimedOut = true
		result.ExitCode = 124
	} else if err != nil && result.ExitCode == -1 {
		failed = true
	}
	if run != nil && keep {
		// Kept before it is answered: its answer may never reach the host (the sandbox pausing or moving with its memory
		// as it is sent), so its result is there for whichever host asks for it by its ID.
		kept := result
		if failed {
			kept.ExitCode, kept.Stderr = 1, kept.Stderr+err.Error()+"\n"
		}
		s.commands.end(req.ID, run, kept, true)
		run = nil
	}
	if failed {
		fail(w, 500, err)
		return
	}
	writeJSON(w, 200, result)
}

func exitCode(err error) int {
	if err == nil {
		return 0
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
			return 128 + int(status.Signal())
		}
		return exitErr.ExitCode()
	}
	return -1
}

type eventWriter struct {
	mu     sync.Mutex
	w      http.ResponseWriter
	flush  http.Flusher
	stderr bool
}

func (e *eventWriter) emit(event ExecEvent) {
	e.mu.Lock()
	defer e.mu.Unlock()
	raw, _ := json.Marshal(event)
	_, _ = e.w.Write(append(raw, '\n'))
	if e.flush != nil {
		e.flush.Flush()
	}
}

type streamPipe struct {
	events *eventWriter
	stderr bool
}

func (p *streamPipe) Write(b []byte) (int, error) {
	encoded := base64.StdEncoding.EncodeToString(b)
	if p.stderr {
		p.events.emit(ExecEvent{Stderr: encoded})
	} else {
		p.events.emit(ExecEvent{Stdout: encoded})
	}
	return len(b), nil
}

// execStream runs cmd, its output streamed as it comes, and kept on the disk too in outLog and errLog where they are
// set (a command with an ID).
func (s *Server) execStream(ctx context.Context, w http.ResponseWriter, cmd *exec.Cmd, killed func() bool, oomBefore int64, outLog, errLog *outputLog) {
	w.Header().Set("content-type", "application/x-ndjson")
	w.WriteHeader(200)
	flusher, _ := w.(http.Flusher)
	events := &eventWriter{w: w, flush: flusher}
	cmd.Stdout = tee(&streamPipe{events: events}, outLog)
	cmd.Stderr = tee(&streamPipe{events: events, stderr: true}, errLog)
	err := cmd.Run()
	if note := OOMNote(oomBefore); note != "" {
		_, _ = errLog.Write([]byte(note))
		events.emit(ExecEvent{Stderr: base64.StdEncoding.EncodeToString([]byte(note))})
	}
	code := exitCode(err)
	if killed() {
		code = 137
		events.emit(ExecEvent{Exit: &code})
		return
	}
	if ctx.Err() == context.DeadlineExceeded {
		code = 124
		events.emit(ExecEvent{Exit: &code, TimedOut: true})
		return
	}
	if code == -1 && err != nil {
		events.emit(ExecEvent{Error: err.Error()})
		return
	}
	events.emit(ExecEvent{Exit: &code})
}
