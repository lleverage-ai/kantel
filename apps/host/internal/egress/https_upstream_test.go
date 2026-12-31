package egress

import (
	"bufio"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// upstreamName is the host of the test's https:// upstream, which its certificate must name.
const upstreamName = "proxy.example.com"

// httpsUpstream is an account's upstream proxy: it answers a CONNECT by tunnelling to target, and any other request
// itself. seen is each request it could read, with the key it carried; wire is every byte its port was sent.
type httpsUpstream struct {
	srv    *httptest.Server
	target string
	wire   *lockedBuffer
	mu     sync.Mutex
	seen   []string
}

func (u *httpsUpstream) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	u.mu.Lock()
	u.seen = append(u.seen, r.Method+" key="+r.Header.Get("X-Upstream-Key"))
	u.mu.Unlock()
	if r.Method != http.MethodConnect {
		fmt.Fprintf(w, "forwarded %s", r.RequestURI)
		return
	}
	up, err := net.Dial("tcp", u.target)
	if err != nil {
		w.WriteHeader(http.StatusBadGateway)
		return
	}
	defer up.Close()
	conn, rw, err := w.(http.Hijacker).Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection established\r\n\r\n")
	go func() { _, _ = io.Copy(conn, up) }()
	_, _ = io.Copy(up, rw)
}

func (u *httpsUpstream) requests() []string {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]string(nil), u.seen...)
}

// wireListener keeps what its connections are sent, before any TLS.
type wireListener struct {
	net.Listener
	wire *lockedBuffer
}

type wireConn struct {
	net.Conn
	wire *lockedBuffer
}

func (l wireListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	return &wireConn{c, l.wire}, nil
}

func (c *wireConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	_, _ = c.wire.Write(b[:n])
	return n, err
}

// throughHTTPSUpstream is a protected sandbox whose upstream is https://proxy.example.com:3129, served with a certificate
// for certName from a CA the proxy trusts (or not, when trusted is false), or in plain HTTP when certName is empty.
func throughHTTPSUpstream(t *testing.T, certName string, trusted bool) (*protectedEnv, *httpsUpstream) {
	t.Helper()
	env := newProtectedEnv(t)
	real := env.proxy.Dial
	c, err := real("tcp", "api.example.com:443")
	if err != nil {
		t.Fatal(err)
	}
	up := &httpsUpstream{target: c.RemoteAddr().String(), wire: &lockedBuffer{}}
	c.Close()
	up.srv = httptest.NewUnstartedServer(up)
	up.srv.Listener = wireListener{up.srv.Listener, up.wire}
	if certName == "" {
		up.srv.Start()
	} else {
		ca, err := NewCA("proxy", []string{certName})
		if err != nil {
			t.Fatal(err)
		}
		if trusted {
			env.proxy.RootCAs.AddCert(ca.Certificate())
		}
		leaf, err := ca.Leaf(certName)
		if err != nil {
			t.Fatal(err)
		}
		up.srv.TLS = &tls.Config{Certificates: []tls.Certificate{*leaf}}
		up.srv.StartTLS()
	}
	t.Cleanup(up.srv.Close)
	addr := up.srv.Listener.Addr().String()
	env.proxy.Dial = func(network, address string) (net.Conn, error) {
		if address == upstreamName+":3129" || address == upstreamName+":443" {
			return net.Dial(network, addr)
		}
		t.Errorf("the proxy went past the upstream, to %s", address)
		return nil, ErrDestination
	}
	env.setRules(func(r *Rules) {
		r.Upstream = "https://" + upstreamName + ":3129"
		r.Headers = map[string]string{"X-Upstream-Key": "s3cret"}
	})
	return env, up
}

// upgrade asks for a WebSocket on c, a connection to the destination however it was made, and has one message echoed,
// once it has been quiet for a while.
func upgrade(t *testing.T, c net.Conn, host string, quiet time.Duration) error {
	t.Helper()
	_ = c.SetDeadline(time.Now().Add(10 * time.Second))
	fmt.Fprintf(c, "GET /ws HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n", host)
	r := bufio.NewReader(c)
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		return err
	}
	if res.StatusCode != http.StatusSwitchingProtocols {
		body, _ := io.ReadAll(res.Body)
		return fmt.Errorf("%d %s", res.StatusCode, body)
	}
	time.Sleep(quiet)
	if err := writeFrame(c, 1, []byte("hello"), true); err != nil {
		return err
	}
	if _, payload, err := readFrame(r); err != nil || string(payload) != "got:hello" {
		return fmt.Errorf("echoed %q: %w", payload, err)
	}
	return nil
}

// waysUpstream are the ways a sandbox's traffic reaches its upstream, each answering what its client was told.
var waysUpstream = map[string]func(t *testing.T, env *protectedEnv) error{
	"a forwarded request": func(t *testing.T, env *protectedEnv) error {
		return ok(env.raw("GET http://plain.example.com/ HTTP/1.1\r\nHost: plain.example.com\r\n\r\n"))
	},
	"a protected https:// request": func(t *testing.T, env *protectedEnv) error {
		return ok(env.raw("GET https://api.example.com/echo HTTP/1.1\r\nHost: api.example.com\r\n\r\n"))
	},
	"a tunnel": func(t *testing.T, env *protectedEnv) error {
		status, _ := env.connectStatus("plain.example.com:443")
		if status != http.StatusOK {
			return fmt.Errorf("%d", status)
		}
		return nil
	},
	"an intercepted request": func(t *testing.T, env *protectedEnv) error {
		return ok(env.openIntercepted("api.example.com").send("GET /echo HTTP/1.1\r\nHost: api.example.com\r\n\r\n"))
	},
	"an intercepted WebSocket": func(t *testing.T, env *protectedEnv) error {
		return upgrade(t, env.openIntercepted("api.example.com").c, "api.example.com", 0)
	},
	"a proxy check": func(t *testing.T, env *protectedEnv) error {
		return ok(env.openIntercepted("api.example.com").send("GET / HTTP/1.1\r\nHost: api.example.com\r\n" + CheckHeader + ": " + ghPlaceholder + "\r\n\r\n"))
	},
}

func ok(res *http.Response, body string) error {
	if res.StatusCode >= 300 {
		return fmt.Errorf("%d %s", res.StatusCode, body)
	}
	return nil
}

// Every way out to an https:// upstream is in TLS: the upstream gets its key, and none of it is on the wire.
func TestAnHTTPSUpstreamIsSpokenToInTLS(t *testing.T) {
	for name, send := range waysUpstream {
		t.Run(name, func(t *testing.T) {
			env, up := throughHTTPSUpstream(t, upstreamName, true)
			if err := send(t, env); err != nil {
				t.Fatal(err)
			}
			if got := up.requests(); len(got) != 1 || !strings.HasSuffix(got[0], " key=s3cret") {
				t.Fatalf("the upstream got %q", got)
			}
			clearText(t, up)
		})
	}
}

func clearText(t *testing.T, up *httpsUpstream) {
	t.Helper()
	for _, text := range []string{"s3cret", "CONNECT", "HTTP/1.1", "Kantel-Sandbox"} {
		if strings.Contains(up.wire.String(), text) {
			t.Errorf("%q went to the upstream in clear text", text)
		}
	}
}

// An https:// upstream whose certificate doesn't check, or that doesn't speak TLS, is sent nothing: the caller is
// told whose failure it was, and so is the egress log.
func TestAnHTTPSUpstreamThatDoesNotCheckIsAFailure(t *testing.T) {
	for _, up := range []struct {
		name, certName string
		trusted        bool
		why            string
	}{
		{"a certificate for another name", "other-proxy.example.com", true, "its TLS certificate isn't valid for it"},
		{"a certificate from an unknown authority", upstreamName, false, "its TLS certificate isn't valid for it"},
		{"plain HTTP", "", true, "the TLS handshake failed"},
	} {
		for name, send := range waysUpstream {
			t.Run(up.name+"/"+name, func(t *testing.T) {
				env, upstream := throughHTTPSUpstream(t, up.certName, up.trusted)
				err := send(t, env)
				if err == nil || !strings.HasPrefix(err.Error(), "502") {
					t.Fatalf("answered %v, want a 502", err)
				}
				want := "the upstream proxy can't be reached: " + up.why
				rec := env.recordsAtLeast(1)[0]
				if !strings.Contains(rec.Reason, want) || rec.Code != CodeUpstream || rec.Status != http.StatusBadGateway {
					t.Errorf("recorded %+v, want %q", rec, want)
				}
				if got := upstream.requests(); len(got) != 0 {
					t.Errorf("the upstream was sent %q", got)
				}
				clearText(t, upstream)
			})
		}
	}
}

// What a tunnel through an https:// upstream carries is the sandbox's own business: HTTP/2 and WebSockets pass.
func TestATunnelThroughAnHTTPSUpstreamCarriesAnything(t *testing.T) {
	env, up := throughHTTPSUpstream(t, upstreamName, true)
	proxyURL, _ := url.Parse("http://" + env.proxy.Addr().String())
	h2 := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, r.Proto) }))
	h2.EnableHTTP2 = true
	h2.StartTLS()
	defer h2.Close()
	webSockets := up.target
	up.target = h2.Listener.Addr().String()
	insecure := &tls.Config{InsecureSkipVerify: true}
	tr := &http.Transport{Proxy: http.ProxyURL(proxyURL), TLSClientConfig: insecure, ForceAttemptHTTP2: true}
	defer tr.CloseIdleConnections()
	res, err := (&http.Client{Transport: tr, Timeout: 10 * time.Second}).Get("https://plain.example.com/")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if body, _ := io.ReadAll(res.Body); string(body) != "HTTP/2.0" {
		t.Fatalf("the destination was asked in %q", body)
	}

	up.target = webSockets
	conn, r := dial(t, env.proxy)
	io.WriteString(conn, "CONNECT plain.example.com:443 HTTP/1.1\r\nHost: plain.example.com:443\r\n\r\n")
	if res, err := http.ReadResponse(r, &http.Request{Method: http.MethodConnect}); err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("CONNECT: %v %v", res, err)
	}
	if err := upgrade(t, tls.Client(conn, &tls.Config{ServerName: "api.example.com", InsecureSkipVerify: true}), "plain.example.com", 0); err != nil {
		t.Fatal(err)
	}
}

// The requests of one intercepted connection share one tunnel, as they do through an http:// upstream. With no port in
// its URL, the upstream is on HTTPS's own.
func TestAnInterceptedConnectionReusesItsTunnelThroughAnHTTPSUpstream(t *testing.T) {
	env, up := throughHTTPSUpstream(t, upstreamName, true)
	env.setRules(func(r *Rules) { r.Upstream = "https://" + upstreamName })
	ic := env.openIntercepted("api.example.com")
	for range 3 {
		if err := ok(ic.send("GET /echo HTTP/1.1\r\nHost: api.example.com\r\n\r\n")); err != nil {
			t.Fatal(err)
		}
	}
	if got := up.requests(); len(got) != 1 {
		t.Fatalf("three requests opened %q", got)
	}
}
