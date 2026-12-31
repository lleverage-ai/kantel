package network

import (
	"errors"
	"fmt"
	"net/netip"
	"slices"
	"strings"
	"testing"
)

func has(cmds []string, want string) bool {
	for _, c := range cmds {
		if c == want {
			return true
		}
	}
	return false
}

// lastWrite is the last write of the links' chain a dry run recorded, as its lines, or nil.
func lastWrite(cmds []string) []string {
	for _, c := range slices.Backward(cmds) {
		if strings.HasPrefix(c, "iptables-restore ") && strings.Contains(c, ":KANTEL-INPUT ") {
			return strings.Split(c, "\n")
		}
	}
	return nil
}

// links are the devices the links' chain lets on to the proxy's rules, as last written.
func links(t *testing.T, m *Manager) []string {
	t.Helper()
	var out []string
	for _, line := range lastWrite(m.Commands) {
		rule, ok := strings.CutPrefix(line, "-A KANTEL-INPUT ")
		if !ok || rule == "-j DROP" {
			continue
		}
		dev := strings.Fields(rule)[1]
		var slot int
		if _, err := fmt.Sscanf(dev, "kt%d", &slot); err != nil {
			t.Fatalf("%q", rule)
		}
		link := m.LinkFor(slot, EgressOpen)
		if want := fmt.Sprintf("-i %s -s %s/32 -d %s/32 -j KANTEL-PROXY", dev, link.GuestIP, link.HostIP); rule != want {
			t.Errorf("rule %q, want %q", rule, want)
		}
		out = append(out, dev)
	}
	return out
}

// The rules a host puts in place, whatever a sandbox's egress mode: nothing routed in or out, the proxy alone on the
// host, for the links it knows alone, and no IPv6.
// A guest paused and resumed on the same slot goes on sending to the MAC address it knew for the host's, and one given
// another slot gets another MAC of its own, on which it forgets that.
func TestASlotsMACsAreItsOwnAndStay(t *testing.T) {
	m, err := New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	first, err := m.Add(EgressOpen)
	if err != nil {
		t.Fatal(err)
	}
	m.Remove(first)
	again, err := m.Add(EgressOpen)
	if err != nil {
		t.Fatal(err)
	}
	other, err := m.Add(EgressOpen)
	if err != nil {
		t.Fatal(err)
	}
	if again.Slot != first.Slot || again.MAC != first.MAC || again.HostMAC != first.HostMAC {
		t.Errorf("the slot's MACs changed: %+v, then %+v", first, again)
	}
	macs := []string{again.MAC, again.HostMAC, other.MAC, other.HostMAC}
	slices.Sort(macs)
	if len(slices.Compact(macs)) != 4 {
		t.Errorf("MACs shared: %+v and %+v", again, other)
	}
}

func TestRulesLeaveTheProxyAsTheOnlyWayOut(t *testing.T) {
	m, err := New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		"iptables-restore -w --noflush\n*filter\n:KANTEL-FORWARD - [0:0]\n-A KANTEL-FORWARD -i kt+ -j DROP\n-A KANTEL-FORWARD -o kt+ -j DROP\nCOMMIT",
		"iptables-restore -w --noflush\n*filter\n:KANTEL-PROXY - [0:0]\n:KANTEL-INPUT - [0:0]\n" +
			"-A KANTEL-PROXY -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n-A KANTEL-PROXY -p tcp --dport 3129 -j ACCEPT\n-A KANTEL-PROXY -j DROP\n" +
			"-A KANTEL-INPUT -j DROP\nCOMMIT",
		"iptables -w -t filter -I INPUT 1 -i kt+ -j KANTEL-INPUT",
		"iptables -w -t filter -I INPUT 1 ! -i kt+ -p tcp --dport 3129 -j DROP",
		"iptables -w -t filter -I FORWARD 1 -j KANTEL-FORWARD",
		"iptables -w -t filter -I DOCKER-USER 1 -j KANTEL-FORWARD",
		"iptables -w -t nat -D POSTROUTING -s 10.231.0.0/16 -j KANTEL-NAT",
		"ip6tables -w -t filter -I INPUT 1 -i kt+ -j DROP",
		"ip6tables -w -t filter -I FORWARD 1 -i kt+ -j DROP",
		"ip6tables -w -t filter -I FORWARD 1 -o kt+ -j DROP",
	} {
		if !has(m.Commands, want) {
			t.Errorf("missing %q", want)
		}
	}
	for _, mode := range []string{EgressOpen, EgressProxy, EgressNone} {
		m.Commands = nil
		link, err := m.Add(mode)
		if err != nil {
			t.Fatal(err)
		}
		if got := links(t, m); slices.Contains(got, link.Tap) != (mode != EgressNone) {
			t.Errorf("%s: let on to the proxy: %v", mode, got)
		}
		if w := lastWrite(m.Commands); w[len(w)-2] != "-A KANTEL-INPUT -j DROP" {
			t.Errorf("%s: anything else isn't dropped last: %q", mode, w)
		}
		up := slices.Index(m.Commands, "ip link set "+link.Tap+" address "+link.HostMAC+" up")
		ipv6 := slices.Index(m.Commands, "write 1 /proc/sys/net/ipv6/conf/"+link.Tap+"/disable_ipv6")
		rules := slices.IndexFunc(m.Commands, func(c string) bool { return strings.HasPrefix(c, "iptables-restore ") })
		if ipv6 < 0 || rules < 0 || up < ipv6 || up < rules {
			t.Errorf("%s: %s comes up before IPv6 is off and its rules are written: %q", mode, link.Tap, m.Commands)
		}
		m.Remove(link)
		if got := links(t, m); len(got) != 0 {
			t.Errorf("%s: Remove left %v", mode, got)
		}
	}
}

func TestSetEgressOpensAndShutsTheProxyForNone(t *testing.T) {
	m, err := New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	link, err := m.Add(EgressNone)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		mode string
		want []string
	}{{EgressProxy, []string{link.Tap}}, {EgressOpen, []string{link.Tap}}, {EgressNone, nil}} {
		if err := m.SetEgress(&link, c.mode); err != nil || link.Egress != c.mode {
			t.Fatal(link, err)
		}
		if got := links(t, m); !slices.Equal(got, c.want) {
			t.Errorf("%s: let on to the proxy: %v", c.mode, got)
		}
	}
}

// A restart takes over all its links in one write; when that can't be done they are all shut, each until its Restore
// works, and a link made meanwhile has them in its own write.
func TestAdoptWritesEveryLinkAtOnceOrShutsThem(t *testing.T) {
	m, err := New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	adopted := []Link{m.LinkFor(3, EgressProxy), m.LinkFor(5, EgressNone), m.LinkFor(7, EgressOpen)}
	m.Commands = nil
	if off := m.Adopt(adopted); len(off) != 0 {
		t.Fatal(off)
	}
	if got := links(t, m); !slices.Equal(got, []string{"kt3", "kt7"}) || len(m.Commands) != len(adopted)+1 {
		t.Fatalf("let on %v, by %q", got, m.Commands)
	}

	// Two the run before had shut are opened, and one that can't be is the only one off.
	stuck := errors.New("no such device")
	m.Commands, m.Down, m.Fail = nil, []string{"kt3", "kt5"}, func(c string) error {
		if c == "ip link set kt5 up" {
			return stuck
		}
		return nil
	}
	if off := m.Adopt(adopted); len(off) != 1 || !errors.Is(off[5], stuck) {
		t.Fatal(off)
	}
	if !has(m.Commands, "ip link set kt3 up") || !has(m.Commands, "ip link set kt5 down") || has(m.Commands, "ip link set kt7 up") {
		t.Fatalf("%q", m.Commands)
	}

	m, err = New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	broken := errors.New("no room for the rules")
	m.Commands, m.Fail = nil, func(c string) error {
		if strings.HasPrefix(c, "iptables-restore") {
			return broken
		}
		return nil
	}
	off := m.Adopt(adopted)
	for _, link := range adopted {
		if !errors.Is(off[link.Slot], broken) {
			t.Fatal(off)
		}
	}
	if err := m.Restore(adopted[0]); !errors.Is(err, broken) {
		t.Fatal(err)
	}
	for _, link := range adopted {
		if !has(m.Commands, "ip link set "+link.Tap+" down") || has(m.Commands, "ip link set "+link.Tap+" up") {
			t.Errorf("%s isn't shut: %q", link.Tap, m.Commands)
		}
	}
	if _, err := m.Add(EgressOpen); !errors.Is(err, broken) {
		t.Fatalf("a link with no rules: %v", err)
	}
	m.Fail = nil
	if err := m.Restore(adopted[0]); err != nil {
		t.Fatal(err)
	}
	if got := links(t, m); !slices.Equal(got, []string{"kt3", "kt7"}) || m.Commands[len(m.Commands)-1] != "ip link set kt3 up" {
		t.Fatalf("let on %v, by %q", got, m.Commands)
	}
	if link, err := m.Add(EgressOpen); err != nil || link.Slot != 1 {
		t.Fatalf("%+v %v", link, err)
	}
}

func TestSlotOfOnlyNamesGuests(t *testing.T) {
	m, err := New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	link := m.LinkFor(5, EgressProxy)
	if got := m.SlotOf(link.GuestIP); got != 5 {
		t.Errorf("guest: %d", got)
	}
	if got := m.SlotOf(link.HostIP); got != -1 {
		t.Errorf("the host's side named slot %d", got)
	}
}

// The mesh device takes the sync port from the pool's prefix and replies only; nothing is forwarded through it, and
// WireGuard's port is open on every device but a sandbox's, below the mesh device's own rules.
func TestMeshFirewall(t *testing.T) {
	f := NewMeshFirewall(true)
	if err := f.Up("kmesh0", netip.MustParsePrefix("fd4b:616e:7465::/48"), 7480, 51820); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"ip6tables-restore -w --noflush\n*filter\n:KANTEL-MESH - [0:0]\n" +
			"-A KANTEL-MESH -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n" +
			"-A KANTEL-MESH -s fd4b:616e:7465::/48 -p tcp --dport 7480 -j ACCEPT\n" +
			"-A KANTEL-MESH -j DROP\nCOMMIT",
		"iptables -w -t filter -I INPUT 1 ! -i kt+ -p udp --dport 51820 -j ACCEPT",
		"ip6tables -w -t filter -I INPUT 1 ! -i kt+ -p udp --dport 51820 -j ACCEPT",
		"ip6tables -w -t filter -I INPUT 1 -i kmesh0 -j KANTEL-MESH",
		"ip6tables -w -t filter -I FORWARD 1 -i kmesh0 -j DROP",
		"ip6tables -w -t filter -I FORWARD 1 -o kmesh0 -j DROP",
		"iptables -w -t filter -I INPUT 1 -i kmesh0 -j DROP",
		"iptables -w -t filter -I FORWARD 1 -i kmesh0 -j DROP",
		"iptables -w -t filter -I FORWARD 1 -o kmesh0 -j DROP",
	}
	got := f.Commands()
	if !slices.Equal(got, want) {
		t.Fatalf("commands:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if err := f.Up("kmesh0", netip.MustParsePrefix("10.0.0.0/8"), 7480, 51820); err == nil {
		t.Fatal("an IPv4 prefix")
	}
	f = NewMeshFirewall(true)
	f.Down("kmesh0", 51820)
	if cmds := f.Commands(); !has(cmds, "ip6tables -w -t filter -D INPUT -i kmesh0 -j KANTEL-MESH") || !has(cmds, "ip6tables -w -t filter -X KANTEL-MESH") {
		t.Fatalf("down: %v", cmds)
	}
}
