package agent

import (
	"github.com/lleverage-ai/kantel/apps/host/internal/disksync"
	"github.com/lleverage-ai/kantel/apps/host/internal/hostinfo"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Capacity is what is free now: the memory budget less what its sandboxes and its template builds use, and the free
// disk less what its builds hold; with the builds named, as they are counted.
func (h *Host) Capacity() proto.Capacity {
	c := h.baseCapacity()
	c.StickyDisks, c.Holdings, _ = h.readHoldings()
	c.Fetches = h.readFetches()
	return c
}

// baseCapacity is Capacity() without sticky disks, object holdings or fetches, so an unchanged delta heartbeat can
// skip cloning and hashing them.
func (h *Host) baseCapacity() proto.Capacity {
	c := proto.Capacity{Warm: map[string]int{}, Load1: hostinfo.Load1(), FreeDiskGiB: hostinfo.FreeDiskGiB(h.cfg.Root)}
	var used int64
	for _, t := range h.tiers {
		mem, running, stopped := t.Usage()
		used += mem
		c.Running += running
		c.Stopped += stopped
	}
	if t, err := h.templateTier(); err == nil {
		ids, memoryMiB, diskGiB := t.TemplateBuilds()
		used += memoryMiB
		c.FreeDiskGiB = max(0, c.FreeDiskGiB-diskGiB)
		c.Builds = ids
	}
	c.FreeMemoryMiB = max(0, h.memoryBudgetMiB()-used)
	if report, free, byUse := h.memoryReport(); report != nil {
		c.Memory = report
		if byUse {
			// Over-commit on: the largest microVM it would admit now, as the control plane places against.
			c.FreeMemoryMiB = free
		}
	}
	c.Disk = h.diskUsage()
	c.UpdateFailed = h.updateFailed.Load()
	if h.mesh != nil {
		c.Mesh = h.mesh.Health()
		h.notePeerRates(c.Mesh)
	}
	return c
}

// readFetches are the fetches under way, waiting or failed (FeatureDiskSync), of the kinds the host fetches: [] for
// none, so the control plane lets go of those it no longer lists.
func (h *Host) readFetches() []proto.FetchProgress {
	if h.fetcher == nil {
		return nil
	}
	kinds := h.syncKinds()
	if len(kinds) == 0 {
		return nil
	}
	fetches := []proto.FetchProgress{}
	for _, p := range h.fetcher.Progress() {
		if _, ok := kinds[p.Kind]; ok {
			fetches = append(fetches, p)
		}
	}
	return fetches
}

// notePeerRates puts on each peer of the mesh's health the rate the host's last fetch from it ran at
// (disksync.Fetcher.Rates), for the control plane's estimate of a move's pause.
func (h *Host) notePeerRates(health *proto.MeshHealth) {
	if health == nil || h.fetcher == nil {
		return
	}
	byHost := map[string]disksync.Rate{}
	for addr, r := range h.fetcher.Rates() {
		if id, ok := h.mesh.PeerAt(addr); ok {
			byHost[id] = r
		}
	}
	for i, p := range health.Peers {
		if r, ok := byHost[p.HostID]; ok {
			health.Peers[i].FetchBytesPerSecond, health.Peers[i].FetchRateAt = r.BytesPerSecond, r.At.UnixMilli()
		}
	}
}

// budgetBeside is what the tier named may use now (microvm.Config.Budget): the memory budget less what the other
// tiers use, and the free disk. It never calls that tier, whose lock is held when it is called.
func (h *Host) budgetBeside(tier string) func() (memoryMiB, diskGiB int64) {
	return func() (int64, int64) {
		memory := h.memoryBudgetMiB()
		for name, t := range h.tiers {
			if name != tier {
				used, _, _ := t.Usage()
				memory -= used
			}
		}
		return memory, hostinfo.FreeDiskGiB(h.cfg.Root)
	}
}

// memoryBudgetMiB is the memory the host gives its sandboxes and template builds: what it has for them, overcommitted.
func (h *Host) memoryBudgetMiB() int64 {
	return int64(float64(h.facts.MemoryMiB) * h.cfg.OvercommitMemory)
}
