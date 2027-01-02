package microvm

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// interceptDiskCopy runs hook before copying a disk.ext4 file (where the filesystem has no reflinks).
func interceptDiskCopy(t *testing.T, hook func(src, dst string) error) {
	t.Helper()
	if canReflink(os.TempDir()) {
		t.Skip("disks are cloned here, not copied")
	}
	prev := copySparseFile
	copySparseFile = func(src, dst string) error {
		if filepath.Base(dst) == fc.DiskFile {
			if err := hook(src, dst); err != nil {
				return err
			}
		}
		return prev(src, dst)
	}
	t.Cleanup(func() { copySparseFile = prev })
}

// A sandbox made from a snapshot with memory, whatever its kind, has its machine launched while its disk is copied.
func TestARestoreLaunchesItsMachineBesideItsDisk(t *testing.T) {
	// The copy waits for the launch, which a launch after it would never end.
	interceptDiskCopy(t, func(_, dst string) error {
		marker := filepath.Join(filepath.Dir(dst), "launched")
		for range 200 {
			if _, err := os.Stat(marker); err == nil {
				return nil
			}
			time.Sleep(20 * time.Millisecond)
		}
		return errors.New("timed out waiting for machine launch")
	})
	m, _ := standInHost(t, "touch launched", "cp ../meta.json ../ran.json")
	savedMemory(t, m, "snap_1")
	info, err := m.Create(context.Background(), proto.CreateParams{SandboxID: "sbx_new", Size: "default", From: "snap_1"})
	if err != nil || info.State != proto.StateRunning || info.Source != "snapshot" || info.Phases.Disk != proto.DiskCopy {
		t.Fatalf("%+v %v", info, err)
	}
	for _, step := range []string{"prepare.disk", "prepare.network", "prepare.launch", "prepare", "record", "load", "agent"} {
		if _, ok := info.Timings[step]; !ok {
			t.Errorf("no timing of %s: %v", step, info.Timings)
		}
	}
	dir := filepath.Join(m.cfg.Root, "sandboxes", "sbx_new")
	if disk, _ := os.ReadFile(filepath.Join(dir, "vm", fc.DiskFile)); string(disk) != "disk" {
		t.Errorf("its disk is %q", disk)
	}
	// Still recorded, with its slot, before its machine ran.
	if raw, _ := os.ReadFile(filepath.Join(dir, "ran.json")); !strings.Contains(string(raw), `"slot": 1`) || !strings.Contains(string(raw), `"state": "starting"`) {
		t.Errorf("the record as its machine ran: %s", raw)
	}
}

// Whichever part of a restore fails, the others leave nothing.
func TestAFailedRestoreLeavesNothing(t *testing.T) {
	for name, c := range map[string]struct {
		failCopy       bool
		launches, runs string
	}{
		"its disk":    {failCopy: true},
		"its launch":  {launches: "exit 1"},
		"its restore": {runs: "exit 1"},
	} {
		t.Run(name, func(t *testing.T) {
			interceptDiskCopy(t, func(_, _ string) error {
				if c.failCopy {
					return errors.New("disk copy failed")
				}
				return nil
			})
			m, netm := standInHost(t, "echo $$ >>../../../pids; "+c.launches, c.runs)
			savedMemory(t, m, "snap_1")
			if _, err := m.Create(context.Background(), proto.CreateParams{SandboxID: "sbx_new", Size: "default", From: "snap_1"}); err == nil {
				t.Fatal("no error")
			}
			raw, err := os.ReadFile(filepath.Join(m.cfg.Root, "pids"))
			if err != nil {
				t.Fatal(err)
			}
			for _, line := range strings.Fields(string(raw)) {
				if pid, _ := strconv.Atoi(line); !leftoverGone(pid) {
					t.Errorf("its machine (%d) runs on", pid)
				}
			}
			leavesNoLink(t, netm)
			if len(m.List()) != 0 {
				t.Errorf("left %+v", m.List())
			}
			if _, err := os.Stat(filepath.Join(m.cfg.Root, "sandboxes", "sbx_new")); !os.IsNotExist(err) {
				t.Errorf("its directory stayed: %v", err)
			}
			if _, err := os.Stat(filepath.Join(m.snapshotDir("snap_1"), fc.DiskFile)); err != nil {
				t.Errorf("the snapshot lost its disk: %v", err)
			}
		})
	}
}

// A fork has the egress it is given, none included: what one inherits is resolved before it comes to the tier.
func TestAForkTakesNoEgressOfItsSource(t *testing.T) {
	m, _ := standInHost(t, "", "")
	src := pausedSandbox(t, m)
	src.meta.Egress = &proto.Egress{Mode: "none"}
	raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: "snap_1", SandboxID: src.meta.ID, Kind: "auto", Memory: true, Tier: Tier}, Size: "default"})
	writeFiles(t, m.snapshotDir("snap_1"), map[string]string{"meta.json": string(raw), "state": "state", "mem": "mem", fc.DiskFile: "disk"})
	for id, given := range map[string]*proto.Egress{"sbx_2": nil, "sbx_3": {Mode: "proxy"}} {
		if _, err := m.Fork(context.Background(), proto.ForkParams{SandboxID: src.meta.ID, NewID: id, Egress: given}); err != nil {
			t.Fatal(err)
		}
		if e, err := m.EgressOf(id); err != nil || (e == nil) != (given == nil) || e != nil && e.Mode != given.Mode {
			t.Errorf("%s has %+v (%v), want %+v", id, e, err, given)
		}
	}
}
