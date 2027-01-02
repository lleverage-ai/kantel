package kantel

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// A fake Kantel for the tests: routes by "METHOD /v1/path", answering what the route returns (a reply as it is,
// else JSON), and recording each call.

type call struct {
	Method, Path string
	Query        map[string][]string
	Body         map[string]any
	Raw          []byte
	Auth         string
	Key          string
}

// reply is an answer with a status, for a route that fails.
type reply struct {
	Status int
	Body   any
	// Text is sent as it is, not as JSON (a proxy's page).
	Text string
	// RetryAfter is sent as the header, where it isn't empty.
	RetryAfter string
}

func kantelError(status int, code, message string) reply {
	return reply{Status: status, Body: map[string]any{"error": map[string]any{"code": code, "message": message}}}
}

// routes answer calls; an http.HandlerFunc as the answer writes it itself.
type routes map[string]func(call) any

type fake struct {
	server *httptest.Server
	mu     sync.Mutex
	calls  []call
}

func newFake(t *testing.T, r routes) *fake {
	f := &fake{}
	f.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		raw, _ := io.ReadAll(req.Body)
		c := call{Method: req.Method, Path: req.URL.Path, Query: req.URL.Query(), Raw: raw,
			Auth: req.Header.Get("Authorization"), Key: req.Header.Get("Idempotency-Key")}
		_ = json.Unmarshal(raw, &c.Body)
		f.mu.Lock()
		f.calls = append(f.calls, c)
		f.mu.Unlock()
		route, ok := r[req.Method+" "+req.URL.Path]
		if !ok {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(404)
			_, _ = w.Write([]byte(`{"error":{"code":"not_found","message":"No route ` + req.Method + " " + req.URL.Path + `"}}`))
			return
		}
		answer := route(c)
		if stream, ok := answer.(http.HandlerFunc); ok {
			stream(w, req)
			return
		}
		status := 200
		if rep, ok := answer.(reply); ok {
			status = rep.Status
			if rep.RetryAfter != "" {
				w.Header().Set("Retry-After", rep.RetryAfter)
			}
			if rep.Text != "" {
				w.Header().Set("Content-Type", "text/html")
				w.WriteHeader(status)
				_, _ = w.Write([]byte(rep.Text))
				return
			}
			answer = rep.Body
		}
		if answer == nil {
			w.WriteHeader(204)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(answer)
	}))
	t.Cleanup(f.server.Close)
	return f
}

func (f *fake) Calls() []call {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]call(nil), f.calls...)
}

func (f *fake) Lines() []string {
	var out []string
	for _, c := range f.Calls() {
		out = append(out, c.Method+" "+c.Path)
	}
	return out
}

type result struct {
	Code           int
	Stdout, Stderr string
	Calls          []call
	Opened         []string
	// Slept is each wait the run asked for, in order.
	Slept []time.Duration
}

type opts struct {
	routes routes
	env    cli.Env
	stdin  string
	// stdinFrom is stdin in place of it, for one that isn't a text.
	stdinFrom io.Reader
	// stdout and stderr are where its output goes, in place of the result's.
	stdout, stderr io.Writer
	tty            bool
	// stdinTTY is stdin a terminal, as when a person types the command and pipes nothing in.
	stdinTTY bool
	// columns is how wide the terminal is.
	columns int
	// configDir is the config directory; default a temporary one.
	configDir string
	// home and cwd are the home and working directories; default the config directory.
	home, cwd string
}

// run runs kantel with argv against a fake Kantel.
func run(t *testing.T, argv []string, o opts) result {
	t.Helper()
	f := newFake(t, o.routes)
	env := o.env
	if env == nil {
		env = cli.Env{"KANTEL_URL": f.server.URL, "KANTEL_API_KEY": "ksk_test"}
	}
	for k, v := range env {
		if v == "$FAKE" {
			env[k] = f.server.URL
		}
	}
	dir := o.configDir
	if dir == "" {
		dir = t.TempDir()
	}
	home, cwd := dir, dir
	if o.home != "" {
		home = o.home
	}
	if o.cwd != "" {
		cwd = o.cwd
	}
	var stdout, stderr bytes.Buffer
	var out, errs io.Writer = &stdout, &stderr
	if o.stdout != nil {
		out = o.stdout
	}
	if o.stderr != nil {
		errs = o.stderr
	}
	var in io.Reader = strings.NewReader(o.stdin)
	if o.stdinFrom != nil {
		in = o.stdinFrom
	}
	var opened []string
	var slept []time.Duration
	var sleptMu sync.Mutex
	code := cli.Run(Program(), argv, &cli.IO{
		Stdout: out, Stderr: errs, Stdin: in,
		StdoutTTY: o.tty, StderrTTY: o.tty, StdinTTY: o.stdinTTY, Columns: o.columns, Env: env, Home: home, ConfigDir: dir, Cwd: cwd,
		HTTP: f.server.Client(), Now: time.Now,
		Sleep: func(_ context.Context, d time.Duration) error {
			sleptMu.Lock()
			defer sleptMu.Unlock()
			slept = append(slept, d)
			return nil
		},
		OpenURL: func(u string) { opened = append(opened, u) },
	})
	return result{Code: code, Stdout: stdout.String(), Stderr: stderr.String(), Calls: f.Calls(), Opened: opened, Slept: slept}
}

func sandbox(fields map[string]any) map[string]any {
	s := map[string]any{
		"id": "sbx_test1", "accountId": "acc_1", "name": "brisk-otter", "subdomain": "brisk-otter", "type": "isolate",
		"state": "running", "visibility": "private", "capabilities": map[string]any{}, "labels": map[string]any{},
		"autoStopMinutes": 60, "grants": []any{}, "createdBy": map[string]any{"kind": "user", "id": "usr_1"},
		"createdAt": time.Now().UnixMilli(), "cost": map[string]any{"currency": "USD", "ratePerHour": 0.01, "total": 0.02},
		"usage": map[string]any{"runningSeconds": 120},
	}
	for k, v := range fields {
		s[k] = v
	}
	return s
}

func eq[T comparable](t *testing.T, what string, got, want T) {
	t.Helper()
	if got != want {
		t.Errorf("%s: got %v, want %v", what, got, want)
	}
}

func contains(t *testing.T, what, got, want string) {
	t.Helper()
	if !strings.Contains(got, want) {
		t.Errorf("%s: %q doesn't contain %q", what, got, want)
	}
}
