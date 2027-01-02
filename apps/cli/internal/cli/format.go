package cli

import (
	"fmt"
	"math"
	"regexp"
	"strings"
	"time"
)

// Table is rows under a header, columns padded to line up two spaces apart, the header dimmed.
func Table(s Styler, header []string, rows [][]string) string {
	widths := make([]int, len(header))
	for _, row := range append([][]string{header}, rows...) {
		for i, cell := range row {
			if i < len(widths) && Width(cell) > widths[i] {
				widths[i] = Width(cell)
			}
		}
	}
	line := func(row []string) string {
		parts := make([]string, len(row))
		for i, cell := range row {
			if i == len(row)-1 {
				parts[i] = cell
			} else {
				parts[i] = Pad(cell, widths[i])
			}
		}
		return strings.TrimRight(strings.Join(parts, "  "), " ")
	}
	out := []string{s.Paint(Dim, line(header))}
	for _, row := range rows {
		out = append(out, line(row))
	}
	return strings.Join(out, "\n")
}

// Field is one key and its value; an empty value leaves the row out.
type Field [2]string

// Fields is `key  value` lines, keys padded and dimmed; a row with no value is left out.
func Fields(s Styler, rows []Field) string {
	width := 0
	for _, r := range rows {
		if r[1] != "" && Width(r[0]) > width {
			width = Width(r[0])
		}
	}
	var out []string
	for _, r := range rows {
		if r[1] != "" {
			out = append(out, s.Paint(Dim, Pad(r[0], width))+"  "+r[1])
		}
	}
	return strings.Join(out, "\n")
}

// span is a time in its largest unit, rounded first: a second short of an hour is 1h, not 60m.
func span(seconds float64) string {
	s, m, h := math.Round(seconds), math.Round(seconds/60), math.Round(seconds/3600)
	switch {
	case s < 60:
		return fmt.Sprintf("%.0fs", math.Max(0, s))
	case m < 60:
		return fmt.Sprintf("%.0fm", m)
	case h < 24:
		return fmt.Sprintf("%.0fh", h)
	}
	return fmt.Sprintf("%.0fd", math.Round(seconds/86400))
}

// Ago is how long ago an epoch-millisecond time was, such as `5m ago`.
func Ago(at int64, now time.Time) string {
	seconds := float64(now.UnixMilli()-at) / 1000
	if seconds < 5 {
		return "just now"
	}
	return span(seconds) + " ago"
}

// Until is how long until an epoch-millisecond time, such as `in 42m`.
func Until(at int64, now time.Time) string {
	seconds := float64(at-now.UnixMilli()) / 1000
	if seconds <= 0 {
		return "now"
	}
	return "in " + span(seconds)
}

// Duration is seconds as `1h 5m`, or `1h` on the hour: a time is written as a flag takes one.
func Duration(seconds float64) string {
	whole := int(math.Round(seconds))
	h, m, s := whole/3600, (whole%3600)/60, whole%60
	switch {
	case h > 0 && m > 0:
		return fmt.Sprintf("%dh %dm", h, m)
	case h > 0:
		return fmt.Sprintf("%dh", h)
	case m > 0 && s > 0:
		return fmt.Sprintf("%dm %ds", m, s)
	case m > 0:
		return fmt.Sprintf("%dm", m)
	}
	return fmt.Sprintf("%ds", s)
}

// Tenths is a short time to a tenth of a second, such as `21.4s`.
func Tenths(seconds float64) string { return fmt.Sprintf("%.1fs", seconds) }

// Bytes is a size such as `1.5 MiB`.
func Bytes(size float64) string {
	if size < 1024 {
		return fmt.Sprintf("%d B", int64(size))
	}
	units := []string{"KiB", "MiB", "GiB", "TiB"}
	value, unit := size/1024, 0
	for value >= 1024 && unit < len(units)-1 {
		value /= 1024
		unit++
	}
	if value < 10 {
		return fmt.Sprintf("%.1f %s", value, units[unit])
	}
	return fmt.Sprintf("%.0f %s", value, units[unit])
}

// Money is an amount such as `0.12 USD`; under 1, to a tenth of a cent, so a small rate isn't rounded away.
func Money(amount float64, currency string) string {
	if amount > 0 && amount < 1 {
		return fmt.Sprintf("%.3f %s", amount, currency)
	}
	return fmt.Sprintf("%.2f %s", amount, currency)
}

// Timestamp is an epoch-millisecond time as `2026-11-03 14:05 UTC`.
func Timestamp(at int64) string {
	return time.UnixMilli(at).UTC().Format("2006-01-02 15:04") + " UTC"
}

// plainWord is one no shell makes anything else of. One that starts with = is a command's path to zsh.
var plainWord = regexp.MustCompile(`^[\w@%+:,./-][\w@%+=:,./-]*$`)

// inQuotes is what a quoted word has for what quotes don't keep: a quote ends them, and fish takes a backslash in them for
// the start of an escape.
var inQuotes = strings.NewReplacer("'", `'\''`, `\`, `'\\'`)

// ShellQuote is one word for a POSIX shell, or fish, quoted only when it needs to be.
func ShellQuote(word string) string {
	if plainWord.MatchString(word) {
		return word
	}
	return "'" + inQuotes.Replace(word) + "'"
}

// CommandFor is the command to give someone that does command to each of refs, as they were typed: each stays the one
// argument it was, whatever is in its name, one that starts with a dash too.
func CommandFor(command string, refs []string, flags ...string) string {
	quoted := make([]string, len(refs))
	dash := false
	for i, ref := range refs {
		quoted[i] = ShellQuote(ref)
		dash = dash || strings.HasPrefix(ref, "-")
	}
	words := append([]string{command}, quoted...)
	if dash {
		words = append(append([]string{command}, flags...), "--")
		return strings.Join(append(words, quoted...), " ")
	}
	return strings.Join(append(words, flags...), " ")
}
