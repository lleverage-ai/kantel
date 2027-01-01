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
	"os"
	"path/filepath"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func benchManager(b *testing.B, files int) *Manager {
	b.Helper()
	root := b.TempDir()
	m := &Manager{
		cfg:       Config{Root: root, AutoSnapshots: 5},
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sandboxes: map[string]*sandbox{},
		runtimes:  map[string]*runtime{},
	}
	dir := filepath.Join(root, "sandboxes", "iso_1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		b.Fatal(err)
	}
	man := Manifest{"src": {Kind: "dir"}}
	sha, err := m.putBlob("acct", []byte("hello\n"))
	if err != nil {
		b.Fatal(err)
	}
	for i := range files {
		man[fmt.Sprintf("src/file_%04d.txt", i)] = Entry{Kind: "file", SHA: sha, Size: 6, Mode: 0o644}
	}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), man); err != nil {
		b.Fatal(err)
	}
	m.sandboxes["iso_1"] = &sandbox{dir: dir, meta: meta{ID: "iso_1", Owner: "acct", State: proto.StateRunning}}
	rawMan, err := json.Marshal(map[string]any{"exitCode": 0, "stdout": "ok\n", "manifest": man})
	if err != nil {
		b.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write(rawMan)
	}))
	b.Cleanup(srv.Close)
	m.runtimes["acct"] = &runtime{
		done: make(chan struct{}),
		client: &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", srv.Listener.Addr().String())
		}}},
	}
	return m
}

func BenchmarkExecUnchanged(b *testing.B) {
	for _, n := range []int{50, 500} {
		b.Run(fmt.Sprintf("%d_files", n), func(b *testing.B) {
			m := benchManager(b, n)
			ctx := b.Context()
			b.ReportAllocs()
			b.ResetTimer()
			for b.Loop() {
				if _, err := m.Exec(ctx, proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkReadFile(b *testing.B) {
	for _, n := range []int{50, 500} {
		b.Run(fmt.Sprintf("%d_files", n), func(b *testing.B) {
			m := benchManager(b, n)
			ctx := b.Context()
			b.ReportAllocs()
			b.ResetTimer()
			for b.Loop() {
				if _, err := m.ReadFile(ctx, proto.FileParams{SandboxID: "iso_1", Path: "/workspace/src/file_0000.txt"}); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
