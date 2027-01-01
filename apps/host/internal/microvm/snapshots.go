package microvm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

type snapshotMeta struct {
	proto.SnapshotInfo
	Size string `json:"size"`
	// Rootfs is the root filesystem its disk is a layer over (base.go: a host image version's, or a template's pulled
	// base's); empty in snapshots from before it was kept.
	Rootfs string `json:"rootfs,omitempty"`
	// Guest is what its sandbox's template image has (meta's), which a sandbox made from it reports too.
	Guest *proto.GuestCapabilities `json:"guest,omitempty"`
	// BundleDrives and BundleSlots are the sandbox's bundle drives when its memory was taken (bundles.go): a sandbox
	// restored from it gets the same, from the links in the snapshot's directory.
	BundleDrives int      `json:"bundleDrives,omitempty"`
	BundleSlots  []string `json:"bundleSlots,omitempty"`
	// StickyDisks are the sandbox's sticky disks, their clones kept in the snapshot's directory on the same drives
	// (sticky.go), memory or not; StickyDrives is how many sticky drives its VM had when its memory was taken.
	StickyDisks  []stickyDisk `json:"stickyDisks,omitempty"`
	StickyDrives int          `json:"stickyDrives,omitempty"`
	// Transient is a live fork's own snapshot (Fork): its disk is moved into the fork and it is deleted once the fork
	// has started. It is in no sandbox's history (snapshotsOf), and one a previous run left is deleted when the host
	// starts (reapTransientSnapshots), since its disk may be gone.
	Transient bool `json:"transient,omitempty"`
	// ColdBoot marks a copy fetched from another host (snapshotsync.go) of a snapshot with memory, whose memory isn't
	// here (Memory false): this host's CPU or runtime isn't the one it was made on, or its memory hasn't come yet. A
	// sandbox made from it boots on its disk.
	ColdBoot bool `json:"coldBoot,omitempty"`
	// RootfsDigest, for a snapshot over a template's root filesystem, is that file's block map digest on the host it is
	// fetched from (ReadSnapshotFile adds it): two hosts may each have built one under its key, with other bytes, and a
	// copy goes only over the same build (snapshotsync.go).
	RootfsDigest string `json:"rootfsDigest,omitempty"`
	// Fetched marks a copy fetched from another host (snapshotsync.go), not one saved here: its holdings say so.
	Fetched bool `json:"fetched,omitempty"`
}

func (m *Manager) snapshotDir(id string) string {
	return filepath.Join(m.cfg.Root, "snapshots", id)
}

func (m *Manager) writeSnapshotMeta(s *sandbox, snap *proto.SnapshotInfo) error {
	return m.writeSnapshotMetaAs(s, snap, false)
}

// writeSnapshotMetaAs is writeSnapshotMeta, marking the snapshot transient (snapshotMeta.Transient) or not.
func (m *Manager) writeSnapshotMetaAs(s *sandbox, snap *proto.SnapshotInfo, transient bool) error {
	// The sandbox's base is now the snapshot's too: recorded under the base lock.
	defer m.holdBases()()
	rootfs, base := rootfsOf(s.vmDir())
	snap.Base = base
	snap.CPU, snap.Runtime = m.CPU(), s.meta.Runtime
	sm := snapshotMeta{SnapshotInfo: *snap, Size: s.meta.Size, Rootfs: rootfs, Guest: s.meta.Guest, Transient: transient}
	if snap.Memory {
		sm.BundleDrives, sm.BundleSlots = s.meta.BundleDrives, s.meta.BundleSlots
		sm.StickyDrives = s.meta.StickyDrives
	}
	sm.StickyDisks = attachedSticky(s.meta.StickyDisks)
	raw, _ := json.MarshalIndent(sm, "", "  ")
	// Durably, by a rename, so a published snapshot's record is never left half written.
	return fsutil.WriteFileDurably(filepath.Join(m.snapshotDir(snap.ID), "meta.json"), raw, 0o600)
}

func (m *Manager) readSnapshot(id string) (snapshotMeta, error) {
	if !validID(id) {
		return snapshotMeta{}, &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	raw, err := os.ReadFile(filepath.Join(m.snapshotDir(id), "meta.json"))
	if errors.Is(err, fs.ErrNotExist) {
		return snapshotMeta{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no snapshot %s on this host", id)}
	}
	var out snapshotMeta
	if err == nil {
		err = json.Unmarshal(raw, &out)
	}
	if err != nil {
		// Never not_found, which Kantel takes as proof that its bytes are gone.
		return snapshotMeta{}, fmt.Errorf("the record of snapshot %s can't be read: %w", id, err)
	}
	return out, nil
}

// SaveSnapshot keeps a sandbox's current state under a name, until it is deleted: live for a running sandbox, from its
// newest snapshot for a stopped one. A running sandbox's save keeps its disk only, unless p.Memory asks for its
// memory too: a memory file is as big as the machine's memory, and ties a sandbox made from the snapshot to the same
// machine size. A stopped one's keeps what its stop kept, memory or not, whatever p.Memory says. Saved, its files get
// their block maps in the background (snapshotsync.go).
func (m *Manager) SaveSnapshot(ctx context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	snap, err := m.saveSnapshotNow(ctx, p)
	if err == nil {
		m.mapSnapshotLater(snap.ID)
	}
	return snap, err
}

func (m *Manager) saveSnapshotNow(ctx context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: s.meta.ID, Kind: "saved", Name: p.Name, CreatedAt: time.Now().UnixMilli(), Tier: Tier}
	if !validID(snap.ID) {
		return snap, &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	if s.meta.State == proto.StateRunning {
		// A cheap refusal first, before the guest is asked anything; the room is reserved for good once the machine is
		// paused, its disk still (pausedForCopy), since the guest's writes flushed before the pause may grow it.
		early, err := m.roomToSave(s, p.Memory)
		if err != nil {
			return snap, err
		}
		early()
		if err := m.flush(ctx, s, p.Memory); err != nil {
			return snap, fmt.Errorf("the sandbox couldn't write its files back to its disk for the snapshot: %w", err)
		}
	}
	switch s.meta.State {
	case proto.StateRunning:
		// Memory too only when it is asked for: the disk alone otherwise.
		snap.Memory = p.Memory
		reserve := func() (func(), error) { return m.roomToSave(s, snap.Memory) }
		if !snap.Memory {
			return snap, m.liveDiskSnapshot(ctx, s, &snap, reserve)
		}
		_, err = m.liveSnapshot(ctx, s, &snap, timings{}, false, func() {}, reserve)
		return snap, err
	case proto.StateStopped:
		// As its stop left it, as a save of a stopped sandbox or a history entry is: memory only matters live. Its memory,
		// if any, is linked, not copied: only its disk takes room.
		release, err := m.roomToSave(s, false)
		if err != nil {
			return snap, err
		}
		defer release()
		snap.Memory = s.meta.Memory
		return snap, m.saveSnapshot(s, &snap, false)
	default:
		return snap, conflict("sandbox %s is %s", s.meta.ID, s.meta.State)
	}
}

// saveSnapshot keeps a stopped sandbox's state as a snapshot: its disk copied, its memory (if any) linked, since a
// memory file is never written after it is made. A stop's (fromStop) is refused, before anything is copied, when the
// copy could fill the host's disk (roomForSnapshot). Called with s.mu held.
func (m *Manager) saveSnapshot(s *sandbox, snap *proto.SnapshotInfo, fromStop bool) error {
	if !validID(snap.ID) {
		return &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	vm := s.vmDir()
	release := func() {}
	if fromStop {
		var err error
		if release, err = m.roomForSnapshot(s, filepath.Join(vm, fc.DiskFile)); err != nil {
			return err
		}
	}
	sdir := m.snapshotDir(snap.ID)
	if err := os.MkdirAll(sdir, 0o700); err != nil {
		release()
		return err
	}
	err := copySparse(filepath.Join(vm, fc.DiskFile), filepath.Join(sdir, fc.DiskFile))
	if err == nil {
		err = m.keepSticky(vm, sdir, s.meta.StickyDisks, true)
	}
	// Copied (its blocks now show in the free space) or not: the reservation has done its job either way.
	release()
	if err != nil {
		os.RemoveAll(sdir)
		return err
	}
	if snap.Memory {
		if err := os.Link(filepath.Join(vm, "state"), filepath.Join(sdir, "state")); err != nil {
			snap.Memory = false
		} else if err := m.spool.link(filepath.Join(vm, "mem"), filepath.Join(sdir, "mem")); err != nil {
			snap.Memory = false
		} else if err := keepDrives(vm, sdir, s.meta.BundleSlots); err != nil {
			dropDrives(sdir)
			snap.Memory = false
		}
	}
	snap.SizeBytes = m.snapshotBytes(sdir)
	if err := m.writeSnapshotMeta(s, snap); err != nil {
		// Unpublished (a full disk, say): the copy is no snapshot, and nothing that lists snapshots would ever find it.
		os.RemoveAll(sdir)
		return err
	}
	if snap.Kind == "saved" {
		m.noteHoldingsChanged()
	}
	return nil
}

// KeepSnapshot makes p.SnapshotID a saved snapshot of what p.From holds (snapshot.keep): the files of p.From linked
// into a directory of its own, so neither pruneAuto nor a sandbox's delete, which only remove automatic snapshots,
// takes them, and deleting either snapshot leaves the other whole. p.From stays as it was (an automatic snapshot stays
// in its sandbox's history). Nothing in a snapshot's directory is written after it is made (a memory file never is, a
// disk is copied out of it), so a link is as good as a copy.
//
// The memory comes along only while p.From still has it all (pruneAuto drops it from all but the newest): the answer
// says whether it did.
func (m *Manager) KeepSnapshot(_ context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	answer, err := m.linkKept(p)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	// What of it is its own, and what it shares (with its source, at least): the control plane counts the shared files
	// for one of their holders, as it does from snapshot.list, so the size it records now is the one a refresh gives.
	// Every snapshot on the host is measured for it, so without the locks linkKept held, as snapshot.list is.
	held, unique, shared := m.measureSnapshots(m.snapshotsOf(""))
	answer.SizeBytes = held[answer.ID]
	answer.UniqueBytes = unique[answer.ID]
	for _, group := range shared {
		if slices.Contains(group.Snapshots, answer.ID) {
			answer.Shared = append(answer.Shared, group)
		}
	}
	return answer, nil
}

// linkKept is KeepSnapshot's links and record. Held against pruneAuto and a sandbox's delete (autoMu), so p.From isn't
// half removed meanwhile.
func (m *Manager) linkKept(p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	if !validID(p.SnapshotID) {
		return proto.SnapshotInfo{}, &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	// The new snapshot's meta names its source's base: held as any snapshot's save holds it (base.go). Before autoMu,
	// as pruneAuto takes them.
	defer m.holdBases()()
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	src, err := m.readSnapshot(p.From)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	if src.Transient {
		// A live fork's own, whose disk the fork takes: it is no snapshot to keep.
		return proto.SnapshotInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no snapshot %s on this host", p.From)}
	}
	sdir := m.snapshotDir(p.SnapshotID)
	if _, err := os.Lstat(sdir); err == nil {
		return proto.SnapshotInfo{}, conflict("snapshot %s already exists on this host", p.SnapshotID)
	}
	if err := os.MkdirAll(sdir, 0o700); err != nil {
		return proto.SnapshotInfo{}, err
	}
	from := m.snapshotDir(p.From)
	if err := os.Link(filepath.Join(from, fc.DiskFile), filepath.Join(sdir, fc.DiskFile)); err != nil {
		os.RemoveAll(sdir)
		return proto.SnapshotInfo{}, err
	}
	// The same disk has the same map, when its source has one (a saved snapshot's): the rest are made after.
	_ = os.Link(filepath.Join(from, "disk.map"), filepath.Join(sdir, "disk.map"))
	// Its sticky disks' clones, which no one writes once in a snapshot, as its disk is.
	if err := linkSticky(from, sdir, src.StickyDisks); err != nil {
		os.RemoveAll(sdir)
		return proto.SnapshotInfo{}, err
	}
	kept := src
	// Its own save time, and its source's state's time (TakenAt).
	kept.SnapshotInfo = proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: src.SandboxID, Kind: "saved", Name: p.Name, CreatedAt: time.Now().UnixMilli(), TakenAt: src.TakenAtOrCreated(), Memory: src.Memory, Base: src.Base, Tier: Tier, CPU: src.CPU, Runtime: src.Runtime}
	if kept.Memory {
		ok := os.Link(filepath.Join(from, "state"), filepath.Join(sdir, "state")) == nil &&
			m.spool.link(filepath.Join(from, "mem"), filepath.Join(sdir, "mem")) == nil
		if ok {
			_ = os.Link(filepath.Join(from, "mem.map"), filepath.Join(sdir, "mem.map"))
		}
		for i, digest := range src.BundleSlots {
			if ok && digest != "" {
				ok = os.Link(filepath.Join(from, bundleDriveFile(i)), filepath.Join(sdir, bundleDriveFile(i))) == nil
			}
		}
		if !ok {
			// Its disk alone, as pruneAuto leaves an older snapshot: a sandbox made from it boots.
			_ = os.Remove(filepath.Join(sdir, "state"))
			_ = os.Remove(filepath.Join(sdir, "mem"))
			_ = os.Remove(filepath.Join(sdir, "mem.map"))
			dropDrives(sdir)
			kept.Memory = false
		}
	}
	if !kept.Memory {
		kept.BundleDrives, kept.BundleSlots, kept.StickyDrives = 0, nil, 0
	}
	// Its drives' files are its source's, and so are their maps, where its source has them.
	for _, version := range snapshotDriveVersions(kept) {
		_, mapFile := snapshotFile(version)
		_ = os.Link(filepath.Join(from, mapFile), filepath.Join(sdir, mapFile))
	}
	// Its own files in full: it shares them with its source, but it is the one kept (snapshotSizes counts them for it).
	kept.SizeBytes = m.snapshotBytes(sdir)
	raw, _ := json.MarshalIndent(kept, "", "  ")
	if err := fsutil.WriteFileDurably(filepath.Join(sdir, "meta.json"), raw, 0o600); err != nil {
		os.RemoveAll(sdir)
		return proto.SnapshotInfo{}, err
	}
	m.noteHoldingsChanged()
	// Its files' maps, those it didn't link from its source, in the background.
	m.mapSnapshotLater(p.SnapshotID)
	return kept.SnapshotInfo, nil
}

func (m *Manager) snapshotsOf(sandboxID string) []snapshotMeta {
	entries, _ := os.ReadDir(filepath.Join(m.cfg.Root, "snapshots"))
	var out []snapshotMeta
	for _, e := range entries {
		snap, err := m.readSnapshot(e.Name())
		if err == nil && !snap.Transient && (sandboxID == "" || snap.SandboxID == sandboxID) {
			out = append(out, snap)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

// latestSnapshot is a stopped sandbox's newest automatic snapshot: its state at its last stop. A saved one, which may
// hold an older state (a kept history entry, newer by its CreatedAt), never is.
func (m *Manager) latestSnapshot(sandboxID string) string {
	for _, snap := range m.snapshotsOf(sandboxID) {
		if snap.Kind == "auto" {
			return snap.ID
		}
	}
	return ""
}

// pruneAuto keeps the newest AutoSnapshots automatic snapshots of a sandbox, and memory only on the newest one. It
// rewrites snapshot metadata, which names each snapshot's base, so it holds the base lock to read (a prune's walk never
// reads one half written) and replaces each meta.json by a rename rather than truncating it.
func (m *Manager) pruneAuto(sandboxID string) {
	defer m.holdBases()()
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	auto := 0
	for _, snap := range m.snapshotsOf(sandboxID) {
		if snap.Kind != "auto" {
			continue
		}
		auto++
		dir := m.snapshotDir(snap.ID)
		if auto > m.cfg.AutoSnapshots {
			_ = os.RemoveAll(dir)
			continue
		}
		if auto > 1 && snap.Memory {
			_ = os.Remove(filepath.Join(dir, "mem"))
			_ = os.Remove(filepath.Join(dir, "state"))
			// Without its memory it needs no bundle images: a sandbox made from it boots and mounts its own.
			dropDrives(dir)
			snap.BundleDrives, snap.BundleSlots = 0, nil
			// Its sticky disks stay: a sandbox made from its disk gets them too, on a VM of the host's sticky drives.
			snap.StickyDrives = 0
			snap.Memory = false
			raw, _ := json.MarshalIndent(snap, "", "  ")
			_ = fsutil.WriteFileDurably(filepath.Join(dir, "meta.json"), raw, 0o600)
		}
	}
}

// Snapshots lists a sandbox's snapshots, newest first.
func (m *Manager) Snapshots(sandboxID string) []proto.SnapshotInfo {
	var out []proto.SnapshotInfo
	for _, snap := range m.snapshotsOf(sandboxID) {
		out = append(out, snap.SnapshotInfo)
	}
	return out
}

// DeleteSnapshot removes a snapshot. A copy being fetched from a peer (snapshotsync.go), published or not, goes too, and
// its fetch never publishes it.
func (m *Manager) DeleteSnapshot(id string) error {
	// Not while a keep links it (KeepSnapshot), or a fetch of it publishes it (snapshotsync.go): read under the same
	// lock, so a fetch that publishes it just now is either seen or never publishes.
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	if _, err := m.readSnapshot(id); err != nil {
		if proto.IsNotFound(err) {
			if dropped, derr := m.dropSnapshotFetch(id); dropped {
				return derr
			}
		}
		return err
	}
	defer m.evictBundles()
	// A fetch of its memory under way, if any, has nothing to go into. First, as what is left of it is found by its snapshot.
	if _, err := m.dropSnapshotFetch(id); err != nil {
		return err
	}
	err := os.RemoveAll(m.snapshotDir(id))
	m.listings.forget(id)
	m.noteHoldingsChanged()
	return err
}
