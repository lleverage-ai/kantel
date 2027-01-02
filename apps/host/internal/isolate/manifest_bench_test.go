package isolate

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

func benchManager(b *testing.B, files int) *Manager {
	b.Helper()
	root := b.TempDir()
	m := &Manager{
		cfg:       Config{Root: root, AutoSnapshots: 5},
		log:       slog.New(slog.NewTextHandler(io.Discard, nil)),
		sandboxes: map[string]*sandbox{},
		runtimes:  map[string]*runtime{},
	}
	dir := filepath.Join(root, "sandboxes", "iso_1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		b.Fatal(err)
	}
	man := Manifest{"src": {Kind: "dir"}}
	sha, err := m.putBlob("acct", []byte("hello\n"))
	if err != nil {
		b.Fatal(err)
	}
	for i := range files {
		man[fmt.Sprintf("src/file_%04d.txt", i)] = Entry{Kind: "file", SHA: sha, Size: 6, Mode: 0o644}
	}
	if err := writeJSONFile(filepath.Join(dir, "manifest.json"), man); err != nil {
		b.Fatal(err)
	}
	m.sandboxes["iso_1"] = &sandbox{dir: dir, meta: meta{ID: "iso_1", Owner: "acct", State: proto.StateRunning}}
	rawMan, err := json.Marshal(map[string]any{"exitCode": 0, "stdout": "ok\n", "manifest": man})
	if err != nil {
		b.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		w.Header().Set("content-type", "application/json")
		_, _ = w.Write(rawMan)
	}))
	b.Cleanup(srv.Close)
	m.runtimes["acct"] = &runtime{
		done: make(chan struct{}),
		client: &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "tcp", srv.Listener.Addr().String())
		}}},
	}
	return m
}

func BenchmarkExecUnchanged(b *testing.B) {
	for _, n := range []int{50, 500} {
		b.Run(fmt.Sprintf("%d_files", n), func(b *testing.B) {
			m := benchManager(b, n)
			ctx := b.Context()
			b.ReportAllocs()
			b.ResetTimer()
			for b.Loop() {
				if _, err := m.Exec(ctx, proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func BenchmarkReadFile(b *testing.B) {
	for _, n := range []int{50, 500} {
		b.Run(fmt.Sprintf("%d_files", n), func(b *testing.B) {
			m := benchManager(b, n)
			ctx := b.Context()
			b.ReportAllocs()
			b.ResetTimer()
			for b.Loop() {
				if _, err := m.ReadFile(ctx, proto.FileParams{SandboxID: "iso_1", Path: "/workspace/src/file_0000.txt"}); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// BenchmarkFrozenWorkspace is what an upgrade to another host asks of an isolate it holds still, eight calls at once:
// every directory listed (5,000 files of 1 KiB in 500 directories), then every file read.
func BenchmarkFrozenWorkspace(b *testing.B) {
	for _, state := range []string{proto.StateRunning, proto.StateStopped} {
		m := benchManager(b, 0)
		man := Manifest{}
		dirs, files := []string{""}, []string{}
		for d := range 500 {
			dir := fmt.Sprintf("d%03d", d)
			man[dir] = Entry{Kind: "dir"}
			dirs = append(dirs, dir)
			for f := range 10 {
				sha, err := m.putBlob("acct", bytes.Repeat(fmt.Appendf(nil, "%08d", d*10+f), 128))
				if err != nil {
					b.Fatal(err)
				}
				files = append(files, fmt.Sprintf("%s/f%d", dir, f))
				man[files[len(files)-1]] = Entry{Kind: "file", SHA: sha, Size: 1024, Mode: 0o644}
			}
		}
		s := m.sandboxes["iso_1"]
		s.meta.State = state
		if err := writeJSONFile(filepath.Join(s.dir, "manifest.json"), man); err != nil {
			b.Fatal(err)
		}
		if err := m.Freeze("iso_1", "upg_1", 0); err != nil {
			b.Fatal(err)
		}
		each := func(paths []string, call func(proto.FileParams) error) {
			var g sync.WaitGroup
			next := make(chan string)
			for range 8 {
				g.Go(func() {
					for p := range next {
						if err := call(proto.FileParams{SandboxID: "iso_1", Path: "/workspace/" + p}); err != nil {
							b.Error(err)
						}
					}
				})
			}
			for _, p := range paths {
				next <- p
			}
			close(next)
			g.Wait()
		}
		b.Run(state+"/list", func(b *testing.B) {
			for b.Loop() {
				each(dirs, func(p proto.FileParams) error { _, err := m.ListFiles(b.Context(), p); return err })
			}
		})
		b.Run(state+"/read", func(b *testing.B) {
			for b.Loop() {
				each(files, func(p proto.FileParams) error { _, err := m.ReadFile(b.Context(), p); return err })
			}
		})
	}
}

// BenchmarkExecWritesFiles is a command that writes n files of 2 KB, none written before.
func BenchmarkExecWritesFiles(b *testing.B) {
	for _, n := range []int{1, 1000} {
		b.Run(fmt.Sprintf("%d_files", n), func(b *testing.B) {
			m := benchManager(b, 50)
			command := 0
			m.runtimes["acct"].client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
				_, _ = io.Copy(io.Discard, r.Body)
				command++
				man := Manifest{}
				for i := range n {
					body := bytes.Repeat(fmt.Appendf(nil, "%08d %08d\n", command, i), 2048/18)
					sha, err := m.putBlob("acct", body)
					if err != nil {
						return nil, err
					}
					man[fmt.Sprintf("f%d", i)] = Entry{Kind: "file", SHA: sha, Size: int64(len(body))}
				}
				raw, err := json.Marshal(map[string]any{"manifest": man})
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(raw))}, err
			})
			b.ResetTimer()
			for b.Loop() {
				if _, err := m.Exec(b.Context(), proto.ExecParams{SandboxID: "iso_1", Command: "write"}, nil); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// BenchmarkLargeWorkspaceMutations measures the host-side cost of mutating 1 path in a 5,000-file sandbox and
// immediately running the next /exec (N-F1 + N-F8): encoding manifest.json, keeping the encoded bytes for the next
// /exec, and inspecting only the changed path in newBlobs and manifest diffing.
func BenchmarkLargeWorkspaceMutations(b *testing.B) {
	const totalFiles = 5000

	b.Run("exec_mutate_then_exec_5000", func(b *testing.B) {
		m := benchManager(b, totalFiles)
		s := m.sandboxes["iso_1"]
		baseMan, err := s.manifest()
		if err != nil {
			b.Fatal(err)
		}
		shaA, err := m.putBlob("acct", []byte("version-a"))
		if err != nil {
			b.Fatal(err)
		}
		shaB, err := m.putBlob("acct", []byte("version-b"))
		if err != nil {
			b.Fatal(err)
		}
		// Pre-encode the two alternating runtime answers so the benchmark measures host Exec work, not stub JSON marshalling.
		manA := make(Manifest, len(baseMan)+1)
		manB := make(Manifest, len(baseMan)+1)
		for k, v := range baseMan {
			manA[k] = v
			manB[k] = v
		}
		manA["mutated.txt"] = Entry{Kind: "file", SHA: shaA, Size: 9, Mode: 0o644}
		manB["mutated.txt"] = Entry{Kind: "file", SHA: shaB, Size: 9, Mode: 0o644}
		replyMutA, err := json.Marshal(map[string]any{"exitCode": 0, "stdout": "", "manifest": manA, "changed": []string{"mutated.txt"}})
		if err != nil {
			b.Fatal(err)
		}
		replyMutB, err := json.Marshal(map[string]any{"exitCode": 0, "stdout": "", "manifest": manB, "changed": []string{"mutated.txt"}})
		if err != nil {
			b.Fatal(err)
		}
		replyUnchanged := []byte(`{"exitCode":0,"stdout":"","changed":[]}`)

		step := 0
		m.runtimes["acct"].client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
			_, _ = io.Copy(io.Discard, r.Body)
			step++
			var body []byte
			switch step % 4 {
			case 1:
				body = replyMutA
			case 3:
				body = replyMutB
			default:
				body = replyUnchanged
			}
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(body))}, nil
		})
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			// 1. Mutating command (updates 1 of 5,000 files).
			if _, err := m.Exec(b.Context(), proto.ExecParams{SandboxID: "iso_1", Command: "write"}, nil); err != nil {
				b.Fatal(err)
			}
			// 2. Follow-up unchanged command (sends the manifest just written).
			if _, err := m.Exec(b.Context(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
				b.Fatal(err)
			}
		}
	})

	b.Run("writefile_then_exec_5000", func(b *testing.B) {
		m := benchManager(b, totalFiles)
		replyUnchanged := []byte(`{"exitCode":0,"stdout":"","changed":[]}`)
		m.runtimes["acct"].client.Transport = roundTrip(func(r *http.Request) (*http.Response, error) {
			_, _ = io.Copy(io.Discard, r.Body)
			return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(bytes.NewReader(replyUnchanged))}, nil
		})
		payload := []byte("hello from WriteFile")
		b.ReportAllocs()
		b.ResetTimer()
		for b.Loop() {
			if err := m.WriteFile(b.Context(), proto.FileParams{SandboxID: "iso_1", Path: "/workspace/mutated.txt"}, payload); err != nil {
				b.Fatal(err)
			}
			if _, err := m.Exec(b.Context(), proto.ExecParams{SandboxID: "iso_1", Command: "true"}, nil); err != nil {
				b.Fatal(err)
			}
		}
	})
}

// BenchmarkWriteFileIfAbsentRefused measures a refused create-only write (`IfAbsent: true`) of unique payloads to an
// existing path (N-F4): before pre-checking under `s.exec.Lock()`, each refusal hashed, wrote and fsynced an
// unreferenced blob.
func BenchmarkWriteFileIfAbsentRefused(b *testing.B) {
	for _, size := range []int{64 << 10, 1 << 20} {
		b.Run(fmt.Sprintf("%dB", size), func(b *testing.B) {
			m := benchManager(b, 50)
			body := bytes.Repeat([]byte("a"), size)
			step := 0
			b.ReportAllocs()
			b.ResetTimer()
			for b.Loop() {
				step++
				copy(body, fmt.Sprintf("%016d", step))
				err := m.WriteFile(b.Context(), proto.FileParams{
					SandboxID: "iso_1",
					Path:      "/workspace/src/file_0000.txt",
					IfAbsent:  true,
				}, body)
				var refusal *proto.Error
				if !errors.As(err, &refusal) || refusal.Code != proto.ErrExists {
					b.Fatalf("expected ErrExists, got %v", err)
				}
			}
		})
	}
}

// BenchmarkColdManifestRaw measures loading a cold 5,000-file manifest from disk for the first `/exec` after a restart
// or resume (N-F5): both compact JSON written by `writeManifestFile` and indented JSON from an older host.
func BenchmarkColdManifestRaw(b *testing.B) {
	const totalFiles = 5000
	for _, format := range []string{"compact", "indented"} {
		b.Run(format+"_5000", func(b *testing.B) {
			m := benchManager(b, totalFiles)
			s := m.sandboxes["iso_1"]
			man, err := s.manifest()
			if err != nil {
				b.Fatal(err)
			}
			manPath := filepath.Join(s.dir, "manifest.json")
			if format == "compact" {
				if _, err := writeManifestFile(manPath, man); err != nil {
					b.Fatal(err)
				}
			} else {
				if err := writeJSONFile(manPath, man); err != nil {
					b.Fatal(err)
				}
			}
			b.ReportAllocs()
			b.ResetTimer()
			for b.Loop() {
				s.mu.Lock()
				s.dropManifest()
				_, _, err := s.manifestRaw()
				s.mu.Unlock()
				if err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// BenchmarkStore is a file of 64 MiB, and one of 2 KB, put in the store and read from it: what of it the host holds in
// memory is its bytes allocated.
func BenchmarkStore(b *testing.B) {
	for _, size := range []int{2 << 10, 64 << 20} {
		m, account := benchManager(b, 1), "acct"
		r := &runtime{}
		r.account.Store(&account)
		l, err := m.listen(r, "unix", filepath.Join(b.TempDir(), "s"))
		if err != nil {
			b.Fatal(err)
		}
		b.Cleanup(func() { l.Close() })
		go m.serveStore(r, l)
		client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			var d net.Dialer
			return d.DialContext(ctx, "unix", l.Addr().String())
		}}}
		body, put := bytes.Repeat([]byte("x"), size), 0
		b.Run(fmt.Sprintf("put_%d", size), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				put++
				copy(body, fmt.Sprintf("%020d", put))
				req, _ := http.NewRequestWithContext(b.Context(), http.MethodPut, "http://store/blobs", bytes.NewReader(body))
				res, err := client.Do(req)
				if err != nil || res.StatusCode != http.StatusOK {
					b.Fatal(res, err)
				}
				_, _ = io.Copy(io.Discard, res.Body)
				res.Body.Close()
			}
		})
		sha, err := m.putBlob(account, body)
		if err != nil {
			b.Fatal(err)
		}
		b.Run(fmt.Sprintf("get_%d", size), func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				res, err := client.Get("http://store/blobs/" + sha)
				if err != nil {
					b.Fatal(err)
				}
				if n, err := io.Copy(io.Discard, res.Body); err != nil || n != int64(size) {
					b.Fatal(n, err)
				}
				res.Body.Close()
			}
		})
	}
}
