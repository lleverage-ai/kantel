package isolate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

type snapshotMeta struct {
	proto.SnapshotInfo
	Owner string `json:"owner"`
}

func (m *Manager) snapshotDir(id string) string { return filepath.Join(m.cfg.Root, "snapshots", id) }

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

// snapshotFiles reads a snapshot's manifest. One that is gone has lost its files, which is an error, not an empty
// workspace (as a sandbox's missing one is).
func (m *Manager) snapshotFiles(id string) (Manifest, error) {
	path := filepath.Join(m.snapshotDir(id), "manifest.json")
	if _, err := os.Stat(path); errors.Is(err, fs.ErrNotExist) {
		return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("snapshot %s has no files on this host", id)}
	}
	man, err := readManifest(path)
	if err != nil {
		return nil, fmt.Errorf("the files of snapshot %s can't be read: %w", id, err)
	}
	return man, nil
}

// saveSnapshot copies a sandbox's manifest. Called with s.mu held.
func (m *Manager) saveSnapshot(s *sandbox, snap *proto.SnapshotInfo) error {
	if !validID(snap.ID) {
		return &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	// A save that waited for its sandbox's delete: what its manifest in memory names may have been collected.
	if now, err := m.get(s.meta.ID); err != nil {
		return err
	} else if now != s {
		return &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("the sandbox %s was deleted", s.meta.ID)}
	}
	defer m.uses.begin()()
	dir := m.snapshotDir(snap.ID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	man, err := s.manifest()
	if err != nil {
		return err
	}
	m.uses.copied(man)
	for _, e := range man {
		snap.SizeBytes += e.Size
	}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), man); err != nil {
		return err
	}
	return writeJSONFile(filepath.Join(dir, "meta.json"), snapshotMeta{SnapshotInfo: *snap, Owner: s.meta.Owner})
}

func (m *Manager) snapshotsOf(sandboxID string) []snapshotMeta {
	entries, _ := os.ReadDir(filepath.Join(m.cfg.Root, "snapshots"))
	var out []snapshotMeta
	for _, e := range entries {
		snap, err := m.readSnapshot(e.Name())
		if err == nil && (sandboxID == "" || snap.SandboxID == sandboxID) {
			out = append(out, snap)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out
}

func (m *Manager) pruneAuto(sandboxID string) {
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	auto := 0
	for _, snap := range m.snapshotsOf(sandboxID) {
		if snap.Kind != "auto" {
			continue
		}
		auto++
		if auto > m.cfg.AutoSnapshots {
			_ = os.RemoveAll(m.snapshotDir(snap.ID))
		}
	}
}

func (m *Manager) Snapshots(sandboxID string) []proto.SnapshotInfo {
	var out []proto.SnapshotInfo
	for _, snap := range m.snapshotsOf(sandboxID) {
		out = append(out, snap.SnapshotInfo)
	}
	return out
}

func (m *Manager) SaveSnapshot(_ context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	s, err := m.get(p.SandboxID)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: s.meta.ID, Kind: "saved", Name: p.Name, CreatedAt: time.Now().UnixMilli(), Tier: Tier}
	return snap, m.saveSnapshot(s, &snap)
}

// KeepSnapshot makes p.SnapshotID a saved snapshot of what p.From holds (snapshot.keep): its manifest copied, the blobs
// being the account's, so pruneAuto and a sandbox's delete, which only remove automatic snapshots, leave it. Held
// against those removals (autoMu), so p.From isn't removed while it is read.
func (m *Manager) KeepSnapshot(_ context.Context, p proto.SnapshotParams) (proto.SnapshotInfo, error) {
	if !validID(p.SnapshotID) {
		return proto.SnapshotInfo{}, &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	defer m.uses.begin()()
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	src, err := m.readSnapshot(p.From)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	man, err := m.snapshotFiles(p.From)
	if err != nil {
		return proto.SnapshotInfo{}, err
	}
	m.uses.copied(man)
	dir := m.snapshotDir(p.SnapshotID)
	if _, err := os.Lstat(dir); err == nil {
		return proto.SnapshotInfo{}, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("snapshot %s already exists on this host", p.SnapshotID)}
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return proto.SnapshotInfo{}, err
	}
	// Its own save time, and its source's state's time (TakenAt).
	snap := proto.SnapshotInfo{ID: p.SnapshotID, SandboxID: src.SandboxID, Kind: "saved", Name: p.Name, CreatedAt: time.Now().UnixMilli(), TakenAt: src.TakenAtOrCreated(), SizeBytes: src.SizeBytes, Base: src.Base, Tier: Tier}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), man); err != nil {
		os.RemoveAll(dir)
		return proto.SnapshotInfo{}, err
	}
	if err := writeJSONFile(filepath.Join(dir, "meta.json"), snapshotMeta{SnapshotInfo: snap, Owner: src.Owner}); err != nil {
		os.RemoveAll(dir)
		return proto.SnapshotInfo{}, err
	}
	return snap, nil
}

// snapshotManifest reads what a snapshot of owner's holds, for a sandbox made from it. Held against the snapshot's
// removal (autoMu: a delete, or pruneAuto after its sandbox's next stop), so its record and its manifest are read as
// one.
func (m *Manager) snapshotManifest(id, owner string) (Manifest, error) {
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	snap, err := m.readSnapshot(id)
	if err != nil {
		return nil, err
	}
	if snap.Owner != owner {
		return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no snapshot %s for this account", id)}
	}
	man, err := m.snapshotFiles(id)
	m.uses.copied(man)
	return man, err
}

func (m *Manager) DeleteSnapshot(id string) error {
	snap, err := m.readSnapshot(id)
	if err != nil {
		return err
	}
	m.autoMu.Lock()
	defer m.autoMu.Unlock()
	if err := os.RemoveAll(m.snapshotDir(id)); err != nil {
		return err
	}
	m.deleted(snap.SizeBytes)
	return nil
}

// HasSnapshot says whether a snapshot is this tier's. An error says neither: its record is there and can't be read.
func (m *Manager) HasSnapshot(id string) (bool, error) {
	if !validID(id) {
		return false, nil
	}
	_, err := m.readSnapshot(id)
	if proto.IsNotFound(err) {
		return false, nil
	}
	return err == nil, err
}

// SnapshotFiles lists a directory of a snapshot, for the console's file browser.
func (m *Manager) SnapshotFiles(_ context.Context, id, p string) ([]proto.FileEntry, error) {
	if _, err := m.readSnapshot(id); err != nil {
		return nil, err
	}
	man, err := m.snapshotFiles(id)
	if err != nil {
		return nil, err
	}
	if p == "" || p == "/" {
		p = "/workspace"
	}
	return listManifest(man, p)
}

// SnapshotRead reads a file of a snapshot, and answers the size alone of one larger than most.
func (m *Manager) SnapshotRead(_ context.Context, id, p string, most int64) ([]byte, int64, error) {
	snap, err := m.readSnapshot(id)
	if err != nil {
		return nil, 0, err
	}
	man, err := m.snapshotFiles(id)
	if err != nil {
		return nil, 0, err
	}
	read, err := m.readFrom(snap.Owner, man, p, func(size int64) (int64, int64) {
		if size > most {
			return 0, 0
		}
		return 0, size
	})
	return read.Data, read.Size, err
}
