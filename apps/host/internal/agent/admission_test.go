package agent

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// admittedTier is a lifecycleTier that keeps what each sandbox was made for, as the tiers' meta.json does.
type admittedTier struct {
	*lifecycleTier
	admissions map[string]string
}

func (a *admittedTier) Create(ctx context.Context, p proto.CreateParams) (proto.SandboxInfo, error) {
	info, err := a.lifecycleTier.Create(ctx, p)
	if err == nil {
		a.admissions[p.SandboxID] = p.Admission
	}
	return info, err
}

func (a *admittedTier) Get(id string) (proto.SandboxInfo, error) {
	info, err := a.lifecycleTier.Get(id)
	info.Admission = a.admissions[id]
	return info, err
}

func (a *admittedTier) Delete(_ context.Context, id string) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	delete(a.running, id)
	return nil
}

// A delete of what one attempt at a sandbox made leaves what another made since, even where it was sent first and waited
// for the sandbox's lock meanwhile.
func TestDeleteOfOneAdmissionLeavesAnothers(t *testing.T) {
	for name, c := range map[string]struct {
		made, asked string
		goes        bool
		unnamed     bool
	}{
		"its own":                {"adm_1", "adm_1", true, false},
		"another's":              {"adm_2", "adm_1", false, false},
		"one made with no name":  {"", "adm_1", true, false},
		"a delete with no name":  {"adm_2", "", true, false},
		"neither with one named": {"", "", true, false},
		"one with no name, only": {"", "", true, true},
		"a named one, not that":  {"adm_2", "", false, true},
	} {
		t.Run(name, func(t *testing.T) {
			tier := &admittedTier{newLifecycleTier(), map[string]string{}}
			h := newLifecycleHost(t, tier.lifecycleTier)
			h.tiers[microvm.Tier] = tier
			if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Admission: c.made}); err != nil {
				t.Fatal(err)
			}
			unlock := h.lifecycle.lock("sbx_1")
			ended := goCall(h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Admission: c.asked, Unnamed: c.unnamed})
			unlock()
			err := <-ended
			var pe *proto.Error
			if !c.goes && (!errors.As(err, &pe) || pe.Code != proto.ErrNotFound) {
				t.Fatalf("answered %v, not that it has none", err)
			}
			if c.goes && err != nil {
				t.Fatal(err)
			}
			if tier.running["sbx_1"] == c.goes {
				t.Fatalf("deleted: %v, want %v", !tier.running["sbx_1"], c.goes)
			}
		})
	}
}

// A create or fork that comes once its placement was given up on makes nothing: another placement may have its ID.
func TestNothingIsMadeForAnEndedAdmission(t *testing.T) {
	tier := &admittedTier{newLifecycleTier(), map[string]string{}}
	h := newLifecycleHost(t, tier.lifecycleTier)
	h.tiers[microvm.Tier] = tier
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_source"}); err != nil {
		t.Fatal(err)
	}
	var pe *proto.Error
	// The delete finds nothing, as the create it is of hasn't come.
	err := call(t, h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Admission: "adm_1"})
	if !errors.As(err, &pe) || pe.Code != proto.ErrNotFound {
		t.Fatalf("the delete: %v", err)
	}
	for method, params := range map[string]any{
		proto.MethodCreate: proto.CreateParams{SandboxID: "sbx_1", Admission: "adm_1"},
		proto.MethodFork:   proto.ForkParams{SandboxID: "sbx_source", NewID: "sbx_1", Admission: "adm_1"},
	} {
		if err := call(t, h, method, params); !errors.As(err, &pe) || pe.Code != proto.ErrConflict {
			t.Fatalf("a late %s: %v", method, err)
		}
	}
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Admission: "adm_2"}); err != nil {
		t.Fatalf("the next placement's: %v", err)
	}
}

func TestEndedAdmissionsAreForgottenInTime(t *testing.T) {
	e := endedAdmissions{at: map[string]time.Time{"adm_old": time.Now().Add(-endedAdmissionsKept - time.Second)}}
	e.add("adm_new")
	if e.refuse("sbx_1", "adm_old") != nil || e.refuse("sbx_1", "adm_new") == nil || len(e.at) != 1 {
		t.Fatalf("kept %v", e.at)
	}
}
