package kantel

// kantel egress policy: what every sandbox in an account may reach, as the console's Egress page has it, and its lists of
// allowed and denied domains.

import (
	"encoding/json"
	"net/url"
	"slices"
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
	"github.com/lleverage-ai/kantel/apps/cli/internal/cli"
)

func egressPolicyCommand() *cli.Command {
	return &cli.Command{
		Name: "egress policy", Summary: "What every sandbox in the account may reach, and the domains it allows and denies",
		Details: "It is the console's Egress page: anything, only the allowed domains, or nothing. Deny wins. An environment's and a\n" +
			"sandbox's own rules apply on top (kantel env show <env>, kantel egress <sandbox>). kantel egress policy set chooses\n" +
			"between the three. To send requests on through a proxy of your own, use that page: this prints its address.",
		Examples: []cli.Example{
			{What: "What sandboxes may reach", Line: "kantel egress policy"},
			{What: "Let them all reach PyPI", Line: "kantel egress policy allow pypi.org files.pythonhosted.org"},
		},
		Run: func(c *cli.Context) error {
			client, account, err := clientAndAccount(c)
			if err != nil {
				return err
			}
			var raw json.RawMessage
			policy, err := client.GetProxySettings(c.Ctx, &api.GetProxySettingsQuery{Account: account}, api.Raw(&raw))
			if err != nil {
				return err
			}
			c.Emit(raw, policy, func() string {
				reach := mayReach(policy)
				if !policy.Enabled {
					reach = "anything: the proxy is off, so the rules here don't apply"
				}
				upstream := ""
				if policy.Upstream != nil {
					upstream = policy.Upstream.URL
				}
				return cli.Fields(c.Style, []cli.Field{
					{"may reach", reach},
					{"allowed", strings.Join(policy.Allow, ", ")},
					{"denied", strings.Join(policy.Deny, ", ")},
					{"upstream proxy", upstream},
					{"change it at", egressPage(client, policy)},
				})
			})
			return nil
		},
	}
}

// egressPage is the address of the console's Egress page, which a gateway serves beside its API, for the policy's own
// account: without it the console shows the one it was last used in.
func egressPage(client *api.Client, policy *api.ProxySettings) string {
	return cli.Origin(client.BaseURL) + "/egress?account=" + url.QueryEscape(policy.AccountID)
}

// mayReach is the policy in the console's words: a default of deny with nothing allowed is nothing.
func mayReach(policy *api.ProxySettings) string {
	switch {
	case policy.DefaultAction == api.ProxySettingsDefaultActionAllow:
		return "anything"
	case len(policy.Allow) > 0:
		return "allowed domains"
	}
	return "nothing"
}

// What egress policy set takes: the console's Anything, Allowed domains and Nothing.
const (
	reachAnything = "anything"
	reachAllowed  = "allowed"
	reachNothing  = "nothing"
)

func egressSetCommand() *cli.Command {
	return &cli.Command{
		Name: "egress policy set", Summary: "Choose what every sandbox in the account may reach: anything, only the allowed domains, or nothing",
		Args: []cli.Arg{{Name: reachAnything + "|" + reachAllowed + "|" + reachNothing}},
		Details: "allowed needs a domain on the list first: kantel egress policy allow. nothing takes every domain off that list,\n" +
			"and prints the command that puts them back. Denied domains stay denied, and an environment's and a sandbox's own\n" +
			"rules still apply. Choosing allowed or nothing turns the proxy on, which enforces them. Running sandboxes have\n" +
			"the change within seconds.",
		Examples: []cli.Example{
			{What: "Only the domains on the allowed list", Line: "kantel egress policy set allowed"},
			{What: "No domain but those an environment's or a sandbox's rule allows", Line: "kantel egress policy set nothing"},
		},
		Run: setEgressPolicy,
	}
}

func setEgressPolicy(c *cli.Context) error {
	reach, err := Choice(c.Arg(0), "what sandboxes may reach", reachAnything, reachAllowed, reachNothing)
	if err != nil {
		return err
	}
	client, account, err := clientAndAccount(c)
	if err != nil {
		return err
	}
	var raw json.RawMessage
	var turnedOn bool
	var removed []string
	policy, err := editAsRead(func() (*api.ProxySettings, error) {
		read, err := client.GetProxySettings(c.Ctx, &api.GetProxySettingsQuery{Account: account}, api.Raw(&raw))
		if err != nil {
			return nil, err
		}
		allow := append([]string{}, read.Allow...)
		turnedOn, removed = !read.Enabled && reach != reachAnything, nil
		action := api.ProxySettingsDefaultActionDeny
		switch reach {
		case reachAnything:
			action = api.ProxySettingsDefaultActionAllow
		case reachAllowed:
			// Kantel takes an empty list of them for nothing, which wasn't asked for.
			if len(allow) == 0 {
				return nil, &cli.Error{Message: "no domain is allowed yet, so sandboxes could reach nothing", Code: "failed", Exit: cli.ExitFailed,
					Hint: "Allow one first: kantel egress policy allow <domain>. If nothing is what you want: kantel egress policy set nothing"}
			}
		case reachNothing:
			removed, allow = allow, []string{}
		}
		if read.DefaultAction == action && !turnedOn && len(removed) == 0 {
			return read, nil
		}
		body := withLists(read, account, allow, append([]string{}, read.Deny...))
		body.DefaultAction = api.Ptr(api.PutProxySettingsBodyDefaultAction(action))
		body.Enabled = read.Enabled || turnedOn
		return client.PutProxySettings(c.Ctx, body, api.Raw(&raw))
	})
	if err != nil {
		return err
	}
	c.Emit(raw, policy, func() string {
		text := "Sandboxes may reach " + mayReach(policy) + "."
		if turnedOn {
			text += " The proxy was off, and is on now."
		}
		return text
	})
	if !c.JSON && len(removed) > 0 {
		const allow = "kantel egress policy allow"
		c.Note("No longer on the list of allowed domains: " + strings.Join(removed, ", ") + ". To put them back: " +
			commandFor(allow, removed, accountFlag(c)...))
	}
	return nil
}

// accountFlag is --account as it was given, for a command to run after this one.
func accountFlag(c *cli.Context) []string {
	if account, ok := c.Str("account"); ok {
		return []string{"--account", ShellQuote(account)}
	}
	return nil
}

// egressListCommand is egress policy allow and deny, alike but for the list.
func egressListCommand(action string) *cli.Command {
	command := &cli.Command{
		Name: "egress policy " + action, Summary: "Let every sandbox in the account reach a domain, or take it off the allowed ones",
		Args:  []cli.Arg{{Name: "domain", Variadic: true}},
		Flags: []cli.Flag{{Name: "remove", Type: cli.Bool, Description: "Take it off the list instead"}},
		Details: "*.example.com is every subdomain, and not example.com itself. Running sandboxes have the change within seconds. For\n" +
			"one environment's sandboxes or for one, or for some methods or paths: kantel env grant, kantel grant.",
		Examples: []cli.Example{{What: "Let them all reach GitHub", Line: "kantel egress policy allow github.com '*.github.com'"}},
		Run:      func(c *cli.Context) error { return editEgressList(c, action) },
	}
	if action == "deny" {
		command.Summary = "Refuse every sandbox in the account a domain, or take it off the denied ones"
		command.Examples = []cli.Example{{What: "Refuse them all a domain, whatever else allows it", Line: "kantel egress policy deny example.com"}}
	}
	return command
}

func clientAndAccount(c *cli.Context) (*api.Client, *string, error) {
	client, err := Client(c)
	if err != nil {
		return nil, nil, err
	}
	account, err := AccountPtr(c)
	return client, account, err
}

func editEgressList(c *cli.Context, action string) error {
	var domains []string
	for _, arg := range c.Args {
		domain, err := hostName(arg, "the domain")
		if err != nil {
			return err
		}
		domains = append(domains, domain)
	}
	domains = unique(domains)
	client, account, err := clientAndAccount(c)
	if err != nil {
		return err
	}
	remove := c.Bool("remove")
	var raw json.RawMessage
	changed := false
	policy, err := editAsRead(func() (*api.ProxySettings, error) {
		read, err := client.GetProxySettings(c.Ctx, &api.GetProxySettingsQuery{Account: account}, api.Raw(&raw))
		if err != nil {
			return nil, err
		}
		allow, deny := append([]string{}, read.Allow...), append([]string{}, read.Deny...)
		list := &allow
		if action == "deny" {
			list = &deny
		}
		before := len(*list)
		for _, domain := range domains {
			same := func(listed string) bool { return strings.EqualFold(strings.TrimSpace(listed), domain) }
			if remove {
				*list = slices.DeleteFunc(*list, same)
			} else if !slices.ContainsFunc(*list, same) {
				*list = append(*list, domain)
			}
		}
		if changed = len(*list) != before; !changed {
			return read, nil
		}
		return client.PutProxySettings(c.Ctx, withLists(read, account, allow, deny), api.Raw(&raw))
	})
	if err != nil {
		return err
	}
	c.Emit(raw, policy, func() string {
		text := listChangeText(action, domains, remove, changed)
		if policy.Enabled {
			text += "\nSandboxes may reach " + mayReach(policy) + "."
		}
		return text
	})
	if !c.JSON {
		for _, note := range listNotes(policy, egressPage(client, policy), action, domains, remove) {
			c.Note(note)
		}
	}
	return nil
}

// withLists is the write of read with other lists: all else as it was, as a write replaces everything, and refused if the
// settings have changed since. An upstream given without its headers keeps those it has.
func withLists(read *api.ProxySettings, account *string, allow, deny []string) api.PutProxySettingsBody {
	body := api.PutProxySettingsBody{Account: account, Enabled: read.Enabled, Allow: allow, Deny: deny, Attribution: &read.Attribution,
		DefaultAction: api.Ptr(api.PutProxySettingsBodyDefaultAction(read.DefaultAction)),
		Expected: &api.ProxySettingsExpected{Enabled: read.Enabled, Allow: append([]string{}, read.Allow...), Deny: append([]string{}, read.Deny...),
			Attribution: read.Attribution, DefaultAction: api.ProxySettingsExpectedDefaultAction(read.DefaultAction)}}
	if read.Upstream != nil {
		body.Upstream = api.Of(api.PutProxySettingsBodyUpstream{URL: read.Upstream.URL})
		body.Expected.Upstream = &api.ProxySettingsExpectedUpstream{URL: read.Upstream.URL, HeaderNames: append([]string{}, read.Upstream.HeaderNames...)}
	}
	return body
}

func listChangeText(action string, domains []string, remove, changed bool) string {
	list := map[string]string{"allow": "allowed", "deny": "denied"}[action]
	which := strings.Join(domains, ", ")
	switch {
	case !changed && remove:
		return "Nothing to change: " + which + " isn't on the list of " + list + " domains."
	case !changed:
		return "Nothing to change: already " + list + ": " + which + "."
	case remove:
		return "No longer on the list of " + list + " domains: " + which + "."
	case action == "deny":
		return "Denied for every sandbox: " + which + "."
	}
	return "Allowed for every sandbox: " + which + "."
}

// listNotes say why a change may not do what it was made for: the proxy is off, anything is allowed already, or a domain
// allowed is denied too.
func listNotes(policy *api.ProxySettings, page, action string, domains []string, remove bool) []string {
	if !policy.Enabled {
		note := "The proxy is off, so this doesn't apply yet. Turn it on at " + page
		if action == "allow" && !remove {
			note += ", or reach only the allowed domains: kantel egress policy set allowed"
		}
		return []string{note + "."}
	}
	if action != "allow" || remove {
		return nil
	}
	var notes, denied []string
	if policy.DefaultAction == api.ProxySettingsDefaultActionAllow {
		notes = append(notes, "They may reach anything as it is: the list counts once you run kantel egress policy set allowed.")
	}
	for _, domain := range domains {
		for _, rule := range policy.Deny {
			other := strings.ToLower(strings.TrimSpace(rule))
			if covers(other, domain) || covers(domain, other) {
				denied = append(denied, rule)
			}
		}
	}
	if len(denied) > 0 {
		notes = append(notes, "Some of that is still refused, as it is denied too and deny wins: "+strings.Join(unique(denied), ", ")+
			". kantel egress policy deny <domain> --remove takes one off that list.")
	}
	return notes
}

// covers is whether a list's rule takes in all of another, as the host matches them: *.example.com is the names under
// example.com, at any depth, and not example.com.
func covers(rule, other string) bool {
	under, wildcard := strings.CutPrefix(rule, "*")
	return rule == other || wildcard && strings.HasSuffix(other, under)
}
