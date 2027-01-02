// Package api is Kantel's API client for the command lines: the methods and types in client_gen.go and types_gen.go
// are generated from the OpenAPI document (go run ./internal/api/gen); this file is what they call.
package api

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	random "math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
)

// Client calls one Kantel's API.
type Client struct {
	// BaseURL is the API's URL with its version, such as https://kantel.example/v1.
	BaseURL string
	// Token is the bearer: a personal access token (kpt_…) or an API key (ksk_…). Empty sends none.
	Token string
	// UserAgent is sent on every call.
	UserAgent string
	// HTTP sends the calls; default DefaultHTTP.
	HTTP *http.Client
	// Sleep waits between retries; default a timer that stops when the call's context does. Returning an error ends
	// the retries with the last error.
	Sleep func(ctx context.Context, d time.Duration) error
	// RetryDelays are the waits before each retry of a call that is safe to send again; nil is RetryDelays.
	RetryDelays []time.Duration
	// Retrying, when set, is told why a call didn't go through before it is first sent again, but for one whose caller
	// waits for itself (OwnWait).
	Retrying func(why error)
	// met is whether a call has ever ended in anything but this machine refusing the connection (refusedHere).
	met atomic.Bool
}

// DefaultHTTP is the client calls use when Client.HTTP is nil and what DefaultIO gives commands: a cloned default
// transport that keeps enough idle connections per host for concurrent calls without redialing on HTTP/1.1.
var DefaultHTTP = newDefaultHTTP()

func newDefaultHTTP() *http.Client {
	base, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return http.DefaultClient
	}
	t := base.Clone()
	t.MaxIdleConnsPerHost = 16
	t.MaxIdleConns = max(t.MaxIdleConns, 32)
	return &http.Client{Transport: t}
}

// RetryDelays are the waits before each retry: a backoff that doubles, five tries over 7.5 s in all, enough for a
// gateway's restart or a network blip, and then the error.
var RetryDelays = []time.Duration{500 * time.Millisecond, time.Second, 2 * time.Second, 4 * time.Second}

// localRetries is how many times a call is sent again where nothing on this machine listens at the address, nor has since the
// client began: over 1.5 s. What did listen there is restarting, and has every retry.
const localRetries = 2

// busyRetries is how many times a call is sent again to a Kantel that answers it is restarting or busy and when to come
// back: a restart is over in a second or two, and one overloaded is given no more than that.
const busyRetries = 2

// longestRetryAfter is the longest such wait taken: past it the answer is the call's.
const longestRetryAfter = 30 * time.Second

// maxAnswer is the largest answer read, far more than any of Kantel's: whatever is at the address, a proxy's page or a
// server gone wrong, can't fill this computer's memory, nor that of an MCP server that runs for weeks.
const maxAnswer = 64 << 20

// Spread is how long to wait for a Kantel that asked for d: never less, and at random up to half as much again (a second
// at least), so the callers a restart turned away together don't all come back in the same second.
func Spread(d time.Duration) time.Duration {
	if d <= 0 {
		return 0
	}
	return d + random.N(max(d/2, time.Second))
}

// Call is one request, as the generated methods describe it.
type Call struct {
	Method string
	// Path is relative to BaseURL, its parameters already escaped.
	Path  string
	Query url.Values
	// Body is sent as JSON.
	Body any
	// Raw is sent as it is, with ContentType, in place of Body.
	Raw         io.Reader
	ContentType string
	// Idempotent calls take an Idempotency-Key: each call gets one (or CallOption IdempotencyKey's), which its retries
	// share, so Kantel does it once.
	Idempotent bool
	// Out is where the JSON answer is decoded; nil drops it.
	Out any
}

type callOptions struct {
	raw            *json.RawMessage
	idempotencyKey string
	requestID      string
	noRetry        bool
	ownWait        bool
}

// CallOption changes one call.
type CallOption func(*callOptions)

// Raw keeps the call's JSON answer as Kantel sent it, for --json to print as it is.
func Raw(into *json.RawMessage) CallOption { return func(o *callOptions) { o.raw = into } }

// IdempotencyKey sends this key rather than a new one.
func IdempotencyKey(key string) CallOption { return func(o *callOptions) { o.idempotencyKey = key } }

// RequestID is sent as kantel-request-id, which correlates the call in Kantel's audit trail.
func RequestID(id string) CallOption { return func(o *callOptions) { o.requestID = id } }

// NoRetry sends the call once, whatever it is.
func NoRetry() CallOption { return func(o *callOptions) { o.noRetry = true } }

// OwnWait leaves waiting for a Kantel that says when to come back (Error.RetryAfter) to the caller.
func OwnWait() CallOption { return func(o *callOptions) { o.ownWait = true } }

// Error is an error Kantel answered with: its code (or unauthenticated), message and HTTP status, and its details.
type Error struct {
	Status  int
	Code    string
	Message string
	Details map[string]any
	// Reason is why a sandbox couldn't be placed (details.reason), such as no_host_offers_size.
	Reason string
	// RetryAfter is how long a Kantel that is restarting or busy (503) asked to be left alone; 0 when it didn't.
	RetryAfter time.Duration
}

func (e *Error) Error() string { return e.Code + ": " + e.Message }

// UnreachableError is Kantel out of reach: its connection refused or dropped before it answered.
type UnreachableError struct {
	Origin string
	Err    error
}

func (e *UnreachableError) Error() string {
	why := e.Err.Error()
	if e.NoListener() {
		why = "nothing is listening there"
	}
	return fmt.Sprintf("couldn't reach Kantel at %s: %s", e.Origin, why)
}

func (e *UnreachableError) Unwrap() error { return e.Err }

// NoListener is whether it is this machine's own address, where nothing listens.
func (e *UnreachableError) NoListener() bool { return refusedHere(e.Err) }

// NeverConnected is whether no connection was made at all, rather than one that dropped.
func (e *UnreachableError) NeverConnected() bool {
	var dial *net.OpError
	return errors.As(e.Err, &dial) && dial.Op == "dial"
}

// RedirectError is Kantel redirecting a call to another origin, which the client refuses rather than send its
// credential there.
type RedirectError struct{ From, To string }

func (e *RedirectError) Error() string {
	return fmt.Sprintf("Kantel at %s redirected to %s, another origin, which kantel doesn't follow: if that is Kantel, give it as --url", e.From, e.To)
}

// Nullable is a value that may be null, as a field that may also be absent: the zero value is absent (omitzero), Null
// sends null, and Of sends the value.
type Nullable[T any] struct {
	Set   bool
	Null  bool
	Value T
}

// Of is a Nullable holding v.
func Of[T any](v T) Nullable[T] { return Nullable[T]{Set: true, Value: v} }

// Null is a Nullable that is null.
func Null[T any]() Nullable[T] { return Nullable[T]{Set: true, Null: true} }

// IsZero says the field is absent, for omitzero.
func (n Nullable[T]) IsZero() bool { return !n.Set }

func (n Nullable[T]) MarshalJSON() ([]byte, error) {
	if !n.Set || n.Null {
		return []byte("null"), nil
	}
	return json.Marshal(n.Value)
}

func (n *Nullable[T]) UnmarshalJSON(data []byte) error {
	n.Set = true
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		n.Null = true
		return nil
	}
	return json.Unmarshal(data, &n.Value)
}

// Get is the value and whether there is one (set and not null).
func (n Nullable[T]) Get() (T, bool) { return n.Value, n.Set && !n.Null }

// Ptr is a pointer to v, for an optional field.
func Ptr[T any](v T) *T { return &v }

// setQuery adds one query parameter: nothing for nil, a record as name.key=value, a list as repeated names.
func setQuery(v url.Values, name string, value any) {
	switch x := value.(type) {
	case nil:
	case *string:
		if x != nil {
			v.Set(name, *x)
		}
	case *bool:
		if x != nil {
			v.Set(name, strconv.FormatBool(*x))
		}
	case *int64:
		if x != nil {
			v.Set(name, strconv.FormatInt(*x, 10))
		}
	case *float64:
		if x != nil {
			v.Set(name, strconv.FormatFloat(*x, 'f', -1, 64))
		}
	case map[string]string:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			v.Add(name+"."+k, x[k])
		}
	case []string:
		for _, item := range x {
			v.Add(name, item)
		}
	default:
		// A named string type (an enum), through a pointer.
		r := reflect.ValueOf(value)
		if r.Kind() == reflect.Pointer && !r.IsNil() && r.Elem().Kind() == reflect.String {
			v.Set(name, r.Elem().String())
		}
	}
}

var retriedStatuses = map[int]bool{502: true, 503: true, 504: true}

// keyedRetries are the keyed calls retried: those every control plane that takes keys has kept the promise on
// (creating and forking a sandbox, running a command). Others are sent with a key, but once, since an older control
// plane ignores the key on them and would do them again.
var keyedRetries = []*regexp.Regexp{
	regexp.MustCompile(`^POST /sandboxes$`),
	regexp.MustCompile(`^POST /sandboxes/[^/]+/fork$`),
	regexp.MustCompile(`^POST /sandboxes/[^/]+/commands$`),
}

// sameAgain are the changes whose second sending leaves things as the first did: a file's write replaces the whole
// file with the same bytes.
var sameAgain = []*regexp.Regexp{regexp.MustCompile(`^PUT /sandboxes/[^/]+/files$`)}

func retried(call Call, keyed bool) bool {
	switch call.Method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return true
	}
	if call.Raw != nil {
		// A body read once can't be sent again.
		return false
	}
	line := call.Method + " " + call.Path
	for _, re := range sameAgain {
		if re.MatchString(line) {
			return true
		}
	}
	if !keyed {
		return false
	}
	for _, re := range keyedRetries {
		if re.MatchString(line) {
			return true
		}
	}
	return false
}

// Do sends one call, and its retries where it is safe to send again, and decodes its answer into call.Out.
func (c *Client) Do(ctx context.Context, call Call, opts ...CallOption) error {
	var o callOptions
	for _, opt := range opts {
		opt(&o)
	}
	key := ""
	if call.Idempotent {
		key = o.idempotencyKey
		if key == "" {
			key = newUUID()
		}
	}
	var body []byte
	if call.Raw == nil && call.Body != nil {
		var err error
		if body, err = json.Marshal(call.Body); err != nil {
			return err
		}
	}
	again := !o.noRetry && retried(call, key != "")
	// Only a Kantel that keeps every key's promise says when to come back, so any call with one may.
	comesBack := again || (!o.noRetry && call.Raw == nil && key != "")
	delays := c.RetryDelays
	if delays == nil {
		delays = RetryDelays
	}
	for attempt := 0; ; attempt++ {
		answer, status, retryAfter, err := c.send(ctx, call, body, key, o, again)
		why := err
		retry := again && attempt < len(delays) && ctx.Err() == nil
		var wait time.Duration
		if attempt < len(delays) {
			wait = delays[attempt]
		}
		if err != nil {
			var unreachable *UnreachableError
			if !retry || !errors.As(err, &unreachable) || (attempt >= localRetries && !c.met.Load() && refusedHere(err)) {
				return err
			}
		} else if status >= 400 {
			apiErr := ErrorOf(status, answer)
			apiErr.RetryAfter = retryAfter
			why = apiErr
			// Kantel's own answer is the call's outcome, even a 503, unless it says when to come back; a proxy's failure,
			// which never said what Kantel did, is sent again.
			if retryAfter > 0 && apiErr.Code == "unavailable" && kantelAnswered(answer) {
				deadline, ends := ctx.Deadline()
				wait = Spread(retryAfter)
				if !comesBack || o.ownWait || attempt >= busyRetries || retryAfter > longestRetryAfter || (ends && time.Until(deadline) <= wait) {
					return apiErr
				}
			} else if !retry || !retriedStatuses[status] || kantelAnswered(answer) {
				return apiErr
			}
		} else {
			if o.raw != nil {
				*o.raw = append(json.RawMessage(nil), answer...)
			}
			if call.Out != nil && len(bytes.TrimSpace(answer)) > 0 {
				if err := json.Unmarshal(answer, call.Out); err != nil {
					return fmt.Errorf("Kantel's answer to %s %s isn't what this kantel expects: %w", call.Method, call.Path, err)
				}
			}
			return nil
		}
		if attempt == 0 && c.Retrying != nil && !o.ownWait {
			c.Retrying(why)
		}
		if err := c.sleep(ctx, wait); err != nil {
			return err
		}
	}
}

// refusedHere is whether err is this machine itself refusing a connection: nothing listens at the address.
func refusedHere(err error) bool {
	var dial *net.OpError
	if !errors.Is(err, syscall.ECONNREFUSED) || !errors.As(err, &dial) {
		return false
	}
	at, ok := dial.Addr.(*net.TCPAddr)
	return ok && at.IP.IsLoopback()
}

func (c *Client) sleep(ctx context.Context, d time.Duration) error {
	if c.Sleep != nil {
		return c.Sleep(ctx, d)
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// send sends a call once: its answer, its status and, on a 503, the wait its Retry-After asks for in seconds.
func (c *Client) send(ctx context.Context, call Call, body []byte, key string, o callOptions, again bool) ([]byte, int, time.Duration, error) {
	target := strings.TrimRight(c.BaseURL, "/") + call.Path
	if len(call.Query) > 0 {
		target += "?" + call.Query.Encode()
	}
	var reader io.Reader
	switch {
	case call.Raw != nil:
		reader = call.Raw
	case body != nil:
		reader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, call.Method, target, reader)
	if err != nil {
		return nil, 0, 0, err
	}
	// A part of a file, whose length net/http doesn't know: said, so it isn't sent chunked.
	if section, ok := call.Raw.(*io.SectionReader); ok {
		req.ContentLength = section.Size()
	}
	req.Header.Set("Accept", "application/json")
	if c.UserAgent != "" {
		req.Header.Set("User-Agent", c.UserAgent)
	}
	if c.Token != "" {
		req.Header.Set("Authorization", "Bearer "+c.Token)
	}
	switch {
	case call.Raw != nil:
		req.Header.Set("Content-Type", call.ContentType)
	case body != nil:
		req.Header.Set("Content-Type", "application/json")
	}
	if key != "" {
		if again {
			req.Header.Set("Idempotency-Key", key)
		} else {
			// Go's transport resends a request by itself when a reused connection drops, if it carries an
			// Idempotency-Key under that (canonical) name, with a body or without one. A call this client sends once
			// (an older control plane may ignore the key on it) must never be: under a name the transport doesn't look
			// up, the key still goes out (header names are case-insensitive on the wire) and nothing replays it.
			req.Header["idempotency-key"] = []string{key}
		}
	}
	if o.requestID != "" {
		req.Header.Set("Kantel-Request-Id", o.requestID)
	}
	if !again && req.Body != nil {
		// And a body that can't be read again can't be resent either.
		req.GetBody = nil
	}
	base := c.HTTP
	if base == nil {
		base = DefaultHTTP
	}
	// The bearer goes only to the origin it was given for: a redirect to another scheme, host or port is refused,
	// not followed with the credential (or without it, to an answer that isn't Kantel's).
	client := *base
	from := origin(c.BaseURL)
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if origin(next.URL.String()) != from {
			return &RedirectError{From: from, To: origin(next.URL.String())}
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		if base.CheckRedirect != nil {
			return base.CheckRedirect(next, via)
		}
		return nil
	}
	res, err := client.Do(req)
	if !refusedHere(err) {
		c.met.Store(true)
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, 0, 0, ctx.Err()
		}
		var redirect *RedirectError
		if errors.As(err, &redirect) {
			return nil, 0, 0, redirect
		}
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return nil, 0, 0, &UnreachableError{Origin: origin(c.BaseURL), Err: err}
	}
	defer res.Body.Close()
	answer, err := io.ReadAll(io.LimitReader(res.Body, maxAnswer+1))
	if err != nil {
		return nil, 0, 0, &UnreachableError{Origin: origin(c.BaseURL), Err: err}
	}
	if len(answer) > maxAnswer {
		return nil, 0, 0, fmt.Errorf("the answer to %s %s from %s is larger than %d MiB, the most kantel reads", call.Method, call.Path,
			origin(c.BaseURL), maxAnswer>>20)
	}
	if res.StatusCode >= 400 && !strings.Contains(res.Header.Get("Content-Type"), "application/json") {
		// A proxy's page, not Kantel's JSON: its code comes from the status alone.
		return []byte{}, res.StatusCode, 0, nil
	}
	var retryAfter time.Duration
	if seconds, err := strconv.Atoi(res.Header.Get("Retry-After")); err == nil && res.StatusCode == http.StatusServiceUnavailable {
		retryAfter = time.Duration(seconds) * time.Second
	}
	return answer, res.StatusCode, retryAfter, nil
}

// kantelAnswered says whether an error's body is Kantel's own, {"error": {"code": …}}.
func kantelAnswered(answer []byte) bool {
	var body struct {
		Error *struct {
			Code *string `json:"code"`
		} `json:"error"`
	}
	return json.Unmarshal(answer, &body) == nil && body.Error != nil && body.Error.Code != nil
}

// ErrorOf is Kantel's refusal as its answer has it: its error's code, message, details and reason, or the nearest code to
// the status where the answer is no JSON of Kantel's, such as a proxy's page. It is for a call Do doesn't make, as to a
// signed URL; Do answers it already.
func ErrorOf(status int, answer []byte) *Error {
	var body struct {
		Error *struct {
			Code    string         `json:"code"`
			Message string         `json:"message"`
			Details map[string]any `json:"details"`
		} `json:"error"`
	}
	_ = json.Unmarshal(answer, &body)
	e := &Error{Status: status}
	if body.Error != nil {
		e.Code, e.Message, e.Details = body.Error.Code, body.Error.Message, body.Error.Details
	}
	if e.Code == "" {
		if status == http.StatusUnauthorized {
			e.Code = "unauthenticated"
		} else {
			e.Code = "unavailable"
		}
	}
	if e.Message == "" {
		e.Message = fmt.Sprintf("Kantel answered %d", status)
	}
	if reason, ok := e.Details["reason"].(string); ok {
		e.Reason = reason
	}
	return e
}

// origin is a URL's scheme and host: https://kantel.example.
func origin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	return u.Scheme + "://" + u.Host
}

func newUUID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:])
}
