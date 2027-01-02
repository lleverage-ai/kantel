//go:build unix

package cli

import (
	"os"
	"syscall"
	"unsafe"
)

// terminalOf is whether f is a terminal, which /dev/null and other devices aren't, and how many columns it has, or 0 where
// it doesn't say.
func terminalOf(f *os.File) (columns int, is bool) {
	var size struct{ rows, columns, x, y uint16 }
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), syscall.TIOCGWINSZ, uintptr(unsafe.Pointer(&size))); errno != 0 {
		return 0, false
	}
	return int(size.columns), true
}
