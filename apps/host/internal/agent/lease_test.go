package agent

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
	"github.com/lleverage-ai/kantel/apps/host/internal/signing"
)

// What the host has fetched is used for secretsLease after it last heard from Kantel and no longer, and is fetched again
// once it can be.
func TestFetchedSecretsEndWithTheirLease(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := hostWith(t, &signingTier{})
		h.secrets = protect.NewStore(h.fetchSecrets)
		h.signing = signing.NewManager(signing.NewStore(h.fetchSigning))
		up := newFakeLink(func(m proto.Message) *proto.Message {
			if m.Method == proto.MethodSigningFetch {
				return &proto.Message{Type: "result", ID: m.ID, Result: json.RawMessage(`{"version":1}`)}
			}
			return secretsAnswer(m)
		})
		link := func(c *caller) {
			h.mu.Lock()
			h.link = c
			h.mu.Unlock()
		}
		both := func() (error, error) {
			_, value := h.secrets.Snapshot(context.Background(), "sbx_1")
			_, key := h.signing.Store().Get(context.Background(), "sbx_1")
			return value, key
		}
		used := func(when string) {
			t.Helper()
			if value, key := both(); value != nil || key != nil {
				t.Fatalf("%s: the values %v, the key %v", when, value, key)
			}
		}
		// A connection whose calls fail as Kantel's own answers would: it is there, but can't say.
		away := newFakeLink(func(m proto.Message) *proto.Message {
			return &proto.Message{Type: "result", ID: m.ID, Error: &proto.Error{Code: proto.ErrUnavailable, Message: "not now"}}
		})
		broken := newCaller(func(context.Context, proto.Message) error { return errors.New("broken pipe") })

		link(up.c)
		h.heard()
		used("connected")

		// Anything from Kantel renews it, for what was fetched before too.
		time.Sleep(secretsLease / 2)
		h.heard()
		link(nil)
		time.Sleep(secretsLease - time.Minute)
		used("just before the lease ends")
		// Welcomed again, but asked in vain: they have no longer for it.
		ends := h.heard()
		h.recheckSecrets(ends)
		for what, c := range map[string]*caller{"Kantel can't say yet": away.c, "the call can't be sent": broken} {
			link(c)
			used(what)
		}
		time.Sleep(time.Minute - time.Second)
		used("just before the lease they had ends")
		time.Sleep(2 * time.Second)
		if value, key := both(); !errors.Is(value, protect.ErrUnreached) || !errors.Is(key, signing.ErrUnreached) {
			t.Fatalf("after the lease: the values %v, the key %v", value, key)
		}

		link(up.c)
		h.heard()
		used("connected again")
		// A link that is up but quiet stops nothing.
		time.Sleep(2 * secretsLease)
		used("after a quiet link")
		h.secretsEnding.Stop()
	})
}

// A host that reconnects fetches a sandbox's values again, so a change it wasn't told of takes effect.
func TestReconnectingFetchesSecretsAgain(t *testing.T) {
	var version atomic.Int64
	version.Store(1)
	drop := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		say := func(m proto.Message) error {
			raw, _ := json.Marshal(m)
			return c.Write(r.Context(), websocket.MessageText, raw)
		}
		if version.Load() == 1 {
			go func() {
				<-drop
				_ = c.CloseNow()
			}()
		}
		for {
			_, raw, err := c.Read(r.Context())
			if err != nil {
				return
			}
			var m proto.Message
			_ = json.Unmarshal(raw, &m)
			switch m.Type {
			case "hello":
				err = say(proto.Message{Type: "welcome", Welcome: &proto.Welcome{HostID: "host_a"}})
			case "call":
				table, _ := json.Marshal(proto.SecretsTable{Version: version.Load()})
				err = say(proto.Message{Type: "result", ID: m.ID, Result: table})
			}
			if err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	h := hostWith(t, &memoryTier{sandboxes: map[string]proto.SandboxInfo{}})
	h.cfg.ControlPlane, h.cfg.Credential, h.cfg.HostID, h.version = srv.URL, "khc_test", "host_a", "test"
	h.secrets = protect.NewStore(h.fetchSecrets)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = h.Run(ctx, nil)
	}()
	defer func() {
		cancel()
		<-done
	}()
	// The snapshot's ID is its fetch's.
	fetched := func() uint64 {
		t.Helper()
		for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			if h.connected() {
				if values, err := h.secrets.Snapshot(ctx, "sbx_1"); err == nil {
					return values.ID()
				}
			}
		}
		t.Fatal("the values were never fetched")
		return 0
	}
	first := fetched()
	if again := fetched(); again != first {
		t.Fatal("the values were fetched twice on one connection")
	}
	version.Store(2)
	close(drop)
	for deadline := time.Now().Add(15 * time.Second); fetched() == first; time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("the values of before are still used after reconnecting")
		}
	}
}

// Word from Kantel renews the lease. What holds the link for it, and goes on without it, doesn't.
func TestOnlyKantelsWordRenewsTheLease(t *testing.T) {
	for _, c := range []struct {
		m    proto.Message
		want bool
	}{
		{proto.Message{Type: "welcome"}, true},
		{proto.Message{Type: "usage.ack", Acked: 1}, true},
		{proto.Message{Type: "signing.ack", Acked: 1}, true},
		{proto.Message{Type: "result", ID: "h1", Result: json.RawMessage(`{}`)}, true},
		{proto.Message{Type: "result", ID: "h1", Error: &proto.Error{Code: proto.ErrUnavailable}}, false},
		{proto.Message{Type: "call", ID: "1", Method: proto.MethodList}, false},
	} {
		h := hostWith(t, &memoryTier{sandboxes: map[string]proto.SandboxInfo{}})
		s := &session{host: h, calls: newCaller(nil)}
		if c.m.Type != "call" {
			s.text(context.Background(), c.m, nil)
		}
		if got := fromKantel(c.m); got != c.want || (c.m.Type != "call" && !h.secretsEnd.IsZero() != c.want) {
			t.Errorf("%s %+v: renews %v, want %v", c.m.Type, c.m.Error, got, c.want)
		}
	}
}

// A welcome on the connection there is, which follows a time without Kantel behind it, has signing keys fetched again.
func TestALaterWelcomeHasKeysFetchedAgain(t *testing.T) {
	h, calls := newSigningHost(t, microvm.Tier, &signingTier{name: microvm.Tier})
	s := &session{host: h, calls: newCaller(nil)}
	for want := 1; want <= 2; want++ {
		for range 2 {
			if _, err := h.signing.Store().Get(context.Background(), "sbx_1"); err != nil || len(*calls) != want {
				t.Fatalf("%d fetches, not %d: %v", len(*calls), want, err)
			}
		}
		s.text(context.Background(), proto.Message{Type: "welcome", Welcome: &proto.Welcome{HostID: "host_a"}}, nil)
	}
}
