package isolate

import (
	"log/slog"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/fc"
	"github.com/lleverage-ai/kantel/apps/host/internal/fc/fctest"
)

// The VMs of runtimes an earlier run of the host left, as one that was killed does, are ended as it starts: one whose
// directory an earlier start removed from under it too. One that doesn't go is counted until it has.
func TestAStartEndsTheRuntimesLeftRunning(t *testing.T) {
	was := fc.LeftoverExit
	fc.LeftoverExit = 500 * time.Millisecond
	t.Cleanup(func() { fc.LeftoverExit = was })
	root := t.TempDir()
	dir := func(name string) string { return filepath.Join(root, name) }
	account, template := fctest.Left(t, dir("runtimes/rt-1/vm")), fctest.Left(t, dir("template.building/vm"))
	stray := fctest.Left(t, dir("runtimes/rt-2/vm"))
	if err := os.RemoveAll(dir("runtimes/rt-2")); err != nil {
		t.Fatal(err)
	}
	_, letGo := fctest.Stuck(t, dir("runtimes/rt-3/vm"))
	m, err := New(Config{Root: root, Log: slog.New(slog.DiscardHandler)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Close)
	for what, pid := range map[string]int{"an account's": account, "a template's": template, "one with no directory": stray} {
		if !fctest.Gone(pid) {
			t.Errorf("%s runs on", what)
		}
	}
	if _, err := os.Stat(dir("runtimes/rt-1")); err == nil {
		t.Error("an account's directory is still there")
	}
	if used, _, _ := m.Usage(); used == 0 {
		t.Error("the one that hasn't gone isn't counted")
	}
	if _, err := os.Stat(dir("runtimes/rt-3/vm")); err != nil {
		t.Errorf("its directory was removed from under it: %v", err)
	}
	letGo()
	for deadline := time.Now().Add(20 * time.Second); ; time.Sleep(10 * time.Millisecond) {
		if used, _, _ := m.Usage(); used == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("still counted once it has gone")
		}
	}
	if _, err := os.Stat(dir("runtimes/rt-3")); err == nil {
		t.Error("its directory stays once it has gone")
	}
}
