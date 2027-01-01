package egress

import (
	"bufio"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
)

// upstream is a stand-in for Kantel's vault proxy or Mehen: it records what each request carried.
type upstream struct {
	l    net.Listener
	mu   sync.Mutex
	seen []http.Header
	urls []string
}

func newUpstream(t *testing.T) *upstream {
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	u := &upstream{l: l}
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go u.serve(conn)
		}
	}()
	t.Cleanup(func() { l.Close() })
	return u
}

func (u *upstream) serve(conn net.Conn) {
	defer conn.Close()
	r := bufio.NewReader(conn)
	for {
		req, err := http.ReadRequest(r)
		if err != nil {
			return
		}
		u.mu.Lock()
		u.seen = append(u.seen, req.Header.Clone())
		u.urls = append(u.urls, req.Method+" "+req.RequestURI)
		u.mu.Unlock()
		if req.Method == http.MethodConnect {
			io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
			io.Copy(conn, r) // echo the tunnel
			return
		}
		io.Copy(io.Discard, req.Body)
		body := "hello from " + req.URL.Host
		fmt.Fprintf(conn, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
	}
}

func (u *upstream) last() (http.Header, string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if len(u.seen) == 0 {
		return nil, ""
	}
	return u.seen[len(u.seen)-1], u.urls[len(u.urls)-1]
}

func (u *upstream) count() int {
	u.mu.Lock()
	defer u.mu.Unlock()
	return len(u.seen)
}

func startProxy(t *testing.T, rules map[netip.Addr]Rules) *Proxy {
	p := New(slog.New(slog.NewTextHandler(io.Discard, nil)))
	// The stand-in upstream listens on loopback, which the proxy refuses unless an operator allows it.
	p.Destinations.Allow = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
	p.Resolve = func(a netip.Addr) (Rules, bool) {
		r, ok := rules[a]
		return r, ok
	}
	if err := p.Listen("127.0.0.1:0"); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	return p
}

func dial(t *testing.T, p *Proxy) (net.Conn, *bufio.Reader) {
	conn, err := net.Dial("tcp", p.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))
	return conn, bufio.NewReader(conn)
}

var loopback = netip.MustParseAddr("127.0.0.1")

func TestAttributionComesFromTheHostNotTheSandbox(t *testing.T) {
	up := newUpstream(t)
	p := startProxy(t, map[netip.Addr]Rules{loopback: {
		SandboxID: "sbx_1", Account: "acct_1", Mode: "proxy", Upstream: "http://" + up.l.Addr().String(), Token: "tok-secret", AttributionKey: "k1",
	}})
	conn, r := dial(t, p)
	// The sandbox tries to pass as another sandbox and sends its own label in its proxy URL's user name.
	fmt.Fprintf(conn, "GET http://api.example.com/v1 HTTP/1.1\r\nHost: api.example.com\r\nKantel-Sandbox: sbx_other\r\nKantel-Account: acct_other\r\nProxy-Authorization: Basic %s\r\n\r\n",
		base64.StdEncoding.EncodeToString([]byte("sandbox-call_42:x")))
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != 200 || string(body) != "hello from api.example.com" {
		t.Fatalf("got %d %q", res.StatusCode, body)
	}
	h, _ := up.last()
	if got := h.Get("Kantel-Sandbox"); got != "sbx_1" {
		t.Fatalf("Kantel-Sandbox %q: the sandbox's own header got through", got)
	}
	if got := h.Get("Kantel-Account"); got != "acct_1" {
		t.Fatalf("Kantel-Account %q", got)
	}
	if got := h.Get("Proxy-Authorization"); got != "Basic "+base64.StdEncoding.EncodeToString([]byte("sbx:tok-secret")) {
		t.Fatalf("Proxy-Authorization %q: want the host's token for the sandbox", got)
	}
	if got := h.Get("Kantel-Attribution"); got != "claimed; call_42" {
		t.Fatalf("Kantel-Attribution %q", got)
	}
	if !Verify("k1", h, time.Minute, time.Now()) {
		t.Fatal("signature doesn't verify")
	}
	if Verify("other-key", h, time.Minute, time.Now()) {
		t.Fatal("signature verifies with the wrong key")
	}
}

func TestConnectThroughUpstreamCarriesIdentity(t *testing.T) {
	up := newUpstream(t)
	p := startProxy(t, map[netip.Addr]Rules{loopback: {SandboxID: "sbx_2", Mode: "proxy", Upstream: "http://" + up.l.Addr().String(), Token: "t2"}})
	conn, r := dial(t, p)
	io.WriteString(conn, "CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n")
	res, err := http.ReadResponse(r, &http.Request{Method: http.MethodConnect})
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("CONNECT: %v %v", res, err)
	}
	io.WriteString(conn, "ping")
	buf := make([]byte, 4)
	if _, err := io.ReadFull(r, buf); err != nil || string(buf) != "ping" {
		t.Fatalf("tunnel: %q %v", buf, err)
	}
	h, line := up.last()
	if line != "CONNECT github.com:443" || h.Get("Kantel-Sandbox") != "sbx_2" || !strings.HasPrefix(h.Get("Proxy-Authorization"), "Basic ") {
		t.Fatalf("upstream saw %q %v", line, h)
	}
}

func TestRulesAndUnknownSources(t *testing.T) {
	up := newUpstream(t)
	rules := Rules{SandboxID: "sbx_3", Mode: "proxy", Upstream: "http://" + up.l.Addr().String(), Allow: []string{"*.example.com"}, Deny: []string{"bad.example.com"}, DefaultDeny: true}
	for _, c := range []struct {
		host   string
		status int
	}{{"ok.example.com", 200}, {"bad.example.com", 403}, {"elsewhere.org", 403}} {
		p := startProxy(t, map[netip.Addr]Rules{loopback: rules})
		conn, r := dial(t, p)
		fmt.Fprintf(conn, "GET http://%s/ HTTP/1.1\r\nHost: %s\r\n\r\n", c.host, c.host)
		res, err := http.ReadResponse(r, nil)
		if err != nil || res.StatusCode != c.status {
			t.Fatalf("%s: got %v %v, want %d", c.host, res, err, c.status)
		}
	}
	// A source the host doesn't know (not a sandbox's device) gets nothing.
	p := startProxy(t, map[netip.Addr]Rules{})
	conn, r := dial(t, p)
	io.WriteString(conn, "GET http://ok.example.com/ HTTP/1.1\r\nHost: ok.example.com\r\n\r\n")
	if res, err := http.ReadResponse(r, nil); err != nil || res.StatusCode != 403 {
		t.Fatalf("unknown source: %v %v", res, err)
	}
}

// A name the rules would judge as one host and Go's client would dial as another (its IDNA form) is refused, whether
// it comes in a proxy-form request or a CONNECT, and nothing is dialled for it (LLE-17617, CVE-2026-39821).
func TestNonASCIIHostsAreRefused(t *testing.T) {
	rules := Rules{SandboxID: "sbx_idn", Mode: "proxy", Allow: []string{"*.example.com"}, Deny: []string{"bad.example.com"}, DefaultDeny: true}
	for _, host := range []string{
		"\uff42ad.example.com",        // fullwidth b: UTS 46 maps it to bad.example.com
		"b\u00adad.example.com",       // a soft hyphen, which UTS 46 drops
		"\u00fc.xn--bad-.example.com", // CVE-2026-39821: Go before 1.26.6 dials xn--tda.bad.example.com
	} {
		for _, connect := range []bool{false, true} {
			p := startProxy(t, map[netip.Addr]Rules{loopback: rules})
			var mu sync.Mutex
			var dialed []string
			p.Dial = func(network, address string) (net.Conn, error) {
				mu.Lock()
				dialed = append(dialed, address)
				mu.Unlock()
				return nil, fmt.Errorf("no dialling in this test")
			}
			conn, r := dial(t, p)
			method := http.MethodGet
			if connect {
				method = http.MethodConnect
				fmt.Fprintf(conn, "CONNECT %s:443 HTTP/1.1\r\nHost: %s:443\r\n\r\n", host, host)
			} else {
				fmt.Fprintf(conn, "GET http://%s/ HTTP/1.1\r\nHost: %s\r\n\r\n", host, host)
			}
			res, err := http.ReadResponse(r, &http.Request{Method: method})
			if err != nil || res.StatusCode != http.StatusBadRequest {
				t.Fatalf("%s %q: got %v %v, want 400", method, host, res, err)
			}
			mu.Lock()
			if len(dialed) != 0 {
				t.Fatalf("%s %q: dialled %q", method, host, dialed)
			}
			mu.Unlock()
		}
	}
	// The ASCII names are judged as before: the xn-- form of an allowed name goes on, the denied name doesn't.
	for _, c := range []struct {
		host   string
		status int
	}{{"xn--ad-ez3n.example.com", http.StatusBadGateway}, {"bad.example.com", http.StatusForbidden}} {
		p := startProxy(t, map[netip.Addr]Rules{loopback: rules})
		p.Dial = func(string, string) (net.Conn, error) { return nil, fmt.Errorf("no dialling in this test") }
		conn, r := dial(t, p)
		fmt.Fprintf(conn, "GET http://%s/ HTTP/1.1\r\nHost: %s\r\n\r\n", c.host, c.host)
		if res, err := http.ReadResponse(r, nil); err != nil || res.StatusCode != c.status {
			t.Fatalf("%s: got %v %v, want %d", c.host, res, err, c.status)
		}
	}
}

func TestKeepAliveCantSlipPastTheRules(t *testing.T) {
	up := newUpstream(t)
	p := startProxy(t, map[netip.Addr]Rules{loopback: {SandboxID: "sbx_4", Mode: "proxy", Upstream: "http://" + up.l.Addr().String(), Allow: []string{"ok.example.com"}, DefaultDeny: true}})
	conn, r := dial(t, p)
	// Two requests in one write: the second is to a host the rules refuse.
	io.WriteString(conn, "GET http://ok.example.com/ HTTP/1.1\r\nHost: ok.example.com\r\n\r\nGET http://evil.org/ HTTP/1.1\r\nHost: evil.org\r\n\r\n")
	res, err := http.ReadResponse(r, nil)
	if err != nil || res.StatusCode != 200 {
		t.Fatalf("first: %v %v", res, err)
	}
	io.ReadAll(res.Body)
	if _, err := http.ReadResponse(r, nil); err == nil {
		t.Fatal("a second request on the connection was answered")
	}
	time.Sleep(50 * time.Millisecond)
	if n := up.count(); n != 1 {
		t.Fatalf("upstream saw %d requests, want 1", n)
	}
}

// An account's upstream headers go on, but never over the host's own Kantel-* identity.
func TestUpstreamHeadersCantSpoofIdentity(t *testing.T) {
	h := Headers(Rules{SandboxID: "sbx_1", Account: "acct_1", Headers: map[string]string{"X-Mehen-Key": "k", "kantel-sandbox": "sbx_evil"}}, "", time.Unix(0, 0))
	if h.Get("X-Mehen-Key") != "k" {
		t.Errorf("X-Mehen-Key = %q", h.Get("X-Mehen-Key"))
	}
	if h.Get("Kantel-Sandbox") != "sbx_1" || len(h.Values("Kantel-Sandbox")) != 1 {
		t.Errorf("Kantel-Sandbox = %v", h.Values("Kantel-Sandbox"))
	}
}

// A user and password in the upstream's URL are sent it on every way out, as Proxy-Authorization, but a header that
// says otherwise is what the account chose.
func TestCredentialsInTheUpstreamsURL(t *testing.T) {
	up := newUpstream(t)
	for _, c := range []struct {
		userinfo string
		headers  map[string]string
		want     string
	}{
		{"team:p%40ss@", nil, "Basic dGVhbTpwQHNz"},
		{"team:p%40ss@", map[string]string{"proxy-authorization": "Bearer t"}, "Bearer t"},
		{"@", nil, ""},
	} {
		p := startProxy(t, map[netip.Addr]Rules{loopback: {SandboxID: "sbx_1", Mode: "proxy", Upstream: "http://" + c.userinfo + up.l.Addr().String(), Headers: c.headers}})
		for _, request := range []string{
			"GET http://example.com/ HTTP/1.1\r\nHost: example.com\r\n\r\n",
			"CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n",
		} {
			conn, r := dial(t, p)
			io.WriteString(conn, request)
			if _, err := http.ReadResponse(r, nil); err != nil {
				t.Fatal(err)
			}
			if h, _ := up.last(); h.Get("Proxy-Authorization") != c.want {
				t.Errorf("%s with %v sent %q, want %q", c.userinfo, c.headers, h.Get("Proxy-Authorization"), c.want)
			}
			conn.Close()
		}
	}
}

// Credentials that are fetched go to the upstream they are for, signed; while they can't be had, what the rules allow is
// refused, never sent on without them or straight out, and what they deny is refused as ever.
func TestUpstreamCredentialsAreFetched(t *testing.T) {
	up := newUpstream(t)
	url := "http://" + up.l.Addr().String()
	p := startProxy(t, map[netip.Addr]Rules{loopback: {
		SandboxID: "sbx_1", Account: "acct_1", Mode: "proxy", Upstream: url, UpstreamCredentials: true, Deny: []string{"denied.example.com"},
	}})
	var answer atomic.Pointer[protect.Upstream]
	p.Secrets = protect.NewStore(func(context.Context, string) (protect.Table, error) {
		if held := answer.Load(); held != nil {
			return protect.Table{Upstream: held}, nil
		}
		return protect.Table{}, errors.New("not connected")
	})
	send := func(request string) *http.Response {
		t.Helper()
		conn, r := dial(t, p)
		io.WriteString(conn, request)
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	plain := "GET http://api.example.com/v1 HTTP/1.1\r\nHost: api.example.com\r\n\r\n"
	tunnel := "CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n"
	refused := func(when string) {
		t.Helper()
		for _, request := range []string{plain, tunnel} {
			if res := send(request); res.StatusCode != http.StatusServiceUnavailable || res.Header.Get(EgressHeader) != "error" {
				t.Fatalf("%s, %q was answered %d", when, request, res.StatusCode)
			}
		}
		if res := send("GET http://denied.example.com/ HTTP/1.1\r\nHost: denied.example.com\r\n\r\n"); res.StatusCode != http.StatusForbidden {
			t.Fatalf("%s, a denied host was answered %d", when, res.StatusCode)
		}
		if up.count() != 0 {
			t.Fatalf("%s, the upstream was reached", when)
		}
	}
	refused("not connected")
	answer.Store(&protect.Upstream{URL: "http://another.example:3128", Headers: map[string]string{"X-Key": "another's"}})
	refused("with another upstream's credentials")

	answer.Store(&protect.Upstream{URL: url, Headers: map[string]string{"X-Key": "s3cret"}, AttributionKey: "k1"})
	for _, request := range []string{plain, tunnel} {
		if res := send(request); res.StatusCode != http.StatusOK {
			t.Fatalf("%q was answered %d", request, res.StatusCode)
		}
		if h, _ := up.last(); h.Get("X-Key") != "s3cret" || !Verify("k1", h, time.Minute, time.Now()) {
			t.Fatalf("the upstream was sent %v for %q", h, request)
		}
	}
}

// Allowed requests go to Debug only, while refusals by the proxy itself and proxy errors stay at Info without logging
// any request path or query at the default level.
func TestRecordLoggingLevelsAndNoPathsAtDefaultLevel(t *testing.T) {
	t.Run("default Info level", func(t *testing.T) {
		env := newProtectedEnv(t, Grant{Action: "deny", Host: "api.example.com", Methods: []string{"DELETE"}, Paths: []string{"/secret/**"}})

		// 1. Allowed request with path and query: nothing logged at Info.
		res, _ := env.do(newRequest(t, http.MethodGet, "https://api.example.com/private/item?token="+ghPlaceholder, ""))
		if res.StatusCode != http.StatusOK {
			t.Fatalf("allowed request: %d", res.StatusCode)
		}
		env.recordsAtLeast(1)
		if got := env.log.String(); got != "" {
			t.Fatalf("allowed request logged at Info level: %q", got)
		}

		// 2. Refusal by grant on a path: logged at Info, without the path or query.
		res, _ = env.do(newRequest(t, http.MethodDelete, "https://api.example.com/secret/project-42?token=abc", ""))
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("denied request: %d", res.StatusCode)
		}
		env.recordsAtLeast(2)

		// 3. Refusal for unbound placeholder on a path: logged at Info, without the path or query.
		req := newRequest(t, http.MethodGet, "https://other.example.com/private-path/99?k=v", "")
		req.Header.Set("Authorization", "Bearer "+ghPlaceholder)
		res, _ = env.do(req)
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("unbound placeholder: %d", res.StatusCode)
		}
		env.recordsAtLeast(3)

		// 4. Proxy error (destination unreachable) on a path: logged at Info, without the path or query.
		env.setRules(func(r *Rules) {
			r.Protected = false
			r.Grants = nil
		})
		res, _ = env.raw("GET http://unreachable.invalid/err-secret-path?q=1 HTTP/1.1\r\nHost: unreachable.invalid\r\n\r\n")
		if res.StatusCode != http.StatusForbidden {
			t.Fatalf("unreachable destination: %d", res.StatusCode)
		}
		env.recordsAtLeast(4)

		logged := env.log.String()
		if strings.Count(logged, "level=INFO msg=egress") != 3 {
			t.Fatalf("expected 3 Info lines for refusals/errors, got:\n%s", logged)
		}
		for _, forbidden := range []string{"path=", "/private/item", "/secret/project-42", "/private-path/99", "/err-secret-path", "token=", "k=v", "q=1", "ghs_realValue_1"} {
			if strings.Contains(logged, forbidden) {
				t.Errorf("default Info log leaked %q:\n%s", forbidden, logged)
			}
		}
	})

	t.Run("Debug level logs allowed requests with path and no query or values", func(t *testing.T) {
		env := newProtectedEnv(t)
		env.proxy.log = slog.New(slog.NewTextHandler(env.log, &slog.HandlerOptions{Level: slog.LevelDebug}))

		req := newRequest(t, http.MethodPost, "https://api.example.com/echo?token="+ghPlaceholder, "token="+ghPlaceholder)
		req.Header.Set("Authorization", "Bearer "+ghPlaceholder)
		res, _ := env.do(req)
		if res.StatusCode != http.StatusOK {
			t.Fatalf("allowed request: %d", res.StatusCode)
		}
		env.recordsAtLeast(1)

		logged := env.log.String()
		if !strings.Contains(logged, "level=DEBUG msg=egress") || !strings.Contains(logged, "path=/echo") {
			t.Fatalf("Debug log missing expected entry:\n%s", logged)
		}
		if strings.Contains(logged, "token=") {
			t.Errorf("Debug log holds a query:\n%s", logged)
		}
		env.noValues("debug log", logged)
	})
}
