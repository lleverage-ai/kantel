import { execFile, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { computeSchema } from "@kantel/api";
import { describe, expect, it, vi } from "vitest";
import {
	createOutbound,
	isPublicAddress,
	type OutboundDialer,
	parseAddress,
	parseOutboundAllow,
	refusedDestinations,
} from "../src/outbound.ts";
import { createMemoryStore, type StoredWebhook } from "../src/store.ts";
import { createWebhookDispatcher, DISABLE_AFTER_FAILURES, newWebhookSecret, RETRY_DELAYS_MS } from "../src/webhooks.ts";
// The addresses both this and the host's egress proxy (apps/host/internal/egress/destinations_test.go) are held to.
import addresses from "./addresses.json" with { type: "json" };

const REQUEST = { headers: {}, body: "{}", timeoutMs: 1_000 };

/** A guard whose names are answered from `names`, and which records the address of each connection it makes. */
function guard(names: { readonly [host: string]: readonly string[] }, allow = "") {
	const dialled: string[] = [];
	const dialer: OutboundDialer = {
		async resolve(host) {
			const answer = names[host];
			if (answer === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" });
			return answer;
		},
		async connect(_url, address) {
			return {
				async post() {
					dialled.push(address);
					return 200;
				},
				close() {},
			};
		},
	};
	return { outbound: createOutbound({ dialer, allow: parseOutboundAllow(allow) }), dialled };
}

describe("a public address", () => {
	const isPublic = (text: string) => {
		const address = parseAddress(text);
		return address !== undefined && isPublicAddress(address);
	};

	it("is judged as the host's egress proxy judges it", () => {
		expect(addresses.public.filter((address) => !isPublic(address))).toEqual([]);
		expect([...addresses.refused, ...addresses.metadata].filter(isPublic)).toEqual([]);
	});

	it.each([
		[
			"the ends of a range",
			["127.255.255.254", "172.31.255.255", "100.127.255.255", "239.255.255.255", "fdff::1", "febf::1"],
		],
		["another spelling", ["::ffff:7f00:1", "0:0:0:0:0:ffff:0a00:0001", "::FFFF:10.0.0.1", "2606:4700::5efe:10.0.0.1"]],
		["not an address it reads", ["fe80::1%eth0", "1.2.3", "256.1.1.1", "example.com", ""]],
	])("is not one that is %s", (_kind, others) => {
		expect(others.filter(isPublic)).toEqual([]);
	});
});

describe("a URL as it is saved", () => {
	const names = { "hooks.example": ["93.184.215.14"], "inside.example": ["10.1.2.3"], both: ["10.1.2.3", "1.1.1.1"] };

	it("is taken when it is HTTPS at a public address, or its name doesn't resolve yet", async () => {
		const { outbound } = guard(names);
		for (const url of [
			"https://hooks.example/in",
			"https://1.1.1.1:8443/",
			"https://later.example/",
			"https://both/",
		]) {
			await expect(outbound.check(url, "The URL"), url).resolves.toBeUndefined();
		}
	});

	it("is refused with what is wrong with it, and never the address a name has", async () => {
		const { outbound } = guard(names);
		for (const [url, why] of [
			["nope", "The URL is not a URL"],
			["ftp://hooks.example/", "The URL must be HTTPS"],
			["http://hooks.example/", "The URL must be HTTPS"],
			["https://me:pw@hooks.example/", "The URL can't hold a user name or password"],
			["https://inside.example/", "The URL must be at a public address"],
			["https://127.0.0.1./", "The URL must be at a public address"],
			["https://0177.0.0.1/", "The URL must be at a public address"],
			["https://0x7f.1/", "The URL must be at a public address"],
			["https://2130706433/", "The URL must be at a public address"],
			["https://127.1/", "The URL must be at a public address"],
			["https://①②⑦.0.0.1/", "The URL must be at a public address"],
			["https://[::ffff:7f00:1]/", "The URL must be at a public address"],
			["https://[0:0:0:0:0:0:0:1]/", "The URL must be at a public address"],
		] as const) {
			const refused = await outbound.check(url, "The URL").catch((error: unknown) => error);
			expect(refused, url).toMatchObject({ code: "invalid", message: expect.stringContaining(why) });
			expect((refused as Error).message, url).not.toContain("10.1.2.3");
		}
	});

	it("without a way to choose the address (a Worker), has its scheme, address and private names checked", async () => {
		const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 302 }));
		const outbound = createOutbound({ fetch: send });
		const named = ["db.internal", "db.localdomain", "db.corp", "nas.home", "router.home.arpa"].map(
			(h) => `https://${h}/`,
		);
		for (const url of ["http://hooks.example/", "https://10.0.0.1/", "https://localhost/", ...named]) {
			await expect(outbound.check(url, "The URL"), url).rejects.toMatchObject({ code: "invalid" });
			expect(await outbound.post(url, "The endpoint", REQUEST), url).toMatchObject({ refused: true });
		}
		expect(send).not.toHaveBeenCalled();
		expect(await outbound.post("https://hooks.example/", "The endpoint", REQUEST)).toMatchObject({
			ok: false,
			status: 302,
			error: expect.stringContaining("doesn't follow"),
		});
		expect(send.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
	});
});

describe("KANTEL_OUTBOUND_ALLOW", () => {
	const names = {
		"collector.internal": ["10.1.2.3"],
		"a.svc.internal": ["10.9.9.9"],
		"svc.internal": ["10.9.9.9"],
		"public.example": ["1.1.1.1"],
		"metadata.internal": ["169.254.169.254"],
	};
	const sentTo = async (allow: string, url: string) => {
		const { outbound, dialled } = guard(names, allow);
		await outbound.post(url, "The endpoint", REQUEST);
		return dialled;
	};

	it("allows the hosts and ranges it names, over HTTP too, and nothing else", async () => {
		expect(await sentTo("collector.internal", "http://collector.internal:4318/")).toEqual(["10.1.2.3"]);
		expect(await sentTo("Collector.Internal.", "https://collector.internal/")).toEqual(["10.1.2.3"]);
		expect(await sentTo("collector.internal:4318", "http://collector.internal:4318/")).toEqual(["10.1.2.3"]);
		expect(await sentTo("collector.internal:4318", "http://collector.internal:9200/")).toEqual([]);
		expect(await sentTo("*.svc.internal", "http://a.svc.internal/")).toEqual(["10.9.9.9"]);
		expect(await sentTo("*.svc.internal", "http://svc.internal/")).toEqual([]);
		expect(await sentTo("10.1.0.0/16, 192.168.0.1", "http://collector.internal/")).toEqual(["10.1.2.3"]);
		expect(await sentTo("10.1.0.0/16 192.168.0.1", "http://a.svc.internal/")).toEqual([]);
		expect(await sentTo("[fd12::1]:4318", "http://[fd12::1]:4318/")).toEqual(["fd12::1"]);
		expect(await sentTo("::ffff:10.1.0.0/112", "http://10.1.2.3/")).toEqual(["10.1.2.3"]);
		// Allowing one host doesn't turn plain HTTP on for the rest.
		expect(await sentTo("collector.internal", "http://public.example/")).toEqual([]);
	});

	it("never allows a cloud's metadata service, however wide it is", async () => {
		expect(await sentTo("0.0.0.0/0", "http://169.254.169.254/")).toEqual([]);
		expect(await sentTo("*.internal", "http://metadata.internal/")).toEqual([]);
	});

	it("stops on an entry that is none of these", () => {
		for (const bad of ["http://collector", "10.0.0.0/33", "10.0/8", "10.1", "a b:0", "host:99999", "[::1", "*"]) {
			expect(() => parseOutboundAllow(bad), bad).toThrow(/KANTEL_OUTBOUND_ALLOW/);
		}
		expect(parseOutboundAllow(undefined)).toEqual([]);
		expect(parseOutboundAllow(" , ")).toEqual([]);
	});
});

describe("a name with several addresses", () => {
	/** A dialer whose tries to connect end as `reached` says, and whose POSTs end as `posted` does. */
	const several = (reached: { readonly [address: string]: "opens" | "stalls" | "refuses" }, posted?: () => never) => {
		const tried: string[] = [];
		const sent: string[] = [];
		const closed: string[] = [];
		const outbound = createOutbound({
			dialer: {
				resolve: async () => ["10.0.0.1", ...Object.keys(reached)],
				async connect(_url, address, signal) {
					tried.push(address);
					if (reached[address] === "refuses") throw Object.assign(new Error("no"), { code: "ECONNREFUSED" });
					if (reached[address] === "stalls") {
						await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
					}
					return {
						async post() {
							sent.push(address);
							return posted?.() ?? 200;
						},
						close() {
							closed.push(address);
						},
					};
				},
			},
		});
		return { tried, sent, closed, post: () => outbound.post("https://hooks.example/", "The endpoint", REQUEST) };
	};

	it("sends to one that connects when another stalls or refuses, never to one that isn't permitted", async () => {
		const stalled = several({ "1.1.1.1": "stalls", "1.0.0.1": "stalls", "2606:4700::1": "opens" });
		expect((await stalled.post()).status).toBe(200);
		expect(stalled.sent).toEqual(["2606:4700::1"]);
		expect(stalled.tried).toEqual(["1.1.1.1", "2606:4700::1"]);
		expect(stalled.closed).toEqual(["2606:4700::1"]);
		const refused = several({ "1.1.1.1": "refuses", "1.0.0.1": "opens" });
		expect((await refused.post()).status).toBe(200);
		expect(refused.sent).toEqual(["1.0.0.1"]);
		expect(refused.closed).toEqual(["1.0.0.1"]);
	});

	it("sends nothing when none connects, within the time allowed, and never sends a failed POST again", async () => {
		const stalled = several({ "1.1.1.1": "stalls", "1.0.0.1": "stalls" });
		expect(await stalled.post()).toEqual({ ok: false, error: "The endpoint didn't answer within 1 seconds" });
		expect(stalled.sent).toEqual([]);
		const refused = several({ "1.1.1.1": "refuses", "1.0.0.1": "refuses" });
		expect((await refused.post()).error).toBe("The endpoint refused the connection");
		const failing = several({ "1.1.1.1": "opens", "1.0.0.1": "opens" }, () => {
			throw Object.assign(new Error("reset"), { code: "ECONNRESET" });
		});
		expect((await failing.post()).ok).toBe(false);
		expect(failing.sent).toEqual(["1.1.1.1"]);
		expect(failing.closed).toEqual(["1.1.1.1"]);
	});

	it("closes any losing connection that resolves after a winner is chosen", async () => {
		const closed: string[] = [];
		const resolvers: (() => void)[] = [];
		const outbound = createOutbound({
			dialer: {
				resolve: async () => ["1.1.1.1", "2606:4700::1"],
				connect(_url, address) {
					return new Promise((resolve) => {
						resolvers.push(() =>
							resolve({
								async post() {
									return 200;
								},
								close() {
									closed.push(address);
								},
							}),
						);
						// Both resolve together once the staggered second attempt has begun.
						if (resolvers.length === 2) {
							for (const finish of resolvers) finish();
						}
					});
				},
			},
		});
		expect((await outbound.post("https://hooks.example/", "The endpoint", REQUEST)).status).toBe(200);
		expect(closed.sort()).toEqual(["1.1.1.1", "2606:4700::1"]);
	});
});

describe("a failure to send", () => {
	it("is told in words of its own, not the target's or the network's", async () => {
		const secret = "connect ECONNREFUSED 10.4.5.6:5432 (db-primary)";
		for (const [code, said] of [
			["ECONNREFUSED", "The endpoint refused the connection"],
			["CERT_HAS_EXPIRED", "The endpoint's TLS certificate has expired"],
			["DEPTH_ZERO_SELF_SIGNED_CERT", "The endpoint's TLS certificate isn't signed by an authority Kantel trusts"],
			["ENOTFOUND", "The endpoint's host name could not be resolved"],
			["SOMETHING_NEW", "The endpoint could not be reached"],
		]) {
			// `fetch` puts the reason in `cause`.
			const outbound = createOutbound({
				fetch: async () => {
					throw new TypeError("fetch failed", { cause: Object.assign(new Error(secret), { code }) });
				},
			});
			expect(await outbound.post("https://hooks.example/", "The endpoint", REQUEST)).toEqual({
				ok: false,
				error: said,
			});
		}
	});
});

const webhook = (url: string): StoredWebhook => ({
	id: "whk_1",
	accountId: "acc_1",
	name: "hook",
	url,
	events: ["sandbox.running"],
	enabled: true,
	createdAt: 0,
	secret: newWebhookSecret(),
	consecutiveFailures: 0,
});

describe("a destination saved before it was refused", () => {
	const event: computeSchema.Event = {
		id: "evt_1",
		type: "sandbox.running",
		accountId: "acc_1",
		createdAt: 0,
		sandboxId: "sbx_1",
		data: { name: "brave-otter", state: "running" },
	};

	it("fails its deliveries saying why, stays enabled, and is sent to once the deployment allows it", async () => {
		const store = createMemoryStore();
		await store.webhooks.put(webhook("http://receiver.internal/in"));
		const names = { "receiver.internal": ["10.1.2.3"] };
		const clock = { now: 0 };
		const before = guard(names);
		const refusing = createWebhookDispatcher({ store, outbound: before.outbound, now: () => clock.now });
		for (let round = 0; round <= DISABLE_AFTER_FAILURES; round++) {
			await refusing.enqueue({ ...event, id: `evt_${round}` });
			await refusing.drain();
			for (const delay of RETRY_DELAYS_MS) {
				clock.now += delay;
				await refusing.drain();
			}
		}
		expect(before.dialled).toEqual([]);
		const failed = await store.deliveries.list({ state: "failed" });
		expect(failed).toHaveLength(DISABLE_AFTER_FAILURES + 1);
		expect(failed[0]?.lastError).toMatch(/^Not sent: the URL must be .*KANTEL_OUTBOUND_ALLOW/);
		expect(await store.webhooks.get("whk_1")).toMatchObject({ enabled: true, lastDelivery: { ok: false } });

		const after = guard(names, "receiver.internal");
		const allowing = createWebhookDispatcher({ store, outbound: after.outbound, now: () => clock.now });
		await allowing.enqueue({ ...event, id: "evt_after" });
		await allowing.drain();
		expect(after.dialled).toEqual(["10.1.2.3"]);
	});

	it("is named for the operator by its record and host alone", async () => {
		const store = createMemoryStore();
		await store.webhooks.put(webhook("http://receiver.internal/services/s3cret?token=s3cret"));
		await store.webhooks.put({ ...webhook("https://hooks.example/"), id: "whk_2" });
		await store.webhooks.put({ ...webhook("http://off.internal/"), id: "whk_3", enabled: false });
		await store.telemetry.put({
			id: "acc_1",
			accountId: "acc_1",
			endpoint: "https://otel.internal:4318",
			headerNames: [],
			headers: {},
			signals: ["logs"],
			updatedAt: 0,
		});
		const names = { "hooks.example": ["1.1.1.1"], "otel.internal": ["10.0.0.9"], "receiver.internal": ["10.1.2.3"] };
		const lines = await refusedDestinations(store, guard(names).outbound);
		expect(lines).toEqual([
			expect.stringMatching(/^webhook whk_1 of acc_1 .*receiver\.internal.*KANTEL_OUTBOUND_ALLOW/),
			expect.stringMatching(/^the telemetry export of acc_1 .*otel\.internal:4318.*KANTEL_OUTBOUND_ALLOW/),
		]);
		expect(lines.join()).not.toContain("s3cret");
		expect(await refusedDestinations(store, guard(names, "*.internal").outbound)).toEqual([]);
	});
});

describe("on a real socket", { timeout: 40_000 }, () => {
	const script = fileURLToPath(new URL("outbound-dial.ts", import.meta.url));
	const run = (runtime: string) => promisify(execFile)(runtime, [script]);

	it("judges the address it dials on Node", async () => {
		expect((await run(process.execPath)).stdout).toContain("holds on Node");
	});

	// The self-hosted image runs on Bun; CI's check job has none, and its self-hosted job runs the script there itself.
	it.skipIf(spawnSync("bun", ["--version"]).status !== 0)("judges the address it dials on Bun", async () => {
		expect((await run("bun")).stdout).toContain("holds on Bun");
	});
});
