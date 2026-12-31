package agent

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// refusedAs is whether err is Kantel's error of code.
func refusedAs(err error, code string) bool {
	var perr *proto.Error
	return errors.As(err, &perr) && perr.Code == code
}

// revisionFloor is the latest egress revision h has taken for a sandbox, 0 for none.
func revisionFloor(h *Host, sandboxID string) int64 {
	taken, _, _ := h.loadFloor(sandboxID)
	return taken
}

func denying(revision int64, host string) *proto.Egress {
	return &proto.Egress{Mode: "proxy", Revision: revision, Grants: []proto.Grant{{Action: "deny", Host: host, Rule: "deny " + host}}}
}

// unreadableFloors are the ways a sandbox's revision record can be there and say nothing.
var unreadableFloors = map[string]func(t *testing.T, path string){
	"empty":        func(t *testing.T, path string) { replaceFile(t, path, "") },
	"not a number": func(t *testing.T, path string) { replaceFile(t, path, "17a") },
	"not a revision": func(t *testing.T, path string) {
		replaceFile(t, path, "0")
	},
	"not readable": func(t *testing.T, path string) {
		// A link to itself: there, and an error to open.
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(path, path); err != nil {
			t.Fatal(err)
		}
	},
}

func replaceFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// writtenAt has the record at path written at.
func writtenAt(t *testing.T, path string, at time.Time) {
	t.Helper()
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
}

// A revision record that is there but says nothing isn't none: what may have been decided before it was written is
// refused, for its caller to try again, and what was surely decided since is taken and writes the record again.
func TestAnUnreadableRevisionRecordIsNotNone(t *testing.T) {
	for name, spoil := range unreadableFloors {
		t.Run(name, func(t *testing.T) {
			tier := newLifecycleTier()
			before := newLifecycleHost(t, tier)
			wrote := time.Now().UnixMilli()
			if err := call(t, before, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: denying(wrote-1000, "first.example")}); err != nil {
				t.Fatal(err)
			}
			// Cleared: only the record says which revision the sandbox is at.
			if err := call(t, before, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: wrote}); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(before.floorDir(), "sbx_1")
			spoil(t, path)
			h := newLifecycleHost(t, tier)
			h.cfg = before.cfg

			for what, err := range map[string]error{
				"an older change of rules": call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: denying(wrote-500, "old.example")}),
				"an older stop":            call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: wrote - 500}),
				"an older start":           call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Egress: denying(wrote-500, "old.example")}),
				"an older delete":          call(t, h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Revision: wrote - 500}),
			} {
				if !refusedAs(err, proto.ErrUnavailable) {
					t.Errorf("%s: %v", what, err)
				}
			}
			if info, err := tier.Get("sbx_1"); err != nil || info.State != proto.StateRunning {
				t.Fatalf("it was left %+v, %v", info, err)
			}
			if e, _ := tier.EgressOf("sbx_1"); e != nil {
				t.Fatalf("its rules went back: %+v", e)
			}

			// Kantel numbers by its clock: a revision from well after the record was written is a later one.
			next := time.Now().Add(2 * floorClockSlack).UnixMilli()
			if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Egress: denying(next, "new.example")}); err != nil {
				t.Fatalf("a newer change of rules: %v", err)
			}
			if e, _ := tier.EgressOf("sbx_1"); e == nil || e.Grants[0].Host != "new.example" {
				t.Fatalf("a newer change of rules left %+v", e)
			}
			if raw, err := os.ReadFile(path); err != nil || string(raw) != strconv.FormatInt(next, 10) {
				t.Fatalf("the record says %q, %v", raw, err)
			}
			// Ordered as ever from then on.
			if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: wrote}); !refusedAs(err, proto.ErrConflict) {
				t.Fatalf("an older stop, once the record is written again: %v", err)
			}
			if err := call(t, h, proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Revision: next}); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// A new boot recovers a sandbox whose record can't be read, running or stopped: its revision is its own.
func TestABootRecoversAnUnreadableRevisionRecord(t *testing.T) {
	for _, stopped := range []bool{true, false} {
		tier := newLifecycleTier()
		before := newLifecycleHost(t, tier)
		if err := call(t, before, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Revision: 10}); err != nil {
			t.Fatal(err)
		}
		if stopped {
			if err := call(t, before, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 10}); err != nil {
				t.Fatal(err)
			}
		}
		path := filepath.Join(before.floorDir(), "sbx_1")
		replaceFile(t, path, "")
		writtenAt(t, path, time.Now().Add(-10*time.Minute))
		h := newLifecycleHost(t, tier)
		h.cfg = before.cfg
		now := time.Now().UnixMilli()
		if err := call(t, h, proto.MethodStart, proto.ResumeParams{SandboxID: "sbx_1", Revision: now}); err != nil {
			t.Fatalf("stopped %v: a new boot: %v", stopped, err)
		}
		if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 10}); !refusedAs(err, proto.ErrConflict) {
			t.Fatalf("stopped %v: a stop from before it: %v", stopped, err)
		}
		if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: now}); err != nil {
			t.Fatalf("stopped %v: its own stop: %v", stopped, err)
		}
	}
}

// A record that can't be read holds nothing up for good: once no call from before it was written can still be on its
// way, the owner's stop, delete and rules are taken whatever their revision. Mended or removed by hand, it is read as
// it is, with no restart.
func TestAnUnreadableRevisionRecordHoldsNothingUpForGood(t *testing.T) {
	made := func(t *testing.T) (*Host, *lifecycleTier, string) {
		tier := newLifecycleTier()
		before := newLifecycleHost(t, tier)
		if err := call(t, before, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: denying(20, "first.example")}); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(before.floorDir(), "sbx_1")
		replaceFile(t, path, "")
		h := newLifecycleHost(t, tier)
		h.cfg = before.cfg
		return h, tier, path
	}
	for name, c := range map[string]struct {
		method string
		params any
	}{
		"a stop":            {proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 30}},
		"a delete":          {proto.MethodDelete, proto.DeleteParams{SandboxID: "sbx_1", Revision: 30}},
		"a change of rules": {proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 30}},
	} {
		t.Run(name, func(t *testing.T) {
			h, _, path := made(t)
			if err := call(t, h, c.method, c.params); !refusedAs(err, proto.ErrUnavailable) {
				t.Fatalf("while one from before may still come: %v", err)
			}
			writtenAt(t, path, time.Now().Add(-endedAdmissionsKept-time.Minute))
			if err := call(t, h, c.method, c.params); err != nil {
				t.Fatalf("once none can: %v", err)
			}
		})
	}
	t.Run("older than its rules all the same", func(t *testing.T) {
		h, tier, path := made(t)
		writtenAt(t, path, time.Now().Add(-endedAdmissionsKept-time.Minute))
		if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 10}); !refusedAs(err, proto.ErrConflict) {
			t.Fatalf("a stop from before its rules: %v", err)
		}
		if err := call(t, h, proto.MethodEgress, proto.ResumeParams{SandboxID: "sbx_1", Revision: 10}); err != nil {
			t.Fatal(err)
		}
		if e, _ := tier.EgressOf("sbx_1"); e == nil || e.Revision != 20 {
			t.Fatalf("its rules went back: %+v", e)
		}
	})
	t.Run("mended", func(t *testing.T) {
		h, _, path := made(t)
		if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 30}); !refusedAs(err, proto.ErrUnavailable) {
			t.Fatal(err)
		}
		replaceFile(t, path, "40\n")
		if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 30}); !refusedAs(err, proto.ErrConflict) {
			t.Fatalf("a stop from before the record: %v", err)
		}
		if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 40}); err != nil {
			t.Fatal(err)
		}
	})
	t.Run("removed", func(t *testing.T) {
		h, _, path := made(t)
		if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 30}); !refusedAs(err, proto.ErrUnavailable) {
			t.Fatal(err)
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		if err := call(t, h, proto.MethodStop, proto.StopParams{SandboxID: "sbx_1", Revision: 30}); err != nil {
			t.Fatal(err)
		}
	})
}

// A create or fork that fails, however it does, leaves nothing of its sandbox but its revision on disk, which refuses an
// older attempt still on its way (across a restart too) and goes once none can be.
func TestAFailedCreateOrForkLeavesOnlyItsRevision(t *testing.T) {
	secret := protectedEgress(3, "api.github.com")
	secret.Revision = 30
	older := protectedEgress(3, "api.github.com")
	older.Revision = 25
	for name, attempt := range map[string]func(t *testing.T, h *Host, e *proto.Egress) error{
		"create": func(t *testing.T, h *Host, e *proto.Egress) error {
			return call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Egress: e})
		},
		"fork": func(t *testing.T, h *Host, e *proto.Egress) error {
			return call(t, h, proto.MethodFork, proto.ForkParams{SandboxID: "sbx_p", NewID: "sbx_1", Egress: e})
		},
	} {
		t.Run(name, func(t *testing.T) {
			tier := newLifecycleTier()
			h := newLifecycleHost(t, tier)
			if err := call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_p", Revision: 1}); err != nil {
				t.Fatal(err)
			}
			tier.mu.Lock()
			tier.failCreate = 2
			tier.mu.Unlock()
			for range 2 {
				if err := attempt(t, h, secret); err == nil {
					t.Fatal("the failing attempt succeeded")
				}
			}
			if _, _, held := h.floors.get("sbx_1"); held {
				t.Error("its revision is still in memory")
			}
			if _, err := h.cas.Get("sbx_1"); err == nil {
				t.Error("its CA is still there")
			}
			path := filepath.Join(h.floorDir(), "sbx_1")
			restarted := newLifecycleHost(t, tier)
			restarted.cfg, restarted.cas = h.cfg, h.cas
			for _, host := range []*Host{h, restarted} {
				if err := attempt(t, host, older); !refusedAs(err, proto.ErrConflict) {
					t.Fatalf("an older attempt: %v", err)
				}
				host.sweepFloors()
				if _, err := os.Stat(path); err != nil {
					t.Fatalf("its revision went while an older attempt may still come: %v", err)
				}
			}
			// What an interrupted write left goes with it.
			replaceFile(t, path+".tmp", "3")
			for _, p := range []string{path, path + ".tmp"} {
				writtenAt(t, p, time.Now().Add(-endedAdmissionsKept-time.Minute))
			}
			writtenAt(t, filepath.Join(h.floorDir(), "sbx_p"), time.Now().Add(-endedAdmissionsKept-time.Minute))
			h.sweepFloors()
			left, err := os.ReadDir(h.floorDir())
			if err != nil || len(left) != 1 || left[0].Name() != "sbx_p" {
				t.Fatalf("left on disk: %v, %v", left, err)
			}
		})
	}
}

// A revision that couldn't be written is held in memory for as long, for a sandbox that was never made.
func TestAnUnsavedRevisionOfAnUnmadeSandboxIsKeptAWhile(t *testing.T) {
	tier := newLifecycleTier()
	h := newLifecycleHost(t, tier)
	replaceFile(t, h.floorDir(), "in the way")
	create := func(revision int64) error {
		return call(t, h, proto.MethodCreate, proto.CreateParams{SandboxID: "sbx_1", Revision: revision})
	}
	h.floors.set("sbx_1", 0, 0)
	if err := create(30); !refusedAs(err, proto.ErrUnavailable) {
		t.Fatal(err)
	}
	h.sweepFloors()
	if err := os.Remove(h.floorDir()); err != nil {
		t.Fatal(err)
	}
	if err := create(25); !refusedAs(err, proto.ErrConflict) {
		t.Fatalf("an older attempt: %v", err)
	}
	h.floors.mu.Lock()
	f := h.floors.held["sbx_1"]
	f.at = f.at.Add(-endedAdmissionsKept - time.Minute)
	h.floors.held["sbx_1"] = f
	h.floors.mu.Unlock()
	h.sweepFloors()
	if _, _, held := h.floors.get("sbx_1"); held {
		t.Fatal("it is held for good")
	}
}

// The revision of a sandbox no tier has loaded, but whose files are still here (its tier is off this time), stays.
func TestTheRevisionOfASandboxOnDiskStays(t *testing.T) {
	h := newLifecycleHost(t, newLifecycleTier())
	for _, tier := range []string{"microvm", "isolate"} {
		id := "sbx_" + tier
		if err := os.MkdirAll(filepath.Join(h.cfg.Root, tier, "sandboxes", id), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := h.raiseFloor(id, 30); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(h.floorDir(), id)
		writtenAt(t, path, time.Now().Add(-24*time.Hour))
		h.floors.forget(id)
		h.sweepFloors()
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%s: %v", tier, err)
		}
	}
}
