package guest

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// clientFor is a Client that reaches handler over TCP rather than a VM's vsock.
func clientFor(t testing.TB, handler http.Handler) *Client {
	t.Helper()
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}
	return &Client{http: &http.Client{Transport: &http.Transport{DialContext: dial}}}
}

func testFile(t *testing.T, size int) (string, []byte) {
	t.Helper()
	content := make([]byte, size)
	for i := range content {
		content[i] = byte(i * 7)
	}
	path := filepath.Join(t.TempDir(), "big.bin")
	if err := os.WriteFile(path, content, 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0o640); err != nil { // whatever the umask
		t.Fatal(err)
	}
	return path, content
}

func TestReadFileRanges(t *testing.T) {
	path, content := testFile(t, 3000)
	client := clientFor(t, (&Server{}).Handler())
	ctx := context.Background()

	whole, err := client.ReadFile(ctx, path, 0, 0)
	if err != nil || !bytes.Equal(whole.Data, content) || whole.Size != 3000 || whole.Mode != 0o640 {
		t.Fatalf("whole file: %d bytes, mode %o, size %d, %v", len(whole.Data), whole.Mode, whole.Size, err)
	}
	for _, c := range []struct{ offset, length, want int64 }{
		{0, 1024, 1024},
		{1024, 1024, 1024},
		{2048, 1024, 952}, // the last part is short
		{3000, 1024, 0},   // at the end
		{5000, 1024, 0},   // past it
	} {
		read, err := client.ReadFile(ctx, path, c.offset, c.length)
		if err != nil {
			t.Fatalf("offset %d: %v", c.offset, err)
		}
		part, size := read.Data, read.Size
		start := min(c.offset, 3000)
		if size != 3000 || int64(len(part)) != c.want || !bytes.Equal(part, content[start:start+c.want]) {
			t.Fatalf("offset %d length %d: %d bytes of a %d-byte file, want %d", c.offset, c.length, len(part), size, c.want)
		}
	}
	if _, err := client.ReadFile(ctx, filepath.Join(filepath.Dir(path), "missing"), 0, 10); !IsNotFound(err) {
		t.Fatalf("a missing file: %v", err)
	}
}

// Every part of one file says the same revision, and a part of what replaced it, or of it written to, another: whatever
// its size, so parts of two are never taken for one file's.
func TestReadFileRangesSayWhatTheyReadOf(t *testing.T) {
	path, content := testFile(t, 3000)
	client := clientFor(t, (&Server{}).Handler())
	ctx := context.Background()
	revision := func(offset int64) string {
		t.Helper()
		part, err := client.ReadFile(ctx, path, offset, 1000)
		if err != nil || part.Revision == "" {
			t.Fatalf("offset %d: revision %q, %v", offset, part.Revision, err)
		}
		return part.Revision
	}
	last := revision(0)
	if again := revision(1000); again != last {
		t.Fatalf("one file's parts say %q and %q", last, again)
	}
	other := bytes.Repeat([]byte("x"), len(content))
	for what, change := range map[string]func() error{
		"replaced by one of its size": func() error { return client.WriteFile(ctx, path, other, 0o640, false) },
		"replaced by a shorter one":   func() error { return client.WriteFile(ctx, path, other[:2500], 0o640, false) },
		"written to in place": func() error {
			// Past the clock's step, which two writes at once may share.
			time.Sleep(20 * time.Millisecond)
			f, err := os.OpenFile(path, os.O_WRONLY, 0)
			if err != nil {
				return err
			}
			defer f.Close()
			_, err = f.WriteAt([]byte("y"), 2000)
			return err
		},
	} {
		if err := change(); err != nil {
			t.Fatal(err)
		}
		now := revision(1000)
		if now == last {
			t.Fatalf("%s, it still says %q", what, now)
		}
		last = now
	}
}

// A guest agent from before ranged reads ignores offset and length and sends the whole file; the client still answers
// only the range, and the file's size from content-length.
func TestReadFileRangeFromAnOlderAgent(t *testing.T) {
	path, content := testFile(t, 3000)
	older := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("content-length", strconv.Itoa(len(content)))
		w.Header().Set("x-file-mode", "640")
		_, _ = w.Write(content)
	})
	client := clientFor(t, older)
	part, err := client.ReadFile(context.Background(), path, 1000, 500)
	if err != nil || part.Size != 3000 || part.Mode != 0o640 || part.Revision != "" || !bytes.Equal(part.Data, content[1000:1500]) {
		t.Fatalf("%d bytes, mode %o, size %d, revision %q, %v", len(part.Data), part.Mode, part.Size, part.Revision, err)
	}
	tail, err := client.ReadFile(context.Background(), path, 2900, 500)
	if err != nil || tail.Size != 3000 || !bytes.Equal(tail.Data, content[2900:]) {
		t.Fatalf("the tail: %d bytes, size %d, %v", len(tail.Data), tail.Size, err)
	}
}

// A file of several megabytes goes both ways as it comes: written from a reader of unknown length (so the body is
// chunked), renamed into place, then read back whole with its size and mode.
func TestFileStreamsRoundTrip(t *testing.T) {
	client := clientFor(t, (&Server{}).Handler())
	ctx := context.Background()
	content := make([]byte, 6<<20+123)
	for i := range content {
		content[i] = byte(i * 31)
	}
	path := filepath.Join(t.TempDir(), "dir", "big.bin")
	// A pipe, so the client can't know the length up front, as with a stream from the control plane.
	pr, pw := io.Pipe()
	go func() {
		for rest := content; len(rest) > 0; {
			n := min(len(rest), 100_000)
			if _, err := pw.Write(rest[:n]); err != nil {
				return
			}
			rest = rest[n:]
		}
		pw.Close()
	}()
	n, err := client.WriteFileStream(ctx, path, pr, 0o640, false)
	if err != nil || n != int64(len(content)) {
		t.Fatalf("write: %d bytes, %v", n, err)
	}
	if names, err := os.ReadDir(filepath.Dir(path)); err != nil || len(names) != 1 {
		t.Fatalf("a temporary file was left: %d entries, %v", len(names), err)
	}
	body, size, mode, err := client.ReadFileStream(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer body.Close()
	got, err := io.ReadAll(body)
	if err != nil || size != int64(len(content)) || mode != 0o640 || !bytes.Equal(got, content) {
		t.Fatalf("read: %d bytes, size %d, mode %o, %v", len(got), size, mode, err)
	}
}

func TestReadFileStreamOfAMissingFile(t *testing.T) {
	client := clientFor(t, (&Server{}).Handler())
	body, _, _, err := client.ReadFileStream(context.Background(), filepath.Join(t.TempDir(), "missing"))
	if !IsNotFound(err) || body != nil {
		t.Fatalf("a missing file: %v", err)
	}
}

// A write whose sender fails part-way (the control plane's stream aborted) leaves the file as it was: the body never
// ends properly, so the agent never renames what it got into place.
func TestAnAbortedFileStreamLeavesTheFile(t *testing.T) {
	path, content := testFile(t, 3000)
	client := clientFor(t, (&Server{}).Handler())
	pr, pw := io.Pipe()
	go func() {
		_, _ = pw.Write(bytes.Repeat([]byte("x"), 1<<20))
		pw.CloseWithError(errors.New("the sender went away"))
	}()
	if _, err := client.WriteFileStream(context.Background(), path, pr, 0, false); err == nil {
		t.Fatal("an aborted write succeeded")
	}
	got, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(got, content) {
		t.Fatalf("the file changed: %d bytes, %v", len(got), err)
	}
}

func TestReadFileRefusesABadRange(t *testing.T) {
	path, _ := testFile(t, 10)
	srv := httptest.NewServer((&Server{}).Handler())
	defer srv.Close()
	res, err := http.Get(srv.URL + "/files?path=" + path + "&offset=-1&length=5")
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != 400 {
		t.Fatalf("a negative offset: %d", res.StatusCode)
	}
}

func TestWriteFileMakesItsDirectories(t *testing.T) {
	root := t.TempDir()
	client := clientFor(t, (&Server{}).Handler())
	path := filepath.Join(root, "repo", "apps", "app", "x.txt")
	if err := client.WriteFile(context.Background(), path, []byte("x"), 0o644, false); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "x" {
		t.Fatalf("read back %q, %v", got, err)
	}
	// Writable by whoever the file is, so a command beside it (pnpm install, a part join) can add files there.
	for _, dir := range []string{"repo", "repo/apps", "repo/apps/app"} {
		info, err := os.Stat(filepath.Join(root, dir))
		if err != nil || !info.IsDir() {
			t.Fatalf("%s: %v, %v", dir, info, err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, "repo", "apps", "app", "y"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestDeleteFileReportsMissingAsNotFound(t *testing.T) {
	root := t.TempDir()
	client := clientFor(t, (&Server{}).Handler())
	ctx := context.Background()

	missing := filepath.Join(root, "gone.txt")
	if err := client.DeleteFile(ctx, missing, false); !IsNotFound(err) {
		t.Fatalf("missing non-recursive: %v", err)
	}
	if err := client.DeleteFile(ctx, missing, true); err != nil {
		t.Fatalf("missing recursive: %v", err)
	}

	present := filepath.Join(root, "a.txt")
	if err := os.WriteFile(present, []byte("hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := client.DeleteFile(ctx, present, false); err != nil {
		t.Fatalf("present: %v", err)
	}
	if _, err := os.Stat(present); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("still there: %v", err)
	}
}

// A write only where nothing is leaves whatever is there, a link that leads nowhere and one to a file too, and says
// whether it is something a write would replace. Its own file beside it goes, and no directory is made for it.
func TestANewFileReplacesNothing(t *testing.T) {
	client := clientFor(t, (&Server{}).Handler())
	dir := t.TempDir()
	at := func(name string) string { return filepath.Join(dir, name) }
	for _, err := range []error{
		os.WriteFile(at("file"), []byte("theirs"), 0o644),
		os.Symlink(at("nowhere"), at("dangling")),
		os.Symlink(at("file"), at("link")),
		os.Mkdir(at("folder"), 0o755),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	// Past what a server reads of a body it refuses, so the refusal has to come while it is sent.
	large := bytes.Repeat([]byte("ours"), 1<<20)
	writes := map[string]func(path string) error{
		"small": func(path string) error { return client.WriteFile(t.Context(), path, []byte("ours"), 0, true) },
		"large": func(path string) error { return client.WriteFile(t.Context(), path, large, 0, true) },
		"streamed": func(path string) error {
			_, err := client.WriteFileStream(t.Context(), path, bytes.NewReader(large), 0, true)
			return err
		},
	}
	for how, write := range writes {
		for name, refused := range map[string]func(error) bool{
			"file": IsThere, "dangling": IsThere, "link": IsThere, "folder": IsConflict,
		} {
			if err := write(at(name)); !refused(err) {
				t.Errorf("%s, over a %s: %v", how, name, err)
			}
		}
		if err := write(at("new-" + how + "/file")); err != nil {
			t.Errorf("%s, where nothing is: %v", how, err)
		}
	}
	if got, err := os.ReadFile(at("file")); err != nil || string(got) != "theirs" {
		t.Errorf("the file there: %q, %v", got, err)
	}
	if to, err := os.Readlink(at("dangling")); err != nil || to != at("nowhere") {
		t.Errorf("the link there: %q, %v", to, err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil || len(entries) != 4+len(writes) {
		t.Errorf("left beside them: %v, %v", entries, err)
	}
}

// A file made while another is on its way there is kept: whether one is there is decided as the file is put in place.
func TestANewFileKeepsOneMadeMeanwhile(t *testing.T) {
	client := clientFor(t, (&Server{}).Handler())
	dir := t.TempDir()
	path := filepath.Join(dir, "up.bin")
	pr, pw := io.Pipe()
	done := make(chan error, 1)
	go func() {
		_, err := client.WriteFileStream(context.Background(), path, pr, 0, true)
		done <- err
	}()
	if _, err := pw.Write([]byte("ours")); err != nil {
		t.Fatal(err)
	}
	for begun := false; !begun; time.Sleep(time.Millisecond) {
		staged, err := filepath.Glob(filepath.Join(dir, ".up.bin.kantel-*"))
		if err != nil {
			t.Fatal(err)
		}
		begun = len(staged) == 1
	}
	if err := os.WriteFile(path, []byte("theirs"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = pw.Close()
	if err := <-done; !IsThere(err) {
		t.Fatalf("the upload: %v", err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "theirs" {
		t.Fatalf("the file there: %q, %v", got, err)
	}
	if entries, _ := os.ReadDir(dir); len(entries) != 1 {
		t.Fatalf("left beside it: %v", entries)
	}
}

// Of writes at once of one new file, one is made, and the rest are told it is there.
func TestOneOfSeveralNewFilesIsMade(t *testing.T) {
	client := clientFor(t, (&Server{}).Handler())
	path := filepath.Join(t.TempDir(), "one")
	const writers = 16
	errs := make(chan error, writers)
	for i := range writers {
		go func() { errs <- client.WriteFile(context.Background(), path, []byte(strconv.Itoa(i)), 0, true) }()
	}
	made := 0
	for range writers {
		switch err := <-errs; {
		case err == nil:
			made++
		case !IsThere(err):
			t.Error(err)
		}
	}
	if made != 1 {
		t.Fatalf("%d were made", made)
	}
}

// One that is there is said as an upload begins, whatever its sender has sent of it or goes on to send.
func TestANewFileIsRefusedBeforeItsBodyComes(t *testing.T) {
	client := clientFor(t, (&Server{}).Handler())
	path := filepath.Join(t.TempDir(), "up.bin")
	if err := os.WriteFile(path, []byte("theirs"), 0o644); err != nil {
		t.Fatal(err)
	}
	pr, pw := io.Pipe()
	defer pw.Close()
	done := make(chan error, 1)
	go func() {
		_, err := client.WriteFileStream(context.Background(), path, pr, 0, true)
		done <- err
	}()
	go func() { _, _ = pw.Write([]byte("ours")) }()
	select {
	case err := <-done:
		if !IsThere(err) {
			t.Fatalf("the upload: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("still waiting for the rest of the body")
	}
}
