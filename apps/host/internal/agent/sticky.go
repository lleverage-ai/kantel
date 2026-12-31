package agent

import (
	"context"
	"fmt"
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

// commitSticky is sticky.commit.
func (h *Host) commitSticky(ctx context.Context, p proto.StickyCommitParams) (any, error) {
	// The whole call, queued behind another commit of the sandbox's or not, within the control plane's time for
	// it: its trim takes only what leaves the freeze its lease, and its map's wait what is left.
	ctx, cancel := context.WithTimeout(ctx, stickyCommitAnswerWait)
	defer cancel()
	var sticky StickyDisks
	res, err := func() (proto.StickyCommitResult, error) {
		// With the lifecycle calls: a stop waits for the commit's freeze, clone and thaw.
		defer h.lifecycle.lock(p.SandboxID)()
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return proto.StickyCommitResult{}, err
		}
		var ok bool
		if sticky, ok = t.(StickyDisks); !ok {
			return proto.StickyCommitResult{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("sandbox %s has no sticky disk %s", p.SandboxID, p.DiskID)}
		}
		return sticky.CommitSticky(ctx, p)
	}()
	if err != nil {
		return nil, err
	}
	// Its map, after the lock: the sandbox's other calls don't wait for it.
	res.MapDigest = sticky.StickyMapDigest(ctx, p.DiskID, p.Version)
	return res, nil
}

// deleteSticky is sticky.delete.
func (h *Host) deleteSticky(_ context.Context, p proto.StickyDeleteParams) (any, error) {
	sticky, ok := h.tiers[microvm.Tier].(StickyDisks)
	if !ok {
		return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "this host has no sticky disks"}
	}
	return map[string]any{}, sticky.DeleteSticky(p)
}
