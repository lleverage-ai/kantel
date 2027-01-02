package microvm

import (
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func egressMode(e *proto.Egress) string {
	if e == nil || e.Mode == "" {
		return network.EgressOpen
	}
	return e.Mode
}

func (m *Manager) attach(s *sandbox, slot int) {
	if m.cfg.Attach != nil {
		m.cfg.Attach(slot, s.meta.ID, s.meta.Owner, s.meta.Egress)
	}
}

func (m *Manager) detach(slot int) {
	if m.cfg.Detach != nil {
		m.cfg.Detach(slot)
	}
}

// dropLink removes the network link of a sandbox whose VM has gone, if it has one. Called with s.mu held.
func (m *Manager) dropLink(s *sandbox) {
	m.removeLink(s.link)
	s.link, s.networkOff = nil, false
}

// removeLink removes a network link, where there is one, whose VM has gone: its slot is another's from then on.
func (m *Manager) removeLink(link *network.Link) {
	if link == nil {
		return
	}
	m.detach(link.Slot)
	m.cfg.Network.Remove(*link)
}

// networkOffReason is what a running sandbox's health says while its network is off.
const networkOffReason = "Its network is off: the host couldn't put its firewall rules in place, and keeps trying"

// setNetworkOff notes that s's network is off, or on again, and reports it. Called with s.mu held.
func (m *Manager) setNetworkOff(s *sandbox, off bool) {
	s.networkOff = off
	// The report's stamp moves on; whether its agent answers stays as it is.
	s.setUnresponsive(s.unresponsive)
	m.emit(s)
}

// restoreNetwork tries to put a running sandbox's network back while it is off. Called with s.mu held.
func (m *Manager) restoreNetwork(s *sandbox) {
	if !s.networkOff || s.link == nil {
		return
	}
	if err := m.cfg.Network.Restore(*s.link); err != nil {
		m.log.Warn("sandbox's network is still off", "sandbox", s.meta.ID, "error", err)
		return
	}
	m.log.Info("sandbox's network is on again", "sandbox", s.meta.ID)
	m.setNetworkOff(s, false)
}

// EgressOf answers a sandbox's egress as it keeps it in meta.json (CA certificate included).
func (m *Manager) EgressOf(id string) (*proto.Egress, error) {
	s, err := m.get(id)
	if err != nil {
		return nil, err
	}
	// One an operation holds answers as it was last written, without waiting: forks of a sandbox come to it while it is
	// paused for the first (captures).
	var egress *proto.Egress
	if s.mu.TryLock() {
		egress = s.meta.Egress
		s.mu.Unlock()
	} else if kept := s.kept.Load(); kept != nil {
		egress = kept.Egress
	} else {
		s.mu.Lock()
		egress = s.meta.Egress
		s.mu.Unlock()
	}
	if egress == nil {
		return nil, nil
	}
	e := *egress
	return &e, nil
}

// SetEgress replaces a sandbox's egress: a running one's rules, upstream and headers change at once, and so does a
// move to or from "none" (the only mode the network itself knows about).
func (m *Manager) SetEgress(id string, e *proto.Egress) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.meta.Egress = e
	running, slot := s.meta.State == proto.StateRunning, s.meta.Slot
	err = m.writeMeta(s)
	if running {
		m.attach(s, slot)
		// A move to or from "none" opens or shuts the proxy to it at once; the rest is the proxy's rules.
		if s.link != nil {
			if nerr := m.cfg.Network.SetEgress(s.link, egressMode(e)); nerr != nil {
				m.setNetworkOff(s, true)
				if err == nil {
					err = nerr
				}
			}
		}
	}
	s.mu.Unlock()
	return err
}
