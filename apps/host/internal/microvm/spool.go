package microvm

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
)

// spool makes memory snapshots fast: Firecracker writes a VM's memory to a file in RAM (tmpfs), which takes about a
// second for 2 GiB where a busy disk can take fifteen, and the stop or fork returns. A worker then copies the file
// to disk (sparsely: zero pages take no space) and swaps it in where the symlinks were. A VM restored from a spooled
// file maps it privately, so it keeps working when the file moves; the RAM is freed when the last VM using it stops.
// A file the disk can't take yet (a full one) stays in RAM, and counted, until each of its symlinks has a file of its own
// or is gone.
//
// After a reboot the spool is empty and its symlinks dangle: a sandbox whose memory hadn't reached the disk yet
// boots from its disk instead (its processes restart; its files are kept).
type spool struct {
	dir string
	max int64
	log *slog.Logger

	// mu also orders the symlinks' replacements: place, link and flush's check-and-rename hold it, so a flush never
	// renames an older memory file over a newer stop's symlink (the next restore would pair the new VM state with
	// the old memory, and the guest would hang).
	mu      sync.Mutex
	used    int64
	targets map[string][]string // spool file -> the symlinks that point at it
	// charged is what each spool file counts for in used, given back when it goes: its reservation, not its length
	// (a shared template's sandbox's memory file spans its whole hotplug region, mostly holes).
	charged map[string]int64
	// held is how many hold a live fork's memory file: its snapshot while forks are made from it, and each fork that maps
	// it. It is cancelled as the last lets go.
	held  map[string]int
	queue chan string
	// waits is how long each file the disk didn't take was last left before its next try; retry is the first.
	waits map[string]time.Duration
	retry time.Duration

	beforeRename func(target string) // tests: called after the copy, before the lock is taken to rename
}

// A file the disk didn't take is tried again after spoolRetry, doubling to spoolRetryMost.
const (
	spoolRetry     = time.Second
	spoolRetryMost = time.Minute
)

func newSpool(dir string, maxBytes int64, log *slog.Logger) *spool {
	if dir == "" || maxBytes <= 0 {
		return nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		log.Warn("no memory spool", "dir", dir, "error", err)
		return nil
	}
	sp := &spool{dir: dir, max: maxBytes, log: log, targets: map[string][]string{}, charged: map[string]int64{}, held: map[string]int{}, queue: make(chan string, 1024), waits: map[string]time.Duration{}, retry: spoolRetry}
	go sp.worker()
	return sp
}

// reserve returns a path in the spool for a memory file of n bytes, or "" when the spool is full (write to disk
// directly instead).
func (sp *spool) reserve(n int64) string {
	if sp == nil {
		return ""
	}
	sp.mu.Lock()
	defer sp.mu.Unlock()
	if sp.used+n > sp.max {
		return ""
	}
	sp.used += n
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	path := filepath.Join(sp.dir, hex.EncodeToString(b)+".mem")
	sp.targets[path] = nil
	sp.charged[path] = n
	return path
}

// cancel gives back a reservation whose file was never written.
func (sp *spool) cancel(path string) {
	if sp == nil || path == "" {
		return
	}
	sp.mu.Lock()
	delete(sp.targets, path)
	sp.mu.Unlock()
	sp.free(path)
}

// hold keeps a file that isn't going to the disk until as many have let go of it.
func (sp *spool) hold(path string) {
	sp.mu.Lock()
	defer sp.mu.Unlock()
	sp.held[path]++
}

// letGo ends one hold of path; the last cancels it.
func (sp *spool) letGo(path string) {
	sp.mu.Lock()
	sp.held[path]--
	last := sp.held[path] <= 0
	if last {
		delete(sp.held, path)
	}
	sp.mu.Unlock()
	if last {
		sp.cancel(path)
	}
}

// free removes path and then gives back what it was charged, once: its room is another's only when its RAM is free.
func (sp *spool) free(path string) {
	_ = os.Remove(path)
	sp.mu.Lock()
	defer sp.mu.Unlock()
	sp.used -= sp.charged[path]
	delete(sp.charged, path)
	delete(sp.waits, path)
}

// place points target at the spooled file and queues the file for the disk. Call it once per spooled file, after
// Firecracker has written it.
func (sp *spool) place(path, target string) error {
	sp.mu.Lock()
	_ = os.Remove(target)
	if err := os.Symlink(path, target); err != nil {
		sp.mu.Unlock()
		return err
	}
	sp.targets[path] = append(sp.targets[path], target)
	sp.mu.Unlock()
	sp.queue <- path
	return nil
}

// link makes dst the same memory file as src: a hard link once on disk, another symlink while it's spooled. A src
// that is neither a file on disk nor a spool file still to be moved there (a symlink into a spool a reboot emptied) has
// no memory to link: that is an error, not a link to the dangling symlink, so the snapshot keeps its disk alone and a
// sandbox made from it boots rather than failing to restore.
func (sp *spool) link(src, dst string) error {
	if sp != nil {
		// Held through the check and the link: a flush renames the file on disk over src under it.
		sp.mu.Lock()
		defer sp.mu.Unlock()
		if path, err := os.Readlink(src); err == nil && strings.HasPrefix(path, sp.dir+"/") {
			if _, pending := sp.targets[path]; pending {
				_ = os.Remove(dst)
				if err := os.Symlink(path, dst); err != nil {
					return err
				}
				sp.targets[path] = append(sp.targets[path], dst)
				return nil
			}
		}
	}
	info, err := os.Lstat(src)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("memory file %s isn't on the disk", src)
	}
	return os.Link(src, dst)
}

func (sp *spool) worker() {
	for path := range sp.queue {
		sp.flush(path)
	}
}

// flush copies one spooled file to disk once (beside the first of its targets still pointing at it), hard-links
// that copy over each such target, and frees the RAM. While a target still needs the file, it is kept and tried again.
func (sp *spool) flush(path string) {
	var copied string // the disk copy, a hidden file the targets are hard-linked to
	defer func() {
		if copied != "" {
			_ = os.Remove(copied)
		}
	}()
	for {
		sp.mu.Lock()
		targets := sp.targets[path]
		again := sp.waits[path] > 0
		sp.mu.Unlock()
		var failed error
		for _, target := range targets {
			if !pointsAt(target, path) {
				continue // deleted or replaced meanwhile
			}
			tmp := target + ".spool"
			if copied == "" {
				dst := filepath.Join(filepath.Dir(target), "."+filepath.Base(path)+".copy")
				if again && !roomFor(path, filepath.Dir(target)) {
					// Not begun: each try would fill what is left of the disk the running machines write to.
					failed = syscall.ENOSPC
					continue
				}
				if err := copySparse(path, dst); err != nil {
					failed = err
					_ = os.Remove(dst)
					continue
				}
				copied = dst
			}
			_ = os.Remove(tmp)
			if err := os.Link(copied, tmp); err != nil {
				if err := copySparse(path, tmp); err != nil {
					failed = err
					_ = os.Remove(tmp)
					continue
				}
			}
			if sp.beforeRename != nil {
				sp.beforeRename(target)
			}
			// The copy took seconds: the target may have moved on to a newer stop's memory meanwhile.
			sp.mu.Lock()
			if !pointsAt(target, path) {
				sp.mu.Unlock()
				_ = os.Remove(tmp)
				continue
			}
			if err := os.Rename(tmp, target); err != nil {
				failed = err
				_ = os.Remove(tmp)
			}
			sp.mu.Unlock()
		}
		sp.mu.Lock()
		left := slices.DeleteFunc(slices.Clone(sp.targets[path]), func(target string) bool { return !pointsAt(target, path) })
		if _, err := os.Stat(path); len(left) == 0 || errors.Is(err, fs.ErrNotExist) {
			delete(sp.targets, path)
			sp.mu.Unlock()
			break
		}
		sp.targets[path] = left
		if failed != nil {
			wait := min(max(2*sp.waits[path], sp.retry), spoolRetryMost)
			sp.waits[path] = wait
			sp.mu.Unlock()
			sp.log.Warn("memory spool: the disk didn't take a stopped VM's memory; it is kept in RAM", "file", path, "error", failed, "retryIn", wait)
			time.AfterFunc(wait, func() { sp.queue <- path })
			return
		}
		sp.mu.Unlock()
		// A link made while copying is another symlink to place: go round again for it.
	}
	sp.free(path)
}

// pointsAt says whether target is still a symlink to the spooled file at path.
func pointsAt(target, path string) bool {
	dest, err := os.Readlink(target)
	return err == nil && dest == path
}

// roomFor says whether dir's file system has free what the file at path takes; one that can't be measured does.
func roomFor(path, dir string) bool {
	var st syscall.Statfs_t
	return syscall.Statfs(dir, &st) != nil || int64(st.Bavail)*st.Bsize >= fsutil.Allocated(path, nil)
}

// adopt re-queues the spooled files the symlinks under root point at, after the daemon restarts (not the
// machine: tmpfs would be empty).
func (sp *spool) adopt(paths []string) {
	if sp == nil {
		return
	}
	for _, target := range paths {
		dest, err := os.Readlink(target)
		if err != nil || !strings.HasPrefix(dest, sp.dir+"/") {
			continue
		}
		info, err := os.Stat(dest)
		if err != nil {
			continue
		}
		sp.mu.Lock()
		_, known := sp.targets[dest]
		if !known {
			// What it takes in RAM: a sparse file's holes take none.
			n := info.Size()
			if st, ok := info.Sys().(*syscall.Stat_t); ok {
				n = st.Blocks * 512
			}
			sp.charged[dest] = n
			sp.used += n
		}
		sp.targets[dest] = append(sp.targets[dest], target)
		sp.mu.Unlock()
		if !known {
			sp.queue <- dest
		}
	}
}

// adoptMapped counts again, after the daemon restarts, a spooled file a running fork still maps (Manager.keepMapped):
// what it takes in RAM, until the last of its forks' machines has exited (hold). It is never queued for the disk. False when
// path isn't a file of this spool.
func (sp *spool) adoptMapped(path string) bool {
	if sp == nil || !strings.HasPrefix(path, sp.dir+"/") {
		return false
	}
	info, err := os.Stat(path)
	if err != nil {
		return false
	}
	n := info.Size()
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		n = st.Blocks * 512
	}
	sp.mu.Lock()
	defer sp.mu.Unlock()
	if _, known := sp.charged[path]; !known {
		sp.charged[path] = n
		sp.used += n
	}
	return true
}

// tmpfs reports whether dir is on a RAM file system.
func tmpfs(dir string) bool {
	var st syscall.Statfs_t
	if syscall.Statfs(dir, &st) != nil {
		return false
	}
	return st.Type == 0x01021994 // TMPFS_MAGIC
}

// pending is the bytes of memory files still in RAM on their way to the disk: those placed or linked for it (with
// targets, queued for flush), as charged; 0 without a spool. A live fork's memory, which is mapped and cancelled but
// never written to the disk, isn't (it counts against the spool's RAM alone). A snapshot's room on the disk is judged
// with these counted as taken (reserveSnapshotRoom).
func (sp *spool) pending() int64 {
	if sp == nil {
		return 0
	}
	sp.mu.Lock()
	defer sp.mu.Unlock()
	var n int64
	for path, targets := range sp.targets {
		if len(targets) > 0 {
			n += sp.charged[path]
		}
	}
	return n
}
