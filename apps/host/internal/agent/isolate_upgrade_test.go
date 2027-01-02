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
	// Whether the operator asked for isolates by name, or for every tier the host can run.
	for _, tiers := range [][]string{{"isolate"}, nil} {
		var said strings.Builder
		cfg := Config{Root: root, Tiers: tiers, IsolateRuntime: "native", Egress: "open"}
		cfg.Defaults()
		h, err := New(cfg, "test", slog.New(slog.NewTextHandler(&said, nil)))
		if err == nil {
			h.Close()
			t.Fatalf("tiers %v: it started", tiers)
		}
		if !strings.Contains(err.Error(), "install command") {
			t.Errorf("tiers %v: it doesn't say what to do: %v", tiers, err)
		}
		if !strings.Contains(said.String(), "isolate tier off") || !strings.Contains(said.String(), "install command") {
			t.Errorf("tiers %v: the log doesn't say that it runs no isolates: %s", tiers, said.String())
		}
	}
}
