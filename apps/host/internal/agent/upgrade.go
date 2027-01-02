package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Upgrading an isolate to a microVM on this host (sandbox.upgrade, FeatureIsolateUpgrade): the isolate is frozen (its
// commands and writes refused, any under way waited for), the microVM is made as sandbox.create makes one, with the
// isolate's sandbox ID; the isolate's files go from the host's blob store into the microVM as a tar streamed to its
// guest agent, which extracts it at proto.UpgradeWorkspace with its own code (as sandbox.files.extract does);
// /workspace becomes a link to it, which that agent makes too; and only then does the isolate go. Nothing passes through Kantel. Until the end the
// isolate is as it was, and the host sends no event for the ID, so Kantel never sees a half-made microVM or a deleted
// isolate; a failure deletes what was made, thaws the isolate and answers why.
//
// So while one is under way, or stopped short, the ID is on both tiers, and what is on the disk says which is the sandbox:
// its isolate, held still (Freeze), until the outcome kept says done; its microVM from then on (onBothTiers). The freeze
// with no outcome is also what says that the microVM is still to be deleted, so it is never let go, nor the upgrade said
// to have failed, before that is done. What is left of one that stopped short, whoever's turn is next ends first
// (endUpgrade): the host as it starts, the settling, another upgrade, a delete.
//
// Each upgrade has Kantel's operation ID, and its outcome is kept on disk (Root/upgrades/<sandbox>.json) before it is
// answered, so an answer Kantel never got is not an unknown: sandbox.upgrade sent again answers the same outcome, and
// sandbox.upgrade.settle answers it, waiting for one under way, or rolls back and fails one that never finished (or
// never came), so it can't land after Kantel has given up on it. Rolled back is said only where the isolate is there to be
// the sandbox again: an upgrade that was done stays done though its microVM can't be found, and what a tier couldn't read as
// the host started (unread) is never taken for what isn't there.
//
// The microVM may start from one of this host's microVM snapshots (From) or a template (Template), as a create from
// them does (FeatureIsolateUpgradeFrom), its memory restored where the snapshot holds it: the files go in after it
// runs, laid over what the snapshot has at UpgradeWorkspace (an isolate's file replaces the snapshot's, nothing of the
// snapshot's is deleted). The files go only into a real directory there: the guest agent extracts them with
// RealTarget, refusing a link at UpgradeWorkspace or any directory above it, and holding the directory it checked for
// as long as it writes. That agent is the snapshot's (its image's on a cold boot, unless the host injects its own; the
// very process its memory held on a restore; a template's, whose setup ran in it), so an upgrade into a snapshot or a
// template first requires it to report GuestFeatureRealTarget (requireGuest): one too old to is refused before a file
// is written, the microVM deleted and the isolate thawed. Without either, the microVM is the host's own image, in which
// nothing of the account's has run and which has no link there, so any agent does.

// upgradeSource is the isolate tier as an upgrade's source.
type upgradeSource interface {
	ExportTar(id string, w io.Writer) (entries int, bytes int64, err error)
	Dispose(id string) error
	Freeze(id, opID string, wait time.Duration) error
	Thaw(id, opID string, over bool) error
	FrozenBy(id string) string
}

// upgradeStaging is where the tar is written in the microVM before its guest agent extracts it (and removes it).
const upgradeStaging = "/tmp/.kantel-upgrade.tar"

// upgradeFreezeWait is how long an upgrade waits for an isolate's command or write under way to end.
const upgradeFreezeWait = 2 * time.Minute

// upgradeGuestWait is how long an upgrade waits for its new microVM's guest to say what it can do, and to link /workspace:
// each an answer at once, but from a busy host. Past it the upgrade is undone.
var upgradeGuestWait = time.Minute

// upgradeLink makes /workspace a link to the upgraded files, as root, where the microVM's guest agent is from before it
// did (proto.FileExtractParams.LinkWorkspace): an empty directory there is replaced, one with files is left and refused.
const upgradeLink = `set -e
if [ -d /workspace ] && [ ! -L /workspace ]; then rmdir /workspace; fi
ln -sfn ` + proto.UpgradeWorkspace + ` /workspace`

// upgradeRecord is an upgrade's outcome as the host keeps it.
type upgradeRecord struct {
	OperationID string       `json:"operationId"`
	State       string       `json:"state"`
	Code        string       `json:"code,omitempty"`
	Error       string       `json:"error,omitempty"`
	Moved       *proto.Moved `json:"moved,omitempty"`
	At          int64        `json:"at"`
}

func (h *Host) upgradeRecordPath(id string) string {
	return filepath.Join(h.cfg.Root, "upgrades", id+".json")
}

// readUpgrade is the sandbox's last upgrade's outcome, nil where none was kept. One kept that can't be read is an error.
func (h *Host) readUpgrade(id string) (*upgradeRecord, error) {
	raw, err := os.ReadFile(h.upgradeRecordPath(id))
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var rec upgradeRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return nil, err
	}
	return &rec, nil
}

// outcomeOf is upgrade op's kept outcome, nil where it has none. Where what was kept can't be read, a microVM there with
// no isolate says it was done (the isolate goes only after that is kept); anything else is an error, never none, so
// nothing is made, deleted or settled over an outcome that may be another.
func (h *Host) outcomeOf(id, op string, mv Tier) (*upgradeRecord, error) {
	rec, err := h.readUpgrade(id)
	if err == nil {
		if rec == nil || rec.OperationID != op {
			return nil, nil
		}
		return rec, nil
	}
	h.log.Warn("upgrade: the outcome kept can't be read", "sandbox", id, "err", err)
	iso := h.tiers[isolate.Tier]
	_, isolateErr := iso.Get(id)
	if _, err := mv.Get(id); err == nil && codeOf(isolateErr) == proto.ErrNotFound && unread(iso, id) == nil {
		return &upgradeRecord{OperationID: op, State: "done"}, nil
	}
	return nil, upgradeUnread(id, err)
}

// unreadTier is a tier that says why what it has of a sandbox isn't known, where its record couldn't be read: nil where it has
// the sandbox, and where it has nothing of it.
type unreadTier interface{ Unread(id string) error }

var _, _ unreadTier = (*isolate.Manager)(nil), (*microvm.Manager)(nil)

// unread is a tier's Unread, nil where it can't say.
func unread(t Tier, id string) error {
	if u, ok := t.(unreadTier); ok {
		return u.Unread(id)
	}
	return nil
}

func (h *Host) writeUpgrade(id string, rec upgradeRecord) error {
	rec.At = time.Now().UnixMilli()
	raw, _ := json.Marshal(rec)
	if err := os.MkdirAll(filepath.Dir(h.upgradeRecordPath(id)), 0o700); err != nil {
		return err
	}
	return fsutil.WriteFileDurably(h.upgradeRecordPath(id), raw, 0o600)
}

func validUpgrade(id, op string) error {
	if id == "" || op == "" || strings.ContainsAny(id, "/\\.") {
		return invalid("an upgrade needs a sandboxId and an operationId")
	}
	return nil
}

// upgradeTiers are the isolate tier (as a source) and the microVM tier (as a target, streaming and extracting).
func (h *Host) upgradeTiers() (upgradeSource, Tier, FileStreamer, ArchiveExtractor, error) {
	iso, _ := h.tiers[isolate.Tier].(upgradeSource)
	mv, ok := h.tiers[microvm.Tier]
	if !ok {
		return nil, nil, nil, nil, &proto.Error{Code: proto.ErrUnsupported, Message: "this host runs no microVMs"}
	}
	streamer, okStream := mv.(FileStreamer)
	extractor, okExtract := mv.(ArchiveExtractor)
	if iso == nil || !okStream || !okExtract {
		return nil, nil, nil, nil, &proto.Error{Code: proto.ErrUnsupported, Message: "this host can't make a microVM from an isolate"}
	}
	return iso, mv, streamer, extractor, nil
}

// onBothTiers is the upgrade that left id on both tiers, "" where none did, and whether its outcome is kept as done: the
// microVM is then the sandbox, and until then the isolate is. An outcome that can't be read isn't done, and is an error
// to who would delete either.
func (h *Host) onBothTiers(id string) (op string, done bool, err error) {
	source, ok := h.tiers[isolate.Tier].(upgradeSource)
	if !ok {
		return "", false, nil
	}
	mv, ok := h.tiers[microvm.Tier]
	if !ok {
		return "", false, nil
	}
	// The microVM first: an isolate that is alone isn't waited for (FrozenBy), as its stop or snapshot may hold it.
	if !mv.Has(id) {
		return "", false, nil
	}
	if op = source.FrozenBy(id); op == "" {
		return "", false, nil
	}
	rec, err := h.readUpgrade(id)
	return op, err == nil && rec != nil && rec.OperationID == op && rec.State == "done", err
}

// staged says id's microVM is one an upgrade is making, or left unfinished: its isolate is the sandbox (onBothTiers).
func (h *Host) staged(id string) bool {
	op, done, _ := h.onBothTiers(id)
	return op != "" && !done
}

// endUpgrade leaves id on one tier, where an upgrade that stopped short left it on both: done, its isolate goes; else its
// microVM does, and then the isolate runs again and the upgrade is kept as failed. Called with the sandbox's lifecycle
// lock held, so none is under way.
func (h *Host) endUpgrade(ctx context.Context, id string) error {
	op, done, err := h.onBothTiers(id)
	if op == "" {
		return nil
	}
	if err != nil {
		return upgradeUnread(id, err)
	}
	source := h.tiers[isolate.Tier].(upgradeSource)
	if done {
		if err := source.Dispose(id); err != nil {
			return fmt.Errorf("removing the isolate that sandbox %s was before its upgrade: %w", id, err)
		}
		return nil
	}
	// Kantel has heard nothing of the microVM.
	defer h.holdEvents(id)()
	if err := h.tiers[microvm.Tier].Delete(ctx, id); err != nil {
		return fmt.Errorf("deleting the microVM an upgrade of sandbox %s left: %w", id, err)
	}
	return h.rolledBack(source, proto.UpgradeRef{SandboxID: id, OperationID: op})
}

// undoUpgrade is endUpgrade for who only needs the microVM of one that never finished gone: an isolate still to be removed
// changes nothing of an upgrade that is done.
func (h *Host) undoUpgrade(ctx context.Context, id string) error {
	err := h.endUpgrade(ctx, id)
	if _, done, _ := h.onBothTiers(id); done {
		h.log.Warn("upgrade: done, with its isolate still to be removed", "sandbox", id, "err", err)
		return nil
	}
	return err
}

// endUpgrades is endUpgrade for every upgrade the host's previous run left, before the host takes calls.
func (h *Host) endUpgrades() {
	iso, ok := h.tiers[isolate.Tier]
	if !ok {
		return
	}
	for _, info := range iso.List() {
		if err := h.endUpgrade(context.Background(), info.ID); err != nil {
			h.log.Warn("upgrade: what the host's previous run left of one is still there", "sandbox", info.ID, "err", err)
		}
	}
}

// rolledBack lets go the isolate of an upgrade that never finished, its microVM gone, and keeps it as failed, so the
// operation sent late can't start.
func (h *Host) rolledBack(source upgradeSource, p proto.UpgradeRef) error {
	if err := h.thawOver(source, p); err != nil {
		return err
	}
	return h.writeUpgrade(p.SandboxID, upgradeRecord{OperationID: p.OperationID, State: "failed", Code: proto.ErrUnavailable, Error: upgradeUndone})
}

const upgradeUndone = "the upgrade didn't finish on its host, which rolled it back"

// upgradeUnread is an upgrade's outcome that can't be read, over which nothing is made, deleted or settled.
func upgradeUnread(id string, err error) error {
	return &proto.Error{Code: proto.ErrUnavailable, Message: fmt.Sprintf("what became of sandbox %s's upgrade can't be read on its host: %v", id, err)}
}

// recorded answers an upgrade's kept outcome: the microVM or the error.
func (h *Host) recorded(id string, rec *upgradeRecord, mv Tier) (proto.SandboxInfo, error) {
	if rec.State != "done" {
		code := rec.Code
		if code == "" {
			code = proto.ErrConflict
		}
		return proto.SandboxInfo{}, &proto.Error{Code: code, Message: rec.Error}
	}
	info, err := mv.Get(id)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	info.Moved = rec.Moved
	return info, nil
}

func codeOf(err error) string {
	var pe *proto.Error
	if errors.As(err, &pe) {
		return pe.Code
	}
	return ""
}

func (h *Host) upgrade(ctx context.Context, p proto.UpgradeParams) (proto.SandboxInfo, error) {
	if p.Tier != "" && p.Tier != microvm.Tier {
		return proto.SandboxInfo{}, invalid("an isolate is upgraded to a microVM, not %s", p.Tier)
	}
	p.Tier = microvm.Tier
	if err := validUpgrade(p.SandboxID, p.OperationID); err != nil {
		return proto.SandboxInfo{}, err
	}
	if len(p.Mounts) > 0 {
		return proto.SandboxInfo{}, invalid("an upgrade makes a microVM with no mounts")
	}
	if p.From != "" && p.Template != nil {
		return proto.SandboxInfo{}, invalid("an upgrade makes a microVM from a snapshot or a template, not both")
	}
	source, mv, streamer, extractor, err := h.upgradeTiers()
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	defer h.lifecycle.lock(p.SandboxID)()
	if err := h.undoUpgrade(ctx, p.SandboxID); err != nil {
		return proto.SandboxInfo{}, err
	}
	// Sent again: the first's outcome, even if its snapshot has gone since.
	if rec, err := h.outcomeOf(p.SandboxID, p.OperationID, mv); err != nil {
		return proto.SandboxInfo{}, err
	} else if rec != nil {
		return h.recorded(p.SandboxID, rec, mv)
	}
	// Only a microVM's snapshot: an isolate's (its own, perhaps) is no machine to start.
	if p.From != "" {
		if has, err := mv.HasSnapshot(p.From); err != nil {
			return proto.SandboxInfo{}, err
		} else if !has {
			return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: fmt.Sprintf("no microVM snapshot %s on this host", p.From)}
		}
	}
	_, name, err := h.tierOfNamed(p.SandboxID)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	if name != isolate.Tier {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s is a %s, not an isolate", p.SandboxID, name)}
	}
	// What failed is kept, so the same operation sent again answers it rather than trying again.
	failed := func(err error) (proto.SandboxInfo, error) {
		code := codeOf(err)
		if code == "" {
			code = proto.ErrUnavailable
		}
		if werr := h.writeUpgrade(p.SandboxID, upgradeRecord{OperationID: p.OperationID, State: "failed", Code: code, Error: err.Error()}); werr != nil {
			h.log.Warn("upgrade: its failure couldn't be kept", "sandbox", p.SandboxID, "err", werr)
		}
		return proto.SandboxInfo{}, err
	}
	began := time.Now()
	release := h.holdEvents(p.SandboxID)
	defer release()
	// letGo is failed once the isolate is thawed. Not over: an upgrade this host has no room for goes on to another, which
	// holds the isolate for it again. Any other Kantel settles, which has a thaw that couldn't be saved done again
	// (settleUpgrade): so that is why such a one failed, whatever else was, and it goes on nowhere.
	letGo := func(cause error) (proto.SandboxInfo, error) {
		if err := source.Thaw(p.SandboxID, p.OperationID, false); err != nil {
			h.log.Warn("upgrade: the isolate couldn't be thawed", "sandbox", p.SandboxID, "err", err)
			cause = &proto.Error{Code: proto.ErrUnavailable, Message: fmt.Sprintf("%v; and that the isolate runs again couldn't be saved: %v", cause, err)}
		}
		return failed(cause)
	}
	if err := source.Freeze(p.SandboxID, p.OperationID, upgradeFreezeWait); err != nil {
		return letGo(err)
	}
	if err := h.orderNew(mv, p.SandboxID, createRevisionOf(p.CreateParams)); err != nil {
		return letGo(err)
	}
	h.takeEgress(p.SandboxID, p.Egress)
	h.requireSigning(p.SandboxID, p.GitSigning)
	e, fresh, err := h.prepareEgress(microvm.Tier, p.SandboxID, p.Egress)
	if err != nil {
		return letGo(err)
	}
	p.Egress = e
	if err := h.bootsTrusting(mv, microvm.Tier, "", p.SandboxID, e); err != nil {
		if fresh {
			_ = h.cas.Forget(p.SandboxID)
		}
		return letGo(err)
	}
	if (p.From != "" || p.Template != nil) && !slices.Contains(p.GuestFeatures, proto.GuestFeatureRealTarget) {
		p.GuestFeatures = append(slices.Clone(p.GuestFeatures), proto.GuestFeatureRealTarget)
	}
	info, err := mv.Create(ctx, p.CreateParams)
	if err != nil {
		if fresh {
			_ = h.cas.Forget(p.SandboxID)
		}
		return letGo(err)
	}
	made := time.Now()
	undo := func(cause error) (proto.SandboxInfo, error) {
		// Its own context: the call's may be what ended.
		cleanup, cancel := context.WithTimeout(context.Background(), time.Minute)
		defer cancel()
		err := mv.Delete(cleanup, p.SandboxID)
		if fresh {
			_ = h.cas.Forget(p.SandboxID)
		}
		if err != nil {
			// The isolate stays held, which says the microVM is still to go (endUpgrade). Unavailable, which Kantel settles.
			return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrUnavailable, Message: fmt.Sprintf("%v; and the microVM made for it couldn't be deleted yet: %v", cause, err)}
		}
		return letGo(cause)
	}
	if err := requireGuest(ctx, mv, p.CreateParams); err != nil {
		return undo(err)
	}
	moved, linked, err := h.moveFiles(ctx, source, streamer, extractor, p.SandboxID)
	if err != nil {
		return undo(fmt.Errorf("moving the isolate's files into the microVM: %w", err))
	}
	if !linked {
		lctx, cancel := context.WithTimeout(ctx, upgradeGuestWait)
		res, err := mv.Exec(lctx, proto.ExecParams{SandboxID: p.SandboxID, Argv: []string{"sh", "-c", upgradeLink}, User: "root", TimeoutMs: 30_000}, nil)
		cancel()
		if err == nil && res.ExitCode != 0 {
			err = fmt.Errorf("exit %d: %s", res.ExitCode, res.Stderr)
		}
		if err != nil {
			// A snapshot whose /workspace is a directory with files in it, say: those are left alone, so no link is made.
			return undo(fmt.Errorf("linking /workspace to %s: %w", proto.UpgradeWorkspace, err))
		}
	}
	// Kept before the isolate goes and before it is answered: from here the upgrade is done, whatever becomes of the
	// answer.
	if err := h.writeUpgrade(p.SandboxID, upgradeRecord{OperationID: p.OperationID, State: "done", Moved: &moved}); err != nil {
		err = fmt.Errorf("keeping the upgrade's outcome: %w", err)
		// The write may have landed all the same: a microVM the disk may say is the sandbox isn't deleted, and the
		// upgrade's settling goes by what the disk says then.
		if _, done, unread := h.onBothTiers(p.SandboxID); done || unread != nil {
			return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrUnavailable, Message: err.Error()}
		}
		return undo(err)
	}
	// The microVM runs with the files: the isolate goes, without an event (the sandbox lives on with its ID).
	if err := h.endUpgrade(ctx, p.SandboxID); err != nil {
		h.log.Warn("upgrade: the isolate is still to be removed", "sandbox", p.SandboxID, "err", err)
	}
	h.forgetSecrets(p.SandboxID)
	if info.Timings == nil {
		info.Timings = map[string]float64{}
	}
	info.Timings["upgrade.create"] = ms(made.Sub(began))
	info.Timings["upgrade.files"] = ms(time.Since(made))
	info.Timings["upgrade.total"] = ms(time.Since(began))
	info.Moved = &moved
	if now, err := mv.Get(p.SandboxID); err == nil {
		info.State = now.State
	}
	release()
	// What Kantel would have heard from the create, sent now it is done.
	h.sandboxEvent(info)
	return info, nil
}

// settleUpgrade answers an upgrade's outcome for Kantel, which lost its answer: once one under way has ended (the
// lifecycle lock), its kept outcome; else it never finished here, or never came, and it is rolled back (endUpgrade, where
// it left a microVM) and kept as failed.
func (h *Host) settleUpgrade(ctx context.Context, p proto.UpgradeRef) (proto.UpgradeOutcome, error) {
	if err := validUpgrade(p.SandboxID, p.OperationID); err != nil {
		return proto.UpgradeOutcome{}, err
	}
	source, mv, _, _, err := h.upgradeTiers()
	if err != nil {
		return proto.UpgradeOutcome{}, err
	}
	defer h.lifecycle.lock(p.SandboxID)()
	if err := h.undoUpgrade(ctx, p.SandboxID); err != nil {
		return proto.UpgradeOutcome{}, err
	}
	rec, err := h.outcomeOf(p.SandboxID, p.OperationID, mv)
	if err != nil {
		return proto.UpgradeOutcome{}, err
	}
	why := upgradeUndone
	if rec != nil {
		info, err := h.recorded(p.SandboxID, rec, mv)
		if err == nil {
			return proto.UpgradeOutcome{State: "done", Sandbox: &info}, nil
		}
		why = err.Error()
	}
	// From here it is the isolate that Kantel has as the sandbox again.
	if err := unread(mv, p.SandboxID); err != nil {
		return proto.UpgradeOutcome{}, upgradeUnread(p.SandboxID, err)
	}
	if rec == nil {
		if err := h.rolledBack(source, p); err != nil {
			return proto.UpgradeOutcome{}, err
		}
		return proto.UpgradeOutcome{State: "failed", Error: why}, nil
	}
	if rec.State == "done" && !h.tiers[isolate.Tier].Has(p.SandboxID) {
		return proto.UpgradeOutcome{}, upgradeUnread(p.SandboxID, errors.New("it was done, and neither its microVM nor its isolate is there"))
	}
	// The isolate, where it is still there, is held still no longer.
	if err := h.thawOver(source, p); err != nil {
		return proto.UpgradeOutcome{}, err
	}
	return proto.UpgradeOutcome{State: "failed", Error: why}, nil
}

// freezeIsolate and thawIsolate are sandbox.upgrade.freeze and .thaw: an isolate held still while Kantel copies its
// files to a microVM on another host, and let go again if that upgrade rolls back. The caller holds the sandbox's
// lifecycle lock, so a thaw follows a freeze that is still waiting for a command to end.
func (h *Host) freezeIsolate(p proto.UpgradeRef) error {
	if err := validUpgrade(p.SandboxID, p.OperationID); err != nil {
		return err
	}
	source, ok := h.tiers[isolate.Tier].(upgradeSource)
	if !ok {
		return &proto.Error{Code: proto.ErrUnsupported, Message: "this host runs no isolates"}
	}
	if _, name, err := h.tierOfNamed(p.SandboxID); err != nil {
		return err
	} else if name != isolate.Tier {
		return &proto.Error{Code: proto.ErrConflict, Message: fmt.Sprintf("sandbox %s is a %s, not an isolate", p.SandboxID, name)}
	}
	wait := upgradeFreezeWait
	if p.WaitMs > 0 {
		wait = time.Duration(p.WaitMs) * time.Millisecond
	}
	return source.Freeze(p.SandboxID, p.OperationID, wait)
}

func (h *Host) thawIsolate(p proto.UpgradeRef) error {
	if err := validUpgrade(p.SandboxID, p.OperationID); err != nil {
		return err
	}
	source, ok := h.tiers[isolate.Tier].(upgradeSource)
	if !ok {
		return &proto.Error{Code: proto.ErrUnsupported, Message: "this host runs no isolates"}
	}
	return h.thawOver(source, p)
}

// thawOver lets p's isolate go, for an upgrade that never holds it again. One that is gone (the upgrade committed and
// deleted it) has nothing to let go; one whose record can't be read may be held still, once it can be.
func (h *Host) thawOver(source upgradeSource, p proto.UpgradeRef) error {
	if err := source.Thaw(p.SandboxID, p.OperationID, true); codeOf(err) != proto.ErrNotFound {
		return err
	}
	if err := unread(h.tiers[isolate.Tier], p.SandboxID); err != nil {
		return upgradeUnread(p.SandboxID, err)
	}
	return nil
}

func ms(d time.Duration) float64 { return float64(d.Microseconds()) / 1000 }

// moveFiles streams the isolate's tar into the microVM and has its guest agent extract it at UpgradeWorkspace and link
// /workspace to that; linked says it did, which an older agent doesn't.
func (h *Host) moveFiles(ctx context.Context, source upgradeSource, streamer FileStreamer, extractor ArchiveExtractor, id string) (_ proto.Moved, linked bool, _ error) {
	pr, pw := io.Pipe()
	var moved proto.Moved
	exported := make(chan error, 1)
	go func() {
		entries, bytes, err := source.ExportTar(id, pw)
		moved = proto.Moved{Files: entries, Bytes: bytes}
		// A failed export fails the write, which then leaves nothing in place.
		_ = pw.CloseWithError(err)
		exported <- err
	}()
	_, werr := streamer.WriteFileStream(ctx, proto.FileParams{SandboxID: id, Path: upgradeStaging, Mode: 0o600}, pr)
	_ = pr.CloseWithError(errors.New("the write ended"))
	eerr := <-exported
	if eerr != nil {
		return moved, false, eerr
	}
	if werr != nil {
		return moved, false, werr
	}
	done, err := extractor.ExtractArchive(ctx, proto.FileExtractParams{SandboxID: id, Archive: upgradeStaging, Target: proto.UpgradeWorkspace, RealTarget: true, LinkWorkspace: true})
	return moved, done.Linked, err
}

// GuestReporter is a tier whose sandboxes run Kantel's guest agent, which says what it can do (the microVM tier).
type GuestReporter interface {
	GuestFeatures(ctx context.Context, id string) ([]string, error)
}

// requireGuest refuses a sandbox just made from p, as unsupported, unless its guest agent reports each of
// p.GuestFeatures: asked of the agent running in it now (after a restore, the one the snapshot's memory held), before
// anything is written into it. An agent too old to say reports none, and a tier that can't ask has none. The caller
// deletes the sandbox.
func requireGuest(ctx context.Context, t Tier, p proto.CreateParams) error {
	if len(p.GuestFeatures) == 0 {
		return nil
	}
	var have []string
	if r, ok := t.(GuestReporter); ok {
		ctx, cancel := context.WithTimeout(ctx, upgradeGuestWait)
		defer cancel()
		got, err := r.GuestFeatures(ctx, p.SandboxID)
		if err != nil {
			return fmt.Errorf("asking the microVM's guest agent what it can do: %w", err)
		}
		have = got
	}
	for _, want := range p.GuestFeatures {
		if slices.Contains(have, want) {
			continue
		}
		if want == proto.GuestFeatureRealTarget {
			return &proto.Error{Code: proto.ErrUnsupported, Message: olderGuest(p)}
		}
		return &proto.Error{Code: proto.ErrUnsupported, Message: fmt.Sprintf("the microVM's guest agent is older than this needs: it doesn't report %s", want)}
	}
	return nil
}

// olderGuest is why an upgrade into p's snapshot or template is refused when the guest agent running in it predates
// RealTarget, saying what to do about it.
func olderGuest(p proto.CreateParams) string {
	const why = "an older Kantel guest agent, which can't lay an isolate's files into it safely"
	switch {
	case p.From != "":
		return fmt.Sprintf("the snapshot was saved with %s: save it again from a sandbox started afresh on a current host to upgrade into it", why)
	case p.Template != nil:
		return fmt.Sprintf("the template runs %s: build it again on a current host to upgrade into it", why)
	}
	return fmt.Sprintf("the microVM runs %s", why)
}

// upgradesIsolates says the host runs both tiers, its isolates can give their files and its microVMs take them.
func (h *Host) upgradesIsolates() bool {
	iso, okIso := h.tiers[isolate.Tier]
	mv, okMv := h.tiers[microvm.Tier]
	if !okIso || !okMv {
		return false
	}
	_, source := iso.(upgradeSource)
	_, streams := mv.(FileStreamer)
	_, extracts := mv.(ArchiveExtractor)
	return source && streams && extracts
}

// holdEvents keeps the sandbox's events from Kantel until the release it answers (called once or more).
func (h *Host) holdEvents(id string) (release func()) {
	h.mu.Lock()
	if h.held == nil {
		h.held = map[string]int{}
	}
	h.held[id]++
	h.mu.Unlock()
	done := false
	return func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if done {
			return
		}
		done = true
		if h.held[id]--; h.held[id] <= 0 {
			delete(h.held, id)
		}
	}
}
