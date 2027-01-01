/** Environments: what sandboxes start with. */
import {
	AccountScopedQuery,
	AttachSandboxEnvironmentBody,
	CreateEnvironmentBody,
	Environment,
	EnvironmentFileQuery,
	EnvironmentList,
	EnvironmentPath,
	EnvironmentVariablePath,
	PutEgressGrantsBody,
	PutEnvironmentReposBody,
	SandboxEgress,
	SandboxEnvironmentPath,
	SandboxEnvironments,
	SandboxPath,
	SetEnvironmentFileBody,
	SetEnvironmentGitSigningBody,
	SetEnvironmentVariableBody,
	UpdateEnvironmentBody,
} from "../compute-schema.ts";
import { defineRoute } from "../route.ts";
import { changeErrors, describe, readErrors, scope } from "./common.ts";
import { getSandboxEgress, listEgress } from "./egress.ts";

const RUNNING_AT_ONCE = "Running sandboxes made from it pick the change up within seconds.";

export const listEnvironments = defineRoute({
	operationId: "listEnvironments",
	method: "GET",
	path: "/environments",
	tag: "environments",
	summary: "List environments",
	description: describe("The account's environments, oldest first.", scope("account:read")),
	query: AccountScopedQuery,
	answer: { status: 200, description: "The environments.", schema: EnvironmentList },
	errors: ["invalid", "forbidden"],
});

export const createEnvironment = defineRoute({
	operationId: "createEnvironment",
	method: "POST",
	path: "/environments",
	tag: "environments",
	summary: "Create an environment",
	description: describe(
		"An empty environment, named uniquely in the account. A sandbox starts with it when its create names it.",
		scope("account:admin"),
	),
	body: CreateEnvironmentBody,
	idempotent: true,
	answer: { status: 201, description: "The environment.", schema: Environment },
	errors: ["invalid", "forbidden", "conflict"],
});

export const getEnvironment = defineRoute({
	operationId: "getEnvironment",
	method: "GET",
	path: "/environments/{environmentId}",
	tag: "environments",
	summary: "Get an environment",
	description: describe("Never a protected variable's value nor a secret file's contents.", scope("account:read")),
	params: EnvironmentPath,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: readErrors,
});

export const updateEnvironment = defineRoute({
	operationId: "updateEnvironment",
	method: "PATCH",
	path: "/environments/{environmentId}",
	tag: "environments",
	summary: "Change an environment",
	description: describe("Renames it or changes its description.", scope("account:admin")),
	params: EnvironmentPath,
	body: UpdateEnvironmentBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: changeErrors,
});

export const deleteEnvironment = defineRoute({
	operationId: "deleteEnvironment",
	method: "DELETE",
	path: "/environments/{environmentId}",
	tag: "environments",
	summary: "Delete an environment",
	description: describe(
		"Sandboxes made from it keep what they started with, but their protected variables stop resolving within seconds.",
		scope("account:admin"),
	),
	params: EnvironmentPath,
	answer: { status: 204, description: "Deleted." },
	errors: readErrors,
});

export const setEnvironmentVariable = defineRoute({
	operationId: "setEnvironmentVariable",
	method: "PUT",
	path: "/environments/{environmentId}/variables/{name}",
	tag: "environments",
	summary: "Set an environment variable",
	description: describe(
		"Adds or changes a variable. A protected one needs at least one binding, and its value is kept encrypted and never",
		"shown again; leave `value` out to change only its bindings. A new value for a protected variable is a rotation:",
		"sandboxes keep their placeholders, and their next request carries the new value.",
		RUNNING_AT_ONCE,
		"Kantel's own names (`KANTEL_*`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, in any case) are refused. Protected",
		"values need the deployment's secrets key (`not_supported` without one).",
		scope("account:admin"),
	),
	params: EnvironmentVariablePath,
	body: SetEnvironmentVariableBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const deleteEnvironmentVariable = defineRoute({
	operationId: "deleteEnvironmentVariable",
	method: "DELETE",
	path: "/environments/{environmentId}/variables/{name}",
	tag: "environments",
	summary: "Delete an environment variable",
	description: describe(
		"A protected variable stops resolving in the sandboxes made from the environment within seconds.",
		scope("account:admin"),
	),
	params: EnvironmentVariablePath,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: readErrors,
});

export const setEnvironmentFile = defineRoute({
	operationId: "setEnvironmentFile",
	method: "PUT",
	path: "/environments/{environmentId}/files",
	tag: "environments",
	summary: "Set a secret file",
	description: describe(
		"Adds or replaces a file new sandboxes start with, written once they are running. Its contents are kept encrypted",
		"and never shown again; leave `content` out to change only its mode. Needs the deployment's secrets key",
		"(`not_supported` without one).",
		scope("account:admin"),
	),
	params: EnvironmentPath,
	body: SetEnvironmentFileBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const deleteEnvironmentFile = defineRoute({
	operationId: "deleteEnvironmentFile",
	method: "DELETE",
	path: "/environments/{environmentId}/files",
	tag: "environments",
	summary: "Delete a secret file",
	description: describe("Sandboxes made from the environment keep their copy.", scope("account:admin")),
	params: EnvironmentPath,
	query: EnvironmentFileQuery,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: readErrors,
});

export const putEnvironmentRepos = defineRoute({
	operationId: "putEnvironmentRepos",
	method: "PUT",
	path: "/environments/{environmentId}/repos",
	tag: "environments",
	summary: "Set an environment's repositories",
	description: describe(
		"Replaces them. New sandboxes clone each once they are running (`git clone --depth 1`), through the egress proxy.",
		scope("account:admin"),
	),
	params: EnvironmentPath,
	body: PutEnvironmentReposBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: changeErrors,
});

export const putEnvironmentGrants = defineRoute({
	operationId: "putEnvironmentGrants",
	method: "PUT",
	path: "/environments/{environmentId}/grants",
	tag: "environments",
	summary: "Set an environment's egress grants",
	description: describe("Replaces them.", RUNNING_AT_ONCE, scope("account:admin")),
	params: EnvironmentPath,
	body: PutEgressGrantsBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: changeErrors,
});

export const setEnvironmentGitSigning = defineRoute({
	operationId: "setEnvironmentGitSigning",
	method: "PUT",
	path: "/environments/{environmentId}/git-signing",
	tag: "environments",
	summary: "Set an environment's host-side Git signing key",
	description: describe(
		"Sets or rotates an OpenPGP or OpenSSH private key used to sign Git commits and annotated tags on the host.",
		"The private key and optional passphrase are sealed at rest, held in host memory only, and never exposed to",
		"sandboxes, snapshots or forks. Leave `privateKey` out to update `allowedEmails` while keeping the stored key.",
		"Needs the deployment's secrets key (`not_supported` without one).",
		RUNNING_AT_ONCE,
		scope("account:admin"),
	),
	params: EnvironmentPath,
	body: SetEnvironmentGitSigningBody,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: ["invalid", "forbidden", "not_found", "conflict", "not_supported"],
});

export const deleteEnvironmentGitSigning = defineRoute({
	operationId: "deleteEnvironmentGitSigning",
	method: "DELETE",
	path: "/environments/{environmentId}/git-signing",
	tag: "environments",
	summary: "Remove an environment's host-side Git signing key",
	description: describe(
		"Removes the environment's Git signing key and clears it from running sandboxes within seconds.",
		scope("account:admin"),
	),
	params: EnvironmentPath,
	answer: { status: 200, description: "The environment.", schema: Environment },
	errors: readErrors,
});

export const putSandboxGrants = defineRoute({
	operationId: "putSandboxGrants",
	method: "PUT",
	path: "/sandboxes/{sandboxId}/grants",
	tag: "environments",
	summary: "Set a sandbox's egress grants",
	description: describe(
		"Replaces its own grants, on top of its environment's. A running sandbox's next request goes by them: the answer",
		"waits for its host to have them. Where the host is slow or away it comes after about 2 seconds at most, with",
		"`pending`, and the host gets them once it can.",
		scope("account:admin"),
	),
	params: SandboxPath,
	body: PutEgressGrantsBody,
	answer: { status: 200, description: "Its egress.", schema: SandboxEgress },
	errors: changeErrors,
});

export const listSandboxEnvironments = defineRoute({
	operationId: "listSandboxEnvironments",
	method: "GET",
	path: "/sandboxes/{sandboxId}/environments",
	tag: "environments",
	summary: "List a sandbox's environments",
	description: describe(
		"In order, each with what a later one (or the sandbox's own env) sets instead, and whether its secret files and",
		"repositories are still to be set up.",
		scope("sandboxes:read"),
	),
	params: SandboxPath,
	answer: { status: 200, description: "Its environments.", schema: SandboxEnvironments },
	errors: readErrors,
});

export const attachSandboxEnvironment = defineRoute({
	operationId: "attachSandboxEnvironment",
	method: "POST",
	path: "/sandboxes/{sandboxId}/environments",
	tag: "environments",
	summary: "Attach an environment to a sandbox",
	description: describe(
		"Adds an environment to a sandbox that exists, last unless `position` says otherwise. Its variables are worked out",
		"again from all its environments as they are now, then its own env: new commands see them at once (and, on a host",
		"that supports it, services that read `/etc/kantel/env`). Its grants and protected variables apply by the time it",
		"answers, or soon after where its host is slow or away, with `rulesPending`. A running sandbox gets the",
		"environment's secret files and repositories now; a stopped one when it next runs. Running processes keep the",
		"environment they started with. Attaching one it has already moves it to `position`. At most 10.",
		scope("exec"),
	),
	params: SandboxPath,
	body: AttachSandboxEnvironmentBody,
	answer: { status: 200, description: "Its environments.", schema: SandboxEnvironments },
	errors: changeErrors,
});

export const detachSandboxEnvironment = defineRoute({
	operationId: "detachSandboxEnvironment",
	method: "DELETE",
	path: "/sandboxes/{sandboxId}/environments/{environmentId}",
	tag: "environments",
	summary: "Detach an environment from a sandbox",
	description: describe(
		"Takes an environment off a sandbox: its variables are worked out again without it, its protected variables stop",
		"resolving and its grants go by the time it answers, or soon after where its host is slow or away, with",
		"`rulesPending`. Secret files it wrote and repositories it cloned stay.",
		scope("exec"),
	),
	params: SandboxEnvironmentPath,
	answer: { status: 200, description: "Its environments.", schema: SandboxEnvironments },
	errors: readErrors,
});

export const environmentComputeRoutes = {
	listEnvironments,
	createEnvironment,
	getEnvironment,
	updateEnvironment,
	deleteEnvironment,
	setEnvironmentVariable,
	deleteEnvironmentVariable,
	setEnvironmentFile,
	deleteEnvironmentFile,
	putEnvironmentRepos,
	putEnvironmentGrants,
	setEnvironmentGitSigning,
	deleteEnvironmentGitSigning,
	listEgress,
	getSandboxEgress,
	putSandboxGrants,
	listSandboxEnvironments,
	attachSandboxEnvironment,
	detachSandboxEnvironment,
} as const;
