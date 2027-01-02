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
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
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
	// uses is what a collection of blobs must leave (collect.go), and largeDeletes asks for one soon.
	uses         blobUses
	largeDeletes chan struct{}
	// runtimeInfo is what the runtime last said it is (its /healthz), nil until one has answered (or, for the VM
	// runtime, until a template made from these images is found on disk with its record).
	runtimeInfo atomic.Pointer[proto.IsolateRuntime]
	// prepared is closed once Prepare has run (or failed).
	prepared    chan struct{}
	prepareOnce sync.Once
	// noReseed logs, once, a runtime without /reseed.
	noReseed sync.Once
	// native is what the native runtime alone keeps (native.go).
	native nativeState
	// ending are the runtimes killed whose processes haven't gone, VMs and native ones, whose memory is still theirs (Usage).
	ending *fc.Ending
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
	made, _ := os.ReadDir(filepath.Join(root, makingDir))
	for _, e := range made {
		_ = os.RemoveAll(filepath.Join(root, makingDir, e.Name()))
	}
	if cfg.Runtime == "native" {
		nativeDefaults(&cfg)
	}
	ending := fc.NewEnding(cfg.Log.With("tier", Tier))
	if err := endRuntimes(cfg, ending); err != nil {
		return nil, err
	}
	removeUnrecorded(root, cfg.Log)
	if cfg.Runtime == "native" {
		if err := makeRunDir(cfg.RunDir); err != nil {
			return nil, err
		}
	}
	m := &Manager{cfg: cfg, log: cfg.Log.With("tier", Tier), sandboxes: map[string]*sandbox{}, runtimes: map[string]*runtime{}, stopReap: make(chan struct{}), largeDeletes: make(chan struct{}, 1), prepared: make(chan struct{}), ending: ending}
	m.loadRuntimeInfo()
	// One it can't list isn't one with no sandboxes.
	sbs, err := os.ReadDir(filepath.Join(root, "sandboxes"))
	if err != nil {
		return nil, err
	}
	for _, e := range sbs {
		dir := filepath.Join(root, "sandboxes", e.Name())
		// A file is none. What can't be looked at may be one, and is said below.
		if info, err := os.Stat(dir); err == nil && !info.IsDir() {
			continue
		}
		rec, err := readRecord(dir)
		if err != nil {
			m.log.Warn("a record that can't be read; leaving its directory for an operator", "dir", dir, "error", err)
			continue
		}
		s := &sandbox{dir: dir, meta: rec}
		s.freeze(s.meta.Frozen)
		// An isolate keeps nothing in memory, so a sandbox that was running is running again: its next command
		// loads it.
		m.info(s)
		m.sandboxes[s.meta.ID] = s
	}
	go m.reap()
	go m.collect()
	return m, nil
}

// endRuntimes ends the runtimes an earlier run of the host left running, as one that didn't stop in order does, VMs and
// native ones, all at once, and removes the directory of each once it has gone: an account's next command starts another.
func endRuntimes(cfg Config, ending *fc.Ending) error {
	vms, err := fc.ReadProcesses(cfg.Root)
	if err != nil {
		return err
	}
	dirs := []string{filepath.Join(cfg.Root, "template.building")}
	entries, _ := os.ReadDir(filepath.Join(cfg.Root, "runtimes"))
	for _, e := range entries {
		dirs = append(dirs, filepath.Join(cfg.Root, "runtimes", e.Name()))
	}
	var natives map[string][]fc.Left
	if cfg.Runtime == "native" {
		var nativeDirs []string
		if natives, nativeDirs, err = leftNative(cfg); err != nil {
			return err
		}
		dirs = append(dirs, nativeDirs...)
	}
	var all sync.WaitGroup
	defer all.Wait()
	for _, l := range vms.Strays() {
		all.Go(func() { ending.End(l.Dir, []fc.Left{l}, func() {}) })
	}
	slices.Sort(dirs)
	for _, dir := range slices.Compact(dirs) {
		vm := filepath.Join(dir, "vm")
		remove := func() {
			_ = os.RemoveAll(dir)
			if cfg.Runtime == "native" && cfg.CgroupRoot != "" {
				endCgroup(filepath.Join(cfg.CgroupRoot, filepath.Base(dir)), cfg.Log)
			}
		}
		all.Go(func() {
			ending.End(vm, vms.In(vm), func() { ending.End(dir, natives[dir], remove) })
		})
	}
	return nil
}

// makingDir is the directory of the tier's root for blobs and snapshots that aren't whole yet, moved to their places once
// they are. What a start finds there, an earlier run left unfinished.
const makingDir = "making"

func (m *Manager) making() (string, error) {
	dir := filepath.Join(m.cfg.Root, makingDir)
	return dir, os.MkdirAll(dir, 0o700)
}

// ownEntry is whether e is a directory the host made: a symlink, a non-directory, or a name no valid ID has isn't the
// host's to remove (matching microvm's startup ownership check). A sandbox or snapshot an operator keeps elsewhere, with a
// link here by its ID, is the host's all the same to load, list and keep the files of.
func ownEntry(e os.DirEntry) bool {
	return e.IsDir() && validID(e.Name())
}

// removeUnrecorded deletes the sandboxes and snapshots with no record, before any is made: an earlier run ended as it
// made one, before its record, the last of it written, or as it deleted one. None was ever answered, or is said to be
// here, so nothing else would delete it, and a collection would keep the files it names for every account. Entries the
// host didn't make (symlinks, non-directories, or non-ID names) are left alone.
func removeUnrecorded(root string, log *slog.Logger) {
	for _, kind := range []string{"sandboxes", "snapshots"} {
		entries, _ := os.ReadDir(filepath.Join(root, kind))
		for _, e := range entries {
			if !ownEntry(e) {
				continue
			}
			dir := filepath.Join(root, kind, e.Name())
			if _, err := os.Lstat(filepath.Join(dir, "meta.json")); !errors.Is(err, fs.ErrNotExist) {
				continue
			}
			if err := os.RemoveAll(dir); err != nil {
				log.Warn("what an earlier run left unfinished isn't deleted", "tier", Tier, "path", dir, "error", err)
				continue
			}
			log.Info("deleted what an earlier run left unfinished", "tier", Tier, "path", dir)
		}
	}
}

// readRecord is the record of the sandbox whose directory is dir, an error where it can't be read or isn't that sandbox's.
func readRecord(dir string) (meta, error) {
	raw, err := os.ReadFile(filepath.Join(dir, "meta.json"))
	if err != nil {
		return meta{}, err
	}
	var rec meta
	if err := json.Unmarshal(raw, &rec); err != nil {
		return meta{}, err
	}
	if rec.ID != filepath.Base(dir) {
		return meta{}, fmt.Errorf("it is the record of %q", rec.ID)
	}
	return rec, nil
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

func (m *Manager) DialPort(context.Context, string, int) (net.Conn, error) {
	return nil, unsupported("a port")
}

func (m *Manager) Close() {
	if !m.closed.CompareAndSwap(false, true) {
		return
	}
	close(m.stopReap)
	// One under way (Prepare), which that ends, is waited for: it writes a template, and may start a runtime. None starts
	// after.
	m.prepareOnce.Do(func() { close(m.prepared) })
	m.closeRuntimes()
}
