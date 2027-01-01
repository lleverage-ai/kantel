package agent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"slices"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// HoldingsRefreshEvery is how often the host re-reads its holdings directories from disk even when no mutation was
// recorded, and how often a connection with Welcome.HoldingsDelta sends a full holdings report as a safety resync.
const HoldingsRefreshEvery = 5 * time.Minute

// holdingsCheck is how often a host looks whether what it holds has changed since its last heartbeat (heartbeats).
const holdingsCheck = 250 * time.Millisecond

const (
	holdingsMaskSticky uint8 = 1 << iota
	holdingsMaskRootfs
	holdingsMaskTemplate
	holdingsMaskSnapshot
)

// holdingsTracker is implemented by a microVM tier whose on-disk holdings only change when its generation advances.
type holdingsTracker interface {
	HoldingsGeneration() uint64
}

// holdingsCache keeps the last scanned holdings for Capacity() while the microVM tier's generation and enabled sync
// kinds stay unchanged, refreshing from disk at least every HoldingsRefreshEvery.
type holdingsCache struct {
	mu       sync.Mutex
	valid    bool
	complete bool
	gen      uint64
	mask     uint8
	at       time.Time
	sticky   []proto.StickyDiskHolding
	holdings map[string][]proto.ObjectHolding
	hasSig   bool
	sig      [32]byte
	// now stands in for time.Now in tests.
	now func() time.Time
}

func (c *holdingsCache) clock() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

type holdingsMeta struct {
	tracked   bool
	complete  bool
	gen       uint64
	mask      uint8
	scannedAt time.Time
}

// holdingsDeltaState tracks the last holdings and fetches sent on one control-plane connection when Welcome.HoldingsDelta
// is on, so unchanged heartbeats leave those fields out until something changes or HoldingsRefreshEvery elapses.
type holdingsDeltaState struct {
	enabled     bool
	hasSent     bool
	holdingsSig [32]byte
	at          time.Time
	// Fast-skip state: when the tier tracks HoldingsGeneration and the last holdings read was complete, an unchanged
	// generation and mask within HoldingsRefreshEvery skips cloning, marshaling and hashing holdings.
	tracked    bool
	complete   bool
	gen        uint64
	mask       uint8
	scannedAt  time.Time
	hasFetches bool
	fetches    []proto.FetchProgress
}

func (h *Host) holdingsMask() uint8 {
	tier := h.tiers[microvm.Tier]
	var mask uint8
	if _, ok := tier.(StickyDisks); ok {
		mask |= holdingsMaskSticky
	}
	if _, ok := tier.(RootfsFetcher); ok && h.fetches(proto.DiskKindRootfs) {
		mask |= holdingsMaskRootfs
	}
	if _, ok := tier.(TemplateFetcher); ok && h.fetches(proto.DiskKindTemplate) {
		mask |= holdingsMaskTemplate
	}
	if _, ok := tier.(SnapshotFetcher); ok && h.fetches(proto.DiskKindSnapshot) {
		mask |= holdingsMaskSnapshot
	}
	return mask
}

func (h *Host) readHoldings() ([]proto.StickyDiskHolding, map[string][]proto.ObjectHolding, holdingsMeta) {
	tier := h.tiers[microvm.Tier]
	stickyTier, wantSticky := tier.(StickyDisks)
	rootfsTier, hasRootfs := tier.(RootfsFetcher)
	wantRootfs := hasRootfs && h.fetches(proto.DiskKindRootfs)
	templateTier, hasTemplate := tier.(TemplateFetcher)
	wantTemplate := hasTemplate && h.fetches(proto.DiskKindTemplate)
	snapshotTier, hasSnapshot := tier.(SnapshotFetcher)
	wantSnapshot := hasSnapshot && h.fetches(proto.DiskKindSnapshot)

	var mask uint8
	if wantSticky {
		mask |= holdingsMaskSticky
	}
	if wantRootfs {
		mask |= holdingsMaskRootfs
	}
	if wantTemplate {
		mask |= holdingsMaskTemplate
	}
	if wantSnapshot {
		mask |= holdingsMaskSnapshot
	}
	if mask == 0 {
		return nil, nil, holdingsMeta{tracked: true, complete: true, scannedAt: h.holdings.clock()}
	}

	scan := func() ([]proto.StickyDiskHolding, map[string][]proto.ObjectHolding, bool) {
		complete := true
		var sticky []proto.StickyDiskHolding
		if wantSticky {
			sticky = stickyTier.StickyHoldings()
			if sticky == nil {
				complete = false
			}
		}
		var holdings map[string][]proto.ObjectHolding
		add := func(kind string, held []proto.ObjectHolding) {
			if held == nil {
				complete = false
				return
			}
			if holdings == nil {
				holdings = map[string][]proto.ObjectHolding{}
			}
			holdings[kind] = held
		}
		if wantRootfs {
			add(proto.DiskKindRootfs, rootfsTier.RootfsHoldings())
		}
		if wantTemplate {
			add(proto.DiskKindTemplate, templateTier.TemplateHoldings())
		}
		if wantSnapshot {
			add(proto.DiskKindSnapshot, snapshotTier.SnapshotHoldings())
		}
		return sticky, holdings, complete
	}

	tracker, ok := tier.(holdingsTracker)
	if !ok {
		sticky, holdings, complete := scan()
		return sticky, holdings, holdingsMeta{tracked: false, complete: complete, mask: mask}
	}

	cache := &h.holdings
	cache.mu.Lock()
	defer cache.mu.Unlock()
	now := cache.clock()
	gen := tracker.HoldingsGeneration()
	if cache.valid && cache.complete && cache.gen == gen && cache.mask == mask && now.Sub(cache.at) < HoldingsRefreshEvery {
		return cloneStickyHoldings(cache.sticky), cloneObjectHoldings(cache.holdings), holdingsMeta{
			tracked:   true,
			complete:  true,
			gen:       cache.gen,
			mask:      cache.mask,
			scannedAt: cache.at,
		}
	}
	sticky, holdings, complete := scan()
	cache.valid = true
	cache.complete = complete
	cache.gen = gen
	cache.mask = mask
	cache.at = now
	cache.sticky = sticky
	cache.holdings = holdings
	cache.hasSig = false
	return cloneStickyHoldings(sticky), cloneObjectHoldings(holdings), holdingsMeta{
		tracked:   true,
		complete:  complete,
		gen:       gen,
		mask:      mask,
		scannedAt: now,
	}
}

// heartbeats calls beat every so often until ctx ends or it fails, and early, at most once a check, when what the host
// holds has changed: a snapshot just saved or fetched here can be fetched, or started from, only once Kantel is told.
func (h *Host) heartbeats(ctx context.Context, every, check time.Duration, beat func() error) error {
	generation := func() uint64 { return 0 }
	if tracker, ok := h.tiers[microvm.Tier].(holdingsTracker); ok {
		generation = tracker.HoldingsGeneration
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	checks := time.NewTicker(check)
	defer checks.Stop()
	// None told yet: the hello may have been before the last change.
	var told uint64
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-ticker.C:
		case <-checks.C:
			if generation() == told {
				continue
			}
			ticker.Reset(every)
		}
		// Read before the heartbeat is made, so a change that misses it brings another.
		told = generation()
		if err := beat(); err != nil {
			return err
		}
	}
}

func cloneStickyHoldings(src []proto.StickyDiskHolding) []proto.StickyDiskHolding {
	if src == nil {
		return nil
	}
	out := make([]proto.StickyDiskHolding, len(src))
	for i, d := range src {
		d.Versions = append([]proto.StickyVersionHolding(nil), d.Versions...)
		out[i] = d
	}
	return out
}

func cloneObjectHoldings(src map[string][]proto.ObjectHolding) map[string][]proto.ObjectHolding {
	if src == nil {
		return nil
	}
	out := make(map[string][]proto.ObjectHolding, len(src))
	for k, list := range src {
		copied := make([]proto.ObjectHolding, len(list))
		for i, o := range list {
			o.Versions = append([]proto.ObjectVersionHolding(nil), o.Versions...)
			copied[i] = o
		}
		out[k] = copied
	}
	return out
}

func holdingsOnlySignature(sticky []proto.StickyDiskHolding, holdings map[string][]proto.ObjectHolding) [32]byte {
	payload := struct {
		HasSticky   bool                             `json:"hs"`
		StickyDisks []proto.StickyDiskHolding        `json:"s,omitempty"`
		Holdings    map[string][]proto.ObjectHolding `json:"h,omitempty"`
	}{
		HasSticky:   sticky != nil,
		StickyDisks: sticky,
		Holdings:    holdings,
	}
	raw, _ := json.Marshal(payload)
	return sha256.Sum256(raw)
}

func fetchesEqual(hasA bool, a, b []proto.FetchProgress) bool {
	return hasA == (b != nil) && slices.Equal(a, b)
}

func (h *Host) noteSentHoldings(state *holdingsDeltaState, c proto.Capacity) {
	if state == nil {
		return
	}
	now := h.holdings.clock()
	sig := holdingsOnlySignature(c.StickyDisks, c.Holdings)
	state.holdingsSig = sig
	state.hasSent = true
	state.at = now
	state.hasFetches = c.Fetches != nil
	state.fetches = append([]proto.FetchProgress(nil), c.Fetches...)
	state.tracked = false
	state.complete = false
	mask := h.holdingsMask()
	if mask == 0 && c.StickyDisks == nil && c.Holdings == nil {
		state.tracked = true
		state.complete = true
		state.mask = 0
		state.scannedAt = now
		return
	}
	if _, ok := h.tiers[microvm.Tier].(holdingsTracker); !ok {
		return
	}
	cache := &h.holdings
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if cache.valid && cache.complete && cache.mask == mask {
		if !cache.hasSig {
			cache.sig = holdingsOnlySignature(cache.sticky, cache.holdings)
			cache.hasSig = true
		}
		if cache.sig == sig {
			state.tracked = true
			state.complete = true
			state.gen = cache.gen
			state.mask = cache.mask
			state.scannedAt = cache.at
		}
	}
}

// heartbeatCapacity returns Capacity() for a heartbeat, omitting unchanged stickyDisks, holdings and fetches when the
// connection's welcome advertised HoldingsDelta and HoldingsRefreshEvery hasn't elapsed since the last full send.
func (h *Host) heartbeatCapacity(state *holdingsDeltaState) proto.Capacity {
	if state == nil || !state.enabled {
		return h.Capacity()
	}
	now := h.holdings.clock()
	resync := !state.hasSent || now.Sub(state.at) >= HoldingsRefreshEvery
	fetches := h.readFetches()
	fetchesChanged := resync || !fetchesEqual(state.hasFetches, state.fetches, fetches)

	if !resync && state.tracked && state.complete && now.Sub(state.scannedAt) < HoldingsRefreshEvery {
		mask := h.holdingsMask()
		if mask == state.mask {
			unchanged := mask == 0
			if !unchanged {
				if tracker, ok := h.tiers[microvm.Tier].(holdingsTracker); ok {
					unchanged = tracker.HoldingsGeneration() == state.gen
				}
			}
			if unchanged {
				c := h.baseCapacity()
				if fetchesChanged {
					c.Fetches = fetches
					state.hasFetches = fetches != nil
					state.fetches = append([]proto.FetchProgress(nil), fetches...)
				}
				return c
			}
		}
	}

	c := h.baseCapacity()
	sticky, holdings, meta := h.readHoldings()
	sig := holdingsOnlySignature(sticky, holdings)
	holdingsChanged := resync || sig != state.holdingsSig
	state.tracked = meta.tracked
	state.complete = meta.complete
	state.gen = meta.gen
	state.mask = meta.mask
	state.scannedAt = meta.scannedAt
	if holdingsChanged {
		c.StickyDisks = sticky
		c.Holdings = holdings
		state.holdingsSig = sig
		state.hasSent = true
		state.at = now
	}
	if fetchesChanged {
		c.Fetches = fetches
		state.hasFetches = fetches != nil
		state.fetches = append([]proto.FetchProgress(nil), fetches...)
	}
	return c
}
