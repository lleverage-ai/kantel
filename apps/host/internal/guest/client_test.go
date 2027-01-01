package guest

import (
	"context"
	"errors"
	"net/http"
	"testing"
)

// A guest's own programs may answer in its agent's place, without end: the host stops reading, whatever it asked.
func TestAnAnswerWithoutEndIsCutShort(t *testing.T) {
	sent := 0
	c := clientFor(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		piece := make([]byte, 1<<20)
		for i := range piece {
			piece[i] = ' '
		}
		for sent = 0; ; sent += len(piece) {
			if _, err := w.Write(piece); err != nil {
				return
			}
		}
	}))
	for what, ask := range map[string]func(ctx context.Context) error{
		"its health":         func(ctx context.Context) error { _, err := c.Health(ctx); return err },
		"a command's state":  func(ctx context.Context) error { _, err := c.CommandStatus(ctx, "cmd_1", 0); return err },
		"a file, whole":      func(ctx context.Context) error { _, err := c.ReadFile(ctx, "/a", 0, 0); return err },
		"a file's streaming": func(ctx context.Context) error { _, err := c.WriteFileStream(ctx, "/a", http.NoBody, 0); return err },
	} {
		if err := ask(t.Context()); !errors.Is(err, errAnswerTooLong) {
			t.Errorf("%s: %v", what, err)
		}
		if sent > 2*maxAnswer {
			t.Errorf("%s: %d MiB taken", what, sent>>20)
		}
	}
}
