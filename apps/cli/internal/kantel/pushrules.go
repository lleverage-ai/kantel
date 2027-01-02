package kantel

// Which files push and sync send, and what they leave out or refuse.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

// walk is the files under root, relative to it, leaving out .git. Links are neither files nor directories here.
func walk(root string) ([]string, error) {
	var found []string
	var visit func(dir string) error
	visit = func(dir string) error {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		for _, e := range entries {
			if e.Name() == ".git" {
				continue
			}
			p := filepath.Join(dir, e.Name())
			switch {
			case e.IsDir():
				if err := visit(p); err != nil {
					return err
				}
			case e.Type().IsRegular():
				rel, _ := filepath.Rel(root, p)
				found = append(found, rel)
			}
		}
		return nil
	}
	if err := visit(root); err != nil {
		return nil, err
	}
	sort.Strings(found)
	return found, nil
}

// gitList is what `git ls-files` lists in root with flags, relative to it; false when it isn't in a git repository.
func gitList(root string, flags ...string) ([]string, bool) {
	run, err := runGit(root, append(append([]string{"ls-files"}, flags...), "-z"), nil, nil)
	if err != nil || run.code != 0 {
		return nil, false
	}
	names := nul(run.stdout)
	sort.Strings(names)
	return names, true
}

// gitTop is the top of the working tree root is in.
func gitTop(root string) (string, bool) {
	run, err := runGit(root, []string{"rev-parse", "--show-toplevel"}, nil, nil)
	top := strings.TrimSpace(string(run.stdout))
	if err != nil || run.code != 0 || top == "" {
		return "", false
	}
	return resolvePath(root, top), true
}

// gitTree is what push sends from a git repository.
type gitTree struct {
	// Files are the files git tracks and the new ones .gitignore doesn't leave out.
	Files []string
	// Tracked are those git tracks.
	Tracked map[string]bool
	Top     string
}

// gitFiles is root's files as git would commit them; nil outside a git repository.
func gitFiles(root string) *gitTree {
	var files, tracked []string
	var top string
	var okFiles, okTracked, okTop bool
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { defer wg.Done(); files, okFiles = gitList(root, "--cached", "--others", "--exclude-standard") }()
	go func() { defer wg.Done(); tracked, okTracked = gitList(root, "--cached") }()
	go func() { defer wg.Done(); top, okTop = gitTop(root) }()
	wg.Wait()
	if !okFiles || !okTracked || !okTop {
		return nil
	}
	set := make(map[string]bool, len(tracked))
	for _, t := range tracked {
		set[t] = true
	}
	return &gitTree{Files: files, Tracked: set, Top: top}
}

// realPath is p with its links resolved, or as it is when it doesn't exist.
func realPath(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		if abs, err := filepath.Abs(r); err == nil {
			return abs
		}
	}
	abs, _ := filepath.Abs(p)
	return abs
}

// rootContexts is the paths that lead to root, with /, which push puts before each file it classifies, so a root
// inside .cursor or named .docker counts as it would from above. Both the path as named, links and all, and where it
// resolves count. In a repository each starts at its top, named by its own name (.docker when git starts there), so
// a worktree in .claude/worktrees isn't all agent settings. The named path's top is its nearest ancestor that
// resolves to the repository's (top); with none, and outside a repository (top ""), the paths are absolute.
func rootContexts(root, top string) []string {
	named, _ := filepath.Abs(root)
	resolved := realPath(root)
	unique := func(paths ...string) []string {
		var out []string
		seen := map[string]bool{}
		for _, p := range paths {
			p = filepath.ToSlash(p)
			if !seen[p] {
				seen[p] = true
				out = append(out, p)
			}
		}
		return out
	}
	if top == "" {
		return unique(named, resolved)
	}
	realTop := realPath(top)
	fromTop := func(p, at string) string {
		rel, _ := filepath.Rel(at, p)
		return filepath.Join(filepath.Base(at), rel)
	}
	namedTop := ""
	for at := named; ; at = filepath.Dir(at) {
		if realPath(at) == realTop {
			namedTop = at
			break
		}
		if filepath.Dir(at) == at {
			break
		}
	}
	first := named
	if namedTop != "" {
		first = fromTop(named, namedTop)
	}
	return unique(first, fromTop(resolved, realTop))
}

var (
	// credentialNames are left out wherever they are in the tree, even when git tracks them.
	credentialNames = map[string]bool{".ssh": true, ".gnupg": true, ".aws": true, ".azure": true, ".kube": true, ".netrc": true, ".pypirc": true}
	// agentDirs are agents' sign-ins and settings: left out unless git tracks the file, as it does a project's shared
	// settings.
	agentDirs  = map[string]bool{".claude": true, ".codex": true, ".cursor": true}
	envFile    = regexp.MustCompile(`^\.env(\..+)?$`)
	envExample = regexp.MustCompile(`^\.env\.(example|sample|template|dist)$`)
	pathParts  = regexp.MustCompile(`[\\/]`)
)

// skipped is something push left out, and why.
type skipped struct {
	Path string `json:"path"`
	Why  string `json:"why"`
	// ByDefault is a default exclude, which --no-default-excludes sends.
	ByDefault bool `json:"byDefault,omitempty"`
}

// trackedness is whether git tracks a file: unknown outside a repository.
type trackedness int

const (
	trackedUnknown trackedness = iota
	untracked
	tracked
)

func trackedOf(isTracked bool) trackedness {
	if isTracked {
		return tracked
	}
	return untracked
}

// defaultExclude is why push leaves out file (a relative path) by default, and the part of it to name; nil to send
// it.
func defaultExclude(file string, t trackedness) *skipped {
	parts := pathParts.Split(file, -1)
	for i, part := range parts {
		// Lower case: on macOS and Windows .SSH is .ssh.
		name := strings.ToLower(part)
		p := strings.Join(parts[:i+1], "/")
		if credentialNames[name] {
			return &skipped{Path: p, Why: "credentials", ByDefault: true}
		}
		if name == ".docker" && i+1 < len(parts) && strings.ToLower(parts[i+1]) == "config.json" {
			return &skipped{Path: p + "/config.json", Why: "credentials", ByDefault: true}
		}
		if t == tracked {
			continue
		}
		// In a repository git may track some of the directory, which goes, so this names the file.
		if agentDirs[name] {
			named := file
			if t == trackedUnknown {
				named = p
			}
			return &skipped{Path: named, Why: "an agent's sign-in and settings", ByDefault: true}
		}
		// Projects commit theirs too, so a tracked one goes.
		if name == ".npmrc" {
			return &skipped{Path: p, Why: "it can hold a registry token", ByDefault: true}
		}
		if envFile.MatchString(name) && !envExample.MatchString(name) {
			return &skipped{Path: p, Why: "an environment file", ByDefault: true}
		}
	}
	return nil
}

// excludedUnder is why push leaves out rel, a path under a root that contexts lead to (rootContexts), named as it is
// under the root; nil to send it. Each context is tried in front of it, so .cursor/User/auth.json counts when the
// root is .cursor/User, and config.json when it is .docker.
func excludedUnder(contexts []string, rel string, t trackedness) *skipped {
	posixRel := filepath.ToSlash(rel)
	for _, context := range contexts {
		prefix := ""
		if context != "" {
			prefix = strings.TrimRight(context, "/") + "/"
		}
		found := defaultExclude(prefix+posixRel, t)
		if found == nil {
			continue
		}
		under := ""
		if strings.HasPrefix(found.Path, prefix) {
			under = found.Path[len(prefix):]
		}
		if under == "" {
			under = posixRel
		}
		found.Path = under
		return found
	}
	return nil
}

// within says whether p is dir or inside it; both absolute. On macOS, whose file systems ignore case by default,
// case is ignored too, so ~/.config/KANTEL is Kantel's config directory as ~/.config/kantel is.
func within(p, dir string) bool {
	if runtime.GOOS == "darwin" || runtime.GOOS == "windows" {
		p, dir = strings.ToLower(p), strings.ToLower(dir)
	}
	rel, err := filepath.Rel(dir, p)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel))
}

func sortSkipped(m map[string]skipped) []skipped {
	out := make([]skipped, 0, len(m))
	for _, s := range m {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out
}

// pushOptions say what push leaves out.
type pushOptions struct {
	// Tracked is what git tracks, in a repository; nil outside one.
	Tracked         map[string]bool
	DefaultExcludes bool
	// Keep are absolute directories whose files stay here whatever the excludes, such as Kantel's config.
	Keep []string
	// Contexts lead to the root (rootContexts).
	Contexts []string
}

// pushPlan is the files push sends from files (relative to root): not ones that resolve outside root through a link,
// nor ones in Keep, nor, with DefaultExcludes, credentials, agents' sign-ins and environment files.
func pushPlan(root string, files []string, o pushOptions) ([]string, []skipped) {
	realRoot := realPath(root)
	var keep []string
	for _, k := range o.Keep {
		keep = append(keep, realPath(k))
	}
	contexts := o.Contexts
	if contexts == nil {
		contexts = rootContexts(root, "")
	}
	exclude := func(rel string) *skipped {
		if !o.DefaultExcludes {
			return nil
		}
		t := trackedUnknown
		if o.Tracked != nil {
			t = trackedOf(o.Tracked[filepath.ToSlash(rel)])
		}
		return excludedUnder(contexts, rel, t)
	}
	var sent []string
	left := map[string]skipped{}
	for _, file := range files {
		if named := exclude(file); named != nil {
			left[named.Path] = *named
			continue
		}
		target := realPath(filepath.Join(root, file))
		if !within(target, realRoot) {
			left[file] = skipped{Path: file, Why: "a link to outside the directory"}
			continue
		}
		kept := ""
		for _, k := range keep {
			if within(target, k) {
				kept = k
				break
			}
		}
		if kept != "" {
			rel, _ := filepath.Rel(realRoot, kept)
			p := filepath.ToSlash(rel)
			if p == "." || p == "" {
				p = file
			}
			left[p] = skipped{Path: p, Why: "Kantel's config, with your API key"}
			continue
		}
		rel, _ := filepath.Rel(realRoot, target)
		if linked := exclude(rel); linked != nil {
			left[file] = skipped{Path: file, Why: "a link to " + linked.Path + ", " + linked.Why, ByDefault: true}
			continue
		}
		sent = append(sent, file)
	}
	return sent, sortSkipped(left)
}

// pushRoot is what checkPushRoot needs to know.
type pushRoot struct {
	Home, ConfigDir string
	AllowHome       bool
	DefaultExcludes bool
	InRepository    bool
	// Verb is the command, for its messages: push (the default) or sync.
	Verb string
}

// checkPushRoot refuses to push root when it is in Kantel's config directory; when it is in a directory push leaves
// out, such as .ssh (or .claude outside a repository), unless DefaultExcludes is off; and when it is the home
// directory or holds it or Kantel's config directory, unless AllowHome. With it, it answers the config directory for
// push to leave out.
func checkPushRoot(root string, o pushRoot) (string, error) {
	verb := o.Verb
	if verb == "" {
		verb = "push"
	}
	what := "repository"
	if verb == "push" {
		what = "directory"
	}
	realRoot, home, configDir := realPath(root), realPath(o.Home), realPath(o.ConfigDir)
	if within(realRoot, configDir) {
		return "", cli.Fail(fmt.Sprintf("%s is in Kantel's config directory, %s, which holds your API key", root, configDir))
	}
	if o.DefaultExcludes {
		named, _ := filepath.Abs(root)
		paths := []string{named}
		if realRoot != named {
			paths = append(paths, realRoot)
		}
		for _, p := range paths {
			// In a repository only credentials count: Claude Code keeps worktrees in .claude/worktrees.
			t := trackedUnknown
			if o.InRepository {
				t = tracked
			}
			found := defaultExclude(filepath.ToSlash(p), t)
			if found == nil {
				continue
			}
			where := "is in " + found.Path + ", which is"
			if found.Path == filepath.ToSlash(p) {
				where = "is"
			}
			return "", cli.Fail(fmt.Sprintf("%s %s one %s leaves out (%s): add --no-default-excludes if you mean it", root, where, verb, found.Why))
		}
	}
	if !o.AllowHome && within(home, realRoot) {
		which := "holds your home directory, " + home
		if realRoot == home {
			which = "is your home directory"
		}
		return "", cli.Fail(fmt.Sprintf("%s %s: %s a project %s, or add --allow-home if you mean it", root, which, verb, what))
	}
	if !within(configDir, realRoot) {
		return "", nil
	}
	if !o.AllowHome {
		return "", cli.Fail(fmt.Sprintf("%s holds Kantel's config directory, %s, with your API key: %s a %s that doesn't, "+
			"or add --allow-home to %s the rest", root, configDir, verb, what, verb))
	}
	return configDir, nil
}

// gitRun is what one git ran to.
type gitRun struct {
	code   int
	stdout []byte
	stderr string
}

// runGit runs git in cwd, with env added and input on its stdin; an error only when git couldn't run.
func runGit(cwd string, args []string, env []string, input *string) (gitRun, error) {
	return runGitUntil(context.Background(), cwd, args, env, input)
}

// runGitUntil is runGit, which ends git and answers ctx's error once ctx is cancelled.
func runGitUntil(ctx context.Context, cwd string, args []string, env []string, input *string) (gitRun, error) {
	cmd := exec.CommandContext(ctx, "git", args...)
	// What git itself started, such as a filter, may still hold its output open.
	cmd.WaitDelay = time.Second
	cmd.Dir = cwd
	cmd.Env = append(os.Environ(), env...)
	if input != nil {
		cmd.Stdin = strings.NewReader(*input)
	}
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	err := cmd.Run()
	run := gitRun{stdout: stdout.Bytes(), stderr: strings.TrimSpace(stderr.String())}
	var exit *exec.ExitError
	switch {
	case ctx.Err() != nil:
		return run, ctx.Err()
	case err == nil:
	case errors.As(err, &exit):
		run.code = exit.ExitCode()
		if run.code < 0 {
			run.code = 1
		}
	default:
		return run, err
	}
	return run, nil
}

// nul is git's -z output as its names.
func nul(out []byte) []string {
	var names []string
	for _, name := range strings.Split(string(out), "\x00") {
		if name != "" {
			names = append(names, name)
		}
	}
	return names
}
