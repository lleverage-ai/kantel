package microvm

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/mounts"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// SupportsMount says which mounts this tier takes on this host: bundles while the host can build their images and its
// microVMs have drives for them, buckets and manifests while it has a mounts.Manager.
func (m *Manager) SupportsMount(kind string) bool {
	switch kind {
	case proto.MountBundle:
		return m.cfg.Bundles != nil && m.cfg.BundleDrives > 0
	case proto.MountBucket, proto.MountManifest:
		return m.cfg.Mounts != nil
	}
	return false
}

// validateMounts checks a create's mounts, bundles and buckets in one list, before anything is made: each is of a kind
// this host takes, and the list keeps mounts.Validate's rules (paths, overlaps, how many, each kind's fields).
func (m *Manager) validateMounts(ms []proto.Mount) error {
	for _, mt := range ms {
		if !m.SupportsMount(mt.Kind) {
			return &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("this host has no %s mounts", mt.Kind)}
		}
	}
	return mounts.Validate(ms)
}

// bucketMounts are the sandbox's bucket and manifest mounts: the part of its one list of mounts the host's
// mounts.Manager serves.
func bucketMounts(s *sandbox) []proto.Mount {
	var out []proto.Mount
	for _, mt := range s.meta.Mounts {
		if mt.Kind == proto.MountBucket || mt.Kind == proto.MountManifest {
			out = append(out, mt)
		}
	}
	return out
}

// mountsOf is the sandbox's bucket mounts on the host (nil when it has none, or is deleted: its mounts were forgotten,
// and aren't made again for its last event).
func (m *Manager) mountsOf(s *sandbox) *mounts.Sandbox {
	if m.cfg.Mounts == nil || s.meta.State == proto.StateDeleted {
		return nil
	}
	buckets := bucketMounts(s)
	if len(buckets) == 0 {
		return nil
	}
	return m.cfg.Mounts.Sandbox(s.meta.ID, buckets)
}

// mountStatus is how each of the sandbox's mounts is doing, in the order it was created with, and when the host set
// that (MountsAt): a bundle mount's from its meta (bundles.go: setMountStatus stamps it), a bucket mount's from its
// mounts.Sandbox, which changes on its own (a listing, the guest's answer). So a sandbox with bucket mounts has its
// stamp moved on here too, whenever what it reports differs from what it last reported: one stamp for the one list,
// always later than the last, so the control plane never drops a bucket mount's change as older than a bundle's.
// Called with s.mu held.
func (m *Manager) mountStatus(s *sandbox) ([]proto.MountStatus, int64) {
	if len(s.meta.Mounts) == 0 {
		return nil, 0
	}
	byPath := map[string]proto.MountStatus{}
	for _, st := range s.meta.MountStatus {
		byPath[st.Path] = st
	}
	buckets := m.mountsOf(s)
	if buckets != nil {
		for _, st := range buckets.Status() {
			byPath[st.Path] = st
		}
	}
	var out []proto.MountStatus
	var seen strings.Builder
	for _, mt := range s.meta.Mounts {
		if st, ok := byPath[mt.Path]; ok {
			out = append(out, st)
			fmt.Fprintf(&seen, "%q %s %q\n", st.Path, st.State, st.Error)
		}
	}
	if buckets != nil && seen.String() != s.mountsSeen {
		s.mountsSeen = seen.String()
		at := time.Now().UnixMilli()
		if at <= s.meta.MountsAt {
			at = s.meta.MountsAt + 1
		}
		s.meta.MountsAt = at
	}
	if len(out) == 0 {
		return nil, 0
	}
	return out, s.meta.MountsAt
}

// applyMounts serves a running sandbox's mounts to it and has its guest mount them: listing each prefix that has no
// manifest yet first. A mount that fails says so in its status; the sandbox runs without it. Called with s.mu held.
// fromSnapshot says the guest may hold mounts of its own from a snapshot, which go when it has none.
func (m *Manager) applyMounts(ctx context.Context, s *sandbox, fromSnapshot bool) {
	if m.cfg.Mounts == nil {
		return
	}
	mt := m.mountsOf(s)
	if mt == nil {
		if fromSnapshot {
			// An older guest agent has no mounts to clear: its answer doesn't matter.
			_, _ = s.guest.Mount(ctx, nil)
		}
		return
	}
	if err := mt.Listen(s.vmDir(), fc.VsockSocket); err != nil {
		mt.Applied(nil, err)
		return
	}
	mt.Load(ctx)
	mt.Applied(s.guest.Mount(ctx, mt.GuestSpecs()))
}

// RefreshMounts lists a running sandbox's bucket mounts again now (path: just that one) and shows the guest the new
// manifests; a failed mount is tried again. With Sync, each has to be listed from this call on and shown to the guest,
// which must take it, or the answer is an error saying which mount isn't current and why. Neither the listing nor the guest
// holds the sandbox's lock: one that stops, or boots again, meanwhile has the refresh fail, or made of the guest it has then.
func (m *Manager) RefreshMounts(ctx context.Context, p proto.MountsRefreshParams) ([]proto.MountStatus, error) {
	// Before anything waits: a Sync's listings begin no earlier than this.
	since := time.Now()
	s, err := m.get(p.SandboxID)
	if err != nil {
		return nil, err
	}
	// One at a time: a guest takes each as its whole set of mounts.
	s.mounting.Lock()
	defer s.mounting.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	if p.Sync && p.Path != "" {
		if err := syncable(s, p.Path); err != nil {
			return nil, err
		}
	}
	mt := m.mountsOf(s)
	if mt == nil {
		if !p.Sync {
			return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("sandbox %s has no mounts", s.meta.ID)}
		}
		if p.Path != "" {
			return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("sandbox %s has no bucket mount at %s", s.meta.ID, p.Path)}
		}
		// No bucket mounts: nothing can be out of date.
		status, _ := m.mountStatus(s)
		return status, nil
	}
	for {
		if s.meta.State != proto.StateRunning || s.guest == nil {
			return nil, conflict("sandbox %s is %s, not running", s.meta.ID, s.meta.State)
		}
		var listing error
		var synced map[string]int64
		var results []guest.MountResult
		same, err := s.unlocked(func(client *guest.Client) error {
			if p.Sync {
				listing = mt.Sync(ctx, p.Path, since)
			} else {
				listing = mt.Refresh(ctx, p.Path)
			}
			var pe *proto.Error
			if listing != nil && (p.Sync || errors.As(listing, &pe)) {
				return nil
			}
			// A listing that failed is in the mount's status; the rest still go to the guest.
			listing = nil
			synced = mt.Versions(p.Path)
			ctx, cancel := context.WithTimeout(ctx, refreshWait)
			defer cancel()
			var err error
			results, err = client.Mount(ctx, refreshSpecs(s, mt))
			return err
		})
		if !same {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue
		}
		if listing != nil && !p.Sync {
			return nil, listing
		}
		if listing != nil {
			// Sync's own refusal (no bucket mount at path) as it is. A listing's error may hold a proto.Error of its own
			// (bucket.fetch's not_found for a source Kantel won't give), which is still a mount that couldn't be listed.
			if pe, ok := listing.(*proto.Error); ok {
				return nil, pe
			}
			m.emitMounts(s)
			return nil, &proto.Error{Code: proto.ErrUnavailable, Message: "couldn't list the bucket again: " + listing.Error()}
		}
		mt.Applied(results, err)
		m.emitMounts(s)
		if !p.Sync {
			return mt.Status(), nil
		}
		if err := mt.Shown(synced, results, err); err != nil {
			return nil, &proto.Error{Code: proto.ErrUnavailable, Message: err.Error()}
		}
		// An older guest agent doesn't say it had the kernel forget the names that changed: they go after the timeout,
		// waited out once for all of them.
		if !allCurrent(synced, results) {
			select {
			case <-time.After(guest.CacheTimeout):
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		return mt.Status(), nil
	}
}

// syncable refuses a refresh with Sync of a mount that never changes. Called with s.mu held.
func syncable(s *sandbox, path string) error {
	for _, mount := range s.meta.Mounts {
		if mount.Path == path && mount.Kind == proto.MountBundle {
			return &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("the mount at %s is a bundle, which never changes: mount another digest for other files", path)}
		}
		if mount.Path == path && mount.Kind == proto.MountManifest {
			return &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("the mount at %s is a manifest, which never changes: mount another manifest for other files", path)}
		}
	}
	return nil
}

// refreshSpecs are the mounts a refresh shows the guest, which takes them as its whole set: those with a manifest,
// or every one while the host still reconciles an adopted sandbox's (ReconcileMounts), so a mount the guest still
// holds whose listing the restarted host hasn't recovered isn't unmounted by a refresh of another.
func refreshSpecs(s *sandbox, mt *mounts.Sandbox) []guest.MountSpec {
	if s.adoptedMounts.Load() {
		return mt.AllGuestSpecs()
	}
	return mt.GuestSpecs()
}

// allCurrent says whether the guest said, for every mount synced, that the kernel already forgot its changed names.
func allCurrent(synced map[string]int64, results []guest.MountResult) bool {
	for _, r := range results {
		if _, picked := synced[r.Path]; picked && !r.Current {
			return false
		}
	}
	return true
}

// ReconcileMounts confirms the mounts of sandboxes the host adopted running, once it can resolve their bucket
// sources (it has just connected to Kantel): each prefix is listed, and the guest is shown every mount (so it keeps
// one it holds whose listing failed), its answer setting each one's status. A sandbox some of whose mounts couldn't
// be listed is tried again, less and less often, until ctx ends (the connection went; the next one tries again).
func (m *Manager) ReconcileMounts(ctx context.Context) {
	m.mu.Lock()
	var adopted []*sandbox
	for _, s := range m.sandboxes {
		if s.adoptedMounts.Load() {
			adopted = append(adopted, s)
		}
	}
	m.mu.Unlock()
	for _, s := range adopted {
		go func() {
			wait := 10 * time.Second
			for !m.reconcileMounts(ctx, s) {
				select {
				case <-ctx.Done():
					return
				case <-time.After(wait):
				}
				wait = min(2*wait, 5*time.Minute)
			}
		}()
	}
}

// reconcileMounts is one try of ReconcileMounts for s; done says there is nothing left to try.
func (m *Manager) reconcileMounts(ctx context.Context, s *sandbox) (done bool) {
	s.mounting.Lock()
	defer s.mounting.Unlock()
	s.mu.Lock()
	defer s.mu.Unlock()
	mt := m.mountsOf(s)
	if !s.adoptedMounts.Load() || mt == nil || s.meta.State != proto.StateRunning || s.guest == nil {
		// Stopped, deleted or applied again since (a stop and resume applies its mounts afresh).
		s.adoptedMounts.Store(false)
		return true
	}
	var results []guest.MountResult
	same, err := s.unlocked(func(client *guest.Client) error {
		mt.Load(ctx)
		ctx, cancel := context.WithTimeout(ctx, refreshWait)
		defer cancel()
		var err error
		results, err = client.Mount(ctx, mt.AllGuestSpecs())
		return err
	})
	if !same {
		return ctx.Err() != nil
	}
	if err != nil {
		m.log.Warn("adopted sandbox's mounts: the guest didn't answer", "sandbox", s.meta.ID, "error", err)
		return ctx.Err() != nil
	}
	mt.Applied(results, nil)
	m.emit(s)
	if !mt.Listed() {
		return false
	}
	s.adoptedMounts.Store(false)
	return true
}

// emitMounts is emit for a call that changed a sandbox's mount statuses after its boot answered (a refresh): the
// control plane takes those only from a mounts event (sandbox.mounts, MountEvents), which carries the ordering stamp
// m.info sets (MountsAt), so it gets one besides the sandbox's own.
func (m *Manager) emitMounts(s *sandbox) {
	m.emit(s)
	if m.cfg.MountEvents != nil {
		m.cfg.MountEvents(m.info(s))
	}
}
