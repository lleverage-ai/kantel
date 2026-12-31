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

// eachSandbox makes call for each sandbox the command was given, and says what became of each, in the order given. One is
// answered as any command answers; of several, each that failed is an error of its own on stderr, naming it, and the rest
// are done all the same. It exits 1 if any failed, or is in error now.
func eachSandbox(c *cli.Context, doing string,
	call func(c *cli.Context, client *api.Client, id string, raw *json.RawMessage) (*api.Sandbox, error)) error {
	client, err := Client(c)
	if err != nil {
		return err
	}
	ids := slices.Clone(c.Args)
	slices.Sort(ids)
	if len(slices.Compact(ids)) != len(c.Args) {
		return cli.Usage("a sandbox is given twice")
	}
	type outcome struct {
		sandbox *api.Sandbox
		raw     json.RawMessage
		err     error
	}
	outcomes := make([]outcome, len(c.Args))
	what := c.Arg(0)
	if len(c.Args) > 1 {
		what = fmt.Sprintf("%d sandboxes", len(c.Args))
	}
	_ = c.Spin(doing+" "+what+"…", func() error {
		var wg sync.WaitGroup
		turns := make(chan struct{}, sandboxesAtOnce)
		for i, id := range c.Args {
			turns <- struct{}{}
			wg.Go(func() {
				defer func() { <-turns }()
				o := &outcomes[i]
				o.sandbox, o.err = call(c, client, id, &o.raw)
			})
		}
		wg.Wait()
		return nil
	})
	line := func(s *api.Sandbox) string { return s.ID + " " + c.Style.State(StateOf(*s)) }
	if len(outcomes) == 1 {
		o := outcomes[0]
		if o.err != nil {
			return o.err
		}
		c.Emit(o.raw, o.sandbox, func() string { return line(o.sandbox) })
		if o.sandbox.State == api.SandboxStateError {
			return cli.ExitCode(cli.ExitFailed)
		}
		return nil
	}
	failed := false
	done := struct {
		Items []json.RawMessage `json:"items"`
	}{Items: []json.RawMessage{}}
	for i, o := range outcomes {
		if o.err != nil {
			failed = true
			f := cli.FailureOf(o.err, c.Program.Hint)
			f.Message = c.Args[i] + ": " + f.Message
			fmt.Fprint(c.IO.Stderr, cli.FailureText(c.Program.Name, f, c.JSON, "", c.ErrStyle))
			continue
		}
		failed = failed || o.sandbox.State == api.SandboxStateError
		if c.JSON {
			done.Items = append(done.Items, o.raw)
		} else {
			c.Out(line(o.sandbox))
		}
	}
	if c.JSON {
		c.Out(cli.IndentJSON(nil, done))
	}
	if failed {
		return cli.ExitCode(cli.ExitFailed)
	}
	return nil
}
