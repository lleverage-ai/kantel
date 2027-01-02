package agent

import (
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/network"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// stuckTier is the microVM tier itself, on a stand-in for Firecracker that doesn't go once it is killed, until letGo. It has
// a snapshot, snap_1, which runs is run as it is restored.
func stuckTier(t *testing.T, h *Host, runs string) (m *microvm.Manager, letGo func()) {
	t.Helper()
	was := fc.KilledExit
	fc.KilledExit = 200 * time.Millisecond
	t.Cleanup(func() { fc.KilledExit = was })
	// A short directory: a Unix socket's path is at most 108 bytes.
	root, err := os.MkdirTemp("", "kh")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	netm, err := network.New("10.231.0.0/16", 3129, true)
	if err != nil {
		t.Fatal(err)
	}
	m, err = microvm.New(microvm.Config{Root: root, SpoolMaxMiB: -1, Network: netm, Firecracker: fctest.StandIn(t, root, "", runs), Rootfs: filepath.Join(root, "rootfs.ext4"), Log: slog.New(slog.DiscardHandler), Events: h.sandboxEvent})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	snap := filepath.Join(root, "snapshots", "snap_1")
	if err := os.MkdirAll(snap, 0o700); err != nil {
		t.Fatal(err)
	}
	rec, _ := json.Marshal(map[string]any{"id": "snap_1", "sandboxId": "sbx_from", "kind": "saved", "memory": true, "tier": microvm.Tier, "size": "default"})
	for name, text := range map[string]string{"state": "state", "mem": "mem", fc.DiskFile: "disk", "meta.json": string(rec)} {
		if err := os.WriteFile(filepath.Join(snap, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	h.tiers[microvm.Tier] = m
	return m, fctest.StickStandIns(t, root)
}

// An upgrade undone whose microVM's VM doesn't go is neither failed nor done until it has: the isolate is held, and is the
// sandbox, Kantel hears nothing of the microVM, and its settling, asked again, sees the microVM gone and lets the isolate go.
func TestAnUpgradesVMThatDoesntGoHoldsItsIsolate(t *testing.T) {
	h, iso, _, events := newUpgradeHost(t)
	mv, letGo := stuckTier(t, h, "")
	// Undone for its guest agent, which says nothing of what an upgrade into a snapshot needs.
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", Size: "default", From: "snap_1"}); codeOf(err) != proto.ErrUnavailable {
		t.Fatalf("answered %v", err)
	}
	ref := proto.UpgradeRef{SandboxID: "sbx_up", OperationID: "upg_1"}
	if err := call(t, h, proto.MethodUpgradeSettle, ref); codeOf(err) != proto.ErrUnavailable {
		t.Fatalf("settled with its VM there: %v", err)
	}
	if err := call(t, h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_up"}); codeOf(err) != proto.ErrUnavailable {
		t.Fatalf("deleted with its VM there: %v", err)
	}
	isIsolateAlone(t, h)
	if iso.frozen != "upg_1" {
		t.Errorf("held by %q", iso.frozen)
	}
	letGo()
	eventually(t, "its VM's end", func() bool { return mv.StillEnding("sbx_up") == nil })
	if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "failed" {
		t.Errorf("settled %+v", out)
	}
	if mv.Has("sbx_up") || iso.frozen != "" || len(*events) != 0 {
		t.Errorf("microVM there %v, held by %q, told Kantel %+v", mv.Has("sbx_up"), iso.frozen, *events)
	}
	isIsolateAlone(t, h)
}

// A delete of what a create that failed left isn't told that there is nothing until its VM has gone, whichever placement it
// names; one of an isolate has nothing to wait for.
func TestADeleteWaitsForAFailedCreatesVM(t *testing.T) {
	h := newLifecycleHost(t, newLifecycleTier())
	mv, letGo := stuckTier(t, h, "exit 1")
	if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Size: "default", From: "snap_1", Admission: "adm_1"}); err == nil {
		t.Fatal("no error")
	}
	for _, p := range []proto.DeleteParams{{SandboxID: "sbx_1"}, {SandboxID: "sbx_1", Admission: "adm_1"}} {
		if err := call(t, h, proto.MethodDelete, p); codeOf(err) != proto.ErrUnavailable {
			t.Errorf("%+v was answered %v", p, err)
		}
	}
	if err := call(t, h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Tier: isolate.Tier}); codeOf(err) != proto.ErrNotFound {
		t.Errorf("an isolate's delete was answered %v", err)
	}
	letGo()
	eventually(t, "its VM's end", func() bool { return mv.StillEnding("sbx_1") == nil })
	if err := call(t, h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Admission: "adm_1"}); codeOf(err) != proto.ErrNotFound {
		t.Errorf("once it had gone it was answered %v", err)
	}
}
