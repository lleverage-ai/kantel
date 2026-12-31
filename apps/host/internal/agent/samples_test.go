package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// sampledTier answers for any sandbox and snapshot.
type sampledTier struct{ partTier }

func (sampledTier) Get(id string) (proto.SandboxInfo, error) {
	return proto.SandboxInfo{ID: id, Tier: microvm.Tier, State: proto.StateRunning}, nil
}

func (sampledTier) ReadFile(context.Context, proto.FileParams) (proto.FileRead, error) {
	return proto.FileRead{Data: []byte("part"), Mode: 0o644, Size: 9, Revision: "1f-2a"}, nil
}

func (sampledTier) WriteFile(context.Context, proto.FileParams, []byte) error { return nil }
func (sampledTier) HasSnapshot(string) bool                                   { return true }
func (sampledTier) Snapshots(id string) []proto.SnapshotInfo {
	return []proto.SnapshotInfo{{SandboxID: id}}
}
func (sampledTier) SnapshotRead(string, string) ([]byte, error) { return []byte("part"), nil }

// The answers with no type of their own that have a field the gateway reads, as the protocol's samples have them
// (samples_test.go in internal/proto holds the rest to it): the same fields, each the same type of value.
func TestUntypedAnswersMatchTheSamples(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "proto", "testdata", "samples.json"))
	if err != nil {
		t.Fatal(err)
	}
	var samples struct {
		Methods map[string]struct {
			Params json.RawMessage
			Result json.RawMessage
		}
	}
	if err := json.Unmarshal(raw, &samples); err != nil {
		t.Fatal(err)
	}
	tier := sampledTier{partTier{newStreamTier(map[string][]byte{"/home/user/a": []byte("whole")}), make(chan []byte, 1)}}
	h := streamHost(t, tier)
	shape := func(raw []byte) map[string]string {
		var fields map[string]any
		if err := json.Unmarshal(raw, &fields); err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		out := map[string]string{}
		for name, value := range fields {
			out[name] = fmt.Sprintf("%T", value)
		}
		return out
	}
	check := func(method string, answer []byte) {
		if got, want := shape(answer), shape(samples.Methods[method].Result); !maps.Equal(got, want) {
			t.Errorf("%s answers %v, and its sample is %v", method, got, want)
		}
	}
	// A newer write of the same path first: the sample's is the one fenced off.
	newer := proto.FileParams{SandboxID: "sbx_1", Path: "/home/user/a", Fence: 2}
	if err := call(t, h, proto.MethodFileWrite, newer); err != nil {
		t.Fatal(err)
	}
	for _, method := range []string{
		proto.MethodFileRead, proto.MethodFileWrite, proto.MethodFilePart, proto.MethodFileComplete,
		proto.MethodSnapshotList, proto.MethodSnapshotRead,
	} {
		answer, err := h.Call(context.Background(), method, samples.Methods[method].Params, nil)
		if err != nil {
			t.Errorf("%s: %v", method, err)
			continue
		}
		raw, _ := json.Marshal(answer)
		check(method, raw)
	}
	_, cp := connectSession(t, h)
	cp.send(proto.Message{Type: "call", ID: "open", Method: proto.MethodFileOpen, Params: samples.Methods[proto.MethodFileOpen].Params})
	check(proto.MethodFileOpen, cp.result("open").Result)
}
