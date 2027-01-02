package microvm

import (
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// leftRunning is a state directory with sandboxes a previous run left running, in slots 1 on, whose Firecrackers take a
// connection and never answer.
func leftRunning(t *testing.T, ids ...string) string {
	t.Helper()
	return leftRunningWith(t, func(vm string) {
		ln, err := net.Listen("unix", filepath.Join(vm, fc.APISocket))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ln.Close() })
	}, ids...)
}

// leftRunningWith is leftRunning with each VM's API served by serve, in the VM's directory.
func leftRunningWith(t *testing.T, serve func(vm string), ids ...string) string {
	t.Helper()
	// A short directory: a Unix socket's path is at most 108 bytes.
	root, err := os.MkdirTemp("", "kh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	for i, id := range ids {
		dir := filepath.Join(root, "sandboxes", id)
		cmd := startLeftover(t, filepath.Join(dir, "vm"))
		serve(filepath.Join(dir, "vm"))
		raw, _ := json.Marshal(meta{ID: id, Size: "default", State: proto.StateRunning, Slot: i + 1, Pid: cmd.Process.Pid})
		if err := os.WriteFile(filepath.Join(dir, "meta.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func dryNetwork(t *testing.T) *network.Manager {
	t.Helper()
	netm, err := network.New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	netm.Commands = nil
	return netm
}

// A restart puts back the network of every sandbox it finds running with one write, and none waits for a Firecracker
// that doesn't answer.
func TestAdoptPutsEveryNetworkBackFirst(t *testing.T) {
	root := leftRunning(t, "sbx_a", "sbx_b", "sbx_c")
	netm := dryNetwork(t)
	began := time.Now()
	m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: netm, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if took := time.Since(began); took >= adoptAPITimeout {
		t.Errorf("the host's start took %v", took)
	}
	writes := slices.DeleteFunc(slices.Clone(netm.Commands), func(c string) bool { return !strings.HasPrefix(c, "iptables-restore ") })
	if len(writes) != 1 || !strings.Contains(writes[0], "-i kt1 ") || !strings.Contains(writes[0], "-i kt2 ") || !strings.Contains(writes[0], "-i kt3 ") {
		t.Errorf("wrote %q", writes)
	}
	for _, info := range m.List() {
		if info.State != proto.StateRunning || info.Health != "" {
			t.Errorf("%+v", info)
		}
	}
}

// A sandbox whose rules can't be put back runs on with its network off, says so in its health, and is back, with a later
// stamp, once a retry works.
func TestASandboxWithoutItsRulesSaysItsNetworkIsOff(t *testing.T) {
	fastHealth(t)
	// Its agent, which there is none of here, is never what its health is about.
	healthMisses = 1 << 30
	root := leftRunning(t, "sbx_a")
	netm := dryNetwork(t)
	var broken atomic.Bool
	broken.Store(true)
	netm.Fail = func(c string) error {
		if broken.Load() && strings.HasPrefix(c, "iptables-restore ") {
			return errors.New("no")
		}
		return nil
	}
	ev := &events{}
	m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: netm, Events: ev.add, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	off, err := m.Get("sbx_a")
	if err != nil || off.State != proto.StateRunning || off.Health != proto.HealthUnresponsive || off.HealthReason != networkOffReason {
		t.Fatalf("%+v %v", off, err)
	}
	broken.Store(false)
	waitFor(t, "its network", func() bool { return len(ev.all()) > 0 })
	if on := ev.all()[0]; on.State != proto.StateRunning || on.Health != "" || on.HealthAt <= off.HealthAt {
		t.Fatalf("%+v, after %+v", on, off)
	}
	// And off again when a change of its egress can't be written.
	broken.Store(true)
	if err := m.SetEgress("sbx_a", &proto.Egress{Mode: network.EgressNone}); err == nil {
		t.Fatal("no error")
	}
	if now, _ := m.Get("sbx_a"); now.HealthReason != networkOffReason {
		t.Fatalf("%+v", now)
	}
}

// fastAsk has an adopted VM's Firecracker asked again quickly, and given up on after giveUp.
func fastAsk(t *testing.T, giveUp time.Duration) {
	t.Helper()
	first, most, was := adoptAskFirst, adoptAskMost, adoptGiveUp
	adoptAskFirst, adoptAskMost, adoptGiveUp = 5*time.Millisecond, 20*time.Millisecond, giveUp
	t.Cleanup(func() { adoptAskFirst, adoptAskMost, adoptGiveUp = first, most, was })
}

// A VM the previous run left paused is resumed, and one left running isn't asked to; one that won't resume is stopped,
// its disk kept, with an error that says why, rather than frozen and reported running.
func TestAdoptResumesAVMLeftPaused(t *testing.T) {
	adopt := func(t *testing.T, api *fakeVMAPI) (*Manager, *events) {
		t.Helper()
		root := leftRunningWith(t, func(vm string) { api.serve(t, vm) }, "sbx_a")
		ev := &events{}
		m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: dryNetwork(t), Events: ev.add, Log: slog.New(slog.DiscardHandler)})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(m.Close)
		return m, ev
	}
	t.Run("paused", func(t *testing.T) {
		api := &fakeVMAPI{paused: true, holdResume: make(chan struct{})}
		m, _ := adopt(t, api)
		// The hello's list has it while its resume is waited for.
		waitFor(t, "the resume asked for", api.resuming.Load)
		listed := make(chan []proto.SandboxInfo, 1)
		go func() { listed <- m.List() }()
		select {
		case all := <-listed:
			if len(all) != 1 || all[0].State != proto.StateRunning || all[0].HealthAt == 0 {
				t.Errorf("%+v", all)
			}
		case <-time.After(5 * time.Second):
			t.Error("the list waited for the resume")
		}
		close(api.holdResume)
		waitFor(t, "the resume", func() bool { _, paused := api.state(); return !paused })
		if info, err := m.Get("sbx_a"); err != nil || info.State != proto.StateRunning || info.Error != "" {
			t.Fatalf("%+v, %v", info, err)
		}
	})
	t.Run("running", func(t *testing.T) {
		api := &fakeVMAPI{}
		adopt(t, api)
		waitFor(t, "its state asked", func() bool { return api.wasAsked() > 0 })
		if asked, _ := api.state(); len(asked) != 0 {
			t.Fatalf("asked for %v", asked)
		}
	})
	t.Run("paused, and slow to say so", func(t *testing.T) {
		fastAsk(t, time.Minute)
		api := &fakeVMAPI{paused: true, failStates: 3}
		m, _ := adopt(t, api)
		waitFor(t, "the resume", func() bool { _, paused := api.state(); return !paused })
		if info, err := m.Get("sbx_a"); err != nil || info.State != proto.StateRunning || info.Error != "" {
			t.Fatalf("%+v, %v", info, err)
		}
	})
	// Neither it nor its guest ever says: it is stopped, and says why.
	t.Run("never says, its guest silent", func(t *testing.T) {
		fastHealth(t)
		fastAsk(t, 500*time.Millisecond)
		m, ev := adopt(t, &fakeVMAPI{paused: true, failStates: 1 << 30})
		waitFor(t, "its exit", func() bool {
			all := ev.all()
			return len(all) > 0 && all[len(all)-1].State == proto.StateStopped
		})
		if info, err := m.Get("sbx_a"); err != nil || info.State != proto.StateStopped || info.Error != killedUnanswering || info.Memory {
			t.Fatalf("%+v, %v", info, err)
		}
	})
	// Its guest answers when it is asked at last, so it isn't paused: it runs on.
	t.Run("never says, its guest answering", func(t *testing.T) {
		fastAsk(t, 300*time.Millisecond)
		m, _ := adopt(t, &fakeVMAPI{failStates: 1 << 30})
		guest := &fakeHealth{}
		guest.answering.Store(true)
		s := m.sandboxes["sbx_a"]
		s.mu.Lock()
		s.probe = guest
		// Found silent before, which says nothing of now.
		s.unresponsive = "its guest agent doesn't answer"
		s.mu.Unlock()
		waitFor(t, "its guest asked", func() bool { return guest.asked.Load() > 0 })
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.killed != nil || s.meta.State != proto.StateRunning {
			t.Fatalf("stopped: %+v", s.meta)
		}
	})
	// A snapshot of this run's held the sandbox as the time ran out, and resumed its VM, which says so now.
	t.Run("says once its lock is let go", func(t *testing.T) {
		fastAsk(t, 100*time.Millisecond)
		api := &fakeVMAPI{failStates: 1 << 30}
		m, _ := adopt(t, api)
		waitFor(t, "its state asked", func() bool { return api.wasAsked() > 0 })
		s := m.sandboxes["sbx_a"]
		s.mu.Lock()
		s.unresponsive = "its guest agent doesn't answer"
		time.Sleep(200 * time.Millisecond)
		asked := api.wasAsked()
		api.mu.Lock()
		api.failStates = 0
		api.mu.Unlock()
		s.mu.Unlock()
		waitFor(t, "its state asked again", func() bool { return api.wasAsked() > asked })
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.killed != nil || s.meta.State != proto.StateRunning {
			t.Fatalf("stopped: %+v", s.meta)
		}
	})
	t.Run("won't resume", func(t *testing.T) {
		m, ev := adopt(t, &fakeVMAPI{paused: true, failResume: true})
		waitFor(t, "its exit", func() bool { return len(ev.all()) > 0 })
		if info, err := m.Get("sbx_a"); err != nil || info.State != proto.StateStopped || info.Error != killedPaused {
			t.Fatalf("%+v, %v", info, err)
		}
	})
}

// A sandbox whose directory can't be removed is still there, its machine gone, so its delete asked again ends it: what an
// upgrade that couldn't delete its microVM counts on.
func TestADeleteThatFailedIsDoneWhenAskedAgain(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root removes what nobody else may")
	}
	m, err := New(Config{Root: leftRunning(t, "sbx_a"), Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: dryNetwork(t), Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	s := m.sandboxes["sbx_a"]
	machine, stuck := s.machine, filepath.Join(s.dir, "stuck")
	if err := errors.Join(os.MkdirAll(filepath.Join(stuck, "in"), 0o700), os.Chmod(stuck, 0o500)); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(stuck, 0o700)
	if err := m.Delete(t.Context(), "sbx_a"); err == nil || !m.Has("sbx_a") {
		t.Fatalf("deleted with its directory there: %v, still there %v", err, m.Has("sbx_a"))
	}
	select {
	case <-machine.Done():
	case <-time.After(10 * time.Second):
		t.Fatal("its machine runs on")
	}
	if err := os.Chmod(stuck, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := m.Delete(t.Context(), "sbx_a"); err != nil || m.Has("sbx_a") || fileExists(s.dir) {
		t.Fatalf("asked again: %v, still there %v", err, m.Has("sbx_a"))
	}
}
