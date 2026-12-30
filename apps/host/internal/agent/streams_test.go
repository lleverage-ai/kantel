package agent

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// portTier is a streamTier whose sandbox's ports are pipes the test holds the other end of, and whose commands answer
// at once.
type portTier struct {
	*streamTier
	ports chan net.Conn
}

func (f *portTier) DialPort(context.Context, string, int) (net.Conn, error) {
	here, there := net.Pipe()
	f.ports <- there
	return here, nil
}

func (f *portTier) Exec(context.Context, proto.ExecParams, func(string, string)) (proto.ExecResult, error) {
	return proto.ExecResult{Stdout: "hi\n"}, nil
}

func portSession(t *testing.T) (*session, *controlPlane, *portTier) {
	t.Helper()
	tier := &portTier{newStreamTier(map[string][]byte{}), make(chan net.Conn, 4)}
	s, cp := connectSession(t, streamHost(t, tier))
	t.Cleanup(s.endStreams)
	return s, cp, tier
}

func (c *controlPlane) call(id, method string, params any) {
	c.t.Helper()
	raw, _ := json.Marshal(params)
	c.send(proto.Message{Type: "call", ID: id, Method: method, Params: raw})
}

func (f *portTier) opened(t *testing.T, c *controlPlane, p proto.PortParams) net.Conn {
	t.Helper()
	p.SandboxID, p.Port = "sbx_one", 80
	c.call("open", proto.MethodPortOpen, p)
	if m := c.result("open"); m.Error != nil {
		t.Fatal(m.Error)
	}
	conn := <-f.ports
	t.Cleanup(func() { conn.Close() })
	return conn
}

// shorten makes a wait short for a test.
func shorten(t *testing.T, wait *time.Duration, to time.Duration) {
	t.Helper()
	was := *wait
	*wait = to
	t.Cleanup(func() { *wait = was })
}

// command runs a command and answers how long it took, taking whatever else the host sends meanwhile.
func (c *controlPlane) command(seen func(proto.Message)) time.Duration {
	c.t.Helper()
	began := time.Now()
	c.call("cmd", proto.MethodExec, proto.ExecParams{SandboxID: "sbx_one", Command: "true"})
	for {
		m, _, _ := c.next()
		if m.Type == "result" && m.ID == "cmd" {
			if m.Error != nil {
				c.t.Fatal(m.Error)
			}
			return time.Since(began)
		}
		if seen != nil {
			seen(m)
		}
	}
}

// A port that takes nothing, or a file whose guest takes nothing, holds up no other call; once it has filled its queue
// it is ended, and Kantel told.
func TestAStalledStreamHoldsUpNoCommand(t *testing.T) {
	for _, kind := range []string{"port", "file"} {
		t.Run(kind, func(t *testing.T) {
			shorten(t, &streamStall, 200*time.Millisecond)
			// A stream that has room holds up nothing for even its write's whole wait.
			shorten(t, &streamWriteWait, time.Minute)
			tier := &portTier{newStreamTier(map[string][]byte{}), make(chan net.Conn, 4)}
			var held Tier = tier
			if kind == "file" {
				held = stallingTier{tier}
			}
			s, cp := connectSession(t, streamHost(t, held))
			t.Cleanup(s.endStreams)
			if kind == "port" {
				tier.opened(t, cp, proto.PortParams{Stream: 7})
			} else {
				cp.open("w", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 7, Path: "/a", Op: proto.FileOpWrite})
				cp.result("w")
			}
			var closed proto.Message
			see := func(m proto.Message) {
				if m.Type == "stream.close" {
					closed = m
				}
			}
			chunk := content(1 << 20)
			for range 8 {
				cp.frame(7, chunk)
				if took := cp.command(see); took > time.Second && closed.Type == "" {
					t.Fatalf("a command waited %v for the stalled stream", took)
				}
			}
			// Past its queue: the reader waits no longer than a stall for it.
			for range 4 {
				cp.frame(7, chunk)
			}
			if took := cp.command(see); took > 2*time.Second {
				t.Fatalf("a command waited %v for the stream being ended", took)
			}
			for closed.Type == "" {
				m, _, _ := cp.next()
				see(m)
			}
			if closed.Stream != 7 || !strings.Contains(closed.Reason, "stopped taking") {
				t.Fatalf("closed with %+v", closed)
			}
			s.mu.Lock()
			defer s.mu.Unlock()
			if len(s.streams) != 0 || len(s.live) != 0 || s.queued != 0 {
				t.Fatalf("%d streams, %d live and %d bytes left", len(s.streams), len(s.live), s.queued)
			}
		})
	}
}

// stallingTier's file writes read nothing until they are cancelled.
type stallingTier struct{ *portTier }

func (stallingTier) WriteFileStream(ctx context.Context, _ proto.FileParams, _ io.Reader) (int64, error) {
	<-ctx.Done()
	return 0, ctx.Err()
}

// A sandbox that is only slow gets every byte, in order, however much is sent ahead of it, one big frame too.
func TestASlowStreamGetsEverything(t *testing.T) {
	_, cp, tier := portSession(t)
	port := tier.opened(t, cp, proto.PortParams{Stream: 3})
	want := content(streamQueueBytes + 12<<20)
	got := make(chan []byte, 1)
	go func() {
		var all bytes.Buffer
		all.Grow(len(want) + 256<<10)
		buf := make([]byte, 256<<10)
		for n := 0; all.Len() < len(want); n++ {
			if n%16 == 0 {
				time.Sleep(time.Millisecond)
			}
			read, err := port.Read(buf)
			all.Write(buf[:read])
			if err != nil {
				break
			}
		}
		got <- all.Bytes()
	}()
	cp.frame(3, want[:streamQueueBytes+1<<20])
	for at := streamQueueBytes + 1<<20; at < len(want); at += 1 << 20 {
		cp.frame(3, want[at:at+1<<20])
	}
	select {
	case all := <-got:
		if !bytes.Equal(all, want) {
			t.Fatalf("%d bytes arrived of %d, or out of order", len(all), len(want))
		}
	case <-time.After(20 * time.Second):
		t.Fatal("not all of it arrived")
	}
}

// What Kantel sent before it closed a port still reaches it; a sandbox that doesn't take that is given up on.
func TestAClosedPortGetsWhatWasSentBefore(t *testing.T) {
	shorten(t, &streamDrainWait, 100*time.Millisecond)
	s, cp, tier := portSession(t)
	port := tier.opened(t, cp, proto.PortParams{Stream: 3})
	cp.frame(3, []byte("bye"))
	cp.send(proto.Message{Type: "stream.close", Stream: 3})
	if all, err := io.ReadAll(port); err != nil || string(all) != "bye" {
		t.Fatalf("read %q, %v", all, err)
	}
	// Kantel counts it as on its way until it is acked, however little it is.
	if m, _, _ := cp.next(); m.Type != "stream.ack" || m.Stream != 3 || m.Acked != 3 {
		t.Fatalf("got %+v", m)
	}
	tier.opened(t, cp, proto.PortParams{Stream: 4})
	cp.frame(4, []byte("bye"))
	cp.command(nil)
	cp.send(proto.Message{Type: "stream.close", Stream: 4})
	cp.command(nil)
	for until := time.Now().Add(5 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		s.mu.Lock()
		left := len(s.live)
		s.mu.Unlock()
		if left == 0 {
			break
		}
		if time.Now().After(until) {
			t.Fatal("still waiting for a sandbox that takes nothing")
		}
	}
}

func TestAStreamsWriteIsGivenUpOnAfterItsWait(t *testing.T) {
	shorten(t, &streamWriteWait, 100*time.Millisecond)
	_, cp, tier := portSession(t)
	tier.opened(t, cp, proto.PortParams{Stream: 3})
	cp.frame(3, []byte("anyone?"))
	if m, _, _ := cp.next(); m.Type != "stream.close" || m.Stream != 3 {
		t.Fatalf("got %+v", m)
	}
}

// The connection's own budget ends the stalled stream that holds the most, not the one whose frame didn't fit.
func TestTheConnectionsBudgetEndsTheStreamThatFillsIt(t *testing.T) {
	shorten(t, &streamStall, 50*time.Millisecond)
	s, cp, tier := portSession(t)
	tier.opened(t, cp, proto.PortParams{Stream: 1})
	healthy := tier.opened(t, cp, proto.PortParams{Stream: 2})
	s.mu.Lock()
	stalled := s.streams[1]
	s.mu.Unlock()
	cp.frame(1, make([]byte, 2<<20))
	cp.command(nil)
	s.mu.Lock()
	s.queued += connectionQueueBytes - 1<<20 // the rest of the budget, as other streams would hold it
	s.mu.Unlock()
	time.Sleep(100 * time.Millisecond)
	cp.frame(2, []byte("hello"))
	buf := make([]byte, 5)
	if _, err := io.ReadFull(healthy, buf); err != nil || string(buf) != "hello" {
		t.Fatalf("read %q, %v", buf, err)
	}
	<-stalled.done
}

// With acks, the host sends no more of a port than the window past what Kantel's reader has taken.
func TestAPortKeepsWithinItsWindow(t *testing.T) {
	_, cp, tier := portSession(t)
	port := tier.opened(t, cp, proto.PortParams{Stream: 3, Acks: true})
	want := content(3 * proto.FileStreamWindowBytes)
	go func() {
		_, _ = port.Write(want)
		port.Close()
	}()
	var got bytes.Buffer
	take := func(until int) {
		for got.Len() < until {
			_, stream, payload := cp.next()
			if stream != 3 {
				t.Fatalf("got a frame of stream %d", stream)
			}
			got.Write(payload)
		}
	}
	take(proto.FileStreamWindowBytes)
	// Nothing more comes unacked: the command's answer is next.
	cp.command(func(m proto.Message) { t.Fatalf("past the window: %+v", m) })
	if got.Len() > proto.FileStreamWindowBytes+32<<10 {
		t.Fatalf("sent %d bytes unacked", got.Len())
	}
	for got.Len() < len(want) {
		cp.send(proto.Message{Type: "stream.ack", Stream: 3, Acked: int64(got.Len())})
		take(min(got.Len()+proto.FileStreamWindowBytes, len(want)))
	}
	if !bytes.Equal(got.Bytes(), want) {
		t.Fatal("not what the port sent")
	}
	if m, _, _ := cp.next(); m.Type != "stream.close" {
		t.Fatalf("got %+v", m)
	}
}

// What a port's sandbox has taken is acked as it goes, and once it has it all, so Kantel is never left waiting on an ack
// with less of its window than it may always use; a keystroke or two isn't worth one.
func TestAPortAcksWhatItsSandboxHasTaken(t *testing.T) {
	_, cp, tier := portSession(t)
	port := tier.opened(t, cp, proto.PortParams{Stream: 3})
	go func() { _, _ = io.Copy(io.Discard, port) }()
	sent := 0
	send := func(size int) {
		cp.frame(3, make([]byte, size))
		sent += size
	}
	acked := func() int {
		m, _, _ := cp.next()
		if m.Type != "stream.ack" || m.Stream != 3 {
			t.Fatalf("got %+v", m)
		}
		return int(m.Acked)
	}
	send(100)
	cp.command(func(m proto.Message) { t.Fatalf("acked 100 bytes: %+v", m) })
	send(portAckIdleBytes)
	for acked() < sent {
	}
	// A frame bigger than an ack's worth is acked before all of it is taken.
	send(4 * proto.FileStreamAckBytes)
	if n := acked(); n > sent-2*proto.FileStreamAckBytes {
		t.Fatalf("first acked at %d of %d", n, sent)
	}
	for sent-acked() >= portAckIdleBytes {
	}
}

// Tiny frames a sandbox doesn't take are joined, so what they keep is their bytes, and arrive in order.
func TestTinyFramesAreQueuedTogether(t *testing.T) {
	s, cp, tier := portSession(t)
	port := tier.opened(t, cp, proto.PortParams{Stream: 3})
	want := content(20_000)
	for i := range want {
		cp.frame(3, want[i:i+1])
	}
	cp.command(nil)
	s.mu.Lock()
	queued := s.queued
	s.mu.Unlock()
	if queued > len(want)+4*frameOverhead {
		t.Fatalf("%d bytes counted for %d", queued, len(want))
	}
	got := make([]byte, len(want))
	if _, err := io.ReadFull(port, got); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("not what was sent: %v", err)
	}
}

// slowTier's file writes take what they are sent a little at a time.
type slowTier struct {
	*portTier
	read func(io.Reader) []byte
	got  chan []byte
}

func (f slowTier) WriteFileStream(_ context.Context, _ proto.FileParams, r io.Reader) (int64, error) {
	all := f.read(r)
	f.got <- all
	return int64(len(all)), nil
}

// A sandbox that takes a little within each stall, and less than one write in it, isn't one that has stalled, though
// its queue is full and the reader waits on it.
func TestAStreamTakingALittleIsNotStalled(t *testing.T) {
	shorten(t, &streamStall, 500*time.Millisecond)
	const slowly = 40 << 10
	want := content(2 * (streamQueueBytes + 1))
	trickle := func(r io.Reader) []byte {
		var all bytes.Buffer
		all.Grow(len(want) + bytes.MinRead) // growing it would be a stall of the test's own
		buf := make([]byte, 8<<10)
		// Just within each stall, and several of them for one write; then as fast as it comes.
		for all.Len() < slowly {
			n, err := r.Read(buf)
			all.Write(buf[:n])
			if err != nil {
				return all.Bytes()
			}
			time.Sleep(streamStall * 9 / 10)
		}
		_, _ = io.CopyN(&all, r, int64(len(want)-all.Len()))
		return all.Bytes()
	}
	for _, kind := range []string{"port", "file"} {
		t.Run(kind, func(t *testing.T) {
			ports := &portTier{newStreamTier(map[string][]byte{}), make(chan net.Conn, 4)}
			tier := slowTier{ports, trickle, make(chan []byte, 1)}
			s, cp := connectSession(t, streamHost(t, tier))
			t.Cleanup(s.endStreams)
			if kind == "port" {
				port := ports.opened(t, cp, proto.PortParams{Stream: 3})
				go func() { tier.got <- trickle(port) }()
			} else {
				cp.open("w", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 3, Path: "/a", Op: proto.FileOpWrite})
				cp.result("w")
			}
			// The first fills the queue; the reader waits with the second.
			cp.frame(3, want[:len(want)/2])
			cp.frame(3, want[len(want)/2:])
			select {
			case all := <-tier.got:
				if !bytes.Equal(all, want) {
					t.Fatalf("%d bytes arrived of %d, or out of order", len(all), len(want))
				}
			case <-time.After(20 * time.Second):
				t.Fatal("not all of it arrived")
			}
		})
	}
}

// A frame partly written still counts whole: all of it is in memory until the last of it is written.
func TestAFrameCountsUntilAllOfItIsWritten(t *testing.T) {
	s, cp, tier := portSession(t)
	port := tier.opened(t, cp, proto.PortParams{Stream: 3})
	const size = 1 << 20
	cp.frame(3, make([]byte, size))
	if _, err := io.ReadFull(port, make([]byte, size-1)); err != nil {
		t.Fatal(err)
	}
	queued := func() int {
		s.mu.Lock()
		defer s.mu.Unlock()
		return s.queued
	}
	if n := queued(); n != size+frameOverhead {
		t.Fatalf("%d bytes counted with a byte still to write", n)
	}
	if _, err := io.ReadFull(port, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	for until := time.Now().Add(5 * time.Second); queued() != 0; time.Sleep(time.Millisecond) {
		if time.Now().After(until) {
			t.Fatalf("%d bytes still counted", queued())
		}
	}
}
