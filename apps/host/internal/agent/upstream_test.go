package agent

import (
	"context"
	"encoding/json"
	"sync/atomic"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

const testUpstream = "http://gateway.example:3128"

// upstreamLink is a control plane that answers secrets.fetch with an upstream's credentials, when asked for them.
func upstreamLink(t *testing.T, key *atomic.Value) *fakeLink {
	return newFakeLink(func(m proto.Message) *proto.Message {
		var asked proto.SecretsFetch
		if err := json.Unmarshal(m.Params, &asked); err != nil || m.Method != proto.MethodSecretsFetch {
			t.Errorf("called %s %s", m.Method, m.Params)
		}
		table := proto.SecretsTable{Version: 1}
		if asked.Upstream {
			table.Upstream = &proto.UpstreamEntry{URL: testUpstream, Headers: map[string]string{"X-Key": key.Load().(string)}}
		}
		raw, _ := json.Marshal(table)
		return &proto.Message{Type: "result", ID: m.ID, Result: raw}
	})
}

// What an earlier control plane left on disk goes once this one answers for it, for what runs and what is stopped, and
// the sandbox's rules ask for it from then on.
func TestCredentialsLeaveTheDiskOnceTheyCanBeFetched(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	held := &proto.Egress{Mode: "proxy", Upstream: testUpstream, Headers: map[string]string{"X-Key": "s3cret"}, AttributionKey: "k1", Deny: []string{"evil.example"}, Revision: 4}
	for _, id := range []string{"sbx_runs", "sbx_stopped"} {
		if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: id, Egress: held}); err != nil {
			t.Fatal(err)
		}
	}
	tier.mu.Lock()
	tier.running["sbx_stopped"], tier.stopped["sbx_stopped"] = false, true
	tier.mu.Unlock()
	if r := h.egressRules("sbx_runs", "acc", held); r.UpstreamCredentials || r.Headers["X-Key"] != "s3cret" {
		t.Fatalf("an earlier control plane's egress: %+v", r)
	}
	// One whose record can't be written keeps them until the next welcome.
	tier.mu.Lock()
	tier.failSetEgress = 1
	tier.mu.Unlock()
	h.dropCredentials()
	h.dropCredentials()
	for _, id := range []string{"sbx_runs", "sbx_stopped"} {
		e, _ := tier.EgressOf(id)
		if e.HoldsCredentials() || !e.UpstreamCredentials {
			t.Fatalf("%s's egress on disk: %+v", id, e)
		}
		if e.Upstream != testUpstream || e.Revision != 4 || len(e.Deny) != 1 {
			t.Fatalf("%s lost its rules: %+v", id, e)
		}
		if r := h.liveRules(id, "acc", e); !r.UpstreamCredentials || r.Upstream != testUpstream || r.Headers != nil {
			t.Fatalf("%s's rules: %+v", id, r)
		}
	}
}

// A change of an upstream's header values comes as an egress that names the same upstream: they are fetched again.
func TestAnEgressUpdateFetchesTheCredentialsAgain(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	var key atomic.Value
	key.Store("first")
	h.link = upstreamLink(t, &key).c
	e := &proto.Egress{Mode: "proxy", Upstream: testUpstream, UpstreamCredentials: true}
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: e}); err != nil {
		t.Fatal(err)
	}
	has := func(want string) {
		t.Helper()
		up, err := h.secrets.Upstream(context.Background(), "sbx_1", testUpstream)
		if err != nil || up.Headers["X-Key"] != want {
			t.Fatalf("got %+v, %v, want %s", up, err, want)
		}
	}
	has("first")
	key.Store("second")
	has("first")
	if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: e}); err != nil {
		t.Fatal(err)
	}
	has("second")
}

// A host that passes nothing to upstreams asks for no credentials.
func TestCredentialsArentAskedForWithTheDataPathOff(t *testing.T) {
	h := newLifecycleHost(t, newLifecycleTier())
	h.cfg.ProxyDataPath = false
	var key atomic.Value
	key.Store("s3cret")
	h.link = upstreamLink(t, &key).c
	if table, err := h.fetchSecrets(context.Background(), "sbx_1"); err != nil || table.Upstream != nil {
		t.Fatalf("got %+v, %v", table, err)
	}
	if r := h.egressRules("sbx_1", "acc", &proto.Egress{Upstream: testUpstream, UpstreamCredentials: true}); r.UpstreamCredentials || r.Upstream != "" {
		t.Fatalf("rules %+v", r)
	}
}
