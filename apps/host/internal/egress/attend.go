package egress

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// bodyWait is how long the far end may take none of a request that is being sent to it. A server may be slow to begin on
// a body (it queues it, say), so it is several times the minute common servers allow. One that takes any of it, however
// slowly, has as long again. So has a sandbox that has closed its side of the connection, to take any of its answer.
const bodyWait = 5 * time.Minute

// lookEvery is how often a request under way is looked at (attended.look).
const lookEvery = 5 * time.Second

// attended is a request the proxy passes on, whose ctx ends as nobody is left at one of its ends: its sandbox's
// connection has gone, or, until its answer begins, the far end has taken none of what waits to be sent to it for
// Proxy.bodyWait. Both are asked of the kernel now and then, beside the bytes: a write waiting for the far end sees
// neither, nor does it say when only part of it has gone. How long the sandbox takes over a body, or either end over
// what comes after the answer has begun, has no limit, but for a sandbox that has closed its side: it may be waiting for
// its answer, as a client that says it has sent all it will, or have gone, and only that it takes some tells the two
// apart. It has Proxy.bodyWait too.
type attended struct {
	ctx    context.Context
	cancel context.CancelCauseFunc
	client net.Conn
	wait   time.Duration
	every  time.Duration

	mu    sync.Mutex
	timer *time.Timer
	// server is the connection the request goes out on, until its answer begins; acked is how much the far end had taken
	// of what was sent on it when that last changed, or nothing waited, at moved.
	server net.Conn
	acked  uint64
	moved  time.Time
	// taken is how much of its answer a sandbox that has closed its side had taken when that last changed, or it closed it,
	// at takenAt: zero while its side is open.
	taken   uint64
	takenAt time.Time
	// left says the far end closed that connection with the answer not begun.
	left  bool
	ended bool
	// putIdle says the transport returned the upstream connection to its idle pool (request sent and response read in full).
	putIdle atomic.Bool
}

// attend watches a request from client until end.
func (p *Proxy) attend(ctx context.Context, client net.Conn) *attended {
	a := &attended{client: client, wait: p.bodyWait, every: p.lookEvery}
	a.ctx, a.cancel = context.WithCancelCause(ctx)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.timer = time.AfterFunc(a.every, a.look)
	return a
}

// roundTrip is tr's, with the connection it sends req on watched until the answer begins.
func (a *attended) roundTrip(tr http.RoundTripper, req *http.Request) (*http.Response, error) {
	res, err := tr.RoundTrip(req.WithContext(httptrace.WithClientTrace(a.ctx, &httptrace.ClientTrace{
		GotConn: func(got httptrace.GotConnInfo) { a.sending(got.Conn) },
		PutIdleConn: func(err error) {
			if err == nil {
				a.putIdle.Store(true)
			}
		},
	})))
	a.answered()
	return res, a.why(err)
}

// sending says the request goes out on server from now.
func (a *attended) sending(server net.Conn) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.server, a.acked, a.moved = server, 0, time.Now()
}

// answered says the answer has begun, or won't.
func (a *attended) answered() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.server = nil
}

// why is err, or why the request was ended if it was.
func (a *attended) why(err error) error {
	a.mu.Lock()
	left := a.left
	a.mu.Unlock()
	switch {
	case err == nil:
		return nil
	case a.ctx.Err() != nil:
		return context.Cause(a.ctx)
	case left && errors.Is(err, os.ErrDeadlineExceeded):
		// The read of the body that look ended.
		return io.ErrUnexpectedEOF
	}
	return err
}

// unwatch leaves the request to go on by itself.
func (a *attended) unwatch() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.ended = true
	a.timer.Stop()
}

// end is the request's: nothing of it goes on.
func (a *attended) end() {
	a.unwatch()
	a.cancel(nil)
}

// upload is a request's body as its sandbox sends it. Closing it leaves what is unread for the connection's owner, where
// a body of net/http's reads itself to the end: giving up on a request would wait for the sandbox to send the rest. A
// transport may read on after its request was answered, so its reads and drop's never meet, and it has none after them.
type upload struct {
	mu            sync.Mutex
	body          io.Reader
	conn          net.Conn
	wait          time.Duration
	contentLength int64
	read          int64
	eof           bool
	dropped       bool
}

func (u *upload) Read(b []byte) (int, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.dropped {
		return 0, io.ErrUnexpectedEOF
	}
	n, err := u.body.Read(b)
	u.read += int64(n)
	if err == io.EOF {
		u.eof = true
	}
	return n, err
}

func (u *upload) Close() error { return nil }

// sent says whether the transport has already read the whole request body.
func (u *upload) sent() bool {
	if u == nil {
		return true
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.eof || (u.contentLength >= 0 && u.read == u.contentLength)
}

// finish reads what is left of the body, for nobody, within wait. ended says the body finished cleanly on the
// sandbox's side; sent says the transport read all of it before finish ran (nothing was left to discard).
func (u *upload) finish() (ended, sent bool) {
	if u == nil {
		return true, true
	}
	// A read of the transport's under way ends by it too.
	_ = u.conn.SetReadDeadline(time.Now().Add(u.wait))
	u.mu.Lock()
	defer u.mu.Unlock()
	alreadySent := u.eof || (u.contentLength >= 0 && u.read == u.contentLength)
	u.dropped = true
	left, err := io.Copy(io.Discard, u.body)
	return err == nil, err == nil && alreadySent && left == 0
}

// takeUpload has req's body be an upload, before anything reads it, so finish can wait for its end once the request has
// been answered in full: what is left is read and dropped, as closing on a sandbox that is still sending could lose it
// the answer, and another request on the connection begins after it.
func takeUpload(req *http.Request, conn net.Conn, wait time.Duration) *upload {
	if req.Body == nil || req.Body == http.NoBody {
		return nil
	}
	u := &upload{body: req.Body, conn: conn, wait: wait, contentLength: req.ContentLength}
	req.Body = u
	return u
}

// closeWrite says to conn's other end that nothing more comes, where conn can.
func closeWrite(conn net.Conn) {
	if c, ok := conn.(interface{ CloseWrite() error }); ok {
		_ = c.CloseWrite()
	}
}

func (a *attended) look() {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.ended {
		return
	}
	if stopped, gone := ending(a.client); gone {
		a.cancel(context.Canceled)
		return
	} else if stopped {
		// What can't be asked (not a TCP connection) says itself when it has gone.
		if taken, _, ok := sent(a.client); !ok || a.takenAt.IsZero() || taken != a.taken {
			a.taken, a.takenAt = taken, time.Now()
		} else if time.Since(a.takenAt) >= a.wait {
			a.cancel(context.Canceled)
			// A write of its answer may be waiting for it.
			_ = a.client.SetWriteDeadline(time.Unix(1, 0))
			return
		}
	}
	if a.server != nil && closed(a.server) {
		// Its transport may be waiting for more of the body from the sandbox, for nobody: that ends, and it sees to the rest.
		a.left = true
		_ = a.client.SetReadDeadline(time.Unix(1, 0))
	} else if a.server != nil {
		// What can't be asked (not a TCP connection) is left to go on.
		if acked, waiting, ok := sent(a.server); !ok || !waiting || acked != a.acked {
			a.acked, a.moved = acked, time.Now()
		} else if time.Since(a.moved) >= a.wait {
			a.cancel(os.ErrDeadlineExceeded)
			return
		}
	}
	a.timer.Reset(a.every)
}

// control runs ask on conn's socket, or that of the connection it is made over (TLS). One with none is asked nothing;
// one closed here already is net.ErrClosed.
func control(conn net.Conn, ask func(fd int)) error {
	for {
		if c, ok := conn.(syscall.Conn); ok {
			raw, err := c.SyscallConn()
			if err != nil {
				return err
			}
			return raw.Control(func(fd uintptr) { ask(int(fd)) })
		}
		over, ok := conn.(interface{ NetConn() net.Conn })
		if !ok {
			return nil
		}
		conn = over.NetConn()
	}
}

// closed is whether conn is closed, or its other end has closed it or stopped sending, though what that sent before may be
// unread.
func closed(conn net.Conn) bool {
	stopped, gone := ending(conn)
	return stopped || gone
}

// ending is whether conn's other end has stopped sending, and may still read, and whether the connection has gone: it is
// closed here, or broken, or closed both ways.
func ending(conn net.Conn) (stopped, gone bool) {
	var events int16
	err := control(conn, func(fd int) {
		fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLRDHUP}}
		if _, err := unix.Poll(fds, 0); err == nil {
			events = fds[0].Revents
		}
	})
	return events&unix.POLLRDHUP != 0, errors.Is(err, net.ErrClosed) || events&(unix.POLLHUP|unix.POLLERR) != 0
}

// sent is how many bytes conn's other end has acknowledged, and whether any wait for it to; ok is false where that
// can't be told.
func sent(conn net.Conn) (acked uint64, waiting, ok bool) {
	_ = control(conn, func(fd int) {
		info, err := unix.GetsockoptTCPInfo(fd, unix.IPPROTO_TCP, unix.TCP_INFO)
		if err != nil {
			return
		}
		queued, err := unix.IoctlGetInt(fd, unix.SIOCOUTQ)
		if err != nil {
			return
		}
		acked, waiting, ok = info.Bytes_acked, queued > 0, true
	})
	return acked, waiting, ok
}
