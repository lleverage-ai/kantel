/** What is asked of a placed sandbox on its host: any method, a port and a file as streams. */
import { type Clock, KantelError } from "@kantel/contracts";
import type { OnHost } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost, leftOnHost } from "./host-errors.ts";
import type { CallOptions } from "./hub-calls.ts";
import type { PortStream } from "./hub-streams.ts";
import { shortId } from "./ids.ts";
import { type PlacementRecords, requirePlaced, type SandboxAt, type SpokenOn } from "./placement-records.ts";
import { HostMethods } from "./protocol.ts";
import type { SaidSince } from "./said-since.ts";
import type { HostsService } from "./service.ts";
import type { HostStore, PlacementRecord, SaidOn } from "./store.ts";

/** The calls a host answers with the sandbox as it is then, or (a stop) that it is stopped. */
const STATED: ReadonlySet<string> = new Set([HostMethods.get, HostMethods.start, HostMethods.resume, HostMethods.stop]);

export function createSandboxCalls({
	store,
	hub,
	onHost,
	records: { placementOf, sendsBy, readAt, applyReport },
	spokenOn,
	compute,
	clock,
	saidSince,
}: {
	readonly store: HostStore;
	readonly hub: ReliableHub;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "placementOf" | "sendsBy" | "readAt" | "applyReport">;
	readonly spokenOn: SpokenOn;
	readonly compute: LinkedCompute;
	readonly clock: Clock;
	readonly saidSince: Pick<SaidSince, "follow">;
}): Pick<HostsService["sandboxes"], "call" | "openPort" | "openFile"> {
	/**
	 * Where a sandbox is, for a call or a stream: as its caller has read it (`at`), or as read now, and what refuses each
	 * send once it is no longer that. Refused at once where it isn't there already, but to what only `asks` whether it is.
	 * With `stated`, it is read now whatever the caller has read, for the answer to be applied to, and must still be that.
	 */
	const sending = async (
		sandboxId: string,
		{ hostId, placed, waited }: SandboxAt = {},
		{ asks = false, stated = false } = {},
	) => {
		const named = placed ?? (hostId === undefined ? undefined : { hostId });
		const placement = named === undefined || stated ? await placementOf(sandboxId) : undefined;
		const at = named ?? (placement as PlacementRecord);
		if (placement !== undefined) requirePlaced(placement, at, asks);
		// Whoever names the host alone, or what it read elsewhere, has done so just now.
		const since = readAt(placement ?? at) ?? Infinity;
		const sent = { sandboxId, hostId: at.hostId, since, waited: waited === true && placement === undefined };
		const onSend = sendsBy(sent, (latest) => requirePlaced(latest, at, asks));
		return { hostId: at.hostId, placement, onSend };
	};

	return {
		async call<T>(sandboxId: string, method: string, params: object = {}, callOptions?: CallOptions & SandboxAt) {
			if (
				method === HostMethods.create ||
				method === HostMethods.fork ||
				method === HostMethods.portOpen ||
				method === HostMethods.fileOpen
			) {
				throw new KantelError("invalid", `${method} has its own entry point`);
			}
			if (method.startsWith("host.")) throw new KantelError("forbidden", "Host methods aren't a sandbox's");
			const { hostId: knownHostId, placed: known, waited, ...hubOptions } = callOptions ?? {};
			const sent = await sending(
				sandboxId,
				{ hostId: knownHostId, placed: known, waited },
				{ asks: method === HostMethods.get, stated: STATED.has(method) },
			);
			const { hostId, placement } = sent;
			/** What its host was on as it was last sent the call, which its answer comes on. */
			let on: SaidOn | undefined;
			/** When it was last sent. */
			let sentAt = 0;
			const answer = STATED.has(method) ? saidSince.follow(hostId, sandboxId) : undefined;
			const onSend = async (waited: boolean) => {
				// Where that can't be read, the call goes all the same, and its host's event says what came of it. One not connected
				// answers nothing.
				if (STATED.has(method) && hub.connected(hostId)) on = await spokenOn(hostId).catch(() => undefined);
				await sent.onSend(waited);
				sentAt = clock.now();
			};
			const extra = method === HostMethods.stop && !("snapshotId" in params) ? { snapshotId: shortId("snap") } : {};
			const applied = async (
				state: string,
				{ size, tier }: { readonly size?: unknown; readonly tier?: unknown } = {},
			) => {
				if (on === undefined) return;
				const at = clock.now();
				const placed = placement ?? (await placementOf(sandboxId));
				// Its host is read, as it is after the call, only for a size other than the one placed: the host's own sizes name it.
				const host = size === undefined || size === placed.size ? undefined : await store.getHost(placed.hostId);
				// What its host has said since, in an event, is newer than its answer, however much later this is written. Where
				// another gateway has the host, its events are written there, and which came first isn't known here: whatever was
				// written since the call was sent stands. A host says what it did before it answers, so that is said already.
				const only = (latest: PlacementRecord) =>
					answer?.ordered === true ? !answer.overtaken : latest.updatedAt <= sentAt;
				await applyReport(placed, tier ?? placed.tier, { state, size }, host, on, { heeded: false, at, only });
			};
			// What a host says is the answer whether or not its placement could be written too: the host's event writes it as
			// well, or its next hello.
			const unwritten = () => undefined;
			const how = { ...hubOptions, onSend, ...(answer === undefined ? {} : { onAnswer: answer.answered }) };
			try {
				let result: T;
				try {
					result = await onHost<T>(hostId, method, { ...params, ...extra, sandboxId }, how);
				} catch (error) {
					// A stop that failed with its machine down holds no more on its host than one that didn't.
					if (leftOnHost(error) !== undefined) await applied("stopped").catch(unwritten);
					throw error;
				}
				const said = (result ?? {}) as { [field in "id" | "state" | "size" | "tier"]?: unknown };
				if (method === HostMethods.stop) await applied("stopped", said).catch(unwritten);
				else if (STATED.has(method) && typeof said.state === "string" && said.id === sandboxId) {
					await applied(said.state, said).catch(unwritten);
				}
				return result;
			} finally {
				answer?.done();
			}
		},
		async openPort(sandboxId, port, sink) {
			if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new KantelError("invalid", "Not a port");
			const { hostId, onSend } = await sending(sandboxId);
			// Every relayed stream is someone using the sandbox: its opening, and its bytes either way, count toward its
			// idle stop. An open stream that carries nothing (an SSH session left alone) doesn't.
			const used = () => compute.link?.activity?.(sandboxId);
			let stream: PortStream;
			try {
				const counted = {
					...(sink.acks === true ? { acks: true } : {}),
					data(bytes: Uint8Array) {
						used();
						sink.data(bytes);
					},
					end: (reason: string) => sink.end(reason),
				};
				stream = await hub.openPort(hostId, sandboxId, port, counted, { onSend });
			} catch (error) {
				throw kantelErrorFromHost(error);
			}
			used();
			return {
				stream: stream.stream,
				write(bytes) {
					used();
					stream.write(bytes);
				},
				close: () => stream.close(),
				ack: (taken) => stream.ack?.(taken),
			};
		},
		async openFile(sandboxId, params, sink, at) {
			if (params.op !== "read" && params.op !== "write") throw new KantelError("invalid", "op is read or write");
			const { hostId, onSend } = await sending(sandboxId, at);
			try {
				return await hub.openFile(hostId, { ...params, sandboxId }, sink, { onSend });
			} catch (error) {
				throw kantelErrorFromHost(error);
			}
		},
	};
}
