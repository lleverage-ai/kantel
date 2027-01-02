package guest

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/lleverage-ai/kantel/apps/host/internal/proto"
	"github.com/lleverage-ai/kantel/apps/host/internal/vsock"
)

// Client talks to one guest's agent through Firecracker's vsock socket.
type Client struct {
	udsPath string
	http    *http.Client
	// ended: End was called.
	ended atomic.Bool
}

func NewClient(udsPath string) *Client {
	c := &Client{udsPath: udsPath}
	dial := func(ctx context.Context, _, _ string) (net.Conn, error) { return c.dial(ctx) }
	c.http = &http.Client{Transport: &http.Transport{DialContext: dial, MaxIdleConnsPerHost: 4, IdleConnTimeout: 30 * time.Second}}
	return c
}

var errEnded = errors.New("the sandbox was deleted, or booted again from its disk")

// dial connects to the agent, unless its guest has gone (End). Looked at once connected: a connection made before End is
// to the guest the client was made for.
func (c *Client) dial(ctx context.Context) (net.Conn, error) {
	conn, err := vsock.Dial(ctx, c.udsPath, vsock.AgentPort)
	if err == nil && c.ended.Load() {
		conn.Close()
		return nil, errEnded
	}
	return conn, err
}

// End has the client connect to nothing any more: its guest has gone, with its memory. Called before any next guest
// answers at the same path, so a call already on its way to the old one never reaches the new.
func (c *Client) End() {
	c.ended.Store(true)
	c.Close()
}

// Close drops idle connections (a VM about to be snapshotted or stopped).
func (c *Client) Close() { c.http.CloseIdleConnections() }

type apiError struct {
	Status  int
	Message string
}

func (e *apiError) Error() string { return fmt.Sprintf("guest agent %d: %s", e.Status, e.Message) }

// IsNotFound reports a 404 from the agent.
func IsNotFound(err error) bool {
	var api *apiError
	return errors.As(err, &api) && api.Status == 404
}

// StatusOf is the HTTP status the agent refused a call with, or 0 for an error that isn't the agent's answer (the
// connection, a timeout).
func StatusOf(err error) int {
	var api *apiError
	if errors.As(err, &api) {
		return api.Status
	}
	return 0
}

func (c *Client) do(ctx context.Context, method, path string, body io.Reader, out any) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, "http://guest"+path, body)
	if err != nil {
		return nil, err
	}
	if body != nil {
		req.Header.Set("content-type", "application/json")
	}
	res, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	if res.StatusCode >= 300 {
		return nil, refusal(res)
	}
	if out != nil {
		defer res.Body.Close()
		return res, json.NewDecoder(answer(res)).Decode(out)
	}
	return res, nil
}

// maxAnswer is the most that is read of an answer the host holds whole. The longest an agent gives are a command's output
// and a file's part, a few MiB; a guest's own programs may have taken its agent's place, and answer without end.
const maxAnswer = 64 << 20

var errAnswerTooLong = fmt.Errorf("guest agent: an answer over %d MiB", maxAnswer>>20)

// answer is res's body to be read whole: one longer than maxAnswer fails once that much has come.
func answer(res *http.Response) io.Reader { return &bounded{from: res.Body, left: maxAnswer} }

type bounded struct {
	from io.Reader
	left int
}

func (b *bounded) Read(p []byte) (int, error) {
	if b.left < 0 {
		return 0, errAnswerTooLong
	}
	if b.left == 0 {
		var extra [1]byte
		n, err := b.from.Read(extra[:])
		if n > 0 {
			b.left = -1
			return 0, errAnswerTooLong
		}
		return 0, err
	}
	n, err := b.from.Read(p[:min(len(p), b.left)])
	b.left -= n
	return n, err
}

// maxRefusal is the most that is read of a refusal: a guest's own words, which may be anything.
const maxRefusal = 64 << 10

// refusal is the agent's answer of 300 or more as an apiError, with its JSON error or else its text, cut short at
// maxRefusal. It closes the body.
func refusal(res *http.Response) error {
	defer res.Body.Close()
	var e struct {
		Error string `json:"error"`
	}
	raw, _ := io.ReadAll(io.LimitReader(res.Body, maxRefusal))
	_ = json.Unmarshal(raw, &e)
	if e.Error == "" {
		e.Error = strings.TrimSpace(string(raw))
	}
	return &apiError{Status: res.StatusCode, Message: e.Error}
}

func jsonBody(v any) io.Reader {
	raw, _ := json.Marshal(v)
	return bytes.NewReader(raw)
}

// Health asks once.
func (c *Client) Health(ctx context.Context) (Health, error) {
	var h Health
	_, err := c.do(ctx, http.MethodGet, "/health", nil, &h)
	return h, err
}

// WaitReady polls Health until the agent answers or ctx ends.
func (c *Client) WaitReady(ctx context.Context) (Health, error) {
	for {
		attempt, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
		h, err := c.Health(attempt)
		cancel()
		if err == nil {
			return h, nil
		}
		select {
		case <-ctx.Done():
			return Health{}, fmt.Errorf("guest agent never answered: %w", err)
		case <-time.After(5 * time.Millisecond):
		}
	}
}

// WaitFor polls Health until every service in want is ready.
func (c *Client) WaitFor(ctx context.Context, want ...string) (Health, error) {
	return c.waitFor(ctx, func(Health) []string { return want })
}

// WaitExpected polls Health until every service the image lists in its ReadyFile is ready, or every one in
// fallback when the image lists none.
func (c *Client) WaitExpected(ctx context.Context, fallback ...string) (Health, error) {
	return c.waitFor(ctx, func(h Health) []string {
		if len(h.Expect) > 0 {
			return h.Expect
		}
		return fallback
	})
}

func (c *Client) waitFor(ctx context.Context, wanted func(Health) []string) (Health, error) {
	for {
		h, err := c.WaitReady(ctx)
		if err != nil {
			return h, err
		}
		want := wanted(h)
		have := map[string]bool{}
		for _, r := range h.Ready {
			have[r] = true
		}
		missing := false
		for _, w := range want {
			if !have[w] {
				missing = true
			}
		}
		if !missing {
			return h, nil
		}
		select {
		case <-ctx.Done():
			return h, fmt.Errorf("guest services not ready (have %v, want %v)", h.Ready, want)
		case <-time.After(50 * time.Millisecond):
		}
	}
}

// Capabilities asks the agent what its image has; nil (and no error) from an agent too old to say.
func (c *Client) Capabilities(ctx context.Context) (*proto.GuestCapabilities, error) {
	var out proto.GuestCapabilities
	if _, err := c.do(ctx, http.MethodGet, "/capabilities", nil, &out); err != nil {
		if IsNotFound(err) {
			return nil, nil
		}
		return nil, err
	}
	return &out, nil
}

// Stats asks the agent for its disk and IO figures; an IsNotFound error from an agent too old to say.
func (c *Client) Stats(ctx context.Context) (Stats, error) {
	var out Stats
	_, err := c.do(ctx, http.MethodGet, "/stats", nil, &out)
	return out, err
}

// Processes asks the agent for its limit busiest processes (GET /processes). An agent from before it could answers 404
// (IsNotFound).
func (c *Client) Processes(ctx context.Context, limit int) (ProcessList, error) {
	var out ProcessList
	_, err := c.do(ctx, http.MethodGet, "/processes?limit="+strconv.Itoa(limit), nil, &out)
	return out, err
}

func (c *Client) SetIdentity(ctx context.Context, id Identity) error {
	_, err := c.SetIdentitySteps(ctx, id)
	return err
}

// SetIdentitySteps is SetIdentity, answering how long the guest took over each part (ms; none from an older agent).
func (c *Client) SetIdentitySteps(ctx context.Context, id Identity) (map[string]float64, error) {
	var out struct {
		StepsMs map[string]float64 `json:"stepsMs"`
	}
	_, err := c.do(ctx, http.MethodPost, "/identity", jsonBody(id), &out)
	return out.StepsMs, err
}

// SetSigning makes a running guest's Git sign with cfg's key through the host, or not at all for nil (POST /signing).
// An agent from before it answers 404 (IsNotFound).
func (c *Client) SetSigning(ctx context.Context, cfg *GitSigningConfig) error {
	body := struct {
		GitSigning *GitSigningConfig `json:"gitSigning"`
	}{cfg}
	_, err := c.do(ctx, http.MethodPost, "/signing", jsonBody(body), &map[string]any{})
	return err
}

// SetTrust has a running guest trust certPEM and no other certificate of Kantel's, "" for none (POST /trust). trusted is
// called once its programs do, which is well before its whole trust store is built again and this returns. An agent from
// before it answers IsUnknownRoute.
func (c *Client) SetTrust(ctx context.Context, certPEM string, trusted func()) error {
	res, err := c.do(ctx, http.MethodPost, "/trust", jsonBody(TrustRequest{CACert: certPEM}), nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	// Two short lines: a guest that sends more is cut short.
	lines := json.NewDecoder(io.LimitReader(res.Body, 64<<10))
	told := false
	for {
		var event TrustEvent
		if err := lines.Decode(&event); err != nil {
			return fmt.Errorf("its guest never said that its trust store was built: %w", err)
		}
		if event.Error != "" {
			return errors.New("its guest: " + event.Error)
		}
		if !told && (event.Trusted || event.Done) {
			told = true
			trusted()
		}
		if event.Done {
			return nil
		}
	}
}

// GrowDisk grows the file system on the sandbox's disk (/dev/vdb) to fill the device, online, after the host made the
// device bytes long: the agent first waits until the guest kernel sees that capacity. An older agent answers 404
// (IsNotFound).
func (c *Client) GrowDisk(ctx context.Context, bytes int64) error {
	_, err := c.do(ctx, http.MethodPost, "/disk/grow?bytes="+strconv.FormatInt(bytes, 10), nil, &map[string]any{})
	return err
}

// TrimDisk discards the free blocks of the sandbox's disk (fstrim) and answers how many bytes the guest trimmed. An
// older agent answers 404 (IsNotFound), a disk without discard 501, and 409 while an earlier trim still runs.
func (c *Client) TrimDisk(ctx context.Context) (uint64, error) {
	var out struct {
		Trimmed uint64 `json:"trimmed"`
	}
	_, err := c.do(ctx, http.MethodPost, "/disk/trim", nil, &out)
	return out.Trimmed, err
}

// Mount makes the guest's read-only mounts the specs (an empty list unmounts them all).
func (c *Client) Mount(ctx context.Context, specs []MountSpec) ([]MountResult, error) {
	if specs == nil {
		specs = []MountSpec{}
	}
	var out []MountResult
	_, err := c.do(ctx, http.MethodPost, "/mounts", jsonBody(specs), &out)
	return out, err
}

func (c *Client) Sync(ctx context.Context) error {
	_, err := c.do(ctx, http.MethodPost, "/sync", nil, &map[string]any{})
	return err
}

func (c *Client) Exec(ctx context.Context, req ExecRequest) (ExecResult, error) {
	req.Stream = false
	var out ExecResult
	_, err := c.do(ctx, http.MethodPost, execPath(req), jsonBody(req), &out)
	return out, err
}

func execPath(req ExecRequest) string {
	if req.Configures {
		return "/exec?" + configuresQuery
	}
	return "/exec"
}

// ExecStream runs a command and calls onEvent for each line until its exit.
func (c *Client) ExecStream(ctx context.Context, req ExecRequest, onEvent func(ExecEvent) error) error {
	req.Stream = true
	res, err := c.do(ctx, http.MethodPost, execPath(req), jsonBody(req), nil)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	scanner := bufio.NewScanner(res.Body)
	scanner.Buffer(make([]byte, 64*1024), 8*1024*1024)
	for scanner.Scan() {
		var event ExecEvent
		if err := json.Unmarshal(scanner.Bytes(), &event); err != nil {
			return err
		}
		if err := onEvent(event); err != nil {
			return err
		}
		if event.Exit != nil || event.Error != "" {
			return nil
		}
	}
	if err := scanner.Err(); err != nil {
		return err
	}
	return errors.New("command stream ended without an exit")
}

// ReadFile reads the file at path, or with a length, at most length bytes of it from offset.
func (c *Client) ReadFile(ctx context.Context, path string, offset, length int64) (proto.FileRead, error) {
	q := url.Values{"path": {path}}
	if length > 0 {
		q.Set("offset", strconv.FormatInt(offset, 10))
		q.Set("length", strconv.FormatInt(length, 10))
	}
	res, err := c.do(ctx, http.MethodGet, "/files?"+q.Encode(), nil, nil)
	if err != nil {
		return proto.FileRead{}, err
	}
	defer res.Body.Close()
	mode, _ := strconv.ParseUint(res.Header.Get("x-file-mode"), 8, 32)
	read := proto.FileRead{Mode: uint32(mode), Revision: res.Header.Get("x-file-revision")}
	if length <= 0 {
		read.Data, err = io.ReadAll(answer(res))
		read.Size = int64(len(read.Data))
		return read, err
	}
	if header := res.Header.Get("x-file-size"); header != "" {
		if read.Size, err = strconv.ParseInt(header, 10, 64); err != nil {
			return proto.FileRead{}, fmt.Errorf("guest agent: x-file-size %q", header)
		}
		read.Data, err = io.ReadAll(io.LimitReader(res.Body, length))
		return read, err
	}
	// A guest agent from before ranged reads (in an older image) sends the whole file: skip to offset and keep length,
	// without holding the rest.
	skipped, err := io.CopyN(io.Discard, res.Body, offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return proto.FileRead{}, err
	}
	if read.Data, err = io.ReadAll(io.LimitReader(res.Body, length)); err != nil {
		return proto.FileRead{}, err
	}
	read.Size = res.ContentLength
	if read.Size < 0 {
		rest, err := io.Copy(io.Discard, res.Body)
		if err != nil {
			return proto.FileRead{}, err
		}
		read.Size = skipped + int64(len(read.Data)) + rest
	}
	return read, nil
}

// writeURL is where a file is written to: with ifAbsent, where it is only put in place if nothing is there.
func writeURL(path string, mode uint32, ifAbsent bool) string {
	q := url.Values{"path": {path}}
	if mode != 0 {
		q.Set("mode", strconv.FormatUint(uint64(mode), 8))
	}
	route := "http://guest/files"
	if ifAbsent {
		route += "/new"
	}
	return route + "?" + q.Encode()
}

// WriteFile writes data to the file at path, with mode (0 is the agent's default, 0644). With ifAbsent, what is there is
// left and the write refused: a file or a link is the agent's 412 (IsThere), a directory its 409 (IsConflict), and an
// agent or filesystem that can't tell, IsNoIfAbsent.
func (c *Client) WriteFile(ctx context.Context, path string, data []byte, mode uint32, ifAbsent bool) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, writeURL(path, mode, ifAbsent), bytes.NewReader(data))
	if err != nil {
		return err
	}
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode >= 300 {
		return refusal(res)
	}
	return nil
}

// ReadFileStream opens the whole file at path to be read as the guest sends it, so a large file is never held in the
// host's memory. It answers the body (the caller closes it), the file's size and its mode; a missing file is the
// agent's 404, as ReadFile's is (IsNotFound).
func (c *Client) ReadFileStream(ctx context.Context, path string) (io.ReadCloser, int64, uint32, error) {
	res, err := c.do(ctx, http.MethodGet, "/files?"+url.Values{"path": {path}}.Encode(), nil, nil)
	if err != nil {
		return nil, 0, 0, err
	}
	mode, _ := strconv.ParseUint(res.Header.Get("x-file-mode"), 8, 32)
	size := res.ContentLength
	if header := res.Header.Get("x-file-size"); size < 0 && header != "" {
		if size, err = strconv.ParseInt(header, 10, 64); err != nil {
			res.Body.Close()
			return nil, 0, 0, fmt.Errorf("guest agent: x-file-size %q", header)
		}
	}
	if size < 0 {
		// The size is answered before the first byte is sent on, so a read without one can't be streamed.
		res.Body.Close()
		return nil, 0, 0, errors.New("guest agent: a file read answered without its size")
	}
	return res.Body, size, uint32(mode), nil
}

// WriteFileStream writes what r gives to the file at path as it comes, with mode (0 is the agent's default, 0644). The
// agent writes beside the file and renames it into place only once the body has ended, so a read error from r (or a
// cancelled ctx) leaves the file as it was. It answers the size the agent wrote. ifAbsent is WriteFile's, refused before
// the body is read where something is there already.
func (c *Client) WriteFileStream(ctx context.Context, path string, r io.Reader, mode uint32, ifAbsent bool) (int64, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, writeURL(path, mode, ifAbsent), r)
	if err != nil {
		return 0, err
	}
	// Unknown until the last byte has come: the body goes chunked, and only a body that ended properly is complete.
	req.ContentLength = -1
	res, err := c.http.Do(req)
	if err != nil {
		return 0, err
	}
	if res.StatusCode >= 300 {
		return 0, refusal(res)
	}
	defer res.Body.Close()
	var out struct {
		Size int64 `json:"size"`
	}
	if err := json.NewDecoder(answer(res)).Decode(&out); err != nil {
		return 0, fmt.Errorf("guest agent: a write's answer: %w", err)
	}
	return out.Size, nil
}

// ExtractArchive has the agent extract the tar at p.Archive into the directory p.Target with its own code (ExtractTar),
// then delete the tar; with RealTarget, into a target with no link at or above it (ExtractTarIntoRealDir), which only
// an agent reporting proto.GuestFeatureRealTarget in its Health does: an older one ignores it, as it does LinkWorkspace,
// which its answer then doesn't say. An archive it won't extract is the agent's 400 (IsRefused); an agent from before
// it, 404 or 405 (IsUnknownRoute).
func (c *Client) ExtractArchive(ctx context.Context, p proto.FileExtractParams) (proto.FileExtracted, error) {
	q := url.Values{"archive": {p.Archive}, "target": {p.Target}}
	if p.RealTarget {
		q.Set("realTarget", "1")
	}
	if p.LinkWorkspace {
		q.Set("linkWorkspace", "1")
	}
	var done proto.FileExtracted
	_, err := c.do(ctx, http.MethodPost, "/files/extract?"+q.Encode(), nil, &done)
	return done, err
}

// IsRefused reports a 400 from the agent: what it was asked can't be done as asked.
func IsRefused(err error) bool {
	var api *apiError
	return errors.As(err, &api) && api.Status == 400
}

// IsConflict reports a 409 from the agent (a command ID already known).
func IsConflict(err error) bool {
	var api *apiError
	return errors.As(err, &api) && api.Status == 409
}

// IsThere reports a 412 from the agent: a file or a link is where one was only to be put if nothing was.
func IsThere(err error) bool { return StatusOf(err) == http.StatusPreconditionFailed }

// IsNoIfAbsent reports that a file can't be put only where nothing is: the agent is from before it could, or the path's
// filesystem has no such rename.
func IsNoIfAbsent(err error) bool {
	return IsUnknownRoute(err) || StatusOf(err) == http.StatusNotImplemented
}

// IsUnknownRoute reports the agent not serving what it was asked for at all: one from before it.
func IsUnknownRoute(err error) bool {
	var api *apiError
	return errors.As(err, &api) && (api.Status == 404 || api.Status == 405)
}

// RefusalMessage is the agent's own words for a refusal, without the status.
func RefusalMessage(err error) string {
	var api *apiError
	if errors.As(err, &api) {
		return api.Message
	}
	return err.Error()
}

func (c *Client) DeleteFile(ctx context.Context, path string, recursive bool) error {
	q := url.Values{"path": {path}}
	if recursive {
		q.Set("recursive", "true")
	}
	_, err := c.do(ctx, http.MethodDelete, "/files?"+q.Encode(), nil, &map[string]any{})
	return err
}

// ListFiles lists the page of the directory at path; an agent from before pages answers all of it, not Paged.
func (c *Client) ListFiles(ctx context.Context, path string, page proto.FilePage) (proto.FileList, error) {
	q := url.Values{"path": {path}}
	if page.Limit > 0 {
		q.Set("limit", strconv.Itoa(page.Limit))
		q.Set("after", string(page.After))
	}
	var out proto.FileList
	_, err := c.do(ctx, http.MethodGet, "/files/list?"+q.Encode(), nil, &out)
	return out, err
}

// MountBundles has the guest mount these bundles (and unmount any other bundle it has mounted), answering how each
// went, and which bundle drives are still mounted from. A guest agent from before bundle mounts answers 404
// (IsNotFound).
func (c *Client) MountBundles(ctx context.Context, mounts []BundleMount) (BundlesAnswer, error) {
	if mounts == nil {
		mounts = []BundleMount{}
	}
	var out BundlesAnswer
	_, err := c.do(ctx, http.MethodPost, "/bundles", jsonBody(map[string]any{"mounts": mounts}), &out)
	return out, err
}

// MountSticky has the guest mount these sticky disks read-write, answering how each went. A guest agent from before
// sticky disks answers 404 (IsNotFound).
func (c *Client) MountSticky(ctx context.Context, mounts []StickyMount) ([]StickyResult, error) {
	if mounts == nil {
		mounts = []StickyMount{}
	}
	var out struct {
		Mounts []StickyResult `json:"mounts"`
	}
	_, err := c.do(ctx, http.MethodPost, "/sticky", jsonBody(map[string]any{"mounts": mounts}), &out)
	return out.Mounts, err
}

// FreezeSticky has the guest write back and freeze (FIFREEZE) the sticky disk mounted at path, so its drive's file
// holds still until ThawSticky or until lease lapses, when the guest thaws it by itself. Freezing it again within the
// lease renews it.
func (c *Client) FreezeSticky(ctx context.Context, path string, lease time.Duration) error {
	body := map[string]any{"path": path, "leaseMs": lease.Milliseconds()}
	_, err := c.do(ctx, http.MethodPost, "/sticky/freeze", jsonBody(body), &map[string]any{})
	return err
}

// TrimSticky discards the free blocks of the sticky disk mounted at path (fstrim) and answers how many bytes the guest
// trimmed. An older agent, or a path with no sticky disk, answers 404 (IsNotFound), a drive without discard 501, and
// 409 while an earlier trim of a sticky disk still runs.
func (c *Client) TrimSticky(ctx context.Context, path string) (uint64, error) {
	var out struct {
		Trimmed uint64 `json:"trimmed"`
	}
	_, err := c.do(ctx, http.MethodPost, "/sticky/trim", jsonBody(map[string]string{"path": path}), &out)
	return out.Trimmed, err
}

// ThawSticky thaws (FITHAW) the sticky disk mounted at path; one that isn't frozen is fine.
func (c *Client) ThawSticky(ctx context.Context, path string) error {
	_, err := c.do(ctx, http.MethodPost, "/sticky/thaw", jsonBody(map[string]string{"path": path}), &map[string]any{})
	return err
}

// DialPort opens a byte stream to a TCP port on the guest's loopback.
func (c *Client) DialPort(ctx context.Context, port int) (net.Conn, error) {
	conn, err := c.dial(ctx)
	if err != nil {
		return nil, err
	}
	// Until the upgrade is answered, a cancelled ctx closes the socket, so a guest that never answers can't hold the
	// dial (and what waits on it, such as the sandbox's delete) open. stop disarms it for the stream that's returned.
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	fmt.Fprintf(conn, "GET /ports/%d HTTP/1.1\r\nHost: guest\r\nConnection: Upgrade\r\nUpgrade: %s\r\n\r\n", port, PortUpgrade)
	reader := bufio.NewReader(conn)
	res, err := http.ReadResponse(reader, nil)
	if err != nil {
		stop()
		conn.Close()
		if ctx.Err() != nil {
			err = ctx.Err()
		}
		return nil, err
	}
	if res.StatusCode != http.StatusSwitchingProtocols {
		// Still armed while the refusal's body is read, which a guest could withhold too.
		raw, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		stop()
		conn.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &apiError{Status: res.StatusCode, Message: strings.TrimSpace(string(raw))}
	}
	if !stop() {
		conn.Close()
		return nil, ctx.Err()
	}
	if reader.Buffered() > 0 {
		return &readerConn{Conn: conn, reader: reader}, nil
	}
	return conn, nil
}

type readerConn struct {
	net.Conn
	reader *bufio.Reader
}

func (c *readerConn) Read(p []byte) (int, error) { return c.reader.Read(p) }

// StartCommand runs req (with its ID) in the background (POST /exec/start) and answers its pid. A guest from before
// detached commands by ID answers IsUnknownRoute.
func (c *Client) StartCommand(ctx context.Context, req ExecRequest) (ExecResult, error) {
	req.Stream, req.Detached = false, false
	var out ExecResult
	_, err := c.do(ctx, http.MethodPost, "/exec/start", jsonBody(req), &out)
	return out, err
}

// CommandStatus is a command's state by its ID (GET /exec/{id}), waiting up to wait for a running one to end. A
// command the guest doesn't know is IsNotFound.
func (c *Client) CommandStatus(ctx context.Context, id string, wait time.Duration) (ExecStatus, error) {
	return c.WatchCommand(ctx, id, wait, nil)
}

// WatchCommand is CommandStatus with more, where it is given, told how much output there is as it waits. An agent from
// before it could tells nothing, and answers as ever.
func (c *Client) WatchCommand(ctx context.Context, id string, wait time.Duration, more func(ExecMore)) (ExecStatus, error) {
	path := "/exec/" + url.PathEscape(id)
	if wait > 0 {
		path += "?waitMs=" + strconv.FormatInt(wait.Milliseconds(), 10)
		if more != nil {
			path += "&tell=1"
		}
	}
	res, err := c.do(ctx, http.MethodGet, path, nil, nil)
	if err != nil {
		return ExecStatus{}, err
	}
	defer res.Body.Close()
	for lines := json.NewDecoder(answer(res)); ; {
		var line struct {
			ExecStatus
			More *ExecMore `json:"more"`
		}
		if err := lines.Decode(&line); err != nil {
			return ExecStatus{}, err
		}
		if line.More == nil {
			return line.ExecStatus, nil
		}
		if more != nil {
			more(*line.More)
		}
	}
}

// CommandOutput reads a part of a command's kept output (GET /exec/{id}/output): at most length bytes (at most
// MaxOutputRead) of stream from offset. A guest from before kept output answers IsUnknownRoute.
func (c *Client) CommandOutput(ctx context.Context, id, stream string, offset, length int64) (CommandOutput, error) {
	var out CommandOutput
	q := url.Values{"stream": {stream}, "offset": {strconv.FormatInt(offset, 10)}, "length": {strconv.FormatInt(length, 10)}}
	_, err := c.do(ctx, http.MethodGet, "/exec/"+url.PathEscape(id)+"/output?"+q.Encode(), nil, &out)
	return out, err
}

// CommandOutputTail reads the last last bytes (at most MaxOutputRead) of a command's kept output, or all of a shorter
// stream. Also sends offset=0 and length=last so a guest from before `last` returns at most last bytes from offset 0
// rather than MaxOutputRead, letting the caller detect it (Size > last && Offset == 0) and fall back cleanly.
func (c *Client) CommandOutputTail(ctx context.Context, id, stream string, last int64) (CommandOutput, error) {
	var out CommandOutput
	n := strconv.FormatInt(last, 10)
	q := url.Values{"stream": {stream}, "offset": {"0"}, "length": {n}, "last": {n}}
	_, err := c.do(ctx, http.MethodGet, "/exec/"+url.PathEscape(id)+"/output?"+q.Encode(), nil, &out)
	return out, err
}

// KillCommand kills a command by its ID and its process group (POST /exec/{id}/kill), saying whether it was running.
// A command the guest doesn't know is IsNotFound; a guest from before kills answers IsUnknownRoute.
func (c *Client) KillCommand(ctx context.Context, id string) (bool, error) {
	var out struct {
		Killed bool `json:"killed"`
	}
	_, err := c.do(ctx, http.MethodPost, "/exec/"+url.PathEscape(id)+"/kill", nil, &out)
	return out.Killed, err
}

// partQuery is an upload in parts' path and upload ID as the agent's query.
func partQuery(path, upload string) url.Values {
	return url.Values{"path": {path}, "upload": {upload}}
}

// WritePart writes data at offset into the staged file of the upload named upload of path (PUT /files/part). An agent
// from before uploads in parts answers 404 or 405 (IsUnknownRoute); a full disk, 507 (IsFull).
func (c *Client) WritePart(ctx context.Context, path, upload string, offset int64, data []byte) (int64, error) {
	q := partQuery(path, upload)
	q.Set("offset", strconv.FormatInt(offset, 10))
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, "http://guest/files/part?"+q.Encode(), bytes.NewReader(data))
	if err != nil {
		return 0, err
	}
	res, err := c.http.Do(req)
	if err != nil {
		return 0, err
	}
	if res.StatusCode >= 300 {
		return 0, refusal(res)
	}
	defer res.Body.Close()
	var out struct {
		Size int64 `json:"size"`
	}
	if err := json.NewDecoder(answer(res)).Decode(&out); err != nil {
		return 0, fmt.Errorf("guest agent: a part's answer: %w", err)
	}
	return out.Size, nil
}

// CompleteUpload moves the upload's staged file over path once it is size bytes with that SHA-256 (POST
// /files/complete), with mode (0 is 0644). A failed check is the agent's 400 (IsRefused); an upload it doesn't have,
// 409 (IsConflict). It answers the file's size and mode.
func (c *Client) CompleteUpload(ctx context.Context, path, upload string, size int64, sha256 string, mode uint32) (int64, uint32, error) {
	q := partQuery(path, upload)
	q.Set("size", strconv.FormatInt(size, 10))
	q.Set("sha256", sha256)
	if mode != 0 {
		q.Set("mode", strconv.FormatUint(uint64(mode), 8))
	}
	var out struct {
		Size int64  `json:"size"`
		Mode string `json:"mode"`
	}
	if _, err := c.do(ctx, http.MethodPost, "/files/complete?"+q.Encode(), nil, &out); err != nil {
		return 0, 0, err
	}
	m, _ := strconv.ParseUint(out.Mode, 8, 32)
	return out.Size, uint32(m), nil
}

// AbortUpload discards the upload's staged file (DELETE /files/part).
func (c *Client) AbortUpload(ctx context.Context, path, upload string) error {
	res, err := c.do(ctx, http.MethodDelete, "/files/part?"+partQuery(path, upload).Encode(), nil, nil)
	if err != nil {
		return err
	}
	res.Body.Close()
	return nil
}

// IsFull reports a 507 from the agent: the sandbox's disk is full.
func IsFull(err error) bool {
	var api *apiError
	return errors.As(err, &api) && api.Status == 507
}
