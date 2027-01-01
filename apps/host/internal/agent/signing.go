package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
	"github.com/lleverage-ai/kantel/apps/host/internal/signing"
)

// --- Git signing ----------------------------------------------------------------------------------------------------

// signingSetter is a tier whose sandboxes' Git is signed on the host (the microVM tier): SetSigning changes a sandbox's key
// on the host, and TellSigning has its running guest sign with the key it has.
type signingSetter interface {
	SetSigning(id string, cfg *proto.GitSigning, version int64) error
	TellSigning(ctx context.Context, id string) error
}

// signingVersioner is a tier that remembers the latest signing version it accepted for each sandbox (including clears).
type signingVersioner interface {
	SigningVersion(id string) int64
}

func signingVersionOf(g *proto.GitSigning, version int64) int64 {
	if g != nil && g.Version > version {
		return g.Version
	}
	return version
}

func (h *Host) acceptedSigningVersion(t Tier, sandboxID string) int64 {
	var floor int64
	if h.signing != nil {
		floor = h.signing.Store().MinVersion(sandboxID)
	}
	if v, ok := t.(signingVersioner); ok {
		if got := v.SigningVersion(sandboxID); got > floor {
			floor = got
		}
	}
	return floor
}

// fetchSigning is the signing.Store's fetch: signing.fetch to Kantel. Its errors never quote the answer, which holds
// the private key.
func (h *Host) fetchSigning(ctx context.Context, sandboxID string) (proto.SigningKey, error) {
	call := h.kantelCall
	if h.callKantel != nil {
		call = h.callKantel
	}
	raw, err := call(ctx, proto.MethodSigningFetch, proto.SandboxRef{SandboxID: sandboxID})
	if errors.Is(err, errDisconnected) {
		return proto.SigningKey{}, signing.ErrUnreached
	}
	if err != nil {
		return proto.SigningKey{}, err
	}
	var key proto.SigningKey
	if err := json.Unmarshal(raw, &key); err != nil {
		return proto.SigningKey{}, fmt.Errorf("signing.fetch: the answer isn't a signing key")
	}
	return key, nil
}

// requireSigning passes the signing key version a create, start, resume or fork names to the store: a key older than
// it is no longer fetched or used.
func (h *Host) requireSigning(sandboxID string, g *proto.GitSigning) {
	h.requireSigningVersion(sandboxID, g, 0)
}

func (h *Host) requireSigningVersion(sandboxID string, g *proto.GitSigning, version int64) {
	if h.signing == nil {
		return
	}
	if v := signingVersionOf(g, version); v > 0 {
		h.signing.Store().Require(sandboxID, v)
	}
}

// forgetSigning drops what the host holds of a sandbox's signing (stop, delete): its key, listener and rate limit.
func (h *Host) forgetSigning(sandboxID string) {
	if h.signing != nil {
		h.signing.Forget(sandboxID)
	}
}

// setSigning is sandbox.signing's change on the host: the sandbox's key changed (or went), which its guest is then to be told
// (untold, signingStep). Notifications older than the latest accepted
// signing revision are ignored before anything is invalidated or changed; equal-version retries still run so a partial
// guest update can finish.
func (h *Host) setSigning(t Tier, tier string, p proto.SigningParams) (untold bool, err error) {
	setter, ok := t.(signingSetter)
	if !ok {
		if p.Signing == nil {
			return false, nil
		}
		return false, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("the %s tier on this host doesn't sign Git commits", tier)}
	}
	version := signingVersionOf(p.Signing, p.Version)
	if version > 0 && version < h.acceptedSigningVersion(t, p.SandboxID) {
		return false, nil
	}
	if h.signing != nil {
		store := h.signing.Store()
		store.Invalidate(p.SandboxID)
		if version > 0 {
			store.Require(p.SandboxID, version)
		}
	}
	if err := h.leaveUntold(p.SandboxID, toldSigning); err != nil {
		return false, err
	}
	err = setter.SetSigning(p.SandboxID, p.Signing, version)
	h.cutSlow(p.SandboxID)
	return true, err
}

// signingStep has a running microVM's Git sign with the key the sandbox has, or not at all.
func (h *Host) signingStep() guestStep { return guestStep{work: h.tellingSigning} }

func (h *Host) tellingSigning(t Tier, _, sandboxID string) *guestWork {
	s, ok := t.(signingSetter)
	if !ok {
		return nil
	}
	return h.telling(toldSigning, sandboxID, func(ctx context.Context) error { return s.TellSigning(ctx, sandboxID) })
}

// --- signing events -------------------------------------------------------------------------------------------------

const (
	// signingBatch is the most records in one event.
	signingBatch = 100
	// signingInterval is the longest a record waits to be sent.
	signingInterval = 2 * time.Second
	// signingBuffer bounds what waits, for the next batch or for the host to be connected again: past it records are
	// dropped, never waited for.
	signingBuffer = 1000
)

// signingBatcher sends the host's signing decisions to Kantel in batches, as egressBatcher does the proxy's, but keeps
// those made while disconnected to send after: what was signed then is what its owner can't have seen. add never blocks a
// signature: records past the buffer are dropped and counted.
type signingBatcher struct {
	send     func([]proto.SigningRecord) error
	live     func() bool
	interval time.Duration

	mu      sync.Mutex
	buf     []proto.SigningRecord
	dropped int64

	kick chan struct{}
	stop chan struct{}
	once sync.Once
}

func newSigningBatcher(send func([]proto.SigningRecord) error, live func() bool) *signingBatcher {
	return &signingBatcher{send: send, live: live, interval: signingInterval, kick: make(chan struct{}, 1), stop: make(chan struct{})}
}

func (b *signingBatcher) add(r proto.SigningRecord) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.buf = append(b.buf, r)
	b.trim()
	if len(b.buf) >= signingBatch {
		select {
		case b.kick <- struct{}{}:
		default:
		}
	}
}

// trim drops the newest past the buffer, refusals first: a sandbox refused over and over doesn't push out what was signed.
func (b *signingBatcher) trim() {
	for len(b.buf) > signingBuffer {
		at := len(b.buf) - 1
		for i := at; i >= 0; i-- {
			if !b.buf[i].Allowed {
				at = i
				break
			}
		}
		b.buf = slices.Delete(b.buf, at, at+1)
		b.dropped++
	}
}

func (b *signingBatcher) run() {
	ticker := time.NewTicker(b.interval)
	defer ticker.Stop()
	for {
		select {
		case <-b.stop:
			return
		case <-ticker.C:
		case <-b.kick:
		}
		b.flush()
	}
}

// flush sends what waits, a batch at a time, once connected; a batch that can't be sent waits again, with the rest.
func (b *signingBatcher) flush() {
	for b.live == nil || b.live() {
		b.mu.Lock()
		n := min(len(b.buf), signingBatch)
		if n == 0 {
			b.mu.Unlock()
			return
		}
		batch := slices.Clone(b.buf[:n])
		b.buf = slices.Delete(b.buf, 0, n)
		b.mu.Unlock()
		if err := b.send(batch); err != nil {
			b.mu.Lock()
			b.buf = append(batch, b.buf...)
			b.trim()
			b.mu.Unlock()
			return
		}
	}
}

func (b *signingBatcher) close() {
	b.once.Do(func() { close(b.stop) })
}

// sendSigning sends one batch as a "signing" event over the current connection.
func (h *Host) sendSigning(batch []proto.SigningRecord) error {
	h.mu.Lock()
	c := h.link
	h.mu.Unlock()
	if c == nil {
		return errDisconnected
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return c.send(ctx, proto.Message{Type: "event", Event: &proto.Event{Kind: "signing", At: time.Now().UnixMilli(), Signing: batch}})
}
