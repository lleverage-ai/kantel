package isolate

// The native runtime: kantel-isolate on the host itself, one process per account, for a host without KVM. With no VM
// around it, the host keeps accounts' runtimes apart itself:
//
//   - each runtime's directory (RunDir/rt-*, 0700, the runtime's own) holds its sockets: the runtime listens on
//     runtime.sock, and the host serves its blob store and egress proxy on store.sock and egress.sock, so no other
//     process on the host reaches them (on loopback TCP any local process could, and the bridges trust whoever
//     connects). A runtime whose `version` doesn't say it takes unix: addresses gets loopback TCP, with a warning;
//   - as root, each runtime runs as a uid of its own (UIDBase on), so one account's runtime can't open another's
//     directory, and none runs as kantel-host's user. A uid is given to a runtime only when nothing on the machine runs
//     as it, which /proc is asked each time (takeUID): whatever became of the runtime that had it before, and of the
//     host that started that one;
//   - as root, each runtime has a cgroup of its own under CgroupRoot, with memory.max (the account's memory, as its
//     VM would have) and pids.max.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
)

const (
	// DefaultUIDBase is the first native runtime uid: above the ranges distributions and systemd give users,
	// services and containers (systemd's container range ends at 1879048191).
	DefaultUIDBase = 1_900_000_000
	// NativePids is a native runtime's pids.max: its threads (one per isolate, and its pools') with room.
	NativePids = 4096
	// runtimeSocket is what a runtime listens on, in its directory. The runtimes an earlier run of the host left are
	// known by it (nativeDir).
	runtimeSocket = "runtime.sock"
)

// nativeState is what the native runtime keeps for the tier: the uids its live runtimes run as, whether kantel-isolate
// takes unix: addresses, and what is logged or done once.
type nativeState struct {
	uidMu        sync.Mutex
	uids         map[uint32]bool
	unixOnce     sync.Once
	unixOK       bool
	noUnix       sync.Once
	noCgroup     sync.Once
	readableOnce sync.Once
	// outOfUse are the uids the log has said are still in use by processes that aren't this run's (takeUID).
	outOfUse map[uint32]bool
}

// nativeDefaults fills the native runtime's defaults.
func nativeDefaults(cfg *Config) {
	root := os.Geteuid() == 0
	if cfg.RunDir == "" {
		cfg.RunDir = filepath.Join(cfg.Root, "runtimes")
		if root {
			cfg.RunDir = "/run/kantel-isolate"
		}
	}
	if cfg.UIDBase == 0 {
		cfg.UIDBase = DefaultUIDBase
	}
	if cfg.UIDs == 0 {
		cfg.UIDs = 65536
	}
	if cfg.CgroupRoot == "" && root {
		cfg.CgroupRoot = "/sys/fs/cgroup/kantel-isolate"
	}
}

// makeRunDir makes the directory the native runtimes' own are in: traversable, not listable, so a runtime reaches its own
// by name and finds no other's.
func makeRunDir(dir string) error {
	if err := os.MkdirAll(dir, 0o711); err != nil {
		return err
	}
	return os.Chmod(dir, 0o711)
}

// leftNative are the native runtimes an earlier run of the host left running, by directory, and the directories of those
// that may have left a directory or a cgroup alone. A runtime is found by what /proc says of it, whatever became of its
// directory: it runs as one of the runtimes' uids (or, where the host isn't root, as the host's own), and listens where the
// host tells a runtime to. Anything else that runs as such a uid isn't the host's to end: it keeps the uid out of use.
func leftNative(cfg Config) (running map[string][]fc.Left, dirs []string, err error) {
	first, count := cfg.UIDBase, cfg.UIDs
	if os.Geteuid() != 0 {
		first, count = uint32(os.Geteuid()), 1
	}
	left, err := fc.LeftAs(first, count, func(args []string) string { return nativeDir(cfg.RunDir, args) })
	if err != nil {
		return nil, nil, err
	}
	running = map[string][]fc.Left{}
	for _, l := range left {
		running[l.Dir] = append(running[l.Dir], l)
		dirs = append(dirs, l.Dir)
	}
	for _, in := range []string{cfg.RunDir, cfg.CgroupRoot} {
		if in == "" {
			continue
		}
		entries, _ := os.ReadDir(in)
		for _, e := range entries {
			if e.IsDir() && strings.HasPrefix(e.Name(), "rt-") {
				dirs = append(dirs, filepath.Join(cfg.RunDir, e.Name()))
			}
		}
	}
	return running, dirs, nil
}

// nativeDir is the directory, in runDir, of the runtime a host started with the arguments args (nativeArgs); "" where they
// are no runtime's, or another directory's.
func nativeDir(runDir string, args []string) string {
	if len(args) < 4 || args[1] != "serve" || args[2] != "--listen" {
		return ""
	}
	socket, isSocket := strings.CutPrefix(args[3], "unix:")
	dir := filepath.Dir(socket)
	isRuntimes := filepath.Base(socket) == runtimeSocket && strings.HasPrefix(filepath.Base(dir), "rt-")
	if !isSocket || !isRuntimes || filepath.Dir(dir) != filepath.Clean(runDir) {
		return ""
	}
	return dir
}

// isolated says each native runtime runs as a uid of its own (the host runs as root).
func (m *Manager) isolated() bool { return os.Geteuid() == 0 }

// startNative starts kantel-isolate on the host itself (or, on a host updated by its binary alone, workerd).
func (m *Manager) startNative(ctx context.Context, r *runtime) error {
	if m.cfg.Binary == "" && m.cfg.LegacyWorkerd != "" {
		return m.startNativeWorkerd(ctx, r)
	}
	var cred *syscall.Credential
	if m.isolated() {
		uid, err := m.takeUID(r)
		if err != nil {
			return err
		}
		// No supplementary groups: kept, root's group 0 would make root-group files' group bits apply to it.
		cred = &syscall.Credential{Uid: uid, Gid: uid, Groups: []uint32{}}
		if err := m.readableBy(m.cfg.Binary, m.cfg.Assets); err != nil {
			return err
		}
	}
	if err := own(r.dir, cred); err != nil {
		return err
	}
	tmp := filepath.Join(r.dir, "tmp")
	if err := os.Mkdir(tmp, 0o700); err != nil {
		return err
	}
	if err := own(tmp, cred); err != nil {
		return err
	}
	at, err := m.nativeBridges(r, cred)
	if err != nil {
		return err
	}
	logFile, err := os.Create(filepath.Join(r.dir, "kantel-isolate.log"))
	if err != nil {
		return err
	}
	argv := nativeArgs(m.cfg.Binary, at.listen, at.store, at.egress, m.cfg.Assets)
	// Its own environment, not the host's (no KANTEL_ISOLATE_* setting the host's process happens to have).
	env := []string{"PATH=/usr/bin:/bin", "TMPDIR=" + tmp, "HOME=" + r.dir}
	sys := &syscall.SysProcAttr{Setpgid: true, Credential: cred}
	if fd := m.nativeCgroup(r); fd >= 0 {
		defer syscall.Close(fd)
		sys.UseCgroupFD, sys.CgroupFD = true, fd
	}
	proc, err := os.StartProcess(m.cfg.Binary, argv, &os.ProcAttr{Dir: r.dir, Env: env, Files: []*os.File{nil, logFile, logFile}, Sys: sys})
	logFile.Close()
	if err != nil {
		return err
	}
	r.runs(proc, at.network, at.address)
	readyCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if _, err := m.ready(readyCtx, r); err != nil {
		if tail := logTail(filepath.Join(r.dir, "kantel-isolate.log")); tail != "" {
			return fmt.Errorf("%w: %s", err, tail)
		}
		return err
	}
	return nil
}

// own gives p to the user a runtime runs as (cred; nil is the host's own user, whose it is already).
func own(p string, cred *syscall.Credential) error {
	if cred == nil {
		return nil
	}
	return os.Lchown(p, int(cred.Uid), int(cred.Gid))
}

// nativeAddresses are a native runtime's ways in and out: the addresses it is told to listen on and to find the host's
// blob store and egress proxy at, and the network and address the host dials it on.
type nativeAddresses struct {
	listen, store, egress string
	network, address      string
}

// nativeBridges serves the runtime the host's blob store and egress proxy, on unix sockets in its directory where
// kantel-isolate takes them, else on loopback TCP, and picks where it listens.
func (m *Manager) nativeBridges(r *runtime, cred *syscall.Credential) (nativeAddresses, error) {
	if !m.unixSockets() {
		m.native.noUnix.Do(func() {
			m.log.Warn("kantel-isolate doesn't say it takes unix: addresses: its runtimes' bridges are on loopback TCP, which any process on the host can reach; update it", "binary", m.cfg.Binary)
		})
		return m.tcpBridges(r)
	}
	bridge := func(name string) (net.Listener, string, error) {
		p := filepath.Join(r.dir, name)
		l, err := m.listen(r, "unix", p)
		if err != nil {
			return nil, "", err
		}
		if err := os.Chmod(p, 0o600); err != nil {
			return nil, "", err
		}
		return l, "unix:" + p, own(p, cred)
	}
	store, storeAt, err := bridge("store.sock")
	if err != nil {
		return nativeAddresses{}, err
	}
	go m.serveStore(r, store)
	egressL, egressAt, err := bridge("egress.sock")
	if err != nil {
		return nativeAddresses{}, err
	}
	go m.serveEgress(r, egressL)
	address := filepath.Join(r.dir, runtimeSocket)
	return nativeAddresses{listen: "unix:" + address, store: storeAt, egress: egressAt, network: "unix", address: address}, nil
}

// tcpBridges is nativeBridges on loopback TCP.
func (m *Manager) tcpBridges(r *runtime) (nativeAddresses, error) {
	store, err := m.listen(r, "tcp", "127.0.0.1:0")
	if err != nil {
		return nativeAddresses{}, err
	}
	egressL, err := m.listen(r, "tcp", "127.0.0.1:0")
	if err != nil {
		return nativeAddresses{}, err
	}
	go m.serveStore(r, store)
	go m.serveEgress(r, egressL)
	// A free port for the runtime to listen on: taken and given back, as the runtime binds it itself.
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nativeAddresses{}, err
	}
	address := l.Addr().String()
	l.Close()
	return nativeAddresses{
		listen: address, store: "http://" + store.Addr().String(), egress: "http://" + egressL.Addr().String(),
		network: "tcp", address: address,
	}, nil
}

// runs notes the process a native start made for the runtime, and reaches it at address on network.
func (r *runtime) runs(proc *os.Process, network, address string) {
	r.proc = proc
	done := make(chan struct{})
	go func() { _, _ = proc.Wait(); close(done) }()
	r.done = done
	r.client = &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, address)
	}}}
}

// nativeArgs is kantel-isolate's command line on the host (the contract in apps/host/isolate-runtime: serve, where to
// listen, the host's two bridges and its assets).
func nativeArgs(binary, listen, store, egress, assets string) []string {
	return []string{binary, "serve", "--listen", listen, "--store", store, "--egress", egress, "--assets", assets}
}

// unixSockets says whether kantel-isolate takes unix: addresses for --listen, --store and --egress: its `version`
// says "unixSockets": true. Asked once.
func (m *Manager) unixSockets() bool {
	m.native.unixOnce.Do(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, m.cfg.Binary, "version")
		cmd.Env = []string{"PATH=/usr/bin:/bin"}
		out, err := cmd.Output()
		m.native.unixOK = err == nil && versionTakesUnix(out)
	})
	return m.native.unixOK
}

func versionTakesUnix(out []byte) bool {
	var v struct {
		UnixSockets bool `json:"unixSockets"`
	}
	return json.Unmarshal(out, &v) == nil && v.UnixSockets
}

// takeUID gives the runtime the lowest uid of the range that no live runtime has and nothing on the machine runs as, until
// it has gone.
func (m *Manager) takeUID(r *runtime) (uint32, error) {
	m.native.uidMu.Lock()
	defer m.native.uidMu.Unlock()
	if m.native.uids == nil {
		m.native.uids, m.native.outOfUse = map[uint32]bool{}, map[uint32]bool{}
	}
	running, err := fc.RunningAs(m.cfg.UIDBase, m.cfg.UIDs)
	if err != nil {
		return 0, fmt.Errorf("which uids are free for an isolate runtime can't be known: %w", err)
	}
	for i := uint32(0); i < m.cfg.UIDs; i++ {
		uid := m.cfg.UIDBase + i
		if m.native.uids[uid] {
			continue
		}
		if pids := running[uid]; len(pids) > 0 {
			if !m.native.outOfUse[uid] {
				m.log.Warn("a uid of the isolate runtimes' is still in use, so no runtime is given it until nothing runs as it",
					"uid", uid, "pids", pids)
			}
			m.native.outOfUse[uid] = true
			continue
		}
		delete(m.native.outOfUse, uid)
		m.native.uids[uid] = true
		r.cleanup = append(r.cleanup, func() {
			m.native.uidMu.Lock()
			delete(m.native.uids, uid)
			m.native.uidMu.Unlock()
		})
		return uid, nil
	}
	return 0, fmt.Errorf("no free isolate runtime uid (all %d are in use)", m.cfg.UIDs)
}

// readableBy makes the binary and assets reachable by a runtime of another uid: every directory above them
// traversable (o+x, which lists nothing), and them readable (o+r, and o+x on directories and the binary). They are
// kantel-host's install, released files with nothing secret in them.
func (m *Manager) readableBy(binary, assets string) error {
	m.native.readableOnce.Do(func() {
		for _, p := range []string{binary, assets} {
			for dir := filepath.Dir(p); ; dir = filepath.Dir(dir) {
				if st, err := os.Stat(dir); err == nil && st.Mode().Perm()&0o001 == 0 {
					m.log.Info("isolate runtime: making a directory traversable for the runtimes' uids", "dir", dir)
					_ = os.Chmod(dir, st.Mode().Perm()|0o001)
				}
				if dir == "/" || dir == "." {
					break
				}
			}
		}
		_ = filepath.WalkDir(assets, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if st, err := os.Lstat(p); err == nil && st.Mode()&fs.ModeSymlink == 0 {
				want := st.Mode().Perm() | 0o004
				if d.IsDir() {
					want |= 0o001
				}
				if want != st.Mode().Perm() {
					_ = os.Chmod(p, want)
				}
			}
			return nil
		})
		if st, err := os.Stat(binary); err == nil {
			_ = os.Chmod(binary, st.Mode().Perm()|0o005)
		}
	})
	return nil
}

// nativeCgroup makes the runtime's cgroup (CgroupRoot/<its directory's name>) with memory.max and pids.max, and
// answers it opened for CLONE_INTO_CGROUP, or -1 with none (no CgroupRoot, or cgroup v2 not writable here: logged
// once). Closing the runtime kills what is left in it and removes it.
func (m *Manager) nativeCgroup(r *runtime) int {
	if m.cfg.CgroupRoot == "" {
		return -1
	}
	fail := func(err error) int {
		m.native.noCgroup.Do(func() {
			m.log.Warn("isolate runtimes run without a cgroup of their own (no memory or pids limit)", "cgroupRoot", m.cfg.CgroupRoot, "error", err)
		})
		return -1
	}
	if err := os.MkdirAll(m.cfg.CgroupRoot, 0o755); err != nil {
		return fail(err)
	}
	for _, dir := range []string{filepath.Dir(m.cfg.CgroupRoot), m.cfg.CgroupRoot} {
		if err := os.WriteFile(filepath.Join(dir, "cgroup.subtree_control"), []byte("+memory +pids"), 0o644); err != nil {
			return fail(err)
		}
	}
	dir := filepath.Join(m.cfg.CgroupRoot, filepath.Base(r.dir))
	if err := os.Mkdir(dir, 0o755); err != nil {
		return fail(err)
	}
	r.cleanup = append(r.cleanup, func() { endCgroup(dir, m.log) })
	limits := map[string]string{"memory.max": strconv.Itoa(m.cfg.MemoryMiB << 20), "pids.max": strconv.Itoa(NativePids)}
	for file, value := range limits {
		if err := os.WriteFile(filepath.Join(dir, file), []byte(value), 0o644); err != nil {
			return fail(err)
		}
	}
	// Not into swap, where the VM it stands in for has none.
	_ = os.WriteFile(filepath.Join(dir, "memory.swap.max"), []byte("0"), 0o644)
	fd, err := unix.Open(dir, unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return fail(err)
	}
	return fd
}

// endCgroup kills what is left in a runtime's cgroup and removes it. One that another kantel-host, in a container that has
// this machine's cgroups, made for a runtime of its own is left.
func endCgroup(dir string, log *slog.Logger) {
	raw, _ := os.ReadFile(filepath.Join(dir, "cgroup.procs"))
	for _, field := range strings.Fields(string(raw)) {
		// 0 is a process that can't be seen from here.
		if pid, err := strconv.Atoi(field); err != nil || pid == 0 || !fc.InOwnNamespace(pid) {
			log.Warn("an isolate runtime's cgroup holds a process of another PID namespace; leaving it",
				"cgroup", dir, "pid", field)
			return
		}
	}
	_ = os.WriteFile(filepath.Join(dir, "cgroup.kill"), []byte("1"), 0o644)
	var err error
	for range 100 {
		if err = os.Remove(dir); err == nil || errors.Is(err, fs.ErrNotExist) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	log.Warn("an isolate runtime's cgroup was killed and isn't empty yet; what is in it keeps its uid out of use",
		"cgroup", dir, "error", err)
}

// logTail is the end of a runtime's log, for the error when it never came up.
func logTail(p string) string {
	raw, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	if len(raw) > 2000 {
		raw = raw[len(raw)-2000:]
	}
	return strings.TrimSpace(string(raw))
}

// startNativeWorkerd runs workerd and its isolate worker, the native runtime from before kantel-isolate, for a host
// updated by its binary alone: as such a host always did, as kantel-host's user, on loopback TCP.
func (m *Manager) startNativeWorkerd(ctx context.Context, r *runtime) error {
	store, err := m.listen(r, "tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	egressL, err := m.listen(r, "tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	worker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	workerAddr := worker.Addr().String()
	worker.Close()
	go m.serveStore(r, store)
	go m.serveEgress(r, egressL)
	config, err := os.ReadFile(filepath.Join(m.cfg.LegacyBundle, "config.capnp"))
	if err != nil {
		return err
	}
	text := strings.NewReplacer(
		"127.0.0.1:7001", store.Addr().String(),
		"127.0.0.1:7002", egressL.Addr().String(),
		"127.0.0.1:8080", workerAddr,
		`embed "dist/`, `embed "`+filepath.Join(m.cfg.LegacyBundle, "dist")+"/",
	).Replace(string(config))
	if err := os.WriteFile(filepath.Join(r.dir, "config.capnp"), []byte(text), 0o600); err != nil {
		return err
	}
	logFile, err := os.Create(filepath.Join(r.dir, "workerd.log"))
	if err != nil {
		return err
	}
	proc, err := os.StartProcess(m.cfg.LegacyWorkerd, []string{m.cfg.LegacyWorkerd, "serve", "config.capnp", "--experimental"}, &os.ProcAttr{Dir: r.dir, Files: []*os.File{nil, logFile, logFile}})
	logFile.Close()
	if err != nil {
		return err
	}
	r.runs(proc, "tcp", workerAddr)
	readyCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	_, err = m.ready(readyCtx, r)
	return err
}
