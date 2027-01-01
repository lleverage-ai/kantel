package microvm

import (
	"context"
	"fmt"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// listenSigning serves a running sandbox's guest its Git signing (with or without a key: kantel-sign and the doctor
// ask). A socket that can't be made leaves Git in it unable to sign; the sandbox runs.
func (m *Manager) listenSigning(s *sandbox) {
	if m.cfg.Signing == nil {
		return
	}
	if err := m.cfg.Signing.Listen(s.meta.ID, s.vmDir(), fc.VsockSocket); err != nil {
		m.log.Warn("git signing socket", "sandbox", s.meta.ID, "error", err)
	}
}

// closeSigning stops serving a sandbox whose VM has gone, and drops its key from the host's memory.
func (m *Manager) closeSigning(s *sandbox) {
	if m.cfg.Signing != nil {
		m.cfg.Signing.Close(s.meta.ID)
	}
}

// nextGitSigning is a resume's or fork's signing key: none when it clears it, else the one it gives, else the one the
// sandbox (or the fork's source) has.
func nextGitSigning(current, given *proto.GitSigning, clear bool) *proto.GitSigning {
	switch {
	case clear:
		return nil
	case given != nil:
		return given
	default:
		return current
	}
}

// guestSigning is the guest's form of a sandbox's signing key (nil for none).
func guestSigning(g *proto.GitSigning) *guest.GitSigningConfig {
	if g == nil {
		return nil
	}
	return &guest.GitSigningConfig{Format: g.Format, KeyID: g.KeyID, Fingerprint: g.Fingerprint, PublicKey: g.PublicKey}
}

func signingVersionOf(g *proto.GitSigning, version int64) int64 {
	if g != nil && g.Version > version {
		return g.Version
	}
	return version
}

func (s *sandbox) signingVersion() int64 {
	return signingVersionOf(s.meta.GitSigning, s.meta.SigningVersion)
}

// SigningVersion is the newest Git signing revision accepted for sandbox id (0 when none has been accepted).
func (m *Manager) SigningVersion(id string) int64 {
	s, err := m.get(id)
	if err != nil {
		return 0
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.signingVersion()
}

// SetSigning replaces a sandbox's Git signing key (its public half: nil for none) in meta.json; a running guest is then
// to be told (TellSigning). Notifications older than the sandbox's accepted SigningVersion are ignored.
func (m *Manager) SetSigning(id string, cfg *proto.GitSigning, version int64) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	incoming := signingVersionOf(cfg, version)
	if incoming > 0 && incoming < s.signingVersion() {
		return nil
	}
	s.meta.GitSigning = cfg
	if incoming > s.meta.SigningVersion {
		s.meta.SigningVersion = incoming
	}
	if err := m.writeMeta(s); err != nil {
		return err
	}
	if s.meta.State != proto.StateRunning || s.guest == nil {
		return nil
	}
	m.listenSigning(s)
	return nil
}

// TellSigning has a running sandbox's guest sign with the key the sandbox has, or not at all. It waits for the guest
// without the sandbox's lock: a stop or a change of its rules doesn't. A guest agent from before POST /signing keeps its
// configuration until its next boot, resume or fork.
func (m *Manager) TellSigning(ctx context.Context, id string) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	client, cfg := s.guest, guestSigning(s.meta.GitSigning)
	running := s.meta.State == proto.StateRunning && client != nil
	s.mu.Unlock()
	if !running {
		return nil
	}
	if err := client.SetSigning(ctx, cfg); err != nil {
		if guest.IsNotFound(err) {
			m.log.Warn("the guest agent predates git signing; its configuration changes at its next boot", "sandbox", id)
			return nil
		}
		return fmt.Errorf("git signing: %w", err)
	}
	return nil
}
