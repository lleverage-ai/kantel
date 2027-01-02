package microvm

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Exec runs a command in a running sandbox. With onOutput, output is streamed to it as it comes.
//
// A command with an ID that isn't streamed is kept past its connection to the guest (guest.ExecRequest.Keep): a stop
// that keeps the sandbox's memory (a pause, or a move to another host that keeps it) breaks that connection, and the
// command carries on in the memory. Its call then fails suspended (proto.ErrSuspended), so Kantel follows it by its ID
// (sandbox.exec.get) wherever the sandbox runs next.
func (m *Manager) Exec(ctx context.Context, p proto.ExecParams, onOutput func(stdout, stderr string)) (proto.ExecResult, error) {
	client, suspends, err := m.runningSince(p.SandboxID, p.MachineAt, p.Admission)
	if err != nil {
		return proto.ExecResult{}, err
	}
	req := execRequest(p)
	req.Detached = p.Detached
	if !p.Stream || onOutput == nil {
		req.Keep = p.CommandID != "" && !p.Detached
		res, err := client.Exec(ctx, req)
		// Only a call that broke with no answer from the guest: a refusal the guest answered is the command's own.
		if err != nil && guest.StatusOf(err) == 0 && req.Keep && ctx.Err() == nil && m.suspendedSince(ctx, p.SandboxID, suspends) {
			return proto.ExecResult{}, &proto.Error{Code: proto.ErrSuspended, Message: fmt.Sprintf("sandbox %s was stopped keeping its memory as command %s ran (a pause, or a move to another host): the command carries on in it", p.SandboxID, p.CommandID)}
		}
		return execResultOf(res), err
	}
	started := time.Now()
	result := proto.ExecResult{}
	err = client.ExecStream(ctx, req, func(event guest.ExecEvent) error {
		if event.Stdout != "" || event.Stderr != "" {
			onOutput(event.Stdout, event.Stderr)
		}
		if event.Exit != nil {
			result.ExitCode = *event.Exit
			result.TimedOut = event.TimedOut
		}
		if event.Error != "" {
			return errors.New(event.Error)
		}
		return nil
	})
	result.DurationMs = time.Since(started).Milliseconds()
	return result, err
}

// execResultOf is a guest's command result as the host answers it.
func execResultOf(r guest.ExecResult) proto.ExecResult {
	return proto.ExecResult{ExitCode: r.ExitCode, Stdout: r.Stdout, Stderr: r.Stderr, Truncated: r.Truncated, TimedOut: r.TimedOut, DurationMs: r.DurationMs, Pid: r.Pid}
}

func execRequest(p proto.ExecParams) guest.ExecRequest {
	req := guest.ExecRequest{Command: p.Command, Argv: p.Argv, Cwd: p.Cwd, Env: p.Env, User: p.User, TimeoutMs: p.TimeoutMs, Stdin: p.Stdin, ID: p.CommandID, Configures: p.Configures}
	if p.Attribution != "" {
		req.ProxyUser = "sandbox-" + sanitizeUser(p.Attribution)
	}
	return req
}

func sanitizeUser(s string) string {
	s = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' || r == '.' {
			return r
		}
		return '-'
	}, s)
	if len(s) > 64 {
		s = s[:64]
	}
	return s
}

// StartCommand starts a command with its CommandID in the guest's background, where it outlives the call, the host's
// connection and the host's own restarts, and answers its pid. A guest agent from before is unsupported (the host then
// runs the command itself).
func (m *Manager) StartCommand(ctx context.Context, p proto.ExecParams) (int, error) {
	client, _, err := m.runningSince(p.SandboxID, p.MachineAt, p.Admission)
	if err != nil {
		return 0, err
	}
	res, err := client.StartCommand(ctx, execRequest(p))
	switch {
	case err == nil:
		return res.Pid, nil
	case guest.IsUnknownRoute(err):
		return 0, &proto.Error{Code: proto.ErrUnsupported, Message: "this sandbox's guest agent predates detached commands"}
	case guest.IsRefused(err):
		return 0, &proto.Error{Code: proto.ErrInvalid, Message: guest.RefusalMessage(err)}
	case guest.IsConflict(err):
		return 0, &proto.Error{Code: proto.ErrConflict, Message: guest.RefusalMessage(err)}
	}
	return 0, err
}

// CommandStatus is a command the guest keeps by its ID, waiting up to wait for it to end. One the guest doesn't know
// (or a guest from before) is not_found. more, where given, is told how much output there is as it waits.
func (m *Manager) CommandStatus(ctx context.Context, sandboxID, commandID string, wait time.Duration, more func(stdout, stderr int64)) (proto.ExecStatus, error) {
	client, err := m.running(sandboxID)
	if err != nil {
		return proto.ExecStatus{}, err
	}
	var tell func(guest.ExecMore)
	if more != nil {
		tell = func(m guest.ExecMore) { more(m.Stdout, m.Stderr) }
	}
	status, err := client.WatchCommand(ctx, commandID, wait, tell)
	if err != nil {
		if guest.IsUnknownRoute(err) {
			return proto.ExecStatus{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no command %s in sandbox %s", commandID, sandboxID)}
		}
		return proto.ExecStatus{}, err
	}
	out := proto.ExecStatus{CommandID: commandID, State: status.State}
	if status.State == guest.ExecRunning {
		out.Stdout, out.Stderr, out.Truncated = status.Stdout, status.Stderr, status.Truncated
	}
	if status.Result != nil {
		r := execResultOf(*status.Result)
		out.Result = &r
	}
	return out, nil
}

// CommandOutput is a part of a command's output as the guest keeps it on the sandbox's disk (guest.OutputDir). One whose
// output the guest doesn't keep is not_found; a guest from before kept output is unsupported.
func (m *Manager) CommandOutput(ctx context.Context, p proto.ExecOutputParams) (proto.ExecOutput, error) {
	client, err := m.running(p.SandboxID)
	if err != nil {
		return proto.ExecOutput{}, err
	}
	var out guest.CommandOutput
	if p.Last > 0 {
		out, err = client.CommandOutputTail(ctx, p.CommandID, p.Stream, p.Last)
		// A guest from before `last` ignores it and answers from offset 0; for streams longer than p.Last, read the tail
		// in a second local guest call rather than returning the beginning.
		if err == nil && out.Known && out.Size > p.Last && out.Offset == 0 {
			out, err = client.CommandOutput(ctx, p.CommandID, p.Stream, out.Size-p.Last, p.Last)
		}
	} else {
		out, err = client.CommandOutput(ctx, p.CommandID, p.Stream, p.Offset, p.Length)
	}
	switch {
	case guest.IsUnknownRoute(err):
		return proto.ExecOutput{}, &proto.Error{Code: proto.ErrUnsupported, Message: "this sandbox's guest agent keeps no command output; it is kept from its next boot on a current image"}
	case guest.IsRefused(err):
		return proto.ExecOutput{}, &proto.Error{Code: proto.ErrInvalid, Message: guest.RefusalMessage(err)}
	case err != nil:
		return proto.ExecOutput{}, err
	case !out.Known:
		return proto.ExecOutput{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("sandbox %s keeps no output of command %s", p.SandboxID, p.CommandID)}
	}
	return proto.ExecOutput{Data: out.Data, Offset: out.Offset, Size: out.Size, Ended: out.Ended, Truncated: out.Cut, Limit: out.Limit}, nil
}

// KillCommand kills a command the guest knows by its ID, and its process group, saying whether it was running. One the
// guest doesn't know, or a guest from before, is not killed.
func (m *Manager) KillCommand(ctx context.Context, sandboxID, commandID string) (bool, error) {
	client, err := m.running(sandboxID)
	if err != nil {
		return false, err
	}
	killed, err := client.KillCommand(ctx, commandID)
	if guest.IsUnknownRoute(err) {
		return false, nil
	}
	return killed, err
}
