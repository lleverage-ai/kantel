package cli

import (
	"os"
	"runtime"
	"testing"
)

// /dev/null is a device as a terminal is, but nobody reads a question there or answers it.
func TestTheNullDeviceIsNoTerminal(t *testing.T) {
	null, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer null.Close()
	if _, is := terminalOf(null); is && runtime.GOOS != "windows" {
		t.Error("the null device is taken for a terminal")
	}
	if runtime.GOOS != "linux" {
		return
	}
	terminal, err := os.OpenFile("/dev/ptmx", os.O_RDWR, 0)
	if err != nil {
		t.Skip("no pseudo-terminal to be had: " + err.Error())
	}
	defer terminal.Close()
	if _, is := terminalOf(terminal); !is {
		t.Error("a terminal isn't taken for one")
	}
}
