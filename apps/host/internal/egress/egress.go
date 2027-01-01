// Package egress is the host's egress proxy: the one way out of every sandbox (package network routes nothing else),
// whatever its egress mode; "open" is the proxy with no rules. It connects only to public addresses, or to private
// ranges an operator allows (Destinations), so a sandbox can't use it to reach the host, the LAN or another sandbox.
//
// Attribution is by where a connection comes from, not by anything the sandbox says: each microVM has its own TAP
// device and /30, so the source address names the sandbox (and the isolate tier's worker sets its sandbox on
// requests it forwards itself, on a socket only it reaches). The sandbox holds no credential for the upstream: the
// host adds the sandbox's own upstream token (Proxy-Authorization) and Kantel's attribution headers to every
// request it passes on, so an upstream such as Kantel's vault proxy or Mehen decides per sandbox and account.
//
// What a process inside the sandbox may say about itself (the user name in its proxy URL, such as a tool call ID
// that a command was run for) is passed on as Kantel-Attribution, marked as the sandbox's own claim: it is a label,
// never an authority.
//
// Protected variables (package protect) are swapped wherever the proxy can read the traffic: plain HTTP, the isolate
// tier's proxy-form https, and the hosts it intercepts. A CONNECT to a host a protected variable is bound to, or one
// a grant with methods or paths names, is answered by the proxy itself with a leaf minted by the sandbox's own CA
// (CAStore); each request is checked against the grants, has its placeholders swapped, and goes on over a verified TLS
// connection to the real host that only that sandbox's requests go over (way). Every other CONNECT stays a blind
// tunnel, and a placeholder inside one is never seen, so is worthless there.
package egress

import (
	"bufio"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
)

// Record is one decision, for the host's log and the control plane's events. It never holds a value or a query.
type Record struct {
	At        time.Time `json:"at"`
	SandboxID string    `json:"sandboxId"`
	Account   string    `json:"account,omitempty"`
	Method    string    `json:"method"`
	Host      string    `json:"host"`
	Port      int       `json:"port"`
	// Path is the request's path, without its query; empty for a tunnel.
	Path    string `json:"path,omitempty"`
	Allowed bool   `json:"allowed"`
	Reason  string `json:"reason,omitempty"`
	// Rule is the grant that decided, as text.
	Rule string `json:"rule,omitempty"`
	// Code is the X-Kantel-Proxy-Error code of a refusal.
	Code string `json:"code,omitempty"`
	// Variable is the protected variable whose placeholder was refused, by name.
	Variable string `json:"variable,omitempty"`
	// NoRule says a request was refused only as no rule allows its host: one that does would let it through.
	NoRule bool `json:"noRule,omitempty"`
	// Swapped are the names of the variables swapped in.
	Swapped []string `json:"swapped,omitempty"`
	// Inspected says the proxy read the request rather than passing bytes through.
	Inspected   bool   `json:"inspected"`
	Status      int    `json:"status,omitempty"`
	Via         string `json:"via"`
	Attribution string `json:"attribution,omitempty"`
	BytesUp     int64  `json:"bytesUp"`
	BytesDown   int64  `json:"bytesDown"`
	DurationMs  int64  `json:"durationMs"`
}

// Secrets is what the proxy needs of the host's store of protected values (protect.Store).
type Secrets interface {
	protect.Provider
	// Snapshot answers a sandbox's entries for one request, and to scrub what comes back.
	Snapshot(ctx context.Context, sandboxID string) (*protect.Fixed, error)
	// Upstream answers the credentials of a sandbox's upstream proxy at url.
	Upstream(ctx context.Context, sandboxID, url string) (protect.Upstream, error)
}

// The headers a refusal carries, and the proxy check's.
const (
	// EgressHeader is on every answer the proxy gives itself rather than passing on: "denied" for a refusal (4xx),
	// "error" for a failure on the way out (5xx), and "upstream-proxy" on an account's upstream proxy's refusal of a
	// tunnel, which goes back as the upstream sent it. An answer without it came from the destination.
	EgressHeader   = "X-Kantel-Egress"
	ErrorHeader    = "X-Kantel-Proxy-Error"
	RuleHeader     = "X-Kantel-Proxy-Rule"
	VariableHeader = "X-Kantel-Proxy-Variable"
	// CheckHeader on a request carries a placeholder to check: the proxy answers it itself and never sends it on.
	CheckHeader = "X-Kantel-Proxy-Check"
)

// Refusal codes beside protect's (placeholder-unbound, secret-unavailable, body-too-large).
const (
	CodeDenied   = "denied"
	CodeUpstream = "upstream-failed"
)

// CheckHost is the name the proxy answers for itself over plain HTTP: GET http://kantel.check/placeholders.
const CheckHost = "kantel.check"

// Proxy is the host's egress proxy.
type Proxy struct {
	log *slog.Logger
	// Resolve names the sandbox a connection came from by its source address.
	Resolve func(netip.Addr) (Rules, bool)
	// OnRecord sees every decision. It must not block: the connection waits for it.
	OnRecord func(Record)
	// Dial is how connections leave (tests replace it). The default checks every address it connects to against
	// Destinations, after DNS, so a name that resolves to a private address is refused too.
	Dial func(network, address string) (net.Conn, error)
	// Destinations says which addresses the proxy may connect to for a sandbox, its upstream included.
	Destinations Destinations
	// PublicDestinations is where PublicOnly rules' connections may go; nil is Destinations without its Allow
	// (public addresses only). Tests set it, to stand a loopback address in for a public one.
	PublicDestinations *Destinations
	// Secrets swaps protected variables; nil refuses any request that carries a placeholder of a protected sandbox.
	Secrets Secrets
	// CAs holds each sandbox's interception CA; nil intercepts nothing.
	CAs *CAStore
	// RootCAs verifies the real destinations the proxy itself connects to over TLS; nil is the system's roots.
	RootCAs *x509.CertPool

	listener net.Listener
	served   atomic.Int64
	// resolver is the one UseResolver set (nil: the host's), which publicDial uses too.
	resolver *net.Resolver
	ways     ways
	roots    certPools
	// The constants of those names (tests shorten them).
	connectWait, headerWait, bodyWait, lookEvery, wayWait time.Duration
}

// connectWait is how long an upstream proxy may take to answer a CONNECT, which asks of it only a connection.
const connectWait = time.Minute

// headerWait is how long the headers of an answer may take once its request has been sent. It ends only a wait nobody
// is left at: a model may answer after many minutes, and its clients give up on their own first (10 minutes is their
// usual limit, 15 for slow tiers), so it is twice the longest of those. A tunnel, and an answer that has begun, have
// no limit.
const headerWait = 30 * time.Minute

func New(log *slog.Logger) *Proxy {
	p := &Proxy{log: log, connectWait: connectWait, headerWait: headerWait, bodyWait: bodyWait, lookEvery: lookEvery, wayWait: wayWait}
	d := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second, Control: p.control}
	p.Dial = d.Dial
	return p
}

// UseResolver makes the proxy look names up with r rather than the host's resolver (a test's own DNS server), still
// checking every address it connects to, after DNS, as it connects (control).
func (p *Proxy) UseResolver(r *net.Resolver) {
	d := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second, Control: p.control, Resolver: r}
	p.Dial = d.Dial
	p.resolver = r
}

// publicDial connects as Dial does, but only to public addresses (publicControl): PublicOnly rules' dialer.
func (p *Proxy) publicDial(network, address string) (net.Conn, error) {
	d := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second, Control: p.publicControl, Resolver: p.resolver}
	return d.Dial(network, address)
}

// dialFor is how connections for rules leave: publicDial for PublicOnly rules, else Dial.
func (p *Proxy) dialFor(rules Rules) func(network, address string) (net.Conn, error) {
	if rules.PublicOnly {
		return p.publicDial
	}
	return p.Dial
}

// Resolver names the sandbox a request is for, from its connection's source and (for a trusted forwarder such as
// the isolate worker) the request.
type Resolver func(req *http.Request) (Rules, bool)

// withCredentials is resolve with the rules' upstream credentials put in, where they are to be fetched.
func (p *Proxy) withCredentials(resolve Resolver) Resolver {
	return func(req *http.Request) (Rules, bool) {
		r, ok := resolve(req)
		if !ok || !r.UpstreamCredentials {
			return r, ok
		}
		r.noCredentials = true
		r.credsID = 0
		if p.Secrets != nil {
			if up, err := p.Secrets.Upstream(context.Background(), r.SandboxID, r.Upstream); err == nil {
				r.Headers, r.AttributionKey, r.noCredentials, r.credsID = up.Headers, up.AttributionKey, false, up.ID()
			}
		}
		return r, true
	}
}

// ServeConn handles one connection whose sandbox the caller resolves (the isolate tier's vsock bridge).
func (p *Proxy) ServeConn(conn net.Conn, resolve Resolver) {
	p.handleWith(conn, resolve)
}

// Listen serves on address (such as 0.0.0.0:3129; the host's firewall lets only sandbox devices reach it).
func (p *Proxy) Listen(address string) error {
	l, err := net.Listen("tcp", address)
	if err != nil {
		return err
	}
	p.listener = l
	go p.serve(l)
	return nil
}

func (p *Proxy) Close() {
	if p.listener != nil {
		p.listener.Close()
	}
	p.ways.closeAll()
}

// Addr is where it listens.
func (p *Proxy) Addr() net.Addr { return p.listener.Addr() }

// Served is how many requests it has handled.
func (p *Proxy) Served() int64 { return p.served.Load() }

func (p *Proxy) serve(l net.Listener) {
	for {
		conn, err := l.Accept()
		if err != nil {
			return
		}
		go p.handle(conn)
	}
}

// problem says whether rec is a refusal by the proxy itself or a proxy error: those stay at Info (without the request
// path), while ordinary allowed requests go to Debug only, as operators read a sandbox's egress through the API.
func (rec Record) problem() bool {
	return !rec.Allowed || rec.Code != "" || (rec.Reason != "" && rec.Reason != "proxy check")
}

func (p *Proxy) record(rec Record) {
	p.served.Add(1)
	if rec.problem() {
		// No path (or query, which Record never holds) at the default Info level.
		p.log.Info("egress", "sandbox", rec.SandboxID, "method", rec.Method, "host", rec.Host, "port", rec.Port, "allowed", rec.Allowed, "reason", rec.Reason, "rule", rec.Rule, "code", rec.Code, "swapped", rec.Swapped, "status", rec.Status, "via", rec.Via, "attribution", rec.Attribution, "up", rec.BytesUp, "down", rec.BytesDown)
	} else if p.log.Enabled(context.Background(), slog.LevelDebug) {
		p.log.Debug("egress", "sandbox", rec.SandboxID, "method", rec.Method, "host", rec.Host, "port", rec.Port, "path", rec.Path, "allowed", rec.Allowed, "reason", rec.Reason, "rule", rec.Rule, "code", rec.Code, "swapped", rec.Swapped, "status", rec.Status, "via", rec.Via, "attribution", rec.Attribution, "up", rec.BytesUp, "down", rec.BytesDown)
	}
	if p.OnRecord != nil {
		p.OnRecord(rec)
	}
}

// refusal is an answer the proxy gives itself instead of passing a request on. Nothing in it is ever a value: the
// variable is a name, the message names variables and hosts only.
type refusal struct {
	status                        int
	code, rule, variable, message string
	// remedy follows message in the answer, where the account's own rules refused it: where to change them. The log has the
	// message alone.
	remedy string
	// noRule is Record's.
	noRule bool
	// check is the answer to a proxy check, which carries its code in CheckHeader too.
	check bool
}

func (f refusal) write(w io.Writer) error {
	body := "kantel egress: " + sentence(f.message+f.remedy) + "\n"
	kind := "denied"
	if f.status >= 500 {
		kind = "error"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "HTTP/1.1 %d %s\r\nContent-Type: text/plain; charset=utf-8\r\n%s: %s\r\n", f.status, f.reasonPhrase(), EgressHeader, kind)
	if f.code != "" {
		fmt.Fprintf(&b, "%s: %s\r\n", ErrorHeader, f.code)
		if f.check {
			fmt.Fprintf(&b, "%s: %s\r\n", CheckHeader, f.code)
		}
	}
	if f.rule != "" {
		fmt.Fprintf(&b, "%s: %s\r\n", RuleHeader, headerSafe(f.rule))
	}
	if f.variable != "" {
		fmt.Fprintf(&b, "%s: %s\r\n", VariableHeader, headerSafe(f.variable))
	}
	fmt.Fprintf(&b, "Content-Length: %d\r\nConnection: close\r\n\r\n%s", len(body), body)
	_, err := io.WriteString(w, b.String())
	return err
}

// maxReasonPhrase bounds the proxy's words in a status line.
const maxReasonPhrase = 160

// reasonPhrase is the status line's text: the status's own, then that the proxy answered and why, as in
// "503 Service Unavailable (kantel egress: …)". Many clients show only the status line (apt prints it as
// "Failed to fetch … 502  Bad Gateway (kantel egress: can't connect to …)"), so it alone tells the proxy's answer
// from a destination's. Clients go by the code, never this text (RFC 9110, section 15).
func (f refusal) reasonPhrase() string {
	why := strings.TrimSuffix(sentence(f.message+f.remedy), ".")
	if len(why) > maxReasonPhrase {
		why = strings.ToValidUTF8(why[:maxReasonPhrase], "") + "…"
	}
	return http.StatusText(f.status) + " (kantel egress: " + why + ")"
}

// sentence makes a reason one sentence.
func sentence(s string) string {
	s = headerSafe(strings.TrimSpace(s))
	if s == "" {
		s = "refused"
	}
	if !strings.HasSuffix(s, ".") && !strings.HasSuffix(s, "?") && !strings.HasSuffix(s, "!") {
		s += "."
	}
	return s
}

// refusalFor is a refusal whose code follows from its status: 403 is the proxy's settings, 5xx the way out.
func refusalFor(status int, reason string) refusal {
	code := ""
	switch {
	case status == http.StatusForbidden:
		code = CodeDenied
	case status >= 500:
		code = CodeUpstream
	}
	return refusal{status: status, code: code, message: reason}
}

// refuse answers refusalFor(status, reason).
func refuse(w io.Writer, status int, reason string) {
	_ = refusalFor(status, reason).write(w)
}

// answeredError is a request the proxy couldn't pass on and answered itself (with f), for finish to record as the
// sandbox saw it: its code, status and reason.
type answeredError struct {
	f   refusal
	err error
}

// Error is the proxy's own words only, as safeError's: the wrapped error's text may carry a URL with a value in it.
func (e *answeredError) Error() string { return e.f.message }
func (e *answeredError) Unwrap() error { return e.err }

// answer writes the refusal for status and reason, and answers err wrapped so that finish records it.
func answer(w io.Writer, status int, reason string, err error) error {
	return answerWith(w, refusalFor(status, reason), err)
}

// answerWith writes f, and answers err wrapped so that finish records it.
func answerWith(w io.Writer, f refusal, err error) error {
	_ = f.write(w)
	if err == nil {
		err = errors.New(f.message)
	}
	return &answeredError{f: f, err: err}
}

// refuseRecord records a refused request and answers it; it answers false, as a refused connection goes no further.
func (p *Proxy) refuseRecord(w io.Writer, rec Record, f refusal) bool {
	rec.Allowed = f.code == CodeUpstream
	rec.Code, rec.Reason, rec.Status = f.code, f.message, f.status
	rec.Variable, rec.NoRule = f.variable, f.noRule
	if f.rule != "" {
		rec.Rule = f.rule
	}
	rec.DurationMs = time.Since(rec.At).Milliseconds()
	p.record(rec)
	_ = f.write(w)
	return false
}

// rewriteRefusal is the answer to a request RewriteRequest (or its streaming body) refused.
func rewriteRefusal(err error) refusal {
	var ref *protect.Refusal
	if errors.As(err, &ref) {
		switch ref.Code {
		case protect.CodeUnbound:
			return refusal{status: http.StatusForbidden, code: ref.Code, variable: ref.Variable, message: ref.Message}
		case protect.CodeUnknown, protect.CodeTooLarge:
			return refusal{status: http.StatusForbidden, code: ref.Code, message: ref.Message}
		case protect.CodeUnreadableResponse:
			return refusal{status: http.StatusBadGateway, code: ref.Code, message: ref.Message}
		}
		return refusal{status: http.StatusServiceUnavailable, code: protect.CodeUnavailable, message: "protected environment variables can't be fetched right now"}
	}
	return refusal{status: http.StatusBadGateway, code: CodeUpstream, message: "the request couldn't be read"}
}

func unavailableRefusal(err error) refusal {
	return refusal{status: http.StatusServiceUnavailable, code: protect.CodeUnavailable, message: unfetched(err) + ", so what comes back can't be checked for them"}
}

// unfetched says that the sandbox's protected values couldn't be fetched, and why where that is the host's connection: any
// other cause is Kantel's own, and may say more than the sandbox should hear.
func unfetched(err error) string {
	const message = "protected environment variables can't be fetched right now"
	if errors.Is(err, protect.ErrUnreached) {
		return message + " (" + protect.ErrUnreached.Error() + ")"
	}
	return message
}

// safeError says what went wrong with a request sent on, in words of the proxy's own, never the error's text: a
// client error carries the URL (after a swap, its query may hold a value), and a parser's quotes what the server sent
// (`bad Content-Length "<value>"`), which a server reflecting a request can make a value. It is what the guest is
// answered and what the egress record says.
func safeError(err error) string {
	var (
		ref       *protect.Refusal
		dnsErr    *net.DNSError
		netErr    net.Error
		unknownCA x509.UnknownAuthorityError
		hostname  x509.HostnameError
		invalid   x509.CertificateInvalidError
		verify    *tls.CertificateVerificationError
		record    tls.RecordHeaderError
		alert     tls.AlertError
		upstream  *upstreamProxyError
	)
	switch {
	case err == nil:
		return ""
	case errors.As(err, &ref):
		return ref.Message
	case errors.As(err, &upstream):
		// Before what it wraps, so a failure says whose it was: the upstream's certificate, not the destination's.
		return upstream.Error()
	case errors.Is(err, ErrDestination):
		return "it isn't on the public internet"
	case errors.Is(err, context.Canceled):
		return "the request was cancelled"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &netErr) && netErr.Timeout():
		return "timed out"
	case errors.As(err, &dnsErr):
		return "its name doesn't resolve"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "connection refused"
	case errors.Is(err, syscall.ECONNRESET), errors.Is(err, syscall.EPIPE):
		return "the connection was reset"
	case errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH):
		return "no route to it"
	case errors.As(err, &unknownCA), errors.As(err, &hostname), errors.As(err, &invalid), errors.As(err, &verify):
		return "its TLS certificate isn't valid for it"
	case errors.As(err, &record), errors.As(err, &alert):
		return "the TLS handshake failed"
	case errors.Is(err, io.EOF), errors.Is(err, io.ErrUnexpectedEOF), errors.Is(err, net.ErrClosed):
		return "the connection closed early"
	}
	return "the request or its answer failed"
}

// upstreamProxyError is the account's upstream proxy refusing a connection (status), not being reached (err), or its
// URL not being one; its text holds nothing else (not the URL, whose user info may be a credential).
type upstreamProxyError struct {
	status int
	err    error
	// publicOnly is the rules' PublicOnly, which says why an address of its was refused.
	publicOnly bool
}

func (e *upstreamProxyError) Error() string {
	switch {
	case e.status != 0:
		return fmt.Sprintf("the upstream proxy answered %d", e.status)
	case errors.Is(e.err, ErrDestination) && e.publicOnly:
		return "the upstream proxy's address isn't on the public internet, and a template's image build reaches only public addresses"
	case errors.Is(e.err, ErrDestination):
		return "the upstream proxy's address isn't one this host may reach (its egressAllowCIDRs)"
	case e.err != nil:
		return "the upstream proxy can't be reached: " + safeError(e.err)
	}
	return "the upstream proxy's URL is invalid"
}

func (e *upstreamProxyError) Unwrap() error { return e.err }

func (p *Proxy) handle(conn net.Conn) {
	src, err := netip.ParseAddrPort(conn.RemoteAddr().String())
	if err != nil {
		conn.Close()
		return
	}
	addr := src.Addr().Unmap()
	// Asked again for each request an intercepted connection carries, so a change to the sandbox's rules applies to
	// a connection it already has open.
	p.handleWith(conn, func(*http.Request) (Rules, bool) { return p.Resolve(addr) })
}

func (p *Proxy) handleWith(conn net.Conn, resolve Resolver) {
	defer conn.Close()
	resolve = p.withCredentials(resolve)
	_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
	reader := bufio.NewReader(conn)
	req, err := http.ReadRequest(reader)
	if err != nil {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	// The request the sandbox was named by, kept as it came (the isolate worker's header included) to name it again.
	ident := req.Clone(context.Background())
	rules, ok := resolve(req)
	req.Header.Del("Kantel-Isolate-Sandbox")
	if !ok {
		refuse(conn, http.StatusForbidden, "unknown sandbox")
		return
	}
	current := func() (Rules, bool) {
		now, ok := resolve(ident)
		if !ok || now.SandboxID != rules.SandboxID {
			// Another sandbox's now (its address reused), or none's: nothing more goes on this connection.
			return Rules{}, false
		}
		return now, true
	}
	started := time.Now()
	attribution := claimed(req.Header)
	host, port := "", 0
	if req.Method == http.MethodConnect {
		h, ps, err := net.SplitHostPort(req.Host)
		if err != nil {
			_ = refusal{status: http.StatusBadRequest, message: "bad CONNECT authority"}.write(conn)
			return
		}
		host = h
		port, _ = strconv.Atoi(ps)
	} else {
		// Proxy form: http:// from a process's HTTP_PROXY, or https:// too from the isolate runtime, which leaves the TLS
		// to the proxy.
		if req.URL == nil || !req.URL.IsAbs() || (req.URL.Scheme != "http" && req.URL.Scheme != "https") {
			_ = refusal{status: http.StatusBadRequest, message: "only proxy-form http(s):// requests and CONNECT"}.write(conn)
			return
		}
		host = req.URL.Hostname()
		port = 80
		if req.URL.Scheme == "https" {
			port = 443
		}
		if req.URL.Port() != "" {
			port, _ = strconv.Atoi(req.URL.Port())
		}
	}
	if !asciiHost(host) {
		// The rules judge the name as it came, and Go's client dials its IDNA form, which can be another name
		// ("ｂad.example.com" is dialled as bad.example.com): so only a name both see the same way goes on. Clients send
		// an internationalised name in its xn-- form.
		_ = refusal{status: http.StatusBadRequest, message: "the host must be an ASCII name (an internationalised one in its xn-- form)"}.write(conn)
		return
	}
	rec := Record{At: started, SandboxID: rules.SandboxID, Account: rules.Account, Method: req.Method, Host: host, Port: port, Attribution: attribution, Via: "direct"}
	if rules.Upstream != "" {
		rec.Via = "upstream"
	}
	if req.Method == http.MethodConnect {
		p.connect(conn, reader, req, rules, current, attribution, host, port, rec)
		return
	}
	if req.URL.Scheme == "http" && normaliseHost(host) == CheckHost {
		p.servePlaceholders(conn, req, rules)
		return
	}
	p.proxyForm(conn, req, rules, attribution, host, port, rec)
}
