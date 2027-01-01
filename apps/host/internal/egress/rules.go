package egress

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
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
			return false, true, "denied by the account's deny list (" + d + ")"
		}
	}
	for _, a := range r.Allow {
		if matchHost(a, host) {
			return true, false, ""
		}
	}
	return false, false, ""
}

// notAllowed is the reason for a host no rule allows. Record.NoRule says so to Kantel; a console from before that goes by
// these words ("allow list"), so they stay in any other put in their place.
const notAllowed = "not on the account's allow list"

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
	return false, notAllowed
}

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
