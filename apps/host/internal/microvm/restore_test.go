package microvm

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// slowCopies has each disk copy first run command, in the directory it is run in with $2 and $3 the disk's source and
// destination.
func slowCopies(t *testing.T, command string) {
	t.Helper()
	if canReflink(os.TempDir()) {
		t.Skip("disks are cloned here, not copied")
	}
	cp, err := exec.LookPath("cp")
	if err != nil {
		t.Skip("needs cp")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "cp"), []byte("#!/bin/sh\ncase \"$3\" in */"+fc.DiskFile+") "+command+" ;; esac\nexec "+cp+" \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
}

// A sandbox made from a snapshot with memory, whatever its kind, has its machine launched while its disk is copied.
func TestARestoreLaunchesItsMachineBesideItsDisk(t *testing.T) {
	// The copy waits for the launch, which a launch after it would never end.
	slowCopies(t, `i=0; until [ -e "$(dirname "$3")/launched" ]; do i=$((i+1)); [ $i -lt 200 ] || exit 1; sleep 0.02; done`)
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
	for name, c := range map[string]struct{ copies, launches, runs string }{
		"its disk":    {copies: "exit 1"},
		"its launch":  {copies: ":", launches: "exit 1"},
		"its restore": {copies: ":", runs: "exit 1"},
	} {
		t.Run(name, func(t *testing.T) {
			slowCopies(t, c.copies)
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
			if !slices.Contains(netm.Commands, "ip link del kt1") || len(m.List()) != 0 {
				t.Errorf("left %+v, %q", m.List(), netm.Commands)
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
