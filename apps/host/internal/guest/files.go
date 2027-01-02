package guest

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Files read, written, deleted and listed. Those written in parts are in parts.go, archives in extract.go.

func cleanPath(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("path is required")
	}
	if !strings.HasPrefix(raw, "/") {
		raw = "/home/user/" + raw
	}
	return filepath.Clean(raw), nil
}

func (s *Server) readFile(w http.ResponseWriter, r *http.Request) {
	path, err := cleanPath(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, 400, err)
		return
	}
	f, err := os.Open(path)
	if err != nil {
		status := 500
		if errors.Is(err, fs.ErrNotExist) {
			status = 404
		}
		fail(w, status, err)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.IsDir() {
		fail(w, 400, fmt.Errorf("%s is a directory", path))
		return
	}
	w.Header().Set("content-type", "application/octet-stream")
	w.Header().Set("x-file-mode", strconv.FormatUint(uint64(info.Mode().Perm()), 8))
	// A ranged read (?offset=&length=): at most length bytes from offset, with the whole file's size in x-file-size,
	// which also tells the host this agent reads ranges (an older one sends the whole file and no x-file-size).
	offset, length, err := fileRange(r.URL.Query())
	if err != nil {
		fail(w, 400, err)
		return
	}
	if length == 0 {
		w.Header().Set("content-length", strconv.FormatInt(info.Size(), 10))
		_, _ = io.Copy(w, f)
		return
	}
	size := info.Size()
	offset = min(offset, size)
	n := min(length, size-offset)
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		fail(w, 500, err)
		return
	}
	w.Header().Set("x-file-size", strconv.FormatInt(size, 10))
	w.Header().Set("x-file-revision", fileRevision(info))
	w.Header().Set("content-length", strconv.FormatInt(n, 10))
	_, _ = io.CopyN(w, f, n)
}

// fileRevision is another once the file is replaced, as every write here does by a rename, or written to in place.
func fileRevision(info fs.FileInfo) string {
	var inode uint64
	if st, ok := info.Sys().(*syscall.Stat_t); ok {
		inode = st.Ino
	}
	return fmt.Sprintf("%x-%x", inode, info.ModTime().UnixNano())
}

// fileRange is a read's offset and length; a length of 0 is the whole file.
func fileRange(q url.Values) (offset, length int64, err error) {
	parse := func(name string) (int64, error) {
		raw := q.Get(name)
		if raw == "" {
			return 0, nil
		}
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 0 {
			return 0, fmt.Errorf("%s must be a whole number of bytes, not %q", name, raw)
		}
		return n, nil
	}
	if offset, err = parse("offset"); err != nil {
		return 0, 0, err
	}
	length, err = parse("length")
	return offset, length, err
}

func (s *Server) writeFile(w http.ResponseWriter, r *http.Request) { s.putFile(w, r, false) }

// writeNewFile is writeFile where nothing is at the path. It is a route of its own, as an agent from before it would
// drop a parameter it doesn't know and replace what is there.
func (s *Server) writeNewFile(w http.ResponseWriter, r *http.Request) { s.putFile(w, r, true) }

// refuseThere refuses a file that was only to be put where nothing is, for what is at path: 412 for a file or a link,
// which could be replaced, and 409 for a directory, which couldn't.
func refuseThere(w http.ResponseWriter, path string, there fs.FileInfo) {
	if there != nil && there.IsDir() {
		fail(w, http.StatusConflict, fmt.Errorf("%s is a directory", path))
		return
	}
	fail(w, http.StatusPreconditionFailed, fmt.Errorf("there is already a file at %s", path))
}

// renameNew renames from to to only where nothing is at to, in one step. Another's file made at any moment before is
// kept, and so is a link, wherever it leads.
func renameNew(from, to string) error {
	return unix.Renameat2(unix.AT_FDCWD, from, unix.AT_FDCWD, to, unix.RENAME_NOREPLACE)
}

func (s *Server) putFile(w http.ResponseWriter, r *http.Request, ifAbsent bool) {
	path, err := cleanPath(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, 400, err)
		return
	}
	if ifAbsent {
		// Before any of a large file is taken, and before directories are made for it. renameNew is what decides.
		if there, err := os.Lstat(path); err == nil {
			// Else the server waits for more of the body before it sends a refusal, and its sender may be slow.
			w.Header().Set("connection", "close")
			refuseThere(w, path, there)
			return
		}
	}
	mode := os.FileMode(0o644)
	if raw := r.URL.Query().Get("mode"); raw != "" {
		if n, err := strconv.ParseUint(raw, 8, 32); err == nil {
			mode = os.FileMode(n)
		}
	}
	uid, gid := s.owner(r.URL.Query().Get("user"))
	// Each directory it makes is the file's owner's, as the file is: a root-owned one would leave the user unable to
	// write beside the file (pnpm install in a pushed repository, or joining a large file's parts in it).
	// Only root can give them away; an agent that isn't (a test) leaves them its own, as the file's chown below does.
	dirUID, dirGID := uid, gid
	if os.Geteuid() != 0 {
		dirUID, dirGID = -1, -1
	}
	if err := mkdirAllOwned(filepath.Dir(path), dirUID, dirGID); err != nil {
		fail(w, 500, err)
		return
	}
	// Its own file beside the destination, so writes at once (a long streamed one, a short one) never share one: only
	// a write that got all of its body moves its file into place, and nothing still writing has it open.
	f, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".kantel-*")
	if err != nil {
		fail(w, 500, err)
		return
	}
	tmp := f.Name()
	n, err := io.Copy(f, r.Body)
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		_ = os.Chmod(tmp, mode)
		_ = os.Chown(tmp, uid, gid)
		if ifAbsent {
			err = renameNew(tmp, path)
		} else {
			err = os.Rename(tmp, path)
		}
	}
	if err != nil {
		_ = os.Remove(tmp)
		switch {
		case ifAbsent && errors.Is(err, unix.EEXIST):
			there, _ := os.Lstat(path)
			refuseThere(w, path, there)
		case ifAbsent && (errors.Is(err, unix.EINVAL) || errors.Is(err, unix.ENOSYS)):
			// A filesystem of the user's (some FUSE ones) that can't.
			fail(w, http.StatusNotImplemented, fmt.Errorf("the filesystem of %s can't put a file only where there is none", path))
		default:
			fail(w, 500, err)
		}
		return
	}
	writeJSON(w, 200, map[string]any{"path": path, "size": n})
}

func (s *Server) deleteFile(w http.ResponseWriter, r *http.Request) {
	path, err := cleanPath(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, 400, err)
		return
	}
	if path == "/" {
		fail(w, 400, errors.New("refusing to delete /"))
		return
	}
	if r.URL.Query().Get("recursive") == "true" {
		err = os.RemoveAll(path)
	} else {
		err = os.Remove(path)
	}
	if err != nil {
		status := 500
		if errors.Is(err, fs.ErrNotExist) {
			status = 404
		}
		fail(w, status, err)
		return
	}
	writeJSON(w, 200, map[string]bool{"ok": true})
}

func entryFor(path string, info fs.FileInfo) proto.FileEntry {
	entry := proto.FileEntry{Name: info.Name(), Path: path, Size: info.Size(), Mode: uint32(info.Mode().Perm()), ModTime: info.ModTime().UnixMilli()}
	switch {
	case info.Mode()&fs.ModeSymlink != 0:
		entry.Type = "symlink"
		entry.Target, _ = os.Readlink(path)
	case info.IsDir():
		entry.Type = "dir"
	case info.Mode().IsRegular():
		entry.Type = "file"
	default:
		entry.Type = "other"
	}
	return entry
}

func (s *Server) listFiles(w http.ResponseWriter, r *http.Request) {
	path, err := cleanPath(r.URL.Query().Get("path"))
	if err != nil {
		fail(w, 400, err)
		return
	}
	// A page (proto.FilePage), or without a limit the whole directory.
	limit := 0
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if limit, err = strconv.Atoi(raw); err != nil || limit <= 0 {
			fail(w, 400, errors.New("limit must be a positive number"))
			return
		}
	}
	entries, err := os.ReadDir(path)
	if err != nil {
		status := 500
		if errors.Is(err, fs.ErrNotExist) {
			status = 404
		}
		fail(w, status, err)
		return
	}
	list := proto.FileList{Paged: limit > 0}
	if limit > 0 {
		// ReadDir sorts by name. Only the page's entries are inspected: that is what costs, in a directory of thousands.
		after := r.URL.Query().Get("after")
		entries = entries[sort.Search(len(entries), func(i int) bool { return entries[i].Name() > after }):]
		if len(entries) > limit {
			entries = entries[:limit]
			list.Next = []byte(entries[limit-1].Name())
		}
	}
	list.Entries = make([]proto.FileEntry, 0, len(entries))
	for _, e := range entries {
		info, err := e.Info()
		if err != nil {
			continue
		}
		list.Entries = append(list.Entries, entryFor(filepath.Join(path, e.Name()), info))
	}
	writeJSON(w, 200, list)
}
