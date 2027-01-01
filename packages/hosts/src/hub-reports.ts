/**
 * What hosts report on their own, handed to the service: what their egress proxies handled, Git signings, mounts and
 * usage, each checked as far as its shape, and none a reason to drop the host when it can't be kept.
 */
import { loggedAs } from "@kantel/contracts/failure-log";
import { parseMountStatuses, parseMountsAt } from "./facts.ts";
import { type Connection, type SigningBatch, send } from "./hub-connections.ts";
import { isObject } from "./is-object.ts";
import type { HostEgressRecord, HostEvent, HostMountStatus, HostSigningRecord } from "./protocol.ts";

export interface HubReportsOptions {
	/** Where how many signing decisions a host dropped is said. Default `console.log`. */
	readonly log?: (message: string) => void;
	/**
	 * A welcomed host's usage tick (a `usage` message), as it came: the service checks it. A promise answered is the tick
	 * being taken: once it resolves, on a connection whose welcome had `usageAcks`, the hub acknowledges the tick's `seq`
	 * (`usage.ack`). Nothing answered, or a promise that rejects, acknowledges nothing. An ack covers every earlier tick
	 * too, so the promise must resolve only once this tick and every one the host sent before it are taken (the compute
	 * plane holds a tick it couldn't take, and every one after it, until they can be: `ComputeService.recordUsage`).
	 */
	onUsage?(hostId: string, usage: unknown): Promise<unknown> | undefined;
	/** A batch of what a host's egress proxy handled (an `egress` event). */
	onEgress?(hostId: string, records: readonly HostEgressRecord[]): void | Promise<void>;
	/**
	 * A batch of host-side Git signing decisions (a `signing` event). A promise answered is the batch being stored: once it
	 * resolves, the hub acknowledges the batch (`signing.ack`) where the host asked. Nothing answered, or a promise that
	 * rejects, acknowledges nothing, and the host sends it again: each decision's `id` is the same then.
	 */
	onSigning?(hostId: string, records: readonly HostSigningRecord[]): void | Promise<void>;
	/**
	 * A sandbox's mounts changed status (a `sandbox.mounts` event), checked and clipped, with when the host set them
	 * (`HostSandbox.mountsAt`; absent from a host too old to say).
	 */
	onMounts?(
		hostId: string,
		sandboxId: string,
		mounts: readonly HostMountStatus[],
		mountsAt?: number,
	): void | Promise<void>;
}

export interface HubReports {
	egress(hostId: string, records: readonly HostEgressRecord[]): void;
	signing(connection: Connection, said: SigningBatch): void;
	signingDropped(connection: Connection, dropped: unknown): void;
	mounts(hostId: string, event: HostEvent): void;
	takeUsage(connection: Connection, report: object): void;
}

export function createHubReports(options: HubReportsOptions): HubReports {
	const log = options.log ?? ((message: string) => console.log(message));
	const egress = (hostId: string, records: readonly HostEgressRecord[]) => {
		try {
			const kept = options.onEgress?.(hostId, records);
			if (kept instanceof Promise) kept.catch(loggedAs("keeping egress records", hostId));
		} catch (error) {
			loggedAs("keeping egress records", hostId)(error);
			// A log that fails to keep is no reason to drop the host.
		}
	};

	const signing = (connection: Connection, { records, batch }: SigningBatch) => {
		try {
			const kept = options.onSigning?.(connection.hostId, records);
			if (!(kept instanceof Promise)) return;
			kept
				.then(() => {
					if (batch !== undefined) send(connection, { type: "signing.ack", acked: batch });
				})
				// Not stored, or the socket gone meanwhile: a host that asked for the ack sends the batch again.
				.catch(() => undefined);
		} catch {
			// An audit report that fails to keep is no reason to drop the host.
		}
	};

	/** Said as the host's count on this connection doubles, so a host can't fill the log with it. */
	const signingDropped = (connection: Connection, dropped: unknown) => {
		if (typeof dropped !== "number" || !Number.isSafeInteger(dropped) || dropped < 1) return;
		const before = connection.signingDropped;
		connection.signingDropped += dropped;
		if (before > 0 && Math.floor(Math.log2(before)) === Math.floor(Math.log2(connection.signingDropped))) return;
		log(
			`[hosts] host ${connection.hostId} dropped Git signing decisions before they were stored: ${connection.signingDropped} on this connection`,
		);
	};

	/**
	 * A `sandbox.mounts` event: `{ sandboxId, mounts }`, or the sandbox with its `mounts` as a create answers it. One
	 * that isn't shaped so is dropped; a report that fails to keep is no reason to drop the host.
	 */
	const mounts = (hostId: string, event: HostEvent) => {
		if (options.onMounts === undefined) return;
		const fields: { readonly sandboxId?: unknown; readonly mounts?: unknown; readonly mountsAt?: unknown } = event;
		const sandbox: { readonly id?: unknown; readonly mounts?: unknown; readonly mountsAt?: unknown } = isObject(
			event.sandbox,
		)
			? event.sandbox
			: {};
		const sandboxId = typeof fields.sandboxId === "string" ? fields.sandboxId : sandbox.id;
		if (typeof sandboxId !== "string" || sandboxId === "") return;
		const statuses = parseMountStatuses(fields.mounts !== undefined ? fields.mounts : sandbox.mounts);
		if (statuses === undefined) return;
		const at = parseMountsAt(fields.mounts !== undefined ? fields.mountsAt : sandbox.mountsAt);
		try {
			const kept = options.onMounts(hostId, sandboxId, statuses, at);
			if (kept instanceof Promise) kept.catch(loggedAs("keeping mount statuses", hostId));
		} catch (error) {
			loggedAs("keeping mount statuses", hostId)(error);
			// As for egress.
		}
	};

	/**
	 * A usage tick, to the service; with acks on, its `seq` acknowledged once the service has taken it. The service takes
	 * a host's ticks in the order they came, so acks go out in order too; one that would go back is left out.
	 */
	const takeUsage = (connection: Connection, report: object) => {
		const taken = options.onUsage?.(connection.hostId, report);
		const seq = (report as { readonly seq?: unknown }).seq;
		if (!connection.usageAcks || !(taken instanceof Promise)) return;
		if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
			taken.catch(loggedAs("taking usage", connection.hostId));
			return;
		}
		taken.then(
			() => {
				if (connection.closed || seq <= connection.usageAcked) return;
				connection.usageAcked = seq;
				try {
					send(connection, { type: "usage.ack", acked: seq });
				} catch {
					// A socket gone meanwhile: the host sends the tick again on its next connection.
				}
			},
			loggedAs("taking usage", connection.hostId),
		);
	};

	return { egress, signing, signingDropped, mounts, takeUsage };
}
