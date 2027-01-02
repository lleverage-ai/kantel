package isolate

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// The collection of blobs: a delete of a sandbox or a snapshot takes its manifest, and a command leaves the blobs of the
// files it replaced, so now and then those that no manifest of their account names are deleted.
//
// What makes it safe is that this process alone writes manifests and blobs, so a collection can know of every blob that
// a manifest still to come may name, with no blob's age guessed at:
//
//   - whoever writes a manifest says so (blobUses.begin) before it puts a blob or reads the manifest it copies, until its
//     own is written. A collection first waits for those already at it, so the blobs they relied on before it began are
//     in manifests it then reads, or in none;
//   - from when it begins, each blob put (putBlob, one that is there already too) is noted, and each manifest that is
//     copied (a save, a stop, a fork, a keep, a create from a snapshot), before the one it is copied from can change or
//     go. Those blobs stay, whether or not the collection reads a manifest that names them;
//   - any other manifest it has missed replaced one of the same sandbox's, and names only what that did and blobs put.
//
// A blob is deleted under the lock it is noted under, so a put notes it in time, or finds it gone and writes it again.

const (
	// collectEvery is how long after one collection the next begins: reading every manifest is cheap, and only space waits
	// for it.
	collectEvery = 6 * time.Hour
	// collectSoon is how long after the host's start, or a large delete, one begins: with what is deleted along with it.
	collectSoon = 10 * time.Minute
	// largeDelete is the files' bytes a delete takes for a collection to follow it soon.
	largeDelete = 1 << 30
	// strayAge is how old a blob's temporary file, which a host from before makingDir wrote beside it, is once no write is
	// still at it.
	strayAge = time.Hour
)

// blobUses is what the writers of manifests tell a collection.
type blobUses struct {
	mu sync.Mutex
	// writing are the writers that began since the last collection did.
	writing *sync.WaitGroup
	// noted are the blobs noted since the collection under way began; nil when none is.
	noted map[string]bool
}

// begin says that a manifest is to be written, from before the first blob it relies on is put or read of in another
// manifest, until the func it answers is called: once it is written, or won't be.
func (u *blobUses) begin() func() {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.writing == nil {
		u.writing = &sync.WaitGroup{}
	}
	u.writing.Add(1)
	return u.writing.Done
}

// put notes a blob that is about to be put, or found there.
func (u *blobUses) put(sha string) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.noted != nil {
		u.noted[sha] = true
	}
}

// copied notes the blobs of a manifest that is copied, while what it is copied from can't change or go.
func (u *blobUses) copied(man Manifest) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.noted == nil {
		return
	}
	for _, e := range man {
		u.noted[e.SHA] = true
	}
}

// startCollecting notes blobs from now on, and answers the writers that began before.
func (u *blobUses) startCollecting() *sync.WaitGroup {
	u.mu.Lock()
	defer u.mu.Unlock()
	before := u.writing
	u.writing, u.noted = nil, map[string]bool{}
	return before
}

func (u *blobUses) stopCollecting() {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.noted = nil
}

// remove deletes a blob, unless it has been noted.
func (u *blobUses) remove(path, sha string) (bool, error) {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.noted[sha] {
		return false, nil
	}
	return true, os.Remove(path)
}

// collect collects blobs now and then, until the tier closes.
func (m *Manager) collect() {
	next := time.NewTimer(collectSoon)
	defer next.Stop()
	soon := true
	for {
		select {
		case <-m.stopReap:
			return
		case <-m.largeDeletes:
			if !soon {
				soon = true
				next.Reset(collectSoon)
			}
		case <-next.C:
			m.collectBlobs()
			soon = false
			next.Reset(collectEvery)
		}
	}
}

// deleted says how many bytes of files a delete took the manifests of.
func (m *Manager) deleted(bytes int64) {
	if bytes < largeDelete {
		return
	}
	select {
	case m.largeDeletes <- struct{}{}:
	default:
	}
}

// collectBlobs deletes the blobs no manifest names, account by account (see the top of the file). An account with a
// manifest that can't be read keeps all of its blobs: nothing is deleted on doubt.
func (m *Manager) collectBlobs() {
	if before := m.uses.startCollecting(); before != nil {
		ended := make(chan struct{})
		go func() {
			before.Wait()
			close(ended)
		}()
		select {
		case <-ended:
		case <-m.stopReap:
		}
	}
	defer m.uses.stopCollecting()
	manifests, err := m.manifestsByAccount()
	var accounts []os.DirEntry
	if err == nil {
		accounts, err = os.ReadDir(filepath.Join(m.cfg.Root, "accounts"))
	}
	if errors.Is(err, errClosing) {
		return
	}
	if err != nil {
		m.log.Warn("isolates' unused files aren't collected", "error", err)
		return
	}
	for _, account := range accounts {
		// A manifest whose account isn't known may be any's.
		named, err := m.namedBlobs(manifests[account.Name()], manifests[unknownAccount])
		var blobs int
		var bytes int64
		if err == nil {
			blobs, bytes, err = m.removeBlobs(filepath.Join(m.cfg.Root, "accounts", account.Name(), "blobs"), named)
		}
		if errors.Is(err, errClosing) {
			return
		}
		if err != nil {
			m.log.Warn("an account's unused isolate files aren't all collected", "account", account.Name(), "error", err)
		}
		if blobs > 0 {
			m.log.Info("collected an account's unused isolate files", "account", account.Name(), "files", blobs, "bytes", bytes)
		}
	}
}

// unknownAccount is no account's directory (accountDir).
const unknownAccount = ""

// manifestsByAccount are the paths of every sandbox's and snapshot's manifest, by their account's directory. One whose
// record isn't there or can't be read, such as a sandbox's that is being made, is unknownAccount's.
func (m *Manager) manifestsByAccount() (map[string][]string, error) {
	out := map[string][]string{}
	for _, kind := range []string{"sandboxes", "snapshots"} {
		dirs, err := os.ReadDir(filepath.Join(m.cfg.Root, kind))
		if err != nil {
			return nil, err
		}
		for _, d := range dirs {
			began := time.Now()
			dir := filepath.Join(m.cfg.Root, kind, d.Name())
			// One an operator keeps elsewhere, with a link here by its ID, names files as any other does.
			info, err := os.Stat(dir)
			link := d.Type()&fs.ModeSymlink != 0
			switch {
			case err == nil && info.IsDir():
			case err == nil, link && !validID(d.Name()), !link && errors.Is(err, fs.ErrNotExist):
				// None of the host's, or gone since it was listed.
				continue
			default:
				// It can't be looked at now, or its link leads nowhere (a disk that isn't mounted): what it names isn't known.
				return nil, err
			}
			account := unknownAccount
			var record struct {
				Owner *string `json:"owner"`
			}
			if raw, err := os.ReadFile(filepath.Join(dir, "meta.json")); err == nil && json.Unmarshal(raw, &record) == nil && record.Owner != nil {
				account = accountDir(*record.Owner)
			}
			out[account] = append(out[account], filepath.Join(dir, "manifest.json"))
			if err := m.rest(began); err != nil {
				return nil, err
			}
		}
	}
	return out, nil
}

// namedBlobs are the blobs that manifests name. One that isn't there names none where its record isn't either: it has gone
// since it was found, or isn't made yet. Beside a record it is lost, and what it named isn't known.
func (m *Manager) namedBlobs(manifests ...[]string) (map[string]bool, error) {
	named := map[string]bool{}
	for _, paths := range manifests {
		for _, path := range paths {
			began := time.Now()
			man, err := readManifest(path)
			if errors.Is(err, fs.ErrNotExist) {
				if _, none := os.Lstat(filepath.Join(filepath.Dir(path), "meta.json")); errors.Is(none, fs.ErrNotExist) {
					err = nil
				}
			}
			if err != nil {
				return nil, fmt.Errorf("%s: %w", path, err)
			}
			for _, e := range man {
				named[e.SHA] = true
			}
			if err := m.rest(began); err != nil {
				return nil, err
			}
		}
	}
	return named, nil
}

// removeBlobs deletes the blobs under dir that aren't named, and the temporary files of writes a host ended during.
func (m *Manager) removeBlobs(dir string, named map[string]bool) (blobs int, bytes int64, err error) {
	parts, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, 0, nil
	}
	if err != nil {
		return 0, 0, err
	}
	for _, part := range parts {
		began := time.Now()
		entries, err := os.ReadDir(filepath.Join(dir, part.Name()))
		if err != nil {
			return blobs, bytes, err
		}
		for _, e := range entries {
			sha, path := e.Name(), filepath.Join(dir, part.Name(), e.Name())
			stray := strings.HasSuffix(sha, ".tmp")
			if named[sha] || !stray && !digest(sha) {
				continue
			}
			info, err := e.Info()
			if errors.Is(err, fs.ErrNotExist) || err == nil && stray && time.Since(info.ModTime()) < strayAge {
				continue
			}
			if err != nil {
				return blobs, bytes, err
			}
			removed, err := m.uses.remove(path, sha)
			if err != nil {
				return blobs, bytes, err
			}
			if removed {
				blobs++
				bytes += info.Size()
			}
			if time.Since(began) > 10*time.Millisecond {
				if err := m.rest(began); err != nil {
					return blobs, bytes, err
				}
				began = time.Now()
			}
		}
		if err := m.rest(began); err != nil {
			return blobs, bytes, err
		}
	}
	return blobs, bytes, nil
}

var errClosing = errors.New("the tier is closing")

// rest waits four times as long as the work since began took, so a collection takes a fifth of a core and of the disk's
// time at most, and answers errClosing once the tier closes.
func (m *Manager) rest(began time.Time) error {
	select {
	case <-m.stopReap:
		return errClosing
	case <-time.After(4 * time.Since(began)):
		return nil
	}
}
