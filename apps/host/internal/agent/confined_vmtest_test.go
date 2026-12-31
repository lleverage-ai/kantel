//go:build vmtest

// Real-VM test of confined VMs (fc.Confiner): what a running VM's Firecracker is and sees, through a pause, a fork and a
// restart of the host, and that nothing of it is left once its sandbox is deleted.
//
//	KANTEL_VMTEST_IMAGES=/images KANTEL_VMTEST_FIRECRACKER=/opt/kantel/firecracker \
//	  go test -tags vmtest -run ConfinedVMs -v ./internal/agent/
//
// Like the isolation tests, run it in a privileged container (apps/host/test/isolation.sh shows how).
package agent

import (
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func TestConfinedVMs(t *testing.T) {
	t.Run("root", func(t *testing.T) { testConfinedVMs(t, t.TempDir()) })
	// A host whose state directory is a link, as to another disk.
	t.Run("linked root", func(t *testing.T) {
		link := filepath.Join(t.TempDir(), "root")
		if err := os.Symlink(t.TempDir(), link); err != nil {
			t.Fatal(err)
		}
		testConfinedVMs(t, link)
	})
}

func testConfinedVMs(t *testing.T, dir string) {
	images, firecracker := os.Getenv("KANTEL_VMTEST_IMAGES"), os.Getenv("KANTEL_VMTEST_FIRECRACKER")
	if images == "" || firecracker == "" || os.Geteuid() != 0 {
		t.Skip("needs root, KANTEL_VMTEST_IMAGES and KANTEL_VMTEST_FIRECRACKER")
	}
	// One only root may run, as an operator's own may be.
	raw, err := os.ReadFile(firecracker)
	if err != nil {
		t.Fatal(err)
	}
	firecracker = filepath.Join(t.TempDir(), "firecracker")
	if err := os.WriteFile(firecracker, raw, 0o700); err != nil {
		t.Fatal(err)
	}
	spool, err := os.MkdirTemp("/dev/shm", "kantel-vmtest-spool-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(spool) })
	cfg := Config{
		Root: dir, Kernel: filepath.Join(images, "vmlinux-x86_64"), SandboxImage: filepath.Join(images, "sandbox-amd64.ext4"),
		Firecracker: firecracker, Tiers: []string{"microvm"}, Egress: "open", SpoolDir: spool, SpoolMaxMiB: 4096, MeshPort: -1,
		RequireConfinedVMs: true, Sizes: []proto.Size{{Name: "default", VCPUs: 2, MemoryMiB: 1024, DiskGiB: 3}},
	}
	cfg.Defaults()
	start := func() *Host {
		h, err := New(cfg, "vmtest", slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn})))
		if err != nil {
			t.Fatal(err)
		}
		return h
	}
	h := start()
	if said := h.Facts().VMsConfined; said == nil || !*said {
		t.Error("its facts don't say its VMs are confined")
	}
	t.Cleanup(func() { h.Close() })
	vmDir := func(id string) string { return filepath.Join(cfg.Root, "microvm", "sandboxes", id, "vm") }
	// Its Firecracker's user, once it is shown to be one of its own with nothing more than its VM's files.
	confined := func(id string) string {
		t.Helper()
		pid := strings.TrimSpace(readFile(t, filepath.Join(vmDir(id), "firecracker.pid")))
		status := map[string]string{}
		for _, line := range strings.Split(readFile(t, "/proc/"+pid+"/status"), "\n") {
			k, v, _ := strings.Cut(line, ":")
			status[k] = strings.TrimSpace(v)
		}
		uid := strings.Fields(status["Uid"])[0]
		if uid == "0" || status["NoNewPrivs"] != "1" || status["Seccomp"] != "2" {
			t.Errorf("%s: user %s, no_new_privs %s, seccomp %s", id, uid, status["NoNewPrivs"], status["Seccomp"])
		}
		for _, set := range []string{"CapInh", "CapPrm", "CapEff", "CapBnd", "CapAmb"} {
			if strings.Trim(status[set], "0") != "" {
				t.Errorf("%s: %s is %s", id, set, status[set])
			}
		}
		for _, ns := range []string{"mnt", "pid"} {
			theirs, _ := os.Readlink("/proc/" + pid + "/ns/" + ns)
			if ours, _ := os.Readlink("/proc/self/ns/" + ns); theirs == ours {
				t.Errorf("%s: in the host's %s namespace", id, ns)
			}
		}
		root := "/proc/" + pid + "/root"
		vm, err := filepath.EvalSymlinks(vmDir(id))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := os.Stat(root + vm + "/disk.ext4"); err != nil {
			t.Errorf("%s: its own disk: %v", id, err)
		}
		others, _ := filepath.Glob(root + filepath.Join(filepath.Dir(filepath.Dir(vm)), "*"))
		if len(others) != 1 {
			t.Errorf("%s: sees sandboxes %v", id, others)
		}
		for _, path := range []string{"/etc", "/proc/1", "/run", "/root"} {
			if _, err := os.Stat(root + path); err == nil {
				t.Errorf("%s: sees %s", id, path)
			}
		}
		return uid
	}
	keeps := func(id string) {
		t.Helper()
		if res := run(t, h, id, "cat /dev/shm/marker"); strings.TrimSpace(res.Stdout) != "here" {
			t.Errorf("%s: its memory has %q (%s)", id, res.Stdout, res.Stderr)
		}
	}

	a, b, c := "sbx_confined_a", "sbx_confined_b", "sbx_confined_c"
	params := proto.CreateParams{SandboxID: a, Tier: "microvm", Size: "default"}
	if err := h.WaitTemplate(t.Context(), "microvm", params); err != nil {
		t.Fatal(err)
	}
	vmCall[proto.SandboxInfo](t, h, proto.MethodCreate, params)
	params.SandboxID = b
	vmCall[proto.SandboxInfo](t, h, proto.MethodCreate, params)
	if ua, ub := confined(a), confined(b); ua == ub {
		t.Errorf("two VMs run as user %s", ua)
	}
	run(t, h, a, "echo here > /dev/shm/marker")
	// A guest's connection to the host is one Firecracker makes, to a socket of the host's.
	connects := func(id string) {
		t.Helper()
		if res := run(t, h, id, `python3 -c 'import socket; socket.socket(socket.AF_VSOCK).connect((2, 1028))'`); res.ExitCode != 0 {
			t.Errorf("%s: can't reach the host's Git signing over vsock: %s", id, res.Stderr)
		}
	}
	connects(a)
	vmCall[proto.SnapshotInfo](t, h, proto.MethodStop, proto.StopParams{SandboxID: a, SnapshotID: "snap_confined_stop"})
	if info := vmCall[proto.SandboxInfo](t, h, proto.MethodResume, proto.ResumeParams{SandboxID: a}); info.Source != "snapshot" {
		t.Errorf("resumed by %s", info.Source)
	}
	confined(a)
	keeps(a)

	h.Close()
	h = start()
	keeps(a)
	connects(a)
	vmCall[proto.SandboxInfo](t, h, proto.MethodFork, proto.ForkParams{SandboxID: a, NewID: c, SnapshotID: "snap_confined_fork"})
	confined(c)
	keeps(c)

	// The fork maps its memory from the spool: a restarted host finds that in the process's own account of its files.
	h.Close()
	h = start()
	keeps(c)
	if left, _ := os.ReadDir(spool); len(left) != 1 {
		t.Errorf("the fork's spooled memory isn't kept through a restart: %v", left)
	}

	for _, id := range []string{a, b, c} {
		if err := call(t, h, proto.MethodDelete, proto.SandboxRef{SandboxID: id}); err != nil {
			t.Error(err)
		}
	}
	for _, dir := range []string{filepath.Join(cfg.Root, "microvm", "sandboxes"), spool} {
		if left, _ := os.ReadDir(dir); len(left) > 0 {
			t.Errorf("left in %s: %v", dir, left)
		}
	}
	_ = filepath.WalkDir(cfg.Root+"/.", func(path string, d fs.DirEntry, err error) error {
		if err == nil {
			if info, err := d.Info(); err == nil && info.Sys().(*syscall.Stat_t).Uid != 0 {
				t.Errorf("a VM's user owns %s", path)
			}
		}
		return nil
	})
	if mounts := readFile(t, "/proc/self/mounts"); strings.Contains(mounts, "kantel-vmm") {
		t.Error(fmt.Sprintf("a VM's root is mounted in the host: %s", mounts))
	}
}

func readFile(t *testing.T, path string) string {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}
