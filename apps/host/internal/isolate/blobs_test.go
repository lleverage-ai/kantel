package isolate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"maps"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
	if entries, _ := os.ReadDir(filepath.Dir(path)); len(entries) != 1 || len(unfinished(t, m)) > 0 {
		t.Fatalf("a failed write left %v and %v", entries, unfinished(t, m))
	}
}

// Bytes in memory that are kept already are looked for before anything is written.
func TestPutBlobWritesNothingOfWhatIsKept(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}}
	sha, err := m.putBlob("acct", []byte("kept"))
	if err != nil {
		t.Fatal(err)
	}
	// Nothing can be written now.
	making := filepath.Join(m.cfg.Root, makingDir)
	if err := errors.Join(os.RemoveAll(making), os.WriteFile(making, nil, 0o600)); err != nil {
		t.Fatal(err)
	}
	if again, err := m.putBlob("acct", []byte("kept")); err != nil || again != sha {
		t.Errorf("put again: %q %v", again, err)
	}
	if _, err := m.putBlob("acct", []byte("new")); err == nil {
		t.Error("put what couldn't be written")
	}
}

type zeros struct{}

func (zeros) Read(p []byte) (int, error) { clear(p); return len(p), nil }

// storeOf serves the account's store on a socket, and answers a client of it.
func storeOf(t *testing.T, m *Manager, account string) *http.Client {
	t.Helper()
	r := &runtime{}
	r.account.Store(&account)
	l, err := m.listen(r, "unix", filepath.Join(t.TempDir(), "store.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	go m.serveStore(r, l)
	return &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", l.Addr().String())
	}}}
}

func putTo(t *testing.T, client *http.Client, body io.Reader) int {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPut, "http://store/blobs", body)
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	return res.StatusCode
}

// unfinished is what making holds.
func unfinished(t *testing.T, m *Manager) []os.DirEntry {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(m.cfg.Root, makingDir))
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		t.Fatal(err)
	}
	return entries
}

// The store refuses a file larger than it keeps, and keeps none of it.
func TestTheStoreRefusesABlobTooLargeForIt(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}}
	client := storeOf(t, m, "acct")
	if code := putTo(t, client, io.LimitReader(zeros{}, maxBlob+1)); code != http.StatusRequestEntityTooLarge {
		t.Fatalf("a blob over the limit: %d", code)
	}
	if _, err := os.Stat(filepath.Join(m.cfg.Root, "accounts")); !os.IsNotExist(err) || len(unfinished(t, m)) > 0 {
		t.Fatalf("it kept something: %v, %v", err, unfinished(t, m))
	}
	if code := putTo(t, client, strings.NewReader("small")); code != http.StatusOK {
		t.Fatalf("a small blob: %d", code)
	}
}

// A file whose sender goes before its end leaves nothing, and one that has gone, or isn't a file, isn't found.
func TestTheStoreKeepsNoPartOfABlob(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}}
	client := storeOf(t, m, "acct")
	body, rest := io.Pipe()
	req, _ := http.NewRequest(http.MethodPut, "http://store/blobs", body)
	sent := make(chan error, 1)
	go func() {
		_, err := client.Do(req)
		sent <- err
	}()
	_, _ = rest.Write([]byte("the first of it"))
	eventually(t, "the file is begun", func() bool { return len(unfinished(t, m)) == 1 })
	rest.CloseWithError(errors.New("its sender went"))
	if soon(t, "the put", sent) == nil {
		t.Error("a put cut short was answered")
	}
	eventually(t, "what there was of it goes", func() bool { return len(unfinished(t, m)) == 0 })
	if _, err := os.Stat(filepath.Join(m.cfg.Root, "accounts")); !os.IsNotExist(err) {
		t.Errorf("it kept something: %v", err)
	}

	sha := strings.Repeat("0", 64)
	for _, there := range []bool{false, true} {
		if there {
			if err := os.MkdirAll(m.blobPath("acct", sha), 0o700); err != nil {
				t.Fatal(err)
			}
		}
		res, err := client.Get("http://store/blobs/" + sha)
		if err != nil {
			t.Fatal(err)
		}
		res.Body.Close()
		if res.StatusCode != http.StatusNotFound {
			t.Errorf("with a directory in its place %v: %d", there, res.StatusCode)
		}
	}
}

func eventually(t *testing.T, what string, is func() bool) {
	t.Helper()
	for end := time.Now().Add(5 * time.Second); !is(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("%s: not after 5 s", what)
		}
	}
}

// A runtime has so many files read and written at once. The next waits for its turn, and gets one from a put that ends
// or whose sender goes.
func TestTheStoreTakesSoManyBlobsAtOnce(t *testing.T) {
	m := &Manager{cfg: Config{Root: t.TempDir()}}
	sha, err := m.putBlob("acct", []byte("there"))
	if err != nil {
		t.Fatal(err)
	}
	client := storeOf(t, m, "acct")
	bodies := make([]*io.PipeWriter, storeTurns)
	ended := make(chan error, storeTurns)
	for i := range bodies {
		var body *io.PipeReader
		body, bodies[i] = io.Pipe()
		req, _ := http.NewRequest(http.MethodPut, "http://store/blobs", body)
		go func() {
			res, err := client.Do(req)
			if err == nil {
				res.Body.Close()
			}
			ended <- err
		}()
	}
	eventually(t, "every turn is taken", func() bool { return len(unfinished(t, m)) == storeTurns })
	get := func() <-chan string {
		got := make(chan string, 1)
		go func() {
			res, err := client.Get("http://store/blobs/" + sha)
			if err != nil {
				got <- err.Error()
				return
			}
			defer res.Body.Close()
			data, err := io.ReadAll(res.Body)
			got <- fmt.Sprint(string(data), res.ContentLength, err)
		}()
		return got
	}
	read := get()
	select {
	case got := <-read:
		t.Fatalf("one more was answered at once: %s", got)
	case <-time.After(100 * time.Millisecond):
	}
	bodies[0].CloseWithError(errors.New("its sender went"))
	if got := soon(t, "the read, once a sender has gone", read); got != "there5 <nil>" {
		t.Errorf("read %q", got)
	}
	for _, body := range bodies[1:] {
		body.Close()
	}
	for range bodies {
		soon(t, "the puts", ended)
	}
	if got := soon(t, "a read after them", get()); got != "there5 <nil>" {
		t.Errorf("read %q", got)
	}
}
