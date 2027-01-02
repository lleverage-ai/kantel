package kantel

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// Whether a deployment has set prices, which no command changes and hardly any deployment ever does: asked once in a while
// and remembered here, rather than for every sandbox shown.

// pricesKept is how long an answer is gone by.
const pricesKept = time.Hour

// knownPrices is prices.json: the answers by the API's base URL.
type knownPrices map[string]knownPrice

type knownPrice struct {
	Priced  bool      `json:"priced"`
	AskedAt time.Time `json:"askedAt"`
}

// readPrices are the answers still gone by. A file that isn't there or can't be read holds none.
func readPrices(path string, at time.Time) knownPrices {
	var known knownPrices
	// What was read before a mistake in the file is no more to go by than the rest.
	if raw, err := os.ReadFile(path); err != nil || json.Unmarshal(raw, &known) != nil || known == nil {
		return knownPrices{}
	}
	for url, k := range known {
		if age := at.Sub(k.AskedAt); age < 0 || age >= pricesKept {
			delete(known, url)
		}
	}
	return known
}

// keepPrice adds an answer. Of two commands that add one at once the last one's stays, and the other's is asked again.
func keepPrice(path, url string, k knownPrice) {
	known := readPrices(path, k.AskedAt)
	known[url] = k
	if raw, err := json.Marshal(known); err == nil && os.MkdirAll(filepath.Dir(path), 0o755) == nil {
		_ = cli.WriteFileAtomic(path, append(raw, '\n'), 0o600)
	}
}

// priced is whether the deployment has set prices of its own. Costs are worked out from placeholder rates where it hasn't,
// so no text shows them then, nor where it can't be told.
func priced(c *cli.Context, e *extras, client *api.Client) func() bool {
	path, at := cachePath(c.IO, "prices.json"), now(c)
	if path != "" && !e.json {
		if k, ok := readPrices(path, at)[client.BaseURL]; ok {
			return func() bool { return k.Priced }
		}
	}
	return extra(e, func(ctx context.Context) (bool, error) {
		shapes, err := client.GetSandboxShapes(ctx, nil, api.NoRetry())
		if err != nil {
			return false, err
		}
		has := shapes.Rates != nil
		if path != "" {
			keepPrice(path, client.BaseURL, knownPrice{has, at})
		}
		return has, nil
	})
}
