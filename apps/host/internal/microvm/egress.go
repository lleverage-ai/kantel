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
	if s.link == nil {
		return
	}
	m.cfg.Network.Remove(*s.link)
	m.detach(s.link.Slot)
	s.link = nil
}

// EgressOf answers a sandbox's egress as it keeps it in meta.json (CA certificate included), which a fork with none
// of its own inherits.
func (m *Manager) EgressOf(id string) (*proto.Egress, error) {
	s, err := m.get(id)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meta.Egress == nil {
		return nil, nil
	}
	e := *s.meta.Egress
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
			if nerr := m.cfg.Network.SetEgress(s.link, egressMode(e)); nerr != nil && err == nil {
				err = nerr
			}
		}
	}
	s.mu.Unlock()
	return err
}
