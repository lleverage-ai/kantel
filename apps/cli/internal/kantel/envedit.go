package kantel

// Finding an environment, and editing its lists.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"path"
	"regexp"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// environmentIDOf is an environment's ID: ref itself when it is one (env_…), else the ID of the one with that name in
// the account.
func environmentIDOf(c *cli.Context, client *api.Client, ref string) (string, error) {
	if strings.HasPrefix(ref, "env_") {
		return ref, nil
	}
	environment, err := environmentNamed(c, client, ref, nil)
	if err != nil {
		return "", err
	}
	return environment.ID, nil
}

// loadEnvironment is the environment ref is the ID or the name of, in one call: the list a name is found in has each
// whole. raw, where it isn't nil, is set to it as Kantel answered it.
func loadEnvironment(c *cli.Context, client *api.Client, ref string, raw *json.RawMessage) (*api.Environment, error) {
	if !strings.HasPrefix(ref, "env_") {
		return environmentNamed(c, client, ref, raw)
	}
	var opts []api.CallOption
	if raw != nil {
		opts = append(opts, api.Raw(raw))
	}
	return client.GetEnvironment(c.Ctx, ref, opts...)
}

func environmentNamed(c *cli.Context, client *api.Client, name string, raw *json.RawMessage) (*api.Environment, error) {
	account, err := AccountPtr(c)
	if err != nil {
		return nil, err
	}
	var answer json.RawMessage
	list, err := client.ListEnvironments(c.Ctx, &api.ListEnvironmentsQuery{Account: account}, api.Raw(&answer))
	if err != nil {
		return nil, err
	}
	for i := range list.Items {
		if list.Items[i].Name != name {
			continue
		}
		if raw != nil {
			var each struct{ Items []json.RawMessage }
			if err := json.Unmarshal(answer, &each); err != nil {
				return nil, err
			}
			*raw = each.Items[i]
		}
		return &list.Items[i], nil
	}
	return nil, cli.Fail(`there is no environment called "` + name + `": kantel env list shows them`)
}

// readStdin is everything on stdin, refused past 1 MiB: the most a secret file holds, and far more than a value, a
// signing key or an API key.
func readStdin(c *cli.Context) ([]byte, error) {
	if c.IO.Stdin == nil {
		return nil, nil
	}
	// One byte over is enough to tell that it is too big.
	data, err := io.ReadAll(io.LimitReader(c.IO.Stdin, maxFile+1))
	if err == nil && len(data) > maxFile {
		return nil, cli.Fail("stdin is over 1 MiB, more than Kantel takes")
	}
	return data, err
}

// valueFromStdin is a value from stdin, less one final newline, for env set --value-stdin. It is never printed.
func valueFromStdin(c *cli.Context) (string, error) {
	if c.IO.StdinTTY {
		c.Note("kantel: reading the value from stdin; end it with Ctrl-D")
	}
	data, err := readStdin(c)
	if err != nil {
		return "", err
	}
	value := strings.TrimSuffix(string(data), "\n")
	if len(value) < len(data) {
		value = strings.TrimSuffix(value, "\r")
	}
	if value == "" {
		return "", cli.Usage("there was no value on stdin")
	}
	return value, nil
}

var modePattern = regexp.MustCompile(`^0?[0-7]{3}$`)

// modeOf is --mode 0600: a file mode in octal.
func modeOf(c *cli.Context) (*int64, error) {
	value, ok := c.Str("mode")
	if !ok {
		return nil, nil
	}
	if !modePattern.MatchString(value) {
		return nil, cli.Usage(`--mode takes an octal mode such as 0600, not "` + value + `"`)
	}
	var mode int64
	_, _ = fmt.Sscanf(value, "%o", &mode)
	return &mode, nil
}

// editAttempts is how many times an edit of a list is read and written again when the list changed in between.
const editAttempts = 3

// editAsRead runs edit, which reads a list, changes it and writes it with `expected` the list as read: Kantel refuses
// the write with conflict when the list changed in between, and the edit is made again on what is there now, so no
// one else's change is lost.
func editAsRead[T any](edit func() (T, error)) (T, error) {
	for attempt := 1; ; attempt++ {
		result, err := edit()
		var apiErr *api.Error
		if err == nil || attempt >= editAttempts || !errors.As(err, &apiErr) || apiErr.Code != "conflict" {
			return result, err
		}
	}
}

// The list writes, with `expected` always sent: an empty list as read is [], which the generated bodies would leave
// out (and so replace the list whatever it holds).

type grantsBody struct {
	Grants   []api.EgressGrantInput `json:"grants"`
	Expected []api.EgressGrantInput `json:"expected"`
}

type reposBody struct {
	Repos    []api.EnvironmentRepo `json:"repos"`
	Expected []api.EnvironmentRepo `json:"expected"`
}

func putGrants(c *cli.Context, client *api.Client, path string, grants, expected []api.EgressGrantInput, out any, raw *json.RawMessage) error {
	if grants == nil {
		grants = []api.EgressGrantInput{}
	}
	if expected == nil {
		expected = []api.EgressGrantInput{}
	}
	return client.Do(c.Ctx, api.Call{Method: "PUT", Path: path, Body: grantsBody{grants, expected}, Out: out}, api.Raw(raw))
}

func putRepos(c *cli.Context, client *api.Client, id string, repos, expected []api.EnvironmentRepo, raw *json.RawMessage) (*api.Environment, error) {
	if repos == nil {
		repos = []api.EnvironmentRepo{}
	}
	if expected == nil {
		expected = []api.EnvironmentRepo{}
	}
	var out api.Environment
	err := client.Do(c.Ctx, api.Call{Method: "PUT", Path: "/environments/" + url.PathEscape(id) + "/repos",
		Body: reposBody{repos, expected}, Out: &out}, api.Raw(raw))
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// writtenVariable is a variable as Kantel answered it, when the answer is an environment holding it.
type writtenVariable struct {
	Protected bool
	Bindings  []api.DestinationBinding
}

func variableIn(raw json.RawMessage, name string) *writtenVariable {
	var answer struct {
		Variables []struct {
			Name      string                    `json:"name"`
			Protected *bool                     `json:"protected"`
			Bindings  *[]api.DestinationBinding `json:"bindings"`
		} `json:"variables"`
	}
	if json.Unmarshal(raw, &answer) != nil {
		return nil
	}
	for _, v := range answer.Variables {
		if v.Name == name && v.Protected != nil && v.Bindings != nil {
			return &writtenVariable{*v.Protected, *v.Bindings}
		}
	}
	return nil
}

type savedFile struct{ Mode, SizeBytes int64 }

// fileIn is a secret file as Kantel answered it, when the answer is an environment holding it at p. Kantel answers
// the path as it keeps it, absolute under /home/user (~/ is there too); the command has it as typed.
func fileIn(raw json.RawMessage, p string) *savedFile {
	var answer struct {
		Files []struct {
			Path      string `json:"path"`
			Mode      *int64 `json:"mode"`
			SizeBytes *int64 `json:"sizeBytes"`
		} `json:"files"`
	}
	if json.Unmarshal(raw, &answer) != nil {
		return nil
	}
	rel := strings.TrimPrefix(p, "~/")
	resolved := path.Clean(rel)
	if !strings.HasPrefix(rel, "/") {
		resolved = path.Join("/home/user", rel)
	}
	for _, f := range answer.Files {
		if (f.Path == p || f.Path == resolved) && f.Mode != nil && f.SizeBytes != nil {
			return &savedFile{*f.Mode, *f.SizeBytes}
		}
	}
	return nil
}

// NoProtectedValues is what the CLI says, before it changes anything, on a deployment that keeps no protected values.
const NoProtectedValues = "this deployment doesn't support protected variables or secret files; plain variables, repos and grants still work"

// protectedValuesOffered is whether the deployment keeps protected variables and secret files, as GET /v1/whoami says:
// false only when it says so. An older deployment that doesn't say, or a failed read, is nil, and the write is tried.
func protectedValuesOffered(ctx context.Context, client *api.Client, opts ...api.CallOption) *bool {
	caller, err := client.GetCaller(ctx, opts...)
	if err != nil {
		return nil
	}
	return caller.ProtectedValues
}

// onceProtected is what find finds, or a refusal where the deployment keeps no protected values, whatever find says:
// both are asked at once, before a secret is read or sent.
func onceProtected[T any](c *cli.Context, client *api.Client, find func() (T, error)) (T, error) {
	offered := make(chan *bool, 1)
	go func() { offered <- protectedValuesOffered(c.Ctx, client) }()
	found, err := find()
	if keeps := <-offered; keeps != nil && !*keeps {
		return found, cli.Fail(NoProtectedValues)
	}
	return found, err
}
