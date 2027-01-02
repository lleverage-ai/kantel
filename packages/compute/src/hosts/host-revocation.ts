/**
 * Revoking a host: its credential ended, its record marked, and its sandboxes said to be out of reach. Each step can be
 * made again, so a revocation whose gateway went part way is finished by the sweep.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { loggedAs } from "@kantel/contracts/failure-log";
import type { SandboxBackend } from "../backend.ts";
import { ANY_TIME, NEVER, SWEEP_AGAIN_MS } from "../due.ts";
import { inErrorFor, mayChangeCause } from "../error-causes.ts";
import type { Events } from "../events.ts";
import { portsAfter } from "../ports-kept.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { SnapshotBytes } from "../snapshots/snapshot-bytes.ts";
import type { ComputeStore, StoredHost, StoredSandbox } from "../store.ts";
import type { TemplateService } from "../templates/templates.ts";
import type { GatewayWork } from "../work.ts";
import type { HostViews } from "./host-views.ts";

/** A host whose credential no running backend holds (an account's own, account hosts off) can't be revoked. */
export const HOST_NOT_REVOCABLE =
	"This host's credential is kept by a part of the deployment that is off (account hosts); turn it on to revoke the host";

/** The states a revoked host's sandbox is moved to `error` from (`strandOn`): a delete under way is left to it. */
const STRANDABLE: readonly computeSchema.SandboxState[] = ["starting", "running", "stopping", "stopped", "paused"];

export interface HostRevocationOptions {
	readonly store: ComputeStore;
	readonly backend: Pick<SandboxBackend, "capabilities" | "joinedHosts" | "scheduler">;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly records: Pick<SandboxRecords, "withState">;
	readonly templates: Pick<TemplateService, "markDirty">;
	readonly snapshotBytes: Pick<SnapshotBytes, "keepEverySnapshotsCopies">;
	readonly saying: Events["saying"];
	/** Asks the deployment to wake at a time, for a revocation to be finished. */
	readonly wake: (at: number) => Promise<void>;
	/** The host as the API answers it, once revoked. */
	readonly changedView: HostViews["changedView"];
}

export interface HostRevocation {
	revokeStoredHost(host: StoredHost): Promise<computeSchema.Host>;
	/**
	 * Finishes each revocation whose gateway went, or failed, after it ended the host's credential. Answers when to look
	 * again: any time with one that couldn't be finished, else `NEVER`.
	 */
	finishRevocations(): Promise<number>;
}

export function createHostRevocation(options: HostRevocationOptions): HostRevocation {
	const { store, backend, now, templates, saying, wake, changedView } = options;
	const { keepGoing } = options.work;
	const { withState } = options.records;
	const { keepEverySnapshotsCopies } = options.snapshotBytes;

	/**
	 * Revokes a host: its credential ended first and at once, then what follows from that (`finishRevocation`). A wake is
	 * asked for as it begins, without holding that up: should this gateway go, the sweep finishes it (`finishRevocations`).
	 */
	async function revokeStoredHost(host: StoredHost): Promise<computeSchema.Host> {
		const woken = wake(now() + SWEEP_AGAIN_MS).catch(loggedAs("waking for a revocation", host.id));
		if (backend.joinedHosts !== undefined) await backend.joinedHosts.revoke(host.id);
		else if (!(await backend.capabilities()).hosts.some((known) => known.id === host.id)) {
			// Its credential is with a backend that isn't running here now (account hosts, switched off): marked revoked,
			// it would still sign in once that backend is back.
			throw new KantelError("unavailable", HOST_NOT_REVOCABLE);
		}
		await woken;
		return changedView(host, (await finishRevocation(host.id)) ?? { ...host, state: "revoked" });
	}

	/**
	 * What follows the end of a host's credential: its record `revoked`, and its sandboxes marked as out of reach
	 * (`strandOn`), which the record says it owes until they are. Each step can be made again, by two gateways at once too.
	 */
	async function finishRevocation(hostId: string): Promise<StoredHost | undefined> {
		await store.hosts.update(hostId, (current) => ({ ...current, state: "revoked", strandOwed: true }));
		templates.markDirty();
		await strandOn(hostId);
		const revoked = await store.hosts.update(hostId, ({ strandOwed: _stranded, ...current }) => current);
		// Its copies of saved snapshots no longer count: each is made again on another host from the one left.
		keepGoing(keepEverySnapshotsCopies(), "snapshot-copies");
		return revoked;
	}

	/** Those the backend has revoked and whose record doesn't say so, and those whose record owes the rest. */
	async function finishRevocations(): Promise<number> {
		const [{ revokedHosts = [] }, recorded] = await Promise.all([
			backend.capabilities(),
			store.hosts.list({ state: "revoked" }),
		]);
		const known = new Set(recorded.map((host) => host.id));
		const id = revokedHosts.filter((hostId) => !known.has(hostId));
		// One revoked before it was ever listed here has no record, and nothing to finish.
		const unmarked = id.length === 0 ? [] : await store.hosts.list(undefined, { id });
		const owed = [...unmarked, ...recorded.filter((host) => host.strandOwed === true)];
		const ends = await Promise.allSettled(owed.map((host) => finishRevocation(host.id)));
		return ends.some((end) => end.status === "rejected") ? ANY_TIME : NEVER;
	}

	/**
	 * The sandboxes of a revoked host: it never connects again, so none of them can be reached, run or started there, and
	 * none is claimed to. Each whose record names the host is `error`, saying so, for its owner to delete, which writes it
	 * off; one being deleted is left to its delete. A first create or fork under way there doesn't name its host until
	 * its boot writes `running`: it is found by where its backend placed it (recorded before the host was asked to make
	 * it), and marked (`strandedOn`) rather than moved, because only its boot knows which host it ends up on. Its boot's
	 * one move from `starting` is then `error` if that host is marked (`boot`). So is one a move has taken there, or is
	 * taking there, whose record names the host it left until its move is published. A boot that writes `running` before the
	 * scan's write is found here by its host either way.
	 *
	 * A lookup or write that fails fails the revocation, its host revoked already, and leaves the rest to the sweep.
	 */
	async function strandOn(hostId: string): Promise<void> {
		const placedHere = new Set<string>();
		const { scheduler } = backend;
		if (scheduler !== undefined) {
			if ("placedIdsOn" in scheduler && scheduler.placedIdsOn !== undefined) {
				const [occupied, moving] = await Promise.all([
					scheduler.placedIdsOn(hostId),
					store.listUnattributedSandboxes({ states: ["starting"], movingTo: hostId }),
				]);
				for (const id of occupied) placedHere.add(id);
				for (const { id } of moving) placedHere.add(id);
			} else {
				const unattributed = await store.listUnattributedSandboxes({
					states: ["starting"],
					includeMoving: true,
				});
				for (const sandbox of unattributed) {
					if (sandbox.movingTo === hostId || (await scheduler.placedOn(sandbox.id)) === hostId) {
						placedHere.add(sandbox.id);
					}
				}
			}
		}
		const onHost = await store.listHostConnectionSandboxes(hostId);
		const ids = [...new Set([...onHost.map((sandbox) => sandbox.id), ...placedHere])];
		for (const id of ids) {
			// From whatever it is when written, not as listed: a boot or stop that lands in between is still caught.
			const strand = (current: StoredSandbox): StoredSandbox | undefined => {
				// A move under way stays as it is, for its gateway or the sweep to settle: its outcome (a copy running on
				// another host, perhaps) is known only from its hosts, and settlement allows for its source being revoked.
				if (current.moving !== undefined && (current.state === "starting" || current.state === "running")) {
					// Either of its hosts revoked: kept, so whichever it ends up on, that is published (`restoreMove`, `boot`).
					if ((current.hostId !== hostId && !placedHere.has(id)) || current.strandedOn?.includes(hostId) === true)
						return undefined;
					return { ...current, strandedOn: [...(current.strandedOn ?? []), hostId] };
				}
				if (current.hostId === hostId && STRANDABLE.includes(current.state)) {
					return withState(current, "error", {
						...inErrorFor("host_revoked"),
						...portsAfter("host revoked"),
						createdOwed: undefined,
					});
				}
				// In `error` already, for what a resume could have mended until now: no event, as its state is as it was.
				if (current.hostId === hostId && mayChangeCause(current)) {
					return { ...current, ...inErrorFor("host_revoked") };
				}
				if (current.hostId === undefined && current.state === "starting") {
					if (current.strandedOn?.includes(hostId) === true) return undefined;
					return { ...current, strandedOn: [...(current.strandedOn ?? []), hostId] };
				}
				// Moved on since (deleted, being deleted, on another host now): left.
				return undefined;
			};
			const says = saying((written, was) =>
				written.state === was.state
					? []
					: [{ type: "sandbox.error", data: { previousState: was.state, reason: written.reason } }],
			);
			await store.sandboxes.update(id, strand, undefined, says);
		}
	}

	return { revokeStoredHost, finishRevocations };
}
