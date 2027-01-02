/**
 * Where the Worker takes a request itself, with hosts' links in objects of their own (`HOST-OBJECTS.md`), and what
 * those objects ask of the stack.
 */
import { hostOfPlacement } from "@kantel/hosts/backend";
import type { HeldHosts } from "@kantel/hosts/held-hosts";
import type { Attached, HeldLink, SentTo } from "@kantel/hosts/held-link";
import { HOSTS_CONNECT_PATH } from "@kantel/hosts/http";
import type { PortPassage, PortRouter } from "@kantel/hosts/ports";
import type { HostHello } from "@kantel/hosts/protocol";
import { exposureKey, type PortExposure } from "@kantel/hosts/relay-access";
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
 *
 * `sent`: by what a client is sent to its sandbox's port, for the object to open it only while that holds.
 */
export type HostWay = { readonly hostId: string; readonly sent?: SentTo } & (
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
	/**
	 * The host of a sandbox, if an object has its link, or is to once the host is back from a moment ago, and by what a client
	 * is sent there. Undefined too for a sandbox its host hasn't: the stack refuses what is for it, as it does any call.
	 */
	const objectOf = async (sandboxId: string): Promise<Pick<HostWay, "hostId" | "sent"> | undefined> => {
		const moment = links.moment();
		const at = hostOfPlacement(await service.sandboxes.placement(sandboxId));
		if (at === undefined || at.gone) return undefined;
		const { hostId } = at;
		const { createdAt, admission } = at.placed;
		const placed = { hostId, createdAt, ...(admission === undefined ? {} : { admission }) };
		const seat = links.seat(hostId, moment);
		const way = { hostId, sent: { placed, ...(seat === undefined ? {} : { seat }) } };
		if (links.held(hostId)) return way;
		if (!inObject(hostId) || service.hub.connected(hostId)) return undefined;
		const host = await hostStore.getHost(hostId);
		return host !== undefined && service.hub.expected(hostId, host) ? way : undefined;
	};
	return {
		async wayTo(request) {
			const url = new URL(request.url);
			const portName = isPortName(url.hostname, portsDomain);
			if (!isWebSocket(request)) {
				const passage = portName ? await ports.admit(request) : undefined;
				if (passage === undefined || passage instanceof Response) return passage;
				const way = await objectOf(passage.sandboxId);
				if (way === undefined) return pages(request, passage);
				return { ...way, to: "page", passage, accountId: await accountOf(passage.sandboxId) };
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
				const way = await objectOf(target.sandboxId);
				return way === undefined ? undefined : { ...way, to: "tunnel", target };
			}
			const target = await socketGrant(request);
			if (target === undefined || "refused" in target) return target;
			const way = await objectOf(target.sandboxId);
			return way === undefined ? undefined : { ...way, to: "socket", target };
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
						? once(`port\n${exposureKey(each.exposure)}`, () => ports.stillExposed(each.exposure))
						: once(`access\n${each.sandboxId}\n${each.grantee === undefined ? "u" : `g:${each.grantee}`}`, () =>
								options.stillAllowed(each.grantee, each.sandboxId),
							),
				),
			);
		},
		notRunning: options.notRunning,
	};
}
