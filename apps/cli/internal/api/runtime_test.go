package api

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// A call this client sends once is sent once, even when Go's transport would replay it on a dropped connection:
// with a JSON body or without one. A keyed call on the list is still retried, under the same key.
func TestKeyedCallsOutsideTheListAreNotReplayed(t *testing.T) {
	for _, call := range []Call{
		{Method: "POST", Path: "/accounts/acc_1/invites", Body: map[string]any{}, Idempotent: true},
		{Method: "DELETE", Path: "/sandboxes/sbx_1", Idempotent: true},
		{Method: "POST", Path: "/sandboxes/sbx_1/recover", Idempotent: true},
	} {
		t.Run(call.Method+" "+call.Path, func(t *testing.T) { sentOnce(t, call) })
	}
}

func TestAKeyedCallOnTheListIsRetriedUnderOneKey(t *testing.T) {
	var keys []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		keys = append(keys, r.Header.Get("Idempotency-Key"))
		if len(keys) < 3 {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL + "/v1", HTTP: srv.Client(), Sleep: func(context.Context, time.Duration) error { return nil }}
	if err := c.Do(context.Background(), Call{Method: "POST", Path: "/sandboxes", Body: map[string]any{}, Idempotent: true}); err != nil {
		t.Fatal(err)
	}
	if len(keys) != 3 || keys[0] == "" || keys[0] != keys[1] || keys[1] != keys[2] {
		t.Errorf("keys %v", keys)
	}
}

// restarting is a gateway that answers its first calls a 503 with a Retry-After, as it does while it is deployed.
func restarting(t *testing.T, times int, retryAfter string) (c *Client, keys *[]string, waits *[]time.Duration) {
	t.Helper()
	keys, waits = &[]string{}, &[]time.Duration{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*keys = append(*keys, r.Header.Get("Idempotency-Key"))
		w.Header().Set("Content-Type", "application/json")
		if len(*keys) <= times {
			if retryAfter != "" {
				w.Header().Set("Retry-After", retryAfter)
			}
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"unavailable","message":"Kantel is restarting or busy; try again shortly"}}`))
			return
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(srv.Close)
	return &Client{BaseURL: srv.URL + "/v1", HTTP: srv.Client(), Sleep: func(_ context.Context, d time.Duration) error {
		*waits = append(*waits, d)
		return nil
	}}, keys, waits
}

// A Kantel that says it is restarting, and when to come back, is asked again then: for a read, or any call with a key,
// under the same one.
func TestACallComesBackWhenKantelSays(t *testing.T) {
	for _, call := range []Call{
		{Method: "GET", Path: "/whoami"},
		{Method: "POST", Path: "/accounts/acc_1/invites", Body: map[string]any{}, Idempotent: true},
	} {
		c, keys, waits := restarting(t, 2, "3")
		if err := c.Do(context.Background(), call); err != nil {
			t.Errorf("%s: %v", call.Path, err)
		}
		if len(*keys) != 3 || (*keys)[0] != (*keys)[2] || ((*keys)[0] != "") != call.Idempotent {
			t.Errorf("%s: keys %q", call.Path, *keys)
		}
		// Never sooner than it says, and not all at once.
		if len(*waits) != 2 || (*waits)[0] < 3*time.Second || (*waits)[1] < 3*time.Second || (*waits)[0] == (*waits)[1] {
			t.Errorf("%s: waited %v", call.Path, *waits)
		}
		if longest := max((*waits)[0], (*waits)[1]); longest > 4500*time.Millisecond {
			t.Errorf("%s: waited %v", call.Path, longest)
		}
	}
}

// A caller that waits for itself is told how long Kantel asked for, and the call isn't sent again.
func TestACallerWaitsForItself(t *testing.T) {
	c, keys, waits := restarting(t, 100, "20")
	err := c.Do(context.Background(), Call{Method: "GET", Path: "/whoami"}, OwnWait())
	var answered *Error
	if !errors.As(err, &answered) || answered.RetryAfter != 20*time.Second {
		t.Errorf("err %#v", err)
	}
	if len(*keys) != 1 || len(*waits) != 0 {
		t.Errorf("sent %d times, waited %v", len(*keys), *waits)
	}
}

func TestACallDoesntComeBack(t *testing.T) {
	soon, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	read := Call{Method: "GET", Path: "/whoami"}
	for name, c := range map[string]struct {
		ctx        context.Context
		call       Call
		retryAfter string
		sent       int
	}{
		"more than twice":            {context.Background(), read, "1", 3},
		"when it isn't told when":    {context.Background(), read, "", 1},
		"after too long a wait":      {context.Background(), read, "3600", 1},
		"past its deadline":          {soon, read, "10", 1},
		"when it could do it twice":  {context.Background(), Call{Method: "POST", Path: "/sandboxes/sbx_1/stop"}, "1", 1},
		"with a body read only once": {context.Background(), Call{Method: "POST", Path: "/x", Raw: strings.NewReader("tar"), Idempotent: true}, "1", 1},
	} {
		client, keys, _ := restarting(t, 100, c.retryAfter)
		err := client.Do(c.ctx, c.call)
		var answered *Error
		if !errors.As(err, &answered) || answered.Status != 503 {
			t.Errorf("%s: err %v", name, err)
		}
		if len(*keys) != c.sent {
			t.Errorf("%s: sent %d times, want %d", name, len(*keys), c.sent)
		}
	}
}

func sentOnce(t *testing.T, call Call) {
	var posts atomic.Int32
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{}`))
			return
		}
		if r.Header.Get("Idempotency-Key") == "" {
			t.Error("the call went without its key")
		}
		posts.Add(1)
		// Do it, then drop the connection before answering.
		hj, _ := w.(http.Hijacker)
		conn, _, _ := hj.Hijack()
		_ = conn.Close()
	}))
	srv.Start()
	defer srv.Close()
	c := &Client{BaseURL: srv.URL + "/v1", HTTP: srv.Client()}
	// Warm a connection, so the POST goes on a reused one.
	_ = c.Do(context.Background(), Call{Method: "GET", Path: "/whoami"})
	err := c.Do(context.Background(), call)
	if err == nil {
		t.Fatal("no error for a dropped call")
	}
	if n := posts.Load(); n != 1 {
		t.Errorf("sent %d times, want 1", n)
	}
}

// The bearer goes only to the origin it was given for.
func TestRedirectToAnotherOriginIsRefused(t *testing.T) {
	var leaked atomic.Bool
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			leaked.Store(true)
		}
	}))
	defer other.Close()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL+r.URL.Path, http.StatusFound)
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL + "/v1", Token: "ksk_secret", HTTP: srv.Client(), RetryDelays: nil}
	err := c.Do(context.Background(), Call{Method: "GET", Path: "/whoami"})
	if err == nil || !strings.Contains(err.Error(), "another origin") {
		t.Fatalf("err %v", err)
	}
	if leaked.Load() {
		t.Error("the bearer went to another origin")
	}
}

// Concurrent calls reuse the default transport's per-host idle pool instead of redialing above 2 connections.
func TestDefaultHTTPClientReusesConcurrentConnections(t *testing.T) {
	const workers = 6
	const waves = 5
	var dials atomic.Int64
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(5 * time.Millisecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	srv.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			dials.Add(1)
		}
	}
	srv.Start()
	defer srv.Close()

	c := &Client{BaseURL: srv.URL + "/v1"}
	ctx := context.Background()
	for range waves {
		var wg sync.WaitGroup
		wg.Add(workers)
		for range workers {
			go func() {
				defer wg.Done()
				if err := c.Do(ctx, Call{Method: "GET", Path: "/whoami"}); err != nil {
					t.Error(err)
				}
			}()
		}
		wg.Wait()
	}
	if got := dials.Load(); got > workers {
		t.Fatalf("opened %d connections for %d concurrent workers across %d waves, want at most %d", got, workers, waves, workers)
	}
}

func BenchmarkConcurrentCallsReusePool(b *testing.B) {
	const workers = 6
	const waves = 10
	var dials atomic.Int64
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		time.Sleep(500 * time.Microsecond)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	srv.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			dials.Add(1)
		}
	}
	srv.Start()
	defer srv.Close()

	c := &Client{BaseURL: srv.URL + "/v1"}
	ctx := context.Background()
	b.ResetTimer()
	for range b.N {
		for range waves {
			var wg sync.WaitGroup
			wg.Add(workers)
			for range workers {
				go func() {
					defer wg.Done()
					if err := c.Do(ctx, Call{Method: "GET", Path: "/whoami"}); err != nil {
						b.Error(err)
					}
				}()
			}
			wg.Wait()
		}
	}
	b.StopTimer()
	b.ReportMetric(float64(dials.Load())/float64(b.N), "dials/op")
}

var _ net.Conn

// refusing answers every call as a dial to at that is refused.
type refusing struct {
	at    string
	calls atomic.Int32
}

func (r *refusing) RoundTrip(*http.Request) (*http.Response, error) {
	r.calls.Add(1)
	return nil, &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP(r.at), Port: 8080}, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
}

// A connection this machine refuses is given up on within two seconds; one another refuses may be a gateway's restart.
func TestGivesUpSoonWhereNothingListensHere(t *testing.T) {
	for at, want := range map[string]time.Duration{"127.0.0.1": 1500 * time.Millisecond, "::1": 1500 * time.Millisecond, "192.0.2.1": 7500 * time.Millisecond} {
		var waited time.Duration
		refused := &refusing{at: at}
		c := &Client{BaseURL: "http://kantel.test/v1", HTTP: &http.Client{Transport: refused}, Sleep: func(_ context.Context, d time.Duration) error {
			waited += d
			return nil
		}}
		var unreachable *UnreachableError
		if err := c.Do(context.Background(), Call{Method: "GET", Path: "/whoami"}); !errors.As(err, &unreachable) {
			t.Errorf("%s: %v", at, err)
		}
		if waited != want {
			t.Errorf("%s: waited %s over %d calls, want %s", at, waited, refused.calls.Load(), want)
		}
	}
}

// A gateway on this machine that answered before, or dropped the call, is restarting: it has every retry.
func TestWaitsForAGatewayHereThatRestarts(t *testing.T) {
	for name, drops := range map[string]bool{"after an answer": false, "after a dropped call": true} {
		var down atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			if drops {
				down.Store(true)
				conn, _, _ := w.(http.Hijacker).Hijack()
				_ = conn.Close()
				return
			}
			_, _ = w.Write([]byte(`{}`))
		}))
		refused := &refusing{at: "127.0.0.1"}
		var waited time.Duration
		c := &Client{BaseURL: srv.URL + "/v1", HTTP: &http.Client{Transport: either{&down, refused, srv.Client().Transport}},
			Sleep: func(_ context.Context, d time.Duration) error {
				waited += d
				return nil
			}}
		if !drops {
			if err := c.Do(context.Background(), Call{Method: "GET", Path: "/whoami"}); err != nil {
				t.Fatal(err)
			}
			down.Store(true)
		}
		if err := c.Do(context.Background(), Call{Method: "GET", Path: "/whoami"}); err == nil {
			t.Errorf("%s: no error", name)
		}
		if waited != 7500*time.Millisecond {
			t.Errorf("%s: waited %s", name, waited)
		}
		srv.Close()
	}
}

// either sends a call to down's transport while it is set, else to up's.
type either struct {
	isDown   *atomic.Bool
	down, up http.RoundTripper
}

func (e either) RoundTrip(r *http.Request) (*http.Response, error) {
	if e.isDown.Load() {
		return e.down.RoundTrip(r)
	}
	return e.up.RoundTrip(r)
}

// Why a call is sent again is told as it first is, but not to a caller that waits for itself, nor where it isn't sent again.
func TestTellsOfItsFirstRetry(t *testing.T) {
	told := 0
	c := &Client{BaseURL: "http://kantel.test/v1", HTTP: &http.Client{Transport: &refusing{at: "192.0.2.1"}},
		Sleep: func(context.Context, time.Duration) error { return nil }, Retrying: func(error) { told++ }}
	for _, call := range []struct {
		method string
		opts   []CallOption
		told   int
	}{{"GET", nil, 1}, {"GET", []CallOption{OwnWait()}, 0}, {"GET", []CallOption{NoRetry()}, 0}, {"POST", nil, 0}} {
		told = 0
		if err := c.Do(context.Background(), Call{Method: call.method, Path: "/whoami"}, call.opts...); err == nil {
			t.Error("no error")
		}
		if told != call.told {
			t.Errorf("%s with %d options: told %d times, want %d", call.method, len(call.opts), told, call.told)
		}
	}
}

// Nothing listening here is said in words, and only of Kantel's own address: a proxy that refuses is named as Go has it.
func TestSaysNothingIsListening(t *testing.T) {
	here := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.IPv6loopback, Port: 8080}, Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}
	away := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.ParseIP("192.0.2.1"), Port: 8080}, Err: here.Err}
	for name, c := range map[string]struct {
		err             error
		says            string
		here, connected bool
	}{
		"here":    {here, "nothing is listening there", true, false},
		"away":    {away, "dial tcp 192.0.2.1:8080: connect: connection refused", false, false},
		"proxy":   {&net.OpError{Op: "proxyconnect", Net: "tcp", Err: here}, "proxyconnect tcp: dial tcp [::1]:8080: connect: connection refused", false, true},
		"dropped": {io.ErrUnexpectedEOF, "unexpected EOF", false, true},
	} {
		e := &UnreachableError{Origin: "http://kantel.test", Err: c.err}
		if want := "couldn't reach Kantel at http://kantel.test: " + c.says; e.Error() != want || e.NoListener() != c.here || e.NeverConnected() == c.connected {
			t.Errorf("%s: %q, no listener %v, never connected %v", name, e.Error(), e.NoListener(), e.NeverConnected())
		}
	}
}

// An answer larger than any of Kantel's is refused, in words and without asking again, rather than read into memory.
func TestReadsNoMoreThanAnAnswerMayBe(t *testing.T) {
	size, calls := maxAnswer, 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		w.Header().Set("Content-Type", "application/json")
		some := []byte(strings.Repeat(" ", 1<<20))
		for left := size; left > 0; left -= len(some) {
			if _, err := w.Write(some[:min(left, len(some))]); err != nil {
				return
			}
		}
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL + "/v1", HTTP: srv.Client()}
	if err := c.Do(context.Background(), Call{Method: "GET", Path: "/sandboxes"}); err != nil {
		t.Errorf("the largest: %v", err)
	}
	size++
	err := c.Do(context.Background(), Call{Method: "GET", Path: "/sandboxes"})
	if want := "the answer to GET /sandboxes from " + srv.URL + " is larger than 64 MiB, the most kantel reads"; err == nil || err.Error() != want {
		t.Errorf("one byte more: %v, want %s", err, want)
	}
	if calls != 2 {
		t.Errorf("%d calls, want 2", calls)
	}
}
