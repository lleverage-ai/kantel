package fsutil

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

const (
	// sparseBufSize is 1 MiB: 16x fewer ReadAt/WriteAt syscalls than 64 KiB while staying hot in L2 cache between the
	// read, zero-block scan and write.
	sparseBufSize = 1 << 20
	// sparseZeroBlock matches the 4 KiB page/filesystem block size (as `cp --sparse=always` skips).
	sparseZeroBlock = 4 << 10
)

var zeroBlockBuf [sparseZeroBlock]byte

// CopySparse copies src to dst atomically in Go, preserving holes via SEEK_DATA / SEEK_HOLE and skipping 4 KiB
// all-zero blocks (as `cp --sparse=always` does). Symlinks at src are followed (as Reflink does); a symlink at dst is
// replaced atomically rather than followed.
func CopySparse(src, dst string) error {
	return CopySparseContext(context.Background(), src, dst)
}

// CopySparseContext is CopySparse, stopping promptly when ctx is cancelled and removing its temporary file.
func CopySparseContext(ctx context.Context, src, dst string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	return CopySparseFrom(ctx, in, dst)
}

// CopySparseFrom copies from an already-open regular file to dst atomically, keeping holes and turning 4 KiB dense
// zero runs into holes. Callers reading from an untrusted directory can open src with O_NOFOLLOW before calling this.
//
// We deliberately do not use copy_file_range(2) on SEEK_DATA extents: copy_file_range copies allocated zero blocks
// verbatim rather than skipping them (doubling disk usage for Firecracker memory files and ext4 images with zeroed
// blocks), and returns EXDEV across tmpfs/ext4.
func CopySparseFrom(ctx context.Context, in *os.File, dst string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	info, err := in.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("copy %s: not a regular file", filepath.Base(in.Name()))
	}
	size := info.Size()
	mode := info.Mode().Perm()

	out, err := os.CreateTemp(filepath.Dir(dst), "."+filepath.Base(dst)+".tmp-*")
	if err != nil {
		return err
	}
	tmp := out.Name()
	keep := false
	defer func() {
		if !keep {
			_ = out.Close()
			_ = os.Remove(tmp)
		}
	}()

	buf := make([]byte, sparseBufSize)
	inFd := int(in.Fd())
	seekSupported := true
	for off := int64(0); off < size; {
		if err := ctx.Err(); err != nil {
			return err
		}
		data, hole := off, size
		if seekSupported {
			d, err := unix.Seek(inFd, off, unix.SEEK_DATA)
			if errors.Is(err, unix.ENXIO) {
				// Only a trailing hole remains; Truncate below preserves the logical size.
				break
			}
			if err != nil {
				seekSupported = false
			} else {
				data = d
				h, err := unix.Seek(inFd, data, unix.SEEK_HOLE)
				if err != nil {
					seekSupported = false
				} else if h < size {
					hole = h
				}
			}
		}
		for pos := data; pos < hole; {
			if err := ctx.Err(); err != nil {
				return err
			}
			want := min(int64(len(buf)), hole-pos)
			n, rerr := in.ReadAt(buf[:want], pos)
			if n > 0 {
				if err := writeSparseChunk(out, pos, buf[:n]); err != nil {
					return err
				}
				pos += int64(n)
			}
			if rerr != nil {
				if errors.Is(rerr, io.EOF) {
					break
				}
				return rerr
			}
		}
		off = hole
	}
	if err := out.Truncate(size); err != nil {
		return err
	}
	if mode != 0o600 {
		if err := out.Chmod(mode); err != nil {
			return err
		}
	}
	if err := out.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, dst); err != nil {
		return err
	}
	keep = true
	return nil
}

// writeSparseChunk writes non-zero runs of chunk at offset pos in out, skipping full 4 KiB all-zero blocks.
func writeSparseChunk(out *os.File, pos int64, chunk []byte) error {
	runStart := -1
	flush := func(end int) error {
		if runStart < 0 {
			return nil
		}
		_, err := out.WriteAt(chunk[runStart:end], pos+int64(runStart))
		runStart = -1
		return err
	}
	for i := 0; i < len(chunk); {
		end := min(i+sparseZeroBlock, len(chunk))
		if end-i == sparseZeroBlock && bytes.Equal(chunk[i:end], zeroBlockBuf[:]) {
			if err := flush(i); err != nil {
				return err
			}
		} else if runStart < 0 {
			runStart = i
		}
		i = end
	}
	return flush(len(chunk))
}
