package fsutil

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestCopySparsePreservesDataModeAndHoles(t *testing.T) {
	t.Setenv("PATH", "")

	dir := t.TempDir()
	// 1. Empty file.
	emptySrc := filepath.Join(dir, "empty.src")
	if err := os.WriteFile(emptySrc, nil, 0o640); err != nil {
		t.Fatal(err)
	}
	emptyDst := filepath.Join(dir, "empty.dst")
	if err := CopySparse(emptySrc, emptyDst); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(emptyDst); err != nil || len(got) != 0 {
		t.Fatalf("empty copy: len=%d err=%v", len(got), err)
	}
	if fi, err := os.Stat(emptyDst); err != nil || fi.Mode().Perm() != 0o640 {
		t.Fatalf("empty mode: %v %v", fi, err)
	}

	// 2. Sparse file with leading hole, data island, dense zero run, middle hole, unaligned tail, trailing hole.
	const totalSize = 8 << 20
	srcPath := filepath.Join(dir, "mem.src")
	f, err := os.OpenFile(srcPath, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	want := make([]byte, totalSize)
	put := func(off int64, data []byte) {
		t.Helper()
		if _, err := f.WriteAt(data, off); err != nil {
			t.Fatal(err)
		}
		copy(want[off:], data)
	}
	put(1<<20, bytes.Repeat([]byte("A"), 4096))
	put(1<<20+4096, make([]byte, 2<<20-4096)) // dense zeros: must become holes
	put(5<<20+123, []byte("hello-sparse-tail"))
	if err := f.Truncate(totalSize); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}

	dstPath := filepath.Join(dir, "mem.dst")
	if err := CopySparse(srcPath, dstPath); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(dstPath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("copied bytes differ (got %d bytes, want %d)", len(got), len(want))
	}
	var st syscall.Stat_t
	if err := syscall.Stat(dstPath, &st); err != nil {
		t.Fatal(err)
	}
	if perm := fs.FileMode(st.Mode & 0o777); perm != 0o600 {
		t.Fatalf("mode = %o, want 0600", perm)
	}
	if alloc := st.Blocks * 512; alloc >= 1<<20 {
		t.Fatalf("copied file allocated %d bytes (expected sparse holes < 1 MiB for 8 MiB logical)", alloc)
	}

	// 3. Symlink at source is followed (for RAM spool symlinks); symlink at destination is replaced atomically.
	srcLink := filepath.Join(dir, "src.link")
	if err := os.Symlink(srcPath, srcLink); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "secret")
	if err := os.WriteFile(target, []byte("untouched"), 0o600); err != nil {
		t.Fatal(err)
	}
	dstLink := filepath.Join(dir, "dst.link")
	if err := os.Symlink(target, dstLink); err != nil {
		t.Fatal(err)
	}
	if err := CopySparse(srcLink, dstLink); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(target); string(got) != "untouched" {
		t.Fatalf("destination symlink target was overwritten: %q", got)
	}
	if fi, err := os.Lstat(dstLink); err != nil || fi.Mode()&os.ModeSymlink != 0 {
		t.Fatalf("destination remained a symlink: %v %v", fi, err)
	}
}

func TestCopySparseContextCancelsAndCleansUp(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "src")
	if err := os.WriteFile(src, bytes.Repeat([]byte("x"), 4<<20), 0o600); err != nil {
		t.Fatal(err)
	}
	dst := filepath.Join(dir, "dst")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := CopySparseContext(ctx, src, dst)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("err = %v, want context.Canceled", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "src" {
		t.Fatalf("cancelled copy left files behind: %v", entries)
	}
}

func TestCopySparseRejectsNonRegularFile(t *testing.T) {
	dir := t.TempDir()
	if err := CopySparse(dir, filepath.Join(dir, "out")); err == nil {
		t.Fatal("expected error copying a directory")
	}
}
