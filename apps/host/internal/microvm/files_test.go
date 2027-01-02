package microvm

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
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
