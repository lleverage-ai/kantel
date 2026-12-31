/** WebSockets closed with a reason that may be too long, or anything a host said. */

/** A WebSocket close reason is at most 123 bytes of UTF-8 (RFC 6455); a longer one makes `close` throw. */
const CLOSE_REASON_BYTES = 123;

/** `reason`, cut at a character boundary to fit a close frame. */
export function closeReason(reason: string): string {
	const encoder = new TextEncoder();
	if (encoder.encode(reason).byteLength <= CLOSE_REASON_BYTES) return reason;
	let out = "";
	let bytes = 0;
	for (const character of reason) {
		const size = encoder.encode(character).byteLength;
		if (bytes + size > CLOSE_REASON_BYTES) break;
		out += character;
		bytes += size;
	}
	return out;
}

/**
 * Closes `socket` with `reason` cut to fit (`closeReason`), and never throws: a socket that is already gone, or a code
 * or reason it won't take, is the same as closed. For a client's socket closed with what a host said (a port's end,
 * a refused open), which an untrusted host can make anything.
 */
export function closeQuietly(
	socket: { close(code?: number, reason?: string): void },
	code: number,
	reason: string,
): void {
	try {
		socket.close(code, closeReason(reason));
	} catch {
		try {
			socket.close(1011);
		} catch {
			// Already closed.
		}
	}
}
