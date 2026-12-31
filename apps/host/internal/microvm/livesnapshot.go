package microvm

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// liveSnapshot snapshots a running sandbox (memory and disk) and lets it carry on. Called with s.mu held.
//
// transient is a snapshot deleted once used (a live fork's): memory spooled to RAM isn't queued for the disk, and its
// spool file is returned, held for the caller (spool.hold) to let go of once the snapshot has gone.
//
// begin is called as the machine is about to be paused.
//
// reserve, where it isn't nil, reserves the snapshot's room on the disk once the machine is paused and its disk can no
// longer change, before anything is copied (pausedForCopy); refused, the machine is resumed and the refusal answered.
func (m *Manager) liveSnapshot(ctx context.Context, s *sandbox, snap *proto.SnapshotInfo, t timings, transient bool, begin func(), reserve func() (func(), error)) (spooled string, err error) {
	// Before anything is written: the ID is joined under snapshots/, so one such as ../sandboxes/<id>/vm would put this
	// sandbox's disk into another's.
	if !validID(snap.ID) {
		return "", &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	start := time.Now()
	sdir := m.snapshotDir(snap.ID)
	if err := os.MkdirAll(sdir, 0o700); err != nil {
		return "", err
	}
	_ = s.guest.Sync(ctx)
	t.step("sync", &start)
	// Firecracker resets the VM's vsock connections when it snapshots: a kept-alive one would answer the next call
	// with EOF (seen after a live fork). Drop them so the next call dials afresh.
	s.guest.Close()
	begin()
	resume, release, err := pausedForCopy(func() (func() error, error) { return m.pauseMachine(ctx, s) }, m.diskBarrier(s), reserve)
	if err != nil {
		os.RemoveAll(sdir)
		return "", err
	}
	defer release()
	defer func() {
		// The snapshot is whole either way; a VM that won't resume has been stopped (pauseMachine), not left frozen.
		if rerr := resume(); rerr != nil {
			m.log.Warn("after a live snapshot", "sandbox", s.meta.ID, "err", rerr)
		}
		s.guest.Close()
		t.step("resume", &start)
	}()
	spooled, err = m.copyPaused(ctx, s, sdir, t, transient)
	if err == nil && len(s.meta.StickyDisks) > 0 {
		// Still paused: once no write is in flight, its sticky drives are as its memory has them.
		if err = s.machine.Barrier(ctx); err == nil {
			// A save reserved their room with its disk; a live fork reserves nothing for its disk, which its create
			// counts, so each sticky drive's full copy reserves its own.
			err = m.keepSticky(s.vmDir(), sdir, s.meta.StickyDisks, reserve != nil)
		}
		t.step("sticky", &start)
	}
	t.step("capture", &start)
	if err != nil {
		os.RemoveAll(sdir)
		m.spool.cancel(spooled)
		return "", err
	}
	snap.SizeBytes = m.snapshotBytes(sdir)
	// Transient before the fork can take its disk: a host restarting in between must find it is no snapshot to keep.
	if err := m.writeSnapshotMetaAs(s, snap, transient); err != nil {
		os.RemoveAll(sdir)
		m.spool.cancel(spooled)
		return "", err
	}
	if spooled != "" {
		m.spool.hold(spooled)
	}
	return spooled, nil
}

// copyPaused writes a paused VM's memory and state to a live snapshot's directory, and a copy of its disk with its bundle
// drives, as one instant. spooled is the spool's file a transient snapshot's memory is left in (liveSnapshot), for the
// caller to cancel, after an error too. Called with s.mu held.
func (m *Manager) copyPaused(ctx context.Context, s *sandbox, sdir string, t timings, transient bool) (spooled string, err error) {
	mem := filepath.Join(sdir, "mem")
	memWrite, memDone := m.memFile(s.meta.Size, mem)
	// Memory going to RAM (the spool), the disk is copied beside it, the VM paused for the longer of the two rather than
	// both. (Memory going to the disk, the two would share it, and side by side took as long as one after the other.)
	// Paused, the guest asks for no more I/O, so the disk holds still; but a request it queued just before the pause may
	// still be served while the copy runs, and the memory would then say done what the copy may have missed. So the
	// disk is watched for writes (writeWatch: inotify, not its timestamps, which a write in the same clock tick leaves as
	// they were) from before the copy until after the memory, and its stamp is checked too: any write in between and it
	// is copied again, after the memory, as it is when the memory goes to the disk. A disk that can't be watched is
	// copied after the memory.
	beside := memWrite != mem
	disk := filepath.Join(s.vmDir(), fc.DiskFile)
	var watch *writeWatch
	if beside {
		w, err := watchWrites(disk)
		if err != nil {
			m.log.Warn("can't watch the disk for writes; copying it after the memory", "sandbox", s.meta.ID, "err", err)
			beside = false
		} else {
			watch = w
			defer watch.close()
		}
	}
	before, statErr := os.Stat(disk)
	if statErr != nil {
		_ = memDone(false)
		return "", statErr
	}
	captured := time.Now()
	var diskErr error
	var diskMs float64
	diskDone := make(chan struct{})
	copyDisk := func() {
		defer close(diskDone)
		from := time.Now()
		diskErr = copySparse(disk, filepath.Join(sdir, fc.DiskFile))
		if diskErr == nil {
			diskErr = keepDrives(s.vmDir(), sdir, s.meta.BundleSlots)
		}
		diskMs = float64(time.Since(from).Microseconds()) / 1000
	}
	if beside {
		go copyDisk()
	}
	if transient && memWrite != mem {
		spooled = memWrite
		memDone = func(ok bool) error {
			if !ok {
				m.spool.cancel(spooled)
				return nil
			}
			return os.Symlink(spooled, mem)
		}
	}
	memErr := s.machine.Snapshot(ctx, filepath.Join(sdir, "state"), memWrite)
	if memErr == nil {
		memErr = memDone(true)
	} else {
		_ = memDone(false)
	}
	t["snapshot"] = float64(time.Since(captured).Microseconds()) / 1000
	if !beside {
		if memErr == nil {
			copyDisk()
		} else {
			close(diskDone)
		}
	}
	<-diskDone
	t["disk"] = diskMs
	// After a Barrier, so a write still under way as the copy ended is in the watch too (copyQuietDisk).
	if beside && memErr == nil && diskErr == nil && (s.machine.Barrier(ctx) != nil || watch.written() || !unchanged(disk, before)) {
		m.log.Info("disk written during a live snapshot; copying it again", "sandbox", s.meta.ID)
		again := time.Now()
		diskErr = copySparse(disk, filepath.Join(sdir, fc.DiskFile))
		t.step("disk.again", &again)
	}
	return spooled, errors.Join(memErr, diskErr)
}

// diskCopies is how many times liveDiskSnapshot copies a disk that keeps being written while paused before it gives up.
const diskCopies = 4

// liveDiskSnapshot snapshots a running sandbox's disk alone (no memory) and lets it carry on: what a save keeps unless
// it asks for memory. Called with s.mu held.
//
// The copy is crash-consistent: what the disk would hold had the machine lost power at the pause. The guest flushes its
// page cache first (sync), so that is everything written until then, and the VM is paused for the copy, so the guest
// asks for no more I/O. A request it queued just before the pause may still be served during the copy, though, and a
// copy that saw part of it would be torn. So each copy is watched for writes (writeWatch, and the file's stamp beside
// it), and one that saw any is made again: a copy no write overlapped is the disk at one instant. With reflinks
// (copySparse) a copy is a clone, made in an instant.
//
// With no memory kept, what the guest hadn't written back would be lost without a word: a sync that fails fails the
// save, the VM running on as it was.
func (m *Manager) liveDiskSnapshot(ctx context.Context, s *sandbox, snap *proto.SnapshotInfo, reserve func() (func(), error)) error {
	if !validID(snap.ID) {
		return &proto.Error{Code: proto.ErrInvalid, Message: "bad snapshot ID"}
	}
	sdir := m.snapshotDir(snap.ID)
	if err := os.MkdirAll(sdir, 0o700); err != nil {
		return err
	}
	if err := s.guest.Sync(ctx); err != nil {
		os.RemoveAll(sdir)
		return fmt.Errorf("the sandbox couldn't write its files back to its disk for the snapshot: %w", err)
	}
	resume, release, err := pausedForCopy(func() (func() error, error) { return m.pauseMachine(ctx, s) }, m.diskBarrier(s), reserve)
	if err != nil {
		os.RemoveAll(sdir)
		return err
	}
	defer release()
	err = copyQuietDisk(filepath.Join(s.vmDir(), fc.DiskFile), filepath.Join(sdir, fc.DiskFile), diskCopies, m.diskBarrier(s))
	if err == nil {
		// Paused, with no write in flight (copyQuietDisk's last barrier): its sticky drives as they are with its disk.
		err = m.keepSticky(s.vmDir(), sdir, s.meta.StickyDisks, reserve != nil)
	}
	if rerr := resume(); rerr != nil {
		err = errors.Join(err, rerr)
	}
	if err != nil {
		os.RemoveAll(sdir)
		return err
	}
	snap.Memory = false
	snap.SizeBytes = m.snapshotBytes(sdir)
	if err := m.writeSnapshotMeta(s, snap); err != nil {
		os.RemoveAll(sdir)
		return err
	}
	return nil
}

// trimWait bounds the guest's trim before a save: past it the save goes ahead with whatever was trimmed by then.
const trimWait = 20 * time.Second

// trimDisk asks the guest to discard its disk's free blocks (fstrim) before a save, so that with discard on the drive
// (Config.Discard) the bytes of files it deleted are holes in disk.ext4 and the snapshot copies none of them. Best
// effort, within trimWait: a guest agent too old to trim, a disk booted without discard, or a slow or failed trim only
// leaves the snapshot as big as it would have been. Called with s.mu held.
func (m *Manager) trimDisk(ctx context.Context, s *sandbox) {
	m.trimGuestDisk(ctx, s.meta.ID, s.guest)
}

// trimGuestDisk is trimDisk's call to the guest agent, and says whether it trimmed. The agent ships in the sandbox
// image (host-images), not with the host, so for a while a host talks to agents from before POST /disk/trim: their 404
// answers at once and is no trim, quietly, as is a disk booted without discard (501). The guest's trim isn't stopped
// when trimWait ends (the ioctl runs on), so the agent runs one at a time and answers 409 to another meanwhile: a
// trim that hangs costs each later save nothing, and holds nothing they need.
func (m *Manager) trimGuestDisk(ctx context.Context, id string, client *guest.Client) bool {
	ctx, cancel := context.WithTimeout(ctx, trimWait)
	defer cancel()
	start := time.Now()
	trimmed, err := client.TrimDisk(ctx)
	switch status := guest.StatusOf(err); {
	case err == nil:
		m.log.Info("trimmed the disk before a snapshot", "sandbox", id, "bytes", trimmed, "ms", time.Since(start).Milliseconds())
		return true
	case status == http.StatusNotFound, status == http.StatusNotImplemented, status == http.StatusConflict:
		// An agent that can't trim, a disk that can't discard, or a trim still running: nothing to say.
	default:
		m.log.Debug("no trim before the snapshot", "sandbox", id, "err", err)
	}
	return false
}

// pausedForCopy pauses a machine (pause), waits until no write of its guest is in flight (barrier, fc.Machine.Barrier),
// and then, its disk still, reserves the copy's room (reserve; nil reserves nothing, and waits for nothing): measured now, it is exact, where a measure taken while it ran could be outgrown by the writes its guest
// flushed before the pause. Refused, the machine is resumed (pause's resume, which stops one that won't) and the
// refusal answered. Otherwise the caller resumes it, and releases the room once the copy is written.
func pausedForCopy(
	pause func() (func() error, error),
	barrier func() error,
	reserve func() (func(), error),
) (resume func() error, release func(), err error) {
	resume, err = pause()
	if err != nil {
		return nil, nil, err
	}
	if reserve == nil {
		return resume, func() {}, nil
	}
	// No guest write still in flight once the barrier answers: the disk measured after it is the disk copied.
	if err := barrier(); err != nil {
		return nil, nil, errors.Join(fmt.Errorf("the sandbox's disk couldn't be settled for the snapshot: %w", err), resume())
	}
	release, err = reserve()
	if err != nil {
		return nil, nil, errors.Join(err, resume())
	}
	return resume, release, nil
}

// diskBarrier waits, bounded by resumeWait, until no write of s's guest is in flight (fc.Machine.Barrier: with the Sync
// io_engine, a round trip to the VM's API answers only once the writes before it are done).
func (m *Manager) diskBarrier(s *sandbox) func() error {
	return func() error {
		bctx, cancel := context.WithTimeout(context.Background(), resumeWait)
		defer cancel()
		return s.machine.Barrier(bctx)
	}
}

// resumeWait bounds each try to resume a VM paused for a snapshot, apart from the call's context: a caller that has
// gone (its connection closed) mustn't leave the VM paused.
const resumeWait = 10 * time.Second

// resumeTries is how many times a paused VM is asked to resume before it is given up on and stopped.
const resumeTries = 3

// pauseMachine pauses s's VM for a snapshot and returns what resumes it, to call once the snapshot is taken. A pause
// whose answer is lost (a dropped connection, a cancelled context) may still have applied, so a failed pause is
// resumed too before its error is returned: resuming a running VM changes nothing. resume tries resumeTries times,
// each within resumeWait whatever ctx says (resumePaused). Called with s.mu held.
func (m *Manager) pauseMachine(ctx context.Context, s *sandbox) (resume func() error, err error) {
	// Its balloon given back first, so a snapshot doesn't save it inflated.
	s.endReclaimLocked()
	machine := s.machine
	resume = func() error { return m.resumePaused(s, machine) }
	if err := machine.Pause(ctx); err != nil {
		if rerr := resume(); rerr != nil {
			return nil, errors.Join(err, rerr)
		}
		return nil, err
	}
	return resume, nil
}

// resumePaused resumes s's VM, paused for a snapshot. One that still won't resume is killed, so it is stopped (with its
// disk) as an exited VM is, rather than left frozen while it is reported running, and its exit and the error say so.
// Called with s.mu held.
func (m *Manager) resumePaused(s *sandbox, machine *fc.Machine) error {
	var err error
	for try := range resumeTries {
		if try > 0 {
			time.Sleep(time.Duration(try) * 200 * time.Millisecond)
		}
		rctx, cancel := context.WithTimeout(context.Background(), resumeWait)
		err = machine.Resume(rctx)
		cancel()
		if err == nil {
			return nil
		}
	}
	m.log.Error("couldn't resume a VM paused for a snapshot; stopping it", "sandbox", s.meta.ID, "err", err)
	s.killedFor, s.killed = killedPaused, machine
	machine.Kill()
	return fmt.Errorf("sandbox %s couldn't be resumed after its snapshot, so it was stopped: %w", s.meta.ID, err)
}

// killedPaused is the error the exit of a VM resumePaused gave up on is reported with.
const killedPaused = "its VM couldn't be resumed after a snapshot paused it, so the host stopped it"

// watchDisk starts watching a disk for writes (watchWrites); a test stands in a failing one.
var watchDisk = watchWrites

// copyQuietDisk copies disk to dst (copySparse) until a copy has no write to disk overlapping it, at most tries times.
// A disk that can't be watched (inotify's instances used up, say) can't be shown quiet by its stamps alone, which a
// write in the same clock tick leaves as they were: only a reflink, a clone of the file at one instant, is taken of it,
// and on a file system without them the copy fails rather than risk a torn one.
//
// A write raises its IN_MODIFY as it finishes, so one still under way when a copy ends isn't in the watch yet. barrier
// (fc.Machine.Barrier: a round trip through the VMM thread, which makes every disk write) is called after each copy and
// before its watch is read: by its return every write that was under way has finished and is in the watch. A barrier
// that fails counts as a write.
func copyQuietDisk(disk, dst string, tries int, barrier func() error) error {
	for try := 1; ; try++ {
		watch, werr := watchDisk(disk)
		if werr != nil {
			if out, err := exec.Command("cp", "--reflink=always", disk, dst).CombinedOutput(); err != nil {
				_ = os.Remove(dst)
				return fmt.Errorf("can't watch the disk for writes during its copy (%v), and can't clone it (%s): no copy of it can be shown whole", werr, strings.TrimSpace(string(out)))
			}
			return nil
		}
		before, err := os.Stat(disk)
		if err != nil {
			watch.close()
			return err
		}
		err = copySparse(disk, dst)
		settled := barrier() == nil
		quiet := settled && !watch.written() && unchanged(disk, before)
		watch.close()
		if err != nil {
			return err
		}
		if quiet {
			return nil
		}
		if try >= tries {
			_ = os.Remove(dst)
			return fmt.Errorf("the disk was written during each of %d copies while paused", tries)
		}
		_ = os.Remove(dst)
	}
}
