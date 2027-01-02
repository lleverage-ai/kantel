/** What is asked of a placed sandbox on its host: any method, a port and a file as streams. */
import { goneFromHost } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import type { OnHost } from "./checked-calls.ts";
import type { LinkedCompute } from "./compute-link.ts";
import type { ReliableHub } from "./host-calls.ts";
import { kantelErrorFromHost, leftOnHost } from "./host-errors.ts";
import type { CallOptions } from "./hub-calls.ts";
import type { PortStream } from "./hub-streams.ts";
import { shortId } from "./ids.ts";
import type { PlacementRecords, SpokenOn } from "./placement-records.ts";
import { HostMethods } from "./protocol.ts";
import type { HostsService } from "./service.ts";
import type { HostStore, SaidOn } from "./store.ts";

/** The calls a host answers with the sandbox as it is then, or (a stop) that it is stopped. */
const STATED: ReadonlySet<string> = new Set([HostMethods.get, HostMethods.start, HostMethods.resume, HostMethods.stop]);

export function createSandboxCalls({
	store,
	hub,
	onHost,
	records: { placementOf, applyReport },
	spokenOn,
	compute,
}: {
	readonly store: HostStore;
	readonly hub: ReliableHub;
	readonly onHost: OnHost;
	readonly records: Pick<PlacementRecords, "placementOf" | "applyReport">;
	readonly spokenOn: SpokenOn;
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
			// A host that said it has nothing of it is sent nothing of it until it says otherwise, and is only asked whether it
			// has. Whoever names the host has just read that it is there, but it may say so as the call waits for it to be back.
			const refuseGone = ({ state }: { readonly state?: string } = {}) => {
				if (state === "lost" && method !== HostMethods.get) throw goneFromHost();
			};
			refuseGone(placement);
			const hostId = knownHostId ?? placement!.hostId;
			/** What its host was on as it was last sent the call, which its answer comes on. */
			let on: SaidOn | undefined;
			const onSend = async (waited: boolean) => {
				if (waited && method !== HostMethods.get) refuseGone(await store.getPlacement(sandboxId));
				// Where that can't be read, the call goes all the same, and its host's event says what came of it.
				if (STATED.has(method)) on = await spokenOn(hostId).catch(() => undefined);
			};
			const extra = method === HostMethods.stop && !("snapshotId" in params) ? { snapshotId: shortId("snap") } : {};
			const applied = async (
				state: string,
				{ size, tier }: { readonly size?: unknown; readonly tier?: unknown } = {},
			) => {
				if (on === undefined) return;
				const placed = placement ?? (await placementOf(sandboxId));
				// Its host is read, as it is after the call, only for a size other than the one placed: the host's own sizes name it.
				const host = size === undefined || size === placed.size ? undefined : await store.getHost(placed.hostId);
				await applyReport(placed, tier ?? placed.tier, { state, size }, host, on, { heeded: false });
			};
			// What a host says is the answer whether or not its placement could be written too: the host's event writes it as
			// well, or its next hello.
			const unwritten = () => undefined;
			let result: T;
			try {
				result = await onHost<T>(hostId, method, { ...params, ...extra, sandboxId }, { ...hubOptions, onSend });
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
			try {
				return await hub.openFile(hostId, { ...params, sandboxId }, sink);
			} catch (error) {
				throw kantelErrorFromHost(error);
			}
		},
	};
}
