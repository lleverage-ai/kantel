package kantel

import (
	"context"
	"sync"
)

// walkLimited calls visit for start and for each item a visit adds, in the order added and up to limit at once, and
// returns once every visit is done. A visit may add items as it goes: each is visited as soon as there is room, before
// that visit is over. The first error, or a cancelled ctx while items are left, stops it: no more are visited, the
// context the others were given is cancelled, and it is what is returned.
func walkLimited[T any](ctx context.Context, start T, limit int, visit func(ctx context.Context, item T, add func(...T)) error) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var (
		mu      sync.Mutex
		changed = sync.NewCond(&mu)
		queue   = []T{start}
		active  int
		failure error
	)
	// Each of these is called with mu held.
	fail := func(err error) {
		if failure == nil {
			failure = err
			cancel()
			changed.Broadcast()
		}
	}
	// next waits for an item: there is none once the walk has failed, or the queue is empty with no visit left to add to it.
	next := func() (item T, ok bool) {
		for failure == nil && len(queue) == 0 && active > 0 {
			changed.Wait()
		}
		if failure != nil || len(queue) == 0 {
			return item, false
		}
		if err := ctx.Err(); err != nil {
			fail(err)
			return item, false
		}
		item, queue = queue[0], queue[1:]
		return item, true
	}
	add := func(items ...T) {
		mu.Lock()
		defer mu.Unlock()
		if len(items) > 0 {
			queue = append(queue, items...)
			changed.Broadcast()
		}
	}
	var wg sync.WaitGroup
	for range limit {
		wg.Go(func() {
			mu.Lock()
			defer mu.Unlock()
			for {
				item, ok := next()
				if !ok {
					return
				}
				active++
				mu.Unlock()
				err := visit(ctx, item, add)
				mu.Lock()
				active--
				if err != nil {
					fail(err)
				} else if active == 0 {
					changed.Broadcast()
				}
			}
		})
	}
	wg.Wait()
	return failure
}
