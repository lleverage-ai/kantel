package cli

import (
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
