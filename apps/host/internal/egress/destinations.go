package egress

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"sync"
	"syscall"
	"time"
)

// ErrDestination is a connection the proxy won't make for a sandbox: to an address that isn't on the public
// internet.
var ErrDestination = errors.New("not a public address")

// Destinations is where the proxy may connect on a sandbox's behalf. The proxy is a sandbox's only way out (package
// network), so this is what keeps a sandbox off the host's own services, the LAN, cloud metadata and other
// sandboxes: anything but a public unicast address is refused, after DNS, unless an operator allows its range.
type Destinations struct {
	// Allow lets the proxy reach these ranges anyway (an operator's LAN mirror, its Mehen or vault proxy), but for the
	// metadata addresses in them.
	Allow []netip.Prefix
	// Deny is refused even when Allow names it (the host's sandbox subnet).
	Deny []netip.Prefix
	// Denied is refused too, read at each check, even when Allow names it: the pool mesh's prefix while the host is in
	// one (package mesh), so a sandbox can't reach another host's mesh address through the proxy.
	Denied func() []netip.Prefix
	// Local lists the host's own addresses and the networks they are on; default the host's interfaces (hostNetworks).
	Local func() []netip.Prefix
}

// reserved are the ranges that aren't public unicast (RFC 6890 and its updates): in IPv6, those within global6.
var reserved = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("10.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // shared address space (carrier-grade NAT, Tailscale)
	netip.MustParsePrefix("127.0.0.0/8"),
	netip.MustParsePrefix("169.254.0.0/16"),
	netip.MustParsePrefix("172.16.0.0/12"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"), // 6to4 relays
	netip.MustParsePrefix("192.168.0.0/16"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("224.0.0.0/4"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"), // protocol assignments, Teredo among them
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"), // 6to4, which carries an IPv4 address of anyone's choosing
	netip.MustParsePrefix("3fff::/20"),
}

// global6 is the one IPv6 range public unicast addresses are in; everything outside it is refused.
var global6 = netip.MustParsePrefix("2000::/3")

// public says whether ip is a public unicast address. It is the gateway's rule too (isPublicAddress in
// packages/compute/src/outbound.ts): packages/compute/test/addresses.json holds both to the same cases.
func public(ip netip.Addr) bool {
	if ip.Is6() {
		b := ip.As16()
		// An ISATAP address carries an IPv4 one in its last bytes, under any prefix.
		isatap := b[8]&0xfd == 0 && b[9] == 0 && b[10] == 0x5e && b[11] == 0xfe
		if isatap || !global6.Contains(ip) {
			return false
		}
	}
	return ip.IsValid() && !slices.ContainsFunc(reserved, func(p netip.Prefix) bool { return p.Contains(ip) })
}

// metadata is where clouds serve a machine its own credentials and settings, refused whatever Allow says. It is the
// gateway's list too (METADATA in packages/compute/src/outbound.ts): a test compares them.
var metadata = []netip.Prefix{
	netip.MustParsePrefix("169.254.169.254/32"),
	netip.MustParsePrefix("169.254.170.2/32"),
	netip.MustParsePrefix("169.254.170.23/32"),
	netip.MustParsePrefix("100.100.100.200/32"),
	netip.MustParsePrefix("168.63.129.16/32"),
	netip.MustParsePrefix("192.0.0.192/32"),
	netip.MustParsePrefix("fd00:ec2::254/128"),
	netip.MustParsePrefix("fd00:ec2::23/128"),
	netip.MustParsePrefix("fd20:ce::254/128"),
}

var nat64 = netip.MustParsePrefix("64:ff9b::/96")

// networksAge is how old the proxy's list of the host's own networks may be. Reading it takes longer the more
// interfaces there are, and a host has one for each sandbox. Only a network of public addresses the host has just joined
// can be missed for that long: private ones are refused by their range.
const networksAge = time.Second

// hostNetworks is the host's own networks, for every check of the proxy's.
var hostNetworks = networks{read: interfaceNetworks}

// networks keeps what read answered for networksAge.
type networks struct {
	read  func() ([]netip.Prefix, error)
	mu    sync.Mutex
	at    time.Time
	known []netip.Prefix
}

// everyAddress is what is taken for the host's own while its networks can't be read, so that none is let through.
var everyAddress = []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")}

func (n *networks) list() []netip.Prefix {
	n.mu.Lock()
	defer n.mu.Unlock()
	now := time.Now()
	if n.at.IsZero() || now.Sub(n.at) >= networksAge {
		known, err := n.read()
		if err != nil {
			return everyAddress
		}
		n.at, n.known = now, known
	}
	return n.known
}

// interfaceNetworks are the host's own addresses, as the prefixes of the networks they are on.
func interfaceNetworks() ([]netip.Prefix, error) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return nil, err
	}
	out := make([]netip.Prefix, 0, len(addrs))
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok {
			ip, ok := netip.AddrFromSlice(n.IP)
			if !ok {
				continue
			}
			bits, _ := n.Mask.Size()
			out = append(out, netip.PrefixFrom(ip.Unmap(), bits).Masked())
		}
	}
	return out, nil
}

// Check says whether the proxy may connect to ip.
func (d Destinations) Check(ip netip.Addr) error {
	// Without its zone: no prefix contains an address that has one.
	ip = ip.Unmap().WithZone("")
	// An IPv4 address inside NAT64's prefix is judged as itself.
	if nat64.Contains(ip) {
		b := ip.As16()
		ip = netip.AddrFrom4([4]byte{b[12], b[13], b[14], b[15]})
	}
	for _, p := range d.Deny {
		if p.Contains(ip) {
			return fmt.Errorf("%s is a sandbox's address: %w", ip, ErrDestination)
		}
	}
	if d.Denied != nil {
		for _, p := range d.Denied() {
			if p.Contains(ip) {
				return fmt.Errorf("%s is a mesh address: %w", ip, ErrDestination)
			}
		}
	}
	for _, p := range metadata {
		if p.Contains(ip) {
			return fmt.Errorf("%s is a cloud's metadata address: %w", ip, ErrDestination)
		}
	}
	for _, p := range d.Allow {
		if p.Contains(ip) {
			return nil
		}
	}
	if !public(ip) {
		return fmt.Errorf("%s: %w", ip, ErrDestination)
	}
	local := d.Local
	if local == nil {
		local = hostNetworks.list
	}
	for _, p := range local() {
		if p.Contains(ip) {
			return fmt.Errorf("%s is on one of the host's own networks: %w", ip, ErrDestination)
		}
	}
	return nil
}

// control runs for every connection the proxy's dialer makes, once DNS has answered, so a name can't be used to
// reach an address Check refuses.
func (p *Proxy) control(network, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return fmt.Errorf("%s: %w", address, ErrDestination)
	}
	return p.Destinations.Check(ap.Addr())
}

// publicControl is control for PublicOnly rules: Destinations without its Allow, so only a public address passes,
// whatever private ranges the operator lets ordinary sandboxes reach.
func (p *Proxy) publicControl(network, address string, _ syscall.RawConn) error {
	ap, err := netip.ParseAddrPort(address)
	if err != nil {
		return fmt.Errorf("%s: %w", address, ErrDestination)
	}
	if p.PublicDestinations != nil {
		return p.PublicDestinations.Check(ap.Addr())
	}
	return p.Destinations.PublicOnly().Check(ap.Addr())
}

// PublicOnly is d without its Allow: public addresses only.
func (d Destinations) PublicOnly() Destinations {
	d.Allow = nil
	return d
}
