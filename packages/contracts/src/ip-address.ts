/** IP addresses and ranges as bytes: the one reading of them, for every setting and check that goes by an address. */

/** An IP address's bytes: 4 of them, or 16. */
export type IpAddress = readonly number[];

/** The addresses whose first `bits` bits are `base`'s. */
export interface IpRange {
	readonly base: IpAddress;
	readonly bits: number;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
/** IPv4 addresses written as IPv6 ones (`::ffff:a.b.c.d`), as a socket of both kinds says an IPv4 peer. */
const MAPPED: IpRange = { base: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0], bits: 96 };

/**
 * An address as text to its bytes, a mapped IPv4 one as the IPv4 address it is. Undefined for anything else: a name, an
 * address with a zone, and an IPv4 one with a leading zero, which some read as octal and some don't.
 */
export function parseIpAddress(text: string): IpAddress | undefined {
	const four = IPV4.exec(text);
	if (four !== null) {
		const parts = four.slice(1);
		const bytes = parts.map(Number);
		return bytes.every((byte, at) => byte <= 255 && String(byte) === parts[at]) ? bytes : undefined;
	}
	if (!text.includes(":") || !/^[0-9a-f:.]+$/i.test(text)) return undefined;
	let canonical: string;
	try {
		canonical = canonicalIpv6(text);
	} catch {
		return undefined;
	}
	const [head = "", tail] = canonical.split("::");
	const words = (part: string) => (part === "" ? [] : part.split(":").map((word) => Number.parseInt(word, 16)));
	const before = words(head);
	const after = tail === undefined ? [] : words(tail);
	const all = [...before, ...new Array<number>(8 - before.length - after.length).fill(0), ...after];
	const bytes = all.flatMap((word) => [word >> 8, word & 0xff]);
	return inIpRange(bytes, MAPPED) ? bytes.slice(12) : bytes;
}

/** The URL parser reads every spelling of an IPv6 address, and writes one; it throws for what is none. */
const canonicalIpv6 = (text: string): string => new URL(`http://[${text}]/`).hostname.slice(1, -1);

/** An address's one spelling. */
export function formatIpAddress(address: IpAddress): string {
	if (address.length === 4) return address.join(".");
	const words = Array.from({ length: 8 }, (_, at) =>
		(((address[at * 2] ?? 0) << 8) | (address[at * 2 + 1] ?? 0)).toString(16),
	);
	return canonicalIpv6(words.join(":"));
}

export function inIpRange(address: IpAddress, { base, bits }: IpRange): boolean {
	if (address.length !== base.length) return false;
	for (let index = 0; index * 8 < bits; index++) {
		const mask = bits - index * 8 >= 8 ? 0xff : (0xff << (8 - (bits - index * 8))) & 0xff;
		if (((address[index] ?? 0) & mask) !== ((base[index] ?? 0) & mask)) return false;
	}
	return true;
}

/** `10.0.0.0/8`, or an address as the range of it alone; undefined for anything else. A mapped range is the IPv4 one it maps. */
export function parseIpRange(text: string): IpRange | undefined {
	const slash = text.indexOf("/");
	const address = slash < 0 ? text : text.slice(0, slash);
	const base = parseIpAddress(address);
	if (base === undefined) return undefined;
	if (slash < 0) return { base, bits: base.length * 8 };
	const length = text.slice(slash + 1);
	if (!/^\d{1,3}$/.test(length)) return undefined;
	const bits = address.includes(":") && base.length === 4 ? Number(length) - 96 : Number(length);
	return bits >= 0 && bits <= base.length * 8 ? { base, bits } : undefined;
}
