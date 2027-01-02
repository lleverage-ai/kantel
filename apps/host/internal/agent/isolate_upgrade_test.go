package agent

import (
	"errors"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// A native host installed with workerd, which ran every account's isolates as the host's own user, doesn't run it: it says to
// run the install command again, which brings kantel-isolate.
func TestANativeHostDoesntRunWorkerd(t *testing.T) {
	root := t.TempDir()
	// What an install from before kantel-isolate left: workerd and its worker, at their default paths.
	for p, mode := range map[string]os.FileMode{filepath.Join("bin", "workerd"): 0o755, filepath.Join("isolate", "config.capnp"): 0o644} {
		p = filepath.Join(root, p)
		if err := errors.Join(os.MkdirAll(filepath.Dir(p), 0o755), os.WriteFile(p, []byte("#!/bin/sh\nexit 1\n"), mode)); err != nil {
			t.Fatal(err)
		}
	}
	cfg := Config{Root: root, Tiers: []string{"isolate"}, IsolateRuntime: "native", Egress: "open"}
	cfg.Defaults()
	h, err := New(cfg, "test", slog.New(slog.DiscardHandler))
	if err == nil {
		h.Close()
		t.Fatal("it started")
	}
	if !strings.Contains(err.Error(), "install command") {
		t.Errorf("it doesn't say what to do: %v", err)
	}
}
