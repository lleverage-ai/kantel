/**
 * Signs of room, told to the integrations whose kinds wait for it there: what they wait for is on their records
 * (`runner-room.ts`). It needs those records, what a host has room for, and the passes, one of which uses each sign. It
 * keeps the signs not recorded yet.
 */

import type { ComputeStore } from "../store.ts";
import { messageOf } from "../util.ts";
import { withWait } from "./runner-lease.ts";
import type { RunnerPasses } from "./runner-passes.ts";
import { hostsKey, signed } from "./runner-room.ts";

/** A sign of room: a sandbox left a host, or (`many`) a host connected or was undrained. */
export interface RoomSign {
	readonly hostId: string;
	readonly poolId?: string;
	/** The sandbox's account, whose limit it no longer counts against. */
	readonly accountId?: string;
	readonly many?: boolean;
}

/** A sign of room for the kinds on one set of hosts (`hostsKey`). */
interface ToldSign {
	readonly key: string;
	readonly sign: RoomSign;
}

export interface HostRoom {
	readonly labels: { readonly [key: string]: string };
	readonly counted: boolean;
}

export interface RunnerSignsOptions {
	readonly store: Pick<ComputeStore, "githubRunners">;
	readonly now: () => number;
	readonly log: (message: string) => void;
	/** Asks the deployment to run a pass at `at` (`ComputeServiceOptions.wakeAt`). */
	readonly wakeAt?: (at: number) => Promise<void> | void;
	/**
	 * Of a sign of room (`freed`), asked only when an integration may be waiting for it: the host's labels, and whether
	 * what a sandbox gave back counts there at once (vCPUs under a pool's cap) or once its host has reported (memory).
	 * Undefined for a host that takes no sandboxes now.
	 */
	readonly roomAt: (sign: RoomSign) => Promise<HostRoom | undefined>;
	readonly background: (work: Promise<unknown>) => void;
	readonly passes: Pick<RunnerPasses, "kick" | "seen">;
}

export interface RunnerSigns {
	/** There may be room: told to the integrations waiting for it there, at the cost of one read of each that isn't. */
	freed(sign: RoomSign): void;
}

export function createRunnerSigns(options: RunnerSignsOptions): RunnerSigns {
	const { store, now, log, background } = options;
	const { kick, seen } = options.passes;
	/** Signs of room not recorded yet, and the integrations whose are being: each write takes all that came meanwhile. */
	const signs = new Map<string, ToldSign[]>();
	const signing = new Set<string>();

	/** Records the signs of room that came for an integration, a batch at a time, each all that came meanwhile. */
	async function takeSigns(integrationId: string): Promise<void> {
		if (signing.has(integrationId)) return;
		signing.add(integrationId);
		for (let batch = signs.get(integrationId); batch !== undefined; batch = signs.get(integrationId)) {
			signs.delete(integrationId);
			await recordSigns(integrationId, batch).catch((error: unknown) =>
				log(`[github-runners] ${integrationId}: a sign of room: ${messageOf(error)}`),
			);
		}
		// In the same turn as none were left, so a sign that comes from here on is taken by its own call.
		signing.delete(integrationId);
	}

	/**
	 * Records signs of room in one write: only while the integration waits for room there, or has runners starting that
	 * may yet be refused. Then a pass uses them.
	 */
	async function recordSigns(integrationId: string, told: readonly ToldSign[]): Promise<void> {
		let dueAt = Number.POSITIVE_INFINITY;
		// Read first: most of the time nothing waits, and nothing more is read or written.
		const latest = await store.githubRunners.get(integrationId);
		if (latest === undefined || (latest.making !== true && !told.some(({ key }) => latest.backoff?.[key]))) return;
		const rooms = await Promise.all(told.map(({ sign }) => options.roomAt(sign)));
		await store.githubRunners.update(
			integrationId,
			(current) => {
				dueAt = Number.POSITIVE_INFINITY;
				let next = current;
				told.forEach(({ key, sign }, at) => {
					const wait = current.backoff?.[key];
					if (wait === undefined && current.making !== true) return;
					const host = rooms[at];
					const required: [string, string][] = JSON.parse(key)[1];
					const here = host !== undefined && required.every(([name, value]) => host.labels[name] === value);
					// An account at its limit has room for one more, at once, only as a sandbox of its own goes, whichever host
					// that left: another account's, or a host that came, takes nothing off what it runs.
					const limited = wait?.room?.account === true;
					if (limited ? sign.many === true || sign.accountId !== current.accountId : !here) return;
					const counted = limited || host?.counted === true;
					next = withWait(next, key, (before) => signed(before, { many: sign.many === true, counted }, now()));
					if (wait === undefined) return;
					dueAt = Math.min(dueAt, ...(next.backoff?.[key]?.room?.signs.map(({ from }) => from) ?? []));
				});
				return next === current ? undefined : next;
			},
			latest,
		);
		if (dueAt <= now()) kick(integrationId);
		else if (dueAt < Number.POSITIVE_INFINITY) await options.wakeAt?.(dueAt);
	}

	return {
		freed(sign) {
			for (const record of seen.values()) {
				const keys = new Set(
					record.pools
						.filter(
							(kind) =>
								kind.poolId === sign.poolId ||
								(record.accountId === sign.accountId && record.backoff?.[hostsKey(kind)]?.room?.account === true),
						)
						.map(hostsKey),
				);
				if (keys.size === 0) continue;
				signs.set(record.id, [...(signs.get(record.id) ?? []), ...[...keys].map((key) => ({ key, sign }))]);
				if (!signing.has(record.id)) background(takeSigns(record.id));
			}
		},
	};
}
