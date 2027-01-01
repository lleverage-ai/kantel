package microvm

import (
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"maps"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// identity is what a sandbox is told after a restore.
func (m *Manager) identity(s *sandbox, fresh bool) guest.Identity {
	id := guest.Identity{
		SandboxID:  s.meta.ID,
		Hostname:   hostname(s.meta.ID),
		Address:    s.link.GuestCIDR(),
		MAC:        s.link.MAC,
		Gateway:    s.link.HostIP.String(),
		Entropy:    randomEntropy(),
		UnixTimeMs: time.Now().UnixMilli(),
		Fresh:      fresh,
		Env:        s.meta.Env,
		GitSigning: guestSigning(s.meta.GitSigning),
	}
	if fresh {
		id.SSHAuthorizedKeys = append([]string{}, s.meta.SSHKeys...)
	}
	// The host's egress proxy is a sandbox's only way out, whatever its mode (package network): "open" is the proxy
	// with no rules. With no route out there is no DNS to give either; the proxy resolves names.
	mode := egressMode(s.meta.Egress)
	if mode != network.EgressNone && m.cfg.ProxyPort > 0 {
		// The user is the sandbox's label for its requests ("sandbox" is none). Its password is empty, and given: with
		// none, git asks for one, and with no terminal (an exec, a clone at start) fails rather than connecting.
		proxy := fmt.Sprintf("http://sandbox:@%s:%d", s.link.HostIP, m.cfg.ProxyPort)
		id.ProxyEnv = map[string]string{
			"HTTP_PROXY": proxy, "HTTPS_PROXY": proxy, "http_proxy": proxy, "https_proxy": proxy,
			"NO_PROXY": "localhost,127.0.0.1,::1", "no_proxy": "localhost,127.0.0.1,::1",
			// Node's fetch takes the proxy from the environment only when asked (Node 24 and later).
			"NODE_USE_ENV_PROXY": "1",
			// Node (and Bun) and Python's requests trust bundles of their own, not the system's: pointed at the system's,
			// they trust the egress proxy's CA too (installed there, and replaced there when the intercepted hosts
			// change), so a protected variable's bound host works from them as from curl or git.
			"NODE_EXTRA_CA_CERTS": systemCABundle,
			"REQUESTS_CA_BUNDLE":  systemCABundle,
		}
	}
	if s.meta.Egress != nil {
		id.CACert = s.meta.Egress.CACert
	}
	return id
}

// systemCABundle is the guest's system trust store, as update-ca-certificates writes it.
const systemCABundle = "/etc/ssl/certs/ca-certificates.crt"

func hostname(id string) string {
	name := strings.ToLower(id)
	name = strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '-' {
			return r
		}
		return '-'
	}, name)
	if len(name) > 60 {
		name = name[:60]
	}
	return name
}

func randomEntropy() string {
	buf := make([]byte, 64)
	_, _ = rand.Read(buf)
	return base64.StdEncoding.EncodeToString(buf)
}

// SetEnv replaces a sandbox's env in meta.json: what its identity carries from its next boot (a start, a resume, a
// restore) and what a fork with none of its own inherits. A running guest's env file is the caller's to rewrite.
func (m *Manager) SetEnv(id string, env map[string]string) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.takeEnv(env)
	return m.writeMeta(s)
}

// EnvOf is the env a sandbox has in meta.json.
func (m *Manager) EnvOf(id string) (map[string]string, error) {
	s, err := m.get(id)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return maps.Clone(s.meta.Env), nil
}

// SetUpFence is the fence kept of a sandbox's path, zero for none.
func (m *Manager) SetUpFence(id, path string) proto.SetUpFence {
	s, err := m.get(id)
	if err != nil {
		return proto.SetUpFence{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.meta.SetUpFences[path]
}

// TakeSetUpFence keeps taken as the fence of a sandbox's path in meta.json, and lets go of those taken before since.
func (m *Manager) TakeSetUpFence(id, path string, taken proto.SetUpFence, since int64) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.meta.SetUpFences = s.meta.SetUpFences.With(path, taken, since)
	return m.writeMeta(s)
}

// takeEnv has the sandbox keep env in place of the one it has, once its meta is written. Called with s.mu held.
func (s *sandbox) takeEnv(env map[string]string) {
	s.meta.Env = nil
	if len(env) > 0 {
		s.meta.Env = maps.Clone(env)
	}
}
