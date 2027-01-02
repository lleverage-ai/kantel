/**
 * Trusted reverse proxies for self-hosted sign-in rate limiting (`KANTEL_TRUSTED_PROXIES`).
 *
 * Off by default (`[]`): when unset, `X-Forwarded-For` is ignored and sign-in limits key solely on the TCP peer
 * address. When configured with the reverse proxy's IP addresses or CIDR ranges, `resolveClientAddress` trusts
 * `X-Forwarded-For` only for connections arriving from a trusted proxy, walking the header right-to-left and stopping
 * at the first address outside the trusted set so client-prepended entries cannot spoof the rate-limit key.
 */

import {
	formatIpAddress,
	type IpAddress,
	type IpRange,
	inIpRange,
	parseIpAddress,
	parseIpRange,
} from "@kantel/contracts/ip-address";

export const TRUSTED_PROXIES_SETTING = "KANTEL_TRUSTED_PROXIES";

export type TrustedProxies = readonly IpRange[];

/**
 * Parses `KANTEL_TRUSTED_PROXIES`: comma- or space-separated IPv4/IPv6 addresses or CIDR ranges. Empty or unset: none.
 * Throws for anything else, and for a range of every address.
 */
export function parseTrustedProxies(raw: string | undefined): TrustedProxies {
	const entries = (raw ?? "").split(/[\s,]+/).filter((entry) => entry !== "");
	return entries.map((entry) => {
		const range = parseIpRange(entry);
		if (range === undefined) {
			throw new Error(
				`${TRUSTED_PROXIES_SETTING} must list IP addresses or CIDR ranges, separated by commas (not ${JSON.stringify(entry)})`,
			);
		}
		if (range.bits === 0) {
			throw new Error(`${TRUSTED_PROXIES_SETTING} cannot trust every address (${JSON.stringify(entry)})`);
		}
		return range;
	});
}

/**
 * The client's address, to limit its sign-ins by: the peer's own, unless that is a trusted proxy. Then it is the nearest
 * address in `X-Forwarded-For`, from the right, that isn't a trusted proxy's too; where there is none, or what comes next
 * isn't an address, the last trusted one. `"unknown"` with no peer address.
 */
export function resolveClientAddress(
	remoteAddress: string | undefined,
	forwardedFor: string | null,
	trusted: TrustedProxies = [],
): string {
	if (remoteAddress === undefined) return "unknown";
	const peer = parseIpAddress(remoteAddress);
	if (peer === undefined) return remoteAddress;
	const isTrusted = (address: IpAddress) => trusted.some((range) => inIpRange(address, range));
	let client = peer;
	// Read a hop at a time from its end, so a long header costs no more than the hops that are trusted.
	let end = forwardedFor === null || !isTrusted(peer) ? 0 : forwardedFor.length;
	while (forwardedFor !== null && end > 0) {
		const comma = forwardedFor.lastIndexOf(",", end - 1);
		const hop = forwardedFor.slice(comma + 1, end).trim();
		end = comma;
		if (hop === "") continue;
		const address = parseIpAddress(hop);
		if (address === undefined) break;
		client = address;
		if (!isTrusted(address)) break;
	}
	return formatIpAddress(client);
}
