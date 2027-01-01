package protect

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
)

// pemValue is a long multiline value, a private key's shape: 3 KiB of base64 in 64-character lines.
var pemValue = func() string {
	var b strings.Builder
	b.WriteString("-----BEGIN PRIVATE KEY-----\n")
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	for i := range 3072 {
		b.WriteByte(alphabet[(i*37+11)%len(alphabet)])
		if i%64 == 63 {
			b.WriteByte('\n')
		}
	}
	b.WriteString("-----END PRIVATE KEY-----\n")
	return b.String()
}()

// pemEchoes is pemValue echoed as a JSON string, and as JSON inside a JSON string: an escape at every line's end.
func pemEchoes(tb testing.TB) string {
	once, err := json.Marshal(pemValue)
	if err != nil {
		tb.Fatal(err)
	}
	twice, err := json.Marshal(string(once))
	if err != nil {
		tb.Fatal(err)
	}
	return `{"key":` + string(once) + `,"wrapped":` + string(twice) + `}`
}

// BenchmarkScrubLongEscapedValue is a long value echoed escaped: the matcher walks it state by state.
func BenchmarkScrubLongEscapedValue(b *testing.B) {
	sc := newScrubber([]Entry{{Placeholder: phGitHub, Value: pemValue}})
	body := []byte(strings.Repeat(pemEchoes(b), 64))
	b.SetBytes(int64(len(body)))
	for b.Loop() {
		sc.replace(body)
	}
}

// BenchmarkScrubJSON is the worst case: JSON dense with escapes that begin as an escaped value could.
func BenchmarkScrubJSON(b *testing.B) {
	sc := newScrubber([]Entry{{Placeholder: phGitHub, Value: githubValue}, {Placeholder: phAwkward, Value: awkwardValue}})
	chunk := `{"id":12345,"path":"C:\\Users\\x\\file.txt","url":"https://x.test/a%20b?c=d&e=f","html":"&lt;p&gt;caf\u00e9&lt;/p&gt;","text":"plain words in a sentence with g letters"},`
	body := []byte(strings.Repeat(chunk, (1<<20)/len(chunk)))
	b.SetBytes(int64(len(body)))
	for b.Loop() {
		sc.replace(body)
	}
}

// BenchmarkScrubBinary is a download: random bytes.
func BenchmarkScrubBinary(b *testing.B) {
	sc := newScrubber([]Entry{{Placeholder: phGitHub, Value: githubValue}})
	body := make([]byte, 1<<20)
	x := uint32(1)
	for i := range body {
		x = x*1664525 + 1013904223
		body[i] = byte(x >> 24)
	}
	b.SetBytes(int64(len(body)))
	for b.Loop() {
		sc.replace(body)
	}
}

// BenchmarkScrubAPIJSON is an ordinary API answer.
func BenchmarkScrubAPIJSON(b *testing.B) {
	sc := newScrubber([]Entry{{Placeholder: phGitHub, Value: githubValue}})
	chunk := `{"login":"octocat","id":1,"node_id":"MDQ6VXNlcjE=","avatar_url":"https://github.com/images/error/octocat_happy.gif","html_url":"https://github.com/octocat","type":"User","site_admin":false,"name":"monalisa octocat","company":"GitHub","blog":"https://github.com/blog","location":"San Francisco","bio":"There once was...","public_repos":2,"created_at":"2008-01-14T04:33:35Z"},`
	body := []byte(strings.Repeat(chunk, (1<<20)/len(chunk)))
	b.SetBytes(int64(len(body)))
	for b.Loop() {
		sc.replace(body)
	}
}

// BenchmarkScrubResponses is one response after another to a sandbox whose values stay as they are, each with the
// sandbox's values as the proxy takes them for its request.
func BenchmarkScrubResponses(b *testing.B) {
	for _, secrets := range []int{1, 10, 50} {
		var entries []Entry
		for i := range secrets {
			entries = append(entries, Entry{Placeholder: fmt.Sprintf("kph_%040d", i), Value: fmt.Sprintf("%c%c_secret%030d", 'a'+i%26, 'A'+i%26, i)})
		}
		store := NewStore(func(context.Context, string) (Table, error) { return Table{Version: 1, Entries: entries}, nil })
		for name, size := range map[string]int{"1 kB": 1 << 10, "1 MB": 1 << 20} {
			b.Run(fmt.Sprintf("%d secrets, %s", secrets, name), func(b *testing.B) {
				line := `{"id":12345,"url":"https://x.test/a%20b?c=d&e=f","text":"plain words in a sentence"},`
				body := strings.Repeat(line, size/len(line)+1)[:size]
				newScrubber(entries) // the first characters' spellings are kept
				b.SetBytes(int64(size))
				b.ReportAllocs()
				for b.Loop() {
					resp := &http.Response{ProtoMajor: 1, ProtoMinor: 1, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body))}
					values, err := store.Snapshot(b.Context(), "sbx_1")
					if err != nil {
						b.Fatal(err)
					}
					if err := values.ScrubResponse(resp); err != nil {
						b.Fatal(err)
					}
					if _, err := io.Copy(io.Discard, resp.Body); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}

// BenchmarkScrubHeaders is an HTTP response with 15 typical headers and no protected value in them.
func BenchmarkScrubHeaders(b *testing.B) {
	sc := newScrubber([]Entry{
		{Placeholder: phGitHub, Value: githubValue},
		{Placeholder: phAwkward, Value: awkwardValue},
	})
	h := http.Header{
		"Content-Type":              {"application/json; charset=utf-8"},
		"Date":                      {"Fri, 01 Jan 2027 20:00:00 GMT"},
		"Server":                    {"cloudflare"},
		"Cache-Control":             {"private, max-age=60, s-maxage=60"},
		"Etag":                      {`W/"4a8b9c0d1e2f3a4b5c6d7e8f"`},
		"Vary":                      {"Accept, Authorization, Cookie, X-GitHub-OTP"},
		"X-Request-Id":              {"9f8e7d6c-5b4a-3210-fedc-ba9876543210"},
		"X-Ratelimit-Limit":         {"5000"},
		"X-Ratelimit-Remaining":     {"4999"},
		"X-Ratelimit-Reset":         {"1798837200"},
		"X-Frame-Options":           {"deny"},
		"X-Content-Type-Options":    {"nosniff"},
		"Strict-Transport-Security": {"max-age=31536000; includeSubdomains; preload"},
		"Referrer-Policy":           {"origin-when-cross-origin, strict-origin-when-cross-origin"},
		"Set-Cookie":                {"_octo=GH1.1.123456789.1798833600; Path=/; Domain=github.com; Secure; SameSite=Lax"},
	}
	b.ReportAllocs()
	for b.Loop() {
		sc.header(h)
	}
}
