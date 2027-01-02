package kantel

import (
	"encoding/json"
	"fmt"
	"slices"
	"sync"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// sandboxesAtOnce is how many of a command's sandboxes are asked for at a time.
const sandboxesAtOnce = 6

// sideBySide calls each with 0 to n-1, sandboxesAtOnce at a time, and returns once all are done.
func sideBySide(n int, each func(i int)) {
	var wg sync.WaitGroup
	turns := make(chan struct{}, sandboxesAtOnce)
	for i := range n {
		turns <- struct{}{}
		wg.Go(func() {
			defer func() { <-turns }()
			each(i)
		})
	}
	wg.Wait()
}

// eachSandbox makes call for each sandbox the command was given, and says what became of each, in the order given. One is
// answered as any command answers; of several, each that failed is an error of its own on stderr, naming it as it was
// typed, and the rest are done all the same. It exits 1 if any failed, or is in error now.
func eachSandbox(c *cli.Context, doing string,
	call func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error)) error {
	client, err := Client(c)
	if err != nil {
		return err
	}
	for i, id := range c.Args {
		if first := slices.Index(c.Args, id); first < i {
			if c.Typed[first] == c.Typed[i] {
				return cli.Usage(c.Typed[i] + " is given twice")
			}
			return cli.Usage(c.Typed[first] + " and " + c.Typed[i] + " are the same sandbox")
		}
	}
	type outcome struct {
		sandbox *api.Sandbox
		raw     json.RawMessage
		err     error
	}
	outcomes := make([]outcome, len(c.Args))
	what := c.Typed[0]
	if len(c.Args) > 1 {
		what = fmt.Sprintf("%d sandboxes", len(c.Args))
	}
	_ = c.Spin(doing+" "+what+"…", func() error {
		sideBySide(len(c.Args), func(i int) {
			o := &outcomes[i]
			o.sandbox, o.err = call(c, client, c.Args[i], &o.raw)
		})
		return nil
	})
	line := func(s *api.Sandbox) string {
		text := s.ID + " (" + s.Name + ") " + c.Style.State(StateOf(*s))
		if stopsIn(*s, now(c)) > 0 {
			text += ", auto-stop " + stopsText(*s, now(c))
		}
		return text
	}
	if len(outcomes) == 1 {
		o := outcomes[0]
		if o.err != nil {
			return o.err
		}
		c.Emit(o.raw, o.sandbox, func() string { return thenNext(c, line(o.sandbox), *o.sandbox) })
		if o.sandbox.State == api.SandboxStateError {
			return cli.ExitCode(cli.ExitFailed)
		}
		return nil
	}
	failed := false
	var answered []api.Sandbox
	done := struct {
		Items []json.RawMessage `json:"items"`
	}{Items: []json.RawMessage{}}
	for i, o := range outcomes {
		if o.err != nil {
			failed = true
			f := cli.FailureOf(o.err, c.Program.Hint)
			f.Message = c.Typed[i] + ": " + f.Message
			fmt.Fprint(c.IO.Stderr, cli.FailureText(c.Program.Name, f, c.JSON, "", c.ErrStyle))
			continue
		}
		failed = failed || o.sandbox.State == api.SandboxStateError
		answered = append(answered, *o.sandbox)
		if c.JSON {
			done.Items = append(done.Items, o.raw)
		} else {
			c.Out(line(o.sandbox))
		}
	}
	if c.JSON {
		c.Out(cli.IndentJSON(nil, done))
	} else if next := whatNext(c, answered...); next != "" {
		c.Out(next)
	}
	if failed {
		return cli.ExitCode(cli.ExitFailed)
	}
	return nil
}
