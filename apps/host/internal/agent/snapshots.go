package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// SnapshotMeasurer is a tier that measures its snapshots as they are on the disk now (FeatureSnapshotSizes): the
// host's snapshot.list answers its snapshots with those sizes, not the ones they had when they were made.
type SnapshotMeasurer interface {
	MeasuredSnapshots(sandboxID string) ([]proto.SnapshotInfo, []proto.SharedBytes)
}

// snapshotFileReader is an optional Tier interface for snapshot file reads and listings that honour the call's context.
type snapshotFileReader interface {
	SnapshotFilesContext(ctx context.Context, id, path string) ([]proto.FileEntry, error)
	SnapshotReadContext(ctx context.Context, id, path string, most int64) ([]byte, int64, error)
}

// listSnapshots is snapshot.list.
func (h *Host) listSnapshots(_ context.Context, p proto.SnapshotParams) (any, error) {
	var out []proto.SnapshotInfo
	shared := []proto.SharedBytes{}
	for _, name := range h.order {
		// Each snapshot as it is on the disk now, where the tier measures it (FeatureSnapshotSizes).
		if measured, ok := h.tiers[name].(SnapshotMeasurer); ok {
			snaps, groups := measured.MeasuredSnapshots(p.SandboxID)
			out = append(out, snaps...)
			shared = append(shared, groups...)
		} else {
			out = append(out, h.tiers[name].Snapshots(p.SandboxID)...)
		}
	}
	return map[string]any{"snapshots": out, "shared": shared}, nil
}

// toMake says of a call that makes a snapshot that it is under way (Host.makingSnapshots), until the func it answers is
// called. Said on the link's reader, before the call's own goroutine starts, so a delete read after it always finds it.
func (h *Host) toMake(m proto.Message) func() {
	if m.Method != proto.MethodSnapshotSave && m.Method != proto.MethodSnapshotKeep {
		return func() {}
	}
	var p proto.SnapshotParams
	if json.Unmarshal(m.Params, &p) != nil {
		// The call is refused for them.
		return func() {}
	}
	return h.makingSnapshots.begin(p.SnapshotID, "")
}

// saveSnapshot is snapshot.save.
func (h *Host) saveSnapshot(ctx context.Context, p proto.SnapshotParams) (any, error) {
	t, err := h.tierOf(p.SandboxID)
	if err != nil {
		return nil, err
	}
	return t.SaveSnapshot(ctx, p)
}

// keepSnapshot is snapshot.keep.
func (h *Host) keepSnapshot(ctx context.Context, p proto.SnapshotParams) (any, error) {
	t, err := h.tierOfSnapshot(p.From)
	if err != nil {
		return nil, err
	}
	return t.KeepSnapshot(ctx, p)
}

// deleteSnapshot is snapshot.delete. A copy this host has only begun to fetch from a peer is no tier's snapshot yet: the
// microVM tier, which fetches them, deletes what there is of it, so not_found says that nothing of it is here. Nor will
// be: one still being made is refused, asked before the tiers are, which have it once it is made (FeatureSnapshotMaking).
func (h *Host) deleteSnapshot(_ context.Context, p proto.SnapshotParams) (any, error) {
	if _, making := h.makingSnapshots.get(p.SnapshotID); making {
		return nil, conflictf("snapshot %s is still being made", p.SnapshotID)
	}
	t, unknown := h.tierOfSnapshot(p.SnapshotID)
	if unknown == nil {
		return done(t.DeleteSnapshot(p.SnapshotID))
	}
	mv, ok := h.tiers[microvm.Tier]
	if !ok {
		return nil, unknown
	}
	err := mv.DeleteSnapshot(p.SnapshotID)
	var refused *proto.Error
	if errors.As(err, &refused) && (refused.Code == proto.ErrNotFound || refused.Code == proto.ErrInvalid) {
		return nil, unknown
	}
	return done(err)
}

// listSnapshotFiles is snapshot.tree.
func (h *Host) listSnapshotFiles(ctx context.Context, p proto.SnapshotParams) (any, error) {
	t, err := h.tierOfSnapshot(p.SnapshotID)
	if err != nil {
		return nil, err
	}
	var entries []proto.FileEntry
	if r, ok := t.(snapshotFileReader); ok {
		entries, err = r.SnapshotFilesContext(ctx, p.SnapshotID, p.Path)
	} else {
		entries, err = t.SnapshotFiles(p.SnapshotID, p.Path)
	}
	return pageOf(proto.FileList{Entries: entries}, p.FilePage), err
}

// readSnapshotFile is snapshot.read.
func (h *Host) readSnapshotFile(ctx context.Context, p proto.SnapshotParams) (any, error) {
	t, err := h.tierOfSnapshot(p.SnapshotID)
	if err != nil {
		return nil, err
	}
	most := int64(proto.SnapshotReadMaxBytes)
	if p.MaxBytes > 0 {
		most = min(most, p.MaxBytes)
	}
	var (
		data []byte
		size int64
	)
	if r, ok := t.(snapshotFileReader); ok {
		data, size, err = r.SnapshotReadContext(ctx, p.SnapshotID, p.Path, most)
	} else {
		data, size, err = t.SnapshotRead(p.SnapshotID, p.Path, most)
	}
	if err != nil {
		return nil, err
	}
	// Kantel says itself that a file is larger than it asked for.
	if size > most && (p.MaxBytes == 0 || size <= p.MaxBytes) {
		return nil, &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("%s is %d bytes; read it from a running sandbox", p.Path, size)}
	}
	return map[string]any{"data": base64.StdEncoding.EncodeToString(data), "size": size}, nil
}
