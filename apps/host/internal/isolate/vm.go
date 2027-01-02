package isolate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/guestinit"
	"github.com/lleverage-ai/kantel/apps/host/internal/vsock"
)

// templateDir returns the isolate VM's template snapshot, making one (buildTemplate) if there is none for these images.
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
	if err := m.buildTemplate(ctx, dir, fingerprint); err != nil {
		return "", err
	}
	return dir, nil
}

// buildTemplate cold-boots an isolate VM into the template snapshot dir: a VM with kantel-isolate up and Preload
// isolates loaded, paused and snapshotted. Every account's VM is restored from it, so whatever the template's memory
// holds is the same in each until changed: startVM sets the restored VM's clock and reseeds its kernel's random pool
// (SetIdentity) before the host uses it. Called with m.template held.
func (m *Manager) buildTemplate(ctx context.Context, dir, fingerprint string) error {
	start := time.Now()
	building := dir + ".building"
	if m.ending.Has(filepath.Join(building, "vm")) {
		return errors.New("the VM of an earlier template was killed and hasn't gone yet")
	}
	_ = os.RemoveAll(building)
	_ = os.RemoveAll(dir)
	vm := filepath.Join(building, "vm")
	if err := os.MkdirAll(vm, 0o700); err != nil {
		return err
	}
	if err := os.Symlink(m.cfg.Rootfs, filepath.Join(vm, fc.RootfsFile)); err != nil {
		return err
	}
	if err := newDisk(filepath.Join(vm, fc.DiskFile), 1); err != nil {
		return err
	}
	machine, err := fc.Launch(ctx, fc.LaunchConfig{Binary: m.cfg.Firecracker, Dir: vm, Confine: m.cfg.Confine, Ending: m.ending, Images: []string{m.cfg.Kernel}})
	if err != nil {
		return err
	}
	defer machine.Kill()
	if err := machine.Boot(ctx, fc.BootConfig{VCPUs: m.cfg.VCPUs, MemoryMiB: m.cfg.MemoryMiB, Kernel: m.cfg.Kernel, BootArgs: guestinit.ImageBootArgs, GuestCID: 3}); err != nil {
		return err
	}
	client := guest.NewClient(filepath.Join(vm, fc.VsockSocket))
	defer client.Close()
	bootCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	if _, err := client.WaitFor(bootCtx, "isolate"); err != nil {
		return fmt.Errorf("isolate VM boot: %w", err)
	}
	r := &runtime{guest: client, done: machine.Done()}
	r.client = runtimeClient(client)
	h, err := r.waitRuntime(bootCtx)
	if err != nil {
		return err
	}
	if err := r.call(bootCtx, "/warm", map[string]int{"size": m.cfg.Preload}, nil); err != nil {
		return fmt.Errorf("preload isolates: %w", err)
	}
	// The runtime warm before the snapshot: every VM restored from it starts where the snapshot left it, so work the
	// runtime still had in hand (its node and python isolates still loading, its idle collections due) would be
	// done again, at once, in each one's first command.
	if h, err = r.settled(bootCtx, m.cfg.Preload, settleLimit); err != nil {
		return err
	}
	_ = client.Sync(ctx)
	client.Close()
	if err := machine.Pause(ctx); err != nil {
		return err
	}
	if err := machine.Snapshot(ctx, filepath.Join(building, "state"), filepath.Join(building, "mem")); err != nil {
		return err
	}
	if !machine.Kill() {
		return errors.New("the template's VM was killed and hasn't gone yet")
	}
	if err := os.Rename(filepath.Join(vm, fc.DiskFile), filepath.Join(building, fc.DiskFile)); err != nil {
		return err
	}
	_ = os.RemoveAll(vm)
	if err := os.Rename(building, dir); err != nil {
		return err
	}
	raw, _ := json.Marshal(map[string]any{"bootMs": time.Since(start).Milliseconds(), "at": time.Now().UnixMilli()})
	info := h.info()
	m.setRuntimeInfo(info)
	_ = os.WriteFile(filepath.Join(dir, "images"), []byte(fingerprint), 0o600)
	_ = writeJSONFile(m.runtimeFile(), info)
	_ = os.WriteFile(filepath.Join(dir, "ready"), raw, 0o600)
	m.log.Info("isolate VM template ready", "ms", time.Since(start).Milliseconds())
	return nil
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
	// A reflink where the file system can (XFS, btrfs), else a sparse copy in Go.
	srcDisk, dstDisk := filepath.Join(tpl, fc.DiskFile), filepath.Join(vm, fc.DiskFile)
	if fsutil.Reflink(srcDisk, dstDisk) != nil {
		_ = os.Remove(dstDisk)
		if err := fsutil.CopySparse(srcDisk, dstDisk); err != nil {
			return fmt.Errorf("copy %s: %w", fc.DiskFile, err)
		}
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
	machine, err := fc.Launch(ctx, fc.LaunchConfig{Binary: m.cfg.Firecracker, Dir: vm, Confine: m.cfg.Confine, Ending: m.ending, Snapshot: []string{state, mem}})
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

// ResetTemplates forgets the template snapshot and every runtime (a benchmark's cold start).
func (m *Manager) ResetTemplates() {
	m.closeRuntimes()
	m.template.Lock()
	_ = os.RemoveAll(filepath.Join(m.cfg.Root, "template"))
	m.template.Unlock()
}
