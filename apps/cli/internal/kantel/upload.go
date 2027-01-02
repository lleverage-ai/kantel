package kantel

// Files and directories into a sandbox.

import (
	"bytes"
	"cmp"
	"context"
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

// writeBody is a file's write: as text where it is (and its JSON stays within maxBody), else base64.
func writeBody(p string, content []byte, mode string) api.WriteFileBody {
	body := api.WriteFileBody{Path: p}
	if mode != "" {
		body.Mode = &mode
	}
	if text, ok := textOf(content); ok {
		body.Content, body.Encoding = text, api.Ptr(api.FileEncodingUtf8)
		// Go's json.Marshal escapes <, > and & as six-byte sequences; fall back to base64 if escaping pushes the
		// request past maxBody.
		if len(p)*6+len(content)*6+128 <= maxBody {
			return body
		}
		if raw, err := json.Marshal(body); err == nil && len(raw) <= maxBody {
			return body
		}
	}
	body.Content, body.Encoding = base64.StdEncoding.EncodeToString(content), api.Ptr(api.FileEncodingBase64)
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

// uploadProbes remembers fast upload paths this sandbox or gateway doesn't offer, shared across a tree's files so
// later large files skip probes that already came back unsupported.
type uploadProbes struct {
	noSignedURL atomic.Bool
	noRawParts  atomic.Bool
}

// putBySignedURL streams size bytes from f to p by a signed upload URL, and answers whether p is that file now. Its
// failure is no error, for the reasons copyBySignedURL's isn't: nothing is at p until all of it has arrived, so parts
// begin again and say what is wrong. That f changed as it was read is one. An older Kantel, or gateway, heeds no mode and
// doesn't say it did: p isn't f until it has its mode.
func putBySignedURL(ctx context.Context, client *api.Client, sandboxID, p string, f *os.File, size int64, mode string) (bool, error) {
	return putBySignedURLWith(ctx, client, sandboxID, p, f, size, mode, nil)
}

func putBySignedURLWith(ctx context.Context, client *api.Client, sandboxID, p string, f *os.File, size int64, mode string, probes *uploadProbes) (bool, error) {
	was, err := f.Stat()
	if err != nil {
		return false, err
	}
	ask := api.UploadURLBody{Path: p}
	if mode != "" {
		ask.Mode = &mode
	}
	signed, err := client.CreateUploadURL(ctx, sandboxID, ask)
	if err != nil {
		var apiErr *api.Error
		if probes != nil && errors.As(err, &apiErr) && (apiErr.Code == "not_supported" || apiErr.Status == 404 || apiErr.Status == 405) {
			probes.noSignedURL.Store(true)
		}
		return false, nil
	}
	if Deref(signed.Mode) != mode {
		return false, nil
	}
	body := &steadyFile{f: f, size: size, was: was}
	res, err := putSigned(ctx, client, signed.URL, body)
	if body.changed.Load() {
		return false, cli.Fail(f.Name() + " changed while it was uploaded")
	}
	if err != nil {
		return false, ctx.Err()
	}
	defer res.Body.Close()
	var written struct {
		Size int64  `json:"size"`
		Mode string `json:"mode"`
	}
	return res.StatusCode == http.StatusOK && json.NewDecoder(io.LimitReader(res.Body, 64*1024)).Decode(&written) == nil &&
		written.Size == size && written.Mode == mode, nil
}

// putSigned sends body to a signed upload URL.
func putSigned(ctx context.Context, client *api.Client, signed string, body *steadyFile) (*http.Response, error) {
	req, err := signedRequest(ctx, client, http.MethodPut, signed, body)
	if err != nil {
		return nil, err
	}
	req.ContentLength = body.size
	// Asked first: a proxy that takes no body this long, or a gateway already streaming as many files as it may, says so
	// before any of it is sent.
	req.Header.Set("Expect", "100-continue")
	return signedClient(client).Do(req)
}

// steadyFile reads size bytes of f, failing rather than giving the last of them where f is no longer as it was: the
// upload is then short of its length, and what was in the sandbox stays.
type steadyFile struct {
	f    *os.File
	size int64
	was  fs.FileInfo
	at   int64
	// Read by the upload's caller, which may have its answer while the body is still being sent.
	changed atomic.Bool
}

func (s *steadyFile) Read(p []byte) (int, error) {
	if s.at >= s.size {
		return 0, io.EOF
	}
	n, err := s.f.ReadAt(p[:min(int64(len(p)), s.size-s.at)], s.at)
	s.at += int64(n)
	if err != nil && err != io.EOF {
		return 0, err
	}
	if err == io.EOF || s.at == s.size {
		now, err := s.f.Stat()
		if err != nil {
			return 0, err
		}
		if s.at < s.size || now.Size() != s.was.Size() || !now.ModTime().Equal(s.was.ModTime()) {
			s.changed.Store(true)
			return 0, io.ErrUnexpectedEOF
		}
	}
	return n, nil
}

// partsUpload is one file going up in raw parts (files/parts) to p.
type partsUpload struct {
	client           *api.Client
	sandboxID, p, id string
}

// begin sends the first part, of firstRawPartSize. errPartsUnsupported when it is refused as not_supported (an isolate, an
// older host or image) or the route isn't there (an older Kantel).
func (u *partsUpload) begin(ctx context.Context, part io.ReadSeeker) error {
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

// partTries is how many times a part is sent to a Kantel with no room for it, each after that has waited for some.
const partTries = 10

// write sends the part at offset, again where Kantel has too many on their way and says when to come back: a part sent
// again writes the same.
func (u *partsUpload) write(ctx context.Context, offset int64, part io.ReadSeeker) error {
	for try := 1; ; try++ {
		_, err := u.client.WriteFilePart(ctx, u.sandboxID, &api.WriteFilePartQuery{Path: &u.p, Upload: &u.id, Offset: &offset},
			part, "application/octet-stream")
		var apiErr *api.Error
		if !errors.As(err, &apiErr) || apiErr.Code != "exhausted" || try == partTries {
			return err
		}
		// A full disk is exhausted too, and says no such thing.
		seconds, _ := apiErr.Details["retryAfterSeconds"].(float64)
		if seconds <= 0 {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(api.Spread(time.Duration(seconds * float64(time.Second)))):
		}
		if _, err := part.Seek(0, io.SeekStart); err != nil {
			return err
		}
	}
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
// a file beside p and renames to p. So p is the old file or the whole new one at every moment, whatever ends the command,
// and is replaced as every other way of sending a file replaces it: a link at p goes, and not what it leads to, and the new
// file has mode, or 0644. The command takes away what it used however it ends, unless it is killed, and what never got to
// it is taken away here.
func putFileBase64Parts(ctx context.Context, client *api.Client, sandboxID, p string, f *os.File, size int64, mode string) error {
	// Each upload's files have names of their own, so they never take the place of a file beside the target, nor of
	// another upload's.
	name := p + ".kantel-part-" + randomSuffix()
	names, err := sendBase64Parts(ctx, client, sandboxID, name, f, size)
	target, whole, parts := shellPath(p), shellPath(name), shellPaths(names)
	ended := true
	if err == nil {
		// mv would put the file into a directory, one made while the parts are joined too: its -T never does. An isolate's mv
		// has none, and there nothing else runs meanwhile.
		ended, err = placeIn(ctx, client, sandboxID, "exactly=; if mv --help 2>&1 | grep -q -e -T; then exactly=-T; fi; "+
			"if [ -d "+target+" ]; then echo "+target+"\" is a directory\" >&2; (exit 1); "+
			"else cat "+parts+" > "+whole+" && chmod "+cmp.Or(mode, "0644")+" "+whole+" && mv -f $exactly "+whole+" "+target+"; fi; "+
			"s=$?; rm -f "+whole+" "+parts+"; exit $s", 120_000)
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
		if err := writePart(ctx, client, sandboxID, part, buf[:n]); err != nil {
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
	size, _, err := uploadFileWith(ctx, client, sandboxID, local, remote, nil)
	return size, err
}

// uploadFileWith is uploadFile, which answers where the file is too: its absolute path in the sandbox, as a file sent in one
// call is answered with, or "" for a larger one.
func uploadFileWith(ctx context.Context, client *api.Client, sandboxID, local, remote string, probes *uploadProbes) (size int64, at string, err error) {
	// It may be a pipe, as <(command) is: both opening and reading one wait for whoever writes it.
	f, err := untilStopped(ctx, func() (*os.File, error) { return os.Open(local) })
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return 0, "", err
	}
	size = info.Size()
	mode := modeFromInfo(info)
	if size <= maxFile {
		content, err := untilStopped(ctx, func() ([]byte, error) { return io.ReadAll(io.LimitReader(f, maxFile+1)) })
		if err != nil {
			return 0, "", err
		}
		if len(content) <= maxFile {
			written, err := client.WriteFile(ctx, sandboxID, writeBody(remote, content, mode))
			if err != nil {
				return 0, "", err
			}
			return int64(len(content)), written.Path, nil
		}
		// More came than its size says: a pipe, a file under /proc, one still being written. What it holds is what is read
		// from it, once, so that is kept and sent.
		kept, err := spool(ctx, "", func(w io.Writer) (int64, error) {
			return io.Copy(w, io.MultiReader(bytes.NewReader(content), f))
		})
		if err != nil {
			return 0, "", err
		}
		defer kept.discard()
		f, size = kept.File, kept.size
	}
	if probes == nil || !probes.noSignedURL.Load() {
		if done, err := putBySignedURLWith(ctx, client, sandboxID, remote, f, size, mode, probes); done || err != nil {
			return size, "", err
		}
	}
	if probes == nil || !probes.noRawParts.Load() {
		if err := putPartsFile(ctx, client, sandboxID, remote, f, size, mode); !errors.Is(err, errPartsUnsupported) {
			return size, "", err
		}
		if probes != nil {
			probes.noRawParts.Store(true)
		}
	}
	return size, "", putFileBase64Parts(ctx, client, sandboxID, remote, f, size, mode)
}

// uploadTree copies files (relative to root) into target in the sandbox, file by file. Deleted local files are left
// out quietly. It answers how much went, where it failed part way too, and where to: target's absolute path, where a file's
// write said it, else target as it is.
func uploadTree(ctx context.Context, client *api.Client, sandboxID, root string, files []string, target string, onFile func(string)) (done copied, to string, err error) {
	var mu sync.Mutex
	var probes uploadProbes
	to = target
	err = eachLimited(files, transferConcurrency, func(file string) error {
		local := filepath.Join(root, file)
		info, err := os.Stat(local)
		if err != nil || !info.Mode().IsRegular() {
			return nil // Tracked by git but deleted here.
		}
		remote := remoteJoin(target, file)
		size, at, err := uploadFileWith(ctx, client, sandboxID, local, remote, &probes)
		if err != nil {
			return err
		}
		mu.Lock()
		defer mu.Unlock()
		done.Files++
		done.Bytes += size
		if dir, ok := strings.CutSuffix(at, "/"+filepath.ToSlash(file)); ok && strings.HasPrefix(dir, "/") {
			to = dir
		}
		if onFile != nil {
			onFile(remote)
		}
		return nil
	})
	return done, to, err
}

// smallTree reports whether existing regular files in files fit in one parallel wave of single-call writes (at most
// transferConcurrency files, each and in total within maxFile) rather than packing and extracting an archive, and
// whether any regular file is present to send.
func smallTree(root string, files []string) (small, hasFiles bool) {
	var count int
	var total int64
	for _, file := range files {
		info, err := os.Stat(filepath.Join(root, file))
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		count++
		if count > transferConcurrency || info.Size() > maxFile {
			return false, true
		}
		total += info.Size()
		if total > maxFile {
			return false, true
		}
	}
	return true, count > 0
}

// uploadTreeTo copies files into target as the sandbox takes it best: one by one for a few small files or into an isolate,
// one tar into a microVM for larger trees. It answers where they went too: target made absolute, or as it is where neither
// a write nor the sandbox, which the key may not read, says under which home.
func uploadTreeTo(c *cli.Context, client *api.Client, sandboxID, root string, files []string, target string, onFile func(string)) (copied, string, error) {
	ctx := c.Ctx
	small, hasFiles := smallTree(root, files)
	if small && hasFiles {
		// Whatever the sandbox is, so it isn't asked for.
		return uploadTree(ctx, client, sandboxID, root, files, target, onFile)
	}
	microvm, to := false, target
	sandbox, err := client.GetSandbox(ctx, sandboxID)
	if err != nil {
		// A key that may write files but not read the sandbox (no sandboxes:read) still pushes, one file at a time.
		var apiErr *api.Error
		if !errors.As(err, &apiErr) || apiErr.Code != "forbidden" {
			return copied{}, "", err
		}
	} else {
		microvm, to = sandbox.Type == api.SandboxTypeMicrovm, underHome(homeOf(sandbox), target)
	}
	if !small && microvm && archiveFits(ctx, client, sandboxID, target) {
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
	done, at, err := uploadTree(ctx, client, sandboxID, root, files, target, onFile)
	if !strings.HasPrefix(to, "/") {
		to = at
	}
	return done, to, err
}
