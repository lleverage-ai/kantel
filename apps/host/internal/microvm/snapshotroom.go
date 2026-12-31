package microvm

import (
	"fmt"
	"path/filepath"
	"sync"
	"syscall"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// snapshotRoom is the bytes snapshots and sticky disks' full copies have been let copy and haven't finished copying,
// which the file system's free space doesn't show yet (reserveRoom).
type snapshotRoom struct {
	mu       sync.Mutex
	reserved int64
	// statfs measures the file system a stop's snapshot goes on (roomForSnapshot): syscall.Statfs when nil, tests
	// replace it.
	statfs func(path string, st *syscall.Statfs_t) error
}

// snapshotHeadroom is the free space an automatic snapshot on a stop leaves on the host's disk, beyond its copy of the
// sandbox's disk: room for the other sandboxes' writes meanwhile.
const snapshotHeadroom = 10 << 30

// roomForSnapshot refuses a stop's snapshot when the file system it goes on has less free than the sandbox's disk
// takes (its allocated blocks, which a sparse copy writes again) and snapshotHeadroom, counting the copies other stops
// have been let make and haven't finished: copied, it would fill the disk every sandbox on the host writes to. Let
// through, its copy's size is reserved until release is called, once the copy is done or has failed. A file system
// that can't be measured is let through.
func (m *Manager) roomForSnapshot(s *sandbox, disk string) (release func(), err error) {
	// Its sticky drives are copied with its disk (keepSticky), so their room is reserved with it.
	return m.reserveSnapshotRoom(disk, stickyUsage(s), func(free, size int64) error {
		m.log.Warn("no automatic snapshot on a stop: the host's disk is nearly full", "sandbox", s.meta.ID, "freeBytes", free, "needBytes", size+snapshotHeadroom)
		return &proto.Error{Code: proto.ErrCapacity, Message: fmt.Sprintf("sandbox %s is stopped, with its disk, but no snapshot was taken of it: the host has %d GiB of disk free, and a copy of its disk needs %d GiB and %d GiB to spare", s.meta.ID, max(free, 0)>>30, size>>30, snapshotHeadroom>>30)}
	})
}

// roomToSave is roomForSnapshot for a snapshot taken or saved by hand (SaveSnapshot): its disk's copy, and for a
// running sandbox its memory as well, which reaches the disk even when it goes to RAM first. Refused, it says how
// much is free, and the control plane passes that on (exhausted). A keep (KeepSnapshot) links its source's files and
// takes no room, so it isn't asked.
func (m *Manager) roomToSave(s *sandbox, withMemory bool) (release func(), err error) {
	var memory int64
	if withMemory {
		if size, err := m.size(s.meta.Size); err == nil {
			memory = int64(size.MemoryMiB) << 20
		}
	}
	// Its sticky drives are copied with its disk (keepSticky), so their room is reserved with it.
	return m.reserveSnapshotRoom(filepath.Join(s.vmDir(), fc.DiskFile), memory+stickyUsage(s), func(free, size int64) error {
		return &proto.Error{Code: proto.ErrCapacity, Message: fmt.Sprintf(
			"This host has %s of disk free, and a snapshot of this sandbox needs about %s and must leave %s free. Delete snapshots you no longer need, or free space on the host, and try again.",
			gibText(max(free, 0)), gibText(size), gibText(snapshotHeadroom))}
	})
}

// gibText is a byte count in GiB, to one decimal place.
func gibText(n int64) string {
	return fmt.Sprintf("%.1f GiB", float64(n)/float64(1<<30))
}

// reserveSnapshotRoom reserves the room a snapshot's copy of disk (its allocated blocks) and extra bytes take, until
// release, when the file system has that and snapshotHeadroom free beside what other copies have reserved; else it
// answers refuse's error, given the free bytes and the size. A file system that can't be measured is let through.
func (m *Manager) reserveSnapshotRoom(disk string, extra int64, refuse func(free, size int64) error) (release func(), err error) {
	return m.reserveRoom(diskUsage(disk)+extra, refuse)
}

// reserveRoom reserves size bytes of the host's disk for a copy until release, when the file system has that and
// snapshotHeadroom free beside what other copies have reserved; else it answers refuse's error, given the free bytes
// and the size. Every copy the host makes of a disk on its own initiative (snapshots, and sticky disks' full copies)
// reserves here, so two never count the same free space. A file system that can't be measured is let through.
func (m *Manager) reserveRoom(size int64, refuse func(free, size int64) error) (release func(), err error) {
	statfs := m.room.statfs
	if statfs == nil {
		statfs = syscall.Statfs
	}
	m.room.mu.Lock()
	defer m.room.mu.Unlock()
	// Memory still in the RAM spool reaches this disk once it is flushed: counted as taken already. Read before the
	// file system, so a flush that finishes between the two reads is counted twice (in both), never in neither.
	pending := m.spool.pending()
	var st syscall.Statfs_t
	if err := statfs(filepath.Join(m.cfg.Root, "snapshots"), &st); err != nil {
		return func() {}, nil
	}
	free := int64(st.Bavail)*st.Bsize - m.room.reserved - pending
	need := size + snapshotHeadroom
	if free < need {
		return nil, refuse(free, size)
	}
	m.room.reserved += size
	var once sync.Once
	return func() {
		once.Do(func() {
			m.room.mu.Lock()
			m.room.reserved -= size
			m.room.mu.Unlock()
		})
	}, nil
}
