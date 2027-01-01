/**
 * Who is calling (`getCaller`): the person or key, their accounts, and what the deployment has turned on. It needs their
 * accounts and the deployment's settings, and keeps nothing.
 */
import type { computeSchema, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import type { Accounts } from "./accounts/accounts.ts";
import { defaultAccountOf, type Principal } from "./auth.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import { personName } from "./names.ts";
import type { ComputeServiceOptions } from "./service-types.ts";
import type { ComputeStore } from "./store.ts";

export interface CallerOptions extends Pick<ComputeServiceOptions, "sandboxDomain"> {
	readonly store: ComputeStore;
	readonly mode: NonNullable<ComputeServiceOptions["mode"]>;
	/** Whether the deployment keeps protected values: it has a secrets key. */
	readonly protectedValues: boolean;
	readonly features: computeSchema.CallerFeatures;
	readonly accounts: Pick<Accounts, "accountsOf">;
	readonly hosts: Pick<HostRegistry, "mayShare">;
}

export function createCaller(
	options: CallerOptions,
): Pick<RouteHandlers<SignedInComputeRoutes, Principal>, "getCaller"> {
	const { store, mode, protectedValues, features } = options;
	const { accountsOf } = options.accounts;
	const { mayShare } = options.hosts;
	const deploymentDomain = options.sandboxDomain === undefined ? {} : { sandboxDomain: options.sandboxDomain };

	async function personSummary(userId: string) {
		const user = await store.users.get(userId);
		return user === undefined
			? undefined
			: { id: user.id, name: personName({ userId: user.id, name: user.name, email: user.email }), email: user.email };
	}

	return {
		getCaller: async (principal) => {
			const [accounts, sharedHosts] = await Promise.all([accountsOf(principal), mayShare(principal, { fresh: true })]);
			if (principal.kind === "key") {
				const key = await store.apiKeys.get(principal.keyId);
				return {
					apiKey: { id: principal.keyId, name: principal.keyName, scopes: [...principal.scopes] },
					user: key === undefined ? undefined : await personSummary(key.ownerUserId),
					accountId: principal.accountId,
					accounts,
					superAdmin: principal.superAdmin,
					sharedHosts,
					mode,
					...deploymentDomain,
					protectedValues,
					features,
				};
			}
			return {
				user: { id: principal.userId, name: personName(principal), email: principal.email },
				...(principal.token === undefined
					? {}
					: {
							personalToken: {
								id: principal.token.id,
								name: principal.token.name,
								...(principal.token.scopes === undefined ? {} : { scopes: [...principal.token.scopes] }),
								...(principal.token.accounts === undefined ? {} : { accounts: [...principal.token.accounts] }),
								expiresAt: principal.token.expiresAt,
							},
						}),
				accountId: defaultAccountOf(principal),
				accounts,
				superAdmin: principal.superAdmin,
				sharedHosts,
				mode,
				...deploymentDomain,
				protectedValues,
				features,
			};
		},
	};
}
