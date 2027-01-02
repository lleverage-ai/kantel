package kantel

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// follow reads a command's stdout and stderr by range (readCommandOutput), as their bytes from the start, rather than
// from the command's own stdout and stderr, which hold the first 1 MiB of each: so it shows all Kantel keeps (64 MiB a
// stream in a microVM on a current kantel-host), and every offset it reads from is one of those bytes. A gateway from
// before the route, or a sandbox that can't answer before any of a stream was read, leaves that stream to the record.

// followRetryPause is how long more waits before asking again, after a command's end, for a part Kantel couldn't
// answer for now.
const followRetryPause = 2 * time.Second

// followDrainPause and followDrains: how often, and how many times, more asks again after a command's end for its
// sandbox's output to end too (a kill it hasn't taken yet).
const (
	followDrainPause = time.Second
	followDrains     = 30
)

// outputTail is one stream of a followed command.
type outputTail struct {
	stream api.CommandStream
	// shown is how much of the stream has been written out: bytes read by range, or the record's, from its start.
	shown int
	// read is how many of its bytes a held look (take) or a read by range has had.
	read int
	// text is, where it is shown from the record (record), its output so far, as held looks gave it.
	text []byte
	// ranged: some of it was read by range.
	ranged bool
	// record: it is shown from the command's own stdout or stderr, as readCommandOutput couldn't answer before any of
	// it was read by range (a gateway from before it, or a sandbox that isn't running).
	record bool
	// stopped: readCommandOutput failed after some of it was read by range, so nothing more of it is shown.
	stopped bool
	// ended: the command has ended and all Kantel kept of the stream has been shown.
	ended bool
	// cut and limit: Kantel kept only the first limit bytes of the stream, or some of it may be missing.
	cut   bool
	limit int64
	// tail, where it isn't nil, is how many of its last lines are shown of what its record has as it is first shown.
	tail *int64
	// once: what there is now is shown, without waiting for more.
	once bool
	// away is shared by a command's streams: set once one has said the sandbox isn't running, so the other doesn't.
	away *bool
}

// unread is whether none of the stream has been read: neither by range nor by a held look.
func (t *outputTail) unread() bool {
	return !t.ranged && t.read == 0
}

// fromRecord writes what the command's own record of the stream has past what is shown, up to end, where the stream
// is shown from its record.
func (t *outputTail) fromRecord(w io.Writer, record string, end int) {
	if !t.record {
		return
	}
	if t.tail != nil {
		t.shown, _ = lastLines([]byte(record[:end]), *t.tail)
		t.tail = nil
	}
	if end <= t.shown {
		return
	}
	fmt.Fprint(w, record[t.shown:end])
	t.shown = end
}

// take takes in a part of the stream a held look answered, writing it to w unless it is shown as text, and says whether it
// had more.
func (t *outputTail) take(w io.Writer, part *api.CommandOutput) bool {
	if part == nil {
		return false
	}
	data, err := base64.StdEncoding.DecodeString(part.Content)
	return err == nil && t.takeBytes(w, part, data)
}

func (t *outputTail) takeBytes(w io.Writer, part *api.CommandOutput, data []byte) bool {
	t.cut, t.limit = part.Truncated, part.Limit
	// A part that doesn't start where this one asked (never from Kantel) adds nothing.
	fresh := part.Offset == int64(t.read) && len(data) > 0
	if fresh {
		t.read += len(data)
		if t.record {
			t.text = append(t.text, data...)
		} else {
			t.ranged = true
			_, _ = w.Write(data)
			t.shown += len(data)
		}
	}
	t.ended = part.Ended && int64(t.read) >= part.Size
	return fresh
}

// more reads the stream on from what is shown, a part at a time, writing it to w, until it has caught up with what
// Kantel keeps. With final, the command has ended: a part Kantel can't answer for now is asked for again a few times, but
// with once.
func (t *outputTail) more(c *cli.Context, client *api.Client, sandboxID, commandID string, w io.Writer, final bool) {
	if t.record || t.stopped || t.ended {
		return
	}
	stream, encoding := t.stream, api.FileEncodingBase64
	tries, drains := 0, 0
	for {
		offset := int64(t.shown)
		ctx, cancel := context.WithTimeout(c.Ctx, followLook)
		part, err := client.ReadCommandOutput(ctx, sandboxID, commandID,
			&api.ReadCommandOutputQuery{Stream: &stream, Offset: &offset, Encoding: &encoding})
		deadline := ctx.Err() == context.DeadlineExceeded
		cancel()
		if err != nil {
			if c.Ctx.Err() != nil {
				return
			}
			why := transient(err)
			if deadline {
				why = "Kantel didn't answer within " + cli.Duration(followLook.Seconds())
			}
			if why != "" && !final && !t.once {
				// Asked again at the next look.
				return
			}
			if why != "" && !t.once && tries < 5 {
				tries++
				if sleep(c, followRetryPause) == nil {
					continue
				}
			}
			t.failed(c, sandboxID, commandID, err)
			return
		}
		data, err := base64.StdEncoding.DecodeString(part.Content)
		if err != nil {
			t.failed(c, sandboxID, commandID, err)
			return
		}
		fresh := t.takeBytes(w, part, data)
		if !fresh || int64(t.shown) >= part.Size {
			// Caught up after the command's end, with its sandbox's output not yet ended: asked again for a while, then said.
			if final && !t.ended && part.Offset == offset && int64(t.shown) >= part.Size {
				if !t.once && drains < followDrains && sleep(c, followDrainPause) == nil {
					drains++
					continue
				}
				t.stopped = true
				c.Note("kantel: more of its " + string(t.stream) + " may still come: " + attachTo(sandboxID, commandID))
			}
			return
		}
	}
}

// A stream's last lines are looked for in its last tailFirst bytes, or tailLine for each line if that is more, then in
// more of it each time, up to tailMost, the most one call reads: longer lines than that are cut short.
const (
	tailFirst = 16 << 10
	tailLine  = 128
	tailMost  = 1 << 20
)

// lastLines is where the last n lines of data start, its last line ending with a newline or not, and whether it holds
// that many.
func lastLines(data []byte, n int64) (start int, held bool) {
	end := len(data)
	if n == 0 {
		return end, true
	}
	if end > 0 && data[end-1] == '\n' {
		end--
	}
	for ; n > 0; n-- {
		if end = bytes.LastIndexByte(data[:end], '\n'); end < 0 {
			return 0, false
		}
	}
	return end + 1, true
}

// last shows the stream's last lines, n of them, for the rest to be followed from there. Where it can't be read by range,
// its record is shown from there instead (fromRecord).
func (f *follower) last(t *outputTail, w io.Writer, n int64) error {
	length := min(max(tailFirst, min(n, tailMost)*tailLine), tailMost)
	for ; ; length = min(length*8, tailMost) {
		part, data, err := f.end(t.stream, length)
		if err != nil {
			var refused *api.Error
			if !errors.As(err, &refused) || f.c.Ctx.Err() != nil {
				return err
			}
			t.tail = &n
			t.failed(f.c, f.sandboxID, f.commandID, err)
			return nil
		}
		start, held := lastLines(data, n)
		if !held && part.Offset > 0 {
			if length < tailMost {
				continue
			}
			// Its first line there is the end of one, left out unless it is all there is.
			if first := bytes.IndexByte(data, '\n') + 1; first < len(data) {
				start = first
			}
		}
		part.Offset += int64(start)
		t.read, t.shown, t.ranged = int(part.Offset), int(part.Offset), true
		t.takeBytes(w, part, data[start:])
		return nil
	}
}

// end reads the last length bytes of a stream.
func (f *follower) end(stream api.CommandStream, length int64) (*api.CommandOutput, []byte, error) {
	query := &api.ReadCommandOutputQuery{Stream: &stream, Encoding: api.Ptr(api.FileEncodingBase64), Length: &length, Last: &length}
	var part *api.CommandOutput
	read := func() error {
		return f.ask(func(ctx context.Context, _ bool) (err error) {
			part, err = f.client.ReadCommandOutput(ctx, f.sandboxID, f.commandID, query, api.OwnWait())
			return err
		}, nil)
	}
	if err := read(); err != nil {
		return nil, nil, err
	}
	// A gateway from before last answers with the stream's start.
	if part.Offset == 0 && part.Size > length {
		query.Last, query.Offset = nil, api.Ptr(part.Size-length)
		if err := read(); err != nil {
			return nil, nil, err
		}
	}
	data, err := base64.StdEncoding.DecodeString(part.Content)
	return part, data, err
}

// failed is a read by range that can't go on: before any of the stream was read by range, it is shown from the
// command's record from then on; after, nothing more of it is shown. Either way it says why, unless it is a gateway
// from before readCommandOutput, whose record is all there is.
func (t *outputTail) failed(c *cli.Context, sandboxID, commandID string, err error) {
	var apiErr *api.Error
	isAPI := errors.As(err, &apiErr)
	if t.ranged {
		t.stopped = true
	} else {
		t.record = true
	}
	switch {
	case isAPI && apiErr.Code == "conflict":
		if t.away == nil || !*t.away {
			why := "isn't running"
			switch refusalStep(apiErr.Details) {
			case api.SandboxNextStepWait:
				why = "can't start until its host has it again"
			case api.SandboxNextStepDelete:
				why = "can't be started again"
			case api.SandboxNextStepRecover:
				why = "doesn't answer: " + commandFor("kantel recover", []string{sandboxID}) + ", then " + attachTo(sandboxID, commandID)
			case api.SandboxNextStepResume, "":
				why += ": resume it, then " + attachTo(sandboxID, commandID)
			}
			c.Note("kantel: the rest of its output is kept in the sandbox, which " + why)
		}
		if t.away != nil {
			*t.away = true
		}
	case isAPI && apiErr.Status == 404 && apiErr.Code == "not_found" && !t.ranged:
		// A gateway from before readCommandOutput.
	default:
		c.Note("kantel: can't read the rest of its " + string(t.stream) + ": " + err.Error())
	}
}

// cutNote is what to say of output Kantel didn't keep all of: "" when it kept all it showed.
func cutNote(command *api.Command, tails ...*outputTail) string {
	for _, t := range tails {
		if !t.record && t.cut {
			if int64(t.shown) >= t.limit {
				return fmt.Sprintf("kantel: the %s was cut at %s", t.stream, mebibytes(t.limit))
			}
			// Short of its limit: it ended with its machine, or its sandbox kept no more output in all.
			if command.State == api.CommandStateRunning {
				return fmt.Sprintf("kantel: the end of its %s may be missing: its sandbox kept no more", t.stream)
			}
			return fmt.Sprintf("kantel: the end of its %s may be missing: it ended with its machine, or its sandbox kept no more", t.stream)
		}
	}
	for _, t := range tails {
		if t.record && command.Truncated {
			return "kantel: the output was cut at 1 MiB"
		}
	}
	return ""
}

// mebibytes is a number of bytes in MiB where whole, such as 64 MiB.
func mebibytes(n int64) string {
	if n > 0 && n%(1<<20) == 0 {
		return fmt.Sprintf("%d MiB", n>>20)
	}
	return fmt.Sprintf("%d bytes", n)
}
