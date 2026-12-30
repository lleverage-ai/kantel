/** The IDs and secrets the registry makes, at random, and the hash it keeps of a secret. */

function base64url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export const secret = (prefix: string) => `${prefix}${base64url(crypto.getRandomValues(new Uint8Array(32)))}`;
export const shortId = (prefix: string) =>
	`${prefix}_${base64url(crypto.getRandomValues(new Uint8Array(9)))
		.toLowerCase()
		.replace(/[^a-z0-9]/g, "")}`;

/** A secret's SHA-256, hex: what the records keep. */
export async function hashSecret(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
