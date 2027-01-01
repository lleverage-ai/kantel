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

func (m *Manager) putBlob(account string, data []byte) (string, error) {
	sum := sha256.Sum256(data)
	sha := hex.EncodeToString(sum[:])
	p := m.blobPath(account, sha)
	if _, err := os.Stat(p); err == nil {
		return sha, nil
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
		return "", err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", p, time.Now().UnixNano())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return "", err
	}
	return sha, os.Rename(tmp, p)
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
		data, err := io.ReadAll(io.LimitReader(req.Body, 256<<20))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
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
