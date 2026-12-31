/**
 * Whether a host can be reached now, as the backend says: for a sandbox's view, and before a call that needs its machine.
 */
import type { computeSchema } from "@kantel/api";
import { hostNotConnected, type SandboxBackend } from "./backend.ts";
import type { ListedSandbox, StoredSandbox } from "./store.ts";

type Sandbox = computeSchema.Sandbox;

export interface HostReach {
	hostReachableOf(
		sandbox: ListedSandbox,
		reach?: Map<string, Promise<boolean | undefined>>,
	): Promise<Pick<Sandbox, "hostReachable">>;
	/** Whether a host is connected now, or is back within moments of its connection dropping. */
	hostBack(hostId: string): Promise<boolean>;
	requireHostReachable(sandbox: StoredSandbox): Promise<void>;
	connectedHosts(): Promise<Set<string>>;
}

export function createHostReach(options: { readonly backend: SandboxBackend }): HostReach {
	const { backend } = options;

	/**
	 * Whether the host a sandbox is placed on is connected now (`Sandbox.hostReachable`), told to anyone who sees the
	 * sandbox, whether or not they may know which host it is; absent until it's placed. A host the backend has no word on
	 * (the stub's) is. `reach` keeps the answers for one response, so a page of sandboxes asks once per host.
	 */
	async function hostReachableOf(
		sandbox: ListedSandbox,
		reach: Map<string, Promise<boolean | undefined>> = new Map(),
	): Promise<Pick<Sandbox, "hostReachable">> {
		const id = sandbox.hostId;
		if (id === undefined) return {};
		if (backend.hostConnected === undefined) return { hostReachable: true };
		let read = reach.get(id);
		if (read === undefined) {
			// One that can't be read says nothing: it's left as reachable rather than failing the answer.
			read = backend.hostConnected(id).catch(() => undefined);
			reach.set(id, read);
		}
		return { hostReachable: (await read) ?? true };
	}

	/** Whether a host is connected now, or is back within moments of its connection dropping (`hostReached`). */
	const hostBack = async (hostId: string): Promise<boolean> =>
		(await backend.hostReached?.(hostId).catch(() => undefined)) ?? false;

	/**
	 * Whether a call that needs the sandbox's machine can reach it: refused while its host isn't connected, once a host
	 * that has only just gone has had its moment to come back.
	 */
	async function requireHostReachable(sandbox: StoredSandbox): Promise<void> {
		if ((await hostReachableOf(sandbox)).hostReachable !== false) return;
		if (sandbox.hostId === undefined || !(await hostBack(sandbox.hostId))) throw hostNotConnected();
	}

	/** The backend's connected hosts now: the stub's always are. */
	async function connectedHosts(): Promise<Set<string>> {
		const { hosts } = await backend.capabilities();
		return new Set(hosts.filter((host) => host.connected !== false).map((host) => host.id));
	}

	return { hostReachableOf, hostBack, requireHostReachable, connectedHosts };
}
