package microvm

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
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
		c, err := g.join(context.Background(), "sbx_src", func(c *capture, begin func()) error {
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
		_, err := g.join(context.Background(), "sbx_src", func(*capture, func()) error { <-fail; return refused }, nil)
		errs <- err
	})
	close(fail)
	for range 2 {
		if err := <-errs; !errors.Is(err, refused) {
			t.Fatalf("a fork of it: %v", err)
		}
	}
	c, err := g.join(context.Background(), "sbx_src", func(*capture, func()) error { return nil }, nil)
	if err != nil || c.forks != 1 {
		t.Fatalf("the next fork: %v, %d", err, c.forks)
	}
}

// A fork given up on while its capture is taken leaves it to the others, and it still goes with the last.
func TestAForkGivenUpOnLeavesItsCapture(t *testing.T) {
	var g captures
	take := make(chan struct{})
	gone := make(chan *capture, 1)
	drop := func(c *capture) { gone <- c }
	kept := make(chan *capture, 1)
	joining(t, &g, "sbx_src", 1, func() {
		c, _ := g.join(context.Background(), "sbx_src", func(*capture, func()) error { <-take; return nil }, drop)
		kept <- c
	})
	ctx, cancel := context.WithCancel(context.Background())
	gaveUp := make(chan error, 1)
	joining(t, &g, "sbx_src", 1, func() {
		_, err := g.join(ctx, "sbx_src", nil, drop)
		gaveUp <- err
	})
	cancel()
	if err := <-gaveUp; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	close(take)
	c := <-kept
	g.leave(c, drop)
	select {
	case got := <-gone:
		if got != c {
			t.Fatal("another's went")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("it never went")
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
