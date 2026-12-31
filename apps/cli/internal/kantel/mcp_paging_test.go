package kantel

import (
	"encoding/base64"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// mcpOver is an MCP server over a fake Kantel with these routes.
func mcpOver(t *testing.T, r routes) *mcpFixture {
	f := newMCPFixture(t, 5*time.Millisecond)
	f.fake = newFake(t, r)
	f.server.client.BaseURL = f.fake.server.URL + "/v1"
	return f
}

// readBack reads a file to its end as an agent would, by the offset each answer gives, and answers the parts.
func readBack(t *testing.T, f *mcpFixture, args map[string]any) (parts []string, answers []map[string]any) {
	t.Helper()
	for range 1000 {
		answer := generic(f.handle(t, toolCall(1, "file_read", args), nil))
		result, _ := answer["result"].(map[string]any)
		answers = append(answers, result)
		content, _ := result["content"].([]any)
		if result["isError"] == true || len(content) == 0 {
			t.Fatalf("answered %v", result)
		}
		parts = append(parts, jsonAt(content[0], "text").(string))
		if len(content) == 1 {
			return parts, answers
		}
		_, next, more := strings.Cut(jsonAt(content[1], "text").(string), "call file_read again with offset ")
		if !more {
			return parts, answers
		}
		offset, err := strconv.Atoi(strings.TrimSuffix(next, "]"))
		if err != nil {
			t.Fatal(err)
		}
		args["offset"] = offset
	}
	t.Fatal("it never ended")
	return nil, nil
}

func TestMCPReadsAFileInParts(t *testing.T) {
	// Characters of 1 to 4 bytes, so parts are cut inside one at every place there is.
	text := strings.Repeat("aé漢🙂", 20_000)
	f := mcpOver(t, routes{"GET /v1/sandboxes/sbx_1/files": ranged("/srv/a.txt", []byte(text))})
	parts, answers := readBack(t, f, map[string]any{"sandboxId": "sbx_1", "path": "a.txt"})
	eq(t, "the parts make the file", strings.Join(parts, "") == text, true)
	eq(t, "parts", len(parts), 4)
	for _, part := range parts {
		eq(t, "whole characters", utf8.ValidString(part), true)
		eq(t, "at most 64 KiB", len(part) <= readDefault, true)
	}
	for _, answer := range answers {
		if _, twice := answer["structuredContent"]; twice {
			t.Error("the content is sent again as structured content")
		}
	}
	contains(t, "says there is more", jsonAt(answers[0], "content", 1, "text").(string), "of 200000; there is more: call file_read again with offset 655")

	// However little is asked for, the next read gets further.
	small := mcpOver(t, routes{"GET /v1/sandboxes/sbx_1/files": ranged("/srv/a.txt", []byte("é🙂漢"))})
	parts, _ = readBack(t, small, map[string]any{"sandboxId": "sbx_1", "path": "a.txt", "length": 1})
	eq(t, "small parts", strings.Join(parts, "|"), "é|🙂|漢")

	raw, _ := readBack(t, f, map[string]any{"sandboxId": "sbx_1", "path": "a.txt", "encoding": "base64", "length": maxFile})
	got, _ := base64.StdEncoding.DecodeString(raw[0])
	eq(t, "base64", string(got) == text && len(raw) == 1, true)
}

func TestMCPReadsAFileWhole(t *testing.T) {
	for name, c := range map[string]struct {
		content string
		args    map[string]any
		want    []string
		failed  bool
	}{
		"a small file":            {"hi\n", nil, []string{"hi\n"}, false},
		"an empty one":            {"", nil, []string{""}, false},
		"past its end":            {"hi\n", map[string]any{"offset": 9}, []string{"", "[kantel: /srv/a is 3 bytes, so there is nothing at that offset]"}, false},
		"its end":                 {"hello", map[string]any{"offset": 3}, []string{"lo", "[kantel: bytes 3 to 5 of 5, the end of the file]"}, false},
		"not text":                {"\xff\xfe", nil, []string{"/srv/a is not UTF-8 text: read it with encoding base64"}, true},
		"cut short in a letter":   {"caf\xc3", nil, []string{"/srv/a is not UTF-8 text: read it with encoding base64"}, true},
		"not text, but in base64": {"\xff\xfe", map[string]any{"encoding": "base64"}, []string{"//4="}, false},
	} {
		for kantel, whole := range map[string]bool{"": false, " from one before ranged reads": true} {
			t.Run(name+kantel, func(t *testing.T) {
				f := mcpOver(t, routes{"GET /v1/sandboxes/sbx_1/files": func(asked call) any {
					if whole {
						return map[string]any{"path": "/srv/a", "encoding": "base64", "size": len(c.content), "content": base64.StdEncoding.EncodeToString([]byte(c.content))}
					}
					offset, _ := strconv.Atoi(url.Values(asked.Query).Get("offset"))
					offset = min(offset, len(c.content))
					return map[string]any{"path": "/srv/a", "encoding": "base64", "size": len(c.content), "offset": offset,
						"content": base64.StdEncoding.EncodeToString([]byte(c.content[offset:]))}
				}})
				args := map[string]any{"sandboxId": "sbx_1", "path": "a"}
				for k, v := range c.args {
					args[k] = v
				}
				result := generic(f.handle(t, toolCall(1, "file_read", args), nil))["result"]
				var got []string
				for _, item := range jsonAt(result, "content").([]any) {
					got = append(got, jsonAt(item, "text").(string))
				}
				eqList(t, "text", got, c.want...)
				eq(t, "isError", jsonAt(result, "isError") == true, c.failed)
			})
		}
	}
}

func TestMCPPagesThroughItsLists(t *testing.T) {
	for tool, c := range map[string]struct{ route, sandbox string }{
		"sandbox_list":  {"GET /v1/sandboxes", ""},
		"snapshot_list": {"GET /v1/snapshots", ""},
		"file_list":     {"GET /v1/sandboxes/sbx_1/files/list", "sbx_1"},
	} {
		t.Run(tool, func(t *testing.T) {
			f := mcpOver(t, routes{c.route: func(asked call) any {
				if url.Values(asked.Query).Get("cursor") == "c2" {
					return map[string]any{"path": "/", "items": []any{}}
				}
				return map[string]any{"path": "/", "items": []any{}, "nextCursor": "c2"}
			}})
			args := map[string]any{"limit": 1}
			if c.sandbox != "" {
				args["sandboxId"] = c.sandbox
			}
			first := resultOf(t, f.handle(t, toolCall(1, tool, args), nil))
			contains(t, "first", first.text, "There are more: call "+tool+" again with cursor c2 for them.")
			args["cursor"] = "c2"
			last := resultOf(t, f.handle(t, toolCall(2, tool, args), nil))
			eq(t, "last says there are more", strings.Contains(last.text, "There are more"), false)
			eq(t, "query", url.Values(f.fake.Calls()[1].Query).Encode(), "cursor=c2&limit=1")
		})
	}
}
