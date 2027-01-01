package guest

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// configured is a guest whose signing key and identity are written to one file, as the real ones both write Git's
// configuration, and whose writes of a key named slow wait until they are let go.
type configured struct {
	t      *testing.T
	path   string
	client *Client
	server *Server
	// began has one for each slow write as it begins, and go_ lets each go.
	began, go_ chan struct{}
	mu         sync.Mutex
	wrote      []string
}

func newConfigured(t *testing.T) *configured {
	t.Helper()
	c := &configured{t: t, path: filepath.Join(t.TempDir(), "signing"), began: make(chan struct{}, 9), go_: make(chan struct{})}
	write := func(cfg *GitSigningConfig) error {
		name := ""
		if cfg != nil {
			name = cfg.KeyID
		}
		if name == "slow" {
			c.began <- struct{}{}
			<-c.go_
		}
		c.mu.Lock()
		defer c.mu.Unlock()
		c.wrote = append(c.wrote, name)
		return os.WriteFile(c.path, []byte(name), 0o644)
	}
	c.server = &Server{sign: write, identify: func(id *Identity) error { return write(id.GitSigning) }}
	c.client = clientFor(t, c.server.Handler())
	t.Cleanup(func() { close(c.go_) })
	return c
}

// abandoned sends work, and gives up on it once it has begun, as a host that cuts it off does.
func (c *configured) abandoned(work func(context.Context) error, began func()) {
	c.t.Helper()
	ctx, cut := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = work(ctx) }()
	began()
	cut()
	<-done
}

func (c *configured) is(want string) {
	c.t.Helper()
	if got, _ := os.ReadFile(c.path); string(got) != want {
		c.t.Fatalf("the guest has %q (wrote %q), not %q", got, c.wrote, want)
	}
}

func key(name string) *GitSigningConfig { return &GitSigningConfig{Format: "ssh", KeyID: name} }

// What the host gave up on as the guest was writing it never lands over what it sends next, a newer key or an identity (a
// fork's own, a resume's, or one that clears it): that waits, and is the last to write. One given up on before its turn
// writes nothing.
func TestAnAbandonedChangeNeverLandsOverALaterOne(t *testing.T) {
	for name, later := range map[string]struct {
		send func(*Client) error
		want string
	}{
		"a newer key":             {func(c *Client) error { return c.SetSigning(context.Background(), key("newer")) }, "newer"},
		"an identity of its own":  {func(c *Client) error { return c.SetIdentity(context.Background(), Identity{GitSigning: key("fork's")}) }, "fork's"},
		"an identity with no key": {func(c *Client) error { return c.SetIdentity(context.Background(), Identity{}) }, ""},
	} {
		c := newConfigured(t)
		c.abandoned(func(ctx context.Context) error { return c.client.SetSigning(ctx, key("slow")) }, func() { <-c.began })
		// This one comes while that is written, and is given up on too.
		c.abandoned(func(ctx context.Context) error { return c.client.SetSigning(ctx, key("between")) }, func() { time.Sleep(20 * time.Millisecond) })
		answer := make(chan error, 1)
		go func() { answer <- later.send(c.client) }()
		select {
		case err := <-answer:
			t.Fatalf("%s: done beside what it follows: %v", name, err)
		case <-time.After(50 * time.Millisecond):
		}
		c.go_ <- struct{}{}
		if err := <-answer; err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		c.is(later.want)
		time.Sleep(20 * time.Millisecond)
		c.is(later.want)
		if len(c.wrote) != 2 {
			t.Errorf("%s: wrote %q", name, c.wrote)
		}
	}
}

// A script that changes the configuration is killed by the next change, which waits until it and what it ran have gone; a
// command of anyone else's goes on.
func TestALaterChangeEndsAScript(t *testing.T) {
	c := newConfigured(t)
	dir := t.TempDir()
	script := func(name string, configures bool) ExecRequest {
		began, late := filepath.Join(dir, name), c.path
		if !configures {
			late = filepath.Join(dir, "late")
		}
		// What it runs writes it, not the shell itself.
		return ExecRequest{Argv: []string{"/bin/sh", "-c", "touch " + began + "; sh -c 'sleep 0.5; printf late > " + late + "'; true"}, Cwd: dir, Configures: configures}
	}
	started := func(name string) func() {
		return func() {
			for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
				if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
					return
				}
			}
			t.Fatal(name + " never began")
		}
	}
	other := make(chan error, 1)
	go func() { _, err := c.client.Exec(context.Background(), script("other", false)); other <- err }()
	started("other")()

	// Its connection still stands as the identity comes, as one a fork caught does until the guest sees it has gone.
	cut := make(chan ExecResult, 1)
	go func() { res, _ := c.client.Exec(context.Background(), script("script", true)); cut <- res }()
	started("script")()
	if err := c.client.SetIdentity(context.Background(), Identity{GitSigning: key("fork's")}); err != nil {
		t.Fatal(err)
	}
	c.is("fork's")
	<-cut
	if err := <-other; err != nil {
		t.Fatalf("a command of someone else's: %v", err)
	}
	time.Sleep(600 * time.Millisecond)
	c.is("fork's")
	if got, _ := os.ReadFile(filepath.Join(dir, "late")); string(got) != "late" {
		t.Fatal("a command of someone else's was ended")
	}
}

// An identity doesn't wait for ever for a change that never ends: its boot fails.
func TestAnIdentityWaitsSoLongForAChangeThatNeverEnds(t *testing.T) {
	defer func(d time.Duration) { identityWaits = d }(identityWaits)
	identityWaits = 50 * time.Millisecond
	c := newConfigured(t)
	c.abandoned(func(ctx context.Context) error { return c.client.SetSigning(ctx, key("slow")) }, func() { <-c.began })
	if err := c.client.SetIdentity(context.Background(), Identity{GitSigning: key("fork's")}); StatusOf(err) != 503 {
		t.Fatalf("an identity beside a change that goes on: %v", err)
	}
	// And the next still waits for it, though the one in between has gone.
	answer := make(chan error, 1)
	go func() { answer <- c.client.SetSigning(context.Background(), key("newer")) }()
	time.Sleep(30 * time.Millisecond)
	c.go_ <- struct{}{}
	if err := <-answer; err != nil {
		t.Fatal(err)
	}
	c.is("newer")
}
