package isolate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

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

// manifest is the sandbox's manifest, kept in memory once read (keep). Callers must not mutate it; writers clone it and
// replace s.man only once the new manifest is on disk. Under mu.
func (s *sandbox) manifest() (Manifest, error) {
	if s.man != nil {
		return s.man, nil
	}
	man, err := readManifest(filepath.Join(s.dir, "manifest.json"))
	if err != nil {
		return nil, err
	}
	s.keep(man)
	return man, nil
}

// keep keeps the manifest on the disk in memory, unless the sandbox is stopped: a host has many more of those than run,
// and few are read before they start again. Under mu.
func (s *sandbox) keep(man Manifest) {
	s.man = man
	if s.meta.State == proto.StateStopped {
		s.man = nil
	}
}

func readManifest(path string) (Manifest, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return Manifest{}, nil
	}
	if err != nil {
		return nil, err
	}
	var m Manifest
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	if m == nil {
		m = Manifest{}
	}
	return m, nil
}

func (m *Manager) withManifest(id string, write bool, fn func(s *sandbox, man Manifest) error) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	if write {
		run := s.currentRun()
		s.exec.Lock()
		defer s.exec.Unlock()
		return m.changeManifest(s, run, fn)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	man, err := s.manifest()
	if err != nil {
		return err
	}
	return fn(s, man)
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
	if err := writeJSONFile(filepath.Join(s.dir, "manifest.json"), man); err != nil {
		// writeJSONFile renames before syncing the directory, so on error the file on disk may already hold the new manifest.
		s.man = nil
		return err
	}
	s.keep(man)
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

func listManifest(man Manifest, p string) ([]proto.FileEntry, error) {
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
	for k, e := range man {
		if !strings.HasPrefix(k, prefix) || strings.Contains(k[len(prefix):], "/") || k == key {
			continue
		}
		entry := proto.FileEntry{Name: k[len(prefix):], Path: "/workspace/" + k, Type: e.Kind, Size: e.Size, Mode: e.Mode, Target: e.Target}
		if e.Kind == "symlink" {
			entry.Type = "symlink"
		}
		out = append(out, entry)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}
