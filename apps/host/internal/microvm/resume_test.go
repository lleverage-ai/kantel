package microvm

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// unwritable has a sandbox's record take no write, as a full disk would, run in its VM's directory.
const unwritable = "rm -f ../meta.json && mkdir -p ../meta.json/full"

// pausedSandbox is sbx_1, stopped with its memory.
func pausedSandbox(t *testing.T, m *Manager) *sandbox {
	t.Helper()
	s := &sandbox{dir: filepath.Join(m.cfg.Root, "sandboxes", "sbx_1"), meta: meta{ID: "sbx_1", Size: "default", State: proto.StateStopped, Memory: true}}
	writeFiles(t, s.vmDir(), map[string]string{"state": "state", "mem": "mem", fc.DiskFile: "disk"})
	if err := m.writeMeta(s); err != nil {
		t.Fatal(err)
	}
	m.sandboxes[s.meta.ID] = s
	return s
}

func recordIn(t *testing.T, path string) (rec meta) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatal(err)
	}
	return rec
}

// ended says the Firecracker that last ran in vm has gone.
func ended(t *testing.T, vm string) bool {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(vm, fc.PidFile))
	if err != nil {
		t.Fatal("no machine was started: ", err)
	}
	pid, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
	return leftoverGone(pid)
}

// letGo has the host that started s's machine take no more notice of it, as one that has stopped doesn't.
func letGo(s *sandbox) *fc.Machine {
	s.mu.Lock()
	defer s.mu.Unlock()
	machine := s.machine
	s.machine = nil
	return machine
}

// A start's record says it runs, and in which slot, before its machine does; the host that restarts before the start ends
// ends that machine, and has the sandbox stopped without the memory its disk has left behind.
func TestARestartDuringAStartEndsItsMachine(t *testing.T) {
	m, _ := standInHost(t, "", "cp ../meta.json ../ran.json")
	s := pausedSandbox(t, m)
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err != nil {
		t.Fatal(err)
	}
	slot := s.link.Slot
	letGo(s)
	ran := recordIn(t, filepath.Join(s.dir, "ran.json"))
	if ran.State != proto.StateRunning || ran.Slot != slot {
		t.Fatalf("the record as its machine ran: %+v", ran)
	}
	// As the restart finds it: that record, and the machine.
	raw, _ := os.ReadFile(filepath.Join(s.dir, "ran.json"))
	writeFiles(t, s.dir, map[string]string{"meta.json": string(raw)})
	netm, err := network.New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	again, err := New(Config{Root: m.cfg.Root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: netm, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	if !ended(t, s.vmDir()) {
		t.Error("its machine runs on")
	}
	if info, err := again.Get("sbx_1"); err != nil || info.State != proto.StateStopped || info.Memory || info.Error == "" {
		t.Errorf("%+v %v", info, err)
	}
}

// A sandbox started from its memory, whose machine is gone when the host starts again (a power cut, say), has none: what it
// was stopped with is older than its disk.
func TestMemoryFromBeforeARunThatEndedUnseenIsGone(t *testing.T) {
	m, _ := standInHost(t, "", "")
	s := pausedSandbox(t, m)
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err != nil {
		t.Fatal(err)
	}
	record, err := os.ReadFile(filepath.Join(s.dir, "meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	letGo(s).Kill()
	writeFiles(t, s.dir, map[string]string{"meta.json": string(record)})
	again, err := New(Config{Root: m.cfg.Root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	defer again.Close()
	if info, err := again.Get("sbx_1"); err != nil || info.State != proto.StateStopped || info.Memory {
		t.Errorf("%+v %v", info, err)
	}
}

// A start whose record can't be written leaves nothing running: not its machine, nor its link. Its memory is kept only if
// its machine wrote on none of its disks, and the next start works.
func TestAStartThatCantBeRecordedEndsItsMachine(t *testing.T) {
	for name, c := range map[string]struct {
		runs   string
		memory bool
	}{
		"its disk as it was": {unwritable, true},
		"its disk written":   {unwritable + " && echo more >>" + fc.DiskFile, false},
		"a sticky disk's":    {unwritable + " && echo more >>" + stickyDriveFile(1), false},
	} {
		t.Run(name, func(t *testing.T) {
			// Once: the next start finds no obstacle.
			m, netm := standInHost(t, "", "[ -e ../once ] || { touch ../once && "+c.runs+"; }")
			s := pausedSandbox(t, m)
			s.meta.StickyDrives = 2
			writeFiles(t, s.vmDir(), map[string]string{stickyDriveFile(0): "", stickyDriveFile(1): "sticky"})
			_, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false)
			var dropped *proto.MemoryDroppedError
			if err == nil || errors.As(err, &dropped) == c.memory {
				t.Fatalf("answered %v", err)
			}
			if !ended(t, s.vmDir()) || s.link != nil {
				t.Errorf("left its machine or its link: %+v", s.link)
			}
			leavesNoLink(t, netm)
			if info, err := m.Get("sbx_1"); err != nil || info.State != proto.StateStopped || info.Memory != c.memory {
				t.Errorf("%+v %v", info, err)
			}
			if err := os.RemoveAll(filepath.Join(s.dir, "meta.json")); err != nil {
				t.Fatal(err)
			}
			info, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false)
			if want := map[bool]string{true: "snapshot", false: "boot"}[c.memory]; err != nil || info.State != proto.StateRunning || info.Source != want {
				t.Errorf("the next start: %+v %v", info, err)
			}
		})
	}
	t.Run("before its machine", func(t *testing.T) {
		m, _ := standInHost(t, "touch ../launched", "")
		s := pausedSandbox(t, m)
		if err := os.Remove(filepath.Join(s.dir, "meta.json")); err != nil {
			t.Fatal(err)
		}
		writeFiles(t, s.dir, map[string]string{"meta.json/full": ""})
		if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err == nil {
			t.Fatal("no error")
		}
		if _, err := os.Stat(filepath.Join(s.dir, "launched")); err == nil {
			t.Error("a machine was launched")
		}
		if info, _ := m.Get("sbx_1"); info.State != proto.StateStopped || !info.Memory || s.link != nil {
			t.Errorf("%+v", info)
		}
	})
}

// A start or resume of a running machine whose guest doesn't answer changes nothing by itself. Asked to reset it, the host
// boots it again, on a link made for the egress that boot was given.
func TestOnlyAResetBootsARunningMachineAgain(t *testing.T) {
	m, netm := standInHost(t, "", "")
	s := pausedSandbox(t, m)
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	machine := s.machine
	s.unresponsive = "a test"
	s.mu.Unlock()
	none := &proto.Egress{Mode: network.EgressNone}
	netm.Commands = nil
	for _, coldBoot := range []bool{false, true} {
		if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1", Egress: none}, coldBoot); !errors.Is(err, ErrNotAnswering) {
			t.Fatalf("answered %v", err)
		}
	}
	if s.machine != machine || s.meta.Egress != nil || len(netm.Commands) != 0 {
		t.Fatalf("changed it: %+v, %q", s.meta, netm.Commands)
	}
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1", Egress: none, Reset: true}, false); err != nil {
		t.Fatal(err)
	}
	if s.machine == machine || s.link == nil || s.link.Egress != network.EgressNone {
		t.Fatalf("booted again on %+v", s.link)
	}
}

// A sandbox says when it was last booted from its disk, by the clock of its machines' health: after every machine before
// that boot, and no later than its own. One restored from its memory says what it did, as does the host after a restart.
func TestABootFromItsDiskIsSaidWithTheSandbox(t *testing.T) {
	m, _ := standInHost(t, "", "[ ! -e ../fails ] || { "+unwritable+"; }")
	s := pausedSandbox(t, m)
	start := func(p proto.ResumeParams) proto.SandboxInfo {
		t.Helper()
		p.SandboxID = "sbx_1"
		info, err := m.Resume(context.Background(), p, false)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	restored := start(proto.ResumeParams{})
	if restored.Source != "snapshot" || restored.BootedAt != 0 {
		t.Fatalf("restored: %+v", restored)
	}
	booted := start(proto.ResumeParams{Reset: true})
	if booted.Source != "boot" || booted.BootedAt <= restored.HealthAt || booted.BootedAt > booted.HealthAt {
		t.Fatalf("reset: %+v, after %+v", booted, restored)
	}
	if rec := recordIn(t, filepath.Join(s.dir, "meta.json")); rec.BootedAt != booted.BootedAt {
		t.Errorf("recorded %d, not %d", rec.BootedAt, booted.BootedAt)
	}
	if info, err := m.Get("sbx_1"); err != nil || info.BootedAt != booted.BootedAt {
		t.Errorf("asked: %+v %v", info, err)
	}
	// Reset by a boot that then fails: its memory is said gone, and that boot isn't one it had.
	writeFiles(t, s.dir, map[string]string{"fails": ""})
	var dropped *proto.MemoryDroppedError
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1", Reset: true}, false); !errors.As(err, &dropped) {
		t.Fatalf("answered %v", err)
	}
	if info, err := m.Get("sbx_1"); err != nil || info.State != proto.StateStopped || info.BootedAt != booted.BootedAt {
		t.Errorf("after a failed boot: %+v %v", info, err)
	}
}

// A command runs only in the memory it was admitted to: one that a reset overtakes never reaches the machine booted in
// that memory's place, whether it waited behind the reset or had its guest already. One admitted to that machine runs.
func TestACommandNeverRunsInAMemoryBootedSinceItWasAdmitted(t *testing.T) {
	m, _ := standInHost(t, "", "[ ! -e ../wait ] || { touch ../waiting; while [ -e ../wait ]; do sleep 0.01; done; }")
	s := pausedSandbox(t, m)
	ctx := context.Background()
	before, err := m.Resume(ctx, proto.ResumeParams{SandboxID: "sbx_1"}, false)
	if err != nil {
		t.Fatal(err)
	}
	run := func(id string, machineAt int64) error {
		_, err := m.Exec(ctx, proto.ExecParams{SandboxID: "sbx_1", Command: "make", CommandID: id, MachineAt: machineAt}, nil)
		return err
	}
	asked := func(id string) bool {
		raw, _ := os.ReadFile(filepath.Join(s.vmDir(), fctest.Asked))
		return strings.Contains(string(raw), id)
	}
	if err := run("cmd_first", before.HealthAt); err != nil || !asked("cmd_first") {
		t.Fatalf("a command before the reset: %v", err)
	}
	picked, _, err := m.runningSince("sbx_1", before.HealthAt, "")
	if err != nil {
		t.Fatal(err)
	}
	writeFiles(t, s.dir, map[string]string{"wait": ""})
	reset := make(chan proto.SandboxInfo, 1)
	go func() {
		info, err := m.Resume(ctx, proto.ResumeParams{SandboxID: "sbx_1", Reset: true}, false)
		if err != nil {
			t.Error(err)
		}
		reset <- info
	}()
	waitFor(t, "the reset's boot", func() bool { _, err := os.Stat(filepath.Join(s.dir, "waiting")); return err == nil })
	answers := make(chan error, 2)
	go func() { answers <- run("cmd_behind", before.HealthAt) }()
	go func() {
		_, err := m.StartCommand(ctx, proto.ExecParams{SandboxID: "sbx_1", Command: "make", CommandID: "cmd_detached", MachineAt: before.HealthAt})
		answers <- err
	}()
	time.Sleep(20 * time.Millisecond)
	if err := os.Remove(filepath.Join(s.dir, "wait")); err != nil {
		t.Fatal(err)
	}
	after := <-reset
	for range 2 {
		var refused *proto.Error
		if err := <-answers; !errors.As(err, &refused) || refused.Code != proto.ErrConflict {
			t.Errorf("a command behind the reset: %v", err)
		}
	}
	if _, err := picked.Exec(ctx, guest.ExecRequest{Command: "make", ID: "cmd_picked"}); err == nil {
		t.Error("a command whose guest was picked before the reset ran")
	}
	for _, id := range []string{"cmd_behind", "cmd_detached", "cmd_picked"} {
		if asked(id) {
			t.Errorf("%s reached the new machine", id)
		}
	}
	if err := run("cmd_after", after.HealthAt); err != nil || !asked("cmd_after") {
		t.Errorf("a command after the reset: %v", err)
	}
	if err := run("cmd_unsaid", 0); err != nil || !asked("cmd_unsaid") {
		t.Errorf("a command from a gateway that names no run: %v", err)
	}
}

// What Kantel does for one placement (an upgrade's files going in) never reaches the microVM made since for another
// under the same ID: neither a call that comes late, nor one that had its guest before the first was deleted.
func TestWhatIsForOnePlacementNeverReachesAnothersMachine(t *testing.T) {
	m, _ := standInHost(t, "", "")
	ctx := context.Background()
	var reached atomic.Int32
	path := fakeGuest(t, func(w http.ResponseWriter, _ *http.Request) {
		reached.Add(1)
		_, _ = io.WriteString(w, "{}")
	})
	made := func(admission string) {
		s := &sandbox{dir: t.TempDir(), meta: meta{ID: "sbx_1", Admission: admission, State: proto.StateRunning}, guest: guest.NewClient(path)}
		m.mu.Lock()
		m.sandboxes["sbx_1"] = s
		m.mu.Unlock()
	}
	calls := map[string]func(admission string) error{
		"write": func(admission string) error {
			return m.WriteFile(ctx, proto.FileParams{SandboxID: "sbx_1", Path: "/tmp/a", Admission: admission}, []byte("a"))
		},
		"extract": func(admission string) error {
			_, err := m.ExtractArchive(ctx, proto.FileExtractParams{SandboxID: "sbx_1", Archive: "/tmp/a", Target: "/home/user", Admission: admission})
			return err
		},
		"part": func(admission string) error {
			_, err := m.WriteFilePart(ctx, proto.FilePartParams{SandboxID: "sbx_1", Path: "/tmp/a", Upload: "upload-1", Admission: admission}, []byte("a"))
			return err
		},
		"complete": func(admission string) error {
			_, _, err := m.CompleteFileParts(ctx, proto.FilePartParams{SandboxID: "sbx_1", Path: "/tmp/a", Upload: "upload-1", Admission: admission})
			return err
		},
		"exec": func(admission string) error {
			_, err := m.Exec(ctx, proto.ExecParams{SandboxID: "sbx_1", Command: "true", Admission: admission}, nil)
			return err
		},
	}
	made("adm_1")
	picked, err := m.runningFor("sbx_1", "adm_1")
	if err != nil {
		t.Fatal(err)
	}
	if err := m.Delete(ctx, "sbx_1"); err != nil {
		t.Fatal(err)
	}
	made("adm_2")
	if err := picked.WriteFile(ctx, "/tmp/a", []byte("a"), 0o600, false); err == nil {
		t.Error("a write whose guest was picked before the delete went in")
	}
	for name, call := range calls {
		var refused *proto.Error
		if err := call("adm_1"); !errors.As(err, &refused) || refused.Code != proto.ErrConflict {
			t.Errorf("%s for the first: %v", name, err)
		}
	}
	if n := reached.Load(); n != 0 {
		t.Fatalf("%d calls for the first reached the second", n)
	}
	for name, call := range calls {
		if err := errors.Join(call("adm_2"), call("")); err != nil {
			t.Errorf("%s for the second, and from a gateway that names none: %v", name, err)
		}
	}
	// One made by a host from before placements had names takes what names one, as its delete does.
	made("")
	if err := calls["write"]("adm_2"); err != nil {
		t.Errorf("a write to one made for no named placement: %v", err)
	}
}

// What runs is watched: a machine that exits right after its start has its sandbox stopped.
func TestAStartedMachineIsWatched(t *testing.T) {
	m, _ := standInHost(t, "", "")
	s := pausedSandbox(t, m)
	if _, err := m.Resume(context.Background(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	machine := s.machine
	s.mu.Unlock()
	machine.Kill()
	waitFor(t, "its exit", func() bool { info, _ := m.Get("sbx_1"); return info.State == proto.StateStopped })
	if rec := recordIn(t, filepath.Join(s.dir, "meta.json")); rec.State != proto.StateStopped {
		t.Errorf("%+v", rec)
	}
}

// A create whose record can't be written as it ends leaves nothing: no machine, link or sandbox, and its ID is free.
func TestACreateThatCantBeRecordedLeavesNothing(t *testing.T) {
	m, netm := standInHost(t, "", "cp "+fc.PidFile+" ../../../pid && "+unwritable)
	savedMemory(t, m, "snap_1")
	if _, err := m.Create(context.Background(), proto.CreateParams{SandboxID: "sbx_new", Size: "default", From: "snap_1"}); err == nil {
		t.Fatal("no error")
	}
	raw, err := os.ReadFile(filepath.Join(m.cfg.Root, "pid"))
	if err != nil {
		t.Fatal(err)
	}
	if pid, _ := strconv.Atoi(strings.TrimSpace(string(raw))); !leftoverGone(pid) {
		t.Error("its machine runs on")
	}
	if _, err := os.Stat(filepath.Join(m.cfg.Root, "sandboxes", "sbx_new")); !os.IsNotExist(err) {
		t.Errorf("its directory stayed: %v", err)
	}
	leavesNoLink(t, netm)
	if len(m.List()) != 0 {
		t.Errorf("left %+v", m.List())
	}
}

// A start, resume or recovery gives the guest the env it carries, in place of the one the sandbox had: none where it is
// empty. One that says nothing of it (an older control plane) leaves the sandbox its own. The host keeps it, across a
// restart too.
func TestABootGivesItsGuestTheEnvItCarries(t *testing.T) {
	old := map[string]string{"REMOVED": "1", "CHANGED": "old"}
	changed := map[string]string{"CHANGED": "new"}
	for name, c := range map[string]struct{ sent, want map[string]string }{
		"changed":  {changed, changed},
		"emptied":  {map[string]string{}, nil},
		"not said": {nil, old},
	} {
		for how, boot := range map[string]struct {
			cold bool
			p    proto.ResumeParams
			runs bool
		}{
			"a resume":   {},
			"a start":    {cold: true},
			"a recovery": {cold: true, p: proto.ResumeParams{Reset: true}, runs: true},
		} {
			t.Run(name+" by "+how, func(t *testing.T) {
				m, _ := standInHost(t, "", "")
				s := pausedSandbox(t, m)
				s.meta.Env = old
				if boot.runs {
					if _, err := m.Resume(t.Context(), proto.ResumeParams{SandboxID: "sbx_1"}, false); err != nil {
						t.Fatal(err)
					}
				}
				p := boot.p
				p.SandboxID, p.Env = "sbx_1", c.sent
				if _, err := m.Resume(t.Context(), p, boot.cold); err != nil {
					t.Fatal(err)
				}
				raw, err := os.ReadFile(filepath.Join(s.vmDir(), fctest.Identity))
				if err != nil {
					t.Fatal(err)
				}
				var given guest.Identity
				if err := json.Unmarshal(raw, &given); err != nil {
					t.Fatal(err)
				}
				if !maps.Equal(given.Env, c.want) {
					t.Errorf("its guest was given %v", given.Env)
				}
				if rec := recordIn(t, filepath.Join(s.dir, "meta.json")); !maps.Equal(rec.Env, c.want) {
					t.Errorf("the host keeps %v", rec.Env)
				}
			})
		}
	}
}
