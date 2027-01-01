package microvm

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// unsquashfs 4.6's `-lln -max-depth 2 -d "" image /etc`.
const unsquashfsEtc = `drwxr-xr-x 0/0                      37 2026-11-04 13:32 
drwxr-xr-x 0/0                      71 2026-11-04 13:32 /etc
drwxr-xr-x 0/0                       3 2026-11-04 13:32 /etc/a b
prw-r--r-- 0/0                       0 2026-11-04 13:32 /etc/fifo
lrwxrwxrwx 0/0                       5 2026-11-04 13:32 /etc/l -> x.txt
drwxr-xr-x 0/0                      27 2026-11-04 13:32 /etc/sub
-rwsr-xr-x 0/0                       3 2026-11-04 13:32 /etc/x.txt
`

func TestParseUnsquashfs(t *testing.T) {
	entries, found, err := parseUnsquashfs(unsquashfsEtc, "/etc")
	if err != nil || !found {
		t.Fatalf("found %v, err %v", found, err)
	}
	got := map[string]dentry{}
	for _, e := range entries {
		got[e.name] = e
	}
	want := map[string]struct {
		kind string
		mode uint32
		size int64
	}{
		"a b":   {"dir", 0o755, 3},
		"fifo":  {"other", 0o644, 0},
		"l":     {"symlink", 0o777, 5},
		"sub":   {"dir", 0o755, 27},
		"x.txt": {"file", 0o4755, 3},
	}
	if len(got) != len(want) {
		t.Fatalf("entries %v", entries)
	}
	for name, w := range want {
		e, ok := got[name]
		if !ok || kind(e.mode) != w.kind || e.mode&0o7777 != w.mode || e.size != w.size {
			t.Errorf("%s: %+v (%s), want %+v", name, e, kind(e.mode), w)
		}
	}
	if _, found, _ := parseUnsquashfs(unsquashfsEtc, "/etc/x.txt"); found {
		t.Error("a file is listed as a directory")
	}
	if _, found, _ := parseUnsquashfs(unsquashfsEtc, "/nope"); found {
		t.Error("a missing directory is found")
	}
}

// With squashfs-tools on the machine: a real squashfs image, read by its literal names (unsquashfs's wildcards off).
func TestSquashfsImageReadsLiteralNames(t *testing.T) {
	for _, tool := range []string{"mksquashfs", "unsquashfs"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("no " + tool)
		}
	}
	src := t.TempDir()
	for name, content := range map[string]string{"app/[ab].txt": "literal", "app/a.txt": "a", "app/b.txt": "b", "app/[slug]/f": "in"} {
		full := filepath.Join(src, name)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	image := filepath.Join(t.TempDir(), "image.sqfs")
	if out, err := exec.Command("mksquashfs", src, image, "-no-progress", "-quiet").CombinedOutput(); err != nil {
		t.Fatalf("mksquashfs: %v %s", err, out)
	}
	entries, found, err := imageList(context.Background(), image, "/app")
	if err != nil || !found || len(entries) != 4 {
		t.Fatalf("/app: %v %v %v", entries, found, err)
	}
	if entries, found, err := imageList(context.Background(), image, "/app/[slug]"); err != nil || !found || len(entries) != 1 || entries[0].name != "f" {
		t.Errorf("/app/[slug]: %v %v %v", entries, found, err)
	}
	if _, found, err := imageList(context.Background(), image, "/nope"); err != nil || found {
		t.Errorf("/nope: %v %v", found, err)
	}
	got, err := imageRead(context.Background(), image, "/app/[ab].txt", dentry{}, 1<<20)
	if err != nil || string(got) != "literal" {
		t.Errorf("[ab].txt: %q %v", got, err)
	}
}

func TestModeOfSpecialBits(t *testing.T) {
	for s, want := range map[string]uint32{
		"drwxrwxrwt": 0o041777,
		"-rwxr-sr-x": 0o102755,
		"-rwSr--r--": 0o104644,
		"drwxr-xr-T": 0o041754,
	} {
		if got := modeOf(s); got != want {
			t.Errorf("%s: %o, want %o", s, got, want)
		}
	}
}

func TestImageFormat(t *testing.T) {
	dir := t.TempDir()
	write := func(name string, at int, magic []byte) string {
		raw := make([]byte, 4096)
		copy(raw[at:], magic)
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, raw, 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	ext := binary.LittleEndian.AppendUint16(nil, 0xEF53)
	erofs := binary.LittleEndian.AppendUint32(nil, 0xE0F5E1E2)
	for p, want := range map[string]string{
		write("a.ext4", 1080, ext):           "ext4",
		write("a.sqfs", 0, []byte("hsqs")):   "squashfs",
		write("a.erofs", 1024, erofs):        "erofs",
		write("a.raw", 0, []byte("nothing")): "",
	} {
		if got := imageFormat(p); got != want {
			t.Errorf("%s: %q, want %q", filepath.Base(p), got, want)
		}
	}
	// An image this host can't read is an error, never an empty directory.
	_, found, err := imageList(context.Background(), filepath.Join(dir, "a.erofs"), "/etc")
	var perr *proto.Error
	if found || !errors.As(err, &perr) || perr.Code != proto.ErrUnsupported {
		t.Errorf("erofs: found %v, err %v", found, err)
	}
}

func TestNoteGuestForgetsTheLastReport(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "templates", "default")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	m := &Manager{cfg: Config{Root: root}}
	m.noteGuest(dir, &proto.GuestCapabilities{Arch: "x86_64"})
	for _, d := range []string{dir, root} {
		if _, err := os.Stat(filepath.Join(d, guestFile)); err != nil || m.guestOf("") == nil {
			t.Fatalf("a report isn't kept in %s: %v", d, err)
		}
	}
	// A template with no report (an older agent): nothing of the one before it stays, in the template or the root.
	m.noteGuest(dir, nil)
	for _, d := range []string{dir, root} {
		if _, err := os.Stat(filepath.Join(d, guestFile)); !os.IsNotExist(err) || m.guestOf("") != nil {
			t.Errorf("the last template's report outlives it in %s: %v, %v", d, err, m.guestOf(""))
		}
	}
}

// A snapshot's files are read over the root filesystem a sandbox made from it reads: the template's it records, else
// the host's image.
func TestSnapshotFilesReadTheRootfsTheSnapshotRestoresOnto(t *testing.T) {
	m, _ := testManager(t)
	templateRootfs, _, err := m.tpl.rootfs.rootfs(context.Background(), testTemplateImage)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		id, rootfs, want string
	}{
		{"snap_template", templateRootfs, templateRootfs},
		{"snap_old", "", m.cfg.Rootfs},
	} {
		dir := m.snapshotDir(c.id)
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		_ = os.WriteFile(filepath.Join(dir, fc.DiskFile), []byte("disk"), 0o600)
		raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: c.id}, Size: DefaultSizes[1].Name, Rootfs: c.rootfs})
		if err := os.WriteFile(filepath.Join(dir, "meta.json"), raw, 0o600); err != nil {
			t.Fatal(err)
		}
		disk, lower, err := m.snapshotLayers(c.id)
		if err != nil {
			t.Fatal(err)
		}
		if disk != filepath.Join(dir, fc.DiskFile) || lower != c.want {
			t.Fatalf("%s: layers %s over %s, want %s", c.id, disk, lower, c.want)
		}
		origin, err := m.startOf(context.Background(), proto.CreateParams{SandboxID: "sbx_1", From: c.id}, DefaultSizes[1])
		if err != nil {
			t.Fatal(err)
		}
		if origin.rootfs != lower || origin.disk != disk {
			t.Fatalf("%s: a sandbox made from it reads %s over %s; its files are read as %s over %s", c.id, origin.disk, origin.rootfs, disk, lower)
		}
	}
	if _, _, err := m.snapshotLayers("snap_none"); err == nil {
		t.Fatal("a snapshot that isn't there has layers")
	}
}

// ext4Image makes an ext4 image of files (a name ending in / is a directory), then runs debugfs commands on it: what an
// overlay marks a deleted file and an opaque directory with, which only root may make on a mounted file system.
func ext4Image(t testing.TB, files map[string]string, commands ...string) string {
	t.Helper()
	for _, tool := range []string{"mkfs.ext4", "debugfs"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("no " + tool)
		}
	}
	src := t.TempDir()
	for name, content := range files {
		full := filepath.Join(src, name)
		dir := filepath.Dir(full)
		if strings.HasSuffix(name, "/") {
			dir = full
		}
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		if dir == full {
			continue
		}
		if target, link := strings.CutPrefix(content, "-> "); link {
			if err := os.Symlink(target, full); err != nil {
				t.Fatal(err)
			}
		} else if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	image := filepath.Join(t.TempDir(), "image.ext4")
	if out, err := exec.Command("mkfs.ext4", "-q", "-F", "-d", src, image, "64M").CombinedOutput(); err != nil {
		t.Fatalf("mkfs.ext4: %v %s", err, out)
	}
	if len(commands) > 0 {
		cmd := exec.Command("debugfs", "-w", "-f", "-", image)
		cmd.Stdin = strings.NewReader(strings.Join(commands, "\n") + "\n")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("debugfs: %v %s", err, out)
		}
	}
	return image
}

// layeredSnapshot is a Manager with a snapshot whose disk is over image.
func layeredSnapshot(t testing.TB, id, disk, image string) *Manager {
	t.Helper()
	m := &Manager{cfg: Config{Root: t.TempDir(), Rootfs: image}}
	dir := m.snapshotDir(id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(disk, filepath.Join(dir, fc.DiskFile)); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(snapshotMeta{SnapshotInfo: proto.SnapshotInfo{ID: id}})
	if err := os.WriteFile(filepath.Join(dir, "meta.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	return m
}

func codeOf(err error) string {
	var perr *proto.Error
	if errors.As(err, &perr) {
		return perr.Code
	}
	return ""
}

// What a directory's listing says is there and what can be read by its path are the same, as the sandbox saw them:
// whatever is deleted, replaced or hidden by an opaque directory, at any level above it.
func TestSnapshotListingAndReadingAgree(t *testing.T) {
	image := ext4Image(t, map[string]string{
		"etc/kept": "image", "etc/changed": "image", "etc/gone": "image",
		"opaque/image": "image", "opaque/sub/image": "image", "opaque/sub/deep/image": "image",
		"removed/sub/image": "image", "replaced/sub/image": "image", "linked/sub/image": "image",
		`we"ird/image`: "image",
	})
	disk := ext4Image(t, map[string]string{
		"root/etc/changed": "disk", "root/etc/new": "disk",
		"root/opaque/disk": "disk", "root/opaque/sub/disk": "disk",
		"root/replaced": "disk", "root/linked": "-> real", "root/real/sub/disk": "disk",
		`root/we"ird/disk`: "disk",
		"work/":            "",
	}, "cd /root", "mknod removed c 0 0", "cd /root/etc", "mknod gone c 0 0", "ea_set /root/opaque trusted.overlay.opaque y")
	m := layeredSnapshot(t, "snap1", disk, image)

	want := map[string]string{
		"/etc/kept": "image", "/etc/changed": "disk", "/etc/new": "disk",
		"/opaque/disk": "disk", "/opaque/sub/disk": "disk",
		"/replaced": "disk", "/real/sub/disk": "disk",
		`/we"ird/image`: "image", `/we"ird/disk`: "disk",
	}
	listed := map[string]bool{}
	var walk func(dir string)
	walk = func(dir string) {
		entries, err := m.SnapshotFiles(context.Background(), "snap1", dir)
		if err != nil {
			t.Fatalf("%s: %v", dir, err)
		}
		for _, e := range entries {
			switch {
			case e.Name == "lost+found":
			case e.Type == "dir":
				walk(e.Path)
			case e.Type == "file":
				listed[e.Path] = true
			}
		}
	}
	walk("/")
	for p, content := range want {
		if !listed[p] {
			t.Errorf("%s isn't listed", p)
		}
		if got, _, err := m.SnapshotRead(context.Background(), "snap1", p, 1<<20); err != nil || string(got) != content {
			t.Errorf("%s reads %q (%v), want the %s's", p, got, err, content)
		}
	}
	for p := range listed {
		if want[p] == "" {
			t.Errorf("%s is listed", p)
		}
	}
	for _, p := range []string{
		"/etc/gone", "/opaque/image", "/opaque/sub/image", "/opaque/sub/deep/image", "/removed/sub/image", "/replaced/sub/image",
		"/linked/sub/image", "/nope/file",
	} {
		if got, _, err := m.SnapshotRead(context.Background(), "snap1", p, 1<<20); codeOf(err) != proto.ErrNotFound {
			t.Errorf("%s reads %q (%v), want not_found", p, got, err)
		}
		if got, err := m.SnapshotFiles(context.Background(), "snap1", filepath.Dir(p)); err == nil && slices.ContainsFunc(got, func(e proto.FileEntry) bool { return e.Path == p }) {
			t.Errorf("%s is listed in its directory", p)
		}
	}
	for _, dir := range []string{"/removed", "/removed/sub", "/replaced/sub", "/opaque/sub/deep", "/replaced", "/nope"} {
		if got, err := m.SnapshotFiles(context.Background(), "snap1", dir); codeOf(err) != proto.ErrNotFound {
			t.Errorf("%s lists %v (%v), want not_found", dir, got, err)
		}
	}
	// A file reached through a link of the disk's, as before.
	if got, _, err := m.SnapshotRead(context.Background(), "snap1", "/linked/sub/disk", 1<<20); err != nil || string(got) != "disk" {
		t.Errorf("through a link: %q %v", got, err)
	}
	// One larger than was asked for, in either layer, is its size alone.
	for p, content := range want {
		if got, size, err := m.SnapshotRead(context.Background(), "snap1", p, int64(len(content))-1); err != nil || got != nil || size != int64(len(content)) {
			t.Errorf("%s past the most asked for: %q, %d bytes (%v)", p, got, size, err)
		}
	}
	if _, _, err := m.SnapshotRead(context.Background(), "snap1", "/etc", 1<<20); codeOf(err) != proto.ErrInvalid {
		t.Errorf("a directory read as a file: %v", err)
	}
}

// A disk that can't be read is an error, never an image's file in place of the one the sandbox changed or deleted.
func TestAnUnreadableSnapshotDiskIsAnError(t *testing.T) {
	image := ext4Image(t, map[string]string{"etc/file": "image"})
	disk := filepath.Join(t.TempDir(), "disk")
	if err := os.WriteFile(disk, make([]byte, 1<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	m := layeredSnapshot(t, "snap1", disk, image)
	if got, _, err := m.SnapshotRead(context.Background(), "snap1", "/etc/file", 1<<20); err == nil || codeOf(err) == proto.ErrNotFound {
		t.Errorf("read %q, %v", got, err)
	}
	if got, err := m.SnapshotFiles(context.Background(), "snap1", "/etc"); err == nil || codeOf(err) == proto.ErrNotFound {
		t.Errorf("listed %v, %v", got, err)
	}
}

// A directory listed again is answered from what was kept, until its snapshot is deleted or its image is replaced.
func TestSnapshotListingsAreKept(t *testing.T) {
	image := ext4Image(t, map[string]string{"etc/file": "image"})
	m := layeredSnapshot(t, "snap1", ext4Image(t, map[string]string{"root/etc/new": "disk"}), image)
	first, err := m.SnapshotFiles(context.Background(), "snap1", "/etc")
	if err != nil || len(first) != 2 {
		t.Fatal(first, err)
	}
	if again, err := m.SnapshotFiles(context.Background(), "snap1", "/etc/"); err != nil || &again[0] != &first[0] {
		t.Fatalf("listed again: %v", err)
	}
	if err := os.Chtimes(image, time.Now(), time.Now().Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if replaced, err := m.SnapshotFiles(context.Background(), "snap1", "/etc"); err != nil || &replaced[0] == &first[0] {
		t.Fatalf("over another image, the listing kept is answered (%v)", err)
	}
	m.listings.forget("snap1")
	if len(m.listings.kept) != 0 {
		t.Fatal("a deleted snapshot's listings are kept")
	}
}

func TestListingsKeptAreBounded(t *testing.T) {
	var l listings
	of := func(p string) listingOf { return listingOf{id: "snap1", path: p} }
	for i := range maxListings {
		l.keep(of(strings.Repeat("a", i+1)), make([]proto.FileEntry, 1))
	}
	// The oldest is asked for, so the next oldest goes.
	if _, ok := l.get(of("a")); !ok {
		t.Fatal("not kept")
	}
	l.keep(of("new"), nil)
	if _, ok := l.get(of("aa")); ok || len(l.kept) != maxListings {
		t.Fatalf("%d are kept, the one least lately asked for among them: %v", len(l.kept), ok)
	}
	l.keep(of("large"), make([]proto.FileEntry, maxListingEntries))
	if _, ok := l.get(of("large")); !ok || len(l.kept) != 1 && len(l.kept) != 2 {
		t.Fatalf("%d are kept beside one of as many entries as all may have", len(l.kept))
	}
	l.keep(of("larger"), make([]proto.FileEntry, maxListingEntries+1))
	if len(l.kept) != 0 {
		t.Fatalf("one of more entries than all may have is kept: %d", len(l.kept))
	}
}

// Odd characters in paths (quotes, semicolons, newlines, carriage returns, NUL, <inode>) never split into extra debugfs
// commands, and a fast symlink whose target mimics debugfs's batch prompt falls back cleanly without spoofing resolution.
func TestSnapshotOddPathsAndSpoofedSymlink(t *testing.T) {
	image := ext4Image(t, map[string]string{
		"dir/semi;pwd/file":     "semi-img",
		"dir/q\"name/file":      "quote-img",
		"dir/bs\\name/file":     "bs-img",
		"dir/<2>/file":          "angle-img",
		"dir/nl\nname/file":     "nl-img",
		"dir/cr\rname/file":     "cr-img",
		"spoof/sub/hidden.txt":  "hidden",
		"deep/a/b/c/from-image": "deep-img",
	})
	disk := ext4Image(t, map[string]string{
		"root/dir/semi;pwd/disk": "semi-disk",
		"root/dir/nl\nname/disk": "nl-disk",
		"root/dir/cr\rname/disk": "cr-disk",
		// Fast symlink (<60 bytes) whose target looks like a debugfs -f prompt for its ancestor.
		"root/spoof": "-> x\ndebugfs: stat \"/root/spoof\"\nInode: 1",
	})
	m := layeredSnapshot(t, "snap1", disk, image)

	for p, want := range map[string]string{
		"/dir/semi;pwd/file":     "semi-img",
		"/dir/semi;pwd/disk":     "semi-disk",
		"/dir/q\"name/file":      "quote-img",
		"/dir/bs\\name/file":     "bs-img",
		"/dir/<2>/file":          "angle-img",
		"/dir/nl\nname/file":     "nl-img",
		"/dir/nl\nname/disk":     "nl-disk",
		"/dir/cr\rname/file":     "cr-img",
		"/dir/cr\rname/disk":     "cr-disk",
		"/deep/a/b/c/from-image": "deep-img",
	} {
		got, _, err := m.SnapshotRead(context.Background(), "snap1", p, 1<<20)
		if err != nil || string(got) != want {
			t.Errorf("%q: got %q (%v), want %q", p, got, err, want)
		}
	}
	// A path with a newline that looks like a second command stays not_found and never runs another command.
	if got, _, err := m.SnapshotRead(context.Background(), "snap1", "/dir/x\"\nls /root\n\"/y", 1<<20); codeOf(err) != proto.ErrNotFound {
		t.Errorf("newline injection path: got %q (%v), want not_found", got, err)
	}
	// A NUL byte can't name a file and is refused as not_found.
	if _, _, err := m.SnapshotRead(context.Background(), "snap1", "/dir/a\x00b", 1<<20); codeOf(err) != proto.ErrNotFound {
		t.Errorf("NUL path read: %v, want not_found", err)
	}
	if _, err := m.SnapshotFiles(context.Background(), "snap1", "/dir/a\x00b"); codeOf(err) != proto.ErrNotFound {
		t.Errorf("NUL path list: %v, want not_found", err)
	}
	// Nor can more than Linux takes: what looking it up needs grows with the square of its length.
	long := strings.Repeat("/a", 50_000)
	if _, _, err := m.SnapshotRead(context.Background(), "snap1", long, 1<<20); codeOf(err) != proto.ErrInvalid {
		t.Errorf("long path read: %v, want invalid", err)
	}
	if _, err := m.SnapshotFiles(context.Background(), "snap1", long); codeOf(err) != proto.ErrInvalid {
		t.Errorf("long path list: %v, want invalid", err)
	}
	if _, _, err := m.SnapshotRead(context.Background(), "snap1", long[:snapfsMaxPath], 1<<20); codeOf(err) != proto.ErrNotFound {
		t.Errorf("the longest path read: %v, want not_found", err)
	}
	// The symlink at /root/spoof hides /spoof/sub/hidden.txt in the image even though its target mimics debugfs's prompt.
	if got, _, err := m.SnapshotRead(context.Background(), "snap1", "/spoof/sub/hidden.txt", 1<<20); codeOf(err) != proto.ErrNotFound {
		t.Errorf("spoofed symlink path: got %q (%v), want not_found", got, err)
	}
}

// debugfs and unsquashfs honour the caller's context deadline and stop immediately when output exceeds the bound.
func TestSnapfsTimeoutsAndOutputBounds(t *testing.T) {
	t.Run("debugfs output bound", func(t *testing.T) {
		files := map[string]string{}
		for i := range 200 {
			files[fmt.Sprintf("root/many/file-%04d.txt", i)] = "x"
		}
		m := layeredSnapshot(t, "snap1", ext4Image(t, files), ext4Image(t, map[string]string{"a": "a"}))
		prev := snapfsMaxOutput
		snapfsMaxOutput = 512
		t.Cleanup(func() { snapfsMaxOutput = prev })
		_, err := m.SnapshotFiles(context.Background(), "snap1", "/many")
		if codeOf(err) != proto.ErrInvalid {
			t.Fatalf("over output cap: got %v, want invalid", err)
		}
	})

	t.Run("debugfs and unsquashfs context timeout", func(t *testing.T) {
		bin := t.TempDir()
		for _, tool := range []string{"debugfs", "unsquashfs"} {
			script := filepath.Join(bin, tool)
			if err := os.WriteFile(script, []byte("#!/bin/sh\nexec sleep 30\n"), 0o755); err != nil {
				t.Fatal(err)
			}
		}
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

		// Fake squashfs magic so imageList/imageRead dispatch to unsquashfs.
		sqfs := filepath.Join(t.TempDir(), "image.sqfs")
		if err := os.WriteFile(sqfs, append([]byte("hsqs"), make([]byte, 4096)...), 0o600); err != nil {
			t.Fatal(err)
		}
		disk := filepath.Join(t.TempDir(), "disk.ext4")
		if err := os.WriteFile(disk, make([]byte, 4096), 0o600); err != nil {
			t.Fatal(err)
		}
		m := layeredSnapshot(t, "snap1", disk, sqfs)

		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()
		start := time.Now()
		_, err := m.SnapshotFiles(ctx, "snap1", "/etc")
		if codeOf(err) != proto.ErrTimeout {
			t.Fatalf("debugfs timeout: got %v, want timeout", err)
		}
		if time.Since(start) > 5*time.Second {
			t.Fatalf("debugfs took %v after deadline", time.Since(start))
		}

		ctx2, cancel2 := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel2()
		_, _, err = unsquashfsList(ctx2, sqfs, "/etc")
		if codeOf(err) != proto.ErrTimeout {
			t.Fatalf("unsquashfs list timeout: got %v, want timeout", err)
		}

		ctx3, cancel3 := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel3()
		_, err = imageRead(ctx3, sqfs, "/etc/x", dentry{}, 1<<20)
		if codeOf(err) != proto.ErrTimeout {
			t.Fatalf("unsquashfs cat timeout: got %v, want timeout", err)
		}
	})

	t.Run("unsquashfs output bound", func(t *testing.T) {
		bin := t.TempDir()
		// Emit 2 KiB of output regardless of arguments.
		script := filepath.Join(bin, "unsquashfs")
		if err := os.WriteFile(script, []byte("#!/bin/sh\nhead -c 2048 /dev/zero | tr '\\0' 'a'\n"), 0o755); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
		sqfs := filepath.Join(t.TempDir(), "image.sqfs")
		if err := os.WriteFile(sqfs, append([]byte("hsqs"), make([]byte, 4096)...), 0o600); err != nil {
			t.Fatal(err)
		}
		prev := snapfsMaxOutput
		snapfsMaxOutput = 512
		t.Cleanup(func() { snapfsMaxOutput = prev })
		if _, _, err := unsquashfsList(context.Background(), sqfs, "/etc"); codeOf(err) != proto.ErrInvalid {
			t.Fatalf("unsquashfs -lln over bound: got %v, want invalid", err)
		}
		if _, err := imageRead(context.Background(), sqfs, "/etc/x", dentry{}, 512); codeOf(err) != proto.ErrInvalid {
			t.Fatalf("unsquashfs -cat over bound: got %v, want invalid", err)
		}
	})
}

// A page of a directory of 10,000 files, half of them the image's: the first, and any after it.
func BenchmarkSnapshotDirectoryPage(b *testing.B) {
	files := func(under, of string) map[string]string {
		out := map[string]string{}
		for i := range 5000 {
			out[fmt.Sprintf("%shome/user/dir/%s-%05d.txt", under, of, i)] = ""
		}
		return out
	}
	m := layeredSnapshot(b, "snap1", ext4Image(b, files("root/", "disk")), ext4Image(b, files("", "image")))
	for _, page := range []string{"first", "later"} {
		b.Run(page, func(b *testing.B) {
			for range b.N {
				if page == "first" {
					m.listings.forget("snap1")
				}
				if entries, err := m.SnapshotFiles(context.Background(), "snap1", "/home/user/dir"); err != nil || len(entries) != 10_000 {
					b.Fatal(len(entries), err)
				}
			}
		})
	}
}

// A small file read by its path, four directories down in the disk, and one in a 5,000-file directory of the image.
func BenchmarkSnapshotRead(b *testing.B) {
	b.Run("disk", func(b *testing.B) {
		m := layeredSnapshot(b, "snap1", ext4Image(b, map[string]string{"root/home/user/app/src/a.txt": "a"}), ext4Image(b, map[string]string{"home/user/x": ""}))
		b.ResetTimer()
		for range b.N {
			if _, _, err := m.SnapshotRead(context.Background(), "snap1", "/home/user/app/src/a.txt", 1<<20); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("image", func(b *testing.B) {
		files := map[string]string{}
		for i := range 5000 {
			files[fmt.Sprintf("home/user/app/src/f-%05d.txt", i)] = "image"
		}
		m := layeredSnapshot(b, "snap1", ext4Image(b, map[string]string{"root/home/user/app/src/other.txt": "disk"}), ext4Image(b, files))
		b.ResetTimer()
		for range b.N {
			if got, _, err := m.SnapshotRead(context.Background(), "snap1", "/home/user/app/src/f-02500.txt", 1<<20); err != nil || string(got) != "image" {
				b.Fatal(string(got), err)
			}
		}
	})
}
