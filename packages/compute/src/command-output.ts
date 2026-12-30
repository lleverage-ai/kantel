/**
 * Byte-bounded sizing for stored command output (`StoredCommand.stdout` and `StoredCommand.stderr`).
 *
 * Cloudflare Durable Objects SQLite enforces an 8 MB limit per string, BLOB or table row, and Cloudflare D1 enforces a
 * 2 MB (2,000,000 byte) limit. Capping streams only by UTF-16 code units (`MAX_OUTPUT_CHARS`, 1 MiB per stream) lets
 * non-ASCII text (up to 3 UTF-8 bytes per code unit) or JSON-escaped control characters such as ANSI escapes (`\u001b`,
 * 6 ASCII bytes per code unit) expand a single command row to 6–12 MB and fail the SQLite write—including the write
 * that records the command's end.
 *
 * Keeping the existing `StoredCommand` shape and bounding each stream and the combined row by exact JSON-encoded UTF-8
 * bytes guarantees every command record (progress, kill note and end) fits safely under both D1's 2 MB cap and Durable
 * Objects SQLite's 8 MB cap, while remaining 100% compatible in both directions with previous versions.
 */
import type { StoredCommand } from "./store.ts";

/** Per-stream cap in JSON-encoded UTF-8 bytes (1 MiB): matches `MAX_OUTPUT_CHARS` for plain ASCII. */
export const MAX_OUTPUT_BYTES = 1024 * 1024;
/** Combined cap for `stdout` + `stderr` in JSON-encoded UTF-8 bytes, well below D1's 2 MB and DO SQLite's 8 MB caps. */
export const MAX_COMMAND_OUTPUT_BYTES = 1_800_000;
/**
 * Extra headroom above `MAX_OUTPUT_BYTES` and `MAX_COMMAND_OUTPUT_BYTES` reserved for synthetic final diagnostics
 * (kill/lost-result notes) so they append strictly past already-consumed stream offsets without trimming recorded output.
 */
export const DIAGNOSTIC_HEADROOM_BYTES = 16_384;
/** Target ceiling for the whole `JSON.stringify(StoredCommand)` UTF-8 payload in bytes (below D1's 2,000,000 B cap). */
export const MAX_COMMAND_ROW_BYTES = 1_900_000;
/** Fallback stderr text recorded when a store with a tighter row limit rejects even a fitted command end. */
export const OMITTED_OUTPUT_NOTE =
	"kantel: command output omitted because the record exceeded the store's row size limit\n";

const utf8Encoder = new TextEncoder();

/** Exact UTF-8 byte length of `text` as JSON string contents (excluding the surrounding quotes). */
export function jsonStringBytes(text: string): number {
	const len = text.length;
	let bytes = 0;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		if (code <= 0x7f) {
			if (
				code === 0x22 ||
				code === 0x5c ||
				code === 0x08 ||
				code === 0x09 ||
				code === 0x0a ||
				code === 0x0c ||
				code === 0x0d
			) {
				bytes += 2;
			} else if (code < 0x20) {
				bytes += 6;
			} else {
				bytes += 1;
			}
		} else if (code <= 0x7ff) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i++;
			} else {
				bytes += 6;
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			bytes += 6;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

/**
 * Truncates `text` on a whole code-point boundary so its JSON-encoded UTF-8 byte length is at most `maxBytes`.
 * Never splits a surrogate pair.
 */
export function truncateJsonBytes(
	text: string,
	maxBytes: number,
): { readonly text: string; readonly truncated: boolean; readonly bytes: number } {
	const limit = Math.max(0, maxBytes);
	const len = text.length;
	let bytes = 0;
	for (let i = 0; i < len; i++) {
		const code = text.charCodeAt(i);
		let unitBytes: number;
		let isPair = false;
		if (code <= 0x7f) {
			if (
				code === 0x22 ||
				code === 0x5c ||
				code === 0x08 ||
				code === 0x09 ||
				code === 0x0a ||
				code === 0x0c ||
				code === 0x0d
			) {
				unitBytes = 2;
			} else if (code < 0x20) {
				unitBytes = 6;
			} else {
				unitBytes = 1;
			}
		} else if (code <= 0x7ff) {
			unitBytes = 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < len ? text.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				unitBytes = 4;
				isPair = true;
			} else {
				unitBytes = 6;
			}
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			unitBytes = 6;
		} else {
			unitBytes = 3;
		}
		if (bytes + unitBytes > limit) {
			return { text: text.slice(0, i), truncated: true, bytes };
		}
		bytes += unitBytes;
		if (isPair) i++;
	}
	return { text, truncated: false, bytes };
}

/**
 * Appends a diagnostic `suffix` (such as a kill or lost-result reason) after `recorded` within `maxBytes` of
 * JSON-encoded UTF-8 bytes, trimming the recorded prefix if needed so the diagnostic suffix is never lost.
 */
export function appendWithBudget(
	recorded: string,
	suffix: string,
	maxBytes: number,
): { readonly text: string; readonly truncated: boolean; readonly bytes: number } {
	const limit = Math.max(0, maxBytes);
	if (suffix === "") return truncateJsonBytes(recorded, limit);
	if (recorded === "") return truncateJsonBytes(suffix, limit);
	const note = truncateJsonBytes(suffix, limit);
	const sep = recorded.endsWith("\n") ? "" : "\n";
	// `\n` encodes as 2 JSON bytes (`\\n`).
	const sepBytes = sep === "" ? 0 : 2;
	const prefixBudget = limit - note.bytes - sepBytes;
	if (prefixBudget <= 0) {
		return { text: note.text, truncated: true, bytes: note.bytes };
	}
	const prefix = truncateJsonBytes(recorded, prefixBudget);
	const joinSep = prefix.text === "" || prefix.text.endsWith("\n") ? "" : "\n";
	const joinBytes = joinSep === "" ? 0 : 2;
	return {
		text: `${prefix.text}${joinSep}${note.text}`,
		truncated: prefix.truncated || note.truncated,
		bytes: prefix.bytes + joinBytes + note.bytes,
	};
}

/**
 * Fits `stdout` and `stderr` within `totalBudget` JSON-encoded UTF-8 bytes, each capped at `perStreamBytes`. When
 * both streams together exceed `totalBudget`, each is guaranteed half the budget and any unused share goes to the
 * other—so a single-stream ASCII command still keeps its full 1 MiB.
 */
export function fitCommandStreams(
	stdout: string,
	stderr: string,
	totalBudget: number,
	perStreamBytes = MAX_OUTPUT_BYTES,
	preserveStderrSuffix?: string,
): { readonly stdout: string; readonly stderr: string; readonly truncated: boolean } {
	const budget = Math.max(0, totalBudget);
	const hasSuffix =
		preserveStderrSuffix !== undefined && preserveStderrSuffix !== "" && stderr.endsWith(preserveStderrSuffix);
	const outCap = Math.min(perStreamBytes, budget);
	// Reserve headroom above the normal per-stream cap for a synthetic diagnostic suffix so it stays past offsets
	// already consumed by incremental readers.
	const errCap = Math.min(hasSuffix ? perStreamBytes + DIAGNOSTIC_HEADROOM_BYTES : perStreamBytes, budget);
	const out = truncateJsonBytes(stdout, outCap);
	const err = hasSuffix
		? (() => {
				const rawPrefix = stderr.slice(0, stderr.length - preserveStderrSuffix.length);
				const prefix = rawPrefix.endsWith("\n") ? rawPrefix.slice(0, -1) : rawPrefix;
				return appendWithBudget(prefix, preserveStderrSuffix, errCap);
			})()
		: truncateJsonBytes(stderr, errCap);
	if (out.bytes + err.bytes <= budget) {
		return { stdout: out.text, stderr: err.text, truncated: out.truncated || err.truncated };
	}
	const half = Math.floor(budget / 2);
	let outLimit: number;
	let errLimit: number;
	if (out.bytes <= half) {
		outLimit = out.bytes;
		errLimit = Math.min(errCap, budget - outLimit);
	} else if (err.bytes <= half) {
		errLimit = err.bytes;
		outLimit = Math.min(outCap, budget - errLimit);
	} else {
		outLimit = Math.min(outCap, half);
		errLimit = Math.min(errCap, budget - outLimit);
	}
	const fittedOut = out.bytes <= outLimit ? out : truncateJsonBytes(out.text, outLimit);
	const fittedErr =
		err.bytes <= errLimit
			? err
			: hasSuffix && err.text.endsWith(preserveStderrSuffix)
				? (() => {
						const rawPrefix = err.text.slice(0, err.text.length - preserveStderrSuffix.length);
						const prefix = rawPrefix.endsWith("\n") ? rawPrefix.slice(0, -1) : rawPrefix;
						return appendWithBudget(prefix, preserveStderrSuffix, errLimit);
					})()
				: truncateJsonBytes(err.text, errLimit);
	return {
		stdout: fittedOut.text,
		stderr: fittedErr.text,
		truncated: out.truncated || err.truncated || fittedOut.truncated || fittedErr.truncated,
	};
}

/**
 * Ensures `JSON.stringify(record)` fits within `maxRowBytes` UTF-8 bytes by trimming `stdout` and `stderr` cleanly on
 * whole code-point boundaries (preserving `preserveStderrSuffix` if given, using `DIAGNOSTIC_HEADROOM_BYTES` so normal
 * diagnostic notes append past recorded output rather than trimming already-consumed prefixes).
 */
export function fitCommandRecord(
	record: StoredCommand,
	maxRowBytes = MAX_COMMAND_ROW_BYTES,
	preserveStderrSuffix?: string,
): StoredCommand {
	// Measure overhead once without stringifying potentially multi-MiB output streams.
	const overhead = utf8Encoder.encode(JSON.stringify({ ...record, stdout: "", stderr: "" })).byteLength;
	const outputCap =
		preserveStderrSuffix !== undefined && preserveStderrSuffix !== ""
			? MAX_COMMAND_OUTPUT_BYTES + DIAGNOSTIC_HEADROOM_BYTES
			: MAX_COMMAND_OUTPUT_BYTES;
	const outputBudget = Math.max(0, Math.min(outputCap, maxRowBytes - overhead));
	const fitted = fitCommandStreams(record.stdout, record.stderr, outputBudget, MAX_OUTPUT_BYTES, preserveStderrSuffix);
	if (fitted.stdout === record.stdout && fitted.stderr === record.stderr && (!fitted.truncated || record.truncated)) {
		return record;
	}
	return {
		...record,
		stdout: fitted.stdout,
		stderr: fitted.stderr,
		truncated: record.truncated || fitted.truncated,
	};
}

/**
 * Truncation metadata for a record-backed `readCommandOutput` stream, accounting for legacy character caps, per-stream
 * JSON-byte caps (multibyte/escaped output), the combined two-stream budget, and fallback output omission while leaving
 * a small uncut companion stream marked `truncated: false`.
 */
export function recordedStreamMeta(
	command: StoredCommand,
	stream: "stdout" | "stderr",
	utf8ByteLength: number,
): { readonly truncated: boolean; readonly limit: number } {
	if (!command.truncated) return { truncated: false, limit: MAX_OUTPUT_BYTES };
	if (command.stdout === "" && command.stderr === OMITTED_OUTPUT_NOTE) {
		return { truncated: true, limit: utf8ByteLength };
	}
	const text = command[stream];
	const other = command[stream === "stdout" ? "stderr" : "stdout"];
	const textJsonBytes = jsonStringBytes(text);
	const perStreamCut =
		text.length >= MAX_OUTPUT_BYTES || utf8ByteLength > MAX_OUTPUT_BYTES - 4 || textJsonBytes > MAX_OUTPUT_BYTES - 6;
	const combinedCut =
		!perStreamCut &&
		textJsonBytes >= Math.floor(MAX_COMMAND_OUTPUT_BYTES / 2) - 6 &&
		textJsonBytes + jsonStringBytes(other) > MAX_COMMAND_OUTPUT_BYTES - 12;
	const truncated = perStreamCut || combinedCut;
	return {
		truncated,
		limit: truncated ? Math.min(MAX_OUTPUT_BYTES, utf8ByteLength) : MAX_OUTPUT_BYTES,
	};
}

/** Whether `error` indicates a database row, string or BLOB size limit rejection (SQLite/D1/DO SQLite). */
export function isRowTooBigError(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const { code, message } = error as { code?: unknown; message?: unknown };
	if (code === "SQLITE_TOOBIG" || code === "ERR_SQLITE_TOOBIG") return true;
	return (
		typeof message === "string" &&
		/SQLITE_TOOBIG|string or BLOB too big|row.*too (?:big|large)|exceeds.*(?:row|value|size) limit/i.test(message)
	);
}
