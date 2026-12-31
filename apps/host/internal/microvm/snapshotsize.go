package microvm

import (
	"io/fs"
	"path/filepath"
	"sort"
	"strings"
	"syscall"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// MeasuredSnapshots is Snapshots, each measured as it is on the disk now (measureSnapshots), not as it was made:
// memory spooled to RAM since flushed, a memory file pruned since. With the groups of files several of them share, of
// the snapshots listed, so the control plane can count each of those once, for the snapshot its own records say keeps
// it. For the host's snapshot.list (FeatureSnapshotSizes).
func (m *Manager) MeasuredSnapshots(sandboxID string) ([]proto.SnapshotInfo, []proto.SharedBytes) {
	all := m.snapshotsOf("")
	held, unique, shared := m.measureSnapshots(all)
	listed := map[string]bool{}
	var out []proto.SnapshotInfo
	for _, snap := range all {
		if sandboxID != "" && snap.SandboxID != sandboxID {
			continue
		}
		listed[snap.ID] = true
		info := snap.SnapshotInfo
		info.SizeBytes, info.UniqueBytes = held[snap.ID], unique[snap.ID]
		out = append(out, info)
	}
	var groups []proto.SharedBytes
	for _, group := range shared {
		for _, id := range group.Snapshots {
			if listed[id] {
				groups = append(groups, group)
				break
			}
		}
	}
	return out, groups
}

// measureSnapshots measures snaps' files on the disk now (snapshotFiles): held is all a snapshot's files take, unique
// what of that is in no other of snaps, and shared the rest, by the set of snapshots that hold it: bytes of files linked
// into several, one entry per set of holders (sorted), so the list is bounded by how they share, not by their files.
func (m *Manager) measureSnapshots(snaps []snapshotMeta) (held, unique map[string]int64, shared []proto.SharedBytes) {
	type file struct {
		bytes   int64
		holders []string
	}
	files := map[fileID]*file{}
	held, unique = map[string]int64{}, map[string]int64{}
	cached := m.cachedImages()
	for _, snap := range snaps {
		held[snap.ID], unique[snap.ID] = 0, 0
		snapshotFiles(m.snapshotDir(snap.ID), cached, func(id fileID, bytes int64) {
			held[snap.ID] += bytes
			f := files[id]
			if f == nil {
				f = &file{bytes: bytes}
				files[id] = f
			}
			f.holders = append(f.holders, snap.ID)
		})
	}
	groups := map[string]*proto.SharedBytes{}
	for _, f := range files {
		if len(f.holders) == 1 {
			unique[f.holders[0]] += f.bytes
			continue
		}
		sort.Strings(f.holders)
		key := strings.Join(f.holders, ",")
		group := groups[key]
		if group == nil {
			group = &proto.SharedBytes{Snapshots: f.holders}
			groups[key] = group
		}
		group.Bytes += f.bytes
	}
	for _, group := range groups {
		shared = append(shared, *group)
	}
	sort.Slice(shared, func(i, j int) bool {
		return strings.Join(shared[i].Snapshots, ",") < strings.Join(shared[j].Snapshots, ",")
	})
	return held, unique, shared
}

// fileID is a file on the host: its device and inode, the same for every hard link to it.
type fileID struct{ dev, ino uint64 }

// snapshotFiles calls each with every file a snapshot's directory has on the disk now, and the blocks it has allocated
// (a sparse disk's holes take none), each file once. Left out: a memory file still in RAM, a symlink into the spool
// until it is flushed to the disk; and any of the bundle cache's images (cached, by file: its bundle drives' links to
// them), which are the cache's. A bundle image that is no link to the cache, such as one a copy fetched from a peer
// (snapshotsync.go) and every snapshot later linking it, is the snapshot's own and counts.
func snapshotFiles(dir string, cached map[fileID]bool, each func(id fileID, bytes int64)) {
	seen := map[fileID]bool{}
	_ = filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return nil
		}
		var st syscall.Stat_t
		if syscall.Lstat(path, &st) != nil {
			return nil
		}
		id := fileID{uint64(st.Dev), st.Ino}
		if seen[id] || cached[id] {
			return nil
		}
		seen[id] = true
		each(id, st.Blocks*512)
		return nil
	})
}

// cachedImages are the bundle cache's images now, by file: none without a cache.
func (m *Manager) cachedImages() map[fileID]bool {
	if m.cfg.Bundles == nil {
		return nil
	}
	out := map[fileID]bool{}
	for _, path := range m.cfg.Bundles.Images() {
		var st syscall.Stat_t
		if syscall.Stat(path, &st) == nil {
			out[fileID{uint64(st.Dev), st.Ino}] = true
		}
	}
	return out
}

// snapshotBytes is all a snapshot's directory takes on the disk now (snapshotFiles), shared files included.
func (m *Manager) snapshotBytes(dir string) int64 {
	var total int64
	snapshotFiles(dir, m.cachedImages(), func(_ fileID, bytes int64) { total += bytes })
	return total
}
