package microvm

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// leftovers are the sandboxes and snapshots a previous run of the host left, each record read once, as the host starts:
// what the start takes on, ends or deletes goes by that, so none is there for one step and not for another. What it only
// adds (a pinned base, a block map still to make) is worked out from what is there then.
type leftovers struct {
	sandboxes []leftover[meta]
	snapshots []leftover[snapshotMeta]
	// vms are the processes still at work there, which endLeft ends.
	vms *fc.Processes
}

// leftover is a directory of them. err is why its record wasn't read: fs.ErrNotExist (bare) where it has none, and any
// other error one that is there, whose directory is kept for an operator.
type leftover[T any] struct {
	dir string
	// own is whether the directory is one the host made: a link, or a name no ID has, isn't the host's to remove, nor to
	// end what runs there. It may be an operator's copy, or another name of a sandbox that is well.
	own bool
	rec T
	err error
}

// bare is a directory the previous run began and never published: with no record, which it writes last.
func (l leftover[T]) bare() bool { return errors.Is(l.err, os.ErrNotExist) }

// unread is one whose record is there and can't be read, which is never taken for one that has none.
func (l leftover[T]) unread() bool { return l.err != nil && !l.bare() }

// findLeftovers reads them. A directory it can't list is an error, as is a VM's process it can't look at: what it can't see
// there may run, or be in use.
func (m *Manager) findLeftovers() (leftovers, error) {
	var left leftovers
	var err, snapshotsErr, vmsErr error
	left.sandboxes, err = leftoversIn(filepath.Join(m.cfg.Root, "sandboxes"), readRecord)
	left.snapshots, snapshotsErr = leftoversIn(filepath.Join(m.cfg.Root, "snapshots"), readSnapshotRecord)
	left.vms, vmsErr = fc.ReadProcesses(m.cfg.Root)
	return left, errors.Join(err, snapshotsErr, vmsErr)
}

// endLeft ends what the previous run left running in the VM directory vm, and runs then once it has gone: before it
// answers, or, where it hasn't gone in time, whenever it does. Until then its memory is counted as used (fc.Ending), and so
// are its network slots: slot, the one its record names (0: none), and that of the device it has open. Every VM a start ends
// is ended here, and what was its own removed in then, never beside it.
func (m *Manager) endLeft(vms *fc.Processes, vm string, slot int, then func()) {
	m.end(vm, vms.In(vm), slot, then)
}

func (m *Manager) end(vm string, left []fc.Left, slot int, then func()) {
	var held []int
	if netm := m.cfg.Network; netm != nil {
		slots := []int{slot}
		for _, l := range left {
			for _, tap := range l.Taps {
				slots = append(slots, netm.SlotOfTap(tap))
			}
		}
		// One a sandbox adopted running has (a record of it gone stale) isn't held, nor removed.
		held = slices.DeleteFunc(slots, func(slot int) bool { return !netm.Hold(slot) })
	}
	m.ending.End(vm, left, func() {
		for _, slot := range held {
			m.cfg.Network.Remove(m.cfg.Network.LinkFor(slot, network.EgressNone))
		}
		then()
	})
}

// endStrays ends the VMs of the previous run whose directories are gone: one deleted while its process was still going, which
// a host from before it was waited for did.
func (m *Manager) endStrays(vms *fc.Processes) {
	for _, l := range vms.Strays() {
		m.log.Warn("ending a VM the host's previous run left, whose directory is gone", "dir", l.Dir)
		m.end(l.Dir, []fc.Left{l}, 0, func() {})
	}
}

func leftoversIn[T any](root string, read func(dir string) (T, error)) ([]leftover[T], error) {
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []leftover[T]
	for _, e := range entries {
		dir := filepath.Join(root, e.Name())
		if info, err := os.Stat(dir); err == nil && !info.IsDir() {
			continue
		}
		rec, err := read(dir)
		out = append(out, leftover[T]{dir: dir, own: e.IsDir() && validID(e.Name()), rec: rec, err: err})
	}
	return out, nil
}

// foundRunning is a sandbox the previous run left running, with its Firecracker.
type foundRunning struct {
	s       *sandbox
	machine *fc.Machine
}

// adopt picks up the sandboxes a previous run of the host left: running VMs whose Firecracker is still alive keep
// running, and are taken on before any other is ended; the rest are stopped. Creates it left unfinished (starting) aren't
// sandboxes: reapInterruptedCreates ends them.
func (m *Manager) adopt(left leftovers) {
	var adopted []foundRunning
	var stopped []*sandbox
	for _, l := range left.sandboxes {
		if l.err != nil || l.rec.State == proto.StateStarting {
			continue
		}
		s := &sandbox{dir: l.dir, meta: l.rec}
		// Its last machine's stamp: a stopped sandbox's exit keeps it, and a later machine's stamps start above it.
		s.healthAt = s.meta.HealthAt
		if s.meta.State == proto.StateRunning {
			if machine, err := fc.Attach(s.vmDir(), s.meta.Pid); err == nil {
				machine.Ending = m.ending
				adopted = append(adopted, foundRunning{s, machine})
				continue
			}
		}
		if s.meta.State != proto.StateStopped {
			s.meta.State = proto.StateStopped
			s.meta.Error = "the host restarted while it ran"
			// The memory it was last stopped with is from before that run, which its disk isn't.
			s.meta.Memory = false
			// The kernel's out-of-memory killer ended it, which, before kantel-host's unit kept running past such a kill
			// (OOMPolicy=continue), also restarted the host: that is the cause to report.
			if s.meta.Pid > 0 && m.oomKilled(s.meta.Pid) {
				s.meta.Error = OOMExit
			}
			// Stamped now: after its machine's start, before any later machine's, so Kantel takes the report of this exit
			// (the hello's) only for the run that machine was. One already stopped keeps the stamp its exit had.
			s.healthAt = max(time.Now().UnixMilli(), s.healthAt+1)
			_ = m.writeMeta(s)
		} else if s.meta.Memory && !(fileExists(filepath.Join(s.vmDir(), "mem")) && fileExists(filepath.Join(s.vmDir(), "state"))) {
			// Paused with its memory still in the RAM spool, which the machine's reboot emptied: it has only its disk, which
			// is what a stop, and what the host reports of it, say from here on.
			s.meta.Memory = false
			_ = m.writeMeta(s)
		}
		m.sandboxes[s.meta.ID] = s
		stopped = append(stopped, s)
	}
	if m.cfg.Network != nil {
		m.takeOn(adopted)
	}
	// One that isn't taken over, such as one whose start the restart cut short, doesn't run on with nothing to see it.
	for _, s := range stopped {
		if s.meta.Memory && len(left.vms.In(s.vmDir())) > 0 {
			// What that start ran may have written its disk, which the memory it was stopped with would then go on over.
			s.meta.Memory = false
			_ = m.writeMeta(s)
		}
		m.endLeft(left.vms, s.vmDir(), 0, func() {})
		// Stopping until it has gone, rather than said to be stopped with a VM that may write its disk.
		s.mu.Lock()
		_ = m.stoppedOnceGone(s, func() {})
		s.mu.Unlock()
	}
}

// takeOn takes on the sandboxes found running, the network of them all before anything else is done for any of them.
func (m *Manager) takeOn(adopted []foundRunning) {
	var links []network.Link
	for _, r := range adopted {
		link := m.cfg.Network.LinkFor(r.s.meta.Slot, egressMode(r.s.meta.Egress))
		r.s.link = &link
		links = append(links, link)
	}
	off := m.cfg.Network.Adopt(links)
	for _, r := range adopted {
		if err := off[r.s.link.Slot]; err != nil {
			r.s.networkOff = true
			m.log.Error("a running sandbox's network couldn't be put back; it is off until that works", "sandbox", r.s.meta.ID, "error", err)
		}
		m.adoptRunning(r.s, r.machine)
	}
}

// adoptRunning takes a sandbox whose VM a previous run of the host left running, its link taken over already: its guest and
// what the host serves it, as they were.
func (m *Manager) adoptRunning(s *sandbox, machine *fc.Machine) {
	s.machine = machine
	s.guest = guest.NewClient(filepath.Join(s.vmDir(), fc.VsockSocket))
	m.attach(s, s.link.Slot)
	m.watch(s, machine)
	if m.cfg.Signing != nil {
		if v := s.signingVersion(); v > 0 {
			m.cfg.Signing.Store().Require(s.meta.ID, v)
		}
	}
	m.listenSigning(s)
	if mt := m.mountsOf(s); mt != nil {
		// The guest's mounts are still up: serve them again (each lists its prefix when first asked). Their
		// status is pending until ReconcileMounts confirms them with the guest, once the host is connected.
		if err := mt.Listen(s.vmDir(), fc.VsockSocket); err != nil {
			m.log.Warn("adopted sandbox's mounts", "sandbox", s.meta.ID, "error", err)
		}
		s.adoptedMounts.Store(true)
	}
	m.sandboxes[s.meta.ID] = s
	// Seen before anything in the background holds its lock, so the first List, the hello's, waits for none of it.
	s.mu.Lock()
	m.info(s)
	s.mu.Unlock()
	// A bundle still being built when the host stopped: build it again, and attach it then.
	m.finishBundles(s)
	// A commit the previous run had under way may have left a sticky disk frozen.
	m.thawStickyAfterRestart(s)
	m.log.Info("adopted running sandbox", "sandbox", s.meta.ID, "pid", s.meta.Pid)
	if s.meta.GrowDisk {
		// The previous run answered its create but restarted before growing its disk.
		if size, err := m.size(s.meta.Size); err == nil {
			go m.growDisk(s, size.DiskGiB)
		}
	}
}

// wakeAllAdopted resumes, in the background, each adopted VM the previous run left paused: nothing waits for a
// Firecracker that doesn't answer. New calls it last, as wakeAdopted holds a sandbox's lock while its VM is resumed, and
// what else New does takes those locks.
func (m *Manager) wakeAllAdopted() {
	// As they are now, for the whole of it.
	first, most, giveUp := adoptAskFirst, adoptAskMost, adoptGiveUp
	for _, s := range m.sandboxes {
		go func() {
			s.mu.Lock()
			machine := s.machine
			s.mu.Unlock()
			if machine != nil {
				m.wakeAdopted(s, machine, first, most, giveUp)
			}
		}()
	}
}

// wakeAdopted resumes an adopted sandbox's VM if the previous run left it paused: it ended while a snapshot, or a stop
// that kept its memory, had it so. The Firecracker may still be writing that memory, so its answer is waited for without
// the sandbox's lock, and one that fails is asked for again, first after first and then ever longer, up to most, while
// the machine is still the sandbox's. While it has none the VM can't be paused, so its stop would be cold (its disk kept,
// its memory lost), as Stop does for any VM that won't pause.
//
// After giveUp without an answer its guest settles it: one that answers its health then isn't paused, and runs on; one
// that doesn't is stopped, its disk kept, rather than left frozen and said to run.
func (m *Manager) wakeAdopted(s *sandbox, machine *fc.Machine, first, most, giveUp time.Duration) {
	id, pid := filepath.Base(s.dir), machine.Pid()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-machine.Done():
			cancel()
		case <-ctx.Done():
		}
	}()
	slow := time.AfterFunc(adoptAPITimeout, func() {
		m.log.Warn("adopted a running sandbox whose Firecracker API doesn't answer yet; until it does its stop will be cold", "sandbox", id, "pid", pid)
	})
	paused, err := m.askPaused(ctx, s, machine, first, most, giveUp)
	slow.Stop()
	if err == nil && !paused {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !m.runsStill(s, machine) || ctx.Err() != nil {
		return
	}
	// Asked again under the lock, which a snapshot of this run's may have held: it may have had the VM paused, or have
	// resumed it since.
	actx, done := context.WithTimeout(ctx, resumeWait)
	defer done()
	again, askErr := machine.Paused(actx)
	switch {
	case askErr == nil && !again:
		return
	case askErr != nil && err != nil:
		if m.guestAnswers(ctx, s) {
			m.log.Warn("an adopted sandbox's Firecracker API doesn't answer, but its guest does: it runs on, and its stop will be cold", "sandbox", id, "pid", pid, "error", askErr)
			return
		}
		m.log.Error("neither an adopted sandbox's Firecracker nor its guest answers; stopping it", "sandbox", id, "pid", pid, "error", askErr)
		s.killedFor, s.killed = killedUnanswering, machine
		machine.Kill()
		return
	}
	if err := m.resumePaused(s, machine); err != nil {
		return
	}
	m.log.Info("resumed an adopted sandbox's VM, which the host's previous run left paused", "sandbox", id, "pid", pid)
	// The thaw as it was adopted found nobody to answer it.
	m.thawStickyAfterRestart(s)
}

// killedUnanswering is the error the exit of a VM wakeAdopted gave up on is reported with.
const killedUnanswering = "neither its VM nor its guest answered after the host restarted, so the host stopped it"

// runsStill says whether machine is still the one s runs, on a host that isn't closing. Called with s.mu held.
func (m *Manager) runsStill(s *sandbox, machine *fc.Machine) bool {
	return s.machine == machine && s.meta.State == proto.StateRunning && !m.closed.Load()
}

// askPaused is wakeAdopted's question, asked until it is answered, giveUp has passed, or machine isn't s's any more: an
// error is the last answer's.
func (m *Manager) askPaused(ctx context.Context, s *sandbox, machine *fc.Machine, first, most, giveUp time.Duration) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, giveUp)
	defer cancel()
	for wait := first; ; wait = min(2*wait, most) {
		paused, err := machine.Paused(ctx)
		if err == nil {
			return paused, nil
		}
		select {
		case <-ctx.Done():
			return false, err
		case <-time.After(wait):
		}
		s.mu.Lock()
		still := m.runsStill(s, machine)
		s.mu.Unlock()
		if !still {
			return false, err
		}
	}
}

// reapInterruptedBuilds ends the snapshot boots (size templates' and template builds') a previous run of the host left
// running in their building directories, when it stopped without ending them (a crash, or an update's exit): each
// Firecracker is ended, and its link and building directory removed once it has gone (endLeft), so none of their memory,
// disk or network slots is in use, unaccounted, once the tier takes work. Their builds failed
// with the run; a retry builds again. Finished snapshots and running sandboxes (adopted already) are left as they are.
// The helper containers of root filesystems being made go the same way (rootfsBuilder.reap).
func (m *Manager) reapInterruptedBuilds(vms *fc.Processes) {
	var dirs []string
	for _, parent := range []string{"templates", templateSnapshotsDir} {
		found, _ := filepath.Glob(filepath.Join(m.cfg.Root, parent, "*.building"))
		dirs = append(dirs, found...)
	}
	for _, dir := range dirs {
		m.endLeft(vms, filepath.Join(dir, "vm"), buildSlot(dir), func() {
			if err := os.RemoveAll(dir); err != nil {
				m.log.Warn("interrupted build's directory", "dir", dir, "error", err)
				return
			}
			m.log.Info("ended a snapshot boot the host's previous run left", "dir", dir)
		})
	}
	m.reapInterruptedBuilders(vms)
	if m.tpl != nil {
		m.tpl.rootfs.reap()
	}
}

// buildSlot is the network slot recorded in a build's directory (buildSlotFile), 0 for none.
func buildSlot(dir string) int {
	raw, _ := os.ReadFile(filepath.Join(dir, buildSlotFile))
	slot, _ := strconv.Atoi(strings.TrimSpace(string(raw)))
	return slot
}

// reapInterruptedCreates ends the creates a previous run of the host left unfinished when it stopped (a crash, or an
// update's exit) while their machine started or ran its template's setup, which can take many minutes: each sandbox
// recorded as starting (startMachine records it before its machine starts) has its Firecracker ended, and its link and
// directory removed once that has gone (endLeft), so none of its memory, disk or network slot is in use, unaccounted,
// once the tier takes work. It isn't adopted as a sandbox, since its setup may have run only in
// part: its create failed with the run, as one that fails does, so the host doesn't have it and a retry of the create
// (the control plane's, from the sandbox's saved recipe) makes it again under the same ID.
func (m *Manager) reapInterruptedCreates(left leftovers) {
	for _, l := range left.sandboxes {
		dir, started := l.dir, l.rec
		if l.err != nil || started.State != proto.StateStarting {
			continue
		}
		m.endLeft(left.vms, filepath.Join(dir, "vm"), started.Slot, func() {
			if err := os.RemoveAll(dir); err != nil {
				m.log.Warn("interrupted create's directory", "dir", dir, "error", err)
				return
			}
			m.log.Info("ended a create the host's previous run left unfinished", "sandbox", started.ID)
		})
	}
}

// reapUnpublished deletes, when the host starts, the sandbox and snapshot directories a previous run began and never
// published: one with no meta.json. A snapshot's meta.json is written last (liveSnapshot, saveSnapshot), and a
// create's first after its disk is copied (startMachine, restoreParallel), so a crash or a full disk in between leaves
// a disk copy that adopt, reapInterruptedCreates and every listing pass over, which nothing would ever delete. One
// whose meta.json is there but can't be read is left (endUnread). Only at startup, when no create or snapshot
// is under way, and only directories directly under sandboxes/ and snapshots/: their contents are removed without
// following links (a sandbox's root filesystem and bundle drives, a snapshot's spooled memory), and a sandbox's
// Firecracker, if one was launched, is ended first. Its network link, made before its record, is the one thing left where
// its VM hadn't opened it yet: the slot is known only from that record.
func (m *Manager) reapUnpublished(left leftovers) {
	for _, l := range left.sandboxes {
		if l.own && l.bare() {
			m.endLeft(left.vms, filepath.Join(l.dir, "vm"), 0, func() { m.removeUnpublished(l.dir) })
		}
	}
	for _, l := range left.snapshots {
		if l.own && l.bare() {
			m.removeUnpublished(l.dir)
		}
	}
}

func (m *Manager) removeUnpublished(dir string) {
	size := dirUsage(dir)
	if err := os.RemoveAll(dir); err != nil {
		m.log.Warn("an unpublished directory the host's previous run left", "dir", dir, "error", err)
		return
	}
	m.log.Info("deleted an unpublished directory the host's previous run left", "dir", dir, "bytes", size)
}

// endUnread ends the VMs the previous run left running whose records can't be read, as nothing there knows the slot and the
// memory each has: all at once and each as a cold stop does, its guest's writes on its disk first, where it answers.
// Nothing of them is deleted, nor of a snapshot whose record can't be read: records are written durably now, but an older
// host's could be torn, and that directory may hold a sandbox's only disk. It touches nothing another step of the start
// does, and answers the wait for the last of them to have gone, or be counted until it has (endLeft), before which nothing
// may be given a slot or memory.
func (m *Manager) endUnread(left leftovers) (gone func()) {
	kept := func(dir string, err error) {
		m.log.Warn("a record that can't be read; leaving its directory for an operator", "dir", dir, "bytes", dirUsage(dir), "error", err)
	}
	for _, l := range left.snapshots {
		if l.own && l.unread() {
			kept(l.dir, l.err)
		}
	}
	var ending sync.WaitGroup
	for _, l := range left.sandboxes {
		if !l.own || !l.unread() {
			continue
		}
		ending.Go(func() {
			kept(l.dir, l.err)
			vm := filepath.Join(l.dir, "vm")
			guest := guest.NewClient(filepath.Join(vm, fc.VsockSocket))
			defer guest.Close()
			ctx, cancel := context.WithTimeout(context.Background(), stopSyncTimeout)
			defer cancel()
			_ = guest.Sync(ctx)
			m.endLeft(left.vms, vm, 0, func() {})
		})
	}
	return ending.Wait
}

// reapTransientSnapshots deletes the live forks' snapshots (snapshotMeta.Transient) a previous run left: one whose fork
// was made, or failed, before it could delete it, or whose fork was cut short (reapInterruptedCreates) after taking its
// disk. None is restored again.
func (m *Manager) reapTransientSnapshots(left []leftover[snapshotMeta]) {
	for _, l := range left {
		if l.own && l.err == nil && l.rec.Transient {
			if err := os.RemoveAll(l.dir); err != nil {
				m.log.Warn("a live fork's leftover snapshot", "snapshot", l.rec.ID, "error", err)
				continue
			}
			m.log.Info("deleted a live fork's snapshot the host's previous run left", "snapshot", l.rec.ID)
		}
	}
}

// adoptMappedMemory, after the daemon restarts, deals with the spooled files no sandbox or snapshot links to (those that
// are linked, spool.adopt queues for the disk): one running machines map, live forks', is counted again until the last
// of them exits; any other, such as an interrupted live fork's, is deleted, unless a link couldn't be read. A fork's mapping is found in its
// Firecracker's /proc maps, so nothing about it needs to have been written down before the restart.
func (m *Manager) adoptMappedMemory() {
	if m.cfg.SpoolDir == "" {
		return
	}
	dir := filepath.Clean(m.cfg.SpoolDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	linked := map[string]bool{}
	var unread error
	for kind, mem := range map[string]string{"sandboxes": "vm/mem", "snapshots": "mem"} {
		dirs, err := entriesOf(filepath.Join(m.cfg.Root, kind))
		unread = errors.Join(unread, err)
		for _, in := range dirs {
			dest, err := linkChecked(filepath.Join(in, mem))
			unread = errors.Join(unread, err)
			linked[dest] = true
		}
	}
	if unread != nil {
		m.log.Warn("which spooled memory is in use can't all be read, so none is deleted", "error", unread)
	}
	mapped := map[string][]*fc.Machine{}
	for _, s := range m.sandboxes {
		// Under its lock: adopt's watch clears it when the machine exits.
		s.mu.Lock()
		machine := s.machine
		s.mu.Unlock()
		if machine != nil {
			for _, path := range mappedFiles(machine.Pid(), dir) {
				mapped[path] = append(mapped[path], machine)
			}
		}
	}
	for _, e := range entries {
		path := filepath.Join(dir, e.Name())
		if !strings.HasSuffix(e.Name(), ".mem") || linked[path] {
			continue
		}
		if machines := mapped[path]; len(machines) > 0 && m.spool.adoptMapped(path) {
			m.holdUntilExit(path, machines...)
			m.log.Info("counting running forks' spooled memory again", "file", path, "forks", len(machines))
			continue
		}
		if unread != nil {
			continue
		}
		// Mapped with the spool now off, it is unlinked: the RAM goes when the machine does.
		if err := os.Remove(path); err == nil {
			m.log.Info("deleted spooled memory nothing uses", "file", path)
		}
	}
}

// spoolLinks are the memory files that may be links to spooled files: the sandboxes' and the snapshots'.
func spoolLinks(root string) []string {
	vmMems, _ := filepath.Glob(filepath.Join(root, "sandboxes", "*", "vm", "mem"))
	snapMems, _ := filepath.Glob(filepath.Join(root, "snapshots", "*", "mem"))
	return append(vmMems, snapMems...)
}

// mappedFiles are the files under dir that process pid maps (/proc/<pid>/maps).
func mappedFiles(pid int, dir string) []string {
	raw, err := os.ReadFile(fmt.Sprintf("/proc/%d/maps", pid))
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	var out []string
	for _, line := range strings.Split(string(raw), "\n") {
		// address perms offset dev inode path, the path last (and possibly with spaces).
		fields := strings.Fields(line)
		if len(fields) < 6 {
			continue
		}
		path := strings.TrimSuffix(strings.Join(fields[5:], " "), " (deleted)")
		path = strings.TrimPrefix(path, fc.Pinned)
		if strings.HasPrefix(path, dir+"/") && !seen[path] {
			seen[path] = true
			out = append(out, path)
		}
	}
	return out
}
