package agent

import (
	"context"
	"crypto/sha256"
	"encoding/json"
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
	// now stands in for time.Now in tests.
	now func() time.Time
}

func (c *holdingsCache) clock() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

// holdingsDeltaState tracks the last holdings and fetches sent on one control-plane connection when Welcome.HoldingsDelta
// is on, so unchanged heartbeats leave those fields out until something changes or HoldingsRefreshEvery elapses.
type holdingsDeltaState struct {
	enabled bool
	hasSig  bool
	sig     [32]byte
	at      time.Time
}

func (h *Host) readHoldings() ([]proto.StickyDiskHolding, map[string][]proto.ObjectHolding) {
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
		return nil, nil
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
		sticky, holdings, _ := scan()
		return sticky, holdings
	}

	cache := &h.holdings
	cache.mu.Lock()
	defer cache.mu.Unlock()
	now := cache.clock()
	gen := tracker.HoldingsGeneration()
	if cache.valid && cache.complete && cache.gen == gen && cache.mask == mask && now.Sub(cache.at) < HoldingsRefreshEvery {
		return cloneStickyHoldings(cache.sticky), cloneObjectHoldings(cache.holdings)
	}
	sticky, holdings, complete := scan()
	cache.valid = true
	cache.complete = complete
	cache.gen = gen
	cache.mask = mask
	cache.at = now
	cache.sticky = sticky
	cache.holdings = holdings
	return cloneStickyHoldings(sticky), cloneObjectHoldings(holdings)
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

func holdingsSignature(c proto.Capacity) [32]byte {
	payload := struct {
		HasSticky   bool                             `json:"hs"`
		StickyDisks []proto.StickyDiskHolding        `json:"s,omitempty"`
		Holdings    map[string][]proto.ObjectHolding `json:"h,omitempty"`
		HasFetches  bool                             `json:"hf"`
		Fetches     []proto.FetchProgress            `json:"f,omitempty"`
	}{
		HasSticky:   c.StickyDisks != nil,
		StickyDisks: c.StickyDisks,
		Holdings:    c.Holdings,
		HasFetches:  c.Fetches != nil,
		Fetches:     c.Fetches,
	}
	raw, _ := json.Marshal(payload)
	return sha256.Sum256(raw)
}

func (h *Host) noteSentHoldings(state *holdingsDeltaState, c proto.Capacity) {
	if state == nil {
		return
	}
	state.sig = holdingsSignature(c)
	state.hasSig = true
	state.at = h.holdings.clock()
}

// heartbeatCapacity returns Capacity() for a heartbeat, omitting unchanged stickyDisks, holdings and fetches when the
// connection's welcome advertised HoldingsDelta and HoldingsRefreshEvery hasn't elapsed since the last full send.
func (h *Host) heartbeatCapacity(state *holdingsDeltaState) proto.Capacity {
	c := h.Capacity()
	if state == nil || !state.enabled {
		return c
	}
	now := h.holdings.clock()
	sig := holdingsSignature(c)
	if state.hasSig && sig == state.sig && now.Sub(state.at) < HoldingsRefreshEvery {
		c.StickyDisks = nil
		c.Holdings = nil
		c.Fetches = nil
		return c
	}
	state.sig = sig
	state.hasSig = true
	state.at = now
	return c
}
