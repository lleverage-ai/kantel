/** What an account being deleted still has, asked by its last pass once everything has been cleared. */
import type { Collection, ComputeStore } from "../store.ts";

/**
 * The kinds of record a cleared account still has any of. Not those something else sees to the end, which outlive the
 * account on purpose: a revoked host's or key's record, a deleted sticky disk's tombstone (`sweepStickyDisks`), and a
 * snapshot (`expireSnapshots`) or template snapshot (`reconcileAll`) whose bytes are still being deleted.
 */
export async function stillOwned(store: ComputeStore, accountId: string): Promise<string[]> {
	const owned = <T extends { readonly id: string; readonly accountId?: string }>(
		collection: Collection<T>,
		options?: Parameters<Collection<T>["hasAny"]>[1],
	) => collection.hasAny({ accountId } as Partial<T>, options);
	const kinds: Record<string, Promise<boolean>> = {
		sandboxes: owned(store.sandboxes),
		snapshots: owned(store.snapshots, { exclude: { state: ["deleting"] } }),
		bundles: owned(store.bundles),
		hosts: owned(store.hosts, { exclude: { state: ["revoked"] } }),
		"join tokens": owned(store.joinTokens),
		"bucket sources": owned(store.bucketSources),
		"file URLs": owned(store.fileUrls),
		invites: owned(store.invites),
		webhooks: owned(store.webhooks),
		deliveries: owned(store.deliveries),
		"API keys": owned(store.apiKeys, { absent: ["revokedAt"] }),
		environments: owned(store.environments),
		templates: owned(store.templates),
		"template snapshots": owned(store.templateSnapshots, { exclude: { state: ["deleting", "discarded"] } }),
		"GitHub runners": owned(store.githubRunners),
		"runner jobs": owned(store.githubRunnerJobs),
		runners: owned(store.githubRunnerMachines),
		"sticky disks": owned(store.stickyDisks, { absent: ["deletedAt"] }),
		events: owned(store.events),
		"events to deliver": owned(store.eventOutbox),
		egress: owned(store.egress),
		"sandbox samples": owned(store.sandboxSamples),
		telemetry: store.telemetry.hasAny({ id: accountId }),
		"proxy settings": store.proxies.hasAny({ id: accountId }),
		pools: store.pools.hasAny({ owner: accountId }),
	};
	const answers = await Promise.all(Object.values(kinds));
	return Object.keys(kinds).filter((_kind, at) => answers[at] === true);
}
