package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// linked is one connection of a host's to a linkHub.
type linked struct {
	t     *testing.T
	c     *websocket.Conn
	hello proto.Hello
	gone  chan struct{}
}

// linkHub welcomes a host's connections and hands each to the test, in turn.
func linkHub(t *testing.T) (string, <-chan *linked) {
	t.Helper()
	conns := make(chan *linked, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		var m proto.Message
		_, raw, err := c.Read(r.Context())
		if err != nil || json.Unmarshal(raw, &m) != nil || m.Hello == nil {
			return
		}
		welcome, _ := json.Marshal(proto.Message{Type: "welcome", Welcome: &proto.Welcome{HostID: "host_a", HeartbeatSeconds: 60}})
		if c.Write(r.Context(), websocket.MessageText, welcome) != nil {
			return
		}
		l := &linked{t: t, c: c, hello: *m.Hello, gone: make(chan struct{})}
		conns <- l
		select {
		case <-l.gone:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(srv.Close)
	return srv.URL, conns
}

// runLinked runs h's whole link to a linkHub until the test ends.
func runLinked(t *testing.T, h *Host) <-chan *linked {
	t.Helper()
	url, conns := linkHub(t)
	h.cfg.ControlPlane, h.cfg.Credential, h.cfg.HostID, h.version = url, "khc_test", "host_a", "test"
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = h.Run(ctx, nil)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return conns
}

func next(t *testing.T, conns <-chan *linked) *linked {
	t.Helper()
	select {
	case l := <-conns:
		return l
	case <-time.After(20 * time.Second):
		t.Fatal("the host didn't connect")
		return nil
	}
}

func (l *linked) send(m proto.Message, params any) {
	l.t.Helper()
	m.Type = "call"
	m.Params, _ = json.Marshal(params)
	raw, _ := json.Marshal(m)
	if err := l.c.Write(context.Background(), websocket.MessageText, raw); err != nil {
		l.t.Fatal(err)
	}
}

func (l *linked) result() proto.Message {
	l.t.Helper()
	// Long enough for an answer of the most a message holds, with the race detector on a busy machine.
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	for {
		_, raw, err := l.c.Read(ctx)
		if err != nil {
			l.t.Fatal(err)
		}
		var m proto.Message
		if json.Unmarshal(raw, &m) == nil && m.Type == "result" {
			return m
		}
	}
}

// drop ends the connection as a lost link does: no close frame.
func (l *linked) drop() {
	_ = l.c.CloseNow()
	close(l.gone)
}

func waitStarted(t *testing.T, tier *heldTier) {
	t.Helper()
	select {
	case <-tier.started:
	case <-time.After(5 * time.Second):
		t.Fatal("the command never started")
	}
}

var script = proto.ExecParams{SandboxID: "sbx_1", Command: "make"}

func stdoutOf(t *testing.T, m proto.Message) string {
	t.Helper()
	var result proto.ExecResult
	if m.Error != nil || json.Unmarshal(m.Result, &result) != nil {
		t.Fatalf("answered %+v", m)
	}
	return result.Stdout
}

// An operation whose link drops as it runs, or as it is answered, is carried out once: asked again on the next
// connection, it is joined, or answered with what it did.
func TestAnOperationAskedAgainIsAnsweredNotDoneTwice(t *testing.T) {
	tier := linkTier{newHeldTier()}
	h := hostWith(t, tier)
	conns := runLinked(t, h)

	first := next(t, conns)
	run := first.hello.Run
	if run == "" || !slices.Contains(h.makeFacts().Features, proto.FeatureOperations) {
		t.Fatalf("the hello names run %q", run)
	}
	first.send(proto.Message{ID: "c1", Method: proto.MethodExec, OperationID: "op_1"}, script)
	waitStarted(t, tier.heldTier)
	first.drop()

	second := next(t, conns)
	if second.hello.Run != run {
		t.Fatalf("the same kantel-host names run %q, then %q", run, second.hello.Run)
	}
	second.send(proto.Message{ID: "c2", Method: proto.MethodExec, OperationID: "op_1", Run: run}, script)
	tier.release <- proto.ExecResult{Stdout: "built\n"}
	if m := second.result(); m.ID != "c2" || stdoutOf(t, m) != "built\n" {
		t.Fatalf("joined: %+v", m)
	}
	// Its answer may have been lost with the link: asked once more, it is the same.
	second.drop()
	third := next(t, conns)
	third.send(proto.Message{ID: "c3", Method: proto.MethodExec, OperationID: "op_1", Run: run}, script)
	if m := third.result(); m.ID != "c3" || stdoutOf(t, m) != "built\n" {
		t.Fatalf("answered again: %+v", m)
	}
	if n := len(tier.execs); n != 1 {
		t.Fatalf("ran %d times", n)
	}
}

// One that never reached this run of the host is carried out when it is asked again; one first sent to an earlier run
// may have been done by that, and is refused.
func TestAnOperationThisRunNeverSawIsDoneOnlyIfItWasSentToThisRun(t *testing.T) {
	tier := linkTier{newHeldTier()}
	h := hostWith(t, tier)
	l := next(t, runLinked(t, h))

	l.send(proto.Message{ID: "c1", Method: proto.MethodExec, OperationID: "op_1", Run: "an earlier run"}, script)
	if m := l.result(); m.Error == nil || m.Error.Code != proto.ErrUnknownOperation {
		t.Fatalf("sent to an earlier run: %+v", m)
	}
	tier.release <- proto.ExecResult{Stdout: "built\n"}
	l.send(proto.Message{ID: "c2", Method: proto.MethodExec, OperationID: "op_2", Run: l.hello.Run}, script)
	if m := l.result(); stdoutOf(t, m) != "built\n" {
		t.Fatalf("never arrived: %+v", m)
	}
	if n := len(tier.execs); n != 1 {
		t.Fatalf("ran %d times", n)
	}
}

// Without an operation ID (an older control plane) a call ends with its connection, as before.
func TestACallWithoutAnOperationEndsWithItsConnection(t *testing.T) {
	tier := linkTier{newHeldTier()}
	ended := make(chan error, 1)
	l := next(t, runLinked(t, hostWith(t, endingTier{tier, ended})))
	l.send(proto.Message{ID: "c1", Method: proto.MethodExec}, script)
	waitStarted(t, tier.heldTier)
	l.drop()
	select {
	case err := <-ended:
		if err == nil {
			t.Fatal("the command ended well")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the command outlived its connection")
	}
}

type endingTier struct {
	linkTier
	ended chan error
}

func (e endingTier) Exec(ctx context.Context, p proto.ExecParams, out func(string, string)) (proto.ExecResult, error) {
	result, err := e.linkTier.Exec(ctx, p, out)
	e.ended <- err
	return result, err
}

func TestAnOperationNoOneAsksForEndsAfterItsGrace(t *testing.T) {
	var o operations
	op, first, err := o.ask("op_1", "", 20*time.Millisecond)
	if err != nil || !first {
		t.Fatal(first, err)
	}
	o.leave(op)
	// Asked for again within it, it runs on.
	if again, first, err := o.ask("op_1", o.run(), time.Hour); again != op || first || err != nil {
		t.Fatal(first, err)
	}
	select {
	case <-op.ctx.Done():
		t.Fatal("ended while it was asked for")
	case <-time.After(60 * time.Millisecond):
	}
	o.leave(op)
	select {
	case <-op.ctx.Done():
	case <-time.After(5 * time.Second):
		t.Fatal("still running after its grace")
	}
}

// Answers are let go by age and by size, and an operation whose answer has gone is refused, never done again.
func TestAnOperationsAnswerIsKeptAWhile(t *testing.T) {
	var o operations
	end := func(id string, bytes int) *operation {
		op, _, _ := o.ask(id, "", 0)
		o.end(op, proto.Message{Result: make(json.RawMessage, bytes)})
		return op
	}
	big := end("op_big", operationKeepBytes-1)
	small := end("op_small", 2)
	if _, _, err := o.ask("op_big", o.run(), 0); protoError(err).Code != proto.ErrUnknownOperation {
		t.Fatalf("past the bytes kept: %v", err)
	}
	if again, first, err := o.ask("op_small", o.run(), 0); again != small || first || err != nil {
		t.Fatalf("the newest answer went: %v", err)
	}
	o.mu.Lock()
	small.ended = time.Now().Add(-operationKeep - time.Second)
	big.ended = time.Now().Add(-operationForget - time.Second)
	o.mu.Unlock()
	if _, _, err := o.ask("op_small", o.run(), 0); protoError(err).Code != proto.ErrUnknownOperation {
		t.Fatalf("past the time kept: %v", err)
	}
	if o.kept != 0 || len(o.byID) != 1 {
		t.Fatalf("%d bytes and %d operations kept", o.kept, len(o.byID))
	}
}

// Letting answers go picks up where it left off, however many operations are remembered without theirs.
func TestAnswersLetGoAreNotLookedAtAgain(t *testing.T) {
	var o operations
	for _, id := range []string{"op_1", "op_2", "op_3"} {
		op, _, _ := o.ask(id, "", 0)
		o.end(op, proto.Message{Result: json.RawMessage("{}")})
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.ended[0].ended = time.Now().Add(-operationKeep - time.Second)
	o.ended[1].ended = time.Now().Add(-operationKeep - time.Second)
	o.pruneLocked(time.Now())
	if o.gone != 2 || !o.ended[1].gone || o.ended[2].gone {
		t.Fatalf("%d let go", o.gone)
	}
	o.ended[0].ended = time.Now().Add(-operationForget - time.Second)
	o.pruneLocked(time.Now())
	if o.gone != 1 || len(o.ended) != 2 || o.byID["op_1"] != nil {
		t.Fatalf("%d let go of %d", o.gone, len(o.ended))
	}
}
