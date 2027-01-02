package agent

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func BenchmarkPortStreamSend(b *testing.B) {
	ctx, cancel := context.WithCancel(context.Background())
	b.Cleanup(cancel)

	accepted := make(chan *websocket.Conn, 1)
	hold := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		accepted <- c
		<-hold
	}))
	b.Cleanup(srv.Close)
	b.Cleanup(func() { close(hold) })

	kantel, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { kantel.CloseNow() })
	ws := <-accepted
	b.Cleanup(func() { ws.CloseNow() })
	ws.SetReadLimit(64 << 20)
	kantel.SetReadLimit(64 << 20)

	tier := &portTier{newStreamTier(map[string][]byte{}), make(chan net.Conn, 4)}
	h := &Host{tiers: map[string]Tier{microvm.Tier: tier}, order: []string{microvm.Tier}}
	s := &session{host: h, ws: ws, streams: map[uint32]*stream{}, cancel: cancel}
	b.Cleanup(s.endStreams)

	const total = 4 << 20
	payload := make([]byte, 32*1024)
	for i := range payload {
		payload[i] = byte(i)
	}

	b.SetBytes(total)
	b.ReportAllocs()
	b.ResetTimer()
	var streamID uint32
	for b.Loop() {
		streamID++
		raw, _ := json.Marshal(proto.PortParams{SandboxID: "sbx_one", Port: 80, Stream: streamID})
		if _, err := s.openPort(ctx, s.beginOpening(ctx, proto.Message{Method: proto.MethodPortOpen, Params: raw}), raw); err != nil {
			b.Fatal(err)
		}
		port := <-tier.ports
		go func() {
			for rem := total; rem > 0; {
				n := min(rem, len(payload))
				if _, err := port.Write(payload[:n]); err != nil {
					break
				}
				rem -= n
			}
			_ = port.Close()
		}()
		got := 0
		for {
			kind, data, err := kantel.Read(ctx)
			if err != nil {
				b.Fatal(err)
			}
			if kind == websocket.MessageBinary {
				got += len(data) - streamFrameHead
				continue
			}
			var m proto.Message
			if json.Unmarshal(data, &m) == nil && m.Type == "stream.close" && m.Stream == streamID {
				break
			}
		}
		if got != total {
			b.Fatalf("got %d bytes, want %d", got, total)
		}
	}
}
