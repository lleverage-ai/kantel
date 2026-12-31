package egress

import (
	"errors"
	"net/netip"
	"testing"
	"testing/synctest"
	"time"
)

// The host's own networks are read once a second at most: one it joins counts within that, and while they can't be read
// every address is refused.
func TestTheHostsNetworksAreReadOnceASecond(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var on []netip.Prefix
		var failed error
		reads := 0
		n := networks{read: func() ([]netip.Prefix, error) { reads++; return on, failed }}
		d, ip := Destinations{Local: n.list}, netip.MustParseAddr("51.15.20.7")
		for range 100 {
			if err := d.Check(ip); err != nil {
				t.Fatal(err)
			}
		}
		if reads != 1 {
			t.Fatalf("read %d times for 100 connections", reads)
		}
		on = []netip.Prefix{netip.MustParsePrefix("51.15.20.0/24")}
		time.Sleep(time.Second)
		if err := d.Check(ip); !errors.Is(err, ErrDestination) {
			t.Fatalf("a network joined a second ago: %v, want refused", err)
		}
		on, failed = nil, errors.New("too many open files")
		time.Sleep(time.Second)
		if err := d.Check(ip); !errors.Is(err, ErrDestination) {
			t.Fatalf("with the networks unread: %v, want refused", err)
		}
		// A failure isn't kept.
		failed = nil
		if err := d.Check(ip); err != nil {
			t.Fatalf("once they are read again: %v", err)
		}
	})
}

// What each connection the proxy makes costs before it is made; more with more interfaces when they are read.
func BenchmarkCheckAPublicAddress(b *testing.B) {
	ip := netip.MustParseAddr("1.1.1.1")
	for b.Loop() {
		if err := (Destinations{}).Check(ip); err != nil {
			b.Fatal(err)
		}
	}
}
