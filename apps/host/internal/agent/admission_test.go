package agent

import (
	"context"
	"errors"
	"testing"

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

func (a *admittedTier) Admission(id string) string { return a.admissions[id] }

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
	}{
		"its own":                {"adm_1", "adm_1", true},
		"another's":              {"adm_2", "adm_1", false},
		"one made with no name":  {"", "adm_1", true},
		"a delete with no name":  {"adm_2", "", true},
		"neither with one named": {"", "", true},
	} {
		t.Run(name, func(t *testing.T) {
			tier := &admittedTier{newLifecycleTier(), map[string]string{}}
			h := newLifecycleHost(t, tier.lifecycleTier)
			h.tiers[microvm.Tier] = tier
			if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Admission: c.made}); err != nil {
				t.Fatal(err)
			}
			unlock := h.lifecycle.lock("sbx_1")
			ended := goCall(h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Admission: c.asked})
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
