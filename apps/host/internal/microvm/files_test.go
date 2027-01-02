package microvm

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func TestDeleteMissingFileReturnsNotFound(t *testing.T) {
	dir, err := os.MkdirTemp("", "vsock")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	uds := filepath.Join(dir, "v.sock")
	ln, err := net.Listen("unix", uds)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: (&guest.Server{}).Handler()}
	t.Cleanup(func() { srv.Close() })
	go func() { _ = srv.Serve(fctest.VsockListener{Listener: ln}) }()

	s := &sandbox{meta: meta{ID: "sbx_f", State: proto.StateRunning}, guest: guest.NewClient(uds)}
	m := &Manager{sandboxes: map[string]*sandbox{"sbx_f": s}}

	err = m.DeleteFile(context.Background(), proto.FileParams{
		SandboxID: "sbx_f",
		Path:      filepath.Join(t.TempDir(), "missing.txt"),
	})
	var pe *proto.Error
	if !errors.As(err, &pe) || pe.Code != proto.ErrNotFound {
		t.Fatalf("DeleteFile missing = %v, want %s", err, proto.ErrNotFound)
	}
}

// A write only where nothing is says in the host's own codes what was there, and a guest agent from before such writes,
// which would replace the file if it were asked as for any other, is asked nothing it would take for one.
func TestAWriteOnlyWhereNothingIs(t *testing.T) {
	current := (&guest.Server{}).Handler()
	older := http.NewServeMux()
	older.Handle("PUT /files", current)
	older.Handle("GET /files", current)
	older.Handle("GET /files/list", current)
	for name, c := range map[string]struct {
		agent               http.Handler
		file, folder, there string
	}{
		"now":      {current, proto.ErrExists, proto.ErrConflict, ""},
		"an older": {older, proto.ErrUnsupported, proto.ErrUnsupported, proto.ErrUnsupported},
	} {
		t.Run(name, func(t *testing.T) {
			sock, err := os.MkdirTemp("", "vsock")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.RemoveAll(sock) })
			uds := filepath.Join(sock, "v.sock")
			ln, err := net.Listen("unix", uds)
			if err != nil {
				t.Fatal(err)
			}
			srv := &http.Server{Handler: c.agent}
			t.Cleanup(func() { srv.Close() })
			go func() { _ = srv.Serve(fctest.VsockListener{Listener: ln}) }()
			s := &sandbox{meta: meta{ID: "sbx_f", State: proto.StateRunning}, guest: guest.NewClient(uds)}
			m := &Manager{sandboxes: map[string]*sandbox{"sbx_f": s}}

			dir := t.TempDir()
			if err := os.WriteFile(filepath.Join(dir, "file"), []byte("theirs"), 0o644); err != nil {
				t.Fatal(err)
			}
			for path, want := range map[string]string{"file": c.file, ".": c.folder, "new": c.there} {
				p := proto.FileParams{SandboxID: "sbx_f", Path: filepath.Join(dir, path), IfAbsent: true}
				writes := map[string]func() error{
					"whole":    func() error { return m.WriteFile(t.Context(), p, []byte("ours")) },
					"streamed": func() error { _, err := m.WriteFileStream(t.Context(), p, strings.NewReader("ours")); return err },
				}
				for how, write := range writes {
					err := write()
					var refusal *proto.Error
					if got := ""; errors.As(err, &refusal) || err == nil {
						if refusal != nil {
							got = refusal.Code
						}
						if got != want {
							t.Errorf("%s, %s: %v, want %q", path, how, err, want)
						}
					} else {
						t.Errorf("%s, %s: %v", path, how, err)
					}
					if path == "new" {
						_ = os.Remove(p.Path)
					}
				}
			}
			if got, err := os.ReadFile(filepath.Join(dir, "file")); err != nil || string(got) != "theirs" {
				t.Errorf("the file there: %q, %v", got, err)
			}
			if entries, _ := os.ReadDir(dir); len(entries) != 1 {
				t.Errorf("left beside it: %v", entries)
			}
		})
	}
}
