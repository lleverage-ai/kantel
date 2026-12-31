package agent

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func stateOf(t *testing.T, h *Host, id string) string {
	t.Helper()
	raw, _ := json.Marshal(proto.SandboxRef{SandboxID: id})
	got, err := h.Call(context.Background(), proto.MethodGet, raw, nil)
	var pe *proto.Error
	if errors.As(err, &pe) && pe.Code == proto.ErrNotFound {
		return "none"
	}
	if err != nil {
		t.Fatal(err)
	}
	return got.(proto.SandboxInfo).State
}

func listed(h *Host, id string) string {
	state := "none"
	for _, info := range h.making.list() {
		if info.ID == id {
			state = info.State
		}
	}
	return state
}

// A sandbox a create or fork is still to make is starting, never one the host doesn't have: a live fork's tier has it
// only once its source's snapshot is taken, and a control plane that asked meanwhile would write it off.
func TestSandboxBeingMadeIsNamed(t *testing.T) {
	for name, making := range map[string]struct {
		method string
		params any
	}{
		"a create": {proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_new"}},
		"a fork":   {proto.MethodFork, proto.ForkParams{SandboxID: "sbx_source", NewID: "sbx_new"}},
	} {
		for _, fails := range []bool{false, true} {
			t.Run(name, func(t *testing.T) {
				tier := newLifecycleTier()
				h := newLifecycleHost(t, tier)
				if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_source"}); err != nil {
					t.Fatal(err)
				}
				if got := stateOf(t, h, "sbx_new"); got != "none" {
					t.Fatalf("before it is asked for: %s", got)
				}
				tier.hold = make(chan struct{})
				if fails {
					tier.failCreate = 1
				}
				ended := goCall(h, making.method, making.params)
				for tier.inside.Load() == 0 {
					time.Sleep(time.Millisecond)
				}
				if got := stateOf(t, h, "sbx_new"); got != proto.StateStarting {
					t.Fatalf("while it is made: %s", got)
				}
				if got := listed(h, "sbx_new"); got != proto.StateStarting {
					t.Fatalf("listed while it is made: %s", got)
				}
				close(tier.hold)
				err := <-ended
				want := proto.StateRunning
				if fails {
					want = "none"
				}
				if got := stateOf(t, h, "sbx_new"); got != want || (err != nil) != fails {
					t.Fatalf("once it has ended: %s (%v), want %s", got, err, want)
				}
				if got := listed(h, "sbx_new"); got != "none" {
					t.Fatalf("still listed as being made: %s", got)
				}
			})
		}
	}
}

func goCall(h *Host, method string, params any) <-chan error {
	raw, _ := json.Marshal(params)
	ended := make(chan error, 1)
	go func() {
		_, err := h.Call(context.Background(), method, raw, nil)
		ended <- err
	}()
	return ended
}
