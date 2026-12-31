package agent

import (
	"context"
	"encoding/base64"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// SnapshotMeasurer is a tier that measures its snapshots as they are on the disk now (FeatureSnapshotSizes): the
// host's snapshot.list answers its snapshots with those sizes, not the ones they had when they were made.
type SnapshotMeasurer interface {
	MeasuredSnapshots(sandboxID string) ([]proto.SnapshotInfo, []proto.SharedBytes)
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

// deleteSnapshot is snapshot.delete.
func (h *Host) deleteSnapshot(_ context.Context, p proto.SnapshotParams) (any, error) {
	t, err := h.tierOfSnapshot(p.SnapshotID)
	if err != nil {
		return nil, err
	}
	return done(t.DeleteSnapshot(p.SnapshotID))
}

// listSnapshotFiles is snapshot.tree.
func (h *Host) listSnapshotFiles(_ context.Context, p proto.SnapshotParams) (any, error) {
	t, err := h.tierOfSnapshot(p.SnapshotID)
	if err != nil {
		return nil, err
	}
	entries, err := t.SnapshotFiles(p.SnapshotID, p.Path)
	return pageOf(proto.FileList{Entries: entries}, p.FilePage), err
}

// readSnapshotFile is snapshot.read.
func (h *Host) readSnapshotFile(_ context.Context, p proto.SnapshotParams) (any, error) {
	t, err := h.tierOfSnapshot(p.SnapshotID)
	if err != nil {
		return nil, err
	}
	data, err := t.SnapshotRead(p.SnapshotID, p.Path)
	if err != nil {
		return nil, err
	}
	return map[string]any{"data": base64.StdEncoding.EncodeToString(data), "size": len(data)}, nil
}
