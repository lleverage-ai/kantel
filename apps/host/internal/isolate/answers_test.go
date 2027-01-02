package isolate

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// runtimeThat is a runtime that answers every request as handler does.
func runtimeThat(t *testing.T, handler http.HandlerFunc) *runtime {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return &runtime{done: make(chan struct{}), client: &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}}}}
}

// breakOff ends the answer where it is, as a runtime that dies while it answers does.
func breakOff() { panic(http.ErrAbortHandler) }

// An answer of the runtime that breaks off, isn't whole or is larger than one may be is an error to everyone who asks for
// one, whether or not it goes on to read what the answer says.
func TestAnAnswerThatIsntWholeIsAnError(t *testing.T) {
	m := &Manager{log: slog.New(slog.DiscardHandler)}
	asks := map[string]func(ctx context.Context, r *runtime) error{
		"/healthz": func(ctx context.Context, r *runtime) error { _, err := r.health(ctx); return err },
		"/warm": func(ctx context.Context, r *runtime) error {
			return r.call(ctx, "/warm", map[string]int{"size": 1}, nil)
		},
		"/load": func(ctx context.Context, r *runtime) error {
			var loaded struct{ Hit any }
			return r.call(ctx, "/load", map[string]any{}, &loaded)
		},
		"/exec": func(ctx context.Context, r *runtime) error {
			var ran execAnswer
			return r.call(ctx, "/exec", map[string]any{}, &ran)
		},
		"/reseed": func(ctx context.Context, r *runtime) error { return m.reseed(ctx, r) },
	}
	answers := map[string]struct {
		answer http.HandlerFunc
		fails  bool
	}{
		"whole": {func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, `{"ok":true}`) }, false},
		"of a length it doesn't have": {func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("content-length", "100")
			_, _ = io.WriteString(w, `{"ok":true}`)
			breakOff()
		}, true},
		"broken off": {func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `{"ok":true}`)
			w.(http.Flusher).Flush()
			breakOff()
		}, true},
		"broken off, of an error": {func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			w.(http.Flusher).Flush()
			breakOff()
		}, true},
		"an error, larger than one may be": {func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNotFound)
			_, _ = fmt.Fprintf(w, `{"error":%q}`, strings.Repeat("x", 1<<20))
		}, true},
		"without an end": {func(w http.ResponseWriter, r *http.Request) {
			// More than any may be, whoever reads on.
			part := strings.Repeat(" ", 1<<20)
			for range 2 * maxExecAnswer >> 20 {
				if _, err := io.WriteString(w, part); err != nil {
					return
				}
			}
			_, _ = io.WriteString(w, `{"ok":true}`)
		}, true},
	}
	for path, ask := range asks {
		for what, c := range answers {
			t.Run(path+" "+what, func(t *testing.T) {
				t.Parallel()
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				err := ask(ctx, runtimeThat(t, c.answer))
				if (err != nil) != c.fails || ctx.Err() != nil {
					t.Errorf("answered %v", err)
				}
				if err != nil && len(err.Error()) > 1000 {
					t.Errorf("the error has %d bytes of the answer", len(err.Error()))
				}
			})
		}
	}
	for what, body := range map[string]string{"nothing": "", "half": `{"ok":tr`} {
		for _, path := range []string{"/healthz", "/warm", "/load", "/exec"} {
			if err := asks[path](context.Background(), runtimeThat(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, body) })); err == nil {
				t.Errorf("%s: %s was taken for an answer", path, what)
			}
		}
	}
}

// The largest answer a command's may be is taken: all the output kantel-host can send on, and a large workspace's files.
func TestALargeCommandsAnswerIsTaken(t *testing.T) {
	files := Manifest{}
	for i := range 200_000 {
		files[fmt.Sprintf("packages/some-package/src/a-directory/file-%d.ts", i)] = Entry{Kind: "file", SHA: strings.Repeat("a", 64), Size: 1, Mode: 0o644}
	}
	raw, err := json.Marshal(map[string]any{"exitCode": 0, "stdout": strings.Repeat("x", 63<<20), "manifest": files})
	if err != nil {
		t.Fatal(err)
	}
	r := runtimeThat(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write(raw) })
	var ran execAnswer
	if err := r.call(context.Background(), "/exec", map[string]any{}, &ran); err != nil || len(ran.Stdout) != 63<<20 || len(ran.Manifest) != len(files) {
		t.Fatalf("%d MiB: %v, %d of its output and %d files", len(raw)>>20, err, len(ran.Stdout), len(ran.Manifest))
	}
}
