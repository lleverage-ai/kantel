/**
 * How a host comes to join: the public URL hosts reach this control plane at, and the join tokens made for them, each
 * with the command that carries it. Spending a token is `join-tokens.ts`'s.
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { type ComputeStore, OPERATOR_POOLS, type StoredJoinToken } from "../store.ts";
import { randomId, randomSecret, sha256Hex } from "../util.ts";
import type { PoolRecords } from "./pools.ts";

/**
 * The join command shown with a host join token: the host installer (`apps/host/install.sh`), which downloads
 * kantel-host from Kantel's latest GitHub Release, checks that Kantel's release workflow built it and runs its `install`.
 * It comes from kantel.dev, which is deployed from main: from the release, whoever could replace the binary could
 * replace what checks it too. It pastes into bash, zsh and fish alike.
 */
export const DEFAULT_HOST_JOIN_COMMAND =
	"curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url {url} --token {token}";

/**
 * A host the join command can carry as plain data: a DNS name (an international one in its punycode form, as the URL
 * parser writes it) or an IPv4 address, or an IPv6 literal in brackets. The URL parser alone lets through hosts such as
 * `$(id).example.com`, which a shell would run when the command is pasted.
 */
const PLAIN_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$|^\[[0-9a-f:.]+\]$/;

/**
 * A public URL as an origin, `https://kantel.example.com`: http(s), with nothing after the host but a trailing slash,
 * and a host that's a DNS name or an IP address, so the origin goes into a shell command as data.
 */
export function publicOrigin(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		throw new KantelError("invalid", "The public URL is not a URL, such as https://kantel.example.com");
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new KantelError("invalid", "The public URL starts with https:// or http://");
	}
	if (
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.pathname !== "/" ||
		parsed.search !== "" ||
		parsed.hash !== ""
	) {
		throw new KantelError("invalid", "The public URL is an origin, with no path, such as https://kantel.example.com");
	}
	if (!PLAIN_HOST.test(parsed.hostname)) {
		throw new KantelError(
			"invalid",
			"The public URL's host is a domain name or an IP address, such as kantel.example.com",
		);
	}
	return parsed.origin;
}

/** Whether only a host on the same machine could reach `url`: `127.0.0.1`, `localhost`, `::1` or `0.0.0.0`. */
export function isLoopbackUrl(url: string): boolean {
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		/^127\.\d+\.\d+\.\d+$/.test(host) ||
		host === "[::1]" ||
		host === "0.0.0.0"
	);
}

export interface HostJoiningOptions {
	readonly store: Pick<ComputeStore, "joinTokens" | "settings">;
	readonly now: () => number;
	/** The control plane's public URL, where the deployment sets it, else the request's origin. */
	readonly publicUrl?: string;
	/** The join command shown with a join token (`ComputeServiceOptions.hostJoinCommand`). */
	readonly hostJoinCommand?: string;
	readonly pools: Pick<PoolRecords, "poolIn">;
}

export interface HostJoining {
	publicUrlView(request: Request): Promise<computeSchema.PublicUrl>;
	mintJoinToken(
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly pool?: string;
			readonly expiresInMinutes?: number;
		},
		request: Request,
		owner?: Pick<StoredJoinToken, "membership"> & { readonly accountId: string; readonly createdBy: string },
	): Promise<computeSchema.HostJoinToken>;
}

export function createHostJoining(options: HostJoiningOptions): HostJoining {
	const { store, now, pools } = options;

	/**
	 * Where hosts reach this control plane: the URL a super-admin set in the console, else the deployment's own
	 * (`publicUrl`, or the address the call came in at).
	 */
	async function publicUrlView(request: Request): Promise<computeSchema.PublicUrl> {
		const deploymentUrl = (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, "");
		const set = await store.settings.get("publicUrl");
		const publicUrl = set?.value ?? deploymentUrl;
		return {
			publicUrl,
			source: set === undefined ? "deployment" : "console",
			deploymentUrl,
			loopback: isLoopbackUrl(publicUrl),
		};
	}

	/** A join token, shown once, and its command; an account's joins the host to `owner.accountId`. */
	async function mintJoinToken(
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly pool?: string;
			readonly expiresInMinutes?: number;
		},
		request: Request,
		owner?: Pick<StoredJoinToken, "membership"> & { readonly accountId: string; readonly createdBy: string },
	): Promise<computeSchema.HostJoinToken> {
		// The pool it joins the host to, by ID: absent, its owner's default when it joins.
		const pool =
			body.pool === undefined ? undefined : await pools.poolIn(owner?.accountId ?? OPERATOR_POOLS, body.pool);
		const token = randomSecret("kth_", 32);
		const expiresAt = now() + (body.expiresInMinutes ?? 60) * 60_000;
		const id = randomId(owner === undefined ? "hjt" : "enr");
		await store.joinTokens.put({
			id,
			tokenHash: await sha256Hex(token),
			name: body.name,
			labels: { ...body.labels },
			expiresAt,
			createdAt: now(),
			...owner,
			...(pool === undefined ? {} : { poolId: pool.id }),
		});
		const { publicUrl } = await publicUrlView(request);
		return {
			id,
			token,
			command: (options.hostJoinCommand ?? DEFAULT_HOST_JOIN_COMMAND)
				.replaceAll("{url}", publicUrl)
				.replaceAll("{token}", token),
			expiresAt,
		};
	}

	return { publicUrlView, mintJoinToken };
}
