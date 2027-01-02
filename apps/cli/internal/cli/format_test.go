package cli

import (
	"math/rand/v2"
	"strings"
	"testing"
	"time"
)

func TestTimesAreWrittenAsAFlagTakesThem(t *testing.T) {
	for seconds, want := range map[float64]string{0: "0s", 59.4: "59s", 59.6: "1m", 90: "1m 30s", 300: "5m", 3600: "1h", 3659: "1h", 5400: "1h 30m", 86400: "24h"} {
		if got := Duration(seconds); got != want {
			t.Errorf("%v seconds: %s, want %s", seconds, got, want)
		}
	}
	now := time.UnixMilli(1_800_000_000_000)
	for seconds, want := range map[float64]string{20: "in 20s", 59.6: "in 1m", 2520: "in 42m", 3599: "in 1h", 7200: "in 2h", 86399: "in 1d", 172800: "in 2d"} {
		if got := Until(now.UnixMilli()+int64(seconds*1000), now); got != want {
			t.Errorf("%v seconds: %s, want %s", seconds, got, want)
		}
	}
}

// A command line in a message reads the same to a shell but for the values taken out of it: every quote stays, and no value
// does.
func TestTakingAValueOutLeavesEveryQuote(t *testing.T) {
	onlyQuotes := func(s string) string {
		return strings.Map(func(r rune) rune {
			if strings.ContainsRune(quotes, r) {
				return r
			}
			return -1
		}, s)
	}
	letters := []string{"b", "'", `\`, `"`, " ", "$(x)", "é", "=", "b'"}
	random := rand.New(rand.NewPCG(1, 2))
	some := func(from []string) string {
		var s strings.Builder
		for range 1 + random.IntN(5) {
			s.WriteString(from[random.IntN(len(from))])
		}
		return s.String()
	}
	for range 50_000 {
		value := some(letters) + "hunter2" + some(letters)
		text := "run: kantel stop " + ShellQuote(some(letters)) + " " + ShellQuote("A="+value) + " " + ShellQuote("x A="+some(letters)) + ` "A=` + value + `"`
		got := withoutValueOf(text, "A", value)
		if onlyQuotes(got) != onlyQuotes(text) || strings.Contains(got, "hunter2") || strings.ContainsAny(strings.ReplaceAll(got, "$(x)", ""), "<>$;&|") {
			t.Fatalf("%s\nhas become\n%s", text, got)
		}
	}
}
