package agent

import (
	"context"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// StickyDisks is a tier with sticky disks (FeatureStickyDisks): the microVM tier.
type StickyDisks interface {
	CommitSticky(ctx context.Context, p proto.StickyCommitParams) (proto.StickyCommitResult, error)
	// StickyMapDigest waits a while for the block map of a version just committed, and answers its digest ("" if not).
	StickyMapDigest(ctx context.Context, diskID, version string) string
	DeleteSticky(p proto.StickyDeleteParams) error
	StickyHoldings() []proto.StickyDiskHolding
}

// The microVM tier has sticky disks: without this, the host would stop reporting FeatureStickyDisks unnoticed.
var _ StickyDisks = (*microvm.Manager)(nil)

// stickyCommitAnswerWait is how long a sticky.commit has, from its arrival to its answer: within the control plane's
// 120 seconds for a call, with room for the answer to reach it. A commit queued behind another of its sandbox's (the
// lifecycle lock) spends its wait there too.
const stickyCommitAnswerWait = 110 * time.Second
