package agent

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/netip"
	"slices"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// fakeMesh records what the host asks of its mesh.
type fakeMesh struct {
	applied []*proto.WelcomeMesh
	peers   [][]proto.MeshPeer
	up      bool
	// addr is its address while up (default fd4b::1).
	addr netip.Addr
	// applying, when set, is sent to as an Apply begins, which then waits for a receive from finish.
	applying, finish chan struct{}
}

func (f *fakeMesh) Facts() *proto.MeshFacts {
	return &proto.MeshFacts{PublicKey: "pub", ListenPort: 51820, Endpoints: []string{"192.0.2.1:51820"}}
}

func (f *fakeMesh) Apply(w *proto.WelcomeMesh) error {
	if f.applying != nil {
		f.applying <- struct{}{}
		<-f.finish
	}
	f.applied = append(f.applied, w)
	f.up = w != nil
	return nil
}

func (f *fakeMesh) SetPeers(peers []proto.MeshPeer) { f.peers = append(f.peers, peers) }

func (f *fakeMesh) Health() *proto.MeshHealth {
	if !f.up {
		return nil
	}
	return &proto.MeshHealth{Address: "fd4b::1", Peers: []proto.MeshPeerHealth{{HostID: "host_b", Path: proto.MeshPathDirect, RTTMs: 0.4}}}
}

func (f *fakeMesh) Prefix() (netip.Prefix, bool) {
	return netip.MustParsePrefix("fd4b::/48"), f.up
}

func (f *fakeMesh) Address() (netip.Addr, bool) {
	if f.addr.IsValid() {
		return f.addr, f.up
	}
	return netip.MustParseAddr("fd4b::1"), f.up
}

func (f *fakeMesh) PeerAt(addr netip.Addr) (string, bool) {
	if f.up && addr == netip.MustParseAddr("fd4b::2") {
		return "host_b", true
	}
	return "", false
}

func (f *fakeMesh) Close() {}

// A host with the mesh says so in its hello, follows each welcome's mesh (down without one), takes mesh.peers, reports
// its peers' health while up, and keeps sandboxes' proxy off the mesh's prefix; one without says and does none of it.
func TestHostMesh(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	without := &Host{tiers: map[string]Tier{}, log: log}
	if f := without.makeFacts(); slices.Contains(f.Features, proto.FeatureMesh) || without.Facts().Mesh != nil {
		t.Fatal("a host without the mesh reports it")
	}
	without.applyWelcome(context.Background(), &proto.Welcome{Mesh: &proto.WelcomeMesh{Address: "fd4b::1", Prefix: "fd4b::/48"}}, nil)
	without.meshChanges.settle(context.Background())
	(&session{host: without}).text(context.Background(), proto.Message{Type: "mesh.peers"}, nil)
	if without.meshDenied() != nil {
		t.Fatal("a mesh prefix denied without a mesh")
	}

	m := &fakeMesh{}
	h := &Host{tiers: map[string]Tier{}, log: log, mesh: m}
	h.facts = h.makeFacts()
	f := h.Facts()
	if !slices.Contains(f.Features, proto.FeatureMesh) || f.Mesh == nil || f.Mesh.PublicKey != "pub" {
		t.Fatalf("facts: %v %+v", f.Features, f.Mesh)
	}
	raw, _ := json.Marshal(proto.Hello{Facts: f})
	var hello struct {
		Facts struct {
			Mesh map[string]any `json:"mesh"`
		} `json:"facts"`
	}
	if json.Unmarshal(raw, &hello) != nil || hello.Facts.Mesh["publicKey"] != "pub" || hello.Facts.Mesh["listenPort"] != float64(51820) {
		t.Fatalf("hello: %s", raw)
	}
	if h.Capacity().Mesh != nil || h.meshDenied() != nil {
		t.Fatal("health or a denied prefix before the mesh is up")
	}

	var welcome proto.Message
	if err := json.Unmarshal([]byte(`{"type":"welcome","welcome":{"hostId":"host_a","heartbeatSeconds":15,"mesh":{"address":"fd4b::1","prefix":"fd4b::/48","peers":[{"hostId":"host_b","publicKey":"k","address":"fd4b::2","endpoints":["192.0.2.2:51820"]}]}}}`), &welcome); err != nil {
		t.Fatal(err)
	}
	h.applyWelcome(context.Background(), welcome.Welcome, nil)
	h.meshChanges.settle(context.Background())
	if len(m.applied) != 1 || m.applied[0] == nil || m.applied[0].Peers[0].HostID != "host_b" || m.applied[0].Peers[0].Endpoints[0] != "192.0.2.2:51820" {
		t.Fatalf("applied: %+v", m.applied)
	}
	if c := h.Capacity(); c.Mesh == nil || c.Mesh.Peers[0].HostID != "host_b" {
		t.Fatalf("capacity: %+v", c.Mesh)
	}
	if d := h.meshDenied(); len(d) != 1 || d[0].String() != "fd4b::/48" {
		t.Fatalf("denied: %v", d)
	}

	var peers proto.Message
	if err := json.Unmarshal([]byte(`{"type":"mesh.peers","peers":[{"hostId":"host_c","publicKey":"c","address":"fd4b::3","endpoints":[]}]}`), &peers); err != nil {
		t.Fatal(err)
	}
	s := &session{host: h}
	s.text(context.Background(), peers, nil)
	h.meshChanges.settle(context.Background())
	s.text(context.Background(), proto.Message{Type: "mesh.peers"}, nil)
	h.meshChanges.settle(context.Background())
	if len(m.peers) != 2 || m.peers[0][0].HostID != "host_c" || len(m.peers[1]) != 0 {
		t.Fatalf("mesh.peers: %+v", m.peers)
	}

	// A welcome without a mesh (the pool's sync turned off, or a control plane without the mesh) takes it down.
	h.applyWelcome(context.Background(), &proto.Welcome{HostID: "host_a"}, nil)
	h.meshChanges.settle(context.Background())
	if len(m.applied) != 2 || m.applied[1] != nil || h.Capacity().Mesh != nil {
		t.Fatalf("applied: %+v", m.applied)
	}
}

// A network change that takes its time holds up only what goes over the mesh: the host answers its calls meanwhile, and
// of what Kantel says before it is done, the newest alone is applied after it, a list of peers after its welcome.
func TestASlowMeshChangeHoldsUpNoCall(t *testing.T) {
	m := &fakeMesh{applying: make(chan struct{}), finish: make(chan struct{})}
	tier := linkTier{newHeldTier()}
	h := hostWith(t, tier)
	h.mesh = m
	conns := runLinked(t, h)
	l := next(t, conns)
	<-m.applying // The first welcome's.

	say := func(message string) {
		t.Helper()
		if err := l.c.Write(context.Background(), websocket.MessageText, []byte(message)); err != nil {
			t.Fatal(err)
		}
	}
	welcome := func(pool, address string) {
		say(`{"type":"welcome","welcome":{"hostId":"host_a","poolId":"` + pool + `","mesh":{"address":"` + address + `","prefix":"fd4b::/48","peers":[]}}}`)
	}
	welcome("pool_a", "fd4b::1")
	say(`{"type":"mesh.peers","peers":[{"hostId":"host_old"}]}`)
	welcome("pool_b", "fd4b::9")
	say(`{"type":"mesh.peers","peers":[{"hostId":"host_b"}]}`)
	say(`{"type":"mesh.peers","peers":[{"hostId":"host_c"}]}`)
	l.send(proto.Message{ID: "c1", Method: "no.such.method"}, struct{}{})
	if got := l.result(); got.ID != "c1" {
		t.Fatalf("answered %+v", got)
	}
	// What needs no network change was in place before the call.
	if h.pool() != "pool_b" {
		t.Errorf("the pool is %q", h.pool())
	}
	up := make(chan bool, 1)
	go func() { up <- h.meshUp(context.Background()) }()
	select {
	case <-up:
		t.Error("what needs the mesh didn't wait for the change under way")
	case <-time.After(20 * time.Millisecond):
	}

	m.finish <- struct{}{}
	<-m.applying
	m.finish <- struct{}{}
	if !<-up {
		t.Error("the mesh isn't up")
	}
	if len(m.applied) != 2 || m.applied[0] != nil || m.applied[1].Address != "fd4b::9" {
		t.Errorf("applied %+v", m.applied)
	}
	if len(m.peers) != 1 || m.peers[0][0].HostID != "host_c" {
		t.Errorf("peers %+v", m.peers)
	}
}

// Closed, the host's mesh stays as it is left: a change under way is waited for, and one still waiting never comes.
func TestMeshChangesEndWithTheHost(t *testing.T) {
	var c meshChanges
	began, finish := make(chan struct{}), make(chan struct{})
	var applied []string
	c.setWelcome(func() {
		close(began)
		<-finish
		applied = append(applied, "first")
	})
	<-began
	c.setWelcome(func() { applied = append(applied, "second") })
	time.AfterFunc(20*time.Millisecond, func() { close(finish) })
	c.close()
	if len(applied) != 1 || applied[0] != "first" {
		t.Fatalf("applied %v", applied)
	}
	c.setPeers(func() { t.Error("a change after the host closed") })
	c.settle(context.Background())
}
