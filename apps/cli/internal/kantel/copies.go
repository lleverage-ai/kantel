package kantel

// kantel scp, push and sync: what each takes and says. The copying itself is transfer.go's and sync.go's.

import (
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// noteSkipped names on stderr what push or sync left out, and how to send it.
func noteSkipped(c *cli.Context, left []skipped) {
	byDefault := false
	for _, s := range left {
		c.Note("kantel: left out " + s.Path + " (" + s.Why + ")")
		byDefault = byDefault || s.ByDefault
	}
	if byDefault && !c.JSON {
		c.Note("kantel: --no-default-excludes sends credentials, sign-ins and .env files too")
	}
}

// logPath names a copied file on stderr, unless --json.
func logPath(c *cli.Context) func(string) {
	return func(p string) {
		if !c.JSON {
			c.Note(p)
		}
	}
}

func scpCommand() *cli.Command {
	return &cli.Command{
		Name:    "scp",
		Summary: "Copy files to or from a sandbox: <sandbox>:<path> names a path in it",
		Args:    []cli.Arg{{Name: "from"}, {Name: "to"}},
		Flags:   []cli.Flag{{Name: "recursive", Type: cli.Bool, Short: "r", Description: "Copy a directory and everything in it"}},
		Details: "  kantel scp ./report.txt sbx_123:/home/user/      upload a file into a directory\n" +
			"  kantel scp sbx_123:out.zip .                      download one (relative paths are under a microVM's /home/user, an isolate's /workspace)\n" +
			"  kantel scp -r ./site sbx_123:/srv/site            upload a directory\n" +
			"It goes through Kantel's files API, so it works on isolates too, and copies files of any size. A directory\n" +
			"goes to a microVM as one gzipped tar, and the small files of one come back as one; to and from an isolate, and\n" +
			"for a few small files to a microVM, they go one by one, and those already copied stay if it fails part way.\n" +
			"Links in a directory aren't copied.",
		Examples: []cli.Example{
			{What: "A file into a sandbox", Line: "kantel scp ./data.csv sbx_4kq9x2mt:/home/user/"},
			{What: "A directory out of one", Line: "kantel scp -r sbx_4kq9x2mt:/home/user/app/dist ./dist"},
		},
		Run: interruptible(runScp),
	}
}

func runScp(c *cli.Context) error {
	from, to := c.Arg(0), c.Arg(1)
	source, fromSandbox := parseRemote(from)
	target, toSandbox := parseRemote(to)
	if fromSandbox == toSandbox {
		return cli.Usage("name the sandbox on one side, and only one: kantel scp ./file sbx_123:/home/user/")
	}
	for _, spec := range []*remoteSpec{&source, &target} {
		if spec.SandboxID == "" {
			continue
		}
		ids, err := sandboxIDs(c, []string{spec.SandboxID})
		if err != nil {
			return err
		}
		spec.SandboxID = ids[0]
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	recursive := c.Bool("recursive")
	if toSandbox {
		// Uploading.
		local := resolvePath(c.IO.Cwd, from)
		name := baseName(local)
		into := remotePath(target.Path)
		intoDirectory := into == "" || strings.HasSuffix(into, "/")
		if !intoDirectory {
			if intoDirectory, err = remoteIsDirectory(c.Ctx, client, target.SandboxID, into); err != nil {
				return err
			}
		}
		remote := into
		if intoDirectory {
			remote = remoteJoin(into, name)
		}
		if isDirectory(local) {
			if !recursive {
				return cli.Usage(from + " is a directory: add -r to copy it")
			}
			files, err := walk(local)
			if err != nil {
				return err
			}
			done, where, err := uploadTreeTo(c, client, target.SandboxID, local, files, remote, logPath(c))
			if err != nil {
				return err
			}
			c.Emit(nil, copiedTo{done, where}, func() string {
				return fmt.Sprintf("Copied %s (%s) to %s.", fileCount(done.Files), cli.Bytes(float64(done.Bytes)), where)
			})
			return nil
		}
		size, err := uploadFile(c.Ctx, client, target.SandboxID, local, remote)
		if err != nil {
			return err
		}
		c.Emit(nil, copiedTo{copied{1, size}, remote}, func() string {
			return fmt.Sprintf("Copied %s (%s) to %s.", from, cli.Bytes(float64(size)), remote)
		})
		return nil
	}
	// Downloading.
	remote := remotePath(source.Path)
	local := resolvePath(c.IO.Cwd, to)
	name := path.Base(strings.TrimRight(remote, "/"))
	if name == "." || name == "/" || name == "" {
		name = "home"
	}
	here := local
	if isDirectory(local) {
		here = filepath.Join(local, name)
	}
	there, err := remoteEntry(c.Ctx, client, source.SandboxID, remote)
	if err != nil {
		return err
	}
	if there.Kind == api.FileEntryKindDirectory {
		if !recursive {
			return cli.Usage(from + " is a directory: add -r to copy it")
		}
		done, err := downloadTree(c.Ctx, client, source.SandboxID, remote, here, logPath(c), c.Note)
		if err != nil {
			return err
		}
		c.Emit(nil, copiedTo{done, here}, func() string {
			return fmt.Sprintf("Copied %s (%s) to %s.", fileCount(done.Files), cli.Bytes(float64(done.Bytes)), here)
		})
		return nil
	}
	_, _, size, err := downloadToFile(c.Ctx, client, source.SandboxID, remote, there.Size > maxFile, func(string) (string, error) {
		if err := os.MkdirAll(filepath.Dir(here), 0o777); err != nil {
			return "", err
		}
		return here, nil
	}, throughLinks)
	if err != nil {
		return err
	}
	c.Emit(nil, copiedTo{copied{1, size}, here}, func() string {
		return fmt.Sprintf("Copied %s (%s) to %s.", from, cli.Bytes(float64(size)), here)
	})
	return nil
}

// copiedTo is what scp copied, and where.
type copiedTo struct {
	copied
	To string `json:"to"`
}

var (
	allowHomeFlag = func(what string) cli.Flag {
		return cli.Flag{Name: "allow-home", Type: cli.Bool, Description: what}
	}
	noDefaultExcludesFlag = func(what string) cli.Flag {
		return cli.Flag{Name: "no-default-excludes", Type: cli.Bool, Description: what}
	}
)

func pushCommand() *cli.Command {
	return &cli.Command{
		Name:    "push",
		Summary: "Copy a local directory into a sandbox (in git, the files git would commit)",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "dir", Optional: true}},
		Flags: []cli.Flag{
			{Name: "to", Type: cli.String, Value: "<path>", Description: "Where in the sandbox (default <dir name>, under a microVM's /home/user or an isolate's /workspace)"},
			allowHomeFlag("Push your home directory, or one holding it, leaving Kantel's config out"),
			noDefaultExcludesFlag("Send credentials, agents' sign-ins and .env files too"),
		},
		Details: "In a git repository it sends the files git tracks and the new ones .gitignore doesn't leave out, so\n" +
			"node_modules, build output and .git stay here. Elsewhere it sends everything but .git. Files already\n" +
			"there are replaced; files you deleted here stay there. Executable bits are kept.\n" +
			"Into a microVM it goes as one gzipped tar, unpacked aside before any of it is put in place, so one that\n" +
			"doesn't all arrive changes nothing there. Up to 6 files, of at most 1 MiB together, go one by one\n" +
			"instead, as does anything into an isolate or where the sandbox can't unpack it: if that fails part way, the\n" +
			"files already sent stay.\n" +
			"It leaves out, at any depth, .ssh, .gnupg, .aws, .azure, .kube, .netrc, .pypirc and .docker/config.json,\n" +
			"and, unless git tracks them, .claude, .codex, .cursor, .npmrc and .env files (not .env.example),\n" +
			"naming each on stderr; --no-default-excludes sends them. Links to outside the directory stay here.\n" +
			"It refuses your home directory, or a directory holding it or Kantel's config, without --allow-home,\n" +
			"and a directory inside one it leaves out, such as ~/.ssh, without --no-default-excludes.",
		Examples: []cli.Example{
			{What: "This repository's files (what git would commit), to /home/user/<its name>", Line: "kantel push sbx_4kq9x2mt ."},
			{What: "Somewhere else in the sandbox", Line: "kantel push sbx_4kq9x2mt ./web --to /srv/web"},
		},
		Run: interruptible(runPush),
	}
}

func runPush(c *cli.Context) error {
	dir, ok := c.Optional(1)
	if !ok {
		dir = "."
	}
	root := resolvePath(c.IO.Cwd, dir)
	if !isDirectory(root) {
		return cli.Usage(root + " isn't a directory: use kantel scp for a file")
	}
	git := gitFiles(root)
	defaultExcludes := !c.Bool("no-default-excludes")
	config, err := checkPushRoot(root, pushRoot{
		Home: c.IO.Home, ConfigDir: c.IO.ConfigDir, AllowHome: c.Bool("allow-home"),
		DefaultExcludes: defaultExcludes, InRepository: git != nil,
	})
	if err != nil {
		return err
	}
	o := pushOptions{DefaultExcludes: defaultExcludes}
	var files []string
	top := ""
	if git != nil {
		files, o.Tracked, top = git.Files, git.Tracked, git.Top
	} else if files, err = walk(root); err != nil {
		return err
	}
	if config != "" {
		o.Keep = []string{config}
	}
	o.Contexts = rootContexts(root, top)
	sent, left := pushPlan(root, files, o)
	noteSkipped(c, left)
	to, ok := c.Str("to")
	if !ok {
		to = baseName(root)
	}
	target := remotePath(to)
	client, err := Client(c)
	if err != nil {
		return err
	}
	done, where, err := uploadTreeTo(c, client, c.Arg(0), root, sent, target, logPath(c))
	if err != nil {
		return err
	}
	c.Emit(nil, struct {
		copied
		To      string    `json:"to"`
		Skipped []skipped `json:"skipped"`
	}{done, where, left}, func() string {
		return fmt.Sprintf("Pushed %s (%s) to %s.", fileCount(done.Files), cli.Bytes(float64(done.Bytes)), where)
	})
	return nil
}

func syncCommand() *cli.Command {
	return &cli.Command{
		Name:    "sync",
		Summary: "Bring a git checkout in a microVM to this working tree, sending only a patch",
		Args:    []cli.Arg{{Name: "sandbox"}, {Name: "dir", Optional: true}},
		Flags: []cli.Flag{
			// The one way sync works, which once had to be asked for.
			{Name: "git", Type: cli.Bool, Hidden: true, Description: "As a git patch against the checkout's base commit"},
			{Name: "to", Type: cli.String, Value: "<path>", Description: "The checkout in the sandbox (default /home/user/<repository's directory name>)"},
			{Name: "base", Type: cli.String, Value: "<commit>", Description: "Diff against this commit, not the one the sandbox records"},
			allowHomeFlag("Sync a repository that is your home directory, or holds it, leaving Kantel's config out"),
			noDefaultExcludesFlag("Send changed credentials, agents' sign-ins and .env files too"),
		},
		Details: "For a sandbox that already has a clone of this repository, such as one made from a snapshot with its\n" +
			"dependencies installed: only the difference from the clone's base commit goes over, where kantel push\n" +
			"sends every file. The base is --base, else the checkout's .kantel-base-sha, else the git.base label on\n" +
			"the snapshot the sandbox was made from, else the checkout's HEAD; your repository must have it too.\n" +
			"Here, in a copy of your index (yours isn't touched), it stages your tracked changes and the new files\n" +
			".gitignore doesn't leave out, and diffs that tree against the base, binary files and all. There, it\n" +
			"runs git clean -fd, which keeps ignored files such as node_modules, and git reset --hard <base>, applies\n" +
			"the patch with git apply --index and checks that git write-tree names the same tree on both sides.\n" +
			"Anything else in the checkout (commits, changes, new files) is lost. A changed or new file push would\n" +
			"leave out (credentials; untracked .claude, .codex, .cursor, .npmrc and .env files) stays at the base's\n" +
			"version, named on stderr; --no-default-excludes sends it. It refuses a repository as push refuses a\n" +
			"directory (in Kantel's config, in .ssh and the like, or your home without --allow-home), and never sends\n" +
			"Kantel's config. The whole repository goes, whichever of its directories you name. Submodules' and Git\n" +
			"LFS files' contents don't.",
		Examples: []cli.Example{
			{What: "Bring the sandbox's clone to this working tree, sending only a patch", Line: "kantel sync sbx_4kq9x2mt"},
		},
		Run: runSync,
	}
}

func runSync(c *cli.Context) error {
	named, ok := c.Optional(1)
	if !ok {
		named = "."
	}
	dir := resolvePath(c.IO.Cwd, named)
	if !isDirectory(dir) {
		return cli.Usage(dir + " isn't a directory")
	}
	top, err := repositoryTop(dir)
	if err != nil {
		return err
	}
	defaultExcludes := !c.Bool("no-default-excludes")
	// The whole repository goes, so push's checks apply to its top: not in Kantel's config or .ssh, not the home
	// without --allow-home, and Kantel's config, where the repository holds it, always left out.
	config, err := checkPushRoot(top, pushRoot{
		Home: c.IO.Home, ConfigDir: c.IO.ConfigDir, AllowHome: c.Bool("allow-home"),
		DefaultExcludes: defaultExcludes, InRepository: true, Verb: "sync",
	})
	if err != nil {
		return err
	}
	o := syncOptions{Top: top, Base: c.StrOr("base", ""), DefaultExcludes: defaultExcludes, Contexts: rootContexts(top, top)}
	if to, ok := c.Str("to"); ok {
		o.To = checkoutPath(to)
	} else {
		o.To = defaultCheckout(top)
	}
	if config != "" {
		o.Keep = []string{config}
	}
	client, err := Client(c)
	if err != nil {
		return err
	}
	sandboxID := c.Arg(0)
	s, err := syncGit(c.Ctx, client, sandboxID, o)
	if err != nil {
		return err
	}
	noteSkipped(c, s.Skipped)
	c.Emit(nil, s, func() string {
		from := map[baseSource]string{baseFromFlag: "--base", baseFromFile: ".kantel-base-sha", baseFromLabel: "its snapshot's git.base", baseFromHead: "HEAD"}
		patch := "no changes"
		if s.Files > 0 {
			patch = fmt.Sprintf("%s changed: a %s patch, %s sent", fileCount(s.Files), cli.Bytes(float64(s.PatchBytes)), cli.Bytes(float64(s.SentBytes)))
		}
		return fmt.Sprintf("Synced %s in %s (%s) on %s (%s) in %s. Both trees are %s.",
			s.Path, sandboxID, patch, short(s.Base), from[s.BaseSource], cli.Tenths(float64(s.Timings.TotalMs)/1000), short(s.Tree))
	})
	return nil
}
