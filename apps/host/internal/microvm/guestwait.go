package microvm

import (
	"context"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// What a guest is asked ends as the guest likes, or never. So nothing it is asked holds its sandbox's lock without a limit
// (a stop, a delete and a change of its rules wait for that lock), and what may honestly take long holds it not at all
// (unlocked). The limits are vars for tests.
var (
	// flushWait is how long a save waits for the guest to write its files back to its disk, without the lock: gigabytes, on
	// a busy disk. A save that keeps no memory fails past it, as what wasn't written would be lost.
	flushWait = 10 * time.Minute
	// identityWait is how long a boot waits for the guest to take its identity: a second or two, or as long as a trust store
	// takes to build on a busy host. The boot fails past it.
	identityWait = 2 * time.Minute
	// mountsWait is how long a boot waits for all it has its guest mount, past the wait for bundles' images: the file
	// systems of its sticky disks may have a journal to replay. What isn't mounted by then has failed, and the sandbox runs
	// without it.
	mountsWait = 5 * time.Minute
	// refreshWait is how long a refresh waits for the guest to take its mounts, without the lock. It fails past it.
	refreshWait = time.Minute
)

// unlocked calls a running sandbox's guest without the sandbox's lock, which the caller holds and has again once this
// returns. same says the sandbox still runs the machine that was asked, and that no snapshot of its memory broke the call
// (Firecracker resets a guest's connections): otherwise err says nothing of the guest it has now.
func (s *sandbox) unlocked(call func(client *guest.Client) error) (same bool, err error) {
	machine, client, resets := s.machine, s.guest, s.resets
	s.mu.Unlock()
	err = call(client)
	s.mu.Lock()
	same = s.meta.State == proto.StateRunning && s.machine == machine && s.guest == client
	return same && (err == nil || s.resets == resets), err
}

// flush has a running sandbox's guest discard its free blocks and, where the save keeps no memory, write its files back, so
// that its disk holds everything written until now. It lets go of the sandbox's lock meanwhile, and looks again at what it
// finds then: one that stopped has its disk whole already. Called with s.mu held.
func (m *Manager) flush(ctx context.Context, s *sandbox, memory bool) error {
	for s.meta.State == proto.StateRunning {
		id := s.meta.ID
		same, err := s.unlocked(func(client *guest.Client) error {
			m.trimGuestDisk(ctx, id, client)
			if memory {
				return nil
			}
			ctx, cancel := context.WithTimeout(ctx, flushWait)
			defer cancel()
			return client.Sync(ctx)
		})
		if same {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return nil
}
