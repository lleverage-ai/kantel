package guest

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"
)

// The host's configuration of its guest (its identity, its Git signing, and the scripts that change its env file and its
// certificates, ExecRequest.Configures) is applied a piece at a time, each whole before the next. The host sends one only
// once it has done with the last or given up on it, which it can't say where its connection went with a pause or a fork,
// while the last goes on in the guest's memory. So each that comes ends those before it, waits until they have ended, and
// is then the last to write.
type configuration struct {
	mu sync.Mutex
	// end ends the latest to come, and done is closed once it has: the one before it has then too.
	end  context.CancelFunc
	done chan struct{}
}

// identityWaits is how long an identity waits for what it ended: a command is killed, and a file is small. One that is
// still at it then is stuck, and the boot fails rather than have it write over the identity later.
var identityWaits = 20 * time.Second

// configuresQuery is how a command's request says ExecRequest.Configures: seen before its body is read.
const configuresQuery = "configures"

var errConfiguring = errors.New("an earlier change of the sandbox's configuration is still being written")

// take is a piece's turn, from the moment it comes: ctx ends once a later one does. wait waits for those before it, and
// ended has to be called whether or not that succeeds.
func (c *configuration) take(ctx context.Context) (_ context.Context, wait func(context.Context) error, ended func()) {
	ctx, end := context.WithCancel(ctx)
	done := make(chan struct{})
	c.mu.Lock()
	before, endBefore := c.done, c.end
	c.done, c.end = done, end
	c.mu.Unlock()
	if endBefore != nil {
		endBefore()
	}
	wait = func(limited context.Context) error {
		if before != nil {
			select {
			case <-before:
			case <-limited.Done():
				return errConfiguring
			}
		}
		return ctx.Err()
	}
	ended = func() {
		end()
		if before == nil {
			close(done)
			return
		}
		// One that gave up waiting leaves the next to wait for what it was waiting for.
		go func() {
			<-before
			close(done)
		}()
	}
	return ctx, wait, ended
}

// configures is a handler of a piece of the host's configuration, which takes its turn as its request comes.
func (s *Server) configures(limit time.Duration, handle http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, wait, ended := s.configuration.take(r.Context())
		defer ended()
		limited := ctx
		if limit > 0 {
			var cancel context.CancelFunc
			limited, cancel = context.WithTimeout(ctx, limit)
			defer cancel()
		}
		if err := wait(limited); err != nil {
			fail(w, http.StatusServiceUnavailable, err)
			return
		}
		handle(w, r.WithContext(ctx))
	}
}
