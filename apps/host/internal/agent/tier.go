package agent

import (
	"context"
	"fmt"
	"net"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Tier is what each sandbox tier offers the host.
type Tier interface {
	Create(ctx context.Context, p proto.CreateParams) (proto.SandboxInfo, error)
	Stop(ctx context.Context, p proto.StopParams) (proto.SnapshotInfo, error)
	Resume(ctx context.Context, p proto.ResumeParams, coldBoot bool) (proto.SandboxInfo, error)
	Fork(ctx context.Context, p proto.ForkParams) (proto.SandboxInfo, error)
	Delete(ctx context.Context, id string) error
	Get(id string) (proto.SandboxInfo, error)
	// Has is whether it has a sandbox, whatever is being done to it: unlike Get, it waits for nothing.
	Has(id string) bool
	List() []proto.SandboxInfo
	Exec(ctx context.Context, p proto.ExecParams, onOutput func(stdout, stderr string)) (proto.ExecResult, error)
	// ReadFile answers the file (or with p.Length, at most that many bytes from p.Offset).
	ReadFile(ctx context.Context, p proto.FileParams) (proto.FileRead, error)
	WriteFile(ctx context.Context, p proto.FileParams, data []byte) error
	DeleteFile(ctx context.Context, p proto.FileParams) error
	// ListFiles answers p's page, or the whole directory (not Paged) for the host to cut.
	ListFiles(ctx context.Context, p proto.FileParams) (proto.FileList, error)
	DialPort(ctx context.Context, id string, port int) (net.Conn, error)
	Snapshots(sandboxID string) []proto.SnapshotInfo
	SaveSnapshot(ctx context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error)
	// KeepSnapshot makes p.SnapshotID a saved snapshot of what p.From holds (snapshot.keep), leaving p.From as it was.
	KeepSnapshot(ctx context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error)
	DeleteSnapshot(id string) error
	// HasSnapshot is whether a snapshot is the tier's; an error is one it couldn't tell of, never one it hasn't.
	HasSnapshot(id string) (bool, error)
	// SnapshotFiles answers a snapshot's whole directory in the order of its names' bytes. It may keep what it answers,
	// which isn't to be changed.
	SnapshotFiles(ctx context.Context, id, path string) ([]proto.FileEntry, error)
	// SnapshotRead answers a snapshot's file and its size, without its bytes where it is larger than most.
	SnapshotRead(ctx context.Context, id, path string, most int64) ([]byte, int64, error)
	ResetTemplates()
	SetEgress(id string, e *proto.Egress) error
	Usage() (memoryMiB int64, running int, stopped int)
	Close()
}

func (h *Host) tier(name string) (Tier, error) {
	if name == "" {
		name = h.order[0]
	}
	t, ok := h.tiers[name]
	if !ok {
		return nil, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("this host doesn't run %s sandboxes", name)}
	}
	return t, nil
}

// tierName is the name of the tier a create asks for.
func (h *Host) tierName(name string) string {
	if name == "" && len(h.order) > 0 {
		return h.order[0]
	}
	return name
}

// tierOf finds the tier holding a sandbox.
func (h *Host) tierOf(id string) (Tier, error) {
	t, _, err := h.tierOfNamed(id)
	return t, err
}

// tierOfNamed finds the tier holding a sandbox, and its name.
func (h *Host) tierOfNamed(id string) (Tier, string, error) {
	return h.tierThat(id, func(t Tier) bool {
		_, err := t.Get(id)
		return err == nil
	})
}

// tierWith is tierOfNamed without waiting for what is being done to the sandbox: forks of one asked for together come to
// it while it is paused for the first (microvm's captures).
func (h *Host) tierWith(id string) (Tier, string, error) {
	return h.tierThat(id, func(t Tier) bool { return t.Has(id) })
}

// tierThat is the tier that has sandbox id, by has: its isolate's before the microVM an upgrade is making of it (staged).
func (h *Host) tierThat(id string, has func(Tier) bool) (Tier, string, error) {
	for _, name := range h.order {
		t := h.tiers[name]
		making := func() bool { return name == microvm.Tier && h.staged(id) }
		// Asked first, as has may wait for one being made, and again after, as it may have come between the two.
		if !making() && has(t) && !making() {
			return t, name, nil
		}
	}
	// A microVM passed over, and done since: its isolate had gone by the time it was looked for.
	if t, ok := h.tiers[microvm.Tier]; ok && has(t) {
		return t, microvm.Tier, nil
	}
	return nil, "", &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no sandbox %s on this host", id)}
}

// tierOfSnapshot finds the tier holding a snapshot: not_found only where every tier says that it hasn't it.
func (h *Host) tierOfSnapshot(id string) (Tier, error) {
	var untold error
	for _, name := range h.order {
		has, err := h.tiers[name].HasSnapshot(id)
		if has {
			return h.tiers[name], nil
		}
		if err != nil {
			untold = err
		}
	}
	if untold != nil {
		return nil, untold
	}
	return nil, proto.NoSnapshotError(id)
}
