package microvm

import (
	"context"
	"maps"
	"sync"
)

// captures is the live forks of each running source that share one snapshot of it. Taking one pauses the source while its
// memory is written, a second or more for a few GiB, so forks asked for together are made from the same one: the first
// has it taken, and any asked for until the source is paused (or while an earlier one's pause is waited for) are made from
// it too. One asked for later takes its own, so a fork never has less of its source than when it was asked for.
type captures struct {
	mu   sync.Mutex
	open map[string]*capture // by source (or the fork, where none is shared): the one a fork asked for now joins
}

// capture is a source as its forks are made from it: a snapshot of its own that goes with the last of them, or, of a
// stopped source, its newest one.
type capture struct {
	id     string             // what it is open by
	cancel context.CancelFunc // gives up taking it
	done   chan struct{}      // closed once it is taken, or couldn't be
	err    error
	// from is the snapshot. own is a live capture's, which nothing else uses; spooled is its memory's file in the spool,
	// "" where that went to the disk.
	from, spooled string
	own           bool
	// live is whether the source ran as it was taken.
	live bool
	// source is the source's record then.
	source meta
	// timings are the live snapshot's steps, and ms all of it.
	timings timings
	ms      float64

	// forks is how many were to be made from it as it was taken, and left how many of those aren't done (captures.mu).
	forks, left int
}

// join answers the capture of source id a fork asked for now is made from, once it is taken: a new one, with take, or
// the one already open. take calls begin when no more can join, at the latest as it returns. Its context is no fork's
// own: it ends only once every fork of the capture has been given up on (leave). The caller leaves the capture once its
// fork is made or has failed, but not after an error here.
func (g *captures) join(ctx context.Context, id string, take func(ctx context.Context, c *capture, begin func()) error, gone func(*capture)) (*capture, error) {
	g.mu.Lock()
	c := g.open[id]
	if c == nil {
		taking, cancel := context.WithCancel(context.WithoutCancel(ctx))
		c = &capture{id: id, cancel: cancel, done: make(chan struct{})}
		if g.open == nil {
			g.open = map[string]*capture{}
		}
		g.open[id] = c
		go func() {
			defer cancel()
			begin := func() {
				g.mu.Lock()
				defer g.mu.Unlock()
				g.shut(c)
			}
			c.err = take(taking, c, begin)
			begin()
			close(c.done)
		}()
	}
	c.forks++
	c.left++
	g.mu.Unlock()
	select {
	case <-c.done:
		return c, c.err
	case <-ctx.Done():
		g.leave(c, gone)
		return nil, ctx.Err()
	}
}

// shut lets no more forks join c. Called with g.mu held.
func (g *captures) shut(c *capture) {
	if g.open[c.id] == c {
		delete(g.open, c.id)
	}
}

// leave ends one fork's part in a capture; the last calls gone. One still being taken is given up on with its last fork,
// which waits for it to end: its source is paused no longer, and what was taken all the same goes.
func (g *captures) leave(c *capture, gone func(*capture)) {
	g.mu.Lock()
	c.left--
	last := c.left == 0
	if last {
		g.shut(c)
	}
	g.mu.Unlock()
	if !last {
		return
	}
	c.cancel()
	<-c.done
	if c.err == nil {
		gone(c)
	}
}

// steps are a capture's timings, for one of its forks to add its own to.
func (c *capture) steps() timings {
	t := timings{}
	maps.Copy(t, c.timings)
	return t
}
