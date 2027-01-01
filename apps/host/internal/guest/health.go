package guest

import (
	"net"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// What the guest says of itself: whether its services are up, and what its image has.

func (s *Server) health(w http.ResponseWriter, _ *http.Request) {
	boot, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
	uptimeRaw, _ := os.ReadFile("/proc/uptime")
	uptime, _ := strconv.ParseFloat(strings.Fields(string(uptimeRaw) + " 0")[0], 64)
	var ready []string
	for name, port := range map[string]int{"ssh": PortSSH, "desktop": PortDesktop, "browser": PortBrowser, "stream": PortStream, "isolate": PortIsolate} {
		if conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), 50*time.Millisecond); err == nil {
			conn.Close()
			ready = append(ready, name)
		}
	}
	if _, err := os.Stat("/run/docker.sock"); err == nil {
		ready = append(ready, "docker")
	}
	if s.Injected && !slicesContains(ready, "ssh") {
		// The agent's own SSH server answers port 22's stream (sshServer).
		ready = append(ready, "ssh")
	}
	sort.Strings(ready)
	raw, _ := os.ReadFile(ReadyFile)
	expect := parseReady(string(raw))
	if len(expect) == 0 && s.Injected {
		expect = s.expected()
	}
	s.mu.Lock()
	id := ""
	if s.identity != nil {
		id = s.identity.SandboxID
	}
	s.mu.Unlock()
	writeJSON(w, 200, Health{OK: true, BootID: strings.TrimSpace(string(boot)), Uptime: uptime, Identity: id, Version: s.Version, Ready: ready, Expect: expect, Features: Features})
}

// Features is what this agent reports in Health.Features.
var Features = []string{proto.GuestFeatureRealTarget, proto.GuestFeatureFileParts}

// expected is what an injected agent's image runs, from what it has, so a template of a plain image (no ReadyFile)
// doesn't wait for a desktop it will never have. Always ssh: the agent's own, so never empty (which would mean "the
// host's defaults").
func (s *Server) expected() []string {
	s.expectOnce.Do(func() {
		c := Detect("/", s.Version, s.Init, true)
		s.expect = []string{"ssh"}
		if c.Desktop.Available {
			s.expect = append(s.expect, "desktop", "stream")
		}
		if c.Browser.Available {
			s.expect = append(s.expect, "browser")
		}
		if c.Docker.Available {
			s.expect = append(s.expect, "docker")
		}
	})
	return s.expect
}

func slicesContains(list []string, want string) bool {
	for _, v := range list {
		if v == want {
			return true
		}
	}
	return false
}

// capabilities reports what the image has (Detect), for the host to pass on as the sandbox's capabilities.guest.
func (s *Server) capabilities(w http.ResponseWriter, _ *http.Request) {
	pid1 := s.Init
	if pid1 == "" {
		pid1 = "systemd"
	}
	writeJSON(w, 200, Detect("/", s.Version, pid1, s.Injected))
}

// parseReady reads a ReadyFile: one service per line; blank lines and # comments are skipped.
func parseReady(raw string) []string {
	var names []string
	for _, line := range strings.Split(raw, "\n") {
		if name := strings.TrimSpace(line); name != "" && !strings.HasPrefix(name, "#") {
			names = append(names, name)
		}
	}
	return names
}
