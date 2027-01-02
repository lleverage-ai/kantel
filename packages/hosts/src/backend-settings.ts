/**
 * What a sandbox is given to run with, as its host takes it: its egress, its mounts, and changes to those, its
 * environment, secrets and Git signing while it runs. It needs calls to the sandbox's host and the key attribution is
 * signed with, and keeps nothing.
 */
import type {
	BackendEgress,
	BackendGitSigning,
	BackendMount,
	BackendMountRefresh,
	SandboxBackend,
} from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import type { BackendCallOptions, BackendCalls } from "./backend-calls.ts";
import {
	HOST_EVENT_TAKEN,
	HOST_FEATURES,
	type HostEgress,
	type HostEnvParams,
	type HostGitSigning,
	HostMethods,
	type HostMount,
	type HostMountStatus,
	type HostMountsRefresh,
	type HostSigningParams,
} from "./protocol.ts";

/**
 * An account's proxy settings as a host's egress: its traffic goes through the host's proxy, which applies the rules,
 * then on to the upstream with the account's headers (held by the host, never the sandbox). Hosts pass traffic to the
 * upstream only with their data-path switch on (`--proxy-data-path`); the rules apply either way.
 */
export function hostEgress(egress: BackendEgress | undefined, attributionKey?: string): HostEgress | undefined {
	if (egress === undefined) return undefined;
	return {
		mode: "proxy",
		allow: [...egress.allow],
		deny: [...egress.deny],
		defaultDeny: egress.defaultAction === "deny",
		...(egress.upstream === undefined
			? {}
			: { upstream: egress.upstream.url, headers: { ...egress.upstream.headers } }),
		...(egress.attribution && attributionKey !== undefined ? { attributionKey } : {}),
		// The hosts to intercept and the version only: the host fetches the values itself (secrets.fetch), so they never
		// ride a create's params, which the host keeps on disk.
		...(egress.protected === undefined
			? {}
			: { protected: { version: egress.protected.version, intercept: [...egress.protected.intercept] } }),
		...(egress.grants === undefined || egress.grants.length === 0
			? {}
			: {
					grants: egress.grants.map((grant) => ({
						action: grant.action,
						host: grant.host,
						...(grant.methods === undefined ? {} : { methods: [...grant.methods] }),
						...(grant.paths === undefined ? {} : { paths: [...grant.paths] }),
						rule: grant.rule,
					})),
				}),
		...(egress.revision === undefined ? {} : { revision: egress.revision }),
	};
}

/** A mount as a host is given it: its source by name only (a digest, a bucket source's ID), never a credential. */
export function hostMount(mount: BackendMount): HostMount {
	const { source } = mount;
	if (source.kind === "bundle") return { path: mount.path, kind: "bundle", digest: source.digest };
	if (source.kind === "manifest") {
		return {
			path: mount.path,
			kind: "manifest",
			bucketSourceId: source.bucketSourceId,
			manifestKey: source.manifestKey,
			digest: source.manifestDigest,
		};
	}
	if (source.kind === "bucket") {
		return {
			path: mount.path,
			kind: "bucket",
			bucketSourceId: source.bucketSourceId,
			prefix: source.prefix,
			...(source.refreshTtlSeconds === undefined ? {} : { refreshTtlSeconds: source.refreshTtlSeconds }),
		};
	}
	// A kind a later release stored, which this one can't hand on as it is: never as another kind.
	const unknown: { readonly kind: string } = source;
	throw new KantelError("not_supported", `This gateway can't mount ${unknown.kind} sources yet`);
}

/** A spec's or boot's mounts for the hosts service; absent when there are none. */
export const mountsOf = (mounts: readonly BackendMount[] | undefined): HostMount[] | undefined =>
	mounts === undefined || mounts.length === 0 ? undefined : mounts.map(hostMount);

export interface BackendSettingsOptions {
	/**
	 * Signs the Kantel-Sandbox and Kantel-Account headers hosts add for an account whose proxy settings ask for
	 * attribution, so its upstream can trust them. Absent, they go unsigned.
	 */
	readonly attributionKey?: string;
	readonly calls: Pick<BackendCalls, "call" | "featuresOf" | "tierOf">;
}

export interface BackendSettings {
	/** A call's `egress` for the host, absent for none. */
	egressOf(egress: BackendEgress | undefined): { egress?: HostEgress };
	readonly methods: Pick<Required<SandboxBackend>, "policyUpdates" | "refreshMounts" | "updateEnv">;
}

/** Has a call say when its host has the change (`HOST_EVENT_TAKEN`). */
const onTaken = (taken: (() => void) | undefined): Pick<BackendCallOptions, "onEvent"> =>
	taken === undefined ? {} : { onEvent: ({ kind }) => kind === HOST_EVENT_TAKEN && taken() };

export function createBackendSettings(options: BackendSettingsOptions): BackendSettings {
	const { call, featuresOf, tierOf } = options.calls;

	const egressOf = (egress: BackendEgress | undefined) => {
		const out = hostEgress(egress, options.attributionKey);
		return out === undefined ? {} : { egress: out };
	};

	return {
		egressOf,
		methods: {
			policyUpdates: {
				async egress(sandboxId, egress, revision, taken) {
					const params = {
						egress: hostEgress(egress, options.attributionKey) ?? null,
						// A null egress is ordered too: the host ignores one older than the egress it has.
						...(revision === undefined ? {} : { revision }),
					};
					await call(sandboxId, "sandbox.egress", params, onTaken(taken));
				},
				async secrets(sandboxId, version) {
					// The host drops its copy; its next request that needs one fetches the new values.
					await call(sandboxId, HostMethods.secrets, { sandboxId, version });
				},
				async signing(sandboxId, signing: BackendGitSigning | null, version: number, taken) {
					const { hostId, tier, placed } = await tierOf(sandboxId);
					if (tier !== "microvm") return;
					if (!(await featuresOf(hostId)).includes(HOST_FEATURES.gitSigning)) {
						if (signing === null) return;
						throw new KantelError(
							"not_supported",
							"This sandbox's host doesn't support host-side Git signing; upgrade its kantel-host first",
						);
					}
					const hostSigning: HostGitSigning | null = signing === null ? null : { ...signing };
					const params: HostSigningParams = { sandboxId, signing: hostSigning, version };
					await call(sandboxId, HostMethods.signing, params, { placed, ...onTaken(taken) });
				},
			},
			async updateEnv(sandboxId, env, taken) {
				// A host from before it could has the sandbox take its new env with its next boot, which sends it.
				const { hostId, placed } = await tierOf(sandboxId);
				if (!(await featuresOf(hostId)).includes(HOST_FEATURES.sandboxEnv)) return;
				const params: HostEnvParams = { sandboxId, env: { ...env } };
				await call(sandboxId, HostMethods.env, params, { placed, ...onTaken(taken) });
			},
			// Asked only of a host that promises a refresh is current when it answers (`mountsSync`): one with bucket mounts
			// from before it would answer with whatever listing it had from the last few seconds.
			async refreshMounts(sandboxId, path): Promise<BackendMountRefresh[]> {
				const { hostId, placed } = await tierOf(sandboxId);
				if (!(await featuresOf(hostId)).includes(HOST_FEATURES.mountsSync)) {
					throw new KantelError("not_supported", "This sandbox's host can't refresh its mounts: update kantel-host");
				}
				const params: HostMountsRefresh = { sandboxId, ...(path === undefined ? {} : { path }), sync: true };
				const statuses = await call<HostMountStatus[] | null>(sandboxId, HostMethods.mountsRefresh, params, { placed });
				return (statuses ?? []).map(({ path, status, error, objects, listedAt }) => ({
					path,
					status,
					...(error === undefined || error === "" ? {} : { error }),
					...(typeof objects === "number" ? { objects } : {}),
					...(typeof listedAt === "number" && listedAt > 0 ? { listedAt } : {}),
				}));
			},
		},
	};
}
