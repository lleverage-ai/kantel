package isolate

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"time"

	"golang.org/x/sys/unix"
)

func (m *Manager) blobPath(account, sha string) string {
	return filepath.Join(m.cfg.Root, "accounts", accountDir(account), "blobs", sha[:2], sha)
}

func accountDir(account string) string {
	if account == "" {
		return "_"
	}
	sum := sha256.Sum256([]byte(account))
	return hex.EncodeToString(sum[:12])
}

// maxBlob is the largest file the store takes; the runtime refuses a larger one itself (bridges.rs's MAX_BLOB).
const maxBlob = 256 << 20

// putBlob keeps data as a blob of the account's. It may not be on the disk yet: whoever writes a manifest that names it
// syncs it first (syncBlobs).
func (m *Manager) putBlob(account string, data []byte) (string, error) {
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	p := m.blobPath(account, sha)
	// Before it is looked for, so a collection leaves it or has deleted it already (collect.go).
	m.uses.put(sha)
	// One of another size isn't all there: a crash before its bytes were written, by a host that didn't sync them.
	if info, err := os.Stat(p); err == nil && info.Size() == int64(len(data)) {
		return sha, nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return "", err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", p, time.Now().UnixNano())
	err := os.WriteFile(tmp, data, 0o600)
	if err == nil {
		err = os.Rename(tmp, p)
	}
	if err != nil {
		_ = os.Remove(tmp)
		return "", err
	}
	return sha, nil
}

// syncBlobs has the account's blobs on the disk, before the manifest that names them is: a manifest is written durably,
// so after a crash it would name files that are empty or gone. Each is synced whether or not this host wrote it just
// now: one put again may have been left unsynced by a host that ended.
func (m *Manager) syncBlobs(account string, shas []string) error {
	if len(shas) == 0 {
		return nil
	}
	paths := make([]string, len(shas))
	for i, sha := range shas {
		if !digest(sha) {
			return errors.New("not a SHA-256 digest")
		}
		paths[i] = m.blobPath(account, sha)
	}
	// All are begun before any is waited for, so they go to the disk together: a sync each, one after another, took a
	// command that wrote 1,000 files ten times as long.
	if len(paths) > 1 {
		for _, p := range paths {
			if err := withFile(p, func(f *os.File) error {
				return unix.SyncFileRange(int(f.Fd()), 0, 0, unix.SYNC_FILE_RANGE_WRITE)
			}); err != nil {
				return err
			}
		}
	}
	dirs := map[string]bool{}
	for _, p := range paths {
		if err := withFile(p, (*os.File).Sync); err != nil {
			return err
		}
		dirs[filepath.Dir(p)] = true
	}
	for dir := range dirs {
		if err := withFile(dir, (*os.File).Sync); err != nil {
			return err
		}
	}
	// The directories those may have been made in: blobs, the account's, and accounts.
	blobs := filepath.Dir(filepath.Dir(paths[0]))
	for _, dir := range []string{blobs, filepath.Dir(blobs), filepath.Dir(filepath.Dir(blobs))} {
		if err := withFile(dir, (*os.File).Sync); err != nil {
			return err
		}
	}
	return nil
}

func withFile(path string, fn func(*os.File) error) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return fn(f)
}

var digest = func(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, r := range s {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f')) {
			return false
		}
	}
	return true
}

func (m *Manager) readBlob(account, sha string) ([]byte, error) {
	if !digest(sha) {
		return nil, errors.New("not a SHA-256 digest")
	}
	return os.ReadFile(m.blobPath(account, sha))
}

// readBlobPart reads the part of a blob that part answers for its size, and answers the size too.
func (m *Manager) readBlobPart(account, sha string, part func(size int64) (at, length int64)) ([]byte, int64, error) {
	if !digest(sha) {
		return nil, 0, errors.New("not a SHA-256 digest")
	}
	f, err := os.Open(m.blobPath(account, sha))
	if err != nil {
		return nil, 0, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, 0, err
	}
	at, length := part(info.Size())
	data := make([]byte, length)
	// A blob never changes, so there is as much as its size said.
	if _, err := io.ReadFull(io.NewSectionReader(f, at, length), data); err != nil {
		return nil, 0, err
	}
	return data, info.Size(), nil
}

// serveStore answers the isolate runtime's blob reads and writes, for the runtime's account only.
func (m *Manager) serveStore(r *runtime, l net.Listener) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /blobs/{sha}", func(w http.ResponseWriter, req *http.Request) {
		account := r.owner()
		if account == "" {
			http.Error(w, "no account", http.StatusForbidden)
			return
		}
		data, err := m.readBlob(account, req.PathValue("sha"))
		if err != nil {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		_, _ = w.Write(data)
	})
	mux.HandleFunc("PUT /blobs", func(w http.ResponseWriter, req *http.Request) {
		account := r.owner()
		if account == "" {
			http.Error(w, "no account", http.StatusForbidden)
			return
		}
		data, err := io.ReadAll(http.MaxBytesReader(w, req.Body, maxBlob))
		if err != nil {
			code := http.StatusBadRequest
			if large := (*http.MaxBytesError)(nil); errors.As(err, &large) {
				code = http.StatusRequestEntityTooLarge
			}
			http.Error(w, err.Error(), code)
			return
		}
		sha, err := m.putBlob(account, data)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.Header().Set("content-type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"sha": sha})
	})
	_ = (&http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}).Serve(l)
}
