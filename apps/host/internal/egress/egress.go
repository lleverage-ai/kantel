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
	"crypto/hmac"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
)

// Rules is one sandbox's egress, as the control plane set it.
type Rules struct {
	SandboxID string
	Account   string
	// Mode "open", "proxy" or "none".
	Mode string
	// Upstream is a proxy URL to chain to (http://host:port, or https:// for one spoken to in TLS); empty goes direct.
	Upstream string
	// Token is the sandbox's credential at the upstream.
	Token string
	// UpstreamCACert is the upstream's CA (PEM) when it terminates TLS: the proxy trusts it, on top of the system's,
	// for an https:// upstream itself and the requests it makes through the upstream.
	UpstreamCACert string
	// AttributionKey signs the Kantel-Sandbox/Kantel-Account headers (HMAC-SHA256); empty sends them unsigned.
	AttributionKey string
	// Headers go to the upstream on every request (never Kantel-* ones, which are the host's).
	Headers map[string]string
	// UpstreamCredentials says AttributionKey and Headers are Proxy.Secrets' to give, for each connection and request
	// (withCredentials).
	UpstreamCredentials bool
	// noCredentials says it couldn't: nothing the rules allow goes on (decide), as without them the upstream can't
	// tell whose it is, and past it is no way out the account's settings give.
	noCredentials bool
	// Allow and Deny are host patterns ("example.com", "*.example.com"); Deny wins. DefaultDeny refuses hosts no
	// rule names.
	Allow       []string
	Deny        []string
	DefaultDeny bool
	// Protected says the sandbox has protected variables: the proxy swaps their placeholders through Proxy.Secrets.
	Protected bool
	// Intercept are the host patterns the protected variables are bound to, which the proxy terminates TLS for.
	Intercept []string
	// Grants apply on top of Allow and Deny (deny wins).
	Grants []Grant
	// PublicOnly makes every connection the proxy makes for these rules (its upstream's included) reach public
	// addresses only: Destinations.Allow, the operator's private ranges for ordinary sandboxes, doesn't apply. A
	// template's build microVM has it, so nothing it builds or pulls can reach the host's networks whatever the
	// host allows its sandboxes.
	PublicOnly bool
	// id identifies these rules as built or changed (Stamped); zero is missing and fails closed in way.sameRules.
	id uint64
	// credsID identifies the fetched upstream credentials (UpstreamCredentials); zero is missing and fails closed.
	credsID uint64
}

var nextRulesID atomic.Uint64

// Stamped gives r a fresh identity for connection reuse (way.sameRules): call it whenever a sandbox's rules are built
// or changed. Rules without an identity fail closed and never reuse a kept connection.
func (r Rules) Stamped() Rules {
	r.id = nextRulesID.Add(1)
	return r
}

func (r Rules) hasID() bool {
	if r.id == 0 {
		return false
	}
	if r.UpstreamCredentials && r.credsID == 0 {
		return false
	}
	return true
}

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

// asciiHost says whether host is printable ASCII only, the form a name is checked and dialled in alike.
func asciiHost(host string) bool {
	for i := 0; i < len(host); i++ {
		if c := host[i]; c <= ' ' || c >= 0x7f {
			return false
		}
	}
	return true
}

func matchHost(pattern, host string) bool {
	pattern = strings.ToLower(strings.TrimSpace(pattern))
	if pattern == "*" {
		return true
	}
	if strings.HasPrefix(pattern, "*.") {
		return strings.HasSuffix(host, pattern[1:])
	}
	return host == pattern
}

// lists applies the allow and deny lists alone: listed is a host the allow list names, denied one the deny list does.
func (r Rules) lists(host string) (listed, denied bool, reason string) {
	for _, d := range r.Deny {
		if matchHost(d, host) {
			return false, true, "denied by the proxy settings (" + d + ")"
		}
	}
	for _, a := range r.Allow {
		if matchHost(a, host) {
			return true, false, ""
		}
	}
	return false, false, ""
}

// Decide applies a sandbox's allow and deny lists to a destination host (grants aside).
func Decide(r Rules, host string) (bool, string) {
	host = strings.ToLower(host)
	if r.Mode == "none" {
		return false, "this sandbox has no network"
	}
	listed, denied, reason := r.lists(host)
	if denied {
		return false, reason
	}
	if listed || !r.DefaultDeny {
		return true, ""
	}
	return false, "not on the proxy settings' allow list"
}

// problem says whether rec is a refusal by the proxy itself or a proxy error: those stay at Info (without the request
// path), while ordinary allowed requests go to Debug only, as operators read a sandbox's egress through the API.
func (rec Record) problem() bool {
	return !rec.Allowed || rec.Code != "" || (rec.Reason != "" && rec.Reason != "proxy check")
}

func (p *Proxy) record(rec Record) {
	p.served.Add(1)
	if p.OnRecord != nil {
		p.OnRecord(rec)
	}
	if rec.problem() {
		// No path (or query, which Record never holds) at the default Info level.
		p.log.Info("egress", "sandbox", rec.SandboxID, "method", rec.Method, "host", rec.Host, "port", rec.Port, "allowed", rec.Allowed, "reason", rec.Reason, "rule", rec.Rule, "code", rec.Code, "swapped", rec.Swapped, "status", rec.Status, "via", rec.Via, "attribution", rec.Attribution, "up", rec.BytesUp, "down", rec.BytesDown)
		return
	}
	if !p.log.Enabled(context.Background(), slog.LevelDebug) {
		return
	}
	p.log.Debug("egress", "sandbox", rec.SandboxID, "method", rec.Method, "host", rec.Host, "port", rec.Port, "path", rec.Path, "allowed", rec.Allowed, "reason", rec.Reason, "rule", rec.Rule, "code", rec.Code, "swapped", rec.Swapped, "status", rec.Status, "via", rec.Via, "attribution", rec.Attribution, "up", rec.BytesUp, "down", rec.BytesDown)
}

// refusal is an answer the proxy gives itself instead of passing a request on. Nothing in it is ever a value: the
// variable is a name, the message names variables and hosts only.
type refusal struct {
	status                        int
	code, rule, variable, message string
	// check is the answer to a proxy check, which carries its code in CheckHeader too.
	check bool
}

func (f refusal) write(w io.Writer) error {
	body := "kantel egress: " + sentence(f.message) + "\n"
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
	why := strings.TrimSuffix(sentence(f.message), ".")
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

func unavailableRefusal() refusal {
	return refusal{status: http.StatusServiceUnavailable, code: protect.CodeUnavailable, message: "protected environment variables can't be fetched right now, so what comes back can't be checked for them"}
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

// claimed is the user name in a Proxy-Authorization the sandbox sent: its own label for the request.
func claimed(h http.Header) string {
	auth := h.Get("Proxy-Authorization")
	if !strings.HasPrefix(auth, "Basic ") {
		return ""
	}
	raw, err := base64.StdEncoding.DecodeString(auth[6:])
	if err != nil {
		return ""
	}
	user, _, _ := strings.Cut(string(raw), ":")
	user = strings.TrimPrefix(user, "sandbox-")
	if user == "sandbox" || len(user) > 128 {
		return ""
	}
	return user
}

// Headers are what the host adds to a request it passes on. A user and password in the upstream's URL stand for its
// Proxy-Authorization, unless the account's headers have one.
func Headers(r Rules, attribution string, now time.Time) http.Header {
	h := http.Header{}
	if u, err := url.Parse(r.Upstream); err == nil && u.User.String() != "" {
		password, _ := u.User.Password()
		h.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(u.User.Username()+":"+password)))
	}
	for name, value := range r.Headers {
		if !strings.HasPrefix(strings.ToLower(name), "kantel-") {
			h.Set(name, value)
		}
	}
	if r.Token != "" {
		h.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte("sbx:"+r.Token)))
	}
	h.Set("Kantel-Sandbox", r.SandboxID)
	if r.Account != "" {
		h.Set("Kantel-Account", r.Account)
	}
	if attribution != "" {
		h.Set("Kantel-Attribution", "claimed; "+attribution)
	}
	if r.AttributionKey != "" {
		ts := strconv.FormatInt(now.Unix(), 10)
		mac := hmac.New(sha256.New, []byte(r.AttributionKey))
		fmt.Fprintf(mac, "%s\n%s\n%s", ts, r.SandboxID, r.Account)
		h.Set("Kantel-Signature", "t="+ts+",v1="+hex.EncodeToString(mac.Sum(nil)))
	}
	return h
}

// Verify checks a Kantel-Signature (for an upstream written in Go, and the tests).
func Verify(key string, h http.Header, maxAge time.Duration, now time.Time) bool {
	var ts, sig string
	for _, part := range strings.Split(h.Get("Kantel-Signature"), ",") {
		k, v, _ := strings.Cut(part, "=")
		switch k {
		case "t":
			ts = v
		case "v1":
			sig = v
		}
	}
	sec, err := strconv.ParseInt(ts, 10, 64)
	if err != nil || now.Sub(time.Unix(sec, 0)).Abs() > maxAge {
		return false
	}
	mac := hmac.New(sha256.New, []byte(key))
	fmt.Fprintf(mac, "%s\n%s\n%s", ts, h.Get("Kantel-Sandbox"), h.Get("Kantel-Account"))
	want := hex.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(want), []byte(sig))
}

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
			p.refuseRecord(conn, rec, unavailableRefusal())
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
		case errors.As(err, &upstream) && upstream.status != 0:
			// The account's upstream proxy refused the tunnel; its answer went back as it was.
			rec.Code, rec.Status = CodeUpstream, upstream.status
		case errors.As(err, &ref):
			// Recorded as refuseRecord records a refusal found before forwarding: refused, with the status of the
			// refusal sent (unless the destination's answer had begun, whose status it keeps).
			f := rewriteRefusal(ref)
			rec.Allowed = f.code == CodeUpstream
			rec.Code, rec.Reason = f.code, f.message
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
