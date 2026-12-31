/**
 * Ways into a sandbox from outside: exposed ports, SSH, its desktop and its browser, each by a URL with a ticket the
 * gateway checks. It needs calls to the sandbox's host, the tickets, the ports and where the gateway is reached, and
 * keeps nothing.
 */
import { hostNotConnected, type SandboxBackend } from "@kantel/compute";
import { KantelError } from "@kantel/contracts";
import type { BackendCalls } from "./backend-calls.ts";
import { BROWSER_STREAM_PORT, DESKTOP_PORT, desktopPath } from "./desktop.ts";
import type { PortRouter } from "./ports.ts";
import type { HostsService } from "./service.ts";
import { type DesktopMode, HOSTS_TUNNEL_PATH, MAX_TUNNEL_MINUTES, type TunnelTickets } from "./tunnel.ts";

/** Where the guest image's Chromium (CDP) and sshd listen; its desktop stream is `DESKTOP_PORT`. */
export const BROWSER_PORT = 9222;
export const SSH_PORT = 22;
/**
 * Printed before Chromium's DevTools version by `openBrowser`'s command when the machine runs Chromium on its own
 * display now, with that display up. The image's `kantel-browser` records where it started Chromium in its unit's
 * runtime directory (BROWSER_DISPLAY_RECORD): gone when the unit stops and on a cold boot, kept in memory. That one
 * record is the answer whatever made it so: the host's boot argument, `desktop.env`, a template's setup, a pause under
 * an older host; an image from before it has none, and its Chromium is on the desktop.
 */
export const BROWSER_SURFACE_MARK = "kantel-browser-surface\n";
export const BROWSER_DISPLAY_RECORD = "/run/kantel-browser/display";
const BROWSER_SURFACE_CHECK = `[ "$(cat ${BROWSER_DISPLAY_RECORD} 2>/dev/null)" = :2 ] && [ -S /tmp/.X11-unix/X2 ] && printf 'kantel-browser-surface\\n'; `;
const PUBLIC_KEY =
	/^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/=]+( [^\r\n]*)?$/;

const FINGERPRINT_MARK = "--kantel-host-key--";
/** Lets a key in for `user` (making a pair when none is given), and prints the private key and the host key's SHA256. */
const SSH_ACCESS_SCRIPT = [
	"set -e",
	"umask 077",
	"mkdir -p ~/.ssh",
	'if [ -z "$KANTEL_PUBLIC_KEY" ]; then',
	"  d=$(mktemp -d)",
	'  ssh-keygen -q -t ed25519 -N "" -C kantel-access -f "$d/key"',
	'  cat "$d/key.pub" >> ~/.ssh/authorized_keys',
	'  cat "$d/key"',
	'  rm -rf "$d"',
	"else",
	// Once: a ProxyCommand asks again for each connection with the same key.
	'  grep -qxF "$KANTEL_PUBLIC_KEY" ~/.ssh/authorized_keys 2>/dev/null || printf "%s\\n" "$KANTEL_PUBLIC_KEY" >> ~/.ssh/authorized_keys',
	"fi",
	`echo ${FINGERPRINT_MARK}`,
	"ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | cut -d' ' -f2",
].join("\n");

/** Where Kantel's initramfs puts the guest agent in an image (apps/host/internal/guest.InjectedBin). */
const INJECTED_AGENT = "/.kantel/bin/kantel-guest";

export interface BackendAccessOptions {
	readonly hosts: Pick<HostsService, "hub">;
	readonly now: () => number;
	/** Where clients reach the gateway, for tunnel URLs: `https://kantel.example.com`. */
	readonly publicUrl: string;
	/** Issues tunnel tickets, kept where every gateway replica's upgrade handler checks them (`createTunnelTickets`). */
	readonly tickets: TunnelTickets;
	/** Serves exposed ports on the gateway's wildcard name; without it, microVMs expose none. */
	readonly ports?: PortRouter;
	readonly calls: Pick<BackendCalls, "call" | "tierOf">;
}

export type BackendAccess = Pick<SandboxBackend, "exposePort" | "hidePort" | "openBrowser" | "openDesktop" | "openSsh">;

export function createBackendAccess(options: BackendAccessOptions): BackendAccess {
	const { hosts, now } = options;
	const { call, tierOf } = options.calls;
	const httpBase = options.publicUrl.replace(/\/+$/, "");
	const wsBase = httpBase.replace(/^http/, "ws");

	async function ticketFor(
		sandboxId: string,
		port: number,
		ttlMinutes: number,
		grantee?: string,
		desktop?: DesktopMode,
		knownHostId?: string,
	): Promise<string> {
		const hostId = knownHostId ?? (await tierOf(sandboxId)).hostId;
		// A ticket is used later, through the gateway, which reaches the machine only through its host: refused now rather
		// than handed out to fail when it's opened.
		if (!(await hosts.hub.reached(hostId))) throw hostNotConnected();
		return options.tickets.issue({
			sandboxId,
			port,
			expiresAt: now() + Math.max(1, Math.min(ttlMinutes, MAX_TUNNEL_MINUTES)) * 60_000,
			...(grantee === undefined ? {} : { grantee }),
			...(desktop === undefined ? {} : { desktop }),
		});
	}

	/**
	 * A Selkies page (desktop.ts): the desktop's, or with `port` the browser's alone. View-only is the ticket's, kept in
	 * its row, so the gateway enforces it; so is the stream it opens.
	 */
	async function desktopPage(
		sandboxId: string,
		ttlMinutes: number,
		viewOnly: boolean,
		grantee: string | undefined,
		port: number = DESKTOP_PORT,
		hostId?: string,
	): Promise<string> {
		const mode: DesktopMode = viewOnly ? "view" : "control";
		return `${httpBase}${desktopPath(await ticketFor(sandboxId, port, ttlMinutes, grantee, mode, hostId), mode)}`;
	}

	async function tunnel(
		sandboxId: string,
		port: number,
		ttlMinutes: number,
		grantee: string | undefined,
		hostId?: string,
	) {
		return `${wsBase}${HOSTS_TUNNEL_PATH}/${await ticketFor(sandboxId, port, ttlMinutes, grantee, undefined, hostId)}`;
	}

	return {
		async exposePort(sandboxId, port, { public: isPublic, subdomain, grantee, ifAbsent }) {
			const { tier } = await tierOf(sandboxId);
			if (options.ports === undefined || tier !== "microvm") {
				throw new KantelError("not_supported", "This control plane has no name for exposed ports");
			}
			return options.ports.expose(sandboxId, port, {
				public: isPublic,
				subdomain,
				...(grantee === undefined ? {} : { grantee }),
				...(ifAbsent === true ? { ifAbsent } : {}),
			});
		},
		async hidePort(sandboxId, port) {
			await options.ports?.hide(sandboxId, port);
		},
		async openSsh(sandboxId, { publicKey, ttlMinutes, grantee }) {
			const { tier, hostId } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("not_supported", "An isolate has no SSH");
			const key = publicKey?.trim();
			if (key !== undefined && !PUBLIC_KEY.test(key))
				throw new KantelError("invalid", "publicKey is one OpenSSH public key");
			const env = { KANTEL_PUBLIC_KEY: key ?? "" };
			type Run = { exitCode: number; stdout: string; stderr: string };
			// An injected agent serves SSH itself, with its own host key, and needs neither a shell nor ssh-keygen: its
			// ssh-access step first. An image that ships its agent (and sshd) has no /.kantel, so the script runs.
			const injected = await call<Run>(
				sandboxId,
				"sandbox.exec",
				{ argv: [INJECTED_AGENT, "ssh-access"], env },
				undefined,
				undefined,
				undefined,
				hostId,
			).catch(() => undefined);
			const run =
				injected?.exitCode === 0
					? injected
					: await call<Run>(
							sandboxId,
							"sandbox.exec",
							{ command: SSH_ACCESS_SCRIPT, env },
							undefined,
							undefined,
							undefined,
							hostId,
						);
			if (run.exitCode !== 0)
				throw new KantelError("unavailable", `The sandbox could not let the key in: ${run.stderr}`);
			const [privateKey = "", fingerprint = ""] = run.stdout.split(`${FINGERPRINT_MARK}\n`);
			const url = await tunnel(sandboxId, SSH_PORT, ttlMinutes, grantee, hostId);
			const gateway = new URL(options.publicUrl);
			const port = Number(gateway.port || (gateway.protocol === "https:" ? 443 : 80));
			return {
				host: gateway.hostname,
				port,
				user: "user",
				// Any WebSocket client that pipes stdin and stdout as binary frames does; websocat is one.
				command: `ssh -o ProxyCommand='websocat --binary ${url}' user@${sandboxId}`,
				proxyUrl: url,
				...(key === undefined && privateKey.trim() !== "" ? { privateKey: `${privateKey.trim()}\n` } : {}),
				...(fingerprint.trim() === "" ? {} : { hostKeyFingerprint: fingerprint.trim() }),
			};
		},
		async openDesktop(sandboxId, { ttlMinutes, viewOnly, grantee }) {
			const { tier, hostId } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("not_supported", "An isolate has no desktop");
			// Selkies' page (desktop.ts), whose stream goes through the gateway with the same ticket.
			const url = await desktopPage(sandboxId, ttlMinutes, viewOnly, grantee, DESKTOP_PORT, hostId);
			return { url, embedUrl: url };
		},
		async openBrowser(sandboxId, { ttlMinutes, viewOnly, grantee }) {
			const { tier, hostId } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("not_supported", "An isolate has no browser");
			// Chromium's browser-wide DevTools target, passed through the tunnel with its path. The same command says where
			// this machine's Chromium runs now (BROWSER_SURFACE_CHECK): the image's report is from one boot of it, and this
			// machine's display follows its own boot, its memory's and its setup.
			const version = await call<{ exitCode: number; stdout: string }>(
				sandboxId,
				"sandbox.exec",
				{
					command: `${BROWSER_SURFACE_CHECK}curl -fsS --max-time 5 http://127.0.0.1:9222/json/version`,
				},
				undefined,
				undefined,
				undefined,
				hostId,
			);
			const ownDisplay = version.stdout.startsWith(BROWSER_SURFACE_MARK);
			let target: string | undefined;
			try {
				const json = ownDisplay ? version.stdout.slice(BROWSER_SURFACE_MARK.length) : version.stdout;
				const parsed = JSON.parse(json) as { webSocketDebuggerUrl?: unknown };
				if (typeof parsed.webSocketDebuggerUrl === "string") target = new URL(parsed.webSocketDebuggerUrl).pathname;
			} catch {
				target = undefined;
			}
			if (version.exitCode !== 0 || target === undefined || !target.startsWith("/devtools/browser/")) {
				throw new KantelError("unavailable", "The sandbox's browser isn't up yet");
			}
			const cdpUrl = `${await tunnel(sandboxId, BROWSER_PORT, ttlMinutes, grantee, hostId)}${target}`;
			// People watch and drive Chromium where it runs: on its own display, whose stream the guest starts for the first
			// viewer, or, in an image without one, on the desktop.
			if (ownDisplay) {
				const url = await desktopPage(sandboxId, ttlMinutes, viewOnly, grantee, BROWSER_STREAM_PORT, hostId);
				return { url, cdpUrl, surface: "browser" };
			}
			return {
				url: await desktopPage(sandboxId, ttlMinutes, viewOnly, grantee, DESKTOP_PORT, hostId),
				cdpUrl,
				surface: "desktop",
			};
		},
	};
}
