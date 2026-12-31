package agent

import "github.com/lleverage-ai/kantel/apps/host/internal/proto"

// SnapshotMeasurer is a tier that measures its snapshots as they are on the disk now (FeatureSnapshotSizes): the
// host's snapshot.list answers its snapshots with those sizes, not the ones they had when they were made.
type SnapshotMeasurer interface {
	MeasuredSnapshots(sandboxID string) ([]proto.SnapshotInfo, []proto.SharedBytes)
}
