package kantel

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

// realMicrovm is a microVM whose files are this machine's own and whose commands a real shell runs, so what a transfer
// does there is what tar, find and mv do. overrides change its routes.
func realMicrovm(t *testing.T, overrides routes) routes {
	t.Helper()
	var mu sync.Mutex
	parts := map[string][]byte{}
	entry := func(p string, info fs.FileInfo) map[string]any {
		kind := "file"
		switch {
		case info.IsDir():
			kind = "directory"
		case info.Mode()&os.ModeSymlink != 0:
			kind = "symlink"
		}
		return map[string]any{"name": info.Name(), "path": p, "kind": kind, "size": info.Size()}
	}
	write := func(p string, content []byte) any {
		_ = os.MkdirAll(filepath.Dir(p), 0o755)
		if err := os.WriteFile(p, content, 0o644); err != nil {
			return kantelError(500, "internal", err.Error())
		}
		return map[string]any{"name": filepath.Base(p), "path": p, "kind": "file", "size": len(content)}
	}
	r := routes{
		"GET /v1/sandboxes/sbx_test1": func(call) any { return sandbox(map[string]any{"type": "microvm"}) },
		"GET /v1/sandboxes/sbx_test1/files/list": func(c call) any {
			p := url.Values(c.Query).Get("path")
			found, err := os.ReadDir(p)
			if err != nil {
				return kantelError(404, "not_found", err.Error())
			}
			items := []any{}
			for _, e := range found {
				info, _ := e.Info()
				items = append(items, entry(filepath.Join(p, e.Name()), info))
			}
			return map[string]any{"path": p, "items": items}
		},
		"GET /v1/sandboxes/sbx_test1/files": func(c call) any {
			p := url.Values(c.Query).Get("path")
			content, err := os.ReadFile(p)
			if err != nil {
				return kantelError(404, "not_found", err.Error())
			}
			return ranged(p, content)(c)
		},
		// As the guest agent has it, as root.
		"DELETE /v1/sandboxes/sbx_test1/files": func(c call) any {
			if err := os.RemoveAll(url.Values(c.Query).Get("path")); err != nil {
				return kantelError(500, "internal", err.Error())
			}
			return nil
		},
		"PUT /v1/sandboxes/sbx_test1/files": func(c call) any { return write(bodyOf(c).Path, decoded(bodyOf(c))) },
		"PUT /v1/sandboxes/sbx_test1/files/parts": func(c call) any {
			q := url.Values(c.Query)
			offset, _ := strconv.Atoi(q.Get("offset"))
			mu.Lock()
			defer mu.Unlock()
			got := parts[q.Get("upload")]
			if short := offset + len(c.Raw) - len(got); short > 0 {
				got = append(got, make([]byte, short)...)
			}
			copy(got[offset:], c.Raw)
			parts[q.Get("upload")] = got
			return map[string]any{"path": q.Get("path"), "upload": q.Get("upload"), "offset": offset, "size": len(c.Raw)}
		},
		"POST /v1/sandboxes/sbx_test1/files/parts/complete": func(c call) any {
			mu.Lock()
			defer mu.Unlock()
			content := parts[c.Body["upload"].(string)]
			eq[any](t, "completed size", c.Body["size"], float64(len(content)))
			eq[any](t, "completed sum", c.Body["sha256"], hexSum(content))
			return write(c.Body["path"].(string), content)
		},
		"DELETE /v1/sandboxes/sbx_test1/files/parts": func(call) any { return nil },
		commands: func(c call) any {
			var stdout, stderr bytes.Buffer
			cmd := exec.Command("bash", "-c", c.Body["command"].(string))
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			_ = cmd.Run()
			return command(map[string]any{"exitCode": cmd.ProcessState.ExitCode(), "stdout": stdout.String(), "stderr": stderr.String()})
		},
	}
	for k, v := range overrides {
		r[k] = v
	}
	return r
}

func hexSum(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

func ran(calls []call) []string {
	var lines []string
	for _, c := range calls {
		if strings.HasSuffix(c.Path, "/commands") {
			lines = append(lines, c.Body["command"].(string))
		}
	}
	return lines
}

var stagedInTmp = regexp.MustCompile(`/tmp/\.kantel-(?:push|pull)-[0-9a-f]{12}`)

// nothingStaged fails when what a transfer's commands name in the sandbox's /tmp is still there.
func nothingStaged(t *testing.T, calls []call) {
	t.Helper()
	names := stagedInTmp.FindAllString(strings.Join(ran(calls), "\n"), -1)
	if len(names) == 0 {
		t.Error("no command named its staging files")
	}
	for _, name := range names {
		if left, _ := filepath.Glob(name + "*"); len(left) > 0 {
			t.Errorf("left in the sandbox: %q", left)
		}
	}
}

// treeOf is each path under dir with what it holds: a file's content, "dir", or "link".
func treeOf(t *testing.T, dir string) map[string]string {
	t.Helper()
	tree := map[string]string{}
	err := filepath.WalkDir(dir, func(p string, e fs.DirEntry, err error) error {
		if err != nil || p == dir {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		switch {
		case e.IsDir():
			tree[rel] = "dir"
		case e.Type()&os.ModeSymlink != 0:
			tree[rel] = "link"
		default:
			content, err := os.ReadFile(p)
			tree[rel] = string(content)
			return err
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	return tree
}

func eqTree(t *testing.T, got, want map[string]string) {
	t.Helper()
	for p, content := range want {
		if found, ok := got[p]; !ok || found != content {
			t.Errorf("%q: there %v, %d bytes, want %d", p, ok, len(found), len(content))
		}
	}
	for p := range got {
		if _, ok := want[p]; !ok {
			t.Errorf("%q shouldn't be there", p)
		}
	}
}

func noise(seed int64, n int) []byte {
	b := make([]byte, n)
	_, _ = rand.New(rand.NewSource(seed)).Read(b)
	return b
}

func TestPushSendsItsArchiveInRawParts(t *testing.T) {
	for name, overrides := range map[string]routes{
		"raw parts": nil,
		"a host that takes none": {"PUT /v1/sandboxes/sbx_test1/files/parts": func(call) any {
			return kantelError(501, "not_supported", "This sandbox's host can't take files in parts")
		}},
	} {
		t.Run(name, func(t *testing.T) {
			dir, there := t.TempDir(), filepath.Join(t.TempDir(), "app")
			files(t, filepath.Join(dir, "app"), "src/a.ts", "b.txt")
			// Over the first part and one more, whatever gzip makes of it.
			big := noise(1, firstRawPartSize+archivePartSize+4321)
			_ = os.WriteFile(filepath.Join(dir, "app", "big.bin"), big, 0o755)
			r := run(t, []string{"push", "sbx_test1", "app", "--to", there}, opts{configDir: t.TempDir(), cwd: dir, routes: realMicrovm(t, overrides)})
			eq(t, "exit", r.Code, 0)
			eq(t, "sent file by file", strings.Contains(r.Stderr, "sending file by file"), false)
			eqTree(t, treeOf(t, there), map[string]string{"src": "dir", "src/a.ts": "src/a.ts\n", "b.txt": "b.txt\n", "big.bin": string(big)})
			info, _ := os.Stat(filepath.Join(there, "big.bin"))
			eq(t, "mode", info.Mode().Perm(), 0o755)
			nothingStaged(t, r.Calls)
			base64Parts := slices.ContainsFunc(r.Calls, func(c call) bool { return c.Method == "PUT" && strings.HasSuffix(c.Path, "/files") })
			eq(t, "base64 parts", base64Parts, overrides != nil)
		})
	}
}

// The API takes a file of at most 64 GiB in raw parts: an archive over what one file is given goes in several.
func TestPushSendsALongArchiveAsSeveralFiles(t *testing.T) {
	was := archiveFileSize
	archiveFileSize = 3 * 1024 * 1024
	t.Cleanup(func() { archiveFileSize = was })
	dir, there := t.TempDir(), filepath.Join(t.TempDir(), "app")
	big := noise(1, 9*1024*1024+4321)
	_ = os.MkdirAll(filepath.Join(dir, "app"), 0o755)
	_ = os.WriteFile(filepath.Join(dir, "app", "big.bin"), big, 0o644)
	r := run(t, []string{"push", "sbx_test1", "app", "--to", there}, opts{configDir: t.TempDir(), cwd: dir, routes: realMicrovm(t, nil)})
	eq(t, "exit", r.Code, 0)
	eqTree(t, treeOf(t, there), map[string]string{"big.bin": string(big)})
	var sizes []any
	last := ""
	for _, c := range r.Calls {
		if strings.HasSuffix(c.Path, "/parts/complete") {
			sizes = append(sizes, c.Body["size"])
		} else if c.Method == "PUT" && strings.HasSuffix(c.Path, "/files") {
			last = bodyOf(c).Path
		}
	}
	eq(t, "files", len(sizes), 3)
	for _, size := range sizes {
		eq[any](t, "size", size, float64(archiveFileSize))
	}
	eq(t, "the rest, named after them", strings.HasSuffix(last, "-000003-000000"), true)
	nothingStaged(t, r.Calls)
}

func TestPushAbortsItsArchiveWhenStoppedOrRefused(t *testing.T) {
	for name, c := range map[string]struct {
		second func() any
		exit   int
	}{
		"stopped with Ctrl+C": {func() any {
			_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
			time.Sleep(200 * time.Millisecond)
			return map[string]any{}
		}, 130},
		"a full disk": {func() any { return kantelError(507, "exhausted", "the sandbox's disk is full") }, 1},
	} {
		t.Run(name, func(t *testing.T) {
			dir, there := t.TempDir(), filepath.Join(t.TempDir(), "app")
			files(t, there, "b.txt")
			_ = os.MkdirAll(filepath.Join(dir, "app"), 0o755)
			_ = os.WriteFile(filepath.Join(dir, "app", "big.bin"), noise(2, 3*maxFile), 0o644)
			r := run(t, []string{"push", "sbx_test1", "app", "--to", there}, opts{configDir: t.TempDir(), cwd: dir, routes: realMicrovm(t, routes{
				"PUT /v1/sandboxes/sbx_test1/files/parts": func(asked call) any {
					if url.Values(asked.Query).Get("offset") == "0" {
						return map[string]any{"path": "x", "upload": "u", "offset": 0, "size": 1}
					}
					return c.second()
				},
			})})
			eq(t, "exit", r.Code, c.exit)
			aborted := slices.ContainsFunc(r.Calls, func(c call) bool { return c.Method == "DELETE" && strings.HasSuffix(c.Path, "/files/parts") })
			eq(t, "aborted", aborted, true)
			eqTree(t, treeOf(t, there), map[string]string{"b.txt": "b.txt\n"})
			nothingStaged(t, r.Calls)
		})
	}
}

func TestPackingHoldsNoWholeFile(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "big.bin"), make([]byte, 64*1024*1024), 0o644)
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	_, done, err := packTree(io.Discard, dir, []string{"big.bin", "deleted.txt"})
	runtime.ReadMemStats(&after)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "packed", done, copied{Files: 1, Bytes: 64 * 1024 * 1024})
	if used := after.TotalAlloc - before.TotalAlloc; used > 16*1024*1024 {
		t.Errorf("packing a 64 MiB file took %d MiB of memory", used>>20)
	}
}

func TestScpRFetchesAFolderAsOneArchive(t *testing.T) {
	dir, there := t.TempDir(), t.TempDir()
	want := map[string]string{"deep": "dir", "deep/er": "dir"}
	for _, name := range []string{"a.txt", "deep/er/b.txt", "-dash", "with space", "new\nline", "é"} {
		files(t, there, name)
		want[name] = name + "\n"
	}
	_ = os.WriteFile(filepath.Join(there, "empty"), nil, 0o644)
	want["empty"] = ""
	// At the size that still goes in the archive, and past it.
	for name, n := range map[string]int{"deep/most.bin": maxFile, "deep/larger.bin": maxFile + 1, "largest\n.bin": 3 * maxFile} {
		content := noise(int64(n), n)
		_ = os.WriteFile(filepath.Join(there, name), content, 0o644)
		want[name] = string(content)
	}
	if err := os.Link(filepath.Join(there, "a.txt"), filepath.Join(there, "same.txt")); err != nil {
		t.Fatal(err)
	}
	want["same.txt"] = "a.txt\n"
	symlink(t, "a.txt", filepath.Join(there, "link"))
	_ = os.Mkdir(filepath.Join(there, "nothing in it"), 0o755)
	// Into got/<its name>, as got is there. A file already in it is written over, and keeps who may read it.
	into := filepath.Join(dir, "got", filepath.Base(there))
	files(t, into, "a.txt", "mine.txt")
	_ = os.WriteFile(filepath.Join(into, "a.txt"), []byte("mine, and longer than the new one"), 0o600)
	_ = os.Chmod(filepath.Join(into, "a.txt"), 0o600)
	want["mine.txt"] = "mine.txt\n"
	r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, nil)})
	eq(t, "exit", r.Code, 0)
	contains(t, "stdout", r.Stdout, "Copied 11 files")
	eqTree(t, treeOf(t, into), want)
	info, _ := os.Stat(filepath.Join(into, "a.txt"))
	eq(t, "the mode of the file there", info.Mode().Perm(), 0o600)
	nothingStaged(t, r.Calls)
	for _, c := range r.Calls {
		p := url.Values(c.Query).Get("path")
		if strings.HasSuffix(c.Path, "/files") && !strings.HasPrefix(p, "/tmp/.kantel-pull-") && !strings.HasSuffix(p, ".bin") {
			t.Errorf("%s was read by itself", p)
		}
		if strings.HasSuffix(c.Path, "/commands") && strings.HasPrefix(c.Body["command"].(string), "rm ") {
			t.Error("a command cleared up")
		}
		if strings.HasSuffix(c.Path, "/files/list") && p != filepath.Dir(there) {
			t.Errorf("%s was listed", p)
		}
	}
}

func TestScpRGoesFileByFileWhereThereIsNoArchive(t *testing.T) {
	for name, c := range map[string]struct {
		overrides routes
		commands  bool
		says      string
	}{
		// A command that needs more than its shell would turn one made with autoUpgrade into a microVM.
		"an isolate": {routes{"GET /v1/sandboxes/sbx_test1": func(call) any { return sandbox(nil) }}, false, ""},
		"a key that can't read the sandbox": {routes{"GET /v1/sandboxes/sbx_test1": func(call) any {
			return kantelError(403, "forbidden", "This key can't read sandboxes")
		}}, false, ""},
		"a key without exec": {routes{commands: func(call) any { return kantelError(403, "forbidden", "This key can't run commands") }}, true,
			"kantel: the directory couldn't be sent as one archive (forbidden: This key can't run commands); copying file by file"},
		"no tar": {routes{commands: func(call) any {
			return command(map[string]any{"exitCode": 127, "stderr": "tar: command not found"})
		}}, true, "tar: command not found); copying file by file"},
		"more large files than an answer holds": {routes{commands: func(call) any {
			return command(map[string]any{"stdout": base64.StdEncoding.EncodeToString([]byte("./a.txt")), "truncated": true})
		}}, true, "too many large files"},
	} {
		t.Run(name, func(t *testing.T) {
			dir, there := t.TempDir(), t.TempDir()
			files(t, there, "a.txt", "deep/b.txt")
			r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, c.overrides)})
			eq(t, "exit", r.Code, 0)
			eqTree(t, treeOf(t, filepath.Join(dir, "got")), map[string]string{"a.txt": "a.txt\n", "deep": "dir", "deep/b.txt": "deep/b.txt\n"})
			eq(t, "ran commands", len(ran(r.Calls)) > 0, c.commands)
			contains(t, "says", r.Stderr, c.says)
			eq(t, "said", strings.Contains(r.Stderr, "one archive"), c.says != "")
			for _, asked := range r.Calls {
				if strings.HasSuffix(asked.Path, "/files/list") {
					// What is at the path, then all that is in it.
					want := "500"
					if url.Values(asked.Query).Get("path") == filepath.Dir(there) {
						want = "1"
					}
					eq(t, "entries asked for", url.Values(asked.Query).Get("limit"), want)
				}
			}
		})
	}
}

// A folder only root may read in: the archive would leave its files out, so the files API, as root, copies the lot.
func TestScpRPacksNothingItCantReadWhole(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root reads everything")
	}
	there := t.TempDir()
	files(t, there, "a.txt", "closed/b.txt")
	_ = os.Chmod(filepath.Join(there, "closed"), 0)
	defer os.Chmod(filepath.Join(there, "closed"), 0o755)
	r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{routes: realMicrovm(t, nil)})
	listed := slices.ContainsFunc(r.Calls, func(c call) bool { return url.Values(c.Query).Get("path") == filepath.Join(there, "closed") })
	eq(t, "went on file by file", listed, true)
	nothingStaged(t, r.Calls)
}

func tarOf(t *testing.T, headers ...tar.Header) []byte {
	t.Helper()
	var b bytes.Buffer
	gz := gzip.NewWriter(&b)
	tw := tar.NewWriter(gz)
	for _, h := range headers {
		content := []byte("from the sandbox")
		h.Mode = 0o644
		if h.Typeflag == tar.TypeReg {
			h.Size = int64(len(content))
		}
		if err := tw.WriteHeader(&h); err != nil {
			t.Fatal(err)
		}
		if h.Typeflag == tar.TypeReg {
			_, _ = tw.Write(content)
		}
	}
	if err := errors.Join(tw.Close(), gz.Close()); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestUnpackingRefusesWhatLeadsElsewhere(t *testing.T) {
	file := func(name string) tar.Header { return tar.Header{Typeflag: tar.TypeReg, Name: name} }
	for name, c := range map[string]struct {
		entries []tar.Header
		why     string
	}{
		"an absolute path":        {[]tar.Header{file("/OUT/evil")}, "isn't safe here"},
		"a path that climbs":      {[]tar.Header{file("./../evil")}, "isn't safe here"},
		"one that climbs later":   {[]tar.Header{file("./a/../../evil")}, "isn't safe here"},
		"a backslash":             {[]tar.Header{file(`./..\evil`)}, "isn't safe here"},
		"no name":                 {[]tar.Header{file(".//evil")}, "isn't safe here"},
		"a symbolic link":         {[]tar.Header{{Typeflag: tar.TypeSymlink, Name: "./out", Linkname: "OUT"}, file("./out/evil")}, "something other than a file"},
		"a hard link":             {[]tar.Header{{Typeflag: tar.TypeLink, Name: "./out", Linkname: "OUT/kept"}}, "something other than a file"},
		"a device":                {[]tar.Header{{Typeflag: tar.TypeChar, Name: "./null", Devmajor: 1, Devminor: 3}}, "something other than a file"},
		"a pipe":                  {[]tar.Header{{Typeflag: tar.TypeFifo, Name: "./pipe"}}, "something other than a file"},
		"through a link here":     {[]tar.Header{file("./cache/evil")}, "is a link"},
		"onto a link here":        {[]tar.Header{file("./linked")}, "is a link"},
		"a new folder in a link":  {[]tar.Header{file("./cache/new/evil")}, "is a link"},
		"a file where a dir goes": {[]tar.Header{file("./x"), file("./x/evil")}, ""},
	} {
		t.Run(name, func(t *testing.T) {
			base := t.TempDir()
			out, target := filepath.Join(base, "out"), filepath.Join(base, "target")
			files(t, out, "kept")
			_ = os.Mkdir(target, 0o755)
			symlink(t, out, filepath.Join(target, "cache"))
			symlink(t, filepath.Join(out, "kept"), filepath.Join(target, "linked"))
			for i := range c.entries {
				c.entries[i].Name = strings.ReplaceAll(c.entries[i].Name, "/OUT", out)
				c.entries[i].Linkname = strings.ReplaceAll(c.entries[i].Linkname, "OUT", out)
			}
			_, err := unpackTree(context.Background(), "sbx_test1", bytes.NewReader(tarOf(t, c.entries...)), target, nil)
			if err == nil {
				t.Fatal("it was unpacked")
			}
			contains(t, "why", err.Error(), c.why)
			eqTree(t, treeOf(t, out), map[string]string{"kept": "kept\n"})
			for p := range treeOf(t, target) {
				if p != "cache" && p != "linked" && p != "x" {
					t.Errorf("%q was made", p)
				}
			}
			if _, err := os.Lstat(filepath.Join(base, "evil")); err == nil {
				t.Error("evil was written beside target")
			}
		})
	}
}

func TestScpRRefusesALargeFileThatLeadsOutside(t *testing.T) {
	dir, there := t.TempDir(), t.TempDir()
	files(t, there, "a.txt")
	r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, routes{
		commands: func(call) any {
			return command(map[string]any{"stdout": base64.StdEncoding.EncodeToString([]byte("./../../evil.txt\x00"))})
		},
	})})
	eq(t, "exit", r.Code, 1)
	contains(t, "stderr", r.Stderr, "isn't safe here")
	eqTree(t, treeOf(t, dir), map[string]string{})
}

func TestScpRLeavesNothingOfAnArchiveCutShort(t *testing.T) {
	whole := tarOf(t, tar.Header{Typeflag: tar.TypeReg, Name: "./a.txt"}, tar.Header{Typeflag: tar.TypeReg, Name: "./b.txt"})
	for name, c := range map[string]struct {
		archive func() any
		exit    int
	}{
		"cut": {func() any {
			return ranged("x", whole[:len(whole)-12])(call{Query: map[string][]string{"length": {"1048576"}}})
		}, 1},
		"stopped with Ctrl+C": {func() any {
			_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
			time.Sleep(200 * time.Millisecond)
			return kantelError(503, "unavailable", "gone")
		}, 130},
	} {
		t.Run(name, func(t *testing.T) {
			dir, there := t.TempDir(), t.TempDir()
			files(t, there, "a.txt")
			_ = os.WriteFile(filepath.Join(dir, "keep"), []byte("x"), 0o600)
			r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, routes{
				"GET /v1/sandboxes/sbx_test1/files": func(call) any { return c.archive() },
			})})
			eq(t, "exit", r.Code, c.exit)
			nothingStaged(t, r.Calls)
			for p := range treeOf(t, dir) {
				if strings.Contains(p, ".kantel-") {
					t.Errorf("left here: %s", p)
				}
			}
		})
	}
}

// Packing may take a while, and Ctrl+C doesn't wait for it: whatever its command still does, it leaves nothing.
func TestCtrlCDoesNotWaitForAFolderToBePacked(t *testing.T) {
	dir, there := t.TempDir(), t.TempDir()
	files(t, there, "a.txt")
	const deletes = "DELETE /v1/sandboxes/sbx_test1/files"
	runs, removes := realMicrovm(t, nil)[commands], realMicrovm(t, nil)[deletes]
	cleaned, packed := make(chan struct{}), make(chan struct{})
	r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, routes{
		deletes: func(c call) any { defer close(cleaned); return removes(c) },
		commands: func(c call) any {
			line := c.Body["command"].(string)
			if !strings.Contains(line, "tar -I") {
				return runs(c)
			}
			defer close(packed)
			_ = syscall.Kill(os.Getpid(), syscall.SIGINT)
			select {
			case <-cleaned:
			case <-time.After(10 * time.Second):
				t.Error("the packing was waited for")
			}
			return runs(c)
		},
	})})
	<-packed
	eq(t, "exit", r.Code, 130)
	nothingStaged(t, r.Calls)
	eqTree(t, treeOf(t, dir), map[string]string{})
}

// One find lists small files and large ones, so one that shrinks or grows as it is read is on one list or the other.
func TestAFolderIsListedOnce(t *testing.T) {
	dir, there := t.TempDir(), t.TempDir()
	files(t, there, "a.txt")
	_ = os.WriteFile(filepath.Join(there, "limit.bin"), noise(1, maxFile), 0o644)
	_ = os.WriteFile(filepath.Join(there, "over.bin"), noise(2, maxFile+1), 0o644)
	r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, nil)})
	eq(t, "exit", r.Code, 0)
	eq(t, "files", len(treeOf(t, filepath.Join(dir, "got"))), 3)
	eq(t, "finds", strings.Count(strings.Join(ran(r.Calls), "\n"), "find "), 1)
	nothingStaged(t, r.Calls)
}

// Its files are checked only by gzip's sum at the end, and an incompressible one is stored as it is: a byte changed on
// the way reads as any other.
func TestADamagedArchiveChangesNothing(t *testing.T) {
	content := noise(1, 200_000)
	var b bytes.Buffer
	gz, _ := gzip.NewWriterLevel(&b, gzip.BestSpeed)
	tw := tar.NewWriter(gz)
	for _, name := range []string{"./a.bin", "./new/b.bin"} {
		_ = tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: name, Size: int64(len(content)), Mode: 0o644})
		_, _ = tw.Write(content)
	}
	if err := errors.Join(tw.Close(), gz.Close()); err != nil {
		t.Fatal(err)
	}
	damaged := b.Bytes()
	damaged[100_000] ^= 1
	dir, there := t.TempDir(), t.TempDir()
	files(t, there, "a.bin")
	files(t, filepath.Join(dir, "got", filepath.Base(there)), "a.bin")
	before := treeOf(t, dir)
	r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, routes{
		"GET /v1/sandboxes/sbx_test1/files": ranged("x", damaged),
	})})
	eq(t, "exit", r.Code, 1)
	contains(t, "stderr", r.Stderr, "gzip: invalid checksum")
	eqTree(t, treeOf(t, dir), before)
	nothingStaged(t, r.Calls)
}

// What isn't safe here is found before any of the archive is unpacked, wherever in it that is.
func TestAnArchiveThatLeadsElsewhereAtItsEndChangesNothing(t *testing.T) {
	dir, there := t.TempDir(), t.TempDir()
	files(t, there, "a.txt")
	archive := tarOf(t, tar.Header{Typeflag: tar.TypeReg, Name: "./a.txt"}, tar.Header{Typeflag: tar.TypeReg, Name: "./../evil"})
	r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, routes{
		"GET /v1/sandboxes/sbx_test1/files": ranged("x", archive),
	})})
	eq(t, "exit", r.Code, 1)
	contains(t, "stderr", r.Stderr, "isn't safe here")
	eqTree(t, treeOf(t, dir), map[string]string{})
	nothingStaged(t, r.Calls)
}

func TestMakesNoArchiveOfNoSmallFiles(t *testing.T) {
	dir, there := t.TempDir(), t.TempDir()
	large := noise(1, maxFile+1)
	_ = os.WriteFile(filepath.Join(there, "large.bin"), large, 0o644)
	r := run(t, []string{"scp", "-r", "sbx_test1:" + there, "got"}, opts{configDir: dir, routes: realMicrovm(t, nil)})
	eq(t, "exit", r.Code, 0)
	eqTree(t, treeOf(t, filepath.Join(dir, "got")), map[string]string{"large.bin": string(large)})
	for _, c := range r.Calls {
		if strings.HasPrefix(url.Values(c.Query).Get("path"), "/tmp/.kantel-") && c.Method == "GET" {
			t.Error("an archive was asked for")
		}
	}
	nothingStaged(t, r.Calls)
}

// BenchmarkRemoteWalkWithLatency measures walking a 3-level tree (1 root + 5 dirs + 25 subdirs = 31 ListFiles calls,
// 25 files) against a local stub with 20 ms per API call.
func BenchmarkRemoteWalkWithLatency(b *testing.B) {
	const callLatency = 20 * time.Millisecond
	tree := map[string][]map[string]any{}
	var top []map[string]any
	for i := range 5 {
		d1 := fmt.Sprintf("dir-%02d", i)
		p1 := "/workspace/app/" + d1
		top = append(top, map[string]any{"name": d1, "path": p1, "kind": "directory", "size": 0})
		var mid []map[string]any
		for j := range 5 {
			d2 := fmt.Sprintf("sub-%02d", j)
			p2 := p1 + "/" + d2
			mid = append(mid, map[string]any{"name": d2, "path": p2, "kind": "directory", "size": 0})
			tree[p2] = []map[string]any{
				{"name": "file.txt", "path": p2 + "/file.txt", "kind": "file", "size": 12},
			}
		}
		tree[p1] = mid
	}
	tree["/workspace/app"] = top

	var inFlight, maxInFlight atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cur := inFlight.Add(1)
		for prev := maxInFlight.Load(); cur > prev; prev = maxInFlight.Load() {
			if maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		defer inFlight.Add(-1)
		time.Sleep(callLatency)
		p := r.URL.Query().Get("path")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"path": p, "items": tree[p]})
	}))
	b.Cleanup(srv.Close)

	client := &api.Client{BaseURL: srv.URL, HTTP: srv.Client()}
	b.ResetTimer()
	for b.Loop() {
		files, err := remoteWalk(context.Background(), client, "sbx_bench", "/workspace/app")
		if err != nil {
			b.Fatal(err)
		}
		if len(files) != 25 {
			b.Fatalf("got %d files, want 25", len(files))
		}
	}
	b.ReportMetric(float64(maxInFlight.Load()), "max_inflight")
}

// Parallel remoteWalk stays within transferConcurrency, keeps sorted results, stops without writing anything locally
// if any nested listing is unsafe, handles a folder that disappears or shifts during pagination, and ignores cycles.
func TestRemoteWalkParallelBoundsSafetyAndChanges(t *testing.T) {
	t.Run("bounded concurrency and sorted output", func(t *testing.T) {
		var inFlight, maxInFlight atomic.Int32
		tree := map[string][]map[string]any{}
		var top []map[string]any
		var want []string
		for i := 11; i >= 0; i-- {
			d := fmt.Sprintf("d%02d", i)
			p := "/out/" + d
			top = append(top, map[string]any{"name": d, "path": p, "kind": "directory", "size": 0})
			tree[p] = []map[string]any{{"name": "f.txt", "path": p + "/f.txt", "kind": "file", "size": 3}}
			want = append(want, d+"/f.txt")
		}
		tree["/out"] = top
		slices.Sort(want)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			cur := inFlight.Add(1)
			for prev := maxInFlight.Load(); cur > prev; prev = maxInFlight.Load() {
				if maxInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			defer inFlight.Add(-1)
			time.Sleep(15 * time.Millisecond)
			p := r.URL.Query().Get("path")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"path": p, "items": tree[p]})
		}))
		t.Cleanup(srv.Close)

		got, err := remoteWalk(context.Background(), &api.Client{BaseURL: srv.URL, HTTP: srv.Client()}, "sbx_1", "/out")
		if err != nil {
			t.Fatal(err)
		}
		names := make([]string, len(got))
		for i, f := range got {
			names[i] = f.name
		}
		eq(t, "sorted names", strings.Join(names, ","), strings.Join(want, ","))
		if n := maxInFlight.Load(); n < 2 || n > transferConcurrency {
			t.Fatalf("max in-flight listings = %d, want between 2 and %d", n, transferConcurrency)
		}
	})

	t.Run("unsafe name in nested dir writes nothing locally", func(t *testing.T) {
		dir := t.TempDir()
		r := run(t, []string{"scp", "-r", "sbx_test1:/out", "got"}, opts{configDir: dir, routes: routes{
			"GET /v1/sandboxes/sbx_test1": func(call) any { return sandbox(nil) },
			"GET /v1/sandboxes/sbx_test1/files/list": func(c call) any {
				switch url.Values(c.Query).Get("path") {
				case "/":
					return map[string]any{"path": "/", "items": []any{map[string]any{"name": "out", "path": "/out", "kind": "directory", "size": 0}}}
				case "/out":
					return map[string]any{"path": "/out", "items": []any{
						map[string]any{"name": "good", "path": "/out/good", "kind": "directory", "size": 0},
						map[string]any{"name": "bad", "path": "/out/bad", "kind": "directory", "size": 0},
					}}
				case "/out/good":
					return map[string]any{"path": "/out/good", "items": []any{map[string]any{"name": "ok.txt", "path": "/out/good/ok.txt", "kind": "file", "size": 2}}}
				case "/out/bad":
					return map[string]any{"path": "/out/bad", "items": []any{map[string]any{"name": "../../evil.txt", "path": "/evil.txt", "kind": "file", "size": 2}}}
				}
				return kantelError(404, "not_found", "missing")
			},
			"GET /v1/sandboxes/sbx_test1/files": func(call) any {
				t.Error("downloaded a file before the listing was checked")
				return map[string]any{"path": "x", "content": "eA==", "encoding": "base64", "size": 1}
			},
		}})
		eq(t, "exit", r.Code, 1)
		contains(t, "stderr", r.Stderr, "which isn't safe here")
		if _, err := os.Stat(filepath.Join(dir, "got")); err == nil {
			t.Error("made got")
		}
	})

	t.Run("folder disappears mid-walk and pagination shift/cycle", func(t *testing.T) {
		// Disappeared subdir fails cleanly.
		dir := t.TempDir()
		r := run(t, []string{"scp", "-r", "sbx_test1:/out", "got"}, opts{configDir: dir, routes: routes{
			"GET /v1/sandboxes/sbx_test1": func(call) any { return sandbox(nil) },
			"GET /v1/sandboxes/sbx_test1/files/list": func(c call) any {
				switch url.Values(c.Query).Get("path") {
				case "/":
					return map[string]any{"path": "/", "items": []any{map[string]any{"name": "out", "path": "/out", "kind": "directory", "size": 0}}}
				case "/out":
					return map[string]any{"path": "/out", "items": []any{
						map[string]any{"name": "gone", "path": "/out/gone", "kind": "directory", "size": 0},
					}}
				default:
					return kantelError(404, "not_found", "removed")
				}
			},
		}})
		eq(t, "exit", r.Code, 1)

		// Pagination returning a duplicate file and a cycle back to root terminates without duplicating files.
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			p := r.URL.Query().Get("path")
			cur := r.URL.Query().Get("cursor")
			w.Header().Set("Content-Type", "application/json")
			if p == "/out" && cur == "" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"path":       "/out",
					"nextCursor": "p2",
					"items": []map[string]any{
						{"name": "a.txt", "path": "/out/a.txt", "kind": "file", "size": 2},
						{"name": "loop", "path": "/out", "kind": "directory", "size": 0},
					},
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"path": "/out",
				"items": []map[string]any{
					{"name": "a.txt", "path": "/out/a.txt", "kind": "file", "size": 2},
					{"name": "b.txt", "path": "/out/b.txt", "kind": "file", "size": 2},
				},
			})
		}))
		t.Cleanup(srv.Close)
		got, err := remoteWalk(context.Background(), &api.Client{BaseURL: srv.URL, HTTP: srv.Client()}, "sbx_1", "/out")
		if err != nil {
			t.Fatal(err)
		}
		if len(got) != 2 || got[0].name != "a.txt" || got[1].name != "b.txt" {
			t.Fatalf("got %+v, want [a.txt b.txt]", got)
		}
	})
}

// A tree of large files uploaded file by file remembers when signed URLs and raw parts are unsupported, so later files
// skip both probes instead of sending another upload-url call and 1 MiB first part each.
func TestUploadTreeSharesUnsupportedProbesAcrossLargeFiles(t *testing.T) {
	dir := t.TempDir()
	const fileCount = 14
	var names []string
	content := bytes.Repeat([]byte("a"), maxFile+1024)
	for i := range fileCount {
		name := fmt.Sprintf("f%02d.bin", i)
		if err := os.WriteFile(filepath.Join(dir, name), content, 0o644); err != nil {
			t.Fatal(err)
		}
		names = append(names, name)
	}
	var signedCalls, partCalls atomic.Int64
	f := newFake(t, routes{
		"POST /v1/sandboxes/sbx_1/files/upload-url": func(call) any {
			signedCalls.Add(1)
			return kantelError(501, "not_supported", "no signed urls")
		},
		"PUT /v1/sandboxes/sbx_1/files/parts": func(call) any {
			partCalls.Add(1)
			return kantelError(501, "not_supported", "no raw parts")
		},
		"PUT /v1/sandboxes/sbx_1/files": func(c call) any {
			return map[string]any{"path": bodyOf(c).Path, "size": len(decoded(bodyOf(c)))}
		},
		"POST /v1/sandboxes/sbx_1/commands": func(call) any {
			return command(nil)
		},
	})
	client := &api.Client{BaseURL: f.server.URL + "/v1", HTTP: f.server.Client(), RetryDelays: []time.Duration{}}
	done, _, err := uploadTree(context.Background(), client, "sbx_1", dir, names, "/work", nil)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "files", done.Files, fileCount)
	if n := signedCalls.Load(); n < 1 || n > transferConcurrency {
		t.Fatalf("signed URL probes = %d, want between 1 and %d (of %d files)", n, transferConcurrency, fileCount)
	}
	if n := partCalls.Load(); n < 1 || n > transferConcurrency {
		t.Fatalf("raw part probes = %d, want between 1 and %d (of %d files)", n, transferConcurrency, fileCount)
	}
}

// A transient signed-URL failure (such as a proxy 413 on one file) doesn't stop later files from using signed URLs.
func TestUploadTreeKeepsTryingSignedURLsAfterTransientPutFailure(t *testing.T) {
	dir := t.TempDir()
	content := bytes.Repeat([]byte("b"), maxFile+1024)
	names := []string{"first.bin", "second.bin"}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(dir, name), content, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	var signedCalls, streamed atomic.Int64
	f := newFake(t, routes{
		"POST /v1/sandboxes/sbx_1/files/upload-url": func(c call) any {
			signedCalls.Add(1)
			p := c.Body["path"].(string)
			return map[string]any{"url": "/v1/file-urls/" + filepath.Base(p), "path": p}
		},
		"PUT /v1/file-urls/first.bin": func(call) any {
			return reply{Status: 413, Text: "too large for proxy"}
		},
		"PUT /v1/file-urls/second.bin": func(c call) any {
			streamed.Add(1)
			return map[string]any{"path": "/work/second.bin", "size": len(c.Raw)}
		},
		"PUT /v1/sandboxes/sbx_1/files/parts": func(c call) any {
			return map[string]any{"path": "x", "upload": "u", "offset": 0, "size": len(c.Raw)}
		},
		"POST /v1/sandboxes/sbx_1/files/parts/complete": func(c call) any {
			return map[string]any{"name": "first.bin", "path": "/work/first.bin", "kind": "file", "size": c.Body["size"]}
		},
	})
	client := &api.Client{BaseURL: f.server.URL + "/v1", HTTP: f.server.Client(), RetryDelays: []time.Duration{}}
	done, _, err := uploadTree(context.Background(), client, "sbx_1", dir, names, "/work", nil)
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "files", done.Files, 2)
	eq(t, "signed calls", signedCalls.Load(), int64(2))
	eq(t, "streamed", streamed.Load(), int64(1))
}

// A tree of large files downloaded file by file remembers when signed URLs are unsupported, so later files skip the
// download-url probe and go straight to ranged reads.
func TestDownloadTreeSharesUnsupportedSignedURLProbeAcrossLargeFiles(t *testing.T) {
	const fileCount = 14
	content := bytes.Repeat([]byte("d"), maxFile+1024)
	var items []map[string]any
	for i := range fileCount {
		name := fmt.Sprintf("f%02d.bin", i)
		items = append(items, map[string]any{
			"name": name, "path": "/work/" + name, "kind": "file", "size": len(content),
		})
	}
	var signedCalls atomic.Int64
	f := newFake(t, routes{
		"GET /v1/sandboxes/sbx_1": func(call) any {
			return sandbox(nil)
		},
		"GET /v1/sandboxes/sbx_1/files/list": func(call) any {
			return map[string]any{"path": "/work", "items": items}
		},
		"POST /v1/sandboxes/sbx_1/files/download-url": func(call) any {
			signedCalls.Add(1)
			return kantelError(501, "not_supported", "no signed urls")
		},
		"GET /v1/sandboxes/sbx_1/files": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			length, _ := strconv.Atoi(url.Values(c.Query).Get("length"))
			end := min(offset+length, len(content))
			return map[string]any{
				"path":     url.Values(c.Query).Get("path"),
				"size":     len(content),
				"offset":   offset,
				"encoding": "base64",
				"content":  base64.StdEncoding.EncodeToString(content[offset:end]),
			}
		},
	})
	target := t.TempDir()
	client := &api.Client{BaseURL: f.server.URL + "/v1", HTTP: f.server.Client(), RetryDelays: []time.Duration{}}
	done, err := downloadTree(context.Background(), client, "sbx_1", "/work", target, nil, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "files", done.Files, fileCount)
	if n := signedCalls.Load(); n < 1 || n > transferConcurrency {
		t.Fatalf("signed URL probes = %d, want between 1 and %d (of %d files)", n, transferConcurrency, fileCount)
	}
	for i := range fileCount {
		got, err := os.ReadFile(filepath.Join(target, fmt.Sprintf("f%02d.bin", i)))
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(got, content) {
			t.Fatalf("f%02d.bin content mismatch: got %d bytes", i, len(got))
		}
	}
}

// A transient signed-URL GET failure on one file doesn't stop later files from streaming via signed URLs.
func TestDownloadTreeKeepsTryingSignedURLsAfterTransientGetFailure(t *testing.T) {
	content := bytes.Repeat([]byte("e"), maxFile+1024)
	items := []map[string]any{
		{"name": "first.bin", "path": "/work/first.bin", "kind": "file", "size": len(content)},
		{"name": "second.bin", "path": "/work/second.bin", "kind": "file", "size": len(content)},
	}
	var signedCalls, streamed atomic.Int64
	f := newFake(t, routes{
		"GET /v1/sandboxes/sbx_1": func(call) any {
			return sandbox(nil)
		},
		"GET /v1/sandboxes/sbx_1/files/list": func(call) any {
			return map[string]any{"path": "/work", "items": items}
		},
		"POST /v1/sandboxes/sbx_1/files/download-url": func(c call) any {
			signedCalls.Add(1)
			p := c.Body["path"].(string)
			return map[string]any{"url": "/v1/file-urls/" + filepath.Base(p), "path": p}
		},
		"GET /v1/file-urls/first.bin": func(call) any {
			return reply{Status: 502, Text: "bad gateway"}
		},
		"GET /v1/file-urls/second.bin": func(call) any {
			streamed.Add(1)
			return reply{Status: 200, Text: string(content)}
		},
		"GET /v1/sandboxes/sbx_1/files": func(c call) any {
			offset, _ := strconv.Atoi(url.Values(c.Query).Get("offset"))
			length, _ := strconv.Atoi(url.Values(c.Query).Get("length"))
			end := min(offset+length, len(content))
			return map[string]any{
				"path":     url.Values(c.Query).Get("path"),
				"size":     len(content),
				"offset":   offset,
				"encoding": "base64",
				"content":  base64.StdEncoding.EncodeToString(content[offset:end]),
			}
		},
	})
	target := t.TempDir()
	client := &api.Client{BaseURL: f.server.URL + "/v1", HTTP: f.server.Client(), RetryDelays: []time.Duration{}}
	done, err := downloadTree(context.Background(), client, "sbx_1", "/work", target, nil, func(string) {})
	if err != nil {
		t.Fatal(err)
	}
	eq(t, "files", done.Files, 2)
	eq(t, "signed calls", signedCalls.Load(), int64(2))
	eq(t, "streamed", streamed.Load(), int64(1))
}
