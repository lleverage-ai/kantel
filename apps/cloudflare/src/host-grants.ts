/**
 * What a client's ticket or port name lets it open on a host's sandbox, checked by the stack.
 */
import { BROWSER_PORT, SSH_PORT } from "@kantel/hosts/backend";
import { type createDesktopRoutes, HOSTS_DESKTOP_PATH } from "@kantel/hosts/desktop";
import type { PortRouter } from "@kantel/hosts/ports";
import { HOST_CLOSE_REVOKED } from "@kantel/hosts/protocol";
import { type createRelayAccess, RELAY_CLOSE_REVOKED, RELAY_REVOKED_REASON } from "@kantel/hosts/relay-access";
import { HOSTS_TUNNEL_PATH, type TunnelTickets } from "@kantel/hosts/tunnel";
import type { StackHosts } from "./account-hosts.ts";
import { isPortName } from "./config.ts";
import { type SocketGrant, type SocketRefusal, socketTargetOf, TUNNEL_PATH, type TunnelTarget } from "./relays.ts";

/** The close code standing for an HTTP refusal of an upgrade, as self-hosted's (4000 plus the status). */
const refusalCode = (status: number) => 4000 + status;

const refused = (code: number, reason: string): SocketRefusal => ({ refused: { code, reason } });
/** How a host's connection is refused: with the code it doesn't dial again on. */
export const unknownHost = refused(HOST_CLOSE_REVOKED, "The host credential is unknown or revoked");

/** `/v1/hosts/tunnel/{ticket}`'s ticket, or undefined for any other path (a path after it is not served here). */
export function tunnelTicket(path: string): string | undefined {
	return new RegExp(`^${HOSTS_TUNNEL_PATH}/([A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+)$`).exec(path)?.[1];
}

/** The host credential on a host's connection request, if it carries one. */
export function hostCredential(request: Request): string | undefined {
	return /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
}

export interface Grants {
	tunnelTarget(ticket: string): Promise<TunnelTarget | SocketRefusal>;
	socketGrant(request: Request): Promise<SocketGrant | SocketRefusal | undefined>;
	readonly socketTarget: StackHosts["socketTarget"];
}

export function createGrants(options: {
	readonly portsDomain: string;
	readonly tickets: TunnelTickets;
	readonly access: ReturnType<typeof createRelayAccess>;
	readonly ports: PortRouter;
	readonly desktops: ReturnType<typeof createDesktopRoutes>;
	readonly accountOf: (sandboxId: string) => Promise<string>;
	readonly now: () => number;
}): Grants {
	const { portsDomain, tickets, access, ports, desktops, accountOf, now } = options;
	/** Where a raw tunnel's ticket goes, while its holder may still open the sandbox. */
	const tunnelTarget = async (ticket: string): Promise<TunnelTarget | SocketRefusal> => {
		const grant = await tickets.verify(ticket, now());
		// A desktop's ticket opens only the desktop's route, which isn't served here.
		if (grant === undefined || grant.desktop !== undefined) {
			return refused(HOST_CLOSE_REVOKED, "The tunnel URL is wrong or has expired");
		}
		if (!(await access.allowed(grant.grantee, grant.sandboxId))) {
			return refused(RELAY_CLOSE_REVOKED, RELAY_REVOKED_REASON);
		}
		const { sandboxId, port, grantee } = grant;
		return { sandboxId, port, ...(grantee === undefined ? {} : { grantee }) };
	};
	/** Whether a WebSocket upgrade may go to a sandbox's port: `StackHosts.socketTarget`, less what the request says. */
	const socketGrant = async (request: Request): Promise<SocketGrant | SocketRefusal | undefined> => {
		const url = new URL(request.url);
		if (isPortName(url.hostname, portsDomain)) {
			// An exposed port's name (a dev server's hot reload, an app's own WebSocket): only with its token, as its
			// pages, and its cookie only from the port's own pages or the same sandbox's (by Origin).
			const origin = request.headers.get("origin");
			const cookie = request.headers.get("cookie");
			const port = await ports.upgrade(
				request.headers.get("host") ?? url.host,
				`${url.pathname}${url.search}`,
				cookie ?? undefined,
				{ origin: origin ?? undefined },
			);
			if (port === undefined) return refused(refusalCode(404), "No sandbox port is exposed here");
			if (!port.ok) return refused(refusalCode(port.status), port.reason);
			return {
				sandboxId: port.sandboxId,
				accountId: await accountOf(port.sandboxId),
				port: port.port,
				kind: `port ${port.port}`,
				...(port.grantee === undefined ? {} : { grantee: port.grantee }),
				exposure: port.exposure,
			};
		}
		if (url.pathname.startsWith(`${HOSTS_DESKTOP_PATH}/`)) {
			const target = await desktops.socket(`${url.pathname}${url.search}`);
			// Refused too when the ticket's holder has lost access.
			if (target === undefined || target === "refused") {
				return refused(HOST_CLOSE_REVOKED, "The desktop URL is wrong or has expired");
			}
			return {
				sandboxId: target.sandboxId,
				accountId: await accountOf(target.sandboxId),
				port: target.port,
				...(target.grant.desktop === "view" ? { viewOnly: true } : {}),
				kind: target.surface,
				...(target.grant.grantee === undefined ? {} : { grantee: target.grant.grantee }),
			};
		}
		const tunnel = TUNNEL_PATH.exec(url.pathname);
		// A raw tunnel (no path) is `tunnel`'s.
		if (tunnel?.[1] === undefined || tunnel[2] === undefined) return undefined;
		const grant = await tunnelTarget(tunnel[1]);
		if ("refused" in grant) return grant;
		return {
			sandboxId: grant.sandboxId,
			accountId: await accountOf(grant.sandboxId),
			port: grant.port,
			kind: sessionKind(grant.port, tunnel[2]),
			...(grant.grantee === undefined ? {} : { grantee: grant.grantee }),
		};
	};
	const socketTarget: StackHosts["socketTarget"] = async (request) => {
		const grant = await socketGrant(request);
		return grant === undefined || "refused" in grant ? grant : socketTargetOf(grant, request);
	};
	return { tunnelTarget, socketGrant, socketTarget };
}

/** What a relayed WebSocket's session is, for the access log, as self-hosted names it. */
function sessionKind(port: number, path: string | undefined): string {
	if (port === SSH_PORT) return "ssh";
	if (port === BROWSER_PORT) return "cdp";
	return path === undefined ? `tunnel ${port}` : `port ${port}`;
}
