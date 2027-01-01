package agent

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

// mountSpool gives the memory spool at dir a RAM file system of its own, in huge pages. A VM's memory is written there
// while it is paused, and most of that time is the kernel's, finding the file its pages: 2 GiB is half a million of the
// usual ones and a thousand huge ones. /dev/shm, where the spool is by default, is the machine's and mostly has none.
//
// It is mounted once, over an empty directory in RAM, and stays for the restarts to come: files there already are
// running forks' memory, or on their way to the disk, and are found by their paths. made is whether it is so now.
func mountSpool(dir string) (made bool, err error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return false, err
	}
	var fs unix.Statfs_t
	if err := unix.Statfs(dir, &fs); err != nil {
		return false, err
	}
	if fs.Type != unix.TMPFS_MAGIC {
		return false, errors.New("it isn't in RAM")
	}
	var self, parent syscall.Stat_t
	if err := syscall.Stat(dir, &self); err != nil {
		return false, err
	}
	if err := syscall.Stat(filepath.Dir(dir), &parent); err != nil || self.Dev != parent.Dev {
		// A mount already: an earlier run's, or the operator's.
		return err == nil, err
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false, err
	}
	if len(entries) > 0 {
		return false, fmt.Errorf("it holds %d files in use; the first start to find it empty sees to it", len(entries))
	}
	if err := unix.Mount("kantel-spool", dir, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV|unix.MS_NOEXEC, "mode=0700,huge=always"); err != nil {
		return false, err
	}
	return true, nil
}
