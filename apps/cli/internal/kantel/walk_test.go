package kantel

import (
	"context"
	"errors"
	"slices"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// A walk's visits run in a synctest bubble, so one that never ends fails as a deadlock, and sleeps take no time.

// Every item is visited once, those added as a visit goes on too, and the walk ends when the last adds none.
func TestWalkLimitedEnds(t *testing.T) {
	for _, limit := range []int{1, 2, 8} {
		synctest.Test(t, func(t *testing.T) {
			var mu sync.Mutex
			var visited []int
			// 1 adds 2 and 3, each adds two more, and so on to 31: a binary tree.
			err := walkLimited(t.Context(), 1, limit, func(_ context.Context, item int, add func(...int)) error {
				if item < 16 {
					add(2 * item)
					time.Sleep(time.Duration(item) * time.Millisecond)
					add(2*item + 1)
				}
				add()
				mu.Lock()
				defer mu.Unlock()
				visited = append(visited, item)
				return nil
			})
			if err != nil {
				t.Fatal(err)
			}
			slices.Sort(visited)
			eq(t, "visits", len(visited), 31)
			for i, item := range visited {
				eq(t, "item", item, i+1)
			}
		})
	}
}

// An item added is visited while the visit that added it goes on.
func TestWalkLimitedVisitsMeanwhile(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		second := make(chan struct{})
		if err := walkLimited(t.Context(), 1, 2, func(_ context.Context, item int, add func(...int)) error {
			if item == 2 {
				close(second)
				return nil
			}
			add(2)
			<-second
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	})
}

// The first error stops it: the visits under way are cancelled, and nothing queued is visited.
func TestWalkLimitedStopsOnTheFirstError(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		broken := errors.New("broken")
		var mu sync.Mutex
		var visited []int
		err := walkLimited(t.Context(), 0, 2, func(ctx context.Context, item int, add func(...int)) error {
			mu.Lock()
			visited = append(visited, item)
			mu.Unlock()
			switch item {
			case 0:
				add(1, 2, 3, 4)
				return nil
			case 1:
				time.Sleep(time.Second)
				return broken
			}
			<-ctx.Done()
			add(5)
			return ctx.Err()
		})
		eq(t, "error", err, broken)
		slices.Sort(visited)
		eq(t, "visits", len(visited), 3)
		eq(t, "the last visited", visited[len(visited)-1], 2)
	})
}

// A cancelled context stops it, whether or not the visits notice; one cancelled before it began visits nothing.
func TestWalkLimitedStopsOnACancelledContext(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx, cancel := context.WithCancel(t.Context())
		visits := 0
		err := walkLimited(ctx, 1, 1, func(_ context.Context, item int, add func(...int)) error {
			visits++
			if visits == 3 {
				cancel()
			}
			add(item + 1)
			return nil
		})
		eq(t, "error", err, context.Canceled)
		eq(t, "visits", visits, 3)

		err = walkLimited(ctx, 1, 4, func(context.Context, int, func(...int)) error {
			t.Error("visited after it was cancelled")
			return nil
		})
		eq(t, "error", err, context.Canceled)
	})
}

// Never more than limit at once, and as many as that where there are.
func TestWalkLimitedKeepsToItsLimit(t *testing.T) {
	for _, limit := range []int{1, 3, 8} {
		synctest.Test(t, func(t *testing.T) {
			var mu sync.Mutex
			active, most := 0, 0
			if err := walkLimited(t.Context(), 0, limit, func(_ context.Context, item int, add func(...int)) error {
				mu.Lock()
				active++
				most = max(most, active)
				mu.Unlock()
				if item == 0 {
					for i := range 40 {
						add(i + 1)
					}
				}
				time.Sleep(time.Millisecond)
				mu.Lock()
				active--
				mu.Unlock()
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			eq(t, "most at once", most, limit)
		})
	}
}
