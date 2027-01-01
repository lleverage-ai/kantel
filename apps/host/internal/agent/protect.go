package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/egress"
	"github.com/lleverage-ai/kantel/apps/host/internal/egress/protect"
	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// --- calls to Kantel ------------------------------------------------------------------------------------------------

// callTimeout bounds a call the host makes to Kantel when its caller gives no sooner deadline.
const callTimeout = 15 * time.Second

// errDisconnected is a call made while the host has no connection to Kantel: it fails at once rather than waiting
// for one, so a request through the proxy is refused promptly instead of hanging.
var errDisconnected = &proto.Error{Code: proto.ErrUnavailable, Message: "the host isn't connected to the control plane"}

// caller is the host's side of the calls it makes to Kantel over one connection: each gets an ID ("h1", "h2", …,
// never one of Kantel's, which don't start with h) and waits for the result with that ID.
type caller struct {
	send    func(ctx context.Context, m proto.Message) error
	timeout time.Duration

	mu      sync.Mutex
	next    uint64
	pending map[string]chan proto.Message
	closed  bool
}

func newCaller(send func(ctx context.Context, m proto.Message) error) *caller {
	return &caller{send: send, timeout: callTimeout, pending: map[string]chan proto.Message{}}
}

// Call sends method with params to Kantel and answers its result, or its error as a *proto.Error.
func (c *caller) Call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if c == nil {
		return nil, errDisconnected
	}
	raw, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, c.timeout)
	defer cancel()
	ch := make(chan proto.Message, 1)
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil, errDisconnected
	}
	c.next++
	id := "h" + strconv.FormatUint(c.next, 10)
	c.pending[id] = ch
	c.mu.Unlock()
	defer c.drop(id)
	if err := c.send(ctx, proto.Message{Type: "call", ID: id, Method: method, Params: raw}); err != nil {
		return nil, &proto.Error{Code: proto.ErrUnavailable, Message: "couldn't send " + method + " to the control plane: " + err.Error()}
	}
	select {
	case m, ok := <-ch:
		if !ok {
			return nil, errDisconnected
		}
		if m.Error != nil {
			return nil, m.Error
		}
		return m.Result, nil
	case <-ctx.Done():
		return nil, &proto.Error{Code: proto.ErrTimeout, Message: method + " had no answer from the control plane in time"}
	}
}

// deliver hands a result to the call waiting for it; false is a result no call is waiting for.
func (c *caller) deliver(m proto.Message) bool {
	c.mu.Lock()
	ch, ok := c.pending[m.ID]
	delete(c.pending, m.ID)
	c.mu.Unlock()
	if ok {
		ch <- m // buffered, and only ever sent once: never blocks the read loop
	}
	return ok
}

func (c *caller) drop(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

// close fails every waiting call, and every later one, at once: the connection has gone.
func (c *caller) close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	for id, ch := range c.pending {
		close(ch)
		delete(c.pending, id)
	}
}

// kantelCall makes a call to Kantel over the current connection.
func (h *Host) kantelCall(ctx context.Context, method string, params any) (json.RawMessage, error) {
	h.mu.Lock()
	c := h.link
	h.mu.Unlock()
	if c == nil {
		return nil, errDisconnected
	}
	return c.Call(ctx, method, params)
}

// --- protected variables --------------------------------------------------------------------------------------------

// fetchSecrets is the protect.Store's fetch: secrets.fetch to Kantel.
func (h *Host) fetchSecrets(ctx context.Context, sandboxID string) (protect.Table, error) {
	t, err := fetchTable(ctx, h.kantelCall, proto.SecretsFetch{SandboxID: sandboxID, Upstream: h.cfg.ProxyDataPath})
	if unsaid(err) {
		err = protect.ErrUnreached
	}
	return t, err
}

// unsaid is whether a call to Kantel that failed says nothing of what it asked for: it couldn't be sent, had no answer, or
// was answered only that Kantel can't say now, as it is until it is done welcoming the host. Any other error is its answer.
func unsaid(err error) bool {
	var perr *proto.Error
	return errors.As(err, &perr) && (perr.Code == proto.ErrUnavailable || perr.Code == proto.ErrTimeout)
}

// secretsLease is how long after it last heard from Kantel the host uses the protected values and signing keys it has
// fetched: what was revoked meanwhile can't be told to it. Every deploy drops the link for seconds and an outage may for
// minutes, which the work under way in sandboxes shouldn't stop for, so it is well over both; an hour is the most that
// something revoked is used for.
const secretsLease = time.Hour

// heard is word from Kantel: what the host has fetched may be used for another secretsLease, and is dropped after that. On
// a link that is up but says nothing for so long, it is only fetched again. It answers when the lease until now ends.
func (h *Host) heard() (ends time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	now := time.Now()
	if ends = h.secretsEnd; ends.IsZero() {
		ends = now
	}
	h.secretsEnd = now.Add(secretsLease)
	if h.secretsEnding != nil {
		h.secretsEnding.Reset(secretsLease)
		return ends
	}
	h.secretsEnding = time.AfterFunc(secretsLease, func() {
		if h.secrets != nil {
			h.secrets.DropAll()
		}
		if h.signing != nil {
			h.signing.Store().DropAll()
		}
	})
	return ends
}

// fromKantel is whether a message is Kantel's own word. Its calls and errors may be from what holds the host's link for it
// (packages/hosts/src/link-holder.ts), which goes on while Kantel is away.
func fromKantel(m proto.Message) bool {
	return m.Type == "welcome" || m.Type == "usage.ack" || m.Type == "signing.ack" || (m.Type == "result" && m.Error == nil)
}

// recheckSecrets has the protected values and signing keys the host holds fetched again as they are next used, as a welcome
// follows a time in which it may have missed a change of them. Until they can be, they are used to the end of the lease
// they had.
func (h *Host) recheckSecrets(ends time.Time) {
	if h.secrets != nil {
		h.secrets.Recheck(ends)
	}
	if h.signing != nil {
		h.signing.Store().Recheck(ends)
	}
}

// fetchTable asks Kantel for a sandbox's protected variables, and its upstream's credentials. Its errors never quote the answer, which holds values.
func fetchTable(ctx context.Context, call func(ctx context.Context, method string, params any) (json.RawMessage, error), asked proto.SecretsFetch) (protect.Table, error) {
	raw, err := call(ctx, proto.MethodSecretsFetch, asked)
	if err != nil {
		return protect.Table{}, err
	}
	var t proto.SecretsTable
	if err := json.Unmarshal(raw, &t); err != nil {
		return protect.Table{}, errors.New("secrets.fetch answered something that isn't a table")
	}
	out := protect.Table{Version: t.Version, Entries: make([]protect.Entry, 0, len(t.Entries))}
	for _, e := range t.Entries {
		entry := protect.Entry{Placeholder: e.Placeholder, Name: e.Name, Value: e.Value}
		for _, b := range e.Bindings {
			entry.Bindings = append(entry.Bindings, protect.Binding{Host: b.Host, PathPrefixes: slices.Clone(b.PathPrefixes), Methods: slices.Clone(b.Methods)})
		}
		out.Entries = append(out.Entries, entry)
	}
	if up := t.Upstream; up != nil {
		out.Upstream = &protect.Upstream{URL: up.URL, Headers: up.Headers, AttributionKey: up.AttributionKey}
	}
	return out, nil
}

// requireProtected passes the protected-table version an egress advertises to the store: a cached table older than
// it is no longer used.
func (h *Host) requireProtected(sandboxID string, e *proto.Egress) {
	if h.secrets != nil && e != nil && e.Protected != nil {
		h.secrets.Require(sandboxID, e.Protected.Version)
	}
}

// takeEgress readies what the host holds in memory for an egress Kantel sends: its protected table at least as new as
// it advertises, and its upstream's credentials fetched again, as a change of them comes as the same egress.
func (h *Host) takeEgress(sandboxID string, e *proto.Egress) {
	h.requireProtected(sandboxID, e)
	if h.secrets != nil && e != nil && e.UpstreamCredentials {
		h.secrets.Invalidate(sandboxID)
	}
}

// forgetSecrets drops a sandbox's values (stop, delete); the next request fetches them again.
func (h *Host) forgetSecrets(sandboxID string) {
	if h.secrets != nil {
		h.secrets.Forget(sandboxID)
	}
}

// --- the sandbox's CA -----------------------------------------------------------------------------------------------

// prepareEgress gives a microVM sandbox's egress its interception CA: when it intercepts any host, the CA's
// certificate goes after the upstream's in CACert, which the guest agent installs at create, start, resume and fork.
// fresh says the CA is new (the guest doesn't trust it yet). Only the certificate goes into the egress, which is
// persisted in meta.json; the key stays in the CA store.
func (h *Host) prepareEgress(tier, sandboxID string, e *proto.Egress) (*proto.Egress, bool, error) {
	if e == nil || h.cas == nil || tier != microvm.Tier {
		// The isolate tier makes its https requests in proxy form, which the proxy reads without a CA.
		return e, false, nil
	}
	hosts := h.egressRules(sandboxID, "", e).InterceptHosts()
	if len(hosts) == 0 {
		_ = h.cas.Forget(sandboxID)
		return e, false, nil
	}
	ca, fresh, err := h.cas.Ensure(sandboxID, hosts)
	if err != nil {
		return nil, false, fmt.Errorf("the sandbox's egress certificate: %w", err)
	}
	out := *e
	out.CACert = joinPEM(e.CACert, ca.CertPEM())
	return &out, fresh, nil
}

func joinPEM(upstream, own string) string {
	upstream = strings.TrimSpace(upstream)
	switch {
	case upstream == "":
		return own
	case strings.Contains(upstream, strings.TrimSpace(own)):
		return upstream + "\n"
	}
	return upstream + "\n" + own
}

// withoutPEM is bundle without own: a parent's egress CA bundle without the parent's own CA, for its fork.
func withoutPEM(bundle, own string) string {
	own = strings.TrimSpace(own)
	if own == "" {
		return bundle
	}
	out := strings.TrimSpace(strings.ReplaceAll(bundle, own, ""))
	if out == "" {
		return ""
	}
	return out + "\n"
}

// egressRevision is the revision of the egress a sandbox has: the latest the host has taken (kept on disk, a null
// egress's too), or what its kept egress says (from a host before the floor was kept). unread is why its floor can't be
// read: it has had held at least, and maybe a later one.
func (h *Host) egressRevision(t Tier, sandboxID string) (held int64, unread error) {
	held, _, unread = h.loadFloor(sandboxID)
	if r, ok := t.(egressReader); ok {
		if e, err := r.EgressOf(sandboxID); err == nil && e != nil && e.Revision > held {
			held = e.Revision
		}
	}
	return held, unread
}

// withRevision is e (a copy) carrying revision, which the tier keeps with it; e itself when unordered or nil.
func withRevision(e *proto.Egress, revision int64) *proto.Egress {
	if e == nil || revision <= 0 {
		return e
	}
	out := *e
	out.Revision = revision
	return &out
}

// revisionOf is the revision an egress-carrying call is ordered by: its own, else its egress's; 0 is unordered.
func revisionOf(p proto.ResumeParams) int64 {
	if p.Revision == 0 && p.Egress != nil {
		return p.Egress.Revision
	}
	return p.Revision
}

// createRevisionOf is revisionOf for a create.
func createRevisionOf(p proto.CreateParams) int64 {
	if p.Revision == 0 && p.Egress != nil {
		return p.Egress.Revision
	}
	return p.Revision
}

// forkRevisionOf is revisionOf for a fork.
func forkRevisionOf(p proto.ForkParams) int64 {
	if p.Revision == 0 && p.Egress != nil {
		return p.Egress.Revision
	}
	return p.Revision
}

// floorDir holds each sandbox's revision floor: a file per sandbox holding the latest egress revision the host has
// taken for it. It outlives a null egress, which leaves nothing in meta.json to order by, and a host restart. As every
// boot takes a revision of its own, it also tells a stop of an earlier run (proto.StopParams.Revision). A file that can't
// be read may be removed by hand: its sandbox is then ordered by the egress it has kept alone.
func (h *Host) floorDir() string { return filepath.Join(h.cfg.Root, "egress-revision") }

// floorFile is a sandbox's floor file, or "" for an ID that isn't a plain name (never one of Kantel's).
func (h *Host) floorFile(sandboxID string) string {
	if !h.plainID(sandboxID) {
		return ""
	}
	return filepath.Join(h.floorDir(), sandboxID)
}

// plainID is whether an ID can name a file of the host's.
func (h *Host) plainID(sandboxID string) bool {
	return sandboxID != "" && h.cfg.Root != "" && !strings.ContainsAny(sandboxID, `/\`) && !strings.Contains(sandboxID, "..")
}

// loadFloor is a sandbox's floor as taken and as it is on disk (0 for none), read from there the first time. A file that
// is there but can't be read, or says no revision, isn't none: that is an error, and it is read again the next time, so
// one that comes back, or is mended or removed by hand, needs no restart.
func (h *Host) loadFloor(sandboxID string) (taken, durable int64, err error) {
	if taken, durable, ok := h.floors.get(sandboxID); ok {
		return taken, durable, nil
	}
	var v int64
	if path := h.floorFile(sandboxID); path != "" {
		raw, err := os.ReadFile(path)
		if err == nil {
			if v, err = strconv.ParseInt(strings.TrimSpace(string(raw)), 10, 64); err == nil && v <= 0 {
				err = fmt.Errorf("%d is no revision", v)
			}
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return 0, 0, err
		}
	}
	h.floors.set(sandboxID, v, v)
	return v, v, nil
}

// floorClockSlack is how far apart Kantel's clock and the host's may be (afterUnreadFloor).
const floorClockSlack = time.Minute

// afterUnreadFloor is whether what Kantel decided at revision came after a sandbox's floor that can't be read. The floor
// was taken no later than its file was written, and Kantel numbers by its clock (in milliseconds), so a revision from
// after that is a later one: any new boot's or change of rules'. So is anything that comes once no call from
// before it was written can still be on its way, which bounds how long the owner's stop or delete may be refused.
func (h *Host) afterUnreadFloor(sandboxID string, revision int64) bool {
	written := h.floorWritten(sandboxID)
	return revision > written.Add(floorClockSlack).UnixMilli() || time.Since(written) > endedAdmissionsKept
}

// hostStarted is when this run of the host began.
var hostStarted = time.Now()

// floorWritten is when a sandbox's floor that this run hasn't read was written, at the latest: when its file was, or,
// where that can't be told, before this run began.
func (h *Host) floorWritten(sandboxID string) time.Time {
	if st, err := os.Lstat(h.floorFile(sandboxID)); err == nil && st.ModTime().Before(time.Now()) {
		return st.ModTime()
	}
	return hostStarted
}

// errFloorUnread refuses what may have been decided before a sandbox's floor that can't be read.
func (h *Host) errFloorUnread(sandboxID, what string, unread error) error {
	h.logf("egress revision floor for %s can't be read: %v", sandboxID, unread)
	return &proto.Error{Code: proto.ErrUnavailable, Message: fmt.Sprintf(
		"the host can't read the egress revision it keeps of sandbox %s, so it can't tell whether this %s is from before its last start or change of rules: start it or change its rules again, or try this again after %s",
		sandboxID, what, h.floorWritten(sandboxID).Add(endedAdmissionsKept).UTC().Format("15:04 UTC on 2 January"))}
}

// egressFloors are the latest egress revisions the host has taken, by sandbox ID, and what of them is on disk (floorDir):
// a retry of the same revision writes a floor an earlier write failed to. Whoever reads, raises or forgets a sandbox's
// floor holds that sandbox's lifecycle lock, which keeps its file and what is held here in step. mu is the whole host's,
// so it is never held over the disk: one sandbox's slow write would hold up every other's boot and rules.
type egressFloors struct {
	mu   sync.Mutex
	held map[string]egressFloor
}

type egressFloor struct {
	taken, durable int64
	// at is when it was last set.
	at time.Time
}

func (f *egressFloors) get(sandboxID string) (taken, durable int64, ok bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	floor, ok := f.held[sandboxID]
	return floor.taken, floor.durable, ok
}

func (f *egressFloors) set(sandboxID string, taken, durable int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.held == nil {
		f.held = map[string]egressFloor{}
	}
	f.held[sandboxID] = egressFloor{taken: taken, durable: durable, at: time.Now()}
}

func (f *egressFloors) forget(sandboxID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.held, sandboxID)
}

// release lets go of a floor that is all on disk, to be read from there again.
func (f *egressFloors) release(sandboxID string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if floor := f.held[sandboxID]; floor.durable >= floor.taken {
		delete(f.held, sandboxID)
	}
}

// ids are the sandboxes a floor is held for.
func (f *egressFloors) ids() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Collect(maps.Keys(f.held))
}

// lastSet is when a sandbox's floor was last set here, zero for none.
func (f *egressFloors) lastSet(sandboxID string) time.Time {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.held[sandboxID].at
}

// floorWriteAttempts is how many times a floor write is tried before the call that needs it fails.
const floorWriteAttempts = 3

// errFloorUnsaved is a floor write that failed: the egress was applied, but its ordering isn't durable yet, so the
// call fails and is retried (the same revision is taken again, and its floor written again).
var errFloorUnsaved = &proto.Error{Code: proto.ErrUnavailable, Message: "the host couldn't save the sandbox's egress revision"}

// orderEgress is where every call that replaces a sandbox's egress (create, fork, start, resume, sandbox.egress) is
// ordered, before it changes anything: false is a stale call (older than the egress the host has), which keeps the
// egress it has. Otherwise the call's revision is first saved, durably, as the sandbox's floor (write-ahead): from
// then on an older call is refused, whatever happens next (the egress failing to apply, a crash, a restart, a null
// egress that leaves nothing in meta.json to order by). The call then applies the egress, which the tier keeps
// durably too, and answers only after: what it acknowledges is on disk. A failure is answered as one, and Kantel
// sends the same revision again, which is taken (and saves the floor, if that was what failed). 0 is unordered.
func (h *Host) orderEgress(t Tier, sandboxID string, revision int64) (bool, error) {
	if revision <= 0 {
		return true, nil
	}
	if held, _ := h.egressRevision(t, sandboxID); held > revision {
		return false, nil
	}
	return true, h.raiseFloor(sandboxID, revision)
}

// orderNew orders a create or fork's egress: one read before an egress the host has taken for that ID (a newer
// attempt that saved its floor, then failed) makes nothing, before anything is prepared or applied, rather than
// make the sandbox with the older egress.
func (h *Host) orderNew(t Tier, sandboxID string, revision int64) error {
	ok, err := h.orderEgress(t, sandboxID, revision)
	if err != nil {
		return err
	}
	if !ok {
		return &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s: a newer egress was taken for it", sandboxID)}
	}
	return nil
}

// raiseFloor records that the host takes a sandbox's egress at revision (it never goes down) and writes it to disk,
// synced, unless it is there already: the same revision again (a retry) writes it again if an earlier write failed.
// An error means it is held in memory only, or, where the floor there is can't be read, that revision may be older than it
// (afterUnreadFloor): one that isn't takes its place.
func (h *Host) raiseFloor(sandboxID string, revision int64) error {
	if revision <= 0 {
		return nil
	}
	taken, durable, unread := h.loadFloor(sandboxID)
	if unread != nil && !h.afterUnreadFloor(sandboxID, revision) {
		return h.errFloorUnread(sandboxID, "call", unread)
	}
	want := max(taken, revision)
	h.floors.set(sandboxID, want, durable)
	if durable >= want {
		return nil
	}
	path := h.floorFile(sandboxID)
	if path == "" {
		return nil
	}
	var err error
	for attempt := 0; attempt < floorWriteAttempts; attempt++ {
		if err = os.MkdirAll(h.floorDir(), 0o700); err == nil {
			err = fsutil.WriteFileDurably(path, []byte(strconv.FormatInt(want, 10)), 0o600)
		}
		if err == nil {
			h.floors.set(sandboxID, want, want)
			return nil
		}
	}
	h.logf("egress revision floor for %s: %v", sandboxID, err)
	return errFloorUnsaved
}

// forgetFloor drops a deleted sandbox's floor.
func (h *Host) forgetFloor(sandboxID string) {
	if path := h.floorFile(sandboxID); path != "" {
		_ = os.Remove(path)
		// What a write that was cut short left.
		_ = os.Remove(path + partialFile)
	}
	h.floors.forget(sandboxID)
}

// partialFile ends the name of a file as it is written (fsutil.WriteFileDurably).
const partialFile = ".tmp"

// floorSweepEvery is how often sweepFloors runs.
const floorSweepEvery = time.Hour

func (h *Host) sweepFloorsEvery(ctx context.Context) {
	ticker := time.NewTicker(floorSweepEvery)
	defer ticker.Stop()
	for {
		h.sweepFloors()
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// sweepFloors drops the floors of sandboxes this host doesn't have: those whose create or fork failed (unmade), kept to
// refuse an older attempt until none can still be on its way (endedAdmissionsKept).
func (h *Host) sweepFloors() {
	ids := h.floors.ids()
	files, err := os.ReadDir(h.floorDir())
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		h.logf("egress revision floors: %v", err)
	}
	for _, f := range files {
		ids = append(ids, strings.TrimSuffix(f.Name(), partialFile))
	}
	slices.Sort(ids)
	for _, id := range slices.Compact(ids) {
		if _, making := h.making.get(id); !making && !h.onHost(id) {
			h.sweepFloor(id)
		}
	}
}

func (h *Host) sweepFloor(id string) {
	defer h.lifecycle.lock(id)()
	if h.onHost(id) {
		return
	}
	last := h.floors.lastSet(id)
	if path := h.floorFile(id); path != "" {
		for _, p := range []string{path, path + partialFile} {
			st, err := os.Lstat(p)
			if err == nil && st.ModTime().After(last) {
				last = st.ModTime()
			} else if err != nil && !errors.Is(err, os.ErrNotExist) {
				return
			}
		}
	}
	if time.Since(last) > endedAdmissionsKept {
		h.forgetFloor(id)
	}
}

// onHost is whether the host has a sandbox: in a tier, or on disk alone, as its tier may be off this time.
func (h *Host) onHost(id string) bool {
	if _, _, err := h.tierWith(id); err == nil {
		return true
	}
	return slices.ContainsFunc([]string{microvm.Tier, isolate.Tier}, func(tier string) bool {
		_, err := os.Lstat(filepath.Join(h.cfg.Root, tier, "sandboxes", id))
		return !errors.Is(err, os.ErrNotExist)
	})
}

func (h *Host) logf(format string, args ...any) {
	if h.log != nil {
		h.log.Warn(fmt.Sprintf(format, args...))
	}
}

// egressReader is a tier that answers a sandbox's egress as it keeps it, which a fork may inherit: both tiers.
type egressReader interface {
	EgressOf(id string) (*proto.Egress, error)
}

var _, _ egressReader = (*microvm.Manager)(nil), (*isolate.Manager)(nil)

// inheritedEgress is the egress a fork whose control plane says nothing of it takes from its source, without the
// source's own CA: the fork is given one of its own.
func (h *Host) inheritedEgress(t Tier, sourceID string) (*proto.Egress, error) {
	r, ok := t.(egressReader)
	if !ok {
		return nil, nil
	}
	e, err := r.EgressOf(sourceID)
	if err != nil || e == nil {
		return nil, err
	}
	out := *e
	if h.cas != nil {
		if ca, err := h.cas.Get(sourceID); err == nil {
			out.CACert = withoutPEM(e.CACert, ca.CertPEM())
		}
	}
	return &out, nil
}

// trustSaysAtMost is the most a guest may send while it is changed to trust other certificates. A trust store's own
// rebuilding prints a line or so for each certificate.
const trustSaysAtMost = 1 << 20

var errSaysTooMuch = fmt.Errorf("its guest sent over %d bytes as it changed which certificates it trusts", trustSaysAtMost)

// awaited is a text looked for in output that comes in pieces, of which it keeps only what may yet be the text's start.
type awaited struct{ text, start string }

// in is whether the text has come whole, with piece.
func (a *awaited) in(piece string) bool {
	seen := a.start + piece
	a.start = strings.Clone(seen[max(0, len(seen)-len(a.text)+1):])
	return strings.Contains(seen, a.text)
}

// trustSetter is a tier whose guests' own agents set what they trust (the microVM tier). One whose agent can't yet is
// unsupported, with nothing done.
type trustSetter interface {
	SetTrust(ctx context.Context, id, certPEM string, trusted func()) error
}

var _ trustSetter = (*microvm.Manager)(nil)

// trustInGuest has a running guest trust certPEM and no other certificate of Kantel's, as the guest agent does at a boot;
// "" is none. trusted is called once its programs do, which is well before its whole trust store is built again. The guest's
// agent does it, or a script in a guest whose agent is from before that.
func trustInGuest(ctx context.Context, t Tier, sandboxID, certPEM string, trusted func()) error {
	if s, ok := t.(trustSetter); ok {
		if err := s.SetTrust(ctx, sandboxID, certPEM, trusted); !isUnsupported(err) {
			return err
		}
	}
	what := "install"
	if certPEM == "" {
		what = "remove"
	}
	ctx, end := context.WithCancelCause(ctx)
	defer end(nil)
	said, sent := awaited{text: guest.EgressCATrusted}, 0
	// Only the end of what it complained of.
	var complained string
	res, err := t.Exec(ctx, proto.ExecParams{
		SandboxID:  sandboxID,
		Argv:       []string{"/bin/sh", "-c", guest.EgressCAScript(), "sh", what, guest.EgressCAFile, guest.SystemCABundle, guest.EgressCARecord},
		User:       "root",
		Stdin:      base64.StdEncoding.EncodeToString([]byte(certPEM)),
		TimeoutMs:  60_000,
		Configures: true,
		Stream:     true,
	}, func(stdout, stderr string) {
		// Each piece is in base64, as a command's output is sent.
		out, _ := base64.StdEncoding.DecodeString(stdout)
		complaint, _ := base64.StdEncoding.DecodeString(stderr)
		if sent += len(out) + len(complaint); sent > trustSaysAtMost {
			end(errSaysTooMuch)
			return
		}
		complained += string(complaint)
		complained = complained[max(0, len(complained)-1000):]
		if trusted != nil && said.in(string(out)) {
			trusted()
			trusted = nil
		}
	})
	if context.Cause(ctx) == errSaysTooMuch {
		return errSaysTooMuch
	}
	if err != nil {
		return err
	}
	if res.ExitCode != 0 {
		return fmt.Errorf("its guest exited %d: %s", res.ExitCode, strings.TrimSpace(strings.ToValidUTF8(complained+res.Stderr, "")))
	}
	return nil
}

// guestTrusts says whether a sandbox's guest is known to trust certPEM and no other certificate of Kantel's ("" is none),
// so it needn't be asked to. One whose egress has certificates was given them as it booted, unchecked.
func (h *Host) guestTrusts(t Tier, tier, sandboxID, certPEM string) bool {
	if h.cas == nil || tier != microvm.Tier {
		return true
	}
	if r, ok := t.(egressReader); ok && certPEM == "" {
		if e, err := r.EgressOf(sandboxID); err == nil && e != nil && e.CACert != "" {
			return false
		}
	}
	return h.cas.Holds(sandboxID, certPEM)
}

// bootsTrusting records, before the guest agent of sandboxID takes its identity, that what it trusts isn't known, where
// e, the egress it boots with, has certificates, or the disk it boots, sourceID's ("" for a new one), may: an image's agent
// may leave earlier ones, and what is being changed in sourceID's guest is cut off. So a guest given any has that on record from before it was, whatever can be written later.
func (h *Host) bootsTrusting(t Tier, tier, sourceID, sandboxID string, e *proto.Egress) error {
	h.cutInGuest(sourceID)
	if err := h.inheritUntold(sourceID, sandboxID); err != nil {
		return err
	}
	given := h.cas != nil && tier == microvm.Tier && e != nil && e.CACert != ""
	if !given && (sourceID == "" || h.guestTrusts(t, tier, sourceID, "")) {
		return nil
	}
	if h.cas.Unfinished(sourceID) {
		return h.cas.Unfinish(sandboxID)
	}
	return h.cas.Unconfirm(sandboxID)
}

// setEgress is sandbox.egress's change on the host: the new rules, in force once it returns. untold says that the guest is
// yet to be told (trustStep), which waits for it. The caller holds the sandbox's lifecycle lock.
func (h *Host) setEgress(t Tier, tier string, p proto.ResumeParams) (untold bool, err error) {
	revision := revisionOf(p)
	if ok, err := h.orderEgress(t, p.SandboxID, revision); err != nil || !ok {
		// Stale (read before a change whose own update has already come): the sandbox keeps the newer egress.
		return false, err
	}
	p.Egress = withRevision(p.Egress, revision)
	if p.Egress == nil && h.cas != nil {
		// The host's default egress intercepts nothing.
		_ = h.cas.Forget(p.SandboxID)
	}
	h.takeEgress(p.SandboxID, p.Egress)
	e, _, err := h.prepareEgress(tier, p.SandboxID, p.Egress)
	if err != nil {
		return false, err
	}
	want := ""
	if e != nil {
		want = e.CACert
	}
	// Unfinished from before anything changes until it is checked, so one that fails or is cut off part way is made again,
	// whatever the next update asks for.
	untold = !h.guestTrusts(t, tier, p.SandboxID, want)
	var unsaved error
	if untold {
		unsaved = h.cas.Unfinish(p.SandboxID)
	}
	err = t.SetEgress(p.SandboxID, e)
	h.cutOutdated(p.SandboxID)
	// The rules hold whether or not that could be written; the guest's trust waits for it.
	return untold, errors.Join(err, unsaved)
}

// trustStep has a running microVM's guest trust the certificates of the egress the sandbox has and no earlier ones of
// Kantel's. That is confirmed only if the sandbox's egress still has them once the guest was checked to.
func (h *Host) trustStep() guestStep { return guestStep{work: h.trusting, slow: true} }

func (h *Host) trusting(t Tier, tier, sandboxID string) *guestWork {
	inForce := func() string {
		if r, ok := t.(egressReader); ok {
			if e, err := r.EgressOf(sandboxID); err == nil && e != nil {
				return e.CACert
			}
		}
		return ""
	}
	want := inForce()
	if h.guestTrusts(t, tier, sandboxID, want) {
		return nil
	}
	work := &guestWork{}
	work.do = func(ctx context.Context) error {
		return trustInGuest(ctx, t, sandboxID, want, func() { h.nowTrusted(sandboxID, work) })
	}
	// The proxy intercepts by the certificates in force already, and the rest of an earlier change takes a guest seconds.
	work.outdated = func() bool { return inForce() != want }
	work.settle = func(err error) (bool, error) {
		if work.outdated() {
			return true, nil
		}
		if err == nil {
			err = h.cas.Confirm(sandboxID, want)
		}
		if err != nil {
			h.finishInGuest(sandboxID, tellAgain)
			return false, fmt.Errorf("the egress changed, but which egress certificates the sandbox trusts couldn't be: %w", err)
		}
		return false, nil
	}
	return work
}

// trustWaits are the calls that wait for a guest's programs to trust the certificates in force, by sandbox.
type trustWaits struct {
	mu        sync.Mutex
	bySandbox map[string][]chan struct{}
}

// nowTrusted answers them, whichever change work was begun for: its guest's programs trust its certificates. What it says
// once it was cut off, as it is by a stop and where others come into force (cutOutdated), answers none.
func (h *Host) nowTrusted(sandboxID string, work *guestWork) {
	defer h.lifecycle.lock(sandboxID)()
	if work.ended.Load() {
		return
	}
	work.trusted = true
	w := &h.trustWaits
	w.mu.Lock()
	defer w.mu.Unlock()
	for _, wait := range w.bySandbox[sandboxID] {
		close(wait)
	}
	delete(w.bySandbox, sandboxID)
}

// awaitTrust has wait closed once a guest's programs trust the certificates now in force: at once where they do already, by
// work that is not done yet. The caller holds the sandbox's lifecycle lock.
func (h *Host) awaitTrust(sandboxID string, wait chan struct{}) {
	if under, ok := h.cuts.Load(sandboxID); ok {
		if work := under.(*guestWork); work.trusted && !work.ended.Load() {
			close(wait)
			return
		}
	}
	w := &h.trustWaits
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.bySandbox == nil {
		w.bySandbox = map[string][]chan struct{}{}
	}
	w.bySandbox[sandboxID] = append(w.bySandbox[sandboxID], wait)
}

// stopAwaiting lets go of a wait that is over.
func (h *Host) stopAwaiting(sandboxID string, wait chan struct{}) {
	w := &h.trustWaits
	w.mu.Lock()
	defer w.mu.Unlock()
	left := slices.DeleteFunc(w.bySandbox[sandboxID], func(c chan struct{}) bool { return c == wait })
	if len(left) == 0 {
		delete(w.bySandbox, sandboxID)
		return
	}
	w.bySandbox[sandboxID] = left
}

// --- one lifecycle change at a time per sandbox ---------------------------------------------------------------------

// sandboxLocks serialises the lifecycle calls that change a sandbox's CA (create, fork, egress, start, resume,
// delete): its preparation, the tier's change, the guest's install and any clean-up happen as one, while different
// sandboxes go on independently.
type sandboxLocks struct {
	mu    sync.Mutex
	locks map[string]*sandboxLock
}

type sandboxLock struct {
	mu    sync.RWMutex
	users int
}

// lock takes the locks of ids (in a fixed order, so two calls can't wait on each other) and answers their release.
func (s *sandboxLocks) lock(ids ...string) func() { return s.take("", ids) }

// lockSharing takes id's lock, and shared's with any others that share it: they go on beside each other, and a call that
// takes shared's lock for itself waits for them all.
func (s *sandboxLocks) lockSharing(shared, id string) func() {
	return s.take(shared, []string{shared, id})
}

func (s *sandboxLocks) take(shared string, ids []string) func() {
	ids = slices.Clone(ids)
	slices.Sort(ids)
	ids = slices.Compact(ids)
	held := make([]*sandboxLock, 0, len(ids))
	for _, id := range ids {
		s.mu.Lock()
		if s.locks == nil {
			s.locks = map[string]*sandboxLock{}
		}
		l, ok := s.locks[id]
		if !ok {
			l = &sandboxLock{}
			s.locks[id] = l
		}
		l.users++
		s.mu.Unlock()
		if id == shared {
			l.mu.RLock()
		} else {
			l.mu.Lock()
		}
		held = append(held, l)
	}
	return func() {
		for i := len(held) - 1; i >= 0; i-- {
			if ids[i] == shared {
				held[i].mu.RUnlock()
			} else {
				held[i].mu.Unlock()
			}
			s.mu.Lock()
			held[i].users--
			if held[i].users == 0 {
				delete(s.locks, ids[i])
			}
			s.mu.Unlock()
		}
	}
}

// --- egress events --------------------------------------------------------------------------------------------------

const (
	// egressBatch is the most records in one event.
	egressBatch = 100
	// egressInterval is the longest a record waits to be sent.
	egressInterval = 2 * time.Second
	// egressBuffer bounds what waits: past it records are dropped, never waited for.
	egressBuffer = 2000
)

// egressBatcher sends the proxy's records to Kantel in batches. add never blocks the proxy: records made while
// disconnected, or past the buffer, are dropped.
type egressBatcher struct {
	send     func([]proto.EgressRecord) error
	live     func() bool
	interval time.Duration

	mu      sync.Mutex
	buf     []proto.EgressRecord
	dropped int64

	kick chan struct{}
	stop chan struct{}
	once sync.Once
}

func newEgressBatcher(send func([]proto.EgressRecord) error, live func() bool) *egressBatcher {
	return &egressBatcher{send: send, live: live, interval: egressInterval, kick: make(chan struct{}, 1), stop: make(chan struct{})}
}

func (b *egressBatcher) add(r egress.Record) {
	if b.live != nil && !b.live() {
		b.mu.Lock()
		b.dropped++
		b.mu.Unlock()
		return
	}
	rec := toEgressRecord(r)
	b.mu.Lock()
	if len(b.buf) >= egressBuffer {
		b.dropped++
		b.mu.Unlock()
		return
	}
	b.buf = append(b.buf, rec)
	full := len(b.buf) >= egressBatch
	b.mu.Unlock()
	if full {
		select {
		case b.kick <- struct{}{}:
		default:
		}
	}
}

func (b *egressBatcher) run() {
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

// flush sends what waits, a batch at a time; a batch that can't be sent is dropped with the rest.
func (b *egressBatcher) flush() {
	for {
		b.mu.Lock()
		n := min(len(b.buf), egressBatch)
		if n == 0 {
			b.mu.Unlock()
			return
		}
		batch := slices.Clone(b.buf[:n])
		b.buf = slices.Delete(b.buf, 0, n)
		b.mu.Unlock()
		if err := b.send(batch); err != nil {
			b.mu.Lock()
			b.dropped += int64(n + len(b.buf))
			b.buf = b.buf[:0]
			b.mu.Unlock()
			return
		}
	}
}

func (b *egressBatcher) close() {
	b.once.Do(func() { close(b.stop) })
}

func toEgressRecord(r egress.Record) proto.EgressRecord {
	swapped := slices.Clone(r.Swapped)
	if swapped == nil {
		swapped = []string{}
	}
	return proto.EgressRecord{
		At: r.At.UnixMilli(), SandboxID: r.SandboxID, Method: r.Method, Host: r.Host, Port: r.Port, Path: r.Path,
		Allowed: r.Allowed, Reason: r.Reason, Rule: r.Rule, Code: r.Code, Variable: r.Variable, NoRule: r.NoRule,
		Swapped: swapped, Inspected: r.Inspected, Status: r.Status, BytesUp: r.BytesUp, BytesDown: r.BytesDown,
	}
}

// sendEgress sends one batch as an "egress" event over the current connection.
func (h *Host) sendEgress(batch []proto.EgressRecord) error {
	h.mu.Lock()
	c := h.link
	h.mu.Unlock()
	if c == nil {
		return errDisconnected
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return c.send(ctx, proto.Message{Type: "event", Event: &proto.Event{Kind: "egress", At: time.Now().UnixMilli(), Egress: batch}})
}

func (h *Host) connected() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.link != nil
}
