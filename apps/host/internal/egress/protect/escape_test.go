package protect

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"unicode/utf16"
	"unicode/utf8"
)

// awkwardValue has a character each echo might escape: JSON's quote, backslash and control characters (a newline,
// which encoding/json and jsonEscape write differently), HTML's '<', '>' and '&', a query's '&', '=', '+' and space,
// and a path's '/'.
const awkwardValue = "a\"b\\c\x01d\ne&f=g+h i/j<k>"

var phAwkward = "kph_" + strings.Repeat("Aw", 20)

func awkwardStore() *Store {
	return NewStore(func(context.Context, string) (Table, error) {
		return Table{Version: 1, Entries: []Entry{{Placeholder: phAwkward, Name: "AWKWARD", Value: awkwardValue, Bindings: []Binding{{Host: "api.github.com"}}}}}, nil
	})
}

// sentTo answers what the destination is sent for a request: its body, or its query when the body is empty.
func sentTo(t *testing.T, store *Store, target, contentType, body string) string {
	t.Helper()
	var headers []string
	if contentType != "" {
		headers = append(headers, "Content-Type: "+contentType)
	}
	req := readRequest(t, rawRequest("POST", target, headers, body))
	if _, err := RewriteRequest(context.Background(), req, "sbx-1", githubDest, store); err != nil {
		t.Fatal(err)
	}
	if body == "" {
		return req.URL.RawQuery
	}
	return readBody(t, req)
}

func jsonNoHTML(t *testing.T, v any) string {
	t.Helper()
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		t.Fatal(err)
	}
	return buf.String()
}

// TestScrubResponseCatchesEscapedEchoes swaps a value that needs escaping into a request, then checks every form
// the destination might echo it in comes back as the placeholder: split across one-byte reads, and inside gzip.
func TestScrubResponseCatchesEscapedEchoes(t *testing.T) {
	store := awkwardStore()
	entries, err := entriesOf(store, "sbx-1")
	if err != nil {
		t.Fatal(err)
	}

	jsonSent := sentTo(t, store, "https://api.github.com/x", "application/json", `{"t":"`+phAwkward+`"}`)
	var decoded struct{ T string }
	if err := json.Unmarshal([]byte(jsonSent), &decoded); err != nil || decoded.T != awkwardValue {
		t.Fatalf("the JSON sent doesn't hold the value: %v", err)
	}
	formSent := sentTo(t, store, "https://api.github.com/x", "application/x-www-form-urlencoded", "t="+phAwkward)
	if form, err := url.ParseQuery(formSent); err != nil || form.Get("t") != awkwardValue {
		t.Fatalf("the form sent doesn't hold the value: %v", err)
	}
	querySent := sentTo(t, store, "https://api.github.com/x?t="+phAwkward, "", "")
	if q, err := url.ParseQuery(querySent); err != nil || q.Get("t") != awkwardValue {
		t.Fatalf("the query sent doesn't hold the value: %v", err)
	}
	marshalled, err := json.Marshal(map[string]string{"t": awkwardValue})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(marshalled), `\u003c`) {
		t.Fatalf("encoding/json didn't escape '<': the HTML-escaped form isn't being tested")
	}

	echoes := []struct {
		name, body, want string
	}{
		{"the JSON body as sent", jsonSent, `{"t":"` + phAwkward + `"}`},
		{"re-encoded by encoding/json", string(marshalled), `{"t":"` + phAwkward + `"}`},
		{"re-encoded without HTML escaping", jsonNoHTML(t, map[string]string{"t": awkwardValue}), `{"t":"` + phAwkward + `"}` + "\n"},
		{"the form as sent", "echo: " + formSent, "echo: t=" + phAwkward},
		{"the query as sent", "https://api.github.com/x?" + querySent + "&n=1", "https://api.github.com/x?t=" + phAwkward + "&n=1"},
		{"in a path", "https://api.github.com/files/" + url.PathEscape(awkwardValue) + "/raw", "https://api.github.com/files/" + phAwkward + "/raw"},
		{"as it is", "raw " + awkwardValue + "!", "raw " + phAwkward + "!"},
		{"every form at once", jsonSent + string(marshalled) + formSent + awkwardValue, `{"t":"` + phAwkward + `"}{"t":"` + phAwkward + `"}t=` + phAwkward + phAwkward},
	}
	for _, e := range echoes {
		for _, gz := range []bool{false, true} {
			name := e.name
			if gz {
				name += ", gzip"
			}
			t.Run(name, func(t *testing.T) {
				body := []byte(e.body)
				header := http.Header{"Content-Type": {"text/plain"}}
				if gz {
					body = gzipped(t, e.body)
					header.Set("Content-Encoding", "gzip")
				}
				resp := response(header, body, true)
				if err := NewFixed(entries).ScrubResponse(resp); err != nil {
					t.Fatal(err)
				}
				got, err := io.ReadAll(resp.Body)
				if err != nil {
					t.Fatal(err)
				}
				if string(got) != e.want {
					t.Fatalf("body %q, want %q", got, e.want)
				}
			})
		}
	}

	t.Run("in a header", func(t *testing.T) {
		resp := response(http.Header{"Location": {"/x?t=" + url.QueryEscape(awkwardValue)}}, nil, false)
		resp.Body = http.NoBody
		if err := NewFixed(entries).ScrubResponse(resp); err != nil {
			t.Fatal(err)
		}
		if got := resp.Header.Get("Location"); got != "/x?t="+phAwkward {
			t.Fatalf("Location is %q", got)
		}
	})
}

// TestScrubberCatchesALongEscapedValue checks a long multiline value, escaped once and twice, comes back whole.
func TestScrubberCatchesALongEscapedValue(t *testing.T) {
	sc := newScrubber([]Entry{{Placeholder: phGitHub, Value: pemValue}})
	out, _ := sc.replace([]byte(pemEchoes(t)))
	if want := `{"key":"` + phGitHub + `","wrapped":"\"` + phGitHub + `\""}`; string(out) != want {
		t.Fatalf("got %.200q, want %q", out, want)
	}
}

// TestDecoderKeepsOneCandidatesReadings checks the decoder's readings are kept for the candidate being matched only:
// a message of escaped near-misses (each "%67" reads as a value's first 'g', then fails) leaves none from earlier
// starts behind, so what it keeps doesn't grow with the message.
func TestDecoderKeepsOneCandidatesReadings(t *testing.T) {
	sc := newScrubber([]Entry{{Placeholder: phGitHub, Value: githubValue}, {Placeholder: phNPM, Value: npmValue}})
	buf := []byte(strings.Repeat("%2567", 4096))
	d := decoder{buf: buf, eof: true}
	most := 0
	for s := 0; s < len(buf); s += 5 {
		if end, _, _ := sc.matchAt(&d, s); end >= 0 {
			t.Fatalf("a match at %d", s)
		}
		most = max(most, len(d.memo))
	}
	if most == 0 || most > 16 {
		t.Fatalf("the decoder kept up to %d readings at once, want a few", most)
	}
	if out, changed := sc.replace(buf); changed || !bytes.Equal(out, buf) {
		t.Fatal("near-misses were changed")
	}
}

// TestScrubberPrefersAValuesOwnText checks a value's own text keeps its placeholder where it is another value's
// escaped form, and that an escaped form still finds its own value.
func TestScrubberPrefersAValuesOwnText(t *testing.T) {
	spaced := Entry{Placeholder: phGitHub, Value: "a b"}
	plus := Entry{Placeholder: phNPM, Value: "a+b"}
	for _, order := range [][]Entry{{spaced, plus}, {plus, spaced}} {
		sc := newScrubber(order)
		if out, _ := sc.replace([]byte("a+b|a b|a%20b|a%2Bb")); string(out) != phNPM+"|"+phGitHub+"|"+phGitHub+"|"+phNPM {
			t.Fatalf("got %q", out)
		}
	}
}

// TestScrubberCatchesEveryEncoder checks the echoes other encoders write than Go's: each escapes its own set of
// characters, in its own case, once or twice over. Every one must come back as the placeholder, and the text around
// it as it was.
func TestScrubberCatchesEveryEncoder(t *testing.T) {
	const v = "päss \"w/rd\"&k=1+2<\\>😀\n"
	sc := newScrubber([]Entry{{Placeholder: phGitHub, Value: v}, {Placeholder: phNPM, Value: npmValue}})
	pyJSON := `p\u00e4ss \"w/rd\"&k=1+2<\\>\ud83d\ude00\n`
	forms := map[string]string{
		"as it is":                                  v,
		"Python's json (ensure_ascii)":              pyJSON,
		"Python's json, upper-case hex":             `p\u00E4ss \"w/rd\"&k=1+2<\\>\uD83D\uDE00\n`,
		"PHP's json_encode (\\/ and \\uXXXX)":       `p\u00e4ss \"w\/rd\"&k=1+2<\\>\ud83d\ude00\n`,
		"encoding/json (HTML-escaped)":              `päss \"w/rd\"\u0026k=1+2\u003c\\\u003e😀\n`,
		"JavaScript's encodeURIComponent":           "p%C3%A4ss%20%22w%2Frd%22%26k%3D1%2B2%3C%5C%3E%F0%9F%98%80%0A",
		"lower-case percent-escapes":                "p%c3%a4ss%20%22w%2frd%22%26k%3d1%2b2%3c%5c%3e%f0%9f%98%80%0a",
		"Python's quote_plus":                       "p%C3%A4ss+%22w%2Frd%22%26k%3D1%2B2%3C%5C%3E%F0%9F%98%80%0A",
		"every byte percent-escaped":                "%70%C3%A4%73%73%20%22%77%2F%72%64%22%26%6B%3D%31%2B%32%3C%5C%3E%F0%9F%98%80%0A",
		"HTML references":                           `päss &quot;w/rd&#34;&amp;k=1+2&lt;\&gt;😀` + "\n",
		"HTML, numeric references":                  `p&#xe4;ss &#x22;w/rd&#x22;&#38;k=1+2&#60;&#92;&#62;&#x1F600;&#10;`,
		"Python's repr (\\x and \\')":               `päss \x22w/rd\x22&k=1+2<\x5c>😀\x0a`,
		"JSON inside a JSON string":                 `p\\u00e4ss \\\"w/rd\\\"&k=1+2<\\\\>\\ud83d\\ude00\\n`,
		"a percent-escaped query, quoted in JSON":   `p%C3%A4ss%20%22w%2Frd%22%26k%3D1%2B2%3C%5C%3E%F0%9F%98%80%0A`,
		"percent-escaped twice":                     "p%25C3%25A4ss%2520%2522w%252Frd%2522%2526k%253D1%252B2%253C%255C%253E%25F0%259F%2598%2580%250A",
		"JSON, then percent-escaped (a JSON query)": url.QueryEscape(pyJSON),
	}
	for name, form := range forms {
		t.Run(name, func(t *testing.T) {
			got, _ := sc.replace([]byte(`{"echo":"` + form + `","n":"` + npmValue + `"}`))
			if want := `{"echo":"` + phGitHub + `","n":"` + phNPM + `"}`; string(got) != want {
				t.Fatalf("got %q, want %q", got, want)
			}
		})
	}

	t.Run("a near miss is left as it was", func(t *testing.T) {
		for _, text := range []string{v[:len(v)-1], pyJSON[:len(pyJSON)-2], "%", "\\", "&", "&amp", "%2", "\\u00", "+" + npmValue[1:]} {
			if got, changed := sc.replace([]byte(text)); changed {
				t.Fatalf("%q became %q", text, got)
			}
		}
	})
}

// TestScrubberStreams checks an escaped echo split at every byte is still caught, and that a stream holds back only
// what could still be a match: text with nothing like a value passes straight through.
func TestScrubberStreams(t *testing.T) {
	sc := newScrubber([]Entry{{Placeholder: phAwkward, Value: awkwardValue}})
	marshalled, err := json.Marshal(map[string]string{"t": awkwardValue})
	if err != nil {
		t.Fatal(err)
	}
	body := "head " + string(marshalled) + " " + url.QueryEscape(awkwardValue) + " tail"
	want := `head {"t":"` + phAwkward + `"} ` + phAwkward + " tail"
	for cut := 1; cut < len(body); cut++ {
		src := io.MultiReader(strings.NewReader(body[:cut]), strings.NewReader(body[cut:]))
		got, err := io.ReadAll(newStream(oneByteReader{src}, nil, sc.streamStep()))
		if err != nil {
			t.Fatal(err)
		}
		if string(got) != want {
			t.Fatalf("cut at %d: got %q", cut, got)
		}
	}

	plain := []byte("data: {\"delta\":\"hello\"}\n\n")
	out, used, _ := sc.step(nil, plain, false)
	if used != len(plain) || !bytes.Equal(out, plain) {
		t.Fatalf("an event with nothing like the value was held back: used %d of %d", used, len(plain))
	}
	partial := []byte("data: " + awkwardValue[:4])
	if _, used, _ := sc.step(nil, partial, false); used != len("data: ") {
		t.Fatalf("used %d, want only what comes before a possible match (%d)", used, len("data: "))
	}
}

// oneByteReader reads at most one byte at a time.
type oneByteReader struct{ r io.Reader }

func (o oneByteReader) Read(p []byte) (int, error) {
	if len(p) > 1 {
		p = p[:1]
	}
	return o.r.Read(p)
}

// TestRelayScrubsEscapedEchoes checks the WebSocket downlink catches the escaped forms too, compressed or not.
func TestRelayScrubsEscapedEchoes(t *testing.T) {
	store := awkwardStore()
	entries, err := entriesOf(store, "sbx-1")
	if err != nil {
		t.Fatal(err)
	}
	marshalled, err := json.Marshal(map[string]string{"t": awkwardValue})
	if err != nil {
		t.Fatal(err)
	}
	echo := string(marshalled) + " " + url.QueryEscape(awkwardValue) + " " + url.PathEscape(awkwardValue) + " " + jsonEscape(awkwardValue)
	want := `{"t":"` + phAwkward + `"} ` + phAwkward + " " + phAwkward + " " + phAwkward

	t.Run("plain", func(t *testing.T) {
		h := startRelayWith(t, Extensions{}, store, entries)
		h.fromServer(t, encodeFrame(true, false, opText, []byte(echo), false))
		checkFrame(t, recvFrame(t, h.atClient), wantFrame{opText, want})
		h.finish(t)
	})

	t.Run("permessage-deflate, fragmented", func(t *testing.T) {
		h := startRelayWith(t, Extensions{Deflate: true}, store, entries)
		compressed := newCompressor(t).message(t, echo)
		h.fromServer(t,
			encodeFrame(false, true, opText, compressed[:7], false),
			encodeFrame(true, false, opContinuation, compressed[7:], false),
		)
		checkFrame(t, recvFrame(t, h.atClient), wantFrame{opText, want})
		h.finish(t)
	})

	t.Run("a ping", func(t *testing.T) {
		h := startRelayWith(t, Extensions{}, store, entries)
		h.fromServer(t, encodeFrame(true, false, opPing, []byte("p "+url.QueryEscape(awkwardValue)), false))
		checkFrame(t, recvFrame(t, h.atClient), wantFrame{opPing, "p " + phAwkward})
		h.finish(t)
	})
}

// referenceStep is the unoptimised scrubber algorithm (single-byte start gate, uncached scratch, general hex and
// reference decoders) used to verify the optimised scrubber produces identical output and holdback over random inputs.
func referenceStep(sc *scrubber, buf []byte, eof bool) ([]byte, int) {
	type refState struct{ off, k int }
	type refDecoder struct {
		buf   []byte
		eof   bool
		short bool
		memo  map[int]memoed
	}
	var units func(d *refDecoder, off, depth int) []unit
	var hexReadFn func(d *refDecoder, off, n, depth int) []hexRead
	hexReadFn = func(d *refDecoder, off, n, depth int) []hexRead {
		reads := []hexRead{{0, off}}
		for range n {
			var next []hexRead
			for _, r := range reads {
				for _, u := range units(d, r.end, depth) {
					c, ok := u.single()
					if !ok {
						continue
					}
					if v, ok := hexValue(c); ok && v < 16 {
						next = append(next, hexRead{r.v<<4 | v, u.end})
					}
				}
			}
			if len(next) == 0 {
				return nil
			}
			reads = next
		}
		slices.SortFunc(reads, func(a, b hexRead) int {
			if a.end != b.end {
				if a.end < b.end {
					return -1
				}
				return 1
			}
			if a.v < b.v {
				return -1
			}
			if a.v > b.v {
				return 1
			}
			return 0
		})
		return slices.Compact(reads)
	}
	units = func(d *refDecoder, off, depth int) []unit {
		if off >= len(d.buf) {
			if !d.eof {
				d.short = true
			}
			return nil
		}
		if depth == 0 || !escapeStart[d.buf[off]] {
			return []unit{byteUnit(d.buf[off], off+1)}
		}
		key := off*(scrubDepth+1) + depth
		if m, ok := d.memo[key]; ok {
			d.short = d.short || m.short
			return m.units
		}
		was := d.short
		d.short = false
		var dst []unit
		for _, u := range units(d, off, depth-1) {
			dst = append(dst, u)
			c, ok := u.single()
			if !ok {
				continue
			}
			switch c {
			case '+':
				dst = append(dst, byteUnit(' ', u.end))
			case '%':
				for _, h := range hexReadFn(d, u.end, 2, depth-1) {
					dst = append(dst, byteUnit(byte(h.v), h.end))
				}
			case '\\':
				for _, bu := range units(d, u.end, depth-1) {
					bc, ok := bu.single()
					if !ok {
						continue
					}
					if to := shortEscapes[bc]; to != 0 {
						dst = append(dst, byteUnit(to, bu.end))
						continue
					}
					switch bc {
					case 'x':
						for _, h := range hexReadFn(d, bu.end, 2, depth-1) {
							dst = append(dst, byteUnit(byte(h.v), h.end))
						}
					case 'u':
						for _, h := range hexReadFn(d, bu.end, 4, depth-1) {
							r := rune(h.v)
							if !utf16.IsSurrogate(r) {
								dst = append(dst, runeUnit(r, h.end))
								continue
							}
							for _, bs := range units(d, h.end, depth-1) {
								if sc2, ok := bs.single(); !ok || sc2 != '\\' {
									continue
								}
								for _, uu := range units(d, bs.end, depth-1) {
									if sc2, ok := uu.single(); ok && sc2 == 'u' {
										for _, lo := range hexReadFn(d, uu.end, 4, depth-1) {
											if cp := utf16.DecodeRune(r, rune(lo.v)); cp != utf8.RuneError {
												dst = append(dst, runeUnit(cp, lo.end))
											}
										}
									}
								}
							}
						}
					}
				}
			case '&':
				type partial struct {
					text [8]byte
					n    int
					end  int
				}
				frontier := []partial{{end: u.end}}
				for range 9 {
					var next []partial
					for _, p := range frontier {
						for _, ru := range units(d, p.end, depth-1) {
							rc, ok := ru.single()
							if !ok {
								continue
							}
							if rc == ';' {
								if r, ok := referenceRune(string(p.text[:p.n])); ok {
									dst = append(dst, runeUnit(r, ru.end))
								}
								continue
							}
							if (isAlnum(rc) || rc == '#') && p.n < len(p.text) {
								q := p
								q.text[q.n] = rc
								q.n++
								q.end = ru.end
								next = append(next, q)
							}
						}
					}
					if len(next) == 0 {
						break
					}
					frontier = next
				}
			}
		}
		if d.memo == nil {
			d.memo = map[int]memoed{}
		}
		d.memo[key] = memoed{dst, d.short}
		d.short = was || d.short
		return dst
	}
	match := func(d *refDecoder, v []byte, s, depth int) int {
		k := 0
		for k < len(v) {
			if s+k >= len(d.buf) {
				if !d.eof {
					d.short = true
				}
				return -1
			}
			c := d.buf[s+k]
			if depth > 0 && escapeStart[c] {
				break
			}
			if c != v[k] {
				return -1
			}
			k++
		}
		if k == len(v) {
			return s + k
		}
		best := -1
		frontier := []refState{{s + k, k}}
		seen := map[refState]struct{}{}
	walks:
		for len(frontier) > 0 {
			st := frontier[len(frontier)-1]
			frontier = frontier[:len(frontier)-1]
			for st.k < len(v) {
				if st.off >= len(d.buf) {
					if !d.eof {
						d.short = true
					}
					continue walks
				}
				c := d.buf[st.off]
				if escapeStart[c] {
					break
				}
				if c != v[st.k] {
					continue walks
				}
				st.off++
				st.k++
			}
			if st.k == len(v) {
				best = max(best, st.off)
				continue
			}
			if _, ok := seen[st]; ok {
				continue
			}
			seen[st] = struct{}{}
			for _, u := range units(d, st.off, depth) {
				if bytes.HasPrefix(v[st.k:], u.b[:u.n]) {
					frontier = append(frontier, refState{u.end, st.k + u.n})
				}
			}
		}
		return best
	}

	d := refDecoder{buf: buf, eof: eof}
	var dst []byte
	pos := 0
	for s := 0; s < len(buf); s++ {
		if !sc.starts[buf[s]] || (escapeStart[buf[s]] && !sc.mayBegin(buf, s)) {
			continue
		}
		end, which := -1, -1
		d.short = false
		if len(d.memo) > 0 {
			clear(d.memo)
		}
		candidates := sc.byFirst[buf[s]]
		if escapeStart[buf[s]] {
			candidates = sc.all
		}
		var tied []int
		for _, i := range candidates {
			e := match(&d, sc.values[i], s, scrubDepth)
			switch {
			case e < 0 || e < end:
			case e > end:
				end, which, tied = e, i, tied[:0]
			default:
				tied = append(tied, i)
			}
		}
		if len(tied) > 0 {
			tied = append([]int{which}, tied...)
			for depth := 0; depth < scrubDepth; depth++ {
				if i := slices.IndexFunc(tied, func(i int) bool { return match(&d, sc.values[i], s, depth) == end }); i >= 0 {
					which = tied[i]
					break
				}
			}
		}
		if d.short {
			dst = append(dst, buf[pos:s]...)
			return dst, s
		}
		if which < 0 {
			continue
		}
		dst = append(dst, buf[pos:s]...)
		dst = append(dst, sc.repl[which]...)
		pos = end
		s = end - 1
	}
	dst = append(dst, buf[pos:]...)
	return dst, len(buf)
}

// TestScrubberMatchesReferenceOverRandomInputs checks the optimised scrubber produces bit-for-bit identical output and
// streaming holdback to the unoptimised single-byte algorithm across thousands of random secret sets and inputs.
func TestScrubberMatchesReferenceOverRandomInputs(t *testing.T) {
	rng := rand.New(rand.NewPCG(20270101, 6))
	// Alphabet dense with escape starts, hex digits, HTML reference syntax, spaces, quotes and UTF-8.
	secretPool := []string{"a", "b", "c", "A", "0", " ", "%", "+", "\\", "&", ";", "#", "x", "u", "\"", "'", "<", ">", "\n", "ä", "😀"}
	noisePool := []string{"a", "b", "c", "d", "e", "f", "0", "2", "5", " ", "%", "%20", "%25", "+", "\\", `\"`, `\\`, `\u00`, `\x`, "&", "&amp;", "&lt;", "&#34;", "&#x22;", ";", "#", "=", "x", "u", "ä", "😀"}

	randSecret := func(minLen, maxLen int) string {
		n := minLen + rng.IntN(maxLen-minLen+1)
		var b strings.Builder
		for range n {
			b.WriteString(secretPool[rng.IntN(len(secretPool))])
		}
		return b.String()
	}

	escapeOnce := func(s string) string {
		switch rng.IntN(5) {
		case 0:
			return s
		case 1:
			return url.QueryEscape(s)
		case 2:
			raw, _ := json.Marshal(s)
			return string(raw[1 : len(raw)-1])
		case 3:
			// Percent-escape random bytes.
			var b strings.Builder
			for i := range len(s) {
				if rng.IntN(2) == 0 {
					fmt.Fprintf(&b, "%%%02X", s[i])
				} else {
					b.WriteByte(s[i])
				}
			}
			return b.String()
		default:
			var b strings.Builder
			for _, r := range s {
				switch rng.IntN(3) {
				case 0:
					fmt.Fprintf(&b, "&#%d;", r)
				case 1:
					fmt.Fprintf(&b, "&#x%x;", r)
				default:
					b.WriteRune(r)
				}
			}
			return b.String()
		}
	}

	for trial := range 80 {
		numSecrets := 1 + rng.IntN(25)
		entries := make([]Entry, 0, numSecrets+2)
		// Include edge-case secrets in early trials (1-byte, escape-starting, overlapping escaped forms).
		if trial%4 == 0 {
			entries = append(entries,
				Entry{Placeholder: "kph_single_a", Value: "a"},
				Entry{Placeholder: "kph_space", Value: "a b"},
				Entry{Placeholder: "kph_plus", Value: "a+b"},
			)
		}
		for i := range numSecrets {
			minL := 2
			if trial%5 == 0 && i == 0 {
				minL = 1
			}
			entries = append(entries, Entry{
				Placeholder: fmt.Sprintf("kph_%02d_%02d", trial, i),
				Value:       randSecret(minL, 8),
			})
		}
		sc := newScrubber(entries)
		if sc == nil {
			continue
		}
		for sample := range 40 {
			var b strings.Builder
			parts := 1 + rng.IntN(16)
			for range parts {
				switch rng.IntN(4) {
				case 0, 1:
					// Plain/escape noise.
					for range 1 + rng.IntN(6) {
						b.WriteString(noisePool[rng.IntN(len(noisePool))])
					}
				case 2:
					// Whole secret, escaped 0..2 times.
					v := entries[rng.IntN(len(entries))].Value
					s := escapeOnce(v)
					if rng.IntN(3) == 0 {
						s = escapeOnce(s)
					}
					b.WriteString(s)
				case 3:
					// Truncated secret prefix (near-miss / streaming holdback stress).
					v := entries[rng.IntN(len(entries))].Value
					s := escapeOnce(v)
					if len(s) > 1 {
						s = s[:1+rng.IntN(len(s)-1)]
					}
					b.WriteString(s)
				}
			}
			input := []byte(b.String())
			for _, eof := range []bool{true, false} {
				wantOut, wantUsed := referenceStep(sc, input, eof)
				gotOut, gotUsed, err := sc.step(nil, input, eof)
				if err != nil {
					t.Fatalf("trial %d sample %d eof=%v: unexpected err %v", trial, sample, eof, err)
				}
				if gotUsed != wantUsed || !bytes.Equal(gotOut, wantOut) {
					t.Fatalf("trial %d sample %d eof=%v input=%q:\n got  used=%d out=%q\n want used=%d out=%q",
						trial, sample, eof, input, gotUsed, gotOut, wantUsed, wantOut)
				}
			}
			// Reusing one decoder across chunks split anywhere must match single-shot replace byte for byte.
			want, _ := sc.replace(input)
			for _, chunkSize := range []int{1, 1 + rng.IntN(max(1, len(input)))} {
				got, err := io.ReadAll(newStream(&chunkReader{b: input, size: chunkSize}, nil, sc.streamStep()))
				if err != nil {
					t.Fatalf("trial %d sample %d chunk=%d: unexpected err %v", trial, sample, chunkSize, err)
				}
				if !bytes.Equal(got, want) {
					t.Fatalf("trial %d sample %d chunk=%d input=%q:\n got  %q\n want %q",
						trial, sample, chunkSize, input, got, want)
				}
			}
		}
	}
}

type chunkReader struct {
	b    []byte
	size int
}

func (r *chunkReader) Read(p []byte) (int, error) {
	if len(r.b) == 0 {
		return 0, io.EOF
	}
	n := min(len(p), r.size, len(r.b))
	copy(p, r.b[:n])
	r.b = r.b[n:]
	return n, nil
}
