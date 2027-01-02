// Package network gives each microVM its own link to the host: a TAP device and a /30 from the host's sandbox range
// (10.231.0.0/16 by default), so the host tells every sandbox's traffic apart by the device and address it came from,
// which nothing inside a sandbox can forge.
//
// A sandbox's link reaches one thing: the host's egress proxy, on its own gateway address. Nothing is routed in or out.
// The host reaches a sandbox's services over vsock (the guest agent dials the guest's loopback), never over this
// network, so a sandbox needs no inbound path at all and has none. Rules (iptables, in chains of their own):
//
//   - KANTEL-INPUT (traffic from a sandbox to the host): a rule for each link the host knows, which lets what comes from
//     the link's own guest address for the link's own gateway address on to KANTEL-PROXY; everything else is dropped: a
//     sandbox passing as another, one with egress "none" (which has no rule), and a device the host doesn't know.
//   - KANTEL-PROXY: the proxy's port, and replies; then drop.
//   - KANTEL-FORWARD: anything from or to a sandbox's device is dropped, whatever its egress mode: no NAT, no route to
//     the internet, the LAN, the host's other networks or another sandbox. The proxy is the only way out, and it
//     refuses private, loopback and link-local destinations itself (package egress).
//   - INPUT: the proxy's port is refused on every interface that isn't a sandbox's, so it is no open proxy for the
//     LAN or the internet.
//   - IPv6 is off on every sandbox device, and ip6tables drops anything from one, so a sandbox can't reach the host
//     over a link-local address that the IPv4 rules don't see.
//
// The links' chains are only ever replaced whole, in one step, from the links the host has (settle), so a restart of the
// host or a change to one link leaves no moment at which another's rules aren't there.
//
// Egress modes ("open", "proxy", "none") differ only at the proxy: "open" is the proxy with no rules.
package network

import (
	"errors"
	"fmt"
	"net/netip"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"sync"
)

// Egress modes.
const (
	EgressOpen  = "open"
	EgressProxy = "proxy"
	EgressNone  = "none"
)

// Link is one sandbox's network.
type Link struct {
	Slot   int
	Tap    string
	HostIP netip.Addr
	// GuestCIDR is the guest's address with its /30 prefix.
	GuestIP netip.Addr
	// MAC is the guest's, HostMAC its device's on the host.
	MAC, HostMAC string
	Egress       string
}

func (l Link) GuestCIDR() string { return l.GuestIP.String() + "/30" }

// Manager hands out links.
type Manager struct {
	base      netip.Prefix
	proxyPort int
	mu        sync.Mutex
	used      map[int]bool
	// links are the links whose rules KANTEL-INPUT is to have, by slot. wanted counts their changes, and written is the
	// count the chain was last written at. All three under mu.
	links           map[int]Link
	wanted, written int
	// writing is held while the chain is written (settle). Taken before mu, never after.
	writing sync.Mutex
	// DryRun records commands instead of running them, Fail says which of them fail, and Down which devices are down
	// (tests).
	DryRun   bool
	Down     []string
	Commands []string
	Fail     func(command string) error
	recorded sync.Mutex
	// ipv6 is whether the host has ip6tables to back the per-device IPv6 switch.
	ipv6 bool
}

// New prepares the host: Kantel's chains in place. base is a /22 or larger.
func New(base string, proxyPort int, dryRun bool) (*Manager, error) {
	prefix, err := netip.ParsePrefix(base)
	if err != nil {
		return nil, fmt.Errorf("sandbox subnet: %w", err)
	}
	if !prefix.Addr().Is4() || prefix.Bits() > 22 {
		return nil, fmt.Errorf("sandbox subnet %s: need an IPv4 /22 or larger", base)
	}
	m := &Manager{base: prefix.Masked(), proxyPort: proxyPort, used: map[int]bool{}, links: map[int]Link{}, DryRun: dryRun}
	if err := m.setup(); err != nil {
		return nil, err
	}
	return m, nil
}

// Subnet is the range sandboxes' addresses come from.
func (m *Manager) Subnet() netip.Prefix { return m.base }

func (m *Manager) run(args ...string) error { return m.feed("", args...) }

// feed runs a command with input on its standard input.
func (m *Manager) feed(input string, args ...string) error {
	if m.DryRun {
		return m.record(strings.TrimSuffix(strings.Join(args, " ")+"\n"+input, "\n"))
	}
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdin = strings.NewReader(input)
	out, err := cmd.CombinedOutput()
	if err != nil {
		return fmt.Errorf("%s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (m *Manager) record(command string) error {
	m.recorded.Lock()
	defer m.recorded.Unlock()
	m.Commands = append(m.Commands, command)
	if m.Fail != nil {
		return m.Fail(command)
	}
	return nil
}

// ensure adds a rule unless it is already there. tool is iptables or ip6tables.
func (m *Manager) ensure(tool, table, chain, position string, rule ...string) error {
	check := append([]string{tool, "-w", "-t", table, "-C", chain}, rule...)
	if !m.DryRun {
		if exec.Command(check[0], check[1:]...).Run() == nil {
			return nil
		}
	}
	args := []string{tool, "-w", "-t", table}
	if position == "insert" {
		args = append(args, "-I", chain, "1")
	} else {
		args = append(args, "-A", chain)
	}
	return m.run(append(args, rule...)...)
}

// drop deletes every copy of a rule (a no-op when there is none).
func (m *Manager) drop(tool, table, chain string, rule ...string) {
	if m.DryRun {
		_ = m.record(strings.Join(append([]string{tool, "-w", "-t", table, "-D", chain}, rule...), " "))
		return
	}
	for i := 0; i < 16; i++ {
		args := append([]string{"-w", "-t", table, "-D", chain}, rule...)
		if exec.Command(tool, args...).Run() != nil {
			return
		}
	}
}

// chain is one of Kantel's own chains, with all its rules.
type chain struct {
	name  string
	rules [][]string
}

// replace makes the filter table's chains exactly these, all in one step: traffic meets the old rules or the new ones,
// and a failure leaves the old. Other chains stay as they are. tool is iptables or ip6tables.
func (m *Manager) replace(tool string, chains ...chain) error {
	var b strings.Builder
	b.WriteString("*filter\n")
	for _, c := range chains {
		fmt.Fprintf(&b, ":%s - [0:0]\n", c.name)
	}
	for _, c := range chains {
		for _, rule := range c.rules {
			fmt.Fprintf(&b, "-A %s %s\n", c.name, strings.Join(rule, " "))
		}
	}
	b.WriteString("COMMIT\n")
	return m.feed(b.String(), tool+"-restore", "-w", "--noflush")
}

const (
	inputChain   = "KANTEL-INPUT"
	proxyChain   = "KANTEL-PROXY"
	forwardChain = "KANTEL-FORWARD"
)

func (m *Manager) setup() error {
	// Through the host, either way: never.
	if err := m.replace("iptables", chain{forwardChain, [][]string{{"-i", "kt+", "-j", "DROP"}, {"-o", "kt+", "-j", "DROP"}}}); err != nil {
		return err
	}
	// The links' chain, when a previous run left one, holds for the VMs that run on until Adopt says which they are.
	if m.DryRun || exec.Command("iptables", "-w", "-L", inputChain, "-n").Run() != nil {
		if err := m.change(func() {}); err != nil {
			return err
		}
	}
	proxy := fmt.Sprint(m.proxyPort)
	steps := [][]string{
		{"filter", "INPUT", "insert", "-i", "kt+", "-j", inputChain},
		// The proxy's port from anywhere but a sandbox's device: refused, so it is nobody else's proxy.
		{"filter", "INPUT", "insert", "!", "-i", "kt+", "-p", "tcp", "--dport", proxy, "-j", "DROP"},
		{"filter", "FORWARD", "insert", "-j", forwardChain},
	}
	for _, s := range steps {
		if err := m.ensure("iptables", s[0], s[1], s[2], s[3:]...); err != nil {
			return err
		}
	}
	// Docker's DOCKER-USER chain runs before its own FORWARD rules: Kantel's drops go there too on a host that runs
	// Docker, so nothing Docker accepts gets a sandbox's traffic through.
	if m.DryRun || exec.Command("iptables", "-w", "-L", "DOCKER-USER", "-n").Run() == nil {
		if err := m.ensure("iptables", "filter", "DOCKER-USER", "insert", "-j", forwardChain); err != nil {
			return err
		}
	}
	// Earlier versions NATed "open" sandboxes to the internet: take that out on an upgraded host.
	m.drop("iptables", "nat", "POSTROUTING", "-s", m.base.String(), "-j", "KANTEL-NAT")
	if !m.DryRun && exec.Command("iptables", "-w", "-t", "nat", "-L", "KANTEL-NAT", "-n").Run() == nil {
		_ = m.run("iptables", "-w", "-t", "nat", "-F", "KANTEL-NAT")
		_ = m.run("iptables", "-w", "-t", "nat", "-X", "KANTEL-NAT")
	}
	// IPv6: each device has it switched off (Add); this backs that up where the host has ip6tables.
	if m.DryRun || exec.Command("ip6tables", "-w", "-L", "INPUT", "-n").Run() == nil {
		m.ipv6 = true
		for _, s := range [][]string{
			{"filter", "INPUT", "insert", "-i", "kt+", "-j", "DROP"},
			{"filter", "FORWARD", "insert", "-i", "kt+", "-j", "DROP"},
			{"filter", "FORWARD", "insert", "-o", "kt+", "-j", "DROP"},
		} {
			if err := m.ensure("ip6tables", s[0], s[1], s[2], s[3:]...); err != nil {
				return err
			}
		}
	}
	return nil
}

// slotAddrs is slot n's /30: the host's address and the guest's.
func (m *Manager) slotAddrs(slot int) (netip.Addr, netip.Addr) {
	start := m.base.Addr().As4()
	n := uint32(start[0])<<24 | uint32(start[1])<<16 | uint32(start[2])<<8 | uint32(start[3])
	n += uint32(slot) * 4
	host := netip.AddrFrom4([4]byte{byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n + 1)})
	guest := netip.AddrFrom4([4]byte{byte(n >> 24), byte(n >> 16), byte(n >> 8), byte(n + 2)})
	return host, guest
}

func (m *Manager) slots() int { return 1 << (32 - m.base.Bits() - 2) }

// Adopt takes over the links of the sandboxes a restart of the host found running, all of them: from here on what comes
// from any other sandbox device is dropped. It answers what went wrong by the slot of each link that is shut for it, which
// gets no traffic until Restore has worked for it: all of them where their rules couldn't be written.
func (m *Manager) Adopt(links []Link) map[int]error {
	for _, link := range links {
		m.disableIPv6(link.Tap)
	}
	err := m.change(func() {
		for _, link := range links {
			m.used[link.Slot] = true
			m.links[link.Slot] = link
		}
	})
	off := map[int]error{}
	for _, link := range links {
		wrong := err
		// The previous run may have shut it, and not opened it again before it ended.
		if wrong == nil && !m.isUp(link) {
			wrong = m.open(link)
		}
		if wrong != nil {
			off[link.Slot] = errors.Join(wrong, m.shut(link))
		}
	}
	return off
}

// isUp says whether a link's device is up.
func (m *Manager) isUp(link Link) bool {
	if m.DryRun {
		return !slices.Contains(m.Down, link.Tap)
	}
	raw, err := os.ReadFile("/sys/class/net/" + link.Tap + "/flags")
	if err != nil {
		return false
	}
	flags, err := strconv.ParseUint(strings.TrimSpace(string(raw)), 0, 32)
	return err == nil && flags&1 != 0 // IFF_UP
}

func (m *Manager) open(link Link) error { return m.run("ip", "link", "set", link.Tap, "up") }

// shut takes a link's device down: it gets no traffic, whatever the rules are.
func (m *Manager) shut(link Link) error { return m.run("ip", "link", "set", link.Tap, "down") }

// Restore puts back a link that is shut because its rules couldn't be written (Adopt, SetEgress): its rules, then its
// device.
func (m *Manager) Restore(link Link) error {
	if err := m.settle(); err != nil {
		return err
	}
	return m.open(link)
}

// change changes links and writes their rules.
func (m *Manager) change(links func()) error {
	m.mu.Lock()
	links()
	m.wanted++
	m.mu.Unlock()
	return m.settle()
}

// settle makes the links' chains what links says, unless they are. Several links that change at once wait for one write
// of them all.
func (m *Manager) settle() error {
	m.mu.Lock()
	asked := m.wanted
	m.mu.Unlock()
	m.writing.Lock()
	defer m.writing.Unlock()
	m.mu.Lock()
	if m.written >= asked {
		m.mu.Unlock()
		return nil
	}
	writes := m.wanted
	input := chain{name: inputChain}
	for _, link := range m.links {
		if link.Egress != EgressNone {
			input.rules = append(input.rules, []string{"-i", link.Tap, "-s", link.GuestIP.String() + "/32", "-d", link.HostIP.String() + "/32", "-j", proxyChain})
		}
	}
	m.mu.Unlock()
	slices.SortFunc(input.rules, slices.Compare)
	input.rules = append(input.rules, []string{"-j", "DROP"})
	proxy := chain{proxyChain, [][]string{
		{"-m", "conntrack", "--ctstate", "ESTABLISHED,RELATED", "-j", "ACCEPT"},
		{"-p", "tcp", "--dport", fmt.Sprint(m.proxyPort), "-j", "ACCEPT"},
		{"-j", "DROP"},
	}}
	if err := m.replace("iptables", proxy, input); err != nil {
		return err
	}
	m.mu.Lock()
	m.written = writes
	m.mu.Unlock()
	return nil
}

// LinkFor describes slot's link without creating it.
func (m *Manager) LinkFor(slot int, egress string) Link {
	host, guest := m.slotAddrs(slot)
	return Link{Slot: slot, Tap: fmt.Sprintf("kt%d", slot), HostIP: host, GuestIP: guest, MAC: macOf(0x01, guest), HostMAC: macOf(0x00, host), Egress: egress}
}

// macOf is the MAC address of an end of a link, by its IP address. It is the same each time the slot is used: a guest
// restored from memory goes on sending to the one it knew for the host's address, for up to 45 s, and the kernel gives a
// new TAP device a random one. A guest that is given another slot, so another MAC of its own, forgets it. So does one
// paused before the host's was fixed: guests' then began 06:00.
func macOf(end byte, ip netip.Addr) string {
	b := ip.As4()
	return fmt.Sprintf("06:%02x:%02x:%02x:%02x:%02x", end, b[0], b[1], b[2], b[3])
}

func (m *Manager) disableIPv6(tap string) {
	path := "/proc/sys/net/ipv6/conf/" + tap + "/disable_ipv6"
	if m.DryRun {
		_ = m.record("write 1 " + path)
		return
	}
	// Absent when the kernel has no IPv6, which is as good.
	_ = os.WriteFile(path, []byte("1"), 0o644)
}

// Add makes a new link: the TAP device, its address and its rules, and only then up.
func (m *Manager) Add(egress string) (Link, error) {
	m.mu.Lock()
	slot := -1
	for i := 1; i < m.slots(); i++ {
		if !m.used[i] {
			slot = i
			m.used[i] = true
			break
		}
	}
	m.mu.Unlock()
	if slot < 0 {
		return Link{}, fmt.Errorf("no free sandbox addresses in %s", m.base)
	}
	link := m.LinkFor(slot, egress)
	_ = m.run("ip", "link", "del", link.Tap)
	// Its rules, which go by its name, beside the device itself.
	rules := make(chan error, 1)
	go func() { rules <- m.change(func() { m.links[slot] = link }) }()
	err := m.makeDevice(link)
	if err = errors.Join(err, <-rules); err == nil {
		err = m.run("ip", "link", "set", link.Tap, "address", link.HostMAC, "up")
	}
	if err != nil {
		m.Remove(link)
		return Link{}, err
	}
	return link, nil
}

// makeDevice makes a link's TAP device, with its address, not up yet.
func (m *Manager) makeDevice(link Link) error {
	// Root's until its VM's Firecracker is given it: a device that is no one's is anyone's to open.
	if err := m.run("ip", "tuntap", "add", "dev", link.Tap, "mode", "tap", "user", "0"); err != nil {
		return err
	}
	// Before the device is up, so it never gets an IPv6 link-local address.
	m.disableIPv6(link.Tap)
	return m.run("ip", "addr", "add", link.HostIP.String()+"/30", "dev", link.Tap)
}

// SetEgress changes a link's mode. Only "none" changes the network (no proxy either); "open" and "proxy" differ at
// the proxy alone. On an error the link gets no traffic until Restore has worked for it.
func (m *Manager) SetEgress(link *Link, egress string) error {
	was := link.Egress
	link.Egress = egress
	if (was == EgressNone) == (egress == EgressNone) {
		return nil
	}
	if err := m.change(func() { m.links[link.Slot] = *link }); err != nil {
		return errors.Join(err, m.shut(*link))
	}
	return nil
}

// Hold keeps a slot from being given to another, until Remove of its link, where the process of a VM from an earlier run
// may still have its device open. False where it is used already: then it is another's, to remove as well.
func (m *Manager) Hold(slot int) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if slot <= 0 || slot >= m.slots() || m.used[slot] {
		return false
	}
	m.used[slot] = true
	return true
}

// SlotOfTap is the slot whose link's device is called tap, or 0.
func (m *Manager) SlotOfTap(tap string) int {
	slot, err := strconv.Atoi(strings.TrimPrefix(tap, "kt"))
	if err != nil || slot <= 0 || slot >= m.slots() || m.LinkFor(slot, EgressNone).Tap != tap {
		return 0
	}
	return slot
}

func (m *Manager) release(slot int) {
	m.mu.Lock()
	delete(m.used, slot)
	m.mu.Unlock()
}

// Remove deletes a link's device and rules and frees its slot. Rules that couldn't be taken out are for a device that is
// gone, and the next write of the chain, which any link that takes the slot waits for, leaves them out.
func (m *Manager) Remove(link Link) {
	_ = m.run("ip", "link", "del", link.Tap)
	m.mu.Lock()
	_, known := m.links[link.Slot]
	m.mu.Unlock()
	if known {
		_ = m.change(func() { delete(m.links, link.Slot) })
	}
	m.release(link.Slot)
}

// SlotOf finds the link whose guest address is ip (the egress proxy's attribution), or -1.
func (m *Manager) SlotOf(ip netip.Addr) int {
	if !m.base.Contains(ip) {
		return -1
	}
	start := m.base.Addr().As4()
	b := ip.As4()
	base := uint32(start[0])<<24 | uint32(start[1])<<16 | uint32(start[2])<<8 | uint32(start[3])
	n := uint32(b[0])<<24 | uint32(b[1])<<16 | uint32(b[2])<<8 | uint32(b[3])
	offset := n - base
	if offset%4 != 2 {
		return -1
	}
	return int(offset / 4)
}
