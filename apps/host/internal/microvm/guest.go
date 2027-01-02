package microvm

import (
	"context"
	"net"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func (m *Manager) running(id string) (*guest.Client, error) {
	return m.runningFor(id, "")
}

// runningFor is running for what Kantel does for one placement (admission; "": not said): one made for another, which
// has the ID since, is refused. The client is that machine's alone (guest.Client.End), however late it is used.
func (m *Manager) runningFor(id, admission string) (*guest.Client, error) {
	client, _, err := m.runningSince(id, 0, admission)
	return client, err
}

// runningSince is a running sandbox's guest, and how many of its stops kept its memory so far (sandbox.suspends).
// machineAt is the run a command is for (proto.ExecParams.MachineAt; 0: not said): a sandbox booted from its disk since
// has another memory, which the command must never run in. admission is runningFor's.
func (m *Manager) runningSince(id string, machineAt int64, admission string) (*guest.Client, int, error) {
	s, err := m.get(id)
	if err != nil {
		return nil, 0, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meta.State != proto.StateRunning || s.guest == nil {
		return nil, 0, conflict("sandbox %s is %s, not running", id, s.meta.State)
	}
	if machineAt != 0 && s.meta.BootedAt > machineAt {
		return nil, 0, conflict("sandbox %s was started afresh from its disk before the command began", id)
	}
	if made := s.meta.Admission; admission != "" && made != "" && made != admission {
		return nil, 0, conflict("sandbox %s was made for another placement since this was asked for", id)
	}
	return s.guest, s.suspends, nil
}

// suspendedSince is whether a stop that kept the sandbox's memory came after suspends (runningSince's count), once
// any stop under way has finished: one whose VM was killed and hasn't gone keeps the memory once it has (stoppedOnceGone),
// which is waited for until ctx ends.
func (m *Manager) suspendedSince(ctx context.Context, id string, suspends int) bool {
	s, err := m.get(id)
	if err != nil {
		return false
	}
	gone := make(chan struct{})
	s.mu.Lock()
	ending := m.ending.Follow(s.vmDir(), func() { close(gone) })
	s.mu.Unlock()
	if ending {
		select {
		case <-gone:
		case <-ctx.Done():
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.suspends > suspends
}

// GuestFeatures is what a running sandbox's guest agent reports it can do (guest.Health.Features), asked now: after a
// restore, the agent the snapshot's memory held. An agent too old to say reports none.
func (m *Manager) GuestFeatures(ctx context.Context, id string) ([]string, error) {
	client, err := m.running(id)
	if err != nil {
		return nil, err
	}
	h, err := client.Health(ctx)
	if err != nil {
		return nil, err
	}
	return h.Features, nil
}

// ListProcesses answers a running sandbox's busiest processes, from its guest agent (GET /processes). An agent from
// before it could list them (a sandbox booted, or resumed from memory, on an older image) is ErrUnsupported.
func (m *Manager) ListProcesses(ctx context.Context, p proto.ProcessesParams) (proto.ProcessList, error) {
	client, err := m.running(p.SandboxID)
	if err != nil {
		return proto.ProcessList{}, err
	}
	list, err := client.Processes(ctx, p.Limit)
	if guest.IsNotFound(err) {
		return proto.ProcessList{}, &proto.Error{Code: proto.ErrUnsupported, Message: "this sandbox's guest agent is from before it could list its processes"}
	}
	if err != nil {
		return proto.ProcessList{}, err
	}
	out := proto.ProcessList{Processes: make([]proto.Process, len(list.Processes)), Total: list.Total, SampleMs: list.SampleMs}
	for i, proc := range list.Processes {
		out.Processes[i] = proto.Process(proc)
	}
	return out, nil
}

// DialPort opens a stream to a port on a running sandbox's loopback (22 SSH, 5901 the desktop's VNC, 9222
// Chromium's DevTools, or an app's).
func (m *Manager) DialPort(ctx context.Context, id string, port int) (net.Conn, error) {
	client, err := m.running(id)
	if err != nil {
		return nil, err
	}
	return client.DialPort(ctx, port)
}
