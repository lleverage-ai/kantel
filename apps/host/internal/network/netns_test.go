package network

import (
	"fmt"
	"net"
	"os"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"
)

// The rules on a real kernel, in a user and network namespace of the test's own (unshare), so it needs no root and touches
// nothing of the machine's. A sandbox is a namespace of its own behind a veth pair, whose host side is named and addressed
// as its link's device is. The test binary is run again inside: outerEnv says so.
const outerEnv = "KANTEL_NETWORK_TEST_OUTER"

// A restart of the host never leaves a sandbox without its rules: while one asks over and over, from its own address and
// from another's, only its own is ever answered, and always. What isn't adopted, or can't be, gets nothing.
func TestARestartKeepsTheRules(t *testing.T) {
	if os.Getenv(outerEnv) == "" {
		const probe = "ip link set lo up && ip link add kprobe1 type veth peer name kprobe2 && ip6tables -w -L -n >/dev/null && " +
			"printf '*filter\\n:KPROBE - [0:0]\\n-A KPROBE -m conntrack --ctstate ESTABLISHED -j ACCEPT\\nCOMMIT\\n' | iptables-restore -w --noflush && " +
			"unshare -n true && command -v nsenter curl >/dev/null"
		args := []string{"-rn"}
		if os.Geteuid() == 0 {
			args = []string{"-n"}
		}
		if out, err := exec.Command("unshare", append(args, "sh", "-c", probe)...).CombinedOutput(); err != nil {
			t.Skipf("needs unshare with a network namespace in which veth and iptables work: %v: %s", err, out)
		}
		cmd := exec.Command("unshare", append(args, os.Args[0], "-test.run", "^"+t.Name()+"$", "-test.v")...)
		cmd.Env = append(os.Environ(), outerEnv+"=1")
		out, err := cmd.CombinedOutput()
		t.Log(string(out))
		if err != nil || !strings.Contains(string(out), "--- PASS: "+t.Name()) {
			t.Fatal(err)
		}
		return
	}
	must := func(args ...string) {
		t.Helper()
		if out, err := exec.Command(args[0], args[1:]...).CombinedOutput(); err != nil {
			t.Fatalf("%v: %v: %s", args, err, out)
		}
	}
	const port = 3129
	host := func() *Manager {
		t.Helper()
		m, err := New("10.231.0.0/16", port, false)
		if err != nil {
			t.Fatal(err)
		}
		return m
	}
	must("ip", "link", "set", "lo", "up")
	// The proxy: it says whose address it was asked from.
	proxy, err := net.Listen("tcp4", fmt.Sprintf("0.0.0.0:%d", port))
	if err != nil {
		t.Fatal(err)
	}
	defer proxy.Close()
	asked := map[string]int{}
	var mu sync.Mutex
	go func() {
		for {
			conn, err := proxy.Accept()
			if err != nil {
				return
			}
			from, _, _ := net.SplitHostPort(conn.RemoteAddr().String())
			mu.Lock()
			asked[from]++
			mu.Unlock()
			conn.Close()
		}
	}()
	count := func(ip string) int {
		mu.Lock()
		defer mu.Unlock()
		return asked[ip]
	}

	m := host()
	// ask is a shell command, run in the sandbox: it asks the proxy from an address, for at most a second.
	ask := func(link Link, from string) string {
		return fmt.Sprintf("curl -s -o /dev/null --http0.9 --interface %s --connect-timeout 1 http://%s:%d/; [ $? != 28 ]", from, link.HostIP, port)
	}
	// another is an address that isn't the link's, which its sandbox has too.
	another := func(link Link) string { return fmt.Sprintf("10.231.1.%d", link.Slot) }
	sandbox := func(slot int) (Link, func(command string) *exec.Cmd) {
		t.Helper()
		link := m.LinkFor(slot, EgressProxy)
		inside := exec.Command("unshare", "-n", "sleep", "120")
		if err := inside.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = inside.Process.Kill(); _ = inside.Wait() })
		pid := fmt.Sprint(inside.Process.Pid)
		// Once unshare has made its namespace.
		own, _ := os.Readlink("/proc/self/ns/net")
		for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
			if its, err := os.Readlink("/proc/" + pid + "/ns/net"); err == nil && its != own {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("no namespace for the sandbox")
			}
		}
		peer := fmt.Sprintf("peer%d", slot)
		must("ip", "link", "add", link.Tap, "type", "veth", "peer", "name", peer)
		must("ip", "link", "set", peer, "netns", pid)
		must("ip", "addr", "add", link.HostIP.String()+"/30", "dev", link.Tap)
		must("ip", "link", "set", link.Tap, "up")
		// The host would answer the other address too, if a packet from it got that far.
		must("ip", "route", "add", another(link)+"/32", "dev", link.Tap)
		in := func(command string) *exec.Cmd {
			return exec.Command("nsenter", "-t", pid, "-n", "sh", "-c", command)
		}
		if out, err := in(fmt.Sprintf("ip addr add %s dev %s && ip addr add %s/32 dev %s && ip link set %s up", link.GuestCIDR(), peer, another(link), peer, peer)).CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return link, in
	}
	link, in := sandbox(3)
	unknown, inUnknown := sandbox(4)
	if in(ask(link, link.GuestIP.String())).Run() == nil {
		t.Fatal("a link the host doesn't know reached the proxy")
	}
	if off := m.Adopt([]Link{link}); len(off) != 0 {
		t.Fatal(off)
	}
	if err := in(ask(link, link.GuestIP.String())).Run(); err != nil {
		t.Fatal("a link the host took over didn't reach the proxy")
	}
	if inUnknown(ask(unknown, unknown.GuestIP.String())).Run() == nil {
		t.Fatal("a link the host didn't take over reached the proxy")
	}

	// It could be asked from the other address, but for the rules.
	spoofed := another(link)
	allow := []string{"INPUT", "-i", link.Tap, "-s", spoofed, "-j", "ACCEPT"}
	must(append([]string{"iptables", "-w", "-I"}, allow...)...)
	if err := in(ask(link, spoofed)).Run(); err != nil || count(spoofed) != 1 {
		t.Fatalf("the test's own way to ask from another address doesn't work: %v", err)
	}
	must(append([]string{"iptables", "-w", "-D"}, allow...)...)

	// Asked all through 20 restarts.
	stop := t.TempDir() + "/stop"
	own := in("while [ ! -e " + stop + " ]; do " + ask(link, link.GuestIP.String()) + " || exit 1; done")
	other := in("while [ ! -e " + stop + " ]; do curl -s -o /dev/null --http0.9 --interface " + spoofed + " --connect-timeout 0.02 http://" + link.HostIP.String() + ":" + fmt.Sprint(port) + "/; done; true")
	for _, cmd := range []*exec.Cmd{own, other} {
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
	}
	before := count(link.GuestIP.String())
	for range 20 {
		m = host()
		if off := m.Adopt([]Link{link}); len(off) != 0 {
			t.Fatal(off)
		}
	}
	if err := os.WriteFile(stop, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := own.Wait(); err != nil {
		t.Error("a restart cut a sandbox off from the proxy")
	}
	_ = other.Wait()
	if n := count(link.GuestIP.String()) - before; n < 20 {
		t.Errorf("asked only %d times during the restarts", n)
	}
	if n := count(spoofed) - 1; n != 0 {
		t.Errorf("the proxy was asked %d times from an address that isn't the sandbox's", n)
	}

	// "none" has no proxy, and has it again after.
	if err := m.SetEgress(&link, EgressNone); err != nil || in(ask(link, link.GuestIP.String())).Run() == nil {
		t.Errorf("egress none reached the proxy (%v)", err)
	}
	if err := m.SetEgress(&link, EgressProxy); err != nil || in(ask(link, link.GuestIP.String())).Run() != nil {
		t.Errorf("egress proxy didn't reach it (%v)", err)
	}
	// Shut, and restored with its address.
	if err := m.shut(link); err != nil || in(ask(link, link.GuestIP.String())).Run() == nil {
		t.Errorf("a link that is shut reached the proxy (%v)", err)
	}
	if err := m.Restore(link); err != nil || in(ask(link, link.GuestIP.String())).Run() != nil {
		t.Errorf("a restored link didn't reach the proxy (%v)", err)
	}
	// Shut as the host stops, it is open again once the next has taken it over.
	if err := m.shut(link); err != nil {
		t.Fatal(err)
	}
	m = host()
	if off := m.Adopt([]Link{link}); len(off) != 0 || in(ask(link, link.GuestIP.String())).Run() != nil {
		t.Errorf("a link the run before shut didn't reach the proxy (%v)", off)
	}

	// A device of its own, made again, has the address it had.
	if _, err := os.Stat("/dev/net/tun"); err != nil {
		return
	}
	for range 2 {
		made, err := m.Add(EgressProxy)
		if err != nil {
			t.Fatal(err)
		}
		if dev, err := net.InterfaceByName(made.Tap); err != nil || dev.HardwareAddr.String() != made.HostMAC || dev.Flags&net.FlagUp == 0 {
			t.Errorf("%s: %+v (%v), not up at %s", made.Tap, dev, err, made.HostMAC)
		}
		m.Remove(made)
	}
}
