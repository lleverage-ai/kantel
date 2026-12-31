package microvm

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/blockmap"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
	"golang.org/x/sys/unix"
)

func TestValidateStickyDisks(t *testing.T) {
	ok := []proto.StickyDisk{{DiskID: "sd_1", Path: "/var/lib/ci", SizeGiB: 200}, {DiskID: "sd_2", Path: "/cache", SizeGiB: 1, Version: "v_1"}}
	if err := validateStickyDisks(ok, []proto.Mount{{Path: "/workspace/skills"}}); err != nil {
		t.Fatal(err)
	}
	disk := func(id, path string, gib int, version string) proto.StickyDisk {
		return proto.StickyDisk{DiskID: id, Path: path, SizeGiB: gib, Version: version}
	}
	for name, disks := range map[string][]proto.StickyDisk{
		"three":          {disk("a", "/a", 1, ""), disk("b", "/b", 1, ""), disk("c", "/c", 1, "")},
		"id with dots":   {disk("..", "/a", 1, "")},
		"id with slash":  {disk("a/b", "/a", 1, "")},
		"bad version":    {disk("a", "/a", 1, "../v")},
		"twice":          {disk("a", "/a", 1, ""), disk("a", "/b", 1, "")},
		"no size":        {disk("a", "/a", 0, "")},
		"too big":        {disk("a", "/a", maxStickyGiB+1, "")},
		"relative":       {disk("a", "cache", 1, "")},
		"root":           {disk("a", "/", 1, "")},
		"proc":           {disk("a", "/proc/x", 1, "")},
		"sys":            {disk("a", "/sys", 1, "")},
		"dev":            {disk("a", "/dev/shm", 1, "")},
		"overlap":        {disk("a", "/a", 1, ""), disk("b", "/a/b", 1, "")},
		"meets a mount":  {disk("a", "/workspace", 1, "")},
		"not clean path": {disk("a", "/a/../b", 1, "")},
	} {
		var pe *proto.Error
		if err := validateStickyDisks(disks, []proto.Mount{{Path: "/workspace/skills"}}); !errors.As(err, &pe) || pe.Code != proto.ErrInvalid {
			t.Errorf("%s: %v, want invalid", name, err)
		}
	}
}

// Every VM has the sticky drives after its bundle drives, writable; a template made before them isn't current.
func TestStickyDrivesInBootAndFingerprints(t *testing.T) {
	m := &Manager{}
	drives := m.bootConfig(shape{}, "vmlinux", "", "", 3, 2, StickyDrives).Drives
	if len(drives) != 4 || drives[2].ID != "sticky0" || drives[3].Path != "sticky1.ext4" || drives[2].ReadOnly || !drives[1].ReadOnly {
		t.Fatalf("%+v", drives)
	}
	if !strings.Contains(m.templateFingerprint(shape{}), " sticky=2") || !strings.Contains(m.runtimeFingerprint(""), "+sticky=2") {
		t.Fatal("templates made before the sticky drives must be made again")
	}
	// With discard, the sticky drives (not the read-only bundle drives) have it, and a template made before has to be
	// made again: its snapshot restores sticky drives without it.
	if drives[2].Discard || strings.Contains(m.templateFingerprint(shape{}), "sticky-discard") {
		t.Fatalf("discard without the host's: %+v", drives)
	}
	on := &Manager{cfg: Config{Discard: true}}
	drives = on.bootConfig(shape{}, "vmlinux", "", "", 3, 2, StickyDrives).Drives
	if !drives[2].Discard || !drives[3].Discard || drives[0].Discard {
		t.Fatalf("drives with discard on: %+v", drives)
	}
	if !strings.Contains(on.templateFingerprint(shape{}), ",sticky-discard") {
		t.Fatalf("a template made before discard on its sticky drives is current: %q", on.templateFingerprint(shape{}))
	}
}

// A sandbox made from a snapshot gets clones of its sticky disks on the same drives, the others empty; one whose file
// the snapshot lacks fails. A boot has the host's sticky drives; a template snapshot's restore as many as it says.
func TestStickyDrivesFromASnapshot(t *testing.T) {
	m := &Manager{}
	sdir, tpl := t.TempDir(), t.TempDir()
	if err := os.WriteFile(filepath.Join(sdir, stickyDriveFile(1)), []byte("cache"), 0o600); err != nil {
		t.Fatal(err)
	}
	origin := sandboxOrigin{stickyDir: sdir, stickyDisks: []stickyDisk{
		{DiskID: "kept", Path: "/a", Slot: 1, State: proto.StickyMounted},
		{DiskID: "lost", Path: "/b", Slot: 0, State: proto.StickyMounted},
	}}
	s := &sandbox{dir: t.TempDir()}
	if err := os.MkdirAll(s.vmDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := m.makeStickyDrives(s, origin); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(s.vmDir(), stickyDriveFile(1))); string(raw) != "cache" {
		t.Fatalf("drive 1 holds %q", raw)
	}
	if st, err := os.Stat(filepath.Join(s.vmDir(), stickyDriveFile(0))); err != nil || st.Size() != 0 {
		t.Fatal("drive 0 is empty", err)
	}
	got := stickyStatus(s.meta.StickyDisks)
	if s.meta.StickyDrives != StickyDrives || len(got) != 2 || got[0].State != proto.StickyMounted || got[1].State != proto.StickyFailed {
		t.Fatalf("%d %+v", s.meta.StickyDrives, got)
	}
	// Into another snapshot, and linked from it by a keep.
	next, kept := t.TempDir(), t.TempDir()
	if err := m.keepSticky(s.vmDir(), next, s.meta.StickyDisks, true); err != nil {
		t.Fatal(err)
	}
	if err := linkSticky(next, kept, s.meta.StickyDisks); err != nil {
		t.Fatal(err)
	}
	if raw, _ := os.ReadFile(filepath.Join(kept, stickyDriveFile(1))); string(raw) != "cache" {
		t.Fatalf("the kept snapshot holds %q", raw)
	}
	// A template snapshot made before the sticky drives restores a VM without them.
	_ = os.WriteFile(filepath.Join(tpl, "state"), nil, 0o600)
	old := &sandbox{dir: t.TempDir()}
	_ = os.MkdirAll(old.vmDir(), 0o700)
	if err := m.makeStickyDrives(old, sandboxOrigin{state: filepath.Join(tpl, "state")}); err != nil || old.meta.StickyDrives != 0 {
		t.Fatal(old.meta.StickyDrives, err)
	}
}

// stickyFixture is a running sandbox with no VM: a Firecracker API socket and a guest agent that answer as theirs.
type stickyFixture struct {
	m      *Manager
	s      *sandbox
	mu     sync.Mutex
	drives []string
	calls  []string
	freeze error
	thaw   error
	thawed chan string
}

func newStickyFixture(t *testing.T, id string, m *Manager) *stickyFixture {
	t.Helper()
	f := &stickyFixture{m: m, thawed: make(chan string, 16)}
	f.s = &sandbox{dir: filepath.Join(m.cfg.Root, "sandboxes", id), meta: meta{ID: id, State: proto.StateRunning, BundleDrives: 1}}
	vm := f.s.vmDir()
	if err := os.MkdirAll(vm, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := m.makeStickyDrives(f.s, sandboxOrigin{}); err != nil {
		t.Fatal(err)
	}
	api, err := net.Listen("unix", filepath.Join(vm, fc.APISocket))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { api.Close() })
	go func() {
		_ = http.Serve(api, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			f.mu.Lock()
			f.drives = append(f.drives, r.Method+" "+r.URL.Path)
			f.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
		}))
	}()
	cmd := exec.Command("sleep", "60")
	cmd.Dir = vm
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	if f.s.machine, err = fc.Attach(vm, cmd.Process.Pid); err != nil {
		t.Fatal(err)
	}
	f.s.guest = guest.NewClient(fakeGuest(t, f.agent))
	m.sandboxes[id] = f.s
	return f
}

// agent answers the guest agent's sticky calls: a mount succeeds on a sticky drive (after the one bundle drive) of a
// disk's size, a freeze as f.freeze says.
func (f *stickyFixture) agent(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.calls = append(f.calls, r.URL.Path)
	freeze, thaw := f.freeze, f.thaw
	f.mu.Unlock()
	switch r.URL.Path {
	case "/sticky":
		var req struct{ Mounts []guest.StickyMount }
		_ = json.NewDecoder(r.Body).Decode(&req)
		var out []guest.StickyResult
		for _, m := range req.Mounts {
			res := guest.StickyResult{Path: m.Path}
			if m.Drive < 1 || m.Bytes == 0 {
				res.Error = fmt.Sprintf("drive %d of %d bytes", m.Drive, m.Bytes)
			}
			out = append(out, res)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"mounts": out})
	case "/sticky/freeze":
		if freeze != nil {
			w.WriteHeader(500)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": freeze.Error()})
			return
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	case "/sticky/thaw":
		var req struct{ Path string }
		_ = json.NewDecoder(r.Body).Decode(&req)
		f.thawed <- req.Path
		if thaw != nil {
			w.WriteHeader(500)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": thaw.Error()})
			return
		}
		_, _ = io.WriteString(w, `{"ok":true}`)
	default:
		_, _ = io.WriteString(w, `{"ok":true}`)
	}
}

func (f *stickyFixture) took(path string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c == path {
			n++
		}
	}
	return n
}

// fakeGuest serves handler as a guest agent through a Firecracker-style vsock socket.
func fakeGuest(t *testing.T, handler http.HandlerFunc) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "vsock")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	uds := filepath.Join(dir, "v.sock")
	ln, err := net.Listen("unix", uds)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				r := bufio.NewReader(conn)
				if _, err := r.ReadString('\n'); err != nil {
					return
				}
				fmt.Fprint(conn, "OK 1\n")
				for {
					req, err := http.ReadRequest(r)
					if err != nil {
						return
					}
					rec := httptest.NewRecorder()
					handler(rec, req)
					// What the handler didn't read, so the next request on the connection starts where it should.
					_, _ = io.Copy(io.Discard, req.Body)
					res := rec.Result()
					res.ContentLength = int64(rec.Body.Len())
					if err := res.Write(conn); err != nil {
						return
					}
				}
			}()
		}
	}()
	return uds
}

// A create's new disk is a fresh ext4, mounted; a commit freezes and thaws it around its clone, and the host keeps the
// disk's two newest versions, which the next sandbox clones from and every capacity report lists. A commit is refused
// for a disk the sandbox hasn't or a sandbox that isn't running, and thaws even when the freeze fails.
func TestStickyAttachCommitAndKeep(t *testing.T) {
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		t.Skip("no mkfs.ext4")
	}
	root, err := os.MkdirTemp("", "sticky")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	m := &Manager{cfg: Config{Root: root}, sandboxes: map[string]*sandbox{}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	ctx := context.Background()
	if got := m.StickyHoldings(); got == nil || len(got) != 0 {
		t.Fatalf("holdings %v, want []", got)
	}
	if raw, _ := json.Marshal(proto.Capacity{StickyDisks: m.StickyHoldings()}); !strings.Contains(string(raw), `"stickyDisks":[]`) {
		t.Fatalf("a report says it holds none: %s", raw)
	}

	a := newStickyFixture(t, "sbx_a", m)
	m.attachSticky(ctx, a.s, []proto.StickyDisk{{DiskID: "ci", Path: "/var/lib/ci", SizeGiB: 1}})
	m.mountSticky(ctx, a.s)
	st := stickyStatus(a.s.meta.StickyDisks)
	if len(st) != 1 || st[0].State != proto.StickyMounted || st[0].Version != "" {
		t.Fatalf("%+v", st)
	}
	if strings.Join(a.drives, ",") != "PATCH /drives/sticky0" {
		t.Fatalf("drive calls %v", a.drives)
	}
	// Labelled for the guest: the superblock's volume name, at 1024 + 0x78.
	sb := make([]byte, 16)
	if disk, err := os.Open(filepath.Join(a.s.vmDir(), stickyDriveFile(0))); err != nil {
		t.Fatal(err)
	} else if _, err := disk.ReadAt(sb, 1024+0x78); err != nil || strings.TrimRight(string(sb), "\x00") != guest.StickyLabel {
		t.Fatalf("label %q %v", sb, err)
	} else {
		disk.Close()
	}

	// Published in this order: newest is the last published, whatever the names (or a clock tie) say. Each has its
	// block map beside it, what a full rehash makes, and answers its digest; a version pruned goes with its map.
	digests := map[string]string{}
	for _, v := range []string{"v3", "v2", "v1"} {
		res, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: v})
		if err != nil || res.Version != v || res.SizeBytes != 1<<30 || res.AllocatedBytes <= 0 {
			t.Fatalf("commit %s: %+v %v", v, res, err)
		}
		digest := m.StickyMapDigest(ctx, "ci", v)
		checkStickyMap(t, m, "ci", v, digest)
		digests[v] = digest
	}
	if fileExists(m.stickyMapFile("ci", "v3")) {
		t.Fatal("a pruned version's map is left")
	}
	if a.took("/sticky/freeze") != 3 || a.took("/sticky/thaw") != 3 {
		t.Fatalf("calls %v", a.calls)
	}
	for _, v := range []string{"v2", "v1"} {
		same := time.UnixMilli(1_800_000_000_000)
		_ = os.Chtimes(m.stickyVersionFile("ci", v), same, same)
	}
	held := m.StickyHoldings()
	if len(held) != 1 || held[0].DiskID != "ci" || len(held[0].Versions) != 2 || held[0].Versions[0].Version != "v1" || held[0].Versions[1].Version != "v2" || held[0].Versions[0].At <= 0 ||
		held[0].Versions[0].MapDigest != digests["v1"] || held[0].Versions[1].MapDigest != digests["v2"] {
		t.Fatalf("holdings %+v", held)
	}
	code := func(err error) string {
		var pe *proto.Error
		if errors.As(err, &pe) {
			return pe.Code
		}
		return fmt.Sprint(err)
	}
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: "v1"}); code(err) != proto.ErrConflict {
		t.Fatalf("a version the host has: %v", err)
	}
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "other", Version: "v1"}); code(err) != proto.ErrNotFound {
		t.Fatalf("no such disk: %v", err)
	}
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: "../x"}); code(err) != proto.ErrInvalid {
		t.Fatalf("a bad version: %v", err)
	}
	a.freeze = errors.New("frozen already")
	thawed := a.took("/sticky/thaw")
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: "v4"}); err == nil || a.took("/sticky/thaw") != thawed+1 {
		t.Fatalf("a failed freeze is thawed and fails the commit: %v", err)
	}
	if fileExists(m.stickyVersionFile("ci", "v4")) {
		t.Fatal("a failed commit leaves no version")
	}
	// A thaw that fails after a whole clone: published, and said so.
	a.freeze, a.thaw = nil, errors.New("the agent went away")
	if res, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: "v0"}); err != nil || !strings.Contains(res.ThawError, "went away") {
		t.Fatalf("%+v %v", res, err)
	}
	a.thaw = nil
	if left, _ := filepath.Glob(filepath.Join(m.stickyRoot(), "ci", ".*.new")); len(left) != 0 {
		t.Fatalf("commits leave their own temporary files behind: %v", left)
	}
	// A host that restarts thaws every sticky disk of the sandboxes it adopts running.
	for len(a.thawed) > 0 {
		<-a.thawed
	}
	m.thawStickyAfterRestart(a.s)
	if path := <-a.thawed; path != "/var/lib/ci" {
		t.Fatalf("thawed %q", path)
	}

	// The next sandbox clones the newest version; one asking for a version the host hasn't gets the newest too.
	b := newStickyFixture(t, "sbx_b", m)
	m.attachSticky(ctx, b.s, []proto.StickyDisk{{DiskID: "ci", Path: "/var/lib/ci", SizeGiB: 1, Version: "gone"}})
	m.mountSticky(ctx, b.s)
	if st := stickyStatus(b.s.meta.StickyDisks); len(st) != 1 || st[0].Version != "v0" || st[0].State != proto.StickyMounted {
		t.Fatalf("%+v", st)
	}
	b.s.meta.State = proto.StateStopped
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_b", DiskID: "ci", Version: "v5"}); code(err) != proto.ErrConflict {
		t.Fatalf("a stopped sandbox: %v", err)
	}

	if err := m.DeleteSticky(proto.StickyDeleteParams{DiskID: "ci", Version: "v1"}); err != nil {
		t.Fatal(err)
	}
	if fileExists(m.stickyMapFile("ci", "v1")) {
		t.Fatal("a deleted version's map is left")
	}
	if held := m.StickyHoldings(); len(held) != 1 || len(held[0].Versions) != 1 {
		t.Fatalf("holdings %+v", held)
	}
	if err := m.DeleteSticky(proto.StickyDeleteParams{DiskID: "ci"}); err != nil {
		t.Fatal(err)
	}
	if held := m.StickyHoldings(); len(held) != 0 {
		t.Fatalf("holdings %+v", held)
	}
}

// A sandbox made from a snapshot has its sticky disks: a requested one at a path meeting one of them, or the same disk at
// another path, is refused before anything is made; the same disk at the same path is kept, not attached twice.
func TestValidateEffectiveSticky(t *testing.T) {
	inherited := []stickyDisk{{DiskID: "a", Path: "/cache", Slot: 0}}
	ok := [][]proto.StickyDisk{nil, {{DiskID: "a", Path: "/cache", SizeGiB: 1}}, {{DiskID: "b", Path: "/other", SizeGiB: 1}}}
	for _, req := range ok {
		if err := validateEffectiveSticky(inherited, req, nil); err != nil {
			t.Errorf("%+v: %v", req, err)
		}
	}
	for name, c := range map[string]struct {
		req    []proto.StickyDisk
		mounts []proto.Mount
	}{
		"another disk at its path": {req: []proto.StickyDisk{{DiskID: "b", Path: "/cache", SizeGiB: 1}}},
		"another disk inside it":   {req: []proto.StickyDisk{{DiskID: "b", Path: "/cache/b", SizeGiB: 1}}},
		"it at another path":       {req: []proto.StickyDisk{{DiskID: "a", Path: "/elsewhere", SizeGiB: 1}}},
		"a mount over it":          {mounts: []proto.Mount{{Path: "/cache/skills"}}},
		"one too many":             {req: []proto.StickyDisk{{DiskID: "b", Path: "/b", SizeGiB: 1}, {DiskID: "c", Path: "/c", SizeGiB: 1}}},
	} {
		var pe *proto.Error
		if err := validateEffectiveSticky(inherited, c.req, c.mounts); !errors.As(err, &pe) || pe.Code != proto.ErrInvalid {
			t.Errorf("%s: %v, want invalid", name, err)
		}
	}
}

// A commit has the guest trim the disk before it freezes it, so the blocks its file system freed, holes in the drive's
// file once Firecracker's discard punches them, aren't in the version: its allocated bytes fall and its files are as
// they were. A guest that can't trim (a drive without discard: 501) still commits, the freed blocks kept. The fake
// guest's trim does what Firecracker does for a trim in the guest: it punches a hole over each free extent of the
// file system (as dumpe2fs lists them) in the drive's file.
func TestStickyCommitTrimsFreedBlocks(t *testing.T) {
	for _, tool := range []string{"mkfs.ext4", "debugfs", "dumpe2fs", "e2fsck"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skipf("no %s", tool)
		}
	}
	// Short, for the sockets in it.
	root, err := os.MkdirTemp("", "sticky")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	m := &Manager{cfg: Config{Root: root}, sandboxes: map[string]*sandbox{}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	ctx := context.Background()
	f := newStickyFixture(t, "sbx_a", m)
	var discard atomic.Bool
	f.s.guest = guest.NewClient(fakeGuest(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/sticky/trim" {
			f.mu.Lock()
			f.calls = append(f.calls, r.URL.Path)
			f.mu.Unlock()
			if !discard.Load() {
				w.WriteHeader(http.StatusNotImplemented)
				_, _ = io.WriteString(w, `{"error":"operation not supported"}`)
				return
			}
			trimmed, err := punchFreeExtents(filepath.Join(f.s.vmDir(), stickyDriveFile(0)))
			if err != nil {
				w.WriteHeader(500)
				_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]int64{"trimmed": trimmed})
			return
		}
		f.agent(w, r)
	}))
	m.attachSticky(ctx, f.s, []proto.StickyDisk{{DiskID: "ci", Path: "/var/lib/ci", SizeGiB: 1}})
	m.mountSticky(ctx, f.s)
	if st := stickyStatus(f.s.meta.StickyDisks); len(st) != 1 || st[0].State != proto.StickyMounted {
		t.Fatalf("%+v", st)
	}

	// A cache's churn: a 64 MiB file written and deleted, beside a file kept. Deleted, its blocks are free in the file
	// system and still allocated, with its bytes, in the drive's file, as a guest without discard leaves them.
	drive := filepath.Join(f.s.vmDir(), stickyDriveFile(0))
	src := t.TempDir()
	kept := []byte("a cache entry the next job reuses\n")
	big := make([]byte, 64<<20)
	for i := range big {
		big[i] = byte(i*7 + i>>13)
	}
	if err := os.WriteFile(filepath.Join(src, "kept"), kept, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(src, "big"), big, 0o600); err != nil {
		t.Fatal(err)
	}
	debugfs := func(img string, write bool, req string) string {
		t.Helper()
		args := []string{"-R", req, img}
		if write {
			args = append([]string{"-w"}, args...)
		}
		out, err := exec.Command("debugfs", args...).Output()
		if err != nil {
			t.Fatalf("debugfs %s: %v", req, err)
		}
		return string(out)
	}
	debugfs(drive, true, "write "+filepath.Join(src, "kept")+" kept")
	debugfs(drive, true, "write "+filepath.Join(src, "big")+" big")
	debugfs(drive, true, "rm big")
	if got := diskUsage(drive); got < 64<<20 {
		t.Fatalf("the drive's file has %d bytes allocated with the deleted file's blocks", got)
	}

	commit := func(version string) proto.StickyCommitResult {
		t.Helper()
		res, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: version})
		if err != nil {
			t.Fatalf("commit %s: %v", version, err)
		}
		m.StickyMapDigest(ctx, "ci", version)
		return res
	}
	untrimmed := commit("v1")
	discard.Store(true)
	trimmed := commit("v2")
	t.Logf("allocated: %d MiB untrimmed, %d MiB trimmed", untrimmed.AllocatedBytes>>20, trimmed.AllocatedBytes>>20)
	if untrimmed.AllocatedBytes < 64<<20 {
		t.Fatalf("the version without a trim has %d bytes allocated: the freed blocks should be in it", untrimmed.AllocatedBytes)
	}
	if trimmed.AllocatedBytes > untrimmed.AllocatedBytes-60<<20 {
		t.Fatalf("the trimmed version has %d bytes allocated, the untrimmed %d: the freed blocks are still in it", trimmed.AllocatedBytes, untrimmed.AllocatedBytes)
	}
	if trimmed.SizeBytes != untrimmed.SizeBytes {
		t.Fatalf("the trimmed version is %d bytes long, not %d", trimmed.SizeBytes, untrimmed.SizeBytes)
	}
	// Each commit trims before it freezes.
	f.mu.Lock()
	var order []string
	for _, c := range f.calls {
		if c == "/sticky/trim" || c == "/sticky/freeze" {
			order = append(order, c)
		}
	}
	f.mu.Unlock()
	if strings.Join(order, ",") != "/sticky/trim,/sticky/freeze,/sticky/trim,/sticky/freeze" {
		t.Fatalf("calls %v", order)
	}
	// Its files are as they were, and its file system checks clean.
	version := m.stickyVersionFile("ci", "v2")
	if got := debugfs(version, false, "cat kept"); got != string(kept) {
		t.Fatalf("kept reads %q", got)
	}
	if out, err := exec.Command("e2fsck", "-fn", version).CombinedOutput(); err != nil {
		t.Fatalf("e2fsck: %v: %s", err, out)
	}
}

// An agent from before POST /sticky/trim (404) has the host run fstrim on the mount as root instead; fstrim's "not
// supported" (a drive without discard) is no discard, as the new agent's 501 is.
func TestStickyTrimFallsBackToFstrim(t *testing.T) {
	m := &Manager{log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	ctx := context.Background()
	for _, tc := range []struct {
		name   string
		answer func(w http.ResponseWriter, r *http.Request)
		want   error
		execs  int
	}{
		{"new agent", func(w http.ResponseWriter, r *http.Request) { _, _ = io.WriteString(w, `{"trimmed":4096}`) }, nil, 0},
		{"new agent, no discard", func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(501)
			_, _ = io.WriteString(w, `{"error":"no"}`)
		}, errStickyNoDiscard, 0},
		{"old agent", nil, nil, 1},
		{"old agent, no discard", nil, errStickyNoDiscard, 1},
	} {
		var execs []guest.ExecRequest
		client := guest.NewClient(fakeGuest(t, func(w http.ResponseWriter, r *http.Request) {
			switch {
			case r.URL.Path == "/sticky/trim" && tc.answer != nil:
				tc.answer(w, r)
			case r.URL.Path == "/exec":
				var req guest.ExecRequest
				_ = json.NewDecoder(r.Body).Decode(&req)
				execs = append(execs, req)
				res := guest.ExecResult{}
				if tc.want != nil {
					res.ExitCode, res.Stderr = 1, "fstrim: /var/lib/ci: the discard operation is not supported\n"
				}
				_ = json.NewEncoder(w).Encode(res)
			default:
				http.NotFound(w, r)
			}
		}))
		_, err := m.guestTrimSticky(ctx, client, "/var/lib/ci")
		if !errors.Is(err, tc.want) && !(err == nil && tc.want == nil) {
			t.Errorf("%s: %v, want %v", tc.name, err, tc.want)
		}
		if len(execs) != tc.execs {
			t.Fatalf("%s: %d execs", tc.name, len(execs))
		}
		if tc.execs > 0 && (strings.Join(execs[0].Argv, " ") != "fstrim /var/lib/ci" || execs[0].User != "root" || execs[0].TimeoutMs <= 0) {
			t.Errorf("%s: exec %+v", tc.name, execs[0])
		}
	}
}

// A commit's trim takes only what of the call's time leaves its freeze the lease: none, when a commit queued ahead
// of it has spent that.
func TestStickyTrimWithinTheCallsTime(t *testing.T) {
	root, err := os.MkdirTemp("", "sticky")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	m := &Manager{cfg: Config{Root: root}, sandboxes: map[string]*sandbox{}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	f := newStickyFixture(t, "sbx_a", m)
	d := stickyDisk{DiskID: "ci", Path: "/var/lib/ci", Slot: 0, State: proto.StickyMounted}
	for left, want := range map[time.Duration]int{stickyFreezeLease - time.Second: 0, stickyFreezeLease + 10*time.Second: 1} {
		ctx, cancel := context.WithTimeout(context.Background(), left)
		before := f.took("/sticky/trim")
		m.trimSticky(ctx, f.s, d)
		cancel()
		if got := f.took("/sticky/trim") - before; got != want {
			t.Errorf("with %s left: %d trims, want %d", left, got, want)
		}
	}
}

// punchFreeExtents punches a hole over every free block of the ext4 file system in img (dumpe2fs's "Free blocks"),
// as Firecracker does for a guest's trim of a drive with discard, and answers the bytes it punched.
func punchFreeExtents(img string) (int64, error) {
	out, err := exec.Command("dumpe2fs", img).Output()
	if err != nil {
		return 0, err
	}
	var blockSize int64
	var extents [][2]int64
	for _, line := range strings.Split(string(out), "\n") {
		line = strings.TrimSpace(line)
		if v, ok := strings.CutPrefix(line, "Block size:"); ok {
			fmt.Sscan(v, &blockSize)
		}
		v, ok := strings.CutPrefix(line, "Free blocks: ")
		if !ok {
			continue
		}
		for _, r := range strings.Split(v, ", ") {
			var a, b int64
			if n, _ := fmt.Sscanf(r, "%d-%d", &a, &b); n == 1 {
				b = a
			} else if n == 0 {
				continue
			}
			extents = append(extents, [2]int64{a, b})
		}
	}
	if blockSize == 0 {
		return 0, fmt.Errorf("no block size in dumpe2fs's output")
	}
	file, err := os.OpenFile(img, os.O_RDWR, 0)
	if err != nil {
		return 0, err
	}
	defer file.Close()
	var punched int64
	for _, e := range extents {
		off, n := e[0]*blockSize, (e[1]-e[0]+1)*blockSize
		if err := unix.Fallocate(int(file.Fd()), unix.FALLOC_FL_PUNCH_HOLE|unix.FALLOC_FL_KEEP_SIZE, off, n); err != nil {
			return 0, err
		}
		punched += n
	}
	return punched, nil
}

// Two commits of one version: the second is refused while the first holds it, and a publish never replaces a version
// the host has. A copy that can't end within the freeze's lease isn't published.
func TestStickyCommitsNeverShareOrReplaceAVersion(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	release, err := m.reserveStickyVersion("ci", "v1")
	if err != nil {
		t.Fatal(err)
	}
	var pe *proto.Error
	if _, err := m.reserveStickyVersion("ci", "v1"); !errors.As(err, &pe) || pe.Code != proto.ErrConflict {
		t.Fatalf("a second commit of the version: %v", err)
	}
	release()
	tmp := filepath.Join(m.stickyRoot(), "ci", ".v1.mine.new")
	_ = os.WriteFile(tmp, []byte("mine"), 0o600)
	_ = os.WriteFile(m.stickyVersionFile("ci", "v1"), []byte("theirs"), 0o600)
	if err := m.publishSticky("ci", "v1", tmp); !errors.As(err, &pe) || pe.Code != proto.ErrConflict {
		t.Fatalf("publishing over a version: %v", err)
	}
	if raw, _ := os.ReadFile(m.stickyVersionFile("ci", "v1")); string(raw) != "theirs" {
		t.Fatalf("the version was replaced: %q", raw)
	}
	dst := filepath.Join(t.TempDir(), "late")
	if err := cloneWithin(context.Background(), tmp, dst, time.Now().Add(-time.Second), nil); err == nil || !strings.Contains(err.Error(), "no reflinks") || fileExists(dst) {
		t.Fatalf("a late copy: %v", err)
	}
}

// A recovery thaw waits for the sandbox's lock, which a commit holds from its freeze to its thaw: it can't reach the
// guest inside a commit's frozen copy, whichever starts first. One whose sandbox stopped meanwhile, or runs on another
// guest now, sends nothing.
func TestRecoveryThawWaitsForACommit(t *testing.T) {
	// Short, for the sockets in it.
	root, err := os.MkdirTemp("", "sticky")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	m := &Manager{cfg: Config{Root: root}, sandboxes: map[string]*sandbox{}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	f := newStickyFixture(t, "sbx_a", m)
	f.s.meta.StickyDisks = []stickyDisk{{DiskID: "ci", Path: "/var/lib/ci", Slot: 0, State: proto.StickyMounted}}
	// The guest sees whether the sandbox's lock, which CommitSticky holds from its freeze to its thaw, is held as each
	// thaw arrives: held by the recovery itself, no commit can be between its freeze and thaw.
	var unlocked atomic.Int32
	f.s.guest = guest.NewClient(fakeGuest(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/sticky/thaw" && f.s.mu.TryLock() {
			f.s.mu.Unlock()
			unlocked.Add(1)
		}
		f.agent(w, r)
	}))

	<-m.thawStickyAfterRestart(f.s)
	if f.took("/sticky/thaw") != 1 || <-f.thawed != "/var/lib/ci" {
		t.Fatalf("calls %v", f.calls)
	}
	if unlocked.Load() != 0 {
		t.Fatal("a recovery thaw reached the guest without the sandbox's lock")
	}

	// Stopped, or running on another guest, by the time it has the lock: nothing is sent.
	for name, change := range map[string]func(){
		"stopped":       func() { f.s.meta.State = proto.StateStopped },
		"another guest": func() { f.s.guest = guest.NewClient(fakeGuest(t, f.agent)) },
	} {
		f.s.mu.Lock()
		done := m.thawStickyAfterRestart(f.s)
		change()
		f.s.mu.Unlock()
		<-done
		if n := f.took("/sticky/thaw"); n != 1 {
			t.Fatalf("%s: %d thaws", name, n)
		}
		f.s.meta.State = proto.StateRunning
	}
}

// A capacity report lists sticky holdings only from an inventory read in full: a missing root is holding none ([] on
// the wire), and a disk directory or version file that can't be read leaves the field out (absent, not []), as the
// control plane forgets a version missing from a report.
func TestStickyHoldingsOnlyFromACompleteInventory(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads whatever the permissions say")
	}
	root := t.TempDir()
	m := &Manager{cfg: Config{Root: root}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	wire := func() string {
		raw, _ := json.Marshal(proto.Capacity{StickyDisks: m.StickyHoldings()})
		return string(raw)
	}
	if got := wire(); !strings.Contains(got, `"stickyDisks":[]`) {
		t.Fatalf("no sticky root: %s, want an empty list", got)
	}
	dir := filepath.Join(m.stickyRoot(), "ci")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, v := range []string{"v1", "v2"} {
		if err := os.WriteFile(filepath.Join(dir, v+".img"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if held := m.StickyHoldings(); len(held) != 1 || len(held[0].Versions) != 2 {
		t.Fatalf("holdings %+v, want ci's two versions", held)
	}
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	// Unreadable, then listable but each file's stat refused (no search permission).
	for _, mode := range []os.FileMode{0, 0o600} {
		if err := os.Chmod(dir, mode); err != nil {
			t.Fatal(err)
		}
		if held := m.StickyHoldings(); held != nil {
			t.Fatalf("mode %o: holdings %+v, want none reported", mode, held)
		}
		if got := wire(); strings.Contains(got, "stickyDisks") {
			t.Fatalf("mode %o: %s, want the field left out", mode, got)
		}
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if held := m.StickyHoldings(); len(held) != 1 || len(held[0].Versions) != 2 {
		t.Fatalf("holdings %+v once readable again", held)
	}
}

// checkStickyMap checks that a version's map is beside it, is what a full rehash of its file makes, and has digest.
func checkStickyMap(t *testing.T, m *Manager, diskID, version, digest string) {
	t.Helper()
	got, onDisk, err := blockmap.ReadFile(m.stickyMapFile(diskID, version))
	if err != nil {
		t.Fatalf("%s's map: %v", version, err)
	}
	if digest != onDisk || !strings.HasPrefix(digest, "sha256:") {
		t.Fatalf("%s's digest %q, its map's %q", version, digest, onDisk)
	}
	f, err := os.Open(m.stickyVersionFile(diskID, version))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	info, _ := f.Stat()
	buf := make([]byte, blockmap.BlockSize)
	for i := range got.Blocks() {
		start, end := got.Range(i)
		if _, err := f.ReadAt(buf[:end-start], start); err != nil && err != io.EOF {
			t.Fatal(err)
		}
		if got.Hash(i) != blockmap.HashBlock(buf[:end-start]) {
			t.Fatalf("%s's map differs from its file at block %d", version, i)
		}
	}
	if got.Size != info.Size() {
		t.Fatalf("%s's map is of %d bytes, its file %d", version, got.Size, info.Size())
	}
}

// A commit whose map takes longer than it waits answers without a digest; the map is finished in the background and
// reports give its digest. A version committed before maps, or whose map a restart cut short, gets one when the host
// starts; a map left by an older version of the name is never taken for a new one's.
func TestStickyMapsLateAndOld(t *testing.T) {
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		t.Skip("no mkfs.ext4")
	}
	m := &Manager{cfg: Config{Root: t.TempDir()}, sandboxes: map[string]*sandbox{}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	ctx := context.Background()
	a := newStickyFixture(t, "sbx_a", m)
	m.attachSticky(ctx, a.s, []proto.StickyDisk{{DiskID: "ci", Path: "/var/lib/ci", SizeGiB: 1}})
	m.mountSticky(ctx, a.s)

	wait := stickyMapWait
	stickyMapWait = 50 * time.Millisecond
	t.Cleanup(func() { stickyMapWait = wait })
	m.holdMaps = newMapHold()
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: "v1"}); err != nil {
		t.Fatal(err)
	}
	if digest := m.StickyMapDigest(ctx, "ci", "v1"); digest != "" {
		t.Fatalf("digest %q before its map is made", digest)
	}
	close(m.holdMaps.release)
	m.holdMaps = nil
	digest := ""
	for deadline := time.Now().Add(10 * time.Second); digest == "" && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
		if held := m.StickyHoldings(); len(held) == 1 && len(held[0].Versions) == 1 {
			digest = held[0].Versions[0].MapDigest
		}
	}
	checkStickyMap(t, m, "ci", "v1", digest)
	stickyMapWait = wait

	// v1 from before maps: none until the host starts and makes it.
	if err := os.Remove(m.stickyMapFile("ci", "v1")); err != nil {
		t.Fatal(err)
	}
	if held := m.StickyHoldings(); held[0].Versions[0].MapDigest != "" {
		t.Fatalf("holdings %+v: a version without a map has no digest", held)
	}
	<-m.mapOldSticky(ctx)
	checkStickyMap(t, m, "ci", "v1", m.stickyMapDigest("ci", "v1"))

	// A map of another v2, left behind: replaced by the new v2's own.
	if err := os.WriteFile(m.stickyMapFile("ci", "v2"), []byte("an old map"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: "v2"}); err != nil {
		t.Fatal(err)
	}
	checkStickyMap(t, m, "ci", "v2", m.StickyMapDigest(ctx, "ci", "v2"))

	// A version deleted while its map is made, and committed again: the new file gets a map of its own, which the old
	// one's, finding its file gone, neither writes over nor stands in for.
	m.holdMaps = newMapHold()
	held := m.holdMaps
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: "v3"}); err != nil {
		t.Fatal(err)
	}
	<-held.opened // the old file is open
	m.stickyMaps.mu.Lock()
	old := m.stickyMaps.making["ci/v3"]
	m.stickyMaps.mu.Unlock()
	if err := m.DeleteSticky(proto.StickyDeleteParams{DiskID: "ci", Version: "v3"}); err != nil {
		t.Fatal(err)
	}
	m.holdMaps = nil
	if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: "v3"}); err != nil {
		t.Fatal(err)
	}
	digest = m.StickyMapDigest(ctx, "ci", "v3")
	checkStickyMap(t, m, "ci", "v3", digest)
	close(held.release)
	<-old.done
	if !errors.Is(old.err, context.Canceled) {
		t.Fatalf("the deleted file's map wasn't stopped: %v", old.err)
	}
	checkStickyMap(t, m, "ci", "v3", digest)
	if err := m.DeleteSticky(proto.StickyDeleteParams{DiskID: "ci"}); err != nil {
		t.Fatal(err)
	}
	if digest := m.stickyMapDigest("ci", "v2"); digest != "" {
		t.Fatalf("a deleted disk's map digest %q", digest)
	}
}

// A version whose commit isn't answered yet (its map is still awaited) isn't pruned by later commits, so the control
// plane never records as its head a version the host no longer has; once answered, or past the longest an answer
// waits, it is pruned as any other.
func TestStickyKeepsAVersionUntilItsCommitIsAnswered(t *testing.T) {
	if _, err := exec.LookPath("mkfs.ext4"); err != nil {
		t.Skip("no mkfs.ext4")
	}
	m := &Manager{cfg: Config{Root: t.TempDir()}, sandboxes: map[string]*sandbox{}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	ctx := context.Background()
	a := newStickyFixture(t, "sbx_a", m)
	m.attachSticky(ctx, a.s, []proto.StickyDisk{{DiskID: "ci", Path: "/var/lib/ci", SizeGiB: 1}})
	m.mountSticky(ctx, a.s)
	commit := func(v string, answer bool) {
		t.Helper()
		if _, err := m.CommitSticky(ctx, proto.StickyCommitParams{SandboxID: "sbx_a", DiskID: "ci", Version: v}); err != nil {
			t.Fatal(err)
		}
		if answer {
			m.StickyMapDigest(ctx, "ci", v)
		}
	}
	commit("v1", false) // its answer still waits for its map
	commit("v2", true)
	commit("v3", true)
	if !fileExists(m.stickyVersionFile("ci", "v1")) {
		t.Fatal("a version whose commit isn't answered was pruned")
	}
	if !fileExists(m.stickyVersionFile("ci", "v2")) {
		t.Fatal("one of the two newest was pruned")
	}
	if digest := m.StickyMapDigest(ctx, "ci", "v1"); digest == "" {
		t.Fatal("v1's answer has no digest")
	}
	commit("v4", true)
	if fileExists(m.stickyVersionFile("ci", "v1")) || fileExists(m.stickyVersionFile("ci", "v2")) {
		t.Fatal("answered versions beyond the newest two are kept")
	}
	// An answer that never comes keeps it only so long.
	commit("v5", false)
	commit("v6", true)
	m.sticky.mu.Lock()
	m.sticky.answering["ci/v5"] = time.Now().Add(-time.Second)
	m.sticky.mu.Unlock()
	commit("v7", true)
	if fileExists(m.stickyVersionFile("ci", "v5")) {
		t.Fatal("a pin past its time kept its version")
	}
}

// A peer fetches a version only with its map: one without a map yet, or not held, isn't there.
func TestOpenStickyVersionForAPeer(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}, log: slog.New(slog.DiscardHandler)}
	dir := filepath.Join(m.stickyRoot(), "ci")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(m.stickyVersionFile("ci", "v1"), []byte("data"), 0o600); err != nil {
		t.Fatal(err)
	}
	// A version and map outside the sticky root, which a bad disk ID would reach.
	outside := filepath.Join(m.cfg.Root, "ci")
	if err := os.MkdirAll(outside, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"v1.img", "v1.map"} {
		if err := os.WriteFile(filepath.Join(outside, name), []byte("outside"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, c := range [][2]string{{"ci", "v1"}, {"ci", "v2"}, {"other", "v1"}, {"../ci", "v1"}} {
		for _, withMap := range []bool{true, false} {
			if _, _, err := m.OpenStickyVersion(c[0], c[1], withMap); !errors.Is(err, fs.ErrNotExist) {
				t.Fatalf("%v: %v, want not found", c, err)
			}
		}
	}
	if err := os.WriteFile(m.stickyMapFile("ci", "v1"), []byte("map"), 0o600); err != nil {
		t.Fatal(err)
	}
	f, raw, err := m.OpenStickyVersion("ci", "v1", true)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(f)
	f.Close()
	if string(data) != "data" || string(raw) != "map" {
		t.Fatalf("%q %q", data, raw)
	}
	// For a range of its data, the map isn't read.
	f, raw, err = m.OpenStickyVersion("ci", "v1", false)
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if raw != nil {
		t.Fatalf("map read for data: %q", raw)
	}
}
