package egress

import (
	"bufio"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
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

// uploadSize is more than the sockets between a client, the proxy and a server hold together.
const uploadSize = 24 << 20

// uploader is one way a request's body goes through the proxy to a server.
type uploader struct {
	upstream func(plain string) string
	rules    func(*Rules)
	url      string
	// tune sets the proxy's waits, once open has.
	tune func(*Proxy)
}

// uploaders are all of them. Those with a tunnelling upstream, or intercepted, end at the test's https server; the rest
// at a plain one.
var uploaders = map[string]uploader{
	"forwarded to an upstream":                        {upstream: func(plain string) string { return plain }, url: "http://plain.example.com"},
	"in an upstream's tunnel":                         {upstream: func(string) string { return tunnelling }, url: "https://api.example.com"},
	"straight to its destination":                     {url: "http://plain.example.com"},
	"an image build's":                                {rules: func(r *Rules) { r.PublicOnly = true }},
	"intercepted":                                     {url: "intercepted"},
	"intercepted, with an upstream's tunnel to there": {upstream: func(string) string { return tunnelling }, url: "intercepted"},
}

// open sends the head of a chunked POST that serve answers, and answers the client's side of its connection.
func (u uploader) open(t *testing.T, serve http.HandlerFunc) (*protectedEnv, net.Conn, *bufio.Reader) {
	t.Helper()
	srv := &http.Server{Handler: serve}
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() { _ = srv.Serve(l) }()
	t.Cleanup(func() { srv.Close() })
	plain := l.Addr().String()
	upstream := ""
	if u.upstream != nil {
		upstream = u.upstream(plain)
	}
	env := waitingEnv(t, plain, upstream)
	env.proxy.bodyWait, env.proxy.lookEvery = testWait, testWait/20
	if u.tune != nil {
		u.tune(env.proxy)
	}
	env.mu.Lock()
	env.upload = serve
	env.mu.Unlock()
	if u.rules != nil {
		env.setRules(u.rules)
		env.proxy.PublicDestinations = &Destinations{Allow: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}}
	}
	url := u.url
	if url == "" {
		url = "http://" + plain
	}
	var conn net.Conn
	var r *bufio.Reader
	if url == "intercepted" {
		conn, url = env.openIntercepted("api.example.com").c, ""
		r = bufio.NewReader(conn)
	} else {
		conn, r = dial(t, env.proxy)
	}
	_ = conn.SetDeadline(time.Now().Add(15 * time.Second))
	host := strings.TrimPrefix(strings.TrimPrefix(url, "http://"), "https://")
	if host == "" {
		host = "api.example.com"
	}
	fmt.Fprintf(conn, "POST %s/upload HTTP/1.1\r\nHost: %s\r\nTransfer-Encoding: chunked\r\n\r\n", url, host)
	return env, conn, r
}

// unprotected is u for a sandbox with no protected variables, whose body goes on as it comes. (A protected one's is read
// whole first, up to protect.MaxBufferedBody.)
func (u uploader) unprotected(t *testing.T) uploader {
	t.Helper()
	if strings.HasPrefix(u.url, "https://") {
		t.Skip("only a protected sandbox's requests go this way")
	}
	rules := u.rules
	u.rules = func(r *Rules) {
		if r.Protected = false; rules != nil {
			rules(r)
		}
	}
	return u
}

// sendChunks writes n bytes of a chunked body.
func sendChunks(w io.Writer, n int) error {
	const size = 64 << 10
	chunk := []byte(fmt.Sprintf("%x\r\n%s\r\n", size, strings.Repeat("x", size)))
	for ; n > 0; n -= size {
		if _, err := w.Write(chunk); err != nil {
			return err
		}
	}
	return nil
}

func eachUploader(t *testing.T, run func(t *testing.T, u uploader)) {
	for name, u := range uploaders {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			run(t, u)
		})
	}
}

// ended waits for what a server's handler says as it ends.
func ended(t *testing.T, what string, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(5 * time.Second):
		t.Fatalf("%s didn't end", what)
		return nil
	}
}

// A body its destination has stopped taking is given up on: the sandbox is told, so is the egress log, and the
// destination's connection is closed.
func TestABodyThatIsNoLongerTakenIsGivenUpOn(t *testing.T) {
	eachUploader(t, func(t *testing.T, u uploader) {
		answered, gone := make(chan struct{}), make(chan error, 1)
		env, conn, r := u.open(t, func(_ http.ResponseWriter, req *http.Request) {
			<-answered
			_, err := io.Copy(io.Discard, req.Body)
			gone <- err
		})
		go func() { _ = sendChunks(conn, uploadSize) }()
		res, err := http.ReadResponse(r, nil)
		close(answered)
		if err != nil || res.StatusCode != http.StatusBadGateway {
			t.Fatalf("answered %+v, %v", res, err)
		}
		if rec := env.recordsAtLeast(1)[0]; rec.Code != CodeUpstream || !strings.HasSuffix(rec.Reason, "timed out") {
			t.Errorf("recorded %+v", rec)
		}
		if err := ended(t, "the request", gone); err == nil {
			t.Error("the destination had the whole body")
		}
	})
}

// A body taken slowly, and one sent slowly, go on for as long as they take.
func TestASlowBodyGoesOn(t *testing.T) {
	eachUploader(t, func(t *testing.T, u uploader) {
		// What is taken is acknowledged in steps, of a megabyte or so through a proxy between: a loaded machine may be most
		// of a second over one.
		const wait = 2 * time.Second
		// The wait for the answer is from when the last of the body is in the kernel's hands, not the server's.
		u.tune = func(p *Proxy) { p.bodyWait, p.headerWait = wait, time.Minute }
		_, conn, r := u.open(t, func(w http.ResponseWriter, req *http.Request) {
			var n int64
			buf := make([]byte, 128<<10)
			for until := time.Now().Add(wait + testWait); time.Now().Before(until); time.Sleep(testWait / 10) {
				got, err := io.ReadFull(req.Body, buf)
				if n += int64(got); err != nil {
					return
				}
			}
			rest, err := io.Copy(io.Discard, req.Body)
			fmt.Fprintf(w, "%d %v", n+rest, err)
		})
		go func() {
			if sendChunks(conn, uploadSize) == nil {
				time.Sleep(wait + testWait)
				_, _ = io.WriteString(conn, "1\r\nx\r\n0\r\n\r\n")
			}
		}()
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		if want := fmt.Sprintf("%d <nil>", uploadSize+1); res.StatusCode != http.StatusOK || string(body) != want {
			t.Fatalf("answered %d %q, want %q", res.StatusCode, body, want)
		}
	})
}

// An answer that begins before the body has ended reaches the sandbox then, and what is left of both goes on, quiet or not.
func TestAnAnswerMayBeginBeforeTheBodyEnds(t *testing.T) {
	eachUploader(t, func(t *testing.T, u uploader) {
		u = u.unprotected(t)
		_, conn, r := u.open(t, func(w http.ResponseWriter, req *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			_, _ = io.WriteString(w, "first ")
			w.(http.Flusher).Flush()
			rest, err := io.ReadAll(req.Body)
			fmt.Fprintf(w, "%s %v", rest, err)
		})
		_, _ = io.WriteString(conn, "1\r\na\r\n")
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		first := make([]byte, len("first "))
		if _, err := io.ReadFull(res.Body, first); err != nil || string(first) != "first " {
			t.Fatalf("got %q, %v", first, err)
		}
		time.Sleep(testQuiet)
		_, _ = io.WriteString(conn, "1\r\nb\r\n0\r\n\r\n")
		if rest, err := io.ReadAll(res.Body); err != nil || string(rest) != "ab <nil>" {
			t.Fatalf("then got %q, %v", rest, err)
		}
	})
}

// A sandbox that goes takes its request with it, whatever that was waiting for.
func TestARequestEndsWithItsSandboxsConnection(t *testing.T) {
	eachUploader(t, func(t *testing.T, u uploader) {
		for name, begin := range map[string]func(http.ResponseWriter){
			"before its answer": func(http.ResponseWriter) {},
			"during its answer": func(w http.ResponseWriter) {
				_, _ = io.WriteString(w, "first ")
				w.(http.Flusher).Flush()
			},
		} {
			t.Run(name, func(t *testing.T) {
				arrived, gone := make(chan struct{}), make(chan error, 1)
				u.tune = func(p *Proxy) { p.headerWait = time.Hour }
				env, conn, _ := u.open(t, func(w http.ResponseWriter, req *http.Request) {
					_, _ = io.Copy(io.Discard, req.Body)
					begin(w)
					close(arrived)
					<-req.Context().Done()
					gone <- nil
				})
				_, _ = io.WriteString(conn, "1\r\na\r\n0\r\n\r\n")
				<-arrived
				conn.Close()
				_ = ended(t, "the request", gone)
				env.recordsAtLeast(1)
			})
		}
	})
}

// stopSending closes the client's side of the connection conn is made over.
func stopSending(conn net.Conn) {
	for {
		over, ok := conn.(interface{ NetConn() net.Conn })
		if !ok {
			closeWrite(conn)
			return
		}
		conn = over.NetConn()
	}
}

// A sandbox that has said it will send no more still gets its answer: one slow to begin, and then a slow one.
func TestASandboxThatHasClosedItsSideIsAnswered(t *testing.T) {
	eachUploader(t, func(t *testing.T, u uploader) {
		_, conn, r := u.open(t, func(w http.ResponseWriter, req *http.Request) {
			_, _ = io.Copy(io.Discard, req.Body)
			// Longer than lookEvery, and in all than bodyWait.
			for range 6 {
				time.Sleep(testWait / 4)
				_, _ = io.WriteString(w, "part ")
				w.(http.Flusher).Flush()
			}
		})
		_, _ = io.WriteString(conn, "1\r\na\r\n0\r\n\r\n")
		stopSending(conn)
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		if body, err := io.ReadAll(res.Body); err != nil || string(body) != strings.Repeat("part ", 6) {
			t.Fatalf("%q %v", body, err)
		}
	})
}

// One that has, and takes none of its answer, looks as one that has gone does: its request ends, though a write of the
// answer waits for it.
func TestASandboxThatHasClosedItsSideAndTakesNothingIsGivenUpOn(t *testing.T) {
	eachUploader(t, func(t *testing.T, u uploader) {
		gone := make(chan error, 1)
		env, conn, _ := u.open(t, func(w http.ResponseWriter, req *http.Request) {
			_, _ = io.Copy(io.Discard, req.Body)
			for req.Context().Err() == nil {
				if _, err := io.WriteString(w, strings.Repeat("x", 64<<10)); err != nil {
					break
				}
			}
			gone <- nil
		})
		_, _ = io.WriteString(conn, "1\r\na\r\n0\r\n\r\n")
		stopSending(conn)
		_ = ended(t, "the request", gone)
		env.recordsAtLeast(1)
	})
}

// A destination that goes while the sandbox is still sending ends the request, rather than wait for more of the body.
func TestARequestEndsWithItsDestinationsConnection(t *testing.T) {
	eachUploader(t, func(t *testing.T, u uploader) {
		env, conn, r := u.unprotected(t).open(t, func(w http.ResponseWriter, _ *http.Request) {
			c, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			if tc, ok := c.(*tls.Conn); ok {
				c = tc.NetConn()
			}
			c.Close()
		})
		_, _ = io.WriteString(conn, "1\r\na\r\n")
		res, err := http.ReadResponse(r, nil)
		if err != nil || res.StatusCode != http.StatusBadGateway {
			t.Fatalf("answered %+v, %v", res, err)
		}
		// Which of the two is the kernel's to say: it resets a connection closed with some of the request unread.
		if rec := env.recordsAtLeast(1)[0]; !strings.HasSuffix(rec.Reason, "the connection closed early") && !strings.HasSuffix(rec.Reason, "the connection was reset") {
			t.Errorf("recorded %+v", rec)
		}
	})
}

// An upstream's word to go on is passed on, and isn't taken for its answer.
func TestAnUpstreamsContinueIsNotItsAnswer(t *testing.T) {
	up := rawServer(t, func(conn net.Conn, _ *bufio.Reader, req *http.Request) {
		_, _ = io.WriteString(conn, "HTTP/1.1 100 Continue\r\n\r\n")
		body, _ := io.ReadAll(req.Body)
		fmt.Fprintf(conn, "HTTP/1.1 200 OK\r\nContent-Length: %d\r\n\r\n%s", len(body), body)
	})
	env := waitingEnv(t, "", up)
	env.setRules(func(r *Rules) { r.Protected = false })
	conn, r := dial(t, env.proxy)
	_, _ = io.WriteString(conn, "POST http://plain.example.com/ HTTP/1.1\r\nHost: plain.example.com\r\nExpect: 100-continue\r\nContent-Length: 4\r\n\r\n")
	if res, err := http.ReadResponse(r, nil); err != nil || res.StatusCode != http.StatusContinue {
		t.Fatalf("first %+v, %v", res, err)
	}
	_, _ = io.WriteString(conn, "body")
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		t.Fatal(err)
	}
	if body, _ := io.ReadAll(res.Body); res.StatusCode != http.StatusOK || string(body) != "body" {
		t.Fatalf("then %d %q", res.StatusCode, body)
	}
}

// An answer that comes whole before the body has ended isn't lost to a sandbox still sending: it is all there, and an
// intercepted connection takes another request after.
func TestAnEarlyAnswerIsNotLostToASandboxStillSending(t *testing.T) {
	eachUploader(t, func(t *testing.T, u uploader) {
		_, conn, r := u.unprotected(t).open(t, func(w http.ResponseWriter, req *http.Request) {
			_ = http.NewResponseController(w).EnableFullDuplex()
			w.Header().Set("Content-Length", "5")
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = io.WriteString(w, "large")
			w.(http.Flusher).Flush()
			_, _ = io.Copy(io.Discard, req.Body)
		})
		if err := sendChunks(conn, 4<<20); err != nil {
			t.Fatal(err)
		}
		time.Sleep(testWait / 3)
		if err := sendChunks(conn, 4<<20); err != nil {
			t.Fatalf("cut off as it sent: %v", err)
		}
		_, _ = io.WriteString(conn, "0\r\n\r\n")
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		if body, err := io.ReadAll(res.Body); err != nil || res.StatusCode != http.StatusRequestEntityTooLarge || string(body) != "large" {
			t.Fatalf("got %d %q, %v", res.StatusCode, body, err)
		}
	})
}

// A transport may still be reading a request's body once its answer has been passed on.
func TestWhatIsLeftOfABodyIsReadByOneAtATime(t *testing.T) {
	// A protected body too long to hold in memory: its rewriting keeps what it has read between reads.
	u := uploaders["in an upstream's tunnel"]
	_, conn, r := u.open(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadFull(r.Body, make([]byte, 1<<20))
		_, _ = io.WriteString(w, "enough")
	})
	if err := sendChunks(conn, protect.MaxBufferedBody+4<<20); err != nil {
		t.Fatal(err)
	}
	res, err := http.ReadResponse(r, nil)
	if err != nil {
		t.Fatal(err)
	}
	if body, err := io.ReadAll(res.Body); err != nil || string(body) != "enough" {
		t.Fatalf("%q %v", body, err)
	}
	if err := sendChunks(conn, 4<<20); err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(conn, "0\r\n\r\n")
	if _, err := io.Copy(io.Discard, conn); err != nil {
		t.Fatal(err)
	}
}

// heldBody notes reads of it that meet, and holds the first until next.
type heldBody struct {
	reading       atomic.Int32
	met           atomic.Bool
	first, onward chan struct{}
	once          sync.Once
	left          int
}

func (b *heldBody) Read(p []byte) (int, error) {
	if b.reading.Add(1) > 1 {
		b.met.Store(true)
	}
	defer b.reading.Add(-1)
	b.once.Do(func() { close(b.first); <-b.onward })
	if b.left == 0 {
		return 0, io.EOF
	}
	b.left--
	return 1, nil
}

func (b *heldBody) Close() error { return nil }

func TestDroppingABodyWaitsForAReadUnderWay(t *testing.T) {
	conn, other := net.Pipe()
	defer conn.Close()
	defer other.Close()
	body := &heldBody{first: make(chan struct{}), onward: make(chan struct{}), left: 100}
	req := &http.Request{Body: body, ContentLength: -1}
	upBody := takeUpload(req, conn, time.Second)
	read := make(chan error, 1)
	go func() {
		_, err := io.Copy(io.Discard, req.Body)
		read <- err
	}()
	<-body.first
	all := make(chan bool, 1)
	go func() {
		ended, _ := upBody.finish()
		all <- ended
	}()
	time.Sleep(20 * time.Millisecond)
	close(body.onward)
	if !<-all {
		t.Error("the body wasn't read to its end")
	}
	if err := <-read; err != nil && !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Error(err)
	}
	if body.met.Load() {
		t.Error("two read it at once")
	}
}
