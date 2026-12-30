package agent

import (
	"context"
	"net/netip"
	"path/filepath"
	"sync"

	"github.com/lleverage-ai/kantel/apps/host/internal/mesh"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// hostMesh is the host's side of its pool's mesh (mesh.Mesh), an interface so tests can stand in for it.
type hostMesh interface {
	Facts() *proto.MeshFacts
	Apply(w *proto.WelcomeMesh) error
	SetPeers(peers []proto.MeshPeer)
	Health() *proto.MeshHealth
	Prefix() (netip.Prefix, bool)
	Address() (netip.Addr, bool)
	PeerAt(addr netip.Addr) (string, bool)
	Close()
}

// startMesh makes the host's mesh key (on its first start) and readies the mesh, unless MeshPort is -1 or the machine
// can't run it; then the host doesn't report FeatureMesh. The device comes up with a welcome's mesh.
func (h *Host) startMesh() {
	if h.cfg.MeshPort < 0 {
		return
	}
	if err := mesh.Available(); err != nil {
		h.log.Warn("no pool mesh on this host", "error", err)
		return
	}
	m, err := mesh.New(mesh.Config{
		Dir: filepath.Join(h.cfg.Root, "mesh"), Port: h.cfg.MeshPort, Endpoints: h.cfg.MeshEndpoints,
		Log: h.log.With("part", "mesh"),
	})
	if err != nil {
		h.log.Warn("no pool mesh on this host", "error", err)
		return
	}
	h.mesh = m
}

// meshDenied is the pool mesh's prefix while the host is in one (egress.Destinations.Denied).
func (h *Host) meshDenied() []netip.Prefix {
	if h.mesh == nil {
		return nil
	}
	if p, ok := h.mesh.Prefix(); ok {
		return []netip.Prefix{p}
	}
	return nil
}

// meshChanges applies what Kantel says of the host's place in its pool's mesh, one change at a time in the order it was
// said, apart from the link's reader: names are looked up and commands run for one, and the host's calls mustn't wait
// for that. What of the host needs a change that was said before it waits for it itself (settle).
type meshChanges struct {
	mu sync.Mutex
	// welcome and peers wait to be applied, in that order: the newest of each, as a welcome says all a mesh.peers does.
	welcome, peers func()
	// settled is closed once nothing waits or is being applied; nil when nothing is.
	settled chan struct{}
	closed  bool
}

func (c *meshChanges) setWelcome(apply func()) { c.set(func() { c.welcome, c.peers = apply, nil }) }
func (c *meshChanges) setPeers(apply func())   { c.set(func() { c.peers = apply }) }

func (c *meshChanges) set(wait func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return
	}
	wait()
	if c.settled == nil {
		c.settled = make(chan struct{})
		go c.apply()
	}
}

func (c *meshChanges) apply() {
	for {
		c.mu.Lock()
		next := []func(){c.welcome, c.peers}
		c.welcome, c.peers = nil, nil
		if next[0] == nil && next[1] == nil {
			close(c.settled)
			c.settled = nil
			c.mu.Unlock()
			return
		}
		c.mu.Unlock()
		for _, apply := range next {
			if apply != nil {
				apply()
			}
		}
	}
}

// settle waits until the changes said so far are applied, or ctx ends.
func (c *meshChanges) settle(ctx context.Context) {
	c.mu.Lock()
	settled := c.settled
	c.mu.Unlock()
	if settled == nil {
		return
	}
	select {
	case <-settled:
	case <-ctx.Done():
	}
}

// close drops what waits and waits for the one being applied, so nothing brings the mesh up again after it.
func (c *meshChanges) close() {
	c.mu.Lock()
	c.closed, c.welcome, c.peers = true, nil, nil
	c.mu.Unlock()
	c.settle(context.Background())
}

// meshUp says whether the host is in its pool's mesh, once what Kantel has said of it is applied.
func (h *Host) meshUp(ctx context.Context) bool {
	h.meshChanges.settle(ctx)
	_, up := h.mesh.Address()
	return up
}
