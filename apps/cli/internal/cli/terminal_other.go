//go:build !unix

package cli

import "os"

func terminalOf(f *os.File) (columns int, is bool) { return 0, isDevice(f) }
