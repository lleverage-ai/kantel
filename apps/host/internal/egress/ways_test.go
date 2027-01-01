package egress

import (
	"fmt"
	"io"
	"net"
	"net/http"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"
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
	full := Rules{SandboxID: "sbx_1", Upstream: "http://upstream.example.com:3128", Headers: map[string]string{"X-Key": "1"}}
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
		var k ways
		k.keep(&way{rules: full, attribution: "a", target: "api.example.com:443", tr: &http.Transport{}}, time.Minute)
		if k.take(changed, "a", "api.example.com:443") != nil {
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
		rules := Rules{SandboxID: "sbx_1", Upstream: upstream}
		w := &way{rules: rules, attribution: "call-1", target: "api.example.com:443", tr: &http.Transport{}}
		k.keep(w, time.Minute)
		if got := k.take(rules, "call-2", w.target); (got != nil) != shared {
			t.Errorf("upstream %q: taken for another claim: %v, want %v", upstream, got != nil, shared)
		}
		if got := k.take(rules, "call-1", w.target); (got != nil) != !shared {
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
	for i := range 2 * waysOfAll {
		for range waysOfOne + 1 {
			k.keep(&way{rules: Rules{SandboxID: fmt.Sprintf("sbx_%d", i)}, tr: &http.Transport{}}, time.Minute)
		}
	}
	if k.n != waysOfAll || len(k.of) != waysOfAll/waysOfOne || len(k.of["sbx_0"]) != waysOfOne {
		t.Fatalf("%d kept, of %d sandboxes, %d of the first", k.n, len(k.of), len(k.of["sbx_0"]))
	}
	for i := range waysOfAll / waysOfOne {
		for range waysOfOne {
			if k.take(Rules{SandboxID: fmt.Sprintf("sbx_%d", i)}, "", "") == nil {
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
