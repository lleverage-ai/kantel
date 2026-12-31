package agent

import (
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
)

// A host that can't confine its VMs (here, for want of root) says so in its facts, or doesn't start when that is required;
// one that runs no VMs says nothing of them.
func TestFactsSayWhetherVMsAreConfined(t *testing.T) {
	if kvm, _ := hostinfo.KVM(); !kvm || os.Geteuid() == 0 {
		t.Skip("needs /dev/kvm, as anyone but root")
	}
	start := func(runtime string, required bool) (*Host, error) {
		dir := t.TempDir()
		file := func(name string) string {
			path := filepath.Join(dir, name)
			if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 1\n"), 0o755); err != nil {
				t.Fatal(err)
			}
			return path
		}
		cfg := Config{Root: filepath.Join(dir, "root"), Tiers: []string{"isolate"}, IsolateRuntime: runtime, MeshPort: -1,
			Firecracker: file("firecracker"), Kernel: file("vmlinux"), IsolateImage: file("isolate.ext4"),
			IsolateBinary: file("kantel-isolate"), IsolateAssets: dir, RequireConfinedVMs: required}
		cfg.Defaults()
		h, err := New(cfg, "test", slog.New(slog.NewTextHandler(io.Discard, nil)))
		if err == nil {
			t.Cleanup(h.Close)
		}
		return h, err
	}
	h, err := start("microvm", false)
	if err != nil {
		t.Fatal(err)
	}
	if said := h.Facts().VMsConfined; said == nil || *said {
		t.Errorf("facts say %v, not that its VMs aren't confined", said)
	}
	if _, err := start("microvm", true); err == nil || !strings.Contains(err.Error(), "requireConfinedVMs") {
		t.Errorf("required: %v", err)
	}
	if h, err := start("native", true); err != nil {
		t.Errorf("native isolates alone: %v", err)
	} else if said := h.Facts().VMsConfined; said != nil {
		t.Errorf("native isolates alone: facts say %v", *said)
	}
}

func TestRunsVMs(t *testing.T) {
	for _, c := range []struct {
		tiers   []string
		runtime string
		want    bool
	}{
		{nil, "microvm", true}, {nil, "native", true}, {[]string{"microvm"}, "native", true},
		{[]string{"isolate"}, "microvm", true}, {[]string{"isolate"}, "native", false},
	} {
		if got := (Config{Tiers: c.tiers, IsolateRuntime: c.runtime}).RunsVMs(); got != c.want {
			t.Errorf("tiers %v on %s: %v", c.tiers, c.runtime, got)
		}
	}
}
