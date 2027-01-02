//go:build unix

package cli

import (
	"os"
	"syscall"
	"unsafe"
)

// columnsOf is how many columns the terminal f is has, or 0 where it is none or doesn't say.
func columnsOf(f *os.File) int {
	var size struct{ rows, columns, x, y uint16 }
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, f.Fd(), syscall.TIOCGWINSZ, uintptr(unsafe.Pointer(&size))); errno != 0 {
		return 0
	}
	return int(size.columns)
}
