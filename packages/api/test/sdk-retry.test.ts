// What the SDK does with a Kantel that answers it is restarting or busy, and when to come back.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ApiCall, type CallOptions, send } from "../src/sdk-runtime.ts";

/** A gateway that answers its first `times` calls a 503, as a hosted one does while it is deployed. */
function restarting(times: number, retryAfter: string | null = "2") {
	const sent: { readonly at: number; readonly key: string | null }[] = [];
	const fetcher = (async (_url, init) => {
		init?.signal?.throwIfAborted();
		sent.push({ at: Date.now(), key: new Headers(init?.headers).get("idempotency-key") });
		if (sent.length > times) return Response.json({ ok: true });
		return Response.json(
			{ error: { code: "unavailable", message: "Kantel is restarting or busy; try again shortly" } },
			{ status: 503, headers: retryAfter === null ? {} : { "retry-after": retryAfter } },
		);
	}) as typeof fetch;
	const call = (made: ApiCall, options?: CallOptions) =>
		send(
			{ baseUrl: "https://kantel.example/v1", fetch: fetcher, idempotencyKey: () => crypto.randomUUID() },
			made,
			options,
		);
	return { sent, call };
}

const read: ApiCall = { method: "GET", path: "/whoami" };
const create: ApiCall = { method: "POST", path: "/sandboxes", body: {}, idempotent: true };

describe("a Kantel that says when to come back", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("is asked again then, a call with a key under the same one", async () => {
		const waits = new Set<number>();
		for (const made of [read, create]) {
			const { sent, call } = restarting(2);
			const answer = call(made);
			await vi.runAllTimersAsync();
			expect(await answer).toEqual({ ok: true });
			expect(sent).toHaveLength(3);
			// Never sooner than it says, and not all of its clients in the same second.
			for (const [index, { at }] of sent.slice(1).entries()) {
				const waited = at - (sent[index]?.at ?? 0);
				expect(waited).toBeGreaterThanOrEqual(2_000);
				expect(waited).toBeLessThanOrEqual(3_000);
				waits.add(waited);
			}
			expect(new Set(sent.map(({ key }) => key)).size).toBe(1);
			expect(sent[0]?.key !== null).toBe(made === create);
		}
		expect(waits.size).toBeGreaterThan(1);
	});

	it("is asked no more than twice again, and only what is safe to ask again", async () => {
		const cases: [ApiCall, string | null, number, CallOptions?][] = [
			[read, "2", 3],
			[read, null, 1],
			[read, "3600", 1],
			[{ method: "POST", path: "/sandboxes/sbx_1/stop" }, "2", 1],
			// A route that takes no key does the call again, whatever key it is sent.
			[{ method: "POST", path: "/sandboxes/sbx_1/stop" }, "2", 1, { idempotencyKey: "key" }],
			[{ ...create, body: undefined, raw: { body: new ReadableStream(), type: "application/x-tar" } }, "2", 1],
		];
		for (const [made, retryAfter, times, options] of cases) {
			const { sent, call } = restarting(100, retryAfter);
			const refused = expect(call(made, options)).rejects.toMatchObject({ status: 503, code: "unavailable" });
			await vi.runAllTimersAsync();
			await refused;
			expect(sent).toHaveLength(times);
		}
	});

	it("isn't waited for once the caller gives up", async () => {
		const { sent, call } = restarting(100, "20");
		const caller = new AbortController();
		const refused = expect(call(read, { signal: caller.signal })).rejects.toBe("gone");
		await vi.advanceTimersByTimeAsync(1_000);
		caller.abort("gone");
		await refused;
		await vi.runAllTimersAsync();
		expect(sent).toHaveLength(1);
	});
});
