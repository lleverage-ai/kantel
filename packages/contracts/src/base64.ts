/**
 * Standard base64 and base64url codecs shared across packages. Uses the runtime's native `Buffer` where present (Node,
 * Bun, Cloudflare Workers with `nodejs_compat`) while keeping strict validation identical to `atob`, and falls back to
 * Web APIs (`btoa` / `atob`) elsewhere without per-byte callbacks.
 */
import { KantelError } from "./common.ts";

interface NodeBufferLike {
	readonly buffer: ArrayBufferLike;
	readonly byteOffset: number;
	readonly byteLength: number;
	toString(encoding: "base64"): string;
}

interface NodeBufferConstructor {
	from(buffer: ArrayBufferLike, byteOffset: number, length: number): NodeBufferLike;
	from(text: string, encoding: "base64"): NodeBufferLike;
	byteLength(text: string, encoding: "utf8"): number;
}

const NodeBuffer = (globalThis as { readonly Buffer?: NodeBufferConstructor }).Buffer;

/** HTML / WHATWG ASCII whitespace stripped by `atob`. */
const ASCII_WHITESPACE = /[\t\n\f\r ]/;
const ASCII_WHITESPACE_ALL = /[\t\n\f\r ]+/g;
const BASE64URL_CHARS = /^[A-Za-z0-9_-]*$/;

const invalidBase64 = () => new KantelError("invalid", "The content is not valid base64");

/** Bytes as canonical standard base64 (with `=` padding). */
export function bytesToBase64(bytes: Uint8Array): string {
	if (NodeBuffer !== undefined) {
		return NodeBuffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
	}
	let binary = "";
	for (let offset = 0; offset < bytes.length; offset += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
	}
	return btoa(binary);
}

/**
 * Standard base64 as bytes; throws `KantelError("invalid")` when `text` is not valid base64 (matching `atob`'s
 * forgiveness of ASCII whitespace and omitted trailing `=`, while rejecting every invalid character, non-ASCII code
 * unit, base64url `-`/`_` and misplaced padding).
 */
export function base64ToBytes(text: string): Uint8Array<ArrayBuffer> {
	if (NodeBuffer !== undefined) {
		const cleaned = ASCII_WHITESPACE.test(text) ? text.replace(ASCII_WHITESPACE_ALL, "") : text;
		const len = cleaned.length;
		if (len === 0) return new Uint8Array(0);
		const rem = len & 3;
		// `Buffer.from(..., "base64")` silently skips invalid bytes, truncates code units > 0xff and accepts `-`/`_`.
		// Rejecting non-ASCII (`byteLength !== len`), `-`/`_`, `len % 4 === 1`, and misplaced `=` leaves only strings
		// where every skipped char or early `=` strictly lowers `buf.byteLength` below `expected`, since `len - pad`
		// can never be 1 mod 4.
		if (rem === 1 || NodeBuffer.byteLength(cleaned, "utf8") !== len || cleaned.includes("-") || cleaned.includes("_")) {
			throw invalidBase64();
		}
		let pad = 0;
		if (rem === 0) {
			if (cleaned.charCodeAt(len - 1) === 61) {
				pad = 1;
				if (cleaned.charCodeAt(len - 2) === 61) pad = 2;
			}
		} else if (cleaned.charCodeAt(len - 1) === 61) {
			throw invalidBase64();
		}
		const expected = Math.floor(((len - pad) * 3) / 4);
		const buf = NodeBuffer.from(cleaned, "base64");
		if (buf.byteLength !== expected) throw invalidBase64();
		return new Uint8Array(buf.buffer as ArrayBuffer, buf.byteOffset, buf.byteLength);
	}
	let binary: string;
	try {
		binary = atob(text);
	} catch {
		throw invalidBase64();
	}
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
}

/** Bytes as unpadded base64url (RFC 4648 §5). */
export function bytesToBase64url(bytes: Uint8Array): string {
	return bytesToBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Unpadded base64url as bytes; throws `KantelError("invalid")` on invalid input. */
export function base64urlToBytes(text: string): Uint8Array<ArrayBuffer> {
	if (!BASE64URL_CHARS.test(text)) throw invalidBase64();
	return base64ToBytes(text.replaceAll("-", "+").replaceAll("_", "/"));
}
