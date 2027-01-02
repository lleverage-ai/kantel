package kantel

// kantel env set, env file and env signing: the commands that give an environment a value.

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

func envSetCommand() *cli.Command {
	return &cli.Command{
		Name:    "env set",
		Usage:   "env set <env> <NAME>[=<value>]",
		Summary: "Set a variable: plain, or protected so sandboxes get a placeholder and never the value",
		Args:    []cli.Arg{{Name: "env", Optional: true}, {Name: "NAME=value", Optional: true}},
		Check:   checkEnvSet,
		Flags: []cli.Flag{
			{Name: "env", Type: cli.String, Value: "<env>", Description: "The environment, instead of the first argument"},
			{Name: "protected", Type: cli.Bool, TriedWith: "--bind <domain>",
				Tried:       []string{"secret", "secrets", "private", "sensitive", "protect", "hidden", "hide", "encrypted", "encrypt", "masked", "mask", "secure"},
				Description: "Keep the value out of sandboxes: each gets a kph_… placeholder instead"},
			{Name: "bind", Type: cli.String, Multiple: true, Value: "<domain>[/path][:METHOD,…]", Tried: []string{"domain", "host", "to", "allow"},
				Description: "Where a protected value may be sent; repeat it"},
			{Name: "value-stdin", Type: cli.Bool, Tried: []string{"stdin", "from-stdin"},
				Description: "Read the value from stdin, which keeps it out of your shell history"},
			{Name: "keep-value", Type: cli.Bool, Description: "Change a protected variable's --bind without entering its value again"},
			{Name: "plain", Type: cli.Bool, Tried: []string{"public", "no-secret"},
				Description: "Make a protected variable plain: sandboxes then get its value"},
		},
		Details: "A protected variable's value never enters a sandbox. Each sandbox gets a kph_… placeholder in its place,\n" +
			"which the host's egress proxy swaps for the value only in requests to a --bind destination:\n" +
			"<domain>[/path-prefix][:METHOD,…], such as api.github.com or api.openai.com/v1/:POST,GET.\n" +
			"\n" +
			"--value-stdin reads the value from stdin, which keeps it out of your shell history and the process list:\n" +
			"  printf %s \"$GH_TOKEN\" | kantel env set work GH_TOKEN --value-stdin --protected --bind api.github.com\n" +
			"\n" +
			"Setting a protected variable again with a new value rotates it: running sandboxes keep their placeholder\n" +
			"and send the new value from their next request. It stays protected unless you give --plain.\n" +
			"--keep-value with --bind changes where it may go without entering it again.",
		Examples: []cli.Example{
			{What: "A plain variable", Line: "kantel env set web NODE_ENV=production"},
			{What: "A protected one, sent only to its API and never into a sandbox",
				Line: `printf %s "$TOKEN" | kantel env set web GITHUB_TOKEN --protected --bind api.github.com --value-stdin`},
		},
		Run: runEnvSet,
	}
}

var variableName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// checkEnvSet says whether the environment and the variable are both there, and that no two flags contradict each other.
func checkEnvSet(c *cli.Context) error {
	if c.Bool("plain") && (c.Bool("protected") || c.Bool("keep-value")) {
		return cli.Usage("--plain makes the variable plain: leave out --protected and --keep-value")
	}
	if _, byFlag := c.Str("env"); byFlag {
		if len(c.Args) != 1 {
			return cli.Usage("give the variable once: kantel env set --env <env> NAME=value")
		}
		return nil
	}
	if len(c.Args) != 2 {
		return cli.Usage("give the environment and the variable: kantel env set <env> NAME=value")
	}
	return nil
}

func runEnvSet(c *cli.Context) error {
	ref := c.Arg(0)
	if env, byFlag := c.Str("env"); byFlag {
		ref = env
	}
	assignment := c.Arg(len(c.Args) - 1)
	name, inlineValue, hasInline := strings.Cut(assignment, "=")
	// Never put the assignment in a message: it may hold the value.
	if !variableName.MatchString(name) {
		return cli.Usage("a variable's name is letters, digits and _, such as GH_TOKEN, before any =")
	}
	fromStdin, keep, plain, asked := c.Bool("value-stdin"), c.Bool("keep-value"), c.Bool("plain"), c.Bool("protected")
	ways := 0
	for _, given := range []bool{hasInline, fromStdin, keep} {
		if given {
			ways++
		}
	}
	if ways == 0 {
		return cli.Usage(fmt.Sprintf("give %s a value: %s=<value>, --value-stdin, or --keep-value to re-bind a protected one", name, name))
	}
	if ways > 1 {
		return cli.Usage("give the value one way: NAME=value, --value-stdin or --keep-value")
	}
	var parsed []api.DestinationBinding
	for _, text := range c.List("bind") {
		b, err := parseBinding(text)
		if err != nil {
			return err
		}
		parsed = append(parsed, b)
	}
	bindings := mergeBindings(parsed)
	if plain && len(bindings) > 0 {
		return cli.Usage("--bind is for a protected variable, not a --plain one")
	}
	if keep && len(bindings) == 0 {
		return cli.Usage("--keep-value changes where the value may go: give the new --bind")
	}
	var value *string
	if fromStdin {
		v, err := valueFromStdin(c)
		if err != nil {
			return err
		}
		value = &v
	} else if hasInline {
		value = &inlineValue
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	find := func() (*api.Environment, error) { return loadEnvironment(c, client, ref, nil) }
	var environment *api.Environment
	if asked || keep || len(bindings) > 0 {
		environment, err = onceProtected(c, client, find)
	} else {
		environment, err = find()
	}
	if err != nil {
		return err
	}
	var existing *api.EnvironmentVariable
	for i := range environment.Variables {
		if environment.Variables[i].Name == name {
			existing = &environment.Variables[i]
			break
		}
	}
	wasProtected := existing != nil && existing.Protected
	if keep && !wasProtected {
		return cli.Fail(fmt.Sprintf("%s isn't protected in %s, so there is no value to keep", name, environment.Name))
	}
	// Its bindings are sent only when --bind gives them, so a rotation never undoes a change to them made since the
	// read above. Its mode is sent when a flag gives it, and for a rotation of one read as protected: that value is
	// meant to be sealed, so if the variable was removed or made plain meanwhile, Kantel refuses the write (a protected
	// variable needs a binding) rather than keeping the new value in the clear. Read as plain or new, a value alone
	// leaves the mode as Kantel has it: one protected meanwhile stays so.
	var mode *bool
	switch {
	case plain:
		mode = api.Ptr(false)
	case asked || keep || len(bindings) > 0 || wasProtected:
		mode = api.Ptr(true)
	}
	if mode != nil && *mode && len(bindings) == 0 && !wasProtected {
		return cli.Usage("a protected variable needs --bind <domain>: where its value may be sent")
	}
	var raw json.RawMessage
	if _, err := client.SetEnvironmentVariable(c.Ctx, environment.ID, name, api.SetEnvironmentVariableBody{
		Protected: mode, Value: value, Bindings: bindings,
	}, api.Raw(&raw)); err != nil {
		return err
	}
	// What it is now, as Kantel answers; failing that, what was sent on what was read.
	written := variableIn(raw, name)
	isProtected := wasProtected
	switch {
	case written != nil:
		isProtected = written.Protected
	case mode != nil:
		isProtected = *mode
	}
	var sent []api.DestinationBinding
	switch {
	case written != nil:
		sent = written.Bindings
	case len(bindings) > 0:
		sent = bindings
	case wasProtected:
		sent = existing.Bindings
	}
	live := wasProtected && isProtected
	verb := "Set"
	if live && value != nil {
		verb = "Rotated"
	}
	where := ""
	if isProtected {
		where = ": protected, sent only to " + bindingsText(sent)
	}
	shown := struct {
		EnvironmentID string `json:"environmentId"`
		Name          string `json:"name"`
		Protected     bool   `json:"protected"`
	}{environment.ID, name, isProtected}
	emitWithoutProtectedValues(c, raw, shown, func() string {
		next := "Sandboxes made from now on get it."
		if live {
			next = "Running sandboxes use it from their next request, with the same placeholder."
		}
		return fmt.Sprintf("%s %s in %s%s.\n%s", verb, name, environment.Name, where, next)
	})
	return nil
}

func envFileCommand() *cli.Command {
	return &cli.Command{
		Name:    "env file",
		Summary: "Add or replace a secret file, written into each new sandbox once it runs",
		Args:    []cli.Arg{{Name: "env"}, {Name: "path"}},
		Flags: []cli.Flag{
			{Name: "mode", Type: cli.String, Value: "<octal>", Description: "Its mode in the sandbox (default 0600)"},
			{Name: "from", Type: cli.String, Value: "<file>", Description: "Read it from this local file; default stdin"},
		},
		Details: "<path> is where it goes in the sandbox. Its content is sealed at rest and never shown again: kantel env\n" +
			"show lists its path, mode and size. A secret file is in the sandbox, so anything there can read it.\n" +
			"  kantel env file work /home/user/.npmrc --from ~/.npmrc\n" +
			"kantel env file rm <env> <path> removes one.",
		Run: func(c *cli.Context) error {
			p := c.Arg(1)
			mode, err := modeOf(c)
			if err != nil {
				return err
			}
			from, hasFrom := c.Str("from")
			if !hasFrom && c.IO.StdinTTY {
				return cli.Usage("give the content with --from <file>, or pipe it in")
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			// Before the content is read: a deployment that keeps no secret files would refuse it anyway.
			id, err := onceProtected(c, client, func() (string, error) { return environmentIDOf(c, client, c.Arg(0)) })
			if err != nil {
				return err
			}
			var content []byte
			if hasFrom {
				if !filepath.IsAbs(from) {
					from = filepath.Join(c.IO.Cwd, from)
				}
				if content, err = os.ReadFile(from); err != nil {
					return err
				}
			} else if content, err = readStdin(c); err != nil {
				return err
			}
			encoded := base64.StdEncoding.EncodeToString(content)
			var raw json.RawMessage
			if _, err := client.SetEnvironmentFile(c.Ctx, id, api.SetEnvironmentFileBody{
				Path: p, Mode: mode, Content: &encoded, Encoding: api.Ptr(api.FileEncodingBase64),
			}, api.Raw(&raw)); err != nil {
				return err
			}
			size := int64(len(content))
			// The mode it has now, as Kantel answers: new contents without --mode keep the file's.
			shownMode := int64(0o600)
			if mode != nil {
				shownMode = *mode
			}
			if saved := fileIn(raw, p); saved != nil {
				shownMode, size = saved.Mode, saved.SizeBytes
			}
			fallback := struct {
				EnvironmentID string `json:"environmentId"`
				Path          string `json:"path"`
				SizeBytes     int64  `json:"sizeBytes"`
			}{id, p, int64(len(content))}
			emitWithoutProtectedValues(c, raw, fallback, func() string {
				return fmt.Sprintf("Saved %s (%s, mode %s) in %s.\nSandboxes made from now on get it.",
					p, cli.Bytes(float64(size)), octal(shownMode), c.Arg(0))
			})
			return nil
		},
	}
}

func envSigningCommand() *cli.Command {
	return &cli.Command{
		Name:    "env signing",
		Summary: "Set or rotate a host-side Git signing key (OpenPGP or OpenSSH) for commits and tags",
		Args:    []cli.Arg{{Name: "env"}},
		Flags: []cli.Flag{
			{Name: "from", Type: cli.String, Value: "<file>", Description: "Read the private key from this local file; default stdin"},
			{Name: "format", Type: cli.String, Value: "<gpg|ssh>", Description: "Key format (gpg or ssh); auto-detected from the key if omitted"},
			{Name: "allow-email", Type: cli.String, Multiple: true, Value: "<email>", Description: "Committer/tagger email allowed to sign with this key; repeat for multiple"},
			{Name: "passphrase-file", Type: cli.String, Value: "<file>", Description: "Read the key's passphrase from this local file"},
			{Name: "passphrase-stdin", Type: cli.Bool, Description: "Read the key's passphrase from stdin (use with --from or --keep-key)"},
			{Name: "keep-key", Type: cli.Bool, Description: "Keep the stored private key and update --allow-email or passphrase only"},
		},
		Details: "Private signing keys are sealed at rest, held in kantel-host memory only, and never written into\n" +
			"sandboxes, snapshots or forks. Only validated Git commits and annotated tags whose committer or tagger\n" +
			"email is in --allow-email are signed.\n" +
			"  gpg --armor --export-secret-keys KEYID | kantel env signing work --allow-email dev@example.com\n" +
			"  kantel env signing work --from ~/.ssh/id_ed25519 --allow-email dev@example.com\n" +
			"kantel env signing rm <env> removes it.",
		Run: func(c *cli.Context) error {
			keepKey := c.Bool("keep-key")
			from, hasFrom := c.Str("from")
			passFile, hasPassFile := c.Str("passphrase-file")
			passStdin := c.Bool("passphrase-stdin")
			if keepKey && hasFrom {
				return cli.Usage("give either --from <file> or --keep-key, not both")
			}
			if hasPassFile && passStdin {
				return cli.Usage("give either --passphrase-file or --passphrase-stdin, not both")
			}
			if passStdin && !keepKey && !hasFrom {
				return cli.Usage("--passphrase-stdin requires --from <file> or --keep-key so stdin isn't used twice")
			}
			var formatPtr *api.GitSigningFormat
			if f, ok := c.Str("format"); ok {
				switch f {
				case "gpg":
					formatPtr = api.Ptr(api.GitSigningFormatGpg)
				case "ssh":
					formatPtr = api.Ptr(api.GitSigningFormatSSH)
				default:
					return cli.Usage(`--format takes gpg or ssh, not "` + f + `"`)
				}
			}
			allowedEmails := c.List("allow-email")
			if keepKey && len(allowedEmails) == 0 && !hasPassFile && !passStdin {
				return cli.Usage("--keep-key needs --allow-email, --passphrase-file or --passphrase-stdin")
			}
			if !keepKey && !hasFrom && c.IO.StdinTTY {
				return cli.Usage("give the private key with --from <file>, pipe it on stdin, or pass --keep-key")
			}
			if passStdin && c.IO.StdinTTY {
				return cli.Usage("pipe the passphrase on stdin, or use --passphrase-file")
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			id, err := onceProtected(c, client, func() (string, error) { return environmentIDOf(c, client, c.Arg(0)) })
			if err != nil {
				return err
			}
			body := api.SetEnvironmentGitSigningBody{
				Format:        formatPtr,
				AllowedEmails: allowedEmails,
			}
			if !keepKey {
				var rawKey []byte
				if hasFrom {
					if !filepath.IsAbs(from) {
						from = filepath.Join(c.IO.Cwd, from)
					}
					if rawKey, err = os.ReadFile(from); err != nil {
						return err
					}
				} else if rawKey, err = readStdin(c); err != nil {
					return err
				}
				keyText := string(rawKey)
				body.PrivateKey = &keyText
			}
			if hasPassFile {
				if !filepath.IsAbs(passFile) {
					passFile = filepath.Join(c.IO.Cwd, passFile)
				}
				rawPass, err := os.ReadFile(passFile)
				if err != nil {
					return err
				}
				passText := strings.TrimRight(string(rawPass), "\r\n")
				body.Passphrase = &passText
			} else if passStdin {
				rawPass, err := readStdin(c)
				if err != nil {
					return err
				}
				passText := strings.TrimRight(string(rawPass), "\r\n")
				body.Passphrase = &passText
			}
			var raw json.RawMessage
			updated, err := client.SetEnvironmentGitSigning(c.Ctx, id, body, api.Raw(&raw))
			if err != nil {
				return err
			}
			emitWithoutProtectedValues(c, raw, updated, func() string {
				if updated.GitSigning == nil {
					return "Updated Git signing in " + c.Arg(0) + "."
				}
				s := updated.GitSigning
				return fmt.Sprintf("Saved %s Git signing key %s in %s (allowed: %s).\nRunning sandboxes pick the change up within seconds; private keys stay on the host.",
					s.Format, s.KeyID, updated.Name, strings.Join(s.AllowedEmails, ", "))
			})
			return nil
		},
	}
}
