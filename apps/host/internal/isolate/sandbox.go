package isolate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

type meta struct {
	ID    string `json:"id"`
	Owner string `json:"owner"`
	// Admission is the placement it was made for (proto.CreateParams.Admission).
	Admission string            `json:"admission,omitempty"`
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
	// UpgradesOver are the upgrades Kantel has said are over (Thaw), newest last: none holds the sandbox again, as a
	// freeze sent before its thaw may come after it, with no gateway left to thaw it. Never changed in place.
	UpgradesOver []string `json:"upgradesOver,omitempty"`
	// SetUpFences are the fences taken of its environment set-ups' files (TakeSetUpFence). Never changed in place.
	SetUpFences proto.SetUpFences `json:"setUpFences,omitempty"`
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

type sandbox struct {
	mu   sync.Mutex
	meta meta
	dir  string
	// exec runs one command at a time (each takes the manifest the last one left). Held without mu, so the
	// command's egress can look the sandbox up meanwhile.
	exec sync.Mutex
	// run is the sandbox's run: endRun cancels it, with why, as the sandbox stops or is deleted. Each command and file
	// write takes it before it waits for its turn (exec), and leaves the manifest alone once it has ended: checked
	// under mu, which the stop holds, so nothing given to one run lands after its snapshot, or in the next run. Under
	// mu; nil until something asks for it (currentRun).
	run    context.Context
	endRun context.CancelCauseFunc
	// unsaved: meta differs from meta.json (a write failed). A call that would otherwise change nothing, a retried
	// start, writes it before it answers.
	unsaved bool
	// busy is the time the sandbox's commands have run in its runtime so far, and busySince when the one running now
	// began (zero when none is), for the host's usage samples (usage.go). Under mu.
	busy      time.Duration
	busySince time.Time
	// man is the sandbox's parsed manifest, read once from manifest.json and replaced only after a durable write.
	// manRaw is its compact JSON encoding kept beside it for /exec (populated from each writeManifestFile call or
	// lazily on /exec, and cleared whenever man is rewritten without raw bytes or dropped). Immutable once stored, so
	// readers share both without copying and a failed write leaves them untouched. Nil while stopped (keepWithRaw). Under mu.
	man    Manifest
	manRaw json.RawMessage
	// children are man's names by the directory they are in, while an upgrade holds the sandbox still and lists every one
	// (listed). Immutable once stored. Under mu.
	children map[string][]string
	// seen is what info last answered, or its start: what a List says of one an operation holds.
	seen atomic.Pointer[proto.SandboxInfo]
	// frozenBy is meta.Frozen, nil as "", for who looks without waiting for mu (FrozenBy). Set with it (freeze).
	frozenBy atomic.Pointer[string]
	// rules is the built egress.Rules for meta.Egress (reused across requests so the proxy keeps its ways);
	// egressGen increments whenever meta.Egress changes or the sandbox stops. Under mu.
	rules      egress.Rules
	rulesBuilt bool
	egressGen  uint64
}

// currentRun is the sandbox's run, for a command or write given to it now.
func (s *sandbox) currentRun() context.Context {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.run == nil {
		s.run, s.endRun = context.WithCancelCause(context.Background())
	}
	return s.run
}

// endCommands ends the sandbox's run (how: "stopped"): the command in its runtime, and those waiting. Under mu.
func (s *sandbox) endCommands(how string) {
	if s.run != nil {
		s.endRun(fmt.Errorf("sandbox %s was %s before this ended", s.meta.ID, how))
		s.run = nil
	}
}

// saveMeta writes the sandbox's meta.json, noting whether it is behind meta. Held under mu.
func (s *sandbox) saveMeta() error {
	err := writeJSONFile(filepath.Join(s.dir, "meta.json"), s.meta)
	s.unsaved = err != nil
	return err
}

// Unread is why what the host has of sandbox id isn't known, where it has a record of one that isn't among the tier's: it
// couldn't be read as the host started, and is taken on only as it starts again, put right since or not. Nil where the tier
// has the sandbox, and where there is nothing of it.
func (m *Manager) Unread(id string) error {
	if !validID(id) || m.Has(id) {
		return nil
	}
	if _, err := os.Lstat(filepath.Join(m.cfg.Root, "sandboxes", id, "meta.json")); errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return conflict("this host has a sandbox %s whose record can't be read, or couldn't as the host started: it is kept for an operator, and kantel-host's log says why", id)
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

func (m *Manager) info(s *sandbox) proto.SandboxInfo {
	info := proto.SandboxInfo{ID: s.meta.ID, Admission: s.meta.Admission, Tier: Tier, Size: "isolate", State: s.meta.State, Error: s.meta.Error, CreatedAt: s.meta.CreatedAt, Owner: s.meta.Owner, Isolate: m.RuntimeInfo()}
	seen := info
	s.seen.Store(&seen)
	return info
}

// stateNow is the sandbox's state; of one an operation holds, as it was last seen (List), not waited for, so a caller may
// hold the manager's lock.
func (s *sandbox) stateNow() string {
	if s.mu.TryLock() {
		defer s.mu.Unlock()
		return s.meta.State
	}
	if seen := s.seen.Load(); seen != nil {
		return seen.State
	}
	return ""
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
	s := &sandbox{dir: dir, meta: meta{ID: p.SandboxID, Owner: p.Owner, Admission: p.Admission, State: proto.StateStarting, CreatedAt: time.Now().UnixMilli(), Env: p.Env, Egress: p.Egress, MemoryMiB: memoryMiB}}
	m.info(s)
	// It would be made over that one's files.
	if err := m.Unread(p.SandboxID); err != nil {
		return proto.SandboxInfo{}, err
	}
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
	manifest, manifestRaw, err := m.firstManifest(dir, p)
	if err != nil {
		return fail(err)
	}
	s.keepWithRaw(manifest, manifestRaw)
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

// firstManifest writes a new sandbox's manifest in dir: its snapshot's (p.From), or one of no files.
func (m *Manager) firstManifest(dir string, p proto.CreateParams) (Manifest, json.RawMessage, error) {
	defer m.uses.begin()()
	man := Manifest{}
	if p.From != "" {
		var err error
		if man, err = m.snapshotManifest(p.From, p.Owner); err != nil {
			return nil, nil, err
		}
	}
	raw, err := writeManifestFile(filepath.Join(dir, "manifest.json"), man)
	return man, raw, err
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

type timings map[string]float64

func (t timings) step(name string, since *time.Time) {
	now := time.Now()
	t[name] = float64(now.Sub(*since).Microseconds()) / 1000
	*since = now
}

func (m *Manager) Stop(ctx context.Context, p proto.StopParams) (_ proto.SnapshotInfo, err error) {
	if p.Memory != nil && *p.Memory {
		return proto.SnapshotInfo{}, unsupported("keeping memory")
	}
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Whatever fails, one that no longer runs is said not to.
	defer func() {
		if err != nil && s.meta.State == proto.StateStopped {
			err = &proto.StoppedError{Err: err}
		}
	}()
	if s.meta.State != proto.StateRunning {
		return proto.SnapshotInfo{}, conflict("sandbox %s is %s, not running", s.meta.ID, s.meta.State)
	}
	s.meta.State = proto.StateStopped
	s.rulesBuilt = false
	s.egressGen++
	s.endCommands("stopped")
	// Once its snapshot is taken.
	defer func() { s.dropManifest() }()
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
	// One that runs already (a recovery, which resets a microVM) takes them too.
	if p.Egress != nil {
		s.meta.Egress = p.Egress
		s.rulesBuilt = false
		s.egressGen++
		s.unsaved = true
	}
	if p.Env != nil {
		s.takeEnv(p.Env)
		s.unsaved = true
	}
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
	src.mu.Unlock()
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	m.pruneAuto(src.meta.ID)
	info, err := m.Create(ctx, proto.CreateParams{SandboxID: p.NewID, Admission: p.Admission, Tier: Tier, From: snapID, Env: env, Egress: p.Egress, Owner: owner, MemoryMiB: memoryMiB})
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
	s.endCommands("deleted")
	// One that can't be read only leaves its files for a later collection.
	man, _ := s.manifest()
	var size int64
	for _, e := range man {
		size += e.Size
	}
	m.autoMu.Lock()
	for _, snap := range m.snapshotsOf(id) {
		if snap.Kind == "auto" {
			size += snap.SizeBytes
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
	m.deleted(size)
	return nil
}

// Has is whether the tier has a sandbox, without waiting for what is being done to it.
func (m *Manager) Has(id string) bool {
	_, err := m.get(id)
	return err == nil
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
		switch s.stateNow() {
		case proto.StateRunning:
			running++
		case proto.StateStopped:
			stopped++
		}
	}
	memoryMiB = int64(len(m.runtimes))*int64(m.cfg.MemoryMiB) + m.ending.MemoryMiB()
	return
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
	s.takeEnv(env)
	return s.saveMeta()
}

// SetUpFence is the fence kept of a sandbox's path, zero for none.
func (m *Manager) SetUpFence(id, path string) proto.SetUpFence {
	s, err := m.get(id)
	if err != nil {
		return proto.SetUpFence{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.meta.SetUpFences[path]
}

// TakeSetUpFence keeps taken as the fence of a sandbox's path in meta.json, and lets go of those taken before since.
func (m *Manager) TakeSetUpFence(id, path string, taken proto.SetUpFence, since int64) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.meta.SetUpFences = s.meta.SetUpFences.With(path, taken, since)
	return s.saveMeta()
}

// takeEnv has the isolate keep env in place of the one it has, once its meta is saved. Called with s.mu held.
func (s *sandbox) takeEnv(env map[string]string) {
	s.meta.Env = nil
	if len(env) > 0 {
		s.meta.Env = maps.Clone(env)
	}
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
	s.rulesBuilt = false
	s.egressGen++
	return s.saveMeta()
}
