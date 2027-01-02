package agent

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// streamTier is a microVM tier holding sbx_one, whose files are in memory and stream both ways.
type streamTier struct {
	Tier
	mu    sync.Mutex
	files map[string][]byte
	// writes gets what each write read instead of the end of its input (nil when it ended properly).
	writes chan error
}

func newStreamTier(files map[string][]byte) *streamTier {
	return &streamTier{files: files, writes: make(chan error, 8)}
}

func (f *streamTier) Get(id string) (proto.SandboxInfo, error) {
	if id != "sbx_one" {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: id}
	}
	return proto.SandboxInfo{ID: id, Tier: microvm.Tier, State: proto.StateRunning}, nil
}

func (f *streamTier) ReadFileStream(_ context.Context, p proto.FileParams) (io.ReadCloser, int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	data, ok := f.files[p.Path]
	if !ok {
		return nil, 0, &proto.Error{Code: proto.ErrNotFound, Message: p.Path}
	}
	return io.NopCloser(bytes.NewReader(data)), int64(len(data)), nil
}

// WriteFileStream keeps the file only once its input has ended, as the guest moves it into place only then.
func (f *streamTier) WriteFileStream(ctx context.Context, p proto.FileParams, r io.Reader) (int64, error) {
	data, err := io.ReadAll(r)
	if err == nil {
		err = ctx.Err()
	}
	f.writes <- err
	if err != nil {
		return 0, err
	}
	f.mu.Lock()
	f.files[p.Path] = data
	f.mu.Unlock()
	return int64(len(data)), nil
}

func (f *streamTier) file(path string) ([]byte, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	data, ok := f.files[path]
	return data, ok
}

func streamHost(t *testing.T, tier Tier) *Host {
	t.Helper()
	h := newLifecycleHost(t, newLifecycleTier())
	h.tiers = map[string]Tier{microvm.Tier: tier}
	return h
}

// controlPlane is Kantel's end of a session's WebSocket, played by the test.
type controlPlane struct {
	t   *testing.T
	ctx context.Context
	ws  *websocket.Conn
}

// connectSession is a session of h on a WebSocket whose other end the test plays; the host's end reads as
// connectOnce's loop does.
func connectSession(t *testing.T, h *Host) (*session, *controlPlane) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)
	accepted := make(chan *websocket.Conn, 1)
	hold := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		accepted <- c
		<-hold
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(func() { close(hold) })
	kantel, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { kantel.CloseNow() })
	ws := <-accepted
	t.Cleanup(func() { ws.CloseNow() })
	ws.SetReadLimit(64 << 20)
	kantel.SetReadLimit(64 << 20)
	s := &session{host: h, ws: ws, streams: map[uint32]*stream{}, cancel: cancel}
	go func() {
		for {
			kind, raw, err := ws.Read(ctx)
			if err != nil {
				return
			}
			if kind == websocket.MessageBinary {
				s.binary(raw)
				continue
			}
			var m proto.Message
			if json.Unmarshal(raw, &m) != nil {
				continue
			}
			if m.Type != "result" {
				s.text(ctx, m, nil)
			}
		}
	}()
	return s, &controlPlane{t: t, ctx: ctx, ws: kantel}
}

func (c *controlPlane) send(m proto.Message) {
	c.t.Helper()
	raw, _ := json.Marshal(m)
	if err := c.ws.Write(c.ctx, websocket.MessageText, raw); err != nil {
		c.t.Fatal(err)
	}
}

func (c *controlPlane) open(id string, p proto.FileOpenParams) {
	c.t.Helper()
	raw, _ := json.Marshal(p)
	c.send(proto.Message{Type: "call", ID: id, Method: proto.MethodFileOpen, Params: raw})
}

func (c *controlPlane) frame(stream uint32, payload []byte) {
	c.t.Helper()
	b := make([]byte, 4+len(payload))
	binary.BigEndian.PutUint32(b, stream)
	copy(b[4:], payload)
	if err := c.ws.Write(c.ctx, websocket.MessageBinary, b); err != nil {
		c.t.Fatal(err)
	}
}

// next is what the host sends next: a text frame's message, or a binary frame's stream and payload.
func (c *controlPlane) next() (proto.Message, uint32, []byte) {
	c.t.Helper()
	kind, raw, err := c.ws.Read(c.ctx)
	if err != nil {
		c.t.Fatal(err)
	}
	if kind == websocket.MessageBinary {
		if len(raw) < 4 {
			c.t.Fatalf("a binary frame of %d bytes", len(raw))
		}
		return proto.Message{}, binary.BigEndian.Uint32(raw), raw[4:]
	}
	var m proto.Message
	if err := json.Unmarshal(raw, &m); err != nil {
		c.t.Fatal(err)
	}
	return m, 0, nil
}

// result is the answer to call id, which must come next.
func (c *controlPlane) result(id string) proto.Message {
	c.t.Helper()
	m, stream, _ := c.next()
	if m.Type != "result" || m.ID != id {
		c.t.Fatalf("got %q (stream %d) before call %s's result", m.Type, stream, id)
	}
	return m
}

func content(size int) []byte {
	b := make([]byte, size)
	for i := range b {
		b[i] = byte(i * 13)
	}
	return b
}

// A read answers the file's size, then its bytes on the stream, then a stream.close of "ok <size>": nothing of the
// stream before the answer, an empty file too.
func TestAFileIsReadOnItsStream(t *testing.T) {
	big := content(proto.FileStreamWindowBytes + 1<<20 + 77)
	tier := newStreamTier(map[string][]byte{"/home/user/big.bin": big, "/home/user/empty": {}})
	s, cp := connectSession(t, streamHost(t, tier))
	for i, c := range []struct {
		path string
		want []byte
	}{{"/home/user/big.bin", big}, {"/home/user/empty", nil}} {
		id := fmt.Sprintf("c%d", i)
		stream := uint32(7 + i)
		cp.open(id, proto.FileOpenParams{SandboxID: "sbx_one", Stream: stream, Path: c.path, Op: proto.FileOpRead})
		m := cp.result(id)
		var res struct {
			Size *int64 `json:"size"`
		}
		if m.Error != nil || json.Unmarshal(m.Result, &res) != nil || res.Size == nil || *res.Size != int64(len(c.want)) {
			t.Fatalf("%s: result %s, error %v", c.path, m.Result, m.Error)
		}
		var got bytes.Buffer
		for {
			m, on, payload := cp.next()
			if m.Type == "" {
				if on != stream {
					t.Fatalf("%s: bytes on stream %d", c.path, on)
				}
				got.Write(payload)
				continue
			}
			if m.Type != "stream.close" || m.Stream != stream || m.Reason != fmt.Sprintf("ok %d", len(c.want)) {
				t.Fatalf("%s: %s %d %q", c.path, m.Type, m.Stream, m.Reason)
			}
			break
		}
		if !bytes.Equal(got.Bytes(), c.want) {
			t.Fatalf("%s: %d bytes of %d, or not the file's", c.path, got.Len(), len(c.want))
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.streams) != 0 {
		t.Fatalf("%d streams left", len(s.streams))
	}
}

// revisedTier's reads say what they are of, where revision is set.
type revisedTier struct {
	*streamTier
	revision string
}

func (r *revisedTier) ReadFile(context.Context, proto.FileParams) (proto.FileRead, error) {
	return proto.FileRead{Data: []byte("part"), Mode: 0o644, Size: 9, Revision: r.revision}, nil
}

// A ranged read passes on what the guest agent says it is of, and nothing from an agent that doesn't say.
func TestAReadSaysItsRevision(t *testing.T) {
	for _, revision := range []string{"1f-2a", ""} {
		h := streamHost(t, &revisedTier{newStreamTier(nil), revision})
		answer, err := h.readFile(context.Background(), proto.FileParams{SandboxID: "sbx_one", Path: "/a", Length: 4})
		if err != nil {
			t.Fatal(err)
		}
		said, has := answer.(map[string]any)["revision"]
		if has != (revision != "") || (has && said != revision) {
			t.Fatalf("%q: answered %v", revision, answer)
		}
	}
}

// A write answers {}, takes the bytes Kantel sends and an empty frame for the end, keeps the file only then, and
// ends the stream with "ok <size>". On the way it may ack what the tier has taken (stream.ack), rising, never more
// than was sent.
func TestAFileIsWrittenFromItsStream(t *testing.T) {
	tier := newStreamTier(map[string][]byte{})
	_, cp := connectSession(t, streamHost(t, tier))
	cp.open("w", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 3, Path: "/home/user/up.bin", Op: proto.FileOpWrite, Mode: 0o600})
	if m := cp.result("w"); m.Error != nil || string(m.Result) != "{}" {
		t.Fatalf("result %s, error %v", m.Result, m.Error)
	}
	want := content(2<<20 + 5)
	for rest := want; len(rest) > 0; {
		n := min(len(rest), 64*1024)
		cp.frame(3, rest[:n])
		rest = rest[n:]
	}
	// Before the end: acks up to the last FileStreamAckBytes the tier has taken.
	var acked int64
	for acked < int64(len(want))/proto.FileStreamAckBytes*proto.FileStreamAckBytes {
		m, _, _ := cp.next()
		if m.Type != "stream.ack" || m.Stream != 3 || m.Acked < acked || m.Acked > int64(len(want)) {
			t.Fatalf("%s on %d for %d, after %d", m.Type, m.Stream, m.Acked, acked)
		}
		acked = m.Acked
	}
	cp.frame(3, nil)
	m, _, _ := cp.next()
	for m.Type == "stream.ack" {
		if m.Stream != 3 || m.Acked < acked || m.Acked > int64(len(want)) {
			t.Fatalf("stream.ack on %d for %d, after %d", m.Stream, m.Acked, acked)
		}
		acked = m.Acked
		m, _, _ = cp.next()
	}
	if m.Type != "stream.close" || m.Stream != 3 || m.Reason != fmt.Sprintf("ok %d", len(want)) {
		t.Fatalf("%s %d %q", m.Type, m.Stream, m.Reason)
	}
	if got, ok := tier.file("/home/user/up.bin"); !ok || !bytes.Equal(got, want) {
		t.Fatalf("the file: %d bytes of %d", len(got), len(want))
	}
}

// A stream.close from Kantel part-way through a write aborts it: the tier reads an error, not the end, so nothing is
// moved into place, and the stream is gone.
func TestAnAbortedWriteKeepsNothing(t *testing.T) {
	tier := newStreamTier(map[string][]byte{})
	s, cp := connectSession(t, streamHost(t, tier))
	cp.open("w", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 5, Path: "/home/user/up.bin", Op: proto.FileOpWrite})
	if m := cp.result("w"); m.Error != nil {
		t.Fatal(m.Error)
	}
	cp.frame(5, content(1000))
	cp.send(proto.Message{Type: "stream.close", Stream: 5, Reason: "the caller went away"})
	select {
	case err := <-tier.writes:
		if !errors.Is(err, errFileStreamAborted) && !errors.Is(err, context.Canceled) {
			t.Fatalf("the write read %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the write never ended")
	}
	if _, ok := tier.file("/home/user/up.bin"); ok {
		t.Fatal("an aborted write was kept")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.streams) != 0 {
		t.Fatalf("%d streams left", len(s.streams))
	}
}

// What is wrong with a file stream is the call's error, and registers no stream.
func TestAFileStreamIsRefused(t *testing.T) {
	ctx := context.Background()
	refused := func(h *Host, p proto.FileOpenParams, code string) {
		t.Helper()
		s := &session{host: h, streams: map[uint32]*stream{}}
		raw, _ := json.Marshal(p)
		_, start, err := s.openFile(ctx, s.beginOpening(ctx, proto.Message{Method: proto.MethodFileOpen, Params: raw}), raw)
		var pe *proto.Error
		if !errors.As(err, &pe) || pe.Code != code || start != nil || len(s.streams) != 0 {
			t.Errorf("%+v: %v, want %s", p, err, code)
		}
	}
	h := streamHost(t, newStreamTier(map[string][]byte{}))
	refused(h, proto.FileOpenParams{SandboxID: "sbx_one", Path: "/a", Op: proto.FileOpRead}, proto.ErrInvalid)
	refused(h, proto.FileOpenParams{SandboxID: "sbx_one", Stream: 1, Path: "/a", Op: "append"}, proto.ErrInvalid)
	refused(h, proto.FileOpenParams{SandboxID: "sbx_one", Stream: 1, Path: "a/b", Op: proto.FileOpWrite}, proto.ErrInvalid)
	refused(h, proto.FileOpenParams{SandboxID: "sbx_one", Stream: 1, Path: "/missing", Op: proto.FileOpRead}, proto.ErrNotFound)
	refused(h, proto.FileOpenParams{SandboxID: "sbx_none", Stream: 1, Path: "/a", Op: proto.FileOpRead}, proto.ErrNotFound)
	// A tier that doesn't stream files.
	plain := newLifecycleTier()
	plain.running["sbx_one"] = true
	refused(newLifecycleHost(t, plain), proto.FileOpenParams{SandboxID: "sbx_one", Stream: 1, Path: "/a", Op: proto.FileOpRead}, proto.ErrUnsupported)
}

// The host offers file streams only when a tier of its streams files.
func TestFactsReportFileStreams(t *testing.T) {
	if !slices.Contains(streamHost(t, newStreamTier(nil)).makeFacts().Features, proto.FeatureFileStreams) {
		t.Error("a host with a streaming tier didn't report file streams")
	}
	if slices.Contains(newLifecycleHost(t, newLifecycleTier()).makeFacts().Features, proto.FeatureFileStreams) {
		t.Error("a host with no streaming tier reported file streams")
	}
}

func TestFileStreamReason(t *testing.T) {
	for _, c := range []struct {
		size int64
		err  error
		want string
	}{
		{42, nil, "ok 42"},
		{0, nil, "ok 0"},
		{3, &proto.Error{Code: proto.ErrNotFound, Message: "no such file"}, "error not_found: no such file"},
		{3, errors.New("disk full"), "error internal: disk full"},
	} {
		if got := fileStreamReason(c.size, c.err); got != c.want {
			t.Errorf("%d, %v: %q, want %q", c.size, c.err, got, c.want)
		}
	}
}

// A write's conn passes what is written to the tier's reader, ends it with CloseWrite, and aborts it with Close.
func TestFileConn(t *testing.T) {
	pr, pw := io.Pipe()
	ctx, cancel := context.WithCancel(context.Background())
	var c net.Conn = &fileConn{w: pw, cancel: cancel}
	go func() {
		_, _ = c.Write([]byte("hello "))
		_, _ = c.Write([]byte("world"))
		_ = c.(interface{ CloseWrite() error }).CloseWrite()
	}()
	got, err := io.ReadAll(pr)
	if err != nil || string(got) != "hello world" {
		t.Fatalf("%q, %v", got, err)
	}
	if ctx.Err() != nil {
		t.Fatal("the end of the input cancelled the write")
	}

	pr, pw = io.Pipe()
	ctx, cancel = context.WithCancel(context.Background())
	c = &fileConn{w: pw, cancel: cancel}
	go func() {
		_, _ = c.Write([]byte("part"))
		_ = c.Close()
	}()
	if _, err := io.ReadAll(pr); !errors.Is(err, errFileStreamAborted) {
		t.Fatalf("an aborted write read %v", err)
	}
	if ctx.Err() == nil {
		t.Fatal("an abort didn't cancel the write")
	}
	if _, err := c.Write([]byte("more")); err == nil {
		t.Fatal("a write after an abort was taken")
	}

	// A read's conn drops what Kantel sends on it, and its Close cancels the read.
	ctx, cancel = context.WithCancel(context.Background())
	c = &fileConn{cancel: cancel}
	if n, err := c.Write([]byte("x")); n != 1 || err != nil {
		t.Fatalf("%d, %v", n, err)
	}
	_ = c.Close()
	if ctx.Err() == nil {
		t.Fatal("closing a read didn't cancel it")
	}
}

// A read whose reader acks stays within FileStreamWindowBytes of what it has acked (stream.ack), and goes on as it
// acks. (One from an older Kantel, without Acks, is sent whole: TestAFileIsReadOnItsStream.)
func TestAFileReadWaitsForItsReader(t *testing.T) {
	big := content(3*proto.FileStreamWindowBytes + 11)
	tier := newStreamTier(map[string][]byte{"/home/user/big.bin": big})
	_, cp := connectSession(t, streamHost(t, tier))
	cp.open("r", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 9, Path: "/home/user/big.bin", Op: proto.FileOpRead, Acks: true})
	if m := cp.result("r"); m.Error != nil {
		t.Fatal(m.Error)
	}
	var got bytes.Buffer
	take := func(upTo int) {
		t.Helper()
		for got.Len() < upTo {
			m, on, payload := cp.next()
			if m.Type != "" || on != 9 {
				t.Fatalf("%s on %d at %d bytes", m.Type, on, got.Len())
			}
			got.Write(payload)
		}
	}
	take(proto.FileStreamWindowBytes)
	// The window is full: nothing more comes until Kantel acks.
	quiet, cancel := context.WithTimeout(cp.ctx, 200*time.Millisecond)
	_, _, err := cp.ws.Read(quiet)
	cancel()
	if err == nil {
		t.Fatalf("the host sent past its window, %d bytes unacked", got.Len())
	}
	// A read on the socket that timed out closes it (coder/websocket), so the rest is on a fresh session.
	_, cp = connectSession(t, streamHost(t, tier))
	cp.open("r", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 9, Path: "/home/user/big.bin", Op: proto.FileOpRead, Acks: true})
	if m := cp.result("r"); m.Error != nil {
		t.Fatal(m.Error)
	}
	got.Reset()
	for {
		m, on, payload := cp.next()
		if m.Type == "stream.close" {
			if m.Reason != fmt.Sprintf("ok %d", len(big)) {
				t.Fatalf("ended %q", m.Reason)
			}
			break
		}
		if m.Type != "" || on != 9 {
			t.Fatalf("%s on %d", m.Type, on)
		}
		before := got.Len()
		got.Write(payload)
		if int64(got.Len()) > int64(len(big)) {
			t.Fatal("more than the file")
		}
		// Ack every MiB, as Kantel's reader does.
		if got.Len()/(1<<20) != before/(1<<20) {
			cp.send(proto.Message{Type: "stream.ack", Stream: 9, Acked: int64(got.Len())})
		}
	}
	if !bytes.Equal(got.Bytes(), big) {
		t.Fatalf("%d bytes of %d, or not the file's", got.Len(), len(big))
	}
}

// refusingTier refuses every write part-way, closing its input first, as the guest's HTTP client does when the agent
// answers before it has sent the whole body.
type refusingTier struct{ *streamTier }

func (f refusingTier) WriteFileStream(_ context.Context, _ proto.FileParams, r io.Reader) (int64, error) {
	_, _ = io.ReadFull(r, make([]byte, 10))
	_ = r.(io.Closer).Close()
	return 0, &proto.Error{Code: proto.ErrInvalid, Message: "no room"}
}

// A write whose tier closes its input and fails still ends with the tier's error, whatever frames come after.
func TestARefusedWriteSaysWhy(t *testing.T) {
	_, cp := connectSession(t, streamHost(t, refusingTier{newStreamTier(map[string][]byte{})}))
	cp.open("w", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 4, Path: "/home/user/up.bin", Op: proto.FileOpWrite})
	if m := cp.result("w"); m.Error != nil {
		t.Fatal(m.Error)
	}
	for range 20 {
		cp.frame(4, content(64*1024))
	}
	for {
		m, _, _ := cp.next()
		if m.Type == "stream.ack" {
			continue
		}
		if m.Type != "stream.close" || m.Stream != 4 || m.Reason != "error invalid: no room" {
			t.Fatalf("%s %d %q", m.Type, m.Stream, m.Reason)
		}
		return
	}
}

// existsTier refuses a write that is only for a new file, as where one is there.
type existsTier struct{ *streamTier }

func (f existsTier) WriteFileStream(ctx context.Context, p proto.FileParams, r io.Reader) (int64, error) {
	if p.IfAbsent {
		return 0, &proto.Error{Code: proto.ErrExists, Message: "there is already a file at " + p.Path}
	}
	return f.streamTier.WriteFileStream(ctx, p, r)
}

// A streamed write only where nothing is reaches the tier as one, and is refused before any of the file has come.
func TestAStreamedWriteOnlyWhereNothingIs(t *testing.T) {
	_, cp := connectSession(t, streamHost(t, existsTier{newStreamTier(map[string][]byte{})}))
	cp.open("w", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 4, Path: "/a", Op: proto.FileOpWrite, IfAbsent: true})
	if m := cp.result("w"); m.Error != nil {
		t.Fatal(m.Error)
	}
	if m, _, _ := cp.next(); m.Type != "stream.close" || m.Reason != "error exists: there is already a file at /a" {
		t.Fatalf("%s %q", m.Type, m.Reason)
	}
}

// extractTier is a streamTier that extracts archives, recording what it was asked.
type extractTier struct {
	*streamTier
	asked chan proto.FileExtractParams
}

func (f extractTier) ExtractArchive(_ context.Context, p proto.FileExtractParams) (proto.FileExtracted, error) {
	f.asked <- p
	if p.Target == "/home/user/refused" {
		return proto.FileExtracted{}, &proto.Error{Code: proto.ErrInvalid, Message: "a link points out"}
	}
	return proto.FileExtracted{OK: true, Linked: p.LinkWorkspace}, nil
}

// sandbox.files.extract reaches a tier that extracts archives, and is unsupported on one that doesn't; the host
// reports files-extract only with such a tier.
func TestAnArchiveIsExtractedByTheHost(t *testing.T) {
	ctx := context.Background()
	tier := extractTier{newStreamTier(map[string][]byte{}), make(chan proto.FileExtractParams, 4)}
	h := streamHost(t, tier)
	if !slices.Contains(h.makeFacts().Features, proto.FeatureFilesExtract) {
		t.Error("a host with an extracting tier didn't report files-extract")
	}
	if slices.Contains(streamHost(t, newStreamTier(nil)).makeFacts().Features, proto.FeatureFilesExtract) {
		t.Error("a host with no extracting tier reported files-extract")
	}
	call := func(h *Host, p proto.FileExtractParams) error {
		raw, _ := json.Marshal(p)
		_, err := h.Call(ctx, proto.MethodFileExtract, raw, nil)
		return err
	}
	want := proto.FileExtractParams{SandboxID: "sbx_one", Archive: "/tmp/a.tar", Target: "/home/user/work"}
	if err := call(h, want); err != nil {
		t.Fatal(err)
	}
	if got := <-tier.asked; got != want {
		t.Fatalf("asked %+v", got)
	}
	var pe *proto.Error
	if err := call(h, proto.FileExtractParams{SandboxID: "sbx_one", Archive: "/tmp/a.tar", Target: "/home/user/refused"}); !errors.As(err, &pe) || pe.Code != proto.ErrInvalid {
		t.Fatalf("a refusal: %v", err)
	}
	<-tier.asked
	if err := call(h, proto.FileExtractParams{SandboxID: "sbx_one", Archive: "a.tar", Target: "/home/user/work"}); !errors.As(err, &pe) || pe.Code != proto.ErrInvalid {
		t.Fatalf("a relative archive: %v", err)
	}
	if err := call(streamHost(t, newStreamTier(nil)), want); !errors.As(err, &pe) || pe.Code != proto.ErrUnsupported {
		t.Fatalf("a tier that doesn't extract: %v", err)
	}
}

// partTier is a streamTier that takes files in parts, recording what it was asked.
type partTier struct {
	*streamTier
	parts chan []byte
}

func (f partTier) WriteFilePart(_ context.Context, _ proto.FilePartParams, data []byte) (int64, error) {
	f.parts <- data
	return int64(len(data)), nil
}

func (f partTier) CompleteFileParts(_ context.Context, p proto.FilePartParams) (int64, uint32, error) {
	return p.Size, 0o644, nil
}

func (f partTier) AbortFileParts(context.Context, proto.FilePartParams) error { return nil }

// sandbox.files.part and .complete reach a tier that takes files in parts, checked first, and are unsupported on one
// that doesn't; the host reports file-parts only with such a tier.
func TestFilesInPartsReachTheTier(t *testing.T) {
	ctx := context.Background()
	tier := partTier{newStreamTier(map[string][]byte{}), make(chan []byte, 4)}
	h := streamHost(t, tier)
	if !slices.Contains(h.makeFacts().Features, proto.FeatureFileParts) {
		t.Error("a host with a tier taking parts didn't report file-parts")
	}
	plain := streamHost(t, newStreamTier(nil))
	if slices.Contains(plain.makeFacts().Features, proto.FeatureFileParts) {
		t.Error("a host with no tier taking parts reported file-parts")
	}
	call := func(h *Host, method string, p proto.FilePartParams) (any, error) {
		raw, _ := json.Marshal(p)
		return h.Call(ctx, method, raw, nil)
	}
	part := proto.FilePartParams{SandboxID: "sbx_one", Path: "/home/user/big.bin", Upload: "upload-1", Offset: 4096, Data: base64.StdEncoding.EncodeToString([]byte("part"))}
	if _, err := call(h, proto.MethodFilePart, part); err != nil {
		t.Fatal(err)
	}
	if got := <-tier.parts; string(got) != "part" {
		t.Fatalf("the tier got %q", got)
	}
	sum := strings.Repeat("ab", 32)
	if _, err := call(h, proto.MethodFileComplete, proto.FilePartParams{SandboxID: "sbx_one", Path: "/home/user/big.bin", Upload: "upload-1", Size: 4100, SHA256: sum}); err != nil {
		t.Fatal(err)
	}
	var pe *proto.Error
	for name, bad := range map[string]struct {
		method string
		p      proto.FilePartParams
	}{
		"a part too large":  {proto.MethodFilePart, proto.FilePartParams{SandboxID: "sbx_one", Path: "/a", Upload: "upload-1", Data: base64.StdEncoding.EncodeToString(make([]byte, proto.FilePartMaxBytes+1))}},
		"a bad upload ID":   {proto.MethodFilePart, proto.FilePartParams{SandboxID: "sbx_one", Path: "/a", Upload: "../x"}},
		"a relative path":   {proto.MethodFileAbort, proto.FilePartParams{SandboxID: "sbx_one", Path: "a", Upload: "upload-1"}},
		"no SHA-256":        {proto.MethodFileComplete, proto.FilePartParams{SandboxID: "sbx_one", Path: "/a", Upload: "upload-1", Size: 1}},
		"a negative offset": {proto.MethodFilePart, proto.FilePartParams{SandboxID: "sbx_one", Path: "/a", Upload: "upload-1", Offset: -1}},
	} {
		if _, err := call(h, bad.method, bad.p); !errors.As(err, &pe) || pe.Code != proto.ErrInvalid {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := call(plain, proto.MethodFilePart, part); !errors.As(err, &pe) || pe.Code != proto.ErrUnsupported {
		t.Fatalf("a tier without parts: %v", err)
	}
}

// slowOpenTier opens a file only when it is let, or not at all once its caller has gone, as a guest that is slow to answer.
type slowOpenTier struct {
	*streamTier
	// asked gets each opening's context, and let has one go on.
	asked chan context.Context
	let   chan struct{}
	// heeds says whether an opening ends with its context, as the guest's client does. One that doesn't is open by the
	// time it is given up on.
	heeds  bool
	closed chan struct{}
}

func newSlowOpenTier(heeds bool) *slowOpenTier {
	files := newStreamTier(map[string][]byte{"/big": content(3 * proto.FileStreamWindowBytes)})
	return &slowOpenTier{streamTier: files, asked: make(chan context.Context, 1), let: make(chan struct{}, 1), heeds: heeds, closed: make(chan struct{})}
}

type closing struct {
	io.ReadCloser
	closed chan struct{}
}

func (c closing) Close() error {
	close(c.closed)
	return c.ReadCloser.Close()
}

func (f *slowOpenTier) ReadFileStream(ctx context.Context, p proto.FileParams) (io.ReadCloser, int64, error) {
	f.asked <- ctx
	var over <-chan struct{}
	if f.heeds {
		over = ctx.Done()
	}
	select {
	case <-f.let:
	case <-over:
		return nil, 0, ctx.Err()
	}
	body, size, err := f.streamTier.ReadFileStream(ctx, p)
	return closing{body, f.closed}, size, err
}

func (s *session) idle() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.openings) == 0 && len(s.streams) == 0 && len(s.live) == 0
}

func waitFor(t *testing.T, what string, done func() bool) {
	t.Helper()
	for end := time.Now().Add(10 * time.Second); !done(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal(what)
		}
	}
}

// A file Kantel gives up on while it is being opened ends here too, whether its guest heeds that or has opened it by
// then, and nothing waits for a reader that will never come.
func TestAFileGivenUpOnAsItOpensEnds(t *testing.T) {
	for _, heeds := range []bool{true, false} {
		tier := newSlowOpenTier(heeds)
		s, cp := connectSession(t, streamHost(t, tier))
		cp.open("r", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 9, Path: "/big", Op: proto.FileOpRead, Acks: true})
		opening := <-tier.asked
		cp.send(proto.Message{Type: "stream.close", Stream: 9, Reason: "given up"})
		select {
		case <-opening.Done():
		case <-time.After(10 * time.Second):
			t.Fatal("the opening goes on")
		}
		tier.let <- struct{}{}
		if m := cp.result("r"); m.Error == nil {
			t.Fatalf("heeds %v: answered %s", heeds, m.Result)
		}
		if !heeds {
			<-tier.closed
		}
		waitFor(t, "a stream or its opening is left", s.idle)
	}
}

// A close that follows its open at once is heeded, however the two are handled.
func TestAFileClosedAsSoonAsAskedForNeverStays(t *testing.T) {
	tier := newStreamTier(map[string][]byte{"/big": content(3 * proto.FileStreamWindowBytes)})
	s, cp := connectSession(t, streamHost(t, tier))
	const files = 200
	go func() {
		for id := uint32(1); id <= files; id++ {
			cp.open(fmt.Sprintf("r%d", id), proto.FileOpenParams{SandboxID: "sbx_one", Stream: id, Path: "/big", Op: proto.FileOpRead, Acks: true})
			cp.send(proto.Message{Type: "stream.close", Stream: id, Reason: "given up"})
		}
	}()
	for answered := 0; answered < files; {
		if m, _, _ := cp.next(); m.Type == "result" {
			answered++
		}
	}
	waitFor(t, "a stream or its opening is left", s.idle)
}

// Giving up on one opening leaves another's alone, and one that opens goes on past its opening.
func TestAnotherFileOpensBesideOneGivenUpOn(t *testing.T) {
	want := content(1000)
	s, cp := connectSession(t, streamHost(t, newStreamTier(map[string][]byte{"/small": want})))
	cp.send(proto.Message{Type: "stream.close", Stream: 7, Reason: "never asked for"})
	cp.open("r", proto.FileOpenParams{SandboxID: "sbx_one", Stream: 8, Path: "/small", Op: proto.FileOpRead, Acks: true})
	if m := cp.result("r"); m.Error != nil {
		t.Fatal(m.Error)
	}
	if _, on, got := cp.next(); on != 8 || !bytes.Equal(got, want) {
		t.Fatalf("%d bytes on %d", len(got), on)
	}
	if m, _, _ := cp.next(); m.Type != "stream.close" || m.Reason != "ok 1000" {
		t.Fatalf("%+v", m)
	}
	waitFor(t, "the stream is left", s.idle)
}
