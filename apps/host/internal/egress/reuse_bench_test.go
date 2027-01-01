package egress

import (
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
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

func benchRules(n int, protected bool) (Rules, uint64) {
	allow := make([]string, n)
	deny := make([]string, n)
	grants := make([]Grant, n)
	for i := range n {
		allow[i] = fmt.Sprintf("allow-%d.example.com", i)
		deny[i] = fmt.Sprintf("deny-%d.example.com", i)
		grants[i] = Grant{
			Action:  "allow",
			Host:    fmt.Sprintf("api-%d.example.com", i),
			Methods: []string{"GET", "POST"},
			Paths:   []string{"/v1/**"},
			Rule:    fmt.Sprintf("allow GET,POST api-%d.example.com /v1/**", i),
		}
	}
	var intercept []string
	var values uint64
	if protected {
		intercept = make([]string, n)
		entries := make([]protect.Entry, n)
		for i := range n {
			host := fmt.Sprintf("api-%d.example.com", i)
			intercept[i] = host
			entries[i] = protect.Entry{
				Placeholder: fmt.Sprintf("kph_%040d", i),
				Name:        fmt.Sprintf("SECRET_%d", i),
				Value:       fmt.Sprintf("val_%d", i),
				Bindings:    []protect.Binding{{Host: host}},
			}
		}
		values = protect.NewFixed(entries).ID()
	}
	r := Rules{
		SandboxID:      "sbx_bench",
		Account:        "acc_bench",
		Mode:           "proxy",
		Upstream:       "http://upstream.example.com:3128",
		Token:          "tok_bench",
		AttributionKey: "key_bench",
		Headers:        map[string]string{"X-Key": "1", "X-Org": "acme"},
		Allow:          allow,
		Deny:           deny,
		DefaultDeny:    true,
		Protected:      protected,
		Intercept:      intercept,
		Grants:         grants,
	}.Stamped()
	return r, values
}

// BenchmarkWayRuleCheck measures what a request pays to verify its rules match its connection's (two serves checks on
// an intercepted connection, and ways.take scanning four kept ways for a proxy-form request).
func BenchmarkWayRuleCheck(b *testing.B) {
	for _, n := range []int{5, 100} {
		for _, protected := range []bool{false, true} {
			prot := "off"
			if protected {
				prot = "on"
			}
			rules, values := benchRules(n, protected)
			next := rules
			target := wayTarget("https", "api-0.example.com", 443)
			w := &way{rules: rules, values: values, attribution: "call-1", target: target, tr: &http.Transport{}}

			b.Run(fmt.Sprintf("intercepted/rules=%d/protected=%s", n, prot), func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					if !w.serves(next, values, "call-1", target) || !w.serves(next, values, "call-1", target) {
						b.Fatal("expected match")
					}
				}
			})

			b.Run(fmt.Sprintf("take/rules=%d/protected=%s", n, prot), func(b *testing.B) {
				var k ways
				for i := range 4 {
					k.keep(&way{
						rules:       rules,
						values:      values,
						attribution: "call-1",
						target:      wayTarget("https", fmt.Sprintf("kept-%d.example.com", i), 443),
						tr:          &http.Transport{},
					}, time.Hour)
				}
				b.Cleanup(k.closeAll)
				miss := wayTarget("https", "new.example.com", 443)
				b.ReportAllocs()
				for b.Loop() {
					if k.take(next, values, "call-1", miss) != nil {
						b.Fatal("unexpected hit")
					}
				}
			})
		}
	}
}

// BenchmarkRecordAllowedAtInfo measures the logging cost of Proxy.record for an ordinary allowed request at the default
// Info log level.
func BenchmarkRecordAllowedAtInfo(b *testing.B) {
	p := New(slog.New(slog.NewTextHandler(io.Discard, &slog.HandlerOptions{Level: slog.LevelInfo})))
	rec := Record{
		SandboxID: "sbx_bench",
		Method:    http.MethodGet,
		Host:      "api.example.com",
		Port:      443,
		Path:      "/v1/items",
		Allowed:   true,
		Status:    http.StatusOK,
		Via:       "direct",
	}
	b.ReportAllocs()
	for b.Loop() {
		p.record(rec)
	}
}
