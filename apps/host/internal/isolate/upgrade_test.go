package isolate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/guest"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// upgradeManager is a Manager with one sandbox, iso_1 of acct, holding a manifest of the given files (path → content)
// and links, its blobs in the account's store.
func upgradeManager(t *testing.T, state string, files map[string]string, modes map[string]uint32, links map[string]string) (*Manager, *[]proto.SandboxInfo) {
	t.Helper()
	root := t.TempDir()
	events := &[]proto.SandboxInfo{}
	m := &Manager{cfg: Config{Root: root, AutoSnapshots: 5, Events: func(info proto.SandboxInfo) { *events = append(*events, info) }}, log: slog.New(slog.NewTextHandler(io.Discard, nil)), sandboxes: map[string]*sandbox{}}
	dir := filepath.Join(root, "sandboxes", "iso_1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	man := Manifest{}
	for p, content := range files {
		sha, err := m.putBlob("acct", []byte(content))
		if err != nil {
			t.Fatal(err)
		}
		man[p] = Entry{Kind: "file", SHA: sha, Size: int64(len(content)), Mode: modes[p]}
		for d := filepath.Dir(p); d != "."; d = filepath.Dir(d) {
			man[d] = Entry{Kind: "dir"}
		}
	}
	for p, target := range links {
		man[p] = Entry{Kind: "symlink", Target: target}
	}
	// An entry that would climb out is never exported.
	man["../escape"] = Entry{Kind: "symlink", Target: "/etc"}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), man); err != nil {
		t.Fatal(err)
	}
	m.sandboxes["iso_1"] = &sandbox{dir: dir, meta: meta{ID: "iso_1", Owner: "acct", State: state}}
	writeAuto(t, m, "snap_auto", 1)
	return m, events
}

// The isolate's files, as an upgrade moves them: exported as a tar from the blob store and extracted by the guest
// agent's own code, they are the same files, modes and links under the microVM's workspace.
func TestExportTarIsTheWorkspaceAsTheGuestExtractsIt(t *testing.T) {
	for _, state := range []string{proto.StateRunning, proto.StateStopped} {
		m, _ := upgradeManager(t, state,
			map[string]string{"src/a.txt": "hello\n", "run.sh": "#!/bin/sh\necho run\n", "deep/er/x.json": "{}"},
			map[string]uint32{"run.sh": 0o755},
			map[string]string{"link": "src/a.txt"},
		)
		var buf bytes.Buffer
		entries, size, err := m.ExportTar("iso_1", &buf)
		if err != nil {
			t.Fatal(err)
		}
		// src, deep, deep/er; three files; one link.
		if entries != 7 || size != int64(len("hello\n")+len("#!/bin/sh\necho run\n")+len("{}")) {
			t.Fatalf("exported %d entries of %d bytes", entries, size)
		}
		archive := filepath.Join(t.TempDir(), "upgrade.tar")
		if err := os.WriteFile(archive, buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(t.TempDir(), "home", "user", "workspace")
		if err := guest.ExtractTar(archive, target, os.Getuid(), os.Getgid()); err != nil {
			t.Fatal(err)
		}
		if got, _ := os.ReadFile(filepath.Join(target, "src", "a.txt")); string(got) != "hello\n" {
			t.Fatalf("src/a.txt is %q", got)
		}
		if got, _ := os.ReadFile(filepath.Join(target, "deep", "er", "x.json")); string(got) != "{}" {
			t.Fatalf("deep/er/x.json is %q", got)
		}
		if info, err := os.Stat(filepath.Join(target, "run.sh")); err != nil || info.Mode().Perm() != 0o755 {
			t.Fatalf("run.sh: %v %v", info, err)
		}
		if info, _ := os.Stat(filepath.Join(target, "src", "a.txt")); info.Mode().Perm() != 0o644 {
			t.Fatalf("src/a.txt's mode is %v", info.Mode())
		}
		if link, err := os.Readlink(filepath.Join(target, "link")); err != nil || link != "src/a.txt" {
			t.Fatalf("link: %q %v", link, err)
		}
		if _, err := os.Lstat(filepath.Join(filepath.Dir(target), "escape")); !os.IsNotExist(err) {
			t.Fatalf("an entry outside the workspace was exported: %v", err)
		}
	}
}

// A blob that is gone fails the export: an upgrade never makes a microVM with a file missing.
func TestExportTarFailsOnAMissingBlob(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	if err := os.RemoveAll(filepath.Join(m.cfg.Root, "accounts")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := m.ExportTar("iso_1", io.Discard); err == nil {
		t.Fatal("an export with a missing blob succeeded")
	}
}

// Dispose lets the isolate go, but says nothing (the sandbox lives on as a microVM) and leaves its snapshots, automatic
// ones too: Kantel keeps listing them as the sandbox's, an isolate's, and a sandbox is made from one, read or saved as
// before; they go when they expire or when the sandbox is deleted.
func TestDisposeRemovesTheIsolateButKeepsItsSnapshots(t *testing.T) {
	m, events := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	// An automatic snapshot taken as it stops, as before an upgrade of a stopped isolate.
	if _, err := m.Stop(context.Background(), proto.StopParams{SandboxID: "iso_1", SnapshotID: "snap_stop"}); err != nil {
		t.Fatal(err)
	}
	*events = nil
	if err := m.Dispose("iso_1"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Get("iso_1"); err == nil {
		t.Fatal("the isolate is still there")
	}
	if _, err := os.Stat(filepath.Join(m.cfg.Root, "sandboxes", "iso_1")); !os.IsNotExist(err) {
		t.Fatalf("its directory is still there: %v", err)
	}
	if len(*events) != 0 {
		t.Fatalf("it sent %v", *events)
	}
	for _, id := range []string{"snap_auto", "snap_stop"} {
		if !hasSnapshot(t, m, id) {
			t.Fatalf("its automatic snapshot %s is gone", id)
		}
	}
	// The one it stopped with is whole: listed, read, made a sandbox from (its manifest, as a create reads it), saved.
	if list, err := m.SnapshotFiles(t.Context(), "snap_stop", "/workspace"); err != nil || len(list) != 1 || list[0].Name != "a.txt" {
		t.Fatalf("its files: %v %v", list, err)
	}
	if data, _, err := m.SnapshotRead(t.Context(), "snap_stop", "/workspace/a.txt", 1<<20); err != nil || string(data) != "a" {
		t.Fatalf("read %q %v", data, err)
	}
	if man, err := m.snapshotManifest("snap_stop", "acct"); err != nil || man["a.txt"].Kind != "file" {
		t.Fatalf("its manifest for a create: %v %v", man, err)
	}
	if _, err := m.KeepSnapshot(context.Background(), proto.SnapshotParams{SnapshotID: "snap_kept", From: "snap_stop"}); err != nil {
		t.Fatalf("saving it: %v", err)
	}
	// Deleting one is still Kantel's to do (its expiry, or the sandbox's delete).
	if err := m.DeleteSnapshot("snap_stop"); err != nil || hasSnapshot(t, m, "snap_stop") {
		t.Fatalf("deleting it: %v", err)
	}
}

// A delete, unlike Dispose, removes the sandbox's automatic snapshots with it, and keeps its saved ones.
func TestDeleteRemovesTheAutomaticSnapshots(t *testing.T) {
	m, events := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	if _, err := m.SaveSnapshot(context.Background(), proto.SnapshotParams{SandboxID: "iso_1", SnapshotID: "snap_saved"}); err != nil {
		t.Fatal(err)
	}
	if err := m.Delete(context.Background(), "iso_1"); err != nil {
		t.Fatal(err)
	}
	if hasSnapshot(t, m, "snap_auto") {
		t.Fatal("its automatic snapshot is still there")
	}
	if !hasSnapshot(t, m, "snap_saved") {
		t.Fatal("its saved snapshot is gone")
	}
	if n := len(*events); n == 0 || (*events)[n-1].State != proto.StateDeleted {
		t.Fatalf("it sent %v", *events)
	}
}

// linkSamples is testdata/links.json: a workspace's files and links, each link's target with the one an upgrade gives it,
// and targets an upgrade leaves for the microVM's extractor to refuse, each with what that is given. An upgrade on the isolate's own host
// makes them here (exportLink), and one to another host in packages/hosts/src/workspace-files.ts, whose test reads the
// same file: a change to the rule starts there.
type linkSamples struct {
	Files   []string
	Links   map[string][2]string
	Refused map[string]string
}

func readLinkSamples(t *testing.T) linkSamples {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "links.json"))
	if err != nil {
		t.Fatal(err)
	}
	var s linkSamples
	if err := json.Unmarshal(raw, &s); err != nil {
		t.Fatal(err)
	}
	if len(s.Files) == 0 || len(s.Links) == 0 || len(s.Refused) == 0 {
		t.Fatalf("testdata/links.json has too little in it: %+v", s)
	}
	return s
}

// An isolate's links to absolute paths in its /workspace go into the microVM as links relative to where they are,
// which the guest's extractor takes (it refuses an absolute link) and which point at the same files there, whether
// reached through /workspace or /home/user/workspace. A link out of the workspace is still refused.
func TestExportTarMakesWorkspaceLinksRelative(t *testing.T) {
	samples := readLinkSamples(t)
	files, links := map[string]string{}, map[string]string{}
	for _, name := range samples.Files {
		files[name] = "in " + name
	}
	for name, link := range samples.Links {
		links[name] = link[0]
	}
	extract := func(links map[string]string) (string, error) {
		t.Helper()
		m, _ := upgradeManager(t, proto.StateRunning, files, nil, links)
		var buf bytes.Buffer
		if _, _, err := m.ExportTar("iso_1", &buf); err != nil {
			t.Fatal(err)
		}
		archive := filepath.Join(t.TempDir(), "upgrade.tar")
		if err := os.WriteFile(archive, buf.Bytes(), 0o600); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(t.TempDir(), "home", "user", "workspace")
		return target, guest.ExtractTar(archive, target, os.Getuid(), os.Getgid())
	}
	target, err := extract(links)
	if err != nil {
		t.Fatal(err)
	}
	for name, link := range samples.Links {
		if got, err := os.Readlink(filepath.Join(target, name)); err != nil || got != link[1] {
			t.Errorf("%s -> %q (%v), want %q", name, got, err, link[1])
		}
	}
	for p, file := range map[string]string{"abs": "src/a.txt", "src/up": "top.txt", "src/deep/root/top.txt": "top.txt", "src/dir/x": "src/deep/x", "dotdot": "top.txt", "double": "src/a.txt", "to-file": "top.txt", "rel-through": "top.txt", "src/rel-through": "top.txt", "through-to-top/top.txt": "top.txt", "src/via": "src/x", "jump/x": "src/deep/x"} {
		if got, err := os.ReadFile(filepath.Join(target, p)); err != nil || string(got) != "in "+file {
			t.Errorf("%s reads %q (%v), want %s", p, got, err, file)
		}
	}
	// A link that pointed nowhere still does, at the same name.
	if _, err := os.Stat(filepath.Join(target, "missing")); !os.IsNotExist(err) {
		t.Errorf("missing resolves: %v", err)
	}

	// One out of the workspace, absolute or climbing through it, is left as it was, and the extractor refuses it.
	// So is one the isolate can't resolve, through a missing directory or a file, though it would land on a file there
	// as text; and one too long to resolve.
	for _, long := range []string{strings.Repeat("./", 100_000) + "../top.txt", strings.Repeat("a/", 3000) + strings.Repeat("../", 3001) + "top.txt"} {
		samples.Refused[long] = long
	}
	man := Manifest{"jump": {Kind: "symlink", Target: links["jump"]}, "src": {Kind: "dir"}, "src/deep": {Kind: "dir"}, "top.txt": {Kind: "file"}}
	for out, left := range samples.Refused {
		man["out"] = Entry{Kind: "symlink", Target: out}
		if got := exportLink(man, "out", out); got != left {
			t.Errorf("a link to %.80s became %.80q, want %.80q", out, got, left)
		}
		if _, err := extract(map[string]string{"out": out, "jump": links["jump"]}); err == nil {
			t.Errorf("a link to %.80s was extracted", out)
		}
	}
}

// Files an older host let be written under a file or a link go into no microVM: the upgrade is refused before anything is
// held or made, saying which, as the isolate's listing shows an upgrade to another host nothing of them. One whose
// directory is only implied is listed like any.
func TestAnUpgradeOfFilesNoMicrovmCanHoldIsRefused(t *testing.T) {
	hold := func(man Manifest) (*Manager, error) {
		t.Helper()
		m, _ := upgradeManager(t, proto.StateRunning, nil, nil, nil)
		if err := writeJSONFile(filepath.Join(m.sandboxes["iso_1"].dir, "manifest.json"), man); err != nil {
			t.Fatal(err)
		}
		return m, m.Freeze("iso_1", "upg_1", time.Second)
	}
	file, dir := Entry{Kind: "file", SHA: "x"}, Entry{Kind: "dir"}
	for name, c := range map[string]struct {
		man  Manifest
		says string
	}{
		"under a file":              {Manifest{"a": file, "a/b": file}, "/workspace/a/b is under /workspace/a, which is a file"},
		"further under a file":      {Manifest{"d": dir, "d/a": file, "d/a/b/c": file}, "/workspace/d/a/b/c is under /workspace/d/a, which is a file"},
		"a directory under a file":  {Manifest{"a": file, "a/b": dir}, "/workspace/a/b is under /workspace/a, which is a file"},
		"under a link to somewhere": {Manifest{"d": dir, "l": {Kind: "symlink", Target: "d"}, "l/b": file}, "/workspace/l/b is under /workspace/l, which is a link"},
	} {
		m, err := hold(c.man)
		if codeOf(err) != proto.ErrConflict || !strings.Contains(err.Error(), c.says) {
			t.Errorf("%s: %v, want %q", name, err, c.says)
		}
		if m.FrozenBy("iso_1") != "" {
			t.Errorf("%s: held for an upgrade it was refused", name)
		}
	}
	m, err := hold(Manifest{"a/b/c": file, "a-file": file, "d": dir})
	if err != nil {
		t.Fatal(err)
	}
	var found []string
	for queue := []string{"/workspace"}; len(queue) > 0; queue = queue[1:] {
		list, err := m.ListFiles(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: queue[0]})
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range list.Entries {
			found = append(found, e.Path)
			if e.Type == "dir" {
				queue = append(queue, e.Path)
			}
		}
	}
	if want := []string{"/workspace/a", "/workspace/a-file", "/workspace/d", "/workspace/a/b", "/workspace/a/b/c"}; !slices.Equal(found, want) {
		t.Errorf("a walk down found %v, want %v", found, want)
	}
}

// A command needs a microVM when it ran a program only a microVM has: the shell's refusal, or a microVM program it
// didn't find. A typo, or another exit code, isn't one.
func TestNeedsMicrovmReadsTheShellsAnswer(t *testing.T) {
	cases := []struct {
		exit   int
		stderr string
		want   string
	}{
		{127, "tar: not available in an isolate, which runs only its shell's own commands. Use a microVM.\n", "tar"},
		{127, "bash: python3: command not available in browser environments. Exclude 'python3'\n", "python3"},
		{127, "bash: git: command not found\n", "git"},
		{127, "bash: line 2: npm: command not found\n", "npm"},
		{127, "bash: gti: command not found\n", ""},
		{1, "bash: git: command not found\n", ""},
		{127, "", ""},
	}
	for _, c := range cases {
		got := needsMicrovm(c.exit, c.stderr)
		switch {
		case c.want == "" && got != nil:
			t.Errorf("%d %q: %+v, want none", c.exit, c.stderr, got)
		case c.want != "" && (got == nil || got.Command != c.want || got.Reason == ""):
			t.Errorf("%d %q: %+v, want %s", c.exit, c.stderr, got, c.want)
		}
	}
}

// Whose upgrade holds an isolate is answered while something has the isolate, as a snapshot of it does: the host's list asks
// it, and waits for none.
func TestWhoFrozeAnIsolateIsAnsweredWithoutWaitingForIt(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.must(c.Freeze("iso_1", "upg_1", time.Second))
	s := c.sandboxes["iso_1"]
	s.mu.Lock()
	defer s.mu.Unlock()
	by := make(chan string, 1)
	go func() { by <- c.FrozenBy("iso_1") }()
	select {
	case op := <-by:
		if op != "upg_1" {
			t.Errorf("held by %q", op)
		}
	case <-time.After(5 * time.Second):
		t.Error("it waited for the isolate")
	}
}

// Freeze waits for a command or write under way (one holding the exec lock) to end, then refuses every write until
// Thaw, so the files an upgrade copies are one version; a freeze that waits too long fails, and the isolate is as it
// was. It is kept on disk.
func TestFreezeHoldsTheIsolateStillForItsUpgrade(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	s := m.sandboxes["iso_1"]
	// A command runs: a freeze that can't wait for it fails.
	s.exec.Lock()
	if err := m.Freeze("iso_1", "upg_1", 50*time.Millisecond); err == nil {
		t.Fatal("froze under a running command")
	}
	if m.FrozenBy("iso_1") != "" {
		t.Fatal("a failed freeze left it frozen")
	}
	// One that ends while the freeze waits: the freeze waits for it.
	frozen := make(chan error, 1)
	go func() { frozen <- m.Freeze("iso_1", "upg_1", 5*time.Second) }()
	time.Sleep(50 * time.Millisecond)
	select {
	case err := <-frozen:
		t.Fatalf("froze while the command ran: %v", err)
	default:
	}
	s.exec.Unlock()
	if err := <-frozen; err != nil {
		t.Fatal(err)
	}
	write := func() error {
		return m.WriteFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/b.txt"}, []byte("b"))
	}
	if err := write(); err == nil {
		t.Fatal("a write landed in a frozen isolate")
	}
	if _, err := m.Exec(context.Background(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err == nil {
		t.Fatal("a command ran in a frozen isolate")
	}
	// Reads go on.
	if data, err := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a.txt"}); err != nil || string(data.Data) != "a" {
		t.Fatalf("read %q %v", data.Data, err)
	}
	if err := m.Freeze("iso_1", "upg_1", 0); err != nil {
		t.Fatalf("freezing again for the same upgrade: %v", err)
	}
	if err := m.Freeze("iso_1", "upg_2", 0); err == nil {
		t.Fatal("another upgrade froze it too")
	}
	raw, _ := os.ReadFile(filepath.Join(s.dir, "meta.json"))
	if !strings.Contains(string(raw), `"frozen": "upg_1"`) {
		t.Fatalf("meta.json doesn't keep it: %s", raw)
	}
	if err := m.Thaw("iso_1", "upg_2", false); err != nil || m.FrozenBy("iso_1") != "upg_1" {
		t.Fatal("another upgrade thawed it")
	}
	if err := m.Thaw("iso_1", "upg_1", false); err != nil {
		t.Fatal(err)
	}
	if err := write(); err != nil {
		t.Fatalf("a write after the thaw: %v", err)
	}
}

// An upgrade that is over never holds the isolate again, though its freeze comes after its thaw: no gateway may be left
// to thaw it. Kept on disk, for a host that restarts between the two. Another upgrade's freeze holds it as ever.
func TestAFreezeAfterItsThawIsRefused(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	s := m.sandboxes["iso_1"]
	if err := m.Thaw("iso_1", "upg_1", true); err != nil {
		t.Fatal(err)
	}
	if err := m.Freeze("iso_1", "upg_1", 0); codeOf(err) != proto.ErrConflict || m.FrozenBy("iso_1") != "" {
		t.Fatalf("a late freeze: %v, held by %q", err, m.FrozenBy("iso_1"))
	}
	restarted := &sandbox{dir: s.dir, meta: savedMeta(t, s)}
	m.sandboxes["iso_1"] = restarted
	if err := m.Freeze("iso_1", "upg_1", 0); codeOf(err) != proto.ErrConflict {
		t.Fatalf("a late freeze after a restart: %v", err)
	}
	// One that only lets go here (its host had no room) goes on to another host, and holds it for that.
	for range 2 {
		if err := errors.Join(m.Freeze("iso_1", "upg_2", 0), m.Thaw("iso_1", "upg_2", false)); err != nil {
			t.Fatal(err)
		}
	}
	// The newest are kept, and no more than that.
	for i := range 2 * upgradesOverKept {
		if err := m.Thaw("iso_1", fmt.Sprintf("upg_more_%d", i), true); err != nil {
			t.Fatal(err)
		}
	}
	if over := savedMeta(t, restarted).UpgradesOver; len(over) != upgradesOverKept || over[len(over)-1] != fmt.Sprintf("upg_more_%d", 2*upgradesOverKept-1) {
		t.Fatalf("kept %v", over)
	}
}

// A thaw answers that it is done only once it is on the disk: one whose save failed is saved by the next, so a restart
// never brings the freeze back. So is what a failed freeze may have left there.
func TestAThawIsDoneOnlyOnceItIsSaved(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	s := m.sandboxes["iso_1"]
	if err := m.Freeze("iso_1", "upg_1", 0); err != nil {
		t.Fatal(err)
	}
	// Nothing can be written beside meta.json while a directory has its temporary file's name.
	block := filepath.Join(s.dir, "meta.json.tmp")
	blocked := func(fn func() error) {
		t.Helper()
		if err := os.Mkdir(block, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := fn(); err == nil {
			t.Fatal("answered as done, and nothing saved")
		}
		if err := os.Remove(block); err != nil {
			t.Fatal(err)
		}
	}
	for _, over := range []bool{false, true} {
		blocked(func() error { return errors.Join(m.Thaw("iso_1", "upg_1", over), m.Thaw("iso_1", "upg_1", over)) })
		if by := savedMeta(t, s).Frozen; by != "upg_1" {
			t.Fatalf("the disk has it held by %q", by)
		}
		if err := m.Thaw("iso_1", "upg_1", over); err != nil {
			t.Fatal(err)
		}
		if by := savedMeta(t, s).Frozen; by != "" {
			t.Fatalf("thawed, a restart would have it held by %q", by)
		}
		if !over {
			if err := m.Freeze("iso_1", "upg_1", 0); err != nil {
				t.Fatal(err)
			}
		}
	}
	// A freeze whose save failed once the file was in place: the disk has it, and the thaw after it takes it off.
	blocked(func() error { return m.Freeze("iso_1", "upg_2", 0) })
	onDisk := savedMeta(t, s)
	onDisk.Frozen = "upg_2"
	if err := writeJSONFile(filepath.Join(s.dir, "meta.json"), onDisk); err != nil {
		t.Fatal(err)
	}
	if err := m.Thaw("iso_1", "upg_2", false); err != nil {
		t.Fatal(err)
	}
	if by := savedMeta(t, s).Frozen; by != "" {
		t.Fatalf("after a failed freeze's thaw, a restart would have it held by %q", by)
	}
}

func savedMeta(t *testing.T, s *sandbox) meta {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(s.dir, "meta.json"))
	if err != nil {
		t.Fatal(err)
	}
	var saved meta
	if err := json.Unmarshal(raw, &saved); err != nil {
		t.Fatal(err)
	}
	return saved
}

func codeOf(err error) string {
	var refused *proto.Error
	if errors.As(err, &refused) {
		return refused.Code
	}
	return ""
}

// While an upgrade holds the isolate still, its reads are answered from the manifest as the first of them read it (an
// upgrade to another host reads each file in its own call, and parsing a manifest of 20,000 entries for each made the
// move quadratic); a thaw lets them read the file again.
func TestAFrozenIsolatesReadsKeepItsManifest(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	s := m.sandboxes["iso_1"]
	read := func() (string, error) {
		data, err := m.ReadFile(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/a.txt"})
		return string(data.Data), err
	}
	manifest := filepath.Join(s.dir, "manifest.json")
	good, _ := os.ReadFile(manifest)
	if err := m.Freeze("iso_1", "upg_1", time.Second); err != nil {
		t.Fatal(err)
	}
	if got, err := read(); err != nil || got != "a" {
		t.Fatalf("read %q %v", got, err)
	}
	// Not read again while it is frozen: a manifest.json nothing can parse doesn't matter.
	if err := os.WriteFile(manifest, []byte("not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if got, err := read(); err != nil || got != "a" {
			t.Fatalf("a frozen isolate's read: %q %v", got, err)
		}
	}
	if list, err := m.ListFiles(context.Background(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace"}); err != nil || len(list.Entries) == 0 {
		t.Fatalf("a frozen isolate's list: %v %v", list, err)
	}
	// Thawed, it reads the file again.
	if err := m.Thaw("iso_1", "upg_1", false); err != nil {
		t.Fatal(err)
	}
	if _, err := read(); err == nil {
		t.Fatal("a thawed isolate's read kept the manifest it was frozen with")
	}
	if err := os.WriteFile(manifest, good, 0o600); err != nil {
		t.Fatal(err)
	}
	if got, err := read(); err != nil || got != "a" {
		t.Fatalf("read %q %v", got, err)
	}
}
