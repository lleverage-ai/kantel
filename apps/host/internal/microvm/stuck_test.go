package microvm

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// stuckHost is a host on which a sandbox, sbx_new, runs in a VM that doesn't go once it is killed, until letGo, and what it
// has said of it since. It has slot 1.
func stuckHost(t *testing.T) (m *Manager, netm *network.Manager, said *events, letGo func()) {
	t.Helper()
	shorter(t, &fc.KilledExit, 200*time.Millisecond)
	m, netm = standInHost(t, "", "")
	savedMemory(t, m, "snap_1")
	letGo = fctest.StickStandIns(t, m.cfg.Root)
	if _, err := m.Create(t.Context(), proto.CreateParams{SandboxID: "sbx_new", Size: "default", From: "snap_1"}); err != nil {
		t.Fatal(err)
	}
	said = &events{}
	m.cfg.Events = said.add
	return m, netm, said, letGo
}

// stillThere checks that a VM killed and not gone keeps what it has: its directory, its slot and its memory.
func stillThere(t *testing.T, m *Manager, netm *network.Manager, id string) {
	t.Helper()
	if !fileExists(filepath.Join(m.cfg.Root, "sandboxes", id, "vm", fc.DiskFile)) {
		t.Error("its disk was removed from under it")
	}
	link, err := netm.Add(network.EgressNone)
	if err != nil || link.Slot == 1 {
		t.Errorf("another was given its slot: %+v %v", link, err)
	}
	netm.Remove(link)
	if used, _, _ := m.Usage(); used == 0 {
		t.Error("its memory isn't counted")
	}
}

// slotIsFree checks that slot 1 is another's to take.
func slotIsFree(t *testing.T, netm *network.Manager) {
	t.Helper()
	link, err := netm.Add(network.EgressNone)
	if err != nil || link.Slot != 1 {
		t.Errorf("its slot isn't free: %+v %v", link, err)
	}
	netm.Remove(link)
}

// Whatever ends a sandbox's VM says that it hasn't done so while the VM hasn't gone, the second time as the first, and gives
// nothing of it to another. The sandbox is stopping until then, and stopped once the VM has gone, when the same call is done.
func TestNothingIsSaidDoneBeforeItsVMHasGone(t *testing.T) {
	yes, no := true, false
	remove := func(m *Manager) error { return m.Delete(t.Context(), "sbx_new") }
	stop := func(memory *bool) func(m *Manager) error {
		return func(m *Manager) error {
			_, err := m.Stop(t.Context(), proto.StopParams{SandboxID: "sbx_new", SnapshotID: "snap_stop", Memory: memory})
			return err
		}
	}
	reset := func(m *Manager) error {
		_, err := m.Resume(t.Context(), proto.ResumeParams{SandboxID: "sbx_new", Reset: true}, true)
		return err
	}
	for name, c := range map[string]struct {
		call func(m *Manager) error
		// before is done to the running sandbox first.
		before func(m *Manager) error
		// memory is whether it is stopped with its memory, and after the state the call leaves, "" for no sandbox.
		memory bool
		after  string
	}{
		"a delete":   {call: remove},
		"a stop":     {call: stop(&no), after: proto.StateStopped},
		"a pause":    {call: stop(&yes), memory: true, after: proto.StateStopped},
		"a recovery": {call: reset, after: proto.StateRunning},
		"a stop after the host killed it for its memory": {call: stop(&yes), after: proto.StateStopped, before: func(m *Manager) error {
			s, err := m.get("sbx_new")
			if err != nil {
				return err
			}
			return m.KillForMemory("sbx_new", s.machine.Pid())
		}},
	} {
		t.Run(name, func(t *testing.T) {
			m, netm, said, letGo := stuckHost(t)
			if c.before != nil {
				if err := c.before(m); err != nil {
					t.Fatal(err)
				}
			}
			for _, try := range []string{"first", "second"} {
				began := time.Now()
				err := c.call(m)
				var stopped *proto.StoppedError
				if codeOf(err) != proto.ErrUnavailable || errors.As(err, &stopped) {
					t.Fatalf("the %s was answered %v", try, err)
				}
				if took := time.Since(began); took > 5*time.Second {
					t.Errorf("the %s took %v", try, took)
				}
				if info, err := m.Get("sbx_new"); err != nil || info.State != proto.StateStopping {
					t.Errorf("after the %s it is %+v (%v)", try, info, err)
				}
				stillThere(t, m, netm, "sbx_new")
			}
			if has, _ := m.HasSnapshot("snap_stop"); has {
				t.Error("a snapshot was made of a disk that may still be written")
			}
			if rec := recordIn(t, filepath.Join(m.cfg.Root, "sandboxes", "sbx_new", "meta.json")); rec.State != proto.StateStopping {
				t.Errorf("recorded as %s", rec.State)
			}
			// Nothing else takes its disk for a stopped sandbox's.
			if _, err := m.Resume(t.Context(), proto.ResumeParams{SandboxID: "sbx_new"}, false); codeOf(err) != proto.ErrUnavailable {
				t.Errorf("a start was answered %v", err)
			}
			if _, err := m.SaveSnapshot(t.Context(), proto.SnapshotParams{SandboxID: "sbx_new", SnapshotID: "snap_save"}); codeOf(err) != proto.ErrConflict {
				t.Errorf("a save was answered %v", err)
			}
			if _, err := m.ExportSandbox(t.Context(), proto.SandboxExportParams{SandboxID: "sbx_new", Version: "mov_1"}); codeOf(err) != proto.ErrConflict {
				t.Errorf("an export was answered %v", err)
			}

			letGo()
			waitFor(t, "its end", func() bool { return !m.ending.Has(filepath.Join(m.cfg.Root, "sandboxes", "sbx_new", "vm")) })
			if info, err := m.Get("sbx_new"); err != nil || info.State != proto.StateStopped || info.Memory != c.memory || info.Error != "" {
				t.Errorf("once it has gone it is %+v (%v)", info, err)
			}
			slotIsFree(t, netm)
			if used, _, _ := m.Usage(); used != 0 {
				t.Errorf("%d MiB still counted", used)
			}
			var states []string
			for _, info := range said.all() {
				states = append(states, info.State)
			}
			if len(states) != 2 || states[0] != proto.StateStopping || states[1] != proto.StateStopped {
				t.Errorf("it said %v", states)
			}

			if err := c.call(m); err != nil {
				t.Fatalf("once it has gone: %v", err)
			}
			if info, err := m.Get("sbx_new"); (err == nil) != (c.after != "") || info.State != c.after || info.Memory != c.memory {
				t.Errorf("then it is %+v (%v)", info, err)
			}
			if has, _ := m.HasSnapshot("snap_stop"); has != (c.after == proto.StateStopped) {
				t.Errorf("the stop's snapshot is there: %v", has)
			}
			if fileExists(filepath.Join(m.cfg.Root, "sandboxes", "sbx_new")) != (c.after != "") {
				t.Errorf("its directory is there: %v", c.after == "")
			}
		})
	}
}

// A create that failed leaves its VM what it has until that has gone: no other is made there meanwhile, nor is it said to be
// gone. It is no sandbox.
func TestAFailedCreatesVMKeepsWhatItHas(t *testing.T) {
	shorter(t, &fc.KilledExit, 200*time.Millisecond)
	for name, p := range map[string]proto.CreateParams{
		"from a snapshot": {SandboxID: "sbx_new", Size: "default", From: "snap_1"},
		// Its template is booted afresh where its snapshot doesn't restore: not beside the VM that left.
		"from a template's snapshot": {SandboxID: "sbx_new", Size: "default", Template: &proto.TemplateBoot{BaseImage: "kantel/sandbox", Snapshot: "tsn_1"}},
	} {
		t.Run(name, func(t *testing.T) {
			m, netm := standInHost(t, "echo >>../../../launched", "exit 1")
			savedMemory(t, m, "snap_1")
			if p.Template != nil {
				writeFiles(t, m.cfg.Root, map[string]string{"rootfs.ext4": "rootfs"})
				keepTestTemplateSnapshot(t, m, "tsn_1", templateImage{BaseImage: p.Template.BaseImage})
			}
			letGo := fctest.StickStandIns(t, m.cfg.Root)
			dir := filepath.Join(m.cfg.Root, "sandboxes", "sbx_new")
			if _, err := m.Create(t.Context(), p); err == nil {
				t.Fatal("no error")
			}
			stillThere(t, m, netm, "sbx_new")
			if launched, _ := os.ReadFile(filepath.Join(m.cfg.Root, "launched")); len(launched) != 1 {
				t.Errorf("%d VMs were launched there", len(launched))
			}
			if len(m.List()) != 0 {
				t.Errorf("it is a sandbox: %+v", m.List())
			}
			if err := m.Unread("sbx_new"); err != nil {
				t.Errorf("taken for a sandbox whose record can't be read: %v", err)
			}
			if err := m.StillEnding("sbx_new"); codeOf(err) != proto.ErrUnavailable {
				t.Errorf("said to have gone: %v", err)
			}
			if _, err := m.Create(t.Context(), p); codeOf(err) != proto.ErrUnavailable {
				t.Errorf("another create there was answered %v", err)
			}
			letGo()
			waitFor(t, "its end", func() bool { return !m.ending.Has(filepath.Join(dir, "vm")) })
			if fileExists(dir) || m.StillEnding("sbx_new") != nil {
				t.Error("its directory stayed")
			}
			slotIsFree(t, netm)
		})
	}
}

// A start that failed with its VM still there leaves the sandbox stopping, and without the memory it was stopped with: the VM
// may yet write the disk that memory knew.
func TestAFailedStartsVMKeepsWhatItHas(t *testing.T) {
	shorter(t, &fc.KilledExit, 200*time.Millisecond)
	m, netm := standInHost(t, "", "exit 1")
	s := pausedSandbox(t, m)
	letGo := fctest.StickStandIns(t, m.cfg.Root)
	_, err := m.Resume(t.Context(), proto.ResumeParams{SandboxID: s.meta.ID}, false)
	var dropped *proto.MemoryDroppedError
	if !errors.As(err, &dropped) {
		t.Errorf("answered %v", err)
	}
	stillThere(t, m, netm, s.meta.ID)
	if info, _ := m.Get(s.meta.ID); info.State != proto.StateStopping {
		t.Errorf("it is %+v", info)
	}
	letGo()
	waitFor(t, "its end", func() bool { return !m.ending.Has(s.vmDir()) })
	if info, _ := m.Get(s.meta.ID); info.State != proto.StateStopped || info.Memory {
		t.Errorf("once it has gone it is %+v", info)
	}
	slotIsFree(t, netm)
}

// A sandbox paused and started again that a delete leaves has only its disk: the memory of that pause is older than it.
func TestADeleteCutShortLeavesNoMemoryToGoBackTo(t *testing.T) {
	m, _, _, letGo := stuckHost(t)
	s, err := m.get("sbx_new")
	if err != nil {
		t.Fatal(err)
	}
	// As a pause and a start leave it: the memory's files there, and noted.
	writeFiles(t, s.vmDir(), map[string]string{"state": "old", "mem": "old"})
	s.mu.Lock()
	s.meta.Memory = true
	s.mu.Unlock()
	if err := m.Delete(t.Context(), "sbx_new"); codeOf(err) != proto.ErrUnavailable {
		t.Fatalf("answered %v", err)
	}
	meta := filepath.Join(s.dir, "meta.json")
	if rec := recordIn(t, meta); rec.State != proto.StateStopping || rec.Memory {
		t.Errorf("recorded as %s, memory %v", rec.State, rec.Memory)
	}
	letGo()
	waitFor(t, "its end", func() bool { return !m.ending.Has(s.vmDir()) })
	if rec := recordIn(t, meta); rec.State != proto.StateStopped || rec.Memory {
		t.Errorf("once it has gone, recorded as %s, memory %v", rec.State, rec.Memory)
	}
	snap, err := m.SaveSnapshot(t.Context(), proto.SnapshotParams{SandboxID: "sbx_new", SnapshotID: "snap_save"})
	if err != nil || snap.Memory {
		t.Errorf("a snapshot of it: %+v %v", snap, err)
	}
}

// A command that runs through a pause whose VM is slow to go is answered by what came of the pause, once that is known: that
// it carries on in the memory where that was kept, and the error its call broke with where it wasn't.
func TestACommandWaitsToBeToldWhatCameOfASlowPause(t *testing.T) {
	for _, keeps := range []bool{true, false} {
		m, _, _, letGo := stuckHost(t)
		s, err := m.get("sbx_new")
		if err != nil {
			t.Fatal(err)
		}
		writeFiles(t, s.vmDir(), map[string]string{fctest.Silent: "/exec"})
		answered := make(chan error, 1)
		go func() {
			_, err := m.Exec(t.Context(), proto.ExecParams{SandboxID: "sbx_new", Command: "make", CommandID: "cmd_1"}, nil)
			answered <- err
		}()
		waitFor(t, "the command", func() bool { return fileExists(filepath.Join(s.vmDir(), fctest.Held)) })
		if _, err := m.Stop(t.Context(), proto.StopParams{SandboxID: "sbx_new", Memory: &keeps}); codeOf(err) != proto.ErrUnavailable {
			t.Fatalf("the stop was answered %v", err)
		}
		letGo()
		if err := <-answered; err == nil || (codeOf(err) == proto.ErrSuspended) != keeps {
			t.Errorf("with its memory kept (%v) the command was answered %v", keeps, err)
		}
	}
}
