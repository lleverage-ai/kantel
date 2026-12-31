// Package isolate is the isolate tier: each sandbox is a V8 isolate in kantel-isolate (apps/host/isolate-runtime,
// on deno_core), running just-bash (a TypeScript shell) over its own files, with `node` and `python` (Pyodide) each
// run in a fresh isolate of their own. It starts in milliseconds and runs no native binaries.
//
// One process holds every isolate of an account, so it never runs agent code on the host itself: each account's
// isolates run in that account's own isolate VM, a small Firecracker microVM with kantel-isolate and no network
// device. With Runtime "native" (for a host without KVM, and only for code you trust) kantel-isolate runs on the host
// instead, one process per account.
//
// State lives on the host, not in the VM: a sandbox is a manifest (path → SHA-256) and the account's blobs, which
// the runtime reads and writes through the host's store (a vsock port the host serves for that VM's account only).
// A command takes the manifest and returns the next one. So a snapshot or a fork copies a manifest, and stopping a
// sandbox costs nothing.
//
// Fast acquisition: isolate VMs are restored from a template snapshot taken with the runtime up and isolates
// pre-loaded, and each VM keeps isolates pre-loaded for its account's next ones. No idle VM waits for an account:
// an account's first sandbox restores the template.
package isolate

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
	"github.com/lleverage-ai/kantel/apps/host/internal/vsock"
)

// Tier is the isolate tier's name.
const Tier = "isolate"

// Vsock ports the host serves for each isolate VM.
const (
	StorePort  = 1025
	EgressPort = 1026
)

// Config is the tier's setup.
type Config struct {
	Root string
	// Runtime is "microvm" (the default) or "native".
	Runtime     string
	Firecracker string
	// Confine starts every VM's Firecracker confined (fc.Confiner); nil, as the host's own user.
	Confine *fc.Confiner
	Kernel  string
	// Rootfs is the isolate VM's image (isolate-<arch>.ext4).
	Rootfs string
	// VM is the isolate VM's shape.
	VCPUs     int
	MemoryMiB int
	// Binary and Assets are the native runtime's kantel-isolate and its assets directory (the guest bundles and
	// Pyodide: what apps/host/isolate-runtime/build-assets.sh makes).
	Binary string
	Assets string
	// LegacyWorkerd and LegacyBundle, with no Binary, are the native runtime from before kantel-isolate: workerd and
	// its isolate worker's directory (config.capnp and dist/), on a host updated by its binary alone.
	LegacyWorkerd string
	LegacyBundle  string
	// RunDir holds each native runtime's directory (its sockets and temporary files), traversable but not listable
	// (0711), so a runtime of its own uid reaches only its own (default /run/kantel-isolate when the host runs as root,
	// else Root/runtimes).
	RunDir string
	// UIDBase is the first of the uids native runtimes run as, one each, when the host runs as root (default
	// DefaultUIDBase); UIDs is how many (default 65536).
	UIDBase uint32
	UIDs    uint32
	// CgroupRoot is the cgroup v2 directory native runtimes get a cgroup each under, with memory.max (MemoryMiB) and
	// pids.max (NativePids) (default /sys/fs/cgroup/kantel-isolate, as root).
	CgroupRoot string
	// Preload is how many isolates each account's VM keeps loaded for its next sandboxes (default 4).
	Preload int
	// IdleVM is how long an account's VM lives with no running sandbox (default 10 minutes).
	IdleVM        time.Duration
	AutoSnapshots int
	Egress        *egress.Proxy
	// Rules turns a sandbox's egress into the proxy's rules.
	Rules  func(sandboxID, owner string, e *proto.Egress) egress.Rules
	Log    *slog.Logger
	Events func(proto.SandboxInfo)
}

type meta struct {
	ID        string            `json:"id"`
	Owner     string            `json:"owner"`
	State     string            `json:"state"`
	CreatedAt int64             `json:"createdAt"`
	Env       map[string]string `json:"env,omitempty"`
	Egress    *proto.Egress     `json:"egress,omitempty"`
	Error     string            `json:"error,omitempty"`
	// MemoryMiB is the memory the sandbox asked for (DefaultMemoryMiB when it asked for none; 0 in a sandbox made
	// before it was recorded). kantel-isolate enforces it per isolate (heap, ArrayBuffers and wasm memory together;
	// its /healthz says memoryEnforced), and the account VM's memory (Config.MemoryMiB), shared by the owner's
	// isolates, is the ceiling besides.
	MemoryMiB int `json:"memoryMiB,omitempty"`
	// Frozen is the upgrade (its operation ID) that holds the sandbox still while its files go into a microVM
	// (Freeze): its commands and file writes are refused until the upgrade commits (Dispose) or rolls back (Thaw).
	// Kept on disk, so a host restart in the middle doesn't let a write in that the microVM would never get.
	Frozen string `json:"frozen,omitempty"`
}

// An isolate's memory: what a sandbox gets when it asks for none, and the range it may ask for.
const (
	DefaultMemoryMiB = 256
	minMemoryMiB     = 128
	maxMemoryMiB     = 512
	stepMemoryMiB    = 64
)

// memoryLimit is the memory the runtime gives the isolate: meta.MemoryMiB, or DefaultMemoryMiB for a sandbox made
// before memory was recorded.
func (mt *meta) memoryLimit() int {
	if mt.MemoryMiB == 0 {
		return DefaultMemoryMiB
	}
	return mt.MemoryMiB
}

// validMemory says memoryMiB is a memory an isolate may ask for (0 is none asked).
func validMemory(memoryMiB int) bool {
	return memoryMiB == 0 || (memoryMiB >= minMemoryMiB && memoryMiB <= maxMemoryMiB && memoryMiB%stepMemoryMiB == 0)
}

// Entry is one path in a manifest (the same shape as images/isolate-host/src/sandbox.ts's ManifestEntry).
type Entry struct {
	Kind   string `json:"kind"`
	SHA    string `json:"sha,omitempty"`
	Size   int64  `json:"size,omitempty"`
	Mode   uint32 `json:"mode,omitempty"`
	Target string `json:"target,omitempty"`
}

// Manifest is a sandbox's files: path (relative to /workspace) → entry.
type Manifest map[string]Entry

type sandbox struct {
	mu   sync.Mutex
	meta meta
	dir  string
	// exec runs one command at a time (each takes the manifest the last one left). Held without mu, so the
	// command's egress can look the sandbox up meanwhile.
	exec sync.Mutex
	// unsaved: meta differs from meta.json (a write failed). A call that would otherwise change nothing, a retried
	// start, writes it before it answers.
	unsaved bool
	// busy is the time the sandbox's commands have run in its runtime so far, and busySince when the one running now
	// began (zero when none is), for the host's usage samples (usage.go). Under mu.
	busy      time.Duration
	busySince time.Time
	// held is the manifest as the upgrade holding the sandbox still (heldBy, meta.Frozen) first read it, for that
	// upgrade's reads: nothing changes it until a thaw, and a move to another host reads every file in its own call, so
	// parsing a manifest of thousands of entries for each one made the move quadratic. Under mu; read only.
	held   Manifest
	heldBy string
	// seen is what info last answered, or its start: what a List says of one an operation holds.
	seen atomic.Pointer[proto.SandboxInfo]
}

// manifest is the sandbox's manifest, for a read (write false) or to change and write back. A read while it is frozen
// is answered from held. Under mu.
func (s *sandbox) manifest(write bool) (Manifest, error) {
	if write || s.meta.Frozen == "" {
		s.held, s.heldBy = nil, ""
		return readManifest(filepath.Join(s.dir, "manifest.json"))
	}
	if s.held == nil || s.heldBy != s.meta.Frozen {
		man, err := readManifest(filepath.Join(s.dir, "manifest.json"))
		if err != nil {
			return nil, err
		}
		s.held, s.heldBy = man, s.meta.Frozen
	}
	return s.held, nil
}

// saveMeta writes the sandbox's meta.json, noting whether it is behind meta. Held under mu.
func (s *sandbox) saveMeta() error {
	err := writeJSONFile(filepath.Join(s.dir, "meta.json"), s.meta)
	s.unsaved = err != nil
	return err
}

// Manager runs the tier.
type Manager struct {
	cfg       Config
	log       *slog.Logger
	mu        sync.Mutex
	sandboxes map[string]*sandbox
	// runtimes by account.
	runtimes map[string]*runtime
	template sync.Mutex
	closed   atomic.Bool
	stopReap chan struct{}
	// usageOwners is the account of each sandbox running at the last usage reading (Shared), under usageMu.
	usageMu     sync.Mutex
	usageOwners map[string]string
	// autoMu is held while snapshots are removed (pruneAuto, a sandbox's delete, DeleteSnapshot) and while one is kept
	// as a saved snapshot (KeepSnapshot), so a keep never copies a snapshot being removed.
	autoMu sync.Mutex
	// runtimeInfo is what the runtime last said it is (its /healthz), nil until one has answered (or, for the VM
	// runtime, until a template made from these images is found on disk with its record).
	runtimeInfo atomic.Pointer[proto.IsolateRuntime]
	// prepared is closed once Prepare has run (or failed).
	prepared    chan struct{}
	prepareOnce sync.Once
	// noReseed logs, once, a runtime without /reseed.
	noReseed sync.Once
	// The native runtime's (native.go): the uids live runtimes run as, whether kantel-isolate takes unix: addresses,
	// and what is logged or done once.
	uidMu        sync.Mutex
	uids         map[uint32]bool
	unixOnce     sync.Once
	unixOK       bool
	noUnix       sync.Once
	noCgroup     sync.Once
	readableOnce sync.Once
}

func New(cfg Config) (*Manager, error) {
	if cfg.Runtime == "" {
		cfg.Runtime = "microvm"
	}
	if cfg.VCPUs == 0 {
		cfg.VCPUs = 2
	}
	if cfg.MemoryMiB == 0 {
		cfg.MemoryMiB = 1024
	}
	if cfg.Preload == 0 {
		cfg.Preload = 4
	}
	if cfg.IdleVM == 0 {
		cfg.IdleVM = 10 * time.Minute
	}
	if cfg.AutoSnapshots == 0 {
		cfg.AutoSnapshots = 5
	}
	if cfg.Log == nil {
		cfg.Log = slog.Default()
	}
	root := cfg.Root
	for _, dir := range []string{"sandboxes", "snapshots", "accounts", "runtimes"} {
		if err := os.MkdirAll(filepath.Join(root, dir), 0o700); err != nil {
			return nil, err
		}
	}
	entries, _ := os.ReadDir(filepath.Join(root, "runtimes"))
	for _, e := range entries {
		_ = os.RemoveAll(filepath.Join(root, "runtimes", e.Name()))
	}
	if cfg.Runtime == "native" {
		if err := prepareNative(&cfg); err != nil {
			return nil, err
		}
	}
	m := &Manager{cfg: cfg, log: cfg.Log.With("tier", Tier), sandboxes: map[string]*sandbox{}, runtimes: map[string]*runtime{}, stopReap: make(chan struct{}), prepared: make(chan struct{})}
	m.loadRuntimeInfo()
	sbs, _ := os.ReadDir(filepath.Join(root, "sandboxes"))
	for _, e := range sbs {
		dir := filepath.Join(root, "sandboxes", e.Name())
		raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
		if err != nil {
			continue
		}
		s := &sandbox{dir: dir}
		if json.Unmarshal(raw, &s.meta) != nil {
			continue
		}
		// An isolate keeps nothing in memory, so a sandbox that was running is running again: its next command
		// loads it.
		m.sandboxes[s.meta.ID] = s
	}
	go m.reap()
	return m, nil
}

func notFound(id string) error {
	return &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no sandbox %s on this host", id)}
}

func conflict(format string, args ...any) error {
	return &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf(format, args...)}
}

func unsupported(what string) error {
	return &proto.Error{Code: proto.ErrUnsupported, Message: what + " isn't supported on an isolate"}
}

func validID(id string) bool {
	if id == "" || len(id) > 100 {
		return false
	}
	for _, r := range id {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-') {
			return false
		}
	}
	return true
}

func writeJSONFile(path string, v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	// Durably: a sandbox's meta.json (its egress, and that egress's revision) is what the host has acknowledged.
	return fsutil.WriteFileDurably(path, raw, 0o600)
}

func readManifest(path string) (Manifest, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return Manifest{}, nil
	}
	if err != nil {
		return nil, err
	}
	var m Manifest
	return m, json.Unmarshal(raw, &m)
}

func (m *Manager) info(s *sandbox) proto.SandboxInfo {
	info := proto.SandboxInfo{ID: s.meta.ID, Tier: Tier, Size: "isolate", State: s.meta.State, Error: s.meta.Error, CreatedAt: s.meta.CreatedAt, Owner: s.meta.Owner, Isolate: m.RuntimeInfo()}
	seen := info
	s.seen.Store(&seen)
	return info
}

func (m *Manager) emit(s *sandbox) {
	if m.cfg.Events != nil {
		m.cfg.Events(m.info(s))
	}
}

func (m *Manager) get(id string) (*sandbox, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sandboxes[id]
	if !ok {
		return nil, notFound(id)
	}
	return s, nil
}

// Owner is the account a sandbox belongs to (the egress proxy's check on the isolate runtime's claims).
func (m *Manager) Owner(id string) (string, bool) {
	s, err := m.get(id)
	if err != nil {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.meta.Owner, s.meta.State == proto.StateRunning
}

func (m *Manager) blobPath(account, sha string) string {
	return filepath.Join(m.cfg.Root, "accounts", accountDir(account), "blobs", sha[:2], sha)
}

func accountDir(account string) string {
	if account == "" {
		return "_"
	}
	sum := sha256.Sum256([]byte(account))
	return hex.EncodeToString(sum[:12])
}

func (m *Manager) putBlob(account string, data []byte) (string, error) {
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	p := m.blobPath(account, sha)
	if _, err := os.Stat(p); err == nil {
		return sha, nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return "", err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", p, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return "", err
	}
	return sha, os.Rename(tmp, p)
}

var digest = func(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, r := range s {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			return false
		}
	}
	return true
}

func (m *Manager) readBlob(account, sha string) ([]byte, error) {
	if !digest(sha) {
		return nil, errors.New("not a SHA-256 digest")
	}
	return os.ReadFile(m.blobPath(account, sha))
}

// --- runtimes -------------------------------------------------------------------------------------------------------

// runtime is one account's kantel-isolate: an isolate VM, or a native process.
type runtime struct {
	dir     string
	account atomic.Pointer[string]
	client  *http.Client
	machine *fc.Machine
	guest   *guest.Client
	proc    *os.Process
	done    <-chan struct{}
	lns     []net.Listener
	// cleanup undoes what a native start set up beyond dir: its cgroup and its uid (native.go).
	cleanup []func()
	// lastUsed is when the account last had a running sandbox or a call (unix ms).
	lastUsed atomic.Int64
	mu       sync.Mutex
}

func (r *runtime) owner() string {
	if p := r.account.Load(); p != nil {
		return *p
	}
	return ""
}

func (r *runtime) close() {
	if r.machine != nil {
		r.machine.Kill()
	}
	if r.guest != nil {
		r.guest.Close()
	}
	if r.proc != nil {
		_ = r.proc.Kill()
		_, _ = r.proc.Wait()
	}
	for _, l := range r.lns {
		l.Close()
	}
	_ = os.RemoveAll(r.dir)
	for i := len(r.cleanup) - 1; i >= 0; i-- {
		r.cleanup[i]()
	}
}

func (r *runtime) alive() bool {
	select {
	case <-r.done:
		return false
	default:
		return true
	}
}

// call POSTs to the isolate runtime.
func (r *runtime) call(ctx context.Context, path string, body any, out any) error {
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://isolate"+path, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	res, err := r.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	if res.StatusCode >= 300 {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &e)
		return fmt.Errorf("isolate runtime %s: %d %s", path, res.StatusCode, e.Error)
	}
	if out != nil {
		return json.Unmarshal(data, out)
	}
	return nil
}

// health is the runtime's GET /healthz (apps/host/isolate-runtime): its pool, and what it can do.
type health struct {
	OK bool `json:"ok"`
	// Want is the isolates /warm asked it to keep loaded, and Idle how many it has.
	Want     int    `json:"want"`
	Idle     int    `json:"idle"`
	Sessions int    `json:"sessions"`
	Runtime  string `json:"runtime"`
	Version  string `json:"version"`
	// Capabilities say whether its shell has node and python; absent from a runtime from before them.
	Capabilities struct {
		JavaScript bool `json:"javascript"`
		Python     bool `json:"python"`
	} `json:"capabilities"`
	MemoryEnforced bool `json:"memoryEnforced"`
	// Warm, where the runtime says, is whether it has nothing left to do before a command: its pools (shell, node
	// and python isolates) full and their idle work done. A template is snapshotted once it is.
	Warm *bool `json:"warm,omitempty"`
}

func (h health) info() proto.IsolateRuntime {
	return proto.IsolateRuntime{Runtime: h.Runtime, Version: h.Version, JavaScript: h.Capabilities.JavaScript, Python: h.Capabilities.Python, MemoryEnforced: h.MemoryEnforced}
}

func (r *runtime) health(ctx context.Context) (health, error) {
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://isolate/healthz", nil)
	res, err := r.client.Do(req)
	if err != nil {
		return health{}, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return health{}, fmt.Errorf("isolate runtime /healthz: %d", res.StatusCode)
	}
	var out health
	return out, json.NewDecoder(res.Body).Decode(&out)
}

// waitRuntime waits for the runtime to answer /healthz, and answers what it said.
func (r *runtime) waitRuntime(ctx context.Context) (health, error) {
	for {
		attempt, cancel := context.WithTimeout(ctx, time.Second)
		h, err := r.health(attempt)
		cancel()
		if err == nil {
			return h, nil
		}
		select {
		case <-ctx.Done():
			return health{}, fmt.Errorf("isolate runtime never answered: %w", err)
		case <-r.done:
			return health{}, errors.New("isolate runtime exited")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// ready waits for a runtime the host is to use, and records what it said it can do.
func (m *Manager) ready(ctx context.Context, r *runtime) (health, error) {
	h, err := r.waitRuntime(ctx)
	if err != nil {
		return health{}, err
	}
	m.setRuntimeInfo(h.info())
	return h, nil
}

// legacy says the runtime is workerd's isolate worker, from before kantel-isolate: its /healthz names no runtime. It
// has no /reseed, and answers any POST without a sandboxId 400 before it looks at the path, so the host doesn't ask.
func (h health) legacy() bool { return h.Runtime == "" }

// RuntimeInfo is what the runtime last said it can do (proto.Facts.Isolate); nil until one has answered.
func (m *Manager) RuntimeInfo() *proto.IsolateRuntime {
	if p := m.runtimeInfo.Load(); p != nil {
		info := *p
		return &info
	}
	return nil
}

func (m *Manager) setRuntimeInfo(info proto.IsolateRuntime) {
	if have := m.runtimeInfo.Load(); have == nil || *have != info {
		m.log.Info("isolate runtime", "runtime", info.Runtime, "version", info.Version, "javascript", info.JavaScript, "python", info.Python, "memoryEnforced", info.MemoryEnforced)
	}
	m.runtimeInfo.Store(&info)
}

// runtimeFile is the VM runtime's record of what its template's runtime said, kept in the template (and gone with it
// when the images change), so a restart knows before it restores a VM.
func (m *Manager) runtimeFile() string { return filepath.Join(m.cfg.Root, "template", "runtime.json") }

func (m *Manager) loadRuntimeInfo() {
	if m.cfg.Runtime == "native" {
		return
	}
	made, _ := os.ReadFile(filepath.Join(m.cfg.Root, "template", "images"))
	if string(made) != fc.Fingerprint(m.cfg.Firecracker, m.cfg.Kernel, m.cfg.Rootfs) {
		return
	}
	var info proto.IsolateRuntime
	if raw, err := os.ReadFile(m.runtimeFile()); err == nil && json.Unmarshal(raw, &info) == nil {
		m.runtimeInfo.Store(&info)
	}
}

// Prepare makes the tier ready for its first sandbox, so the host knows what its runtime can do before it says
// (proto.Facts.Isolate): the VM runtime's template snapshot, made now if there is none for these images; for the
// native runtime, a runtime started and ended. A failure is logged: the first create tries again, and says why.
func (m *Manager) Prepare(ctx context.Context) {
	m.prepareOnce.Do(func() {
		defer close(m.prepared)
		// Not past the tier's Close.
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		go func() {
			select {
			case <-m.stopReap:
				cancel()
			case <-ctx.Done():
			}
		}()
		var err error
		if m.cfg.Runtime == "native" {
			var r *runtime
			if r, err = m.start(ctx); err == nil {
				r.close()
			}
		} else {
			_, err = m.templateDir(ctx)
		}
		if err != nil && ctx.Err() == nil {
			m.log.Warn("isolate runtime not ready yet", "error", err)
		}
	})
}

// Prepared is closed once Prepare has run.
func (m *Manager) Prepared() <-chan struct{} { return m.prepared }

// serveStore answers the isolate runtime's blob reads and writes, for the runtime's account only.
func (m *Manager) serveStore(r *runtime, l net.Listener) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /blobs/{sha}", func(w http.ResponseWriter, req *http.Request) {
		account := r.owner()
		if account == "" {
			http.Error(w, "no account", http.StatusForbidden)
			return
		}
		data, err := m.readBlob(account, req.PathValue("sha"))
		if err != nil {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		_, _ = w.Write(data)
	})
	mux.HandleFunc("PUT /blobs", func(w http.ResponseWriter, req *http.Request) {
		account := r.owner()
		if account == "" {
			http.Error(w, "no account", http.StatusForbidden)
			return
		}
		data, err := io.ReadAll(io.LimitReader(req.Body, 256<<20))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		sha, err := m.putBlob(account, data)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"sha": sha})
	})
	_ = (&http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}).Serve(l)
}

// serveEgress passes the isolate runtime's requests to the host's egress proxy. The runtime names the sandbox; the
// host believes it only for a running sandbox of this runtime's account.
func (m *Manager) serveEgress(r *runtime, l net.Listener) {
	for {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		go m.cfg.Egress.ServeConn(conn, func(req *http.Request) (egress.Rules, bool) {
			id := req.Header.Get("Kantel-Isolate-Sandbox")
			s, err := m.get(id)
			if err != nil || m.cfg.Rules == nil {
				return egress.Rules{}, false
			}
			s.mu.Lock()
			owner, state, eg := s.meta.Owner, s.meta.State, s.meta.Egress
			s.mu.Unlock()
			if state != proto.StateRunning || owner != r.owner() {
				return egress.Rules{}, false
			}
			return m.cfg.Rules(id, owner, eg), true
		})
	}
}

func (m *Manager) listen(r *runtime, network, address string) (net.Listener, error) {
	l, err := net.Listen(network, address)
	if err != nil {
		return nil, err
	}
	r.lns = append(r.lns, l)
	return l, nil
}

// start makes a runtime with no account yet.
func (m *Manager) start(ctx context.Context) (*runtime, error) {
	base := filepath.Join(m.cfg.Root, "runtimes")
	if m.cfg.Runtime == "native" {
		base = m.cfg.RunDir
	}
	dir, err := os.MkdirTemp(base, "rt-")
	if err != nil {
		return nil, err
	}
	r := &runtime{dir: dir}
	r.lastUsed.Store(time.Now().UnixMilli())
	var startErr error
	if m.cfg.Runtime == "native" {
		startErr = m.startNative(ctx, r)
	} else {
		startErr = m.startVM(ctx, r)
	}
	if startErr != nil {
		r.close()
		return nil, startErr
	}
	return r, nil
}

const bootArgs = "console=ttyS0 reboot=k panic=1 pci=off root=/dev/vda ro init=/usr/sbin/kantel-init quiet loglevel=3 systemd.show_status=false"

// templateDir returns the isolate VM's template snapshot, cold-booting one if there is none: a VM with kantel-isolate
// up and Preload isolates loaded, paused and snapshotted. Every account's VM is restored from it, so whatever the
// template's memory holds is the same in each until changed: startVM sets the restored VM's clock and reseeds its
// kernel's random pool (SetIdentity) before the host uses it.
func (m *Manager) templateDir(ctx context.Context) (string, error) {
	m.template.Lock()
	defer m.template.Unlock()
	dir := filepath.Join(m.cfg.Root, "template")
	fingerprint := fc.Fingerprint(m.cfg.Firecracker, m.cfg.Kernel, m.cfg.Rootfs)
	if _, err := os.Stat(filepath.Join(dir, "ready")); err == nil {
		if made, _ := os.ReadFile(filepath.Join(dir, "images")); string(made) == fingerprint {
			return dir, nil
		}
		m.log.Info("isolate VM template is for other images; rebuilding")
	}
	start := time.Now()
	building := dir + ".building"
	_ = os.RemoveAll(building)
	_ = os.RemoveAll(dir)
	vm := filepath.Join(building, "vm")
	if err := os.MkdirAll(vm, 0o700); err != nil {
		return "", err
	}
	if err := os.Symlink(m.cfg.Rootfs, filepath.Join(vm, fc.RootfsFile)); err != nil {
		return "", err
	}
	if err := newDisk(filepath.Join(vm, fc.DiskFile), 1); err != nil {
		return "", err
	}
	machine, err := fc.Launch(ctx, fc.LaunchConfig{Binary: m.cfg.Firecracker, Dir: vm, Confine: m.cfg.Confine, Images: []string{m.cfg.Kernel}})
	if err != nil {
		return "", err
	}
	defer machine.Kill()
	if err := machine.Boot(ctx, fc.BootConfig{VCPUs: m.cfg.VCPUs, MemoryMiB: m.cfg.MemoryMiB, Kernel: m.cfg.Kernel, BootArgs: bootArgs, GuestCID: 3}); err != nil {
		return "", err
	}
	client := guest.NewClient(filepath.Join(vm, fc.VsockSocket))
	defer client.Close()
	bootCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	if _, err := client.WaitFor(bootCtx, "isolate"); err != nil {
		return "", fmt.Errorf("isolate VM boot: %w", err)
	}
	r := &runtime{guest: client, done: machine.Done()}
	r.client = runtimeClient(client)
	h, err := r.waitRuntime(bootCtx)
	if err != nil {
		return "", err
	}
	if err := r.call(bootCtx, "/warm", map[string]int{"size": m.cfg.Preload}, nil); err != nil {
		return "", fmt.Errorf("preload isolates: %w", err)
	}
	// The runtime warm before the snapshot: every VM restored from it starts where the snapshot left it, so work the
	// runtime still had in hand (its node and python isolates still loading, its idle collections due) would be
	// done again, at once, in each one's first command.
	if h, err = r.settled(bootCtx, m.cfg.Preload, settleLimit); err != nil {
		return "", err
	}
	_ = client.Sync(ctx)
	client.Close()
	if err := machine.Pause(ctx); err != nil {
		return "", err
	}
	if err := machine.Snapshot(ctx, filepath.Join(building, "state"), filepath.Join(building, "mem")); err != nil {
		return "", err
	}
	machine.Kill()
	if err := os.Rename(filepath.Join(vm, fc.DiskFile), filepath.Join(building, fc.DiskFile)); err != nil {
		return "", err
	}
	_ = os.RemoveAll(vm)
	if err := os.Rename(building, dir); err != nil {
		return "", err
	}
	raw, _ := json.Marshal(map[string]any{"bootMs": time.Since(start).Milliseconds(), "at": time.Now().UnixMilli()})
	info := h.info()
	m.setRuntimeInfo(info)
	_ = os.WriteFile(filepath.Join(dir, "images"), []byte(fingerprint), 0o600)
	_ = writeJSONFile(m.runtimeFile(), info)
	_ = os.WriteFile(filepath.Join(dir, "ready"), raw, 0o600)
	m.log.Info("isolate VM template ready", "ms", time.Since(start).Milliseconds())
	return dir, nil
}

// settleTime is how long a template's runtime is left once its pool is full, when its /healthz doesn't say it is
// warm: long enough for its node and python isolates to load and its first idle collections to run (in the spike,
// half a second after a command).
const settleTime = 2 * time.Second

// settleLimit is how long a template's runtime has to settle before its template fails.
const settleLimit = 60 * time.Second

// settled waits (up to limit) for the runtime to have want isolates loaded and be warm, and answers its last
// /healthz. A runtime that says (warm) is taken at its word; one that doesn't is given settleTime once its pool is
// full (its idle count reaching what it wants, where it reports both). One that is neither by limit is an error: a
// template snapshotted unready would hand every VM restored from it the work it hadn't done.
func (r *runtime) settled(ctx context.Context, want int, limit time.Duration) (health, error) {
	deadline := time.Now().Add(limit)
	for {
		h, err := r.health(ctx)
		if err != nil {
			return health{}, err
		}
		pooled := h.Want == 0 || h.Idle >= min(want, h.Want)
		if h.Warm != nil && *h.Warm && pooled {
			return h, nil
		}
		if h.Warm == nil && pooled {
			select {
			case <-ctx.Done():
				return health{}, ctx.Err()
			case <-time.After(settleTime):
			}
			return r.health(ctx)
		}
		if time.Now().After(deadline) {
			warm := "says nothing of warm"
			if h.Warm != nil {
				warm = fmt.Sprintf("warm %v", *h.Warm)
			}
			return h, fmt.Errorf("the isolate runtime didn't settle in %v (%d of %d isolates loaded, %s)", limit, h.Idle, min(want, h.Want), warm)
		}
		select {
		case <-ctx.Done():
			return health{}, ctx.Err()
		case <-time.After(20 * time.Millisecond):
		}
	}
}

// runtimeClient reaches the VM's kantel-isolate (127.0.0.1:8080 in the guest) through its guest agent.
func runtimeClient(client *guest.Client) *http.Client {
	return &http.Client{Transport: &http.Transport{
		DialContext:         func(ctx context.Context, _, _ string) (net.Conn, error) { return client.DialPort(ctx, 8080) },
		MaxIdleConnsPerHost: 8,
		IdleConnTimeout:     60 * time.Second,
	}}
}

func newDisk(p string, gib int) error {
	f, err := os.Create(p)
	if err != nil {
		return err
	}
	if err := f.Truncate(int64(gib) << 30); err != nil {
		f.Close()
		return err
	}
	f.Close()
	return runCmd("mkfs.ext4", "-q", "-F", "-L", "kantel-disk", p)
}

func (m *Manager) startVM(ctx context.Context, r *runtime) error {
	tpl, err := m.templateDir(ctx)
	if err != nil {
		return err
	}
	vm := filepath.Join(r.dir, "vm")
	if err := os.MkdirAll(vm, 0o700); err != nil {
		return err
	}
	if err := os.Symlink(m.cfg.Rootfs, filepath.Join(vm, fc.RootfsFile)); err != nil {
		return err
	}
	// A reflink where the file system can (XFS, btrfs), else a copy that keeps holes.
	if err := runCmd("cp", "--reflink=auto", "--sparse=always", filepath.Join(tpl, fc.DiskFile), filepath.Join(vm, fc.DiskFile)); err != nil {
		return err
	}
	// The runtime's ways to the host: Firecracker hands a guest's connection to host port N to <uds>_N.
	listen := func(port int) (net.Listener, error) {
		l, err := vsock.ListenHost(filepath.Join(vm, fmt.Sprintf("%s_%d", fc.VsockSocket, port)))
		if err != nil {
			return nil, err
		}
		r.lns = append(r.lns, l)
		return l, nil
	}
	store, err := listen(StorePort)
	if err != nil {
		return err
	}
	egressL, err := listen(EgressPort)
	if err != nil {
		return err
	}
	go m.serveStore(r, store)
	go m.serveEgress(r, egressL)
	state, mem := filepath.Join(tpl, "state"), filepath.Join(tpl, "mem")
	machine, err := fc.Launch(ctx, fc.LaunchConfig{Binary: m.cfg.Firecracker, Dir: vm, Confine: m.cfg.Confine, Snapshot: []string{state, mem}})
	if err != nil {
		return err
	}
	r.machine, r.done = machine, machine.Done()
	if err := machine.Load(ctx, state, mem, "", nil); err != nil {
		return err
	}
	r.guest = guest.NewClient(filepath.Join(vm, fc.VsockSocket))
	readyCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if _, err := r.guest.WaitReady(readyCtx); err != nil {
		return err
	}
	// The template's memory is every restored VM's: its clock and its kernel's random pool are set apart here, and the
	// runtime's own random state (its loaded isolates' Math.random, Pyodide's random) by /reseed.
	_ = r.guest.SetIdentity(ctx, guest.Identity{Hostname: "kantel-isolate", UnixTimeMs: time.Now().UnixMilli(), Entropy: entropy()})
	r.client = runtimeClient(r.guest)
	return m.restored(readyCtx, r)
}

// restored readies a runtime restored from the template: waits for it, and reseeds it unless it is workerd's.
func (m *Manager) restored(ctx context.Context, r *runtime) error {
	h, err := m.ready(ctx, r)
	if err != nil {
		return err
	}
	if h.legacy() {
		// A template of an image from before kantel-isolate (workerd): its isolates keep the template's random state, as
		// they always did.
		m.noReseed.Do(func() {
			m.log.Warn("the isolate image runs workerd, from before kantel-isolate: its restored VMs aren't reseeded; update the host's images")
		})
		return nil
	}
	return m.reseed(ctx, r)
}

// reseed tells a runtime restored from the template that it is a VM of its own (POST /reseed with fresh entropy), so
// its loaded isolates draw random numbers of their own rather than the template's. A runtime without /reseed (404)
// is left as it is, and logged once.
func (m *Manager) reseed(ctx context.Context, r *runtime) error {
	raw, _ := json.Marshal(map[string]string{"entropy": entropy()})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://isolate/reseed", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("content-type", "application/json")
	res, err := r.client.Do(req)
	if err != nil {
		return fmt.Errorf("isolate runtime /reseed: %w", err)
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, res.Body)
	switch {
	case res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusMethodNotAllowed:
		m.noReseed.Do(func() {
			m.log.Warn("the isolate runtime has no /reseed: isolates its template loaded share their random state across accounts' VMs")
		})
		return nil
	case res.StatusCode >= 300:
		return fmt.Errorf("isolate runtime /reseed: %d", res.StatusCode)
	}
	return nil
}

// runtimeFor is the account's runtime: its own, or a new one.
func (m *Manager) runtimeFor(ctx context.Context, account string) (*runtime, string, error) {
	m.mu.Lock()
	if r, ok := m.runtimes[account]; ok && r.alive() {
		m.mu.Unlock()
		r.lastUsed.Store(time.Now().UnixMilli())
		return r, "account", nil
	} else if ok {
		delete(m.runtimes, account)
		go r.close()
	}
	m.mu.Unlock()
	r, err := m.start(ctx)
	if err != nil {
		return nil, "", err
	}
	source := "new"
	acct := account
	r.account.Store(&acct)
	r.lastUsed.Store(time.Now().UnixMilli())
	m.mu.Lock()
	if existing, ok := m.runtimes[account]; ok && existing.alive() {
		// Another create for the account won the race: use its runtime, and end this one.
		r.account.Store(nil)
		m.mu.Unlock()
		r.close()
		return existing, "account", nil
	}
	m.runtimes[account] = r
	m.mu.Unlock()
	return r, source, nil
}

// ResetTemplates forgets the template snapshot and every runtime (a benchmark's cold start).
func (m *Manager) ResetTemplates() {
	m.mu.Lock()
	rts := m.runtimes
	m.runtimes = map[string]*runtime{}
	m.mu.Unlock()
	for _, r := range rts {
		r.close()
	}
	m.template.Lock()
	_ = os.RemoveAll(filepath.Join(m.cfg.Root, "template"))
	m.template.Unlock()
}

// reap ends the runtimes of accounts with no running sandbox for IdleVM.
func (m *Manager) reap() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-m.stopReap:
			return
		case <-ticker.C:
		}
		busy := map[string]bool{}
		m.mu.Lock()
		for _, s := range m.sandboxes {
			if s.meta.State == proto.StateRunning {
				busy[s.meta.Owner] = true
			}
		}
		var idle []*runtime
		for account, r := range m.runtimes {
			if !busy[account] && time.Since(time.UnixMilli(r.lastUsed.Load())) > m.cfg.IdleVM {
				idle = append(idle, r)
				delete(m.runtimes, account)
			}
		}
		m.mu.Unlock()
		for _, r := range idle {
			r.close()
		}
	}
}

// --- sandboxes ------------------------------------------------------------------------------------------------------

type timings map[string]float64

func (t timings) step(name string, since *time.Time) {
	now := time.Now()
	t[name] = float64(now.Sub(*since).Microseconds()) / 1000
	*since = now
}

// load makes sure the sandbox's isolate is loaded in its account's runtime.
func (m *Manager) load(ctx context.Context, s *sandbox, t timings) (string, error) {
	start := time.Now()
	r, source, err := m.runtimeFor(ctx, s.meta.Owner)
	if err != nil {
		return "", err
	}
	t.step("runtime", &start)
	var res struct {
		Hit any `json:"hit"`
	}
	// The isolate's limit where the runtime enforces it. /exec sends it too (see Exec).
	if err := r.call(ctx, "/load", map[string]any{"sandboxId": s.meta.ID, "memoryMiB": s.meta.memoryLimit()}, &res); err != nil {
		return "", err
	}
	t.step("isolate", &start)
	if source == "new" {
		return "boot", nil
	}
	if res.Hit == true {
		return "pool", nil
	}
	return "snapshot", nil
}

func (m *Manager) Create(ctx context.Context, p proto.CreateParams) (proto.SandboxInfo, error) {
	if !validID(p.SandboxID) {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrInvalid, Message: "bad sandbox ID"}
	}
	if !validMemory(p.MemoryMiB) {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrInvalid, Message: "an isolate's memory is 128 to 512 MiB in steps of 64"}
	}
	memoryMiB := p.MemoryMiB
	if memoryMiB == 0 {
		memoryMiB = DefaultMemoryMiB
	}
	t := timings{}
	began := time.Now()
	dir := filepath.Join(m.cfg.Root, "sandboxes", p.SandboxID)
	s := &sandbox{dir: dir, meta: meta{ID: p.SandboxID, Owner: p.Owner, State: proto.StateStarting, CreatedAt: time.Now().UnixMilli(), Env: p.Env, Egress: p.Egress, MemoryMiB: memoryMiB}}
	m.info(s)
	m.mu.Lock()
	if _, ok := m.sandboxes[p.SandboxID]; ok {
		m.mu.Unlock()
		return proto.SandboxInfo{}, conflict("sandbox %s already exists on this host", p.SandboxID)
	}
	m.sandboxes[p.SandboxID] = s
	m.mu.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	fail := func(err error) (proto.SandboxInfo, error) {
		_ = os.RemoveAll(dir)
		m.mu.Lock()
		delete(m.sandboxes, p.SandboxID)
		m.mu.Unlock()
		return proto.SandboxInfo{}, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fail(err)
	}
	manifest := Manifest{}
	if p.From != "" {
		var err error
		if manifest, err = m.snapshotManifest(p.From, p.Owner); err != nil {
			return fail(err)
		}
	}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), manifest); err != nil {
		return fail(err)
	}
	source, err := m.load(ctx, s, t)
	if err != nil {
		return fail(err)
	}
	s.meta.State = proto.StateRunning
	if err := writeJSONFile(filepath.Join(dir, "meta.json"), s.meta); err != nil {
		return fail(err)
	}
	t["total"] = float64(time.Since(began).Microseconds()) / 1000
	info := m.info(s)
	info.Timings, info.Source = t, source
	m.emit(s)
	return info, nil
}

func (m *Manager) Stop(ctx context.Context, p proto.StopParams) (proto.SnapshotInfo, error) {
	if p.Memory != nil && *p.Memory {
		return proto.SnapshotInfo{}, unsupported("keeping memory")
	}
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meta.State != proto.StateRunning {
		return proto.SnapshotInfo{}, conflict("sandbox %s is %s, not running", s.meta.ID, s.meta.State)
	}
	s.meta.State = proto.StateStopped
	if err := s.saveMeta(); err != nil {
		return proto.SnapshotInfo{}, err
	}
	m.emit(s)
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: s.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Tier: Tier}
	if p.SnapshotID != "" {
		if err := m.saveSnapshot(s, &snap); err != nil {
			return snap, err
		}
		m.pruneAuto(s.meta.ID)
	}
	return snap, nil
}

func (m *Manager) Resume(ctx context.Context, p proto.ResumeParams, _ bool) (proto.SandboxInfo, error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meta.State == proto.StateRunning {
		// Running already (a retry, say). What it holds is on disk before it says so: an earlier boot that couldn't
		// write it failed, and a restart mustn't bring back the egress before it.
		if s.unsaved {
			if err := s.saveMeta(); err != nil {
				return proto.SandboxInfo{}, err
			}
		}
		return m.info(s), nil
	}
	t := timings{}
	began := time.Now()
	if p.Egress != nil {
		s.meta.Egress = p.Egress
		s.unsaved = true
	}
	source, err := m.load(ctx, s, t)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	s.meta.State = proto.StateRunning
	s.meta.Error = ""
	if err := s.saveMeta(); err != nil {
		return proto.SandboxInfo{}, err
	}
	t["total"] = float64(time.Since(began).Microseconds()) / 1000
	info := m.info(s)
	info.Timings, info.Source = t, source
	m.emit(s)
	return info, nil
}

func (m *Manager) Fork(ctx context.Context, p proto.ForkParams) (proto.SandboxInfo, error) {
	src, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	began := time.Now()
	src.mu.Lock()
	snapID := p.SnapshotID
	if snapID == "" {
		snapID = "fork-" + p.NewID
	}
	snap := proto.SnapshotInfo{ID: snapID, SandboxID: src.meta.ID, Kind: "auto", CreatedAt: time.Now().UnixMilli(), Tier: Tier}
	err = m.saveSnapshot(src, &snap)
	owner, env, memoryMiB := src.meta.Owner, src.meta.Env, src.meta.MemoryMiB
	if p.Env != nil {
		// The fork's own: its protected placeholders aren't its source's.
		env = p.Env
	}
	eg := p.Egress
	if eg == nil {
		eg = src.meta.Egress
	}
	src.mu.Unlock()
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	m.pruneAuto(src.meta.ID)
	info, err := m.Create(ctx, proto.CreateParams{SandboxID: p.NewID, Tier: Tier, From: snapID, Env: env, Egress: eg, Owner: owner, MemoryMiB: memoryMiB})
	if err != nil {
		return info, err
	}
	t := timings{"total": float64(time.Since(began).Microseconds()) / 1000}
	for k, v := range info.Timings {
		t["clone."+k] = v
	}
	info.Timings, info.Source = t, "fork"
	return info, nil
}

func (m *Manager) Delete(_ context.Context, id string) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	m.autoMu.Lock()
	for _, snap := range m.snapshotsOf(id) {
		if snap.Kind == "auto" {
			_ = os.RemoveAll(m.snapshotDir(snap.ID))
		}
	}
	m.autoMu.Unlock()
	if err := os.RemoveAll(s.dir); err != nil {
		return err
	}
	m.mu.Lock()
	delete(m.sandboxes, id)
	m.mu.Unlock()
	s.meta.State = proto.StateDeleted
	m.emit(s)
	return nil
}

func (m *Manager) Get(id string) (proto.SandboxInfo, error) {
	s, err := m.get(id)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return m.info(s), nil
}

// List is every sandbox of the tier; one an operation holds is answered as it was last seen, not waited for (as the
// microVM tier's).
func (m *Manager) List() []proto.SandboxInfo {
	m.mu.Lock()
	list := make([]*sandbox, 0, len(m.sandboxes))
	for _, s := range m.sandboxes {
		list = append(list, s)
	}
	m.mu.Unlock()
	out := make([]proto.SandboxInfo, 0, len(list))
	for _, s := range list {
		if !s.mu.TryLock() {
			if seen := s.seen.Load(); seen != nil {
				out = append(out, *seen)
				continue
			}
			s.mu.Lock()
		}
		out = append(out, m.info(s))
		s.mu.Unlock()
	}
	return out
}

func (m *Manager) Usage() (memoryMiB int64, running int, stopped int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, s := range m.sandboxes {
		switch s.meta.State {
		case proto.StateRunning:
			running++
		case proto.StateStopped:
			stopped++
		}
	}
	memoryMiB = int64(len(m.runtimes)) * int64(m.cfg.MemoryMiB)
	return
}

// Exec runs a command line in the sandbox's shell (just-bash) over its files, and keeps the files it leaves.
func (m *Manager) Exec(ctx context.Context, p proto.ExecParams, onOutput func(stdout, stderr string)) (proto.ExecResult, error) {
	if p.Detached {
		return proto.ExecResult{}, unsupported("a detached command")
	}
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.ExecResult{}, err
	}
	s.exec.Lock()
	defer s.exec.Unlock()
	s.mu.Lock()
	state, owner, frozen, memoryMiB := s.meta.State, s.meta.Owner, s.meta.Frozen, s.meta.memoryLimit()
	env := map[string]string{}
	for k, v := range s.meta.Env {
		env[k] = v
	}
	s.mu.Unlock()
	if frozen != "" {
		return proto.ExecResult{}, beingUpgraded(p.SandboxID)
	}
	if state != proto.StateRunning {
		return proto.ExecResult{}, conflict("sandbox %s is %s, not running", p.SandboxID, state)
	}
	command := p.Command
	if command == "" && len(p.Argv) > 0 {
		quoted := make([]string, len(p.Argv))
		for i, a := range p.Argv {
			quoted[i] = "'" + strings.ReplaceAll(a, "'", `'\''`) + "'"
		}
		command = strings.Join(quoted, " ")
	}
	if p.Stdin != "" {
		return proto.ExecResult{}, unsupported("stdin")
	}
	manifest, err := readManifest(filepath.Join(s.dir, "manifest.json"))
	if err != nil {
		return proto.ExecResult{}, err
	}
	r, _, err := m.runtimeFor(ctx, owner)
	if err != nil {
		return proto.ExecResult{}, err
	}
	for k, v := range p.Env {
		env[k] = v
	}
	timeout := time.Duration(p.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	started := time.Now()
	var res struct {
		ExitCode int      `json:"exitCode"`
		Stdout   string   `json:"stdout"`
		Stderr   string   `json:"stderr"`
		Manifest Manifest `json:"manifest"`
		Changed  []string `json:"changed"`
		// From a runtime that says (the deno_core one): what the command needed a microVM for, and why it stopped it.
		NeedsMicrovm *proto.NeedsMicrovm `json:"needsMicrovm,omitempty"`
		Terminated   string              `json:"terminated,omitempty"`
	}
	cwd := p.Cwd
	if strings.HasPrefix(cwd, "/workspace") {
		cwd = strings.TrimPrefix(strings.TrimPrefix(cwd, "/workspace"), "/")
	}
	done := s.markBusy()
	// memoryMiB as on /load: the runtime drops an idle session (idle expiry, eviction at its cap, /reseed) and this
	// /exec makes it again, with the runtime's default unless it's told the sandbox's.
	err = r.call(callCtx, "/exec", map[string]any{"sandboxId": p.SandboxID, "command": command, "cwd": cwd, "env": env, "manifest": manifest, "timeoutMs": timeout.Milliseconds(), "memoryMiB": memoryMiB}, &res)
	done()
	if errors.Is(callCtx.Err(), context.DeadlineExceeded) {
		return proto.ExecResult{ExitCode: 124, TimedOut: true, DurationMs: time.Since(started).Milliseconds()}, nil
	}
	if err != nil {
		return proto.ExecResult{}, err
	}
	if res.Manifest != nil {
		s.mu.Lock()
		err := writeJSONFile(filepath.Join(s.dir, "manifest.json"), res.Manifest)
		s.mu.Unlock()
		if err != nil {
			return proto.ExecResult{}, err
		}
	}
	if onOutput != nil {
		onOutput(res.Stdout, res.Stderr)
	}
	out := proto.ExecResult{ExitCode: res.ExitCode, Stdout: res.Stdout, Stderr: res.Stderr, DurationMs: time.Since(started).Milliseconds(), NeedsMicrovm: res.NeedsMicrovm}
	if out.NeedsMicrovm == nil {
		// A runtime that doesn't say (workerd's): read from its shell's answer.
		out.NeedsMicrovm = needsMicrovm(res.ExitCode, res.Stderr)
	}
	switch res.Terminated {
	case "cpu", "memory", "wall":
		out.Terminated = res.Terminated
	}
	return out, nil
}

// --- files ----------------------------------------------------------------------------------------------------------

// relPath turns an absolute or relative path into a manifest key (relative to /workspace), or false if it leaves it.
func relPath(p string) (string, bool) {
	if !strings.HasPrefix(p, "/") {
		p = "/workspace/" + p
	}
	p = path.Clean(p)
	if p == "/workspace" {
		return "", true
	}
	if !strings.HasPrefix(p, "/workspace/") {
		return "", false
	}
	return strings.TrimPrefix(p, "/workspace/"), true
}

func (m *Manager) withManifest(id string, write bool, fn func(s *sandbox, man Manifest) error) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	if write {
		// Not between a command's read of the manifest and its write.
		s.exec.Lock()
		defer s.exec.Unlock()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if write && s.meta.Frozen != "" {
		return beingUpgraded(id)
	}
	man, err := s.manifest(write)
	if err != nil {
		return err
	}
	if err := fn(s, man); err != nil {
		return err
	}
	if write {
		return writeJSONFile(filepath.Join(s.dir, "manifest.json"), man)
	}
	return nil
}

func badPath(p string) error {
	return &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("%s is outside /workspace, an isolate's only files", p)}
}

func (m *Manager) readFrom(account string, man Manifest, p string) ([]byte, uint32, error) {
	key, ok := relPath(p)
	if !ok {
		return nil, 0, badPath(p)
	}
	e, ok := man[key]
	if !ok || e.Kind != "file" {
		return nil, 0, &proto.Error{Code: proto.ErrNotFound, Message: "no file " + p}
	}
	data, err := m.readBlob(account, e.SHA)
	return data, e.Mode, err
}

func (m *Manager) ReadFile(_ context.Context, p proto.FileParams) ([]byte, uint32, int64, error) {
	var data []byte
	var mode uint32
	err := m.withManifest(p.SandboxID, false, func(s *sandbox, man Manifest) error {
		var err error
		data, mode, err = m.readFrom(s.meta.Owner, man, p.Path)
		return err
	})
	if err != nil {
		return nil, 0, 0, err
	}
	size := int64(len(data))
	if p.Length > 0 {
		// An isolate's files are blobs it keeps whole: the range is cut from one.
		start := min(p.Offset, size)
		data = data[start:min(start+p.Length, size)]
	}
	return data, mode, size, nil
}

func (m *Manager) WriteFile(_ context.Context, p proto.FileParams, data []byte) error {
	return m.withManifest(p.SandboxID, true, func(s *sandbox, man Manifest) error {
		key, ok := relPath(p.Path)
		if !ok || key == "" {
			return badPath(p.Path)
		}
		sha, err := m.putBlob(s.meta.Owner, data)
		if err != nil {
			return err
		}
		mode := p.Mode
		if mode == 0 {
			mode = 0o644
		}
		man[key] = Entry{Kind: "file", SHA: sha, Size: int64(len(data)), Mode: mode}
		for dir := path.Dir(key); dir != "." && dir != "/"; dir = path.Dir(dir) {
			if _, ok := man[dir]; !ok {
				man[dir] = Entry{Kind: "dir"}
			}
		}
		return nil
	})
}

func (m *Manager) DeleteFile(_ context.Context, p proto.FileParams) error {
	return m.withManifest(p.SandboxID, true, func(_ *sandbox, man Manifest) error {
		key, ok := relPath(p.Path)
		if !ok || key == "" {
			return badPath(p.Path)
		}
		e, ok := man[key]
		if !ok {
			return &proto.Error{Code: proto.ErrNotFound, Message: "no file " + p.Path}
		}
		if e.Kind == "dir" && !p.Recursive {
			for k := range man {
				if strings.HasPrefix(k, key+"/") {
					return &proto.Error{Code: proto.ErrConflict, Message: p.Path + " is a directory that isn't empty"}
				}
			}
		}
		delete(man, key)
		for k := range man {
			if strings.HasPrefix(k, key+"/") {
				delete(man, k)
			}
		}
		return nil
	})
}

func listManifest(man Manifest, p string) ([]proto.FileEntry, error) {
	key, ok := relPath(p)
	if !ok {
		return nil, badPath(p)
	}
	if key != "" {
		if e, ok := man[key]; !ok || e.Kind != "dir" {
			return nil, &proto.Error{Code: proto.ErrNotFound, Message: "no directory " + p}
		}
	}
	prefix := key
	if prefix != "" {
		prefix += "/"
	}
	out := []proto.FileEntry{}
	for k, e := range man {
		if !strings.HasPrefix(k, prefix) || strings.Contains(k[len(prefix):], "/") || k == key {
			continue
		}
		entry := proto.FileEntry{Name: k[len(prefix):], Path: "/workspace/" + k, Type: e.Kind, Size: e.Size, Mode: e.Mode, Target: e.Target}
		if e.Kind == "symlink" {
			entry.Type = "symlink"
		}
		out = append(out, entry)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

func (m *Manager) ListFiles(_ context.Context, p proto.FileParams) ([]proto.FileEntry, error) {
	var out []proto.FileEntry
	err := m.withManifest(p.SandboxID, false, func(_ *sandbox, man Manifest) error {
		var err error
		out, err = listManifest(man, p.Path)
		return err
	})
	return out, err
}

func (m *Manager) DialPort(context.Context, string, int) (net.Conn, error) {
	return nil, unsupported("a port")
}

// --- snapshots ------------------------------------------------------------------------------------------------------

type snapshotMeta struct {
	proto.SnapshotInfo
	Owner string `json:"owner"`
}

func (m *Manager) snapshotDir(id string) string { return filepath.Join(m.cfg.Root, "snapshots", id) }

func (m *Manager) readSnapshot(id string) (snapshotMeta, error) {
	if !validID(id) {
		return snapshotMeta{}, &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	raw, err := os.ReadFile(filepath.Join(m.snapshotDir(id), "meta.json"))
	if err != nil {
		return snapshotMeta{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no snapshot %s on this host", id)}
	}
	var out snapshotMeta
	return out, json.Unmarshal(raw, &out)
}

// saveSnapshot copies a sandbox's manifest. Called with s.mu held.
func (m *Manager) saveSnapshot(s *sandbox, snap *proto.SnapshotInfo) error {
	if !validID(snap.ID) {
		return &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	dir := m.snapshotDir(snap.ID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	man, err := readManifest(filepath.Join(s.dir, "manifest.json"))
	if err != nil {
		return err
	}
	for _, e := range man {
		snap.SizeBytes += e.Size
	}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), man); err != nil {
		return err
	}
	return writeJSONFile(filepath.Join(dir, "meta.json"), snapshotMeta{SnapshotInfo: *snap, Owner: s.meta.Owner})
}

func (m *Manager) snapshotsOf(sandboxID string) []snapshotMeta {
	entries, _ := os.ReadDir(filepath.Join(m.cfg.Root, "snapshots"))
	var out []snapshotMeta
	for _, e := range entries {
		snap, err := m.readSnapshot(e.Name())
		if err == nil && (sandboxID == "" || snap.SandboxID == sandboxID) {
			out = append(out, snap)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

func (m *Manager) pruneAuto(sandboxID string) {
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	auto := 0
	for _, snap := range m.snapshotsOf(sandboxID) {
		if snap.Kind != "auto" {
			continue
		}
		auto++
		if auto > m.cfg.AutoSnapshots {
			_ = os.RemoveAll(m.snapshotDir(snap.ID))
		}
	}
}

func (m *Manager) Snapshots(sandboxID string) []proto.SnapshotInfo {
	var out []proto.SnapshotInfo
	for _, snap := range m.snapshotsOf(sandboxID) {
		out = append(out, snap.SnapshotInfo)
	}
	return out
}

func (m *Manager) SaveSnapshot(_ context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: s.meta.ID, Kind: "saved", Name: p.Name, CreatedAt: time.Now().UnixMilli(), Tier: Tier}
	return snap, m.saveSnapshot(s, &snap)
}

// KeepSnapshot makes p.SnapshotID a saved snapshot of what p.From holds (snapshot.keep): its manifest copied, the blobs
// being the account's, so pruneAuto and a sandbox's delete, which only remove automatic snapshots, leave it. Held
// against those removals (autoMu), so p.From isn't removed while it is read.
func (m *Manager) KeepSnapshot(_ context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	if !validID(p.SnapshotID) {
		return proto.SnapshotInfo{}, &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	src, err := m.readSnapshot(p.From)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	// A snapshot without its manifest has lost its files: not an empty workspace (as a sandbox's missing one is).
	manifest := filepath.Join(m.snapshotDir(p.From), "manifest.json")
	if _, err := os.Stat(manifest); err != nil {
		return proto.SnapshotInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("snapshot %s has no files on this host", p.From)}
	}
	man, err := readManifest(manifest)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	dir := m.snapshotDir(p.SnapshotID)
	if _, err := os.Lstat(dir); err == nil {
		return proto.SnapshotInfo{}, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("snapshot %s already exists on this host", p.SnapshotID)}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return proto.SnapshotInfo{}, err
	}
	// Its own save time, and its source's state's time (TakenAt).
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: src.SandboxID, Kind: "saved", Name: p.Name, CreatedAt: time.Now().UnixMilli(), TakenAt: src.TakenAtOrCreated(), SizeBytes: src.SizeBytes, Base: src.Base, Tier: Tier}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), man); err != nil {
		os.RemoveAll(dir)
		return proto.SnapshotInfo{}, err
	}
	if err := writeJSONFile(filepath.Join(dir, "meta.json"), snapshotMeta{SnapshotInfo: snap, Owner: src.Owner}); err != nil {
		os.RemoveAll(dir)
		return proto.SnapshotInfo{}, err
	}
	return snap, nil
}

// snapshotManifest reads what a snapshot of owner's holds, for a sandbox made from it. Held against the snapshot's
// removal (autoMu: a delete, or pruneAuto after its sandbox's next stop), so its record and its manifest are read as
// one; and a snapshot whose manifest is gone has lost its files, which is an error, not an empty workspace.
func (m *Manager) snapshotManifest(id, owner string) (Manifest, error) {
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	snap, err := m.readSnapshot(id)
	if err != nil {
		return nil, err
	}
	if snap.Owner != owner {
		return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no snapshot %s for this account", id)}
	}
	path := filepath.Join(m.snapshotDir(id), "manifest.json")
	if _, err := os.Stat(path); err != nil {
		return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("snapshot %s has no files on this host", id)}
	}
	return readManifest(path)
}

func (m *Manager) DeleteSnapshot(id string) error {
	if _, err := m.readSnapshot(id); err != nil {
		return err
	}
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	return os.RemoveAll(m.snapshotDir(id))
}

// HasSnapshot says whether a snapshot is this tier's.
func (m *Manager) HasSnapshot(id string) bool {
	_, err := m.readSnapshot(id)
	return err == nil
}

// SnapshotFiles lists a directory of a snapshot, for the console's file browser.
func (m *Manager) SnapshotFiles(id, p string) ([]proto.FileEntry, error) {
	if _, err := m.readSnapshot(id); err != nil {
		return nil, err
	}
	man, err := readManifest(filepath.Join(m.snapshotDir(id), "manifest.json"))
	if err != nil {
		return nil, err
	}
	if p == "" || p == "/" {
		p = "/workspace"
	}
	return listManifest(man, p)
}

// SnapshotRead reads a file of a snapshot.
func (m *Manager) SnapshotRead(id, p string) ([]byte, error) {
	snap, err := m.readSnapshot(id)
	if err != nil {
		return nil, err
	}
	man, err := readManifest(filepath.Join(m.snapshotDir(id), "manifest.json"))
	if err != nil {
		return nil, err
	}
	data, _, err := m.readFrom(snap.Owner, man, p)
	return data, err
}

func (m *Manager) Close() {
	if !m.closed.CompareAndSwap(false, true) {
		return
	}
	close(m.stopReap)
	m.mu.Lock()
	rts := m.runtimes
	m.runtimes = map[string]*runtime{}
	m.mu.Unlock()
	for _, r := range rts {
		r.close()
	}
}

// EgressOf answers a sandbox's egress as it keeps it in meta.json.
func (m *Manager) EgressOf(id string) (*proto.Egress, error) {
	s, err := m.get(id)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meta.Egress == nil {
		return nil, nil
	}
	e := *s.meta.Egress
	return &e, nil
}

// SetEnv replaces a sandbox's env, which its next command and a fork with none of its own take.
func (m *Manager) SetEnv(id string, env map[string]string) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.meta.Env = nil
	if len(env) > 0 {
		s.meta.Env = maps.Clone(env)
	}
	return s.saveMeta()
}

// SetEgress replaces a sandbox's egress; the runtime's next request for it sees it.
func (m *Manager) SetEgress(id string, e *proto.Egress) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.meta.Egress = e
	return s.saveMeta()
}
