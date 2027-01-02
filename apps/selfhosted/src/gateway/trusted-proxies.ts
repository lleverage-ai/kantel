/**
 * Trusted reverse proxies for self-hosted sign-in rate limiting (`KANTEL_TRUSTED_PROXIES`).
 *
 * Off by default (`[]`): when unset, `X-Forwarded-For` is ignored and sign-in limits key solely on the TCP peer
 * address. When configured with the reverse proxy's IP addresses or CIDR ranges, `resolveClientAddress` trusts
 * `X-Forwarded-For` only for connections arriving from a trusted proxy, walking the header right-to-left and stopping
 * at the first address outside the trusted set so client-prepended entries cannot spoof the rate-limit key.
 */

export const TRUSTED_PROXIES_SETTING = "KANTEL_TRUSTED_PROXIES";

/** An IPv4 (4 bytes) or IPv6 (16 bytes) prefix range. */
export interface TrustedProxyRange {
	readonly base: readonly number[];
	readonly bits: number;
}

export type TrustedProxies = readonly TrustedProxyRange[];

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

interface ParsedIp {
	readonly bytes: readonly number[];
	readonly canonical: string;
}

/**
 * Parses an IPv4 or IPv6 literal to its bytes and canonical text, normalising IPv4-mapped IPv6 addresses
 * (`::ffff:a.b.c.d`) to their IPv4 form so dual-stack sockets match IPv4 rules and share one rate-limit bucket.
 */
function parseIp(raw: string): ParsedIp | undefined {
	const text = raw.trim();
	if (text === "") return undefined;
	const four = IPV4.exec(text);
	if (four !== null) {
		const octets = four.slice(1);
		if (octets.some((part) => part.length > 1 && part.startsWith("0"))) return undefined;
		const bytes = octets.map(Number);
		if (bytes.some((byte) => byte > 255)) return undefined;
		return { bytes, canonical: bytes.join(".") };
	}
	if (!text.includes(":") || !/^[0-9a-f:.]+$/i.test(text)) return undefined;
	let canonical: string;
	try {
		canonical = new URL(`http://[${text}]/`).hostname.slice(1, -1);
	} catch {
		return undefined;
	}
	const [head = "", tail] = canonical.split("::");
	const words = (part: string) => (part === "" ? [] : part.split(":").map((word) => Number.parseInt(word, 16)));
	const before = words(head);
	const after = tail === undefined ? [] : words(tail);
	if (before.length + after.length > 8) return undefined;
	const all = [...before, ...new Array<number>(8 - before.length - after.length).fill(0), ...after];
	const bytes = all.flatMap((word) => [word >> 8, word & 0xff]);
	if (isIpv4Mapped(bytes)) {
		const v4 = bytes.slice(12);
		return { bytes: v4, canonical: v4.join(".") };
	}
	return { bytes, canonical };
}

function isIpv4Mapped(bytes: readonly number[]): boolean {
	if (bytes.length !== 16) return false;
	for (let i = 0; i < 10; i += 1) if (bytes[i] !== 0) return false;
	return bytes[10] === 0xff && bytes[11] === 0xff;
}

function inRange(bytes: readonly number[], { base, bits }: TrustedProxyRange): boolean {
	if (bytes.length !== base.length) return false;
	for (let index = 0; index * 8 < bits; index += 1) {
		const mask = bits - index * 8 >= 8 ? 0xff : (0xff << (8 - (bits - index * 8))) & 0xff;
		if (((bytes[index] ?? 0) & mask) !== ((base[index] ?? 0) & mask)) return false;
	}
	return true;
}

/** Whether `bytes` falls inside any configured trusted proxy range. */
export function isTrustedProxy(bytes: readonly number[], trusted: TrustedProxies): boolean {
	return trusted.some((range) => inRange(bytes, range));
}

/**
 * Parses `KANTEL_TRUSTED_PROXIES`: comma- or space-separated IPv4/IPv6 addresses or CIDR ranges.
 * Empty / unset returns `[]` (off). Refuses invalid entries and `/0` prefixes at startup.
 */
export function parseTrustedProxies(raw: string | undefined): TrustedProxies {
	const text = raw?.trim() ?? "";
	if (text === "") return [];
	const ranges: TrustedProxyRange[] = [];
	for (const token of text.split(/[\s,]+/)) {
		if (token === "") continue;
		const slash = token.indexOf("/");
		if (slash < 0) {
			const parsed = parseIp(token);
			if (parsed === undefined) {
				throw new Error(
					`${TRUSTED_PROXIES_SETTING} must list IP addresses or CIDR ranges, separated by commas (not ${JSON.stringify(token)})`,
				);
			}
			ranges.push({ base: parsed.bytes, bits: parsed.bytes.length * 8 });
			continue;
		}
		if (token.indexOf("/", slash + 1) >= 0) {
			throw new Error(
				`${TRUSTED_PROXIES_SETTING} must list IP addresses or CIDR ranges, separated by commas (not ${JSON.stringify(token)})`,
			);
		}
		const addrText = token.slice(0, slash);
		const bitsText = token.slice(slash + 1);
		const parsed = parseIp(addrText);
		if (parsed === undefined || !/^\d{1,3}$/.test(bitsText)) {
			throw new Error(
				`${TRUSTED_PROXIES_SETTING} must list IP addresses or CIDR ranges, separated by commas (not ${JSON.stringify(token)})`,
			);
		}
		const maxBits = parsed.bytes.length * 8;
		const length = addrText.includes(":") && parsed.bytes.length === 4 ? Number(bitsText) - 96 : Number(bitsText);
		if (length === 0) {
			throw new Error(`${TRUSTED_PROXIES_SETTING} cannot trust every address (${JSON.stringify(token)})`);
		}
		if (length < 1 || length > maxBits) {
			throw new Error(
				`${TRUSTED_PROXIES_SETTING} must list IP addresses or CIDR ranges, separated by commas (not ${JSON.stringify(token)})`,
			);
		}
		ranges.push({ base: parsed.bytes, bits: length });
	}
	return ranges;
}

/**
 * Resolves the client address to key sign-in rate limits on.
 *
 * - Without `remoteAddress`, returns `"unknown"` and ignores `X-Forwarded-For`.
 * - If `trusted` is empty or `remoteAddress` is not in `trusted`, ignores `X-Forwarded-For` and returns the
 *   canonicalised peer address.
 * - If `remoteAddress` is in `trusted`, scans `X-Forwarded-For` right-to-left without splitting the whole header and
 *   returns the first valid IP outside `trusted` (failing closed to the nearest trusted hop or peer on malformed text).
 */
export function resolveClientAddress(
	remoteAddress: string | undefined,
	forwardedFor: string | null,
	trusted: TrustedProxies = [],
): string {
	if (remoteAddress === undefined) return "unknown";
	const peer = parseIp(remoteAddress);
	if (peer === undefined) return remoteAddress;
	if (trusted.length === 0 || !isTrustedProxy(peer.bytes, trusted)) return peer.canonical;
	if (forwardedFor === null || forwardedFor.trim() === "") return peer.canonical;

	let lastTrusted: string | undefined;
	let end = forwardedFor.length;
	while (end > 0) {
		const comma = forwardedFor.lastIndexOf(",", end - 1);
		const part = forwardedFor.slice(comma + 1, end).trim();
		end = comma;
		if (part === "") continue;
		const hop = parseIp(part);
		if (hop === undefined) return lastTrusted ?? peer.canonical;
		if (!isTrustedProxy(hop.bytes, trusted)) return hop.canonical;
		lastTrusted = hop.canonical;
	}
	return lastTrusted ?? peer.canonical;
}
