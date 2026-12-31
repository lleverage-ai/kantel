//go:build vmtest

package microvm

import (
	"path/filepath"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
)

// confined is what the real-VM tests start their VMs with, as a host does.
func confined(t *testing.T, firecracker, spool string) *fc.Confiner {
	t.Helper()
	c, err := fc.NewConfiner(t.Context(), firecracker, filepath.Join(t.TempDir(), "trial"), spool, filepath.Join(t.TempDir(), "groups"))
	if err != nil {
		t.Fatal(err)
	}
	return c
}
