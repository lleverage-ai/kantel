package kantel

// Files and directories out of a sandbox, each put in place here only once it is whole.

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

var largerThan = regexp.MustCompile(`larger than`)

// downloadProbes remembers fast download paths this sandbox or gateway doesn't offer, shared across a tree's files so
// later large files skip probes that already came back unsupported.
type downloadProbes struct {
	noSignedURL atomic.Bool
}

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
	probes *downloadProbes
}

// openRemote reads the start of the file at p in the sandbox: all of it, for most. Of one known to be large (over 1 MiB)
// it reads nothing, as its stream brings all of it.
func openRemote(ctx context.Context, client *api.Client, sandboxID, p string, large bool) (*remoteFile, error) {
	return openRemoteWith(ctx, client, sandboxID, p, large, nil)
}

func openRemoteWith(ctx context.Context, client *api.Client, sandboxID, p string, large bool, probes *downloadProbes) (*remoteFile, error) {
	r := &remoteFile{client: client, sandboxID: sandboxID, path: p, unread: large, probes: probes}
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
	if (r.unread || int64(len(r.head)) < r.size) && (r.probes == nil || !r.probes.noSignedURL.Load()) {
		var whole bool
		var err error
		if written, whole, err = r.copyBySignedURL(ctx, dst); whole || err != nil {
			return written, err
		}
	}
	if r.unread && written == 0 {
		read, err := openRemoteWith(ctx, r.client, r.sandboxID, r.path, false, r.probes)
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
// which is a secret. Only dst's own failure is an error.
//
// Its declared length is the file's size from then on, as the file may have changed since its first read: a stream cut
// short is always short of it, and ranged reads refuse a file that has changed again. One that declares none isn't used.
func (r *remoteFile) copyBySignedURL(ctx context.Context, dst io.Writer) (int64, bool, error) {
	signed, err := r.client.CreateDownloadURL(ctx, r.sandboxID, api.FileURLBody{Path: r.path})
	if err != nil {
		var apiErr *api.Error
		if r.probes != nil && errors.As(err, &apiErr) && (apiErr.Code == "not_supported" || apiErr.Status == 404 || apiErr.Status == 405) {
			r.probes.noSignedURL.Store(true)
		}
		return 0, false, nil
	}
	req, err := signedRequest(ctx, r.client, http.MethodGet, signed.URL, nil)
	if err != nil {
		return 0, false, nil
	}
	// Never compressed, which would hide its length.
	req.Header.Set("Accept-Encoding", "identity")
	res, err := signedClient(r.client).Do(req)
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

// signedRequest is a request of a signed file URL, made where Kantel answers this CLI, not at the origin the URL names:
// that is the deployment's public address, which may not be reachable from here (hosts' own, or a loopback one where
// none is set).
func signedRequest(ctx context.Context, client *api.Client, method, signed string, body io.Reader) (*http.Request, error) {
	_, token, ok := strings.Cut(signed, "/file-urls/")
	if !ok {
		return nil, errors.New("not a file URL")
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(client.BaseURL, "/")+"/file-urls/"+token, body)
	if err == nil && client.UserAgent != "" {
		req.Header.Set("User-Agent", client.UserAgent)
	}
	return req, err
}

// signedClient makes signedRequest's calls: with no redirect followed, which would send the URL, a secret, on as its
// referrer.
func signedClient(client *api.Client) *http.Client {
	base := client.HTTP
	if base == nil {
		base = api.DefaultHTTP
	}
	plain := *base
	plain.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &plain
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

// downloadToFile copies the file at p in the sandbox, large where it is known to be (openRemote), to where targetFor says, given its absolute path: that path, the
// local one and its size. The local file is written only once all of it has arrived, and stays whose it was. Where a path
// here lands, or that it may not, is for lands to say.
func downloadToFile(ctx context.Context, client *api.Client, sandboxID, p string, large bool, targetFor func(remote string) (string, error), lands landing) (string, string, int64, error) {
	return downloadToFileWith(ctx, client, sandboxID, p, large, targetFor, lands, nil)
}

func downloadToFileWith(ctx context.Context, client *api.Client, sandboxID, p string, large bool, targetFor func(remote string) (string, error), lands landing, probes *downloadProbes) (string, string, int64, error) {
	r, err := openRemoteWith(ctx, client, sandboxID, p, large, probes)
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

// safeName is whether a name from the sandbox is that of one file or directory, leading nowhere else as part of a path here.
func safeName(name string) bool {
	return name != "" && name != "." && name != ".." && !strings.ContainsAny(name, `\/`)
}

// remoteName is a file in a directory of a sandbox: its name relative to that, and whether it is over 1 MiB.
type remoteName struct {
	name  string
	large bool
}

// remoteWalk is the files under p in the sandbox, listing directories up to transferConcurrency at once.
func remoteWalk(ctx context.Context, client *api.Client, sandboxID, p string) ([]remoteName, error) {
	type folder struct{ dir, prefix string }
	// What was listed already: folders by path and by name, as a listing that shifts between its pages says one twice and
	// one may lead back up, and where each file is in found.
	var (
		mu        sync.Mutex
		seenPaths = map[string]bool{p: true}
		seenDirs  = map[string]bool{}
		seenFiles = map[string]int{}
		found     []remoteName
	)
	// keep notes a page's files, and answers those of its folders not seen before.
	keep := func(path string, folders []folder, files []remoteName) []folder {
		mu.Lock()
		defer mu.Unlock()
		seenPaths[path] = true
		var unseen []folder
		for _, sub := range folders {
			// A path that isn't said tells nothing of whether it was seen.
			if seenDirs[sub.prefix] || (sub.dir != "" && seenPaths[sub.dir]) {
				continue
			}
			seenPaths[sub.dir], seenDirs[sub.prefix] = true, true
			unseen = append(unseen, sub)
		}
		for _, f := range files {
			if at, again := seenFiles[f.name]; again {
				found[at] = f
			} else {
				seenFiles[f.name] = len(found)
				found = append(found, f)
			}
		}
		return unseen
	}
	err := walkLimited(ctx, folder{dir: p}, transferConcurrency, func(ctx context.Context, in folder, add func(...folder)) error {
		var cursor *string
		for {
			page, err := client.ListFiles(ctx, sandboxID, &api.ListFilesQuery{Path: orHome(in.dir), Cursor: cursor, Limit: api.Ptr(int64(listPage))})
			if err != nil {
				return err
			}
			var folders []folder
			var files []remoteName
			for _, entry := range page.Items {
				// The names come from the sandbox, and become paths here: none may lead outside the directory.
				if !safeName(entry.Name) {
					quoted, _ := json.Marshal(entry.Name)
					return cli.Fail(fmt.Sprintf("%s listed %s in %s, which isn't safe here", sandboxID, string(quoted), in.dir))
				}
				rel := entry.Name
				if in.prefix != "" {
					rel = in.prefix + "/" + entry.Name
				}
				switch entry.Kind {
				case api.FileEntryKindDirectory:
					folders = append(folders, folder{dir: entry.Path, prefix: rel})
				case api.FileEntryKindFile:
					files = append(files, remoteName{rel, entry.Size > maxFile})
				}
			}
			add(keep(page.Path, folders, files)...)
			if page.NextCursor == nil {
				return nil
			}
			cursor = page.NextCursor
		}
	})
	if err != nil {
		return nil, err
	}
	sort.Slice(found, func(i, j int) bool { return found[i].name < found[j].name })
	return found, nil
}

// downloadTree copies the directory p in the sandbox to target here: from a microVM its small files as one archive and
// the others one at a time, and all of them one at a time from an isolate, or a microVM that can't pack them, which note is
// told.
func downloadTree(ctx context.Context, client *api.Client, sandboxID, p, target string, onFile, note func(string)) (copied, error) {
	var probes downloadProbes
	done, files, packed, err := downloadTreeArchive(ctx, client, sandboxID, p, target, onFile, note, &probes)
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
		_, _, size, err := downloadToFileWith(ctx, client, sandboxID, remoteJoin(p, file.name), file.large, func(string) (string, error) {
			return local, lands.makeFolders(local)
		}, lands, &probes)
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
