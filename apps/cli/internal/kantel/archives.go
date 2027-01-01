package kantel

// A directory as one gzipped tar, into a microVM and out of one.

import (
	"archive/tar"
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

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

// packedFirst is whether files (relative to root) are packed here before any of them is sent, as one stream says how long
// it is: large ones, soon packed. Many small ones take longer, and go as they are packed; more than keptArchiveSize would
// take too much room here.
func packedFirst(root string, files []string) bool {
	// So many can't be both, and aren't looked at: the packer looks at each too.
	most := int64(len(files)) * soonPacked
	if most >= keptArchiveSize {
		return false
	}
	var size int64
	for _, file := range files {
		if info, err := os.Stat(filepath.Join(root, file)); err == nil {
			size += info.Size()
		}
		if size > keptArchiveSize {
			return false
		}
	}
	return size > most
}

const (
	soonPacked      = 256 * 1024
	keptArchiveSize = 1024 * 1024 * 1024
)

// uploadTreeArchive copies files (relative to root) into target in a microVM as one gzipped tar, sent in one stream
// (packedFirst) or as it is made (sendArchive), which one command extracts. A tree of many small files is a handful of calls rather than one a file.
// Needs the microVM's shell and tar, so not for an isolate.
func uploadTreeArchive(ctx context.Context, client *api.Client, sandboxID, root string, files []string, target string, onFile func(string)) (result copied, err error) {
	// Flat files in /tmp, not a directory of them: a directory the files API makes is root's, so the sandbox's user
	// couldn't remove the parts from it, while /tmp lets each owner remove their own.
	id := randomID()
	staging := "/tmp/.kantel-push-" + id
	var sent []string
	var done copied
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
	var kept *spooled
	if packedFirst(root, files) {
		// Where it can't be kept here (no room, say) it is packed again as it is sent.
		kept, _ = spool(ctx, "", func(w io.Writer) (int64, error) {
			var size countingWriter
			var err error
			sent, done, err = packTree(io.MultiWriter(w, &size), root, files)
			return int64(size), err
		})
		if kept == nil && ctx.Err() != nil {
			return copied{}, ctx.Err()
		}
	}
	if kept != nil {
		defer kept.discard()
		streamed := false
		if kept.size > firstRawPartSize {
			streamed, err = putBySignedURL(ctx, client, sandboxID, staging+"-000000", kept.File, kept.size, "")
		}
		if !streamed && err == nil {
			err = sendArchive(ctx, client, sandboxID, staging, io.NewSectionReader(kept, 0, kept.size))
		}
	} else {
		reader, writer := io.Pipe()
		go func() {
			// The pipe's reader sees the packer's end: EOF when it finished, else its error.
			var err error
			sent, done, err = packTree(writer, root, files)
			writer.CloseWithError(err)
		}()
		err = sendArchive(ctx, client, sandboxID, staging, reader)
		reader.CloseWithError(errStopPacking)
	}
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

// downloadTreeArchive copies the files of up to 1 MiB in the directory p to target as one gzipped tar, which the sandbox
// makes in its /tmp and which is unpacked once all of it is here, and answers the larger files for the caller to copy: each
// streams by itself as fast, without a copy on the sandbox's disk. packed is false, with nothing copied, where there is no
// archive to be had: an isolate; or, which note is told, a key without exec, no GNU tar, a file only root may read, or one
// that takes too long to make.
func downloadTreeArchive(ctx context.Context, client *api.Client, sandboxID, p, target string, onFile, note func(string), probes *downloadProbes) (done copied, larger []remoteName, packed bool, err error) {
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
	r, err := openRemoteWith(ctx, client, sandboxID, archive, archived > maxFile, probes)
	if err != nil {
		return copied{}, nil, true, err
	}
	// Kept on the disk its files are for, as /tmp may be memory.
	beside := target
	for !isDirectory(beside) && beside != filepath.Dir(beside) {
		beside = filepath.Dir(beside)
	}
	kept, err := spool(ctx, beside, func(w io.Writer) (int64, error) {
		return checkingPacked(sandboxID, w, func(w io.Writer) (int64, error) { return r.copyTo(ctx, w) })
	})
	if err != nil {
		return copied{}, nil, true, err
	}
	defer kept.discard()
	done, err = unpackTree(ctx, sandboxID, io.NewSectionReader(kept, 0, kept.size), target, onFile)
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

// checkingPacked has fill write an archive from the sandbox to w, and reads all of it through as it comes, to gzip's sum at
// its end: it fails where the archive is damaged or holds what isn't safe here, before any of it is unpacked.
func checkingPacked(sandboxID string, w io.Writer, fill func(io.Writer) (int64, error)) (int64, error) {
	reader, writer := io.Pipe()
	checked := make(chan error, 1)
	go func() {
		err := eachPacked(sandboxID, reader, func(string, io.Reader) error { return nil })
		// Ends the download too, where there is something wrong with it.
		reader.CloseWithError(err)
		checked <- err
	}()
	size, err := fill(io.MultiWriter(w, writer))
	writer.CloseWithError(err)
	return size, cmp.Or(err, <-checked)
}

// unpackTree writes the files of a gzipped tar from the sandbox under target, each as a download of its own lands. The
// archive is one checkingPacked has read through, so a damaged one changes nothing here.
func unpackTree(ctx context.Context, sandboxID string, archive io.Reader, target string, onFile func(string)) (done copied, err error) {
	lands := under(target)
	err = eachPacked(sandboxID, archive, func(name string, content io.Reader) error {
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
