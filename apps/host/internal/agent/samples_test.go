package agent

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// sampledTier answers for any sandbox and snapshot, and lists its own.
type sampledTier struct {
	partTier
	listed struct {
		Snapshots []proto.SnapshotInfo
		Shared    []proto.SharedBytes
	}
}

func (sampledTier) Get(id string) (proto.SandboxInfo, error) {
	return proto.SandboxInfo{ID: id, Tier: microvm.Tier, State: proto.StateRunning}, nil
}

func (sampledTier) ReadFile(context.Context, proto.FileParams) (proto.FileRead, error) {
	return proto.FileRead{Data: []byte("part"), Mode: 0o644, Size: 9, Revision: "1f-2a"}, nil
}

func (sampledTier) WriteFile(context.Context, proto.FileParams, []byte) error { return nil }
func (sampledTier) HasSnapshot(string) (bool, error)                          { return true, nil }
func (t sampledTier) MeasuredSnapshots(string) ([]proto.SnapshotInfo, []proto.SharedBytes) {
	return t.listed.Snapshots, t.listed.Shared
}
func (sampledTier) SnapshotRead(context.Context, string, string, int64) ([]byte, int64, error) {
	return []byte("part"), 4, nil
}

// The answers with no type of their own that have a field the gateway reads, as the protocol's samples have them
// (samples_test.go in internal/proto holds the rest to it): the same fields, each the same type of value, all the way in.
func TestUntypedAnswersMatchTheSamples(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "proto", "testdata", "samples.json"))
	if err != nil {
		t.Fatal(err)
	}
	var samples struct {
		Shapes  map[string]map[string]any
		Methods map[string]struct {
			Params json.RawMessage
			Result any
		}
	}
	if err := json.Unmarshal(raw, &samples); err != nil {
		t.Fatal(err)
	}
	// whole is a sample with the shapes it names in place.
	var whole func(sample any) any
	whole = func(sample any) any {
		switch v := sample.(type) {
		case []any:
			out := make([]any, len(v))
			for i, each := range v {
				out[i] = whole(each)
			}
			return out
		case map[string]any:
			out := map[string]any{}
			for key, each := range v {
				if name, ok := strings.CutPrefix(key, "$"); ok {
					maps.Copy(out, whole(any(samples.Shapes[name])).(map[string]any))
				} else {
					out[key] = whole(each)
				}
			}
			return out
		}
		return sample
	}
	// shape is a value with each string, number and boolean in it as its type alone.
	var shape func(value any) any
	shape = func(value any) any {
		switch v := value.(type) {
		case []any:
			out := make([]any, len(v))
			for i, each := range v {
				out[i] = shape(each)
			}
			return out
		case map[string]any:
			out := map[string]any{}
			for key, each := range v {
				out[key] = shape(each)
			}
			return out
		}
		return fmt.Sprintf("%T", value)
	}
	check := func(method string, raw []byte) {
		var answer any
		if err := json.Unmarshal(raw, &answer); err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if got, want := shape(answer), shape(whole(samples.Methods[method].Result)); !reflect.DeepEqual(got, want) {
			t.Errorf("%s answers %v, and its sample is %v", method, got, want)
		}
	}
	tier := sampledTier{partTier: partTier{newStreamTier(map[string][]byte{"/home/user/a": []byte("whole")}), make(chan []byte, 1)}}
	// Every field of a snapshot, so that its list's sample is all there.
	listed, _ := json.Marshal(whole(samples.Methods[proto.MethodSnapshotList].Result))
	if err := json.Unmarshal(listed, &tier.listed); err != nil {
		t.Fatal(err)
	}
	h := streamHost(t, tier)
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
