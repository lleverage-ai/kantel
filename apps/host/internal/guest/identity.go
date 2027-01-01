package guest

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"
	"time"

	"golang.org/x/crypto/ssh"
)

// Making the guest the sandbox it is: its name, network, clock, keys, certificates and variables.

// writeHostKey makes an ed25519 SSH host key in OpenSSH's format, without a process for ssh-keygen.
func writeHostKey(path, comment string) error {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	block, err := ssh.MarshalPrivateKey(priv, comment)
	if err != nil {
		return err
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		return err
	}
	if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
		return err
	}
	line := strings.TrimSpace(string(ssh.MarshalAuthorizedKey(sshPub)))
	return os.WriteFile(path+".pub", []byte(line+" "+comment+"\n"), 0o644)
}

func run(name string, args ...string) error {
	out, err := exec.Command(name, args...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s %s: %w: %s", name, strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (s *Server) setIdentity(w http.ResponseWriter, r *http.Request) {
	var id Identity
	if err := json.NewDecoder(r.Body).Decode(&id); err != nil {
		fail(w, 400, err)
		return
	}
	steps := map[string]float64{}
	if err := s.applyIdentity(&id, steps); err != nil {
		fail(w, 500, err)
		return
	}
	s.mu.Lock()
	s.identity = &id
	s.mu.Unlock()
	s.upstream.Store(proxyUpstream(id.ProxyEnv))
	writeJSON(w, 200, map[string]any{"ok": true, "stepsMs": steps})
}

// applyIdentity makes the guest the identity's machine, recording in steps how long each part took (ms).
func (s *Server) applyIdentity(id *Identity, steps map[string]float64) error {
	if s.identify != nil {
		return s.identify(id)
	}
	last := time.Now()
	step := func(name string) {
		now := time.Now()
		steps[name] += float64(now.Sub(last).Microseconds()) / 1000
		last = now
	}
	defer step("rest")
	if s.Injected {
		ensureAPIHome()
	}
	if id.Entropy != "" {
		if raw, err := base64.StdEncoding.DecodeString(id.Entropy); err == nil {
			_ = addEntropy(raw)
		}
	}
	if id.UnixTimeMs > 0 {
		tv := syscall.NsecToTimeval(id.UnixTimeMs * int64(time.Millisecond))
		_ = syscall.Settimeofday(&tv)
	}
	step("entropy+clock")
	if id.Hostname != "" {
		_ = syscall.Sethostname([]byte(id.Hostname))
		_ = os.WriteFile("/etc/hostname", []byte(id.Hostname+"\n"), 0o644)
		_ = os.WriteFile("/etc/hosts", []byte(fmt.Sprintf("127.0.0.1 localhost\n127.0.1.1 %s\n::1 localhost ip6-localhost ip6-loopback\n", id.Hostname)), 0o644)
	}
	if id.MAC != "" {
		// A restore keeps its template's MAC address: every clone would share one. virtio-net takes a new one while
		// up (Firecracker's TAP doesn't filter on it).
		if err := SetMAC("eth0", id.MAC); err != nil {
			return fmt.Errorf("eth0: %w", err)
		}
	}
	if id.Address != "" {
		// Over rtnetlink in this process, for any image (debian:trixie and busybox have no ip(8)), and because an ip
		// process costs tens of milliseconds in a just-restored VM.
		if err := ConfigureInterface("eth0", id.Address, id.Gateway); err != nil {
			return fmt.Errorf("eth0: %w", err)
		}
		step("ip")
	}
	if len(id.DNS) > 0 {
		var b strings.Builder
		for _, server := range id.DNS {
			fmt.Fprintf(&b, "nameserver %s\n", server)
		}
		_ = os.Remove("/etc/resolv.conf")
		_ = os.WriteFile("/etc/resolv.conf", []byte(b.String()), 0o644)
	}
	if err := os.MkdirAll("/etc/kantel", 0o755); err != nil {
		return err
	}
	if len(id.ProxyEnv) > 0 {
		var b strings.Builder
		keys := make([]string, 0, len(id.ProxyEnv))
		for k := range id.ProxyEnv {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			fmt.Fprintf(&b, "%s=%s\n", k, id.ProxyEnv[k])
		}
		_ = os.WriteFile("/etc/kantel/proxy.env", []byte(b.String()), 0o644)
	} else {
		_ = os.Remove("/etc/kantel/proxy.env")
	}
	writeAptProxy(aptProxyFile, len(id.ProxyEnv) > 0)
	changed, err := s.trust.set(id.CACert, func() error { return run(s.trustTool) })
	if err != nil {
		log.Printf("egress certificate: %v", err)
	}
	if changed {
		step("ca")
	}
	if id.Fresh {
		machineID := make([]byte, 16)
		_, _ = rand.Read(machineID)
		_ = os.WriteFile("/etc/machine-id", []byte(hex.EncodeToString(machineID)+"\n"), 0o444)
		_ = os.MkdirAll("/etc/ssh", 0o755)
		for _, f := range []string{"/etc/ssh/ssh_host_ed25519_key", "/etc/ssh/ssh_host_ed25519_key.pub", "/etc/ssh/ssh_host_rsa_key", "/etc/ssh/ssh_host_rsa_key.pub", "/etc/ssh/ssh_host_ecdsa_key", "/etc/ssh/ssh_host_ecdsa_key.pub"} {
			_ = os.Remove(f)
		}
		if err := writeHostKey("/etc/ssh/ssh_host_ed25519_key", id.Hostname); err != nil {
			return err
		}
		step("hostkey")
		// sshd fails to start with no host keys (a template, a fresh clone), so restart rather than try-restart, which
		// leaves a failed unit alone. An injected agent is the SSH server, and reads the key per connection.
		if !s.Injected {
			if err := run("systemctl", "restart", "--no-block", "ssh.service"); err != nil {
				return err
			}
		}
		step("sshd")
	}
	if id.SSHAuthorizedKeys != nil {
		home, uid, gid := "/home/user", 1000, 1000
		if u, err := LoginUser(""); err == nil && s.Injected {
			home = u.HomeDir
			uid, _ = strconv.Atoi(u.Uid)
			gid, _ = strconv.Atoi(u.Gid)
		}
		dir := filepath.Join(home, ".ssh")
		if err := os.MkdirAll(dir, 0o700); err == nil {
			_ = os.WriteFile(filepath.Join(dir, "authorized_keys"), []byte(strings.Join(id.SSHAuthorizedKeys, "\n")+"\n"), 0o600)
			_ = os.Chown(dir, uid, gid)
			_ = os.Chown(filepath.Join(dir, "authorized_keys"), uid, gid)
		}
	}
	writeEnv(EnvFile, id.Env)
	// Every boot, resume and fork matches the sandbox's key as it is now, none included. A failure leaves Git
	// unsigned rather than the sandbox unbooted (kantel-doctor reports it).
	if err := s.applyGitSigning(id.GitSigning); err != nil {
		log.Printf("git signing: %v", err)
	}
	// dockerd and Chromium use LocalProxyAddr, which follows the identity's proxy, so nothing restarts here: a restart
	// would stop a resumed or forked sandbox's containers and close its tabs (and, as a restored sandbox's monotonic
	// clock carries on from its template's, soon trips systemd's start limit).
	return nil
}

// addEntropy mixes bytes into the kernel's pool and credits them (RNDADDENTROPY).
func addEntropy(raw []byte) error {
	f, err := os.OpenFile("/dev/urandom", os.O_WRONLY, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	_, err = f.Write(raw)
	return err
}

// aptProxyFile points apt at the sandbox's egress proxy whatever environment it runs in. The image's sudo keeps the
// proxy variables (guest/rootfs/etc/sudoers.d/kantel-proxy), but a root shell that never had them, or an image from
// before that, would otherwise fail `apt-get update` on every source with "Temporary failure resolving": a sandbox has
// no way out but the proxy.
const aptProxyFile = "/etc/apt/apt.conf.d/90kantel-proxy"

// writeAptProxy writes path for an identity with a proxy (in an image with apt), through LocalProxyAddr so that it
// follows a fork's new proxy as dockerd does, and removes it for one without.
func writeAptProxy(path string, proxied bool) {
	if !proxied {
		_ = os.Remove(path)
		return
	}
	if info, err := os.Stat(filepath.Dir(path)); err != nil || !info.IsDir() {
		return
	}
	proxy := "http://" + LocalProxyAddr
	conf := "// Written by Kantel's guest agent at each start: apt goes through the sandbox's egress proxy, under sudo too.\n" +
		"Acquire::http::Proxy \"" + proxy + "\";\nAcquire::https::Proxy \"" + proxy + "\";\n"
	_ = os.WriteFile(path, []byte(conf), 0o644)
}

// EnvFile holds the sandbox's own variables, which every command gets, as does a systemd unit that reads it
// (EnvironmentFile=-/etc/kantel/env): systemd reads its double-quoted values, though it keeps \n and \t as written.
// The guest agent writes it with each identity, and the host rewrites it in a running guest when the sandbox's env
// changes (sandbox.env).
const EnvFile = "/etc/kantel/env"

// EnvFileContent is what EnvFile holds for env: a K="v" line each (strconv.Quote), sorted by name. Empty for an empty
// env, which has no file.
func EnvFileContent(env map[string]string) string {
	names := make([]string, 0, len(env))
	for k := range env {
		names = append(names, k)
	}
	sort.Strings(names)
	var b strings.Builder
	for _, k := range names {
		fmt.Fprintf(&b, "%s=%s\n", k, strconv.Quote(env[k]))
	}
	return b.String()
}

// writeEnv makes path hold exactly env: an identity's Env is the sandbox's whole environment (the host resolves a
// fork's inheritance before it sends one), so an empty one leaves none, not what the disk had from its source.
func writeEnv(path string, env map[string]string) {
	if len(env) == 0 {
		_ = os.Remove(path)
		return
	}
	_ = os.WriteFile(path, []byte(EnvFileContent(env)), 0o644)
}
