package kantel

// Copying files between this computer and a sandbox for kantel scp and kantel push, over the files API only (no SSH,
// so it works on isolates as well as microVMs). The API reads and writes at most 1 MiB a call. A larger file comes
// down in one stream from a signed URL, or in 1 MiB ranged reads, and is at its path here only once whole. It goes up
// read from disk as it is sent: in one stream to a signed URL, or in raw parts (files/parts) checked by their SHA-256 on
// the way in, or where those aren't taken, in 768 KiB base64 parts that one command joins, which needs a shell. A
// directory is copied file by file, a few at a time, to and from an isolate; to a microVM it goes as one gzipped tar, but
// for a few small files, which go one by one too, and from one its files of up to 1 MiB come as one.

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"syscall"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

const (
	// maxFile is the most the files API takes or gives in one call.
	maxFile = 1024 * 1024
	// maxBody is the longest request body the API reads, in JSON: text longer than it is refused however it is sent.
	maxBody = 2 * 1024 * 1024
	// partSize is a part of a larger file: 768 KiB, which is 1 MiB in base64.
	partSize = 768 * 1024
	// downloadPart is a part of a larger file coming down through a command, from a control plane before ranged
	// reads: 512 KiB, whose base64 fits well inside a command's 1 MiB of output.
	downloadPart = 512 * 1024
	// transferConcurrency is how many files go at once, and how many parts of one are read at once.
	transferConcurrency = 6
	// listPage is how many of a directory's entries are asked for at once: the most the API gives.
	listPage = 500
)

// remoteSpec is a sandbox and a path in it, as scp names one: sbx_123:/home/user/x.
type remoteSpec struct{ SandboxID, Path string }

var remoteSpecPattern = regexp.MustCompile(`^([A-Za-z][\w-]*):(.*)$`)

// parseRemote is `sbx_123:/home/user/x` as its sandbox and path; false for a local path.
func parseRemote(spec string) (remoteSpec, bool) {
	m := remoteSpecPattern.FindStringSubmatch(spec)
	// `C:\…` is a Windows drive, not a sandbox.
	if m == nil || len(m[1]) == 1 {
		return remoteSpec{}, false
	}
	return remoteSpec{SandboxID: m[1], Path: m[2]}, true
}

// remotePath is a sandbox path as the API takes it: `~/x` and `x` are under the sandbox user's home, as is an empty
// path.
func remotePath(p string) string {
	if p == "" || p == "~" {
		return ""
	}
	return strings.TrimPrefix(p, "~/")
}

// The sandbox user's home, which relative paths are under, in a microVM and in an isolate.
const (
	microvmHome = "/home/user"
	isolateHome = "/workspace"
)

// homeOf is the home of a sandbox's user.
func homeOf(sandbox *api.Sandbox) string {
	if sandbox.Type == api.SandboxTypeMicrovm {
		return microvmHome
	}
	return isolateHome
}

// underHome is a sandbox path as the files API resolves it: under home unless absolute, then cleaned as text. A command
// given this one never walks a .. through a link to somewhere the files API, which drops it first, wouldn't.
func underHome(home, p string) string {
	if strings.HasPrefix(p, "/") {
		return path.Clean(p)
	}
	return path.Join(home, p)
}

// orHome is a sandbox path for a call that defaults to the home when it has none.
func orHome(p string) *string {
	if p == "" {
		return nil
	}
	return &p
}

// remoteJoin joins a sandbox path and a relative local one, with /.
func remoteJoin(base, rel string) string {
	rel = filepath.ToSlash(rel)
	if base == "" {
		return rel
	}
	return path.Join(base, rel)
}

// shellPath is a path in the sandbox as a shell names it, relative ones under the home.
func shellPath(p string) string {
	if strings.HasPrefix(p, "/") {
		return ShellQuote(p)
	}
	return `"$HOME"/` + ShellQuote(p)
}

// shellPaths is paths as shellPath names each, with a space between.
func shellPaths(paths []string) string {
	named := make([]string, len(paths))
	for i, p := range paths {
		named[i] = shellPath(p)
	}
	return strings.Join(named, " ")
}

// resolvePath is p made absolute against dir, and cleaned, as Node's path.resolve(dir, p).
func resolvePath(dir, p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	return filepath.Join(dir, p)
}

// baseName is the last part of a path as Node's path.basename names it: "" for the root.
func baseName(p string) string {
	p = strings.TrimRight(p, "/"+string(filepath.Separator))
	if p == "" {
		return ""
	}
	return filepath.Base(p)
}

// isDirectory says whether p is a directory here, following links.
func isDirectory(p string) bool {
	info, err := os.Stat(p)
	return err == nil && info.IsDir()
}

// randomID is 12 hex digits.
func randomID() string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// runIn runs a command in the sandbox and answers its stdout, or a failure with its stderr.
func runIn(ctx context.Context, client *api.Client, sandboxID, command string, timeoutMs int64) (string, error) {
	result, err := client.RunCommand(ctx, sandboxID, api.RunCommandBody{Command: command, TimeoutMs: &timeoutMs})
	if err != nil {
		return "", err
	}
	return result.Stdout, commandFailure(sandboxID, result)
}

// commandFailure is why a command run in the sandbox didn't exit 0, with its stderr; nil when it did.
func commandFailure(sandboxID string, result *api.Command) error {
	if result.State == api.CommandStateExited && result.ExitCode != nil && *result.ExitCode == 0 {
		return nil
	}
	why := strings.TrimSpace(result.Stderr)
	if why == "" {
		why = "it ended " + string(result.State)
		if result.ExitCode != nil {
			why += fmt.Sprintf(" %d", *result.ExitCode)
		}
	}
	return cli.Fail("a command in " + sandboxID + " failed: " + why)
}

// placeIn runs a command that puts what was uploaded in its place. Cancelling a request doesn't stop its command, so one
// that has begun is waited for, Ctrl+C or not, and nothing is taken away from under it: ended is true only when it was
// never sent, or its own record says it has ended. Any failure to have that, a refusal too, may be of a request sent
// again after the first had started it.
func placeIn(ctx context.Context, client *api.Client, sandboxID, command string, timeoutMs int64) (ended bool, err error) {
	if err := ctx.Err(); err != nil {
		return true, err
	}
	result, err := client.RunCommand(context.WithoutCancel(ctx), sandboxID, api.RunCommandBody{Command: command, TimeoutMs: &timeoutMs})
	if err != nil {
		return false, err
	}
	if result.State != api.CommandStateExited && result.State != api.CommandStateTimedOut {
		return false, cli.Fail(fmt.Sprintf("the command putting what was sent in place in %s is %s, and may not have finished", sandboxID, result.State))
	}
	return true, commandFailure(sandboxID, result)
}

// writePart writes a part of something in a file of its own, which a clean-up takes away when the whole isn't sent.
// Cancelling a request doesn't stop a write Kantel has begun, which could then land after that clean-up: a part under way
// is waited for, and once ctx is cancelled no other starts.
func writePart(ctx context.Context, client *api.Client, sandboxID, path string, part []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	_, err := client.WriteFile(context.WithoutCancel(ctx), sandboxID, api.WriteFileBody{
		Path: path, Content: base64.StdEncoding.EncodeToString(part), Encoding: api.Ptr(api.FileEncodingBase64),
	})
	return err
}

// untilStopped does work that may wait on this computer for as long as it likes, such as on a pipe nobody reads, which a
// context doesn't end: once ctx is cancelled it is waited for no more, and ends with kantel.
func untilStopped[T any](ctx context.Context, work func() (T, error)) (T, error) {
	type result struct {
		value T
		err   error
	}
	done := make(chan result, 1)
	go func() {
		value, err := work()
		done <- result{value, err}
	}()
	select {
	case r := <-done:
		return r.value, r.err
	case <-ctx.Done():
		var none T
		return none, ctx.Err()
	}
}

// interruptible is a command that copies files, all of which the first Ctrl+C or termination signal ends: its context
// is cancelled, and what it was part way through sending or reading, here or in the sandbox, is taken away before kantel
// exits. What has begun to be put in place, here or there, is finished rather than left half done. It exits 130 either
// way, so a script stops too. A second signal ends kantel at once.
func interruptible(run func(c *cli.Context) error) func(c *cli.Context) error {
	return func(c *cli.Context) error {
		whole := c.Ctx
		running, stop := context.WithCancel(whole)
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
		listening := make(chan struct{})
		defer func() { stop(); <-listening }()
		go func() {
			defer close(listening)
			defer signal.Stop(signals)
			select {
			case <-signals:
				c.Note("kantel: stopping. Press Ctrl+C again to stop without clearing up")
				stop()
			case <-running.Done():
			}
		}()
		c.Ctx = running
		defer func() { c.Ctx = whole }()
		err := run(c)
		if running.Err() != nil && whole.Err() == nil {
			return cli.ExitCode(130)
		}
		return err
	}
}

// spooled is a source's content in a private temporary file, whose parts can be read at any offset.
type spooled struct {
	*os.File
	size int64
}

func (s *spooled) discard() {
	_ = s.Close()
	_ = os.Remove(s.Name())
}

// spool keeps what fill writes in a temporary file in dir ("" for the usual place) that only its owner can read.
func spool(ctx context.Context, dir string, fill func(io.Writer) (int64, error)) (*spooled, error) {
	f, err := os.CreateTemp(dir, ".kantel-*")
	if err != nil {
		return nil, err
	}
	s := &spooled{File: f}
	// Gone from its folder at once where an open file can be, so nothing is left however kantel ends.
	_ = os.Remove(f.Name())
	s.size, err = untilStopped(ctx, func() (int64, error) { return fill(f) })
	if err != nil {
		s.discard()
		return nil, err
	}
	return s, nil
}

// copied is how much went.
type copied struct {
	Files int   `json:"files"`
	Bytes int64 `json:"bytes"`
}

// eachLimited runs work on each item, limit at a time, in order of starting; after one fails no more start, and it
// answers the first failure once those under way have ended.
func eachLimited[T any](items []T, limit int, work func(T) error) error {
	var mu sync.Mutex
	var failure error
	next := 0
	take := func() (T, bool) {
		mu.Lock()
		defer mu.Unlock()
		var zero T
		if failure != nil || next >= len(items) {
			return zero, false
		}
		item := items[next]
		next++
		return item, true
	}
	var wg sync.WaitGroup
	for range min(limit, len(items)) {
		wg.Go(func() {
			for {
				item, ok := take()
				if !ok {
					return
				}
				if err := work(item); err != nil {
					mu.Lock()
					if failure == nil {
						failure = err
					}
					mu.Unlock()
				}
			}
		})
	}
	wg.Wait()
	return failure
}

// remoteIsDirectory says whether p in the sandbox is a directory.
func remoteIsDirectory(ctx context.Context, client *api.Client, sandboxID, p string) (bool, error) {
	entry, err := remoteEntry(ctx, client, sandboxID, p)
	return entry.Kind == api.FileEntryKindDirectory, err
}

// cursorAt is a listing's cursor for the page that starts at name, if there is such a file. A cursor says which name its
// page follows (packages/compute/src/file-pages.ts), there or not: here the last one before name that could be, a name
// being at most 255 bytes.
func cursorAt(name string) string {
	before := []byte(name)
	before[len(before)-1]--
	for len(before) < 255 {
		before = append(before, 0xff)
	}
	return "n." + base64.RawURLEncoding.EncodeToString(before)
}

// remoteEntry is what is at p in the sandbox, as its parent's listing has it; empty where nothing is.
func remoteEntry(ctx context.Context, client *api.Client, sandboxID, p string) (api.FileEntry, error) {
	if p == "" || p == "/" || p == "~" {
		return api.FileEntry{Kind: api.FileEntryKindDirectory}, nil
	}
	trimmed := strings.TrimRight(p, "/")
	parent, name := path.Dir(trimmed), path.Base(trimmed)
	// That entry alone. A Kantel from before such cursors refuses it, and is asked for all of them.
	query := &api.ListFilesQuery{Limit: api.Ptr(int64(1)), Cursor: api.Ptr(cursorAt(name))}
	alone := true
	if parent != "." {
		query.Path = &parent
	}
	for {
		page, err := client.ListFiles(ctx, sandboxID, query)
		if err != nil {
			var apiErr *api.Error
			if errors.As(err, &apiErr) && apiErr.Code == "not_found" {
				return api.FileEntry{}, nil
			}
			if alone && errors.As(err, &apiErr) && apiErr.Code == "invalid" {
				alone = false
				query.Limit, query.Cursor = api.Ptr(int64(listPage)), nil
				continue
			}
			return api.FileEntry{}, err
		}
		for _, item := range page.Items {
			if item.Name == name {
				return item, nil
			}
		}
		if alone || page.NextCursor == nil {
			return api.FileEntry{}, nil
		}
		query.Cursor = page.NextCursor
	}
}

// randomSuffix is eight hex digits, for names of one operation's own.
func randomSuffix() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}
