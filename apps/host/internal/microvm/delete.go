package microvm

import (
	"context"
	"os"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Delete ends a sandbox and removes its disk and automatic snapshots. Saved snapshots stay, kept ones too
// (KeepSnapshot): their links hold the files. Its exports for a move go too, and an import of it under way here ends
// (sandboxmove.go): a delete of an ID the host has only an import of is done once that is gone. One whose VM is killed and
// hasn't gone is refused, unavailable, and stops once it has: the next delete finds it stopped, its disk there.
func (m *Manager) Delete(ctx context.Context, id string) error {
	return m.deleteSandbox(id, false)
}

// DeleteMoved removes a sandbox moved to another host (sandbox.delete with KeepSnapshots): as Delete, but its
// automatic snapshots stay here, as the history Kantel keeps for it.
func (m *Manager) DeleteMoved(id string) error {
	return m.deleteSandbox(id, true)
}

func (m *Manager) deleteSandbox(id string, keepSnapshots bool) error {
	imported := validID(id) && m.dropSandboxImport(id)
	if validID(id) {
		if err := m.DeleteSandboxExport(id, ""); err != nil {
			m.log.Warn("removing a sandbox's exports", "sandbox", id, "error", err)
		}
	}
	s, err := m.get(id)
	if err != nil {
		if imported {
			return nil
		}
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	// Nothing of it goes while its VM may still write there: it stays, to be deleted once that has gone.
	if err := m.stillEnding(s.vmDir()); err != nil {
		return err
	}
	if s.machine != nil {
		// The memory it was last started from isn't its disk's any more, should it stay, stopped.
		s.meta.Memory = false
		if err := m.endMachine(s); err != nil {
			return err
		}
	}
	if s.guest != nil {
		// Another may be made with this ID, at the same path: nothing on its way to this one reaches it.
		s.guest.End()
	}
	m.dropLink(s)
	m.autoMu.Lock()
	for _, snap := range m.snapshotsOf(id) {
		if snap.Kind == "auto" && !keepSnapshots {
			_ = os.RemoveAll(m.snapshotDir(snap.ID))
			m.listings.forget(snap.ID)
		}
	}
	m.autoMu.Unlock()
	if m.cfg.Mounts != nil {
		m.cfg.Mounts.Forget(id)
	}
	if m.cfg.Signing != nil {
		m.cfg.Signing.Forget(id)
	}
	// A bundle it waited for is no longer its to keep.
	m.releaseBundles(s, nil)
	if err := os.RemoveAll(s.dir); err != nil {
		return err
	}
	// Its bundle images may be in use by no one now.
	m.evictBundles()
	m.unregister(id)
	s.meta.State = proto.StateDeleted
	m.emit(s)
	return nil
}
