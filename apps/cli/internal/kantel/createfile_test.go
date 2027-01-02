package kantel

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const aFile = "/v1/sandboxes/sbx_test1/files"

// taken is Kantel's refusal to create a file where one is.
func taken() reply {
	return reply{Status: 409, Body: map[string]any{"error": map[string]any{"code": "conflict", "message": "/srv/a is there already",
		"details": map[string]any{"reason": "file_exists"}}}}
}

// wrote is a file's write answered, of a size.
func wrote(size int) func(call) any {
	return func(call) any {
		return map[string]any{"name": "a", "path": "/srv/a", "kind": "file", "size": size}
	}
}

// createOnly is routes where any write that could replace a file fails the test.
func createOnly(t *testing.T, r routes) routes {
	for _, replacing := range []string{"PUT " + aFile, "PUT " + aFile + "/parts", "POST /v1/sandboxes/sbx_test1/commands"} {
		r[replacing] = func(call) any {
			t.Errorf("%s was sent, which may replace what is there", replacing)
			return kantelError(500, "internal", "no")
		}
	}
	return r
}

// With --no-replace only a create is ever sent, once, and each way it can end says whether anything was written.
func TestFilesPutNoReplace(t *testing.T) {
	dir := t.TempDir()
	_ = os.WriteFile(filepath.Join(dir, "a"), []byte("hello"), 0o755)
	for name, c := range map[string]struct {
		answer func(call) any
		code   int
		says   string
	}{
		"nothing there":    {wrote(5), 0, "Wrote /srv/a (5 B).\n"},
		"a file there":     {func(call) any { return taken() }, 1, "conflict: /srv/a is there already (reason: file_exists)\nWithout --no-replace, files put replaces it.\n"},
		"a directory":      {func(call) any { return kantelError(409, "conflict", "/srv/a is a directory") }, 1, "kantel: conflict: /srv/a is a directory\n"},
		"an older Kantel":  {func(call) any { return reply{Status: 405, Text: "Method Not Allowed"} }, 1, "not_supported: this Kantel is too old to write a file only where nothing is, so nothing was written\n"},
		"an older host":    {func(call) any { return kantelError(501, "not_supported", "Its host is too old") }, 1, "kantel: not_supported: Its host is too old\n"},
		"no answer":        {func(call) any { return drop() }, 1, "The file may have been written all the same: read it before you write it again\n"},
		"a proxy's answer": {func(call) any { return reply{Status: 502, Text: "Bad gateway"} }, 1, "The file may have been written all the same"},
	} {
		r := run(t, []string{"files", "put", "sbx_test1", "a", "/srv/a", "--no-replace"}, opts{configDir: dir, routes: createOnly(t, routes{"POST " + aFile: c.answer})})
		eq(t, name+": exit", r.Code, c.code)
		contains(t, name, r.Stdout+r.Stderr, c.says)
		// Sent again, a create that was done and whose answer was lost would be refused for its own file.
		eq(t, name+": sent", strings.Join(lines(r.Calls), ", "), "POST "+aFile)
		eq(t, name+": body", string(r.Calls[0].Raw), `{"content":"hello","encoding":"utf8","mode":"0755","path":"/srv/a"}`)
	}
	piped := run(t, []string{"files", "put", "sbx_test1", "-", "/srv/a", "--no-replace"}, opts{stdin: "hi", routes: createOnly(t, routes{"POST " + aFile: wrote(2)})})
	eq(t, "stdin", piped.Code, 0)
	// Without the flag it replaces, as ever.
	plain := run(t, []string{"files", "put", "sbx_test1", "a", "/srv/a"}, opts{configDir: dir, routes: routes{"PUT " + aFile: wrote(5)}})
	eq(t, "replaces", strings.Join(lines(plain.Calls), ", "), "PUT "+aFile)
}

// A file over 1 MiB goes by a signed URL that was made for a create, or not at all.
func TestFilesPutNoReplaceOfALargeFile(t *testing.T) {
	dir := t.TempDir()
	big := bigPattern(maxFile + 1)
	_ = os.WriteFile(filepath.Join(dir, "a"), big, 0o755)
	sign := "POST " + aFile + "/upload-url"
	const send = "PUT /v1/file-urls/kfu_secret"
	heeds := func(c call) any {
		eq(t, "asked", c.Body["ifAbsent"], any(true))
		signed := signedUpload(c).(map[string]any)
		signed["ifAbsent"] = true
		return signed
	}
	arrived := func(c call) any {
		eq(t, "the whole file", string(c.Raw) == string(big), true)
		return map[string]any{"path": "/srv/a", "size": len(c.Raw), "mode": "0755"}
	}
	for name, c := range map[string]struct {
		sign, send func(call) any
		code       int
		says       string
		calls      int
	}{
		"nothing there":                {heeds, arrived, 0, "Wrote /srv/a (1.0 MiB).\n", 2},
		"a file there":                 {heeds, func(call) any { return taken() }, 1, "(reason: file_exists)\nWithout --no-replace", 2},
		"a Kantel that doesn't say so": {signedUpload, arrived, 1, "this Kantel is too old to write a file only where nothing is, so nothing was written\n", 1},
		"an isolate":                   {func(call) any { return kantelError(501, "not_supported", "Only a microVM's files are streamed") }, arrived, 1, "Only a microVM's files are streamed\n", 1},
		"a proxy that takes less":      {heeds, func(call) any { return reply{Status: 413, Text: "Too large"} }, 1, "takes no file this big in one request, so nothing was written\n", 2},
		"no answer":                    {heeds, func(call) any { return drop() }, 1, "unexpected EOF). The file may have been written all the same", 2},
	} {
		r := run(t, []string{"files", "put", "sbx_test1", "a", "/srv/a", "--no-replace"}, opts{configDir: dir,
			routes: createOnly(t, routes{sign: c.sign, send: c.send})})
		eq(t, name+": exit "+r.Stderr, r.Code, c.code)
		contains(t, name, r.Stdout+r.Stderr, c.says)
		eq(t, name+": calls", len(r.Calls), c.calls)
		// Whoever has the URL may write the file.
		notContains(t, name, r.Stdout+r.Stderr, "kfu_secret")
	}
	asJSON := run(t, []string{"files", "put", "sbx_test1", "a", "/srv/a", "--no-replace", "--json"}, opts{configDir: dir, routes: routes{sign: heeds, send: arrived}})
	contains(t, "as JSON", asJSON.Stdout, fmt.Sprintf(`"size": %d`, len(big)))
	piped := run(t, []string{"files", "put", "sbx_test1", "-", "/srv/a", "--no-replace"}, opts{stdin: string(big), routes: createOnly(t, routes{})})
	eq(t, "stdin: exit", piped.Code, 1)
	contains(t, "stdin", piped.Stderr, "what is piped in is over 1 MiB, the most files put sends of it. Save it to a file, and put that\n")
}

func TestFileWriteIfAbsent(t *testing.T) {
	write := func(answer func(call) any, args map[string]any) (callResult, []string) {
		f := newMCPFixture(t, 0)
		r := newFake(t, routes{"POST /v1/sandboxes/sbx_mcp1/files": answer, "PUT /v1/sandboxes/sbx_mcp1/files": wrote(2)})
		f.server.client.BaseURL = r.server.URL + "/v1"
		given := map[string]any{"sandboxId": "sbx_mcp1", "path": "/srv/a", "content": "hi"}
		for k, v := range args {
			given[k] = v
		}
		return resultOf(t, f.handle(t, toolCall(1, "file_write", given), nil)), r.Lines()
	}
	only := map[string]any{"ifAbsent": true}
	made, calls := write(wrote(2), only)
	eq(t, "made", made.isError, false)
	eq(t, "by a create", strings.Join(calls, ", "), "POST /v1/sandboxes/sbx_mcp1/files")
	there, _ := write(func(call) any { return taken() }, only)
	eq(t, "there", there.isError, true)
	contains(t, "there", there.text, "conflict (file_exists): /srv/a is there already\nRead it with file_read, or write to another path. Without ifAbsent it is replaced.")
	old, calls := write(func(call) any { return reply{Status: 405, Text: "Method Not Allowed"} }, only)
	contains(t, "an older Kantel", old.text, "not_supported: this Kantel is too old to write a file only where nothing is, so nothing was written")
	eq(t, "and isn't written over instead", len(calls), 1)
	lost, calls := write(func(call) any { return drop() }, only)
	contains(t, "no answer", lost.text, "The file may have been written all the same: read it before you write it again")
	eq(t, "no answer: sent once", len(calls), 1)
	for _, args := range []map[string]any{nil, {"ifAbsent": false}} {
		_, calls = write(wrote(2), args)
		eq(t, "replaces", strings.Join(calls, ", "), "PUT /v1/sandboxes/sbx_mcp1/files")
	}
}
