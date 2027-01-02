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
	"sync"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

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
	// ending has its VM, or its native process, from when that was killed until it has gone (Manager.ending).
	ending *fc.Ending
	// cleanup undoes what a native start set up beyond dir, once its process has gone: its cgroup and its uid (native.go).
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

// close ends the runtime. What it had (its directory, its cgroup and its uid) is given up once its process has gone: before
// close answers, unless that takes longer than fc.KilledExit.
func (r *runtime) close() {
	worksIn := filepath.Join(r.dir, "vm")
	if r.machine != nil {
		r.machine.Kill()
	}
	if r.guest != nil {
		r.guest.Close()
	}
	if r.proc != nil {
		worksIn = r.dir
		r.ending.KillRuntime(worksIn, r.proc, r.done)
	}
	for _, l := range r.lns {
		l.Close()
	}
	remove := func() {
		_ = os.RemoveAll(r.dir)
		for i := len(r.cleanup) - 1; i >= 0; i-- {
			r.cleanup[i]()
		}
	}
	if !r.ending.Follow(worksIn, remove) {
		remove()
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

// What an answer of the runtime may take. One past it is an error, as is one cut short: a runtime is its account's, and may
// be broken or taken over, and the host holds an answer in memory as it reads it.
const (
	// maxExecAnswer is for /exec's: the command's output (at most 64 MiB, a message's to Kantel), the files it leaves, whose
	// list the runtime takes back with the next command (at most 128 MiB, server.rs's DefaultBodyLimit), and which changed.
	maxExecAnswer = 256 << 20
	// maxAnswer is for every other, and any error, which have a few numbers and names.
	maxAnswer = 64 << 10
)

// ask sends the runtime a request and answers the status and the whole body of its answer.
func (r *runtime) ask(ctx context.Context, method, path string, body []byte) (status int, answer []byte, err error) {
	req, err := http.NewRequestWithContext(ctx, method, "http://isolate"+path, bytes.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	if method == http.MethodPost {
		req.Header.Set("content-type", "application/json")
	}
	res, err := r.client.Do(req)
	if err != nil {
		return 0, nil, fmt.Errorf("isolate runtime %s: %w", path, err)
	}
	defer res.Body.Close()
	most := int64(maxAnswer)
	if path == "/exec" && res.StatusCode < 300 {
		most = maxExecAnswer
	}
	answer, err = io.ReadAll(io.LimitReader(res.Body, most+1))
	if err != nil {
		return 0, nil, fmt.Errorf("isolate runtime %s: its answer broke off: %w", path, err)
	}
	if int64(len(answer)) > most {
		return 0, nil, fmt.Errorf("isolate runtime %s: its answer is larger than the %d KiB it may be", path, most>>10)
	}
	return res.StatusCode, answer, nil
}

// call POSTs to the isolate runtime. Its answer is JSON, kept in out unless that is nil.
func (r *runtime) call(ctx context.Context, path string, body any, out any) error {
	raw, _ := json.Marshal(body)
	status, answer, err := r.ask(ctx, http.MethodPost, path, raw)
	if err != nil {
		return err
	}
	if status >= 300 {
		var e struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(answer, &e)
		return fmt.Errorf("isolate runtime %s: %d %s", path, status, e.Error)
	}
	if out == nil {
		out = &json.RawMessage{}
	}
	if err := json.Unmarshal(answer, out); err != nil {
		return fmt.Errorf("isolate runtime %s: its answer isn't whole: %w", path, err)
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

// legacy says the runtime is workerd's isolate worker, from before kantel-isolate: its /healthz names no runtime. It
// has no /reseed, and answers any POST without a sandboxId 400 before it looks at the path, so the host doesn't ask.
func (h health) legacy() bool { return h.Runtime == "" }

func (r *runtime) health(ctx context.Context) (health, error) {
	status, answer, err := r.ask(ctx, http.MethodGet, "/healthz", nil)
	if err != nil {
		return health{}, err
	}
	if status != http.StatusOK {
		return health{}, fmt.Errorf("isolate runtime /healthz: %d", status)
	}
	var out health
	return out, json.Unmarshal(answer, &out)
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
	r := &runtime{dir: dir, ending: m.ending}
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

func (m *Manager) listen(r *runtime, network, address string) (net.Listener, error) {
	l, err := net.Listen(network, address)
	if err != nil {
		return nil, err
	}
	r.lns = append(r.lns, l)
	return l, nil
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
			if state != proto.StateRunning || owner != r.owner() {
				s.mu.Unlock()
				return egress.Rules{}, false
			}
			if s.rulesBuilt {
				rules := s.rules
				s.mu.Unlock()
				return rules, true
			}
			gen := s.egressGen
			s.mu.Unlock()
			rules := m.cfg.Rules(id, owner, eg)
			s.mu.Lock()
			if s.egressGen == gen && s.meta.State == proto.StateRunning {
				s.rules, s.rulesBuilt = rules, true
			}
			s.mu.Unlock()
			return rules, true
		})
	}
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

// closeRuntimes ends every account's runtime.
func (m *Manager) closeRuntimes() {
	m.mu.Lock()
	rts := m.runtimes
	m.runtimes = map[string]*runtime{}
	m.mu.Unlock()
	for _, r := range rts {
		r.close()
	}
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
			if s.stateNow() == proto.StateRunning {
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
