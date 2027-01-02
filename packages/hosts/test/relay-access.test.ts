// Relayed access lasts only while its grantee may still open the sandbox: a held session is closed at the next check
// once they can't, one check per grantee and sandbox, and one whose checks get no answer is closed once
// its last yes is too old.
import { describe, expect, it } from "vitest";
import { createRelayAccess, RELAY_REVOKED_REASON, RELAY_UNCHECKED_REASON } from "../src/relay-access.ts";

const KEY_1 = JSON.stringify({ kind: "key", keyId: "key_1" });
const KEY_2 = JSON.stringify({ kind: "key", keyId: "key_2" });

const stillExposed = async () => true;

describe("relayed access", () => {
	it("ends the held sessions of a grantee who lost access, and only theirs", async () => {
		const revoked = new Set<string>();
		const asked: string[] = [];
		const access = createRelayAccess({
			stillExposed,
			stillAllowed: async (grantee, sandboxId) => {
				asked.push(`${grantee}@${sandboxId}`);
				return !revoked.has(grantee ?? "");
			},
			log: () => undefined,
		});
		const ended: string[] = [];
		const session = (name: string, grantee: string, sandboxId = "sbx_1") =>
			access.track({ sandboxId, grantee, kind: name, end: (reason) => ended.push(`${name}: ${reason}`) });
		session("desktop", KEY_1);
		session("ssh", KEY_1);
		session("cdp", KEY_2);
		const release = session("port 3000", KEY_1, "sbx_2");
		await access.check();
		expect(ended).toEqual([]);
		// One question per grantee and sandbox.
		expect(asked.sort()).toEqual([`${KEY_1}@sbx_1`, `${KEY_1}@sbx_2`, `${KEY_2}@sbx_1`]);

		release();
		revoked.add(KEY_1);
		await access.check();
		expect(ended.sort()).toEqual([`desktop: ${RELAY_REVOKED_REASON}`, `ssh: ${RELAY_REVOKED_REASON}`]);
		expect(access.size).toBe(1);
	});

	it("ends the sessions of a port no longer exposed as it was, and no others of the same grantee", async () => {
		const gone = new Set<string>();
		const asked: string[] = [];
		const access = createRelayAccess({
			stillAllowed: async () => true,
			stillExposed: async ({ label, tokenHash }) => {
				asked.push(`${label} ${tokenHash}`);
				return !gone.has(tokenHash ?? "");
			},
			log: () => undefined,
		});
		const ended: string[] = [];
		const session = (kind: string, tokenHash?: string) =>
			access.track({
				sandboxId: "sbx_1",
				grantee: KEY_1,
				kind,
				...(tokenHash === undefined ? {} : { exposure: { label: "3000-brave-otter", tokenHash } }),
				end: () => ended.push(kind),
			});
		session("ssh");
		session("old", "hash-1");
		session("old too", "hash-1");
		session("new", "hash-2");
		await access.check();
		expect(ended).toEqual([]);
		// One question per exposure.
		expect(asked.sort()).toEqual(["3000-brave-otter hash-1", "3000-brave-otter hash-2"]);
		gone.add("hash-1");
		await access.check();
		expect(ended.sort()).toEqual(["old", "old too"]);
		expect(access.size).toBe(2);
	});

	it("keeps sessions through a short outage of the checks, ends them after a long one, and refuses new ones at once", async () => {
		let now = 0;
		let down = true;
		const access = createRelayAccess({
			stillExposed,
			stillAllowed: async () => {
				if (down) throw new Error("database down");
				return true;
			},
			renewWithinMs: 60_000,
			now: () => now,
			log: () => undefined,
		});
		const ended: string[] = [];
		access.track({ sandboxId: "sbx_1", grantee: KEY_1, kind: "ssh", end: (reason) => ended.push(reason) });
		now = 59_999;
		await access.check();
		expect(await access.allowed(KEY_1, "sbx_1")).toBe(false);
		// Back in time: the while starts again from this yes.
		down = false;
		await access.check();
		down = true;
		now += 59_999;
		await access.check();
		expect(ended).toEqual([]);
		now += 1;
		await access.check();
		expect(ended).toEqual([RELAY_UNCHECKED_REASON]);
		expect(access.size).toBe(0);
	});

	it("ends a session whose access has gone while an earlier look still waits for another's answer", async () => {
		const revoked = new Set<string>();
		const access = createRelayAccess({
			stillAllowed: async (grantee) => !revoked.has(grantee ?? ""),
			stillExposed: () => new Promise<boolean>(() => undefined),
			answerMs: 60_000,
			log: () => undefined,
		});
		const ended: string[] = [];
		const exposure = { label: "3000-brave-otter" };
		access.track({ sandboxId: "sbx_1", grantee: KEY_1, exposure, kind: "port", end: () => ended.push("port") });
		access.track({ sandboxId: "sbx_1", grantee: KEY_2, kind: "ssh", end: () => ended.push("ssh") });
		void access.check();
		await new Promise((resolve) => setImmediate(resolve));
		revoked.add(KEY_2);
		void access.check();
		await expect.poll(() => ended).toEqual(["ssh"]);
	});

	it("gives up on an answer that never comes, and ends its session once its last yes is too old", async () => {
		let now = 0;
		const access = createRelayAccess({
			stillAllowed: () => new Promise<boolean>(() => undefined),
			stillExposed,
			answerMs: 5,
			renewWithinMs: 1000,
			now: () => now,
			log: () => undefined,
		});
		const ended: string[] = [];
		access.track({ sandboxId: "sbx_1", grantee: KEY_1, kind: "ssh", end: (reason) => ended.push(reason) });
		await access.check();
		expect(ended).toEqual([]);
		expect(await access.allowed(KEY_1, "sbx_1")).toBe(false);
		now = 1000;
		await access.check();
		expect(ended).toEqual([RELAY_UNCHECKED_REASON]);
	});

	it("ends a session on a no though its other question gets no answer", async () => {
		const access = createRelayAccess({
			stillAllowed: async () => false,
			stillExposed: () => new Promise<boolean>(() => undefined),
			answerMs: 60_000,
			log: () => undefined,
		});
		const ended: string[] = [];
		const exposure = { label: "3000-brave-otter" };
		access.track({ sandboxId: "sbx_1", exposure, kind: "port 3000", end: (reason) => ended.push(reason) });
		void access.check();
		await expect.poll(() => ended).toEqual([RELAY_REVOKED_REASON]);
	});

	it("reuses an answer for new requests only briefly", async () => {
		let now = 0;
		let allowed = true;
		let asked = 0;
		const access = createRelayAccess({
			stillExposed,
			stillAllowed: async () => {
				asked += 1;
				return allowed;
			},
			cacheMs: 1000,
			now: () => now,
		});
		expect(await access.allowed(KEY_1, "sbx_1")).toBe(true);
		allowed = false;
		now = 999;
		expect(await access.allowed(KEY_1, "sbx_1")).toBe(true);
		now = 1000;
		expect(await access.allowed(KEY_1, "sbx_1")).toBe(false);
		expect(asked).toBe(2);
	});

	it("shares one in-flight question across concurrent allowed() calls and check()", async () => {
		let now = 0;
		const asked: string[] = [];
		const gates = new Map<string, () => void>();
		const responses = new Map<string, boolean | Error>([
			[`${KEY_1}@sbx_1`, true],
			[`${KEY_2}@sbx_1`, false],
		]);
		const access = createRelayAccess({
			stillExposed,
			stillAllowed: async (grantee, sandboxId) => {
				const id = `${grantee}@${sandboxId}`;
				asked.push(id);
				await new Promise<void>((resolve) => {
					gates.set(id, resolve);
				});
				const answer = responses.get(id);
				if (answer instanceof Error) throw answer;
				return answer ?? false;
			},
			cacheMs: 1000,
			now: () => now,
			log: () => undefined,
		});
		// Warm cache, then expire it.
		const warm = access.allowed(KEY_1, "sbx_1");
		await expect.poll(() => gates.has(`${KEY_1}@sbx_1`)).toBe(true);
		gates.get(`${KEY_1}@sbx_1`)?.();
		gates.delete(`${KEY_1}@sbx_1`);
		expect(await warm).toBe(true);
		asked.length = 0;
		now = 1000;

		// A burst of concurrent allowed() calls plus a concurrent check() share one in-flight query per key.
		access.track({ sandboxId: "sbx_1", grantee: KEY_1, kind: "port 3000", end: () => undefined });
		const burst = Array.from({ length: 10 }, () => access.allowed(KEY_1, "sbx_1"));
		const other = access.allowed(KEY_2, "sbx_1");
		const renewal = access.check();
		await expect.poll(() => gates.size).toBe(2);
		expect(asked.sort()).toEqual([`${KEY_1}@sbx_1`, `${KEY_2}@sbx_1`]);
		gates.get(`${KEY_1}@sbx_1`)?.();
		gates.get(`${KEY_2}@sbx_1`)?.();
		gates.clear();
		expect(await Promise.all(burst)).toEqual(Array(10).fill(true));
		expect(await other).toBe(false);
		await renewal;

		// After the in-flight query settles, the next expiry asks afresh, and an error refuses new requests cleanly.
		now = 2000;
		asked.length = 0;
		responses.set(`${KEY_1}@sbx_1`, new Error("db down"));
		const failed = Promise.all([access.allowed(KEY_1, "sbx_1"), access.allowed(KEY_1, "sbx_1")]);
		await expect.poll(() => gates.has(`${KEY_1}@sbx_1`)).toBe(true);
		gates.get(`${KEY_1}@sbx_1`)?.();
		expect(await failed).toEqual([false, false]);
		expect(asked).toEqual([`${KEY_1}@sbx_1`]);
	});

	it("checks on its own every interval once started", async () => {
		let allowed = true;
		const access = createRelayAccess({
			stillExposed,
			stillAllowed: async () => allowed,
			intervalMs: 20,
			log: () => undefined,
		});
		const ended: string[] = [];
		access.track({ sandboxId: "sbx_1", grantee: KEY_1, kind: "desktop", end: (reason) => ended.push(reason) });
		access.start();
		try {
			allowed = false;
			await expect.poll(() => ended, { timeout: 1000, interval: 10 }).toEqual([RELAY_REVOKED_REASON]);
		} finally {
			access.stop();
		}
	});
});
