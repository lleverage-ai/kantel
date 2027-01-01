package agent

import (
	"fmt"
	"net/netip"
	"slices"
	"strings"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// egressRules turns the control plane's egress for a sandbox into the proxy's rules. Allow and deny always apply (a
// restriction is never dropped); with the data path switched off, the sandbox's traffic goes direct rather than
// through the upstream the control plane named.
func (h *Host) egressRules(sandboxID, account string, e *proto.Egress) egress.Rules {
	r := egress.Rules{SandboxID: sandboxID, Account: account, Mode: h.cfg.Egress}
	if e == nil {
		return r.Stamped()
	}
	if e.Mode != "" {
		r.Mode = e.Mode
	}
	r.Allow, r.Deny, r.DefaultDeny = e.Allow, e.Deny, e.DefaultDeny
	r.PublicOnly = e.PublicOnly
	// Protected variables and grants apply whatever the data path: a placeholder is worthless unless swapped, and a
	// grant restricts.
	if e.Protected != nil {
		r.Protected = true
		r.Intercept = slices.Clone(e.Protected.Intercept)
	}
	for _, g := range e.Grants {
		r.Grants = append(r.Grants, egress.Grant{Action: g.Action, Host: g.Host, Methods: slices.Clone(g.Methods), Paths: slices.Clone(g.Paths), Rule: g.Rule})
	}
	if !h.cfg.ProxyDataPath {
		return r.Stamped()
	}
	r.Upstream, r.Token, r.AttributionKey, r.Headers = e.Upstream, e.Token, e.AttributionKey, e.Headers
	r.UpstreamCACert, r.UpstreamCredentials = e.CACert, e.UpstreamCredentials && e.Upstream != ""
	return r.Stamped()
}

// dropCredentials takes the upstream credentials an earlier Kantel sent off the host's disk, now this one answers for
// them (Welcome.UpstreamFetch): each sandbox's egress says instead that they are to be fetched. One whose record can't
// be written is tried again at the next welcome.
func (h *Host) dropCredentials() {
	for _, name := range h.order {
		t := h.tiers[name]
		r, ok := t.(egressReader)
		if !ok {
			continue
		}
		for _, info := range t.List() {
			if err := h.dropCredentialsOf(t, r, info.ID); err != nil {
				h.log.Warn("a sandbox's upstream credentials are still on disk", "sandbox", info.ID, "error", err)
			}
		}
	}
}

// dropCredentialsOf is dropCredentials for one sandbox. A tier takes an egress before it writes it, so one whose write
// failed no longer says it holds any: it is remembered, and written again as it is by then.
func (h *Host) dropCredentialsOf(t Tier, r egressReader, sandboxID string) error {
	held := func() (*proto.Egress, bool) {
		e, err := r.EgressOf(sandboxID)
		if err != nil {
			// Deleted, and its record with it (forgetSandbox).
			return nil, false
		}
		_, unwritten := h.undropped.Load(sandboxID)
		return e, unwritten || e.HoldsCredentials()
	}
	// Asked without the lock first: most sandboxes have none, and a long create or stop holds it.
	if _, holds := held(); !holds {
		return nil
	}
	defer h.lifecycle.lock(sandboxID)()
	e, holds := held()
	if !holds {
		// Given another egress meanwhile.
		return nil
	}
	h.undropped.Store(sandboxID, struct{}{})
	if err := t.SetEgress(sandboxID, e.ByReference()); err != nil {
		return err
	}
	h.undropped.Delete(sandboxID)
	return nil
}

// destinations is where the egress proxy may connect: public addresses, and the private ranges the operator allows;
// never the sandbox subnet.
func destinations(cfg Config) (egress.Destinations, error) {
	var d egress.Destinations
	subnet, err := netip.ParsePrefix(cfg.Subnet)
	if err != nil {
		return d, fmt.Errorf("sandbox subnet: %w", err)
	}
	d.Deny = []netip.Prefix{subnet.Masked()}
	for _, raw := range cfg.EgressAllowCIDRs {
		p, err := netip.ParsePrefix(strings.TrimSpace(raw))
		if err != nil {
			return d, fmt.Errorf("egressAllowCIDRs: %w", err)
		}
		d.Allow = append(d.Allow, p.Masked())
	}
	return d, nil
}

// liveRules are the rules a sandbox's traffic is judged by now, with the protected-table version its egress
// advertises required first: whichever way the egress came (sent, kept in meta.json, adopted at a restart, inherited
// by a fork), a table older than it is never used for that traffic.
func (h *Host) liveRules(sandboxID, owner string, e *proto.Egress) egress.Rules {
	h.requireProtected(sandboxID, e)
	return h.egressRules(sandboxID, owner, e)
}

func (h *Host) attachSlot(slot int, sandboxID, owner string, e *proto.Egress) {
	r := h.liveRules(sandboxID, owner, e)
	h.mu.Lock()
	h.bySlot[slot] = r
	h.mu.Unlock()
}

func (h *Host) detachSlot(slot int) {
	h.mu.Lock()
	delete(h.bySlot, slot)
	h.mu.Unlock()
}

func (h *Host) resolveAddr(addr netip.Addr) (egress.Rules, bool) {
	if h.net == nil {
		return egress.Rules{}, false
	}
	slot := h.net.SlotOf(addr)
	h.mu.Lock()
	defer h.mu.Unlock()
	r, ok := h.bySlot[slot]
	return r, ok
}
