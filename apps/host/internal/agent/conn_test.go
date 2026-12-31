package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// The control plane's refusals of a host's credential stop the daemon; any other close is retried.
func TestRevokedClose(t *testing.T) {
	for code, want := range map[websocket.StatusCode]bool{
		4003:                            true, // the gateway's own close for a wrong or revoked credential
		4401:                            true, // an upgrade refused as 401
		4403:                            true, // an upgrade refused as 403
		4404:                            false,
		4502:                            false,
		websocket.StatusGoingAway:       false,
		websocket.StatusInternalError:   false,
		websocket.StatusNormalClosure:   false,
		websocket.StatusPolicyViolation: false,
	} {
		err := fmt.Errorf("read: %w", websocket.CloseError{Code: code, Reason: "why"})
		if _, got := revokedClose(err); got != want {
			t.Errorf("close %d: revoked %v, want %v", code, got, want)
		}
	}
	if _, got := revokedClose(errors.New("connection reset")); got {
		t.Error("a dropped connection isn't a revocation")
	}
}

// Gateway-driven updates (a welcome's version and host.update) stage the same file, so they run one at a time, and one
// that fails lets the next go ahead.
func TestGatewayUpdatesRunOneAtATime(t *testing.T) {
	h := &Host{log: slog.New(slog.DiscardHandler)}
	var running, most atomic.Int32
	update := func(ctx context.Context, p proto.UpdateParams) error {
		now := running.Add(1)
		defer running.Add(-1)
		for {
			seen := most.Load()
			if now <= seen || most.CompareAndSwap(seen, now) {
				break
			}
		}
		time.Sleep(5 * time.Millisecond)
		if p.Version == "bad" {
			return errors.New("the download didn't check out")
		}
		return nil
	}
	var wg sync.WaitGroup
	errs := make(chan error, 8)
	for i := range 8 {
		version := "1.2.3"
		if i%2 == 0 {
			version = "bad"
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			errs <- h.gatewayUpdate(context.Background(), proto.UpdateParams{Version: version}, update)
		}()
	}
	wg.Wait()
	close(errs)
	failed := 0
	for err := range errs {
		if err != nil {
			failed++
		}
	}
	if most.Load() != 1 {
		t.Fatalf("%d updates ran at once, want 1", most.Load())
	}
	if failed != 4 {
		t.Fatalf("%d updates failed, want 4: a failed one must still let the others run", failed)
	}
}

// An update's failure goes out with the host's capacity until another update begins, so it is told however long after
// Kantel stopped waiting for the answer.
func TestAFailedUpdateIsReportedUntilTheNext(t *testing.T) {
	h := &Host{tiers: map[string]Tier{}, log: slog.New(slog.DiscardHandler)}
	ask := func(ctx context.Context, err error) *proto.UpdateFailure {
		_ = h.gatewayUpdate(ctx, proto.UpdateParams{Version: "0.18.0"}, func(context.Context, proto.UpdateParams) error {
			if h.Capacity().UpdateFailed != nil {
				t.Error("an update under way is still reported failed")
			}
			return err
		})
		return h.Capacity().UpdateFailed
	}
	if h.Capacity().UpdateFailed != nil {
		t.Fatal("a failure before any update")
	}
	if got := ask(context.Background(), errors.New("not built by Kantel")); got == nil || got.Version != "0.18.0" || got.Reason != "not built by Kantel" || got.At == 0 {
		t.Fatalf("reported %+v", got)
	}
	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if got := ask(gone, fmt.Errorf("GET: %w", context.Canceled)); got == nil || !strings.Contains(got.Reason, "connection to Kantel ended") {
		t.Fatalf("reported %+v", got)
	}
	if got := ask(context.Background(), nil); got != nil {
		t.Fatalf("one that worked is reported %+v", got)
	}
}

// A stop's error once the machine is down is sent with what it left; any other says nothing of it.
func TestAStopsErrorSaysWhatItLeft(t *testing.T) {
	full := errors.New("no space left on device")
	for want, err := range map[string]error{
		"":                full,
		proto.LeftStopped: &proto.StoppedError{Err: full},
		proto.LeftPaused:  fmt.Errorf("stop: %w", &proto.StoppedError{Err: full, Memory: true}),
	} {
		got := toError(err)
		if got.Left != want || got.Code != proto.ErrInternal || !strings.Contains(got.Message, full.Error()) {
			t.Errorf("%q: %+v", want, got)
		}
		if raw, _ := json.Marshal(got); strings.Contains(string(raw), `"left"`) != (want != "") {
			t.Errorf("%q: sent %s", want, raw)
		}
	}
}

// A start's error once its tier let go of the sandbox's memory is sent with memoryDropped (FeatureStartMemoryDropped,
// which a host with the microVM tier reports); any other error is sent as before, without it.
func TestAStartsErrorSaysItsMemoryWentOnlyWhenItDid(t *testing.T) {
	refused := &proto.Error{Code: proto.ErrCapacity, Message: "no room"}
	for name, c := range map[string]struct {
		err  error
		want proto.Error
	}{
		"its memory gone":            {&proto.MemoryDroppedError{Err: fmt.Errorf("boot: %w", refused)}, proto.Error{Code: proto.ErrCapacity, Message: "no room", MemoryDropped: true}},
		"a plain error, memory gone": {&proto.MemoryDroppedError{Err: errors.New("no free sandbox addresses")}, proto.Error{Code: proto.ErrInternal, Message: "no free sandbox addresses", MemoryDropped: true}},
		"its memory kept":            {refused, proto.Error{Code: proto.ErrCapacity, Message: "no room"}},
	} {
		got := toError(c.err)
		if *got != c.want {
			t.Fatalf("%s: %+v, want %+v", name, *got, c.want)
		}
		raw, _ := json.Marshal(got)
		if strings.Contains(string(raw), "memoryDropped") != c.want.MemoryDropped {
			t.Fatalf("%s: sent %s", name, raw)
		}
	}
	// The tier's own error is left as it was.
	if refused.MemoryDropped {
		t.Fatal("the tier's error was changed")
	}
	h := newLifecycleHost(t, newLifecycleTier())
	if !slices.Contains(h.makeFacts().Features, proto.FeatureStartMemoryDropped) {
		t.Fatalf("a microVM host doesn't report %s: %v", proto.FeatureStartMemoryDropped, h.makeFacts().Features)
	}
	delete(h.tiers, microvm.Tier)
	h.order = nil
	if slices.Contains(h.makeFacts().Features, proto.FeatureStartMemoryDropped) {
		t.Fatal("a host without the microVM tier reports it")
	}
}

func TestReconnectBackoffReset(t *testing.T) {
	cases := []struct {
		name     string
		elapsed  time.Duration
		welcomed bool
		want     bool
	}{
		{"dial failed quickly", 2 * time.Second, false, false},
		{"dial hung 30s without welcome", 30 * time.Second, false, false},
		{"welcomed but dropped immediately", 2 * time.Second, true, false},
		{"welcomed and stayed up 10s", 10 * time.Second, true, true},
		{"welcomed and stayed up 45s", 45 * time.Second, true, true},
		{"over a minute", 61 * time.Second, false, true},
	}
	for _, tc := range cases {
		if got := reconnectBackoffReset(tc.elapsed, tc.welcomed); got != tc.want {
			t.Errorf("%s: reconnectBackoffReset(%v, %v) = %v, want %v", tc.name, tc.elapsed, tc.welcomed, got, tc.want)
		}
	}
}

// A host whose link drops tries again at any time from reconnectSoonest to 1.5 s after, so a fleet dropped together
// doesn't come back in one half second; and always, as before, once between 1 s and 1.5 s when it isn't back by then.
func TestReconnectsSpreadAFleetWithoutADropHealingLater(t *testing.T) {
	now := time.Now()
	inHalf := 0
	const hosts = 1000
	for range hosts {
		var r reconnects
		at, giveUp := r.next(now, true, true, rand.Int64N)
		after := at.Sub(now)
		if after < reconnectSoonest || after > 1500*time.Millisecond {
			t.Fatalf("tried again after %v", after)
		}
		if after < time.Second {
			// An early try gives way to the backoff's own.
			own, none := r.next(giveUp, false, false, rand.Int64N)
			if d := own.Sub(now); own != giveUp || d < time.Second || d > 1500*time.Millisecond || !none.IsZero() {
				t.Fatalf("the backoff's own try is %v after the drop", d)
			}
			if own, _ := (&reconnects{backoff: 2 * time.Second, due: giveUp}).next(now.Add(after), false, false, rand.Int64N); own != giveUp {
				t.Fatal("refused early, it didn't wait for the backoff's own try")
			}
		} else {
			inHalf++
			if !giveUp.IsZero() {
				t.Fatal("the backoff's own try is cut short")
			}
		}
		// Then the backoff, as it was: 2 s to 3 s.
		at, _ = r.next(now, false, false, rand.Int64N)
		if d := at.Sub(now); d < 2*time.Second || d > 3*time.Second {
			t.Fatalf("the next try is after %v", d)
		}
	}
	if inHalf > hosts*6/10 {
		t.Fatalf("%d of %d hosts tried in the same half second", inHalf, hosts)
	}
}

// An early try that connected and then ended is no longer owed the backoff's own.
func TestReconnectsForgetTheOwnTryOnceConnected(t *testing.T) {
	now := time.Now()
	r := reconnects{backoff: 2 * time.Second, due: now.Add(-time.Second)}
	if at, _ := r.next(now, false, true, func(int64) int64 { return 0 }); at.Sub(now) != 2*time.Second {
		t.Fatalf("tried again after %v", at.Sub(now))
	}
}

// A gateway that takes the connection and never says welcome is given up on, and dialled again as after any lost link: the
// next one, slow but within the deadline, has the host.
func TestAHostNeverWelcomedDialsAgain(t *testing.T) {
	const within = 500 * time.Millisecond
	var dials atomic.Int32
	welcomed, ended := make(chan struct{}), make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := dials.Add(1)
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		if _, _, err := c.Read(r.Context()); err != nil { // the hello
			return
		}
		if n == 1 {
			_, _, _ = c.Read(r.Context()) // nothing more is said, until the host lets go
			close(ended)
			return
		}
		time.Sleep(within / 5)
		raw, _ := json.Marshal(proto.Message{Type: "welcome", Welcome: &proto.Welcome{HostID: "host_a", HeartbeatSeconds: 1}})
		if c.Write(r.Context(), websocket.MessageText, raw) != nil {
			return
		}
		// Its deadline was the welcome's alone: the host beats on past it.
		if _, frame, err := c.Read(r.Context()); err != nil || !strings.Contains(string(frame), `"heartbeat"`) {
			t.Errorf("after its welcome: %s %v", frame, err)
		}
		close(welcomed)
		<-r.Context().Done()
	}))
	defer srv.Close()
	h := hostWith(t, &memoryTier{sandboxes: map[string]proto.SandboxInfo{}})
	h.cfg.ControlPlane, h.cfg.Credential, h.cfg.HostID, h.version, h.welcomeWithin = srv.URL, "khc_test", "host_a", "test", within
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = h.Run(ctx, nil)
	}()
	defer func() {
		cancel()
		<-done
	}()
	for what, reached := range map[string]chan struct{}{"the first connection to end": ended, "a heartbeat on the second": welcomed} {
		select {
		case <-reached:
		case <-time.After(15 * time.Second):
			t.Fatalf("timed out waiting for %s, after %d dials", what, dials.Load())
		}
	}
}
