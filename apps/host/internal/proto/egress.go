package proto

// FeatureEgressPolicy: the host enforces egress Grants (methods and paths too), swaps Protected placeholders only
// where they are bound, refuses an egress older than its Revision, and gives a fork the Env its ForkParams name.
const FeatureEgressPolicy = "egress-policy"

// FeatureUpstreamFetch: the host fetches the credentials of an egress's upstream (Egress.UpstreamCredentials) with
// secrets.fetch and holds them in memory only, so Kantel sends none in an Egress, which the host keeps on disk.
const FeatureUpstreamFetch = "upstream-fetch"

// Egress is a sandbox's way out, sent with create, resume and fork.
type Egress struct {
	// Mode: "open", "proxy" or "none". Empty is the host's default.
	Mode string `json:"mode,omitempty"`
	// Upstream is the proxy the host's egress proxy chains to (Kantel's vault proxy, or another such as Mehen),
	// such as http://vault-proxy:3128. Empty: the host's proxy goes direct.
	Upstream string `json:"upstream,omitempty"`
	// Token is this sandbox's credential at the upstream, sent as Proxy-Authorization (Basic, user "sbx"). The host
	// holds it; the sandbox never sees it.
	Token string `json:"token,omitempty"`
	// CACert is the upstream's CA when it terminates TLS, installed in the sandbox.
	CACert string `json:"caCert,omitempty"`
	// AttributionKey signs the Kantel-Sandbox and Kantel-Account headers the host adds (Kantel-Signature); empty
	// sends them unsigned.
	AttributionKey string `json:"attributionKey,omitempty"`
	// Headers go on every request the host passes to the upstream (an account's upstream settings, such as a
	// Mehen's key). The host holds them; the sandbox never sees them. Kantel-* names are the host's own and ignored.
	Headers map[string]string `json:"headers,omitempty"`
	// UpstreamCredentials says the upstream takes credentials (Headers, AttributionKey) that aren't here: the host
	// fetches them when traffic needs them (FeatureUpstreamFetch), and refuses that traffic while it can't.
	UpstreamCredentials bool `json:"upstreamCredentials,omitempty"`
	// Protected is present when the sandbox has protected variables: the host mints a CA for the sandbox and
	// intercepts these hosts to swap placeholders for values. It holds no value.
	Protected *Protected `json:"protected,omitempty"`
	// Grants are the environment's then the sandbox's grants, applied on top of Allow and Deny (deny wins). A grant
	// with methods or paths makes its host intercepted too.
	Grants []Grant `json:"grants,omitempty"`
	// Revision orders the control plane's egress updates for a sandbox: one older than the egress the host holds is
	// stale (it was read before a later change) and is ignored. 0 is unordered and always taken.
	Revision int64 `json:"revision,omitempty"`
	// Allow and Deny are host patterns (`example.com`, `*.example.com`); deny wins. DefaultDeny refuses a host no
	// rule names. They apply on the host's proxy, so to "proxy" sandboxes (an "open" one has its own way out).
	Allow       []string `json:"allow,omitempty"`
	Deny        []string `json:"deny,omitempty"`
	DefaultDeny bool     `json:"defaultDeny,omitempty"`
	// PublicOnly is the host's own, never sent or kept (a template's build microVM): its proxy connections reach
	// public addresses only, whatever private ranges egressAllowCIDRs opens to ordinary sandboxes.
	PublicOnly bool `json:"-"`
}

// HoldsCredentials says whether e has its upstream's credentials in it, as a control plane from before
// FeatureUpstreamFetch sends them.
func (e *Egress) HoldsCredentials() bool {
	return e != nil && (e.Token != "" || e.AttributionKey != "" || len(e.Headers) > 0)
}

// ByReference is e without its upstream's credentials, which it says are to be fetched; e itself when it holds none.
func (e *Egress) ByReference() *Egress {
	if !e.HoldsCredentials() {
		return e
	}
	out := *e
	out.Token, out.AttributionKey, out.Headers = "", "", nil
	out.UpstreamCredentials = e.Upstream != ""
	return &out
}

// Protected is a sandbox's protected variables as the host's proxy needs to know them up front: no values.
type Protected struct {
	// Version is the control plane's version of the sandbox's table.
	Version int64 `json:"version"`
	// Intercept are the host patterns the variables are bound to (`api.github.com`, `*.example.com`).
	Intercept []string `json:"intercept"`
}

// Grant is one allow or deny rule. Paths are globs: `*` is one segment, `**` the rest.
type Grant struct {
	Action  string   `json:"action"`
	Host    string   `json:"host"`
	Methods []string `json:"methods,omitempty"`
	Paths   []string `json:"paths,omitempty"`
	// Rule is the grant as text, for the log and refusals: `deny DELETE api.github.com /repos/*`.
	Rule string `json:"rule"`
}

// DestinationBinding is one destination a protected variable may be sent to (always port 443).
type DestinationBinding struct {
	Host         string   `json:"host"`
	PathPrefixes []string `json:"pathPrefixes,omitempty"`
	Methods      []string `json:"methods,omitempty"`
}

// SecretEntry is one protected variable in a secrets.fetch answer. Value is the real value: it lives only in the
// host's memory, and never goes into a log, an error, meta.json or anything the sandbox is sent.
type SecretEntry struct {
	Placeholder string               `json:"placeholder"`
	Name        string               `json:"name"`
	Value       string               `json:"value"`
	Bindings    []DestinationBinding `json:"bindings"`
}

// SecretsFetch is secrets.fetch's params (host → Kantel).
type SecretsFetch struct {
	SandboxID string `json:"sandboxId"`
	// Upstream asks for the credentials of the sandbox's upstream too. A host that passes nothing to one
	// (Config.ProxyDataPath off) doesn't ask, so is never given any.
	Upstream bool `json:"upstream,omitempty"`
}

// SecretsTable is secrets.fetch's result.
type SecretsTable struct {
	Version  int64          `json:"version"`
	Entries  []SecretEntry  `json:"entries"`
	Upstream *UpstreamEntry `json:"upstream,omitempty"`
}

// UpstreamEntry is an upstream's credentials in a secrets.fetch answer, for the upstream at URL alone. Like a
// SecretEntry's value, they live only in the host's memory.
type UpstreamEntry struct {
	URL            string            `json:"url"`
	Headers        map[string]string `json:"headers,omitempty"`
	AttributionKey string            `json:"attributionKey,omitempty"`
}

// SecretsParams is sandbox.secrets (Kantel → host): the sandbox's table changed, so the host drops its copy.
type SecretsParams struct {
	SandboxID string `json:"sandboxId"`
	Version   int64  `json:"version"`
}

// EgressRecord is one decision of the host's egress proxy, in an "egress" event. It never holds a value or a query
// string.
type EgressRecord struct {
	// At is in milliseconds.
	At        int64  `json:"at"`
	SandboxID string `json:"sandboxId"`
	// Method is "CONNECT" for a tunnel.
	Method  string `json:"method"`
	Host    string `json:"host"`
	Port    int    `json:"port"`
	Path    string `json:"path,omitempty"`
	Allowed bool   `json:"allowed"`
	Reason  string `json:"reason,omitempty"`
	Rule    string `json:"rule,omitempty"`
	// Code is the X-Kantel-Proxy-Error code of a refusal.
	Code string `json:"code,omitempty"`
	// Variable is the protected variable whose placeholder was refused, by name.
	Variable string `json:"variable,omitempty"`
	// NoRule says it was refused only as no rule allows its host: one that does would let it through.
	NoRule bool `json:"noRule,omitempty"`
	// Swapped are the names of the variables swapped in.
	Swapped []string `json:"swapped"`
	// Inspected says the proxy read the request (plain HTTP, proxy-form https or an intercepted host).
	Inspected bool  `json:"inspected"`
	Status    int   `json:"status,omitempty"`
	BytesUp   int64 `json:"bytesUp"`
	BytesDown int64 `json:"bytesDown"`
}
