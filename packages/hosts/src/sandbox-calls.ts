/** What is asked of a placed sandbox on its host: any method, a port and a file as streams. */
import { KantelError } from "@kantel/contracts";
import type { OnHost } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost, leftOnHost } from "./host-errors.ts";
import type { HostHub } from "./hub.ts";
import type { CallOptions } from "./hub-calls.ts";
import type { PortStream } from "./hub-streams.ts";
import { shortId } from "./ids.ts";
import type { PlacementRecords } from "./placement-records.ts";
import { HostMethods } from "./protocol.ts";
import type { HostsService } from "./service.ts";
import type { HostStore } from "./store.ts";

export function createSandboxCalls({
	store,
	hub,
	local,
	onHost,
	records: { placementOf, applyReport },
	compute,
}: {
	readonly store: HostStore;
	readonly hub: ReliableHub;
	/** The hub of the hosts connected here. */
	readonly local: Pick<HostHub, "connected">;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "placementOf" | "applyReport">;
	readonly compute: LinkedCompute;
}): Pick<HostsService["sandboxes"], "call" | "openPort" | "openFile"> {
	return {
		async call<T>(
			sandboxId: string,
			method: string,
			params: object = {},
			callOptions?: CallOptions & { readonly hostId?: string },
		) {
			if (
				method === HostMethods.create ||
				method === HostMethods.fork ||
				method === HostMethods.portOpen ||
				method === HostMethods.fileOpen
			) {
				throw new KantelError("invalid", `${method} has its own entry point`);
			}
			if (method.startsWith("host.")) throw new KantelError("forbidden", "Host methods aren't a sandbox's");
			const { hostId: knownHostId, ...hubOptions } = callOptions ?? {};
			const placement = knownHostId === undefined ? await placementOf(sandboxId) : undefined;
			const hostId = knownHostId ?? placement!.hostId;
			const extra = method === HostMethods.stop && !("snapshotId" in params) ? { snapshotId: shortId("snap") } : {};
			const applied = async (
				state: string,
				{ size, tier }: { readonly size?: unknown; readonly tier?: unknown } = {},
			) => {
				const placed = placement ?? (await placementOf(sandboxId));
				await applyReport(placed, tier ?? placed.tier, { state, size }, await store.getHost(placed.hostId));
			};
			// What a host says of a stop is the answer whether or not its placement could be written too: the host's event
			// writes it as well, or its next hello.
			const unwritten = () => undefined;
			let result: T;
			try {
				result = await onHost<T>(hostId, method, { ...params, ...extra, sandboxId }, hubOptions);
			} catch (error) {
				// A stop that failed with its machine down holds no more on its host than one that didn't.
				if (leftOnHost(error) !== undefined) await applied("stopped").catch(unwritten);
				throw error;
			}
			const said = (result ?? {}) as { [field in "id" | "state" | "size" | "tier"]?: unknown };
			if (method === HostMethods.stop) await applied("stopped", said).catch(unwritten);
			else if (typeof said.state === "string" && said.id === sandboxId) await applied(said.state, said);
			return result;
		},
		async openPort(sandboxId, port, sink) {
			if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new KantelError("invalid", "Not a port");
			const placement = await placementOf(sandboxId);
			// Every relayed stream is someone using the sandbox: its opening, and its bytes either way, count toward its
			// idle stop. An open stream that carries nothing (an SSH session left alone) doesn't.
			const used = () => compute.link?.activity?.(sandboxId);
			let stream: PortStream;
			try {
				stream = await hub.openPort(placement.hostId, sandboxId, port, {
					...(sink.acks === true ? { acks: true } : {}),
					data(bytes) {
						used();
						sink.data(bytes);
					},
					end: (reason) => sink.end(reason),
				});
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
		async openFile(sandboxId, params, sink, knownHostId) {
			if (params.op !== "read" && params.op !== "write") throw new KantelError("invalid", "op is read or write");
			const hostId = knownHostId ?? (await placementOf(sandboxId)).hostId;
			// A file stream's bytes aren't relayed between replicas (`cluster.ts` relays calls and port streams only): the
			// compute service falls back to the file calls, which are.
			if (!local.connected(hostId) && hub.connected(hostId)) {
				throw new KantelError("not_supported", "File streams need the sandbox's host connected to this gateway");
			}
			try {
				return await hub.openFile(hostId, { ...params, sandboxId }, sink);
			} catch (error) {
				throw kantelErrorFromHost(error);
			}
		},
	};
}
