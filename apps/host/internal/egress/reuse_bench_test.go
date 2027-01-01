package egress

import (
	"encoding/pem"
	"net"
	"net/http"
	"testing"
	"time"
)

// farAway is a relay to addr with latency there and back (half each way), as a real destination's network has.
func farAway(tb testing.TB, addr string, latency time.Duration) string {
	tb.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		tb.Fatal(err)
	}
	tb.Cleanup(func() { l.Close() })
	type piece struct {
		due time.Time
		b   []byte
	}
	oneWay := func(to, from net.Conn) {
		pieces := make(chan piece, 1024)
		go func() {
			defer close(pieces)
			for {
				b := make([]byte, 32<<10)
				n, err := from.Read(b)
				if n > 0 {
					pieces <- piece{time.Now().Add(latency / 2), b[:n]}
				}
				if err != nil {
					return
				}
			}
		}()
		for p := range pieces {
			time.Sleep(time.Until(p.due))
			_, _ = to.Write(p.b)
		}
		to.Close()
	}
	go func() {
		for {
			near, err := l.Accept()
			if err != nil {
				return
			}
			far, err := net.Dial("tcp", addr)
			if err != nil {
				near.Close()
				continue
			}
			go oneWay(far, near)
			go oneWay(near, far)
		}
	}()
	return l.Addr().String()
}

// BenchmarkShortConnections is a command after another, each asking one thing of an intercepted host 20 ms away on a
// connection of its own.
func BenchmarkShortConnections(b *testing.B) {
	const latency = 20 * time.Millisecond
	for _, through := range []string{"", "an upstream", "an upstream with its own CA"} {
		name := "straight there"
		if through != "" {
			name = "through " + through
		}
		b.Run(name, func(b *testing.B) {
			env := newProtectedEnv(b)
			target := env.destination
			if through != "" {
				target = newConnectProxy(b, target).addr
				env.setRules(func(r *Rules) { r.Upstream = "http://upstream.example.com:3128" })
			}
			if through == "an upstream with its own CA" {
				// As on a host, where nothing replaces the system's roots.
				env.setRules(func(r *Rules) {
					r.UpstreamCACert = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: env.destinationCA.Raw}))
				})
				env.proxy.RootCAs = nil
			}
			far := farAway(b, target, latency)
			env.proxy.Dial = func(network, _ string) (net.Conn, error) {
				time.Sleep(latency) // TCP's own handshake
				return net.Dial(network, far)
			}
			b.ReportAllocs()
			for b.Loop() {
				ic := env.openIntercepted("api.example.com")
				if res, _ := ic.send("GET /echo HTTP/1.1\r\nHost: api.example.com\r\nAuthorization: Bearer " + ghPlaceholder + "\r\n\r\n"); res.StatusCode != http.StatusOK {
					b.Fatal(res.Status)
				}
				ic.c.Close()
			}
		})
	}
}

// BenchmarkProxyFormRequests is a sandbox (such as an isolate) sending proxy-form https:// requests one after another
// to a host 20 ms away, each on its own connection to the proxy.
func BenchmarkProxyFormRequests(b *testing.B) {
	const latency = 20 * time.Millisecond
	req := "GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\nAuthorization: Bearer " + ghPlaceholder + "\r\n\r\n"
	for _, through := range []string{"", "an upstream", "an upstream with its own CA"} {
		name := "straight there"
		if through != "" {
			name = "through " + through
		}
		b.Run(name, func(b *testing.B) {
			env := newProtectedEnv(b)
			target := env.destination
			if through != "" {
				target = newConnectProxy(b, target).addr
				env.setRules(func(r *Rules) { r.Upstream = "http://upstream.example.com:3128" })
			}
			if through == "an upstream with its own CA" {
				env.setRules(func(r *Rules) {
					r.UpstreamCACert = string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: env.destinationCA.Raw}))
				})
				env.proxy.RootCAs = nil
			}
			far := farAway(b, target, latency)
			env.proxy.Dial = func(network, _ string) (net.Conn, error) {
				time.Sleep(latency) // TCP's own handshake
				return net.Dial(network, far)
			}
			// Warm the first request so the loop measures each subsequent one.
			if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
				b.Fatal(res.Status)
			}
			b.ReportAllocs()
			for b.Loop() {
				if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
					b.Fatal(res.Status)
				}
			}
		})
	}
}

// BenchmarkRootsFor measures building or reusing the certificate pool for an upstream CA.
func BenchmarkRootsFor(b *testing.B) {
	env := newProtectedEnv(b)
	env.proxy.RootCAs = nil
	rules := Rules{
		SandboxID:      testSandbox,
		Upstream:       "https://upstream.example.com:3128",
		UpstreamCACert: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: env.destinationCA.Raw})),
	}
	if env.proxy.rootsFor(rules) == nil {
		b.Fatal("no root pool")
	}
	b.ReportAllocs()
	for b.Loop() {
		if env.proxy.rootsFor(rules) == nil {
			b.Fatal("no root pool")
		}
	}
}
