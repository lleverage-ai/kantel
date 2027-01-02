package kantel

// Which domains a request may go to: a protected variable's bindings (--bind) and egress grants, read from what is typed, and
// as text.

import (
	"fmt"
	"regexp"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

var httpMethods = []string{"GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "CONNECT"}

const hostLabel = `[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?`

// hostPattern is `api.github.com`, or `*.example.com` for the names under it.
var hostPattern = regexp.MustCompile(`^(\*\.)?(` + hostLabel + `\.)*` + hostLabel + `$`)

func unique(items []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, item := range items {
		if !seen[item] {
			seen[item] = true
			out = append(out, item)
		}
	}
	return out
}

func isHTTPMethod(word string) bool {
	for _, m := range httpMethods {
		if m == word {
			return true
		}
	}
	return false
}

// hostName is a website's host as Kantel takes it, in lower case: it refuses a URL, a port and anything that isn't a name. People
// read it as a domain, as a host is a machine that runs sandboxes.
func hostName(text, what string) (string, error) {
	if strings.Contains(text, "://") {
		return "", cli.Usage(fmt.Sprintf(`give %s as a domain, not a URL: drop the scheme from "%s"`, what, text))
	}
	host := strings.ToLower(text)
	if strings.Contains(host, ":") {
		return "", cli.Usage(fmt.Sprintf(`give %s with no port, not "%s"`, what, text))
	}
	if !hostPattern.MatchString(host) {
		return "", cli.Usage(fmt.Sprintf(`"%s" isn't a domain, such as api.github.com or *.example.com`, text))
	}
	return host, nil
}

// parseBinding is one --bind: `<domain>[/path-prefix][:METHOD,METHOD]`, such as `api.github.com`,
// `api.github.com/repos/:GET` or `api.openai.com/v1/:POST,GET`. A path prefix of / is every path. A colon followed by
// anything other than HTTP methods stays part of the path, as in /v1/models/m:generate.
func parseBinding(text string) (api.DestinationBinding, error) {
	trimmed := strings.TrimSpace(text)
	if strings.Contains(trimmed, "://") {
		return api.DestinationBinding{}, cli.Usage(`--bind takes a domain, not a URL: drop the scheme from "` + text + `"`)
	}
	rest := trimmed
	var methods []string
	if colon := strings.LastIndex(rest, ":"); colon != -1 {
		words := strings.Split(rest[colon+1:], ",")
		all := true
		for i, w := range words {
			words[i] = strings.ToUpper(strings.TrimSpace(w))
			if !isHTTPMethod(words[i]) {
				all = false
			}
		}
		if all {
			methods = unique(words)
			rest = rest[:colon]
		}
	}
	hostPart, pathPart, hasPath := strings.Cut(rest, "/")
	host, err := hostName(hostPart, "--bind's domain")
	if err != nil {
		return api.DestinationBinding{}, err
	}
	b := api.DestinationBinding{Host: host, Methods: methods}
	if hasPath {
		p := "/" + pathPart
		if strings.ContainsAny(p, "?#") {
			return api.DestinationBinding{}, cli.Usage(`--bind takes a path prefix with no query or fragment, not "` + text + `"`)
		}
		if p != "/" {
			b.PathPrefixes = []string{p}
		}
	}
	return b, nil
}

// mergeBindings is --binds for the same host and methods as one binding with all their path prefixes; one with no
// prefix (every path) stays so.
func mergeBindings(bindings []api.DestinationBinding) []api.DestinationBinding {
	keyOf := func(b api.DestinationBinding) string {
		methods := append([]string(nil), b.Methods...)
		sortStrings(methods)
		return b.Host + " " + strings.Join(methods, ",")
	}
	var merged []api.DestinationBinding
	for _, b := range bindings {
		index := -1
		for i, m := range merged {
			if keyOf(m) == keyOf(b) {
				index = i
			}
		}
		if index == -1 {
			merged = append(merged, b)
			continue
		}
		existing := merged[index]
		var prefixes []string
		if existing.PathPrefixes != nil && b.PathPrefixes != nil {
			prefixes = unique(append(append([]string{}, existing.PathPrefixes...), b.PathPrefixes...))
		}
		merged[index] = api.DestinationBinding{Host: existing.Host, PathPrefixes: prefixes, Methods: existing.Methods}
	}
	return merged
}

// bindingTexts is a binding as --bind takes it: one per path prefix, such as `api.openai.com/v1/:POST,GET`.
func bindingTexts(b api.DestinationBinding) []string {
	methods := ""
	if len(b.Methods) > 0 {
		methods = ":" + strings.Join(b.Methods, ",")
	}
	prefixes := b.PathPrefixes
	if len(prefixes) == 0 {
		prefixes = []string{""}
	}
	out := make([]string, len(prefixes))
	for i, p := range prefixes {
		out[i] = b.Host + p + methods
	}
	return out
}

func bindingsText(bindings []api.DestinationBinding) string {
	var all []string
	for _, b := range bindings {
		all = append(all, bindingTexts(b)...)
	}
	return strings.Join(all, ", ")
}

var methodWord = regexp.MustCompile(`^[A-Z]+$`)

// parseGrant is a grant from the command line: `allow|deny <domain>`, --method and --path.
func parseGrant(action, hostText string, methodTexts, pathTexts []string) (api.EgressGrantInput, error) {
	if action != "allow" && action != "deny" {
		return api.EgressGrantInput{}, cli.Usage(`a grant is allow or deny, not "` + action + `"`)
	}
	host := "*"
	if hostText != "*" {
		h, err := hostName(hostText, "the grant's domain")
		if err != nil {
			return api.EgressGrantInput{}, err
		}
		host = h
	}
	var methods []string
	for _, m := range methodTexts {
		upper := strings.ToUpper(strings.TrimSpace(m))
		if !methodWord.MatchString(upper) {
			return api.EgressGrantInput{}, cli.Usage(`--method takes an HTTP method, such as GET, not "` + m + `"`)
		}
		methods = append(methods, upper)
	}
	for _, p := range pathTexts {
		if !strings.HasPrefix(p, "/") {
			return api.EgressGrantInput{}, cli.Usage(`--path takes a path starting with /, not "` + p + `"`)
		}
	}
	return api.EgressGrantInput{Action: api.EgressGrantInputAction(action), Host: host, Methods: unique(methods), Paths: unique(pathTexts)}, nil
}

// grantText is a grant as the egress log's rule names it, such as `deny DELETE api.github.com /repos/*`.
func grantText(action, host string, methods, paths []string) string {
	parts := []string{action}
	if len(methods) > 0 {
		parts = append(parts, strings.Join(methods, ","))
	}
	parts = append(parts, host)
	parts = append(parts, paths...)
	return strings.Join(parts, " ")
}

func grantInputText(g api.EgressGrantInput) string {
	return grantText(string(g.Action), g.Host, g.Methods, g.Paths)
}

func grantRule(g api.EgressGrant) string {
	return grantText(string(g.Action), g.Host, g.Methods, g.Paths)
}

// grantInput is a grant as read, to send back as it is.
func grantInput(g api.EgressGrant) api.EgressGrantInput {
	id := g.ID
	return api.EgressGrantInput{ID: &id, Action: api.EgressGrantInputAction(g.Action), Host: g.Host, Methods: g.Methods, Paths: g.Paths}
}

func grantInputs(grants []api.EgressGrant) []api.EgressGrantInput {
	out := make([]api.EgressGrantInput, len(grants))
	for i, g := range grants {
		out[i] = grantInput(g)
	}
	return out
}

// grantFlags are the flags env grant and grant share.
var grantFlags = []cli.Flag{
	{Name: "method", Type: cli.String, Multiple: true, Value: "<METHOD>", Description: "Only requests with this method, such as DELETE; repeat it"},
	{Name: "path", Type: cli.String, Multiple: true, Value: "<pattern>", Description: "Only these paths: * is one segment, ** the rest; repeat it"},
}

const grantDetails = "These rules apply on top of the account's policy (kantel egress policy): the environment's, then the sandbox's own,\n" +
	"and deny wins.\n" +
	"One with --method or --path has the egress proxy open that domain's HTTPS to read each request.\n" +
	"Quote a pattern so your shell leaves its * alone:"

// addedGrantID is where a new grant went: ` (id)` of the grant in after whose ID wasn't in before.
func addedGrantID(before, after []api.EgressGrant) string {
	known := map[string]bool{}
	for _, g := range before {
		known[g.ID] = true
	}
	for _, g := range after {
		if !known[g.ID] {
			return " (" + g.ID + ")"
		}
	}
	return ""
}

// withoutGrant is the other grants: all but id, or a failure when there is none with that ID.
func withoutGrant(grants []api.EgressGrant, id, where string) ([]api.EgressGrantInput, error) {
	kept := []api.EgressGrantInput{}
	for _, g := range grants {
		if g.ID != id {
			kept = append(kept, grantInput(g))
		}
	}
	if len(kept) == len(grants) {
		return nil, cli.Fail(where + " has no grant " + id)
	}
	return kept, nil
}
