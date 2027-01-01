package kantel

import (
	"strings"

	"github.com/lleverage-ai/kantel/apps/cli/internal/api"
)

// placementSteps say why a sandbox can't be placed, by its reason, in the few words a person reads beside its state, and
// what to do about it: for a person at the command, and for an agent using the MCP server's tools, who tells its user what
// it can't do itself.
var placementSteps = map[api.PlacementReason]struct{ why, person, agent string }{
	api.PlacementReasonNoHost: {
		"no host is connected",
		"Try again once a host is online.",
		"No host is connected to run it. Try again once one is, or tell the user.",
	},
	api.PlacementReasonNoHostForType: {
		"no host runs its type",
		"Ask for the other type: kantel new --type isolate, or --type microvm.",
		"No host runs this type. Try the other type (isolate or microvm), or tell the user.",
	},
	api.PlacementReasonNoHostWithLabels: {
		"no host has its host labels",
		"Ask for other labels with --host-label, or none.",
		"No host has those host labels. Ask for others, or none.",
	},
	api.PlacementReasonNoHostOffersSize: {
		"no host offers its size",
		"kantel sizes lists the sizes and shapes the hosts offer.",
		"No host offers that size or resources. Ask for a smaller size or other resources.",
	},
	api.PlacementReasonNoHostEnforcesEgress: {
		"no host enforces its egress grants",
		"Its hosts need a newer kantel-host: ask whoever runs them to update it.",
		"No host that could take it enforces egress grants. Tell the user to upgrade kantel-host.",
	},
	api.PlacementReasonNoHostForTemplate: {
		"no host runs its template",
		"Create it without the template, or ask whoever runs the hosts to turn a template builder on.",
		"No host runs this template. Create the sandbox without it, or tell the user.",
	},
	api.PlacementReasonInsufficientCapacity: {
		"the hosts are full",
		"The hosts are full now: try again in a minute, or ask for less.",
		"The hosts are full now. Try again in a minute, or ask for a smaller size.",
	},
	api.PlacementReasonHostUnavailable: {
		"its host can't take it now",
		"Its host can't take it now: try again later, or make a new sandbox.",
		"The host this sandbox is on, or was asked to go on, can't take it now. Try again later, or create a new sandbox.",
	},
	api.PlacementReasonAccountLimit: {
		"the account runs as many as it may",
		"Stop or delete one first: kantel list shows the running ones.",
		"The account runs as many sandboxes as it may. Stop or delete one first.",
	},
}

// placementText is why a sandbox can't be placed, in words: a newer Kantel's reason that isn't known here, by its own.
func placementText(reason api.PlacementReason) string {
	if why := placementSteps[reason].why; why != "" {
		return why
	}
	return strings.ReplaceAll(string(reason), "_", " ")
}
