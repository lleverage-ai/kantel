package guest

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"sync/atomic"
	"testing"
)

// splitEOFReader returns (n, nil) at the end of its bytes and (0, io.EOF) only on the next Read, as net/http bodies do.
type splitEOFReader struct {
	b []byte
}

func (r *splitEOFReader) Read(p []byte) (int, error) {
	if len(r.b) == 0 {
		return 0, io.EOF
	}
	n := copy(p, r.b)
	r.b = r.b[n:]
	return n, nil
}

// An answer of exactly the limit is accepted even when the reader reports EOF only on the following Read; one byte more
// is refused.
func TestBoundedAcceptsExactLimitAndRefusesOneMore(t *testing.T) {
	const limit = 16
	exact := bytes.Repeat([]byte("a"), limit)
	got, err := io.ReadAll(&bounded{from: &splitEOFReader{b: exact}, left: limit})
	if err != nil {
		t.Fatalf("exact limit failed: %v", err)
	}
	if !bytes.Equal(got, exact) {
		t.Fatalf("exact limit got %d bytes, want %d", len(got), limit)
	}

	over := bytes.Repeat([]byte("a"), limit+1)
	b := &bounded{from: &splitEOFReader{b: over}, left: limit}
	if _, err := io.ReadAll(b); !errors.Is(err, errAnswerTooLong) {
		t.Fatalf("limit+1: got %v, want %v", err, errAnswerTooLong)
	}
	// Once refused, a further Read stays refused rather than seeing EOF.
	if _, err := b.Read(make([]byte, 1)); !errors.Is(err, errAnswerTooLong) {
		t.Fatalf("after refusal: got %v, want %v", err, errAnswerTooLong)
	}
}

// A guest's own programs may answer in its agent's place, without end: the host stops reading, whatever it asked.
func TestAnAnswerWithoutEndIsCutShort(t *testing.T) {
	var sent atomic.Int64
	c := clientFor(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		piece := make([]byte, 1<<20)
		for i := range piece {
			piece[i] = ' '
		}
		sent.Store(0)
		for {
			if _, err := w.Write(piece); err != nil {
				return
			}
			sent.Add(int64(len(piece)))
		}
	}))
	for what, ask := range map[string]func(ctx context.Context) error{
		"its health":        func(ctx context.Context) error { _, err := c.Health(ctx); return err },
		"a command's state": func(ctx context.Context) error { _, err := c.CommandStatus(ctx, "cmd_1", 0); return err },
		"a file, whole":     func(ctx context.Context) error { _, err := c.ReadFile(ctx, "/a", 0, 0); return err },
		"a file's streaming": func(ctx context.Context) error {
			_, err := c.WriteFileStream(ctx, "/a", http.NoBody, 0, false)
			return err
		},
	} {
		if err := ask(t.Context()); !errors.Is(err, errAnswerTooLong) {
			t.Errorf("%s: %v", what, err)
		}
		if got := sent.Load(); got > 2*maxAnswer {
			t.Errorf("%s: %d MiB taken", what, got>>20)
		}
	}
}
