/**
 * An account's environments: listed, made, named, and deleted, which takes one off every sandbox that has it. What is
 * in one is `environment-contents.ts`'s and `environment-git-signing.ts`'s.
 */
import type { RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { actingAccount, type Principal, requireScope } from "../auth.ts";
import type { PolicyChanges } from "../egress/policy-changes.ts";
import type { Idempotency } from "../idempotency.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import { type ComputeStore, type StoredEnvironment, UniqueViolation } from "../store.ts";
import { randomId } from "../util.ts";
import type { EnvironmentRecords } from "./environment-records.ts";

type EnvironmentRoutes =
	| "listEnvironments"
	| "createEnvironment"
	| "getEnvironment"
	| "updateEnvironment"
	| "deleteEnvironment";

export interface EnvironmentHandlersOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly records: Pick<SandboxRecords, "later">;
	readonly policy: Pick<PolicyChanges, "changing">;
	readonly once: Idempotency["once"];
	readonly environments: EnvironmentRecords;
}

export function createEnvironmentHandlers(
	options: EnvironmentHandlersOptions,
): Pick<RouteHandlers<SignedInComputeRoutes, Principal>, EnvironmentRoutes> {
	const { store, now, once } = options;
	const { later } = options.records;
	const { changing } = options.policy;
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
			// Count every environment's sandboxes in one SQL read, without loading sandbox records.
			const counts =
				environments.length === 0 ? new Map<string, number>() : await store.environmentSandboxCounts(account.id);
			return { items: await Promise.all(environments.map((environment) => environmentView(environment, counts))) };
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
			// Taken off its sandboxes, which are looked for once it is deleted: one it is attached to meanwhile is either found
			// then or sees it gone after its own write.
			const { id, accountId } = environment;
			await changing({ accountId, environmentId: id }, (owe) =>
				store.environments.delete(id, ({ secretsVersion, signingVersion: signed, gitSigning }) => {
					const signingVersion = signed ?? gitSigning?.version;
					return owe({ secretsVersion, deleted: signingVersion === undefined ? {} : { signingVersion } });
				}),
			);
			return undefined;
		},
	};
}
