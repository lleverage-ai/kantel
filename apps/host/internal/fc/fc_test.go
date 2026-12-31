package fc

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeAPI is a Firecracker API on dir's api.sock that records what it is sent and answers GET /balloon/statistics
// with stats (or 400, as Firecracker does for a VM without a balloon, when stats is "").
type fakeAPI struct {
	mu    sync.Mutex
	puts  map[string]map[string]any
	order []string
	stats string
}

func serveFake(t *testing.T, stats string) (string, *fakeAPI) {
	t.Helper()
	// A short directory: a Unix socket's path is at most 108 bytes.
	dir, err := os.MkdirTemp("", "fc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	ln, err := net.Listen("unix", filepath.Join(dir, APISocket))
	if err != nil {
		t.Fatal(err)
	}
	api := &fakeAPI{puts: map[string]map[string]any{}, stats: stats}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		api.mu.Lock()
		defer api.mu.Unlock()
		if r.Method == http.MethodGet && r.URL.Path == "/balloon/statistics" {
			if api.stats == "" {
				w.WriteHeader(http.StatusBadRequest)
				_, _ = io.WriteString(w, `{"fault_message":"The requested operation is not supported without a balloon device."}`)
				return
			}
			_, _ = io.WriteString(w, api.stats)
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		api.puts[r.URL.Path] = body
		api.order = append(api.order, r.Method+" "+r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { srv.Close() })
	return dir, api
}

func TestBootAddsAReportingBalloon(t *testing.T) {
	dir, api := serveFake(t, "")
	m := &Machine{Dir: dir, http: apiClient(dir)}
	cfg := BootConfig{VCPUs: 2, MemoryMiB: 2048, Kernel: "vmlinux", TapDevice: "tap0", MAC: "06:00:00:00:00:01", GuestCID: 3, BalloonStatsSeconds: 1}
	if err := m.Boot(context.Background(), cfg); err != nil {
		t.Fatal(err)
	}
	b, ok := api.puts["/balloon"]
	if !ok {
		t.Fatalf("no balloon: %v", api.order)
	}
	// Nothing taken from the guest, given back on OOM if ever set, its figures refreshed every second.
	if b["amount_mib"] != float64(0) || b["deflate_on_oom"] != true || b["stats_polling_interval_s"] != float64(1) {
		t.Fatalf("balloon %v", b)
	}
	// Every device before the start.
	if last := api.order[len(api.order)-1]; last != "PUT /actions" {
		t.Fatalf("order %v", api.order)
	}
}

// Free page reporting is only asked for when wanted (memory over-commit): a balloon without it is as before, so its
// templates' snapshots stay the same.
func TestBootFreePageReporting(t *testing.T) {
	for _, on := range []bool{false, true} {
		dir, api := serveFake(t, "")
		m := &Machine{Dir: dir, http: apiClient(dir)}
		if err := m.Boot(context.Background(), BootConfig{VCPUs: 1, MemoryMiB: 512, Kernel: "vmlinux", GuestCID: 3, BalloonStatsSeconds: 1, FreePageReporting: on}); err != nil {
			t.Fatal(err)
		}
		got, ok := api.puts["/balloon"]["free_page_reporting"]
		if on && got != true || !on && ok {
			t.Fatalf("free page reporting %v: balloon %v", on, api.puts["/balloon"])
		}
	}
}

func TestSetBalloon(t *testing.T) {
	dir, api := serveFake(t, "")
	if err := SetBalloon(context.Background(), dir, 1500); err != nil {
		t.Fatal(err)
	}
	if api.order[0] != "PATCH /balloon" || api.puts["/balloon"]["amount_mib"] != float64(1500) {
		t.Fatalf("%v %v", api.order, api.puts)
	}
	// Never below nothing.
	if err := SetBalloon(context.Background(), dir, -3); err != nil || api.puts["/balloon"]["amount_mib"] != float64(0) {
		t.Fatalf("%v %v", err, api.puts)
	}
	if err := SetBalloon(context.Background(), t.TempDir(), 0); err == nil {
		t.Fatal("no API socket")
	}
}

func TestBootWithoutBalloonStats(t *testing.T) {
	// The isolate tier's VM asks for none.
	dir, api := serveFake(t, "")
	m := &Machine{Dir: dir, http: apiClient(dir)}
	if err := m.Boot(context.Background(), BootConfig{VCPUs: 1, MemoryMiB: 512, Kernel: "vmlinux", GuestCID: 3}); err != nil {
		t.Fatal(err)
	}
	if _, ok := api.puts["/balloon"]; ok {
		t.Fatalf("a balloon nobody asked for: %v", api.order)
	}
}

// Discard is on the writable disk only when asked: a Firecracker before v1.17 refuses the field.
func TestBootDiscard(t *testing.T) {
	for _, discard := range []bool{false, true} {
		dir, api := serveFake(t, "")
		m := &Machine{Dir: dir, http: apiClient(dir)}
		if err := m.Boot(context.Background(), BootConfig{VCPUs: 1, MemoryMiB: 512, Kernel: "vmlinux", GuestCID: 3, Discard: discard}); err != nil {
			t.Fatal(err)
		}
		disk := api.puts["/drives/disk"]
		// Barrier, and so a disk-only snapshot's copy, rely on the Sync engine: said outright, never left to a default.
		if disk["io_engine"] != "Sync" {
			t.Fatalf("the disk's IO engine is %v, not Sync", disk["io_engine"])
		}
		if got, ok := disk["discard"]; discard && got != true || !discard && ok {
			t.Fatalf("discard %v: disk drive %v", discard, disk)
		}
		if _, ok := api.puts["/drives/rootfs"]["discard"]; ok {
			t.Fatalf("discard on the read-only rootfs: %v", api.puts["/drives/rootfs"])
		}
	}
}

// An extra drive has discard, on the Sync engine, only when asked and writable: a sticky drive, not a bundle's.
func TestBootDriveDiscard(t *testing.T) {
	dir, api := serveFake(t, "")
	m := &Machine{Dir: dir, http: apiClient(dir)}
	drives := []Drive{{ID: "bundle0", Path: "bundle0.img", ReadOnly: true, Discard: true}, {ID: "sticky0", Path: "sticky0.ext4", Discard: true}, {ID: "sticky1", Path: "sticky1.ext4"}}
	if err := m.Boot(context.Background(), BootConfig{VCPUs: 1, MemoryMiB: 512, Kernel: "vmlinux", GuestCID: 3, Drives: drives}); err != nil {
		t.Fatal(err)
	}
	if got := api.puts["/drives/sticky0"]; got["discard"] != true || got["io_engine"] != "Sync" || got["is_read_only"] != false {
		t.Fatalf("a writable drive asking for discard: %v", got)
	}
	for _, id := range []string{"bundle0", "sticky1"} {
		if got := api.puts["/drives/"+id]; got["discard"] != nil || got["io_engine"] != nil {
			t.Fatalf("%s has discard it can't, or didn't ask for: %v", id, got)
		}
	}
}

func TestDiscardSupported(t *testing.T) {
	for version, want := range map[string]bool{"v1.17.0": true, "v1.18.2": true, "v2.0.0": true, "v1.16.1": false, "v1.10.0": false, "": false, "unknown": false} {
		if got := DiscardSupported(version); got != want {
			t.Errorf("DiscardSupported(%q) = %v, want %v", version, got, want)
		}
	}
}

// A restore leaves kvmclock where the snapshot had it: advanced by the time since (clock_realtime), it jumps the
// guest's scheduler clock, and a 1-vCPU guest's agent answered seconds late (TASK-5137).
func TestLoadDoesNotAdvanceKvmclock(t *testing.T) {
	dir, api := serveFake(t, "")
	m := &Machine{Dir: dir, http: apiClient(dir)}
	if err := m.Load(context.Background(), "state", "mem", "tap0", nil); err != nil {
		t.Fatal(err)
	}
	body, ok := api.puts["/snapshot/load"]
	if !ok {
		t.Fatalf("no snapshot load: %v", api.order)
	}
	if body["clock_realtime"] != false || body["resume_vm"] != true {
		t.Fatalf("snapshot load %v", body)
	}
}

func TestReadBalloonStats(t *testing.T) {
	// What Firecracker v1.17 answers (sizes in bytes, the balloon's in pages and MiB).
	dir, _ := serveFake(t, `{"target_pages":0,"actual_pages":0,"target_mib":0,"actual_mib":0,"swap_in":0,"swap_out":0,`+
		`"major_faults":1200,"minor_faults":900000,"free_memory":1200000000,"total_memory":2068000000,`+
		`"available_memory":1500000000,"disk_caches":400000000,"hugetlb_allocations":0,"hugetlb_failures":0}`)
	stats, err := ReadBalloonStats(context.Background(), dir)
	if err != nil {
		t.Fatal(err)
	}
	if stats.TargetMiB != 0 || stats.ActualMiB != 0 {
		t.Fatalf("balloon sizes %+v", stats)
	}
	if stats.TotalMemory == nil || *stats.TotalMemory != 2_068_000_000 || stats.AvailableMemory == nil ||
		*stats.AvailableMemory != 1_500_000_000 || stats.FreeMemory == nil || *stats.FreeMemory != 1_200_000_000 {
		t.Fatalf("stats %+v", stats)
	}

	// Before the guest's driver has reported, only the balloon's own sizes are there.
	dir, _ = serveFake(t, `{"target_pages":0,"actual_pages":0,"target_mib":0,"actual_mib":0}`)
	stats, err = ReadBalloonStats(context.Background(), dir)
	if err != nil || stats.TotalMemory != nil || stats.AvailableMemory != nil {
		t.Fatalf("unreported: %+v %v", stats, err)
	}
}

func TestReadBalloonStatsWithoutABalloon(t *testing.T) {
	dir, _ := serveFake(t, "")
	if _, err := ReadBalloonStats(context.Background(), dir); err == nil {
		t.Fatal("a VM without a balloon has no statistics")
	}
	// Nor does a directory with no Firecracker in it.
	if _, err := ReadBalloonStats(context.Background(), t.TempDir()); err == nil {
		t.Fatal("no API socket")
	}
}

type countingListener struct {
	net.Listener
	mu      sync.Mutex
	accepts int
}

func (l *countingListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err == nil {
		l.mu.Lock()
		l.accepts++
		l.mu.Unlock()
	}
	return conn, err
}

func (l *countingListener) count() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.accepts
}

func TestMachineReadBalloonStatsReusesConnection(t *testing.T) {
	dir, err := os.MkdirTemp("", "fc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	rawLn, err := net.Listen("unix", filepath.Join(dir, APISocket))
	if err != nil {
		t.Fatal(err)
	}
	ln := &countingListener{Listener: rawLn}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/balloon/statistics" {
			_, _ = io.WriteString(w, `{"target_mib":0,"actual_mib":0,"total_memory":2068000000,"available_memory":1500000000}`)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { srv.Close() })

	m := &Machine{Dir: dir, http: apiClient(dir)}
	t.Cleanup(m.http.CloseIdleConnections)
	ctx := context.Background()
	for range 10 {
		stats, err := m.ReadBalloonStats(ctx)
		if err != nil || stats.TotalMemory == nil || *stats.TotalMemory != 2_068_000_000 {
			t.Fatalf("Machine.ReadBalloonStats: %+v %v", stats, err)
		}
	}
	if err := m.SetBalloon(ctx, 256); err != nil {
		t.Fatalf("Machine.SetBalloon: %v", err)
	}
	if got := ln.count(); got != 1 {
		t.Fatalf("Machine balloon calls opened %d Unix sockets across 11 requests, want 1", got)
	}
}

func BenchmarkReadBalloonStats(b *testing.B) {
	dir, err := os.MkdirTemp("", "fc")
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { os.RemoveAll(dir) })
	rawLn, err := net.Listen("unix", filepath.Join(dir, APISocket))
	if err != nil {
		b.Fatal(err)
	}
	ln := &countingListener{Listener: rawLn}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"target_mib":0,"actual_mib":0,"total_memory":2068000000,"available_memory":1500000000}`)
	})}
	go func() { _ = srv.Serve(ln) }()
	b.Cleanup(func() { srv.Close() })
	ctx := context.Background()

	b.Run("fresh-client", func(b *testing.B) {
		before := ln.count()
		b.ReportAllocs()
		b.ResetTimer()
		for range b.N {
			if _, err := ReadBalloonStats(ctx, dir); err != nil {
				b.Fatal(err)
			}
		}
		b.StopTimer()
		b.ReportMetric(float64(ln.count()-before)/float64(b.N), "sockets/op")
	})

	b.Run("reused-machine-client", func(b *testing.B) {
		m := &Machine{Dir: dir, http: apiClient(dir)}
		b.Cleanup(m.http.CloseIdleConnections)
		if _, err := m.ReadBalloonStats(ctx); err != nil {
			b.Fatal(err)
		}
		before := ln.count()
		b.ReportAllocs()
		b.ResetTimer()
		for range b.N {
			if _, err := m.ReadBalloonStats(ctx); err != nil {
				b.Fatal(err)
			}
		}
		b.StopTimer()
		b.ReportMetric(float64(ln.count()-before)/float64(b.N), "sockets/op")
	})
}

// TestFakeFirecrackerProcess is fakeFirecracker's process, not a test: it listens on api.sock in its working directory,
// as Firecracker does, until it is killed.
func TestFakeFirecrackerProcess(t *testing.T) {
	if os.Getenv("KANTEL_FAKE_FIRECRACKER") == "" {
		t.Skip("run by fakeFirecracker")
	}
	ln, err := net.Listen("unix", APISocket)
	if err != nil {
		os.Exit(1)
	}
	_ = http.Serve(ln, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
}

// fakeFirecracker is a binary Launch can start: this test binary as TestFakeFirecrackerProcess, Launch's flags dropped.
func fakeFirecracker(t *testing.T) string {
	t.Helper()
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	script := filepath.Join(t.TempDir(), "firecracker")
	body := "#!/bin/sh\nKANTEL_FAKE_FIRECRACKER=1 exec '" + self + "' -test.run='^TestFakeFirecrackerProcess$'\n"
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	return script
}

// A launch in a directory a Firecracker is still working in (one an interrupted run of the host left) ends that one
// first, rather than unlinking its API socket from under it and leaving it running unreachable (#737).
func TestLaunchEndsAFirecrackerLeftInItsDirectory(t *testing.T) {
	binary := fakeFirecracker(t)
	dir, err := os.MkdirTemp("", "fc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	left, err := Launch(context.Background(), LaunchConfig{Binary: binary, Dir: dir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(left.Kill)
	next, err := Launch(context.Background(), LaunchConfig{Binary: binary, Dir: dir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(next.Kill)
	select {
	case <-left.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("the Firecracker left in the directory is still running")
	}
	if err := next.Barrier(context.Background()); err != nil {
		t.Fatalf("the new one's API: %v", err)
	}
}

// A Firecracker this host starts is the kernel's out-of-memory killer's choice before kantel-host: its oom_score_adj is
// OOMScoreAdj. A process of ours stands in for it.
func TestScoreForOOM(t *testing.T) {
	cmd := exec.Command("sleep", "30")
	if err := cmd.Start(); err != nil {
		t.Skip("no sleep:", err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	ScoreForOOM(cmd.Process.Pid)
	raw, err := os.ReadFile(filepath.Join("/proc", strconv.Itoa(cmd.Process.Pid), "oom_score_adj"))
	if err != nil {
		t.Skip("no /proc:", err)
	}
	if got := strings.TrimSpace(string(raw)); got != strconv.Itoa(OOMScoreAdj) {
		t.Fatalf("oom_score_adj %s, want %d", got, OOMScoreAdj)
	}
}

// attachable is a directory with an API socket's file, as a VM's has, and a process working in cwd (dir itself, or
// somewhere else).
func attachable(t *testing.T, elsewhere bool) (string, *exec.Cmd) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, APISocket), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("sleep", "30")
	cmd.Dir = dir
	if elsewhere {
		cmd.Dir = t.TempDir()
	}
	if err := cmd.Start(); err != nil {
		t.Skip("no sleep:", err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	return dir, cmd
}

// A VM's old process number that is some other process now, after a crash, isn't taken over: that process is left as it
// was, its oom_score_adj included.
func TestAttachLeavesAnotherProcessAlone(t *testing.T) {
	dir, cmd := attachable(t, true)
	score := filepath.Join("/proc", strconv.Itoa(cmd.Process.Pid), "oom_score_adj")
	before, err := os.ReadFile(score)
	if err != nil {
		t.Skip("no /proc:", err)
	}
	if _, err := Attach(dir, cmd.Process.Pid); err == nil {
		t.Error("took over a process that isn't working in the VM's directory")
	}
	if after, _ := os.ReadFile(score); string(after) != string(before) {
		t.Errorf("its oom_score_adj went from %s to %s", before, after)
	}
}

// A machine taken over whose process has gone is never confused with a later process of the same number: it is done, and
// ending it leaves that process running. In a PID namespace of its own, where the next number can be chosen.
func TestAttachedMachineNeverSignalsAReusedNumber(t *testing.T) {
	const inside = "KANTEL_TEST_PID_NAMESPACE"
	if os.Getenv(inside) == "" {
		if err := exec.Command("unshare", "-Urpf", "--mount-proc", "true").Run(); err != nil {
			t.Skip("no PID namespace of our own:", err)
		}
		self, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command("unshare", "-Urpf", "--mount-proc", self, "-test.run=^"+t.Name()+"$", "-test.v")
		cmd.Env = append(os.Environ(), inside+"=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		return
	}
	dir, cmd := attachable(t, false)
	pid := cmd.Process.Pid
	m, err := Attach(dir, pid)
	if err != nil {
		t.Fatal(err)
	}
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	// Threads take numbers too, so the next process may miss it: tried until one gets it.
	var reused *exec.Cmd
	for range 200 {
		if err := os.WriteFile("/proc/sys/kernel/ns_last_pid", []byte(strconv.Itoa(pid-1)), 0o644); err != nil {
			t.Fatal(err)
		}
		next := exec.Command("sleep", "30")
		if err := next.Start(); err != nil {
			t.Fatal(err)
		}
		if next.Process.Pid == pid {
			reused = next
			break
		}
		_ = next.Process.Kill()
		_ = next.Wait()
	}
	if reused == nil {
		t.Fatalf("no process was given %d again", pid)
	}
	exited := make(chan struct{})
	go func() { _ = reused.Wait(); close(exited) }()
	defer func() { _ = reused.Process.Kill(); <-exited }()
	m.Kill()
	select {
	case <-exited:
		t.Fatal("ended the process that was given the number since")
	case <-time.After(100 * time.Millisecond):
	}
	select {
	case <-m.Done():
	default:
		t.Fatal("the machine whose process has gone isn't done")
	}
}
