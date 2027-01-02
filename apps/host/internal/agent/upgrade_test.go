package agent

import (
	"archive/tar"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/isolate"
	"github.com/lleverage-ai/kantel/apps/host/internal/microvm"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// upgradeIsolateTier is an isolate tier with one sandbox's files, directories and links, exported as the isolate tier
// exports them (sorted, so a directory comes before what is in it).
type upgradeIsolateTier struct {
	Tier
	mu       sync.Mutex
	present  map[string]bool
	files    map[string]string
	dirs     []string
	links    map[string]string
	disposed []string
	failTar  error
	frozen   string
	// over are the upgrades none holds it for again; failThaw, what its next thaws fail with, once it is let go.
	over     []string
	failThaw error
	// failDispose is what letting it go fails with, leaving it there; onExport runs as its files are read, and onGet as it
	// is looked for, before it answers.
	failDispose error
	onExport    func()
	onGet       func()
	// onListed runs once it has been listed, before the list is answered.
	onListed func()
	// unread is why what it has of a sandbox isn't known, where that is so.
	unread error
}

func (f *upgradeIsolateTier) Unread(string) error { return f.unread }

func (f *upgradeIsolateTier) Freeze(_, opID string, _ time.Duration) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.frozen != "" && f.frozen != opID {
		return &proto.Error{Code: proto.ErrConflict, Message: "held by another upgrade"}
	}
	if slices.Contains(f.over, opID) {
		return &proto.Error{Code: proto.ErrConflict, Message: "that upgrade is over"}
	}
	f.frozen = opID
	return nil
}

func (f *upgradeIsolateTier) Thaw(id, opID string, over bool) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.present[id] {
		return &proto.Error{Code: proto.ErrNotFound, Message: id}
	}
	if f.frozen == opID {
		f.frozen = ""
	}
	if over {
		f.over = append(f.over, opID)
	}
	return f.failThaw
}

func (f *upgradeIsolateTier) FrozenBy(id string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.present[id] {
		return ""
	}
	return f.frozen
}

func (f *upgradeIsolateTier) Has(id string) bool {
	_, err := f.Get(id)
	return err == nil
}

func (f *upgradeIsolateTier) Get(id string) (proto.SandboxInfo, error) {
	if f.onGet != nil {
		f.onGet()
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.present[id] {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrNotFound, Message: id}
	}
	return proto.SandboxInfo{ID: id, Tier: isolate.Tier, State: proto.StateRunning}, nil
}

func (f *upgradeIsolateTier) EgressOf(string) (*proto.Egress, error) { return nil, nil }

func (f *upgradeIsolateTier) ExportTar(_ string, w io.Writer) (int, int64, error) {
	if f.onExport != nil {
		f.onExport()
	}
	if f.failTar != nil {
		return 0, 0, f.failTar
	}
	var headers []*tar.Header
	for _, name := range f.dirs {
		headers = append(headers, &tar.Header{Name: name + "/", Mode: 0o755, Typeflag: tar.TypeDir})
	}
	for name, content := range f.files {
		headers = append(headers, &tar.Header{Name: name, Mode: 0o644, Size: int64(len(content)), Typeflag: tar.TypeReg})
	}
	for name, target := range f.links {
		headers = append(headers, &tar.Header{Name: name, Mode: 0o777, Linkname: target, Typeflag: tar.TypeSymlink})
	}
	slices.SortFunc(headers, func(a, b *tar.Header) int { return strings.Compare(a.Name, b.Name) })
	tw := tar.NewWriter(w)
	var size int64
	for _, h := range headers {
		if err := tw.WriteHeader(h); err != nil {
			return 0, 0, err
		}
		if h.Typeflag == tar.TypeReg {
			content := f.files[h.Name]
			_, _ = tw.Write([]byte(content))
			size += int64(len(content))
		}
	}
	return len(headers), size, tw.Close()
}

func (f *upgradeIsolateTier) List() []proto.SandboxInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []proto.SandboxInfo
	for id, there := range f.present {
		if there {
			out = append(out, proto.SandboxInfo{ID: id, Tier: isolate.Tier, State: proto.StateRunning})
		}
	}
	if f.onListed != nil {
		f.onListed()
	}
	return out
}

func (f *upgradeIsolateTier) Delete(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.present, id)
	return nil
}

func (f *upgradeIsolateTier) Dispose(id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failDispose != nil {
		return f.failDispose
	}
	delete(f.present, id)
	f.disposed = append(f.disposed, id)
	return nil
}

// upgradeMicrovmTier is a microVM tier whose guest takes a file stream and extracts an archive as the guest agent
// does (guest.ExtractTar), into a directory standing for the guest's root.
type upgradeMicrovmTier struct {
	*lifecycleTier
	root     string
	failLink bool
	// silent: its guest never answers a command.
	silent     bool
	failCreate bool
	// failDelete is what its deletes fail with, each leaving it there with its machine killed, as the microVM tier's
	// does where its directory can't be removed.
	failDelete error
	// onListed runs once it has been listed, before the list is answered.
	onListed func()
	deleted  []string
	// onCreate runs inside a create, as the microVM tier's events are sent while it makes a sandbox.
	onCreate func()
	// snapshots are the tier's snapshots by ID, each its files by path under the guest's root, which a create from it
	// writes into root as a restore leaves its disk.
	snapshots map[string]map[string]string
	// snapshotLinks are a snapshot's links by path under the guest's root, each pointing relative to where it is.
	snapshotLinks map[string]map[string]string
	created       []proto.CreateParams
	// linked: its guest agent made /workspace a link.
	linked bool
	// olderAgent is a guest agent from before RealTarget: it reports no features, and extracts ignoring RealTarget and
	// LinkWorkspace;
	// linkOnExtract are links (by path under the guest's root, pointing relative to where they are) put there as the
	// extraction starts, as what runs in a snapshot restored with its memory might.
	olderAgent    bool
	linkOnExtract map[string]string
	// written counts what went into the guest: file writes and extractions.
	written int
	// unread is why what it has of a sandbox isn't known, where that is so.
	unread error
}

func (f *upgradeMicrovmTier) Unread(string) error { return f.unread }

// GuestFeatures is what its guest agent reports: a current agent's, or none from an older one.
func (f *upgradeMicrovmTier) GuestFeatures(context.Context, string) ([]string, error) {
	if f.olderAgent {
		return nil, nil
	}
	return guest.Features, nil
}

func (f *upgradeMicrovmTier) HasSnapshot(id string) (bool, error) {
	_, ok := f.snapshots[id]
	return ok, nil
}

func (f *upgradeMicrovmTier) Create(ctx context.Context, p proto.CreateParams) (proto.SandboxInfo, error) {
	if f.failCreate {
		return proto.SandboxInfo{}, &proto.Error{Code: proto.ErrCapacity, Message: "no room for the microVM"}
	}
	f.created = append(f.created, p)
	if f.onCreate != nil {
		f.onCreate()
	}
	for name, content := range f.snapshots[p.From] {
		path := filepath.Join(f.root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return proto.SandboxInfo{}, err
		}
		if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
			return proto.SandboxInfo{}, err
		}
	}
	for name, target := range f.snapshotLinks[p.From] {
		path := filepath.Join(f.root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return proto.SandboxInfo{}, err
		}
		if err := os.Symlink(target, path); err != nil {
			return proto.SandboxInfo{}, err
		}
	}
	return f.lifecycleTier.Create(ctx, p)
}

// ListFiles lists a directory under the guest's root as the guest agent does, each entry as it is (a link a link).
func (f *upgradeMicrovmTier) ListFiles(_ context.Context, p proto.FileParams) (proto.FileList, error) {
	dir := filepath.Join(f.root, p.Path)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return proto.FileList{}, &proto.Error{Code: proto.ErrNotFound, Message: err.Error()}
	}
	out := make([]proto.FileEntry, 0, len(entries))
	for _, e := range entries {
		kind := "file"
		switch {
		case e.Type()&os.ModeSymlink != 0:
			kind = "symlink"
		case e.IsDir():
			kind = "dir"
		}
		out = append(out, proto.FileEntry{Name: e.Name(), Path: filepath.Join(p.Path, e.Name()), Type: kind})
	}
	return proto.FileList{Entries: out}, nil
}

func (f *upgradeMicrovmTier) Delete(ctx context.Context, id string) error {
	if f.failDelete != nil {
		f.mu.Lock()
		defer f.mu.Unlock()
		delete(f.running, id)
		f.stopped[id] = true
		return f.failDelete
	}
	f.deleted = append(f.deleted, id)
	return f.lifecycleTier.Delete(ctx, id)
}

func (f *upgradeMicrovmTier) List() []proto.SandboxInfo {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []proto.SandboxInfo
	for id := range f.running {
		out = append(out, proto.SandboxInfo{ID: id, Tier: microvm.Tier, State: proto.StateRunning})
	}
	for id := range f.stopped {
		out = append(out, proto.SandboxInfo{ID: id, Tier: microvm.Tier, State: proto.StateStopped})
	}
	if f.onListed != nil {
		f.onListed()
	}
	return out
}

func (f *upgradeMicrovmTier) ReadFileStream(context.Context, proto.FileParams) (io.ReadCloser, int64, error) {
	return nil, 0, errors.New("unused")
}

func (f *upgradeMicrovmTier) WriteFileStream(_ context.Context, p proto.FileParams, r io.Reader) (int64, error) {
	f.written++
	data, err := io.ReadAll(r)
	if err != nil {
		return 0, err
	}
	path := filepath.Join(f.root, p.Path)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return 0, err
	}
	return int64(len(data)), os.WriteFile(path, data, 0o600)
}

func (f *upgradeMicrovmTier) ExtractArchive(_ context.Context, p proto.FileExtractParams) (proto.FileExtracted, error) {
	if err := f.extract(p); err != nil || f.olderAgent {
		return proto.FileExtracted{OK: err == nil}, err
	}
	if f.failLink {
		return proto.FileExtracted{}, &proto.Error{Code: proto.ErrInvalid, Message: "/workspace has files in it"}
	}
	f.linked = p.LinkWorkspace
	return proto.FileExtracted{OK: true, Linked: p.LinkWorkspace}, nil
}

func (f *upgradeMicrovmTier) extract(p proto.FileExtractParams) error {
	f.written++
	archive := filepath.Join(f.root, p.Archive)
	defer os.Remove(archive)
	for name, target := range f.linkOnExtract {
		path := filepath.Join(f.root, name)
		if err := os.Rename(path, path+".old"); err != nil && !os.IsNotExist(err) {
			return err
		}
		if err := os.Symlink(target, path); err != nil {
			return err
		}
	}
	if p.RealTarget && !f.olderAgent {
		return guest.ExtractTarIntoRealDir(archive, filepath.Join(f.root, p.Target), os.Getuid(), os.Getgid())
	}
	return guest.ExtractTar(archive, filepath.Join(f.root, p.Target), os.Getuid(), os.Getgid())
}

func (f *upgradeMicrovmTier) Exec(ctx context.Context, p proto.ExecParams, out func(string, string)) (proto.ExecResult, error) {
	if f.silent {
		<-ctx.Done()
		return proto.ExecResult{}, ctx.Err()
	}
	res, err := f.lifecycleTier.Exec(ctx, p, out)
	if f.failLink {
		return proto.ExecResult{ExitCode: 1, Stderr: "rmdir: /workspace: Directory not empty"}, nil
	}
	return res, err
}

func newUpgradeHost(t *testing.T) (*Host, *upgradeIsolateTier, *upgradeMicrovmTier, *[]proto.Event) {
	t.Helper()
	iso := &upgradeIsolateTier{present: map[string]bool{"sbx_up": true}, files: map[string]string{"src/a.txt": "hello\n", "notes.md": "# notes\n"}}
	mv := &upgradeMicrovmTier{lifecycleTier: newLifecycleTier(), root: t.TempDir()}
	h := newLifecycleHost(t, mv.lifecycleTier)
	h.tiers = map[string]Tier{microvm.Tier: mv, isolate.Tier: iso}
	h.order = []string{microvm.Tier, isolate.Tier}
	events := &[]proto.Event{}
	var mu sync.Mutex
	h.events = func(e proto.Event) {
		mu.Lock()
		defer mu.Unlock()
		*events = append(*events, e)
	}
	return h, iso, mv, events
}

func upgradeCall(t *testing.T, h *Host, params proto.CreateParams, op ...string) (proto.SandboxInfo, error) {
	t.Helper()
	id := "upg_1"
	if len(op) > 0 {
		id = op[0]
	}
	raw, _ := json.Marshal(proto.UpgradeParams{CreateParams: params, OperationID: id})
	out, err := h.Call(context.Background(), proto.MethodUpgrade, raw, nil)
	if err != nil {
		return proto.SandboxInfo{}, err
	}
	return out.(proto.SandboxInfo), nil
}

// An upgrade makes the microVM with the isolate's ID, streams the isolate's files into it, extracted at
// /home/user/workspace, links /workspace to them as root, then lets the isolate go, and tells Kantel once.
func TestUpgradeMovesTheIsolatesFilesIntoTheMicrovm(t *testing.T) {
	h, iso, mv, events := newUpgradeHost(t)
	if !h.upgradesIsolates() {
		t.Fatal("a host with both tiers says it can't upgrade")
	}
	h.facts = h.makeFacts()
	found := false
	for _, f := range h.facts.Features {
		found = found || f == proto.FeatureIsolateUpgrade
	}
	if !found {
		t.Fatalf("its features %v don't say %s", h.facts.Features, proto.FeatureIsolateUpgrade)
	}
	// An event the microVM tier sends while it is made is held: Kantel hears of it once it's done.
	mv.onCreate = func() {
		h.sandboxEvent(proto.SandboxInfo{ID: "sbx_up", Tier: microvm.Tier, State: proto.StateStarting})
	}
	info, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", Size: "default", Owner: "acct"})
	if err != nil {
		t.Fatal(err)
	}
	if info.ID != "sbx_up" || info.Tier != microvm.Tier || info.State != proto.StateRunning {
		t.Fatalf("answered %+v", info)
	}
	if info.Moved == nil || info.Moved.Files != 2 || info.Moved.Bytes != int64(len("hello\n")+len("# notes\n")) {
		t.Fatalf("moved %+v", info.Moved)
	}
	if info.Timings["upgrade.total"] <= 0 {
		t.Fatalf("timings %v", info.Timings)
	}
	got, err := os.ReadFile(filepath.Join(mv.root, "home", "user", "workspace", "src", "a.txt"))
	if err != nil || string(got) != "hello\n" {
		t.Fatalf("the microVM's src/a.txt: %q %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(mv.root, upgradeStaging)); !os.IsNotExist(err) {
		t.Fatalf("the staged tar is still there: %v", err)
	}
	if !mv.linked || len(mv.execs) != 0 {
		t.Fatalf("/workspace linked by the guest agent: %v; ran %+v", mv.linked, mv.execs)
	}
	if len(iso.disposed) != 1 || iso.disposed[0] != "sbx_up" {
		t.Fatalf("disposed %v", iso.disposed)
	}
	if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != microvm.Tier {
		t.Fatalf("sbx_up is now %s (%v)", name, err)
	}
	var said []string
	for _, e := range *events {
		if e.Sandbox != nil && e.Sandbox.ID == "sbx_up" {
			said = append(said, e.Sandbox.Tier+":"+e.Sandbox.State)
		}
	}
	if strings.Join(said, ",") != "microvm:running" {
		t.Fatalf("events for it: %v", said)
	}
	if iso.frozen != "upg_1" {
		t.Fatalf("the isolate wasn't frozen for the upgrade (%q)", iso.frozen)
	}
	// The same operation again (its answer lost): its outcome, nothing made twice.
	again, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"})
	if err != nil || again.Tier != microvm.Tier || again.Moved == nil || again.Moved.Files != 2 {
		t.Fatalf("the same upgrade again: %+v %v", again, err)
	}
	if len(mv.deleted) != 0 {
		t.Fatalf("the microVM was touched again: %v", mv.deleted)
	}
	settled := settleCall(t, h, "sbx_up", "upg_1")
	if settled.State != "done" || settled.Sandbox == nil || settled.Sandbox.Tier != microvm.Tier {
		t.Fatalf("settling it: %+v", settled)
	}
	// Another operation: it is a microVM now, not an isolate.
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}, "upg_2"); codeOf(err) != proto.ErrConflict {
		t.Fatalf("upgrading a microVM: %v", err)
	}
}

func settleCall(t *testing.T, h *Host, id, op string) proto.UpgradeOutcome {
	t.Helper()
	raw, _ := json.Marshal(proto.UpgradeRef{SandboxID: id, OperationID: op})
	out, err := h.Call(context.Background(), proto.MethodUpgradeSettle, raw, nil)
	if err != nil {
		t.Fatal(err)
	}
	return out.(proto.UpgradeOutcome)
}

// An upgrade the host never finished, or never got, is settled failed: rolled back, the isolate thawed, and the same
// operation arriving later doesn't start.
func TestSettlingAnUpgradeTheHostNeverDidFailsIt(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	// A freeze landed (a cross-host copy), then Kantel lost track: settling thaws it.
	if err := iso.Freeze("sbx_up", "upg_lost", 0); err != nil {
		t.Fatal(err)
	}
	if out := settleCall(t, h, "sbx_up", "upg_lost"); out.State != "failed" {
		t.Fatalf("settled %+v", out)
	}
	if iso.frozen != "" {
		t.Fatalf("the isolate is still frozen by %q", iso.frozen)
	}
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}, "upg_lost"); err == nil {
		t.Fatal("an upgrade settled failed ran after all")
	}
	if len(iso.disposed) != 0 || mv.execCount() != 0 {
		t.Fatalf("it ran: disposed %v, %d execs", iso.disposed, mv.execCount())
	}
	// A new operation upgrades it.
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}, "upg_new"); err != nil {
		t.Fatal(err)
	}
}

// A failed upgrade whose thaw couldn't be saved is settled only once it is: until then a restart would hold the isolate
// again, for an upgrade nothing would thaw it of. From there its freeze sent late is refused.
func TestAFailedUpgradeIsSettledOnceItsThawIsSaved(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	// No room here would have Kantel try another host, and settle nothing: not while the thaw is unsaved.
	mv.failCreate = true
	iso.failThaw = errors.New("no space left on device")
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); codeOf(err) != proto.ErrUnavailable || !strings.Contains(err.Error(), "no room for the microVM") {
		t.Fatalf("answered %v", err)
	}
	ref := proto.UpgradeRef{SandboxID: "sbx_up", OperationID: "upg_1"}
	if err := call(t, h, proto.MethodUpgradeSettle, ref); err == nil {
		t.Fatal("settled with its thaw unsaved")
	}
	iso.failThaw = nil
	if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "failed" {
		t.Fatalf("settled %+v", out)
	}
	if err := call(t, h, proto.MethodUpgradeFreeze, ref); codeOf(err) != proto.ErrConflict || iso.frozen != "" {
		t.Fatalf("a late freeze: %v, held by %q", err, iso.frozen)
	}
}

// One this host has no room for goes on to another as the same upgrade, whose freeze holds the isolate for it.
func TestAnUpgradeWithNoRoomHereMayGoOnElsewhere(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	mv.failCreate = true
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); codeOf(err) != proto.ErrCapacity {
		t.Fatalf("answered %v", err)
	}
	if err := call(t, h, proto.MethodUpgradeFreeze, proto.UpgradeRef{SandboxID: "sbx_up", OperationID: "upg_1"}); err != nil || iso.frozen != "upg_1" {
		t.Fatalf("frozen for its copy: %v, held by %q", err, iso.frozen)
	}
}

// An outcome kept that can't be read isn't none: an upgrade that was done is still done, by the microVM alone there, and
// where an isolate is there too nothing is deleted, made or settled until it can be read.
func TestAnUpgradesOutcomeThatCantBeReadIsntNone(t *testing.T) {
	unreadable := map[string]func(t *testing.T, path string){
		"not JSON": func(t *testing.T, path string) {
			if err := os.WriteFile(path, []byte(`{"operationId":"upg_`), 0o600); err != nil {
				t.Fatal(err)
			}
		},
		"not a file": func(t *testing.T, path string) {
			if err := errors.Join(os.Remove(path), os.Mkdir(path, 0o700)); err != nil {
				t.Fatal(err)
			}
		},
	}
	for name, spoil := range unreadable {
		t.Run(name, func(t *testing.T) {
			h, iso, mv, _ := newUpgradeHost(t)
			if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err != nil {
				t.Fatal(err)
			}
			path := h.upgradeRecordPath("sbx_up")
			kept, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			spoil(t, path)
			if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "done" || out.Sandbox == nil || out.Sandbox.Tier != microvm.Tier {
				t.Fatalf("settled %+v", out)
			}
			if again, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err != nil || again.Tier != microvm.Tier {
				t.Fatalf("sent again: %+v %v", again, err)
			}

			// The host stopped before its isolate went: which of the two it is, only the outcome says.
			iso.present["sbx_up"] = true
			raw, _ := json.Marshal(proto.UpgradeRef{SandboxID: "sbx_up", OperationID: "upg_1"})
			if out, err := h.Call(context.Background(), proto.MethodUpgradeSettle, raw, nil); err == nil {
				t.Fatalf("settled %+v", out)
			}
			if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); codeOf(err) != proto.ErrUnavailable {
				t.Fatalf("sent again: %v", err)
			}
			if len(mv.deleted) != 0 || len(iso.disposed) != 1 || iso.frozen != "upg_1" {
				t.Fatalf("deleted %v, disposed %v, frozen by %q", mv.deleted, iso.disposed, iso.frozen)
			}
			// Read again, it is as it was.
			if err := errors.Join(os.Remove(path), os.WriteFile(path, kept, 0o600)); err != nil {
				t.Fatal(err)
			}
			if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "done" {
				t.Fatalf("settled %+v", out)
			}
			if len(iso.disposed) != 2 {
				t.Fatalf("the isolate left is still there: %v", iso.disposed)
			}
		})
	}
}

// A kept outcome of done never ends the isolate where its microVM isn't there: it is the only copy left.
func TestAnUpgradeDoneWithNoMicrovmLeavesTheIsolate(t *testing.T) {
	h, iso, _, _ := newUpgradeHost(t)
	if err := errors.Join(iso.Freeze("sbx_up", "upg_1", 0), h.writeUpgrade("sbx_up", upgradeRecord{OperationID: "upg_1", State: "done"})); err != nil {
		t.Fatal(err)
	}
	if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "failed" {
		t.Fatalf("settled %+v", out)
	}
	if len(iso.disposed) != 0 || iso.frozen != "" {
		t.Fatalf("the isolate was disposed of (%v), or is held still by %q", iso.disposed, iso.frozen)
	}
}

// An upgrade is settled as undone only where the isolate is there to be the sandbox again: one that was done, whose microVM's
// record the host couldn't read as it started again, or has gone with its isolate, stays done and isn't told yet. Nor is one
// that never finished told, nor its isolate said to be let go, while either's record can't be read: once it can be, the
// sandbox would be on two tiers, or its isolate held for good.
func TestAnUpgradeIsUndoneOnlyWhereItsIsolateIs(t *testing.T) {
	torn := errors.New("its record can't be read")
	ref := proto.UpgradeRef{SandboxID: "sbx_up", OperationID: "upg_1"}
	untold := func(t *testing.T, h *Host, method string) {
		t.Helper()
		if err := call(t, h, method, ref); codeOf(err) != proto.ErrUnavailable {
			t.Fatalf("%s: %v", method, err)
		}
	}
	// done is an upgrade that was, its isolate gone with it, whose answer Kantel never had.
	done := func(t *testing.T) (*Host, *upgradeIsolateTier, *upgradeMicrovmTier) {
		h, iso, mv, _ := newUpgradeHost(t)
		if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err != nil {
			t.Fatal(err)
		}
		delete(mv.running, "sbx_up")
		return h, iso, mv
	}
	t.Run("done, its microVM unread", func(t *testing.T) {
		h, _, mv := done(t)
		mv.unread = torn
		untold(t, h, proto.MethodUpgradeSettle)
		if rec, err := h.readUpgrade("sbx_up"); err != nil || rec.State != "done" {
			t.Fatalf("kept %+v %v", rec, err)
		}
		// Put right, and the host started again.
		mv.unread, mv.stopped["sbx_up"] = nil, true
		if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "done" || out.Sandbox == nil {
			t.Fatalf("settled %+v", out)
		}
	})
	t.Run("done, and neither there", func(t *testing.T) {
		h, _, _ := done(t)
		untold(t, h, proto.MethodUpgradeSettle)
	})
	t.Run("done, its microVM unread beside its isolate", func(t *testing.T) {
		h, iso, mv := done(t)
		iso.present["sbx_up"], mv.unread = true, torn
		untold(t, h, proto.MethodUpgradeSettle)
		if iso.frozen != "upg_1" || !iso.present["sbx_up"] {
			t.Fatalf("the isolate is held by %q, there %v", iso.frozen, iso.present["sbx_up"])
		}
	})
	t.Run("done, with an isolate's unread record left", func(t *testing.T) {
		h, iso, mv := done(t)
		iso.unread, mv.running["sbx_up"] = torn, true
		if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "done" {
			t.Fatalf("settled %+v", out)
		}
		// Its outcome unread too, the microVM may as well be one that never was the sandbox.
		if err := os.WriteFile(h.upgradeRecordPath("sbx_up"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
		untold(t, h, proto.MethodUpgradeSettle)
	})
	t.Run("unfinished, its microVM unread", func(t *testing.T) {
		h, iso, mv, _ := newUpgradeHost(t)
		iso.frozen, mv.unread = "upg_1", torn
		untold(t, h, proto.MethodUpgradeSettle)
		if iso.frozen != "upg_1" {
			t.Fatal("its isolate was let go")
		}
		mv.unread = nil
		if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "failed" || iso.frozen != "" {
			t.Fatalf("settled %+v, held by %q", out, iso.frozen)
		}
	})
	t.Run("unfinished, its isolate unread", func(t *testing.T) {
		h, iso, _, _ := newUpgradeHost(t)
		iso.present["sbx_up"], iso.unread = false, torn
		untold(t, h, proto.MethodUpgradeSettle)
		untold(t, h, proto.MethodUpgradeThaw)
		if rec, err := h.readUpgrade("sbx_up"); err != nil || rec != nil {
			t.Fatalf("kept %+v %v", rec, err)
		}
		// Gone for good, there is nothing to let go.
		iso.unread = nil
		if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "failed" {
			t.Fatalf("settled %+v", out)
		}
	})
}

// When the files can't be moved, or /workspace can't be linked, the microVM made goes and the isolate stays as it
// was, with nothing said to Kantel.
func TestAFailedUpgradeLeavesTheIsolate(t *testing.T) {
	for _, fail := range []string{"create", "tar", "link", "older link", "older no answer"} {
		t.Run(fail, func(t *testing.T) {
			h, iso, mv, events := newUpgradeHost(t)
			switch fail {
			case "create":
				mv.failCreate = true
			case "tar":
				iso.failTar = errors.New("blob gone")
			case "link":
				mv.failLink = true
			case "older link":
				mv.olderAgent, mv.failLink = true, true
			case "older no answer":
				mv.olderAgent, mv.silent = true, true
				defer func(d time.Duration) { upgradeGuestWait = d }(upgradeGuestWait)
				upgradeGuestWait = 20 * time.Millisecond
			}
			if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err == nil {
				t.Fatal("the upgrade succeeded")
			}
			if len(iso.disposed) != 0 {
				t.Fatalf("the isolate was disposed of: %v", iso.disposed)
			}
			if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != isolate.Tier {
				t.Fatalf("sbx_up is %s (%v)", name, err)
			}
			if fail != "create" && (len(mv.deleted) != 1 || mv.deleted[0] != "sbx_up") {
				t.Fatalf("the microVM made wasn't deleted: %v", mv.deleted)
			}
			if len(*events) != 0 {
				t.Fatalf("it told Kantel %v", *events)
			}
			if iso.frozen != "" {
				t.Fatalf("the isolate is still frozen by %q", iso.frozen)
			}
			// Sent again, it answers the same failure rather than trying again.
			if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err == nil {
				t.Fatal("the failed upgrade succeeded when sent again")
			}
		})
	}
}

// isIsolateAlone fails unless sbx_up is its isolate to everything that looks for it, and is listed once.
func isIsolateAlone(t *testing.T, h *Host) {
	t.Helper()
	if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != isolate.Tier {
		t.Fatalf("sbx_up is %s (%v)", name, err)
	}
	if list := h.List(); len(list) != 1 || list[0].Tier != isolate.Tier {
		t.Fatalf("listed %+v", list)
	}
}

// A microVM an upgrade made and couldn't delete is still to go: the isolate is the sandbox meanwhile, held still, and
// nothing says the upgrade failed until the microVM is gone, which its settling sees to first.
func TestAFailedUpgradeIsSettledOnceItsMicrovmIsGone(t *testing.T) {
	h, iso, mv, events := newUpgradeHost(t)
	mv.failLink, mv.failDelete = true, errors.New("input/output error")
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); codeOf(err) != proto.ErrUnavailable || !strings.Contains(err.Error(), "has files in it") {
		t.Fatalf("answered %v", err)
	}
	isIsolateAlone(t, h)
	if iso.frozen != "upg_1" {
		t.Fatalf("let go with its microVM there (held by %q)", iso.frozen)
	}
	ref := proto.UpgradeRef{SandboxID: "sbx_up", OperationID: "upg_1"}
	if err := call(t, h, proto.MethodUpgradeSettle, ref); err == nil {
		t.Fatal("settled with its microVM there")
	}
	mv.failDelete = nil
	if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "failed" {
		t.Fatalf("settled %+v", out)
	}
	if mv.Has("sbx_up") || iso.frozen != "" || len(iso.disposed) != 0 || len(*events) != 0 {
		t.Fatalf("microVM there %v, held by %q, disposed %v, told Kantel %v", mv.Has("sbx_up"), iso.frozen, iso.disposed, *events)
	}
	isIsolateAlone(t, h)
}

// What an upgrade left of a microVM goes before anything else is done to the sandbox: another upgrade of it (as from a
// Kantel that took the first's failure as it came), and its delete, which leaves nothing on either tier.
func TestWhatAnUpgradeLeftGoesFirst(t *testing.T) {
	left := func(t *testing.T) (*Host, *upgradeIsolateTier, *upgradeMicrovmTier) {
		h, iso, mv, _ := newUpgradeHost(t)
		mv.failLink, mv.failDelete = true, errors.New("input/output error")
		if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err == nil {
			t.Fatal("the upgrade succeeded")
		}
		mv.failLink = false
		return h, iso, mv
	}
	t.Run("another upgrade", func(t *testing.T) {
		h, iso, mv := left(t)
		if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}, "upg_2"); err == nil || len(mv.created) != 1 {
			t.Fatalf("made another beside it: %v, %d made", err, len(mv.created))
		}
		mv.failDelete = nil
		if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}, "upg_2"); err != nil {
			t.Fatal(err)
		}
		if len(mv.deleted) != 1 || len(iso.disposed) != 1 {
			t.Fatalf("deleted %v, disposed %v", mv.deleted, iso.disposed)
		}
	})
	t.Run("the same, sent again", func(t *testing.T) {
		h, iso, mv := left(t)
		mv.failDelete = nil
		if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err == nil || len(mv.created) != 1 {
			t.Fatalf("made again: %v, %d made", err, len(mv.created))
		}
		if mv.Has("sbx_up") || iso.frozen != "" {
			t.Fatalf("microVM there %v, held by %q", mv.Has("sbx_up"), iso.frozen)
		}
	})
	t.Run("a delete", func(t *testing.T) {
		h, iso, mv := left(t)
		del := proto.DeleteParams{SandboxID: "sbx_up"}
		if err := call(t, h, proto.MethodDelete, del); err == nil || !iso.present["sbx_up"] {
			t.Fatalf("deleted with its microVM there: %v", err)
		}
		mv.failDelete = nil
		if err := call(t, h, proto.MethodDelete, del); err != nil {
			t.Fatal(err)
		}
		if list := h.List(); len(list) != 0 {
			t.Fatalf("still there: %+v", list)
		}
	})
}

// A host that stopped in the middle of an upgrade ends it as it starts, by what is on its disk: with no outcome kept,
// the microVM goes and the isolate runs again; with one of done, the isolate left does.
func TestAnUpgradeTheHostStoppedInEndsAsItStarts(t *testing.T) {
	for name, done := range map[string]bool{"before its outcome": false, "after its outcome": true} {
		t.Run(name, func(t *testing.T) {
			h, iso, mv, events := newUpgradeHost(t)
			iso.frozen = "upg_1"
			mv.running["sbx_up"] = true
			if done {
				if err := h.writeUpgrade("sbx_up", upgradeRecord{OperationID: "upg_1", State: "done"}); err != nil {
					t.Fatal(err)
				}
			}
			h.endUpgrades()
			if len(*events) != 0 {
				t.Fatalf("told Kantel %v", *events)
			}
			if done {
				if iso.present["sbx_up"] || !mv.Has("sbx_up") {
					t.Fatalf("isolate there %v, microVM there %v", iso.present["sbx_up"], mv.Has("sbx_up"))
				}
			} else {
				if mv.Has("sbx_up") || iso.frozen != "" {
					t.Fatalf("microVM there %v, held by %q", mv.Has("sbx_up"), iso.frozen)
				}
				isIsolateAlone(t, h)
			}
			want := map[bool]string{false: "failed", true: "done"}[done]
			if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != want {
				t.Fatalf("settled %+v, want %s", out, want)
			}
		})
	}
}

// Until an upgrade's outcome is kept the isolate is the sandbox, whatever microVM is being made beside it; once it is
// done the microVM is, though the isolate couldn't be removed, which goes at the next chance.
func TestWhichOfTheTwoAnUpgradesSandboxIs(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	iso.failDispose = errors.New("input/output error")
	var meanwhile string
	iso.onExport = func() { _, meanwhile, _ = h.tierOfNamed("sbx_up") }
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err != nil || meanwhile != isolate.Tier {
		t.Fatalf("upgraded: %v; meanwhile it was %q", err, meanwhile)
	}
	if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != microvm.Tier {
		t.Fatalf("sbx_up is %s (%v)", name, err)
	}
	if list := h.List(); len(list) != 1 || list[0].Tier != microvm.Tier {
		t.Fatalf("listed %+v", list)
	}
	// What became of the upgrade is answered all the same, but the sandbox isn't deleted while its isolate would be it again.
	if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "done" {
		t.Fatalf("settled %+v", out)
	}
	if again, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err != nil || again.Tier != microvm.Tier {
		t.Fatalf("sent again: %+v %v", again, err)
	}
	del := proto.DeleteParams{SandboxID: "sbx_up"}
	if err := call(t, h, proto.MethodDelete, del); err == nil || !mv.Has("sbx_up") {
		t.Fatalf("deleted with its isolate there: %v, microVM there %v", err, mv.Has("sbx_up"))
	}
	iso.failDispose = nil
	if err := call(t, h, proto.MethodDelete, del); err != nil {
		t.Fatal(err)
	}
	if mv.Has("sbx_up") || iso.present["sbx_up"] {
		t.Fatalf("after its delete: microVM there %v, isolate there %v", mv.Has("sbx_up"), iso.present["sbx_up"])
	}
}

// An upgrade that ends, either way, as its sandbox is looked for or listed doesn't hide it: it is found once, on the tier
// it is left on.
func TestASandboxIsFoundAsItsUpgradeEnds(t *testing.T) {
	for want, ends := range map[string]func(*Host, *upgradeIsolateTier, *upgradeMicrovmTier) error{
		microvm.Tier: func(h *Host, iso *upgradeIsolateTier, _ *upgradeMicrovmTier) error {
			return errors.Join(h.writeUpgrade("sbx_up", upgradeRecord{OperationID: "upg_1", State: "done"}), iso.Dispose("sbx_up"))
		},
		isolate.Tier: func(_ *Host, iso *upgradeIsolateTier, mv *upgradeMicrovmTier) error {
			// Not by its Delete: a list's hook has the fake's lock.
			delete(mv.running, "sbx_up")
			return iso.Thaw("sbx_up", "upg_1", true)
		},
	} {
		underWay := func(t *testing.T) (*Host, *upgradeIsolateTier, *upgradeMicrovmTier, func()) {
			h, iso, mv, _ := newUpgradeHost(t)
			iso.frozen = "upg_1"
			mv.running["sbx_up"] = true
			var once sync.Once
			return h, iso, mv, func() {
				once.Do(func() {
					if err := ends(h, iso, mv); err != nil {
						t.Error(err)
					}
				})
			}
		}
		t.Run("listed as it becomes the "+want, func(t *testing.T) {
			h, _, mv, end := underWay(t)
			mv.onListed = end
			if list := h.List(); len(list) != 1 || list[0].Tier != want {
				t.Fatalf("listed %+v", list)
			}
		})
		for name, find := range map[string]func(*Host) (Tier, string, error){
			"looked for": func(h *Host) (Tier, string, error) { return h.tierOfNamed("sbx_up") },
			"had":        func(h *Host) (Tier, string, error) { return h.tierWith("sbx_up") },
		} {
			t.Run(name+" as it becomes the "+want, func(t *testing.T) {
				h, iso, _, end := underWay(t)
				iso.onGet = end
				if _, got, err := find(h); err != nil || got != want {
					t.Fatalf("it is %q (%v)", got, err)
				}
			})
		}
	}
}

// An upgrade begun and done while the host's sandboxes are listed hides its sandbox from no list.
func TestAListFindsASandboxUpgradedMeanwhile(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	for _, tier := range []struct {
		name string
		hook *func()
	}{{microvm.Tier, &mv.onListed}, {isolate.Tier, &iso.onListed}} {
		iso.present["sbx_up"] = true
		delete(mv.running, "sbx_up")
		// Each hook is called with its own fake's lock held, so it is set here as the other tier's is not.
		*tier.hook = func() {
			mv.running["sbx_up"] = true
			iso.present["sbx_up"] = false
		}
		if list := h.List(); len(list) != 1 || list[0].ID != "sbx_up" {
			t.Errorf("upgraded once the %ss were listed: %+v", tier.name, list)
		}
		*tier.hook = nil
	}
}

// An outcome of done that the disk has nothing of undoes the upgrade, as any failure of it does.
func TestAnOutcomeTheDiskNeverHadUndoesTheUpgrade(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root writes where nobody may")
	}
	h, iso, mv, _ := newUpgradeHost(t)
	dir := filepath.Join(h.cfg.Root, "upgrades")
	iso.onExport = func() { _ = os.Mkdir(dir, 0o500) }
	defer os.Chmod(dir, 0o700)
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); err == nil || !strings.Contains(err.Error(), "keeping the upgrade's outcome") {
		t.Fatalf("answered %v", err)
	}
	if mv.Has("sbx_up") || iso.frozen != "" || len(iso.disposed) != 0 {
		t.Fatalf("microVM there %v, held by %q, disposed %v", mv.Has("sbx_up"), iso.frozen, iso.disposed)
	}
}

// An outcome of done that couldn't be kept, nor read back, undoes nothing: whether it is on the disk, only the disk says, so the
// upgrade's settling goes by that, and never deletes a microVM the disk may say is the sandbox.
func TestAnOutcomeThatCouldntBeKeptIsSettledByTheDisk(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	inTheWay := filepath.Join(h.cfg.Root, "upgrades")
	iso.onExport = func() { _ = os.WriteFile(inTheWay, nil, 0o600) }
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); codeOf(err) != proto.ErrUnavailable {
		t.Fatalf("answered %v", err)
	}
	if !mv.Has("sbx_up") || iso.frozen != "upg_1" || len(iso.disposed) != 0 {
		t.Fatalf("microVM there %v, held by %q, disposed %v", mv.Has("sbx_up"), iso.frozen, iso.disposed)
	}
	if err := os.Remove(inTheWay); err != nil {
		t.Fatal(err)
	}
	if out := settleCall(t, h, "sbx_up", "upg_1"); out.State != "failed" || mv.Has("sbx_up") || iso.frozen != "" {
		t.Fatalf("settled %+v, microVM there %v, held by %q", out, mv.Has("sbx_up"), iso.frozen)
	}
}

// An upgrade into one of the host's microVM snapshots makes the microVM from it as a create does, then lays the
// isolate's files over what the snapshot has at /home/user/workspace: the isolate's win where both have a file, and
// nothing of the snapshot's is deleted, there or anywhere else.
func TestUpgradeIntoASnapshotLaysTheIsolatesFilesOverIt(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	if !slices.Contains(h.makeFacts().Features, proto.FeatureIsolateUpgradeFrom) {
		t.Fatalf("its features %v don't say %s", h.makeFacts().Features, proto.FeatureIsolateUpgradeFrom)
	}
	mv.snapshots = map[string]map[string]string{"snap_project": {
		"home/user/workspace/src/a.txt":         "the snapshot's\n",
		"home/user/workspace/package.json":      "{}\n",
		"home/user/workspace/node_modules/x.js": "x\n",
		"etc/project.conf":                      "kept\n",
	}}
	info, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", Size: "default", From: "snap_project"})
	if err != nil {
		t.Fatal(err)
	}
	if info.Tier != microvm.Tier || info.Moved == nil || info.Moved.Files != 2 {
		t.Fatalf("answered %+v", info)
	}
	if len(mv.created) != 1 || mv.created[0].From != "snap_project" || mv.created[0].SandboxID != "sbx_up" {
		t.Fatalf("created %+v", mv.created)
	}
	for name, want := range map[string]string{
		"home/user/workspace/src/a.txt":         "hello\n",
		"home/user/workspace/notes.md":          "# notes\n",
		"home/user/workspace/package.json":      "{}\n",
		"home/user/workspace/node_modules/x.js": "x\n",
		"etc/project.conf":                      "kept\n",
	} {
		if got, err := os.ReadFile(filepath.Join(mv.root, name)); err != nil || string(got) != want {
			t.Errorf("%s: %q %v, want %q", name, got, err, want)
		}
	}
	if len(iso.disposed) != 1 {
		t.Fatalf("disposed %v", iso.disposed)
	}
}

// Where the isolate and the snapshot have different kinds of entry at one path, the guest's extractor decides: the
// isolate's directory replaces the snapshot's file or link, and its link replaces the snapshot's file, as a file
// replaces a file.
func TestUpgradeIntoASnapshotReplacesItsFilesAndLinks(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	mv.snapshots = map[string]map[string]string{"snap_project": {
		"home/user/workspace/build":   "the snapshot's file\n",
		"home/user/workspace/current": "the snapshot's file\n",
	}}
	iso.dirs = []string{"build", "src"}
	iso.files["build/out.js"] = "built\n"
	iso.links = map[string]string{"current": "src/a.txt"}
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", From: "snap_project"}); err != nil {
		t.Fatal(err)
	}
	workspace := filepath.Join(mv.root, "home", "user", "workspace")
	if got, err := os.ReadFile(filepath.Join(workspace, "build", "out.js")); err != nil || string(got) != "built\n" {
		t.Fatalf("build/out.js: %q %v", got, err)
	}
	if target, err := os.Readlink(filepath.Join(workspace, "current")); err != nil || target != "src/a.txt" {
		t.Fatalf("current: %q %v", target, err)
	}
}

// A file or link of the isolate's where the snapshot has a directory is refused by the guest's extractor, which never
// deletes a directory (the microVM tier answers its refusal invalid): the upgrade fails, the microVM goes, the isolate
// stays as it was, and the snapshot's directory kept its files until then.
func TestUpgradeIntoASnapshotRefusesAFileOrLinkOverItsDirectory(t *testing.T) {
	for name, lay := range map[string]func(*upgradeIsolateTier){
		"link": func(iso *upgradeIsolateTier) { iso.links = map[string]string{"lib": "src/a.txt"} },
		"file": func(iso *upgradeIsolateTier) { iso.files["lib"] = "a file\n" },
	} {
		t.Run(name, func(t *testing.T) {
			h, iso, mv, events := newUpgradeHost(t)
			mv.snapshots = map[string]map[string]string{"snap_project": {"home/user/workspace/lib/kept.js": "kept\n"}}
			lay(iso)
			_, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", From: "snap_project"})
			if err == nil || !strings.Contains(err.Error(), "where a directory is") {
				t.Fatalf("got %v, want the extractor's refusal", err)
			}
			if got, err := os.ReadFile(filepath.Join(mv.root, "home", "user", "workspace", "lib", "kept.js")); err != nil || string(got) != "kept\n" {
				t.Fatalf("the snapshot's lib/kept.js: %q %v", got, err)
			}
			if len(mv.deleted) != 1 || len(iso.disposed) != 0 || iso.frozen != "" || len(*events) != 0 || mv.execCount() != 0 {
				t.Fatalf("deleted %v, disposed %v, frozen %q, events %v, %d execs", mv.deleted, iso.disposed, iso.frozen, *events, mv.execCount())
			}
			if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != isolate.Tier {
				t.Fatalf("sbx_up is %s (%v)", name, err)
			}
		})
	}
}

// A snapshot with a link at /home/user/workspace, or at a directory above it, is refused by the guest agent's
// extraction into a real directory (RealTarget), the one place the rule is kept: what the link points at is as it
// was, the microVM deleted and the isolate kept.
func TestUpgradeIntoASnapshotRefusesALinkedWorkspace(t *testing.T) {
	for name, layout := range linkedLayouts {
		t.Run(name, func(t *testing.T) {
			h, iso, mv, events := newUpgradeHost(t)
			mv.snapshots = map[string]map[string]string{"snap_linked": layout.files}
			mv.snapshotLinks = map[string]map[string]string{"snap_linked": layout.links}
			_, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", From: "snap_linked"})
			if err == nil || !strings.Contains(err.Error(), layout.linked+" is a symbolic link; nothing is extracted through one") {
				t.Fatalf("got %v, want the link refused", err)
			}
			layout.untouched(t, mv)
			if len(mv.deleted) != 1 || len(iso.disposed) != 0 || iso.frozen != "" || len(*events) != 0 || mv.execCount() != 0 {
				t.Fatalf("deleted %v, disposed %v, frozen %q, events %v, %d execs", mv.deleted, iso.disposed, iso.frozen, *events, mv.execCount())
			}
			if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != isolate.Tier {
				t.Fatalf("sbx_up is %s (%v)", name, err)
			}
		})
	}
}

// linkedLayout is a snapshot with a link at or above /home/user/workspace pointing at outside, which holds one file
// of the snapshot's, kept.txt.
type linkedLayout struct {
	files   map[string]string
	links   map[string]string
	outside string
	linked  string
}

var linkedLayouts = map[string]linkedLayout{
	"at the workspace": {
		files:   map[string]string{"opt/project/kept.txt": "theirs\n"},
		links:   map[string]string{"home/user/workspace": "../../opt/project"},
		outside: "opt/project",
		linked:  "/home/user/workspace",
	},
	"above it": {
		files:   map[string]string{"srv/user/workspace/kept.txt": "theirs\n"},
		links:   map[string]string{"home/user": "../srv/user"},
		outside: "srv/user/workspace",
		linked:  "/home/user",
	},
}

// untouched fails unless what the link points at holds only the snapshot's kept.txt, as it was.
func (l linkedLayout) untouched(t *testing.T, mv *upgradeMicrovmTier) {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(mv.root, l.outside))
	if err != nil || len(entries) != 1 || entries[0].Name() != "kept.txt" {
		t.Fatalf("what the link points at: %v %v", entries, err)
	}
	if got, err := os.ReadFile(filepath.Join(mv.root, l.outside, "kept.txt")); err != nil || string(got) != "theirs\n" {
		t.Fatalf("kept.txt: %q %v", got, err)
	}
}

// A link put at /home/user/workspace as the files go in (by what runs in a snapshot restored with its memory) is
// refused by the guest agent's extraction, and the upgrade fails with the microVM deleted and the isolate kept. A
// guest agent from before RealTarget, which would go through it, is never asked to extract: the upgrade is refused
// before anything is written.
func TestUpgradeIntoASnapshotRefusesALinkPutThereMeanwhile(t *testing.T) {
	for agent, older := range map[string]bool{"current": false, "older": true} {
		t.Run(agent, func(t *testing.T) {
			h, iso, mv, events := newUpgradeHost(t)
			mv.snapshots = map[string]map[string]string{"snap_project": {
				"home/user/workspace/package.json": "{}\n",
				"opt/project/kept.txt":             "theirs\n",
			}}
			mv.linkOnExtract = map[string]string{"home/user/workspace": "../../opt/project"}
			mv.olderAgent = older
			_, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", From: "snap_project"})
			want := "is a symbolic link"
			if older {
				want = "older Kantel guest agent"
			}
			if err == nil || !strings.Contains(err.Error(), want) {
				t.Fatalf("got %v, want %q", err, want)
			}
			if entries, err := os.ReadDir(filepath.Join(mv.root, "opt", "project")); err != nil || len(entries) != 1 {
				t.Fatalf("what the link points at: %v %v", entries, err)
			}
			if len(mv.deleted) != 1 || len(iso.disposed) != 0 || iso.frozen != "" || len(*events) != 0 || mv.execCount() != 0 {
				t.Fatalf("deleted %v, disposed %v, frozen %q, events %v, %d execs", mv.deleted, iso.disposed, iso.frozen, *events, mv.execCount())
			}
			if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != isolate.Tier {
				t.Fatalf("sbx_up is %s (%v)", name, err)
			}
		})
	}
}

// An upgrade into a snapshot or a template whose guest agent predates RealTarget (one that doesn't report it in its
// health) is refused as unsupported once the microVM runs and before anything is written into it, saying what to do:
// the microVM deleted, the isolate thawed and kept, nothing told to Kantel, and the refusal kept for the operation sent
// again. A link the snapshot has there changes nothing: it is never reached.
func TestUpgradeIntoASnapshotRefusesAnOlderGuestAgent(t *testing.T) {
	layout := linkedLayouts["at the workspace"]
	for name, c := range map[string]struct {
		params proto.CreateParams
		says   string
	}{
		"snapshot": {
			params: proto.CreateParams{SandboxID: "sbx_up", From: "snap_linked"},
			says:   "the snapshot was saved with an older Kantel guest agent, which can't lay an isolate's files into it safely: save it again from a sandbox started afresh on a current host to upgrade into it",
		},
		"template": {
			params: proto.CreateParams{SandboxID: "sbx_up", Template: &proto.TemplateBoot{BaseImage: "kantel/sandbox"}},
			says:   "the template runs an older Kantel guest agent, which can't lay an isolate's files into it safely: build it again on a current host to upgrade into it",
		},
	} {
		t.Run(name, func(t *testing.T) {
			h, iso, mv, events := newUpgradeHost(t)
			mv.snapshots = map[string]map[string]string{"snap_linked": layout.files}
			mv.snapshotLinks = map[string]map[string]string{"snap_linked": layout.links}
			mv.olderAgent = true
			_, err := upgradeCall(t, h, c.params)
			var refused *proto.Error
			if !errors.As(err, &refused) || refused.Code != proto.ErrUnsupported || refused.Message != c.says {
				t.Fatalf("got %v, want %s: %q", err, proto.ErrUnsupported, c.says)
			}
			if len(mv.created) != 1 || !slices.Equal(mv.created[0].GuestFeatures, []string{proto.GuestFeatureRealTarget}) {
				t.Fatalf("created %+v", mv.created)
			}
			if mv.written != 0 || mv.execCount() != 0 {
				t.Fatalf("%d writes and %d execs in the guest", mv.written, mv.execCount())
			}
			if name == "snapshot" {
				layout.untouched(t, mv)
			}
			if len(mv.deleted) != 1 || len(iso.disposed) != 0 || iso.frozen != "" || len(*events) != 0 {
				t.Fatalf("deleted %v, disposed %v, frozen %q, events %v", mv.deleted, iso.disposed, iso.frozen, *events)
			}
			if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != isolate.Tier {
				t.Fatalf("sbx_up is %s (%v)", name, err)
			}
			mv.olderAgent = false
			if _, err := upgradeCall(t, h, c.params); codeOf(err) != proto.ErrUnsupported || len(mv.created) != 1 {
				t.Fatalf("sent again: %v, created %d", err, len(mv.created))
			}
		})
	}
}

// An upgrade with no snapshot or template makes its microVM of the host's own image, with nothing of the account's in
// it, so it asks nothing of the guest agent: one from before RealTarget upgrades as before.
func TestUpgradeWithoutASnapshotTakesAnOlderGuestAgent(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	mv.olderAgent = true
	info, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"})
	if err != nil || info.Moved == nil || info.Moved.Files != 2 {
		t.Fatalf("got %+v %v", info, err)
	}
	if len(mv.created) != 1 || len(mv.created[0].GuestFeatures) != 0 || len(iso.disposed) != 1 {
		t.Fatalf("created %+v, disposed %v", mv.created, iso.disposed)
	}
	// Its agent doesn't link /workspace: a command does, as root.
	if execs := mv.execs; len(execs) != 1 || execs[0].User != "root" || !strings.Contains(strings.Join(execs[0].Argv, " "), "ln -sfn /home/user/workspace /workspace") {
		t.Fatalf("ran %+v", execs)
	}
	if got, err := os.ReadFile(filepath.Join(mv.root, "home", "user", "workspace", "notes.md")); err != nil || string(got) != "# notes\n" {
		t.Fatalf("notes.md: %q %v", got, err)
	}
}

// sandbox.create with GuestFeatures (another host's upgrade into a snapshot here) makes the microVM, then refuses it
// as unsupported and deletes it unless its guest agent reports each; a current agent's is made.
func TestACreateRequiringGuestFeaturesRefusesAnOlderAgent(t *testing.T) {
	h, _, mv, _ := newUpgradeHost(t)
	// Said by a host with the microVM tier alone too: another host's upgrade makes its microVM there.
	h.tiers = map[string]Tier{microvm.Tier: mv}
	h.order = []string{microvm.Tier}
	if features := h.makeFacts().Features; !slices.Contains(features, proto.FeatureGuestFeatures) {
		t.Fatalf("its features %v don't say %s", features, proto.FeatureGuestFeatures)
	}
	mv.snapshots = map[string]map[string]string{"snap_project": {}}
	params := proto.CreateParams{SandboxID: "sbx_new", Tier: microvm.Tier, From: "snap_project", GuestFeatures: []string{proto.GuestFeatureRealTarget}}
	mv.olderAgent = true
	err := call(t, h, proto.MethodCreate, params)
	if codeOf(err) != proto.ErrUnsupported || !strings.Contains(err.Error(), "older Kantel guest agent") {
		t.Fatalf("got %v, want %s", err, proto.ErrUnsupported)
	}
	if !slices.Equal(mv.deleted, []string{"sbx_new"}) || mv.written != 0 {
		t.Fatalf("deleted %v, %d writes", mv.deleted, mv.written)
	}
	if _, err := mv.Get("sbx_new"); codeOf(err) != proto.ErrNotFound {
		t.Fatalf("the microVM is still there: %v", err)
	}
	mv.olderAgent = false
	if err := call(t, h, proto.MethodCreate, params); err != nil {
		t.Fatal(err)
	}
	if _, err := mv.Get("sbx_new"); err != nil {
		t.Fatal(err)
	}
}

// An upgrade into a snapshot sent again answers its kept outcome even once the snapshot is deleted; a new operation
// naming the deleted snapshot is refused before anything is frozen, and one settled failed doesn't start.
func TestAnUpgradeIntoASnapshotSentAgainAnswersItsOutcome(t *testing.T) {
	h, iso, mv, _ := newUpgradeHost(t)
	mv.snapshots = map[string]map[string]string{"snap_project": {"home/user/workspace/package.json": "{}\n"}}
	params := proto.CreateParams{SandboxID: "sbx_up", From: "snap_project"}
	first, err := upgradeCall(t, h, params)
	if err != nil {
		t.Fatal(err)
	}
	delete(mv.snapshots, "snap_project")
	again, err := upgradeCall(t, h, params)
	if err != nil || again.Tier != microvm.Tier || again.Moved == nil || *again.Moved != *first.Moved {
		t.Fatalf("the same upgrade again: %+v %v", again, err)
	}
	if len(mv.created) != 1 || len(mv.deleted) != 0 {
		t.Fatalf("created %v, deleted %v", mv.created, mv.deleted)
	}

	h, iso, mv, _ = newUpgradeHost(t)
	if _, err := upgradeCall(t, h, params, "upg_new"); codeOf(err) != proto.ErrNotFound {
		t.Fatalf("a new upgrade into a deleted snapshot: %v", err)
	}
	if iso.frozen != "" || len(mv.created) != 0 {
		t.Fatalf("it acted: frozen %q, created %v", iso.frozen, mv.created)
	}
	mv.snapshots = map[string]map[string]string{"snap_project": {}}
	if out := settleCall(t, h, "sbx_up", "upg_lost"); out.State != "failed" {
		t.Fatalf("settled %+v", out)
	}
	if _, err := upgradeCall(t, h, params, "upg_lost"); err == nil || codeOf(err) == proto.ErrNotFound {
		t.Fatalf("an upgrade settled failed: %v", err)
	}
	if iso.frozen != "" || len(mv.created) != 0 || len(iso.disposed) != 0 {
		t.Fatalf("it ran: frozen %q, created %v, disposed %v", iso.frozen, mv.created, iso.disposed)
	}
}

// A snapshot the microVM tier doesn't hold (an isolate's, or none) is refused before anything is frozen or made, as
// a create from it would be; so are mounts, and a snapshot with a template.
func TestUpgradeIntoASnapshotRefusesWhatItCantStartFrom(t *testing.T) {
	for name, p := range map[string]proto.CreateParams{
		"no such snapshot": {SandboxID: "sbx_up", From: "snap_gone"},
		"mounts":           {SandboxID: "sbx_up", Mounts: []proto.Mount{{Path: "/data"}}},
		"both":             {SandboxID: "sbx_up", From: "snap_project", Template: &proto.TemplateBoot{}},
	} {
		t.Run(name, func(t *testing.T) {
			h, iso, mv, events := newUpgradeHost(t)
			mv.snapshots = map[string]map[string]string{"snap_project": {}}
			_, err := upgradeCall(t, h, p)
			want := proto.ErrInvalid
			if name == "no such snapshot" {
				want = proto.ErrNotFound
			}
			if codeOf(err) != want {
				t.Fatalf("got %v, want %s", err, want)
			}
			if iso.frozen != "" || len(mv.created) != 0 || len(iso.disposed) != 0 || len(*events) != 0 {
				t.Fatalf("it acted: frozen %q, created %v, disposed %v, events %v", iso.frozen, mv.created, iso.disposed, *events)
			}
			if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != isolate.Tier {
				t.Fatalf("sbx_up is %s (%v)", name, err)
			}
		})
	}
}

// An upgrade into a snapshot that fails once the microVM is made (the files won't go in, or /workspace is the
// snapshot's own directory of files and can't be linked) deletes that microVM and leaves the isolate as it was.
func TestAFailedUpgradeIntoASnapshotLeavesTheIsolate(t *testing.T) {
	for _, fail := range []string{"tar", "link"} {
		t.Run(fail, func(t *testing.T) {
			h, iso, mv, events := newUpgradeHost(t)
			mv.snapshots = map[string]map[string]string{"snap_project": {"workspace/README": "the snapshot's\n"}}
			if fail == "tar" {
				iso.failTar = errors.New("blob gone")
			} else {
				mv.failLink = true
			}
			if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", From: "snap_project"}); err == nil {
				t.Fatal("the upgrade succeeded")
			}
			if len(mv.deleted) != 1 || len(iso.disposed) != 0 || iso.frozen != "" || len(*events) != 0 {
				t.Fatalf("deleted %v, disposed %v, frozen %q, events %v", mv.deleted, iso.disposed, iso.frozen, *events)
			}
			if _, name, err := h.tierOfNamed("sbx_up"); err != nil || name != isolate.Tier {
				t.Fatalf("sbx_up is %s (%v)", name, err)
			}
		})
	}
}

// Only an isolate is upgraded, on a host that runs microVMs.
func TestUpgradeRefusesWhatIsntAnIsolate(t *testing.T) {
	h, _, _, _ := newUpgradeHost(t)
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_none"}); codeOf(err) != proto.ErrNotFound {
		t.Fatalf("a sandbox the host doesn't have: %v", err)
	}
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up", Tier: isolate.Tier}); codeOf(err) != proto.ErrInvalid {
		t.Fatalf("an upgrade to an isolate: %v", err)
	}
	delete(h.tiers, microvm.Tier)
	h.order = []string{isolate.Tier}
	if h.upgradesIsolates() {
		t.Fatal("a host without microVMs says it upgrades")
	}
	if _, err := upgradeCall(t, h, proto.CreateParams{SandboxID: "sbx_up"}); codeOf(err) != proto.ErrUnsupported {
		t.Fatalf("on a host without microVMs: %v", err)
	}
}

// isolateWithSandbox is the real isolate tier with one running sandbox on disk (as after a restart), and no runtime:
// its freeze, thaw and file writes need none.
func isolateWithSandbox(t *testing.T, id string) *isolate.Manager {
	t.Helper()
	root := t.TempDir()
	images := t.TempDir()
	cfg := isolate.Config{Root: root, Firecracker: filepath.Join(images, "firecracker"), Kernel: filepath.Join(images, "vmlinux"), Rootfs: filepath.Join(images, "isolate.ext4"), Log: slog.New(slog.NewTextHandler(io.Discard, nil))}
	for _, p := range []string{cfg.Firecracker, cfg.Kernel, cfg.Rootfs} {
		if err := os.WriteFile(p, []byte(p), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	dir := filepath.Join(root, "sandboxes", id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"id": id, "owner": "acct", "state": proto.StateRunning})
	if err := os.WriteFile(filepath.Join(dir, "meta.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "manifest.json"), []byte("{}"), 0o600); err != nil {
		t.Fatal(err)
	}
	m, err := isolate.New(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	return m
}

// A cross-host upgrade's freeze waits for a command or file write under way. If Kantel loses the connection and rolls
// the upgrade back meanwhile, its thaw (on a new connection) must come after that freeze, not before: else the freeze
// lands after the acknowledged thaw and the isolate stays held by an upgrade that is over.
func TestAThawWaitsForTheFreezeUnderWay(t *testing.T) {
	const id, op = "sbx_fz", "upg_lost"
	iso := isolateWithSandbox(t, id)
	ctx := context.Background()
	if err := iso.WriteFile(ctx, proto.FileParams{SandboxID: id, Path: "/workspace/a.txt"}, []byte("a\n")); err != nil {
		t.Fatal(err)
	}
	h := newLifecycleHost(t, newLifecycleTier())
	h.tiers[isolate.Tier] = iso
	h.order = append(h.order, isolate.Tier)

	// The isolate's work under way: an export, holding the isolate's commands and writes until its tar is read.
	pr, pw := io.Pipe()
	exported := make(chan error, 1)
	go func() {
		_, _, err := iso.ExportTar(id, pw)
		pw.CloseWithError(err)
		exported <- err
	}()
	if _, err := pr.Read(make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	ref := proto.UpgradeRef{SandboxID: id, OperationID: op, WaitMs: 10_000}
	froze := make(chan error, 1)
	go func() { froze <- call(t, h, proto.MethodUpgradeFreeze, ref) }()
	time.Sleep(100 * time.Millisecond) // the freeze waits for the export
	thawed := make(chan error, 1)
	go func() { thawed <- call(t, h, proto.MethodUpgradeThaw, ref) }()
	select {
	case err := <-thawed:
		t.Errorf("the thaw answered (%v) while the freeze still waited", err)
		thawed <- err
	case <-time.After(200 * time.Millisecond):
	}
	go func() { _, _ = io.Copy(io.Discard, pr) }()
	if err := <-exported; err != nil {
		t.Fatal(err)
	}
	if err := <-froze; err != nil {
		t.Fatalf("freeze: %v", err)
	}
	if err := <-thawed; err != nil {
		t.Fatalf("thaw: %v", err)
	}
	if by := iso.FrozenBy(id); by != "" {
		t.Fatalf("held by %s after its thaw", by)
	}
	if err := iso.WriteFile(ctx, proto.FileParams{SandboxID: id, Path: "/workspace/b.txt"}, []byte("b\n")); err != nil {
		t.Fatalf("a write after the thaw: %v", err)
	}
}

// An upgrade's copy reads an isolate's small files many to a call, each answered as a read of it alone is; more than a
// call may carry is refused.
func TestOneReadReadsPartsOfManyFiles(t *testing.T) {
	const id = "sbx_rd"
	iso := isolateWithSandbox(t, id)
	h := newLifecycleHost(t, newLifecycleTier())
	h.tiers[isolate.Tier] = iso
	h.order = append(h.order, isolate.Tier)
	for name, content := range map[string]string{"a": "aaaa", "b": "0123456789", "empty": ""} {
		if err := iso.WriteFile(t.Context(), proto.FileParams{SandboxID: id, Path: "/workspace/" + name}, []byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	read := func(length int64, also ...proto.FileRange) (string, error) {
		raw, _ := json.Marshal(proto.FileParams{SandboxID: id, Path: "/workspace/a", Length: length, Also: also})
		answer, err := h.Call(t.Context(), proto.MethodFileRead, raw, nil)
		out, _ := json.Marshal(answer)
		return string(out), err
	}
	got, err := read(4, proto.FileRange{Path: "/workspace/b", Offset: 2, Length: 3}, proto.FileRange{Path: "/workspace/empty", Length: 1})
	if want := `{"also":[{"data":"MjM0","fileSize":10},{"data":"","fileSize":0}],"data":"YWFhYQ==","fileSize":4,"mode":420,"size":4}`; err != nil || got != want {
		t.Fatalf("%s (%v), not %s", got, err, want)
	}
	if got, err := read(0); err != nil || strings.Contains(got, "also") {
		t.Fatalf("a read of one: %s %v", got, err)
	}
	if _, err := read(4, proto.FileRange{Path: "/workspace/none", Length: 1}); codeOf(err) != proto.ErrNotFound {
		t.Errorf("one that isn't there: %v", err)
	}
	one := proto.FileRange{Path: "/workspace/b", Length: 1}
	for name, refused := range map[string]func() (string, error){
		"the first whole":  func() (string, error) { return read(0, one) },
		"no length":        func() (string, error) { return read(4, proto.FileRange{Path: "/workspace/b"}) },
		"before its start": func() (string, error) { return read(4, proto.FileRange{Path: "/workspace/b", Offset: -1, Length: 1}) },
		"too many bytes": func() (string, error) {
			return read(4, proto.FileRange{Path: "/workspace/b", Length: proto.FilePartMaxBytes})
		},
		"too many parts": func() (string, error) { return read(4, slices.Repeat([]proto.FileRange{one}, proto.FileReadsMax+1)...) },
	} {
		if _, err := refused(); codeOf(err) != proto.ErrInvalid {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// The isolate a cross-host upgrade leaves is deleted by Kantel with keepSnapshots: it goes, as it does on the same
// host (Dispose), and its automatic snapshots stay, Kantel listing them as the upgraded sandbox's; a plain delete still
// removes them with it.
func TestDeletingAnUpgradedIsolateKeepsItsSnapshots(t *testing.T) {
	ctx := context.Background()
	for _, keep := range []bool{true, false} {
		const id = "sbx_moved"
		iso := isolateWithSandbox(t, id)
		if err := iso.WriteFile(ctx, proto.FileParams{SandboxID: id, Path: "/workspace/a.txt"}, []byte("a\n")); err != nil {
			t.Fatal(err)
		}
		if _, err := iso.Stop(ctx, proto.StopParams{SandboxID: id, SnapshotID: "snap_stopped"}); err != nil {
			t.Fatal(err)
		}
		h := newLifecycleHost(t, newLifecycleTier())
		h.tiers[isolate.Tier] = iso
		h.order = append(h.order, isolate.Tier)
		if err := call(t, h, proto.MethodDelete, proto.DeleteParams{SandboxID: id, KeepSnapshots: keep}); err != nil {
			t.Fatal(err)
		}
		if _, err := iso.Get(id); err == nil {
			t.Fatalf("keep %v: the isolate is still there", keep)
		}
		data, _, err := iso.SnapshotRead(t.Context(), "snap_stopped", "/workspace/a.txt", 1<<20)
		switch {
		case keep && (err != nil || string(data) != "a\n"):
			t.Fatalf("its snapshot after the upgrade's delete: %q %v", data, err)
		case !keep:
			if has, err := iso.HasSnapshot("snap_stopped"); has || err != nil {
				t.Fatalf("a plain delete left its automatic snapshot: %v %v", has, err)
			}
		}
	}
}
