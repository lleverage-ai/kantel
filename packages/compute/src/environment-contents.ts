/**
 * What is in an environment, changed one thing at a time: its variables (plain, and protected ones sealed), its secret
 * files, its repositories and its grants. A change its sandboxes' hosts must hear of is sent to them.
 */
import type { RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Principal } from "./auth.ts";
import type { Egress } from "./egress.ts";
import {
	checkVariableName,
	clonePath,
	copyBinding,
	fileAad,
	grantsKey,
	nextSecretsVersion,
	normaliseBinding,
	normaliseGrants,
	normaliseRepo,
	reposKey,
	requireUnchanged,
	sandboxPath,
	variableAad,
} from "./environment-forms.ts";
import type { EnvironmentRecords } from "./environment-records.ts";
import type { PolicyChanges } from "./policy-changes.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import type { SealedValue, Sealer } from "./secrets.ts";
import type { StoredEnvironment, StoredEnvironmentFile, StoredEnvironmentVariable } from "./store.ts";
import { base64ToBytes, notFound } from "./util.ts";

/** An environment's limits: its variables, its secret files, and their bytes in all (one record must hold them). */
export const MAX_ENVIRONMENT_VARIABLES = 200;
export const MAX_ENVIRONMENT_FILES = 20;
export const MAX_ENVIRONMENT_FILE_BYTES = 1024 * 1024;

type EnvironmentContentRoutes =
	| "setEnvironmentVariable"
	| "deleteEnvironmentVariable"
	| "setEnvironmentFile"
	| "deleteEnvironmentFile"
	| "putEnvironmentRepos"
	| "putEnvironmentGrants";

export interface EnvironmentContentHandlersOptions {
	readonly now: () => number;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly records: Pick<SandboxRecords, "later">;
	readonly egress: Pick<Egress, "liveFrom" | "requireEnforcing" | "shadowsProtected">;
	readonly policy: Pick<PolicyChanges, "changing">;
	readonly environments: Pick<EnvironmentRecords, "changeEnvironment" | "environmentFor" | "environmentView">;
}

export function createEnvironmentContentHandlers(
	options: EnvironmentContentHandlersOptions,
): Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EnvironmentContentRoutes> {
	const { now, requireSealer } = options;
	const { later } = options.records;
	const { liveFrom, requireEnforcing, shadowsProtected } = options.egress;
	const { changing } = options.policy;
	const { environmentView, environmentFor, changeEnvironment } = options.environments;

	/** `changeEnvironment`, for a change its sandboxes take now: `owing` is what they need of it, none for one they don't. */
	const changePolicy = (
		{ id, accountId }: StoredEnvironment,
		owing: (written: StoredEnvironment) => { readonly secretsVersion?: number } | undefined,
		change: (current: StoredEnvironment) => StoredEnvironment,
	) =>
		changing({ accountId, environmentId: id }, (owe) =>
			changeEnvironment(id, change, (written) => {
				const what = owing(written);
				return what === undefined ? undefined : owe(what);
			}),
		);

	return {
		setEnvironmentVariable: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const name = params.name;
			checkVariableName(name);
			if (body.value === "" && body.protected === true) {
				throw new KantelError("invalid", "A protected variable's value can't be empty");
			}
			const bindingsGiven = body.bindings?.map(normaliseBinding);
			if ((body.protected ?? environment.variables.find((variable) => variable.name === name)?.protected) === true) {
				await requireEnforcing(await liveFrom(environment));
			}
			// A value given is sealed up front (sealing is async; the change below isn't) when it will be protected, as far as
			// the read above can tell; the change checks it again against the variable as it is.
			const sealsUpFront =
				body.value !== undefined &&
				body.value !== "" &&
				(body.protected ?? environment.variables.find((variable) => variable.name === name)?.protected) === true;
			const sealedGiven = sealsUpFront
				? await requireSealer().seal(body.value as string, variableAad(environment.id, name))
				: undefined;
			const at = now();
			// A running sandbox with a placeholder of this name may take its protected value from another of its
			// environments, which this one, later, now shadows or no longer does: its host must fetch them again.
			const shadowing = await shadowsProtected(environment, name);
			let touchesSecrets = false;
			const owing = ({ secretsVersion }: StoredEnvironment) => (touchesSecrets ? { secretsVersion } : undefined);
			// Built from the variable as the store has it, each time the change runs: a field left out is kept as it is now,
			// never as an earlier read had it (a bindings edit doesn't undo a rotation that landed meanwhile).
			const changed = await changePolicy(environment, owing, (current) => {
				const existing = current.variables.find((variable) => variable.name === name);
				if (existing === undefined && current.variables.length >= MAX_ENVIRONMENT_VARIABLES) {
					throw new KantelError("invalid", `An environment has at most ${MAX_ENVIRONMENT_VARIABLES} variables`);
				}
				// Left out, a variable stays as protected as it is; a new one is plain.
				const wantProtected = body.protected ?? existing?.protected ?? false;
				const switching = existing !== undefined && existing.protected !== wantProtected;
				if (body.value === undefined && (existing === undefined || switching)) {
					throw new KantelError("invalid", "A new variable, or one turning protected or plain, needs a value");
				}
				let next: StoredEnvironmentVariable;
				if (wantProtected) {
					const bindings = bindingsGiven ?? (existing?.protected === true ? existing.bindings.map(copyBinding) : []);
					if (bindings.length === 0) {
						throw new KantelError("invalid", "A protected variable needs at least one binding: where its value may go");
					}
					if (body.value === "") throw new KantelError("invalid", "A protected variable's value can't be empty");
					if (body.value !== undefined && sealedGiven === undefined) {
						// It turned protected after the read above: the value wasn't sealed.
						throw new KantelError("conflict", `${name} changed meanwhile; try again`);
					}
					const sealed = sealedGiven ?? existing?.sealed;
					if (sealed === undefined) throw new KantelError("invalid", "The variable needs a value");
					next = { name, protected: true, sealed, bindings, updatedAt: at };
				} else {
					if (sealedGiven !== undefined) {
						// It turned plain after the read above: a value meant to be protected is never kept in the clear.
						throw new KantelError("conflict", `${name} changed meanwhile; try again`);
					}
					if (bindingsGiven !== undefined && bindingsGiven.length > 0) {
						throw new KantelError("invalid", "Only a protected variable has bindings");
					}
					next = { name, protected: false, value: body.value ?? existing?.value ?? "", bindings: [], updatedAt: at };
				}
				touchesSecrets = wantProtected || existing?.protected === true || shadowing;
				return {
					...current,
					// In its place, or last when it is new.
					variables:
						existing !== undefined
							? current.variables.map((variable) => (variable.name === name ? next : variable))
							: [...current.variables, next],
					secretsVersion: touchesSecrets ? nextSecretsVersion(current.secretsVersion, at) : current.secretsVersion,
					updatedAt: later(current.updatedAt),
				};
			});
			return environmentView(changed);
		},

		deleteEnvironmentVariable: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const existing = environment.variables.find((variable) => variable.name === params.name);
			if (existing === undefined) throw notFound("variable");
			const at = now();
			const touchesSecrets = existing.protected || (await shadowsProtected(environment, params.name));
			const owing = ({ secretsVersion }: StoredEnvironment) => (touchesSecrets ? { secretsVersion } : undefined);
			const changed = await changePolicy(environment, owing, (current) => ({
				...current,
				variables: current.variables.filter((variable) => variable.name !== params.name),
				secretsVersion: touchesSecrets ? nextSecretsVersion(current.secretsVersion, at) : current.secretsVersion,
				updatedAt: at,
			}));
			return environmentView(changed);
		},

		setEnvironmentFile: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const path = sandboxPath(body.path);
			if (path === "/") throw new KantelError("invalid", "A secret file needs a file's path");
			// New contents are sealed up front (sealing is async; the change below isn't).
			let given: { readonly sealed: SealedValue; readonly sizeBytes: number } | undefined;
			if (body.content !== undefined) {
				const bytes = body.encoding === "base64" ? base64ToBytes(body.content) : new TextEncoder().encode(body.content);
				if (bytes.byteLength > MAX_ENVIRONMENT_FILE_BYTES) {
					throw new KantelError("invalid", "An environment's secret files are at most 1 MiB in all");
				}
				given = {
					sealed: await requireSealer().seal(bytes, fileAad(environment.id, path)),
					sizeBytes: bytes.byteLength,
				};
			}
			const at = now();
			// Built from the file as the store has it, each time the change runs: a mode-only edit keeps the contents as they
			// are now, and new contents keep the mode as it is now.
			const changed = await changeEnvironment(environment.id, (current) => {
				const existing = current.files.find((file) => file.path === path);
				if (existing === undefined && current.files.length >= MAX_ENVIRONMENT_FILES) {
					throw new KantelError("invalid", `An environment has at most ${MAX_ENVIRONMENT_FILES} secret files`);
				}
				const contents = given ?? existing;
				if (contents === undefined) throw new KantelError("invalid", "A new secret file needs its contents");
				const others = current.files
					.filter((file) => file.path !== path)
					.reduce((total, file) => total + file.sizeBytes, 0);
				if (given !== undefined && others + given.sizeBytes > MAX_ENVIRONMENT_FILE_BYTES) {
					throw new KantelError("invalid", "An environment's secret files are at most 1 MiB in all");
				}
				const file: StoredEnvironmentFile = {
					path,
					mode: body.mode ?? existing?.mode ?? 0o600,
					sizeBytes: contents.sizeBytes,
					sealed: contents.sealed,
					updatedAt: at,
				};
				return {
					...current,
					files:
						existing !== undefined
							? current.files.map((each) => (each.path === path ? file : each))
							: [...current.files, file],
					updatedAt: later(current.updatedAt),
				};
			});
			return environmentView(changed);
		},

		deleteEnvironmentFile: async (principal, { params, query }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const path = sandboxPath(query.path);
			if (!environment.files.some((file) => file.path === path)) throw notFound("secret file");
			const changed = await changeEnvironment(environment.id, (current) => ({
				...current,
				files: current.files.filter((file) => file.path !== path),
				updatedAt: now(),
			}));
			return environmentView(changed);
		},

		putEnvironmentRepos: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const repos = body.repos.map(normaliseRepo);
			const paths = repos.map(clonePath);
			if (new Set(paths).size !== paths.length) {
				throw new KantelError("invalid", "Two repositories would be cloned into one path; give one a path");
			}
			const expected = body.expected === undefined ? undefined : reposKey(body.expected);
			const changed = await changeEnvironment(environment.id, (current) => {
				requireUnchanged(expected, reposKey(current.repos), "The environment's repositories");
				return { ...current, repos, updatedAt: now() };
			});
			return environmentView(changed);
		},

		putEnvironmentGrants: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const grants = normaliseGrants(body.grants);
			if (grants.length > 0) await requireEnforcing(await liveFrom(environment));
			const expected = body.expected === undefined ? undefined : grantsKey(body.expected);
			const owing = () => ({});
			const changed = await changePolicy(environment, owing, (current) => {
				requireUnchanged(expected, grantsKey(current.grants), "The environment's grants");
				return { ...current, grants, updatedAt: later(current.updatedAt) };
			});
			return environmentView(changed);
		},
	};
}
