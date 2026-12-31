/**
 * An answer that says how long it is, as its client gets it. Workers send a stream's length only when they know it
 * themselves: a `Content-Length` set on any other stream is dropped, and the body goes in chunks, so a client can't tell
 * how much is to come. Each object passes what it answers through here, the length being lost on the way to the Worker.
 */
export function withDeclaredLength(answer: Response): Response {
	const declared = answer.headers.get("content-length");
	if (answer.body === null || declared === null || !Number.isSafeInteger(Number(declared))) return answer;
	return new Response(answer.body.pipeThrough(new FixedLengthStream(Number(declared))), answer);
}
