package egress

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
)

// connect handles a CONNECT: intercepted when its host is one the proxy terminates TLS for, a blind tunnel
// otherwise.
func (p *Proxy) connect(conn net.Conn, reader *bufio.Reader, req *http.Request, rules Rules, current func() (Rules, bool), attribution, host string, port int, rec Record) {
	intercept := p.CAs != nil && rules.intercepts(host, port)
	scope := scopeTunnel
	if intercept {
		scope = scopeConnect
	}
	v := rules.decide(host, "", "", scope)
	rec.Rule = v.rule
	if !v.allowed {
		p.refuseRecord(conn, rec, v.refusal())
		return
	}
	rec.Allowed = true
	if intercept {
		p.intercept(conn, reader, rules, current, attribution, host, port, rec)
		return
	}
	up, down, err := p.forward(conn, reader, req, rules, attribution, host, port, nil, nil)
	p.finish(rec, up, down, err)
}

// proxyForm handles a proxy-form request (http://, or the isolate tier's https://), which the proxy reads whole: the
// grants see its method and path, and a protected sandbox's placeholders are swapped where they are bound.
func (p *Proxy) proxyForm(conn net.Conn, req *http.Request, rules Rules, attribution, host string, port int, rec Record) {
	rec.Path, rec.Inspected = req.URL.EscapedPath(), true
	v := rules.decide(host, req.Method, rec.Path, scopeRequest)
	rec.Rule = v.rule
	if !v.allowed {
		p.refuseRecord(conn, rec, v.refusal())
		return
	}
	rec.Allowed = true
	ctx := context.Background()
	if ph := req.Header.Get(CheckHeader); ph != "" {
		p.answerCheck(ctx, conn, rules, attribution, host, port, req, ph, req.URL.Scheme == "https", rec)
		return
	}
	var values *protect.Fixed
	if rules.Protected {
		provider, snap, err := p.snapshot(ctx, rules)
		if err != nil {
			p.refuseRecord(conn, rec, unavailableRefusal(err))
			return
		}
		values = snap
		protect.LimitAcceptEncoding(req.Header)
		swapped, err := protect.RewriteRequest(ctx, req, rules.SandboxID, secureDestination(req, host, port, rec.Path), provider)
		if err != nil {
			p.refuseRecord(conn, rec, rewriteRefusal(err))
			return
		}
		rec.Swapped = swapped
	}
	status := 0
	up, down, err := p.forward(conn, nil, req, rules, attribution, host, port, values, &status)
	rec.Status = status
	p.finish(rec, up, down, err)
}

// secureDestination is a proxy-form request's destination as its bindings judge it. Only an https:// one goes over
// TLS the proxy verifies; a plain http:// one gets no port a binding can match, whatever port it names, so a known
// placeholder in it is refused rather than its value sent in clear text.
func secureDestination(req *http.Request, host string, port int, path string) protect.Destination {
	if req.URL.Scheme != "https" {
		port = 0
	}
	return protect.Destination{Host: host, Port: port, Method: req.Method, Path: path}
}

func (p *Proxy) finish(rec Record, up, down int64, err error) {
	rec.BytesUp, rec.BytesDown = up, down
	rec.DurationMs = time.Since(rec.At).Milliseconds()
	if err != nil {
		rec.Reason = safeError(err)
		var ref *protect.Refusal
		var answered *answeredError
		var upstream *upstreamProxyError
		switch {
		case errors.As(err, &answered):
			// The proxy answered the sandbox itself (it couldn't connect, say): recorded as it was answered, so the egress
			// log says the failure was the proxy's, and why, rather than an allowed request with no status.
			rec.Allowed = answered.f.code == CodeUpstream
			rec.Code, rec.Reason, rec.Status = answered.f.code, answered.f.message, answered.f.status
			rec.Variable = answered.f.variable
		case errors.As(err, &upstream) && upstream.status != 0:
			// The account's upstream proxy refused the tunnel; its answer went back as it was.
			rec.Code, rec.Status = CodeUpstream, upstream.status
		case errors.As(err, &ref):
			// Recorded as refuseRecord records a refusal found before forwarding: refused, with the status of the
			// refusal sent (unless the destination's answer had begun, whose status it keeps).
			f := rewriteRefusal(ref)
			rec.Allowed = f.code == CodeUpstream
			rec.Code, rec.Reason, rec.Variable = f.code, f.message, f.variable
			if rec.Status == 0 {
				rec.Status = f.status
			}
		}
	}
	if errors.Is(err, ErrDestination) {
		rec.Allowed = false
		rec.Code = CodeDenied
	}
	p.record(rec)
}

// forward passes a request on: a CONNECT as a tunnel, a proxy-form request through the upstream or directly. A
// response is scrubbed of values; status, when given, gets its status.
func (p *Proxy) forward(conn net.Conn, reader *bufio.Reader, req *http.Request, rules Rules, attribution, host string, port int, values *protect.Fixed, status *int) (int64, int64, error) {
	req.Header.Del("Proxy-Authorization")
	req.Header.Del("Proxy-Connection")
	for _, name := range []string{"Kantel-Sandbox", "Kantel-Account", "Kantel-Attribution", "Kantel-Signature"} {
		req.Header.Del(name)
	}
	target := net.JoinHostPort(host, strconv.Itoa(port))
	if rules.Upstream != "" && rules.Protected && req.Method != http.MethodConnect && req.URL.Scheme == "https" {
		// A protected sandbox's https:// request may carry a value: it goes through the upstream in a CONNECT
		// tunnel, in TLS the proxy verifies with the real host, never in clear text to the upstream.
		w := p.wayFor(rules, values.ID(), attribution, wayTarget(req.URL.Scheme, host, port))
		return p.roundTrip(conn, req, w, values, status)
	}
	if rules.Upstream != "" && req.Method == http.MethodConnect {
		// CONNECT through the upstream, carrying the sandbox's identity on the CONNECT itself; then the bytes
		// (TLS from the sandbox, terminated by the upstream if it inspects) pass through.
		tunnel, res, err := p.connectUpstream(context.Background(), rules, attribution, target)
		if err != nil {
			return 0, 0, answerWith(conn, upstreamRefusal(target, err), err)
		}
		defer tunnel.Close()
		if res.StatusCode != http.StatusOK {
			// Pass the upstream's refusal on as it is: its reason is the useful part. EgressHeader says whose it is, as
			// the sandbox's client would otherwise take it for the destination's or this proxy's.
			res.Header.Set(EgressHeader, "upstream-proxy")
			res.Close = true
			_ = res.Write(conn)
			return 0, 0, &upstreamProxyError{status: res.StatusCode}
		}
		io.WriteString(conn, "HTTP/1.1 200 Connection established\r\n\r\n")
		return pipe(conn, reader, tunnel.Conn, tunnel.r)
	}
	if rules.Upstream != "" {
		upstream, err := p.dialUpstream(context.Background(), rules)
		if err != nil {
			return 0, 0, answerWith(conn, upstreamRefusal(target, err), err)
		}
		defer upstream.Close()
		for k, vs := range Headers(rules, attribution, time.Now()) {
			req.Header[k] = vs
		}
		// One request per connection: piping the rest of a keep-alive connection would let a later request (to
		// another host) past the rules.
		req.RequestURI = ""
		req.Close = true
		return p.exchange(conn, req, upstream, values, status)
	}
	if req.Method != http.MethodConnect {
		w := p.wayFor(rules, values.ID(), attribution, wayTarget(req.URL.Scheme, host, port))
		return p.roundTrip(conn, req, w, values, status)
	}
	upstream, err := p.dialFor(rules)("tcp", target)
	if errors.Is(err, ErrDestination) {
		return 0, 0, answer(conn, http.StatusForbidden, target+" isn't on the public internet", err)
	}
	if err != nil {
		// The proxy's own failure, and why ("can't connect to example.com:443: timed out"). Once the tunnel is open the
		// proxy passes bytes only: any HTTP status inside it (a 503, say) is the destination's.
		return 0, 0, answer(conn, http.StatusBadGateway, "can't connect to "+target+": "+safeError(err), err)
	}
	defer upstream.Close()
	io.WriteString(conn, "HTTP/1.1 200 Connection established\r\n\r\n")
	return pipe(conn, reader, upstream, bufio.NewReader(upstream))
}

// exchange sends req to upstream as to a proxy, and writes the scrubbed answer back. The answer is read as the request is
// sent, as it may begin before the body has ended.
func (p *Proxy) exchange(conn net.Conn, req *http.Request, upstream net.Conn, values *protect.Fixed, status *int) (int64, int64, error) {
	upBody := takeUpload(req, conn, p.bodyWait)
	a := p.attend(req.Context(), conn)
	defer a.end()
	defer context.AfterFunc(a.ctx, func() { upstream.Close() })()
	a.sending(upstream)
	up := &sender{w: upstream}
	sent := make(chan error, 1)
	answer := &answerWait{conn: upstream, wait: p.headerWait}
	go func() {
		err := req.WriteProxy(up)
		if err != nil && !up.failed.Load() {
			// The body couldn't be read, or was refused: what was sent of it is no request.
			upstream.Close()
		}
		answer.sent()
		sent <- err
	}()
	// failed ends both ways: err, or the refusal of the body that caused it.
	failed := func(down int64, err error) (int64, int64, error) {
		upstream.Close()
		_ = conn.SetReadDeadline(time.Unix(1, 0))
		var ref *protect.Refusal
		if serr := <-sent; errors.As(serr, &ref) {
			return up.n.Load(), down, serr
		}
		return up.n.Load(), down, a.why(err)
	}
	from := bufio.NewReader(upstream)
	res, err := http.ReadResponse(from, &http.Request{Method: req.Method})
	for err == nil && res.StatusCode < http.StatusOK && res.StatusCode != http.StatusSwitchingProtocols {
		// Not the answer yet; the sandbox may be waiting for this one to send its body.
		if res.StatusCode == http.StatusContinue {
			_, _ = io.WriteString(conn, "HTTP/1.1 100 Continue\r\n\r\n")
		}
		res, err = http.ReadResponse(from, &http.Request{Method: req.Method})
	}
	answer.begun()
	a.answered()
	if err != nil {
		sentUp, _, err := failed(0, err)
		var ref *protect.Refusal
		if errors.As(err, &ref) {
			_ = rewriteRefusal(ref).write(conn)
			return sentUp, 0, err
		}
		return sentUp, 0, answerWith(conn, refusalFor(http.StatusBadGateway, "the upstream proxy didn't answer: "+safeError(err)), err)
	}
	defer res.Body.Close()
	if values != nil {
		// A body protect can't read could carry a value back: refused, never passed on.
		if err := values.ScrubResponse(res); err != nil {
			_ = rewriteRefusal(err).write(conn)
			return failed(0, err)
		}
	}
	if status != nil {
		*status = res.StatusCode
	}
	res.Close = true
	down := &countWriter{w: conn}
	if err := res.Write(down); err != nil {
		return failed(down.n, err)
	}
	// Answered in full, and what is left of the body still goes.
	closeWrite(conn)
	a.sending(upstream)
	err = <-sent
	_, _ = upBody.finish()
	var ref *protect.Refusal
	if !errors.As(err, &ref) {
		err = nil
	}
	return up.n.Load(), down.n, err
}

// sender counts what is written, and says whether a write failed.
type sender struct {
	w      io.Writer
	n      atomic.Int64
	failed atomic.Bool
}

func (s *sender) Write(b []byte) (int, error) {
	n, err := s.w.Write(b)
	s.n.Add(int64(n))
	if err != nil {
		s.failed.Store(true)
	}
	return n, err
}

// answerWait is the wait for an answer to begin, from when its request has all been sent.
type answerWait struct {
	conn net.Conn
	wait time.Duration
	mu   sync.Mutex
	done bool
}

func (w *answerWait) sent() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if !w.done {
		_ = w.conn.SetReadDeadline(time.Now().Add(w.wait))
	}
}

func (w *answerWait) begun() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.done = true
	_ = w.conn.SetReadDeadline(time.Time{})
}

// roundTrip makes one proxy-form request over w and writes the scrubbed answer back, closing the sandbox's side of the
// connection. w is kept for the same sandbox's next request only when the answer was read and written in full, the
// request's body was sent in full, and neither end asked to close the connection.
func (p *Proxy) roundTrip(conn net.Conn, req *http.Request, w *way, values *protect.Fixed, status *int) (int64, int64, error) {
	req.RequestURI = ""
	upBody := takeUpload(req, conn, p.bodyWait)
	var up int64
	if req.ContentLength > 0 {
		up = req.ContentLength
	}
	a := p.attend(req.Context(), conn)
	defer a.end()
	res, err := a.roundTrip(w.tr, req)
	if err != nil {
		w.close()
		return up, 0, answerWith(conn, upstreamRefusal(req.URL.Host, err), err)
	}
	if values != nil {
		if err := values.ScrubResponse(res); err != nil {
			res.Body.Close()
			w.close()
			_ = rewriteRefusal(err).write(conn)
			return up, 0, err
		}
	}
	if status != nil {
		*status = res.StatusCode
	}
	closing := req.Close || res.Close || res.StatusCode == http.StatusSwitchingProtocols
	res.Close = true
	counter := &countWriter{w: conn}
	if err := res.Write(counter); err != nil {
		res.Body.Close()
		w.close()
		return up, counter.n, a.why(err)
	}
	res.Body.Close()
	if !closing && a.putIdle.Load() && upBody.sent() {
		// The transport has already written the whole request body and returned the upstream connection to its idle
		// pool, so finish doesn't wait on the sandbox: keep w before closing the sandbox's side so its next request
		// finds it.
		if _, sent := upBody.finish(); sent {
			p.ways.keep(w, p.wayWait)
		} else {
			w.close()
		}
		closeWrite(conn)
		return up, counter.n, nil
	}
	closeWrite(conn)
	_, _ = upBody.finish()
	w.close()
	return up, counter.n, nil
}

type countWriter struct {
	w io.Writer
	n int64
}

func (c *countWriter) Write(b []byte) (int, error) {
	n, err := c.w.Write(b)
	c.n += int64(n)
	return n, err
}

// pipe copies both ways until either side ends; it answers how many bytes went up and down.
func pipe(client net.Conn, clientReader *bufio.Reader, server net.Conn, serverReader *bufio.Reader) (int64, int64, error) {
	var up, down int64
	done := make(chan struct{}, 2)
	go func() {
		up, _ = io.Copy(server, clientReader)
		if c, ok := server.(interface{ CloseWrite() error }); ok {
			_ = c.CloseWrite()
		}
		done <- struct{}{}
	}()
	go func() {
		down, _ = io.Copy(client, serverReader)
		if c, ok := client.(interface{ CloseWrite() error }); ok {
			_ = c.CloseWrite()
		}
		done <- struct{}{}
	}()
	<-done
	<-done
	return up, down, nil
}
