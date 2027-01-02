package microvm

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"

	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// copySparseFile is the sparse copy cloneDisk falls back to (swapped in tests).
var copySparseFile = fsutil.CopySparse

// copySparse copies a disk image, keeping holes: a reflink where the file system has them (XFS, btrfs), which shares
// the source's blocks until either file is written and so takes no room yet, else fsutil.CopySparse's
// SEEK_DATA/SEEK_HOLE copy (ext4 has no reflinks).
func copySparse(src, dst string) error {
	_, err := cloneDisk(src, dst)
	return err
}

// cloneDisk is copySparse, saying how the copy was made: proto.DiskReflink or proto.DiskCopy. The clone is FICLONE
// itself, so a file system without reflinks answers at once and the copy is the only time spent.
func cloneDisk(src, dst string) (string, error) {
	if fsutil.Reflink(src, dst) == nil {
		return proto.DiskReflink, nil
	}
	// The failed reflink may have made dst (empty): the sparse copy starts from none.
	_ = os.Remove(dst)
	if err := copySparseFile(src, dst); err != nil {
		return "", fmt.Errorf("copy %s: %w", filepath.Base(src), err)
	}
	return proto.DiskCopy, nil
}

// canReflink says whether dir's file system clones files (FICLONE), by cloning a file of one block there.
func canReflink(dir string) bool {
	probe, err := os.CreateTemp(dir, ".reflink-probe-")
	if err != nil {
		return false
	}
	src := probe.Name()
	defer os.Remove(src)
	_, err = probe.Write(make([]byte, 4096))
	probe.Close()
	if err != nil {
		return false
	}
	dst := src + ".clone"
	defer os.Remove(dst)
	return fsutil.Reflink(src, dst) == nil
}

// unchanged says whether the file at path looks as it did when before was taken, by its size, inode, and modification
// and change times. Those times come from a coarse clock, so a write in the same tick as before can leave them equal:
// a check beside writeWatch, never instead of it.
func unchanged(path string, before os.FileInfo) bool {
	now, err := os.Stat(path)
	if err != nil {
		return false
	}
	if now.Size() != before.Size() || !now.ModTime().Equal(before.ModTime()) {
		return false
	}
	b, okB := before.Sys().(*syscall.Stat_t)
	n, okN := now.Sys().(*syscall.Stat_t)
	return okB && okN && b.Ctim == n.Ctim && b.Ino == n.Ino
}

// takeFile moves src to dst: a rename (proto.DiskMove), or (another file system) a sparse copy.
func takeFile(src, dst string) (string, error) {
	if err := os.Rename(src, dst); err == nil {
		return proto.DiskMove, nil
	}
	return cloneDisk(src, dst)
}

// newDisk makes an empty sparse ext4 disk of the size.
func newDisk(path string, gib int) error {
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	if err := f.Truncate(int64(gib) << 30); err != nil {
		f.Close()
		return err
	}
	f.Close()
	out, err := exec.Command("mkfs.ext4", "-q", "-F", "-L", "kantel-disk", "-E", "lazy_itable_init=1,lazy_journal_init=1,discard", path).CombinedOutput()
	if err != nil {
		return fmt.Errorf("mkfs.ext4: %v: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func diskUsage(path string) int64 {
	var st syscall.Stat_t
	if syscall.Stat(path, &st) != nil {
		return 0
	}
	return st.Blocks * 512
}

// dirUsage is what the files under dir take on disk, links not followed (a hard-linked file counted in full).
func dirUsage(dir string) int64 {
	var n int64
	_ = filepath.WalkDir(dir, func(path string, d os.DirEntry, err error) error {
		if err == nil && d.Type().IsRegular() {
			n += diskUsage(path)
		}
		return nil
	})
	return n
}
