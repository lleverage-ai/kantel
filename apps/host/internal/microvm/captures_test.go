package microvm

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// joining starts n forks of id and waits until each has joined a capture or is taking one.
func joining(t *testing.T, g *captures, id string, n int, join func()) {
	t.Helper()
	count := func() int {
		g.mu.Lock()
		defer g.mu.Unlock()
		if c := g.open[id]; c != nil {
			return c.forks
		}
		return 0
	}
	before := count()
	for range n {
		go join()
	}
	deadline := time.Now().Add(5 * time.Second)
	for count() != before+n {
		if time.Now().After(deadline) {
			t.Fatalf("%d joined, want %d more than %d", count(), n, before)
		}
		time.Sleep(time.Millisecond)
	}
}

// Forks asked for until a source is paused are made from the one snapshot, which goes with the last of them; those asked
// for while it is paused share the next.
func TestForksAskedForTogetherShareACapture(t *testing.T) {
	var g captures
	var mu sync.Mutex
	taken, gone := []*capture{}, []*capture{}
	paused, resume := make(chan struct{}), make(chan struct{})
	ready := make(chan struct{})
	// As Manager.capture does: the source's lock is waited for with the capture still open.
	var source sync.Mutex
	made := make(chan *capture, 16)
	fork := func() {
		c, err := g.join(context.Background(), "sbx_src", func(_ context.Context, c *capture, begin func()) error {
			source.Lock()
			defer source.Unlock()
			<-ready
			begin()
			paused <- struct{}{}
			<-resume
			mu.Lock()
			taken = append(taken, c)
			mu.Unlock()
			return nil
		}, nil)
		if err != nil {
			t.Error(err)
		}
		made <- c
	}
	joining(t, &g, "sbx_src", 3, fork)
	ready <- struct{}{}
	<-paused
	// The source is paused: these are of what it is after.
	joining(t, &g, "sbx_src", 2, fork)
	resume <- struct{}{}
	ready <- struct{}{}
	<-paused
	resume <- struct{}{}

	left := func(c *capture) {
		mu.Lock()
		gone = append(gone, c)
		mu.Unlock()
	}
	by := map[*capture]int{}
	for range 5 {
		by[<-made]++
	}
	if len(taken) != 2 || by[taken[0]] != 3 || by[taken[1]] != 2 || taken[0].forks != 3 || taken[1].forks != 2 {
		t.Fatalf("taken %d times, for %v", len(taken), by)
	}
	for i := range 3 {
		if len(gone) != 0 {
			t.Fatalf("gone with %d forks of it still being made", 3-i)
		}
		g.leave(taken[0], left)
	}
	if len(gone) != 1 || gone[0] != taken[0] {
		t.Fatalf("the last fork made, gone: %v", gone)
	}
}

// A capture that couldn't be taken fails every fork that waited for it, and none after.
func TestAFailedCaptureFailsItsForks(t *testing.T) {
	var g captures
	refused := errors.New("no room")
	fail := make(chan struct{})
	errs := make(chan error, 2)
	joining(t, &g, "sbx_src", 2, func() {
		_, err := g.join(context.Background(), "sbx_src", func(context.Context, *capture, func()) error { <-fail; return refused }, nil)
		errs <- err
	})
	close(fail)
	for range 2 {
		if err := <-errs; !errors.Is(err, refused) {
			t.Fatalf("a fork of it: %v", err)
		}
	}
	c, err := g.join(context.Background(), "sbx_src", func(context.Context, *capture, func()) error { return nil }, nil)
	if err != nil || c.forks != 1 {
		t.Fatalf("the next fork: %v, %d", err, c.forks)
	}
}

// forkOf is a fork's part in a capture as Manager.Fork has it, up to its create: join, under a context of its own.
type forkOf struct {
	cancel context.CancelFunc
	c      *capture
	err    error
	done   chan struct{}
}

func forking(t *testing.T, g *captures, take func(context.Context, *capture, func()) error, gone func(*capture)) *forkOf {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	f := &forkOf{cancel: cancel, done: make(chan struct{})}
	joining(t, g, "sbx_src", 1, func() {
		f.c, f.err = g.join(ctx, "sbx_src", take, gone)
		close(f.done)
	})
	return f
}

func (f *forkOf) wait(t *testing.T) error {
	t.Helper()
	select {
	case <-f.done:
		return f.err
	case <-time.After(5 * time.Second):
		t.Fatal("the fork still waits")
		return nil
	}
}

// A fork given up on, the one that asked for the capture first or any other, leaves it to the rest: it is taken all the
// same, and goes with the last of them.
func TestAForkGivenUpOnLeavesItsCapture(t *testing.T) {
	for quits := range 3 {
		var g captures
		proceed := make(chan struct{})
		gone := make(chan *capture, 3)
		drop := func(c *capture) { gone <- c }
		// Its source is busy until all three have joined.
		var source sync.Mutex
		source.Lock()
		take := func(ctx context.Context, _ *capture, begin func()) error {
			source.Lock()
			defer source.Unlock()
			begin()
			select {
			case <-proceed:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		var forks []*forkOf
		for range 3 {
			forks = append(forks, forking(t, &g, take, drop))
		}
		source.Unlock()
		forks[quits].cancel()
		if err := forks[quits].wait(t); !errors.Is(err, context.Canceled) {
			t.Fatalf("fork %d, given up on: %v", quits, err)
		}
		close(proceed)
		for i, f := range forks {
			if i == quits {
				continue
			}
			if err := f.wait(t); err != nil {
				t.Fatalf("fork %d, with fork %d given up on: %v", i, quits, err)
			}
			if len(gone) != 0 {
				t.Fatal("gone with a fork of it still being made")
			}
		}
		for i, f := range forks {
			if i != quits {
				g.leave(f.c, drop)
			}
		}
		if len(gone) != 1 {
			t.Fatalf("gone %d times", len(gone))
		}
	}
}

// Once every fork is given up on, so is the capture. The last of them answers only when it has ended (its source runs
// again by then), and a fork asked for meanwhile takes one of its own.
func TestACaptureNoForkWaitsForIsGivenUpOn(t *testing.T) {
	for name, taken := range map[string]bool{"cut short": false, "taken all the same": true} {
		t.Run(name, func(t *testing.T) {
			var g captures
			gone := make(chan *capture, 2)
			drop := func(c *capture) { gone <- c }
			cancelled, finish := make(chan struct{}), make(chan struct{})
			take := func(ctx context.Context, _ *capture, _ func()) error {
				<-ctx.Done()
				close(cancelled)
				<-finish
				if taken {
					return nil
				}
				return ctx.Err()
			}
			first, second := forking(t, &g, take, drop), forking(t, &g, nil, drop)
			first.cancel()
			if err := first.wait(t); !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			select {
			case <-cancelled:
				t.Fatal("given up on with a fork still waiting for it")
			case <-time.After(20 * time.Millisecond):
			}
			second.cancel()
			<-cancelled
			select {
			case <-second.done:
				t.Fatal("the last fork answered with its capture still under way")
			case <-time.After(20 * time.Millisecond):
			}
			next, err := g.join(context.Background(), "sbx_src", func(context.Context, *capture, func()) error { return nil }, drop)
			if err != nil || next.forks != 1 {
				t.Fatalf("a fork asked for meanwhile: %v", err)
			}
			close(finish)
			if err := second.wait(t); !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			if want := map[bool]int{false: 0, true: 1}[taken]; len(gone) != want {
				t.Fatalf("gone %d times, want %d", len(gone), want)
			}
		})
	}
}

// Forks made from one capture map one memory file: it is kept, and counted once, until its snapshot and every fork's
// machine have let go of it.
func TestForksShareSpooledMemory(t *testing.T) {
	root := t.TempDir()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	sp := newSpool(filepath.Join(root, "spool"), 2<<20, log)
	m := &Manager{cfg: Config{Root: root}, spool: sp, log: log, sandboxes: map[string]*sandbox{}}
	mem := spoolFile(t, sp, 1<<20)
	sp.hold(mem)
	exits := []func(){}
	for _, id := range []string{"sbx_a", "sbx_b"} {
		s := &sandbox{dir: filepath.Join(root, "sandboxes", id)}
		s.meta.ID = id
		machine, exit := fakeMachine(t, s.vmDir(), nil)
		s.machine = machine
		m.sandboxes[id] = s
		m.keepMapped(id, mem)
		exits = append(exits, exit)
	}
	kept := func(when string) {
		t.Helper()
		time.Sleep(100 * time.Millisecond)
		if _, err := os.Stat(mem); err != nil || used(sp) != 1<<20 {
			t.Fatalf("%s: %v, %d bytes counted", when, err, used(sp))
		}
	}
	sp.letGo(mem)
	kept("once the snapshot went")
	exits[0]()
	kept("once one fork exited")
	exits[1]()
	deadline := time.Now().Add(10 * time.Second)
	for used(sp) != 0 {
		if time.Now().After(deadline) {
			t.Fatal("never given back once both had exited")
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := os.Stat(mem); !os.IsNotExist(err) {
		t.Fatalf("still there: %v", err)
	}
}

// As a restarted daemon finds forks that map one file, some may exit before it watches them: the file is kept for the
// rest.
func TestForksFoundAgainKeepTheirMemoryWhileOneExits(t *testing.T) {
	root := t.TempDir()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	sp := newSpool(filepath.Join(root, "spool"), 1<<30, log)
	m := &Manager{cfg: Config{Root: root}, spool: sp, log: log}
	gone, exit := fakeMachine(t, filepath.Join(root, "gone"), nil)
	exit()
	<-gone.Done()
	stays, exitLast := fakeMachine(t, filepath.Join(root, "stays"), nil)
	// Enough of them, often enough, for a watch of one gone to run before the last is held, were it started first.
	found := append(slices.Repeat([]*fc.Machine{gone}, 100), stays)
	var files []string
	for range 200 {
		mem := spoolFile(t, sp, 4096)
		files = append(files, mem)
		m.holdUntilExit(mem, found...)
	}
	time.Sleep(50 * time.Millisecond)
	for _, mem := range files {
		if _, err := os.Stat(mem); err != nil {
			t.Fatalf("it went with a fork still there: %v", err)
		}
	}
	if used(sp) != 200*4096 {
		t.Fatalf("%d bytes counted, want each file once", used(sp))
	}
	exitLast()
	deadline := time.Now().Add(10 * time.Second)
	for used(sp) != 0 {
		if time.Now().After(deadline) {
			t.Fatalf("%d bytes still counted once all had exited", used(sp))
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// A fork asked for of its source as it ran isn't made from the snapshot of an earlier stop.
func TestALiveForkOfAStoppedSourceIsRefused(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}, sandboxes: map[string]*sandbox{}}
	s := &sandbox{dir: t.TempDir()}
	s.meta.ID, s.meta.State = "sbx_src", proto.StateStopped
	m.sandboxes["sbx_src"] = s
	if err := os.MkdirAll(m.snapshotDir("snap_old"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(m.snapshotDir("snap_old"), "meta.json"), []byte(`{"id":"snap_old","sandboxId":"sbx_src","kind":"auto"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	_, err := m.Fork(context.Background(), proto.ForkParams{SandboxID: "sbx_src", NewID: "sbx_new", SnapshotID: "snap_new", Live: true})
	var pe *proto.Error
	if !errors.As(err, &pe) || pe.Code != proto.ErrConflict || !strings.Contains(pe.Message, "stopped before") {
		t.Fatalf("answered %v", err)
	}
	if len(m.captures.open) != 0 || m.latestSnapshot("sbx_src") != "snap_old" {
		t.Fatalf("left %d captures, and its snapshot %q", len(m.captures.open), m.latestSnapshot("sbx_src"))
	}
}

// What a fork asks of its source before it joins a capture waits for none under way: it would miss the next.
func TestABusySourceAnswersItsForks(t *testing.T) {
	m := &Manager{sandboxes: map[string]*sandbox{}}
	s := &sandbox{dir: t.TempDir()}
	s.meta.ID, s.meta.Egress = "sbx_src", &proto.Egress{Mode: "none", Revision: 3}
	m.sandboxes["sbx_src"] = s
	if err := m.writeMeta(s); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	answered := make(chan *proto.Egress, 1)
	go func() {
		if !m.Has("sbx_src") || m.Has("sbx_other") {
			t.Error("it has the wrong ones")
		}
		e, err := m.EgressOf("sbx_src")
		if err != nil {
			t.Error(err)
		}
		answered <- e
	}()
	select {
	case e := <-answered:
		if e == nil || e.Revision != 3 {
			t.Fatalf("its egress: %+v", e)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("it waited for what is being done to the sandbox")
	}
}
