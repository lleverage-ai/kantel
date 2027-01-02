package microvm

import (
	"errors"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Each VM a start ends, in the directory its run left it in, with the files beside it.
var endedAtAStart = map[string]struct {
	// dir is what the VM is in, in the state directory, and files what else is there.
	dir   string
	files map[string]string
	// slot is the network slot its record names, and kept whether its directory stays once it has gone.
	slot int
	kept bool
}{
	"a sandbox whose record can't be read": {dir: "sandboxes/sbx_a", files: map[string]string{"meta.json": `{"id": "sbx_`}, kept: true},
	"a stopped sandbox":                    {dir: "sandboxes/sbx_a", files: map[string]string{"meta.json": `{"id":"sbx_a","size":"default","state":"stopped"}`}, kept: true},
	"an unfinished create":                 {dir: "sandboxes/sbx_a", files: map[string]string{"meta.json": `{"id":"sbx_a","size":"default","state":"starting","slot":1}`}, slot: 1},
	"a create with no record":              {dir: "sandboxes/sbx_a"},
	"a sandbox being stopped":              {dir: "sandboxes/sbx_a", files: map[string]string{"meta.json": `{"id":"sbx_a","size":"default","state":"stopping"}`}, kept: true},
	"a template's boot":                    {dir: "templates/default.building", files: map[string]string{buildSlotFile: "1"}, slot: 1},
	"a template's build":                   {dir: "images/templates/key.builder", files: map[string]string{buildSlotFile: "1"}, slot: 1},
}

// The host's start ends each VM the run before left with nothing to take it on, though no file names its process.
func TestAStartEndsAVMWhosePIDIsntNoted(t *testing.T) {
	for name, left := range endedAtAStart {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, left.dir)
			pid := fctest.Left(t, filepath.Join(dir, "vm"))
			writeFiles(t, dir, left.files)
			startOver(t, root, dryNetwork(t))
			if !fctest.Gone(pid) {
				t.Error("it runs on")
			}
			if fileExists(dir) != left.kept {
				t.Errorf("its directory is there: %v", fileExists(dir))
			}
		})
	}
}

// A paused sandbox whose start the host's end cut short has run since: it isn't started again from the memory from before
// that, which its disk may have gone past. One with no VM left there keeps it.
func TestAStartCutShortLeavesNoMemoryToGoBackTo(t *testing.T) {
	for _, ran := range []bool{true, false} {
		root := t.TempDir()
		dir := filepath.Join(root, "sandboxes", "sbx_a")
		writeFiles(t, dir, map[string]string{"meta.json": `{"id":"sbx_a","size":"default","state":"stopped","memory":true}`, "vm/mem": "mem", "vm/state": "state"})
		if ran {
			fctest.Left(t, filepath.Join(dir, "vm"))
		}
		m := startOver(t, root, dryNetwork(t))
		if info, err := m.Get("sbx_a"); err != nil || info.State != proto.StateStopped || info.Memory == ran {
			t.Errorf("with a VM left there (%v): %+v %v", ran, info, err)
		}
		if rec := recordIn(t, filepath.Join(dir, "meta.json")); rec.Memory == ran {
			t.Errorf("with a VM left there (%v) its record has memory: %v", ran, rec.Memory)
		}
	}
}

// One that was killed and hasn't gone keeps what it has: its memory is counted, its slot is given to no other, and its
// directory stays, with nothing made in it, until it has gone. Then all of it is free, with no restart.
func TestAStartCountsAVMThatDoesntGo(t *testing.T) {
	shorter(t, &fc.LeftoverExit, 200*time.Millisecond)
	for name, left := range endedAtAStart {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, left.dir)
			vm := filepath.Join(dir, "vm")
			pid, letGo := fctest.Stuck(t, vm)
			fctest.Note(t, vm, pid)
			writeFiles(t, dir, left.files)
			netm := dryNetwork(t)
			m := startOver(t, root, netm)
			if used, _, _ := m.Usage(); used == 0 {
				t.Error("its memory isn't counted")
			}
			if held := m.MemoryVMs(); len(held) != 1 || held[0].SizeMiB == 0 {
				t.Errorf("over-commit counts %+v", held)
			}
			if !fileExists(vm) {
				t.Error("its directory was removed from under it")
			}
			link, err := netm.Add(network.EgressNone)
			if err != nil || link.Slot == left.slot {
				t.Errorf("another was given its slot: %+v %v", link, err)
			}
			if s, known := m.sandboxes["sbx_a"]; known {
				if info, _ := m.Get("sbx_a"); info.State != proto.StateStopping {
					t.Errorf("said to be %s", info.State)
				}
				if err := m.Delete(t.Context(), "sbx_a"); codeOf(err) != proto.ErrUnavailable || !fileExists(s.vmDir()) {
					t.Errorf("a delete of it: %v", err)
				}
			} else if filepath.Base(dir) == "sbx_a" {
				var refused *proto.Error
				if _, err := m.Create(t.Context(), proto.CreateParams{SandboxID: "sbx_a", Size: "default"}); !errors.As(err, &refused) || refused.Code != proto.ErrUnavailable {
					t.Errorf("a create over it: %v", err)
				}
			}
			letGo()
			waitFor(t, "its end", func() bool { return !m.ending.Has(vm) })
			if used, _, _ := m.Usage(); used != 0 {
				t.Errorf("%d MiB still counted", used)
			}
			if _, err := os.Stat(dir); errors.Is(err, fs.ErrNotExist) == left.kept {
				t.Errorf("its directory afterwards: %v", err)
			}
			if _, known := m.sandboxes["sbx_a"]; known {
				if info, _ := m.Get("sbx_a"); info.State != proto.StateStopped {
					t.Errorf("said to be %s afterwards", info.State)
				}
				if err := m.Delete(t.Context(), "sbx_a"); err != nil || fileExists(dir) {
					t.Errorf("a delete of it afterwards: %v", err)
				}
			}
			if left.slot != 0 && !netm.Hold(left.slot) {
				t.Error("its slot isn't free")
			}
			netm.Remove(link)
		})
	}
}

// A slot that a sandbox taken over running has isn't freed with another VM whose stale record names it.
func TestAStaleSlotLeavesARunningSandboxsLink(t *testing.T) {
	shorter(t, &fc.LeftoverExit, 200*time.Millisecond)
	root := leftRunning(t, "sbx_a")
	_, letGo := fctest.Stuck(t, filepath.Join(root, "sandboxes", "sbx_b", "vm"))
	writeFiles(t, filepath.Join(root, "sandboxes", "sbx_b"), map[string]string{"meta.json": `{"id":"sbx_b","size":"default","state":"starting","slot":1}`})
	netm := dryNetwork(t)
	m := startOver(t, root, netm)
	letGo()
	waitFor(t, "its end", func() bool { return !m.ending.Has(filepath.Join(root, "sandboxes", "sbx_b", "vm")) })
	if netm.Hold(1) {
		t.Error("the running sandbox's slot was given up")
	}
}

func startOver(t *testing.T, root string, netm *network.Manager) *Manager {
	t.Helper()
	m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: netm, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	return m
}
