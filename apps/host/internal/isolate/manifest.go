package isolate

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"unicode/utf8"

	"github.com/lleverage-ai/kantel/apps/host/internal/fsutil"
	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
)

// Entry is one path in a manifest (the same shape as images/isolate-host/src/sandbox.ts's ManifestEntry).
type Entry struct {
	Kind   string `json:"kind"`
	SHA    string `json:"sha,omitempty"`
	Size   int64  `json:"size,omitempty"`
	Mode   uint32 `json:"mode,omitempty"`
	Target string `json:"target,omitempty"`
}

// Manifest is a sandbox's files: path (relative to /workspace) → entry.
type Manifest map[string]Entry

// loadManifest returns the sandbox's manifest and, when available, its canonical compact JSON encoding. Callers must
// not mutate either; writers clone the manifest and replace s.man only once the new manifest is on disk. Under mu.
func (s *sandbox) loadManifest() (Manifest, json.RawMessage, error) {
	if s.man != nil {
		return s.man, s.manRaw, nil
	}
	man, raw, err := readManifestWithRaw(filepath.Join(s.dir, "manifest.json"))
	if err != nil {
		return nil, nil, fmt.Errorf("the files of sandbox %s can't be read: %w", s.meta.ID, err)
	}
	s.keepWithRaw(man, raw)
	return man, raw, nil
}

// manifest is the sandbox's manifest, kept in memory once read (keepWithRaw). Callers must not mutate it; writers
// clone it and replace s.man only once the new manifest is on disk. Under mu.
func (s *sandbox) manifest() (Manifest, error) {
	man, _, err := s.loadManifest()
	return man, err
}

// manifestRaw is the sandbox's manifest and its compact JSON encoding, both kept in memory once produced (keepWithRaw).
// Callers must not mutate either. Under mu.
func (s *sandbox) manifestRaw() (Manifest, json.RawMessage, error) {
	man, raw, err := s.loadManifest()
	if err != nil {
		return nil, nil, err
	}
	if raw == nil {
		raw, err = json.Marshal(man)
		if err != nil {
			return nil, nil, err
		}
		if s.man != nil {
			s.manRaw = raw
		}
	}
	return man, raw, nil
}

// dropManifest clears both the decoded manifest and its cached JSON encoding. Under mu.
func (s *sandbox) dropManifest() {
	s.man, s.manRaw = nil, nil
}

// keepWithRaw keeps the manifest on the disk and its compact JSON encoding in memory, unless the sandbox is stopped:
// a host has many more of those than run, and few are read before they start again, but for one an upgrade holds still,
// every file of which is. Under mu.
func (s *sandbox) keepWithRaw(man Manifest, raw json.RawMessage) {
	if s.meta.State == proto.StateStopped && s.meta.Frozen == "" {
		s.dropManifest()
		return
	}
	s.man, s.manRaw = man, raw
}

// writeManifestFile encodes man once as compact JSON — byte-for-byte what /exec sends to the runtime — and writes it
// durably to path, returning the encoded bytes for keepWithRaw.
func writeManifestFile(path string, man Manifest) (json.RawMessage, error) {
	if man == nil {
		man = Manifest{}
	}
	raw, err := json.Marshal(man)
	if err != nil {
		return nil, err
	}
	if err := fsutil.WriteFileDurably(path, raw, 0o600); err != nil {
		return nil, err
	}
	return raw, nil
}

// readManifest reads a manifest. One that isn't there is an error (fs.ErrNotExist), as one that can't be read: whatever has
// a record had its manifest written before that, and a workspace with no files has one that says so.
func readManifest(path string) (Manifest, error) {
	man, _, err := readManifestWithRaw(path)
	return man, err
}

// readManifestWithRaw reads a manifest and retains the bytes read from disk when they are guaranteed byte-for-byte
// identical to json.Marshal(man). Indented files from older hosts, null, zero omitempty fields, extra fields or
// non-canonical encodings return a nil raw slice so manifestRaw marshals them instead.
func readManifestWithRaw(path string) (Manifest, json.RawMessage, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, err
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, nil, err
	}
	if m == nil {
		return Manifest{}, nil, nil
	}
	if isCanonicalManifest(raw, m) {
		return m, json.RawMessage(raw), nil
	}
	return m, nil, nil
}

// isCanonicalManifest reports whether raw (already unmarshalled into man) is guaranteed byte-for-byte identical to
// json.Marshal(man): sorted keys, Entry's exact field order with zero omitempty fields omitted, no whitespace outside
// strings, and only unescaped UTF-8 strings that Go's json.Marshal emits verbatim.
func isCanonicalManifest(raw []byte, man Manifest) bool {
	if len(raw) < 2 || raw[0] != '{' || raw[len(raw)-1] != '}' {
		return false
	}
	if len(raw) == 2 {
		return len(man) == 0
	}
	i, count := 1, 0
	var prevKey []byte
	for {
		keyEnd, ok := scanCanonicalString(raw, i)
		if !ok {
			return false
		}
		key := raw[i+1 : keyEnd-1]
		if count > 0 && bytes.Compare(key, prevKey) <= 0 {
			return false
		}
		prevKey = key
		count++
		i, ok = consumeLiteral(raw, keyEnd, `:{"kind":`)
		if !ok {
			return false
		}
		if i, ok = scanCanonicalString(raw, i); !ok {
			return false
		}
		if next, matched := consumeLiteral(raw, i, `,"sha":`); matched {
			end, ok := scanCanonicalString(raw, next)
			if !ok || end == next+2 {
				return false
			}
			i = end
		}
		if next, matched := consumeLiteral(raw, i, `,"size":`); matched {
			end, ok := scanCanonicalInt(raw, next, true)
			if !ok {
				return false
			}
			i = end
		}
		if next, matched := consumeLiteral(raw, i, `,"mode":`); matched {
			end, ok := scanCanonicalInt(raw, next, false)
			if !ok {
				return false
			}
			i = end
		}
		if next, matched := consumeLiteral(raw, i, `,"target":`); matched {
			end, ok := scanCanonicalString(raw, next)
			if !ok || end == next+2 {
				return false
			}
			i = end
		}
		if i >= len(raw) || raw[i] != '}' {
			return false
		}
		i++
		if i == len(raw)-1 {
			return count == len(man)
		}
		if i >= len(raw) || raw[i] != ',' {
			return false
		}
		i++
	}
}

// scanCanonicalString scans a JSON string literal starting at raw[i] that Go's json.Marshal would emit byte-for-byte
// without escapes (no backslashes, control characters, HTML-escaped <, >, &, invalid UTF-8, or U+2028/U+2029).
func scanCanonicalString(raw []byte, i int) (int, bool) {
	if i >= len(raw) || raw[i] != '"' {
		return 0, false
	}
	for j := i + 1; j < len(raw); {
		b := raw[j]
		if b == '"' {
			return j + 1, true
		}
		if b < 0x20 || b == '\\' || b == '<' || b == '>' || b == '&' {
			return 0, false
		}
		if b < utf8.RuneSelf {
			j++
			continue
		}
		r, size := utf8.DecodeRune(raw[j:])
		if (r == utf8.RuneError && size == 1) || r == '\u2028' || r == '\u2029' {
			return 0, false
		}
		j += size
	}
	return 0, false
}

// scanCanonicalInt scans a non-zero decimal integer at raw[i] (negative allowed only for signed fields).
func scanCanonicalInt(raw []byte, i int, allowNeg bool) (int, bool) {
	if i >= len(raw) {
		return 0, false
	}
	if allowNeg && raw[i] == '-' {
		i++
		if i >= len(raw) {
			return 0, false
		}
	}
	if raw[i] < '1' || raw[i] > '9' {
		return 0, false
	}
	for i++; i < len(raw) && raw[i] >= '0' && raw[i] <= '9'; i++ {
	}
	return i, true
}

func consumeLiteral(raw []byte, i int, lit string) (int, bool) {
	if len(raw)-i < len(lit) || string(raw[i:i+len(lit)]) != lit {
		return 0, false
	}
	return i + len(lit), true
}

// readManifestOf is a sandbox's manifest to read, with its account, and while an upgrade holds it still its names by
// directory (nil otherwise: each change would have them made again). None of them is ever changed, so nothing is held
// while they are read, or the files they name.
func (m *Manager) readManifestOf(id string) (account string, man Manifest, children map[string][]string, err error) {
	s, err := m.get(id)
	if err != nil {
		return "", nil, nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if man, err = s.manifest(); err != nil {
		return "", nil, nil, err
	}
	if s.meta.Frozen != "" && s.children == nil {
		s.man, s.children = man.byDirectory()
		s.manRaw = nil
		man = s.man
	}
	return s.meta.Owner, man, s.children, nil
}

// parentOf is the directory the entry at key is in, "" for the workspace's top.
func parentOf(key string) string {
	if dir := path.Dir(key); dir != "." && dir != "/" {
		return dir
	}
	return ""
}

// byDirectory is man's names by the directory they are in, and man with a directory where one is only implied by what is
// under it: a walk down from the top, as an upgrade to another host makes, finds every entry.
func (man Manifest) byDirectory() (Manifest, map[string][]string) {
	whole, children := maps.Clone(man), map[string][]string{}
	for key := range man {
		children[parentOf(key)] = append(children[parentOf(key)], key)
		for dir := parentOf(key); dir != "" && dir != ".."; dir = parentOf(dir) {
			if _, ok := whole[dir]; ok {
				break
			}
			whole[dir] = Entry{Kind: "dir"}
			children[parentOf(dir)] = append(children[parentOf(dir)], dir)
		}
	}
	return whole, children
}

// under is the nearest thing above key that is there and isn't a directory, as "a file" or "a link"; "" where there is none.
func (man Manifest) under(key string) (above, what string) {
	for dir := parentOf(key); dir != ""; dir = parentOf(dir) {
		switch e, ok := man[dir]; {
		case !ok || e.Kind == "dir":
		case e.Kind == "symlink":
			return dir, "a link"
		default:
			return dir, "a file"
		}
	}
	return "", ""
}

// takesFile refuses a file at key where a directory is, as the isolate's shell does, or under a file or a link: a path is
// one thing. What is under a file no listing shows, and with an entry under a link the shell can't lay its files out at all.
func (man Manifest) takesFile(key string) error {
	if above, what := man.under(key); above != "" {
		return conflict("/workspace/%s is %s, so nothing can be written under it", above, what)
	}
	e, there := man[key]
	isDir := there && e.Kind == "dir"
	if !there {
		under := key + "/"
		for k := range man {
			if strings.HasPrefix(k, under) {
				isDir = true
				break
			}
		}
	}
	if isDir {
		return conflict("/workspace/%s is a directory", key)
	}
	return nil
}

// movable refuses an upgrade of a sandbox with an entry under a file or a link, which an older host's file writes and the
// isolate's shell could leave: no directory of a microVM can hold both, and a copy that walks down misses the one under.
func (man Manifest) movable() error {
	for _, key := range slices.Sorted(maps.Keys(man)) {
		if above, what := man.under(key); above != "" {
			return conflict("it can't be upgraded: /workspace/%s is under /workspace/%s, which is %s. Delete one of them, or write it somewhere else, first", key, above, what)
		}
	}
	return nil
}

// changeManifest has fn change the sandbox's manifest, unless run, which the change was asked for in, has ended. Its caller
// holds s.exec, the change's turn among the sandbox's others: a command reads the manifest, then writes it.
func (m *Manager) changeManifest(s *sandbox, run context.Context, fn func(s *sandbox, man Manifest) error) error {
	defer m.uses.begin()()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.meta.Frozen != "" {
		return beingUpgraded(s.meta.ID)
	}
	if run.Err() != nil {
		return conflict("%v", context.Cause(run))
	}
	man, err := s.manifest()
	if err != nil {
		return err
	}
	man = maps.Clone(man)
	if err := fn(s, man); err != nil {
		return err
	}
	raw, err := writeManifestFile(filepath.Join(s.dir, "manifest.json"), man)
	if err != nil {
		// writeManifestFile renames before syncing the directory, so on error the file on disk may already hold the new manifest.
		s.dropManifest()
		return err
	}
	s.keepWithRaw(man, raw)
	return nil
}

// relPath turns an absolute or relative path into a manifest key (relative to /workspace), or false if it leaves it.
func relPath(p string) (string, bool) {
	if !strings.HasPrefix(p, "/") {
		p = "/workspace/" + p
	}
	p = path.Clean(p)
	if p == "/workspace" {
		return "", true
	}
	if !strings.HasPrefix(p, "/workspace/") {
		return "", false
	}
	return strings.TrimPrefix(p, "/workspace/"), true
}

func badPath(p string) error {
	return &proto.Error{Code: proto.ErrInvalid, Message: fmt.Sprintf("%s is outside /workspace, an isolate's only files", p)}
}

// listManifest lists directory p of man, from children where that is known (readManifestOf).
func listManifest(man Manifest, children map[string][]string, p string) ([]proto.FileEntry, error) {
	key, ok := relPath(p)
	if !ok {
		return nil, badPath(p)
	}
	if key != "" {
		if e, ok := man[key]; !ok || e.Kind != "dir" {
			return nil, &proto.Error{Code: proto.ErrNotFound, Message: "no directory " + p}
		}
	}
	prefix := key
	if prefix != "" {
		prefix += "/"
	}
	out := []proto.FileEntry{}
	add := func(k string, e Entry) {
		if !strings.HasPrefix(k, prefix) || strings.Contains(k[len(prefix):], "/") || k == key {
			return
		}
		entry := proto.FileEntry{Name: k[len(prefix):], Path: "/workspace/" + k, Type: e.Kind, Size: e.Size, Mode: e.Mode, Target: e.Target}
		if e.Kind == "symlink" {
			entry.Type = "symlink"
		}
		out = append(out, entry)
	}
	if children != nil {
		for _, k := range children[key] {
			add(k, man[k])
		}
	} else {
		for k, e := range man {
			add(k, e)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}
