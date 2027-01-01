package isolate

import (
	"context"
	"encoding/json"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// answering has the account's runtime answer every command with answer's result.
func answering(t *testing.T, m *Manager, answer func() map[string]any) {
	t.Helper()
	m.runtimes = map[string]*runtime{"acct": runtimeAt(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		_ = json.NewEncoder(w).Encode(answer())
	}))}
}

// A command's files are on the disk before its manifest says so: one that names a file the store hasn't is refused, and
// the sandbox keeps the files it had. A file moved or copied is the store's already.
func TestACommandsFilesAreKeptBeforeItsManifest(t *testing.T) {
	m, _ := upgradeManager(t, proto.StateRunning, map[string]string{"a.txt": "a"}, nil, nil)
	before, err := m.sandboxes["iso_1"].manifest()
	if err != nil {
		t.Fatal(err)
	}
	a := before["a.txt"]
	exec := func(next Manifest) error {
		answering(t, m, func() map[string]any { return map[string]any{"manifest": next} })
		_, err := m.Exec(t.Context(), proto.ExecParams{SandboxID: "iso_1", Command: "x"}, nil)
		return err
	}
	for _, sha := range []string{strings.Repeat("0", 64), "..", "x"} {
		if err := exec(Manifest{"a.txt": a, "b.txt": {Kind: "file", SHA: sha}}); err == nil {
			t.Errorf("took a manifest naming %q, which the store hasn't", sha)
		}
		if man, err := readManifest(filepath.Join(m.sandboxes["iso_1"].dir, "manifest.json")); err != nil || !maps.Equal(man, before) {
			t.Errorf("its files after: %v %v", man, err)
		}
	}
	sha, err := m.putBlob("acct", []byte("b"))
	if err != nil {
		t.Fatal(err)
	}
	next := Manifest{"moved.txt": a, "copy.txt": a, "b.txt": {Kind: "file", SHA: sha, Size: 1}, "dir": {Kind: "dir"}}
	if got := newBlobs(Manifest{"a.txt": a}, next); len(got) != 1 || got[0] != sha {
		t.Errorf("a command's new files: %v", got)
	}
	if err := exec(next); err != nil {
		t.Fatal(err)
	}
	if read, err := m.ReadFile(t.Context(), proto.FileParams{SandboxID: "iso_1", Path: "b.txt"}); err != nil || string(read.Data) != "b" {
		t.Fatalf("read %q %v", read.Data, err)
	}
}

// A blob cut short, as a crash before its bytes were written left it, is written again when its file is, and a write that
// fails leaves nothing behind.
func TestPutBlobLeavesAWholeBlobOrNone(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}}
	sha, err := m.putBlob("acct", []byte("whole"))
	if err != nil {
		t.Fatal(err)
	}
	path := m.blobPath("acct", sha)
	if err := os.Truncate(path, 0); err != nil {
		t.Fatal(err)
	}
	if _, err := m.putBlob("acct", []byte("whole")); err != nil {
		t.Fatal(err)
	}
	if data, err := m.readBlob("acct", sha); err != nil || string(data) != "whole" {
		t.Fatalf("read %q %v", data, err)
	}
	// A directory in the blob's place, so it can't be renamed there.
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := m.putBlob("acct", []byte("whole")); err == nil {
		t.Fatal("put a blob where a directory is")
	}
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 {
		t.Fatalf("a failed write left %v", entries)
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

// The store refuses a file larger than it keeps, and keeps none of it.
func TestTheStoreRefusesABlobTooLargeForIt(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}}
	account := "acct"
	r := &runtime{}
	r.account.Store(&account)
	l, err := m.listen(r, "unix", filepath.Join(t.TempDir(), "store.sock"))
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go m.serveStore(r, l)
	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", l.Addr().String())
	}}}
	put := func(body io.Reader) int {
		req, _ := http.NewRequest(http.MethodPut, "http://store/blobs", body)
		res, err := client.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		return res.StatusCode
	}
	if code := put(io.LimitReader(zeros{}, maxBlob+1)); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("a blob over the limit: %d", code)
	}
	if _, err := os.Stat(filepath.Join(m.cfg.Root, "accounts")); !os.IsNotExist(err) {
		t.Fatalf("it kept something: %v", err)
	}
	if code := put(strings.NewReader("small")); code != http.StatusOK {
		t.Fatalf("a small blob: %d", code)
	}
}
