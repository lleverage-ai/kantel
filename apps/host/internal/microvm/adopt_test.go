package microvm

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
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

// leftOn is what a run before m left, as its start finds it.
func leftOn(t *testing.T, m *Manager) leftovers {
	t.Helper()
	left, err := m.findLeftovers()
	if err != nil {
		t.Fatal(err)
	}
	return left
}

// adoptAll has m take on the sandboxes a run before it left.
func adoptAll(t *testing.T, m *Manager) {
	t.Helper()
	m.adopt(leftOn(t, m))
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

// unreadRecords are the ways a sandbox's record can't be taken as the host starts, each done to the record at path.
var unreadRecords = map[string]func(path string) error{
	"torn":      func(path string) error { return os.WriteFile(path, []byte(`{"id": "sbx_`), 0o600) },
	"empty":     func(path string) error { return os.WriteFile(path, nil, 0o600) },
	"another's": func(path string) error { return os.WriteFile(path, []byte(`{"id": "sbx_b"}`), 0o600) },
	"unread":    func(path string) error { return errors.Join(os.Remove(path), os.Mkdir(path, 0o700)) },
}

// A VM left running whose record can't be read has no one to account for it: it is ended as the host starts, once its
// guest has written its disk out, so the slot and the memory another is given are never still its own. Its directory
// is left as it was, for an operator, and a create of its ID is refused rather than made over its disk.
func TestAVMWhoseRecordCantBeReadIsEndedAndItsDiskKept(t *testing.T) {
	for name, spoil := range unreadRecords {
		t.Run(name, func(t *testing.T) {
			root := leftRunning(t, "sbx_a")
			dir := filepath.Join(root, "sandboxes", "sbx_a")
			synced := guestThatSyncs(t, filepath.Join(dir, "vm"))
			disk := filepath.Join(dir, "vm", fc.DiskFile)
			raw, err := os.ReadFile(filepath.Join(dir, "vm", fc.PidFile))
			pid, convErr := strconv.Atoi(string(raw))
			if err := errors.Join(err, convErr, os.WriteFile(disk, []byte("its only disk"), 0o600), spoil(filepath.Join(dir, "meta.json"))); err != nil {
				t.Fatal(err)
			}
			netm := dryNetwork(t)
			m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: netm, Log: slog.New(slog.DiscardHandler)})
			if err != nil {
				t.Fatal(err)
			}
			defer m.Close()
			if !leftoverGone(pid) {
				link, err := netm.Add(network.EgressNone)
				memory, _, _ := m.Usage()
				t.Errorf("it runs on, with %d MiB counted, and a new sandbox was given slot %d (%v)", memory, link.Slot, err)
			}
			if !synced.Load() {
				t.Error("ended with its guest's writes still in its memory")
			}
			if len(m.List()) != 0 {
				t.Errorf("listed %+v", m.List())
			}
			if _, err := m.Create(t.Context(), proto.CreateParams{SandboxID: "sbx_a", Size: "default"}); err == nil || !strings.Contains(err.Error(), "can't be read") {
				t.Errorf("a create of its ID: %v", err)
			}
			if m.Unread("sbx_a") == nil || m.Unread("sbx_none") != nil {
				t.Errorf("unread: %v, and with nothing there %v", m.Unread("sbx_a"), m.Unread("sbx_none"))
			}
			// Put right, it is still not this run's to make another over, until the host starts again.
			record := filepath.Join(dir, "meta.json")
			if err := errors.Join(os.RemoveAll(record), os.WriteFile(record, []byte(`{"id":"sbx_a","state":"stopped"}`), 0o600)); err != nil {
				t.Fatal(err)
			}
			if _, err := m.Create(t.Context(), proto.CreateParams{SandboxID: "sbx_a", Size: "default"}); err == nil || m.Unread("sbx_a") == nil {
				t.Errorf("a create over its record put right: %v", err)
			}
			if kept, err := os.ReadFile(disk); err != nil || string(kept) != "its only disk" {
				t.Errorf("its disk: %q %v", kept, err)
			}
		})
	}
}

// guestThatSyncs serves a guest agent in the VM whose directory is vm, and says whether it was asked to sync.
func guestThatSyncs(t *testing.T, vm string) *atomic.Bool {
	t.Helper()
	ln, err := net.Listen("unix", filepath.Join(vm, fc.VsockSocket))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	synced := &atomic.Bool{}
	go func() {
		_ = http.Serve(fctest.VsockListener{Listener: ln}, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/sync" {
				synced.Store(true)
			}
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))
	}()
	return synced
}

// A record is read once as the host starts, and everything there goes by that: a VM left running whose record would be read
// no more the next time is taken on all the same, not passed over with its Firecracker running on, its slot and its memory
// another's to be given.
func TestARecordIsReadOnceAsTheHostStarts(t *testing.T) {
	root := leftRunning(t, "sbx_a")
	record := filepath.Join(root, "sandboxes", "sbx_a", "meta.json")
	whole, err := os.ReadFile(record)
	if err := errors.Join(err, os.Remove(record), syscall.Mkfifo(record, 0o600)); err != nil {
		t.Fatal(err)
	}
	go func() {
		for what := whole; ; what = []byte(`{"id": "`) {
			// Opened once someone reads it.
			f, err := os.OpenFile(record, os.O_WRONLY, 0)
			if err != nil {
				return
			}
			_, _ = f.Write(what)
			_ = f.Close()
			// Until that reader has gone, so that one read isn't taken for two.
			time.Sleep(50 * time.Millisecond)
		}
	}()
	m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: dryNetwork(t), Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if info, err := m.Get("sbx_a"); err != nil || info.State != proto.StateRunning {
		t.Errorf("%+v %v", info, err)
	}
}

// What the host didn't make is left alone as it starts: another name of a healthy sandbox's directory, whose record isn't
// that name's, ends nothing there, and a copy of a live fork's snapshot isn't deleted as the fork's own is.
func TestAStartLeavesWhatTheHostDidntMake(t *testing.T) {
	root := leftRunning(t, "sbx_a")
	sandboxes, snapshots := filepath.Join(root, "sandboxes"), filepath.Join(root, "snapshots")
	own, backup := filepath.Join(snapshots, "snap_fork"), filepath.Join(snapshots, "snap_fork.bak")
	record, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: "snap_fork"}, Transient: true})
	if err := errors.Join(
		os.Symlink("sbx_a", filepath.Join(sandboxes, "backup")),
		os.MkdirAll(own, 0o700), os.WriteFile(filepath.Join(own, "meta.json"), record, 0o600),
		os.MkdirAll(backup, 0o700), os.WriteFile(filepath.Join(backup, "meta.json"), record, 0o600),
	); err != nil {
		t.Fatal(err)
	}
	m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: dryNetwork(t), Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	raw, _ := os.ReadFile(filepath.Join(sandboxes, "sbx_a", "vm", fc.PidFile))
	pid, err := strconv.Atoi(string(raw))
	if info, gone := m.Get("sbx_a"); err != nil || gone != nil || info.State != proto.StateRunning || leftoverGone(pid) {
		t.Errorf("the sandbox with another name: %+v %v, its VM gone %v (%v)", info, gone, leftoverGone(pid), err)
	}
	if fileExists(own) || !fileExists(backup) {
		t.Errorf("the fork's snapshot there %v, its copy there %v", fileExists(own), fileExists(backup))
	}
}

// Healthy VMs are taken on while those whose records can't be read are still being ended, which is done for all of them
// together; and nothing new is given a slot until every one of them has gone.
func TestEndingVMsHoldsUpNoHealthyOne(t *testing.T) {
	shorter(t, &stopSyncTimeout, time.Second)
	unread := []string{"sbx_b", "sbx_c", "sbx_d"}
	root := leftRunning(t, append([]string{"sbx_a"}, unread...)...)
	var pids []int
	for _, id := range unread {
		vm := filepath.Join(root, "sandboxes", id, "vm")
		// A guest that takes the call and never answers it.
		ln, err := net.Listen("unix", filepath.Join(vm, fc.VsockSocket))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ln.Close() })
		raw, err := os.ReadFile(filepath.Join(vm, fc.PidFile))
		pid, convErr := strconv.Atoi(string(raw))
		if err := errors.Join(err, convErr, unreadRecords["torn"](filepath.Join(root, "sandboxes", id, "meta.json"))); err != nil {
			t.Fatal(err)
		}
		pids = append(pids, pid)
	}
	left := func() int { return len(slices.DeleteFunc(slices.Clone(pids), leftoverGone)) }
	netm := dryNetwork(t)
	var adoptedBeside, given, givenBeside atomic.Int32
	netm.Fail = func(c string) error {
		if strings.HasPrefix(c, "iptables-restore ") && strings.Contains(c, "-i kt1 ") {
			adoptedBeside.CompareAndSwap(0, int32(left()))
		}
		if strings.HasPrefix(c, "ip tuntap add ") {
			given.Add(1)
			givenBeside.Add(int32(left()))
		}
		return nil
	}
	image := filepath.Join(root, "image")
	if err := os.WriteFile(image, []byte("image"), 0o600); err != nil {
		t.Fatal(err)
	}
	began := time.Now()
	m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: netm, Rootfs: image, Kernel: image, SharedTemplate: true, Log: slog.New(slog.NewTextHandler(t.Output(), nil))})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	took := time.Since(began)
	if left() != 0 {
		t.Errorf("%d still run as the host takes work", left())
	}
	if took >= 2*stopSyncTimeout {
		t.Errorf("the host's start took %v", took)
	}
	if adoptedBeside.Load() != 3 {
		t.Errorf("the healthy VM's network was put back once %d of 3 were left", adoptedBeside.Load())
	}
	// Its own shared templates boot in slots of their own.
	waitFor(t, "a template's link", func() bool { return given.Load() > 0 })
	if givenBeside.Load() != 0 {
		t.Error("a slot was given with VMs still to end")
	}
}
