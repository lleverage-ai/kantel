package agent

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// largeTier has one snapshot file of size bytes, and a command that says too much for one message.
type largeTier struct {
	linkTier
	size int64
}

func (largeTier) HasSnapshot(string) (bool, error) { return true, nil }

func (l largeTier) SnapshotRead(_, _ string, most int64) ([]byte, int64, error) {
	if l.size > most {
		return nil, l.size, nil
	}
	return make([]byte, l.size), l.size, nil
}

func (largeTier) Exec(context.Context, proto.ExecParams, func(string, string)) (proto.ExecResult, error) {
	return proto.ExecResult{Stdout: strings.Repeat("x", proto.MaxMessageBytes)}, nil
}

func TestASnapshotsFileIsReadOnlyWhereItFits(t *testing.T) {
	for _, c := range []struct {
		name           string
		size, maxBytes int64
		bytes          bool
		refused        bool
	}{
		{"as large as was asked for", 1 << 20, 1 << 20, true, false},
		{"larger than was asked for", 1<<20 + 1, 1 << 20, false, false},
		{"from a Kantel that doesn't say", proto.SnapshotReadMaxBytes, 0, true, false},
		{"too large, from a Kantel that doesn't say", proto.SnapshotReadMaxBytes + 1, 0, false, true},
		{"more asked for than a host reads", proto.SnapshotReadMaxBytes + 1, 1 << 30, false, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := &Host{tiers: map[string]Tier{"microvm": largeTier{linkTier{newHeldTier()}, c.size}}, order: []string{"microvm"}}
			got, err := h.readSnapshotFile(context.Background(), proto.SnapshotParams{SnapshotID: "snap_1", Path: "/a", MaxBytes: c.maxBytes})
			if c.refused {
				if refused := toError(err); err == nil || refused.Code != proto.ErrInvalid {
					t.Fatalf("answered %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			answer := got.(map[string]any)
			if answer["size"] != c.size || (answer["data"] != "") != c.bytes {
				t.Fatalf("size %v, %d of data", answer["size"], len(answer["data"].(string)))
			}
		})
	}
}

// An answer no message can carry is refused, and the link and its other calls go on.
func TestAnAnswerTooLargeToSendLeavesTheLinkUp(t *testing.T) {
	h := hostWith(t, largeTier{linkTier{newHeldTier()}, 1})
	l := next(t, runLinked(t, h))
	l.send(proto.Message{ID: "1", Method: proto.MethodExec}, script)
	if m := l.result(); m.ID != "1" || m.Error == nil || !strings.Contains(m.Error.Message, "too large") {
		t.Fatalf("answered %+v", m.Error)
	}
	l.send(proto.Message{ID: "2", Method: proto.MethodSnapshotRead}, proto.SnapshotParams{SnapshotID: "snap_1", Path: "/a"})
	var read struct{ Size int64 }
	if m := l.result(); m.ID != "2" || m.Error != nil || json.Unmarshal(m.Result, &read) != nil || read.Size != 1 {
		t.Fatalf("answered %+v", m)
	}
}

type ctxSnapTier struct {
	linkTier
	gotFilesCtx context.Context
	gotReadCtx  context.Context
}

func (*ctxSnapTier) HasSnapshot(string) (bool, error) { return true, nil }

func (t *ctxSnapTier) SnapshotFilesContext(ctx context.Context, _, _ string) ([]proto.FileEntry, error) {
	t.gotFilesCtx = ctx
	return nil, ctx.Err()
}

func (t *ctxSnapTier) SnapshotReadContext(ctx context.Context, _, _ string, _ int64) ([]byte, int64, error) {
	t.gotReadCtx = ctx
	return nil, 0, ctx.Err()
}

func TestSnapshotFileCallsPassContext(t *testing.T) {
	tier := &ctxSnapTier{linkTier: linkTier{newHeldTier()}}
	h := &Host{tiers: map[string]Tier{"microvm": tier}, order: []string{"microvm"}}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := h.listSnapshotFiles(ctx, proto.SnapshotParams{SnapshotID: "snap_1", Path: "/"}); err != context.Canceled || tier.gotFilesCtx != ctx {
		t.Fatalf("listSnapshotFiles: err=%v ctxMatched=%v", err, tier.gotFilesCtx == ctx)
	}
	if _, err := h.readSnapshotFile(ctx, proto.SnapshotParams{SnapshotID: "snap_1", Path: "/a"}); err != context.Canceled || tier.gotReadCtx != ctx {
		t.Fatalf("readSnapshotFile: err=%v ctxMatched=%v", err, tier.gotReadCtx == ctx)
	}
}
