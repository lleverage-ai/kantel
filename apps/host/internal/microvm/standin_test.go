package microvm

import (
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// standInHost is a host whose Firecracker is fctest.StandIn, with a dry-run network.
func standInHost(t *testing.T, launches, runs string) (*Manager, *network.Manager) {
	t.Helper()
	// A short directory: a Unix socket's path is at most 108 bytes.
	root, err := os.MkdirTemp("", "kh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	firecracker := fctest.StandIn(t, root, launches, runs)
	netm, err := network.New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	m, err := New(Config{Root: root, Sizes: DefaultSizes, SpoolMaxMiB: -1, Network: netm, Firecracker: firecracker, Rootfs: filepath.Join(root, "rootfs.ext4"), Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	m.holdGrowth.Store(true)
	t.Cleanup(func() {
		for _, info := range m.List() {
			_ = m.Delete(t.Context(), info.ID)
		}
		m.Close()
	})
	return m, netm
}

// writeFiles writes files, by their paths in dir.
func writeFiles(t *testing.T, dir string, files map[string]string) {
	t.Helper()
	for name, text := range files {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

// savedMemory writes a snapshot with memory for m to restore.
func savedMemory(t *testing.T, m *Manager, id string) {
	t.Helper()
	raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: id, SandboxID: "sbx_from", Kind: "saved", Memory: true, Tier: Tier}, Size: "default"})
	writeFiles(t, m.snapshotDir(id), map[string]string{"meta.json": string(raw), "state": "state", "mem": "mem", fc.DiskFile: "disk"})
}

// leavesNoLink checks that the link made for a start that failed was removed since, and that its slot is free.
func leavesNoLink(t *testing.T, netm *network.Manager) {
	t.Helper()
	made := slices.Index(netm.Commands, "ip tuntap add dev kt1 mode tap user 0")
	if made < 0 || !slices.Contains(netm.Commands[made:], "ip link del kt1") {
		t.Errorf("no link made, or it stays: %q", netm.Commands)
	}
	link, err := netm.Add(network.EgressNone)
	if err != nil || link.Slot != 1 {
		t.Errorf("its slot isn't free: %+v %v", link, err)
	}
	netm.Remove(link)
}
