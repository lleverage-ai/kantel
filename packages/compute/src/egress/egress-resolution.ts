/**
 * What egress and Git signing a sandbox has: worked out from its account's proxy settings, its environments and its own
 * grants, as they are stored now, with the revisions and versions that number them. It only reads; getting what it
 * answers to the sandbox's host is a boot's (`bootEgressFor`) or `egress-delivery.ts`'s.
 */
import type { computeSchema } from "@kantel/api";
import type { BackendEgress, BackendEgressGrant, BackendGitSigning } from "../backend.ts";
import { clonePath } from "../environments/environment-forms.ts";
import {
	type EnvironmentResolution,
	environmentIdsOf,
	protectedWinners,
	resolveEnvironments,
	secretsVersionOf,
	signingVersionOf,
} from "../environments/environment-resolution.ts";
import {
	type ComputeStore,
	type EnvironmentSigning,
	environmentSigningVersion,
	type StoredEnvironment,
	type StoredSandbox,
} from "../store.ts";
import type { StoredSecrets } from "../stored-secrets.ts";
import { unique } from "../util.ts";
import type { ReadProxy } from "./upstream-credentials.ts";

/** What decides a sandbox's egress besides its account's proxy settings. */
export type EgressSubject = Pick<
	StoredSandbox,
	| "environmentId"
	| "environmentIds"
	| "placeholders"
	| "grants"
	| "egressRevision"
	| "env"
	| "secretsFloor"
	| "signingFloor"
>;

/** A grant as the egress log names it, such as `deny DELETE api.github.com /repos/*`. */
export function grantRule(grant: computeSchema.EgressGrant): string {
	return [
		grant.action,
		...(grant.methods === undefined || grant.methods.length === 0 ? [] : [grant.methods.join(",")]),
		grant.host,
		...(grant.paths === undefined || grant.paths.length === 0 ? [] : [grant.paths.join(",")]),
	].join(" ");
}

const backendGrant = (grant: computeSchema.EgressGrant): BackendEgressGrant => ({
	action: grant.action,
	host: grant.host,
	...(grant.methods === undefined || grant.methods.length === 0 ? {} : { methods: [...grant.methods] }),
	...(grant.paths === undefined || grant.paths.length === 0 ? {} : { paths: [...grant.paths] }),
	rule: grantRule(grant),
});

type EgressResolution = {
	egress?: BackendEgress;
	egressRevision?: number;
	gitSigning?: BackendGitSigning;
	clearGitSigning?: boolean;
	signingVersion?: number;
	signingState?: string;
};

/** The signing versions of a sandbox's environments, in its order, of those `read`; one deleted meanwhile is left out. */
export const signingIn = (
	read: ReadonlyMap<string, EnvironmentSigning>,
	sandbox: Pick<StoredSandbox, "environmentIds" | "environmentId">,
): EnvironmentSigning[] => environmentIdsOf(sandbox).flatMap((id) => read.get(id) ?? []);

export interface EgressResolverOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly secrets: StoredSecrets;
	readonly readProxy: ReadProxy;
}

export interface EgressResolver {
	environmentsOf(sandbox: Pick<StoredSandbox, "environmentIds" | "environmentId">): Promise<StoredEnvironment[]>;
	resolved(environments: readonly StoredEnvironment[]): EnvironmentResolution;
	/** What a subject's egress and signing are now, with the revisions that number them. */
	egressFor(accountId: string, subject?: EgressSubject): Promise<EgressResolution>;
	backendEgressOf(egress: EgressResolution): Omit<EgressResolution, "signingState">;
	/** What of its signing a boot sends, for the sandbox's record. */
	sentSigningOf(
		egress: Pick<EgressResolution, "signingVersion" | "signingState">,
	): Pick<EgressResolution, "signingVersion" | "signingState">;
	bootEgressFor(
		accountId: string,
		subject: EgressSubject,
	): Promise<{
		readonly spec: () => Omit<EgressResolution, "signingState">;
		readonly signing: Pick<EgressResolution, "signingVersion" | "signingState">;
	}>;
	hasPendingSigning(
		sandbox: Pick<StoredSandbox, "signingFloor" | "signingApplied" | "signingAppliedState">,
		environments: readonly EnvironmentSigning[],
	): boolean;
	signingStateToken(environments: readonly EnvironmentSigning[], floor: number | undefined): string;
}

export function createEgressResolver(options: EgressResolverOptions): EgressResolver {
	const { store, now, secrets, readProxy } = options;

	/** A sandbox's environments as they are now, in order, in one read; one deleted meanwhile is left out. */
	async function environmentsOf(
		sandbox: Pick<StoredSandbox, "environmentIds" | "environmentId">,
	): Promise<StoredEnvironment[]> {
		const ids = environmentIdsOf(sandbox);
		if (ids.length === 0) return [];
		const found = new Map((await store.environments.list(undefined, { id: ids })).map((each) => [each.id, each]));
		return ids.flatMap((id) => found.get(id) ?? []);
	}

	/** What `environments` give a sandbox, in order (`resolveEnvironments`). */
	const resolved = (environments: readonly StoredEnvironment[]): EnvironmentResolution =>
		resolveEnvironments(environments, clonePath);

	/**
	 * Canonical token for the committed signing inputs of a sandbox: the ordered (id, signingVersion) pairs of its
	 * attached environments that have (or had) a signing key, plus its own `signingFloor`. Empty string when none apply.
	 */
	const signingStateToken = (environments: readonly EnvironmentSigning[], floor: number | undefined): string => {
		const parts: string[] = [];
		for (const environment of environments) {
			const version = environmentSigningVersion(environment);
			if (version !== undefined) parts.push(`${environment.id}=${version}`);
		}
		if (floor !== undefined) parts.push(`floor=${floor}`);
		return parts.join(",");
	};

	const hasPendingSigning = (
		sandbox: Pick<StoredSandbox, "signingFloor" | "signingApplied" | "signingAppliedState">,
		environments: readonly EnvironmentSigning[],
	): boolean => {
		const state = signingStateToken(environments, sandbox.signingFloor);
		const appliedState = sandbox.signingAppliedState ?? "";
		if (state !== appliedState) return true;
		const version = signingVersionOf(environments, sandbox.signingFloor);
		return version !== undefined && (sandbox.signingApplied ?? Number.NEGATIVE_INFINITY) < version;
	};

	const backendEgressOf = (egress: EgressResolution): Omit<EgressResolution, "signingState"> => {
		const { signingState: _state, ...rest } = egress;
		return rest;
	};

	const sentSigningOf = (egress: { readonly signingVersion?: number; readonly signingState?: string }) => ({
		...(egress.signingVersion === undefined ? {} : { signingVersion: egress.signingVersion }),
		...(egress.signingState === undefined ? {} : { signingState: egress.signingState }),
	});

	/**
	 * A sandbox's egress for the backend, `{ egress }` to spread into a spec: the account's proxy settings when they're
	 * on, with its protected variables' hosts (never a value) and its environment's and its own grants. With the proxy
	 * off, a sandbox with protected variables or grants still goes through it, open but for the grants, so its
	 * placeholders are swapped. With neither, nothing.
	 */
	const egressFor = async (accountId: string, subject?: EgressSubject): Promise<EgressResolution> => {
		// The revision goes with no egress too: a boot states its egress, none being the host's default, and an update
		// read before it (an empty egress included) is then older and refused.
		const revision = subject?.egressRevision === undefined ? {} : { egressRevision: subject.egressRevision };
		const [proxy, environments] = await Promise.all([
			readProxy(accountId),
			subject === undefined ? [] : environmentsOf(subject),
		]);
		const resolution = resolved(environments);
		const signingWinner = subject === undefined ? undefined : resolution.gitSigning;
		const resolvedSigningVersion =
			subject === undefined ? undefined : signingVersionOf(environments, subject.signingFloor);
		const resolvedSigningState =
			subject === undefined ? undefined : signingStateToken(environments, subject.signingFloor);
		const signing =
			subject === undefined
				? {}
				: signingWinner !== undefined
					? {
							gitSigning: {
								format: signingWinner.item.format,
								keyId: signingWinner.item.keyId,
								fingerprint: signingWinner.item.fingerprint,
								publicKey: signingWinner.item.publicKey,
								version: resolvedSigningVersion ?? signingWinner.item.version,
							},
							signingVersion: resolvedSigningVersion ?? signingWinner.item.version,
							signingState: resolvedSigningState,
						}
					: {
							clearGitSigning: true as const,
							...(resolvedSigningVersion === undefined ? {} : { signingVersion: resolvedSigningVersion }),
							signingState: resolvedSigningState,
						};
		const bound = subject === undefined ? [] : protectedWinners(subject, resolution).map(({ winner }) => winner.item);
		const grants = [...resolution.grants, ...(subject?.grants ?? [])];
		const on = proxy?.enabled;
		if (!on && bound.length === 0 && grants.length === 0) return { ...revision, ...signing };
		const base: BackendEgress = proxy?.enabled
			? {
					defaultAction: proxy.defaultAction,
					allow: [...proxy.allow],
					deny: [...proxy.deny],
					...(proxy.upstream === undefined
						? {}
						: { upstream: { url: proxy.upstream.url, headers: { ...(await secrets.upstream.open(proxy)) } } }),
					attribution: proxy.attribution,
				}
			: { defaultAction: "allow", allow: [], deny: [], attribution: false };
		return {
			egress: {
				...base,
				...(bound.length === 0
					? {}
					: {
							protected: {
								version: secretsVersionOf(environments, subject?.secretsFloor) ?? now(),
								intercept: unique(bound.flatMap((variable) => variable.bindings.map((binding) => binding.host))),
							},
						}),
				...(grants.length === 0 ? {} : { grants: grants.map(backendGrant) }),
				...(subject?.egressRevision === undefined ? {} : { revision: subject.egressRevision }),
			},
			...revision,
			...signing,
		};
	};

	/**
	 * `egressFor` a sandbox already stored `starting`, for its boot. A failure (the upstream's header values can't be
	 * opened, say) is thrown by `spec`, called as it boots, so it ends in `error`, said so: thrown here, before its boot,
	 * it would leave it `starting` with nothing to end it.
	 */
	const bootEgressFor = (accountId: string, subject: EgressSubject) =>
		egressFor(accountId, subject).then(
			(egress) => ({ spec: () => backendEgressOf(egress), signing: sentSigningOf(egress) }),
			(error: unknown) => ({
				spec: (): ReturnType<typeof backendEgressOf> => {
					throw error;
				},
				signing: {},
			}),
		);

	return {
		environmentsOf,
		resolved,
		egressFor,
		backendEgressOf,
		sentSigningOf,
		bootEgressFor,
		hasPendingSigning,
		signingStateToken,
	};
}
