package agent

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Call runs one control-plane call. onEvent receives a streamed command's output.
func (h *Host) Call(ctx context.Context, method string, params json.RawMessage, onEvent func(proto.Event)) (any, error) {
	switch method {
	case proto.MethodCreate:
		p, err := decode[proto.CreateParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tier(p.Tier)
		if err != nil {
			return nil, err
		}
		if p.Template != nil && h.tierName(p.Tier) != microvm.Tier {
			return nil, invalid("a sandbox made from a template is a microVM")
		}
		if len(p.Mounts) > 0 && !supportsMounts(t, p.Mounts...) {
			return nil, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("the %s tier on this host doesn't take these mounts", h.tierName(p.Tier))}
		}
		if _, ok := t.(StickyDisks); len(p.StickyDisks) > 0 && !ok {
			return nil, &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("the %s tier on this host has no sticky disks", h.tierName(p.Tier))}
		}
		defer h.lifecycle.lock(p.SandboxID)()
		if _, err := h.tierOf(p.SandboxID); err == nil {
			// Before any CA is made: a new one would replace the CA the running sandbox of that ID trusts.
			return nil, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s already exists on this host", p.SandboxID)}
		}
		if p.Egress != nil {
			if err := h.orderNew(t, p.SandboxID, p.Egress.Revision); err != nil {
				return nil, err
			}
		}
		h.requireProtected(p.SandboxID, p.Egress)
		h.requireSigningVersion(p.SandboxID, p.GitSigning, p.SigningVersion)
		e, fresh, err := h.prepareEgress(h.tierName(p.Tier), p.SandboxID, p.Egress)
		if err != nil {
			return nil, err
		}
		p.Egress = e
		info, err := t.Create(ctx, p)
		if err != nil {
			if fresh {
				_ = h.cas.Forget(p.SandboxID)
			}
			return nil, err
		}
		if err := requireGuest(ctx, t, p); err != nil {
			// Its own context: the call's may be what ended.
			cleanup, cancel := context.WithTimeout(context.Background(), time.Minute)
			defer cancel()
			if derr := t.Delete(cleanup, p.SandboxID); derr != nil {
				h.log.Warn("create: the sandbox its guest agent can't serve couldn't be deleted", "sandbox", p.SandboxID, "err", derr)
			}
			if fresh {
				_ = h.cas.Forget(p.SandboxID)
			}
			return nil, err
		}
		return info, nil
	case proto.MethodUpgrade:
		p, err := decode[proto.UpgradeParams](params)
		if err != nil {
			return nil, err
		}
		return h.upgrade(ctx, p)
	case proto.MethodUpgradeSettle:
		p, err := decode[proto.UpgradeRef](params)
		if err != nil {
			return nil, err
		}
		return h.settleUpgrade(ctx, p)
	case proto.MethodUpgradeFreeze, proto.MethodUpgradeThaw:
		p, err := decode[proto.UpgradeRef](params)
		if err != nil {
			return nil, err
		}
		// Both under the lifecycle lock, so a thaw (a rollback, perhaps on a new connection) can't answer before a
		// freeze still waiting for a command or file write has frozen the isolate after it. The freeze can wait under
		// it: commands and file writes take none.
		defer h.lifecycle.lock(p.SandboxID)()
		if method == proto.MethodUpgradeFreeze {
			return map[string]bool{"ok": true}, h.freezeIsolate(p)
		}
		return map[string]bool{"ok": true}, h.thawIsolate(p)
	case proto.MethodStop:
		p, err := decode[proto.StopParams](params)
		if err != nil {
			return nil, err
		}
		// With the other lifecycle calls, so a start or resume's look at whether the sandbox runs holds while it acts.
		defer h.lifecycle.lock(p.SandboxID)()
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		snap, err := t.Stop(ctx, p)
		if err == nil {
			// Its values and signing key aren't needed until it runs again; its CA is, as the guest trusts that one.
			h.forgetSecrets(p.SandboxID)
			h.forgetSigning(p.SandboxID)
		}
		return snap, err
	case proto.MethodEgress:
		p, err := decode[proto.ResumeParams](params)
		if err != nil {
			return nil, err
		}
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, h.setEgress(ctx, t, name, p)
	case proto.MethodEnv:
		p, err := decode[proto.EnvParams](params)
		if err != nil {
			return nil, err
		}
		if p.SandboxID == "" {
			return nil, invalid("sandbox.env needs sandboxId")
		}
		// With the lifecycle calls, so a boot's identity and this rewrite of the guest's file can't cross.
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, h.setEnv(ctx, t, name, p)
	case proto.MethodSecrets:
		p, err := decode[proto.SecretsParams](params)
		if err != nil {
			return nil, err
		}
		if p.SandboxID == "" {
			return nil, invalid("sandbox.secrets needs sandboxId")
		}
		// The placeholders stay the same, so nothing in the sandbox changes: the next request fetches the new values.
		if h.secrets != nil {
			h.secrets.Invalidate(p.SandboxID)
			h.secrets.Require(p.SandboxID, p.Version)
		}
		return struct{}{}, nil
	case proto.MethodSigning:
		p, err := decode[proto.SigningParams](params)
		if err != nil {
			return nil, err
		}
		if p.SandboxID == "" {
			return nil, invalid("sandbox.signing needs sandboxId")
		}
		// With the lifecycle calls, so a boot's identity and this change to the guest's Git configuration can't cross.
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, h.setSigning(ctx, t, name, p)
	case proto.MethodResume, proto.MethodStart:
		p, err := decode[proto.ResumeParams](params)
		if err != nil {
			return nil, err
		}
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		// A rebase onto images this host hasn't taken is refused before anything changes (the tier checks again as it
		// relinks).
		if method == proto.MethodStart && p.Rebase && p.RebaseTo != "" {
			if err := h.rebaseTarget(p.SandboxID, p.RebaseTo); err != nil {
				return nil, err
			}
		}
		revision := revisionOf(p)
		// A boot with a revision states the sandbox's egress, none being the host's default; one without an egress
		// and without a revision keeps the egress it has, CA certificate included.
		states := p.Egress != nil || revision > 0
		if info, err := t.Get(p.SandboxID); err == nil && info.State == proto.StateRunning {
			// Running already, the tier changes nothing, so neither does the host: not its CA, nor what it holds. A reset
			// (a recovery, or a guest that doesn't answer) boots it again with the egress it has.
			states = false
		}
		if states {
			ok, err := h.orderEgress(t, p.SandboxID, revision)
			if err != nil {
				return nil, err
			}
			// Stale (read before an egress the host has taken since: a sandbox.egress while it was stopped, a clear):
			// it boots with that one.
			states = ok
		}
		p.Egress = withRevision(p.Egress, revision)
		if !states {
			p.Egress = nil
		} else if p.Egress == nil {
			// The host's default from now: the egress it had goes, as a sandbox.egress clear does, before it boots.
			if h.cas != nil {
				_ = h.cas.Forget(p.SandboxID)
			}
			if err := t.SetEgress(p.SandboxID, nil); err != nil {
				return nil, err
			}
		} else {
			h.requireProtected(p.SandboxID, p.Egress)
			if p.Egress, _, err = h.prepareEgress(name, p.SandboxID, p.Egress); err != nil {
				return nil, err
			}
		}
		if p.ClearGitSigning || p.GitSigning != nil {
			ver := signingVersionOf(p.GitSigning, p.SigningVersion)
			if ver > 0 && ver < h.acceptedSigningVersion(t, p.SandboxID) {
				p.GitSigning = nil
				p.ClearGitSigning = false
				p.SigningVersion = 0
			} else {
				if p.ClearGitSigning && h.signing != nil {
					h.signing.Store().Invalidate(p.SandboxID)
				}
				h.requireSigningVersion(p.SandboxID, p.GitSigning, ver)
			}
		}
		return t.Resume(ctx, p, method == proto.MethodStart)
	case proto.MethodFork:
		p, err := decode[proto.ForkParams](params)
		if err != nil {
			return nil, err
		}
		defer h.lifecycle.lock(p.SandboxID, p.NewID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err != nil {
			return nil, err
		}
		if _, err := h.tierOf(p.NewID); err == nil {
			return nil, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s already exists on this host", p.NewID)}
		}
		if p.Egress == nil {
			// Inherited, as the tier would, but resolved here, in every tier, so the fork's CA is made for what it
			// inherits and its revision is ordered like a given one.
			if p.Egress, err = h.inheritedEgress(t, p.SandboxID); err != nil {
				return nil, err
			}
		}
		if p.Egress != nil {
			if err := h.orderNew(t, p.NewID, p.Egress.Revision); err != nil {
				return nil, err
			}
		}
		h.requireProtected(p.NewID, p.Egress)
		h.requireSigningVersion(p.NewID, p.GitSigning, p.SigningVersion)
		// The fork gets its own CA: its parent's would let one sandbox's key be used for another's traffic.
		e, fresh, err := h.prepareEgress(name, p.NewID, p.Egress)
		if err != nil {
			return nil, err
		}
		p.Egress = e
		info, err := t.Fork(ctx, p)
		if err != nil {
			if fresh {
				_ = h.cas.Forget(p.NewID)
			}
			return nil, err
		}
		return info, nil
	case proto.MethodDelete:
		p, err := decode[proto.DeleteParams](params)
		if err != nil {
			return nil, err
		}
		defer h.lifecycle.lock(p.SandboxID)()
		t, name, err := h.tierOfNamed(p.SandboxID)
		if err == nil && p.Tier != "" && name != p.Tier {
			return nil, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no %s sandbox %s on this host", p.Tier, p.SandboxID)}
		}
		if err != nil {
			// A source's cleanup (exported, or of a tier) finds nothing of its own: an import under way here is a later
			// move's, left as it is.
			if p.Exported != "" || p.Tier != "" {
				return nil, err
			}
			// Only an import of it from another host under way here (a move rolled back): that ends, and the delete is done.
			if mover, ok := h.tiers[microvm.Tier].(SandboxMover); ok {
				if mover.(Tier).Delete(ctx, p.SandboxID) == nil {
					return map[string]bool{"ok": true}, nil
				}
			}
			return nil, err
		}
		// The isolate an upgrade to another host left goes as one upgraded here does, its snapshots kept; so does a
		// microVM moved to another host.
		if source, ok := t.(upgradeSource); ok && p.KeepSnapshots {
			err = source.Dispose(p.SandboxID)
		} else if moved, ok := t.(SandboxMover); ok && p.Exported != "" {
			err = moved.DeleteExported(p.SandboxID, p.Exported)
		} else if moved, ok := t.(SandboxMover); ok && p.KeepSnapshots {
			err = moved.DeleteMoved(p.SandboxID)
		} else {
			err = t.Delete(ctx, p.SandboxID)
		}
		if err != nil {
			return nil, err
		}
		h.forgetSandbox(p.SandboxID)
		return map[string]bool{"ok": true}, nil
	case proto.MethodGet:
		p, err := decode[proto.SandboxRef](params)
		if err != nil {
			return nil, err
		}
		return h.Sandbox(p.SandboxID)
	case proto.MethodList:
		return h.List(), nil
	case proto.MethodMountsRefresh:
		p, err := decode[proto.MountsRefreshParams](params)
		if err != nil {
			return nil, err
		}
		return h.refreshMounts(ctx, p)
	case proto.MethodExec:
		p, err := decode[proto.ExecParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		var onOutput func(string, string)
		if p.Stream && onEvent != nil {
			onOutput = func(stdout, stderr string) {
				onEvent(proto.Event{Kind: "exec.output", Stdout: stdout, Stderr: stderr})
			}
		}
		if p.CommandID != "" {
			return h.runCommand(ctx, t, p, onOutput)
		}
		return t.Exec(ctx, p, onOutput)
	case proto.MethodExecGet:
		p, err := decode[proto.ExecRef](params)
		if err != nil {
			return nil, err
		}
		return h.commandStatus(ctx, p, onEvent)
	case proto.MethodExecKill:
		p, err := decode[proto.ExecRef](params)
		if err != nil {
			return nil, err
		}
		return h.killCommand(ctx, p)
	case proto.MethodExecOutput:
		p, err := decode[proto.ExecOutputParams](params)
		if err != nil {
			return nil, err
		}
		return h.commandOutput(ctx, p)
	case proto.MethodFileRead:
		p, err := decode[proto.FileParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		if p.Offset < 0 || p.Length < 0 {
			return nil, invalid("offset and length can't be negative")
		}
		data, mode, size, err := t.ReadFile(ctx, p)
		if err != nil {
			return nil, err
		}
		// fileSize, the whole file's, also tells the control plane this host reads ranges: one from before them answers
		// the whole file whatever it was asked.
		return map[string]any{
			"data": base64.StdEncoding.EncodeToString(data), "mode": mode, "size": len(data), "fileSize": size,
		}, nil
	case proto.MethodFileWrite:
		p, err := decode[proto.FileParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		data, err := base64.StdEncoding.DecodeString(p.Data)
		if err != nil {
			return nil, invalid("data isn't base64")
		}
		if p.Fence > 0 {
			return h.fencedWrite(ctx, t, p, data)
		}
		return map[string]bool{"ok": true}, t.WriteFile(ctx, p, data)
	case proto.MethodFilePart, proto.MethodFileComplete, proto.MethodFileAbort:
		p, err := decode[proto.FilePartParams](params)
		if err != nil {
			return nil, err
		}
		return h.fileParts(ctx, method, p)
	case proto.MethodFileExtract:
		p, err := decode[proto.FileExtractParams](params)
		if err != nil {
			return nil, err
		}
		if !filepath.IsAbs(p.Archive) || !filepath.IsAbs(p.Target) {
			return nil, invalid("sandbox.files.extract needs an absolute archive and target")
		}
		extractor, err := h.archiveExtractor(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, extractor.ExtractArchive(ctx, p)
	case proto.MethodFileDelete:
		p, err := decode[proto.FileParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, t.DeleteFile(ctx, p)
	case proto.MethodFileList:
		p, err := decode[proto.FileParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		entries, err := t.ListFiles(ctx, p)
		return map[string]any{"entries": entries}, err
	case proto.MethodProcesses:
		p, err := decode[proto.ProcessesParams](params)
		if err != nil {
			return nil, err
		}
		return h.listProcesses(ctx, p)
	case proto.MethodSnapshotList:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		var out []proto.SnapshotInfo
		shared := []proto.SharedBytes{}
		for _, name := range h.order {
			// Each snapshot as it is on the disk now, where the tier measures it (FeatureSnapshotSizes).
			if measured, ok := h.tiers[name].(SnapshotMeasurer); ok {
				snaps, groups := measured.MeasuredSnapshots(p.SandboxID)
				out = append(out, snaps...)
				shared = append(shared, groups...)
			} else {
				out = append(out, h.tiers[name].Snapshots(p.SandboxID)...)
			}
		}
		return map[string]any{"snapshots": out, "shared": shared}, nil
	case proto.MethodSnapshotSave:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOf(p.SandboxID)
		if err != nil {
			return nil, err
		}
		return t.SaveSnapshot(ctx, p)
	case proto.MethodSnapshotKeep:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOfSnapshot(p.From)
		if err != nil {
			return nil, err
		}
		return t.KeepSnapshot(ctx, p)
	case proto.MethodSnapshotDel:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOfSnapshot(p.SnapshotID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": true}, t.DeleteSnapshot(p.SnapshotID)
	case proto.MethodSnapshotTree:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOfSnapshot(p.SnapshotID)
		if err != nil {
			return nil, err
		}
		entries, err := t.SnapshotFiles(p.SnapshotID, p.Path)
		return map[string]any{"entries": entries}, err
	case proto.MethodSnapshotRead:
		p, err := decode[proto.SnapshotParams](params)
		if err != nil {
			return nil, err
		}
		t, err := h.tierOfSnapshot(p.SnapshotID)
		if err != nil {
			return nil, err
		}
		data, err := t.SnapshotRead(p.SnapshotID, p.Path)
		if err != nil {
			return nil, err
		}
		return map[string]any{"data": base64.StdEncoding.EncodeToString(data), "size": len(data)}, nil
	case proto.MethodStickyCommit:
		p, err := decode[proto.StickyCommitParams](params)
		if err != nil {
			return nil, err
		}
		// The whole call, queued behind another commit of the sandbox's or not, within the control plane's time for
		// it: its trim takes only what leaves the freeze its lease, and its map's wait what is left.
		ctx, cancel := context.WithTimeout(ctx, stickyCommitAnswerWait)
		defer cancel()
		var sticky StickyDisks
		res, err := func() (proto.StickyCommitResult, error) {
			// With the lifecycle calls: a stop waits for the commit's freeze, clone and thaw.
			defer h.lifecycle.lock(p.SandboxID)()
			t, err := h.tierOf(p.SandboxID)
			if err != nil {
				return proto.StickyCommitResult{}, err
			}
			var ok bool
			if sticky, ok = t.(StickyDisks); !ok {
				return proto.StickyCommitResult{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("sandbox %s has no sticky disk %s", p.SandboxID, p.DiskID)}
			}
			return sticky.CommitSticky(ctx, p)
		}()
		if err != nil {
			return nil, err
		}
		// Its map, after the lock: the sandbox's other calls don't wait for it.
		res.MapDigest = sticky.StickyMapDigest(ctx, p.DiskID, p.Version)
		return res, nil
	case proto.MethodStickyDelete:
		p, err := decode[proto.StickyDeleteParams](params)
		if err != nil {
			return nil, err
		}
		sticky, ok := h.tiers[microvm.Tier].(StickyDisks)
		if !ok {
			return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "this host has no sticky disks"}
		}
		return map[string]any{}, sticky.DeleteSticky(p)
	case proto.MethodDiskFetch:
		return h.diskFetch(params)
	case proto.MethodSandboxExport:
		return h.sandboxExport(ctx, params)
	case proto.MethodSandboxExportDelete:
		return h.sandboxExportDelete(params)
	case proto.MethodSandboxImport:
		return h.sandboxImport(ctx, params)
	case proto.MethodSandboxImportCancel:
		return h.sandboxImportCancel(params)
	case proto.MethodSandboxMemory:
		return h.sandboxMemory(params)
	case proto.MethodHostImages:
		return h.hostImages(params)
	case proto.MethodTemplateBuild, proto.MethodTemplateDelete:
		return h.templateCall(ctx, method, params)
	}
	return nil, &proto.Error{Code: proto.ErrUnsupported, Message: "unknown method " + method}
}

func decode[T any](raw json.RawMessage) (T, error) {
	var v T
	if err := json.Unmarshal(raw, &v); err != nil {
		return v, invalid("bad params: %v", err)
	}
	return v, nil
}

func invalid(format string, args ...any) error {
	return &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf(format, args...)}
}
