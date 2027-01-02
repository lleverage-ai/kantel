/**
 * What a host tells the service of itself and its sandboxes over its link: that it connected or went, that a guest stopped
 * answering or a VM ended, its mounts' statuses and what its disks hold. Each is checked against the sandbox's record, so
 * only its own host is heard. It needs the records and whoever acts on such news, and keeps nothing.
 */
import { KantelError } from "@kantel/contracts";
import type { SandboxBackend } from "../backend.ts";
import { unresponsiveReason } from "../boots.ts";
import { ranInGoneMemory } from "../commands/command-ends.ts";
import type { Commands } from "../commands/commands.ts";
import type { DiskHolders } from "../disks/disk-holders.ts";
import { ENDED_SETTLES_MS } from "../due.ts";
import { BACK_ON_HOST_REASON, inErrorFor, mayChangeCause } from "../error-causes.ts";
import type { Events } from "../events.ts";
import type { LiveFeed } from "../live.ts";
import { reportMountStatuses } from "../mounts/mount-statuses.ts";
import { portsAfter } from "../ports-kept.ts";
import type { SandboxRecords } from "../sandbox-records.ts";
import type { ComputeService } from "../service-types.ts";
import type { SnapshotBytes } from "../snapshots/snapshot-bytes.ts";
import type { Stops } from "../stops.ts";
import type { ComputeStore, StoredSandbox } from "../store.ts";
import type { TemplateChanges } from "../templates/template-changes.ts";
import type { Wakes } from "../wakes.ts";
import type { GatewayWork } from "../work.ts";
import type { LostHosts } from "./lost-hosts.ts";

/**
 * Why a running sandbox whose host ended its VM (`ComputeService.reportExit`) is in `error`: the host's words (its memory
 * guard stopped it, the kernel killed it at the host's memory limit, it crashed, the host restarted), and what to do. Its
 * disk is kept on its host, so a start boots it from there.
 */
export function hostExitReason(reported: string | undefined): string {
	const said = reported?.trim().replace(/\.$/, "").slice(0, 1000) ?? "";
	const why = said === "" ? "Its host stopped its VM" : `${said.charAt(0).toUpperCase()}${said.slice(1)}`;
	return `${why}. Start it again to boot it from its disk, which is kept`;
}

/** When a host said something of a sandbox, and whether it has said nothing of it since. */
interface SaidLate {
	readonly at: number;
	readonly isNewest?: () => boolean;
}

/**
 * Whether what a host said of a machine may be of the run begun at `startedAt`. Begun after it was said, or in the same
 * millisecond, it still may: a run begins once Kantel publishes its boot, which its machine may have ended by. But a host
 * says that a machine runs before it answers the boot, so once a later machine's run is published, the host has said
 * something since.
 */
const mayBeOf = ({ at, isNewest }: SaidLate, startedAt: number): boolean => startedAt < at || isNewest?.() === true;

/** What the commands that ran on a machine that ended, for `reason` (its sandbox's from then on), are killed saying. */
const endedSaying = (reason: string | undefined): string =>
	`kantel: killed: the sandbox's machine ended, and its processes with it${reason === undefined ? "" : `: ${reason}`}\n`;

export interface HostReportsOptions {
	readonly store: ComputeStore;
	readonly backend: Pick<SandboxBackend, "scheduler">;
	readonly now: () => number;
	readonly live: Pick<LiveFeed, "publish">;
	readonly work: Pick<GatewayWork, "closed" | "keepGoing" | "pending" | "track">;
	readonly records: Pick<SandboxRecords, "droppedMemory" | "transition" | "withState">;
	readonly wakes: Pick<Wakes, "wake">;
	readonly commands: Pick<Commands, "killCommandsOf">;
	readonly stops: Pick<Stops, "finishOwedDelete">;
	readonly lostHosts: Pick<LostHosts, "hostLostAfter">;
	readonly diskHolders: Pick<DiskHolders, "forgetHost" | "recordHoldings">;
	readonly snapshotBytes: Pick<SnapshotBytes, "keepCopiesOf">;
	readonly templates: Pick<TemplateChanges, "markDirty">;
	readonly saying: Events["saying"];
	/** Tells the GitHub runner broker that a host takes sandboxes again. */
	readonly tellRunnersOfHost: (hostId: string) => Promise<void>;
}

export type HostReports = Pick<
	ComputeService,
	| "recordHoldings"
	| "reportBack"
	| "reportExit"
	| "reportGone"
	| "reportHealth"
	| "reportHostConnection"
	| "reportMounts"
>;

export function createHostReports(options: HostReportsOptions): HostReports {
	const { store, backend, now, live, diskHolders, templates, saying, tellRunnersOfHost } = options;
	const { closed, keepGoing, pending, track } = options.work;
	const { droppedMemory, transition, withState } = options.records;
	const { wake } = options.wakes;
	const { killCommandsOf } = options.commands;
	const { finishOwedDelete } = options.stops;
	const { hostLostAfter } = options.lostHosts;
	const { keepCopiesOf } = options.snapshotBytes;

	/**
	 * `ComputeService.reportHealth`: a running sandbox whose guest agent its host says doesn't answer stays `running`
	 * (its machine is up: its egress, auto-stop, idle stop and allocation go on as for any running sandbox) with `health`
	 * `unresponsive` and the host's reason, and its commands and files are refused at once (`sandbox_unresponsive`)
	 * rather than left to hang. Recover it (a reset that keeps its disk), or stop and start it; its agent answering
	 * again makes it `ok`. Reports are ordered by `healthAt`, the host's clock when it set them: one no later than the
	 * last taken is dropped, so a delayed report never undoes a newer one.
	 */
	async function reportHealth(
		hostId: string,
		sandboxId: string,
		health: string | undefined,
		reason: string | undefined,
		healthAt?: number,
	): Promise<void> {
		const unresponsive = health === "unresponsive";
		const at = typeof healthAt === "number" && Number.isSafeInteger(healthAt) && healthAt > 0 ? healthAt : undefined;
		const heard = (current: StoredSandbox): StoredSandbox | undefined => {
			if (current.hostId !== hostId || current.state !== "running") return undefined;
			// An earlier machine's, said late: both stamps are that host's clock (`reportExit`).
			if (at !== undefined && current.machineAt !== undefined && at < current.machineAt) return undefined;
			// Ordered: one no later than the last taken is older. An unstamped one (a host that doesn't stamp them) never
			// replaces a stamped one.
			if (current.healthAt !== undefined && (at === undefined || at <= current.healthAt)) return undefined;
			const stamped = at === undefined ? {} : { healthAt: at };
			if (unresponsive) {
				const why = unresponsiveReason(reason);
				if (current.health === "unresponsive" && current.reason === why)
					return at === undefined ? undefined : { ...current, ...stamped };
				return { ...current, ...stamped, health: "unresponsive", reason: why };
			}
			if (current.health !== "unresponsive") return at === undefined ? undefined : { ...current, ...stamped };
			return { ...current, ...stamped, health: "ok", reason: undefined };
		};
		const says = saying((written, was) =>
			(written.health === "unresponsive") === (was.health === "unresponsive")
				? []
				: written.health === "unresponsive"
					? [{ type: "sandbox.degraded", data: { reason: written.reason } }]
					: [{ type: "sandbox.recovered", data: { reason: "Its guest agent answers again" } }],
		);
		await store.sandboxes.update(sandboxId, heard, undefined, says);
	}

	/** `ComputeService.reportHostConnection`: its sandboxes, published as they are, for a console to read again. */
	async function reportHostConnection(hostId: string, connected: boolean): Promise<void> {
		templates.markDirty();
		diskHolders.forgetHost(hostId);
		// Should it not come back.
		if (!connected && !closed.aborted && backend.scheduler !== undefined) {
			wake(now() + hostLostAfter).catch((error: unknown) =>
				console.error("kantel: could not schedule lost-host wake", error),
			);
		}
		// Never its deleted sandboxes, which it isn't told of anyway: every host connects again at once after the stack
		// object restarts, and a runner pool's host has thousands.
		for (const sandbox of await store.listHostConnectionSandboxes(hostId)) {
			if (sandbox.state === "deleted") continue;
			live.publish(
				{
					sandboxId: sandbox.id,
					accountId: sandbox.accountId,
					state: sandbox.state,
					previousState: sandbox.state,
					at: now(),
				},
				sandbox,
			);
			// A delete that couldn't reach this host while it was away (or was interrupted mid-retry) is finished once the host
			// reconnects (#967).
			if (
				connected &&
				(sandbox.state === "error" || sandbox.state === "deleting") &&
				sandbox.hasDeleteOwed === true &&
				!pending.has(sandbox.id)
			) {
				keepGoing(
					store.sandboxes.get(sandbox.id).then((full) => (full === undefined ? undefined : finishOwedDelete(full))),
					"owed-delete",
					sandbox.id,
				);
			}
		}
		if (connected) await tellRunnersOfHost(hostId);
	}

	/**
	 * `ComputeService.reportExit`: a running sandbox whose host ended its VM is in `error`, saying why, rather than left
	 * `running` until something else touches it. Its run ends (`withState`), its ports go (an exposure ends with its next
	 * boot), and the commands Kantel had running on that machine are ended. Its disk is kept on its host, so a start
	 * boots it from there; a stop or delete works from `error` too.
	 */
	async function reportExit(
		hostId: string,
		sandboxId: string,
		error: string | undefined,
		healthAt?: number,
		said?: SaidLate & { readonly still: () => Promise<boolean> },
	): Promise<void> {
		const at = typeof healthAt === "number" && Number.isSafeInteger(healthAt) && healthAt > 0 ? healthAt : undefined;
		// This run's machine: both stamps are that host's clock, and a machine's stamps only move on, so one before the
		// run's machine started is an earlier machine's (a delayed event, or one from before a reconnect). A run whose
		// machine was stamped is on a host that stamps every exit, so a report without one is stale too; only a run booted
		// by a host that names no machine (one from before it did) takes an unstamped report, and only one it can be of.
		const found = await ended(
			hostId,
			sandboxId,
			{ reason: hostExitReason(error) },
			({ machineAt, startedAt = 0 }) =>
				machineAt === undefined ? said === undefined || mayBeOf(said, startedAt) : at !== undefined && at >= machineAt,
			said?.still,
		);
		// It may be of the very machine being booted, whose boot would then be published over it: kept by whoever heard it,
		// to be told again once that is done. Should it be an earlier machine's, the host says that the new one runs first.
		if (found?.state === "starting" && (found.hostId ?? hostId) === hostId) {
			throw new KantelError("unavailable", "The sandbox is being started, and its end is told once it has been");
		}
	}

	/**
	 * Puts a sandbox `running` on `hostId` in `error`, saying `why`, where `itsMachine` says its run's is the one that ended.
	 * Answers it as it was where that changed nothing.
	 * With a cause, it is why one in `error` already is from now on too: no event, as its state is as it was.
	 *
	 * Its commands' processes went with the machine's memory, and the same write says so (`memoryDropped`): they are ended
	 * straight after, once their host has been asked how each did, or by a read or sweep from `ENDED_SETTLES_MS` on should
	 * this gateway go first. One started on a later machine is of a later memory, so none of those ever ends it.
	 */
	async function ended(
		hostId: string,
		sandboxId: string,
		why: Pick<StoredSandbox, "errorCause" | "reason">,
		itsMachine: (sandbox: StoredSandbox) => boolean,
		/** Whether what is reported stands yet, asked last. */
		still: () => Promise<boolean> = async () => true,
	): Promise<StoredSandbox | undefined> {
		if (!(await still())) return undefined;
		const killedSaying = endedSaying(why.reason);
		const result = await transition(
			sandboxId,
			why.errorCause === undefined ? "running" : ["running", "error"],
			(current) =>
				current.state === "running"
					? withState(current, "error", {
							...why,
							...portsAfter("exit"),
							...droppedMemory(current, killedSaying, now() + ENDED_SETTLES_MS),
						})
					: { ...current, ...why },
			(current) =>
				current.hostId === hostId &&
				itsMachine(current) &&
				(current.state === "running" || (mayChangeCause(current) && current.errorCause !== why.errorCause)),
			saying((_, was) =>
				was.state === "running"
					? [{ type: "sandbox.error", data: { previousState: "running", reason: why.reason } }]
					: [],
			),
		).catch((cause: unknown) => {
			if (cause instanceof KantelError && cause.code === "not_found") return undefined;
			throw cause;
		});
		if (result !== undefined && "lost" in result) return result.lost;
		if (result === undefined || result.was.state !== "running") return undefined;
		const { moved } = result;
		// In the background: each is asked of its host first, which may take a while, and the report (a host's hello) needn't
		// wait for that.
		keepGoing(
			track([sandboxId], async () => {
				const listed = (await store.unendedCommands(sandboxId)).filter((command) => ranInGoneMemory(command, moved));
				await killCommandsOf(sandboxId, { listed, note: killedSaying });
			}),
			"kill-commands",
		);
		return undefined;
	}

	/** `ComputeService.reportBack`: in `error` still, as nothing runs it, and no longer for its host not having it. */
	async function reportBack(
		hostId: string,
		sandboxId: string,
		{ still }: { readonly still: () => Promise<boolean> },
	): Promise<void> {
		if (!(await still())) return;
		await store.sandboxes.update(sandboxId, (current) =>
			current.hostId === hostId && current.errorCause === "gone_from_host" && mayChangeCause(current)
				? { ...current, errorCause: undefined, reason: BACK_ON_HOST_REASON }
				: undefined,
		);
	}

	return {
		reportHealth,
		reportExit,
		async reportGone(hostId, sandboxId, { still, ...said }) {
			const why = inErrorFor("gone_from_host");
			await ended(hostId, sandboxId, why, ({ startedAt = 0 }) => mayBeOf(said, startedAt), still);
		},
		reportBack,
		reportHostConnection,

		async reportMounts(hostId, sandboxId, statuses, mountsAt) {
			// Kept even with mounts off now: a sandbox made while they were on still has them.
			await reportMountStatuses(store, hostId, sandboxId, statuses, mountsAt);
		},

		recordHoldings: async (hostId, at, report) => {
			// A save its host has mapped, or a copy one has fetched: its copies are counted now, so a second is asked for at once.
			const held: string[] = [];
			const changed = await diskHolders.recordHoldings(hostId, at, report, (ref) => held.push(ref));
			if (held.length > 0) keepGoing(keepCopiesOf(held), "snapshot-copies");
			if (changed && (report.objects?.template !== undefined || report.objects?.rootfs !== undefined)) {
				templates.markDirty();
			}
		},
	};
}
