// Git signing keys built as a test needs them: none is written out, and none signs anything.
import { bytesToBase64 } from "../src/util.ts";

function encodeSshString(data: Uint8Array | string): Uint8Array {
	const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
	const out = new Uint8Array(4 + bytes.length);
	const view = new DataView(out.buffer);
	view.setUint32(0, bytes.length, false);
	out.set(bytes, 4);
	return out;
}

export function concat(...parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

export function buildSshEd25519Key(options: { readonly seedByte?: number; readonly encrypted?: boolean } = {}): string {
	const pub = new Uint8Array(32).fill(options.seedByte ?? 0x42);
	const pubBlob = concat(encodeSshString("ssh-ed25519"), encodeSshString(pub));
	const cipher = options.encrypted === true ? "aes256-ctr" : "none";
	const kdf = options.encrypted === true ? "bcrypt" : "none";
	const kdfOpts =
		options.encrypted === true
			? concat(encodeSshString(new Uint8Array(16).fill(1)), new Uint8Array([0, 0, 0, 16]))
			: new Uint8Array(0);
	const privBody = concat(
		new Uint8Array([0x12, 0x34, 0x56, 0x78, 0x12, 0x34, 0x56, 0x78]),
		encodeSshString("ssh-ed25519"),
		encodeSshString(pub),
		encodeSshString(new Uint8Array(64).fill(0x99)),
		encodeSshString("test@example.com"),
		new Uint8Array([1, 2, 3, 4]),
	);
	const full = concat(
		new TextEncoder().encode("openssh-key-v1\0"),
		encodeSshString(cipher),
		encodeSshString(kdf),
		encodeSshString(kdfOpts),
		new Uint8Array([0, 0, 0, 1]),
		encodeSshString(pubBlob),
		encodeSshString(privBody),
	);
	const b64 = bytesToBase64(full);
	return ["-----BEGIN OPENSSH PRIVATE KEY-----", b64, "-----END OPENSSH PRIVATE KEY-----", ""].join("\n");
}
