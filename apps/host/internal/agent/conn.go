package agent

import (
	"cmp"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// ErrRevoked stops the daemon: the control plane refused the host's credential for good.
var ErrRevoked = errors.New("the control plane revoked this host's credential")

// revokedClose reports whether err is the control plane closing the connection because it refused the credential:
// 4003, or 4401 and 4403, the close codes the gateway gives for an upgrade it would once have refused with 401 or 403
// (Bun drops an HTTP status written to an upgrade, so the gateway completes the handshake and closes instead).
func revokedClose(err error) (websocket.CloseError, bool) {
	var ce websocket.CloseError
	if !errors.As(err, &ce) {
		return ce, false
	}
	return ce, ce.Code == 4003 || ce.Code == 4401 || ce.Code == 4403
}

// Updater moves the host to another version (download, check, swap the binary, restart).
type Updater func(ctx context.Context, p proto.UpdateParams) error

// session is one WebSocket connection to the control plane.
type session struct {
	host    *Host
	ws      *websocket.Conn
	writeMu sync.Mutex
	mu      sync.Mutex
	// streams are the open port and file streams (streams.go), and queued what waits in all their queues.
	streams map[uint32]*stream
	// live are those and the ones Kantel has closed that are still being written out.
	live   map[*stream]struct{}
	queued int
	// openings are the streams Kantel has asked for that aren't open yet, by their ID.
	openings map[uint32]*opening
	// space is signalled as a stream takes some of what waits, for the reader waiting on a full queue.
	space  chan struct{}
	cancel context.CancelFunc
	// calls are the host's own calls to Kantel on this connection.
	calls *caller
}

// errMessageTooLarge is a message's that no gateway takes: sending it would end the link, and all it carries.
var errMessageTooLarge = errors.New("the message is larger than Kantel takes")

func (s *session) send(ctx context.Context, m proto.Message) error {
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	if len(raw) > proto.MaxMessageBytes {
		return errMessageTooLarge
	}
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return s.ws.Write(wctx, websocket.MessageText, raw)
}

// streamFrameHead is a binary frame's stream number, before its payload.
const streamFrameHead = 4

// streamFrame is a binary frame on stream, with room for size bytes after its head.
func streamFrame(stream uint32, size int) []byte {
	frame := make([]byte, streamFrameHead+size)
	binary.BigEndian.PutUint32(frame, stream)
	return frame
}

// sendFrame sends a whole frame (streamFrame), and is done with it once it returns.
func (s *session) sendFrame(ctx context.Context, frame []byte) error {
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	wctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	return s.ws.Write(wctx, websocket.MessageBinary, frame)
}

// reconnectBackoffReset reports whether a connection lasted long enough to reset reconnect backoff to 1 s:
// any welcomed session that stayed up at least 10 s (e.g. a control-plane deploy or Durable Object restart),
// or any session longer than a minute. Repeated dial/handshake failures or instant post-welcome crashes keep
// backing off exponentially to protect the control plane from reconnect storms.
func reconnectBackoffReset(elapsed time.Duration, welcomed bool) bool {
	return elapsed > time.Minute || (welcomed && elapsed >= 10*time.Second)
}

// reconnects is when the host connects again after each connection that ended or failed: after a backoff of 1 s doubling
// to 30 s, and up to half as much again.
//
// A control plane that moves drops every host at once, and one it welcomed in the same half second as all the others
// adds to a pile. So a link that was up is first tried again at any time from reconnectSoonest on. That try, when it
// comes before the backoff's own would, is one more: it gives way to it, in its place, if it hasn't connected by then,
// so nothing is back later for having tried early.
type reconnects struct {
	backoff time.Duration
	// due is when the backoff's own try is, while an early one is made.
	due time.Time
}

const reconnectSoonest = 200 * time.Millisecond

// next is when to try again at now, a connection having ended: reset where it had lasted (reconnectBackoffReset),
// welcomed where it got that far. giveUp, when set, is when that try is to have dialled by. jitter draws from [0, n).
func (r *reconnects) next(now time.Time, reset, welcomed bool, jitter func(n int64) int64) (at, giveUp time.Time) {
	due := r.due
	r.due = time.Time{}
	if !due.IsZero() && !welcomed {
		if due.Before(now) {
			due = now
		}
		return due, time.Time{}
	}
	if reset || r.backoff == 0 {
		r.backoff = time.Second
	}
	at = now.Add(r.backoff + time.Duration(jitter(int64(r.backoff/2)+1)))
	if reset {
		latest := r.backoff + r.backoff/2
		early := now.Add(reconnectSoonest + time.Duration(jitter(int64(latest-reconnectSoonest)+1)))
		if early.Before(now.Add(r.backoff)) {
			r.due = at
			at, giveUp = early, at
		}
	}
	r.backoff = min(r.backoff*2, 30*time.Second)
	return at, giveUp
}

// Run keeps the host connected to the control plane until ctx ends or the credential is revoked, connecting again as
// reconnects says.
func (h *Host) Run(ctx context.Context, update Updater) error {
	if h.cfg.ControlPlane == "" || h.cfg.Credential == "" {
		return errors.New("not registered: run `kantel-host join`")
	}
	if h.signingLog != nil {
		h.signingLog.keepIn(filepath.Join(h.cfg.Root, "signing-decisions.jsonl"))
	}
	// Usage samples go out on whichever connection is up, and wait (a bounded few) while none is.
	runCtx, stop := context.WithCancel(ctx)
	defer stop()
	go h.RunUsage(runCtx)
	go h.sweepFloorsEvery(runCtx)
	h.awaitIsolateRuntime(ctx, isolateRuntimeWait)
	var again reconnects
	var giveUp time.Time
	for {
		started := time.Now()
		welcomed, err := h.connectOnce(ctx, update, giveUp)
		if errors.Is(err, ErrRevoked) || ctx.Err() != nil {
			return err
		}
		var at time.Time
		at, giveUp = again.next(time.Now(), reconnectBackoffReset(time.Since(started), welcomed), welcomed, rand.Int64N)
		wait := time.Until(at)
		h.log.Warn("disconnected from the control plane; reconnecting", "error", err, "in", wait.Round(100*time.Millisecond))
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
	}
}

// isolateRuntimeWait is how long a starting host waits for its isolate runtime before its first hello.
const isolateRuntimeWait = 30 * time.Second

// awaitIsolateRuntime waits, at most wait, for the isolate tier to be ready (isolate.Manager.Prepare), so the first
// hello's facts say what its runtime can do: the control plane reads node, python and enforced memory from them. A
// template already made for the host's images is ready at once; a host that must make one connects without it after
// wait, and reports it at its next hello.
func (h *Host) awaitIsolateRuntime(ctx context.Context, wait time.Duration) {
	iso, ok := h.tiers[isolate.Tier].(*isolate.Manager)
	if !ok || iso.RuntimeInfo() != nil {
		return
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-iso.Prepared():
	case <-timer.C:
		h.log.Warn("connecting before the isolate runtime is ready: its facts follow at the next connection")
	case <-ctx.Done():
	}
}

// isolateRuntimeCheck is how often a connection checks whether its hello's isolate runtime facts still hold.
const isolateRuntimeCheck = 10 * time.Second

// reconnectOnIsolateRuntime ends the connection (Run connects again, with a new hello) once what the isolate runtime
// says it can do differs from what the hello said. Facts go only in a hello, so a runtime that became ready after
// awaitIsolateRuntime gave up would otherwise go unreported, and the control plane say no isolate memory is enforced,
// until the next reconnect.
func (h *Host) reconnectOnIsolateRuntime(ctx context.Context, sent *proto.IsolateRuntime, every time.Duration, reconnect func()) {
	iso, ok := h.tiers[isolate.Tier].(*isolate.Manager)
	if !ok {
		return
	}
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		if now := iso.RuntimeInfo(); now != nil && (sent == nil || *now != *sent) {
			h.log.Info("the isolate runtime's facts changed: reconnecting to report them")
			reconnect()
			return
		}
	}
}

// runtimesCheck is how often a connection checks whether its hello's microVM runtimes still hold.
const runtimesCheck = time.Minute

// runtimesBusyWait is the longest a reconnect to report new runtimes waits for the template builds under way: longer
// than a build with a custom image may take (Kantel's TEMPLATE_IMAGE_BUILD_TIMEOUT_MS, 100 minutes).
const runtimesBusyWait = 2 * time.Hour

// reconnectOnRuntimes ends the connection (Run connects again, with a new hello) once the microVM runtimes the host
// would report now (current: Facts.Runtimes) differ from what the hello said (sent): an image update adds one, a prune
// takes one away, and a new Firecracker changes them all. Facts go only in a hello, so the control plane would
// otherwise go on with the old ones until the next reconnect. A reconnect ends the calls under way, so it waits while
// busy says template builds are (whose calls run for many minutes, and fail with the connection), up to busyWait.
func reconnectOnRuntimes(ctx context.Context, log *slog.Logger, sent []proto.HostRuntime, every time.Duration, current func() []proto.HostRuntime, busy func() bool, reconnect func()) {
	reconnectOnRuntimesWithin(ctx, log, sent, every, runtimesBusyWait, current, busy, reconnect)
}

func reconnectOnRuntimesWithin(ctx context.Context, log *slog.Logger, sent []proto.HostRuntime, every, busyWait time.Duration, current func() []proto.HostRuntime, busy func() bool, reconnect func()) {
	ticker := time.NewTicker(every)
	defer ticker.Stop()
	var changedAt time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
		now := current()
		if slices.Equal(now, sent) {
			changedAt = time.Time{}
			continue
		}
		if changedAt.IsZero() {
			changedAt = time.Now()
		}
		if busy() && time.Since(changedAt) < busyWait {
			continue
		}
		log.Info("the microVM runtimes changed: reconnecting to report them", "had", len(sent), "have", len(now))
		reconnect()
		return
	}
}

func connectURL(origin string) string {
	u := strings.TrimRight(origin, "/") + "/v1/hosts/connect"
	if strings.HasPrefix(u, "https://") {
		return "wss://" + strings.TrimPrefix(u, "https://")
	}
	return "ws://" + strings.TrimPrefix(u, "http://")
}

// welcomeWait is how long a hello waits for its welcome before the host dials again: until then it sends nothing, so a
// control plane that has gone would otherwise be waited for as long as the kernel takes to notice, if it does. The
// welcome comes once the control plane has taken in every sandbox the hello names, a few at once, five statements one
// after another for each that ended while the host was away: for a thousand, some 5 s at 2 ms a statement (one from
// before it took a few at once needs three times that, or a minute at 10 ms). What a hello given up on got done is kept,
// so the next has less to do.
const welcomeWait = 3 * time.Minute

// connectOnce is one connection, from its dial to its end. dialBy, when set, is when it gives up a dial still under way.
func (h *Host) connectOnce(parent context.Context, update Updater, dialBy time.Time) (welcomed bool, err error) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	if dialBy.IsZero() {
		dialBy = time.Now().Add(30 * time.Second)
	}
	dialCtx, dialCancel := context.WithDeadline(ctx, dialBy)
	ws, res, err := websocket.Dial(dialCtx, connectURL(h.cfg.ControlPlane), &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + h.cfg.Credential}, "Kantel-Host-Version": {h.version}},
	})
	dialCancel()
	if err != nil {
		if res != nil && (res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden) {
			return false, fmt.Errorf("%w (%d)", ErrRevoked, res.StatusCode)
		}
		return false, err
	}
	ws.SetReadLimit(proto.MaxMessageBytes)
	s := &session{host: h, ws: ws, streams: map[uint32]*stream{}, cancel: cancel}
	s.calls = newCaller(s.send)
	defer func() {
		h.mu.Lock()
		h.events = nil
		if h.link == s.calls {
			h.link, h.usageAcks, h.signingAcks = nil, false, false
		}
		h.mu.Unlock()
		// Calls waiting on this connection fail now rather than at their timeout.
		s.calls.close()
		ws.Close(websocket.StatusGoingAway, "host stopping")
		s.endStreams()
	}()
	facts := h.Facts()
	initialCapacity := h.Capacity()
	holdingsDelta := &holdingsDeltaState{}
	h.noteSentHoldings(holdingsDelta, initialCapacity)
	hello := proto.Message{Type: "hello", Hello: &proto.Hello{HostID: h.cfg.HostID, Facts: facts, Sandboxes: h.List(), Capacity: initialCapacity, Run: h.operations.run()}}
	if err := s.send(ctx, hello); err != nil {
		return false, err
	}
	go h.reconnectOnIsolateRuntime(ctx, facts.Isolate, isolateRuntimeCheck, cancel)
	if _, ok := h.tiers[microvm.Tier].(*microvm.Manager); ok {
		go reconnectOnRuntimes(ctx, h.log, facts.Runtimes, runtimesCheck, h.runtimes, h.buildingTemplates, cancel)
	}
	within := cmp.Or(h.welcomeWithin, welcomeWait)
	welcomeCtx, welcomeCancel := context.WithTimeout(ctx, within)
	kind, raw, err := ws.Read(welcomeCtx)
	late := welcomeCtx.Err() != nil && ctx.Err() == nil
	welcomeCancel()
	if err != nil {
		if ce, revoked := revokedClose(err); revoked {
			return false, fmt.Errorf("%w: %s", ErrRevoked, ce.Reason)
		}
		if late {
			return false, fmt.Errorf("the control plane didn't welcome the host within %s", within)
		}
		return false, err
	}
	var welcome proto.Message
	if kind != websocket.MessageText || json.Unmarshal(raw, &welcome) != nil || welcome.Type != "welcome" || welcome.Welcome == nil {
		return false, errors.New("the control plane didn't welcome the host")
	}
	welcomed = true
	leaseEnds := h.heard()
	h.log.Info("connected to the control plane", "url", h.cfg.ControlPlane, "host", welcome.Welcome.HostID)
	h.applyWelcome(ctx, welcome.Welcome, update)
	h.mu.Lock()
	h.events = func(e proto.Event) {
		e.At = time.Now().UnixMilli()
		_ = s.send(ctx, proto.Message{Type: "event", Event: &e})
	}
	h.link = s.calls
	// The first welcome decides it for the connection, as on Kantel's side (a rewelcome forwarded by an older gateway
	// replica may lack it).
	h.usageAcks = welcome.Welcome.UsageAcks
	h.signingAcks = welcome.Welcome.SigningAcks
	holdingsDelta.enabled = welcome.Welcome.HoldingsDelta
	h.mu.Unlock()
	h.recheckSecrets(leaseEnds)
	if welcome.Welcome.UpstreamFetch {
		go h.dropCredentials()
	}
	// Mounts of sandboxes adopted at start can resolve their bucket sources now.
	go h.reconcileMounts(ctx)
	// Fetches a previous run left unfinished go on, now disk.locate can be asked.
	go h.resumeFetches()
	// Mounts that settled while no connection carried their event. In the background: a sandbox's lock can be held
	// for a while (one mounting its bundles), and the connection's messages mustn't wait for it.
	go h.replayMounts()
	// Its sandboxes' guest health as it is now, ordered by HealthAt against the hello's read (replayHealth).
	go h.replayHealth()
	beat := welcome.Welcome.HeartbeatSeconds
	if beat <= 0 {
		beat = 15
	}
	go func() {
		err := h.heartbeats(ctx, time.Duration(beat)*time.Second, holdingsCheck, func() error {
			return s.send(ctx, proto.Message{Type: "heartbeat", Heartbeat: &proto.Heartbeat{Capacity: h.heartbeatCapacity(holdingsDelta)}})
		})
		if err != nil {
			cancel()
		}
	}()
	for {
		kind, raw, err := ws.Read(ctx)
		if err != nil {
			if ce, revoked := revokedClose(err); revoked {
				return welcomed, fmt.Errorf("%w: %s", ErrRevoked, ce.Reason)
			}
			return welcomed, err
		}
		if kind == websocket.MessageBinary {
			s.binary(raw)
			continue
		}
		var m proto.Message
		if err := json.Unmarshal(raw, &m); err != nil {
			continue
		}
		s.text(ctx, m, update)
	}
}

// text handles a text message from Kantel.
func (s *session) text(ctx context.Context, m proto.Message, update Updater) {
	var leaseEnds time.Time
	if fromKantel(m) {
		leaseEnds = s.host.heard()
	}
	switch m.Type {
	case "call":
		if operable(m) {
			s.operation(ctx, m)
			return
		}
		go s.call(ctx, m, update, s.host.toMake(m), s.beginOpening(ctx, m))
	case "result":
		// The answer to one of the host's own calls (secrets.fetch).
		s.calls.deliver(m)
	case "welcome":
		if m.Welcome != nil {
			s.host.applyWelcome(ctx, m.Welcome, update)
			s.host.recheckSecrets(leaseEnds)
		}
	case "mesh.peers":
		// The pool's hosts now: the mesh's peers made to match.
		if s.host.mesh != nil {
			s.host.meshChanges.setPeers(func() { s.host.mesh.SetPeers(m.Peers) })
		}
	case "usage.ack":
		// Kantel has taken the usage ticks up to this one: the backlog lets them go.
		s.host.usageAcked(uint64(max(m.Acked, 0)))
	case "signing.ack":
		// Kantel has stored this batch of signing decisions.
		if log := s.host.signingLog; log != nil {
			log.acked(m.Acked)
		}
	case "stream.close":
		s.closeStream(m.Stream)
	case "stream.ack":
		// Kantel's reader of a stream has taken this much: its window moves on.
		if st := s.stream(m.Stream); st != nil {
			st.ack(m.Acked)
		}
	}
}

// applyWelcome takes what a welcome says, on the link's reader: all of it is in place before the next message, but for
// what takes a while, the network's changes (meshChanges) and updates, which go on behind it.
func (h *Host) applyWelcome(ctx context.Context, w *proto.Welcome, update Updater) {
	h.followImages(ctx, w.Images)
	h.keepIdentity(w)
	if h.mesh != nil {
		h.meshChanges.setWelcome(func() {
			// Up with the welcome's mesh, or down without one (the host's pool has sync off).
			if err := h.mesh.Apply(w.Mesh); err != nil {
				h.log.Error("the mesh couldn't be brought up", "error", err)
			}
			h.followPeerSync()
		})
	}
	if update != nil && h.cfg.autoUpdate() && w.DesiredVersion != "" && w.DesiredVersion != h.version && w.UpdateURL != "" {
		h.log.Info("updating", "from", h.version, "to", w.DesiredVersion)
		go func() {
			_ = h.gatewayUpdate(ctx, proto.UpdateParams{Version: w.DesiredVersion, URL: w.UpdateURL}, update)
		}()
	}
}

// gatewayUpdate runs an update the gateway asked for (a welcome's version, or host.update), one at a time: each one
// downloads to, probes and renames the same staging file, so two at once could install bytes neither checked. How one
// failed goes out with the host's capacity, since the call that asked may have stopped waiting for it.
func (h *Host) gatewayUpdate(ctx context.Context, p proto.UpdateParams, update Updater) error {
	h.updating.Lock()
	defer h.updating.Unlock()
	h.updateFailed.Store(nil)
	err := update(ctx, p)
	if err != nil {
		h.log.Error("update failed", "to", p.Version, "error", err)
		reason := err.Error()
		if ctx.Err() != nil {
			reason = "the host's connection to Kantel ended before it was done"
		}
		h.updateFailed.Store(&proto.UpdateFailure{Version: p.Version, Reason: reason, At: time.Now().UnixMilli()})
	}
	return err
}

func toError(err error) *proto.Error {
	pe := protoError(err)
	// A start that let go of the sandbox's memory before it failed says so (FeatureStartMemoryDropped).
	var dropped *proto.MemoryDroppedError
	if errors.As(err, &dropped) && !pe.MemoryDropped {
		out := *pe
		out.MemoryDropped = true
		return &out
	}
	// A stop that failed with the machine down says what it left.
	var stopped *proto.StoppedError
	if errors.As(err, &stopped) {
		out := *pe
		out.Left = proto.LeftStopped
		if stopped.Memory {
			out.Left = proto.LeftPaused
		}
		return &out
	}
	return pe
}

func protoError(err error) *proto.Error {
	var pe *proto.Error
	if errors.As(err, &pe) {
		return pe
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return &proto.Error{Code: proto.ErrTimeout, Message: err.Error()}
	}
	return &proto.Error{Code: proto.ErrInternal, Message: err.Error()}
}

// call does a call and answers it. made, from toMake, is called once what it makes is made, or won't be. o, from
// beginOpening, is the stream it opens, if it opens one.
func (s *session) call(ctx context.Context, m proto.Message, update Updater, made func(), o *opening) {
	if m.Method == proto.MethodTemplateBuild {
		s.host.templateBuilds.Add(1)
		defer s.host.templateBuilds.Add(-1)
	}
	var result any
	var err error
	// A command with Kantel's ID runs past this session: a detached one the host runs itself runs on its own context
	// (startDetached), and a foreground one runs on to its own end, its result kept for the next session (runCommand).
	// So neither is ended by the connection going. A stop runs on for a while (stopGrace): one cut off half-way would
	// leave its VM paused, or stopped cold for a pause the cancel refused, where it can stop as asked, and the stop
	// Kantel sends again once the host is back answers that (#737).
	callCtx := ctx
	if keptExec(m.Method, m.Params) {
		callCtx = context.WithoutCancel(ctx)
	} else if m.Method == proto.MethodStop {
		var cancel context.CancelFunc
		callCtx, cancel = outliving(ctx, stopGrace)
		defer cancel()
	}
	// start, when set, begins what follows the answer (a file stream's transfer), so nothing of it comes before it.
	var start func()
	switch m.Method {
	case proto.MethodPortOpen:
		// The stream outlives the call, so it runs on the session's context.
		result, err = s.openPort(ctx, o, m.Params)
	case proto.MethodFileOpen:
		// As a port's, the stream outlives the call: it runs on the session's context.
		result, start, err = s.openFile(ctx, o, m.Params)
	case proto.MethodHostUpdate:
		var p proto.UpdateParams
		if err = json.Unmarshal(m.Params, &p); err == nil {
			if update == nil {
				err = &proto.Error{Code: proto.ErrUnsupported, Message: "this host doesn't update itself"}
			} else {
				err = s.host.gatewayUpdate(ctx, p, update)
			}
		}
		result = map[string]bool{"ok": err == nil}
	default:
		result, err = s.host.Call(callCtx, m.Method, m.Params, s.progress(ctx, m.ID))
	}
	made()
	s.answer(ctx, m, replyOf(result, err))
	if start != nil {
		start()
	}
}

// openPort connects a stream the control plane named to a port of a sandbox; binary frames carry it both ways.
func (s *session) openPort(ctx context.Context, o *opening, raw json.RawMessage) (any, error) {
	defer o.cancel()
	defer s.endOpening(o)
	var p proto.PortParams
	if err := json.Unmarshal(raw, &p); err != nil || p.Stream == 0 || p.Port <= 0 || p.Port > 65535 {
		return nil, invalid("bad port.open")
	}
	dialCtx, cancel := context.WithTimeout(o.ctx, 15*time.Second)
	defer cancel()
	conn, err := s.host.DialPort(dialCtx, p.SandboxID, p.Port)
	if err != nil {
		return nil, err
	}
	st := s.addStream(p.Stream, conn)
	if !s.endOpening(o) {
		s.endStream(st)
		return nil, errOpeningGivenUp
	}
	go func() {
		frame := streamFrame(p.Stream, 32*1024)
		buf := frame[streamFrameHead:]
		var sent int64
		for {
			n, err := conn.Read(buf)
			// Closed by Kantel, and only written out now: nothing more goes back on it.
			if s.stream(p.Stream) != st {
				if err != nil {
					break
				}
				continue
			}
			if n > 0 {
				// Waited for with the bytes in hand, so the port's end isn't held back once all of it is sent.
				if p.Acks && !st.roomFor(sent) {
					break
				}
				if s.sendFrame(ctx, frame[:streamFrameHead+n]) != nil {
					break
				}
				sent += int64(n)
			}
			if err != nil {
				break
			}
		}
		if s.endStream(st) {
			_ = s.send(ctx, proto.Message{Type: "stream.close", Stream: p.Stream, Reason: "closed by the sandbox"})
		}
	}()
	return map[string]bool{"ok": true}, nil
}

func (s *session) binary(frame []byte) {
	if len(frame) < 4 {
		return
	}
	s.queueFrame(binary.BigEndian.Uint32(frame), frame[4:])
}
