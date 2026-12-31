package kantel

// Copying files between this computer and a sandbox for kantel scp and kantel push, over the files API only (no SSH,
// so it works on isolates as well as microVMs). The API reads and writes at most 1 MiB a call. A larger file comes
// down in one stream from a signed URL, or in 1 MiB ranged reads, and is at its path here only once whole. It goes up
// read from disk as it is sent, in raw parts (files/parts) checked by their SHA-256 on the way in, or where those
// aren't taken, in 768 KiB base64 parts that one command joins, which needs a shell. A directory is copied file by
// file, a few at a time, to and from an isolate; to a microVM it goes as one gzipped tar, and from one its files of up to
// 1 MiB come as one.

import (
	"archive/tar"
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

const (
	// maxFile is the most the files API takes or gives in one call.
	maxFile = 1024 * 1024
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

// textOf is content as text when it is UTF-8 with no NUL.
func textOf(content []byte) (string, bool) {
	if bytes.IndexByte(content, 0) >= 0 || !utf8.Valid(content) {
		return "", false
	}
	return string(content), true
}

// writeBody is a file's write: as text where it is, else base64.
func writeBody(p string, content []byte, mode string) api.WriteFileBody {
	body := api.WriteFileBody{Path: p}
	if text, ok := textOf(content); ok {
		body.Content, body.Encoding = text, api.Ptr(api.FileEncodingUtf8)
	} else {
		body.Content, body.Encoding = base64.StdEncoding.EncodeToString(content), api.Ptr(api.FileEncodingBase64)
	}
	if mode != "" {
		body.Mode = &mode
	}
	return body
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

// rawPartSize is a part of a file written in parts (files/parts): raw bytes, at most 64 MiB a part. The first is
// firstRawPartSize, which says whether parts are taken at all: small enough for a self-hosted gateway from before them,
// which reads a body it doesn't stream whole, up to 4 MiB, before it answers the route unknown.
const (
	rawPartSize      = 16 * 1024 * 1024
	firstRawPartSize = 1024 * 1024
	// archivePartSize is a part of an archive made as it is sent, each held in memory until it has arrived.
	archivePartSize = 8 * 1024 * 1024
)

// errPartsUnsupported is putParts' answer when the sandbox, its host or Kantel doesn't take files in parts.
var errPartsUnsupported = errors.New("files in parts aren't supported here")

// partsUpload is one file going up in raw parts (files/parts) to p.
type partsUpload struct {
	client           *api.Client
	sandboxID, p, id string
}

// begin sends the first part, of firstRawPartSize. errPartsUnsupported when it is refused as not_supported (an isolate, an
// older host or image) or the route isn't there (an older Kantel).
func (u *partsUpload) begin(ctx context.Context, part io.Reader) error {
	err := u.write(ctx, 0, part)
	var apiErr *api.Error
	if errors.As(err, &apiErr) && (apiErr.Code == "not_supported" || apiErr.Status == 404 || apiErr.Status == 405 || apiErr.Status == 413) {
		return errPartsUnsupported
	}
	if err != nil {
		// Some of it may be staged.
		u.abort(ctx)
	}
	return err
}

// write sends the part at offset.
func (u *partsUpload) write(ctx context.Context, offset int64, part io.Reader) error {
	_, err := u.client.WriteFilePart(ctx, u.sandboxID, &api.WriteFilePartQuery{Path: &u.p, Upload: &u.id, Offset: &offset},
		part, "application/octet-stream")
	return err
}

// complete puts the file at p once its size and SHA-256 are checked.
func (u *partsUpload) complete(ctx context.Context, size int64, sum, mode string) error {
	body := api.CompleteFilePartsBody{Path: u.p, Upload: u.id, Size: size, SHA256: sum}
	if mode != "" {
		body.Mode = &mode
	}
	_, err := u.client.CompleteFileParts(ctx, u.sandboxID, body)
	return err
}

// abort takes away the parts that were sent.
func (u *partsUpload) abort(ctx context.Context) {
	_ = u.client.AbortFileParts(context.WithoutCancel(ctx), u.sandboxID, &api.AbortFilePartsQuery{Path: &u.p, Upload: &u.id})
}

// putPartsFile writes size bytes from f to p as raw parts (files/parts), four at a time, streaming each part straight
// from f without holding the whole file in memory, then completes it with its size and SHA-256, so nothing is at p
// until all of it has arrived and been checked. errPartsUnsupported when the first part is refused as not_supported
// (an isolate, an older host or image) or the route isn't there (an older Kantel).
func putPartsFile(ctx context.Context, client *api.Client, sandboxID, p string, f *os.File, size int64, mode string) (err error) {
	upload := &partsUpload{client, sandboxID, p, randomID()}
	if err := upload.begin(ctx, io.NewSectionReader(f, 0, min(firstRawPartSize, size))); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			upload.abort(ctx)
		}
	}()
	// Hash f while the remaining parts upload: if the file shrinks or changes meanwhile, either the read comes up short
	// or CompleteFileParts rejects the mismatch.
	type digest struct {
		sum string
		err error
	}
	hashed := make(chan digest, 1)
	go func() {
		sum, err := hashFile(f, size)
		hashed <- digest{sum, err}
	}()
	var offsets []int64
	for offset := int64(firstRawPartSize); offset < size; offset += rawPartSize {
		offsets = append(offsets, offset)
	}
	if err := eachLimited(offsets, 4, func(offset int64) error {
		return upload.write(ctx, offset, io.NewSectionReader(f, offset, min(rawPartSize, size-offset)))
	}); err != nil {
		return err
	}
	d := <-hashed
	if d.err != nil {
		return d.err
	}
	return upload.complete(ctx, size, d.sum, mode)
}

// hashFile is the SHA-256 of f's first size bytes, read 32 KiB at a time.
func hashFile(f *os.File, size int64) (string, error) {
	h := sha256.New()
	n, err := io.Copy(h, io.NewSectionReader(f, 0, size))
	if err == nil && n != size {
		err = cli.Fail(fmt.Sprintf("%s changed size while it was uploaded (%d of %d bytes)", f.Name(), n, size))
	}
	return hex.EncodeToString(h.Sum(nil)), err
}

// putFileBase64Parts writes size bytes from f to p in 768 KiB base64 parts, which one command in the sandbox joins in
// a file beside p and then writes to p, with the parts gone so there is room for it. An upload that isn't joined whole
// leaves p as it was. The command takes away what it used however it ends, and what never got to it is taken away here.
func putFileBase64Parts(ctx context.Context, client *api.Client, sandboxID, p string, f *os.File, size int64, mode string) error {
	// Each upload's files have names of their own, so they never take the place of a file beside the target, nor of
	// another upload's.
	name := p + ".kantel-part-" + randomSuffix()
	names, err := sendBase64Parts(ctx, client, sandboxID, name, f, size)
	target, whole, parts := shellPath(p), shellPath(name), shellPaths(names)
	ended := true
	if err == nil {
		chmod := ""
		if mode != "" {
			chmod = " && chmod " + mode + " " + target
		}
		ended, err = placeIn(ctx, client, sandboxID, "cat "+parts+" > "+whole+" && rm -f "+parts+" && cat "+whole+" > "+target+chmod+
			"; s=$?; rm -f "+whole+" "+parts+"; exit $s", 120_000)
	}
	if err != nil && ended && len(names) > 0 {
		_, _ = runIn(context.WithoutCancel(ctx), client, sandboxID, "rm -f "+whole+" "+parts, 30_000)
	}
	return err
}

// sendBase64Parts writes size bytes from f in parts named after name, reading one at a time, and answers their names,
// that of a part that failed too. What it sent is checked against the file at the end, so a file that changed on the way fails.
func sendBase64Parts(ctx context.Context, client *api.Client, sandboxID, name string, f *os.File, size int64) ([]string, error) {
	var parts []string
	buf := make([]byte, partSize)
	sent := sha256.New()
	for offset := int64(0); offset < size; {
		want := int(min(int64(partSize), size-offset))
		n, err := f.ReadAt(buf[:want], offset)
		if err != nil && !errors.Is(err, io.EOF) {
			return parts, err
		}
		if n != want {
			return parts, cli.Fail(fmt.Sprintf("%s changed size while it was uploaded", f.Name()))
		}
		sent.Write(buf[:n])
		part := fmt.Sprintf("%s-%d", name, len(parts))
		parts = append(parts, part)
		if _, err := client.WriteFile(ctx, sandboxID, api.WriteFileBody{
			Path: part, Content: base64.StdEncoding.EncodeToString(buf[:n]), Encoding: api.Ptr(api.FileEncodingBase64),
		}); err != nil {
			return parts, err
		}
		offset += int64(n)
	}
	now, err := hashFile(f, size)
	if err == nil && now != hex.EncodeToString(sent.Sum(nil)) {
		err = cli.Fail(fmt.Sprintf("%s changed while it was uploaded", f.Name()))
	}
	return parts, err
}

var largerThan = regexp.MustCompile(`larger than`)

// remoteFile is a file in a sandbox, up to the first 1 MiB of it already read.
type remoteFile struct {
	client    *api.Client
	sandboxID string
	// path is its absolute path as the API answers it; as it was asked for, where the API doesn't say.
	path string
	head []byte
	// size is all of it; -1 where a control plane from before ranged reads refused a file over 1 MiB, which commands
	// read instead.
	size int64
	// unread: nothing of it has been read, nor its size.
	unread bool
}

// openRemote reads the start of the file at p in the sandbox: all of it, for most. Of one known to be large (over 1 MiB)
// it reads nothing, as its stream brings all of it.
func openRemote(ctx context.Context, client *api.Client, sandboxID, p string, large bool) (*remoteFile, error) {
	r := &remoteFile{client: client, sandboxID: sandboxID, path: p, unread: large}
	if large {
		return r, nil
	}
	first, err := client.ReadFile(ctx, sandboxID, &api.ReadFileQuery{
		Path: &p, Encoding: api.Ptr(api.FileEncodingBase64), Offset: api.Ptr(int64(0)), Length: api.Ptr(int64(maxFile)),
	})
	if err != nil {
		var apiErr *api.Error
		if !errors.As(err, &apiErr) || apiErr.Code != "invalid" || !largerThan.MatchString(apiErr.Message) {
			return nil, err
		}
		r.size = -1
		return r, nil
	}
	if r.head, err = base64.StdEncoding.DecodeString(first.Content); err != nil {
		return nil, err
	}
	if first.Path != "" {
		r.path = first.Path
	}
	r.size = first.Size
	if first.Offset == nil {
		// One from before ranged reads answers the whole file, with no offset.
		r.size = int64(len(r.head))
	}
	return r, nil
}

// copyTo writes the file to dst in order, holding a few MiB of it at most, and answers how much it wrote. One over
// 1 MiB comes in one stream from a signed URL; what that doesn't bring (a control plane without them, a stream cut
// part way) comes in ranged reads from where it stopped.
func (r *remoteFile) copyTo(ctx context.Context, dst io.Writer) (int64, error) {
	var written int64
	if r.unread || int64(len(r.head)) < r.size {
		var whole bool
		var err error
		if written, whole, err = r.copyBySignedURL(ctx, dst); whole || err != nil {
			return written, err
		}
	}
	if r.unread && written == 0 {
		read, err := openRemote(ctx, r.client, r.sandboxID, r.path, false)
		if err != nil {
			return 0, err
		}
		*r = *read
	}
	if r.size < 0 {
		return r.copyByCommands(ctx, dst)
	}
	if written < int64(len(r.head)) {
		n, err := dst.Write(r.head[written:])
		written += int64(n)
		if err != nil {
			return written, err
		}
	}
	return r.copyByRanges(ctx, dst, written)
}

// copyBySignedURL streams the file from a signed download URL: how much it wrote, and whether that was all of it. Its
// failure is no error, as ranged reads go on from there and say what is wrong; and an HTTP error would name the URL,
// which is a secret. For that reason no redirect is followed either (it would send the URL on as its referrer). Only
// dst's own failure is an error.
//
// Its declared length is the file's size from then on, as the file may have changed since its first read: a stream cut
// short is always short of it, and ranged reads refuse a file that has changed again. One that declares none isn't used.
func (r *remoteFile) copyBySignedURL(ctx context.Context, dst io.Writer) (int64, bool, error) {
	signed, err := r.client.CreateDownloadURL(ctx, r.sandboxID, api.FileURLBody{Path: r.path})
	if err != nil {
		return 0, false, nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, signed.URL, nil)
	if err != nil {
		return 0, false, nil
	}
	if r.client.UserAgent != "" {
		req.Header.Set("User-Agent", r.client.UserAgent)
	}
	var client http.Client
	if r.client.HTTP != nil {
		client = *r.client.HTTP
	}
	// Never compressed, which would hide its length.
	req.Header.Set("Accept-Encoding", "identity")
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return 0, false, nil
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.ContentLength < 0 {
		return 0, false, nil
	}
	// What was read before may be of the file as it was then: nothing of it goes with what the stream brings.
	r.head, r.size = nil, res.ContentLength
	out := &localWriter{to: dst}
	n, err := io.Copy(out, res.Body)
	return n, err == nil, out.failed
}

// localWriter is where a copy goes, which remembers its own failure apart from the source's.
type localWriter struct {
	to     io.Writer
	failed error
}

func (d *localWriter) Write(p []byte) (int, error) {
	n, err := d.to.Write(p)
	if err != nil {
		d.failed = err
	}
	return n, err
}

// copyByRanges writes the file from an offset on, in 1 MiB ranged reads: written in order, the next few read ahead.
func (r *remoteFile) copyByRanges(ctx context.Context, dst io.Writer, from int64) (int64, error) {
	reading, cancel := context.WithCancel(ctx)
	defer cancel()
	type part struct {
		data []byte
		err  error
	}
	// The parts being read, in order. One more is being waited for or written.
	parts := make(chan chan part, transferConcurrency-1)
	go func() {
		defer close(parts)
		for at := from; at < r.size; at += maxFile {
			read := make(chan part, 1)
			select {
			case parts <- read:
			case <-reading.Done():
				return
			}
			go func() {
				data, err := r.readRange(reading, at, min(at+maxFile, r.size))
				read <- part{data, err}
			}()
		}
	}()
	written := from
	for read := range parts {
		got := <-read
		if got.err != nil {
			return written, got.err
		}
		n, err := dst.Write(got.data)
		written += int64(n)
		if err != nil {
			return written, err
		}
	}
	return written, ctx.Err()
}

// readRange is the file's bytes from one offset to another.
func (r *remoteFile) readRange(ctx context.Context, from, to int64) ([]byte, error) {
	out := make([]byte, 0, to-from)
	for at := from; at < to; at = from + int64(len(out)) {
		part, err := r.client.ReadFile(ctx, r.sandboxID, &api.ReadFileQuery{
			Path: &r.path, Encoding: api.Ptr(api.FileEncodingBase64), Offset: &at, Length: api.Ptr(to - at),
		})
		if err != nil {
			return nil, err
		}
		chunk, err := base64.StdEncoding.DecodeString(part.Content)
		if err != nil {
			return nil, err
		}
		if part.Size != r.size {
			return nil, cli.Fail(r.path + " changed size while it was copied")
		}
		if len(chunk) == 0 {
			return nil, cli.Fail(fmt.Sprintf("%s came back short at byte %d", r.path, at))
		}
		out = append(out, chunk[:min(int64(len(chunk)), to-at)]...)
	}
	return out, nil
}

// copyByCommands writes a file over 1 MiB, read in parts by commands: needs a microVM, with tail, head and base64.
func (r *remoteFile) copyByCommands(ctx context.Context, dst io.Writer) (int64, error) {
	out, err := runIn(ctx, r.client, r.sandboxID, "stat -c %s "+shellPath(r.path), 120_000)
	if err != nil {
		return 0, err
	}
	size, err := strconv.ParseInt(strings.TrimSpace(out), 10, 64)
	if err != nil || size < 0 {
		return 0, cli.Fail("couldn't read the size of " + r.path)
	}
	var written int64
	for written < size {
		encoded, err := runIn(ctx, r.client, r.sandboxID,
			fmt.Sprintf("tail -c +%d %s | head -c %d | base64 -w0", written+1, shellPath(r.path), downloadPart), 120_000)
		if err != nil {
			return written, err
		}
		part, _ := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
		if int64(len(part)) != min(downloadPart, size-written) {
			return written, cli.Fail(fmt.Sprintf("%s came back short at byte %d: it needs tail, head and base64 in the sandbox", r.path, written))
		}
		n, err := dst.Write(part)
		written += int64(n)
		if err != nil {
			return written, err
		}
	}
	return written, nil
}

// copyRemote writes the file at p in the sandbox to dst as it comes.
func copyRemote(ctx context.Context, client *api.Client, sandboxID, p string, dst io.Writer) error {
	r, err := openRemote(ctx, client, sandboxID, p, false)
	if err != nil {
		return err
	}
	_, err = untilStopped(ctx, func() (int64, error) { return r.copyTo(ctx, dst) })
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

// downloadToFile copies the file at p in the sandbox, large where it is known to be (openRemote), to where targetFor says, given its absolute path: that path, the
// local one and its size. The local file is written only once all of it has arrived, and stays whose it was. Where a path
// here lands, or that it may not, is for lands to say.
func downloadToFile(ctx context.Context, client *api.Client, sandboxID, p string, large bool, targetFor func(remote string) (string, error), lands landing) (string, string, int64, error) {
	r, err := openRemote(ctx, client, sandboxID, p, large)
	if err != nil {
		return "", "", 0, err
	}
	target, err := targetFor(r.path)
	if err != nil {
		return "", "", 0, err
	}
	size, err := save(ctx, target, lands, func(dst io.Writer) (int64, error) { return r.copyTo(ctx, dst) })
	return r.path, target, size, err
}

// landing is the file that a download to named writes. It is asked as the download begins and again as it is put in place,
// as links may have come or changed meanwhile.
type landing func(named string) (string, error)

// throughLinks lands where named leads: through each link, to a file that may not be there yet.
func throughLinks(target string) (string, error) {
	// A loop of links ends where opening it says so.
	for range 40 {
		link, err := os.Readlink(target)
		if err != nil {
			break
		}
		if !filepath.IsAbs(link) {
			dir, _ := filepath.Split(target)
			link = dir + link
		}
		target = link
	}
	return target, nil
}

// under lands at named itself, which no link below root may lead away from: what a sandbox sends stays under root.
func under(root string) landing {
	return func(named string) (string, error) { return named, noLinkBelow(root, named) }
}

// makeFolders makes the folders named goes in, once it may land there: they would be made through a link too
// (cache → ~/.ssh).
func (lands landing) makeFolders(named string) error {
	if _, err := lands(named); err != nil {
		return err
	}
	return os.MkdirAll(filepath.Dir(named), 0o777)
}

// save writes the file that copyTo brings to a new one beside named first, so a transfer that is cut leaves named as it
// was, and puts it in place once it is whole (place). A device or a pipe is written to as the file arrives.
func save(ctx context.Context, named string, lands landing, copyTo func(io.Writer) (int64, error)) (int64, error) {
	target, err := lands(named)
	if err != nil {
		return 0, err
	}
	created := fs.FileMode(0o666)
	// Opened as writing over it is, so one that may not be written to is refused before anything is read.
	existing, err := untilStopped(ctx, func() (*os.File, error) { return os.OpenFile(target, os.O_WRONLY, 0) })
	if err == nil {
		info, err := existing.Stat()
		if err == nil && !info.Mode().IsRegular() {
			return untilStopped(ctx, func() (int64, error) {
				n, err := copyTo(existing)
				return n, errors.Join(err, existing.Close())
			})
		}
		if err = errors.Join(err, existing.Close()); err != nil {
			return 0, err
		}
		// Only its owner reads what has arrived until it is where target's own permissions hold.
		created = 0o600
	} else if !errors.Is(err, fs.ErrNotExist) {
		return 0, err
	}
	f, err := stage(target, created)
	if err != nil {
		return 0, err
	}
	n, err := copyTo(f)
	if err = errors.Join(err, ctx.Err()); err != nil {
		_ = f.discard()
		return n, err
	}
	return n, place(f, named, n, lands)
}

// staged is a download as it arrives: a new file beside where it goes. Its folder is held open, so the file is found again,
// to be put in place or taken away, though that folder was moved or replaced meanwhile.
type staged struct {
	*os.File
	folder *os.Root
	name   string
}

func stage(target string, mode fs.FileMode) (*staged, error) {
	folder, err := os.OpenRoot(folderOf(target))
	if err != nil {
		return nil, err
	}
	name := "." + filepath.Base(target) + ".kantel-" + randomSuffix()
	f, err := folder.OpenFile(name, os.O_RDWR|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return nil, errors.Join(err, folder.Close())
	}
	return &staged{f, folder, name}, nil
}

// folderOf is the folder target is in, spelt as target is: tidied, a path through a link and back up leads elsewhere.
func folderOf(target string) string {
	folder, _ := filepath.Split(target)
	return cmp.Or(folder, ".")
}

// keep closes the file and leaves it where it is.
func (s *staged) keep() error { return errors.Join(s.Close(), s.folder.Close()) }

// discard takes the file away.
func (s *staged) discard() error {
	return errors.Join(s.Close(), s.folder.Remove(s.name), s.folder.Close())
}

// renameTo makes the file the one at target; the file stays where it is when it can't.
func (s *staged) renameTo(target string) error {
	if err := s.Close(); err != nil {
		return err
	}
	if s.beside(target) {
		return s.folder.Rename(s.name, filepath.Base(target))
	}
	return os.Rename(s.Name(), target)
}

// beside is whether target's folder is the one the file is in.
func (s *staged) beside(target string) bool {
	its, err := s.folder.Stat(".")
	there, err2 := os.Stat(folderOf(target))
	return err == nil && err2 == nil && os.SameFile(its, there)
}

// place makes f, all size bytes of a download, the file where named lands now that it has arrived: whatever was there when
// it began, a link included, may have been replaced since. A file there is written over, which keeps
// whose it is and who may read it; else f is renamed to it. Once begun it isn't stopped, but by a second Ctrl+C, which
// leaves f. f is gone after, except where it is the one whole copy: that file could only be written in part, or named
// now leads to where f can't be renamed.
func place(f *staged, named string, size int64, lands landing) error {
	target, err := lands(named)
	if err != nil {
		return errors.Join(err, f.discard())
	}
	info, err := os.Lstat(target)
	if errors.Is(err, fs.ErrNotExist) {
		err = f.renameTo(target)
		if err != nil && f.beside(target) {
			_ = f.discard()
			return err
		}
		if err != nil {
			err = cli.Fail(fmt.Sprintf("%s leads somewhere else since the download began: %s. The whole download is in %s", named, err, f.Name()))
		}
		_ = f.keep()
		return err
	}
	spoilt := false
	if err == nil && !info.Mode().IsRegular() {
		err = cli.Fail(target + " stopped being a file while the download ran")
	}
	if err == nil {
		spoilt, err = copyOver(target, info, f, size)
	}
	if spoilt && err != nil {
		_ = f.keep()
		return cli.Fail(fmt.Sprintf("%s was only written in part: %s. The whole download is in %s", target, err, f.Name()))
	}
	return errors.Join(err, f.discard())
}

// copyOver makes the contents of there, the file at target, from's, size bytes long. What goes past its end is written first:
// that is what takes room, so on a full disk the file is put back as it was. spoilt is whether it no longer has what it had.
func copyOver(target string, there fs.FileInfo, from io.ReaderAt, size int64) (spoilt bool, err error) {
	to, err := os.OpenFile(target, os.O_WRONLY, 0)
	if err != nil {
		return false, err
	}
	defer func() { err = errors.Join(err, to.Close()) }()
	info, err := to.Stat()
	if err != nil {
		return false, err
	}
	if !os.SameFile(there, info) {
		return false, cli.Fail(target + " was replaced as the download was put there")
	}
	part := func(offset, n int64) error {
		_, err := io.CopyN(io.NewOffsetWriter(to, offset), io.NewSectionReader(from, offset, n), n)
		return err
	}
	if had := info.Size(); size > had {
		if err := part(had, size-had); err != nil {
			return false, errors.Join(err, to.Truncate(had))
		}
	}
	if err := part(0, min(size, info.Size())); err != nil {
		return true, err
	}
	return true, to.Truncate(size)
}

// executableMode is a local file's mode for the API when it is executable, such as 0755; else "".
func executableMode(p string) (string, error) {
	info, err := os.Stat(p)
	if err != nil {
		return "", err
	}
	return modeFromInfo(info), nil
}

func modeFromInfo(info fs.FileInfo) string {
	perm := info.Mode().Perm()
	if perm&0o111 == 0 {
		return ""
	}
	return fmt.Sprintf("%04o", uint32(perm))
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

// uploadFile copies a local file into the sandbox, reading from the file as it goes and answering its size.
func uploadFile(ctx context.Context, client *api.Client, sandboxID, local, remote string) (int64, error) {
	// It may be a pipe, as <(command) is: both opening and reading one wait for whoever writes it.
	f, err := untilStopped(ctx, func() (*os.File, error) { return os.Open(local) })
	if err != nil {
		return 0, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, err
	}
	size := info.Size()
	mode := modeFromInfo(info)
	if size <= maxFile {
		content, err := untilStopped(ctx, func() ([]byte, error) { return io.ReadAll(io.LimitReader(f, maxFile+1)) })
		if err != nil {
			return 0, err
		}
		if len(content) <= maxFile {
			_, err = client.WriteFile(ctx, sandboxID, writeBody(remote, content, mode))
			return int64(len(content)), err
		}
		// More came than its size says: a pipe, a file under /proc, one still being written. What it holds is what is read
		// from it, once, so that is kept and sent.
		kept, err := spool(ctx, "", func(w io.Writer) (int64, error) {
			return io.Copy(w, io.MultiReader(bytes.NewReader(content), f))
		})
		if err != nil {
			return 0, err
		}
		defer kept.discard()
		f, size = kept.File, kept.size
	}
	if err := putPartsFile(ctx, client, sandboxID, remote, f, size, mode); !errors.Is(err, errPartsUnsupported) {
		return size, err
	}
	return size, putFileBase64Parts(ctx, client, sandboxID, remote, f, size, mode)
}

// walk is the files under root, relative to it, leaving out .git. Links are neither files nor directories here.
func walk(root string) ([]string, error) {
	var found []string
	var visit func(dir string) error
	visit = func(dir string) error {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		for _, e := range entries {
			if e.Name() == ".git" {
				continue
			}
			p := filepath.Join(dir, e.Name())
			switch {
			case e.IsDir():
				if err := visit(p); err != nil {
					return err
				}
			case e.Type().IsRegular():
				rel, _ := filepath.Rel(root, p)
				found = append(found, rel)
			}
		}
		return nil
	}
	if err := visit(root); err != nil {
		return nil, err
	}
	sort.Strings(found)
	return found, nil
}

// gitList is what `git ls-files` lists in root with flags, relative to it; false when it isn't in a git repository.
func gitList(root string, flags ...string) ([]string, bool) {
	run, err := runGit(root, append(append([]string{"ls-files"}, flags...), "-z"), nil, nil)
	if err != nil || run.code != 0 {
		return nil, false
	}
	names := nul(run.stdout)
	sort.Strings(names)
	return names, true
}

// gitTop is the top of the working tree root is in.
func gitTop(root string) (string, bool) {
	run, err := runGit(root, []string{"rev-parse", "--show-toplevel"}, nil, nil)
	top := strings.TrimSpace(string(run.stdout))
	if err != nil || run.code != 0 || top == "" {
		return "", false
	}
	return resolvePath(root, top), true
}

// gitTree is what push sends from a git repository.
type gitTree struct {
	// Files are the files git tracks and the new ones .gitignore doesn't leave out.
	Files []string
	// Tracked are those git tracks.
	Tracked map[string]bool
	Top     string
}

// gitFiles is root's files as git would commit them; nil outside a git repository.
func gitFiles(root string) *gitTree {
	var files, tracked []string
	var top string
	var okFiles, okTracked, okTop bool
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { defer wg.Done(); files, okFiles = gitList(root, "--cached", "--others", "--exclude-standard") }()
	go func() { defer wg.Done(); tracked, okTracked = gitList(root, "--cached") }()
	go func() { defer wg.Done(); top, okTop = gitTop(root) }()
	wg.Wait()
	if !okFiles || !okTracked || !okTop {
		return nil
	}
	set := make(map[string]bool, len(tracked))
	for _, t := range tracked {
		set[t] = true
	}
	return &gitTree{Files: files, Tracked: set, Top: top}
}

// realPath is p with its links resolved, or as it is when it doesn't exist.
func realPath(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		if abs, err := filepath.Abs(r); err == nil {
			return abs
		}
	}
	abs, _ := filepath.Abs(p)
	return abs
}

// rootContexts is the paths that lead to root, with /, which push puts before each file it classifies, so a root
// inside .cursor or named .docker counts as it would from above. Both the path as named, links and all, and where it
// resolves count. In a repository each starts at its top, named by its own name (.docker when git starts there), so
// a worktree in .claude/worktrees isn't all agent settings. The named path's top is its nearest ancestor that
// resolves to the repository's (top); with none, and outside a repository (top ""), the paths are absolute.
func rootContexts(root, top string) []string {
	named, _ := filepath.Abs(root)
	resolved := realPath(root)
	unique := func(paths ...string) []string {
		var out []string
		seen := map[string]bool{}
		for _, p := range paths {
			p = filepath.ToSlash(p)
			if !seen[p] {
				seen[p] = true
				out = append(out, p)
			}
		}
		return out
	}
	if top == "" {
		return unique(named, resolved)
	}
	realTop := realPath(top)
	fromTop := func(p, at string) string {
		rel, _ := filepath.Rel(at, p)
		return filepath.Join(filepath.Base(at), rel)
	}
	namedTop := ""
	for at := named; ; at = filepath.Dir(at) {
		if realPath(at) == realTop {
			namedTop = at
			break
		}
		if filepath.Dir(at) == at {
			break
		}
	}
	first := named
	if namedTop != "" {
		first = fromTop(named, namedTop)
	}
	return unique(first, fromTop(resolved, realTop))
}

var (
	// credentialNames are left out wherever they are in the tree, even when git tracks them.
	credentialNames = map[string]bool{".ssh": true, ".gnupg": true, ".aws": true, ".azure": true, ".kube": true, ".netrc": true, ".pypirc": true}
	// agentDirs are agents' sign-ins and settings: left out unless git tracks the file, as it does a project's shared
	// settings.
	agentDirs  = map[string]bool{".claude": true, ".codex": true, ".cursor": true}
	envFile    = regexp.MustCompile(`^\.env(\..+)?$`)
	envExample = regexp.MustCompile(`^\.env\.(example|sample|template|dist)$`)
	pathParts  = regexp.MustCompile(`[\\/]`)
)

// skipped is something push left out, and why.
type skipped struct {
	Path string `json:"path"`
	Why  string `json:"why"`
	// ByDefault is a default exclude, which --no-default-excludes sends.
	ByDefault bool `json:"byDefault,omitempty"`
}

// trackedness is whether git tracks a file: unknown outside a repository.
type trackedness int

const (
	trackedUnknown trackedness = iota
	untracked
	tracked
)

func trackedOf(isTracked bool) trackedness {
	if isTracked {
		return tracked
	}
	return untracked
}

// defaultExclude is why push leaves out file (a relative path) by default, and the part of it to name; nil to send
// it.
func defaultExclude(file string, t trackedness) *skipped {
	parts := pathParts.Split(file, -1)
	for i, part := range parts {
		// Lower case: on macOS and Windows .SSH is .ssh.
		name := strings.ToLower(part)
		p := strings.Join(parts[:i+1], "/")
		if credentialNames[name] {
			return &skipped{Path: p, Why: "credentials", ByDefault: true}
		}
		if name == ".docker" && i+1 < len(parts) && strings.ToLower(parts[i+1]) == "config.json" {
			return &skipped{Path: p + "/config.json", Why: "credentials", ByDefault: true}
		}
		if t == tracked {
			continue
		}
		// In a repository git may track some of the directory, which goes, so this names the file.
		if agentDirs[name] {
			named := file
			if t == trackedUnknown {
				named = p
			}
			return &skipped{Path: named, Why: "an agent's sign-in and settings", ByDefault: true}
		}
		// Projects commit theirs too, so a tracked one goes.
		if name == ".npmrc" {
			return &skipped{Path: p, Why: "it can hold a registry token", ByDefault: true}
		}
		if envFile.MatchString(name) && !envExample.MatchString(name) {
			return &skipped{Path: p, Why: "an environment file", ByDefault: true}
		}
	}
	return nil
}

// excludedUnder is why push leaves out rel, a path under a root that contexts lead to (rootContexts), named as it is
// under the root; nil to send it. Each context is tried in front of it, so .cursor/User/auth.json counts when the
// root is .cursor/User, and config.json when it is .docker.
func excludedUnder(contexts []string, rel string, t trackedness) *skipped {
	posixRel := filepath.ToSlash(rel)
	for _, context := range contexts {
		prefix := ""
		if context != "" {
			prefix = strings.TrimRight(context, "/") + "/"
		}
		found := defaultExclude(prefix+posixRel, t)
		if found == nil {
			continue
		}
		under := ""
		if strings.HasPrefix(found.Path, prefix) {
			under = found.Path[len(prefix):]
		}
		if under == "" {
			under = posixRel
		}
		found.Path = under
		return found
	}
	return nil
}

// within says whether p is dir or inside it; both absolute. On macOS, whose file systems ignore case by default,
// case is ignored too, so ~/.config/KANTEL is Kantel's config directory as ~/.config/kantel is.
func within(p, dir string) bool {
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		p, dir = strings.ToLower(p), strings.ToLower(dir)
	}
	rel, err := filepath.Rel(dir, p)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel))
}

func sortSkipped(m map[string]skipped) []skipped {
	out := make([]skipped, 0, len(m))
	for _, s := range m {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

// pushOptions say what push leaves out.
type pushOptions struct {
	// Tracked is what git tracks, in a repository; nil outside one.
	Tracked         map[string]bool
	DefaultExcludes bool
	// Keep are absolute directories whose files stay here whatever the excludes, such as Kantel's config.
	Keep []string
	// Contexts lead to the root (rootContexts).
	Contexts []string
}

// pushPlan is the files push sends from files (relative to root): not ones that resolve outside root through a link,
// nor ones in Keep, nor, with DefaultExcludes, credentials, agents' sign-ins and environment files.
func pushPlan(root string, files []string, o pushOptions) ([]string, []skipped) {
	realRoot := realPath(root)
	var keep []string
	for _, k := range o.Keep {
		keep = append(keep, realPath(k))
	}
	contexts := o.Contexts
	if contexts == nil {
		contexts = rootContexts(root, "")
	}
	exclude := func(rel string) *skipped {
		if !o.DefaultExcludes {
			return nil
		}
		t := trackedUnknown
		if o.Tracked != nil {
			t = trackedOf(o.Tracked[filepath.ToSlash(rel)])
		}
		return excludedUnder(contexts, rel, t)
	}
	var sent []string
	left := map[string]skipped{}
	for _, file := range files {
		if named := exclude(file); named != nil {
			left[named.Path] = *named
			continue
		}
		target := realPath(filepath.Join(root, file))
		if !within(target, realRoot) {
			left[file] = skipped{Path: file, Why: "a link to outside the directory"}
			continue
		}
		kept := ""
		for _, k := range keep {
			if within(target, k) {
				kept = k
				break
			}
		}
		if kept != "" {
			rel, _ := filepath.Rel(realRoot, kept)
			p := filepath.ToSlash(rel)
			if p == "." || p == "" {
				p = file
			}
			left[p] = skipped{Path: p, Why: "Kantel's config, with your API key"}
			continue
		}
		rel, _ := filepath.Rel(realRoot, target)
		if linked := exclude(rel); linked != nil {
			left[file] = skipped{Path: file, Why: "a link to " + linked.Path + ", " + linked.Why, ByDefault: true}
			continue
		}
		sent = append(sent, file)
	}
	return sent, sortSkipped(left)
}

// pushRoot is what checkPushRoot needs to know.
type pushRoot struct {
	Home, ConfigDir string
	AllowHome       bool
	DefaultExcludes bool
	InRepository    bool
	// Verb is the command, for its messages: push (the default) or sync.
	Verb string
}

// checkPushRoot refuses to push root when it is in Kantel's config directory; when it is in a directory push leaves
// out, such as .ssh (or .claude outside a repository), unless DefaultExcludes is off; and when it is the home
// directory or holds it or Kantel's config directory, unless AllowHome. With it, it answers the config directory for
// push to leave out.
func checkPushRoot(root string, o pushRoot) (string, error) {
	verb := o.Verb
	if verb == "" {
		verb = "push"
	}
	what := "repository"
	if verb == "push" {
		what = "directory"
	}
	realRoot, home, configDir := realPath(root), realPath(o.Home), realPath(o.ConfigDir)
	if within(realRoot, configDir) {
		return "", cli.Fail(fmt.Sprintf("%s is in Kantel's config directory, %s, which holds your API key", root, configDir))
	}
	if o.DefaultExcludes {
		named, _ := filepath.Abs(root)
		paths := []string{named}
		if realRoot != named {
			paths = append(paths, realRoot)
		}
		for _, p := range paths {
			// In a repository only credentials count: Claude Code keeps worktrees in .claude/worktrees.
			t := trackedUnknown
			if o.InRepository {
				t = tracked
			}
			found := defaultExclude(filepath.ToSlash(p), t)
			if found == nil {
				continue
			}
			where := "is in " + found.Path + ", which is"
			if found.Path == filepath.ToSlash(p) {
				where = "is"
			}
			return "", cli.Fail(fmt.Sprintf("%s %s one %s leaves out (%s): add --no-default-excludes if you mean it", root, where, verb, found.Why))
		}
	}
	if !o.AllowHome && within(home, realRoot) {
		which := "holds your home directory, " + home
		if realRoot == home {
			which = "is your home directory"
		}
		return "", cli.Fail(fmt.Sprintf("%s %s: %s a project %s, or add --allow-home if you mean it", root, which, verb, what))
	}
	if !within(configDir, realRoot) {
		return "", nil
	}
	if !o.AllowHome {
		return "", cli.Fail(fmt.Sprintf("%s holds Kantel's config directory, %s, with your API key: %s a %s that doesn't, "+
			"or add --allow-home to %s the rest", root, configDir, verb, what, verb))
	}
	return configDir, nil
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

// uploadTree copies files (relative to root) into target in the sandbox, file by file. Deleted local files are left
// out quietly.
func uploadTree(ctx context.Context, client *api.Client, sandboxID, root string, files []string, target string, onFile func(string)) (copied, error) {
	var mu sync.Mutex
	var done copied
	err := eachLimited(files, transferConcurrency, func(file string) error {
		local := filepath.Join(root, file)
		info, err := os.Stat(local)
		if err != nil || !info.Mode().IsRegular() {
			return nil // Tracked by git but deleted here.
		}
		remote := remoteJoin(target, file)
		size, err := uploadFile(ctx, client, sandboxID, local, remote)
		if err != nil {
			return err
		}
		mu.Lock()
		defer mu.Unlock()
		done.Files++
		done.Bytes += size
		if onFile != nil {
			onFile(remote)
		}
		return nil
	})
	return done, err
}

// placeScript moves an extracted tree's files into place, a directory at a time (see uploadTreeArchive).
const placeScript = `top=$0; id=$1; shift; for d; do mkdir -p "$top/$d" && t="$top/$d/.kantel-in-$id" && mkdir "$t" && { ` +
	`find "$d" -maxdepth 1 ! -type d -print0 | xargs -0 -r mv -f -t "$t" && ` +
	`find "$t" -mindepth 1 -maxdepth 1 -print0 | xargs -0 -r mv -f -t "$top/$d"; s=$?; rm -rf "$t"; [ $s -eq 0 ]; } || exit 1; done`

// archiveTargetPath is a sandbox path as the files API resolves it (under /home/user unless absolute, then cleaned
// as text), for a shell. Cleaned here too, so the shell never walks a .. through a link to somewhere the files API,
// which drops it first, wouldn't: every way in uses this one path.
func archiveTargetPath(target string) string {
	if strings.HasPrefix(target, "/") {
		return path.Clean(target)
	}
	return path.Join("/home/user", target)
}

var errStopPacking = errors.New("stopped")

// packTree writes files (relative to root) to w as a gzipped tar, each read as it goes, and answers what went. Deleted
// local files are left out quietly, as in uploadTree.
func packTree(w io.Writer, root string, files []string) (sent []string, done copied, err error) {
	gz, _ := gzip.NewWriterLevel(w, gzip.BestSpeed)
	tw := tar.NewWriter(gz)
	pack := func(file string) error {
		local := filepath.Join(root, file)
		if info, err := os.Stat(local); err != nil || !info.Mode().IsRegular() {
			return nil // Tracked by git but deleted here.
		}
		f, err := os.Open(local)
		if err != nil {
			return err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return err
		}
		// The executable bits as they are here; everything else 0644, as a file put one at a time gets.
		mode := int64(0o644)
		if info.Mode().Perm()&0o111 != 0 {
			mode = int64(info.Mode().Perm())
		}
		name, size := filepath.ToSlash(file), info.Size()
		if err := tw.WriteHeader(&tar.Header{
			Typeflag: tar.TypeReg, Name: name, Size: size, Mode: mode, ModTime: info.ModTime().Truncate(time.Second),
		}); err != nil {
			return err
		}
		if n, err := io.Copy(tw, io.LimitReader(f, size)); err != nil {
			return err
		} else if n != size {
			return cli.Fail(fmt.Sprintf("%s changed size while it was uploaded (%d of %d bytes)", local, n, size))
		}
		sent = append(sent, name)
		done.Files++
		done.Bytes += size
		return nil
	}
	for _, file := range files {
		if err := pack(file); err != nil {
			return nil, copied{}, err
		}
	}
	return sent, done, errors.Join(tw.Close(), gz.Close())
}

// eachChunk reads r to its end in chunks of size, the last one shorter, and has send send each, limit at a time. It
// answers the first failure, once every chunk begun has been sent or has failed.
func eachChunk(r io.Reader, size, limit int, send func(at int, chunk []byte) error) error {
	var mu sync.Mutex
	var failure error
	failed := func() error { mu.Lock(); defer mu.Unlock(); return failure }
	slots := make(chan struct{}, limit)
	var wg sync.WaitGroup
	defer wg.Wait()
	for at := 0; ; at++ {
		// Taken before the chunk is read, so no more than limit are held.
		slots <- struct{}{}
		if failed() != nil {
			break
		}
		chunk := make([]byte, size)
		n, err := io.ReadFull(r, chunk)
		if n > 0 {
			wg.Go(func() {
				defer func() { <-slots }()
				if err := send(at, chunk[:n]); err != nil {
					mu.Lock()
					defer mu.Unlock()
					failure = cmp.Or(failure, err)
				}
			})
		}
		if err == io.EOF || err == io.ErrUnexpectedEOF {
			break
		}
		if err != nil {
			return err
		}
	}
	wg.Wait()
	return failed()
}

// archiveFileSize is the most of an archive sent as one file in raw parts, which are of at most 64 GiB.
var archiveFileSize = int64(32 * 1024 * 1024 * 1024)

// sendArchive puts what it reads from archive in the sandbox, in files named after name whose names sort in the order
// they join: in raw parts, or where what is left is small or those aren't taken, in base64.
func sendArchive(ctx context.Context, client *api.Client, sandboxID, name string, archive io.Reader) error {
	first := make([]byte, firstRawPartSize)
	for file := 0; ; file++ {
		n, err := io.ReadFull(archive, first)
		small := err == io.EOF || err == io.ErrUnexpectedEOF
		if err != nil && !small {
			return err
		}
		upload := &partsUpload{client, sandboxID, fmt.Sprintf("%s-%06d", name, file), randomID()}
		if !small {
			err = upload.begin(ctx, bytes.NewReader(first))
		}
		if small || errors.Is(err, errPartsUnsupported) {
			if file > 0 {
				name = upload.p
			}
			return eachChunk(io.MultiReader(bytes.NewReader(first[:n]), archive), partSize, transferConcurrency, func(at int, chunk []byte) error {
				_, err := client.WriteFile(ctx, sandboxID, api.WriteFileBody{
					Path: fmt.Sprintf("%s-%06d", name, at), Content: base64.StdEncoding.EncodeToString(chunk), Encoding: api.Ptr(api.FileEncodingBase64),
				})
				return err
			})
		}
		if err != nil {
			return err
		}
		sum := sha256.New()
		sum.Write(first)
		var rest countingWriter
		err = eachChunk(io.TeeReader(io.LimitReader(archive, archiveFileSize-firstRawPartSize), io.MultiWriter(sum, &rest)), archivePartSize, 4, func(at int, chunk []byte) error {
			return upload.write(ctx, firstRawPartSize+int64(at)*archivePartSize, bytes.NewReader(chunk))
		})
		if err == nil {
			err = upload.complete(ctx, firstRawPartSize+int64(rest), hex.EncodeToString(sum.Sum(nil)), "")
		}
		if err != nil {
			upload.abort(ctx)
			return err
		}
	}
}

// countingWriter counts what is written to it.
type countingWriter int64

func (c *countingWriter) Write(p []byte) (int, error) {
	*c += countingWriter(len(p))
	return len(p), nil
}

// uploadTreeArchive copies files (relative to root) into target in a microVM as one gzipped tar, sent as it is made
// (sendArchive), which one command extracts. A tree of many small files is a handful of calls rather than one a file.
// Needs the microVM's shell and tar, so not for an isolate.
func uploadTreeArchive(ctx context.Context, client *api.Client, sandboxID, root string, files []string, target string, onFile func(string)) (result copied, err error) {
	// Flat files in /tmp, not a directory of them: a directory the files API makes is root's, so the sandbox's user
	// couldn't remove the parts from it, while /tmp lets each owner remove their own.
	id := randomID()
	staging := "/tmp/.kantel-push-" + id
	var sent []string
	var done copied
	reader, writer := io.Pipe()
	go func() {
		// The pipe's reader sees the packer's end: EOF when it finished, else its error.
		var err error
		sent, done, err = packTree(writer, root, files)
		writer.CloseWithError(err)
	}()

	glob := ShellQuote(staging) + "-*"
	into := ShellQuote(archiveTargetPath(target))
	stage := ShellQuote(path.Join(archiveTargetPath(target), ".kantel-push-"+id))
	ended := true
	defer func() {
		// The command that puts the files in place takes everything away as it ends. It never got to where it was cut short
		// (its timeout, say) or didn't run: the staging tree and any hidden directory it was moving files through go here.
		if err != nil && ended {
			_, _ = runIn(context.WithoutCancel(ctx), client, sandboxID, "rm -f "+glob+"; rm -rf "+stage+
				"; find -L "+into+" -name .kantel-in-"+id+" -type d -prune -exec rm -rf {} + 2>/dev/null; true", 120_000)
		}
	}()
	err = sendArchive(ctx, client, sandboxID, staging, reader)
	reader.CloseWithError(errStopPacking)
	if err != nil {
		return copied{}, err
	}
	// The names sort in order, so the glob joins them as they were cut. The tar goes into a directory of its
	// own inside the destination first, so one that fails part way (a full disk) leaves the destination as it was.
	// Then, a directory at a time, its files move into a new hidden directory inside that destination directory, and
	// from there into place: source and target are in one directory, so that last move is always a rename, and a file
	// already there is replaced by the whole new one in one step, never missing and never half written. Modes as the
	// files API sets them, whatever the account's umask: each file's own (0644, or its executable bits), and 0755 for
	// each directory made.
	if ended, err = placeIn(ctx, client, sandboxID,
		"umask 022 && mkdir "+stage+" && cat "+glob+" | tar -xzf - -C "+stage+" --no-same-owner --same-permissions && "+
			"(cd "+stage+" && find . -type d -exec sh -c "+ShellQuote(placeScript)+" "+into+" "+id+" {} +); s=$?; rm -rf "+stage+"; rm -f "+glob+"; exit $s",
		600_000); err != nil {
		return copied{}, err
	}
	if onFile != nil {
		for _, p := range sent {
			onFile(remoteJoin(target, p))
		}
	}
	return done, nil
}

// archiveFits says whether a tree can go into target as an archive: the command account can make and write it, and
// write /tmp. A key without exec, or a destination under a directory only root may write (which the files API, as
// root, can), goes file by file instead.
func archiveFits(ctx context.Context, client *api.Client, sandboxID, target string) bool {
	into := ShellQuote(archiveTargetPath(target))
	_, err := runIn(ctx, client, sandboxID, "mkdir -p "+into+" && test -w "+into+
		" && test -w /tmp && command -v tar >/dev/null && mv --help 2>&1 | grep -q -- --target-directory", 120_000)
	return err == nil
}

// uploadTreeTo copies files into target as the sandbox takes it best: one tar into a microVM, file by file into an
// isolate. It answers where they went too: target made absolute from the sandbox's home (a microVM's /home/user, an
// isolate's /workspace), or target as it is when the key may not read the sandbox to tell.
func uploadTreeTo(c *cli.Context, client *api.Client, sandboxID, root string, files []string, target string, onFile func(string)) (copied, string, error) {
	ctx := c.Ctx
	microvm := false
	to := target
	sandbox, err := client.GetSandbox(ctx, sandboxID)
	if err != nil {
		// A key that may write files but not read the sandbox (no sandboxes:read) still pushes, one file at a time.
		var apiErr *api.Error
		if !errors.As(err, &apiErr) || apiErr.Code != "forbidden" {
			return copied{}, "", err
		}
	} else {
		microvm = sandbox.Type == api.SandboxTypeMicrovm
		if !strings.HasPrefix(target, "/") {
			home := "/home/user"
			if !microvm {
				home = "/workspace"
			}
			to = remoteJoin(home, target)
		}
	}
	if microvm && archiveFits(ctx, client, sandboxID, target) {
		done, err := uploadTreeArchive(ctx, client, sandboxID, root, files, target, onFile)
		if err == nil {
			return done, to, nil
		}
		// Extracting failed in the sandbox (a directory in the tree only root may write, say): the files API, as root,
		// still can. Anything else, such as the sandbox stopping, fails as it is.
		var cliErr *cli.Error
		if !errors.As(err, &cliErr) || !strings.HasPrefix(cliErr.Message, "a command in ") {
			return copied{}, "", err
		}
		c.Note("kantel: the archive couldn't be extracted (" + cliErr.Message + "); sending file by file")
	}
	done, err := uploadTree(ctx, client, sandboxID, root, files, target, onFile)
	return done, to, err
}

// safeName is whether a name from the sandbox is that of one file or directory, leading nowhere else as part of a path here.
func safeName(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, `\/`)
}

// remoteName is a file in a directory of a sandbox: its name relative to that, and whether it is over 1 MiB.
type remoteName struct {
	name  string
	large bool
}

// remoteWalk is the files under p in the sandbox.
func remoteWalk(ctx context.Context, client *api.Client, sandboxID, p string) ([]remoteName, error) {
	var found []remoteName
	var visit func(dir, prefix string) error
	visit = func(dir, prefix string) error {
		var cursor *string
		for {
			page, err := client.ListFiles(ctx, sandboxID, &api.ListFilesQuery{Path: orHome(dir), Cursor: cursor, Limit: api.Ptr(int64(listPage))})
			if err != nil {
				return err
			}
			for _, entry := range page.Items {
				// The names come from the sandbox, and become paths here: none may lead outside the directory.
				if !safeName(entry.Name) {
					quoted, _ := json.Marshal(entry.Name)
					return cli.Fail(fmt.Sprintf("%s listed %s in %s, which isn't safe here", sandboxID, string(quoted), dir))
				}
				rel := entry.Name
				if prefix != "" {
					rel = prefix + "/" + entry.Name
				}
				switch entry.Kind {
				case api.FileEntryKindDirectory:
					if err := visit(entry.Path, rel); err != nil {
						return err
					}
				case api.FileEntryKindFile:
					found = append(found, remoteName{rel, entry.Size > maxFile})
				}
			}
			if page.NextCursor == nil {
				break
			}
			cursor = page.NextCursor
		}
		return nil
	}
	if err := visit(p, ""); err != nil {
		return nil, err
	}
	sort.Slice(found, func(i, j int) bool { return found[i].name < found[j].name })
	return found, nil
}

// downloadTree copies the directory p in the sandbox to target here: from a microVM its small files as one archive and
// the others one at a time, and all of them one at a time from an isolate, or a microVM that can't pack them, which note is
// told.
func downloadTree(ctx context.Context, client *api.Client, sandboxID, p, target string, onFile, note func(string)) (copied, error) {
	done, files, packed, err := downloadTreeArchive(ctx, client, sandboxID, p, target, onFile, note)
	if err == nil && !packed {
		files, err = remoteWalk(ctx, client, sandboxID, p)
	}
	if err != nil {
		return copied{}, err
	}
	var mu sync.Mutex
	lands := under(target)
	err = eachLimited(files, transferConcurrency, func(file remoteName) error {
		local := filepath.Join(append([]string{target}, strings.Split(file.name, "/")...)...)
		_, _, size, err := downloadToFile(ctx, client, sandboxID, remoteJoin(p, file.name), file.large, func(string) (string, error) {
			return local, lands.makeFolders(local)
		}, lands)
		if err != nil {
			return err
		}
		mu.Lock()
		defer mu.Unlock()
		done.Files++
		done.Bytes += size
		if onFile != nil {
			onFile(local)
		}
		return nil
	})
	return done, err
}

// downloadTreeArchive copies the files of up to 1 MiB in the directory p to target as one gzipped tar, which the sandbox
// makes in its /tmp and which is unpacked once all of it is here, and answers the larger files for the caller to copy: each
// streams by itself as fast, without a copy on the sandbox's disk. packed is false, with nothing copied, where there is no
// archive to be had: an isolate; or, which note is told, a key without exec, no GNU tar, a file only root may read, or one
// that takes too long to make.
func downloadTreeArchive(ctx context.Context, client *api.Client, sandboxID, p, target string, onFile, note func(string)) (done copied, larger []remoteName, packed bool, err error) {
	// Asked first, as a command it can't run would turn an isolate made with autoUpgrade into a microVM.
	sandbox, err := client.GetSandbox(ctx, sandboxID)
	if err != nil || sandbox.Type != api.SandboxTypeMicrovm {
		return copied{}, nil, false, ctx.Err()
	}
	// A folder of its own, made first: with it taken away nothing can be written there, so a transfer that is stopped
	// needn't wait for a tar under way.
	staging := "/tmp/.kantel-pull-" + randomID()
	archive, small, large := staging+"/tar", staging+"/small", staging+"/large"
	defer func() {
		_ = client.DeleteFile(context.WithoutCancel(ctx), sandboxID, &api.DeleteFileQuery{Path: &staging})
	}()
	unpacked := func(why error) (copied, []remoteName, bool, error) {
		if ctx.Err() == nil {
			note("kantel: the directory couldn't be sent as one archive (" + why.Error() + "); copying file by file")
		}
		return copied{}, nil, false, ctx.Err()
	}
	if _, err := placeIn(ctx, client, sandboxID, "umask 077 && mkdir "+staging, 30_000); err != nil {
		return unpacked(err)
	}
	// One find puts each file on one of two lists, so one whose size changes meanwhile is still on one. They are kept in
	// files, so find's failing fails the command. A file with several names in the tree goes under each, not as a link to
	// the first. It answers the archive's size on a line of its own, where there are small files to make one of, and then
	// the large ones' names.
	pack := "umask 077 && cd " + ShellQuote(archiveTargetPath(p)) + " && find . -type f ! -path '*/" + path.Base(staging) + "/*'" +
		" \\( -size +" + strconv.Itoa(maxFile) + "c -fprint0 " + large + " -o -fprint0 " + small + " \\)" +
		" && if test -s " + small + "; then tar -I 'gzip -1' -cf " + archive + " --hard-dereference --null -T " + small +
		" && stat -c %s " + archive + "; fi && base64 -w0 " + large
	result, err := client.RunCommand(ctx, sandboxID, api.RunCommandBody{Command: pack, TimeoutMs: api.Ptr(int64(600_000))})
	if err == nil {
		err = commandFailure(sandboxID, result)
	}
	if err == nil && result.Truncated {
		err = errors.New("it holds too many large files to list at once")
	}
	if err != nil {
		return unpacked(err)
	}
	size, list, made := strings.Cut(result.Stdout, "\n")
	if !made {
		list = result.Stdout
	}
	names, err := base64.StdEncoding.DecodeString(strings.TrimSpace(list))
	if err != nil {
		return unpacked(err)
	}
	for _, name := range nul(names) {
		name, err := unpackedName(sandboxID, name)
		if err != nil {
			return copied{}, nil, true, err
		}
		larger = append(larger, remoteName{name, true})
	}
	if !made {
		return copied{}, larger, true, nil
	}
	archived, _ := strconv.ParseInt(size, 10, 64)
	r, err := openRemote(ctx, client, sandboxID, archive, archived > maxFile)
	if err != nil {
		return copied{}, nil, true, err
	}
	// Kept on the disk its files are for, as /tmp may be memory.
	beside := target
	for !isDirectory(beside) && beside != filepath.Dir(beside) {
		beside = filepath.Dir(beside)
	}
	kept, err := spool(ctx, beside, func(w io.Writer) (int64, error) { return r.copyTo(ctx, w) })
	if err != nil {
		return copied{}, nil, true, err
	}
	defer kept.discard()
	done, err = unpackTree(ctx, sandboxID, kept, target, onFile)
	return done, larger, true, err
}

// unpackedName is the name of a file in an archive find's paths made, relative to its directory. It comes from the
// sandbox, and becomes a path here: it may not lead outside the directory.
func unpackedName(sandboxID, name string) (string, error) {
	rel := strings.TrimPrefix(name, "./")
	for _, part := range strings.Split(rel, "/") {
		if !safeName(part) {
			return "", cli.Fail(fmt.Sprintf("%s sent %q, which isn't safe here", sandboxID, name))
		}
	}
	return rel, nil
}

// eachPacked gives each file of a gzipped tar from the sandbox to visit. The sandbox may send what it likes, so anything but
// a file under the directory it is for is refused.
func eachPacked(sandboxID string, archive io.Reader, visit func(name string, content io.Reader) error) error {
	gz, err := gzip.NewReader(archive)
	if err != nil {
		return err
	}
	tr := tar.NewReader(gz)
	for {
		header, err := tr.Next()
		if err == io.EOF {
			// To gzip's own end, whose checksum says that all of it came, as it was sent.
			_, err = io.Copy(io.Discard, gz)
			return err
		}
		if err != nil {
			return err
		}
		name, err := unpackedName(sandboxID, header.Name)
		if err != nil {
			return err
		}
		if header.Typeflag != tar.TypeReg {
			return cli.Fail(fmt.Sprintf("%s sent %q as something other than a file, which isn't safe here", sandboxID, header.Name))
		}
		if err := visit(name, tr); err != nil {
			return err
		}
	}
}

// unpackTree writes the files of a gzipped tar from the sandbox under target, each as a download of its own lands. All of
// the archive is read and checked first, so a damaged one changes nothing here.
func unpackTree(ctx context.Context, sandboxID string, archive io.ReadSeeker, target string, onFile func(string)) (done copied, err error) {
	read := func(visit func(name string, content io.Reader) error) error {
		if _, err := archive.Seek(0, io.SeekStart); err != nil {
			return err
		}
		return eachPacked(sandboxID, archive, visit)
	}
	if err := read(func(string, io.Reader) error { return ctx.Err() }); err != nil {
		return copied{}, err
	}
	lands := under(target)
	err = read(func(name string, content io.Reader) error {
		local := filepath.Join(target, filepath.FromSlash(name))
		if err := lands.makeFolders(local); err != nil {
			return err
		}
		size, err := save(ctx, local, lands, func(dst io.Writer) (int64, error) { return io.Copy(dst, content) })
		if err != nil {
			return err
		}
		done.Files++
		done.Bytes += size
		if onFile != nil {
			onFile(local)
		}
		return nil
	})
	return done, err
}

// remoteIsDirectory says whether p in the sandbox is a directory.
func remoteIsDirectory(ctx context.Context, client *api.Client, sandboxID, p string) (bool, error) {
	entry, err := remoteEntry(ctx, client, sandboxID, p)
	return entry.Kind == api.FileEntryKindDirectory, err
}

// remoteEntry is what is at p in the sandbox, as its parent's listing has it; empty where nothing is.
func remoteEntry(ctx context.Context, client *api.Client, sandboxID, p string) (api.FileEntry, error) {
	if p == "" || p == "/" || p == "~" {
		return api.FileEntry{Kind: api.FileEntryKindDirectory}, nil
	}
	trimmed := strings.TrimRight(p, "/")
	parent, name := path.Dir(trimmed), path.Base(trimmed)
	query := &api.ListFilesQuery{Limit: api.Ptr(int64(listPage))}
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
			return api.FileEntry{}, err
		}
		for _, item := range page.Items {
			if item.Name == name {
				return item, nil
			}
		}
		if page.NextCursor == nil {
			return api.FileEntry{}, nil
		}
		query.Cursor = page.NextCursor
	}
}

// gitRun is what one git ran to.
type gitRun struct {
	code   int
	stdout []byte
	stderr string
}

// runGit runs git in cwd, with env added and input on its stdin; an error only when git couldn't run.
func runGit(cwd string, args []string, env []string, input *string) (gitRun, error) {
	cmd := exec.Command("git", args...)
	cmd.Dir = cwd
	cmd.Env = append(os.Environ(), env...)
	if input != nil {
		cmd.Stdin = strings.NewReader(*input)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	run := gitRun{stdout: stdout.Bytes(), stderr: strings.TrimSpace(stderr.String())}
	var exit *exec.ExitError
	switch {
	case err == nil:
	case errors.As(err, &exit):
		run.code = exit.ExitCode()
		if run.code < 0 {
			run.code = 1
		}
	default:
		return run, err
	}
	return run, nil
}

// nul is git's -z output as its names.
func nul(out []byte) []string {
	var names []string
	for _, name := range strings.Split(string(out), "\x00") {
		if name != "" {
			names = append(names, name)
		}
	}
	return names
}

// randomSuffix is eight hex digits, for names of one operation's own.
func randomSuffix() string {
	var b [4]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// noLinkBelow fails when any part of path below root (root itself aside) is a symbolic link.
func noLinkBelow(root, path string) error {
	rel, err := filepath.Rel(root, path)
	if err != nil || strings.HasPrefix(rel, "..") {
		return cli.Fail(path + " isn't under " + root)
	}
	at := root
	for _, part := range strings.Split(rel, string(filepath.Separator)) {
		at = filepath.Join(at, part)
		info, err := os.Lstat(at)
		if errors.Is(err, fs.ErrNotExist) {
			return nil
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return cli.Fail(at + " is a link, which kantel doesn't write through: move it, or copy to another directory")
		}
	}
	return nil
}
