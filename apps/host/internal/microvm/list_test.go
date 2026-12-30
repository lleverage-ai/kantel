package microvm

import (
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// A sandbox an operation holds is listed as it was last seen: the host's hello waits for no create or stop.
func TestListDoesntWaitForASandboxAnOperationHolds(t *testing.T) {
	busy := &sandbox{dir: t.TempDir(), meta: meta{ID: "sbx_busy", State: proto.StateRunning}}
	free := &sandbox{dir: t.TempDir(), meta: meta{ID: "sbx_free", State: proto.StateStopped}}
	m := &Manager{sandboxes: map[string]*sandbox{"sbx_busy": busy, "sbx_free": free}}
	m.List()
	busy.mu.Lock()
	defer busy.mu.Unlock()
	busy.meta.State = proto.StateStopped
	listed := make(chan map[string]string, 1)
	go func() {
		states := map[string]string{}
		for _, info := range m.List() {
			states[info.ID] = info.State
		}
		listed <- states
	}()
	select {
	case states := <-listed:
		if len(states) != 2 || states["sbx_busy"] != proto.StateRunning || states["sbx_free"] != proto.StateStopped {
			t.Fatalf("listed %v", states)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the list waited for the sandbox held")
	}
}
