package agent

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestTheSpoolHasHugePagesOfItsOwn(t *testing.T) {
	if os.Getenv("KANTEL_TEST_UNSHARED") == "" {
		if out, err := exec.Command("unshare", "-Urm", "sh", "-c", `mount -t tmpfs -o huge=always tmpfs "$0"`, t.TempDir()).CombinedOutput(); err != nil {
			t.Skipf("needs unshare with a mount namespace, and huge pages: %v: %s", err, out)
		}
		cmd := exec.Command("unshare", "-Urm", os.Args[0], "-test.run", "^"+t.Name()+"$", "-test.v")
		cmd.Env = append(os.Environ(), "KANTEL_TEST_UNSHARED=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		return
	}
	disk := filepath.Join(t.TempDir(), "spool")
	ram := t.TempDir()
	if out, err := exec.Command("mount", "-t", "tmpfs", "tmpfs", ram).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	dir := filepath.Join(ram, "spool")
	t.Cleanup(func() { _ = exec.Command("umount", "-R", ram).Run() })
	mounts := func() int {
		raw, err := os.ReadFile("/proc/self/mounts")
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		for _, line := range strings.Split(string(raw), "\n") {
			if strings.HasPrefix(line, "kantel-spool ") && strings.Contains(line, "huge=always") {
				n++
			}
		}
		return n
	}

	// A spool with files a running VM or a copy to the disk has in use stays where it is.
	kept := filepath.Join(dir, "a.mem")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(kept, []byte("memory"), 0o600); err != nil {
		t.Fatal(err)
	}
	if made, err := mountSpool(dir); made || err == nil || mounts() != 0 {
		t.Fatalf("over files: %v, %v, %d mounts", made, err, mounts())
	}
	if err := os.Remove(kept); err != nil {
		t.Fatal(err)
	}
	// The next run mounts it, and those after find it, with what it holds.
	for run := range 2 {
		if made, err := mountSpool(dir); !made || err != nil || mounts() != 1 {
			t.Fatalf("run %d: %v, %v, %d mounts", run, made, err, mounts())
		}
		if run == 0 {
			if err := os.WriteFile(kept, []byte("memory"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if raw, err := os.ReadFile(kept); err != nil || string(raw) != "memory" {
		t.Errorf("after a restart: %q, %v", raw, err)
	}

	// One an operator put on a disk isn't RAM.
	out, err := exec.Command("stat", "-f", "-c", "%T", filepath.Dir(disk)).Output()
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(out)) == "tmpfs" {
		return
	}
	if made, err := mountSpool(disk); made || err == nil || mounts() != 1 {
		t.Errorf("on a disk: %v, %v, %d mounts", made, err, mounts())
	}
}
