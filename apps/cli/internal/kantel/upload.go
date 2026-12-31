package kantel

// Files and directories into a sandbox.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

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

// errUploadURLUnsupported is putBySignedURL's answer when the sandbox, its host, Kantel or a proxy in front won't take
// the upload as one signed stream, so the caller goes on in parts.
var errUploadURLUnsupported = errors.New("signed upload URLs aren't supported here")

// signedURLTarget is the URL of a signed file URL on the address this CLI already talks to, not the origin the URL
// itself names (the deployment's public address, which may not be reachable from here).
func signedURLTarget(client *api.Client, raw string) (string, bool) {
	_, token, ok := strings.Cut(raw, "/file-urls/")
	if !ok || token == "" {
		return "", false
	}
	return strings.TrimRight(client.BaseURL, "/") + "/file-urls/" + token, true
}

// uploadURLOrigin is BaseURL's scheme and host, for unreachable errors without naming a signed URL's secret token.
func uploadURLOrigin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return raw
	}
	return u.Scheme + "://" + u.Host
}

// uploadURLFallbackStatus says whether an HTTP status on CreateUploadURL or the signed PUT means the caller should
// fall back to parts: older gateways (404/405/501), too many concurrent streams (429), or a proxy body limit (413).
func uploadURLFallbackStatus(status int) bool {
	switch status {
	case http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusRequestEntityTooLarge,
		http.StatusTooManyRequests, http.StatusNotImplemented:
		return true
	}
	return false
}

// createUploadURL mints a signed upload URL for p and returns the target on client.BaseURL, or errUploadURLUnsupported
// where signed streams aren't available.
func createUploadURL(ctx context.Context, client *api.Client, sandboxID, p string) (string, error) {
	signed, err := client.CreateUploadURL(ctx, sandboxID, api.FileURLBody{Path: p})
	if err != nil {
		var apiErr *api.Error
		if errors.As(err, &apiErr) && (apiErr.Code == "not_supported" || uploadURLFallbackStatus(apiErr.Status)) {
			return "", errUploadURLUnsupported
		}
		return "", err
	}
	target, ok := signedURLTarget(client, signed.URL)
	if !ok {
		return "", errUploadURLUnsupported
	}
	return target, nil
}

// parseUploadError turns a non-2xx signed upload response into an api.Error without revealing the signed URL.
func parseUploadError(status int, contentType string, answer []byte) *api.Error {
	e := &api.Error{Status: status}
	if strings.Contains(contentType, "application/json") {
		var body struct {
			Error *struct {
				Code    string         `json:"code"`
				Message string         `json:"message"`
				Details map[string]any `json:"details"`
			} `json:"error"`
		}
		if json.Unmarshal(answer, &body) == nil && body.Error != nil {
			e.Code, e.Message, e.Details = body.Error.Code, body.Error.Message, body.Error.Details
		}
	}
	if e.Code == "" {
		if status == http.StatusUnauthorized {
			e.Code = "unauthenticated"
		} else {
			e.Code = "unavailable"
		}
	}
	if e.Message == "" {
		e.Message = fmt.Sprintf("Kantel answered %d", status)
	}
	return e
}

// putSignedURL streams body to a signed upload URL and answers the byte count the server wrote. Expect: 100-continue
// lets a proxy that enforces a request body limit (413) or a busy gateway (429) refuse on the headers before the body
// is sent. No redirect is followed (which would forward the secret token), and no error ever names the signed URL.
// When rewindable is false (a non-seekable archive pipe), fallback statuses only return errUploadURLUnsupported if no
// bytes of body were consumed.
func putSignedURL(ctx context.Context, client *api.Client, target string, body io.Reader, contentLength int64, bodyErr func() error, readBytes func() int64, rewindable bool) (int64, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, target, body)
	if err != nil {
		return 0, errUploadURLUnsupported
	}
	req.ContentLength = contentLength
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("Expect", "100-continue")
	if client.UserAgent != "" {
		req.Header.Set("User-Agent", client.UserAgent)
	}
	var hc http.Client
	if client.HTTP != nil {
		hc = *client.HTTP
	}
	// Go's Transport only waits on Expect: 100-continue when ExpectContinueTimeout > 0 (http.DefaultTransport sets 1s,
	// but a custom Transport may leave it 0 and send the body before a proxy's 413 or gateway's 429 arrives).
	if tr, ok := hc.Transport.(*http.Transport); ok && tr.ExpectContinueTimeout == 0 {
		cloned := tr.Clone()
		cloned.ExpectContinueTimeout = time.Second
		defer cloned.CloseIdleConnections()
		hc.Transport = cloned
	}
	// Never follow a redirect, which would send the signed URL on as a referrer or leak the body elsewhere.
	hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := hc.Do(req)
	if err != nil {
		if bodyErr != nil {
			if berr := bodyErr(); berr != nil {
				return 0, berr
			}
		}
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return 0, &api.UnreachableError{Origin: uploadURLOrigin(client.BaseURL), Err: err}
	}
	defer res.Body.Close()
	answer, rerr := io.ReadAll(io.LimitReader(res.Body, 64*1024))
	if res.StatusCode >= 300 {
		apiErr := parseUploadError(res.StatusCode, res.Header.Get("Content-Type"), answer)
		canFallback := rewindable || readBytes == nil || readBytes() == 0
		isRedirect := res.StatusCode >= 300 && res.StatusCode < 400
		if canFallback && (isRedirect || uploadURLFallbackStatus(res.StatusCode) || apiErr.Code == "not_supported") {
			return 0, errUploadURLUnsupported
		}
		return 0, apiErr
	}
	if bodyErr != nil {
		if berr := bodyErr(); berr != nil {
			return 0, berr
		}
	}
	if rerr != nil {
		return 0, &api.UnreachableError{Origin: uploadURLOrigin(client.BaseURL), Err: rerr}
	}
	var out struct {
		Path string `json:"path"`
		Size *int64 `json:"size"`
	}
	if err := json.Unmarshal(answer, &out); err != nil || out.Size == nil {
		return 0, fmt.Errorf("Kantel's answer to a file upload isn't what this kantel expects")
	}
	return *out.Size, nil
}

type fileDigest struct {
	sum string
	err error
}

// checkedFileReader streams size bytes of f from offset 0 while hashing what it sends, and holds back the final byte
// until a concurrent hash of f and a stat check confirm f hasn't changed while it was read. If f changed, Read fails
// before the HTTP body reaches EOF so the gateway aborts the stream and the sandbox leaves the old file untouched.
type checkedFileReader struct {
	f          *os.File
	size       int64
	modTime    time.Time
	hashCtx    context.Context
	hashCancel context.CancelFunc
	startOnce  sync.Once
	hashWG     sync.WaitGroup
	hashed     chan fileDigest

	mu      sync.Mutex
	offset  int64
	sent    hash.Hash
	checked bool
	err     error
	read    atomic.Int64
}

func newCheckedFileReader(ctx context.Context, f *os.File, size int64, modTime time.Time) *checkedFileReader {
	hctx, cancel := context.WithCancel(ctx)
	return &checkedFileReader{
		f:          f,
		size:       size,
		modTime:    modTime,
		hashCtx:    hctx,
		hashCancel: cancel,
		hashed:     make(chan fileDigest, 1),
		sent:       sha256.New(),
	}
}

func (r *checkedFileReader) startHash() {
	r.startOnce.Do(func() {
		r.hashWG.Add(1)
		go func() {
			defer r.hashWG.Done()
			sum, err := hashFileCtx(r.hashCtx, r.f, r.size)
			r.hashed <- fileDigest{sum, err}
		}()
	})
}

func (r *checkedFileReader) close() {
	r.hashCancel()
	// Hold mu briefly so any in-flight startHash inside Read finishes hashWG.Add before Wait.
	r.mu.Lock()
	r.mu.Unlock()
	r.hashWG.Wait()
}

func (r *checkedFileReader) Error() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.err
}

func (r *checkedFileReader) ReadBytes() int64 { return r.read.Load() }

func (r *checkedFileReader) fail(err error) (int, error) {
	if r.err == nil {
		r.err = err
	}
	return 0, r.err
}

func (r *checkedFileReader) Read(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return 0, r.err
	}
	if len(p) == 0 {
		return 0, nil
	}
	if r.offset >= r.size {
		return 0, io.EOF
	}
	r.startHash()
	// Stream everything up to the last byte so the server cannot commit the upload until we verify f is unchanged.
	if r.offset < r.size-1 {
		want := min(int64(len(p)), r.size-1-r.offset)
		n, err := r.f.ReadAt(p[:want], r.offset)
		if n > 0 {
			r.sent.Write(p[:n])
			r.offset += int64(n)
			r.read.Add(int64(n))
		}
		if err != nil {
			if errors.Is(err, io.EOF) && r.offset < r.size-1 {
				return r.fail(cli.Fail(fmt.Sprintf("%s changed size while it was uploaded (%d of %d bytes)", r.f.Name(), r.offset, r.size)))
			}
			if !errors.Is(err, io.EOF) {
				return r.fail(err)
			}
		}
		if n > 0 {
			return n, nil
		}
	}
	// At the final byte: verify size, mtime and content hash before releasing it.
	var last [1]byte
	n, err := r.f.ReadAt(last[:], r.offset)
	if n != 1 {
		if err == nil || errors.Is(err, io.EOF) {
			return r.fail(cli.Fail(fmt.Sprintf("%s changed size while it was uploaded (%d of %d bytes)", r.f.Name(), r.offset, r.size)))
		}
		return r.fail(err)
	}
	if err != nil && !errors.Is(err, io.EOF) {
		return r.fail(err)
	}
	r.sent.Write(last[:])
	info, err := r.f.Stat()
	if err != nil {
		return r.fail(err)
	}
	if info.Size() != r.size {
		return r.fail(cli.Fail(fmt.Sprintf("%s changed size while it was uploaded (%d of %d bytes)", r.f.Name(), info.Size(), r.size)))
	}
	d := <-r.hashed
	if d.err != nil {
		return r.fail(d.err)
	}
	if d.sum != hex.EncodeToString(r.sent.Sum(nil)) || (!r.modTime.IsZero() && !info.ModTime().Equal(r.modTime)) {
		return r.fail(cli.Fail(fmt.Sprintf("%s changed while it was uploaded", r.f.Name())))
	}
	r.checked = true
	r.offset = r.size
	r.read.Add(1)
	p[0] = last[0]
	return 1, io.EOF
}

// putBySignedURL streams size bytes from f to p via a signed upload URL, checking that f didn't change while read and
// that the server wrote all size bytes. Returns errUploadURLUnsupported when signed uploads aren't supported or a proxy
// refuses the body size, so the caller can fall back to parts.
func putBySignedURL(ctx context.Context, client *api.Client, sandboxID, p string, f *os.File, size int64, modTime time.Time) error {
	target, err := createUploadURL(ctx, client, sandboxID, p)
	if err != nil {
		return err
	}
	reader := newCheckedFileReader(ctx, f, size, modTime)
	defer reader.close()
	written, err := putSignedURL(ctx, client, target, reader, size, reader.Error, reader.ReadBytes, true)
	if err != nil {
		return err
	}
	if written != size {
		return cli.Fail(fmt.Sprintf("uploaded %d of %d bytes to %s", written, size, p))
	}
	return nil
}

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
	return hashFileCtx(context.Background(), f, size)
}

func hashFileCtx(ctx context.Context, f *os.File, size int64) (string, error) {
	h := sha256.New()
	buf := make([]byte, 32*1024)
	var off int64
	for off < size {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		want := int(min(int64(len(buf)), size-off))
		n, err := f.ReadAt(buf[:want], off)
		if n > 0 {
			h.Write(buf[:n])
			off += int64(n)
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return "", err
		}
	}
	if off != size {
		return "", cli.Fail(fmt.Sprintf("%s changed size while it was uploaded (%d of %d bytes)", f.Name(), off, size))
	}
	return hex.EncodeToString(h.Sum(nil)), nil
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
	modTime := info.ModTime()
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
		if spooledInfo, err := f.Stat(); err == nil {
			modTime = spooledInfo.ModTime()
		} else {
			modTime = time.Time{}
		}
	}
	// A signed upload URL writes with the sandbox's default mode (0644); an executable file goes in parts, which carry mode.
	if mode == "" {
		if err := putBySignedURL(ctx, client, sandboxID, remote, f, size, modTime); !errors.Is(err, errUploadURLUnsupported) {
			return size, err
		}
	}
	if err := putPartsFile(ctx, client, sandboxID, remote, f, size, mode); !errors.Is(err, errPartsUnsupported) {
		return size, err
	}
	return size, putFileBase64Parts(ctx, client, sandboxID, remote, f, size, mode)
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
