package egress

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"testing"
	"time"
)

// testWait is the proxy's waits in these tests, and testQuiet how long a stream they mustn't end stays quiet.
const (
	testWait  = 300 * time.Millisecond
	testQuiet = 3 * testWait
)

// drip begins an answer, and ends it once it has been quiet for testQuiet, as a slow download or server-sent events.
func drip(w http.ResponseWriter) {
	_, _ = io.WriteString(w, "first ")
	w.(http.Flusher).Flush()
	time.Sleep(testQuiet)
	_, _ = io.WriteString(w, "last")
}

// tunnelling, as a waitingEnv's upstream, is one that tunnels to its real destination.
const tunnelling = "tunnelling"

// waitingEnv is a protected sandbox whose proxy waits testWait, with plain.example.com at the address plain, and its
// upstream, when one is given, at that address.
func waitingEnv(t *testing.T, plain, upstream string) *protectedEnv {
	t.Helper()
	env := newProtectedEnv(t)
	env.proxy.connectWait, env.proxy.headerWait = testWait, testWait
	real := env.proxy.Dial
	if upstream == tunnelling {
		c, err := real("tcp", "api.example.com:443")
		if err != nil {
			t.Fatal(err)
		}
		c.Close()
		upstream = newConnectProxy(t, c.RemoteAddr().String()).addr
	}
	env.proxy.Dial = func(network, address string) (net.Conn, error) {
		switch host, _, _ := net.SplitHostPort(address); host {
		case "plain.example.com":
			return net.Dial(network, plain)
		case "upstream.example.com":
			return net.Dial(network, upstream)
		}
		return real(network, address)
	}
	if upstream != "" {
		env.setRules(func(r *Rules) { r.Upstream = "http://upstream.example.com:3128" })
	}
	return env
}

// rawServer answers each connection's first request with serve.
func rawServer(t *testing.T, serve func(net.Conn, *bufio.Reader, *http.Request)) string {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer conn.Close()
				r := bufio.NewReader(conn)
				if req, err := http.ReadRequest(r); err == nil {
					serve(conn, r, req)
				}
			}()
		}
	}()
	return l.Addr().String()
}

const (
	plainGet  = "GET http://plain.example.com/ HTTP/1.1\r\nHost: plain.example.com\r\n\r\n"
	httpsGet  = "GET https://api.example.com%s HTTP/1.1\r\nHost: api.example.com\r\n\r\n"
	tunnelGet = "GET %s HTTP/1.1\r\nHost: api.example.com\r\n\r\n"
)

// An upstream, or a destination the proxy reads the answer of, that takes a request and never answers it is given up
// on: the sandbox is told it timed out, and so is the egress log.
func TestAnAnswerThatNeverBeginsIsGivenUpOn(t *testing.T) {
	silent := rawServer(t, func(conn net.Conn, r *bufio.Reader, _ *http.Request) { _, _ = io.Copy(io.Discard, r) })
	for name, c := range map[string]struct {
		upstream string
		rules    func(*Rules)
		send     func(*protectedEnv) int
	}{
		"a tunnel through an upstream": {silent, nil, func(env *protectedEnv) int {
			status, _ := env.connectStatus("plain.example.com:443")
			return status
		}},
		"a request forwarded to an upstream": {silent, nil, func(env *protectedEnv) int {
			res, _ := env.raw(plainGet)
			return res.StatusCode
		}},
		"a protected https:// request in an upstream's tunnel": {tunnelling, nil, func(env *protectedEnv) int {
			res, _ := env.raw(fmt.Sprintf(httpsGet, "/silent"))
			return res.StatusCode
		}},
		"a request made straight to its destination": {"", nil, func(env *protectedEnv) int {
			res, _ := env.raw(plainGet)
			return res.StatusCode
		}},
		"an image build's request": {"", func(r *Rules) { r.PublicOnly = true }, func(env *protectedEnv) int {
			env.proxy.PublicDestinations = &Destinations{Allow: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}}
			res, _ := env.raw(strings.ReplaceAll(plainGet, "plain.example.com", silent))
			return res.StatusCode
		}},
		"an intercepted request": {"", nil, func(env *protectedEnv) int {
			res, _ := env.openIntercepted("api.example.com").send(fmt.Sprintf(tunnelGet, "/silent"))
			return res.StatusCode
		}},
	} {
		t.Run(name, func(t *testing.T) {
			env := waitingEnv(t, silent, c.upstream)
			if c.rules != nil {
				env.setRules(c.rules)
			}
			if status := c.send(env); status != http.StatusBadGateway {
				t.Errorf("answered %d, want 502", status)
			}
			if rec := env.recordsAtLeast(1)[0]; rec.Code != CodeUpstream || !strings.HasSuffix(rec.Reason, "timed out") {
				t.Errorf("recorded %+v", rec)
			}
		})
	}
}

// A refusal whose body never ends is passed on, then given up on.
func TestAnUpstreamsRefusalThatNeverEndsIsGivenUpOn(t *testing.T) {
	up := rawServer(t, func(conn net.Conn, r *bufio.Reader, _ *http.Request) {
		_, _ = io.WriteString(conn, "HTTP/1.1 403 Forbidden\r\nContent-Length: 100\r\n\r\nnot this one")
		_, _ = io.Copy(io.Discard, r)
	})
	env := waitingEnv(t, "", up)
	res, body := env.raw("CONNECT plain.example.com:443 HTTP/1.1\r\nHost: plain.example.com:443\r\n\r\n")
	if res.StatusCode != http.StatusForbidden || body != "not this one" {
		t.Fatalf("answered %d %q", res.StatusCode, body)
	}
	// Recorded as its connection ends.
	if rec := env.recordsAtLeast(1)[0]; rec.Status != http.StatusForbidden {
		t.Errorf("recorded %+v", rec)
	}
}

// The waits are for an answer to begin: one that has, a tunnel and a WebSocket are quiet for longer than either.
func TestAStreamThatHasBegunHasNoLimit(t *testing.T) {
	dripping := rawServer(t, func(conn net.Conn, r *bufio.Reader, req *http.Request) {
		if req.Method == http.MethodConnect {
			_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\n\r\n")
			if _, err := r.ReadByte(); err != nil {
				return
			}
			time.Sleep(testQuiet)
			_, _ = io.WriteString(conn, "first last")
			return
		}
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\nfirst ")
		time.Sleep(testQuiet)
		_, _ = io.WriteString(conn, "last")
	})
	get := func(request string) func(*testing.T, *protectedEnv) (string, error) {
		return func(_ *testing.T, env *protectedEnv) (string, error) {
			_, body := env.raw(request)
			return body, nil
		}
	}
	intercepted := func(_ *testing.T, env *protectedEnv) (string, error) {
		_, body := env.openIntercepted("api.example.com").send(fmt.Sprintf(tunnelGet, "/drip"))
		return body, nil
	}
	webSocket := func(t *testing.T, env *protectedEnv) (string, error) {
		return "first last", upgrade(t, env.openIntercepted("api.example.com").c, "api.example.com", testQuiet)
	}
	for name, c := range map[string]struct {
		upstream string
		send     func(*testing.T, *protectedEnv) (string, error)
	}{
		"a tunnel through an upstream": {dripping, func(t *testing.T, env *protectedEnv) (string, error) {
			conn, r := dial(t, env.proxy)
			_, _ = io.WriteString(conn, "CONNECT plain.example.com:443 HTTP/1.1\r\nHost: plain.example.com:443\r\n\r\n")
			if _, err := http.ReadResponse(r, &http.Request{Method: http.MethodConnect}); err != nil {
				return "", err
			}
			_, _ = io.WriteString(conn, "x")
			body, err := io.ReadAll(r)
			return string(body), err
		}},
		"an answer from an upstream":                          {dripping, get(plainGet)},
		"a protected https:// answer in an upstream's tunnel": {tunnelling, get(fmt.Sprintf(httpsGet, "/drip"))},
		"an answer straight from its destination":             {"", get(plainGet)},
		"an intercepted answer":                               {"", intercepted},
		"an intercepted answer in an upstream's tunnel":       {tunnelling, intercepted},
		"an intercepted WebSocket":                            {"", webSocket},
		"an intercepted WebSocket in an upstream's tunnel":    {tunnelling, webSocket},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			got, err := c.send(t, waitingEnv(t, dripping, c.upstream))
			if err != nil || got != "first last" {
				t.Fatalf("got %q %v", got, err)
			}
		})
	}
}

// An upstream on an address the host won't connect to is said to be that, on every way through it: never the
// destination, which is on the public internet as far as anyone knows.
func TestADisallowedUpstreamIsNotBlamedOnTheDestination(t *testing.T) {
	for name, send := range waysUpstream {
		for _, publicOnly := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, public only %v", name, publicOnly), func(t *testing.T) {
				env := newProtectedEnv(t)
				env.setRules(func(r *Rules) { r.Upstream, r.PublicOnly = "http://127.0.0.1:3128", publicOnly })
				want := "the upstream proxy's address isn't one this host may reach (its egressAllowCIDRs)"
				if publicOnly {
					want = "the upstream proxy's address isn't on the public internet"
				}
				if err := send(t, env); err == nil {
					t.Fatal("it was sent")
				}
				if rec := env.recordsAtLeast(1)[0]; !strings.Contains(rec.Reason, want) || strings.Contains(rec.Reason, "example.com isn't") {
					t.Errorf("recorded %+v, want %q", rec, want)
				}
			})
		}
	}
}
