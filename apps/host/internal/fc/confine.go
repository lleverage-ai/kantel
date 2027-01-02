package fc

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"golang.org/x/sys/unix"

	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
)

// A confined VM's Firecracker runs as a user of its own, with no capabilities, in a mount namespace whose root holds
// only what that VM needs: Firecracker itself, the VM's directory, the files it boots or restores from, the memory
// spool to write to, /dev/kvm and (with a network) /dev/net/tun. Each is at the path it has on the host, so a snapshot
// made one way restores the other, and a kantel-host from before this one finds the process working in the VM's
// directory with its sockets there, as it does its own. Only a file it restores from that is in one of those directories
// is elsewhere (Pinned).
//
// The host stays the owner of every file, since it goes on to open them as root. Firecracker is let into them by group:
//
//   - its own (the VM's ID): its writable disks, and the snapshot files the host makes for it to fill.
//   - one per snapshot file it restores from (fileGroup), which only the VMs started to restore that file are given.
//   - vmmGroup, every VM's: what VMs share (Firecracker, a kernel, read-only drives' images) where it isn't readable by
//     all already, and the spool's directory, to make files in but not to list.
//
// It can add to its directory only until its sockets are there (closeDir), so no name the host opens later is ever its.
const (
	// vmmGroup is the first of the IDs a VM's user has. They are in a range systemd's allocation of IDs leaves unused
	// (above containers', below 2^31), clear of native isolate runtimes' (isolate.DefaultUIDBase).
	vmmGroup = 1_910_000_000
	vmmIDs   = 1 << 16
	// fileGroups are the groups of snapshot files, up to 2^31, each given to one file only: after the VMs' IDs, and the
	// 2^24 that a kantel-host from before groups were counted picked from at random.
	fileGroups     = vmmGroup + vmmIDs + 1<<24
	fileGroupCount = 1<<31 - fileGroups
	// groupBlock is how many are set aside at a time (Confiner.fileGroup).
	groupBlock = 1024
)

// newRoot is where, in a mount namespace with nothing else in it (emptyNamespace), a VM's root is put together.
const newRoot = "/vm"

// Pinned is what comes before a file's path on the host in a VM's root where it is shown apart from its directory
// (Confiner.pin), and so in what the kernel says the process maps.
const Pinned = "/pinned"

// Confiner starts Firecrackers confined. One serves every tier of the host, so no two VMs have the same user.
type Confiner struct {
	spool string
	// empty is the mount namespace each VM's is a copy of.
	empty *os.File
	mu    sync.Mutex
	next  uint32
	used  map[uint32]bool
	// groups is the file that says how many of fileGroups are set aside, and nextGroup to lastGroup are those of them
	// this run has yet to give a file.
	groups               string
	nextGroup, lastGroup uint32
}

// NewConfiner answers a Confiner once it has shown that it works here, by starting Firecracker (binary) confined in
// trial, a directory it makes and removes. spool is the directory memory snapshots may go to ("": none), and groups the
// file it counts the groups it gives snapshot files in, kept for as long as they are.
func NewConfiner(ctx context.Context, binary, trial, spool, groups string) (*Confiner, error) {
	if os.Geteuid() != 0 {
		return nil, errors.New("needs root")
	}
	empty, err := emptyNamespace()
	if err != nil {
		return nil, fmt.Errorf("confining firecracker: %w", err)
	}
	c := &Confiner{spool: spool, groups: groups, empty: empty, next: rand.Uint32N(vmmIDs), used: liveIDs()}
	if spool != "" {
		if err := os.MkdirAll(spool, 0o700); err != nil {
			return nil, err
		}
		if err := chownMode(spool, vmmGroup, os.ModeSticky|0o730); err != nil {
			return nil, err
		}
	}
	// One that hasn't gone is left: it has no VM, so next to no memory.
	_ = KillLeftover(trial)
	_ = os.RemoveAll(trial)
	if err := os.MkdirAll(trial, 0o700); err != nil {
		return nil, err
	}
	defer os.RemoveAll(trial)
	m, err := Launch(ctx, LaunchConfig{Binary: binary, Dir: trial, Confine: c, Tap: true})
	if err != nil {
		return nil, err
	}
	defer m.Kill()
	if processIn(trial, m.Pid()) == nil {
		return nil, errors.New("can't see a process of another user's working directory, which taking VMs over after a restart needs")
	}
	return c, m.Barrier(ctx)
}

// emptyNamespace makes a mount namespace with only an empty root in it, and a directory there for a VM's (newRoot). It
// is made once: leaving the host's root (pivot_root) looks at every thread on the machine, milliseconds on a busy one.
func emptyNamespace() (ns *os.File, err error) {
	err = onOwnThread(func() error {
		if err := unix.Unshare(unix.CLONE_NEWNS); err != nil {
			return fmt.Errorf("a mount namespace: %w", err)
		}
		if err := unix.Mount("", "/", "", unix.MS_REC|unix.MS_PRIVATE, ""); err != nil {
			return fmt.Errorf("a private mount namespace: %w", err)
		}
		if ns, err = os.Open("/proc/thread-self/ns/mnt"); err != nil {
			return err
		}
		// Over a directory that is always there.
		if err := unix.Mount("kantel-vmm", "/proc", "tmpfs", unix.MS_NOSUID|unix.MS_NOEXEC|unix.MS_NODEV, "mode=0755,size=4k"); err != nil {
			return fmt.Errorf("an empty root: %w", err)
		}
		if err := os.Mkdir("/proc"+newRoot, 0o755); err != nil {
			return err
		}
		if err := unix.Chdir("/proc"); err != nil {
			return err
		}
		// The old root is mounted over the new one, and detached from there.
		if err := unix.PivotRoot(".", "."); err != nil {
			return fmt.Errorf("pivot_root: %w", err)
		}
		if err := unix.Unmount(".", unix.MNT_DETACH); err != nil {
			return fmt.Errorf("detaching the host's root: %w", err)
		}
		return nil
	})
	if err != nil && ns != nil {
		ns.Close()
	}
	return ns, err
}

// liveIDs are the VM users processes run as now: the VMs a previous run of the host left.
func liveIDs() map[uint32]bool {
	used := map[uint32]bool{}
	entries, _ := os.ReadDir("/proc")
	for _, e := range entries {
		if pid, err := strconv.Atoi(e.Name()); err == nil {
			if id := vmmID(pid); id != 0 {
				used[id] = true
			}
		}
	}
	return used
}

// vmmID is the VM's ID process pid runs as; 0 when it isn't confined.
func vmmID(pid int) uint32 {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return 0
	}
	_, rest, _ := strings.Cut(string(raw), "\nUid:")
	var id uint32
	if _, err := fmt.Sscan(rest, &id); err != nil || id <= vmmGroup || id >= vmmGroup+vmmIDs {
		return 0
	}
	return id
}

func (c *Confiner) takeID() (uint32, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for range vmmIDs {
		c.next = (c.next + 1) % vmmIDs
		if id := vmmGroup + c.next; c.next != 0 && !c.used[id] {
			c.used[id] = true
			return id, nil
		}
	}
	return 0, errors.New("no user left for a VM")
}

func (c *Confiner) freeID(id uint32) {
	c.mu.Lock()
	delete(c.used, id)
	c.mu.Unlock()
}

// start starts cmd, m's Firecracker, confined.
func (c *Confiner) start(m *Machine, cmd *exec.Cmd, cfg LaunchConfig) error {
	id, err := c.takeID()
	if err != nil {
		return err
	}
	null, err := os.Open(os.DevNull)
	if err != nil {
		c.freeID(id)
		return err
	}
	defer null.Close()
	cmd.Stdin, cmd.Env = null, []string{}
	err = openDir(cfg.Dir, id)
	if err == nil {
		err = onOwnThread(func() error {
			v, err := c.enter(cfg, id)
			if err != nil {
				return fmt.Errorf("confining firecracker: %w", err)
			}
			m.names, cmd.Dir = v.names, v.dir
			cmd.SysProcAttr.Cloneflags = unix.CLONE_NEWPID
			cmd.SysProcAttr.Credential = &syscall.Credential{Uid: id, Gid: id, Groups: v.groups}
			return cmd.Start()
		})
	}
	if err != nil {
		c.freeID(id)
		return err
	}
	m.id = id
	return nil
}

// onOwnThread runs f on a thread that ends with it, so f may change what the kernel keeps per thread (its mount
// namespace, root and capabilities) for the process it starts, and nothing else of the host has them.
func onOwnThread(f func() error) error {
	done := make(chan error, 1)
	go func() {
		// Never unlocked: the Go runtime ends a locked goroutine's thread with it.
		runtime.LockOSThread()
		if unix.Gettid() == unix.Getpid() {
			// Except the process's first thread, which it keeps: held here, so f gets another.
			err := onOwnThread(f)
			runtime.UnlockOSThread()
			done <- err
			return
		}
		done <- f()
	}()
	return <-done
}

// view is what a confined Firecracker sees of the host's files.
type view struct {
	// dir is the VM's directory, and names every path it was given, as they resolve.
	dir    string
	names  map[string]string
	groups []uint32
	mounts []viewMount
	links  map[string]string
}

type viewMount struct {
	name  string
	tree  int
	dir   bool
	flags uintptr
}

// enter puts the calling thread in the mount namespace and root a VM's Firecracker is to have, and takes from it what
// Firecracker mustn't inherit. What it keeps (root, and its capabilities) goes as the child changes user.
func (c *Confiner) enter(cfg LaunchConfig, id uint32) (*view, error) {
	v := &view{names: map[string]string{}, links: map[string]string{}, groups: []uint32{vmmGroup}}
	defer func() {
		for _, mt := range v.mounts {
			_ = unix.Close(mt.tree)
		}
	}()
	const data = unix.MS_NOSUID | unix.MS_NODEV | unix.MS_NOEXEC
	if err := c.see(v, cfg.Dir, data); err != nil {
		return nil, err
	}
	v.dir = v.names[cfg.Dir]
	if c.spool != "" {
		if err := c.see(v, c.spool, data); err != nil {
			return nil, err
		}
	}
	if err := c.see(v, cfg.Binary, unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NODEV); err != nil {
		return nil, err
	}
	reads := slices.DeleteFunc(slices.Clone(cfg.Images), func(path string) bool { return path == "" })
	// The root filesystem is a link in the VM's directory: what it says is opened, so that is a path Firecracker needs.
	rootfs := filepath.Join(cfg.Dir, RootfsFile)
	if target, err := os.Readlink(rootfs); err == nil {
		if !filepath.IsAbs(target) {
			target = filepath.Join(v.dir, target)
		}
		reads = append(reads, target)
	} else if _, err := os.Lstat(rootfs); err == nil {
		reads = append(reads, rootfs)
	}
	if runtime.GOARCH == "arm64" {
		// The guest's device tree says the CPU's caches, and its model is checked, from here.
		reads = append(reads, "/sys/devices/system/cpu/cpu0")
	}
	for _, path := range reads {
		if err := c.see(v, path, data|unix.MS_RDONLY); err != nil {
			return nil, err
		}
	}
	for _, path := range cfg.Snapshot {
		if err := c.pin(v, path, data|unix.MS_RDONLY); err != nil {
			return nil, err
		}
	}
	devices := []string{"/dev/kvm"}
	if cfg.Tap {
		devices = append(devices, "/dev/net/tun")
	}
	if err := v.build(c.empty, devices, id); err != nil {
		return nil, err
	}
	return v, dropPrivileges()
}

// see adds the file or directory at path to what v shows, at the name it resolves to.
func (c *Confiner) see(v *view, path string, flags uintptr) error {
	return c.add(v, path, flags, false)
}

// pin is see for a snapshot's file, which only VMs restored from it may read. It stays the file opened here whatever
// becomes of its name: the spool moves a VM's memory to the disk, and removes the file, as the VM is restored from it. In
// a directory v shows, where its name would go with it, it is shown under Pinned.
func (c *Confiner) pin(v *view, path string, flags uintptr) error {
	return c.add(v, path, flags, true)
}

func (c *Confiner) add(v *view, path string, flags uintptr, pinned bool) error {
	path = filepath.Clean(path)
	fd, err := unix.Open(path, unix.O_PATH|unix.O_CLOEXEC, 0)
	if err != nil {
		return &os.PathError{Op: "open", Path: path, Err: err}
	}
	defer unix.Close(fd)
	self := fmt.Sprintf("/proc/self/fd/%d", fd)
	name, err := os.Readlink(self)
	if err != nil {
		return err
	}
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return err
	}
	dir := st.Mode&unix.S_IFMT == unix.S_IFDIR
	if !dir {
		if pinned {
			group, err := c.letRead(fd, self)
			if err != nil {
				return fmt.Errorf("letting a VM read %s: %w", path, err)
			}
			v.groups = append(v.groups, group)
		} else if err := letAllRead(st.Mode, self, flags&unix.MS_NOEXEC == 0); err != nil {
			return fmt.Errorf("letting VMs read %s: %w", path, err)
		}
	}
	v.alias(path, name)
	if v.shows(name) {
		if dir || !pinned {
			v.names[path] = name
			return nil
		}
		name = Pinned + name
	}
	v.names[path] = name
	if v.shows(name) {
		return nil
	}
	tree, err := unix.OpenTree(fd, "", unix.AT_EMPTY_PATH|unix.OPEN_TREE_CLONE|unix.OPEN_TREE_CLOEXEC)
	if err != nil {
		return fmt.Errorf("a mount of %s: %w", path, err)
	}
	v.mounts = append(v.mounts, viewMount{name: name, tree: tree, dir: dir, flags: flags})
	return nil
}

// alias has v show path, which resolves to name, as a link to it, unless it is there already: in something v shows, or
// under a directory that is such a link itself.
func (v *view) alias(path, name string) {
	at := path
	for link, target := range v.links {
		if rest, under := strings.CutPrefix(path, link+"/"); under {
			at = filepath.Join(target, rest)
			break
		}
	}
	if name != path && !v.shows(at) {
		v.links[path] = name
	}
}

// shows says whether name is in something v has already.
func (v *view) shows(name string) bool {
	for _, mt := range v.mounts {
		if name == mt.name || mt.dir && strings.HasPrefix(name, mt.name+"/") {
			return true
		}
	}
	return false
}

// letAllRead lets every VM read the file at path, whose mode is mode, and run it if it is a program: what VMs share, such
// as the host's images, which mostly anyone may read already.
func letAllRead(mode uint32, path string, program bool) error {
	if !program {
		if mode&0o004 != 0 {
			return nil
		}
		return chownMode(path, vmmGroup, 0o640)
	}
	// The host's own, which it may have to start unconfined: whoever owns it keeps it, and may do what they could.
	if mode&0o005 == 0o005 {
		return nil
	}
	if err := os.Chown(path, -1, vmmGroup); err != nil {
		return err
	}
	return os.Chmod(path, programMode(mode))
}

// letRead lets a VM read the snapshot's file open at fd, by the group it answers, and nobody else but the host, whoever
// could before. The file keeps the group, read with mu held: other VMs may be starting to restore it too.
func (c *Confiner) letRead(fd int, path string) (uint32, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return 0, err
	}
	group, err := c.fileGroup(st.Gid)
	if err != nil {
		return 0, err
	}
	return group, chownMode(path, int(group), 0o640)
}

// fileGroup is gid if it is one given to a file for VMs to read it, else one no file has had: they are counted, in blocks
// set aside in c.groups before any is given, so neither a restart nor a crash gives one again. Called with mu held.
func (c *Confiner) fileGroup(gid uint32) (uint32, error) {
	if gid >= fileGroups && gid < fileGroups+fileGroupCount {
		return gid, nil
	}
	if c.nextGroup == c.lastGroup {
		var aside uint64
		raw, err := os.ReadFile(c.groups)
		if err == nil {
			aside, err = strconv.ParseUint(strings.TrimSpace(string(raw)), 10, 32)
		} else if errors.Is(err, os.ErrNotExist) {
			err = nil
		}
		if err != nil {
			return 0, fmt.Errorf("the groups given to snapshots' files: %w", err)
		}
		if aside+groupBlock > fileGroupCount {
			return 0, fmt.Errorf("no group left for a snapshot's file (%s)", c.groups)
		}
		if err := fsutil.WriteFileDurably(c.groups, []byte(strconv.FormatUint(aside+groupBlock, 10)+"\n"), 0o600); err != nil {
			return 0, err
		}
		c.nextGroup, c.lastGroup = uint32(aside), uint32(aside+groupBlock)
	}
	c.nextGroup++
	return fileGroups + c.nextGroup - 1, nil
}

// programMode is mode with its group let read and run it.
func programMode(mode uint32) os.FileMode {
	return os.FileMode(mode&0o777 | 0o050)
}

// build makes v's root, with the devices, in a copy of the namespace empty, and makes both the calling thread's.
func (v *view) build(empty *os.File, devices []string, id uint32) error {
	var numbers []int
	for _, device := range devices {
		var st unix.Stat_t
		if err := unix.Stat(device, &st); err != nil {
			return &os.PathError{Op: "stat", Path: device, Err: err}
		}
		numbers = append(numbers, int(st.Rdev))
	}
	// A thread changes mount namespace only with a root and working directory it shares with no other.
	if err := unix.Unshare(unix.CLONE_FS); err != nil {
		return err
	}
	if err := unix.Setns(int(empty.Fd()), unix.CLONE_NEWNS); err != nil {
		return fmt.Errorf("the empty mount namespace: %w", err)
	}
	if err := unix.Unshare(unix.CLONE_NEWNS); err != nil {
		return fmt.Errorf("a mount namespace: %w", err)
	}
	syscall.Umask(0)
	if err := unix.Mount("kantel-vmm", newRoot, "tmpfs", unix.MS_NOSUID|unix.MS_NOEXEC, "mode=0755,size=64k"); err != nil {
		return fmt.Errorf("a root: %w", err)
	}
	for _, mt := range v.mounts {
		at := newRoot + mt.name
		if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
			return err
		}
		if mt.dir {
			if err := os.MkdirAll(at, 0o755); err != nil {
				return err
			}
		} else if err := unix.Mknod(at, unix.S_IFREG|0o444, 0); err != nil {
			// Never opened to write: a process the host is starting meanwhile would have it open too, and the root couldn't
			// be made read-only.
			return &os.PathError{Op: "mknod", Path: mt.name, Err: err}
		}
		if err := unix.MoveMount(mt.tree, "", unix.AT_FDCWD, at, unix.MOVE_MOUNT_F_EMPTY_PATH); err != nil {
			return fmt.Errorf("mounting %s: %w", mt.name, err)
		}
		// On its own: nothing mounted in it on the host later appears here.
		if err := unix.Mount("", at, "", unix.MS_PRIVATE, ""); err != nil {
			return fmt.Errorf("mounting %s: %w", mt.name, err)
		}
		if err := unix.Mount("", at, "", unix.MS_REMOUNT|unix.MS_BIND|mt.flags, ""); err != nil {
			return fmt.Errorf("mounting %s: %w", mt.name, err)
		}
	}
	for path, name := range v.links {
		if err := os.MkdirAll(filepath.Dir(newRoot+path), 0o755); err != nil {
			return err
		}
		if err := os.Symlink(name, newRoot+path); err != nil {
			return err
		}
	}
	for i, device := range devices {
		at := newRoot + device
		if err := os.MkdirAll(filepath.Dir(at), 0o755); err != nil {
			return err
		}
		if err := unix.Mknod(at, unix.S_IFCHR|0o600, numbers[i]); err != nil {
			return &os.PathError{Op: "mknod", Path: device, Err: err}
		}
		// A container may let a device be made and not opened.
		f, err := os.OpenFile(at, os.O_RDWR, 0)
		if err != nil {
			return err
		}
		f.Close()
		if err := os.Chown(at, int(id), int(id)); err != nil {
			return err
		}
	}
	if err := unix.Mount("", newRoot, "", unix.MS_REMOUNT|unix.MS_BIND|unix.MS_RDONLY|unix.MS_NOSUID|unix.MS_NOEXEC, ""); err != nil {
		return fmt.Errorf("a read-only root: %w", err)
	}
	// Over the namespace's own root, so what the kernel says of its files (/proc/<pid>/maps) has their paths on the host.
	if err := unix.Chdir(newRoot); err != nil {
		return err
	}
	if err := unix.Mount(".", "/", "", unix.MS_MOVE, ""); err != nil {
		return fmt.Errorf("moving the root into place: %w", err)
	}
	return unix.Chroot(".")
}

// dropPrivileges takes from the calling thread what a child running as another user would still inherit: the
// capabilities a program could be given back, and new privileges altogether. Files it makes are its own only.
func dropPrivileges() error {
	for capability := uintptr(0); capability < 64; capability++ {
		if err := unix.Prctl(unix.PR_CAPBSET_DROP, capability, 0, 0, 0); errors.Is(err, unix.EINVAL) {
			break
		} else if err != nil {
			return fmt.Errorf("dropping capabilities: %w", err)
		}
	}
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	var data [2]unix.CapUserData
	if err := unix.Capget(&header, &data[0]); err != nil {
		return fmt.Errorf("capabilities: %w", err)
	}
	data[0].Inheritable, data[1].Inheritable = 0, 0
	if err := unix.Capset(&header, &data[0]); err != nil {
		return fmt.Errorf("capabilities: %w", err)
	}
	if err := unix.Prctl(unix.PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0); err != nil {
		return fmt.Errorf("no_new_privs: %w", err)
	}
	syscall.Umask(0o077)
	return nil
}

func chownMode(path string, group int, mode os.FileMode) error {
	if err := os.Chown(path, 0, group); err != nil {
		return err
	}
	return os.Chmod(path, mode)
}

// The files a stop writes, in the VM's directory. The host makes them before Firecracker needs them (makeOutput); as
// the VM starts too, for the stop of a kantel-host from before confinement, which leaves making them to Firecracker.
var stopFiles = []string{"state.new", "mem.new"}

// openDir readies a VM's directory for its Firecracker, which may add to it (its sockets) until closeDir, but not
// change what the host put there (the sticky bit).
func openDir(dir string, id uint32) error {
	if err := chownMode(dir, int(id), os.ModeSticky|0o770); err != nil {
		return err
	}
	for _, name := range stopFiles {
		if err := makeOutput(filepath.Join(dir, name), id); err != nil {
			return err
		}
	}
	return nil
}

// closeDir stops a VM's Firecracker adding to its directory, once its sockets are there, and refuses one that holds
// anything else of its: a snapshot is the VM's own making, and the host opens what is there by name.
func (m *Machine) closeDir() error {
	if m.id == 0 {
		return nil
	}
	if err := os.Chmod(m.Dir, 0o750); err != nil {
		return err
	}
	entries, err := os.ReadDir(m.Dir)
	if err != nil {
		return err
	}
	for _, e := range entries {
		info, err := e.Info()
		if errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return err
		}
		socket := info.Mode().Type() == os.ModeSocket && (e.Name() == APISocket || e.Name() == VsockSocket)
		if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Uid == m.id && !socket {
			return fmt.Errorf("firecracker made %s in its VM's directory", e.Name())
		}
	}
	return nil
}

// name is path as a file Launch was given (LaunchConfig.Reads) is called where Firecracker is.
func (m *Machine) name(path string) string {
	if name, ok := m.names[filepath.Clean(path)]; ok {
		return name
	}
	return path
}

// give lets Firecracker open its VM's TAP device, its disk and its other drives.
func (m *Machine) give(tap string, drives []Drive) error {
	if m.id == 0 {
		return nil
	}
	for _, d := range append([]Drive{{Path: DiskFile}}, drives...) {
		if err := m.giveDrive(d); err != nil {
			return err
		}
	}
	return m.giveTap(tap)
}

// giveDrive lets Firecracker open a drive's file.
func (m *Machine) giveDrive(d Drive) error {
	if m.id == 0 {
		return nil
	}
	path := filepath.Join(m.Dir, d.Path)
	if !d.ReadOnly {
		return chownMode(path, int(m.id), 0o660)
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode()&0o004 != 0 {
		return err
	}
	return chownMode(path, vmmGroup, 0o640)
}

// giveTap makes a TAP device the VM's own: only its user can open it.
func (m *Machine) giveTap(name string) error {
	if name == "" {
		return nil
	}
	fd, err := unix.Open("/dev/net/tun", unix.O_RDWR|unix.O_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer unix.Close(fd)
	req, err := unix.NewIfreq(name)
	if err != nil {
		return err
	}
	req.SetUint16(unix.IFF_TAP | unix.IFF_NO_PI | unix.IFF_VNET_HDR)
	if err := unix.IoctlIfreq(fd, unix.TUNSETIFF, req); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	if err := unix.IoctlSetInt(fd, unix.TUNSETOWNER, int(m.id)); err != nil {
		return fmt.Errorf("%s's owner: %w", name, err)
	}
	return nil
}

// makeOutput makes the file at path, empty, for VM id's Firecracker to write.
func makeOutput(path string, id uint32) error {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	f.Close()
	return chownMode(path, int(id), 0o660)
}

// output makes the file a confined Firecracker is to write for the host to have at path, and answers what Firecracker
// calls it, and what puts it at path, the host's alone, once written. In a directory Firecracker doesn't see (a
// snapshot's), it is written in the VM's own and moved.
func (m *Machine) output(path string) (name string, finish func(ok bool) error, err error) {
	dir, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return "", nil, err
	}
	at := filepath.Join(dir, filepath.Base(path))
	name = at
	if !m.sees(dir) {
		name = filepath.Base(path) + ".out"
		at = filepath.Join(m.Dir, name)
	}
	if err := makeOutput(at, m.id); err != nil {
		return "", nil, err
	}
	return name, func(ok bool) error {
		if !ok {
			return os.Remove(at)
		}
		if err := chownMode(at, 0, 0o600); err != nil {
			return err
		}
		if at == filepath.Join(dir, filepath.Base(path)) {
			return nil
		}
		return move(at, path)
	}, nil
}

// sees says whether directory dir (with no links in its path) is in what Firecracker sees.
func (m *Machine) sees(dir string) bool {
	host, err := os.Stat(dir)
	if err != nil {
		return false
	}
	seen, err := os.Stat(fmt.Sprintf("/proc/%d/root%s", m.Pid(), dir))
	return err == nil && os.SameFile(host, seen)
}

// move renames a file, or copies it sparsely to another file system.
func move(from, to string) error {
	err := os.Rename(from, to)
	if !errors.Is(err, syscall.EXDEV) {
		return err
	}
	defer os.Remove(from)
	if err := copySparse(from, to); err != nil {
		return fmt.Errorf("copy %s: %w", filepath.Base(from), err)
	}
	return nil
}

// copySparse copies from to to atomically without executing an external binary, preserving holes via SEEK_DATA /
// SEEK_HOLE and skipping 4 KiB all-zero blocks (as `cp --sparse=always` does).
func copySparse(from, to string) error {
	in, err := os.OpenFile(from, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return err
	}
	defer in.Close()
	info, err := in.Stat()
	if err != nil {
		return err
	}
	size := info.Size()
	mode := info.Mode().Perm()

	out, err := os.CreateTemp(filepath.Dir(to), "."+filepath.Base(to)+".tmp-*")
	if err != nil {
		return err
	}
	tmp := out.Name()
	keep := false
	defer func() {
		if !keep {
			_ = out.Close()
			_ = os.Remove(tmp)
		}
	}()

	const (
		bufSize   = 64 << 10
		zeroBlock = 4 << 10
	)
	buf := make([]byte, bufSize)
	inFd := int(in.Fd())
	seekSupported := true
	for off := int64(0); off < size; {
		data, hole := off, size
		if seekSupported {
			d, err := unix.Seek(inFd, off, unix.SEEK_DATA)
			if errors.Is(err, unix.ENXIO) {
				// Only a trailing hole remains; Truncate below preserves the logical size.
				break
			}
			if err != nil {
				seekSupported = false
			} else {
				data = d
				h, err := unix.Seek(inFd, data, unix.SEEK_HOLE)
				if err != nil {
					seekSupported = false
				} else if h < size {
					hole = h
				}
			}
		}
		for pos := data; pos < hole; {
			want := min(int64(len(buf)), hole-pos)
			n, rerr := in.ReadAt(buf[:want], pos)
			if n > 0 {
				if err := writeSparseChunk(out, pos, buf[:n], zeroBlock); err != nil {
					return err
				}
				pos += int64(n)
			}
			if rerr != nil {
				if errors.Is(rerr, io.EOF) {
					break
				}
				return rerr
			}
		}
		off = hole
	}
	if err := out.Truncate(size); err != nil {
		return err
	}
	if mode != 0o600 {
		if err := out.Chmod(mode); err != nil {
			return err
		}
	}
	if err := out.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, to); err != nil {
		return err
	}
	keep = true
	return nil
}

// writeSparseChunk writes non-zero runs of chunk at offset pos in out, skipping full zeroBlock-sized zero blocks.
func writeSparseChunk(out *os.File, pos int64, chunk []byte, zeroBlock int) error {
	runStart := -1
	flush := func(end int) error {
		if runStart < 0 {
			return nil
		}
		_, err := out.WriteAt(chunk[runStart:end], pos+int64(runStart))
		runStart = -1
		return err
	}
	for i := 0; i < len(chunk); {
		end := min(i+zeroBlock, len(chunk))
		if end-i == zeroBlock && isAllZero(chunk[i:end]) {
			if err := flush(i); err != nil {
				return err
			}
		} else if runStart < 0 {
			runStart = i
		}
		i = end
	}
	return flush(len(chunk))
}

func isAllZero(b []byte) bool {
	i := 0
	for ; i+8 <= len(b); i += 8 {
		if binary.NativeEndian.Uint64(b[i:]) != 0 {
			return false
		}
	}
	for ; i < len(b); i++ {
		if b[i] != 0 {
			return false
		}
	}
	return true
}
