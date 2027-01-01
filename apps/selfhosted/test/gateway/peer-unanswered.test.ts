// A call relayed to the replica holding the host says whether the host may have carried it out: one sent on whose answer
// was lost is `unanswered`, so what it would have placed is kept; one the peer refused before sending it on, or that
// never left, isn't.
import { createMemoryClusterStore, createReplicaKey, type ReplicaRecord, signPeerRequest } from "@kantel/hosts/cluster";
import { type CallOptions, HostCallError, type HostHub } from "@kantel/hosts/hub";
import { describe, expect, it } from "vitest";
import { CLUSTER_PATH, createGatewayCluster, createPeerTransport } from "../../src/gateway/cluster.ts";

const peer: ReplicaRecord = { id: "rep_b", url: "http://peer.test", publicKey: "", startedAt: 0, heartbeatAt: 0 };

async function failureOf(fetch: typeof globalThis.fetch, signal?: AbortSignal): Promise<HostCallError> {
	const transport = createPeerTransport({ replicaId: "rep_a", key: await createReplicaKey(), fetch });
	try {
		await transport.call(peer, "host_1", "sandbox.create", {}, signal === undefined ? {} : { signal });
	} catch (error) {
		if (error instanceof HostCallError) return error;
		throw error;
	}
	throw new Error("The call succeeded");
}

const answering = (lines: string, status = 200) =>
	(async () => new Response(lines, { status })) as unknown as typeof globalThis.fetch;

describe("a relayed call's failure", () => {
	it("carries the host's own error, answered", async () => {
		const error = await failureOf(answering(`${JSON.stringify({ error: { code: "capacity", message: "full" } })}\n`));
		expect(error.code).toBe("capacity");
		expect(error.unanswered).toBe(false);
	});

	it("carries the peer's word that the host never answered", async () => {
		const lost = { error: { code: "unavailable", message: "The host disconnected: gone", unanswered: true } };
		const error = await failureOf(answering(`${JSON.stringify(lost)}\n`));
		expect(error.unanswered).toBe(true);
		expect(error.disconnected).toBe(false);
	});

	it("carries the peer's word that the host wasn't there, so a stop waits for it (#737)", async () => {
		const gone = {
			error: { code: "unavailable", message: "The host disconnected: gone", unanswered: true, disconnected: true },
		};
		const error = await failureOf(answering(`${JSON.stringify(gone)}\n`));
		expect(error.disconnected).toBe(true);
		expect(error.unanswered).toBe(true);
		expect(
			(await failureOf(answering(`${JSON.stringify({ error: { code: "capacity", message: "full" } })}\n`)))
				.disconnected,
		).toBe(false);
	});

	it("carries the host's word that a failed start let go of the sandbox's memory", async () => {
		const dropped = { error: { code: "internal", message: "no free sandbox addresses", memoryDropped: true } };
		expect((await failureOf(answering(`${JSON.stringify(dropped)}\n`))).memoryDropped).toBe(true);
		expect(
			(await failureOf(answering(`${JSON.stringify({ error: { code: "capacity", message: "full" } })}\n`)))
				.memoryDropped,
		).toBe(false);
	});

	it("carries the host's word on what a failed stop left", async () => {
		for (const left of ["stopped", "paused"]) {
			const failed = { error: { code: "internal", message: "no space left on device", left } };
			expect((await failureOf(answering(`${JSON.stringify(failed)}\n`))).left).toBe(left);
		}
	});

	it("carries the host's word that it hasn't the snapshot", async () => {
		const lacks = { error: { code: "not_found", message: "no snapshot snap_1 on this host", noSnapshot: true } };
		expect((await failureOf(answering(`${JSON.stringify(lacks)}\n`))).noSnapshot).toBe(true);
	});

	it("is unanswered when the peer's answer never comes", async () => {
		expect((await failureOf(answering(""))).unanswered).toBe(true);
		expect((await failureOf(answering("", 502))).unanswered).toBe(true);
		const unreachable = (async () => {
			throw new TypeError("socket hang up");
		}) as unknown as typeof globalThis.fetch;
		expect((await failureOf(unreachable)).unanswered).toBe(true);
	});

	it("isn't unanswered when the peer refused it, or it never left", async () => {
		expect((await failureOf(answering("", 409))).unanswered).toBe(false);
		const aborted = new AbortController();
		aborted.abort();
		let sent = false;
		const spy = (async () => {
			sent = true;
			return new Response("");
		}) as unknown as typeof globalThis.fetch;
		const error = await failureOf(spy, aborted.signal);
		expect(sent).toBe(false);
		expect(error.unanswered).toBe(false);
	});

	it("carries the run of the host an operation was sent to, and asks it again by a route an older replica refuses", async () => {
		const gone = {
			error: { code: "unavailable", message: "gone", unanswered: true, disconnected: true, run: "run_1" },
		};
		expect((await failureOf(answering(`${JSON.stringify(gone)}\n`))).run).toBe("run_1");

		const sent: { path: string; body: unknown }[] = [];
		const spy = (async (url: string, init: RequestInit) => {
			sent.push({ path: new URL(url).pathname, body: JSON.parse(String(init.body)) });
			return new Response(`${JSON.stringify({ result: null })}\n`);
		}) as unknown as typeof globalThis.fetch;
		const transport = createPeerTransport({ replicaId: "rep_a", key: await createReplicaKey(), fetch: spy });
		await transport.call(peer, "host_1", "sandbox.stop", {}, { operationId: "op_1" });
		await transport.call(peer, "host_1", "sandbox.stop", {}, { operationId: "op_1", run: "run_1" });
		expect(sent.map(({ path }) => path.split("/").pop())).toEqual(["call", "call-again"]);
		expect(sent[1]?.body).toMatchObject({ operationId: "op_1", run: "run_1" });
	});
});

describe("a call relayed here", () => {
	/** Relays a call to a replica that takes `checkMs` to check who signed it; answers with what it said and what it sent on. */
	async function relayed(checkMs: number, timeoutMs: number, signal?: AbortSignal) {
		const store = createMemoryClusterStore();
		const key = await createReplicaKey();
		const from = { ...peer, id: "rep_from", publicKey: key.publicKey, heartbeatAt: Date.now() };
		await store.putReplica(from);
		const gateway = await createGatewayCluster({
			url: "http://here.test",
			store: {
				...store,
				async getReplica(id) {
					await new Promise((resolve) => setTimeout(resolve, checkMs));
					return store.getReplica(id);
				},
			},
		});
		const sent: CallOptions[] = [];
		gateway.cluster.route({
			connected: () => true,
			call: async (_hostId: string, _method: string, _params: unknown, options: CallOptions) => {
				sent.push(options);
				return "done";
			},
		} as unknown as HostHub);
		const body = JSON.stringify({ hostId: "host_1", method: "sandbox.stop", params: {}, timeoutMs });
		const signed = await signPeerRequest(key, { from: from.id, to: gateway.cluster.replicaId }, "call", body);
		const response = await gateway.peerRoutes(
			new Request(`http://here.test${CLUSTER_PATH}/call`, {
				method: "POST",
				body,
				headers: {
					"x-kantel-replica": signed.replica,
					"x-kantel-at": signed.at,
					"x-kantel-nonce": signed.nonce,
					"x-kantel-signature": signed.signature,
				},
				...(signal === undefined ? {} : { signal }),
			}),
		);
		return { answer: await response?.text(), sent };
	}

	it("has the time it was given, counted from when it came", async () => {
		const { answer, sent } = await relayed(60, 5_000);
		expect(answer).toContain('"done"');
		expect(sent[0]?.timeoutMs).toBeLessThanOrEqual(4_945);
	});

	it("isn't sent on once that time is up, or its asker has gone, by when it is checked", async () => {
		const late = await relayed(80, 40);
		expect(late.answer).toContain('"timeout"');
		expect(late.answer).not.toContain("unanswered");
		const asker = new AbortController();
		setTimeout(() => asker.abort(), 20);
		const left = await relayed(80, 5_000, asker.signal);
		expect([late.sent, left.sent]).toEqual([[], []]);
	});
});
