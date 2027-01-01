package microvm

import (
	"bytes"
	"cmp"
	"encoding/binary"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// A snapshot's files are read without starting it: its disk holds the overlay's upper layer (/root on the disk) over
// its root filesystem (the host image version, or the template's base, it records), so a path is looked up in the upper layer
// first, then in the root filesystem, as overlayfs does in the guest. debugfs (e2fsprogs) reads both ext4 images
// without mounting them, so no root is needed and nothing the sandbox wrote is ever mounted on the host. A squashfs
// image (a custom image, injectGuestAgent) is read with unsquashfs where the host has it; an erofs one isn't read at
// all (unsupported, never an empty directory).

type dentry struct {
	name  string
	mode  uint32
	size  int64
	inode string
}

// debugfs runs one command of debugfs on an ext4 image. found is false where the path it names isn't there, or is under
// something that isn't a directory. debugfs exits 0 whatever happens, so any other complaint is the error: an image or a
// directory it couldn't read, or not whole.
func debugfs(image, command string) (out string, found bool, err error) {
	cmd := exec.Command("debugfs", "-R", command, image)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return "", false, fmt.Errorf("debugfs: %w: %s", err, strings.TrimSpace(stderr.String()))
	}
	// Its name and version come first.
	_, complaint, _ := strings.Cut(stderr.String(), "\n")
	complaint = strings.TrimSpace(complaint)
	switch {
	case complaint == "":
		return stdout.String(), true, nil
	case strings.HasSuffix(complaint, "File not found by ext2_lookup"), strings.HasSuffix(complaint, "Ext2 inode is not a directory"):
		return "", false, nil
	}
	return "", false, fmt.Errorf("debugfs: %s", complaint)
}

// debugfsList lists a directory of an ext4 image (`ls -p`: /inode/mode/uid/gid/name/size/).
func debugfsList(image, dir string) ([]dentry, bool, error) {
	out, found, err := debugfs(image, "ls -p "+quoteDebugfs(dir))
	if err != nil || !found {
		return nil, false, err
	}
	var entries []dentry
	for _, line := range strings.Split(out, "\n") {
		if !strings.HasPrefix(line, "/") {
			continue
		}
		// A directory's size is empty.
		fields := strings.Split(line[1:], "/")
		if len(fields) < 6 {
			continue
		}
		name := fields[4]
		if name == "." || name == ".." || name == "" {
			continue
		}
		mode, _ := strconv.ParseUint(fields[1], 8, 32)
		size, _ := strconv.ParseInt(fields[5], 10, 64)
		entries = append(entries, dentry{name: name, mode: uint32(mode), size: size, inode: fields[0]})
	}
	return entries, true, nil
}

// What `stat` says of an inode: its number, type and permissions, its size, and whether it is an opaque directory
// (trusted.overlay.opaque), which hides the image's under it. A value debugfs prints is on its attribute's own line.
var (
	statInode  = regexp.MustCompile(`^Inode: (\d+)\s+Type: (.+?)\s+Mode:\s+([0-7]+)`)
	statSize   = regexp.MustCompile(`(?m)^User:.*\sSize: (\d+)$`)
	statOpaque = regexp.MustCompile(`(?m)^\s+trusted\.overlay\.opaque \(`)
)

// statTypes are the types debugfs's stat names, as mode bits; any other is none of a file, directory, link or whiteout.
var statTypes = map[string]uint32{"regular": 0o100000, "directory": 0o040000, "symlink": 0o120000, "character special": 0o020000}

// debugfsStat is what is at a path of an ext4 image, and whether it is an opaque directory.
func debugfsStat(image, p string) (e dentry, opaque, found bool, err error) {
	out, found, err := debugfs(image, "stat "+quoteDebugfs(p))
	if err != nil || !found {
		return dentry{}, false, false, err
	}
	inode, size := statInode.FindStringSubmatch(out), statSize.FindStringSubmatch(out)
	if inode == nil || size == nil {
		return dentry{}, false, false, fmt.Errorf("debugfs: stat %s answered something else", p)
	}
	mode, _ := strconv.ParseUint(inode[3], 8, 32)
	e = dentry{name: path.Base(p), mode: statTypes[inode[2]] | uint32(mode), inode: inode[1]}
	e.size, _ = strconv.ParseInt(size[1], 10, 64)
	return e, statOpaque.MatchString(out), true, nil
}

// imageFormat is an image file's file system, by its magic: "ext4" (any ext), "squashfs", "erofs" or "".
func imageFormat(image string) string {
	f, err := os.Open(image)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf := make([]byte, 1084)
	n, _ := io.ReadFull(f, buf)
	switch {
	case n >= 4 && string(buf[:4]) == "hsqs":
		return "squashfs"
	case n >= 1028 && binary.LittleEndian.Uint32(buf[1024:]) == 0xE0F5E1E2:
		return "erofs"
	case n >= 1082 && binary.LittleEndian.Uint16(buf[1080:]) == 0xEF53:
		return "ext4"
	}
	return ""
}

// imageList lists a directory of a snapshot's image (the overlay's lower layer: rootfs, the host's or a template's),
// whichever file system it is: found is whether the directory is there; an error is an image this host can't read,
// never an empty directory.
func imageList(rootfs, dir string) (entries []dentry, found bool, err error) {
	switch format := imageFormat(rootfs); format {
	case "ext4":
		return debugfsList(rootfs, dir)
	case "squashfs":
		return unsquashfsList(rootfs, dir)
	default:
		return nil, false, unreadable(format)
	}
}

// imageRead reads a file of the image found by imageList.
func imageRead(rootfs, p string, e dentry) ([]byte, error) {
	if imageFormat(rootfs) == "squashfs" {
		// -no-wildcards: the path is a name, not a pattern (a file called "[ab].txt" beside a.txt).
		out, err := exec.Command("unsquashfs", "-no-wildcards", "-cat", rootfs, p).Output()
		if err != nil {
			return nil, fmt.Errorf("unsquashfs -cat %s: %w", p, err)
		}
		return out, nil
	}
	return debugfsDump(rootfs, e)
}

func unreadable(format string) error {
	if format == "" {
		format = "unrecognised"
	}
	return &proto.Error{Code: proto.ErrUnsupported, Message: "this host can't read a stopped sandbox's files from its " + format + " image: start the sandbox to read them"}
}

// unsquashfsLine is a line of `unsquashfs -lln`: mode, uid/gid, size, date, time, path ("name -> target" for a link).
var unsquashfsLine = regexp.MustCompile(`^([-dlpcbs][-rwxsStT]{9})\s+\S+\s+(\d+)\s+\S+\s+\S+\s(.*)$`)

// unsquashfsList lists a directory of a squashfs image with unsquashfs (squashfs-tools 4.6 or later), one level deep.
func unsquashfsList(image, dir string) ([]dentry, bool, error) {
	if _, err := exec.LookPath("unsquashfs"); err != nil {
		return nil, false, &proto.Error{Code: proto.ErrUnsupported, Message: "reading a stopped sandbox's files from a squashfs image needs unsquashfs (squashfs-tools 4.6 or later) on the host: install it, or start the sandbox to read them"}
	}
	dir = path.Clean("/" + dir)
	depth := 1
	args := []string{"-no-wildcards", "-lln", "-d", "", image}
	if dir != "/" {
		depth = strings.Count(dir, "/") + 1
		args = append(args, dir)
	}
	args = append([]string{"-max-depth", strconv.Itoa(depth)}, args...)
	out, err := exec.Command("unsquashfs", args...).Output()
	if err != nil {
		return nil, false, fmt.Errorf("unsquashfs -lln %s: %w", dir, err)
	}
	return parseUnsquashfs(string(out), dir)
}

func parseUnsquashfs(out, dir string) ([]dentry, bool, error) {
	var entries []dentry
	found := dir == "/"
	for _, line := range strings.Split(out, "\n") {
		m := unsquashfsLine.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		mode := modeOf(m[1])
		p := m[3]
		if mode&0o170000 == 0o120000 {
			p, _, _ = strings.Cut(p, " -> ")
		}
		p = path.Clean("/" + p)
		if p == dir {
			found = mode&0o170000 == 0o040000
			continue
		}
		if path.Dir(p) != dir {
			continue
		}
		size, _ := strconv.ParseInt(m[2], 10, 64)
		entries = append(entries, dentry{name: path.Base(p), mode: mode, size: size})
	}
	return entries, found, nil
}

// modeOf is ls's "drwxr-xr-x" as a mode (type bits as stat's).
func modeOf(s string) uint32 {
	var mode uint32
	switch s[0] {
	case 'd':
		mode = 0o040000
	case 'l':
		mode = 0o120000
	case 'p':
		mode = 0o010000
	case 'c':
		mode = 0o020000
	case 'b':
		mode = 0o060000
	case 's':
		mode = 0o140000
	default:
		mode = 0o100000
	}
	// The x of owner, group and other (positions 2, 5, 8) also shows setuid, setgid and sticky: s/t with x, S/T without.
	special := [9]uint32{2: 0o4000, 5: 0o2000, 8: 0o1000}
	for i, c := range s[1:10] {
		bit := uint32(1) << (8 - i)
		switch c {
		case 'r', 'w', 'x':
			mode |= bit
		case 's', 't':
			mode |= bit | special[i]
		case 'S', 'T':
			mode |= special[i]
		}
	}
	return mode
}

// debugfsDump reads a file of an ext4 image by its inode.
func debugfsDump(image string, e dentry) ([]byte, error) {
	tmp, err := os.CreateTemp("", "kantel-snapread-")
	if err != nil {
		return nil, err
	}
	tmp.Close()
	defer os.Remove(tmp.Name())
	if _, found, err := debugfs(image, "dump <"+e.inode+"> "+quoteDebugfs(tmp.Name())); err != nil || !found {
		return nil, fmt.Errorf("reading %s: %w", e.name, cmp.Or(err, fs.ErrNotExist))
	}
	return os.ReadFile(tmp.Name())
}

// quoteDebugfs is p as one argument of a debugfs command, in which a quote is written twice.
func quoteDebugfs(p string) string {
	return `"` + strings.ReplaceAll(p, `"`, `""`) + `"`
}

func kind(mode uint32) string {
	switch mode & 0o170000 {
	case 0o040000:
		return "dir"
	case 0o100000:
		return "file"
	case 0o120000:
		return "symlink"
	}
	return "other"
}

// whiteout is overlayfs's mark of a deleted file: a character device 0/0.
func whiteout(e dentry) bool { return e.mode&0o170000 == 0o020000 }

// snapshotLayers are a snapshot's disk (the upper layer) and the root filesystem under it, the one a sandbox made
// from the snapshot reads (startOf).
func (m *Manager) snapshotLayers(id string) (disk, lower string, err error) {
	snap, err := m.readSnapshot(id)
	if err != nil {
		return "", "", err
	}
	return filepath.Join(m.snapshotDir(id), fc.DiskFile), m.snapshotRootfs(snap), nil
}

// HasSnapshot says whether a snapshot is this tier's. An error says neither: its record is there and can't be read.
func (m *Manager) HasSnapshot(id string) (bool, error) {
	if !validID(id) {
		return false, nil
	}
	_, err := m.readSnapshot(id)
	if proto.IsNotFound(err) {
		return false, nil
	}
	return err == nil, err
}

// resolveUpper looks a path up through a snapshot's layers, as overlayfs does: upper is what its disk has there (nil for
// nothing), and lower is whether the image under it may be looked in for it too. It may not where the path itself, or
// anything on the way there, is deleted, opaque or not a directory on the disk. An error is a disk that couldn't be read,
// never a path that isn't there.
func resolveUpper(disk, p string) (upper *dentry, lower bool, err error) {
	e, opaque, found, err := debugfsStat(disk, path.Join("/root", p))
	if err != nil {
		return nil, false, err
	}
	if found {
		if whiteout(e) {
			return nil, false, nil
		}
		upper = &e
		// What is on the way to a file the disk has changes nothing, so most reads ask no more.
		if opaque || kind(e.mode) != "dir" {
			return upper, false, nil
		}
	}
	for i := 1; i < len(p); i++ {
		if p[i] != '/' {
			continue
		}
		e, opaque, found, err := debugfsStat(disk, path.Join("/root", p[:i]))
		if err != nil {
			return nil, false, err
		}
		if !found {
			// Nor is anything under it.
			break
		}
		if opaque || kind(e.mode) != "dir" {
			return upper, false, nil
		}
	}
	return upper, true, nil
}

// The listings of snapshots' directories kept, so the pages of a directory after its first don't list it again: the last
// few, of this many entries between them (some 20 MB at the most).
const (
	maxListings       = 8
	maxListingEntries = 100_000
)

// listings are the directories of snapshots lately listed, the last asked for last. A snapshot never changes, so they
// hold until it is deleted.
type listings struct {
	mu   sync.Mutex
	kept []listing
}

type listing struct {
	of      listingOf
	entries []proto.FileEntry
}

// listingOf is a directory of a snapshot, over the files it was read from: the host's image, which an older snapshot
// doesn't name its version of, may be replaced.
type listingOf struct {
	id, path    string
	disk, lower fileStamp
}

type fileStamp struct {
	path           string
	size, modified int64
}

func stampOf(file string) fileStamp {
	stamp := fileStamp{path: file}
	if st, err := os.Stat(file); err == nil {
		stamp.size, stamp.modified = st.Size(), st.ModTime().UnixNano()
	}
	return stamp
}

// get is a listing kept, which isn't to be changed.
func (l *listings) get(of listingOf) ([]proto.FileEntry, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for i, kept := range l.kept {
		if kept.of == of {
			l.kept = append(slices.Delete(l.kept, i, i+1), kept)
			return kept.entries, true
		}
	}
	return nil, false
}

func (l *listings) keep(of listingOf, entries []proto.FileEntry) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.kept = append(slices.DeleteFunc(l.kept, func(kept listing) bool { return kept.of == of }), listing{of, entries})
	total := 0
	for _, kept := range l.kept {
		total += len(kept.entries)
	}
	for len(l.kept) > maxListings || total > maxListingEntries {
		total -= len(l.kept[0].entries)
		l.kept = slices.Delete(l.kept, 0, 1)
	}
}

// forget drops what is kept of a snapshot that is deleted.
func (l *listings) forget(id string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.kept = slices.DeleteFunc(l.kept, func(kept listing) bool { return kept.of.id == id })
}

// SnapshotFiles lists a directory of a snapshot as the sandbox saw it, by name. The caller doesn't change what it answers.
func (m *Manager) SnapshotFiles(id, p string) ([]proto.FileEntry, error) {
	disk, rootfs, err := m.snapshotLayers(id)
	if err != nil {
		return nil, err
	}
	p = path.Clean("/" + p)
	of := listingOf{id: id, path: p, disk: stampOf(disk), lower: stampOf(rootfs)}
	if entries, ok := m.listings.get(of); ok {
		return entries, nil
	}
	entries, err := listLayers(disk, rootfs, p)
	if err != nil {
		return nil, err
	}
	if entries == nil {
		return nil, &proto.Error{Code: proto.ErrNotFound, Message: "no directory " + p + " in snapshot " + id}
	}
	m.listings.keep(of, entries)
	return entries, nil
}

// listLayers lists a directory through a snapshot's layers, nil where there is none.
func listLayers(disk, rootfs, p string) ([]proto.FileEntry, error) {
	at, inImage, err := resolveUpper(disk, p)
	if err != nil {
		return nil, err
	}
	var upper, lower []dentry
	found := at != nil && kind(at.mode) == "dir"
	if found {
		if upper, _, err = debugfsList(disk, path.Join("/root", p)); err != nil {
			return nil, err
		}
	}
	if inImage {
		var there bool
		if lower, there, err = imageList(rootfs, p); err != nil {
			return nil, err
		}
		found = found || there
	}
	if !found {
		return nil, nil
	}
	out := make([]proto.FileEntry, 0, len(upper)+len(lower))
	seen := make(map[string]bool, len(upper))
	add := func(e dentry) {
		out = append(out, proto.FileEntry{Name: e.name, Path: path.Join(p, e.name), Type: kind(e.mode), Size: e.size, Mode: e.mode & 0o7777})
	}
	for _, e := range upper {
		seen[e.name] = true
		if !whiteout(e) {
			add(e)
		}
	}
	for _, e := range lower {
		if !seen[e.name] {
			add(e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// SnapshotRead reads a file of a snapshot, and answers the size alone of one larger than most.
func (m *Manager) SnapshotRead(id, p string, most int64) ([]byte, int64, error) {
	disk, rootfs, err := m.snapshotLayers(id)
	if err != nil {
		return nil, 0, err
	}
	p = path.Clean("/" + p)
	at, inImage, err := resolveUpper(disk, p)
	if err != nil {
		return nil, 0, err
	}
	read := func() ([]byte, error) { return debugfsDump(disk, *at) }
	if at == nil && inImage {
		entries, _, err := imageList(rootfs, path.Dir(p))
		if err != nil {
			return nil, 0, err
		}
		if i := slices.IndexFunc(entries, func(e dentry) bool { return e.name == path.Base(p) }); i >= 0 {
			at = &entries[i]
			read = func() ([]byte, error) { return imageRead(rootfs, p, *at) }
		}
	}
	switch {
	case at == nil:
		return nil, 0, &proto.Error{Code: proto.ErrNotFound, Message: "no file " + p + " in snapshot " + id}
	case kind(at.mode) != "file":
		return nil, 0, &proto.Error{Code: proto.ErrInvalid, Message: p + " is not a file"}
	case at.size > most:
		return nil, at.size, nil
	}
	data, err := read()
	return data, int64(len(data)), err
}

// ResetTemplates forgets every template snapshot, the sizes' and the shared ones (a benchmark's cold start).
func (m *Manager) ResetTemplates() {
	names := map[string]bool{}
	for _, size := range m.cfg.Sizes {
		names[size.Name] = true
	}
	// The shared templates too, made or being made.
	entries, _ := os.ReadDir(filepath.Join(m.cfg.Root, "templates"))
	for _, e := range entries {
		if name := strings.TrimSuffix(e.Name(), ".building"); strings.HasPrefix(name, sharedPrefix) {
			names[name] = true
		}
	}
	for name := range names {
		lock := m.templateLock(name)
		lock.Lock()
		_ = os.RemoveAll(filepath.Join(m.cfg.Root, "templates", name))
		lock.Unlock()
	}
	m.mu.Lock()
	m.sharedFailed = map[int]time.Time{}
	m.mu.Unlock()
}
