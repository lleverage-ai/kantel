/**
 * The secrets a sandbox's host asks for over its link: the values its egress proxy swaps placeholders for, and the key
 * it signs Git commits with. They are opened here, only for the host the sandbox is on, and never given to the sandbox.
 */
import type { ResolvedSigningKey, SandboxBackend } from "../backend.ts";
import { gitSigningAad, variableAad } from "../environments/environment-forms.ts";
import { protectedWinners, secretsVersionOf, signingVersionOf } from "../environments/environment-resolution.ts";
import { isServedBy } from "../hosts/serving-host.ts";
import type { Sealer } from "../secrets.ts";
import type { ComputeStore } from "../store.ts";
import type { StoredSecrets } from "../stored-secrets.ts";
import type { EgressResolver } from "./egress-resolution.ts";
import type { ReadProxy } from "./upstream-credentials.ts";

/** A destination a protected value may go to, as the host's proxy is given it: every list present, empty for any. */
export interface ProtectedBinding {
	readonly host: string;
	readonly pathPrefixes: readonly string[];
	readonly methods: readonly string[];
}

/** One protected variable as a sandbox's host is given it: the sandbox's placeholder and the value it stands for. */
export interface ProtectedEntry {
	readonly placeholder: string;
	readonly name: string;
	readonly value: string;
	readonly bindings: readonly ProtectedBinding[];
}

/** A sandbox's protected values, the answer to its host's `secrets.fetch`. */
export interface ProtectedTable {
	readonly version: number;
	readonly entries: readonly ProtectedEntry[];
	/** What its host adds to what it passes on to the account's upstream proxy, where it asked. */
	readonly upstream?: {
		readonly url: string;
		readonly headers: { readonly [name: string]: string };
		readonly attribution: boolean;
	};
}

export interface EgressValuesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** The sealer, or a refusal that says the deployment has no secrets key. */
	readonly requireSealer: () => Sealer;
	readonly resolver: Pick<EgressResolver, "environmentsOf" | "resolved">;
	readonly secrets: Pick<StoredSecrets, "upstream">;
	readonly readProxy: ReadProxy;
}

/** Each is `ComputeService`'s method of its name. */
export interface EgressValues {
	protectedTable(
		hostId: string,
		sandboxId: string,
		options?: { readonly upstream?: boolean },
	): Promise<ProtectedTable | undefined>;
	signingKey(hostId: string, sandboxId: string): Promise<ResolvedSigningKey | undefined>;
}

export function createEgressValues(options: EgressValuesOptions): EgressValues {
	const { store, backend, now, requireSealer, secrets, readProxy } = options;
	const { environmentsOf, resolved } = options.resolver;

	/** The credentials of an account's upstream proxy, as `protectedTable` answers them; nothing when it has none. */
	const upstreamOf = async (accountId: string): Promise<Pick<ProtectedTable, "upstream">> => {
		const proxy = await readProxy(accountId);
		if (!proxy?.enabled || proxy.upstream === undefined) return {};
		const headers = { ...(await secrets.upstream.open(proxy)) };
		return { upstream: { url: proxy.upstream.url, headers, attribution: proxy.attribution } };
	};

	return {
		async protectedTable(hostId, sandboxId, { upstream = false } = {}) {
			const sandbox = await store.sandboxes.get(sandboxId);
			// Another host asking learns nothing, not even that it exists.
			if (sandbox === undefined || !(await isServedBy(backend, hostId, sandbox))) return undefined;
			const credentials = upstream ? await upstreamOf(sandbox.accountId) : {};
			const environments = await environmentsOf(sandbox);
			// No environment left (deleted, or detached): nothing resolves, at a version past any it was given.
			if (environments.length === 0) {
				return { version: Math.max(now(), sandbox.secretsFloor ?? 0), entries: [], ...credentials };
			}
			const entries: ProtectedEntry[] = [];
			for (const { name, placeholder, winner } of protectedWinners(sandbox, resolved(environments))) {
				const variable = winner.item;
				if (variable.sealed === undefined) continue;
				const value = await requireSealer().openText(variable.sealed, variableAad(winner.environment.id, name));
				entries.push({
					placeholder,
					name,
					value,
					bindings: variable.bindings.map((binding) => ({
						host: binding.host,
						pathPrefixes: [...(binding.pathPrefixes ?? [])],
						methods: [...(binding.methods ?? [])],
					})),
				});
			}
			return { version: secretsVersionOf(environments, sandbox.secretsFloor) ?? now(), entries, ...credentials };
		},

		async signingKey(hostId, sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || !(await isServedBy(backend, hostId, sandbox))) return undefined;
			const environments = await environmentsOf(sandbox);
			const version = signingVersionOf(environments, sandbox.signingFloor) ?? now();
			const winner = resolved(environments).gitSigning;
			if (winner === undefined) return { version, enabled: false };
			const signing = winner.item;
			const sealer = requireSealer();
			const privateKey = await sealer.openText(signing.sealedKey, gitSigningAad(winner.environment.id, "privateKey"));
			const passphrase =
				signing.sealedPassphrase === undefined
					? undefined
					: await sealer.openText(signing.sealedPassphrase, gitSigningAad(winner.environment.id, "passphrase"));
			return {
				version,
				enabled: true,
				format: signing.format,
				keyId: signing.keyId,
				fingerprint: signing.fingerprint,
				allowedEmails: [...signing.allowedEmails],
				privateKey,
				...(passphrase === undefined ? {} : { passphrase }),
			};
		},
	};
}
