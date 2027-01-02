package agent

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net"
	"os"
	"slices"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// A connection's one reader takes every frame Kantel sends: calls, and the bytes of every open port and file. It never
// writes to a stream itself, as one whose sandbox takes nothing would hold up every other call on the host. Each stream
// has a queue and a writer of its own (stream), whose stream.acks say how much of it the sandbox has taken. A Kantel
// that heeds them (FeaturePortAcks) sends no more than the queues hold, so the reader never waits; for one from before,
// it waits only for a full queue that is being emptied.

const (
	// streamQueueBytes is how much a stream may have waiting before the reader holds back. A frame is taken whole while
	// less waits, however big it is (an HTTP request to a port comes as one, of up to 32 MiB).
	streamQueueBytes = 8 << 20
	// connectionQueueBytes is that for all of a connection's streams together.
	connectionQueueBytes = 64 << 20
	// frameOverhead is what a queued frame counts beyond its bytes, so empty and tiny ones aren't free.
	frameOverhead = 64
	// streamWriteBytes is the most written at once, and the most small frames are joined into.
	streamWriteBytes = 64 << 10
	// portAckIdleBytes is how much a sandbox may have taken unacked once nothing waits for it: less than Kantel lets
	// every port have on its way whatever the others do (PORT_LEAST_BYTES), so none waits for an ack that doesn't come.
	portAckIdleBytes = 16 << 10
)

var (
	// streamStall is how long a stream that takes nothing may hold up the reader once the queues are full. It counts
	// from when it last took any, so one stalled for longer by then is ended at once. Longer than a machine is paused for
	// a snapshot, or a busy host may leave a healthy sandbox waiting.
	streamStall = 5 * time.Second
	// streamWriteWait is how long a stream's bytes may wait with the sandbox taking none before the stream is ended.
	streamWriteWait = 2 * time.Minute
	// streamDrainWait is that once Kantel has closed the stream: what it sent before is still written.
	streamDrainWait = 10 * time.Second
)

// stream is one end of a port or file stream on this host, as Kantel's frames for it are written to conn.
type stream struct {
	id   uint32
	conn net.Conn
	wake chan struct{}
	// done is closed once the stream is over here: nothing more is written, or read from conn for Kantel.
	done chan struct{}

	// The rest is under the session's mu.
	queue  [][]byte
	queued int
	// ending: the empty frame came, and conn's input ends once the queue is written; draining: Kantel closed the
	// stream, and conn closes then.
	ending, draining, over bool
	// writing ends the stream when the write under way has waited too long.
	writing *time.Timer
	// tookAt is when conn last took any of it, or it last had nothing waiting.
	tookAt time.Time

	// acked is how much of what the host sent on a port stream Kantel's reader has taken (stream.ack), and more is
	// signalled on each (PortParams.Acks).
	acked atomic.Int64
	more  chan struct{}
}

// writeCheck is how often a port's write says how much of it was taken, so how late its progress may be seen.
func writeCheck() time.Duration { return min(streamStall/4, 250*time.Millisecond) }

func signal(c chan struct{}) {
	select {
	case c <- struct{}{}:
	default:
	}
}

// opening is a stream Kantel has asked for, from when its call is read until it is open or has failed. Its call is done
// beside the connection's other messages, so Kantel's stream.close may come before it is open: Kantel has given up on
// it, and nobody would ever read what it gives.
type opening struct {
	id uint32
	// ctx ends once Kantel has given up on it, or the session is over.
	ctx    context.Context
	cancel context.CancelFunc
}

var errOpeningGivenUp = &proto.Error{Code: proto.ErrUnavailable, Message: "Kantel gave up on the stream before it was open"}

// beginOpening is the stream that call m opens; nil for any other call. Called as m is read, in turn with the
// connection's other messages, so a stream.close read after it always finds it.
func (s *session) beginOpening(ctx context.Context, m proto.Message) *opening {
	if m.Method != proto.MethodPortOpen && m.Method != proto.MethodFileOpen {
		return nil
	}
	var p struct {
		Stream uint32 `json:"stream"`
	}
	// Params that can't be read are refused as it is opened.
	_ = json.Unmarshal(m.Params, &p)
	o := &opening{id: p.Stream}
	o.ctx, o.cancel = context.WithCancel(ctx)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.openings == nil {
		s.openings = map[uint32]*opening{}
	}
	s.openings[o.id] = o
	return o
}

// endOpening ends o, its stream open (added to the session's before this, so a stream.close finds the one or the other)
// or failed. It says whether Kantel still waits for it.
func (s *session) endOpening(o *opening) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.openings[o.id] == o {
		delete(s.openings, o.id)
	}
	return o.ctx.Err() == nil
}

// addStream registers conn as stream id, in place of any other, and starts its writer.
func (s *session) addStream(id uint32, conn net.Conn) *stream {
	st := &stream{id: id, conn: conn, wake: make(chan struct{}, 1), done: make(chan struct{}), more: make(chan struct{}, 1), tookAt: time.Now()}
	s.mu.Lock()
	old := s.streams[id]
	if s.streams == nil {
		s.streams = map[uint32]*stream{}
	}
	s.streams[id] = st
	if s.live == nil {
		s.live = map[*stream]struct{}{}
	}
	s.live[st] = struct{}{}
	if s.space == nil {
		s.space = make(chan struct{}, 1)
	}
	s.mu.Unlock()
	if old != nil {
		s.endStream(old)
	}
	go s.writeStream(st)
	return st
}

func (s *session) stream(id uint32) *stream {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.streams[id]
}

// endStream ends st at once: what waits is dropped and conn closed. It says whether st was still the session's (Kantel
// hasn't closed it, nor another taken its place), so its end is news to Kantel.
func (s *session) endStream(st *stream) bool {
	s.mu.Lock()
	current := s.streams[st.id] == st
	if current {
		delete(s.streams, st.id)
	}
	over := st.over
	if !over {
		st.over = true
		delete(s.live, st)
		s.queued -= st.queued
		st.queue, st.queued = nil, 0
		close(st.done)
	}
	s.mu.Unlock()
	if !over {
		st.conn.Close()
		signal(s.space)
	}
	return current
}

func (s *session) endStreams() {
	s.mu.Lock()
	live := slices.Collect(maps.Keys(s.live))
	s.mu.Unlock()
	for _, st := range live {
		s.endStream(st)
	}
}

// closeStream is Kantel closing a stream. One still being opened is given up on. A file's is aborted. A port gets what
// was sent before the close, as it did when each frame was written as it was read.
func (s *session) closeStream(id uint32) {
	s.mu.Lock()
	st, o := s.streams[id], s.openings[id]
	if st == nil && o != nil {
		o.cancel()
	}
	s.mu.Unlock()
	if st == nil {
		return
	}
	if _, file := st.conn.(*fileConn); file {
		s.endStream(st)
		return
	}
	s.mu.Lock()
	if s.streams[id] == st {
		delete(s.streams, id)
	}
	st.draining = true
	if st.writing != nil {
		st.writing.Reset(max(0, st.waitLocked()))
	}
	s.mu.Unlock()
	signal(st.wake)
}

// giveUp ends a stream whose sandbox takes no more of what it is sent, and tells Kantel unless it closed it itself.
func (s *session) giveUp(st *stream, why string) {
	if !s.endStream(st) {
		return
	}
	if _, file := st.conn.(*fileConn); file {
		why = fileStreamReason(0, &proto.Error{Code: proto.ErrUnavailable, Message: why})
	}
	// Not waited for: the session's reader may be the caller.
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		_ = s.send(ctx, proto.Message{Type: "stream.close", Stream: st.id, Reason: why})
	}()
}

// queueFrame queues a frame for its stream, for the session's reader. With the stream's queue, or the connection's,
// full it waits while that empties, and ends the stream that fills it once that has stalled.
func (s *session) queueFrame(id uint32, payload []byte) {
	for {
		s.mu.Lock()
		st := s.streams[id]
		if st == nil || st.ending {
			s.mu.Unlock()
			return
		}
		full := st
		switch {
		case len(payload) == 0:
			st.ending = true
			full = nil
		case st.queued >= streamQueueBytes:
		case s.queued >= connectionQueueBytes:
			for other := range s.live {
				if other.queued > full.queued {
					full = other
				}
			}
		default:
			if st.queued == 0 {
				st.tookAt = time.Now()
			}
			size := len(payload)
			// Joined to the last where both are small, unless that is the one being written, so tiny ones cost no more.
			if last := len(st.queue) - 1; last > 0 && len(st.queue[last])+size <= streamWriteBytes {
				st.queue[last] = append(st.queue[last], payload...)
			} else {
				st.queue = append(st.queue, payload)
				size += frameOverhead
			}
			st.queued += size
			s.queued += size
			full = nil
		}
		if full == nil {
			s.mu.Unlock()
			signal(st.wake)
			return
		}
		// What it took may be seen only at its write's next check.
		left := streamStall + writeCheck() - time.Since(full.lastTookLocked())
		s.mu.Unlock()
		if left <= 0 {
			s.host.log.Warn("ending a stream that has filled its queue and stalled", "stream", full.id)
			s.giveUp(full, "the sandbox stopped taking what it was sent")
			continue
		}
		timer := time.NewTimer(left)
		select {
		case <-s.space:
		case <-timer.C:
		}
		timer.Stop()
	}
}

// lastTookLocked is when the sandbox last took any of what st was sent. A file's is as its tier reads it, which a write
// to its pipe doesn't show until all of it is.
func (st *stream) lastTookLocked() time.Time {
	if fc, ok := st.conn.(*fileConn); ok {
		if at := time.UnixMilli(fc.readAt.Load()); at.After(st.tookAt) {
			return at
		}
	}
	return st.tookAt
}

// waitLocked is how much longer st's write under way may wait for the sandbox to take any of it.
func (st *stream) waitLocked() time.Duration {
	wait := streamWriteWait
	if st.draining {
		wait = streamDrainWait
	}
	return wait - time.Since(st.lastTookLocked())
}

// checkWrite ends st once its write under way has waited too long, or looks again when it will have.
func (s *session) checkWrite(st *stream) {
	s.mu.Lock()
	if st.writing == nil {
		s.mu.Unlock()
		return
	}
	left := st.waitLocked()
	if left > 0 {
		st.writing.Reset(left)
	}
	s.mu.Unlock()
	if left <= 0 {
		s.giveUp(st, "the sandbox took nothing it was sent for too long")
	}
}

// writeStream is st's writer.
func (s *session) writeStream(st *stream) {
	inputEnded := false
	// written is how much of the oldest frame waiting has been.
	written := 0
	// taken is how much the sandbox has taken in all, and acked how much of that Kantel has been told.
	var taken, acked int64
	ack := func(owed int64) {
		if taken-acked >= owed {
			acked = taken
			_ = s.send(context.Background(), proto.Message{Type: "stream.ack", Stream: st.id, Acked: acked})
		}
	}
	for {
		s.mu.Lock()
		if st.over {
			s.mu.Unlock()
			return
		}
		if len(st.queue) == 0 {
			ended, draining := st.ending, st.draining
			s.mu.Unlock()
			if draining {
				ack(1)
				s.endStream(st)
				return
			}
			ack(portAckIdleBytes)
			if ended && !inputEnded {
				inputEnded = true
				if c, ok := st.conn.(interface{ CloseWrite() error }); ok {
					_ = c.CloseWrite()
				}
			}
			select {
			case <-st.wake:
			case <-st.done:
				return
			}
			continue
		}
		frame := st.queue[0]
		part := frame[written:min(len(frame), written+streamWriteBytes)]
		// Watched rather than given a write deadline alone: a file's pipe has none.
		st.writing = time.AfterFunc(st.waitLocked(), func() { s.checkWrite(st) })
		s.mu.Unlock()

		// Returns in time to say how much of the part was taken, where conn can (a port's): a slow sandbox isn't a stalled one.
		_ = st.conn.SetWriteDeadline(time.Now().Add(writeCheck()))
		n, err := st.conn.Write(part)
		if errors.Is(err, os.ErrDeadlineExceeded) {
			err = nil
		} else if n < len(part) && err != nil {
			n = len(part)
		}

		s.mu.Lock()
		st.writing.Stop()
		st.writing = nil
		if n > 0 {
			st.tookAt = time.Now()
		}
		written += n
		if !st.over && written == len(frame) {
			// Charged whole until now: a part of it keeps all of it in memory.
			written = 0
			st.queue[0] = nil
			st.queue = st.queue[1:]
			st.queued -= len(frame) + frameOverhead
			s.queued -= len(frame) + frameOverhead
		}
		s.mu.Unlock()
		signal(s.space)
		taken += int64(n)
		ack(proto.FileStreamAckBytes)
		// A file write whose tier gave up on its input still owns its stream: its transfer reports how it went.
		var input *errFileInput
		if err != nil && !errors.As(err, &input) {
			s.giveUp(st, "closed by the sandbox")
			return
		}
	}
}

// ack is Kantel's stream.ack: its reader has taken n bytes of what the host sent on st in all.
func (st *stream) ack(n int64) {
	if fc, ok := st.conn.(*fileConn); ok {
		fc.ack(n)
		return
	}
	for {
		cur := st.acked.Load()
		if n <= cur || st.acked.CompareAndSwap(cur, n) {
			break
		}
	}
	signal(st.more)
}

// roomFor waits until Kantel's reader has taken all but FileStreamWindowBytes of the sent bytes; false once st is over.
func (st *stream) roomFor(sent int64) bool {
	for sent-st.acked.Load() >= proto.FileStreamWindowBytes {
		select {
		case <-st.more:
		case <-st.done:
			return false
		}
	}
	return true
}
