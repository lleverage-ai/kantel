/**
 * What one scan of the sweep works on: a small summary of every live sandbox, read at once, and what else its passes
 * need, each read once and only when the first asks for it. Nothing is kept from one scan to the next.
 */
import { SWEEP_AGAIN_MS } from "../due.ts";
import { signingIn } from "../egress/egress-resolution.ts";
import { environmentIdsOf } from "../environments/environment-resolution.ts";
import type { HostRegistry } from "../hosts/host-registry.ts";
import type {
	ComputeStore,
	EnvironmentSigning,
	StoredSandbox,
	SWEEP_SANDBOX_STATES,
	SweepSandboxSummary,
} from "../store.ts";
import type { Wakes } from "../wakes.ts";
import type { GatewayWork } from "../work.ts";

/** One scan of the sweep: what it read, for each of its passes, and what they leave. */
export interface Scan {
	readonly at: number;
	readonly byState: Record<(typeof SWEEP_SANDBOX_STATES)[number], SweepSandboxSummary[]>;
	/** Every sandbox read, as the scan last wrote it: when the next sweep is due comes from these. */
	readonly latestSummaries: Map<string, SweepSandboxSummary>;
	/** The full records read so far, each once (`load`). */
	readonly loaded: Map<string, Promise<StoredSandbox | undefined>>;
	readonly load: (id: string) => Promise<StoredSandbox | undefined>;
	/** The hosts connected now, asked once, where a pass first needs them. */
	readonly connected: () => Promise<Set<string>>;
	/** A sandbox's environments' signing versions; undefined where they couldn't be read, for a later sweep to. */
	readonly signingOf: (
		sandbox: Pick<StoredSandbox, "environmentId" | "environmentIds">,
	) => Promise<EnvironmentSigning[] | undefined>;
	/** The settlements it started, which a sweep that isn't `scanOnly` waits for. */
	readonly settlements: Promise<unknown>[];
}

export interface ScansOptions {
	readonly store: ComputeStore;
	readonly now: () => number;
	readonly work: Pick<GatewayWork, "keepGoing">;
	readonly wakes: Pick<Wakes, "wakeLater">;
	readonly hosts: Pick<HostRegistry, "connectedHosts">;
}

export interface Scans {
	signingById(
		sandboxes: readonly Pick<StoredSandbox, "environmentId" | "environmentIds">[],
	): Promise<ReadonlyMap<string, EnvironmentSigning> | undefined>;
	readScan(at: number, settlements: Promise<unknown>[]): Promise<Scan>;
}

export function createScans(options: ScansOptions): Scans {
	const { store, now } = options;
	const { keepGoing } = options.work;
	const { wakeLater } = options.wakes;
	const { connectedHosts } = options.hosts;

	/**
	 * The signing versions of these sandboxes' environments, by ID. Nothing else a sweep does waits on them, so a failure
	 * to read them is logged and answered as undefined, and a sweep is asked for to read them again.
	 */
	async function signingById(
		sandboxes: readonly Pick<StoredSandbox, "environmentId" | "environmentIds">[],
	): Promise<ReadonlyMap<string, EnvironmentSigning> | undefined> {
		const reading = store.environmentSigning([...new Set(sandboxes.flatMap(environmentIdsOf))]);
		keepGoing(reading, "signing-versions");
		return reading.catch(() => {
			wakeLater(now() + SWEEP_AGAIN_MS);
			return undefined;
		});
	}

	/**
	 * Reads what a scan works on: one indexed read of every live sandbox state, projecting only the small fields the sweep
	 * checks; a full record (with its day of metric samples) is loaded only for a sandbox that actually needs action.
	 */
	async function readScan(at: number, settlements: Promise<unknown>[]): Promise<Scan> {
		const byState: Scan["byState"] = { starting: [], stopping: [], error: [], deleting: [], running: [] };
		const latestSummaries = new Map<string, SweepSandboxSummary>();
		for (const summary of await store.listSandboxesForSweep()) {
			latestSummaries.set(summary.id, summary);
			if (summary.state in byState) byState[summary.state as (typeof SWEEP_SANDBOX_STATES)[number]].push(summary);
		}
		const loaded: Scan["loaded"] = new Map();
		const load = (id: string): Promise<StoredSandbox | undefined> => {
			let read = loaded.get(id);
			if (read === undefined) {
				read = store.sandboxes.get(id);
				loaded.set(id, read);
			}
			return read;
		};
		let hosts: Promise<Set<string>> | undefined;
		const connected = () => (hosts ??= connectedHosts());
		// Every live microVM's, read at once as the first is asked for: what a signing key is looked for in.
		let signing: ReturnType<typeof signingById> | undefined;
		const signingOf: Scan["signingOf"] = async (sandbox) => {
			if (environmentIdsOf(sandbox).length === 0) return [];
			signing ??= signingById(
				[byState.starting, byState.stopping, byState.error, byState.running]
					.flat()
					.filter(({ type }) => type === "microvm"),
			);
			const read = await signing;
			return read && signingIn(read, sandbox);
		};
		return { at, byState, latestSummaries, loaded, load, connected, signingOf, settlements };
	}

	return { signingById, readScan };
}
