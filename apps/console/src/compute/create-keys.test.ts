import { createComputeApi } from "@kantel/compute";
import { createStubBackend } from "@kantel/compute/stub";
import type { ComputeSource } from "@kantel/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiCompute } from "./api-source.ts";

// What a second go makes when the first one's answer never came, against the real compute API in process.

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const close of closing.splice(0)) await close();
});

/** The console's source, and `lose()`: the next POST is done, and its answer lost on the way back. */
async function setup() {
	const api = createComputeApi({
		backend: createStubBackend(),
		authenticatePerson: async () => ({ userId: "u_ada", name: "Ada", superAdmin: true }),
		fetch: async () => new Response(null, { status: 204 }),
	});
	closing.push(() => api.close());
	let losing: Response | true | undefined;
	const source = await apiCompute({
		headers: () => ({ authorization: "Bearer person-ada" }),
		fetch: async (input, init) => {
			const response = await api.fetch(new Request(new URL(String(input), "https://kantel.test"), init));
			if (init?.method === "POST" && losing !== undefined) {
				const instead = losing;
				losing = undefined;
				if (instead === true) throw new TypeError("Failed to fetch");
				return instead;
			}
			return response as Response;
		},
	});
	const [account] = await source.accounts.list();
	return {
		api,
		source,
		accountId: account?.id as string,
		lose: (instead: Response | true = true) => {
			losing = instead;
		},
	};
}

const names = async (source: ComputeSource, accountId: string) =>
	(await source.sandboxes.list(accountId)).map((box) => box.name).sort();

describe("a create whose answer was lost", () => {
	it("is answered the sandbox it made when tried again, and the next press makes another", async () => {
		const { source, accountId, lose } = await setup();
		const input = { accountId, name: "lab", kind: "isolate" as const };
		lose();
		await expect(source.sandboxes.create(input)).rejects.toThrow("Failed to fetch");
		const again = await source.sandboxes.create(input);
		expect(await names(source, accountId)).toEqual(["lab"]);
		expect((await source.sandboxes.create(input)).id).not.toBe(again.id);
	});

	it("makes another once the form has changed, or a while has passed", async () => {
		const { source, accountId, lose } = await setup();
		lose();
		await expect(source.sandboxes.create({ accountId, name: "a", kind: "isolate" })).rejects.toThrow();
		await source.sandboxes.create({ accountId, name: "b", kind: "isolate" });
		await source.sandboxes.create({ accountId, name: "a", kind: "isolate" });
		expect(await names(source, accountId)).toHaveLength(3);
		lose();
		await expect(source.sandboxes.create({ accountId, name: "c", kind: "isolate" })).rejects.toThrow();
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
		await source.sandboxes.create({ accountId, name: "c", kind: "isolate" });
		expect(await names(source, accountId)).toHaveLength(5);
	});

	it("makes one fork, snapshot, API key, webhook, host token and organisation", async () => {
		const { api, source, accountId, lose } = await setup();
		const box = await source.sandboxes.create({ accountId, name: "lab", kind: "microvm" });
		await api.service.idle();
		await source.sandboxes.stop(box.id);
		await api.service.idle();
		const twice = async (make: () => Promise<unknown>) => {
			lose();
			await expect(make()).rejects.toThrow("Failed to fetch");
			return make();
		};
		await twice(() => source.sandboxes.fork(box.id));
		expect(await source.sandboxes.list(accountId)).toHaveLength(2);
		await twice(() => source.snapshots.save?.(box.id, "kept") as Promise<unknown>);
		expect(await source.snapshots.saved(accountId)).toHaveLength(1);
		await twice(() => source.accounts.createOrganisation({ name: "Lab", slug: "lab" }));
		expect(await source.accounts.list()).toHaveLength(2);
		const key = { accountId, name: "ci", scopes: ["sandboxes:read" as const] };
		// The key itself too, which is shown only once.
		expect(await twice(() => source.keys.create(key))).toMatchObject({ secret: expect.any(String) });
		expect(await source.keys.list(accountId)).toHaveLength(1);
		const hook = { accountId, url: "https://hooks.example/kantel", events: ["sandbox.created" as const] };
		await twice(() => source.webhooks.create(hook));
		expect(await source.webhooks.list(accountId)).toHaveLength(1);
		await twice(() => source.hosts?.join({ name: "box" }) as Promise<unknown>);
		expect(await api.store.joinTokens.list()).toHaveLength(1);
	});

	it.each([
		["held", "Kantel didn't finish, and may have made it. Check the list before you try again."],
		["withheld", "Kantel made it, but can't show its secret again. Delete it and make another."],
	])("says what to do where its key is %s, in words with no key in them", async (idempotencyKey, said) => {
		const { source, accountId, lose } = await setup();
		const error = { code: "conflict", message: "A call with this Idempotency-Key", details: { idempotencyKey } };
		lose(Response.json({ error }, { status: 409 }));
		await expect(source.sandboxes.create({ accountId, kind: "isolate" })).rejects.toThrow(said);
	});

	it("starts afresh after a refusal, which made nothing", async () => {
		const { source, accountId, lose } = await setup();
		const input = { accountId, name: "lab", kind: "isolate" as const };
		// The call is done all the same here, so a second go under the first's key would make no other.
		lose(Response.json({ error: { code: "exhausted", message: "At the limit" } }, { status: 400 }));
		await expect(source.sandboxes.create(input)).rejects.toThrow("At the limit");
		await source.sandboxes.create(input);
		expect(await names(source, accountId)).toHaveLength(2);
	});
});
