package protect

import (
	"bytes"
	"cmp"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"unicode/utf16"
	"unicode/utf8"
)

// scrubDepth is how many layers of escaping the scrubber reads through: an echo escapes a value once (a query, a JSON
// string) and often twice (a JSON body echoed inside a JSON string, a query quoted in JSON).
const scrubDepth = 2

// scrubber turns protected values back into their placeholders, wherever a response holds one as it is or escaped in
// any of the common ways, up to scrubDepth layers deep, by any encoder: percent-escapes in either case (and '+' for a
// space), JSON's escapes (short ones, \/, and \uXXXX in either case, surrogate pairs past the BMP), \xHH and \', and
// HTML's character references. It decodes rather than lists the forms an encoder might write, since each escapes a
// different set of characters, in its own case: what decodes to the value is the value.
//
// The leftmost match goes first, the longest where two start at one byte, and the one read through the fewest layers
// where two such end at one byte too: where one value's escaped form is another value's text ("a b" queried is
// "a+b"), that text is taken as the other value. A match is replaced whole by the placeholder, which is only ASCII
// letters, digits and '_' and so is the same in every escaping. A scrubber is never changed once made, so one can be
// shared between goroutines.
type scrubber struct {
	values [][]byte
	repl   [][]byte
	// starts are the bytes a match can begin at: each value's first byte, and the first byte of an escape.
	starts [256]bool
	// oneByte marks first bytes that have a 1-byte value, so step cannot skip them on a second byte.
	oneByte [256]bool
	// twoByte[b0] is a 256-bit set of second bytes b1 that can follow a non-escape b0 to begin a match:
	// every value's v[1] (for v[0]==b0), every escape-start byte, or all bits where oneByte[b0] holds.
	twoByte [256][4]uint64
	// byFirst indexes values by their first byte so a non-escape byte tries only the values that begin with it;
	// all holds every index, for an escape start that may decode to any value's first byte.
	byFirst [256][]int
	all     []int
	// gate is a prefix trie of the first gateLen bytes (or fewer, for a shorter one) of every escape spelling of each
	// value's first character, scrubDepth layers deep: an escape whose text begins otherwise can't begin a match.
	// gateRoot maps an escape-start byte to its root node index in gate (0 means none).
	gateRoot [256]int32
	gate     []gateNode
}

type gateEdge struct {
	b    byte
	next int32
}

type gateNode struct {
	match bool
	edges []gateEdge
}

func (n *gateNode) step(b byte) int32 {
	for _, e := range n.edges {
		if e.b == b {
			return e.next
		}
	}
	return 0
}

// gateLen is how much of an escape's text the gate looks at.
const gateLen = 6

// newScrubber answers nil when there is nothing to scrub; a nil scrubber changes nothing.
func newScrubber(entries []Entry) *scrubber {
	sc := &scrubber{}
	seen := map[string]bool{}
	for _, e := range entries {
		if e.Value == "" || seen[e.Value] {
			continue
		}
		seen[e.Value] = true
		idx := len(sc.values)
		v := []byte(e.Value)
		sc.values = append(sc.values, v)
		sc.repl = append(sc.repl, []byte(e.Placeholder))
		sc.starts[v[0]] = true
		if len(v) == 1 {
			sc.oneByte[v[0]] = true
			sc.twoByte[v[0]] = [4]uint64{^uint64(0), ^uint64(0), ^uint64(0), ^uint64(0)}
		} else {
			sc.twoByte[v[0]][v[1]>>6] |= 1 << (v[1] & 63)
			for eb, ok := range escapeStart {
				if ok {
					sc.twoByte[v[0]][eb>>6] |= 1 << (eb & 63)
				}
			}
		}
		sc.byFirst[v[0]] = append(sc.byFirst[v[0]], idx)
		sc.all = append(sc.all, idx)
	}
	if len(sc.values) == 0 {
		return nil
	}
	for b, ok := range escapeStart {
		sc.starts[b] = sc.starts[b] || ok
	}
	// Node 0 is unused so 0 means no transition.
	sc.gate = []gateNode{{}}
	for _, v := range sc.values {
		for _, p := range gateFor(v) {
			if len(p) > 0 && escapeStart[p[0]] {
				sc.addGate(p)
			}
		}
	}
	return sc
}

func (sc *scrubber) addGate(p string) {
	node := sc.gateRoot[p[0]]
	if node == 0 {
		node = int32(len(sc.gate))
		sc.gate = append(sc.gate, gateNode{})
		sc.gateRoot[p[0]] = node
	}
	for i := 1; i < len(p); i++ {
		if sc.gate[node].match {
			return
		}
		next := sc.gate[node].step(p[i])
		if next == 0 {
			next = int32(len(sc.gate))
			sc.gate = append(sc.gate, gateNode{})
			sc.gate[node].edges = append(sc.gate[node].edges, gateEdge{b: p[i], next: next})
		}
		node = next
	}
	sc.gate[node].match = true
	sc.gate[node].edges = nil
}

// gates caches gateFor by a value's first character: working it out takes far longer than the rest of a scrubber.
var gates sync.Map

// gateFor answers the first gateLen bytes of every spelling, scrubDepth layers deep, of v's first character.
func gateFor(v []byte) []string {
	_, size := utf8.DecodeRune(v)
	key := string(v[:size])
	if g, ok := gates.Load(key); ok {
		return g.([]string)
	}
	var out []string
	for _, f := range firstForms(v) {
		out = append(out, spellingPrefixes(f, scrubDepth-1, gateLen)...)
	}
	slices.Sort(out)
	out = slices.Compact(out)
	gates.Store(key, out)
	return out
}

// firstForms answers every way one layer of escaping spells a unit that v begins with: its first byte, and its first
// character.
func firstForms(v []byte) []string {
	forms := byteForms(v[0])
	if r, size := utf8.DecodeRune(v); r != utf8.RuneError || size > 1 {
		forms = append(forms, runeForms(r)...)
	}
	return forms
}

// byteForms are the escapes the decoder reads as byte b, b itself included.
func byteForms(b byte) []string {
	forms := []string{string([]byte{b})}
	if b == ' ' {
		forms = append(forms, "+")
	}
	hh := caseVariants(fmt.Sprintf("%02x", b))
	for _, h := range hh {
		forms = append(forms, "%"+h, `\x`+h)
	}
	for c, to := range shortEscapes {
		if to == b && to != 0 {
			forms = append(forms, `\`+string(rune(c)))
		}
	}
	if b < utf8.RuneSelf {
		forms = append(forms, runeForms(rune(b))...)
	}
	return forms
}

// runeForms are the escapes the decoder reads as character r: \uXXXX (the first half of a surrogate pair past the
// BMP), and HTML's references, named and numeric with any leading zeros.
func runeForms(r rune) []string {
	var forms []string
	u := r
	if r > 0xffff {
		u, _ = utf16.EncodeRune(r)
	}
	for _, h := range caseVariants(fmt.Sprintf("%04x", u)) {
		forms = append(forms, `\u`+h)
	}
	for name, to := range references {
		if to == r {
			forms = append(forms, "&"+name+";")
		}
	}
	dec, hex := strconv.Itoa(int(r)), strconv.FormatInt(int64(r), 16)
	for zeros := 0; len(dec)+zeros <= 6; zeros++ {
		forms = append(forms, "&#"+strings.Repeat("0", zeros)+dec+";")
	}
	for zeros := 0; len(hex)+zeros <= 6; zeros++ {
		for _, h := range caseVariants(strings.Repeat("0", zeros) + hex) {
			forms = append(forms, "&#x"+h+";", "&#X"+h+";")
		}
	}
	return forms
}

// caseVariants answers hex digits h in every mix of cases.
func caseVariants(h string) []string {
	out := []string{""}
	for i := 0; i < len(h); i++ {
		lo, up := strings.ToLower(h[i:i+1]), strings.ToUpper(h[i:i+1])
		var next []string
		for _, o := range out {
			next = append(next, o+lo)
			if up != lo {
				next = append(next, o+up)
			}
		}
		out = next
	}
	return out
}

// spellingPrefixes answers the first n bytes (all of a shorter one) of every spelling of s, depth layers of escaping
// deep: at depth 0, s itself; above, each of s's bytes in any of its byteForms, spelt a layer less deep.
func spellingPrefixes(s string, depth, n int) []string {
	if depth == 0 {
		return []string{s[:min(len(s), n)]}
	}
	acc, done := []string{""}, []string{}
	for i := 0; i < len(s) && len(acc) > 0; i++ {
		var next []string
		for _, a := range acc {
			for _, f := range byteForms(s[i]) {
				for _, p := range spellingPrefixes(f, depth-1, n-len(a)) {
					if q := a + p; len(q) >= n {
						done = append(done, q)
					} else {
						next = append(next, q)
					}
				}
			}
		}
		slices.Sort(next)
		acc = slices.Compact(next)
	}
	return append(done, acc...)
}

// mayBegin reports whether a match can begin at s, where buf[s] starts an escape: whether the text there begins as
// one of the gate's spellings. With fewer than gateLen bytes left, it can't tell, so it says yes.
func mayBegin[T ~string | ~[]byte](sc *scrubber, buf T, s int) bool {
	if len(buf)-s < gateLen {
		return true
	}
	node := sc.gateRoot[buf[s]]
	if node == 0 {
		return false
	}
	for i := 1; i < gateLen; i++ {
		n := &sc.gate[node]
		if n.match {
			return true
		}
		next := n.step(buf[s+i])
		if next == 0 {
			return false
		}
		node = next
	}
	return sc.gate[node].match
}

func (sc *scrubber) mayBegin(buf []byte, s int) bool {
	return mayBegin(sc, buf, s)
}

// mayMatch reports whether any byte in buf passes the prefilter and needs full matching at EOF.
func mayMatch[T ~string | ~[]byte](sc *scrubber, buf T) bool {
	for s := 0; s < len(buf); s++ {
		b0 := buf[s]
		if !sc.starts[b0] {
			continue
		}
		if escapeStart[b0] {
			if mayBegin(sc, buf, s) {
				return true
			}
		} else if s+1 < len(buf) {
			b1 := buf[s+1]
			if sc.twoByte[b0][b1>>6]&(1<<(b1&63)) != 0 {
				return true
			}
		} else if sc.oneByte[b0] {
			return true
		}
	}
	return false
}

// step scrubs buf, holding back only from the first byte where a match has begun but runs past the end of buf, so
// most of a stream passes through as it comes and a match split across reads is still seen whole.
func (sc *scrubber) step(dst, buf []byte, eof bool) ([]byte, int, error) {
	var d decoder
	return sc.stepWith(&d, dst, buf, eof)
}

// streamStep returns a stepFunc that reuses one decoder's scratch space across the chunks of a single stream.
func (sc *scrubber) streamStep() stepFunc {
	var d decoder
	return func(dst, buf []byte, eof bool) ([]byte, int, error) {
		return sc.stepWith(&d, dst, buf, eof)
	}
}

func (sc *scrubber) stepWith(d *decoder, dst, buf []byte, eof bool) ([]byte, int, error) {
	d.buf = buf
	d.eof = eof
	pos := 0
	for s := 0; s < len(buf); s++ {
		b0 := buf[s]
		if !sc.starts[b0] {
			continue
		}
		if escapeStart[b0] {
			if !sc.mayBegin(buf, s) {
				continue
			}
		} else if s+1 < len(buf) {
			b1 := buf[s+1]
			if sc.twoByte[b0][b1>>6]&(1<<(b1&63)) == 0 {
				continue
			}
		} else if eof && !sc.oneByte[b0] {
			continue
		}
		end, which, short := sc.matchAt(d, s)
		if short {
			// More input could make a match here (or a longer one): keep from s for the next step.
			dst = append(dst, buf[pos:s]...)
			d.buf = nil
			return dst, s, nil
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
	d.buf = nil
	return dst, len(buf), nil
}

// matchAt answers the longest match starting at s (end, and which value; which is -1 for none), and whether a read
// ran past the end of buf before eof, so that a match there can't be ruled out yet.
func (sc *scrubber) matchAt(d *decoder, s int) (end, which int, short bool) {
	end, which = -1, -1
	d.short = false
	// The readings are shared between values and depths at s, never between starts: what is kept is bounded by one
	// candidate, not by how many a message has (a message of near-misses would otherwise keep a reading at each).
	if len(d.memo) > 0 {
		clear(d.memo)
	}
	d.arena = d.arena[:0]
	candidates := sc.byFirst[d.buf[s]]
	if escapeStart[d.buf[s]] {
		candidates = sc.all
	}
	tied := d.tied[:0]
	for _, i := range candidates {
		e := d.match(sc.values[i], s, scrubDepth)
		switch {
		case e < 0 || e < end:
		case e > end:
			end, which, tied = e, i, tied[:0]
		default:
			tied = append(tied, i)
		}
	}
	if len(tied) > 0 {
		// Rare: the value read through the fewest layers keeps the text.
		tied = append(tied, which)
		copy(tied[1:], tied[:len(tied)-1])
		tied[0] = which
		for depth := 0; depth < scrubDepth; depth++ {
			if i := slices.IndexFunc(tied, func(i int) bool { return d.match(sc.values[i], s, depth) == end }); i >= 0 {
				which = tied[i]
				break
			}
		}
	}
	d.tied = tied[:0]
	return end, which, d.short
}

// replace scrubs a whole buffer, answering whether anything changed.
func (sc *scrubber) replace(b []byte) ([]byte, bool) {
	var d *decoder
	return sc.replaceWith(&d, b)
}

// replaceWith scrubs a whole buffer, allocating neither a decoder nor an output slice until needed, and reusing *dp
// across calls when non-nil.
func (sc *scrubber) replaceWith(dp **decoder, b []byte) ([]byte, bool) {
	if sc == nil || len(b) == 0 {
		return b, false
	}
	var dst []byte
	matched := false
	pos := 0
	for s := 0; s < len(b); s++ {
		b0 := b[s]
		if !sc.starts[b0] {
			continue
		}
		if escapeStart[b0] {
			if !mayBegin(sc, b, s) {
				continue
			}
		} else if s+1 < len(b) {
			b1 := b[s+1]
			if sc.twoByte[b0][b1>>6]&(1<<(b1&63)) == 0 {
				continue
			}
		} else if !sc.oneByte[b0] {
			continue
		}
		if *dp == nil {
			*dp = new(decoder)
		}
		d := *dp
		d.buf = b
		d.eof = true
		end, which, _ := sc.matchAt(d, s)
		d.buf = nil
		if which < 0 {
			continue
		}
		if !matched {
			dst = make([]byte, 0, len(b))
			matched = true
		}
		dst = append(dst, b[pos:s]...)
		dst = append(dst, sc.repl[which]...)
		pos = end
		s = end - 1
	}
	if !matched {
		return b, false
	}
	dst = append(dst, b[pos:]...)
	if bytes.Equal(dst, b) {
		return b, false
	}
	return dst, true
}

type matchState struct{ off, k int }

// decoder reads buf as text escaped up to scrubDepth layers deep, every way it can be read at once.
type decoder struct {
	buf []byte
	eof bool
	// short is set when a read needed a byte past the end of buf before eof.
	short bool
	// memo holds every reading made at an offset and depth from the current candidate's start: the same for every
	// value, so each is made once. matchAt empties it.
	memo map[int]memoed
	// Scratch space reused across matchAt/match calls within one step.
	frontier []matchState
	seen     map[matchState]struct{}
	tied     []int
	// arena backs unit slices produced during one matchAt (cleared alongside memo);
	// tmp and hbuf are per-depth scratch buffers for escapes and hex (depth strictly decreases on recursion).
	arena []unit
	tmp   [scrubDepth + 1][8]unit
	hbuf  [scrubDepth + 1][1]hexRead
}

type memoed struct {
	units []unit
	short bool
}

// unit is one way to read the text at a point: the bytes it decodes to (one byte, or a character's UTF-8) and where
// the text it was read from ends.
type unit struct {
	b   [utf8.UTFMax]byte
	n   int
	end int
}

func byteUnit(c byte, end int) unit {
	u := unit{n: 1, end: end}
	u.b[0] = c
	return u
}

func runeUnit(r rune, end int) unit {
	u := unit{end: end}
	u.n = utf8.EncodeRune(u.b[:], r)
	return u
}

// single answers the unit's byte when it decoded to exactly one.
func (u unit) single() (byte, bool) {
	return u.b[0], u.n == 1
}

// match answers the furthest end of the text from s that decodes to v through up to depth layers, or -1. It follows
// every reading at once (a walk of (offset, bytes of v matched) pairs, each seen once), so ambiguity costs no
// backtracking.
func (d *decoder) match(v []byte, s, depth int) int {
	// Fast path: a byte that starts no escape has one reading at every depth, itself. Walk those; most candidates
	// fail here, and a value echoed as it is ends here.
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

	// Only an escape-start byte has more than one reading, so only there do walks branch and meet: the states kept
	// (each expanded once) are those at escape starts, and a byte between them is walked like the fast path's.
	best := -1
	frontier := append(d.frontier[:0], matchState{s + k, k})
	if len(d.seen) > 0 {
		clear(d.seen)
	}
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
		if d.seen == nil {
			d.seen = map[matchState]struct{}{}
		}
		if _, ok := d.seen[st]; ok {
			continue
		}
		d.seen[st] = struct{}{}
		for _, u := range d.units(st.off, depth) {
			if bytes.HasPrefix(v[st.k:], u.b[:u.n]) {
				frontier = append(frontier, matchState{u.end, st.k + u.n})
			}
		}
	}
	d.frontier = frontier[:0]
	return best
}

// units answers every way to read one unit at off, through depth layers of escaping: at depth 0 the byte as it is;
// at each layer above, every unit of the layer below as it is, and every escape spelled in that layer's units. The
// answer is shared: never changed by the caller.
func (d *decoder) units(off, depth int) []unit {
	if off >= len(d.buf) {
		if !d.eof {
			d.short = true
		}
		return nil
	}
	if depth == 0 || !escapeStart[d.buf[off]] {
		// One reading at every depth: the byte itself.
		i := len(d.arena)
		d.arena = append(d.arena, byteUnit(d.buf[off], off+1))
		return d.arena[i : i+1 : i+1]
	}
	key := off*(scrubDepth+1) + depth
	if m, ok := d.memo[key]; ok {
		d.short = d.short || m.short
		return m.units
	}
	was := d.short
	d.short = false
	built := d.escapes(d.tmp[depth][:0], off, depth)
	start := len(d.arena)
	d.arena = append(d.arena, built...)
	units := d.arena[start:len(d.arena):len(d.arena)]
	if d.memo == nil {
		d.memo = map[int]memoed{}
	}
	d.memo[key] = memoed{units, d.short}
	d.short = was || d.short
	return units
}

// escapes appends the readings at off, at depth, of an escape-start byte.
func (d *decoder) escapes(dst []unit, off, depth int) []unit {
	for _, u := range d.units(off, depth-1) {
		dst = append(dst, u)
		c, ok := u.single()
		if !ok {
			continue
		}
		switch c {
		case '+':
			dst = append(dst, byteUnit(' ', u.end))
		case '%':
			for _, h := range d.hex(d.hbuf[depth-1][:0], u.end, 2, depth-1) {
				dst = append(dst, byteUnit(byte(h.v), h.end))
			}
		case '\\':
			dst = d.backslash(dst, u.end, depth-1)
		case '&':
			dst = d.reference(dst, u.end, depth-1)
		}
	}
	return dst
}

// backslash appends the escapes that follow a backslash at off, read at depth: JSON's (\" \\ \/ \b \f \n \r \t and
// \uXXXX, with a surrogate pair as one character), and \' and \xHH as Python and JavaScript write them.
func (d *decoder) backslash(dst []unit, off, depth int) []unit {
	for _, u := range d.units(off, depth) {
		c, ok := u.single()
		if !ok {
			continue
		}
		if to := shortEscapes[c]; to != 0 {
			dst = append(dst, byteUnit(to, u.end))
			continue
		}
		switch c {
		case 'x':
			for _, h := range d.hex(d.hbuf[depth][:0], u.end, 2, depth) {
				dst = append(dst, byteUnit(byte(h.v), h.end))
			}
		case 'u':
			for _, h := range d.hex(d.hbuf[depth][:0], u.end, 4, depth) {
				r := rune(h.v)
				if !utf16.IsSurrogate(r) {
					dst = append(dst, runeUnit(r, h.end))
					continue
				}
				// The second half of a pair: \uDC00 to \uDFFF.
				for _, lo := range d.escapedHex4(h.end, depth) {
					if c := utf16.DecodeRune(r, rune(lo.v)); c != utf8.RuneError {
						dst = append(dst, runeUnit(c, lo.end))
					}
				}
			}
		}
	}
	return dst
}

// shortEscapes maps the byte after a backslash to what it stands for; 0 is none.
var shortEscapes = [256]byte{'"': '"', '\\': '\\', '/': '/', '\'': '\'', 'b': '\b', 'f': '\f', 'n': '\n', 'r': '\r', 't': '\t'}

// escapeStart are the bytes an escape begins with; every other byte reads only as itself.
var escapeStart = [256]bool{'%': true, '+': true, '\\': true, '&': true}

// escapedHex4 reads "\uXXXX" at off, at depth.
func (d *decoder) escapedHex4(off, depth int) []hexRead {
	var out []hexRead
	for _, bs := range d.units(off, depth) {
		if c, ok := bs.single(); !ok || c != '\\' {
			continue
		}
		for _, u := range d.units(bs.end, depth) {
			if c, ok := u.single(); ok && c == 'u' {
				out = d.hex(out, u.end, 4, depth)
			}
		}
	}
	return out
}

// references are HTML's named character references an echo is likely to use.
var references = map[string]rune{"amp": '&', "lt": '<', "gt": '>', "quot": '"', "apos": '\''}

// reference appends the HTML character reference after an '&' at off, read at depth: a named one, &#NNN; or &#xHH;.
func (d *decoder) reference(dst []unit, off, depth int) []unit {
	// Fast path: plain bytes up to ';' (or a non-reference byte) with no escape starts.
	for i := range 9 {
		if off+i >= len(d.buf) {
			goto slow
		}
		c := d.buf[off+i]
		if depth > 0 && escapeStart[c] {
			goto slow
		}
		if c == ';' {
			if r, ok := referenceRune(string(d.buf[off : off+i])); ok {
				dst = append(dst, runeUnit(r, off+i+1))
			}
			return dst
		}
		if !(isAlnum(c) || c == '#') || i == 8 {
			return dst
		}
	}
slow:
	type partial struct {
		text [8]byte
		n    int
		end  int
	}
	// Up to 8 characters then ';', each read at depth.
	frontier := []partial{{end: off}}
	for range 9 {
		var next []partial
		for _, p := range frontier {
			for _, u := range d.units(p.end, depth) {
				c, ok := u.single()
				if !ok {
					continue
				}
				if c == ';' {
					if r, ok := referenceRune(string(p.text[:p.n])); ok {
						dst = append(dst, runeUnit(r, u.end))
					}
					continue
				}
				if (isAlnum(c) || c == '#') && p.n < len(p.text) {
					q := p
					q.text[q.n] = c
					q.n++
					q.end = u.end
					next = append(next, q)
				}
			}
		}
		if len(next) == 0 {
			break
		}
		frontier = next
	}
	return dst
}

func referenceRune(name string) (rune, bool) {
	if r, ok := references[name]; ok {
		return r, true
	}
	if len(name) < 2 || name[0] != '#' {
		return 0, false
	}
	digits, base := name[1:], 10
	if digits[0] == 'x' || digits[0] == 'X' {
		digits, base = digits[1:], 16
	}
	if digits == "" || len(digits) > 6 {
		return 0, false
	}
	var r rune
	for i := 0; i < len(digits); i++ {
		v, ok := hexValue(digits[i])
		if !ok || v >= base {
			return 0, false
		}
		r = r*rune(base) + rune(v)
	}
	if r > utf8.MaxRune {
		return 0, false
	}
	return r, true
}

// hexRead is a number read from hex digits, and where its text ends.
type hexRead struct {
	v   int
	end int
}

// hex appends n hex digits (either case) read at off, each a unit at depth, every way they can be read.
func (d *decoder) hex(dst []hexRead, off, n, depth int) []hexRead {
	if off+n <= len(d.buf) {
		v := 0
		plain := true
		for i := range n {
			c := d.buf[off+i]
			if depth > 0 && escapeStart[c] {
				plain = false
				break
			}
			hv, ok := hexValue(c)
			if !ok || hv >= 16 {
				return dst
			}
			v = v<<4 | hv
		}
		if plain {
			return append(dst, hexRead{v, off + n})
		}
	}
	reads := []hexRead{{0, off}}
	for range n {
		var next []hexRead
		for _, r := range reads {
			for _, u := range d.units(r.end, depth) {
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
			return dst
		}
		reads = next
	}
	slices.SortFunc(reads, func(a, b hexRead) int { return cmp.Or(cmp.Compare(a.end, b.end), cmp.Compare(a.v, b.v)) })
	return append(dst, slices.Compact(reads)...)
}

// hexValue is a digit's value in base 16 (10 for a decimal digit's use too).
func hexValue(c byte) (int, bool) {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0'), true
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10, true
	case c >= 'A' && c <= 'F':
		return int(c-'A') + 10, true
	}
	return 0, false
}
