package agent

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// memoryTier is a microVM tier in memory whose operations take a while and end with their context, as a VM's do. It
// says on stdout what it carried out, so a run can be checked for anything done twice.
type memoryTier struct {
	Tier // unimplemented methods panic

	mu        sync.Mutex
	sandboxes map[string]proto.SandboxInfo
}

func (m *memoryTier) take(ctx context.Context, ms int) error {
	select {
	case <-time.After(time.Duration(ms) * time.Millisecond):
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func did(what string, args ...any) { fmt.Println("did " + fmt.Sprintf(what, args...)) }

func (m *memoryTier) Create(ctx context.Context, p proto.CreateParams) (proto.SandboxInfo, error) {
	if err := m.take(ctx, 1000); err != nil {
		return proto.SandboxInfo{}, err
	}
	info := proto.SandboxInfo{ID: p.SandboxID, Tier: microvm.Tier, Size: p.Size, State: proto.StateRunning, CreatedAt: time.Now().UnixMilli()}
	m.mu.Lock()
	m.sandboxes[p.SandboxID] = info
	m.mu.Unlock()
	did("create %s", p.SandboxID)
	return info, nil
}

func (m *memoryTier) Get(id string) (proto.SandboxInfo, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if info, ok := m.sandboxes[id]; ok {
		return info, nil
	}
	return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: "no sandbox " + id}
}

func (m *memoryTier) List() []proto.SandboxInfo {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []proto.SandboxInfo{}
	for _, info := range m.sandboxes {
		out = append(out, info)
	}
	return out
}

// Exec runs "sleep <ms> <name>".
func (m *memoryTier) Exec(ctx context.Context, p proto.ExecParams, _ func(string, string)) (proto.ExecResult, error) {
	words := strings.Fields(p.Command)
	ms, _ := strconv.Atoi(words[1])
	if err := m.take(ctx, ms); err != nil {
		return proto.ExecResult{}, err
	}
	did("exec %s", words[2])
	return proto.ExecResult{Stdout: words[2]}, nil
}

func (m *memoryTier) ReadFile(ctx context.Context, p proto.FileParams) (proto.FileRead, error) {
	if err := m.take(ctx, 50); err != nil {
		return proto.FileRead{}, err
	}
	return proto.FileRead{Data: []byte(p.Path), Mode: 0o644, Size: int64(len(p.Path))}, nil
}

func (m *memoryTier) WriteFile(ctx context.Context, p proto.FileParams, _ []byte) error {
	if err := m.take(ctx, 200); err != nil {
		return err
	}
	did("write %s", p.Path)
	return nil
}

// DialPort reaches this machine's own port, so a port's stream has a real server at its end.
func (m *memoryTier) DialPort(ctx context.Context, _ string, port int) (net.Conn, error) {
	return (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
}

func (m *memoryTier) Snapshots(string) []proto.SnapshotInfo { return nil }
func (m *memoryTier) Usage() (int64, int, int)              { return 0, 0, 0 }

// TestLinkToAGateway is not a test of its own: with KANTEL_LINK_GATEWAY it is kantel-host's whole link to that gateway,
// over sandboxes in memory, until its stdin ends. apps/selfhosted/test/gateway/link-drops.ts runs it and drops the link,
// and apps/cloudflare/test/host-objects-drill.ts resets what holds it.
func TestLinkToAGateway(t *testing.T) {
	gateway := os.Getenv("KANTEL_LINK_GATEWAY")
	if gateway == "" {
		t.Skip("run by apps/selfhosted/test/gateway/link-drops.ts")
	}
	h := &Host{
		cfg: Config{
			Root: t.TempDir(), ControlPlane: gateway, Credential: os.Getenv("KANTEL_LINK_CREDENTIAL"), HostID: os.Getenv("KANTEL_LINK_HOST"),
			// Small enough that this machine's free disk isn't what limits them.
			Sizes: []proto.Size{{Name: "default", VCPUs: 1, MemoryMiB: 128, DiskGiB: 1}}, OvercommitMemory: 1,
		},
		log: slog.New(slog.NewTextHandler(os.Stderr, nil)), version: "test", bySlot: map[int]egress.Rules{},
		tiers: map[string]Tier{microvm.Tier: &memoryTier{sandboxes: map[string]proto.SandboxInfo{}}}, order: []string{microvm.Tier},
		cas: egress.NewCAStore(t.TempDir()),
	}
	h.facts = h.makeFacts()
	h.disk.measuring = true
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		_, _ = io.Copy(io.Discard, os.Stdin)
		cancel()
	}()
	_ = h.Run(ctx, nil)
}
