package microvm

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// A running guest's agent is asked to trust the certificates without the sandbox's lock, which a stop takes. One from before
// it could is unsupported, and nothing is said to be trusted.
func TestSetTrustOfARunningSandbox(t *testing.T) {
	s := &sandbox{meta: meta{ID: "sbx_1", State: proto.StateRunning}}
	m := &Manager{sandboxes: map[string]*sandbox{"sbx_1": s}}
	given := ""
	agent := http.NewServeMux()
	agent.HandleFunc("POST /trust", func(w http.ResponseWriter, r *http.Request) {
		var req guest.TrustRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		given = req.CACert
		_ = json.NewEncoder(w).Encode(guest.TrustEvent{Trusted: true})
		_ = json.NewEncoder(w).Encode(guest.TrustEvent{Done: true})
	})
	s.guest = guest.NewClient(handlerAgent(t, agent))
	trusted := 0
	set := func() error {
		return m.SetTrust(context.Background(), "sbx_1", "certificates", func() {
			trusted++
			if !s.mu.TryLock() {
				t.Error("the sandbox waits for its guest")
				return
			}
			s.mu.Unlock()
		})
	}
	if err := set(); err != nil || given != "certificates" || trusted != 1 {
		t.Fatalf("given %q, trusted %d times: %v", given, trusted, err)
	}

	s.guest = guest.NewClient(handlerAgent(t, http.NewServeMux()))
	var perr *proto.Error
	if err := set(); !errors.As(err, &perr) || perr.Code != proto.ErrUnsupported || trusted != 1 {
		t.Fatalf("an older agent: %v, trusted %d times", err, trusted)
	}
}
