package kantel

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"unicode/utf8"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// fileTable is a directory's listing: its kind, size, age and name, a directory's with a slash.
func fileTable(c *cli.Context, list *api.FileList) string {
	if len(list.Items) == 0 {
		return list.Path + " is empty."
	}
	var rows [][]string
	for _, e := range list.Items {
		kind, size, modified, name := "file", "", "", e.Name
		switch e.Kind {
		case api.FileEntryKindDirectory:
			kind, name = "dir", e.Name+"/"
		case api.FileEntryKindSymlink:
			kind = "link"
		case api.FileEntryKindFile:
			size = cli.Bytes(float64(e.Size))
		}
		if e.ModifiedAt != nil {
			modified = cli.Ago(*e.ModifiedAt, now(c))
		}
		rows = append(rows, []string{kind, size, modified, name})
	}
	return cli.Table(c.Style, []string{"KIND", "SIZE", "MODIFIED", "NAME"}, rows)
}

func fileCount(n int) string {
	if n == 1 {
		return "1 file"
	}
	return fmt.Sprintf("%d files", n)
}

// shortLine is a command line cut to fit a table's row.
func shortLine(line string) string {
	if utf8.RuneCountInString(line) > 60 {
		return string([]rune(line)[:59]) + "…"
	}
	return line
}

// outputFlags are how much of a command's output logs and attach print.
var outputFlags = []cli.Flag{
	{Name: "follow", Type: cli.Bool, Short: "f",
		Description: "Go on printing it while the command runs: the default, so this changes nothing"},
	{Name: "no-follow", Type: cli.Bool, Description: "Print what there is now and stop"},
	{Name: "tail", Type: cli.String, Value: "<n>", Tried: []string{"n", "lines"}, Description: "Start from the last n lines of its stdout, and of its stderr (at most 1 MiB of each)"},
}

const outputFlagsDetails = "--no-follow exits with the code of a command that has ended, and 0 for one still running, which it says on\n" +
	"stderr. For a script, --no-follow --json has its state and exitCode."

// always is the PassesCode of a command that always exits with the code of the one it follows.
func always(*cli.Context) bool { return true }

func outputOptions(c *cli.Context) (followOptions, error) {
	tail, err := Whole(c, "tail", 0)
	if err == nil && tail != nil && c.JSON {
		err = cli.Usage("--json prints the command's whole record: leave out --tail")
	}
	follow, said := c.Parsed.BoolSet("follow")
	if err == nil && follow && c.Bool("no-follow") {
		err = cli.Usage("give --follow or --no-follow, not both")
	}
	return followOptions{tail: tail, once: c.Bool("no-follow") || said && !follow}, err
}

var commandArgs = []cli.Arg{{Name: "sandbox"}, {Name: "command"}}

func commandsAndFiles() cli.Section {
	return cli.Section{Title: "Commands and files", Commands: []*cli.Command{
		execCommand(),
		attachCommand(),
		logsCommand(),
		psCommand(),
		killCommand(),
		filesLsCommand(),
		filesCatCommand(),
		filesPutCommand(),
		filesGetCommand(),
		filesRmCommand(),
		scpCommand(),
		pushCommand(),
		syncCommand(),
	}}
}

func attachCommand() *cli.Command {
	return &cli.Command{
		Name:    "attach",
		Summary: "Follow a detached command's output until it ends, and exit with its code",
		Args:    commandArgs,
		Flags:   outputFlags,
		Details: "Ctrl-C stops following; the command carries on. Its output from the start, or its last lines with --tail, is\n" +
			"printed first. It exits 125 for a failure of kantel's own, such as an unknown command or no connection.\n\n" +
			outputFlagsDetails,
		PassesCode: always,
		Run: func(c *cli.Context) error {
			o, err := outputOptions(c)
			if err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			return follow(c, client, c.Arg(0), c.Arg(1), o)
		},
	}
}

func logsCommand() *cli.Command {
	return &cli.Command{
		Name:    "logs",
		Summary: "A command's output, by default the newest one",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "command", Optional: true}},
		Flags:   outputFlags,
		Details: "kantel ps lists a sandbox's commands. As kantel attach does, it prints the output from the start, follows it\n" +
			"while the command runs and exits with its code, or 125 for a failure of kantel's own; Ctrl-C stops following,\n" +
			"and the command carries on.\n\n" +
			outputFlagsDetails,
		PassesCode: always,
		Examples: []cli.Example{
			{What: "What the newest command has written, and what it writes next", Line: "kantel logs web"},
			{What: "Its last 50 lines, without waiting for more", Line: "kantel logs web --tail 50 --no-follow"},
			{What: "An earlier one's", Line: "kantel logs web cmd_9a8b7c"},
		},
		Run: func(c *cli.Context) error {
			o, err := outputOptions(c)
			if err != nil {
				return err
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			id := c.Arg(0)
			if command, ok := c.Optional(1); ok {
				return follow(c, client, id, command, o)
			}
			page, err := client.ListCommands(c.Ctx, id, &api.ListCommandsQuery{Limit: intp(1), OutputBytes: intp(0)})
			if err != nil {
				return err
			}
			if len(page.Items) == 0 {
				return &cli.Error{Message: id + " has run no commands yet", Code: "not_found",
					Hint: "Run one with: kantel exec " + id + " -- <command>", Exit: cli.ExitFailed}
			}
			newest := page.Items[0]
			if !c.JSON {
				c.Note("kantel: " + newest.ID + ": " + shortLine(newest.Command))
			}
			return follow(c, client, id, newest.ID, o)
		},
	}
}

func psCommand() *cli.Command {
	return &cli.Command{
		Name:    "ps",
		Summary: "A sandbox's commands, newest first, running ones included",
		Args:    SandboxArg,
		Meant:   psMeant,
		Flags:   []cli.Flag{cursorFlag},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			id := c.Arg(0)
			var raw json.RawMessage
			query := &api.ListCommandsQuery{Cursor: StrPtr(c, "cursor")}
			if !c.JSON {
				// The table has none of their output.
				query.OutputBytes = intp(0)
			}
			page, err := client.ListCommands(c.Ctx, id, query, api.Raw(&raw))
			if err != nil {
				return err
			}
			if c.JSON && slices.ContainsFunc(page.Items, func(command api.Command) bool {
				return command.OutputCut != nil && *command.OutputCut
			}) {
				c.Note("kantel: where outputCut is true, stdout and stderr are only their ends; kantel attach " + id + " <command> prints them whole")
			}
			c.Emit(raw, page, func() string {
				if len(page.Items) == 0 {
					return "No commands yet."
				}
				var rows [][]string
				for _, command := range page.Items {
					state := string(command.State)
					if command.ExitCode != nil {
						state = fmt.Sprintf("%s %d", command.State, *command.ExitCode)
					}
					if mayBeRunning(&command) {
						state += " (may still be running)"
					}
					took := ""
					if command.DurationMs != nil {
						took = cli.Duration(float64(*command.DurationMs) / 1000)
					}
					rows = append(rows, []string{command.ID, c.Style.State(state), cli.Ago(command.StartedAt, now(c)), took, shortLine(command.Command)})
				}
				return cli.Table(c.Style, []string{"ID", "STATE", "STARTED", "TOOK", "COMMAND"}, rows) +
					More(c, page.NextCursor, "kantel ps "+id)
			})
			return nil
		},
	}
}

func killCommand() *cli.Command {
	return &cli.Command{
		Name:    "kill",
		Summary: "Stop a running command, and everything it started",
		Args:    commandArgs,
		Meant:   killMeant,
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			command, err := client.KillCommand(c.Ctx, c.Arg(0), c.Arg(1), api.Raw(&raw))
			if err != nil {
				return err
			}
			return killed(c, raw, command)
		},
	}
}

func filesLsCommand() *cli.Command {
	return &cli.Command{
		Name:    "files ls",
		Summary: "List a directory in a sandbox",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "path", Optional: true}},
		Flags:   []cli.Flag{cursorFlag},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			id := c.Arg(0)
			query := &api.ListFilesQuery{Cursor: StrPtr(c, "cursor")}
			if p, ok := c.Optional(1); ok {
				query.Path = &p
			}
			var raw json.RawMessage
			list, err := client.ListFiles(c.Ctx, id, query, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, list, func() string {
				return fileTable(c, list) + More(c, list.NextCursor, "kantel files ls "+id+" "+list.Path)
			})
			return nil
		},
	}
}

func filesCatCommand() *cli.Command {
	return &cli.Command{
		Name:    "files cat",
		Summary: "Print a file from a sandbox",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "path"}},
		Run: func(c *cli.Context) error {
			client, err := Client(c)
			if err != nil {
				return err
			}
			if c.JSON {
				p := c.Arg(1)
				var raw json.RawMessage
				file, err := client.ReadFile(c.Ctx, c.Arg(0), &api.ReadFileQuery{Path: &p}, api.Raw(&raw))
				if err != nil {
					return err
				}
				c.Out(cli.IndentJSON(raw, file))
				return nil
			}
			return copyRemote(c.Ctx, client, c.Arg(0), c.Arg(1), c.IO.Stdout)
		},
	}
}

func filesPutCommand() *cli.Command {
	return &cli.Command{
		Name:    "files put",
		Summary: "Copy a local file (up to 1 MiB) into a sandbox",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "local"}, {Name: "remote"}},
		Flags: []cli.Flag{{Name: "no-replace", Type: cli.Bool,
			Description: "Write it only if nothing is there: otherwise what is there stays, and this fails"}},
		Details: "A local path of - reads stdin. A binary file is sent as base64; an executable keeps its mode. kantel scp\n" +
			"copies a bigger file, and replaces what is there.\n\n" +
			"--no-replace is decided as the file is put in place, so a file made at the same moment isn't replaced\n" +
			"either. With it, a file of any size goes into a microVM. An older Kantel or host can't do it, and refuses\n" +
			"with nothing written.",
		Run: func(c *cli.Context) error {
			local := c.Arg(1)
			p := resolvePath(c.IO.Cwd, local)
			source := c.IO.Stdin
			var file *os.File
			if local != "-" {
				var err error
				if file, err = os.Open(p); err != nil {
					return err
				}
				defer file.Close()
				source = file
			}
			// One byte over is enough to tell that it is too big.
			content, err := io.ReadAll(io.LimitReader(source, maxFile+1))
			if err != nil {
				return err
			}
			keeps := c.Bool("no-replace")
			large := len(content) > maxFile
			if large && keeps {
				// A larger one is read again from its start, which a pipe can't be.
				if file == nil || !isRegular(file) {
					return cli.Fail("what is piped in is over 1 MiB, the most files put sends of it. Save it to a file, and put that")
				}
			}
			if large && !keeps {
				what, from := local, ShellQuote(local)
				if local == "-" {
					what, from = "stdin", "<file>"
				}
				return cli.Fail(what + " is over 1 MiB, the most files put sends. For a file of any size: kantel scp " + from + " " +
					ShellQuote(c.Arg(0)+":"+c.Arg(2)))
			}
			mode := ""
			if local != "-" {
				if mode, err = executableMode(p); err != nil {
					return err
				}
			}
			client, err := Client(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			var entry *api.FileEntry
			switch {
			case large:
				var info os.FileInfo
				if info, err = file.Stat(); err == nil {
					entry, err = createLargeFile(c.Ctx, client, c.Arg(0), c.Arg(2), file, info.Size(), mode, &raw)
				}
			case keeps:
				entry, err = createFile(c.Ctx, client, c.Arg(0), writeBody(c.Arg(2), content, mode), &raw)
			default:
				entry, err = client.WriteFile(c.Ctx, c.Arg(0), writeBody(c.Arg(2), content, mode), api.Raw(&raw))
			}
			var refused *api.Error
			if keeps && errors.As(err, &refused) && refused.Reason == fileExists {
				return &cli.Hinted{Err: err, Hint: "Without --no-replace, files put replaces it."}
			}
			if err != nil {
				return err
			}
			c.Emit(raw, entry, func() string {
				return "Wrote " + entry.Path + " (" + cli.Bytes(float64(entry.Size)) + ")."
			})
			return nil
		},
	}
}

// isRegular is whether f is a file on a disk, not a pipe or a device.
func isRegular(f *os.File) bool {
	info, err := f.Stat()
	return err == nil && info.Mode().IsRegular()
}

func filesGetCommand() *cli.Command {
	return &cli.Command{
		Name:    "files get",
		Summary: "Copy a file out of a sandbox",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "remote"}, {Name: "local", Optional: true}},
		Details: "The local path defaults to the file's name here; - writes it to stdout.",
		Examples: []cli.Example{
			{What: "Print a file", Line: "kantel files get web /home/user/app/out.log -"},
			{What: "Copy one here", Line: "kantel files get web /home/user/app/report.json"},
		},
		Run: interruptible(func(c *cli.Context) error {
			remote := c.Arg(1)
			local, hasLocal := c.Optional(2)
			client, err := Client(c)
			if err != nil {
				return err
			}
			if local == "-" {
				return copyRemote(c.Ctx, client, c.Arg(0), remote, c.IO.Stdout)
			}
			filePath, target, size, err := downloadToFile(c.Ctx, client, c.Arg(0), remote, false, func(filePath string) (string, error) {
				name := filePath
				if name == "" {
					name = remote
				}
				name = baseName(name)
				if !hasLocal && name == "" {
					return "", cli.Usage("give a local path to write it to")
				}
				into := local
				if !hasLocal {
					into = name
				}
				target := resolvePath(c.IO.Cwd, into)
				if isDirectory(target) {
					target = filepath.Join(target, name)
				}
				return target, nil
			}, throughLinks)
			if err != nil {
				return err
			}
			written := struct {
				Path   string `json:"path"`
				Remote string `json:"remote"`
				Size   int64  `json:"size"`
			}{target, filePath, size}
			c.Emit(nil, written, func() string {
				return "Wrote " + target + " (" + cli.Bytes(float64(size)) + ")."
			})
			return nil
		}),
	}
}

func filesRmCommand() *cli.Command {
	return &cli.Command{
		Name:    "files rm",
		Summary: "Delete a file, or with -r a directory and everything in it",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "path"}},
		Flags:   []cli.Flag{{Name: "recursive", Type: cli.Bool, Short: "r", Tried: []string{"R", "rf", "fr"}, Description: "Delete a directory and everything in it"}},
		Run: func(c *cli.Context) error {
			p := c.Arg(1)
			client, err := Client(c)
			if err != nil {
				return err
			}
			if !c.Bool("recursive") {
				// As the files API has it, app/.. is where it starts from, and .. what holds that.
				named := path.Clean(p)
				isDir := named == "." || path.Base(named) == ".."
				missing := false
				if !isDir {
					entry, err := remoteEntry(c.Ctx, client, c.Arg(0), named)
					if err != nil {
						return err
					}
					missing, isDir = entry.Kind == "", entry.Kind == api.FileEntryKindDirectory
				}
				if isDir {
					return cli.Usage(p + " is a directory: add -r to delete it and everything in it")
				}
				if missing {
					c.Emit(nil, map[string]any{"deleted": nil}, func() string { return "There was nothing at " + p + "." })
					return nil
				}
			}
			if err := client.DeleteFile(c.Ctx, c.Arg(0), &api.DeleteFileQuery{Path: &p}); err != nil {
				return err
			}
			c.Emit(nil, map[string]string{"deleted": p}, func() string { return "Deleted " + p + "." })
			return nil
		},
	}
}
