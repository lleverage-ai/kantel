/**
 * When a sandbox can take a call that needs its machine: the wait for its start and for the work queued on it, and every
 * refusal of one that isn't running or can't be reached.
 *
 * Who may use it is its caller's to say (`sandbox-access.ts`), and is asked here only where the wait says when.
 */
import { KantelError } from "@kantel/contracts";
import type { Activity } from "./activity.ts";
import type { HostRegistry } from "./hosts/host-registry.ts";
import type { LiveFeed } from "./live.ts";
import { withSources } from "./next-step.ts";
import { sandboxNotRunning, sandboxUnresponsive } from "./not-running.ts";
import type { SandboxRecords } from "./sandbox-records.ts";
import { createStartWaits } from "./start-waits.ts";
import type { ComputeStore, StoredSandbox } from "./store.ts";
import { notFound } from "./util.ts";
import type { GatewayWork } from "./work.ts";

export interface SandboxReadyOptions {
	readonly store: Pick<ComputeStore, "snapshots">;
	/** Where the API's routes are served, for the calls a refusal names. */
	readonly apiBasePath: string;
	/** How long a call waits for a sandbox that is starting, and how often it reads it again meanwhile. */
	readonly startHoldMs: number;
	readonly startPollMs: number;
	readonly work: Pick<GatewayWork, "pending" | "settledOn">;
	readonly records: Pick<SandboxRecords, "mustGetSandbox">;
	readonly hosts: Pick<HostRegistry, "requireHostReachable">;
	readonly activity: Pick<Activity, "noteActivity">;
	/** Has a starting sandbox that calls wait for read again as soon as a change of it lands here or through the relay. */
	readonly live?: Pick<LiveFeed, "position" | "watch">;
}

export interface SandboxReady {
	runningOnce(
		read: StoredSandbox,
		may?: Readonly<Record<"hosted" | "waited", (sandbox: StoredSandbox) => Promise<void>>>,
	): Promise<StoredSandbox>;
}

export function createSandboxReady(options: SandboxReadyOptions): SandboxReady {
	const { store, apiBasePath, startHoldMs, startPollMs, live } = options;
	const { pending, settledOn } = options.work;
	const { mustGetSandbox } = options.records;
	const { requireHostReachable } = options.hosts;
	const { noteActivity } = options.activity;

	/** Everyone here who waits for one sandbox's start shares its reads (`start-waits.ts`). */
	const startWaits = createStartWaits({
		pending,
		read: mustGetSandbox,
		pollMs: startPollMs,
		...(live === undefined ? {} : { live }),
	});

	/**
	 * The wait behind `requireRunning`. `may` refuses who may not use the sandbox: `hosted` by the host it is on, each time
	 * it is read, and `waited` by all else, once, where anything was waited for. That comes before the call is told
	 * anything, a refusal included: what became of the sandbox isn't for someone who may no longer see it.
	 */
	async function runningOnce(
		read: StoredSandbox,
		may?: Readonly<Record<"hosted" | "waited", (sandbox: StoredSandbox) => Promise<void>>>,
	): Promise<StoredSandbox> {
		// With work queued on it here, it may have changed since: read again, as what is queued may be a move to go on under.
		let latest = pending.has(read.id) ? await mustGetSandbox(read.id) : read;
		const until = Date.now() + startHoldMs;
		const start = startWaits.begin(latest);
		let waited = false;

		/** Waits until `latest` can take the call, or refuses it. */
		const untilUsable = async (): Promise<void> => {
			for (;;) {
				// Its host isn't connected: refused at once, before waiting for its start (a placed sandbox starting again on a
				// host that went), behind what's queued on it (a stop waits up to minutes for the host), or on anything its guest
				// said, which can't be known now. One not yet placed has no host to ask, and waits for its start as before.
				if (latest.state !== "deleted") {
					await may?.hosted(latest);
					await requireHostReachable(latest);
				}
				if (latest.state === "starting") {
					waited = true;
					const next = await start.next(latest, until);
					if (next === "held") throw sandboxNotRunning(latest, apiBasePath, startHoldMs);
					latest = next;
					continue;
				}
				// Whatever is queued on it here (a stop, a fork of it) ends first, however long that takes. A running sandbox's
				// move, whose first copy is made as it runs on, is used as it is until its move stops it.
				const moving = latest.state === "running" && latest.moving?.from === "running";
				const queued = pending.has(latest.id) && !moving;
				if (queued) {
					waited = true;
					await settledOn(latest.id);
					latest = await mustGetSandbox(latest.id);
					// By what was queued (a start behind a stop): waited for as any start.
					if (latest.state === "starting") continue;
				}
				return refuseUnusable(latest, queued);
			}
		};

		try {
			await untilUsable();
		} catch (error) {
			if (waited) await may?.waited(latest);
			throw error;
		} finally {
			start.end();
		}
		if (waited) await may?.waited(latest);
		// A call that needs it running (a command, its files, a port, SSH, the desktop) is a use of it.
		noteActivity(latest.id, latest);
		return latest;
	}

	/** Refuses a call on `sandbox` unless it runs and can take it. `queued`: its host is to be asked after again. */
	async function refuseUnusable(sandbox: StoredSandbox, queued: boolean): Promise<void> {
		if (sandbox.state === "deleted") throw notFound("sandbox");
		if (sandbox.state !== "running") {
			const [told = sandbox] = await withSources(store.snapshots, [sandbox]);
			throw sandboxNotRunning(told, apiBasePath);
		}
		// Its host went while the call waited: nothing reaches the machine (an SSH or desktop grant would only fail when
		// used).
		if (queued) await requireHostReachable(sandbox);
		// Its guest agent doesn't answer its host: the call would only hang.
		if (sandbox.health === "unresponsive") throw sandboxUnresponsive(sandbox, apiBasePath);
		// Owed a stop (`enforceStop`: its egress as stored isn't what its host enforces) that didn't reach its host: running
		// only until the sweep stops it, and never used meanwhile, its host back or not.
		if (sandbox.stopFor !== undefined) {
			throw new KantelError("conflict", `The sandbox is being stopped: ${sandbox.stopFor}`);
		}
	}

	return { runningOnce };
}
