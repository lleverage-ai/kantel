/**
 * Small helpers the compute plane shares: random IDs and secrets, base64, SHA-256, paths and pages. Web APIs only
 * (`crypto`, `btoa`), so they run wherever `fetch` does.
 */
import { base64ToBytes, bytesToBase64, KantelError } from "@kantel/contracts";

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** `length` characters drawn uniformly from `alphabet` (rejection sampling, so no character is likelier). */
function randomFrom(alphabet: string, length: number): string {
	const limit = 256 - (256 % alphabet.length);
	let out = "";
	while (out.length < length) {
		const bytes = crypto.getRandomValues(new Uint8Array(length * 2));
		for (const byte of bytes) {
			if (byte >= limit) continue;
			out += alphabet.charAt(byte % alphabet.length);
			if (out.length === length) break;
		}
	}
	return out;
}

/** An ID such as `sbx_4kq9x2mt`. */
export const randomId = (prefix: string, length = 10): string => `${prefix}_${randomFrom(BASE36, length)}`;

/** A secret such as `ksk_` and 32 base62 characters. */
export const randomSecret = (prefix: string, length = 32): string => `${prefix}${randomFrom(BASE62, length)}`;

/**
 * A code for a person to read and type, such as `BCDF-GHJK`: eight upper-case consonants (no vowels, so no words; none
 * that look like digits), in two groups of four, as RFC 8628 suggests for a device sign-in's user code.
 */
export const randomUserCode = (): string => {
	const code = randomFrom("BCDFGHJKLMNPQRSTVWXZ", 8);
	return `${code.slice(0, 4)}-${code.slice(4)}`;
};

/** Lower-case letters and digits, for subdomains. */
export const randomSlug = (length: number): string => randomFrom(BASE36, length);

export { base64ToBytes, bytesToBase64 };

/** The SHA-256 of a string, as lower-case hex. */
export async function sha256Hex(text: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A microVM's user's home, where its relative paths and commands start. */
export const HOME = "/home/user";

/** An isolate's files, all of them: where its relative paths and commands start. Nothing outside it is kept. */
export const ISOLATE_HOME = "/workspace";

/** Where a sandbox of this type starts commands and resolves relative paths. */
export const homeFor = (type: "isolate" | "microvm"): string => (type === "isolate" ? ISOLATE_HOME : HOME);

/** An absolute, normalised path: relative ones start at `HOME`; `.` and `..` are resolved, never above `/`. */
export function resolvePath(path: string, base = HOME): string {
	const joined = path.startsWith("/") ? path : `${base}/${path}`;
	const parts: string[] = [];
	for (const part of joined.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/**
 * A file's octal permissions as asked for, such as `0755`; undefined where none are. However a file is written, this is
 * what reads them. `0000` is refused: every host takes it for none given, and the file would be 0644.
 *
 * A digit for set-user-ID, set-group-ID and sticky (`4755`) is taken and left out: a file write always took one, which
 * never reached the file in a microVM.
 */
export function fileMode(asked: string | undefined): number | undefined {
	if (asked === undefined) return undefined;
	const mode = /^0?[0-7]{3,4}$/.test(asked) ? Number.parseInt(asked, 8) & 0o777 : 0;
	if (mode === 0) throw new KantelError("invalid", "mode must be octal permissions, such as 0755, not 0000");
	return mode;
}

/**
 * The refusal of a write that was only to be made where nothing is: a file or a link is there, which any other write
 * replaces. Told from other conflicts by its `reason`.
 */
export const fileThere = (message: string) => new KantelError("conflict", message, { reason: "file_exists" });

/** At most `length` bytes of `bytes` from `offset`; empty from the end on. */
export const sliceRange = (
	bytes: Uint8Array,
	range: { readonly offset: number; readonly length: number },
): Uint8Array =>
	bytes.subarray(Math.min(range.offset, bytes.byteLength), Math.min(range.offset + range.length, bytes.byteLength));

/** The last segment of an absolute path. */
export const baseName = (path: string): string => path.slice(path.lastIndexOf("/") + 1) || "/";

/** The longest page a list answers, and the default. */
export const MAX_PAGE = 500;
export const DEFAULT_PAGE = 50;

/** Parses a page's `limit` and opaque base64 offset `cursor`, throwing `invalid` on a bad cursor. */
export function parsePage(
	limit: number | undefined,
	cursor: string | undefined,
): { readonly offset: number; readonly size: number } {
	let offset = 0;
	if (cursor !== undefined) {
		let decoded = "";
		try {
			decoded = atob(cursor);
		} catch {
			throw new KantelError("invalid", "The cursor is not valid");
		}
		if (!/^\d+$/.test(decoded)) throw new KantelError("invalid", "The cursor is not valid");
		offset = Number(decoded);
	}
	return { offset, size: Math.min(Math.max(limit ?? DEFAULT_PAGE, 1), MAX_PAGE) };
}

/** One page of `items`, with an opaque cursor (a base64 offset) when more follow. */
export function paginate<T>(
	items: readonly T[],
	limit: number | undefined,
	cursor: string | undefined,
): { items: T[]; nextCursor?: string } {
	const { offset, size } = parsePage(limit, cursor);
	const page = items.slice(offset, offset + size);
	const next = offset + size;
	return next < items.length ? { items: page, nextCursor: btoa(String(next)) } : { items: page };
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * 3_600_000;

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
export const notFound = (what: string) => new KantelError("not_found", `No such ${what}`);
export const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];
/** Newest first, of items in the order they were recorded (a store's `list`): of two of one millisecond, the later. */
export const newestFirst = <T extends { readonly createdAt: number }>(items: readonly T[]): T[] =>
	[...items].reverse().sort((a, b) => b.createdAt - a.createdAt);

/** `work` on each item, `atOnce` at a time, answered in the items' order. */
export async function inTurns<T, R>(items: readonly T[], atOnce: number, work: (item: T) => Promise<R>): Promise<R[]> {
	const answers: R[] = [];
	const left = items.entries();
	const turn = async () => {
		for (const [at, item] of left) answers[at] = await work(item);
	};
	await Promise.all(Array.from({ length: Math.min(atOnce, items.length) }, turn));
	return answers;
}

/**
 * Runs work in lanes, `atOnce` of each lane's at a time and the rest in the order given: slow work holds up its own lane
 * alone.
 */
export function createLanes(atOnce: number): <T>(lane: string, work: () => Promise<T>) => Promise<T> {
	const lanes = new Map<string, { running: number; readonly waiting: (() => void)[] }>();
	return async (name, work) => {
		const lane = lanes.get(name) ?? { running: 0, waiting: [] };
		lanes.set(name, lane);
		if (lane.running < atOnce) lane.running++;
		else await new Promise<void>((resolve) => lane.waiting.push(resolve));
		try {
			return await work();
		} finally {
			// Its place goes to the next waiting, or is given up.
			const next = lane.waiting.shift();
			if (next !== undefined) next();
			else if (--lane.running === 0) lanes.delete(name);
		}
	};
}

export const clip = (text: string, length: number) => (text.length > length ? text.slice(0, length) : text);
