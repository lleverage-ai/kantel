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
		link(up.c)
		h.heard()
		used("connected")

		// Anything from Kantel renews it, for what was fetched before too.
		time.Sleep(secretsLease / 2)
		h.heard()
		link(nil)
		time.Sleep(secretsLease - time.Second)
		used("just before the lease ends")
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
		h.secretsEnd.Stop()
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
