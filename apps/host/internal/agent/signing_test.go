package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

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
	var mu sync.Mutex
	var batches [][]proto.SigningRecord
	fail, live := false, true
	b := newSigningBatcher(func(batch []proto.SigningRecord) error {
		mu.Lock()
		defer mu.Unlock()
		if fail {
			return errors.New("connection gone")
		}
		batches = append(batches, batch)
		return nil
	}, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return live
	})
	for i := range 250 {
		b.add(proto.SigningRecord{At: int64(i), SandboxID: "sbx_1", Allowed: i%2 == 0, Format: "gpg", ObjectType: "commit"})
	}
	b.flush()
	mu.Lock()
	if len(batches) != 3 || len(batches[0]) != signingBatch || len(batches[1]) != signingBatch || len(batches[2]) != 50 {
		t.Fatalf("batches of %d", len(batches))
	}
	if r := batches[2][49]; r.At != 249 || r.Allowed || r.SandboxID != "sbx_1" {
		t.Fatalf("record %+v", r)
	}
	batches, live = nil, false
	mu.Unlock()
	// What is made while disconnected, or can't be sent, goes once it can, in order.
	sent := func() (at []int64) {
		b.flush()
		mu.Lock()
		defer mu.Unlock()
		for _, batch := range batches {
			for _, r := range batch {
				at = append(at, r.At)
			}
		}
		return at
	}
	b.add(proto.SigningRecord{At: 1})
	if got := sent(); got != nil {
		t.Fatalf("sent %v while disconnected", got)
	}
	mu.Lock()
	live, fail = true, true
	mu.Unlock()
	b.add(proto.SigningRecord{At: 2})
	if got := sent(); got != nil {
		t.Fatalf("sent %v over a connection that has gone", got)
	}
	mu.Lock()
	fail = false
	mu.Unlock()
	if got := sent(); !slices.Equal(got, []int64{1, 2}) || b.dropped != 0 {
		t.Fatalf("sent %v once connected again, %d dropped", got, b.dropped)
	}

	// Past the buffer the newest go, refusals before what was signed.
	for range signingBuffer - 1 {
		b.add(proto.SigningRecord{})
	}
	for range 10 {
		b.add(proto.SigningRecord{Allowed: true})
		b.add(proto.SigningRecord{})
	}
	b.mu.Lock()
	signed := 0
	for _, r := range b.buf {
		if r.Allowed {
			signed++
		}
	}
	if len(b.buf) != signingBuffer || signed != 10 || b.dropped != 19 {
		t.Fatalf("buffer %d with %d signed, dropped %d", len(b.buf), signed, b.dropped)
	}
	b.mu.Unlock()
	b.close()
	b.close()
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
