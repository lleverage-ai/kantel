/** What is asked of a placed sandbox on its host: any method, a port and a file as streams. */
import { KantelError } from "@kantel/contracts";
import type { OnHost } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost } from "./host-errors.ts";
import type { CallOptions } from "./hub-calls.ts";
import type { PortStream } from "./hub-streams.ts";
import { shortId } from "./ids.ts";
import { type PlacementRecords, requirePlaced, type SandboxAt } from "./placement-records.ts";
import { HostMethods } from "./protocol.ts";
import { heldTo, placedAs } from "./send-rules.ts";
import type { HostsService } from "./service.ts";
import { type Following, type StatedCalls, statesSandbox } from "./stated-calls.ts";

export function createSandboxCalls({
	hub,
	onHost,
	records,
	stated,
	compute,
}: {
	readonly hub: ReliableHub;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "placementOf" | "sendsBy" | "readAt">;
	readonly stated: StatedCalls;
	readonly compute: LinkedCompute;
}): Pick<HostsService["sandboxes"], "call" | "openPort" | "openFile"> {
	const { placementOf, readAt } = records;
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
		const whole = named === undefined ? placement : placed;
		const at = whole === undefined ? { hostId: hostId ?? "" } : placedAs(whole);
		if (placement !== undefined) requirePlaced(placement, at, asks);
		// Whoever names the host alone, or what it read elsewhere, has done so just now.
		const since = readAt(placement ?? placed ?? at) ?? Infinity;
		const sent = { sandboxId, hostId: at.hostId, since, waited: waited === true && placement === undefined };
		const held = heldTo(records, sent, { rule: "placed", at, ...(asks ? { asks } : {}) });
		return { hostId: at.hostId, placement, ...held };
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
				{ asks: method === HostMethods.get, stated: statesSandbox(method) },
			);
			const { hostId, placement } = sent;
			const extra = method === HostMethods.stop && !("snapshotId" in params) ? { snapshotId: shortId("snap") } : {};
			const send = ({ onSend, ...following }: Following = { onSend: (check) => check() }) =>
				onHost<T>(
					hostId,
					method,
					{ ...params, ...extra, sandboxId },
					{
						...hubOptions,
						...following,
						sentFor: sent.sentFor,
						onSend: (waited) => onSend(() => sent.onSend(waited)),
					},
				);
			return placement !== undefined && statesSandbox(method)
				? stated({ hostId, sandboxId, method, placement }, send)
				: send();
		},
		async openPort(sandboxId, port, sink) {
			if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new KantelError("invalid", "Not a port");
			const { hostId, onSend, sentFor } = await sending(sandboxId);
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
				stream = await hub.openPort(hostId, sandboxId, port, counted, { onSend, sentFor });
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
			const { hostId, onSend, sentFor } = await sending(sandboxId, at);
			try {
				return await hub.openFile(hostId, { ...params, sandboxId }, sink, { onSend, sentFor });
			} catch (error) {
				throw kantelErrorFromHost(error);
			}
		},
	};
}
