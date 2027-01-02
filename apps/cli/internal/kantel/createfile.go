package kantel

// Writing a file only where nothing is: kantel files put --no-replace, and the MCP server's file_write with ifAbsent. The
// sandbox's host decides as it puts the file in place, so nothing made meanwhile is replaced either. What can't be asked
// that way is refused, with nothing written, rather than looked for first and then written over.

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// fileExists is the reason of Kantel's refusal to create a file where a file or a link is.
const fileExists = "file_exists"

// errCantCreate is a Kantel from before it could write a file only where nothing is. It has written nothing.
var errCantCreate = &api.Error{Status: http.StatusMethodNotAllowed, Code: "not_supported",
	Message: "this Kantel is too old to write a file only where nothing is, so nothing was written"}

// createFile writes a file of up to 1 MiB, only where nothing is. It is sent once: sent again after an answer that was
// lost, it would be refused for the file it had made itself.
func createFile(ctx context.Context, client *api.Client, sandboxID string, body api.WriteFileBody, raw *json.RawMessage) (*api.FileEntry, error) {
	entry, err := client.CreateFile(ctx, sandboxID, body, api.Raw(raw))
	return entry, notCreated(err)
}

// createLargeFile is createFile for size bytes of f, however many, streamed to the sandbox's host by a signed URL.
func createLargeFile(ctx context.Context, client *api.Client, sandboxID, p string, f *os.File, size int64, mode string, raw *json.RawMessage) (*api.FileEntry, error) {
	was, err := f.Stat()
	if err != nil {
		return nil, err
	}
	ask := api.UploadURLBody{Path: p, IfAbsent: api.Ptr(true)}
	if mode != "" {
		ask.Mode = &mode
	}
	signed, err := client.CreateUploadURL(ctx, sandboxID, ask)
	if err != nil {
		return nil, err
	}
	// Its answer says what it heeded: one that doesn't say so would replace what is there.
	if signed.IfAbsent == nil || !*signed.IfAbsent || Deref(signed.Mode) != mode {
		return nil, errCantCreate
	}
	body := &steadyFile{f: f, size: size, was: was}
	res, err := putSigned(ctx, client, signed.URL, body)
	if body.changed.Load() {
		return nil, cli.Fail(f.Name() + " changed while it was uploaded, so nothing was written")
	}
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		// net/http's own error has the URL in it, which lets in whoever has it.
		var withURL *url.Error
		if errors.As(err, &withURL) {
			err = withURL.Err
		}
		return nil, maybeWritten("the upload got no answer (" + err.Error() + ")")
	}
	defer res.Body.Close()
	answer, _ := io.ReadAll(io.LimitReader(res.Body, 64*1024))
	if res.StatusCode == http.StatusRequestEntityTooLarge {
		return nil, cli.Fail("something between here and Kantel takes no file this big in one request, so nothing was written")
	}
	if res.StatusCode != http.StatusOK {
		return nil, notCreated(api.ErrorOf(res.StatusCode, answer))
	}
	var entry api.FileEntry
	if err := json.Unmarshal(answer, &entry); err != nil || entry.Size != size {
		return nil, maybeWritten("the upload's answer doesn't say that all of it arrived")
	}
	*raw = answer
	return &entry, nil
}

// notCreated is a failure to create a file, as whoever asked for it is to read it.
func notCreated(err error) error {
	var refused *api.Error
	if errors.As(err, &refused) {
		switch {
		case refused.Status == http.StatusMethodNotAllowed:
			return errCantCreate
		case refused.Status >= 500 && refused.Code != "not_supported":
			return maybeWritten("Kantel can't answer for now (" + refused.Message + ")")
		}
		return err
	}
	var unreachable *api.UnreachableError
	if errors.As(err, &unreachable) && !unreachable.NeverConnected() {
		return maybeWritten(unreachable.Error())
	}
	return err
}

// maybeWritten is a create that ended in no answer, for why: whether the file was made isn't known.
func maybeWritten(why string) error {
	return cli.Fail(why + ". The file may have been written all the same: read it before you write it again")
}
