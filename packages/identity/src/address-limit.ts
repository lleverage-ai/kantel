// A per-client-address request limit for the sign-in routes. Codes are limited per email (5 an hour), which doesn't stop
// one client trying many emails, so a deployment limits `/auth/otp/*` per client address as well (CONTRACT.md).
//
// Fixed windows, in memory, as each deployment has one count: hosted, one stack object answers every request, by
// Cloudflare's `CF-Connecting-IP`; self-hosted, one gateway process does. An evicted object or a restarted process starts
// counting again, which the daily mail cap still bounds. Behind a reverse proxy every client has the proxy's address,
// unless the gateway is told which proxies to take the client's from (self-hosted, `KANTEL_TRUSTED_PROXIES`).

import { formatIpAddress, parseIpAddress } from "@kantel/contracts/ip-address";

export interface AddressLimitOptions {
	/** Requests one address may make in a window. */
	readonly requests: number;
	readonly windowMilliseconds: number;
	readonly now?: () => number;
	/** Addresses tracked at once; the oldest windows are dropped past it, so a flood of addresses cannot grow memory. */
	readonly maxAddresses?: number;
}

export interface AddressLimit {
	/**
	 * Counts a request from `address`: undefined when it may go ahead, or the seconds until it may. An IPv6 address counts
	 * with every other in its /64, as one client is given at least that many to choose from.
	 */
	take(address: string): number | undefined;
}

/** What an address is counted as: itself, or an IPv6 one's /64. Anything else counts as it is written. */
function limitedAs(from: string): string {
	const address = parseIpAddress(from);
	if (address === undefined) return from;
	if (address.length === 4) return formatIpAddress(address);
	return `${formatIpAddress([...address.slice(0, 8), 0, 0, 0, 0, 0, 0, 0, 0])}/64`;
}

export function createAddressLimit(options: AddressLimitOptions): AddressLimit {
	const { requests, windowMilliseconds } = options;
	if (!(Number.isInteger(requests) && requests > 0))
		throw new Error("the sign-in limit needs a positive request count");
	if (!(Number.isFinite(windowMilliseconds) && windowMilliseconds > 0)) {
		throw new Error("the sign-in limit needs a positive window");
	}
	const now = options.now ?? Date.now;
	const maxAddresses = options.maxAddresses ?? 10_000;
	// Insertion order is window-start order: a window is deleted and re-added when it starts again.
	const windows = new Map<string, { start: number; count: number }>();
	return {
		take(from) {
			const address = limitedAs(from);
			const at = now();
			let window = windows.get(address);
			if (window === undefined || at - window.start >= windowMilliseconds) {
				windows.delete(address);
				window = { start: at, count: 0 };
				windows.set(address, window);
				for (const [oldest, entry] of windows) {
					if (windows.size <= maxAddresses && at - entry.start < windowMilliseconds) break;
					windows.delete(oldest);
				}
			}
			if (window.count >= requests) return Math.max(1, Math.ceil((window.start + windowMilliseconds - at) / 1000));
			window.count += 1;
			return undefined;
		},
	};
}
