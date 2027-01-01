package agent

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Operations are the control plane's calls that change something, each named by it (proto.Message.OperationID,
// FeatureOperations). One runs once however often it is asked for: it outlives the connection it came on, and its
// answer is kept a while, so a control plane whose connection to the host dropped asks again on the next one and is
// answered with what the first ask did, or joins it while it still runs.
//
// What is kept is in memory, so it is this run of kantel-host's (Hello.Run). A call asked again names the run it was
// first sent to: an operation this run doesn't know, first sent to it, never arrived and is carried out now; one sent to
// an earlier run may have been done by that one, so it is refused (proto.ErrUnknownOperation) rather than done twice.

const (
	// operationGrace is how long an operation runs on with no connection asking for it: as long as the slowest
	// ordinary one (a disk's copy) takes to finish as asked, but not for good.
	operationGrace = 10 * time.Minute
	// operationKeep is how long an ended operation's answer is kept. The control plane asks again within seconds of the
	// host's return, and takes a silent connection as lost within a minute.
	operationKeep = 3 * time.Minute
	// operationKeepBytes bounds the answers kept together; past it the oldest go first.
	operationKeepBytes = 64 << 20
	// operationForget is how long an operation is remembered as done once its answer has gone, so it is refused rather
	// than done again.
	operationForget = 30 * time.Minute
)

// operation is one call by its operation ID, running or ended.
type operation struct {
	id     string
	ctx    context.Context
	cancel context.CancelFunc
	// done is closed once it has ended and reply is set.
	done  chan struct{}
	reply proto.Message
	// asking is how many connections wait for it now; with none it is ended after grace (0: never).
	asking int
	grace  time.Duration
	timer  *time.Timer
	ended  time.Time
	// gone: its answer was let go, to keep within operationKeep and operationKeepBytes.
	gone bool
}

func (o *operation) size() int { return len(o.reply.Result) }

type operations struct {
	mu    sync.Mutex
	runID string
	byID  map[string]*operation
	// ended are the ended ones, oldest first, and kept the bytes of the answers they hold.
	ended []*operation
	kept  int
	// gone is how many of ended, from the oldest, have had their answers let go.
	gone int
}

// run names this run of kantel-host, for as long as the process lasts.
func (o *operations) run() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.runLocked()
}

func (o *operations) runLocked() string {
	if o.runID == "" {
		raw := make([]byte, 12)
		_, _ = rand.Read(raw)
		o.runID = hex.EncodeToString(raw)
	}
	return o.runID
}

// ask is a connection asking for operation id: the one known (first false, to wait for), or a new one the caller carries
// out (first true). sentTo is the run it was first sent to, empty the first time. The caller lets go of it with leave.
func (o *operations) ask(id, sentTo string, grace time.Duration) (op *operation, first bool, err error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.pruneLocked(time.Now())
	if known := o.byID[id]; known != nil {
		if known.gone {
			return nil, false, unknownOperation("its answer is no longer kept")
		}
		known.asking++
		if known.timer != nil {
			known.timer.Stop()
			known.timer = nil
		}
		return known, false, nil
	}
	if sentTo != "" && sentTo != o.runLocked() {
		return nil, false, unknownOperation("kantel-host restarted since it was first asked for")
	}
	ctx, cancel := context.WithCancel(context.Background())
	op = &operation{id: id, ctx: ctx, cancel: cancel, done: make(chan struct{}), asking: 1, grace: grace}
	if o.byID == nil {
		o.byID = map[string]*operation{}
	}
	o.byID[id] = op
	return op, true, nil
}

func unknownOperation(why string) error {
	return &proto.Error{Code: proto.ErrUnknownOperation, Message: "whether the call was carried out isn't known: " + why}
}

// leave is a connection that no longer waits for op: with none left, one still running has its grace to end in.
func (o *operations) leave(op *operation) {
	o.mu.Lock()
	defer o.mu.Unlock()
	op.asking--
	if op.asking > 0 || !op.ended.IsZero() || op.grace <= 0 {
		return
	}
	op.timer = time.AfterFunc(op.grace, op.cancel)
}

// end records op's answer, for whoever waits for it now and asks for it later.
func (o *operations) end(op *operation, reply proto.Message) {
	o.mu.Lock()
	defer o.mu.Unlock()
	op.reply, op.ended = reply, time.Now()
	if op.timer != nil {
		op.timer.Stop()
		op.timer = nil
	}
	op.cancel()
	close(op.done)
	o.ended = append(o.ended, op)
	o.kept += op.size()
	o.pruneLocked(op.ended)
}

// pruneLocked lets go of answers past operationKeep, or past operationKeepBytes together (oldest first, never the
// newest), and forgets operations operationForget after they ended.
func (o *operations) pruneLocked(now time.Time) {
	for ; o.gone < len(o.ended); o.gone++ {
		op := o.ended[o.gone]
		if now.Sub(op.ended) <= operationKeep && (o.kept <= operationKeepBytes || o.gone == len(o.ended)-1) {
			break
		}
		o.kept -= op.size()
		// Whoever waits for it now has its own copy of the answer (session.operation reads it under the lock).
		op.reply, op.gone = proto.Message{}, true
	}
	forget := 0
	for forget < len(o.ended) && now.Sub(o.ended[forget].ended) > operationForget {
		delete(o.byID, o.ended[forget].id)
		o.ended[forget] = nil
		forget++
	}
	o.ended = o.ended[forget:]
	o.gone -= forget
}

// answer is op's reply once it has ended.
func (o *operations) answer(op *operation) proto.Message {
	o.mu.Lock()
	defer o.mu.Unlock()
	if op.gone {
		return proto.Message{Error: toError(unknownOperation("its answer is no longer kept"))}
	}
	return op.reply
}

// operable is whether a call can be an operation: not a stream's opening, which is its connection's own, nor the
// host's update, which ends the process.
func operable(m proto.Message) bool {
	switch m.Method {
	case proto.MethodPortOpen, proto.MethodFileOpen, proto.MethodHostUpdate:
		return false
	}
	return m.OperationID != ""
}

// graceOf is how long an operation runs on with no connection asking for it. A stop keeps stopGrace, which holds its
// sandbox no longer than the control plane waits to send it again, and a command with an ID ends at its own limit or a
// kill, as it does without an operation (keptExec).
func graceOf(m proto.Message) time.Duration {
	switch {
	case keptExec(m.Method, m.Params):
		return 0
	case m.Method == proto.MethodStop:
		return stopGrace
	}
	return operationGrace
}

// operation answers a call that is an operation. It is registered as its message is read, in turn with the
// connection's others, so one read on an earlier connection is known by the time a later one asks for it again.
func (s *session) operation(ctx context.Context, m proto.Message) {
	h := s.host
	op, first, err := h.operations.ask(m.OperationID, m.Run, graceOf(m))
	if err != nil {
		go s.answer(ctx, m, proto.Message{Error: toError(err)})
		return
	}
	if first {
		made := h.toMake(m)
		go func() {
			if m.Method == proto.MethodTemplateBuild {
				h.templateBuilds.Add(1)
				defer h.templateBuilds.Add(-1)
			}
			result, err := h.Call(op.ctx, m.Method, m.Params, s.progress(ctx, m.ID))
			made()
			h.operations.end(op, replyOf(result, err))
		}()
	}
	go func() {
		defer h.operations.leave(op)
		select {
		case <-op.done:
			s.answer(ctx, m, h.operations.answer(op))
		case <-ctx.Done():
		}
	}()
}

func replyOf(result any, err error) proto.Message {
	if err != nil {
		return proto.Message{Error: toError(err)}
	}
	var reply proto.Message
	reply.Result, _ = json.Marshal(result)
	return reply
}

// answer sends reply as m's result, or says it is too large to send.
func (s *session) answer(ctx context.Context, m, reply proto.Message) {
	reply.Type, reply.ID = "result", m.ID
	err := s.send(ctx, reply)
	if errors.Is(err, errMessageTooLarge) {
		s.host.log.Warn("an answer was too large to send", "method", m.Method, "bytes", len(reply.Result))
		refusal := &proto.Error{Code: proto.ErrInvalid, Message: "the answer is too large to send in one message"}
		err = s.send(ctx, proto.Message{Type: reply.Type, ID: reply.ID, Error: refusal})
	}
	if err != nil {
		s.host.log.Warn("couldn't answer a call", "method", m.Method, "error", err)
	}
}

// progress sends a call's events (a streamed command's output) on the connection it came on, while that lasts.
func (s *session) progress(ctx context.Context, call string) func(proto.Event) {
	return func(e proto.Event) {
		if ctx.Err() != nil {
			return
		}
		e.At = time.Now().UnixMilli()
		_ = s.send(ctx, proto.Message{Type: "event", Call: call, Event: &e})
	}
}
