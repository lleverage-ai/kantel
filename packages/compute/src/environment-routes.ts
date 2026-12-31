/**
 * An account's environments: listed, made, named, and deleted, which takes one off every sandbox that has it. What is
 * in one is `environment-contents.ts`'s and `environment-git-signing.ts`'s.
 */
import type { RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope } from "./auth.ts";
import type { SandboxBackend } from "./backend.ts";
import type { Egress } from "./egress.ts";
import { SIGNING_LIVE_STATES } from "./egress-delivery.ts";
import { nextSecretsVersion } from "./environment-forms.ts";
import type { EnvironmentRecords } from "./environment-records.ts";
import { environmentFields, environmentIdsOf, secretsVersionOf, signingVersionOf } from "./environment-resolution.ts";
import { pendingWithout } from "./environment-setup.ts";
import type { Idempotency } from "./idempotency.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import { type ComputeStore, type StoredEnvironment, type StoredSandbox, UniqueViolation } from "./store.ts";
import { randomId } from "./util.ts";
import type { GatewayWork } from "./work.ts";

type EnvironmentRoutes =
	| "listEnvironments"
	| "createEnvironment"
	| "getEnvironment"
	| "updateEnvironment"
	| "deleteEnvironment";

export interface EnvironmentHandlersOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "later" | "patchSandbox" | "undeleted">;
	readonly egress: Pick<Egress, "environmentsOf" | "pushEgress" | "pushSigning" | "sandboxesWith">;
	readonly once: Idempotency["once"];
	readonly environments: EnvironmentRecords;
}

export function createEnvironmentHandlers(
	options: EnvironmentHandlersOptions,
): Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EnvironmentRoutes> {
	const { store, backend, now, once } = options;
	const { keepGoing } = options.work;
	const { later, patchSandbox, undeleted } = options.records;
	const { environmentsOf, pushEgress, pushSigning, sandboxesWith } = options.egress;
	const { environmentView, environmentFor, changeEnvironment } = options.environments;

	const nameTaken = (name: string) => new KantelError("conflict", `The account has an environment named ${name}`);

	/**
	 * Makes a write that may give an environment `name`. The store refuses one that would give a second environment of
	 * the account a name (`UniqueViolation`, a unique index in SQL), in the write itself: a create or rename, on any
	 * gateway, however long after it read, never commits a name another holds, and nothing is left to recover if it
	 * dies part-way. The refusal is `conflict`.
	 */
	async function naming<T>(name: string, write: () => Promise<T>): Promise<T> {
		try {
			return await write();
		} catch (error) {
			if (error instanceof UniqueViolation) throw nameTaken(name);
			throw error;
		}
	}

	return {
		listEnvironments: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const environments = await store.environments.list({ accountId: account.id });
			// The account's sandboxes once for every environment's count, not once each, all at once.
			const sandboxes = environments.length === 0 ? [] : await undeleted({ accountId: account.id });
			return { items: await Promise.all(environments.map((environment) => environmentView(environment, sandboxes))) };
		},

		createEnvironment: async (principal, { body, idempotencyKey }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			// Its name is the account's only once: a retry would be `conflict`, though the first call made it.
			return once(principal, "createEnvironment", { body, idempotencyKey }, async () => {
				const environmentId = randomId("env", 8);
				const at = now();
				const environment: StoredEnvironment = {
					id: environmentId,
					accountId: account.id,
					name: body.name,
					...(body.description === undefined || body.description === "" ? {} : { description: body.description }),
					variables: [],
					files: [],
					repos: [],
					grants: [],
					secretsVersion: 1,
					createdAt: at,
					updatedAt: at,
				};
				// An insert: its ID is new, so it never overwrites; the name is the store's to refuse.
				await naming(body.name, () => store.environments.insert(environment));
				return environmentView(environment);
			});
		},

		getEnvironment: async (principal, { params }) =>
			environmentView(await environmentFor(principal, params.environmentId, "account:read")),

		updateEnvironment: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			// Whatever name it writes (a new one, or the one it read, which it may no longer have), the store refuses it if
			// another environment holds it by then.
			const changed = await naming(body.name ?? environment.name, () =>
				changeEnvironment(environment.id, (current) => {
					const { description: _kept, ...rest } = current;
					const description = body.description === undefined ? current.description : body.description;
					return {
						...rest,
						name: body.name ?? current.name,
						...(description === undefined || description === "" ? {} : { description }),
						updatedAt: later(current.updatedAt),
					};
				}),
			);
			return environmentView(changed);
		},

		deleteEnvironment: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			// Its sandboxes keep their env and files, but lose it from their environments: their placeholders for its
			// variables stop resolving at once, at a floor past any version it gave them, and its grants go. Deleted first,
			// then its sandboxes looked for: one attached meanwhile is either found here or sees it gone after its own write.
			await store.environments.delete(environment.id);
			const holding = await sandboxesWith(environment);
			const hadSigning = environment.gitSigning !== undefined || environment.signingVersion !== undefined;
			const detached = await Promise.all(
				holding.map(async (sandbox) => {
					// Past the version its host was last given, from all its environments (this one included).
					const envList = await environmentsOf(sandbox);
					const given = secretsVersionOf(envList, sandbox.secretsFloor) ?? 0;
					const floor = nextSecretsVersion(Math.max(given, environment.secretsVersion), now());
					const signingGiven = signingVersionOf(envList, sandbox.signingFloor) ?? 0;
					const signingFloor = hadSigning
						? nextSecretsVersion(Math.max(signingGiven, environment.signingVersion ?? 0), now())
						: undefined;
					return patchSandbox(sandbox.id, (current) => ({
						...current,
						...environmentFields(environmentIdsOf(current).filter((id) => id !== environment.id)),
						secretsFloor: Math.max(floor, current.secretsFloor ?? 0),
						...(signingFloor === undefined ? {} : { signingFloor: Math.max(signingFloor, current.signingFloor ?? 0) }),
						...pendingWithout(current, environment.id),
						egressRevision: later(current.egressRevision),
					}));
				}),
			);
			const running = detached.filter((sandbox): sandbox is StoredSandbox => sandbox?.state === "running");
			const liveSigning = detached.filter(
				(sandbox): sandbox is StoredSandbox => sandbox !== undefined && SIGNING_LIVE_STATES.has(sandbox.state),
			);
			const updateSecrets = backend.updateSecrets?.bind(backend);
			if (updateSecrets !== undefined) {
				for (const sandbox of running) {
					if (sandbox.secretsFloor !== undefined)
						keepGoing(updateSecrets(sandbox.id, sandbox.secretsFloor), "secrets-delivery");
				}
			}
			if (hadSigning) pushSigning(liveSigning);
			pushEgress(running);
			return undefined;
		},
	};
}
