package isolate

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func hasSnapshot(t *testing.T, m *Manager, id string) bool {
	t.Helper()
	has, err := m.HasSnapshot(id)
	if err != nil {
		t.Fatal(err)
	}
	return has
}

// A record or a manifest that is there and can't be read is a failure, in everything that asks for the snapshot, and the
// snapshot stays: only one that isn't there is not found.
func TestASnapshotThatCantBeReadIsNotSaidToHaveGone(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir(), AutoSnapshots: 5}, log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	asks := map[string]func(id string) error{
		"has":    func(id string) error { _, err := m.HasSnapshot(id); return err },
		"delete": m.DeleteSnapshot,
		"keep": func(id string) error {
			_, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_k", From: id})
			return err
		},
		"create": func(id string) error { _, err := m.snapshotManifest(id, "acct"); return err },
		"list":   func(id string) error { _, err := m.SnapshotFiles(t.Context(), id, "/workspace"); return err },
		"read":   func(id string) error { _, _, err := m.SnapshotRead(t.Context(), id, "/workspace/a", 1); return err },
	}
	for _, tc := range []struct {
		name, file string
		asks       []string
	}{
		{"its record", "meta.json", []string{"has", "delete", "keep", "create", "list", "read"}},
		{"its manifest", "manifest.json", []string{"keep", "create", "list", "read"}},
	} {
		for how, spoil := range map[string]func(path string) error{
			"cut short":  func(path string) error { return os.Truncate(path, 1) },
			"unreadable": func(path string) error { _ = os.Remove(path); return os.Mkdir(path, 0o700) },
		} {
			writeAuto(t, m, "snap_a", 1)
			if err := spoil(filepath.Join(m.snapshotDir("snap_a"), tc.file)); err != nil {
				t.Fatal(err)
			}
			for _, ask := range tc.asks {
				if err := asks[ask]("snap_a"); err == nil || proto.IsNotFound(err) {
					t.Errorf("%s with %s %s: %v", ask, tc.name, how, err)
				}
			}
			if _, err := os.Stat(m.snapshotDir("snap_a")); err != nil {
				t.Errorf("%s %s: the snapshot went: %v", tc.name, how, err)
			}
			_ = os.RemoveAll(m.snapshotDir("snap_a"))
		}
	}
	if hasSnapshot(t, m, "snap_none") || hasSnapshot(t, m, "../snap") {
		t.Error("it has a snapshot that isn't there")
	}
}
