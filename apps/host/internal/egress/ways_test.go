package egress

import (
	"bufio"
	"context"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
)

// countedConn is a connection the proxy made, and whether it has closed it.
type countedConn struct {
	net.Conn
	once   sync.Once
	closed chan struct{}
}

func (c *countedConn) Close() error {
	c.once.Do(func() { close(c.closed) })
	return c.Conn.Close()
}

func (c *countedConn) NetConn() net.Conn { return c.Conn }

// countConns answers how the connections the proxy makes from now are looked at.
func (env *protectedEnv) countConns() func() []*countedConn {
	var mu sync.Mutex
	var made []*countedConn
	dial := env.proxy.Dial
	env.proxy.Dial = func(network, address string) (net.Conn, error) {
		c, err := dial(network, address)
		if err != nil {
			return nil, err
		}
		counted := &countedConn{Conn: c, closed: make(chan struct{})}
		mu.Lock()
		defer mu.Unlock()
		made = append(made, counted)
		return counted, nil
	}
	return func() []*countedConn {
		mu.Lock()
		defer mu.Unlock()
		return slices.Clone(made)
	}
}

// kept waits for the proxy to keep n ways: it does as it sees a sandbox's connection has ended.
func (env *protectedEnv) kept(n int) {
	env.t.Helper()
	got := -1
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		env.proxy.ways.mu.Lock()
		got = env.proxy.ways.n
		env.proxy.ways.mu.Unlock()
		if got == n {
			return
		}
	}
	env.t.Fatalf("%d ways kept, not %d", got, n)
}

// ask sends one request to host on a connection of its own, and ends that.
func (env *protectedEnv) ask(host, path string) {
	env.t.Helper()
	ic := env.openIntercepted(host)
	defer ic.c.Close()
	if res, body := ic.send("GET " + path + " HTTP/1.1\r\nHost: " + host + "\r\n\r\n"); res.StatusCode != http.StatusOK {
		env.t.Fatalf("%s%s: %d %s", host, path, res.StatusCode, body)
	}
}

func closedSoon(t *testing.T, c *countedConn) {
	t.Helper()
	select {
	case <-c.closed:
	case <-time.After(5 * time.Second):
		t.Fatal("the connection is still open")
	}
}

// What counts is how long the connection to the host has had nothing on it, not when the sandbox ended its own: one a
// server is about to close isn't used for a request that can't be sent twice.
func TestAnIdleConnectionIsClosedThoughItsSandboxsIsOpen(t *testing.T) {
	env := newProtectedEnv(t)
	env.proxy.wayWait = 200 * time.Millisecond
	made := env.countConns()
	ic := env.openIntercepted("api.example.com")
	defer ic.c.Close()
	for want := 1; want <= 2; want++ {
		if res, _ := ic.send("GET /echo HTTP/1.1\r\nHost: api.example.com\r\n\r\n"); res.StatusCode != http.StatusOK {
			t.Fatal(res.Status)
		}
		conns := made()
		if len(conns) != want {
			t.Fatalf("%d connections made, want %d", len(conns), want)
		}
		closedSoon(t, conns[want-1])
	}
}

// A sandbox's connections to an intercepted host, one after another, go by one connection to it; two at a time by one
// each, and another host's by its own.
func TestASandboxsNextConnectionGoesByTheLastOnes(t *testing.T) {
	env := newProtectedEnv(t)
	env.proxy.wayWait = time.Minute
	made := env.countConns()
	for range 3 {
		env.ask("api.example.com", "/echo")
		env.kept(1)
	}
	if n := len(made()); n != 1 {
		t.Fatalf("three connections, one after another, made %d", n)
	}
	first := env.openIntercepted("api.example.com")
	if res, _ := first.send("GET /echo HTTP/1.1\r\nHost: api.example.com\r\n\r\n"); res.StatusCode != http.StatusOK {
		t.Fatal(res.Status)
	}
	env.ask("api.example.com", "/echo")
	env.kept(1)
	if n := len(made()); n != 2 {
		t.Fatalf("a second connection beside the first made %d in all, want 2", n)
	}
	env.ask("other.example.com", "/echo")
	env.kept(2)
	if n := len(made()); n != 3 {
		t.Fatalf("another host's made %d in all, want 3", n)
	}
}

// Whatever changes of a sandbox's rules, no connection made by the old ones is used again, and the next request closes
// them.
func TestAWayIsOnlyForTheRulesItWasMadeBy(t *testing.T) {
	env := newProtectedEnv(t)
	env.proxy.wayWait = time.Minute
	made := env.countConns()
	env.ask("api.example.com", "/echo")
	env.kept(1)
	env.setRules(func(r *Rules) {
		r.Grants = []Grant{{Action: "deny", Host: "api.example.com", Methods: []string{"DELETE"}}}
	})
	env.ask("api.example.com", "/echo")
	conns := made()
	if len(conns) != 2 {
		t.Fatalf("%d connections made, want another for the new rules", len(conns))
	}
	closedSoon(t, conns[0])

	// Each of the rules there are, by itself.
	full := Rules{SandboxID: "sbx_1", Upstream: "http://upstream.example.com:3128", Headers: map[string]string{"X-Key": "1"}}.Stamped()
	for _, f := range reflect.VisibleFields(reflect.TypeFor[Rules]()) {
		if !f.IsExported() {
			continue
		}
		changed := full
		switch v := reflect.ValueOf(&changed).Elem().FieldByIndex(f.Index); v.Kind() {
		case reflect.String:
			v.SetString("http://changed.example.com")
		case reflect.Bool:
			v.SetBool(true)
		case reflect.Slice:
			v.Set(reflect.MakeSlice(v.Type(), 1, 1))
		case reflect.Map:
			v.Set(reflect.ValueOf(map[string]string{"X-Key": "2"}))
		default:
			t.Fatalf("no change known for %s", f.Name)
		}
		changed = changed.Stamped()
		var k ways
		k.keep(&way{rules: full, attribution: "a", target: "https://api.example.com:443", tr: &http.Transport{}}, time.Minute)
		if k.take(changed, 0, "a", "https://api.example.com:443") != nil {
			t.Errorf("a way was taken after %s changed", f.Name)
		}
		if f.Name != "SandboxID" && k.n != 0 {
			t.Errorf("the way is still kept after %s changed", f.Name)
		}
	}
}

// An upstream is told whose claim a tunnel is for, so each claim has its own; nothing tells a destination.
func TestAWayThroughAnUpstreamIsForOneAttribution(t *testing.T) {
	for upstream, shared := range map[string]bool{"": true, "http://upstream.example.com:3128": false} {
		var k ways
		rules := Rules{SandboxID: "sbx_1", Upstream: upstream}.Stamped()
		w := &way{rules: rules, attribution: "call-1", target: "https://api.example.com:443", tr: &http.Transport{}}
		k.keep(w, time.Minute)
		if got := k.take(rules, 0, "call-2", w.target); (got != nil) != shared {
			t.Errorf("upstream %q: taken for another claim: %v, want %v", upstream, got != nil, shared)
		}
		if got := k.take(rules, 0, "call-1", w.target); (got != nil) != !shared {
			t.Errorf("upstream %q: then taken for its own: %v, want %v", upstream, got != nil, !shared)
		}
	}
}

// A way nothing takes is closed, and so are those past the bounds.
func TestWaysKeptAreBounded(t *testing.T) {
	env := newProtectedEnv(t)
	env.proxy.wayWait = 50 * time.Millisecond
	made := env.countConns()
	env.ask("api.example.com", "/echo")
	env.kept(0)
	closedSoon(t, made()[0])

	var k ways
	byID := make([]Rules, 2*waysOfAll)
	for i := range byID {
		byID[i] = Rules{SandboxID: fmt.Sprintf("sbx_%d", i)}.Stamped()
		for range waysOfOne + 1 {
			k.keep(&way{rules: byID[i], tr: &http.Transport{}}, time.Minute)
		}
	}
	if k.n != waysOfAll || len(k.of) != waysOfAll/waysOfOne || len(k.of["sbx_0"]) != waysOfOne {
		t.Fatalf("%d kept, of %d sandboxes, %d of the first", k.n, len(k.of), len(k.of["sbx_0"]))
	}
	for i := range waysOfAll / waysOfOne {
		for range waysOfOne {
			if k.take(byID[i], 0, "", "") == nil {
				t.Fatal("one kept wasn't taken")
			}
		}
	}
	if k.n != 0 || len(k.of) != 0 {
		t.Fatalf("%d kept, of %d sandboxes, once all are taken", k.n, len(k.of))
	}
}

// A connection whose sandbox went before its answer had ended is closed with it, as it still holds the rest.
func TestAWayLeftMidAnswerIsNotKept(t *testing.T) {
	env := newProtectedEnv(t)
	env.proxy.wayWait, env.proxy.lookEvery = time.Minute, 10*time.Millisecond
	made := env.countConns()
	ic := env.openIntercepted("api.example.com")
	if _, err := io.WriteString(ic.c, "GET /drip HTTP/1.1\r\nHost: api.example.com\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := http.ReadResponse(ic.r, nil); err != nil {
		t.Fatal(err)
	}
	ic.c.Close()
	env.recordsAtLeast(1)
	closedSoon(t, made()[0])
	env.kept(0)
}

// A kept connection its destination has closed meanwhile isn't used.
func TestAWayItsDestinationClosedIsMadeAgain(t *testing.T) {
	env := newProtectedEnv(t)
	env.proxy.wayWait = time.Minute
	made := env.countConns()
	env.ask("api.example.com", "/echo")
	env.kept(1)
	env.closeIdle()
	closedSoon(t, made()[0])
	env.ask("api.example.com", "/echo")
	if n := len(made()); n != 2 {
		t.Fatalf("%d connections made, want 2", n)
	}
}

// Proxy-form requests (an isolate's) reuse a kept connection for one sandbox, straight out or through an upstream, while
// closing the sandbox's own connection and still swapping and scrubbing values.
func TestProxyFormRequestsReuseAConnection(t *testing.T) {
	for _, viaUpstream := range []bool{false, true} {
		name := "direct"
		if viaUpstream {
			name = "through an upstream"
		}
		t.Run(name, func(t *testing.T) {
			env := newProtectedEnv(t)
			env.proxy.wayWait = time.Minute
			if viaUpstream {
				up := newConnectProxy(t, env.destination)
				dial := env.proxy.Dial
				env.proxy.Dial = func(network, address string) (net.Conn, error) {
					if address == up.addr {
						return net.Dial(network, address)
					}
					return dial(network, address)
				}
				env.setRules(func(r *Rules) { r.Upstream = "http://" + up.addr })
			}
			made := env.countConns()
			req := "GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\nAuthorization: Bearer " + ghPlaceholder + "\r\n\r\n"
			for i := range 3 {
				res, body := env.raw(req)
				if res.StatusCode != http.StatusOK || !res.Close {
					t.Fatalf("request %d: status=%d close=%v body=%q", i+1, res.StatusCode, res.Close, body)
				}
				if !strings.Contains(body, "auth=Bearer "+ghPlaceholder) {
					t.Fatalf("request %d: placeholder not scrubbed back in %q", i+1, body)
				}
				if got, _ := env.lastSeen(); got.auth != "Bearer ghs_realValue_1" {
					t.Fatalf("request %d: destination got %+v", i+1, got)
				}
				env.kept(1)
			}
			if n := len(made()); n != 1 {
				t.Fatalf("three proxy-form requests made %d connections, want 1", n)
			}
			// Another host gets its own connection.
			if res, _ := env.raw("GET https://other.example.com/echo HTTP/1.1\r\nHost: other.example.com\r\n\r\n"); res.StatusCode != http.StatusOK {
				t.Fatalf("other host: %d", res.StatusCode)
			}
			env.kept(2)
			if n := len(made()); n != 2 {
				t.Fatalf("second host made %d connections in all, want 2", n)
			}
		})
	}
}

// Plain http:// and https:// ways to the same host and port are kept apart, and plain http:// proxy-form requests reuse
// their connection too.
func TestProxyFormHTTPAndHTTPSWaysStayApart(t *testing.T) {
	plain := rawServer(t, func(conn net.Conn, r *bufio.Reader, req *http.Request) {
		for {
			_, _ = io.Copy(io.Discard, req.Body)
			_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
			var err error
			req, err = http.ReadRequest(r)
			if err != nil {
				return
			}
		}
	})
	env := newProtectedEnv(t)
	env.proxy.wayWait = time.Minute
	env.setRules(func(r *Rules) { r.Protected = false })
	dial := env.proxy.Dial
	var plainConns atomic.Int32
	env.proxy.Dial = func(network, address string) (net.Conn, error) {
		if address == "plain.example.com:80" {
			plainConns.Add(1)
			return net.Dial(network, plain)
		}
		return dial(network, address)
	}
	for range 3 {
		if res, body := env.raw("GET http://plain.example.com/ HTTP/1.1\r\nHost: plain.example.com\r\n\r\n"); res.StatusCode != http.StatusOK || body != "ok" {
			t.Fatalf("plain http: %d %q", res.StatusCode, body)
		}
		env.kept(1)
	}
	if n := plainConns.Load(); n != 1 {
		t.Fatalf("three plain http requests made %d connections, want 1", n)
	}

	// Same host and port under different schemes never match in ways.
	var k ways
	rules := Rules{SandboxID: "sbx_1"}.Stamped()
	k.keep(&way{rules: rules, target: wayTarget("https", "api.example.com", 443), tr: &http.Transport{}}, time.Minute)
	if k.take(rules, 0, "", wayTarget("http", "api.example.com", 443)) != nil {
		t.Fatal("an http:// request took an https:// way")
	}
	if k.take(rules, 0, "", wayTarget("https", "API.EXAMPLE.COM", 443)) == nil {
		t.Fatal("an https:// request didn't take its own way (case-insensitive host)")
	}
}

// Two sandboxes never share a kept upstream connection, whether direct or through an upstream.
func TestTwoSandboxesNeverShareAKeptConnection(t *testing.T) {
	for _, viaUpstream := range []bool{false, true} {
		name := "direct"
		if viaUpstream {
			name = "through an upstream"
		}
		t.Run(name, func(t *testing.T) {
			env := newProtectedEnv(t)
			env.proxy.wayWait = time.Minute
			upstream := ""
			if viaUpstream {
				up := newConnectProxy(t, env.destination)
				dial := env.proxy.Dial
				env.proxy.Dial = func(network, address string) (net.Conn, error) {
					if address == up.addr {
						return net.Dial(network, address)
					}
					return dial(network, address)
				}
				upstream = "http://" + up.addr
			}
			made := env.countConns()
			byID := map[string]Rules{
				"sbx_a": Rules{SandboxID: "sbx_a", Mode: "proxy", Upstream: upstream, Protected: true}.Stamped(),
				"sbx_b": Rules{SandboxID: "sbx_b", Mode: "proxy", Upstream: upstream, Protected: true}.Stamped(),
			}
			sendFor := func(sandboxID string) {
				t.Helper()
				c1, c2 := net.Pipe()
				done := make(chan struct{})
				go func() {
					defer close(done)
					env.proxy.ServeConn(c1, func(r *http.Request) (Rules, bool) {
						rules, ok := byID[r.Header.Get("Kantel-Isolate-Sandbox")]
						return rules, ok
					})
				}()
				_, err := io.WriteString(c2, "GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\nKantel-Isolate-Sandbox: "+sandboxID+"\r\n\r\n")
				if err != nil {
					t.Fatal(err)
				}
				res, err := http.ReadResponse(bufio.NewReader(c2), nil)
				if err != nil || res.StatusCode != http.StatusOK {
					t.Fatalf("%s: %v %v", sandboxID, res, err)
				}
				_, _ = io.Copy(io.Discard, res.Body)
				res.Body.Close()
				c2.Close()
				<-done
			}

			sendFor("sbx_a")
			env.kept(1)
			sendFor("sbx_b")
			env.kept(2)
			if n := len(made()); n != 2 {
				t.Fatalf("two sandboxes made %d connections, want 2 (one each)", n)
			}
			// Each sandbox reuses its own kept connection next time.
			sendFor("sbx_a")
			sendFor("sbx_b")
			env.kept(2)
			if n := len(made()); n != 2 {
				t.Fatalf("second requests for each sandbox made %d connections in all, want 2", n)
			}
		})
	}
}

// A change to a sandbox's rules, credentials, trusted CA or protected values closes kept connections made before it, for
// both proxy-form requests and intercepted connections.
func TestWayEndsWhenRulesOrValuesChange(t *testing.T) {
	t.Run("proxy-form rules and values", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait = time.Minute
		made := env.countConns()
		req := "GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\nAuthorization: Bearer " + ghPlaceholder + "\r\n\r\n"

		if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
			t.Fatalf("first: %d", res.StatusCode)
		}
		env.kept(1)

		// Rules change.
		env.setRules(func(r *Rules) {
			r.Grants = []Grant{{Action: "deny", Host: "api.example.com", Methods: []string{"DELETE"}}}
		})
		if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
			t.Fatalf("after grant change: %d", res.StatusCode)
		}
		conns := made()
		if len(conns) != 2 {
			t.Fatalf("%d connections after grant change, want 2", len(conns))
		}
		closedSoon(t, conns[0])
		env.kept(1)

		// Protected values rotation (same rules, new secrets snapshot).
		env.mu.Lock()
		env.ghValue = "ghs_realValue_2"
		env.mu.Unlock()
		env.store.Invalidate(testSandbox)
		if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
			t.Fatalf("after value rotation: %d", res.StatusCode)
		}
		conns = made()
		if len(conns) != 3 {
			t.Fatalf("%d connections after value rotation, want 3", len(conns))
		}
		closedSoon(t, conns[1])
		if got, _ := env.lastSeen(); got.auth != "Bearer ghs_realValue_2" {
			t.Fatalf("destination got %+v after rotation", got)
		}
		env.kept(1)
	})

	t.Run("proxy-form upstream credentials, CA and attribution", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait = time.Minute
		up := newConnectProxy(t, env.destination)
		dial := env.proxy.Dial
		env.proxy.Dial = func(network, address string) (net.Conn, error) {
			if address == up.addr {
				return net.Dial(network, address)
			}
			return dial(network, address)
		}
		caPEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: env.destinationCA.Raw}))
		env.proxy.RootCAs = nil
		env.setRules(func(r *Rules) {
			r.Upstream = "http://" + up.addr
			r.UpstreamCACert = caPEM
			r.Headers = map[string]string{"X-Upstream-Key": "k1"}
		})
		made := env.countConns()
		req := "GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\n\r\n"

		if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
			t.Fatalf("first: %d", res.StatusCode)
		}
		env.kept(1)
		// Same credentials and CA: reuses.
		if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
			t.Fatalf("second: %d", res.StatusCode)
		}
		if len(made()) != 1 {
			t.Fatalf("%d connections with same upstream rules, want 1", len(made()))
		}
		env.kept(1)

		// Upstream credential change: closes old and opens new.
		env.setRules(func(r *Rules) { r.Headers = map[string]string{"X-Upstream-Key": "k2"} })
		if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
			t.Fatalf("after credential change: %d", res.StatusCode)
		}
		conns := made()
		if len(conns) != 2 {
			t.Fatalf("%d connections after credential change, want 2", len(conns))
		}
		closedSoon(t, conns[0])
		env.kept(1)

		// Upstream CA change (same cert with extra newline changes PEM): closes old and opens new.
		env.setRules(func(r *Rules) { r.UpstreamCACert = caPEM + "\n" })
		if res, _ := env.raw(req); res.StatusCode != http.StatusOK {
			t.Fatalf("after CA change: %d", res.StatusCode)
		}
		conns = made()
		if len(conns) != 3 {
			t.Fatalf("%d connections after CA change, want 3", len(conns))
		}
		closedSoon(t, conns[1])
		env.kept(1)
	})

	t.Run("proxy-form expiry", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait = 50 * time.Millisecond
		made := env.countConns()
		if res, _ := env.raw("GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\n\r\n"); res.StatusCode != http.StatusOK {
			t.Fatalf("status %d", res.StatusCode)
		}
		env.kept(0)
		closedSoon(t, made()[0])
	})

	t.Run("intercepted values rotation", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait = time.Minute
		made := env.countConns()
		env.ask("api.example.com", "/echo")
		env.kept(1)

		env.mu.Lock()
		env.ghValue = "ghs_realValue_2"
		env.mu.Unlock()
		env.store.Invalidate(testSandbox)
		env.ask("api.example.com", "/echo")
		conns := made()
		if len(conns) != 2 {
			t.Fatalf("%d connections after intercepted value rotation, want 2", len(conns))
		}
		closedSoon(t, conns[0])
		env.kept(1)
	})
}

// A proxy-form way isn't kept if the answer is cut off or refused, either side asks to close, or the request body
// wasn't sent in full.
func TestProxyFormWayIsNotKeptWhenIncompleteOrClosing(t *testing.T) {
	t.Run("cut off mid-answer", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait, env.proxy.lookEvery = time.Minute, 10*time.Millisecond
		made := env.countConns()
		conn, r := dial(t, env.proxy)
		_, _ = io.WriteString(conn, "GET https://api.example.com/drip HTTP/1.1\r\nHost: api.example.com\r\n\r\n")
		if _, err := http.ReadResponse(r, nil); err != nil {
			t.Fatal(err)
		}
		conn.Close()
		env.recordsAtLeast(1)
		closedSoon(t, made()[0])
		env.kept(0)
	})

	t.Run("scrub refusal", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait = time.Minute
		made := env.countConns()
		res, _ := env.raw("GET https://api.example.com/brotli HTTP/1.1\r\nHost: api.example.com\r\nAccept-Encoding: br\r\n\r\n")
		if res.StatusCode != http.StatusBadGateway || res.Header.Get(ErrorHeader) != protect.CodeUnreadableResponse {
			t.Fatalf("got %d %s", res.StatusCode, res.Header.Get(ErrorHeader))
		}
		closedSoon(t, made()[0])
		env.kept(0)
	})

	t.Run("sandbox asked to close", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait = time.Minute
		made := env.countConns()
		res, _ := env.raw("GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\nConnection: close\r\n\r\n")
		if res.StatusCode != http.StatusOK {
			t.Fatalf("status %d", res.StatusCode)
		}
		closedSoon(t, made()[0])
		env.kept(0)
	})

	t.Run("destination asked to close", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait = time.Minute
		env.mu.Lock()
		env.upload = func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Connection", "close")
			_, _ = io.WriteString(w, "bye")
		}
		env.mu.Unlock()
		made := env.countConns()
		res, body := env.raw("GET https://api.example.com/upload HTTP/1.1\r\nHost: api.example.com\r\n\r\n")
		if res.StatusCode != http.StatusOK || body != "bye" {
			t.Fatalf("got %d %q", res.StatusCode, body)
		}
		closedSoon(t, made()[0])
		env.kept(0)
	})

	t.Run("request body not sent in full", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.wayWait = time.Minute
		env.setRules(func(r *Rules) { r.Protected = false })
		env.mu.Lock()
		env.upload = func(w http.ResponseWriter, r *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			var one [1]byte
			_, _ = r.Body.Read(one[:])
			w.Header().Set("Content-Length", "5")
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = io.WriteString(w, "large")
			w.(http.Flusher).Flush()
		}
		env.mu.Unlock()
		made := env.countConns()
		conn, r := dial(t, env.proxy)
		_, _ = io.WriteString(conn, "POST https://api.example.com/upload HTTP/1.1\r\nHost: api.example.com\r\nTransfer-Encoding: chunked\r\n\r\n1\r\na\r\n")
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		res.Body.Close()
		if res.StatusCode != http.StatusRequestEntityTooLarge || string(body) != "large" {
			t.Fatalf("got %d %q", res.StatusCode, body)
		}
		// Finish sending the rest of the body after the early answer.
		_, _ = io.WriteString(conn, "1\r\nb\r\n0\r\n\r\n")
		env.recordsAtLeast(1)
		closedSoon(t, made()[0])
		env.kept(0)
	})
}

// A non-idempotent request (POST) isn't sent twice if its kept connection closes after receiving it; an idle connection
// closed before the next request is replaced cleanly.
func TestProxyFormPostIsNeverSentTwiceWhenAKeptConnectionGoes(t *testing.T) {
	env := newProtectedEnv(t)
	env.proxy.wayWait = time.Minute
	var posts atomic.Int32
	env.mu.Lock()
	env.upload = func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			posts.Add(1)
			c, _, err := w.(http.Hijacker).Hijack()
			if err == nil {
				c.Close()
			}
			return
		}
		_, _ = io.WriteString(w, "ok")
	}
	env.mu.Unlock()
	made := env.countConns()

	// Warm the kept connection.
	if res, _ := env.raw("GET https://api.example.com/upload HTTP/1.1\r\nHost: api.example.com\r\n\r\n"); res.StatusCode != http.StatusOK {
		t.Fatalf("warm: %d", res.StatusCode)
	}
	env.kept(1)

	// POST over the kept connection whose server drops after reading it: 502, sent once only.
	res, _ := env.raw("POST https://api.example.com/upload HTTP/1.1\r\nHost: api.example.com\r\nContent-Length: 4\r\n\r\ndata")
	if res.StatusCode != http.StatusBadGateway {
		t.Fatalf("POST after server close: %d, want 502", res.StatusCode)
	}
	if n := posts.Load(); n != 1 {
		t.Fatalf("server saw POST %d times, want 1", n)
	}
	env.kept(0)

	// An idle kept connection closed before the next request is replaced cleanly.
	if res, _ := env.raw("GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\n\r\n"); res.StatusCode != http.StatusOK {
		t.Fatalf("second warm: %d", res.StatusCode)
	}
	env.kept(1)
	before := len(made())
	env.closeIdle()
	closedSoon(t, made()[before-1])
	if res, _ := env.raw("POST https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\nContent-Length: 4\r\n\r\ndata"); res.StatusCode != http.StatusOK {
		t.Fatalf("POST after idle close: %d, want 200", res.StatusCode)
	}
	if len(made()) != before+1 {
		t.Fatalf("connections %d, want %d", len(made()), before+1)
	}
}

// The system's certificate pool is read once, each upstream CA pool is built once and reused, and the cache is bounded.
func TestCertPoolsReadSystemOnceCacheEachCertAndStayBounded(t *testing.T) {
	baseCA, err := NewCA("base", []string{"base.example.com"})
	if err != nil {
		t.Fatal(err)
	}
	basePool := x509.NewCertPool()
	basePool.AddCert(baseCA.Certificate())

	var loads atomic.Int32
	pools := certPools{
		loadSystem: func() *x509.CertPool {
			loads.Add(1)
			return basePool
		},
		limit: 3,
	}

	makePEM := func(name string) (*CA, string) {
		t.Helper()
		ca, err := NewCA(name, []string{name + ".example.com"})
		if err != nil {
			t.Fatal(err)
		}
		return ca, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.Certificate().Raw}))
	}

	ca1, pem1 := makePEM("up1")
	_, pem2 := makePEM("up2")
	_, pem3 := makePEM("up3")
	_, pem4 := makePEM("up4")

	p1 := pools.with(pem1)
	if p1Again := pools.with(pem1); p1Again != p1 {
		t.Fatal("same certificate built a second pool")
	}
	p2 := pools.with(pem2)
	if p2 == p1 {
		t.Fatal("different certificates shared a pool")
	}
	if loads.Load() != 1 {
		t.Fatalf("system pool loaded %d times, want 1", loads.Load())
	}

	// Verify p1 trusts both the base system CA and ca1, and not ca2.
	leaf1, err := ca1.Leaf("up1.example.com")
	if err != nil {
		t.Fatal(err)
	}
	cert1, err := x509.ParseCertificate(leaf1.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cert1.Verify(x509.VerifyOptions{DNSName: "up1.example.com", Roots: p1}); err != nil {
		t.Fatalf("p1 didn't verify ca1's leaf: %v", err)
	}
	if _, err := cert1.Verify(x509.VerifyOptions{DNSName: "up1.example.com", Roots: p2}); err == nil {
		t.Fatal("p2 verified ca1's leaf")
	}
	baseLeaf, err := baseCA.Leaf("base.example.com")
	if err != nil {
		t.Fatal(err)
	}
	baseCert, err := x509.ParseCertificate(baseLeaf.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	if _, err := baseCert.Verify(x509.VerifyOptions{DNSName: "base.example.com", Roots: p1}); err != nil {
		t.Fatalf("p1 lost the system roots: %v", err)
	}

	// Fill past limit=3: pem1 was touched before pem2, so touching pem1 makes pem2 the least-recently-used entry.
	_ = pools.with(pem1)
	_ = pools.with(pem3)
	_ = pools.with(pem4)
	if len(pools.entries) != 3 {
		t.Fatalf("%d cached pools, want 3", len(pools.entries))
	}
	if pools.with(pem1) != p1 {
		t.Fatal("recently used pool was evicted")
	}
	if pools.with(pem2) == p2 {
		t.Fatal("least-recently-used pool wasn't evicted past limit")
	}
	if loads.Load() != 1 {
		t.Fatalf("system pool loaded %d times after eviction, want 1", loads.Load())
	}
}

// Where a rule, credentials or protected-values identity is missing, way.sameRules fails closed and treats the rules
// as changed, closing any kept way rather than reusing it.
func TestMissingRulesIdentityFailsClosed(t *testing.T) {
	target := wayTarget("https", "api.example.com", 443)
	stamped := Rules{SandboxID: "sbx_1"}.Stamped()
	unstamped := Rules{SandboxID: "sbx_1"}

	for name, tc := range map[string]struct {
		kept, asked Rules
		keptVal     uint64
		askedVal    uint64
	}{
		"both unstamped":             {kept: unstamped, asked: unstamped},
		"kept unstamped":             {kept: unstamped, asked: stamped},
		"asked unstamped":            {kept: stamped, asked: unstamped},
		"missing credentials id":     {kept: Rules{SandboxID: "sbx_1", UpstreamCredentials: true, credsID: 1}.Stamped(), asked: Rules{SandboxID: "sbx_1", UpstreamCredentials: true}.Stamped()},
		"missing protected value id": {kept: Rules{SandboxID: "sbx_1", Protected: true}.Stamped(), asked: Rules{SandboxID: "sbx_1", Protected: true}.Stamped(), keptVal: 0, askedVal: 0},
	} {
		t.Run(name, func(t *testing.T) {
			var k ways
			w := &way{rules: tc.kept, values: tc.keptVal, target: target, tr: &http.Transport{}}
			k.keep(w, time.Minute)
			if k.take(tc.asked, tc.askedVal, "", target) != nil {
				t.Fatal("reused a way with a missing identity")
			}
			if k.n != 0 {
				t.Fatalf("%d ways still kept, want 0 (closed)", k.n)
			}
		})
	}
}

// Rotating fetched upstream credentials (UpstreamCredentials) closes kept connections and opens a new one before the
// next request, even when Protected is off (so values.ID() is 0).
func TestWayEndsWhenFetchedUpstreamCredentialsRotate(t *testing.T) {
	for _, protected := range []bool{false, true} {
		name := "protected=off"
		if protected {
			name = "protected=on"
		}
		t.Run(name, func(t *testing.T) {
			env := newProtectedEnv(t)
			env.proxy.wayWait = time.Minute
			up := newConnectProxy(t, env.destination)
			dial := env.proxy.Dial
			env.proxy.Dial = func(network, address string) (net.Conn, error) {
				if address == up.addr {
					return net.Dial(network, address)
				}
				return dial(network, address)
			}
			upURL := "http://" + up.addr
			var key atomic.Value
			key.Store("cred-1")
			var ver atomic.Int64
			env.store = protect.NewStore(func(context.Context, string) (protect.Table, error) {
				return protect.Table{
					Version: ver.Add(1),
					Entries: []protect.Entry{{Placeholder: ghPlaceholder, Name: "GITHUB_TOKEN", Value: "ghs_realValue_1", Bindings: []protect.Binding{{Host: "api.example.com"}}}},
					Upstream: &protect.Upstream{
						URL:            upURL,
						Headers:        map[string]string{"X-Upstream-Key": key.Load().(string)},
						AttributionKey: "sig-" + key.Load().(string),
					},
				}, nil
			})
			env.proxy.Secrets = env.store
			env.setRules(func(r *Rules) {
				r.Protected = protected
				r.Upstream = upURL
				r.UpstreamCredentials = true
				if !protected {
					r.Grants = []Grant{{Action: "allow", Host: "api.example.com", Methods: []string{"GET"}}}
				}
			})
			made := env.countConns()
			env.ask("api.example.com", "/echo")
			env.kept(1)
			// Same credentials: reuses the kept connection.
			env.ask("api.example.com", "/echo")
			env.kept(1)
			if n := len(made()); n != 1 {
				t.Fatalf("same fetched credentials made %d connections, want 1", n)
			}
			// Rotate credentials in the store: old connection closes and a new one opens.
			key.Store("cred-2")
			env.store.Invalidate(testSandbox)
			env.ask("api.example.com", "/echo")
			conns := made()
			if len(conns) != 2 {
				t.Fatalf("after credential rotation, %d connections made, want 2", len(conns))
			}
			closedSoon(t, conns[0])
			env.kept(1)
		})
	}
}
