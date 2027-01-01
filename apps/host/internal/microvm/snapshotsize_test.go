package microvm

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// writeSnapshot makes a snapshot's directory and meta.json under m, recording recorded as its size.
func writeSnapshot(t *testing.T, m *Manager, id, kind string, createdAt, recorded int64) string {
	t.Helper()
	dir := m.snapshotDir(id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: id, SandboxID: "sbx_1", Kind: kind, CreatedAt: createdAt, SizeBytes: recorded}})
	if err := os.WriteFile(filepath.Join(dir, "meta.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

// A snapshot is measured as its files are on the disk now: a sparse disk's holes take nothing, a memory file still in
// RAM (a symlink into the spool) and its bundle drives' links to the bundle cache count nothing. A file linked into two snapshots is in both's
// size, in neither's unique bytes, and in one shared group of the two.
func TestMeasuredSnapshotsCountWhatIsOnTheDisk(t *testing.T) {
	root := t.TempDir()
	m := &Manager{cfg: Config{Root: root}}
	older := writeSnapshot(t, m, "snap_old", "auto", 1, 1<<40)
	// A disk of 64 MiB with 1 MiB written: sparse.
	disk, err := os.Create(filepath.Join(older, fc.DiskFile))
	if err != nil {
		t.Fatal(err)
	}
	if err := disk.Truncate(64 << 20); err != nil {
		t.Fatal(err)
	}
	if _, err := disk.WriteAt(make([]byte, 1<<20), 0); err != nil {
		t.Fatal(err)
	}
	_ = disk.Close()
	if err := os.WriteFile(filepath.Join(older, "mem"), make([]byte, 2<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	newer := writeSnapshot(t, m, "snap_new", "auto", 2, 1<<40)
	// Its memory is the older one's file, linked; its state is still in RAM; it links a bundle image.
	if err := os.Link(filepath.Join(older, "mem"), filepath.Join(newer, "mem")); err != nil {
		t.Fatal(err)
	}
	spooled := filepath.Join(t.TempDir(), "spooled.mem")
	if err := os.WriteFile(spooled, make([]byte, 4<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(spooled, filepath.Join(newer, "state")); err != nil {
		t.Fatal(err)
	}
	digest := "sha256:" + strings.Repeat("ab", 32)
	testBundleCache(t, m, digest, make([]byte, 1<<20))
	if err := os.Link(m.cfg.Bundles.Image(digest), filepath.Join(newer, bundleDriveFile(0))); err != nil {
		t.Fatal(err)
	}

	snaps, shared := m.MeasuredSnapshots("")
	got := map[string]proto.SnapshotInfo{}
	for _, snap := range snaps {
		got[snap.ID] = snap
	}
	mem := m.snapshotBytes(filepath.Join(older, "mem"))
	oldDisk := m.snapshotBytes(filepath.Join(older, fc.DiskFile))
	if oldDisk >= 8<<20 {
		t.Fatalf("the sparse disk's holes were counted: %d bytes", oldDisk)
	}
	oldMeta, newMeta := m.snapshotBytes(filepath.Join(older, "meta.json")), m.snapshotBytes(filepath.Join(newer, "meta.json"))
	if s := got["snap_old"]; s.SizeBytes != oldDisk+mem+oldMeta || s.UniqueBytes != oldDisk+oldMeta {
		t.Fatalf("the older snapshot: %d bytes, %d its own", s.SizeBytes, s.UniqueBytes)
	}
	if s := got["snap_new"]; s.SizeBytes != mem+newMeta || s.UniqueBytes != newMeta {
		t.Fatalf("the newer snapshot: %d bytes, %d its own", s.SizeBytes, s.UniqueBytes)
	}
	if want := []proto.SharedBytes{{Snapshots: []string{"snap_new", "snap_old"}, Bytes: mem}}; !reflect.DeepEqual(shared, want) {
		t.Fatalf("shared %+v, want %+v", shared, want)
	}
	// Snapshots still answers what was recorded, without measuring.
	for _, snap := range m.Snapshots("") {
		if snap.SizeBytes != 1<<40 {
			t.Fatalf("Snapshots measured %s: %d", snap.ID, snap.SizeBytes)
		}
	}
	// One sandbox's list has only its own, and only the groups they are in.
	if snaps, shared := m.MeasuredSnapshots("sbx_other"); len(snaps) != 0 || len(shared) != 0 {
		t.Fatalf("another sandbox's list has %d snapshots and %d groups", len(snaps), len(shared))
	}
}

// A keep (snapshot.keep) answers what of it is its own and the groups it shares, as the next snapshot.list measures
// them, so the control plane records the size a refresh then gives.
func TestKeepSnapshotAnswersWhatTheListMeasures(t *testing.T) {
	root := t.TempDir()
	m := &Manager{cfg: Config{Root: root}}
	source := writeSnapshot(t, m, "snap_auto", "auto", 1, 0)
	if err := os.WriteFile(filepath.Join(source, fc.DiskFile), make([]byte, 1<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	kept, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_kept", From: "snap_auto", Name: "kept"})
	if err != nil {
		t.Fatal(err)
	}
	snaps, shared := m.MeasuredSnapshots("")
	for _, snap := range snaps {
		if snap.ID == kept.ID && (snap.SizeBytes != kept.SizeBytes || snap.UniqueBytes != kept.UniqueBytes) {
			t.Fatalf("the keep answered %d bytes, %d its own; the list measures %d, %d", kept.SizeBytes, kept.UniqueBytes, snap.SizeBytes, snap.UniqueBytes)
		}
	}
	if !reflect.DeepEqual(kept.Shared, shared) || len(shared) != 1 || shared[0].Bytes != m.snapshotBytes(filepath.Join(source, fc.DiskFile)) {
		t.Fatalf("the keep shares %+v; the list %+v", kept.Shared, shared)
	}
	// Its meta.json keeps none of it: the next measure is the host's to make.
	meta, err := m.readSnapshot(kept.ID)
	if err != nil || meta.UniqueBytes != 0 || meta.Shared != nil {
		t.Fatalf("the kept meta: %+v, %v", meta.SnapshotInfo, err)
	}
}

// KeepSnapshot matches MeasuredSnapshots across fast paths (source alone, source + VM memory links, bundle cache
// exclusions, deleted source) and fallback paths (another snapshot also sharing all or some files).
func TestKeepSnapshotMatchesMeasuredAcrossSharingCases(t *testing.T) {
	checkMatchesList := func(t *testing.T, m *Manager, kept proto.SnapshotInfo) {
		t.Helper()
		snaps, shared := m.MeasuredSnapshots("")
		var listed *proto.SnapshotInfo
		for i := range snaps {
			if snaps[i].ID == kept.ID {
				listed = &snaps[i]
				break
			}
		}
		if listed == nil {
			t.Fatalf("%s missing from MeasuredSnapshots", kept.ID)
		}
		if kept.SizeBytes != listed.SizeBytes || kept.UniqueBytes != listed.UniqueBytes {
			t.Fatalf("%s: kept (%d, %d) != listed (%d, %d)", kept.ID, kept.SizeBytes, kept.UniqueBytes, listed.SizeBytes, listed.UniqueBytes)
		}
		var wantShared []proto.SharedBytes
		for _, g := range shared {
			for _, id := range g.Snapshots {
				if id == kept.ID {
					wantShared = append(wantShared, g)
					break
				}
			}
		}
		if !reflect.DeepEqual(kept.Shared, wantShared) {
			t.Fatalf("%s: kept shared %+v != listed %+v", kept.ID, kept.Shared, wantShared)
		}
	}

	t.Run("with VM memory links and bundle cache", func(t *testing.T) {
		root := t.TempDir()
		m := &Manager{cfg: Config{Root: root}}
		digest := "sha256:" + strings.Repeat("cd", 32)
		testBundleCache(t, m, digest, make([]byte, 1<<20))
		vmDir := filepath.Join(root, "sandboxes", "sbx_1", "vm")
		if err := os.MkdirAll(vmDir, 0o700); err != nil {
			t.Fatal(err)
		}
		srcDir := m.snapshotDir("snap_auto")
		if err := os.MkdirAll(srcDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(srcDir, fc.DiskFile), make([]byte, 1<<20), 0o600); err != nil {
			t.Fatal(err)
		}
		for _, f := range []string{"state", "mem"} {
			p := filepath.Join(vmDir, f)
			if err := os.WriteFile(p, make([]byte, 64<<10), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.Link(p, filepath.Join(srcDir, f)); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Link(m.cfg.Bundles.Image(digest), filepath.Join(srcDir, bundleDriveFile(0))); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(snapshotMeta{
			SnapshotInfo: proto.SnapshotInfo{ID: "snap_auto", SandboxID: "sbx_1", Kind: "auto", CreatedAt: 1, Memory: true},
			BundleDrives: 1,
			BundleSlots:  []string{digest},
		})
		if err := os.WriteFile(filepath.Join(srcDir, "meta.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		kept, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_kept", From: "snap_auto", Name: "kept"})
		if err != nil {
			t.Fatal(err)
		}
		checkMatchesList(t, m, kept)
	})

	t.Run("third snapshot shares all files (kept twice)", func(t *testing.T) {
		root := t.TempDir()
		m := &Manager{cfg: Config{Root: root}}
		source := writeSnapshot(t, m, "snap_auto", "auto", 1, 0)
		if err := os.WriteFile(filepath.Join(source, fc.DiskFile), make([]byte, 1<<20), 0o600); err != nil {
			t.Fatal(err)
		}
		first, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_kept_1", From: "snap_auto", Name: "k1"})
		if err != nil {
			t.Fatal(err)
		}
		checkMatchesList(t, m, first)
		second, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_kept_2", From: "snap_auto", Name: "k2"})
		if err != nil {
			t.Fatal(err)
		}
		checkMatchesList(t, m, second)
		if len(second.Shared) != 1 || !reflect.DeepEqual(second.Shared[0].Snapshots, []string{"snap_auto", "snap_kept_1", "snap_kept_2"}) {
			t.Fatalf("second shared: %+v", second.Shared)
		}
	})

	t.Run("third snapshot shares only memory (split shared groups)", func(t *testing.T) {
		root := t.TempDir()
		m := &Manager{cfg: Config{Root: root}}
		srcDir := m.snapshotDir("snap_auto")
		if err := os.MkdirAll(srcDir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(srcDir, fc.DiskFile), make([]byte, 1<<20), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(srcDir, "state"), make([]byte, 16<<10), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(srcDir, "mem"), make([]byte, 512<<10), 0o600); err != nil {
			t.Fatal(err)
		}
		raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: "snap_auto", SandboxID: "sbx_1", Kind: "auto", CreatedAt: 1, Memory: true}})
		if err := os.WriteFile(filepath.Join(srcDir, "meta.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		other := writeSnapshot(t, m, "snap_other", "saved", 2, 0)
		if err := os.Link(filepath.Join(srcDir, "mem"), filepath.Join(other, "mem")); err != nil {
			t.Fatal(err)
		}
		kept, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_kept", From: "snap_auto", Name: "kept"})
		if err != nil {
			t.Fatal(err)
		}
		checkMatchesList(t, m, kept)
		if len(kept.Shared) != 2 {
			t.Fatalf("want 2 shared groups (disk+state with auto, mem with auto+other), got %+v", kept.Shared)
		}
	})

	t.Run("source removed before measurement", func(t *testing.T) {
		root := t.TempDir()
		m := &Manager{cfg: Config{Root: root}}
		dir := writeSnapshot(t, m, "snap_kept", "saved", 1, 0)
		if err := os.WriteFile(filepath.Join(dir, fc.DiskFile), make([]byte, 64<<10), 0o600); err != nil {
			t.Fatal(err)
		}
		held, unique, shared := m.measureKeptSnapshot("snap_kept", "snap_gone", "sbx_1")
		if held == 0 || held != unique || len(shared) != 0 {
			t.Fatalf("gone source: held=%d unique=%d shared=%+v", held, unique, shared)
		}
	})

	t.Run("skips unrelated snapshots when link counts are accounted for", func(t *testing.T) {
		root := t.TempDir()
		m := &Manager{cfg: Config{Root: root}}
		source := writeSnapshot(t, m, "snap_auto", "auto", 1, 0)
		if err := os.WriteFile(filepath.Join(source, fc.DiskFile), make([]byte, 64<<10), 0o600); err != nil {
			t.Fatal(err)
		}
		// An unrelated snapshot whose meta.json would block if KeepSnapshot scanned all snapshots.
		slow := m.snapshotDir("snap_slow")
		if err := os.MkdirAll(slow, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := syscall.Mkfifo(filepath.Join(slow, "meta.json"), 0o600); err != nil {
			t.Skip("no named pipes here:", err)
		}
		kept, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_kept", From: "snap_auto", Name: "kept"})
		if err != nil {
			t.Fatal(err)
		}
		if len(kept.Shared) != 1 || kept.SizeBytes == 0 {
			t.Fatalf("unexpected kept info: %+v", kept)
		}
	})
}

// BenchmarkKeepSnapshot measures KeepSnapshot on a host already holding 500 other snapshots.
func BenchmarkKeepSnapshot(b *testing.B) {
	for _, withMem := range []bool{false, true} {
		name := "disk_only_500_snaps"
		if withMem {
			name = "with_vm_mem_500_snaps"
		}
		b.Run(name, func(b *testing.B) {
			root := b.TempDir()
			m := &Manager{cfg: Config{Root: root}}
			for i := range 500 {
				id := fmt.Sprintf("snap_other_%04d", i)
				dir := m.snapshotDir(id)
				if err := os.MkdirAll(dir, 0o700); err != nil {
					b.Fatal(err)
				}
				raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: id, SandboxID: "sbx_other", Kind: "saved", CreatedAt: int64(i + 1)}})
				if err := os.WriteFile(filepath.Join(dir, "meta.json"), raw, 0o600); err != nil {
					b.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, fc.DiskFile), []byte("disk"), 0o600); err != nil {
					b.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, "disk.map"), []byte("map"), 0o600); err != nil {
					b.Fatal(err)
				}
			}
			srcDir := m.snapshotDir("snap_src")
			if err := os.MkdirAll(srcDir, 0o700); err != nil {
				b.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(srcDir, fc.DiskFile), make([]byte, 4096), 0o600); err != nil {
				b.Fatal(err)
			}
			if withMem {
				vmDir := filepath.Join(root, "sandboxes", "sbx_1", "vm")
				if err := os.MkdirAll(vmDir, 0o700); err != nil {
					b.Fatal(err)
				}
				for _, f := range []string{"state", "mem"} {
					p := filepath.Join(vmDir, f)
					if err := os.WriteFile(p, make([]byte, 4096), 0o600); err != nil {
						b.Fatal(err)
					}
					if err := os.Link(p, filepath.Join(srcDir, f)); err != nil {
						b.Fatal(err)
					}
				}
			}
			raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: "snap_src", SandboxID: "sbx_1", Kind: "auto", CreatedAt: 1000, Memory: withMem}})
			if err := os.WriteFile(filepath.Join(srcDir, "meta.json"), raw, 0o600); err != nil {
				b.Fatal(err)
			}
			b.ResetTimer()
			for i := range b.N {
				id := fmt.Sprintf("snap_kept_%d", i)
				if _, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: id, From: "snap_src", Name: "kept"}); err != nil {
					b.Fatal(err)
				}
				b.StopTimer()
				_ = os.RemoveAll(m.snapshotDir(id))
				b.StartTimer()
			}
		})
	}
}
