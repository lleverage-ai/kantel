/**
 * Where the Worker takes a request itself, with hosts' links in objects of their own (`HOST-OBJECTS.md`), and what
 * those objects ask of the stack.
 */
import type { HeldHosts } from "@kantel/hosts/held-hosts";
import type { Attached, HeldLink } from "@kantel/hosts/held-link";
import { HOSTS_CONNECT_PATH } from "@kantel/hosts/http";
import type { PortPassage, PortRouter } from "@kantel/hosts/ports";
import type { HostHello } from "@kantel/hosts/protocol";
import type { PortExposure } from "@kantel/hosts/relay-access";
import type { HostsService } from "@kantel/hosts/service";
import type { HostStore } from "@kantel/hosts/store";
import { isPortName } from "./config.ts";
import { type Grants, hostCredential, tunnelTicket, unknownHost } from "./host-grants.ts";
import type { SocketGrant, SocketRefusal, TunnelTarget } from "./relays.ts";
import { isWebSocket } from "./sockets.ts";

/** Whether something a client was let in to may stay open: a grantee's access to a sandbox, or a port's exposure. */
export type StillOpen = { readonly sandboxId: string; readonly grantee?: string } | { readonly exposure: PortExposure };

/**
 * Where the Worker takes a request itself: to the object holding the host's link, for this. Only what the stack decided:
 * what the request says is the object's to read off it.
 */
export type HostWay = { readonly hostId: string } & (
	| { readonly to: "connect" }
	| { readonly to: "tunnel"; readonly target: TunnelTarget }
	| { readonly to: "socket"; readonly target: SocketGrant }
	| { readonly to: "page"; readonly passage: PortPassage; readonly accountId: string }
);

export interface HostObjects {
	/**
	 * What becomes of a host's dial or a client's request to a sandbox's port, asked once: the way to the object holding
	 * the host's link, a page's answer from here (a refusal, a redirect, or the port's own where this holds the link), or
	 * how a WebSocket is refused. Undefined for one to be fetched from here: a WebSocket over a link this holds, which
	 * can't be handed back over RPC.
	 */
	wayTo(request: Request): Promise<HostWay | Response | SocketRefusal | undefined>;
	/** An object takes the link of the host it is for (`HeldHosts.attach`). */
	attach(hostId: string, hello: HostHello, link: HeldLink): Promise<Attached>;
	stillOpen(questions: readonly StillOpen[]): Promise<boolean[]>;
	/** `PortRouterOptions.notRunning`. */
	notRunning(sandboxId: string): Promise<string | undefined>;
}

export function createHostObjects(options: {
	readonly links: HeldHosts;
	readonly service: HostsService;
	readonly hostStore: HostStore;
	readonly portsDomain: string;
	readonly inObject: (hostId: string) => boolean;
	readonly hostOf: (credential: string | undefined) => Promise<{ readonly id: string } | undefined>;
	readonly ports: PortRouter;
	/** Answers a page over a link held here. */
	readonly pages: (request: Request, passage: PortPassage) => Promise<Response>;
	readonly grants: Grants;
	readonly accountOf: (sandboxId: string) => Promise<string>;
	readonly stillAllowed: (grantee: string | undefined, sandboxId: string) => Promise<boolean>;
	readonly notRunning: (sandboxId: string) => Promise<string | undefined>;
}): HostObjects {
	const { links, service, hostStore, portsDomain, inObject, hostOf, ports, pages, accountOf } = options;
	const { tunnelTarget, socketGrant } = options.grants;
	/** The host of a sandbox, if an object has its link, or is to once the host is back from a moment ago. */
	const objectOf = async (sandboxId: string): Promise<string | undefined> => {
		const hostId = (await service.sandboxes.placement(sandboxId))?.hostId;
		if (hostId === undefined || links.held(hostId)) return hostId;
		if (!inObject(hostId) || service.hub.connected(hostId)) return undefined;
		const host = await hostStore.getHost(hostId);
		return host !== undefined && service.hub.expected(hostId, host) ? hostId : undefined;
	};
	return {
		async wayTo(request) {
			const url = new URL(request.url);
			const portName = isPortName(url.hostname, portsDomain);
			if (!isWebSocket(request)) {
				const passage = portName ? await ports.admit(request) : undefined;
				if (passage === undefined || passage instanceof Response) return passage;
				const hostId = await objectOf(passage.sandboxId);
				if (hostId === undefined) return pages(request, passage);
				return { hostId, to: "page", passage, accountId: await accountOf(passage.sandboxId) };
			}
			if (url.pathname === HOSTS_CONNECT_PATH && !portName) {
				const host = await hostOf(hostCredential(request));
				if (host === undefined) return unknownHost;
				return inObject(host.id) ? { hostId: host.id, to: "connect" } : undefined;
			}
			const ticket = portName ? undefined : tunnelTicket(url.pathname);
			if (ticket !== undefined) {
				const target = await tunnelTarget(ticket);
				if ("refused" in target) return target;
				const hostId = await objectOf(target.sandboxId);
				return hostId === undefined ? undefined : { hostId, to: "tunnel", target };
			}
			const target = await socketGrant(request);
			if (target === undefined || "refused" in target) return target;
			const hostId = await objectOf(target.sandboxId);
			return hostId === undefined ? undefined : { hostId, to: "socket", target };
		},
		attach(hostId, hello, link) {
			// Turned off for it since it dialled: the object closes its link, and it dials the stack.
			if (!inObject(hostId)) return Promise.resolve({ refused: "The host's link is the stack's to hold" });
			return links.attach(hostId, hello, link);
		},
		stillOpen: (questions) => {
			// Ask once per distinct grantee/sandbox or port exposure in one round.
			const asked = new Map<string, Promise<boolean>>();
			const once = (key: string, ask: () => Promise<boolean>): Promise<boolean> => {
				let answer = asked.get(key);
				if (answer === undefined) {
					answer = ask();
					asked.set(key, answer);
				}
				return answer;
			};
			return Promise.all(
				questions.map((each) =>
					"exposure" in each
						? once(`port\n${each.exposure.label}\n${each.exposure.tokenHash ?? ""}`, () =>
								ports.stillExposed(each.exposure),
							)
						: once(`access\n${each.sandboxId}\n${each.grantee === undefined ? "u" : `g:${each.grantee}`}`, () =>
								options.stillAllowed(each.grantee, each.sandboxId),
							),
				),
			);
		},
		notRunning: options.notRunning,
	};
}
