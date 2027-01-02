package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"
	"unicode/utf8"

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
	if unsaid(err) {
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
	// signingBuffer bounds what is kept, for the next batch, for the host to be connected again or for Kantel to say it is
	// stored: past it refusals are dropped, and nothing more is signed until there is room.
	signingBuffer = 1000
	// signingShare is the most signatures of one sandbox's among those kept: one that signs over and over while Kantel is
	// away leaves room for the host's others.
	signingShare = signingBuffer / 4
	// signingText is the most bytes kept of a record's text, which a sandbox may have written: more than Kantel keeps.
	signingText = 2048
	// signingResend is how long a batch waits for its signing.ack before it is sent again on the same connection, Kantel
	// having failed to store it. Longer than the answer takes through what holds a host's link for Kantel, which passes an
	// ack on with the next heartbeat or so.
	signingResend = 30 * time.Second
)

// What a signature is refused with where its record can't be kept, for whoever asked for it: Git shows it to them.
var (
	errSigningFull      = errors.New("this host can't sign now: it keeps a record of each signature until Kantel has stored it, and has no room for another yet. Try again later")
	errSigningUnwritten = errors.New("this host can't sign now: it couldn't write the signature's record to its disk. Try again later")
)

// keptSigning is a decision that Kantel hasn't said it has stored, and the batch it was last sent in, if any: that
// batch's number, when it went, and the connection it went out on. On another, it goes again.
type keptSigning struct {
	proto.SigningRecord
	// writing is one whose signature waits for it to be on the disk: not sent before, as it may yet be refused.
	writing bool
	batch   int64
	at      time.Time
	link    *caller
}

// signingBatcher sends the host's signing decisions to Kantel in batches, as egressBatcher does the proxy's, but keeps
// each until Kantel has stored it: what was signed while Kantel was away, or was lost with it, is what its owner can't
// have seen. To a Kantel that doesn't acknowledge them (its welcome had no SigningAcks), one is done with once written.
//
// What is kept is on disk too (keepIn), for the host's next run to send: under the same IDs, so one Kantel had stored
// without the host hearing of it stays one event. A signature is given only once its record is there (record), so each
// one there is can be accounted for; refusals wait for nothing, and those past the buffer are dropped and counted.
type signingBatcher struct {
	// named and seq name each record (SigningRecord.ID): this run of the host, and the record's place in it.
	named string
	// link is the connection there is, nil without one, and whether Kantel acknowledges batches on it.
	link     func() (link *caller, acks bool)
	send     func(*caller, proto.Event) error
	log      *slog.Logger
	interval time.Duration
	now      func() time.Time

	mu      sync.Mutex
	buf     []keptSigning
	seq     int64
	batches int64
	// dropped are those let go of for want of room since it was last said.
	dropped int64
	// journal is buf on disk, nil where it isn't kept there.
	journal *signingJournal

	kick chan struct{}
	stop chan struct{}
	// journals is the writing of the journal, which ends after stop.
	journals sync.WaitGroup
	once     sync.Once
}

func newSigningBatcher(run string, link func() (*caller, bool), send func(*caller, proto.Event) error, log *slog.Logger) *signingBatcher {
	return &signingBatcher{named: run, link: link, send: send, log: log, interval: signingInterval, now: time.Now, kick: make(chan struct{}, 1), stop: make(chan struct{})}
}

// record keeps a decision (signing.Manager.OnRecord). An allowed one is on the disk once it answers; where it can't be, it
// is kept as the refusal it then is, and that refusal answered. Decisions made together wait for one write (writeJournal).
func (b *signingBatcher) record(r proto.SigningRecord) error {
	if !r.Allowed {
		b.add(r)
		return nil
	}
	b.mu.Lock()
	why := errSigningUnwritten
	if all, its := b.allowed(r.SandboxID); all >= signingBuffer || its >= signingShare {
		why = errSigningFull
	}
	if b.journal == nil || why == errSigningFull {
		r.Allowed, r.Reason = false, why.Error()
		b.keep(keptSigning{SigningRecord: r})
		b.mu.Unlock()
		return why
	}
	id := b.keep(keptSigning{SigningRecord: r, writing: true})
	b.mu.Unlock()
	written := b.writeJournal()
	b.mu.Lock()
	defer b.mu.Unlock()
	at := slices.IndexFunc(b.buf, func(k keptSigning) bool { return k.ID == id })
	if at < 0 {
		return why
	}
	k := &b.buf[at]
	k.writing = false
	if written {
		return nil
	}
	k.Allowed, k.Reason = false, why.Error()
	// What was written of it, if anything, says it was signed.
	b.journal.torn = true
	b.journal.look()
	return why
}

// allowed is how many of those kept were allowed, and how many of them are sandboxID's.
func (b *signingBatcher) allowed(sandboxID string) (all, its int) {
	for _, k := range b.buf {
		if !k.Allowed {
			continue
		}
		all++
		if k.SandboxID == sandboxID {
			its++
		}
	}
	return all, its
}

// add keeps a decision, and waits for nothing.
func (b *signingBatcher) add(r proto.SigningRecord) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.keep(keptSigning{SigningRecord: r})
}

// keep has k kept under an ID of its own, which it answers, and its line written to the journal soon. Under mu.
func (b *signingBatcher) keep(k keptSigning) string {
	b.seq++
	r := &k.SigningRecord
	r.ID = fmt.Sprintf("%s-%d", b.named, b.seq)
	r.Format, r.Committer, r.Reason = clipped(r.Format), clipped(r.Committer), clipped(r.Reason)
	b.buf = append(b.buf, k)
	// One dropped as it is made, as a sandbox refused over and over has, writes nothing.
	if gone := b.trim(); !slices.Contains(gone, r.ID) {
		b.journal.say(signingLine{Kept: r, Gone: gone})
	}
	unsent := 0
	for _, k := range b.buf {
		if k.batch == 0 {
			unsent++
		}
	}
	if unsent >= signingBatch {
		select {
		case b.kick <- struct{}{}:
		default:
		}
	}
	return r.ID
}

// clipped is a record's text, as much of it as is kept: to the end of a character, or as it is where it isn't UTF-8.
func clipped(s string) string {
	if len(s) <= signingText {
		return s
	}
	for end := signingText; end > signingText-utf8.UTFMax; end-- {
		if utf8.RuneStart(s[end]) {
			return s[:end]
		}
	}
	return s[:signingText]
}

// trim drops the newest past the buffer, refusals first: a sandbox refused over and over doesn't push out what was signed.
// It answers the IDs of those it dropped.
func (b *signingBatcher) trim() (gone []string) {
	for len(b.buf) > signingBuffer {
		at := len(b.buf) - 1
		for i := at; i >= 0; i-- {
			if !b.buf[i].Allowed {
				at = i
				break
			}
		}
		gone = append(gone, b.buf[at].ID)
		b.buf = slices.Delete(b.buf, at, at+1)
		b.dropped++
	}
	return gone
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

// flush sends what is due on the connection there is, a batch at a time: what hasn't gone on it, and what has waited too
// long there for its ack. A batch that can't be sent waits again, with the rest.
func (b *signingBatcher) flush() {
	for {
		link, acks := b.link()
		if link == nil {
			return
		}
		e, dropped := b.next(link)
		if len(e.Signing) == 0 {
			return
		}
		batch := e.SigningBatch
		if !acks {
			e.SigningBatch = 0
		}
		if err := b.send(link, e); err != nil {
			b.unsent(batch, dropped)
			return
		}
		if dropped > 0 {
			b.log.Warn("Git signing decisions dropped before the control plane had stored them", "dropped", dropped)
		}
		if !acks {
			b.acked(batch)
		}
	}
}

// next is the next batch due on link, none when its records are empty, marked as sent there: before it is, as its ack may
// come before the send returns. One sent again on link is the same batch, so the ack of any copy of it is its ack.
func (b *signingBatcher) next(link *caller) (e proto.Event, dropped int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	now := b.now()
	e = proto.Event{Kind: "signing", At: now.UnixMilli()}
	due := slices.IndexFunc(b.buf, func(k keptSigning) bool {
		return !k.writing && (k.link != link || now.Sub(k.at) >= signingResend)
	})
	if due < 0 {
		return e, 0
	}
	batch, again := b.buf[due].batch, b.buf[due].link == link
	if !again {
		b.batches++
		batch = b.batches
	}
	for i := due; i < len(b.buf) && len(e.Signing) < signingBatch; i++ {
		k := &b.buf[i]
		if k.writing || again && k.batch != batch || !again && k.link == link {
			continue
		}
		k.batch, k.at, k.link = batch, now, link
		e.Signing = append(e.Signing, k.SigningRecord)
	}
	dropped, b.dropped = b.dropped, 0
	e.SigningBatch, e.SigningDropped = batch, dropped
	return e, dropped
}

// unsent is a batch that couldn't be written, whose records, and count of those dropped, are still to be said.
func (b *signingBatcher) unsent(batch, dropped int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for i := range b.buf {
		if b.buf[i].batch == batch {
			b.buf[i].batch, b.buf[i].link = 0, nil
		}
	}
	b.dropped += dropped
}

// acked lets go of a batch's records: Kantel has stored them, or won't say. Those sent since on a newer connection wait for
// that one's ack.
func (b *signingBatcher) acked(batch int64) {
	b.mu.Lock()
	defer b.mu.Unlock()
	var gone []string
	b.buf = slices.DeleteFunc(b.buf, func(k keptSigning) bool {
		stored := batch > 0 && k.batch == batch
		if stored {
			gone = append(gone, k.ID)
		}
		return stored
	})
	if len(gone) > 0 {
		b.journal.say(signingLine{Gone: gone})
	}
}

// close ends the sending, with what is left on disk as far as it can be.
func (b *signingBatcher) close() {
	b.once.Do(func() { close(b.stop) })
	b.writeJournal()
}

// signingLink is the connection signing decisions go out on now, and whether Kantel acknowledges them there.
func (h *Host) signingLink() (*caller, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.link, h.signingAcks
}

// sendSigning sends one batch, a "signing" event, over link.
func (h *Host) sendSigning(link *caller, e proto.Event) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return link.send(ctx, proto.Message{Type: "event", Event: &e})
}
