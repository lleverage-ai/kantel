package isolate

import (
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// collector is a tier whose account acct has a runtime that runs `write PATH TEXT` and `rm PATH`, putting each file's
// blob as the real one does. putting, where set, is called between a command's put and its answer.
type collector struct {
	*Manager
	t       *testing.T
	putting func()
}

func newCollector(t *testing.T) *collector {
	t.Helper()
	c := &collector{t: t, Manager: &Manager{cfg: Config{Root: t.TempDir(), AutoSnapshots: 5}, log: slog.New(slog.NewTextHandler(io.Discard, nil)), sandboxes: map[string]*sandbox{}, largeDeletes: make(chan struct{}, 1)}}
	for _, dir := range []string{"sandboxes", "snapshots", "accounts"} {
		if err := os.MkdirAll(filepath.Join(c.cfg.Root, dir), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	c.runtimes = map[string]*runtime{"acct": runtimeAt(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Command  string   `json:"command"`
			Manifest Manifest `json:"manifest"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		if r.URL.Path != "/exec" {
			_, _ = io.WriteString(w, "{}")
			return
		}
		words := strings.SplitN(body.Command, " ", 3)
		if words[0] == "rm" {
			delete(body.Manifest, words[1])
		} else {
			sha, err := c.putBlob("acct", []byte(words[2]))
			if err != nil {
				http.Error(w, "{}", http.StatusInternalServerError)
				return
			}
			if c.putting != nil {
				c.putting()
			}
			body.Manifest[words[1]] = Entry{Kind: "file", SHA: sha, Size: int64(len(words[2]))}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"manifest": body.Manifest})
	}))}
	return c
}

func (c *collector) must(err error) {
	c.t.Helper()
	if err != nil {
		c.t.Fatal(err)
	}
}

func (c *collector) create(id, from string) {
	c.t.Helper()
	_, err := c.Create(c.t.Context(), proto.CreateParams{SandboxID: id, Owner: "acct", From: from})
	c.must(err)
}

func (c *collector) run(id, command string) {
	c.t.Helper()
	_, err := c.Exec(c.t.Context(), proto.ExecParams{SandboxID: id, Command: command}, nil)
	c.must(err)
}

func (c *collector) save(id, snapshot string) {
	c.t.Helper()
	_, err := c.SaveSnapshot(c.t.Context(), proto.SnapshotParams{SandboxID: id, SnapshotID: snapshot})
	c.must(err)
}

func (c *collector) reads(id, path, want string) {
	c.t.Helper()
	if read, err := c.ReadFile(c.t.Context(), proto.FileParams{SandboxID: id, Path: path}); err != nil || string(read.Data) != want {
		c.t.Errorf("%s in %s reads %q %v, not %q", path, id, read.Data, err, want)
	}
}

func (c *collector) snapshotReads(id, path, want string) {
	c.t.Helper()
	if data, _, err := c.SnapshotRead(c.t.Context(), id, path, 1<<20); err != nil || string(data) != want {
		c.t.Errorf("%s in snapshot %s reads %q %v, not %q", path, id, data, err, want)
	}
}

// blobs is how many files the account's store has, temporary ones too.
func (c *collector) blobs(account string) int {
	c.t.Helper()
	files, err := filepath.Glob(filepath.Join(c.cfg.Root, "accounts", accountDir(account), "blobs", "*", "*"))
	c.must(err)
	return len(files)
}

// What only a deleted sandbox or snapshot named goes, and what any other names stays.
func TestCollectingBlobsLeavesWhatAManifestNames(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt first")
	c.save("iso_1", "snap_saved")
	c.run("iso_1", "write a.txt second")
	c.create("iso_2", "snap_saved")
	c.run("iso_2", "write b.txt only iso_2")
	// The same bytes in another account, which nothing names, and a write a crash cut short, beside one under way.
	_, err := c.putBlob("other", []byte("second"))
	c.must(err)
	stray := c.blobPath("acct", strings.Repeat("0", 64)) + ".1.tmp"
	c.must(os.MkdirAll(filepath.Dir(stray), 0o700))
	for _, path := range []string{stray, stray + ".2.tmp"} {
		c.must(os.WriteFile(path, nil, 0o600))
	}
	c.must(os.Chtimes(stray, time.Time{}, time.Now().Add(-2*strayAge)))

	c.collectBlobs()
	c.reads("iso_1", "a.txt", "second")
	c.reads("iso_2", "a.txt", "first")
	c.reads("iso_2", "b.txt", "only iso_2")
	if got := c.blobs("acct"); got != 4 {
		t.Errorf("%d files with everything named, not its 3 and the write under way", got)
	}
	if got := c.blobs("other"); got != 0 {
		t.Errorf("the other account's store has %d files", got)
	}

	c.must(c.Delete(t.Context(), "iso_2"))
	c.collectBlobs()
	c.snapshotReads("snap_saved", "a.txt", "first")
	if got := c.blobs("acct"); got != 3 {
		t.Errorf("%d files once a sandbox went", got)
	}
	c.must(c.DeleteSnapshot("snap_saved"))
	c.must(c.Delete(t.Context(), "iso_1"))
	c.collectBlobs()
	if got := c.blobs("acct"); got != 1 {
		t.Errorf("%d files once all went", got)
	}
}

// A manifest that can't be read keeps every blob of its account, or of all accounts where it isn't known whose it is;
// one that can be, whose account isn't known, keeps what it names.
func TestCollectingBlobsDeletesNothingOnDoubt(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt a")
	c.save("iso_1", "snap_a")
	manifest := filepath.Join(c.snapshotDir("snap_a"), "manifest.json")
	whole, err := os.ReadFile(manifest)
	c.must(err)
	unnamed := func() {
		for _, account := range []string{"acct", "other"} {
			_, err := c.putBlob(account, []byte("unnamed"))
			c.must(err)
		}
	}
	left := func(when string, acct, other int) {
		t.Helper()
		unnamed()
		c.collectBlobs()
		if a, o := c.blobs("acct"), c.blobs("other"); a != acct || o != other {
			t.Errorf("%s: %d and %d blobs left, not %d and %d", when, a, o, acct, other)
		}
	}
	c.must(os.WriteFile(manifest, whole[:len(whole)/2], 0o600))
	left("an unreadable manifest", 2, 0)
	c.must(os.Remove(manifest))
	left("no manifest beside its record", 2, 0)
	record := filepath.Join(c.snapshotDir("snap_a"), "meta.json")
	c.must(os.WriteFile(record, []byte("{"), 0o600))
	left("no manifest beside a record that can't be read", 2, 1)
	c.must(os.WriteFile(manifest, whole[:len(whole)/2], 0o600))
	left("an unreadable manifest of no known account", 2, 1)
	c.must(os.WriteFile(manifest, whole, 0o600))
	c.must(os.Remove(record))
	c.must(c.Delete(t.Context(), "iso_1"))
	left("a manifest of no known account", 1, 0)
}

// Whoever writes a manifest while a collection is at work keeps its files, wherever the collection has got to: each of
// them names blobs that the manifests the collection reads don't.
func TestManifestsWrittenDuringACollectionKeepTheirBlobs(t *testing.T) {
	remove := func(c *collector) { c.run("iso_1", "rm a.txt") }
	for name, tc := range map[string]struct{ write, check func(c *collector) }{
		"a command": {
			func(c *collector) { c.run("iso_1", "write b.txt unnamed") },
			func(c *collector) { c.reads("iso_1", "b.txt", "unnamed") },
		},
		"a file write": {
			func(c *collector) {
				c.must(c.WriteFile(c.t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "b.txt"}, []byte("unnamed")))
			},
			func(c *collector) { c.reads("iso_1", "b.txt", "unnamed") },
		},
		"a save": {
			func(c *collector) { c.save("iso_1", "snap_new"); remove(c) },
			func(c *collector) { c.snapshotReads("snap_new", "a.txt", "a") },
		},
		"a stop": {
			func(c *collector) {
				_, err := c.Stop(c.t.Context(), proto.StopParams{SandboxID: "iso_1", SnapshotID: "snap_new"})
				c.must(err)
				_, err = c.Resume(c.t.Context(), proto.ResumeParams{SandboxID: "iso_1"}, false)
				c.must(err)
				remove(c)
			},
			func(c *collector) { c.snapshotReads("snap_new", "a.txt", "a") },
		},
		"a fork": {
			func(c *collector) {
				_, err := c.Fork(c.t.Context(), proto.ForkParams{SandboxID: "iso_1", NewID: "iso_2"})
				c.must(err)
				c.must(c.DeleteSnapshot("fork-iso_2"))
				remove(c)
			},
			func(c *collector) { c.reads("iso_2", "a.txt", "a") },
		},
		"a keep": {
			func(c *collector) {
				_, err := c.KeepSnapshot(c.t.Context(), proto.SnapshotParams{From: "snap_old", SnapshotID: "snap_new"})
				c.must(err)
				c.must(c.DeleteSnapshot("snap_old"))
			},
			func(c *collector) { c.snapshotReads("snap_new", "old.txt", "old") },
		},
		"a restore": {
			func(c *collector) {
				c.must(c.Delete(c.t.Context(), "iso_1"))
				c.create("iso_1", "snap_old")
				c.must(c.DeleteSnapshot("snap_old"))
			},
			func(c *collector) { c.reads("iso_1", "old.txt", "old") },
		},
	} {
		for _, at := range []string{"before the manifests are read", "before the blobs are deleted"} {
			t.Run(name+" "+at, func(t *testing.T) {
				c := newCollector(t)
				c.create("iso_1", "")
				c.run("iso_1", "write old.txt old")
				c.save("iso_1", "snap_old")
				c.run("iso_1", "rm old.txt")
				c.run("iso_1", "write a.txt a")
				_, err := c.putBlob("acct", []byte("unnamed"))
				c.must(err)
				// A collection, step by step, as collectBlobs takes them.
				c.uses.startCollecting().Wait()
				manifests, err := c.manifestsByAccount()
				c.must(err)
				if at == "before the manifests are read" {
					tc.write(c)
				}
				named, err := c.namedBlobs(manifests[accountDir("acct")])
				c.must(err)
				if at == "before the blobs are deleted" {
					tc.write(c)
				}
				_, _, err = c.removeBlobs(filepath.Join(c.cfg.Root, "accounts", accountDir("acct"), "blobs"), named)
				c.must(err)
				c.uses.stopCollecting()
				tc.check(c)
			})
		}
	}
}

// A create that has read its snapshot when that goes, and hasn't written its own manifest when a collection passes.
func TestACollectionLeavesWhatACreateUnderWayRead(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt a")
	c.save("iso_1", "snap_a")
	c.must(c.Delete(t.Context(), "iso_1"))
	c.uses.startCollecting().Wait()
	man, err := c.snapshotManifest("snap_a", "acct")
	c.must(err)
	c.must(c.DeleteSnapshot("snap_a"))
	_, _, err = c.removeBlobs(filepath.Join(c.cfg.Root, "accounts", accountDir("acct"), "blobs"), map[string]bool{})
	c.must(err)
	if data, err := c.readBlob("acct", man["a.txt"].SHA); err != nil || string(data) != "a" {
		t.Fatalf("its file reads %q %v", data, err)
	}
}

// A collection waits for the commands that had put files before it began, and finds them in their manifests.
func TestACollectionWaitsForTheCommandsUnderWay(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	put, answer := make(chan struct{}), make(chan struct{})
	c.putting = func() { close(put); <-answer }
	ran, collected := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(ran)
		c.run("iso_1", "write a.txt a")
	}()
	<-put
	go func() {
		defer close(collected)
		c.collectBlobs()
	}()
	select {
	case <-collected:
		t.Error("collected with a command's file named nowhere yet")
	case <-time.After(100 * time.Millisecond):
	}
	close(answer)
	<-ran
	<-collected
	c.reads("iso_1", "a.txt", "a")
}

// Everything at once, one collection after another: each sandbox and snapshot there is at the end has its files.
func TestCollectionsBesideEverythingElse(t *testing.T) {
	c := newCollector(t)
	stop := make(chan struct{})
	var collecting, working sync.WaitGroup
	collecting.Go(func() {
		for {
			select {
			case <-stop:
				return
			default:
				c.collectBlobs()
			}
		}
	})
	for w := range 4 {
		working.Go(func() {
			rng := rand.New(rand.NewPCG(1, uint64(w)))
			sandbox, snapshot := fmt.Sprintf("iso_%d", w), ""
			c.create(sandbox, "")
			for n := range 60 {
				// A few texts, so a blob is often put again after the last manifest that named it has gone.
				c.run(sandbox, fmt.Sprintf("write f%d.txt text %d", rng.IntN(3), rng.IntN(6)))
				next := fmt.Sprintf("snap_%d_%d", w, n)
				switch rng.IntN(4) {
				case 0:
					c.save(sandbox, next)
				case 1:
					if snapshot == "" {
						continue
					}
					_, err := c.KeepSnapshot(t.Context(), proto.SnapshotParams{From: snapshot, SnapshotID: next})
					c.must(err)
				case 2:
					if snapshot != "" {
						c.must(c.Delete(t.Context(), sandbox))
						c.create(sandbox, snapshot)
					}
					continue
				default:
					continue
				}
				if snapshot != "" {
					c.must(c.DeleteSnapshot(snapshot))
				}
				snapshot = next
			}
		})
	}
	working.Wait()
	close(stop)
	collecting.Wait()
	c.collectBlobs()
	manifests, err := c.manifestsByAccount()
	c.must(err)
	named, err := c.namedBlobs(manifests[accountDir("acct")])
	c.must(err)
	for sha := range named {
		if _, err := c.readBlob("acct", sha); err != nil {
			t.Errorf("a file some manifest names: %v", err)
		}
	}
	if got := c.blobs("acct"); got != len(named) || got == 0 {
		t.Errorf("%d blobs, of which %d are named", got, len(named))
	}
}

// A save that had its sandbox before a delete took it, and its turn only once what the sandbox named was collected, is
// refused: the manifest in memory names files that have gone.
func TestASaveThatWaitedForADeleteIsRefused(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt a")
	s := c.sandboxes["iso_1"]
	c.must(c.Delete(t.Context(), "iso_1"))
	c.collectBlobs()
	for _, again := range []bool{false, true} {
		if again {
			c.create("iso_1", "")
		}
		s.mu.Lock()
		err := c.saveSnapshot(s, &proto.SnapshotInfo{ID: "snap_late", SandboxID: "iso_1"})
		s.mu.Unlock()
		if !proto.IsNotFound(err) {
			t.Errorf("with another made under its ID %v: answered %v", again, err)
		}
	}
	if has, err := c.HasSnapshot("snap_late"); has || err != nil {
		t.Errorf("it left a snapshot: %v %v", has, err)
	}
}

// A delete of a lot of files asks for a collection, and one of few doesn't.
func TestALargeDeleteAsksForACollection(t *testing.T) {
	for _, size := range []int64{largeDelete - 1, largeDelete} {
		for name, remove := range map[string]func(c *collector) error{
			"a sandbox": func(c *collector) error { return c.Delete(t.Context(), "iso_1") },
			"a sandbox whose manifest isn't in memory": func(c *collector) error {
				c.sandboxes["iso_1"].man = nil
				return c.Delete(t.Context(), "iso_1")
			},
			"a snapshot": func(c *collector) error { return c.DeleteSnapshot("snap_a") },
		} {
			c := newCollector(t)
			c.create("iso_1", "")
			s, man := c.sandboxes["iso_1"], Manifest{"a": {Kind: "file", SHA: strings.Repeat("0", 64), Size: size}}
			c.must(writeJSONFile(filepath.Join(s.dir, "manifest.json"), man))
			s.man = man
			c.save("iso_1", "snap_a")
			c.must(remove(c))
			if asked := len(c.largeDeletes) == 1; asked != (size == largeDelete) {
				t.Errorf("%s of %d bytes asked for a collection: %v", name, size, asked)
			}
		}
	}
}

// A stopped sandbox's manifest isn't held in memory, read or not, and its files are as they were.
func TestAStoppedSandboxHoldsNoManifest(t *testing.T) {
	c := newCollector(t)
	c.create("iso_1", "")
	c.run("iso_1", "write a.txt a")
	s := c.sandboxes["iso_1"]
	if s.man == nil {
		t.Error("a running sandbox's manifest isn't kept")
	}
	_, err := c.Stop(t.Context(), proto.StopParams{SandboxID: "iso_1", SnapshotID: "snap_a"})
	c.must(err)
	for _, step := range []func(){
		func() {},
		func() { c.reads("iso_1", "a.txt", "a") },
		func() {
			c.must(c.WriteFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "b.txt"}, []byte("b")))
			c.reads("iso_1", "b.txt", "b")
		},
		func() { c.save("iso_1", "snap_b") },
	} {
		step()
		if s.man != nil {
			t.Fatal("a stopped sandbox's manifest is held")
		}
	}
	c.snapshotReads("snap_a", "a.txt", "a")
	c.snapshotReads("snap_b", "b.txt", "b")
	_, err = c.Resume(t.Context(), proto.ResumeParams{SandboxID: "iso_1"}, false)
	c.must(err)
	c.run("iso_1", "write c.txt c")
	c.reads("iso_1", "a.txt", "a")
	if s.man == nil {
		t.Error("the sandbox's manifest isn't kept once it runs again")
	}
}
