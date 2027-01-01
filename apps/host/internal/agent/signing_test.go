package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
	"github.com/lleverage-ai/kantel/apps/host/internal/signing"
)

// signingTier keeps each sandbox's signing key's public half as the microVM tier keeps it in meta.json.
type signingTier struct {
	Tier // unimplemented methods panic

	name     string
	mu       sync.Mutex
	set      map[string][]*proto.GitSigning
	current  map[string]*proto.GitSigning
	version  map[string]int64
	failNext int
}

func (f *signingTier) Has(id string) bool {
	_, err := f.Get(id)
	return err == nil
}

func (f *signingTier) Get(id string) (proto.SandboxInfo, error) {
	if id != "sbx_1" {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: id}
	}
	return proto.SandboxInfo{ID: id, Tier: f.name, State: proto.StateRunning}, nil
}

// Resume changes nothing of a sandbox that runs, as the microVM tier's doesn't.
func (f *signingTier) Resume(_ context.Context, p proto.ResumeParams, _ bool) (proto.SandboxInfo, error) {
	return f.Get(p.SandboxID)
}

func (f *signingTier) SigningVersion(id string) int64 {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.version[id]
}

func (f *signingTier) SetSigning(id string, cfg *proto.GitSigning, version int64) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.set == nil {
		f.set = map[string][]*proto.GitSigning{}
		f.current = map[string]*proto.GitSigning{}
		f.version = map[string]int64{}
	}
	v := signingVersionOf(cfg, version)
	if v > 0 && v < f.version[id] {
		return nil
	}
	if v > f.version[id] {
		f.version[id] = v
	}
	f.current[id] = cfg
	f.set[id] = append(f.set[id], cfg)
	return nil
}

func (f *signingTier) TellSigning(context.Context, string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failNext > 0 {
		f.failNext--
		return errors.New("guest busy")
	}
	return nil
}

// isolateTier is a tier without Git signing.
type isolateTier struct{ Tier }

func (isolateTier) Get(id string) (proto.SandboxInfo, error) {
	if id != "sbx_1" {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: id}
	}
	return proto.SandboxInfo{ID: id, Tier: isolate.Tier, State: proto.StateRunning}, nil
}

// newSigningHost is a host with tier, whose Kantel answers signing.fetch with each version in turn.
func newSigningHost(t *testing.T, name string, tier Tier) (*Host, *[]string) {
	t.Helper()
	var mu sync.Mutex
	var calls []string
	h := &Host{
		cfg: Config{Root: t.TempDir()}, log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		tiers: map[string]Tier{name: tier}, order: []string{name}, bySlot: map[int]egress.Rules{},
	}
	version := int64(0)
	h.callKantel = func(_ context.Context, method string, params any) (json.RawMessage, error) {
		mu.Lock()
		defer mu.Unlock()
		raw, _ := json.Marshal(params)
		calls = append(calls, method+" "+string(raw))
		version++
		return json.Marshal(proto.SigningKey{Version: version})
	}
	h.signing = signing.NewManager(signing.NewStore(h.fetchSigning))
	return h, &calls
}

func TestSigningFetchAsksKantel(t *testing.T) {
	h, calls := newSigningHost(t, microvm.Tier, &signingTier{name: microvm.Tier})
	key, err := h.fetchSigning(context.Background(), "sbx_1")
	if err != nil || key.Version != 1 || key.Enabled {
		t.Fatalf("%+v %v", key, err)
	}
	if want := []string{`signing.fetch {"sandboxId":"sbx_1"}`}; !slices.Equal(*calls, want) {
		t.Fatalf("calls %v", *calls)
	}
	// An answer that isn't a key: the error doesn't quote it (it would hold the private key).
	h.callKantel = func(context.Context, string, any) (json.RawMessage, error) {
		return json.RawMessage(`{"privateKey": 7}`), nil
	}
	if _, err := h.fetchSigning(context.Background(), "sbx_1"); err == nil || strings.Contains(err.Error(), "privateKey") {
		t.Fatalf("a bad answer: %v", err)
	}
	h.callKantel = func(context.Context, string, any) (json.RawMessage, error) { return nil, errDisconnected }
	if _, err := h.fetchSigning(context.Background(), "sbx_1"); !errors.Is(err, signing.ErrUnreached) {
		t.Fatal(err)
	}
}

func TestSandboxSigningUpdatesTheKeyAndTheGuest(t *testing.T) {
	tier := &signingTier{name: microvm.Tier}
	h, calls := newSigningHost(t, microvm.Tier, tier)
	store := h.signing.Store()
	if _, err := store.Get(context.Background(), "sbx_1"); err != nil {
		t.Fatal(err)
	}
	// A new key: the host's copy goes, the floor rises, and the tier takes the public half.
	key := &proto.GitSigning{Format: "ssh", KeyID: "key_2", Fingerprint: "SHA256:x", PublicKey: "ssh-ed25519 AAAA", Version: 2}
	params, _ := json.Marshal(proto.SigningParams{SandboxID: "sbx_1", Signing: key, Version: 2})
	if _, err := h.Call(context.Background(), proto.MethodSigning, params, nil); err != nil {
		t.Fatal(err)
	}
	if store.MinVersion("sbx_1") != 2 {
		t.Fatalf("floor %d", store.MinVersion("sbx_1"))
	}
	if got := tier.set["sbx_1"]; len(got) != 1 || *got[0] != *key {
		t.Fatalf("the tier got %+v", got)
	}
	if _, err := store.Get(context.Background(), "sbx_1"); err != nil || len(*calls) != 2 {
		t.Fatalf("the key wasn't fetched again: %v, %v", err, *calls)
	}
	// Cleared.
	params, _ = json.Marshal(proto.SigningParams{SandboxID: "sbx_1", Version: 3})
	if _, err := h.Call(context.Background(), proto.MethodSigning, params, nil); err != nil {
		t.Fatal(err)
	}
	if got := tier.set["sbx_1"]; len(got) != 2 || got[1] != nil || store.MinVersion("sbx_1") != 3 {
		t.Fatalf("the tier got %+v, floor %d", got, store.MinVersion("sbx_1"))
	}
	// Refused: no sandbox ID, or a sandbox the host hasn't.
	for _, p := range []proto.SigningParams{{}, {SandboxID: "sbx_2", Version: 4}} {
		params, _ = json.Marshal(p)
		if _, err := h.Call(context.Background(), proto.MethodSigning, params, nil); err == nil {
			t.Fatalf("%+v answered", p)
		}
	}
}

func TestSandboxSigningRejectsStaleNotificationsAndAllowsRetries(t *testing.T) {
	tier := &signingTier{name: microvm.Tier}
	h, calls := newSigningHost(t, microvm.Tier, tier)
	// Return the latest version so Store.Get caches cleanly.
	var mu sync.Mutex
	fetchVersion := int64(5)
	h.callKantel = func(_ context.Context, method string, params any) (json.RawMessage, error) {
		mu.Lock()
		defer mu.Unlock()
		raw, _ := json.Marshal(params)
		*calls = append(*calls, method+" "+string(raw))
		return json.Marshal(proto.SigningKey{Version: fetchVersion})
	}
	store := h.signing.Store()

	// Newer SSH rotation (v5) lands first.
	sshKey := &proto.GitSigning{Format: "ssh", KeyID: "ssh_5", Fingerprint: "SHA256:new", PublicKey: "ssh-ed25519 AAAA", Version: 5}
	p5, _ := json.Marshal(proto.SigningParams{SandboxID: "sbx_1", Signing: sshKey, Version: 5})
	if _, err := h.Call(context.Background(), proto.MethodSigning, p5, nil); err != nil {
		t.Fatal(err)
	}
	// Populate cache at v5.
	if _, err := store.Get(context.Background(), "sbx_1"); err != nil {
		t.Fatal(err)
	}
	fetchesBeforeStale := len(*calls)

	// Older GPG notification (v3) arrives late: ignored without rolling back metadata or invalidating the v5 cache.
	gpgKey := &proto.GitSigning{Format: "gpg", KeyID: "gpg_3", Fingerprint: "OLD", PublicKey: "pub", Version: 3}
	p3, _ := json.Marshal(proto.SigningParams{SandboxID: "sbx_1", Signing: gpgKey, Version: 3})
	if _, err := h.Call(context.Background(), proto.MethodSigning, p3, nil); err != nil {
		t.Fatal(err)
	}
	if got := tier.current["sbx_1"]; got == nil || got.Format != "ssh" || got.KeyID != "ssh_5" {
		t.Fatalf("stale GPG overwrote newer SSH: %+v", got)
	}
	if len(tier.set["sbx_1"]) != 1 {
		t.Fatalf("stale update called SetSigning: %d", len(tier.set["sbx_1"]))
	}
	if _, err := store.Get(context.Background(), "sbx_1"); err != nil || len(*calls) != fetchesBeforeStale {
		t.Fatalf("stale update invalidated cached v5 key: err=%v calls=%d", err, len(*calls))
	}

	// Older clear (v4) arrives late: ignored, SSH stays.
	p4Clear, _ := json.Marshal(proto.SigningParams{SandboxID: "sbx_1", Signing: nil, Version: 4})
	if _, err := h.Call(context.Background(), proto.MethodSigning, p4Clear, nil); err != nil {
		t.Fatal(err)
	}
	if got := tier.current["sbx_1"]; got == nil || got.KeyID != "ssh_5" {
		t.Fatalf("stale clear removed newer SSH: %+v", got)
	}

	// Same-version retry after a failed guest update (v6): first attempt fails, second at v6 succeeds.
	tier.failNext = 1
	p6Clear, _ := json.Marshal(proto.SigningParams{SandboxID: "sbx_1", Signing: nil, Version: 6})
	if _, err := h.Call(context.Background(), proto.MethodSigning, p6Clear, nil); err == nil {
		t.Fatal("expected first v6 clear to fail")
	}
	if _, err := h.Call(context.Background(), proto.MethodSigning, p6Clear, nil); err != nil {
		t.Fatalf("same-version retry failed: %v", err)
	}
	if got := tier.current["sbx_1"]; got != nil || tier.SigningVersion("sbx_1") != 6 {
		t.Fatalf("clear at v6 didn't stick: current=%+v version=%d", got, tier.SigningVersion("sbx_1"))
	}

	// Stale enable (v5) after clear at v6: ignored, signing stays cleared.
	if _, err := h.Call(context.Background(), proto.MethodSigning, p5, nil); err != nil {
		t.Fatal(err)
	}
	if got := tier.current["sbx_1"]; got != nil {
		t.Fatalf("stale enable after clear restored key: %+v", got)
	}

	// Reconnecting has the key fetched again while keeping the monotonic version floor.
	mu.Lock()
	fetchVersion = 6
	mu.Unlock()
	if _, err := store.Get(context.Background(), "sbx_1"); err != nil {
		t.Fatal(err)
	}
	fetchesBeforeReconnecting := len(*calls)
	h.recheckSecrets(time.Now().Add(time.Hour))
	if store.MinVersion("sbx_1") != 6 {
		t.Fatalf("reconnecting lost floor: %d", store.MinVersion("sbx_1"))
	}
	if _, err := store.Get(context.Background(), "sbx_1"); err != nil || len(*calls) != fetchesBeforeReconnecting+1 {
		t.Fatalf("reconnecting didn't fetch the signing key again: err=%v calls=%d (before %d)", err, len(*calls), fetchesBeforeReconnecting)
	}
}

// A start or resume of a sandbox that runs already takes the signing key it carries, or its clear, as a sandbox.signing
// does; one with an older key, or that states none, leaves the key it has.
func TestAStartOfARunningSandboxTakesItsSigningKey(t *testing.T) {
	for _, method := range []string{proto.MethodStart, proto.MethodResume} {
		tier := &signingTier{name: microvm.Tier}
		h, _ := newSigningHost(t, microvm.Tier, tier)
		key := func(version int64) *proto.GitSigning {
			return &proto.GitSigning{Format: "ssh", KeyID: fmt.Sprint("key_", version), Version: version}
		}
		for _, c := range []struct {
			name string
			p    proto.ResumeParams
			want string
		}{
			{"a key", proto.ResumeParams{GitSigning: key(2), SigningVersion: 2}, "key_2"},
			{"an older key", proto.ResumeParams{GitSigning: key(1), SigningVersion: 1}, "key_2"},
			{"nothing", proto.ResumeParams{}, "key_2"},
			{"a clear", proto.ResumeParams{ClearGitSigning: true, SigningVersion: 3}, ""},
		} {
			c.p.SandboxID = "sbx_1"
			if err := call(t, h, method, c.p); err != nil {
				t.Fatalf("%s with %s: %v", method, c.name, err)
			}
			got := ""
			if held := tier.current["sbx_1"]; held != nil {
				got = held.KeyID
			}
			if got != c.want {
				t.Fatalf("%s with %s: signs with %q, not %q", method, c.name, got, c.want)
			}
		}
		if floor := h.signing.Store().MinVersion("sbx_1"); floor != 3 {
			t.Fatalf("%s: a key of version %d is still used", method, floor)
		}
	}
}

func TestSandboxSigningOfATierWithoutIt(t *testing.T) {
	h, _ := newSigningHost(t, isolate.Tier, isolateTier{})
	params, _ := json.Marshal(proto.SigningParams{SandboxID: "sbx_1", Signing: &proto.GitSigning{Format: "gpg"}, Version: 1})
	var perr *proto.Error
	if _, err := h.Call(context.Background(), proto.MethodSigning, params, nil); !errors.As(err, &perr) || perr.Code != proto.ErrUnsupported {
		t.Fatalf("a key for an isolate: %v", err)
	}
	// None is what it has already.
	params, _ = json.Marshal(proto.SigningParams{SandboxID: "sbx_1", Version: 2})
	if _, err := h.Call(context.Background(), proto.MethodSigning, params, nil); err != nil {
		t.Fatal(err)
	}
}

func TestFactsAdvertiseGitSigning(t *testing.T) {
	h, _ := newSigningHost(t, microvm.Tier, &signingTier{name: microvm.Tier})
	if !slices.Contains(h.makeFacts().Features, proto.FeatureGitSigning) {
		t.Fatalf("a microVM host doesn't report %s", proto.FeatureGitSigning)
	}
	h, _ = newSigningHost(t, isolate.Tier, isolateTier{})
	if slices.Contains(h.makeFacts().Features, proto.FeatureGitSigning) {
		t.Fatal("a host without microVMs reports it")
	}
}

// Stop and delete drop the host's copy of the key, and the store's floor with it.
func TestForgetSigningDropsTheKey(t *testing.T) {
	h, calls := newSigningHost(t, microvm.Tier, &signingTier{name: microvm.Tier})
	store := h.signing.Store()
	h.requireSigning("sbx_1", &proto.GitSigning{Version: 1})
	h.requireSigning("sbx_1", nil)
	if store.MinVersion("sbx_1") != 1 {
		t.Fatalf("floor %d", store.MinVersion("sbx_1"))
	}
	if _, err := store.Get(context.Background(), "sbx_1"); err != nil {
		t.Fatal(err)
	}
	h.forgetSandbox("sbx_1")
	if store.MinVersion("sbx_1") != 0 {
		t.Fatal("the floor stayed")
	}
	if _, err := store.Get(context.Background(), "sbx_1"); err != nil || len(*calls) != 2 {
		t.Fatalf("the key stayed: %v %v", err, *calls)
	}
	// A host without signing (a test's) has nothing to forget.
	(&Host{}).forgetSigning("sbx_1")
	(&Host{}).requireSigning("sbx_1", &proto.GitSigning{Version: 1})
}

func TestSigningBatcher(t *testing.T) {
	w := newSigningWire(false)
	b := w.batcher()
	for i := range 250 {
		b.add(proto.SigningRecord{At: int64(i), SandboxID: "sbx_1", Allowed: i%2 == 0, Format: "gpg", ObjectType: "commit"})
	}
	b.flush()
	if len(w.sent) != 3 || len(w.sent[0].Signing) != signingBatch || len(w.sent[1].Signing) != signingBatch || len(w.sent[2].Signing) != 50 {
		t.Fatalf("batches of %d", len(w.sent))
	}
	if r := w.sent[2].Signing[49]; r.At != 249 || r.Allowed || r.SandboxID != "sbx_1" {
		t.Fatalf("record %+v", r)
	}
	if e := w.sent[0]; e.Kind != "signing" || e.SigningBatch != 0 || e.SigningDropped != 0 {
		t.Fatalf("a Kantel that doesn't acknowledge them was asked to: %+v", e)
	}
	w.sent = nil
	// What is made while disconnected, or can't be sent, goes once it can, in order.
	link := w.link
	w.link = nil
	b.add(proto.SigningRecord{At: 1})
	if b.flush(); w.sent != nil {
		t.Fatalf("sent %v while disconnected", w.sent)
	}
	w.link, w.fail = link, true
	b.add(proto.SigningRecord{At: 2})
	if b.flush(); w.sent != nil {
		t.Fatalf("sent %v over a connection that has gone", w.sent)
	}
	w.fail = false
	if b.flush(); !slices.Equal(w.ats(), []int64{1, 2}) || len(b.buf) != 0 {
		t.Fatalf("sent %v once connected again, %d kept", w.ats(), len(b.buf))
	}

	// Past the buffer the newest go, refusals before what was signed, and how many is said once.
	w.sent, w.link = nil, nil
	for range signingBuffer - 1 {
		b.add(proto.SigningRecord{})
	}
	for range 10 {
		b.add(proto.SigningRecord{Allowed: true})
		b.add(proto.SigningRecord{})
	}
	signed := 0
	for _, r := range b.buf {
		if r.Allowed {
			signed++
		}
	}
	if len(b.buf) != signingBuffer || signed != 10 {
		t.Fatalf("buffer %d with %d signed", len(b.buf), signed)
	}
	w.link, w.fail = link, true
	b.flush()
	w.fail = false
	b.flush()
	if len(w.sent) != signingBuffer/signingBatch || w.sent[0].SigningDropped != 19 || w.sent[1].SigningDropped != 0 {
		t.Fatalf("%d batches, the first saying %d dropped", len(w.sent), w.sent[0].SigningDropped)
	}
	b.close()
	b.close()
}

// signingWire is the connection a signingBatcher sends on, and what went.
type signingWire struct {
	link *caller
	acks bool
	fail bool
	now  time.Time
	sent []proto.Event
}

func newSigningWire(acks bool) *signingWire {
	return &signingWire{link: &caller{}, acks: acks, now: time.Unix(1_800_000_000, 0)}
}

func (w *signingWire) batcher() *signingBatcher {
	b := newSigningBatcher("run", func() (*caller, bool) { return w.link, w.acks }, func(_ *caller, e proto.Event) error {
		if w.fail {
			return errors.New("connection gone")
		}
		w.sent = append(w.sent, e)
		return nil
	}, slog.New(slog.DiscardHandler))
	b.now = func() time.Time { return w.now }
	return b
}

// ats are the times of the records sent.
func (w *signingWire) ats() (at []int64) {
	for _, e := range w.sent {
		for _, r := range e.Signing {
			at = append(at, r.At)
		}
	}
	return at
}

func ids(e proto.Event) (out []string) {
	for _, r := range e.Signing {
		out = append(out, r.ID)
	}
	return out
}

// A decision is kept until Kantel says its batch is stored: sent again on the next connection, or on this one when no word
// comes, under the same ID, and then never again.
func TestSigningBatchesAreKeptUntilAcknowledged(t *testing.T) {
	w := newSigningWire(true)
	b := w.batcher()
	flushed := func() []proto.Event {
		w.sent = nil
		b.flush()
		return w.sent
	}
	b.add(proto.SigningRecord{Allowed: true})
	b.add(proto.SigningRecord{Allowed: true})
	first := flushed()
	if len(first) != 1 || first[0].SigningBatch == 0 || !slices.Equal(ids(first[0]), []string{"run-1", "run-2"}) {
		t.Fatalf("sent %+v", first)
	}
	// One made since doesn't wait for that batch's ack, nor bring the batch again.
	b.add(proto.SigningRecord{Allowed: true})
	second := flushed()
	if len(second) != 1 || !slices.Equal(ids(second[0]), []string{"run-3"}) {
		t.Fatalf("sent %+v, want the third alone", second)
	}
	// Only the batch named is let go of: another may not have been stored.
	b.acked(second[0].SigningBatch)
	b.acked(0)
	if got := flushed(); got != nil {
		t.Fatalf("sent %+v again before its time", got)
	}
	w.now = w.now.Add(signingResend)
	again := flushed()
	if len(again) != 1 || !slices.Equal(ids(again[0]), []string{"run-1", "run-2"}) {
		t.Fatalf("sent %+v with no ack, want the first two again", again)
	}
	// The ack of its first copy, slow to come, is the ack of this one, and of nothing made since.
	late := newSigningWire(true)
	slow := late.batcher()
	slow.add(proto.SigningRecord{Allowed: true})
	slow.flush()
	slow.add(proto.SigningRecord{Allowed: true})
	late.now = late.now.Add(signingResend)
	slow.flush()
	slow.acked(late.sent[0].SigningBatch)
	if len(late.sent) != 3 || len(slow.buf) != 1 || slow.buf[0].ID != "run-2" {
		t.Fatalf("kept %+v of %+v after a late ack", slow.buf, late.sent)
	}
	w.link = &caller{}
	moved := flushed()
	if len(moved) != 1 || !slices.Equal(ids(moved[0]), []string{"run-1", "run-2"}) {
		t.Fatalf("sent %+v on the next connection, want the first two again", moved)
	}
	b.acked(moved[0].SigningBatch)
	w.link = &caller{}
	if got := flushed(); got != nil || len(b.buf) != 0 {
		t.Fatalf("sent %+v after its ack", got)
	}

	// The bound holds with all of it sent, for a Kantel that never says.
	for range signingBuffer + 5 {
		b.add(proto.SigningRecord{Allowed: true})
		b.flush()
	}
	if len(b.buf) != signingBuffer || b.dropped != 5 {
		t.Fatalf("%d kept, %d dropped", len(b.buf), b.dropped)
	}
}

// Over the whole link: what a connection carried that Kantel never stored comes again on the next, and is let go of once
// Kantel says it has it.
func TestSigningDecisionsLostWithAConnectionComeAgainOnTheNext(t *testing.T) {
	carried := make(chan proto.Event, 10)
	var conns atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		if _, _, err := c.Read(r.Context()); err != nil { // the hello
			return
		}
		write := func(m proto.Message) {
			raw, _ := json.Marshal(m)
			_ = c.Write(r.Context(), websocket.MessageText, raw)
		}
		write(proto.Message{Type: "welcome", Welcome: &proto.Welcome{HostID: "host_a", HeartbeatSeconds: 60, SigningAcks: true}})
		first := conns.Add(1) == 1
		for {
			_, raw, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var m proto.Message
			if json.Unmarshal(raw, &m) != nil || m.Event == nil || m.Event.Kind != "signing" {
				continue
			}
			carried <- *m.Event
			if first {
				return
			}
			write(proto.Message{Type: "signing.ack", Acked: m.Event.SigningBatch})
		}
	}))
	t.Cleanup(srv.Close)
	h := newLifecycleHost(t, newLifecycleTier())
	h.tiers, h.order = map[string]Tier{}, nil
	h.cfg.ControlPlane, h.cfg.Credential, h.cfg.HostID = srv.URL, "khc_test", "host_a"
	h.version = "test"
	h.signingLog = newSigningBatcher(h.operations.run(), h.signingLink, h.sendSigning, h.log)
	h.signingLog.interval = 20 * time.Millisecond
	// An earlier run of the host went before Kantel had stored this one.
	earlier := newSigningWire(true).batcher()
	earlier.named = "earlier"
	if err := earlier.keepIn(filepath.Join(h.cfg.Root, "signing-decisions.jsonl")); err != nil {
		t.Fatal(err)
	}
	earlier.add(proto.SigningRecord{SandboxID: "sbx_0", Allowed: true})
	earlier.close()
	go h.signingLog.run()
	t.Cleanup(h.signingLog.close)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = h.Run(ctx, nil)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	h.signingLog.add(proto.SigningRecord{SandboxID: "sbx_1", Allowed: true})
	next := func() proto.Event {
		select {
		case e := <-carried:
			return e
		case <-time.After(30 * time.Second):
			t.Fatal("nothing was sent")
			return proto.Event{}
		}
	}
	lost, stored := next(), next()
	if len(lost.Signing) != 2 || !slices.Contains(ids(lost), "earlier-1") || !slices.Equal(ids(lost), ids(stored)) {
		t.Fatalf("carried %+v, then %+v", lost, stored)
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		h.signingLog.mu.Lock()
		kept := len(h.signingLog.buf)
		h.signingLog.mu.Unlock()
		if kept == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("still kept after its ack")
		}
	}
}

// The event Kantel receives: kind "signing", the records under "signing", with nothing of a key.
func TestSigningEventShape(t *testing.T) {
	raw, err := json.Marshal(proto.Event{Kind: "signing", At: 5, Signing: []proto.SigningRecord{{At: 4, SandboxID: "sbx_1", Allowed: false, Format: "ssh", ObjectType: "unknown", Reason: "no"}}})
	if err != nil {
		t.Fatal(err)
	}
	var back map[string]any
	_ = json.Unmarshal(raw, &back)
	records, _ := back["signing"].([]any)
	if back["kind"] != "signing" || len(records) != 1 {
		t.Fatalf("%s", raw)
	}
	if want := `{"at":4,"sandboxId":"sbx_1","allowed":false,"format":"ssh","objectType":"unknown","reason":"no"}`; !strings.Contains(string(raw), want) {
		t.Fatalf("%s", raw)
	}
}
