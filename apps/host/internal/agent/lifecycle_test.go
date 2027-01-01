package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// lifecycleTier is a microVM tier that keeps each sandbox's egress as microvm keeps it in meta.json, and can fail or
// hold its calls for a test.
type lifecycleTier struct {
	Tier // unimplemented methods panic

	mu      sync.Mutex
	egress  map[string]*proto.Egress
	running map[string]bool
	stopped map[string]bool
	// silent has the guests of its running sandboxes not answer, and booted is the egress of each boot of one.
	silent bool
	booted []*proto.Egress
	execs  []proto.ExecParams
	// failExecs is how many installs fail before they work.
	failExecs int
	// failSetEgress is how many SetEgress calls fail (a meta.json that can't be written).
	failSetEgress int
	// failCreate is how many creates (forks included) fail, leaving nothing.
	failCreate int
	// hold, when set, is waited on inside Create and SetEgress (once each call has started).
	hold    chan struct{}
	inside  atomic.Int32
	maxSeen atomic.Int32
}

func newLifecycleTier() *lifecycleTier {
	return &lifecycleTier{egress: map[string]*proto.Egress{}, running: map[string]bool{}, stopped: map[string]bool{}}
}

func (f *lifecycleTier) enter() func() {
	n := f.inside.Add(1)
	for {
		m := f.maxSeen.Load()
		if n <= m || f.maxSeen.CompareAndSwap(m, n) {
			break
		}
	}
	f.mu.Lock()
	hold := f.hold
	f.mu.Unlock()
	if hold != nil {
		<-hold
	}
	return func() { f.inside.Add(-1) }
}

func (f *lifecycleTier) Create(_ context.Context, p proto.CreateParams) (proto.SandboxInfo, error) {
	defer f.enter()()
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.running[p.SandboxID] {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrConflict, Message: p.SandboxID}
	}
	if f.failCreate > 0 {
		f.failCreate--
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrUnavailable, Message: "no room"}
	}
	f.egress[p.SandboxID] = p.Egress
	f.running[p.SandboxID] = true
	return proto.SandboxInfo{ID: p.SandboxID, Tier: microvm.Tier, State: proto.StateRunning}, nil
}

func (f *lifecycleTier) Fork(ctx context.Context, p proto.ForkParams) (proto.SandboxInfo, error) {
	return f.Create(ctx, proto.CreateParams{SandboxID: p.NewID, Egress: p.Egress})
}

func (f *lifecycleTier) EgressOf(id string) (*proto.Egress, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	e := f.egress[id]
	if e == nil {
		return nil, nil
	}
	c := *e
	return &c, nil
}

func (f *lifecycleTier) Has(id string) bool {
	_, err := f.Get(id)
	return err == nil
}

func (f *lifecycleTier) Get(id string) (proto.SandboxInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case f.running[id]:
		return proto.SandboxInfo{ID: id, Tier: microvm.Tier, State: proto.StateRunning}, nil
	case f.stopped[id]:
		return proto.SandboxInfo{ID: id, Tier: microvm.Tier, State: proto.StateStopped}, nil
	}
	return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: id}
}

func (f *lifecycleTier) List() []proto.SandboxInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []proto.SandboxInfo
	for id := range f.egress {
		out = append(out, proto.SandboxInfo{ID: id, Tier: microvm.Tier})
	}
	return out
}

func (f *lifecycleTier) Stop(_ context.Context, p proto.StopParams) (proto.SnapshotInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.running, p.SandboxID)
	f.stopped[p.SandboxID] = true
	return proto.SnapshotInfo{}, nil
}

// Resume is as both tiers have it: nothing at all when it runs (refused while its guest is silent), unless it is reset;
// otherwise it boots, with the egress given, if any.
func (f *lifecycleTier) Resume(_ context.Context, p proto.ResumeParams, _ bool) (proto.SandboxInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.running[p.SandboxID] && f.silent && !p.Reset {
		return proto.SandboxInfo{}, microvm.ErrNotAnswering
	}
	if !f.running[p.SandboxID] || p.Reset {
		if p.Egress != nil {
			f.egress[p.SandboxID] = p.Egress
		}
		delete(f.stopped, p.SandboxID)
		f.running[p.SandboxID] = true
		f.booted = append(f.booted, f.egress[p.SandboxID])
	}
	return proto.SandboxInfo{ID: p.SandboxID, Tier: microvm.Tier, State: proto.StateRunning}, nil
}

func (f *lifecycleTier) SetEgress(id string, e *proto.Egress) error {
	defer f.enter()()
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failSetEgress > 0 {
		f.failSetEgress--
		return &proto.Error{Code: proto.ErrUnavailable, Message: "meta.json: no space left"}
	}
	f.egress[id] = e
	return nil
}

func (f *lifecycleTier) Exec(_ context.Context, p proto.ExecParams, _ func(string, string)) (proto.ExecResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.execs = append(f.execs, p)
	if f.failExecs > 0 {
		f.failExecs--
		return proto.ExecResult{ExitCode: 1, Stderr: "update-ca-certificates: no space left"}, nil
	}
	return proto.ExecResult{}, nil
}

func (f *lifecycleTier) Delete(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.running, id)
	delete(f.stopped, id)
	delete(f.egress, id)
	return nil
}

func (f *lifecycleTier) execCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.execs)
}

func newLifecycleHost(t *testing.T, tier *lifecycleTier) *Host {
	t.Helper()
	dir := t.TempDir()
	h := &Host{
		cfg: Config{Root: dir, ProxyDataPath: true}, log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		tiers: map[string]Tier{microvm.Tier: tier}, order: []string{microvm.Tier}, bySlot: map[int]egress.Rules{},
		cas: egress.NewCAStore(dir + "/egress-ca"),
	}
	h.secrets = protect.NewStore(h.fetchSecrets)
	return h
}

func call(t *testing.T, h *Host, method string, params any) error {
	t.Helper()
	raw, _ := json.Marshal(params)
	_, err := h.Call(context.Background(), method, raw, nil)
	return err
}

func protectedEgress(version int64, hosts ...string) *proto.Egress {
	return &proto.Egress{Mode: "proxy", Protected: &proto.Protected{Version: version, Intercept: hosts}}
}

// An install that failed is tried again by the next identical update, rather than taken as done; once it has
// worked, identical updates install nothing.
func TestFailedCAInstallIsRetried(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: protectedEgress(1, "api.github.com")}); err != nil {
		t.Fatal(err)
	}
	tier.failExecs = 1
	update := proto.ResumeParams{SandboxID: "sbx_1", Egress: protectedEgress(1, "api.github.com", "uploads.github.com")}
	if err := call(t, h, proto.MethodEgress, update); err == nil {
		t.Fatal("a failed install was reported as done")
	}
	if err := call(t, h, proto.MethodEgress, update); err != nil {
		t.Fatalf("the retry: %v", err)
	}
	ca, _ := h.cas.Get("sbx_1")
	tier.mu.Lock()
	last := tier.execs[len(tier.execs)-1]
	tier.mu.Unlock()
	stdin, _ := base64.StdEncoding.DecodeString(last.Stdin)
	if tier.execCount() != 2 || !strings.Contains(string(stdin), ca.CertPEM()) {
		t.Fatalf("%d installs; the last %q", tier.execCount(), stdin)
	}
	if held, _ := tier.EgressOf("sbx_1"); !h.cas.Holds("sbx_1", held.CACert) {
		t.Fatal("a confirmed install wasn't recorded")
	}
	if err := call(t, h, proto.MethodEgress, update); err != nil || tier.execCount() != 2 {
		t.Fatalf("an unchanged update installed again: %v, %d installs", err, tier.execCount())
	}
	// The record survives a host restart (a new CAStore over the same directory).
	if held, _ := tier.EgressOf("sbx_1"); !egress.NewCAStore(h.cfg.Root+"/egress-ca").Holds("sbx_1", held.CACert) {
		t.Fatal("the install record didn't survive a restart")
	}
}

// A running guest's egress certificates are taken out of it once nothing is intercepted, tried again until that is done,
// whether the host's rules go or only what they intercept; and a sandbox that never had any is asked nothing.
func TestAGuestsCertificatesGoWithInterception(t *testing.T) {
	removals := func(tier *lifecycleTier) (n int) {
		tier.mu.Lock()
		defer tier.mu.Unlock()
		for _, e := range tier.execs {
			if slices.Contains(e.Argv, "remove") && e.Stdin == "" {
				n++
			}
		}
		return n
	}
	for name, ended := range map[string]*proto.Egress{"no egress": nil, "one that intercepts nothing": {Mode: "proxy"}} {
		tier := newLifecycleTier()
		h := newLifecycleHost(t, tier)
		update := proto.ResumeParams{SandboxID: "sbx_1", Egress: ended}
		// Nobody has checked what it trusts since its create gave it some.
		if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: protectedEgress(1, "api.github.com")}); err != nil {
			t.Fatal(err)
		}
		tier.failExecs = 1
		if err := call(t, h, proto.MethodEgress, update); err == nil {
			t.Fatalf("%s: a failed removal was reported as done", name)
		}
		// The host restarts before it is asked again.
		h.cas = egress.NewCAStore(h.cfg.Root + "/egress-ca")
		for range 2 {
			if err := call(t, h, proto.MethodEgress, update); err != nil {
				t.Fatalf("%s: %v", name, err)
			}
		}
		if n := removals(tier); n != 2 || tier.execCount() != 2 {
			t.Errorf("%s: %d removals of %d, want the failed one and one more", name, n, tier.execCount())
		}

		if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_plain"}); err != nil {
			t.Fatal(err)
		}
		if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_plain", Egress: ended}); err != nil || tier.execCount() != 2 {
			t.Errorf("%s: a sandbox that never had any: %v, %d execs", name, err, tier.execCount())
		}
	}
}

// Once a change that failed, or a boot, may have left a guest with other certificates, going back to those it was last
// confirmed to trust is checked again, after a host restart too; asked for once more, nothing is done.
func TestAConfirmedTrustEndsWithWhatMayChangeIt(t *testing.T) {
	with := func(upstream string) *proto.Egress {
		e := protectedEgress(1, "api.github.com")
		e.CACert = "-----BEGIN CERTIFICATE-----\n" + upstream + "\n-----END CERTIFICATE-----\n"
		return e
	}
	for name, between := range map[string]func(*testing.T, *Host, *lifecycleTier){
		"a change that failed": func(t *testing.T, h *Host, tier *lifecycleTier) {
			tier.mu.Lock()
			tier.failExecs = 1
			tier.mu.Unlock()
			if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: with("b")}); err == nil {
				t.Fatal("a failed change was reported as done")
			}
		},
		"a boot with others": func(t *testing.T, h *Host, _ *lifecycleTier) {
			if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}); err != nil {
				t.Fatal(err)
			}
			if err := call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Egress: with("b")}); err != nil {
				t.Fatal(err)
			}
		},
	} {
		for _, restarted := range []bool{false, true} {
			tier := newLifecycleTier()
			h := newLifecycleHost(t, tier)
			back := proto.ResumeParams{SandboxID: "sbx_1", Egress: with("a")}
			if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: with("a")}); err != nil {
				t.Fatal(err)
			}
			if err := call(t, h, proto.MethodEgress, back); err != nil || tier.execCount() != 1 {
				t.Fatalf("%s: confirming it: %v, %d execs", name, err, tier.execCount())
			}
			between(t, h, tier)
			if restarted {
				h.cas = egress.NewCAStore(h.cfg.Root + "/egress-ca")
			}
			before := tier.execCount()
			for range 2 {
				if err := call(t, h, proto.MethodEgress, back); err != nil {
					t.Fatalf("%s: %v", name, err)
				}
			}
			if n := tier.execCount() - before; n != 1 {
				t.Errorf("%s, restarted %v: going back took %d execs, want 1", name, restarted, n)
			}
		}
	}
}

// What a guest trusts isn't taken as known where that can't be written down: the rules hold, and its certificates wait.
func TestTrustThatCantBeRecordedIsNotTaken(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: protectedEgress(1, "api.github.com")}); err != nil {
		t.Fatal(err)
	}
	full := h.cfg.Root + "/egress-ca/sbx_1.guest.tmp"
	if err := os.Mkdir(full, 0o700); err != nil {
		t.Fatal(err)
	}
	clear := proto.ResumeParams{SandboxID: "sbx_1"}
	for range 3 {
		if err := call(t, h, proto.MethodEgress, clear); err == nil || tier.execCount() != 0 {
			t.Fatalf("%v, %d execs", err, tier.execCount())
		}
		if held, _ := tier.EgressOf("sbx_1"); held != nil {
			t.Fatalf("its rules waited: %+v", held)
		}
		// A host restart doesn't forget it either: it was written down before its guest was given any.
		h.cas = egress.NewCAStore(h.cfg.Root + "/egress-ca")
	}
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodEgress, clear); err != nil || tier.execCount() != 1 || !h.cas.Holds("sbx_1", "") {
		t.Fatalf("%v, %d execs", err, tier.execCount())
	}
}

// What a guest was given is known of a fork too, whose disk has its source's, and after interception ended while it was
// stopped; and nothing is kept of a sandbox that has gone.
func TestWhatAGuestWasGivenIsKnown(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	for _, step := range []struct {
		method string
		params any
	}{
		{proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: protectedEgress(1, "api.github.com")}},
		{proto.MethodFork, proto.ForkParams{SandboxID: "sbx_1", NewID: "sbx_2", Egress: &proto.Egress{Mode: "proxy"}}},
		{proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}},
		{proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Revision: 20}},
	} {
		if err := call(t, h, step.method, step.params); err != nil {
			t.Fatal(err)
		}
	}
	for _, id := range []string{"sbx_1", "sbx_2"} {
		if h.cas.Holds(id, "") {
			t.Errorf("%s is taken to trust none of Kantel's", id)
		}
		if err := call(t, h, proto.MethodDelete, proto.SandboxRef{SandboxID: id}); err != nil {
			t.Fatal(err)
		}
	}
	if left, err := os.ReadDir(h.cfg.Root + "/egress-ca"); err != nil || len(left) != 0 {
		t.Errorf("left of sandboxes that have gone: %v (%v)", left, err)
	}
}

// A fork that inherits its source's egress gets a CA of its own, and the fork's egress carries that CA's
// certificate, not its source's.
func TestForkWithInheritedEgressGetsItsOwnCA(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	upstreamCA := "-----BEGIN CERTIFICATE-----\nupstream\n-----END CERTIFICATE-----\n"
	e := protectedEgress(1, "api.github.com")
	e.CACert = upstreamCA
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_parent", Egress: e}); err != nil {
		t.Fatal(err)
	}
	parent, err := h.cas.Get("sbx_parent")
	if err != nil {
		t.Fatal(err)
	}
	parentPEM := parent.CertPEM()
	if err := call(t, h, proto.MethodFork, proto.ForkParams{SandboxID: "sbx_parent", NewID: "sbx_child"}); err != nil {
		t.Fatal(err)
	}
	child, err := h.cas.Get("sbx_child")
	if err != nil {
		t.Fatalf("the fork has no CA: %v", err)
	}
	if child.CertPEM() == parentPEM {
		t.Fatal("the fork shares its source's CA")
	}
	tier.mu.Lock()
	ce := tier.egress["sbx_child"]
	tier.mu.Unlock()
	if ce == nil || ce.Protected == nil || !strings.Contains(ce.CACert, child.CertPEM()) || strings.Contains(ce.CACert, strings.TrimSpace(parentPEM)) || !strings.HasPrefix(ce.CACert, upstreamCA) {
		t.Fatalf("the fork's egress CACert %q", ce.CACert)
	}
	if again, _ := h.cas.Get("sbx_parent"); again.CertPEM() != parentPEM {
		t.Fatal("the fork changed its source's CA")
	}
	// A source that intercepts nothing makes a fork with no CA.
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_plain", Egress: &proto.Egress{Mode: "proxy"}}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodFork, proto.ForkParams{SandboxID: "sbx_plain", NewID: "sbx_plain2"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.cas.Get("sbx_plain2"); !errors.Is(err, egress.ErrNoCA) {
		t.Fatalf("a fork of an unintercepted sandbox has a CA: %v", err)
	}
}

// An egress update advertising a newer table version makes the host fetch again, and use the new values and
// bindings.
func TestEgressVersionRefreshesTheTable(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	var mu sync.Mutex
	version, value, host := int64(3), "ghs_v3", "api.github.com"
	l := newFakeLink(func(m proto.Message) *proto.Message {
		mu.Lock()
		defer mu.Unlock()
		raw, _ := json.Marshal(proto.SecretsTable{Version: version, Entries: []proto.SecretEntry{{
			Placeholder: testPlaceholder, Name: "GITHUB_TOKEN", Value: value, Bindings: []proto.DestinationBinding{{Host: host}},
		}}})
		return &proto.Message{Type: "result", ID: m.ID, Result: raw}
	})
	h.link = l.c
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: protectedEgress(3, "api.github.com")}); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	gh := protect.Destination{Host: "api.github.com", Port: 443, Method: "GET", Path: "/"}
	if r, err := h.secrets.Resolve(ctx, testPlaceholder, "sbx_1", gh); err != nil || r.Value != "ghs_v3" {
		t.Fatalf("v3: %v", err)
	}
	mu.Lock()
	version, value, host = 4, "ghs_v4", "uploads.github.com"
	mu.Unlock()
	// The same intercept hosts, a newer version: the values are fetched again.
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: protectedEgress(4, "api.github.com")}); err != nil {
		t.Fatal(err)
	}
	up := protect.Destination{Host: "uploads.github.com", Port: 443, Method: "GET", Path: "/"}
	if r, err := h.secrets.Resolve(ctx, testPlaceholder, "sbx_1", up); err != nil || r.Value != "ghs_v4" {
		t.Fatalf("v4: %v", err)
	}
	var unbound *protect.UnboundError
	if _, err := h.secrets.Resolve(ctx, testPlaceholder, "sbx_1", gh); !errors.As(err, &unbound) {
		t.Fatalf("v3's binding still applies: %v", err)
	}
	// A notice of version 5 while Kantel still answers 4: refused until it answers 5.
	if err := call(t, h, proto.MethodSecrets, proto.SecretsParams{SandboxID: "sbx_1", Version: 5}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.secrets.Resolve(ctx, testPlaceholder, "sbx_1", up); !errors.Is(err, protect.ErrUnavailable) {
		t.Fatalf("a stale table was used: %v", err)
	}
}

// Overlapping lifecycle calls for one sandbox run one at a time, so the CA the proxy holds, the one in the tier's
// egress and the one installed in the guest are the same; a rejected duplicate create leaves the winner's CA.
func TestLifecycleCallsForOneSandboxDontInterleave(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: protectedEgress(1, "a.example.com")}); err != nil {
		t.Fatal(err)
	}
	hold := make(chan struct{})
	tier.mu.Lock()
	tier.hold = hold
	tier.mu.Unlock()
	var wg sync.WaitGroup
	errs := make(chan error, 3)
	for _, hosts := range [][]string{{"b.example.com"}, {"c.example.com"}} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			raw, _ := json.Marshal(proto.ResumeParams{SandboxID: "sbx_1", Egress: protectedEgress(1, hosts...)})
			_, err := h.Call(context.Background(), proto.MethodEgress, raw, nil)
			errs <- err
		}()
	}
	// Another sandbox isn't held up by sbx_1's calls.
	wg.Add(1)
	go func() {
		defer wg.Done()
		raw, _ := json.Marshal(proto.CreateParams{SandboxID: "sbx_2", Egress: protectedEgress(1, "a.example.com")})
		_, err := h.Call(context.Background(), proto.MethodCreate, raw, nil)
		errs <- err
	}()
	deadline := time.Now().Add(2 * time.Second)
	for tier.inside.Load() < 2 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if n := tier.inside.Load(); n != 2 {
		t.Fatalf("%d calls in the tier at once, want sbx_1's first update and sbx_2's create", n)
	}
	close(hold)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	ca, _ := h.cas.Get("sbx_1")
	tier.mu.Lock()
	inTier := tier.egress["sbx_1"].CACert
	var lastInstall string
	for _, e := range tier.execs {
		if e.SandboxID == "sbx_1" {
			stdin, _ := base64.StdEncoding.DecodeString(e.Stdin)
			lastInstall = string(stdin)
		}
	}
	tier.mu.Unlock()
	if !strings.Contains(inTier, ca.CertPEM()) || !strings.Contains(lastInstall, ca.CertPEM()) {
		t.Fatal("the proxy's CA, the tier's and the guest's disagree")
	}

	// Two creates of one ID: the second is refused and the first's CA stays.
	hold = make(chan struct{})
	tier.mu.Lock()
	tier.hold = hold
	tier.mu.Unlock()
	results := make(chan error, 2)
	for range 2 {
		go func() {
			raw, _ := json.Marshal(proto.CreateParams{SandboxID: "sbx_3", Egress: protectedEgress(1, "a.example.com")})
			_, err := h.Call(context.Background(), proto.MethodCreate, raw, nil)
			results <- err
		}()
	}
	time.Sleep(50 * time.Millisecond)
	close(hold)
	var conflicts int
	for range 2 {
		var pe *proto.Error
		if err := <-results; errors.As(err, &pe) && pe.Code == proto.ErrConflict {
			conflicts++
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if conflicts != 1 {
		t.Fatalf("%d conflicts, want 1", conflicts)
	}
	ca3, err := h.cas.Get("sbx_3")
	if err != nil {
		t.Fatalf("the winner's CA went: %v", err)
	}
	tier.mu.Lock()
	inTier = tier.egress["sbx_3"].CACert
	tier.mu.Unlock()
	if !strings.Contains(inTier, ca3.CertPEM()) {
		t.Fatal("the winner's egress isn't the CA the proxy holds")
	}
	if tier.maxSeen.Load() > 2 {
		t.Fatalf("%d calls were in the tier at once", tier.maxSeen.Load())
	}
}

// An egress update older than the one the sandbox has is ignored, a null one's too; a newer or unordered one is
// taken.
func TestStaleEgressUpdateIsIgnored(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	deny := func(rev int64, host string) *proto.Egress {
		return &proto.Egress{Mode: "proxy", Revision: rev, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
	}
	held := func() *proto.Egress { e, _ := tier.EgressOf("sbx_1"); return e }
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(20, "new.example"), Revision: 20}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(10, "old.example"), Revision: 10}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e == nil || e.Grants[0].Host != "new.example" || e.Revision != 20 {
		t.Fatalf("a stale update replaced a newer one: %+v", e)
	}
	// A stale clear doesn't clear it either.
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 15}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e == nil || e.Grants[0].Host != "new.example" {
		t.Fatalf("a stale clear replaced a newer egress: %+v", e)
	}
	// A newer clear does, and one older than it is still refused once the egress is null.
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 30}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(25, "old.example"), Revision: 25}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e != nil {
		t.Fatalf("a stale update replaced a newer clear: %+v", e)
	}
	// Unordered (an older control plane) is always taken.
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(0, "any.example")}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e == nil || e.Grants[0].Host != "any.example" {
		t.Fatalf("an unordered update wasn't taken: %+v", e)
	}
}

// The host reports that it enforces egress policy, so the control plane sends it grants and protected variables.
func TestFactsReportEgressPolicy(t *testing.T) {
	h := newLifecycleHost(t, newLifecycleTier())
	f := h.makeFacts()
	found := false
	for _, feature := range f.Features {
		found = found || feature == proto.FeatureEgressPolicy
	}
	if !found {
		t.Fatalf("features %v", f.Features)
	}
}

// An egress the host already holds (kept in meta.json across a stop, adopted at a restart, inherited by a fork)
// still sets the oldest table its traffic may use: when the tier attaches it, or an isolate's request reads it, a
// table older than the version it advertises is refused.
func TestHeldEgressRequiresItsTableVersion(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	l := newFakeLink(func(m proto.Message) *proto.Message {
		// Kantel, behind: it still answers version 4.
		raw, _ := json.Marshal(proto.SecretsTable{Version: 4, Entries: []proto.SecretEntry{{
			Placeholder: testPlaceholder, Name: "GITHUB_TOKEN", Value: "ghs_v4", Bindings: []proto.DestinationBinding{{Host: "api.github.com"}},
		}}})
		return &proto.Message{Type: "result", ID: m.ID, Result: raw}
	})
	h.link = l.c
	ctx := context.Background()
	gh := protect.Destination{Host: "api.github.com", Port: 443, Method: "GET", Path: "/"}
	held := protectedEgress(5, "api.github.com")
	for _, attach := range []struct {
		name string
		do   func(id string)
	}{
		{"a microVM's slot", func(id string) { h.attachSlot(7, id, "acc_1", held) }},
		{"an isolate's request", func(id string) { _ = h.liveRules(id, "acc_1", held) }},
	} {
		id := "sbx_" + strings.ReplaceAll(attach.name, " ", "_")
		// Nothing sent the version: the stop forgot what the create required, and the egress comes back from meta.json.
		h.forgetSecrets(id)
		attach.do(id)
		if _, err := h.secrets.Resolve(ctx, testPlaceholder, id, gh); !errors.Is(err, protect.ErrUnavailable) {
			t.Fatalf("%s: a table older than its egress was used: %v", attach.name, err)
		}
	}
	// One that advertises no newer version uses what Kantel answers.
	h.attachSlot(8, "sbx_current", "acc_1", protectedEgress(4, "api.github.com"))
	if r, err := h.secrets.Resolve(ctx, testPlaceholder, "sbx_current", gh); err != nil || r.Value != "ghs_v4" {
		t.Fatalf("a current table: %v", err)
	}
}

// A start or resume of a sandbox that runs already takes the egress it carries as a sandbox.egress does: the rules hold
// from then on, and a CA they need is installed in the running guest. One that is stale, which is refused, or that states
// no egress, leaves the egress and the CA as they are.
func TestAStartOfARunningSandboxTakesItsEgress(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	first := protectedEgress(1, "api.github.com")
	first.Revision = 10
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: first}); err != nil {
		t.Fatal(err)
	}
	ca, _ := h.cas.Get("sbx_1")
	stale := protectedEgress(1, "uploads.github.com")
	stale.Revision = 5
	for _, method := range []string{proto.MethodStart, proto.MethodResume} {
		for _, e := range []*proto.Egress{stale, first, nil} {
			if err := call(t, h, method, proto.ResumeParams{SandboxID: "sbx_1", Egress: e}); (e == stale) != refusedAs(err, proto.ErrConflict) || e != stale && err != nil {
				t.Fatalf("%s: %v", method, err)
			}
			if now, err := h.cas.Get("sbx_1"); err != nil || now.CertPEM() != ca.CertPEM() {
				t.Fatalf("%s with %+v changed its CA: %v", method, e, err)
			}
			if held, _ := tier.EgressOf("sbx_1"); held == nil || held.Revision != 10 || !strings.Contains(held.CACert, ca.CertPEM()) {
				t.Fatalf("%s changed its egress: %+v", method, held)
			}
		}
	}
	other := protectedEgress(1, "uploads.github.com")
	for i, method := range []string{proto.MethodStart, proto.MethodResume} {
		host := []string{"uploads.github.com", "codeload.github.com"}[i]
		newer := protectedEgress(1, host)
		newer.Revision = int64(20 + 10*i)
		// The install fails first: the call says so, with the rules held already, and its retry installs it.
		tier.mu.Lock()
		tier.failExecs, tier.execs = 1, nil
		tier.mu.Unlock()
		for attempt, want := range []bool{false, true} {
			err := call(t, h, method, proto.ResumeParams{SandboxID: "sbx_1", Egress: newer})
			if (err == nil) != want {
				t.Fatalf("%s, attempt %d: %v", method, attempt+1, err)
			}
			now, err := h.cas.Get("sbx_1")
			held, _ := tier.EgressOf("sbx_1")
			if err != nil || !now.Covers(host) || h.cas.Holds("sbx_1", held.CACert) != want {
				t.Fatalf("%s, attempt %d: its CA: %v, installed: %v", method, attempt+1, err, !want)
			}
			if held == nil || held.Revision != newer.Revision || !strings.Contains(held.CACert, now.CertPEM()) {
				t.Fatalf("%s, attempt %d: its egress: %+v", method, attempt+1, held)
			}
		}
	}
	ca, _ = h.cas.Get("sbx_1")
	// Stopped, a start boots it with the egress it carries, and that egress's CA.
	other.Revision = 40
	if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Egress: other}); err != nil {
		t.Fatal(err)
	}
	now, err := h.cas.Get("sbx_1")
	if err != nil || now.CertPEM() == ca.CertPEM() || !now.Covers("uploads.github.com") {
		t.Fatalf("a real start didn't get its egress's CA: %v", err)
	}
	if held, _ := tier.EgressOf("sbx_1"); held == nil || held.Revision != 40 || !strings.Contains(held.CACert, now.CertPEM()) {
		t.Fatalf("a real start didn't take its egress: %+v", held)
	}
}

// A start or resume of a running sandbox whose guest doesn't answer boots it again, once, with the egress it carries: its
// machine never runs with the one before. One that states none boots it with the egress it has; one that is stale, or
// whose egress can't be taken, fails, and boots nothing.
func TestARunningSandboxBootedAgainHasItsNewEgressFirst(t *testing.T) {
	at := func(rev int64) *proto.Egress {
		e := protectedEgress(1, "api.github.com")
		e.Revision = rev
		return e
	}
	for _, method := range []string{proto.MethodStart, proto.MethodResume} {
		for _, c := range []struct {
			name   string
			p      proto.ResumeParams
			failed bool
			want   int64
		}{
			{"newer", proto.ResumeParams{Egress: at(20)}, false, 20},
			{"cleared", proto.ResumeParams{Revision: 20}, false, 0},
			{"stale", proto.ResumeParams{Egress: at(5)}, true, 10},
			{"none stated", proto.ResumeParams{}, false, 10},
			{"not taken", proto.ResumeParams{Revision: 20}, true, 10},
		} {
			t.Run(method+", "+c.name, func(t *testing.T) {
				tier := newLifecycleTier()
				h := newLifecycleHost(t, tier)
				if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: at(10)}); err != nil {
					t.Fatal(err)
				}
				tier.silent = true
				if c.name == "not taken" {
					tier.failSetEgress = 1
				}
				c.p.SandboxID = "sbx_1"
				if err := call(t, h, method, c.p); (err != nil) != c.failed {
					t.Fatal(err)
				}
				if want := map[bool]int{false: 1, true: 0}[c.failed]; len(tier.booted) != want {
					t.Fatalf("booted %d times", len(tier.booted))
				}
				var held int64
				if e, _ := tier.EgressOf("sbx_1"); e != nil {
					held = e.Revision
				}
				if held != c.want || !c.failed && (tier.booted[0] == nil) != (c.want == 0) || !c.failed && c.want > 0 && tier.booted[0].Revision != c.want {
					t.Fatalf("holds %d, booted with %+v", held, tier.booted)
				}
			})
		}
	}
}

// Every replacement of a sandbox's egress is ordered by the latest revision the host has taken: a boot read before a
// sandbox.egress the host took while the sandbox was stopped is refused, and a clear holds its revision
// across a host restart, though it leaves no egress in meta.json to order by.
func TestEgressOrderingHoldsAcrossBootsAndRestarts(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	deny := func(rev int64, host string) *proto.Egress {
		return &proto.Egress{Mode: "proxy", Revision: rev, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
	}
	held := func() *proto.Egress { e, _ := tier.EgressOf("sbx_1"); return e }
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: deny(5, "first.example")}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(20, "new.example"), Revision: 20}); err != nil {
		t.Fatal(err)
	}
	// A boot read at revision 10, arriving after.
	if err := call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(10, "old.example"), Revision: 10}); !refusedAs(err, proto.ErrConflict) {
		t.Fatalf("a stale boot: %v", err)
	}
	if e := held(); e == nil || e.Revision != 20 || e.Grants[0].Host != "new.example" {
		t.Fatalf("a stale boot replaced a newer egress: %+v", e)
	}
	// A clear, then a restart: a new host over the same root, the tier's metadata as it was kept (no egress).
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 30}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e != nil {
		t.Fatalf("the clear: %+v", e)
	}
	restarted := &Host{
		cfg: h.cfg, log: h.log, tiers: h.tiers, order: h.order, bySlot: map[int]egress.Rules{},
		cas: egress.NewCAStore(h.cfg.Root + "/egress-ca"),
	}
	restarted.secrets = protect.NewStore(restarted.fetchSecrets)
	if err := call(t, restarted, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(25, "old.example"), Revision: 25}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e != nil {
		t.Fatalf("after a restart, a stale update replaced a newer clear: %+v", e)
	}
	if err := call(t, restarted, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, restarted, proto.MethodResume, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(25, "old.example"), Revision: 25}); !refusedAs(err, proto.ErrConflict) {
		t.Fatalf("after a restart, a stale boot: %v", err)
	}
	if e := held(); e != nil {
		t.Fatalf("after a restart, a stale boot replaced a newer clear: %+v", e)
	}
	// The current revision again is taken (a retry), and a newer one, and an unordered one always.
	for _, e := range []*proto.Egress{deny(30, "same.example"), deny(31, "newer.example"), deny(0, "any.example")} {
		if err := call(t, restarted, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: e, Revision: e.Revision}); err != nil {
			t.Fatal(err)
		}
		if got := held(); got == nil || got.Grants[0].Host != e.Grants[0].Host {
			t.Fatalf("revision %d wasn't taken: %+v", e.Revision, got)
		}
	}
	// A deleted sandbox's floor goes with it.
	if err := call(t, restarted, proto.MethodDelete, proto.SandboxRef{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(h.cfg.Root, "egress-revision", "sbx_1")); !os.IsNotExist(err) {
		t.Fatalf("the floor outlived its sandbox: %v", err)
	}
}

// A boot with a revision states the egress, none being the host's default: an update read before it (a push from
// before the stop, still on its way) is refused after, a restart notwithstanding. One without a revision keeps it.
func TestARevisionedBootStatesTheEgress(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	deny := func(rev int64, host string) *proto.Egress {
		return &proto.Egress{Mode: "proxy", Revision: rev, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
	}
	held := func() *proto.Egress { e, _ := tier.EgressOf("sbx_1"); return e }
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: deny(5, "first.example")}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	// Its grants were all removed while it was stopped: the boot says so with its revision alone.
	if err := call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Revision: 40}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e != nil {
		t.Fatalf("a revisioned boot without egress kept the old one: %+v", e)
	}
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(20, "old.example"), Revision: 20}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e != nil {
		t.Fatalf("a push from before the boot replaced its egress: %+v", e)
	}
	restarted := &Host{
		cfg: h.cfg, log: h.log, tiers: h.tiers, order: h.order, bySlot: map[int]egress.Rules{},
		cas: egress.NewCAStore(h.cfg.Root + "/egress-ca"),
	}
	restarted.secrets = protect.NewStore(restarted.fetchSecrets)
	if err := call(t, restarted, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(30, "old.example"), Revision: 30}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e != nil {
		t.Fatalf("after a restart, a push from before the boot replaced its egress: %+v", e)
	}
	// Unrevisioned (an older control plane), a boot without egress keeps what it has.
	if err := call(t, restarted, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(41, "kept.example"), Revision: 41}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, restarted, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	if err := call(t, restarted, proto.MethodResume, proto.ResumeParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e == nil || e.Grants[0].Host != "kept.example" {
		t.Fatalf("an unrevisioned boot without egress didn't keep it: %+v", e)
	}
}

// A create or fork that saved its floor and then failed leaves that floor: a delayed older attempt for the same ID
// makes nothing, rather than a sandbox with the older egress; the newer one again does.
func TestAStaleCreateOrForkMakesNothing(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	deny := func(rev int64, host string) *proto.Egress {
		return &proto.Egress{Mode: "proxy", Revision: rev, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
	}
	stale := func(err error) bool {
		var perr *proto.Error
		return errors.As(err, &perr) && perr.Code == proto.ErrConflict
	}
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_p", Egress: deny(1, "parent.example")}); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name string
		make func(e *proto.Egress) error
		id   string
	}{
		{"create", func(e *proto.Egress) error {
			return call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: e})
		}, "sbx_1"},
		{"fork", func(e *proto.Egress) error {
			return call(t, h, proto.MethodFork, proto.ForkParams{SandboxID: "sbx_p", NewID: "sbx_2", Egress: e})
		}, "sbx_2"},
	} {
		tier.mu.Lock()
		tier.failCreate = 1
		tier.mu.Unlock()
		if err := c.make(deny(30, "new.example")); err == nil {
			t.Fatalf("%s: the failing attempt succeeded", c.name)
		}
		if err := c.make(deny(25, "old.example")); !stale(err) {
			t.Fatalf("%s: a stale attempt after a newer one wasn't refused: %v", c.name, err)
		}
		if _, err := tier.Get(c.id); err == nil {
			t.Fatalf("%s: a stale attempt made the sandbox", c.name)
		}
		if err := c.make(deny(30, "new.example")); err != nil {
			t.Fatalf("%s: the retry: %v", c.name, err)
		}
		if e, _ := tier.EgressOf(c.id); e == nil || e.Grants[0].Host != "new.example" {
			t.Fatalf("%s: the retry's egress: %+v", c.name, e)
		}
	}
}

// A delete made before the sandbox's last boot is refused as such a stop is, and leaves it as it is.
func TestADeleteOfAnEarlierRunIsRefused(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	remove := func(revision int64) error {
		return call(t, h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Revision: revision})
	}
	for _, revision := range []int64{20, 0} {
		if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Revision: 10}); err != nil {
			t.Fatal(err)
		}
		if err := call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Revision: 20}); err != nil {
			t.Fatal(err)
		}
		var perr *proto.Error
		if err := remove(10); !errors.As(err, &perr) || perr.Code != proto.ErrConflict {
			t.Fatalf("a delete from before its start: %v", err)
		}
		if info, err := tier.Get("sbx_1"); err != nil || info.State != proto.StateRunning {
			t.Fatalf("it was left %+v, %v", info, err)
		}
		// The run's own, and an older control plane's.
		if err := remove(revision); err != nil {
			t.Fatalf("a delete at revision %d: %v", revision, err)
		}
		if _, err := tier.Get("sbx_1"); err == nil {
			t.Fatal("it is still there")
		}
	}
}

// A stop decided before the sandbox's last boot is refused, however late it comes and whether or not the host has
// restarted since; one of the run it was decided in, sent again too, stops it, as does one that names no revision.
func TestAStopOfAnEarlierRunIsRefused(t *testing.T) {
	no := false
	for _, memory := range []*bool{nil, &no} {
		tier := newLifecycleTier()
		h := newLifecycleHost(t, tier)
		stop := func(h *Host, revision int64) error {
			return call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", SnapshotID: "snap_1", Memory: memory, Revision: revision})
		}
		refused := func(err error) bool {
			var perr *proto.Error
			return errors.As(err, &perr) && perr.Code == proto.ErrConflict
		}
		running := func() bool {
			info, err := tier.Get("sbx_1")
			return err == nil && info.State == proto.StateRunning
		}
		// Made again under its ID, with no egress: ordered by the create's own revision.
		if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Revision: 20}); err != nil {
			t.Fatal(err)
		}
		if err := stop(h, 10); !refused(err) || !running() {
			t.Fatalf("a stop from before it was made again: %v, running %v", err, running())
		}
		if err := stop(h, 20); err != nil || running() {
			t.Fatalf("its own stop: %v, running %v", err, running())
		}
		for _, method := range []string{proto.MethodStart, proto.MethodResume} {
			if err := call(t, h, method, proto.ResumeParams{SandboxID: "sbx_1", Revision: 30}); err != nil {
				t.Fatal(err)
			}
			restarted := newLifecycleHost(t, tier)
			restarted.cfg = h.cfg
			for _, host := range []*Host{h, restarted} {
				if err := stop(host, 20); !refused(err) || !running() {
					t.Fatalf("a stop from before its %s: %v, running %v", method, err, running())
				}
			}
			// The run's own, and again, its answer lost.
			for range 2 {
				if err := stop(h, 30); err != nil || running() {
					t.Fatalf("a stop after its %s: %v, running %v", method, err, running())
				}
			}
		}
		if err := call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Revision: 40}); err != nil {
			t.Fatal(err)
		}
		if err := stop(h, 0); err != nil || running() {
			t.Fatalf("a stop from an older control plane: %v, running %v", err, running())
		}
	}
}

// A boot that reaches the host after its gateway gave up on it, and the sandbox has moved on, changes nothing: not the
// machine a later boot made, nor what a later stop left, nor one its gateway has published since and sent its rules,
// at that boot's own revision. One that waited behind another call is looked at once it has its turn.
func TestALateBootChangesNothing(t *testing.T) {
	boot := func(revision int64, reset bool) proto.ResumeParams {
		return proto.ResumeParams{SandboxID: "sbx_1", Egress: denying(revision, "rules.example"), Revision: revision, Reset: reset}
	}
	since := map[string]struct {
		calls func(t *testing.T, h *Host)
		// own is that only a recovery is late, as the host has taken its revision but no later one.
		own bool
	}{
		"started again": {calls: func(t *testing.T, h *Host) {
			mustCall(t, h, proto.MethodStart, boot(30, false))
		}},
		"recovered again": {calls: func(t *testing.T, h *Host) {
			mustCall(t, h, proto.MethodStart, boot(30, true))
		}},
		"stopped and resumed": {calls: func(t *testing.T, h *Host) {
			mustCall(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 10})
			mustCall(t, h, proto.MethodResume, boot(30, false))
		}},
		"started again and stopped": {calls: func(t *testing.T, h *Host) {
			mustCall(t, h, proto.MethodStart, boot(30, false))
			mustCall(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 30})
		}},
		"published as it ran": {own: true, calls: func(t *testing.T, h *Host) {
			mustCall(t, h, proto.MethodEgress, boot(20, false))
		}},
		"published as it ran, and stopped": {own: true, calls: func(t *testing.T, h *Host) {
			mustCall(t, h, proto.MethodEgress, boot(20, false))
			mustCall(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 20})
		}},
	}
	late := map[string]struct {
		method string
		params proto.ResumeParams
	}{
		"recovery": {proto.MethodStart, boot(20, true)},
		"start":    {proto.MethodStart, boot(20, false)},
		"resume":   {proto.MethodResume, boot(20, false)},
	}
	for after, c := range since {
		for what, l := range late {
			if c.own && !l.params.Reset {
				continue
			}
			for _, silent := range []bool{false, true} {
				t.Run(fmt.Sprintf("a %s, %s, silent %v", what, after, silent), func(t *testing.T) {
					tier := newLifecycleTier()
					h := newLifecycleHost(t, tier)
					mustCall(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: denying(10, "rules.example"), Revision: 10})
					// It waits for its turn, behind all that came of the sandbox meanwhile: only then is it late.
					c.calls(t, h)
					tier.mu.Lock()
					tier.silent = silent
					booted := len(tier.booted)
					tier.mu.Unlock()
					was, _ := tier.Get("sbx_1")
					rules, _ := tier.EgressOf("sbx_1")
					restarted := newLifecycleHost(t, tier)
					restarted.cfg = h.cfg
					for _, host := range []*Host{h, restarted} {
						if err := call(t, host, l.method, l.params); !refusedAs(err, proto.ErrConflict) {
							t.Errorf("it was answered %v", err)
						}
					}
					if is, _ := tier.Get("sbx_1"); is.State != was.State || len(tier.booted) != booted {
						t.Errorf("it was %s and is %s, booted %d times since", was.State, is.State, len(tier.booted)-booted)
					}
					if now, _ := tier.EgressOf("sbx_1"); now.Revision != rules.Revision {
						t.Errorf("its rules went from revision %d to %d", rules.Revision, now.Revision)
					}
				})
			}
		}
	}
}

// A recovery that waits for its turn is late by what had it first. In time, or from a control plane that numbers
// nothing, it is carried out.
func TestARecoveryWaitingBehindABootIsLate(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	mustCall(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Revision: 10})
	release := h.lifecycle.lock("sbx_1")
	ended := make(chan error, 1)
	go func() {
		ended <- call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Revision: 20, Reset: true})
	}()
	// A later boot's revision, taken by the call that has its turn.
	if err := h.raiseFloor("sbx_1", 30); err != nil {
		t.Fatal(err)
	}
	release()
	if err := <-ended; !refusedAs(err, proto.ErrConflict) || len(tier.booted) != 0 {
		t.Fatalf("the late one: %v, booted %d times", err, len(tier.booted))
	}
	mustCall(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Revision: 40, Reset: true})
	mustCall(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Reset: true})
	if len(tier.booted) != 2 {
		t.Fatalf("booted %d times", len(tier.booted))
	}
}

func mustCall(t *testing.T, h *Host, method string, params any) {
	t.Helper()
	if err := call(t, h, method, params); err != nil {
		t.Fatalf("%s: %v", method, err)
	}
}

// A sandbox the host still runs when its boot comes is past the stops from before that boot too: one that is reset, which
// takes the egress it is sent, as it is booted, and one left running, which takes it as it runs.
func TestAStopFromBeforeABootOfARunningSandboxIsRefused(t *testing.T) {
	deny := func(rev int64, host string) *proto.Egress {
		return &proto.Egress{Mode: "proxy", Revision: rev, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
	}
	for _, c := range []struct {
		name         string
		had, sent    *proto.Egress
		reset        bool
		wantRevision int64
	}{
		{"reset, no egress", nil, nil, true, 0},
		{"reset, an egress", deny(10, "old.example"), deny(20, "new.example"), true, 20},
		{"reset, its egress gone", deny(10, "old.example"), nil, true, 0},
		{"left running, an egress", deny(10, "old.example"), deny(20, "new.example"), false, 20},
		{"left running, its egress gone", deny(10, "old.example"), nil, false, 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			tier := newLifecycleTier()
			h := newLifecycleHost(t, tier)
			if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: c.had, Revision: 10}); err != nil {
				t.Fatal(err)
			}
			if err := call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Egress: c.sent, Revision: 20, Reset: c.reset}); err != nil {
				t.Fatal(err)
			}
			if e, _ := tier.EgressOf("sbx_1"); (e == nil) != (c.wantRevision == 0) || e != nil && e.Revision != c.wantRevision {
				t.Fatalf("its egress: %+v", e)
			}
			restarted := newLifecycleHost(t, tier)
			restarted.cfg = h.cfg
			var perr *proto.Error
			if err := call(t, restarted, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 10}); !errors.As(err, &perr) || perr.Code != proto.ErrConflict {
				t.Fatalf("a stop from before the boot: %v", err)
			}
			if err := call(t, restarted, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 20}); err != nil {
				t.Fatalf("its own stop: %v", err)
			}
		})
	}
}

// A fork is numbered as it was asked for, whatever its source has moved on to since: its own stop is taken, and one from
// before its next boot isn't.
func TestAForkIsNumberedApartFromItsSource(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	source := &proto.Egress{Mode: "proxy", Revision: 50, Grants: []proto.Grant{{Action: "deny", Host: "a.example", Rule: "deny a.example"}}}
	for _, step := range []struct {
		method  string
		params  any
		refused bool
	}{
		{proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_p"}, false},
		{proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_p", Egress: source, Revision: 50}, false},
		{proto.MethodFork, proto.ForkParams{SandboxID: "sbx_p", NewID: "sbx_2", Revision: 30}, false},
		{proto.MethodStop, proto.StopParams{SandboxID: "sbx_2", Revision: 30}, false},
		{proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_2", Revision: 40}, false},
		{proto.MethodStop, proto.StopParams{SandboxID: "sbx_2", Revision: 30}, true},
		{proto.MethodStop, proto.StopParams{SandboxID: "sbx_2", Revision: 40}, false},
	} {
		if err := call(t, h, step.method, step.params); (err != nil) != step.refused {
			t.Fatalf("%s %+v: %v", step.method, step.params, err)
		}
	}
}

// A fork whose gateway says it has no egress has none, in either tier, whatever its source's host still holds for the
// source: said by its revision alone, or by an egress with no rules (what a host from before that is told). One whose
// gateway says nothing has its source's.
func TestAForkHasTheEgressItsGatewayStates(t *testing.T) {
	for _, name := range []string{microvm.Tier, isolate.Tier} {
		for _, c := range []struct {
			says     string
			params   proto.ForkParams
			inherits bool
		}{
			{"none, by its revision", proto.ForkParams{Revision: 30}, false},
			{"none, by an empty egress", proto.ForkParams{Egress: &proto.Egress{Revision: 30}, Revision: 30}, false},
			{"nothing", proto.ForkParams{}, true},
		} {
			t.Run(name+" "+c.says, func(t *testing.T) {
				tier := newLifecycleTier()
				h := newLifecycleHost(t, tier)
				h.tiers, h.order = map[string]Tier{name: tier}, []string{name}
				held := protectedEgress(1, "api.github.com")
				held.Revision, held.Upstream = 25, "http://upstream.example:3128"
				held.Grants = []proto.Grant{{Action: "deny", Host: "a.example", Rule: "deny a.example"}}
				if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_p", Tier: name, Egress: held}); err != nil {
					t.Fatal(err)
				}
				c.params.SandboxID, c.params.NewID = "sbx_p", "sbx_2"
				if err := call(t, h, proto.MethodFork, c.params); err != nil {
					t.Fatal(err)
				}
				e, _ := tier.EgressOf("sbx_2")
				r := h.egressRules("sbx_2", "", e)
				if has := r.Protected || r.Upstream != "" || len(r.Grants) > 0; has != c.inherits {
					t.Errorf("the fork's rules: %+v", r)
				}
				if _, err := h.cas.Get("sbx_2"); (err == nil) != (c.inherits && name == microvm.Tier) {
					t.Errorf("the fork's CA: %v", err)
				}
				if c.params.Revision > 0 && revisionFloor(h, "sbx_2") != c.params.Revision {
					t.Errorf("the fork is numbered %d", revisionFloor(h, "sbx_2"))
				}
			})
		}
	}
}

// A fork that inherits its parent's egress is ordered by the inherited revision, in either tier: after a newer
// attempt for its ID saved its floor and failed, an inheriting fork read before it makes nothing.
func TestAnInheritingForkIsOrderedInEveryTier(t *testing.T) {
	for _, name := range []string{microvm.Tier, isolate.Tier} {
		tier := newLifecycleTier()
		h := newLifecycleHost(t, tier)
		h.tiers, h.order = map[string]Tier{name: tier}, []string{name}
		deny := func(rev int64, host string) *proto.Egress {
			return &proto.Egress{Mode: "proxy", Revision: rev, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
		}
		if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_p", Egress: deny(25, "parent.example")}); err != nil {
			t.Fatal(err)
		}
		tier.mu.Lock()
		tier.failCreate = 1
		tier.mu.Unlock()
		if err := call(t, h, proto.MethodFork, proto.ForkParams{SandboxID: "sbx_p", NewID: "sbx_2", Egress: deny(30, "new.example")}); err == nil {
			t.Fatalf("%s: the failing fork succeeded", name)
		}
		err := call(t, h, proto.MethodFork, proto.ForkParams{SandboxID: "sbx_p", NewID: "sbx_2"})
		var perr *proto.Error
		if !errors.As(err, &perr) || perr.Code != proto.ErrConflict {
			t.Fatalf("%s: a stale inheriting fork wasn't refused: %v", name, err)
		}
		if _, err := tier.Get("sbx_2"); err == nil {
			t.Fatalf("%s: a stale inheriting fork made the sandbox", name)
		}
	}
}

// A sandbox whose floor is slow to write holds up its own next change, which is then the one a restarted host reads
// back, and no other sandbox's boot, rules or delete.
func TestASlowFloorWriteHoldsUpItsOwnSandboxAlone(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	soon := func(what string, ended <-chan error) {
		t.Helper()
		select {
		case err := <-ended:
			if err != nil {
				t.Fatalf("%s: %v", what, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s waited for another sandbox's write", what)
		}
	}
	for _, id := range []string{"sbx_slow", "sbx_1"} {
		if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: id, Revision: 1}); err != nil {
			t.Fatal(err)
		}
	}
	// Opening a FIFO to write waits for its reader: the write is held until the test reads (and, as a FIFO can't be
	// synced, fails then, and is tried again).
	held := filepath.Join(h.floorDir(), "sbx_slow.tmp")
	if err := syscall.Mkfifo(held, 0o600); err != nil {
		t.Fatal(err)
	}
	first := goCall(h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_slow", Egress: &proto.Egress{Mode: "proxy", Revision: 10}})
	// Its write is under way once the host has taken its revision.
	taken := make(chan error, 1)
	go func() {
		for revisionFloor(h, "sbx_slow") != 10 {
			time.Sleep(time.Millisecond)
		}
		taken <- nil
	}()
	soon("reading a floor", taken)
	next := goCall(h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_slow", Egress: &proto.Egress{Mode: "none", Revision: 20}})
	soon("a create", goCall(h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_2", Revision: 1}))
	soon("a change of rules", goCall(h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 2}))
	soon("a stop", goCall(h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 2}))
	soon("a start", goCall(h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Revision: 3}))
	soon("a delete", goCall(h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_2", Revision: 1}))
	select {
	case err := <-first:
		t.Fatalf("a change was answered before its revision was on disk: %v", err)
	case err := <-next:
		t.Fatalf("a sandbox's next change went ahead of the one being written: %v", err)
	default:
	}
	if e, _ := tier.EgressOf("sbx_slow"); e != nil {
		t.Fatalf("an egress was applied before its revision was on disk: %+v", e)
	}
	reader, err := os.Open(held)
	if err != nil {
		t.Fatal(err)
	}
	defer reader.Close()
	soon("the slow change", first)
	soon("the one after it", next)
	restarted := newLifecycleHost(t, tier)
	restarted.cfg = h.cfg
	for id, want := range map[string]int64{"sbx_slow": 20, "sbx_1": 3, "sbx_2": 0} {
		if got := revisionFloor(restarted, id); got != want {
			t.Errorf("a restarted host has %s at %d, want %d", id, got, want)
		}
	}
	if e, _ := tier.EgressOf("sbx_slow"); e == nil || e.Mode != "none" {
		t.Errorf("the slow sandbox's egress: %+v", e)
	}
}

// The floor is saved before the egress is applied: an update that fails to apply has already refused everything
// older, and the same revision again applies it.
func TestTheFloorIsSavedBeforeTheEgressIsApplied(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	deny := func(rev int64, host string) *proto.Egress {
		return &proto.Egress{Mode: "proxy", Revision: rev, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
	}
	held := func() *proto.Egress { e, _ := tier.EgressOf("sbx_1"); return e }
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: deny(5, "first.example")}); err != nil {
		t.Fatal(err)
	}
	tier.mu.Lock()
	tier.failSetEgress = 1
	tier.mu.Unlock()
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 30}); err == nil {
		t.Fatal("an update that wasn't applied was acknowledged")
	}
	if raw, err := os.ReadFile(filepath.Join(h.cfg.Root, "egress-revision", "sbx_1")); err != nil || strings.TrimSpace(string(raw)) != "30" {
		t.Fatalf("the floor wasn't saved first: %q %v", raw, err)
	}
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(25, "old.example"), Revision: 25}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e == nil || e.Grants[0].Host != "first.example" {
		t.Fatalf("an older update was applied after a newer one failed: %+v", e)
	}
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 30}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e != nil {
		t.Fatalf("the retry: %+v", e)
	}
}

// A clear whose floor can't be written fails before it is applied, so Kantel sends it again; the retry (the same
// revision) writes the floor and applies it, and only then is it acknowledged: a restart after that still refuses an
// older update.
func TestAFloorThatIsNotSavedFailsTheCallUntilARetrySavesIt(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	deny := func(rev int64, host string) *proto.Egress {
		return &proto.Egress{Mode: "proxy", Revision: rev, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
	}
	held := func() *proto.Egress { e, _ := tier.EgressOf("sbx_1"); return e }
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: deny(5, "first.example")}); err != nil {
		t.Fatal(err)
	}
	// The floor's directory can't be made (a file is in its way).
	dir := filepath.Join(h.cfg.Root, "egress-revision")
	if err := os.RemoveAll(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dir, []byte("in the way"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 30})
	var perr *proto.Error
	if !errors.As(err, &perr) || perr.Code != proto.ErrUnavailable {
		t.Fatalf("a clear whose floor wasn't saved was acknowledged: %v", err)
	}
	// Not applied (the floor goes first), and ordered in memory meanwhile: an older update is refused.
	if e := held(); e == nil || e.Grants[0].Host != "first.example" {
		t.Fatalf("a clear whose floor wasn't saved was applied: %+v", e)
	}
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(25, "old.example"), Revision: 25}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e == nil || e.Grants[0].Host != "first.example" {
		t.Fatalf("a stale update was applied after a newer one: %+v", e)
	}
	// The same clear again, once the disk is fine, saves it and is acknowledged.
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 30}); err != nil {
		t.Fatalf("the retry: %v", err)
	}
	if raw, err := os.ReadFile(filepath.Join(dir, "sbx_1")); err != nil || strings.TrimSpace(string(raw)) != "30" {
		t.Fatalf("the retry didn't save the floor: %q %v", raw, err)
	}
	restarted := &Host{
		cfg: h.cfg, log: h.log, tiers: h.tiers, order: h.order, bySlot: map[int]egress.Rules{},
		cas: egress.NewCAStore(h.cfg.Root + "/egress-ca"),
	}
	restarted.secrets = protect.NewStore(restarted.fetchSecrets)
	if err := call(t, restarted, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: deny(25, "old.example"), Revision: 25}); err != nil {
		t.Fatal(err)
	}
	if e := held(); e != nil {
		t.Fatalf("after a restart, a stale update replaced a newer clear: %+v", e)
	}
}

// stickyTier is a lifecycleTier with sticky disks, whose block maps are made when the test says.
type stickyTier struct {
	*lifecycleTier
	waiting chan struct{}
	mapped  chan string
}

func (f *stickyTier) CommitSticky(_ context.Context, p proto.StickyCommitParams) (proto.StickyCommitResult, error) {
	return proto.StickyCommitResult{Version: p.Version}, nil
}

func (f *stickyTier) StickyMapDigest(_ context.Context, _, _ string) string {
	close(f.waiting)
	return <-f.mapped
}

func (f *stickyTier) DeleteSticky(proto.StickyDeleteParams) error { return nil }

func (f *stickyTier) StickyHoldings() []proto.StickyDiskHolding { return nil }

// A commit waits for its version's block map outside the sandbox's lifecycle lock: the sandbox's other calls (another
// commit, a stop) don't wait for a slow map. The answer has the map's digest.
func TestStickyCommitWaitsForItsMapOutsideTheLock(t *testing.T) {
	tier := &stickyTier{lifecycleTier: newLifecycleTier(), waiting: make(chan struct{}), mapped: make(chan string)}
	h := newLifecycleHost(t, tier.lifecycleTier)
	h.tiers[microvm.Tier] = tier
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1"}); err != nil {
		t.Fatal(err)
	}
	answered := make(chan proto.StickyCommitResult, 1)
	go func() {
		raw, _ := json.Marshal(proto.StickyCommitParams{SandboxID: "sbx_1", DiskID: "ci", Version: "v1"})
		res, err := h.Call(context.Background(), proto.MethodStickyCommit, raw, nil)
		if err != nil {
			t.Error(err)
		}
		r, _ := res.(proto.StickyCommitResult)
		answered <- r
	}()
	// While the commit waits for its map, the sandbox's lifecycle calls go on.
	<-tier.waiting
	done := make(chan error, 1)
	go func() {
		done <- call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: protectedEgress(1, "b.example.com")})
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a lifecycle call waited for a commit's map")
	}
	tier.mapped <- "sha256:abc"
	if res := <-answered; res.MapDigest != "sha256:abc" || res.Version != "v1" {
		t.Fatalf("answer %+v", res)
	}
}

// Forks of one microVM are made beside each other, and whatever changes their source waits for them all, as they do for
// it. On a host that keeps their snapshots, each one's is pruned by the next one's, so they go one at a time.
func TestForksOfOneSourceAreMadeSideBySide(t *testing.T) {
	for _, keeps := range []bool{false, true} {
		t.Run(fmt.Sprintf("keeps=%v", keeps), func(t *testing.T) {
			tier := newLifecycleTier()
			h := newLifecycleHost(t, tier)
			h.cfg.KeepForkSnapshots = keeps
			if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_p", Egress: &proto.Egress{Mode: "proxy", Revision: 1}}); err != nil {
				t.Fatal(err)
			}
			hold := make(chan struct{})
			tier.mu.Lock()
			tier.hold = hold
			tier.mu.Unlock()
			forks := []<-chan error{}
			for i := range 4 {
				forks = append(forks, goCall(h, proto.MethodFork, proto.ForkParams{SandboxID: "sbx_p", NewID: fmt.Sprintf("sbx_%d", i)}))
			}
			want := int32(4)
			if keeps {
				want = 1
			}
			for deadline := time.Now().Add(5 * time.Second); tier.inside.Load() < want; time.Sleep(time.Millisecond) {
				if time.Now().After(deadline) {
					t.Fatalf("%d forks being made at once, want %d", tier.inside.Load(), want)
				}
			}
			changed := goCall(h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_p", Egress: &proto.Egress{Mode: "proxy", Revision: 2}})
			select {
			case err := <-changed:
				t.Fatalf("the source's egress changed under its forks: %v", err)
			case <-time.After(50 * time.Millisecond):
			}
			if n := tier.inside.Load(); n != want {
				t.Fatalf("%d inside, want %d", n, want)
			}
			close(hold)
			for _, fork := range forks {
				if err := <-fork; err != nil {
					t.Fatal(err)
				}
			}
			if err := <-changed; err != nil {
				t.Fatal(err)
			}
		})
	}
}
