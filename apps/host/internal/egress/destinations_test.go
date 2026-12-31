package egress

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"regexp"
	"slices"
	"sync"
	"testing"
)

func TestDestinationsRefuseAllButThePublicInternet(t *testing.T) {
	d := Destinations{
		Deny:  []netip.Prefix{netip.MustParsePrefix("10.231.0.0/16")},
		Local: func() []netip.Prefix { return []netip.Prefix{netip.MustParsePrefix("51.15.20.0/24")} },
	}
	refused := []string{
		"127.0.0.1", "127.8.9.10", "::1", // the host's loopback
		"10.231.0.6", "10.231.0.1", // another sandbox, the host's side of a sandbox link
		"10.0.0.1", "172.17.0.1", "192.168.1.1", "fd00::1", // the LAN, Docker's bridge
		"169.254.169.254", "fe80::1", // cloud metadata, link-local
		"100.100.100.100", "0.0.0.0", "255.255.255.255", "224.0.0.1", "ff02::1", "240.0.0.1",
		"::ffff:192.168.1.1", "64:ff9b::c0a8:101", // private IPv4 in IPv6 clothing
		"51.15.20.7", // the host's own (public) network
	}
	for _, raw := range refused {
		if err := d.Check(netip.MustParseAddr(raw)); !errors.Is(err, ErrDestination) {
			t.Errorf("%s: allowed, want refused", raw)
		}
	}
	for _, raw := range []string{"1.1.1.1", "140.82.112.3", "2606:4700:4700::1111", "64:ff9b::808:808"} {
		if err := d.Check(netip.MustParseAddr(raw)); err != nil {
			t.Errorf("%s: %v, want allowed", raw, err)
		}
	}
	// An operator can let a LAN range in, but never the sandboxes' own.
	d.Allow = []netip.Prefix{netip.MustParsePrefix("192.168.10.0/24"), netip.MustParsePrefix("10.0.0.0/8")}
	if err := d.Check(netip.MustParseAddr("192.168.10.5")); err != nil {
		t.Errorf("allowed LAN range: %v", err)
	}
	if err := d.Check(netip.MustParseAddr("10.231.0.6")); !errors.Is(err, ErrDestination) {
		t.Error("the sandbox subnet got through an Allow that covers it")
	}
}

// The proxy and the gateway judge an address alike: both are held to the same cases.
func TestDestinationsAreJudgedAsByTheGateway(t *testing.T) {
	raw, err := os.ReadFile("../../../../packages/compute/test/addresses.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases struct{ Public, Refused, Metadata []string }
	if err := json.Unmarshal(raw, &cases); err != nil || len(cases.Public) == 0 || len(cases.Refused) == 0 || len(cases.Metadata) == 0 {
		t.Fatalf("%+v, %v", cases, err)
	}
	none := func() []netip.Prefix { return nil }
	wide := Destinations{Allow: []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")}, Local: none}
	for _, c := range []struct {
		addresses      []string
		public, opened bool
	}{{cases.Public, true, true}, {cases.Refused, false, true}, {cases.Metadata, false, false}} {
		for _, raw := range c.addresses {
			ip := netip.MustParseAddr(raw)
			if err := (Destinations{Local: none}).Check(ip); (err == nil) != c.public {
				t.Errorf("%s: %v, want public %v", raw, err, c.public)
			}
			// An operator can open any range but a cloud's metadata.
			if err := wide.Check(ip); (err == nil) != c.opened {
				t.Errorf("%s, with every range allowed: %v, want allowed %v", raw, err, c.opened)
			}
		}
	}
}

// A cloud's metadata addresses are refused however wide a range an operator allows, in any spelling of them.
func TestDestinationsRefuseCloudMetadataWhateverIsAllowed(t *testing.T) {
	none := func() []netip.Prefix { return nil }
	wide := Destinations{Allow: []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")}, Local: none}
	for _, d := range []Destinations{wide, {Local: none}} {
		for _, p := range metadata {
			spellings := []netip.Addr{p.Addr()}
			if p.Addr().Is4() {
				v4 := p.Addr().As4()
				translated := nat64.Addr().As16()
				copy(translated[12:], v4[:])
				spellings = append(spellings, netip.AddrFrom16(p.Addr().As16()), netip.AddrFrom16(translated), netip.AddrFrom16(translated).WithZone("eth0"))
			}
			for _, ip := range spellings {
				if err := d.Check(ip); !errors.Is(err, ErrDestination) {
					t.Errorf("%s, with %v allowed: %v, want refused", ip, d.Allow, err)
				}
			}
		}
	}
	for _, raw := range []string{"169.254.169.253", "10.0.0.1", "fd00:ec2::1"} {
		if err := wide.Check(netip.MustParseAddr(raw)); err != nil {
			t.Errorf("%s, allowed: %v", raw, err)
		}
	}
}

// The gateway refuses the same metadata addresses for what it sends itself.
func TestMetadataAddressesAreTheGateways(t *testing.T) {
	source, err := os.ReadFile("../../../../packages/compute/src/outbound.ts")
	if err != nil {
		t.Fatal(err)
	}
	list := regexp.MustCompile(`(?s)const METADATA = \[(.*?)\]`).FindSubmatch(source)
	if list == nil {
		t.Fatal("no METADATA in outbound.ts")
	}
	var theirs []netip.Prefix
	for _, quoted := range regexp.MustCompile(`"([^"]+)"`).FindAllSubmatch(list[1], -1) {
		theirs = append(theirs, netip.MustParsePrefix(string(quoted[1])))
	}
	if !slices.Equal(theirs, metadata) {
		t.Fatalf("the gateway's: %v\nthe host's: %v", theirs, metadata)
	}
}

// A sandbox asks the proxy for the host's own services, another sandbox and cloud metadata, by address and by a name
// that resolves to loopback: every one is refused before a connection is made.
func TestProxyWontConnectToPrivateAddresses(t *testing.T) {
	// Something listening on the host's loopback that a sandbox must not reach.
	secret, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer secret.Close()
	reached := make(chan struct{}, 8)
	go func() {
		for {
			c, err := secret.Accept()
			if err != nil {
				return
			}
			reached <- struct{}{}
			c.Close()
		}
	}()
	_, port, _ := net.SplitHostPort(secret.Addr().String())

	p := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	p.Destinations.Deny = []netip.Prefix{netip.MustParsePrefix("10.231.0.0/16")}
	// The proxy may record after it has answered, on the connection's goroutine.
	var mu sync.Mutex
	var records []Record
	p.OnRecord = func(r Record) {
		mu.Lock()
		defer mu.Unlock()
		records = append(records, r)
	}
	p.Resolve = func(a netip.Addr) (Rules, bool) { return Rules{SandboxID: "sbx_1", Mode: "open"}, true }
	if err := p.Listen("127.0.0.1:0"); err != nil {
		t.Fatal(err)
	}
	defer p.Close()

	for _, target := range []string{"127.0.0.1:" + port, "localhost:" + port, "10.231.0.6:22", "169.254.169.254:80", "[::1]:" + port} {
		for _, method := range []string{"CONNECT", "GET"} {
			conn, r := dial(t, p)
			if method == "CONNECT" {
				fmt.Fprintf(conn, "CONNECT %s HTTP/1.1\r\nHost: %s\r\n\r\n", target, target)
			} else {
				fmt.Fprintf(conn, "GET http://%s/ HTTP/1.1\r\nHost: %s\r\n\r\n", target, target)
			}
			res, err := http.ReadResponse(r, &http.Request{Method: method})
			if err != nil {
				t.Fatalf("%s %s: %v", method, target, err)
			}
			if res.StatusCode != http.StatusForbidden {
				t.Errorf("%s %s: %d, want 403", method, target, res.StatusCode)
			}
		}
	}
	select {
	case <-reached:
		t.Fatal("the proxy connected to the host's loopback for a sandbox")
	default:
	}
	mu.Lock()
	defer mu.Unlock()
	for _, r := range records {
		if r.Allowed {
			t.Errorf("recorded %s %s:%d as allowed", r.Method, r.Host, r.Port)
		}
	}
}

// An account's upstream is checked as well: account admins set it, so it mustn't be a way onto the host's LAN.
func TestUpstreamOnAPrivateAddressNeedsTheOperator(t *testing.T) {
	up := newUpstream(t)
	p := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	p.Resolve = func(a netip.Addr) (Rules, bool) {
		return Rules{SandboxID: "sbx_1", Mode: "proxy", Upstream: "http://" + up.l.Addr().String()}, true
	}
	if err := p.Listen("127.0.0.1:0"); err != nil {
		t.Fatal(err)
	}
	defer p.Close()
	conn, r := dial(t, p)
	fmt.Fprint(conn, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
	res, err := http.ReadResponse(r, &http.Request{Method: http.MethodConnect})
	if err != nil || res.StatusCode != http.StatusForbidden {
		t.Fatalf("upstream on loopback: %v %v, want 403", res, err)
	}
	if up.count() != 0 {
		t.Fatal("the upstream on loopback was reached")
	}
}

// A template's build (PublicOnly rules) never takes the operator's private ranges, for its destination or its
// upstream, while an ordinary sandbox does.
func TestPublicOnlyRulesIgnoreTheOperatorsPrivateRanges(t *testing.T) {
	d := Destinations{Allow: []netip.Prefix{netip.MustParsePrefix("192.168.10.0/24"), netip.MustParsePrefix("127.0.0.0/8")}}
	if err := d.Check(netip.MustParseAddr("192.168.10.42")); err != nil {
		t.Fatalf("an allowed private range refused: %v", err)
	}
	if err := d.PublicOnly().Check(netip.MustParseAddr("192.168.10.42")); !errors.Is(err, ErrDestination) {
		t.Fatalf("public-only took an allowed private range: %v", err)
	}
	if err := d.PublicOnly().Check(netip.MustParseAddr("1.1.1.1")); err != nil {
		t.Fatalf("public-only refused a public address: %v", err)
	}

	up := newUpstream(t)
	for _, public := range []bool{false, true} {
		p := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
		p.Destinations = d
		p.Resolve = func(a netip.Addr) (Rules, bool) {
			return Rules{SandboxID: "sbx_1", Mode: "proxy", Upstream: "http://" + up.l.Addr().String(), PublicOnly: public}, true
		}
		if err := p.Listen("127.0.0.1:0"); err != nil {
			t.Fatal(err)
		}
		before := up.count()
		conn, r := dial(t, p)
		fmt.Fprint(conn, "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n")
		res, err := http.ReadResponse(r, &http.Request{Method: http.MethodConnect})
		p.Close()
		if err != nil {
			t.Fatal(err)
		}
		reached := up.count() > before
		if public && (res.StatusCode != http.StatusForbidden || reached) {
			t.Fatalf("a public-only CONNECT through an upstream on an allowed private range: %d, reached %v", res.StatusCode, reached)
		}
		if !public && !reached {
			t.Fatalf("an ordinary sandbox's upstream on an allowed range wasn't reached (%d)", res.StatusCode)
		}
	}
}

// The pool mesh's prefix is refused while the host is in one, even when an operator allows every ULA (or all IPv6),
// and PublicOnly keeps refusing it.
func TestDestinationsRefuseTheMesh(t *testing.T) {
	mesh := []netip.Prefix{}
	d := Destinations{
		Allow:  []netip.Prefix{netip.MustParsePrefix("fc00::/7")},
		Denied: func() []netip.Prefix { return mesh },
		Local:  func() []netip.Prefix { return nil },
	}
	peer := netip.MustParseAddr("fd4b:616e:7465::b")
	if err := d.Check(peer); err != nil {
		t.Fatalf("no mesh yet: %v", err)
	}
	mesh = []netip.Prefix{netip.MustParsePrefix("fd4b:616e:7465::/48")}
	for _, c := range []Destinations{d, d.PublicOnly()} {
		if err := c.Check(peer); !errors.Is(err, ErrDestination) {
			t.Fatalf("a mesh address: %v, want refused", err)
		}
	}
	if err := d.Check(netip.MustParseAddr("fd00::1")); err != nil {
		t.Fatalf("an allowed ULA outside the mesh: %v", err)
	}
}
