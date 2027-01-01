package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

type trackedHoldingsTier struct {
	*fakeTier
	gen         atomic.Uint64
	stickyCalls atomic.Int32
	rootfsCalls atomic.Int32
	stickyNil   atomic.Bool
	sticky      []proto.StickyDiskHolding
	rootfs      []proto.ObjectHolding
}

func (t *trackedHoldingsTier) Usage() (int64, int, int) { return 0, 0, 0 }

func (t *trackedHoldingsTier) HoldingsGeneration() uint64 { return t.gen.Load() }

func (t *trackedHoldingsTier) StickyHoldings() []proto.StickyDiskHolding {
	t.stickyCalls.Add(1)
	if t.stickyNil.Load() {
		return nil
	}
	return t.sticky
}

func (t *trackedHoldingsTier) RootfsHoldings() []proto.ObjectHolding {
	t.rootfsCalls.Add(1)
	return t.rootfs
}

func (t *trackedHoldingsTier) HasRootfs(string, string) bool { return false }
func (t *trackedHoldingsTier) OpenRootfs(string, string) (string, string, error) {
	return "", "", nil
}
func (t *trackedHoldingsTier) RootfsRecord(string) ([]byte, error) { return nil, nil }
func (t *trackedHoldingsTier) RootfsPartial(string) (string, string, error) {
	return "", "", nil
}
func (t *trackedHoldingsTier) PublishFetchedRootfs(string, string, *os.File, []byte, map[string][]byte) error {
	return nil
}
func (t *trackedHoldingsTier) RootfsPartials() []string                    { return nil }
func (t *trackedHoldingsTier) DiscardRootfsPartial(string)                 {}
func (t *trackedHoldingsTier) DeleteSticky(proto.StickyDeleteParams) error { return nil }
func (t *trackedHoldingsTier) CommitSticky(context.Context, proto.StickyCommitParams) (proto.StickyCommitResult, error) {
	return proto.StickyCommitResult{}, nil
}
func (t *trackedHoldingsTier) StickyMapDigest(context.Context, string, string) string { return "" }

var _ StickyDisks = (*trackedHoldingsTier)(nil)
var _ holdingsTracker = (*trackedHoldingsTier)(nil)

func TestHoldingsCacheSkipsDiskUntilMutationOrRefresh(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	tier := &trackedHoldingsTier{
		sticky: []proto.StickyDiskHolding{{
			DiskID: "dsk_1",
			Versions: []proto.StickyVersionHolding{{
				Version: "v1", MapDigest: "sha256:" + strings.Repeat("a", 64), AllocatedBytes: 4096,
			}},
		}},
	}
	h := newTestHost(t, tier)
	h.holdings.now = func() time.Time { return now }

	// First call scans disk once.
	first := h.Capacity()
	if len(first.StickyDisks) != 1 || first.StickyDisks[0].DiskID != "dsk_1" {
		t.Fatalf("unexpected first sticky holdings: %+v", first.StickyDisks)
	}
	if got := tier.stickyCalls.Load(); got != 1 {
		t.Fatalf("expected 1 scan, got %d", got)
	}

	// Repeated calls within HoldingsRefreshEvery with unchanged generation reuse the cache.
	for range 5 {
		now = now.Add(15 * time.Second)
		got := h.Capacity()
		if len(got.StickyDisks) != 1 || got.StickyDisks[0].DiskID != "dsk_1" {
			t.Fatalf("unexpected cached sticky holdings: %+v", got.StickyDisks)
		}
	}
	if got := tier.stickyCalls.Load(); got != 1 {
		t.Fatalf("expected cache hit with 1 total scan, got %d", got)
	}

	// Advancing HoldingsGeneration invalidates the cache immediately.
	tier.sticky = []proto.StickyDiskHolding{}
	tier.gen.Add(1)
	afterMutation := h.Capacity()
	if afterMutation.StickyDisks == nil || len(afterMutation.StickyDisks) != 0 {
		t.Fatalf("expected empty non-nil sticky slice after mutation, got %#v", afterMutation.StickyDisks)
	}
	if got := tier.stickyCalls.Load(); got != 2 {
		t.Fatalf("expected 2 scans after mutation, got %d", got)
	}

	// Waiting HoldingsRefreshEvery forces a safety rescan even without a generation change.
	now = now.Add(HoldingsRefreshEvery)
	_ = h.Capacity()
	if got := tier.stickyCalls.Load(); got != 3 {
		t.Fatalf("expected 3 scans after HoldingsRefreshEvery, got %d", got)
	}

	// A failed (nil) read is not cached as complete, so the next call retries right away.
	tier.stickyNil.Store(true)
	tier.gen.Add(1)
	if got := h.Capacity().StickyDisks; got != nil {
		t.Fatalf("expected nil on unreadable sticky inventory, got %#v", got)
	}
	tier.stickyNil.Store(false)
	if got := h.Capacity().StickyDisks; got == nil {
		t.Fatalf("expected retry after nil read, got nil")
	}
	if got := tier.stickyCalls.Load(); got != 5 {
		t.Fatalf("expected 5 scans total, got %d", got)
	}
}

func TestHeartbeatCapacityDeltaAndOldControlPlane(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	tier := &trackedHoldingsTier{
		sticky: []proto.StickyDiskHolding{{
			DiskID: "dsk_1",
			Versions: []proto.StickyVersionHolding{{
				Version: "v1", MapDigest: "sha256:" + strings.Repeat("b", 64), AllocatedBytes: 4096,
			}},
		}},
	}
	h := newTestHost(t, tier)
	h.holdings.now = func() time.Time { return now }

	// Against an old control plane (HoldingsDelta: false), heartbeats still include holdings from cache (no extra scan).
	oldState := &holdingsDeltaState{enabled: false}
	hello := h.Capacity()
	h.noteSentHoldings(oldState, hello)
	now = now.Add(15 * time.Second)
	oldBeat := h.heartbeatCapacity(oldState)
	if len(oldBeat.StickyDisks) != 1 || tier.stickyCalls.Load() != 1 {
		t.Fatalf("old control plane heartbeat should include cached holdings with 1 scan; sticky=%+v scans=%d",
			oldBeat.StickyDisks, tier.stickyCalls.Load())
	}

	// Against a new control plane (HoldingsDelta: true), unchanged heartbeats omit stickyDisks/holdings/fetches.
	deltaState := &holdingsDeltaState{enabled: true}
	h.noteSentHoldings(deltaState, hello)
	now = now.Add(15 * time.Second)
	quiet := h.heartbeatCapacity(deltaState)
	rawQuiet, _ := json.Marshal(quiet)
	if strings.Contains(string(rawQuiet), "stickyDisks") || strings.Contains(string(rawQuiet), "holdings") || strings.Contains(string(rawQuiet), "fetches") {
		t.Fatalf("unchanged delta heartbeat should omit holdings fields, got %s", rawQuiet)
	}

	// A mutation causes the very next heartbeat to include the updated holdings.
	tier.sticky = []proto.StickyDiskHolding{}
	tier.gen.Add(1)
	now = now.Add(15 * time.Second)
	changed := h.heartbeatCapacity(deltaState)
	rawChanged, _ := json.Marshal(changed)
	if !strings.Contains(string(rawChanged), `"stickyDisks":[]`) {
		t.Fatalf("changed delta heartbeat should send updated empty stickyDisks, got %s", rawChanged)
	}

	// Next unchanged heartbeat omits again, until HoldingsRefreshEvery triggers a safety resync.
	now = now.Add(15 * time.Second)
	quietAgain := h.heartbeatCapacity(deltaState)
	rawQuietAgain, _ := json.Marshal(quietAgain)
	if strings.Contains(string(rawQuietAgain), "stickyDisks") {
		t.Fatalf("subsequent unchanged heartbeat should omit stickyDisks, got %s", rawQuietAgain)
	}

	now = now.Add(HoldingsRefreshEvery)
	resync := h.heartbeatCapacity(deltaState)
	rawResync, _ := json.Marshal(resync)
	if !strings.Contains(string(rawResync), `"stickyDisks":[]`) {
		t.Fatalf("safety resync heartbeat should re-send stickyDisks, got %s", rawResync)
	}
}

func newTestHost(t *testing.T, tier Tier) *Host {
	t.Helper()
	h := &Host{
		cfg:   Config{Root: t.TempDir()},
		tiers: map[string]Tier{microvm.Tier: tier},
		order: []string{microvm.Tier},
	}
	return h
}

// What a host has come to hold is told within a check, not at the next heartbeat, and nothing more is sent for it.
func TestAChangeOfHoldingsIsToldEarly(t *testing.T) {
	tier := &trackedHoldingsTier{}
	tier.gen.Store(3)
	h := newTestHost(t, tier)
	ctx, stop := context.WithCancel(t.Context())
	const check = 20 * time.Millisecond
	beats, ended := make(chan uint64, 100), make(chan error, 1)
	go func() {
		ended <- h.heartbeats(ctx, time.Hour, check, func() error {
			beats <- tier.gen.Load()
			return nil
		})
	}()
	told := func(want uint64) {
		t.Helper()
		select {
		case gen := <-beats:
			if gen != want {
				t.Fatalf("told of %d, not %d", gen, want)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("never told of %d", want)
		}
	}
	// Once connected, whatever changed since the hello was made.
	told(3)
	for gen := uint64(4); gen < 7; gen++ {
		tier.gen.Store(gen)
		told(gen)
	}
	time.Sleep(5 * check)
	if n := len(beats); n != 0 {
		t.Fatalf("%d heartbeats with nothing changed", n)
	}
	stop()
	if err := <-ended; err != nil {
		t.Fatal(err)
	}
}

// A heartbeat that can't be sent ends them, for the connection to be made again.
func TestHeartbeatsEndWithTheirConnection(t *testing.T) {
	h := newTestHost(t, &trackedHoldingsTier{})
	gone := errors.New("gone")
	if err := h.heartbeats(t.Context(), time.Millisecond, time.Hour, func() error { return gone }); !errors.Is(err, gone) {
		t.Fatal(err)
	}
}

type trackedSyncTier struct {
	*snapshotFetchTier
	gen       atomic.Uint64
	mu        sync.Mutex
	sticky    []proto.StickyDiskHolding
	rootfs    []proto.ObjectHolding
	snapshots []proto.ObjectHolding
	heldSnaps map[string]bool
}

func (t *trackedSyncTier) HoldingsGeneration() uint64 { return t.gen.Load() }

func (t *trackedSyncTier) StickyHoldings() []proto.StickyDiskHolding {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.sticky
}

func (t *trackedSyncTier) RootfsHoldings() []proto.ObjectHolding {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.rootfs
}

func (t *trackedSyncTier) SnapshotHoldings() []proto.ObjectHolding {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.snapshots
}

func (t *trackedSyncTier) HoldsSnapshot(id, version string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.heldSnaps[id+"/"+version]
}

// Every kind of change (sticky disks, object holdings, fetches starting/failing/clearing, and recovery from an
// incomplete read) is still reported under HoldingsDelta, while unchanged heartbeats skip cloning and hashing.
func TestHeartbeatCapacityReportsEveryKindOfChange(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	digest := "sha256:" + strings.Repeat("c", 64)
	tier := &trackedSyncTier{
		snapshotFetchTier: &snapshotFetchTier{
			rootfsFetchTier: &rootfsFetchTier{
				fetchTier: &fetchTier{
					stickyTier: &stickyTier{lifecycleTier: newLifecycleTier()},
				},
			},
		},
		sticky: []proto.StickyDiskHolding{{
			DiskID:   "dsk_1",
			Versions: []proto.StickyVersionHolding{{Version: "v1", MapDigest: digest, AllocatedBytes: 4096}},
		}},
		rootfs:    []proto.ObjectHolding{},
		snapshots: []proto.ObjectHolding{},
		heldSnaps: map[string]bool{},
	}
	h := newLifecycleHost(t, tier.lifecycleTier)
	h.tiers[microvm.Tier] = tier
	h.mesh = &fakeMesh{}
	h.cfg.SyncRateMbit = -1
	h.holdings.now = func() time.Time { return now }

	asked, gate := make(chan struct{}, 8), make(chan struct{})
	h.callKantel = func(ctx context.Context, method string, params any) (json.RawMessage, error) {
		asked <- struct{}{}
		select {
		case <-gate:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		return json.RawMessage(`{"holders":[]}`), nil
	}
	h.startPeerSync()
	defer h.syncStop()

	state := &holdingsDeltaState{enabled: true}
	h.noteSentHoldings(state, h.Capacity())

	// Unchanged heartbeat omits all three fields.
	now = now.Add(15 * time.Second)
	quiet := h.heartbeatCapacity(state)
	if quiet.StickyDisks != nil || quiet.Holdings != nil || quiet.Fetches != nil {
		t.Fatalf("unchanged heartbeat should omit holdings and fetches: %+v", quiet)
	}

	// Sticky disk change is reported without resending unchanged fetches.
	tier.mu.Lock()
	tier.sticky = append(tier.sticky, proto.StickyDiskHolding{
		DiskID:   "dsk_2",
		Versions: []proto.StickyVersionHolding{{Version: "v1", MapDigest: digest, AllocatedBytes: 8192}},
	})
	tier.mu.Unlock()
	tier.gen.Add(1)
	now = now.Add(15 * time.Second)
	stickyBeat := h.heartbeatCapacity(state)
	if len(stickyBeat.StickyDisks) != 2 || stickyBeat.Fetches != nil {
		t.Fatalf("sticky change should report stickyDisks (2) and omit unchanged fetches: sticky=%d fetches=%v",
			len(stickyBeat.StickyDisks), stickyBeat.Fetches)
	}

	// Rootfs object holding change is reported.
	tier.mu.Lock()
	tier.rootfs = []proto.ObjectHolding{{
		ObjectID: "tpl_1",
		Versions: []proto.ObjectVersionHolding{{Version: "v1", MapDigest: digest, AllocatedBytes: 16384}},
	}}
	tier.mu.Unlock()
	tier.gen.Add(1)
	now = now.Add(15 * time.Second)
	rootfsBeat := h.heartbeatCapacity(state)
	if len(rootfsBeat.Holdings[proto.DiskKindRootfs]) != 1 {
		t.Fatalf("rootfs change should be reported: %+v", rootfsBeat.Holdings)
	}

	// A fetch starting reports fetches while leaving unchanged stickyDisks and holdings omitted (gen didn't move).
	if err := call(t, h, proto.MethodDiskFetch, proto.DiskFetchParams{Kind: proto.DiskKindSnapshot, ObjectID: "snp_1", Version: microvm.SnapshotDisk}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-asked:
	case <-time.After(5 * time.Second):
		t.Fatal("fetch never asked for snapshot record")
	}
	now = now.Add(15 * time.Second)
	fetchStart := h.heartbeatCapacity(state)
	if fetchStart.StickyDisks != nil || fetchStart.Holdings != nil {
		t.Fatalf("fetch-only change should omit unchanged holdings: sticky=%v holdings=%v", fetchStart.StickyDisks, fetchStart.Holdings)
	}
	if len(fetchStart.Fetches) != 1 || fetchStart.Fetches[0].State != proto.FetchQueued {
		t.Fatalf("expected queued fetch report, got %+v", fetchStart.Fetches)
	}

	// Same fetch state on the next heartbeat is omitted.
	now = now.Add(15 * time.Second)
	fetchSame := h.heartbeatCapacity(state)
	if fetchSame.Fetches != nil {
		t.Fatalf("unchanged fetch should be omitted, got %+v", fetchSame.Fetches)
	}

	// Fetch failing (still without advancing HoldingsGeneration) is reported.
	close(gate)
	deadline := time.Now().Add(5 * time.Second)
	var failedBeat proto.Capacity
	for {
		now = now.Add(time.Second)
		failedBeat = h.heartbeatCapacity(state)
		if len(failedBeat.Fetches) == 1 && failedBeat.Fetches[0].State == proto.FetchFailed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("never observed failed fetch in heartbeat, last=%+v", failedBeat.Fetches)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if failedBeat.StickyDisks != nil || failedBeat.Holdings != nil {
		t.Fatalf("failed fetch transition should omit unchanged holdings")
	}

	// Once the snapshot becomes held and HoldingsGeneration advances, both the new snapshot holding and fetches:[] go out.
	tier.mu.Lock()
	tier.heldSnaps["snp_1/"+microvm.SnapshotDisk] = true
	tier.snapshots = []proto.ObjectHolding{{
		ObjectID: "snp_1",
		Versions: []proto.ObjectVersionHolding{{Version: microvm.SnapshotDisk, MapDigest: digest, AllocatedBytes: 4096}},
	}}
	tier.mu.Unlock()
	tier.gen.Add(1)
	now = now.Add(15 * time.Second)
	doneBeat := h.heartbeatCapacity(state)
	if len(doneBeat.Holdings[proto.DiskKindSnapshot]) != 1 {
		t.Fatalf("expected snapshot holding after publish, got %+v", doneBeat.Holdings)
	}
	if doneBeat.Fetches == nil || len(doneBeat.Fetches) != 0 {
		t.Fatalf("expected empty non-nil fetches slice after fetch cleared, got %#v", doneBeat.Fetches)
	}
}

// A failed (incomplete) holdings read is never fast-skipped on the next heartbeat, and a tier without
// HoldingsGeneration still reports changes via signature comparison.
func TestHeartbeatCapacityRetriesIncompleteAndHandlesUntrackedTier(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	tier := &trackedHoldingsTier{
		sticky: []proto.StickyDiskHolding{{
			DiskID:   "dsk_1",
			Versions: []proto.StickyVersionHolding{{Version: "v1", MapDigest: "sha256:" + strings.Repeat("d", 64), AllocatedBytes: 4096}},
		}},
	}
	tier.stickyNil.Store(true)
	h := newTestHost(t, tier)
	h.holdings.now = func() time.Time { return now }

	state := &holdingsDeltaState{enabled: true}
	h.noteSentHoldings(state, h.Capacity())
	tier.stickyNil.Store(false)
	now = now.Add(15 * time.Second)
	recovered := h.heartbeatCapacity(state)
	if len(recovered.StickyDisks) != 1 || recovered.StickyDisks[0].DiskID != "dsk_1" {
		t.Fatalf("expected retry after incomplete initial read, got %+v", recovered.StickyDisks)
	}

	// Untracked tier (implements StickyDisks without holdingsTracker).
	untracked := &untrackedStickyTier{sticky: []proto.StickyDiskHolding{{DiskID: "dsk_a"}}}
	h2 := newTestHost(t, untracked)
	h2.holdings.now = func() time.Time { return now }
	state2 := &holdingsDeltaState{enabled: true}
	h2.noteSentHoldings(state2, h2.Capacity())
	now = now.Add(15 * time.Second)
	if beat := h2.heartbeatCapacity(state2); beat.StickyDisks != nil {
		t.Fatalf("unchanged untracked tier should omit stickyDisks, got %+v", beat.StickyDisks)
	}
	untracked.sticky = []proto.StickyDiskHolding{{DiskID: "dsk_b"}}
	now = now.Add(15 * time.Second)
	if beat := h2.heartbeatCapacity(state2); len(beat.StickyDisks) != 1 || beat.StickyDisks[0].DiskID != "dsk_b" {
		t.Fatalf("changed untracked tier should report new stickyDisks, got %+v", beat.StickyDisks)
	}
}

type untrackedStickyTier struct {
	*fakeTier
	sticky []proto.StickyDiskHolding
}

func (u *untrackedStickyTier) Usage() (int64, int, int)                    { return 0, 0, 0 }
func (u *untrackedStickyTier) StickyHoldings() []proto.StickyDiskHolding   { return u.sticky }
func (u *untrackedStickyTier) DeleteSticky(proto.StickyDeleteParams) error { return nil }
func (u *untrackedStickyTier) CommitSticky(context.Context, proto.StickyCommitParams) (proto.StickyCommitResult, error) {
	return proto.StickyCommitResult{}, nil
}
func (u *untrackedStickyTier) StickyMapDigest(context.Context, string, string) string { return "" }

func BenchmarkHeartbeatCapacityUnchanged(b *testing.B) {
	now := time.Unix(1_700_000_000, 0)
	digest := "sha256:" + strings.Repeat("a", 64)
	sticky := make([]proto.StickyDiskHolding, 100)
	for i := range sticky {
		sticky[i] = proto.StickyDiskHolding{
			DiskID: fmt.Sprintf("dsk_%04d", i),
			Versions: []proto.StickyVersionHolding{
				{Version: "v2", MapDigest: digest, AllocatedBytes: 4 << 20},
				{Version: "v1", MapDigest: digest, AllocatedBytes: 4 << 20},
			},
		}
	}
	rootfs := make([]proto.ObjectHolding, 50)
	for i := range rootfs {
		rootfs[i] = proto.ObjectHolding{
			ObjectID: fmt.Sprintf("tpl_%04d", i),
			Versions: []proto.ObjectVersionHolding{
				{Version: "v2", MapDigest: digest, AllocatedBytes: 64 << 20},
				{Version: "v1", MapDigest: digest, AllocatedBytes: 64 << 20},
			},
		}
	}
	tier := &trackedHoldingsTier{sticky: sticky, rootfs: rootfs}
	h := &Host{
		cfg:   Config{Root: b.TempDir()},
		tiers: map[string]Tier{microvm.Tier: tier},
		order: []string{microvm.Tier},
	}
	h.holdings.now = func() time.Time { return now }
	state := &holdingsDeltaState{enabled: true}
	h.noteSentHoldings(state, h.Capacity())
	now = now.Add(15 * time.Second)
	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		_ = h.heartbeatCapacity(state)
	}
}
