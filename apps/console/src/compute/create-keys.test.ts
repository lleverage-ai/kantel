import type { KantelClient } from "@kantel/api/sdk";
import { createComputeApi } from "@kantel/compute";
import { createStubBackend } from "@kantel/compute/stub";
import type { ComputeSource } from "@kantel/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { apiCompute } from "./api-source.ts";
import { withCreateKeys } from "./create-keys.ts";

// What a second go makes when the first one's answer never came, against the real compute API in process.

const closing: (() => Promise<void>)[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const close of closing.splice(0)) await close();
});

/**
 * The console's source, and `lose()`: the next POST is done, and its answer lost on the way back, or another given in its
 * place, once `instead` says. It answers once that POST is done.
 */
async function setup() {
	const api = createComputeApi({
		backend: createStubBackend(),
		authenticatePerson: async () => ({ userId: "u_ada", name: "Ada", superAdmin: true }),
		fetch: async () => new Response(null, { status: 204 }),
	});
	closing.push(() => api.close());
	let losing: { readonly instead: Promise<Response | true>; readonly done: () => void } | undefined;
	const source = await apiCompute({
		headers: () => ({ authorization: "Bearer person-ada" }),
		fetch: async (input, init) => {
			const response = await api.fetch(new Request(new URL(String(input), "https://kantel.test"), init));
			if (init?.method === "POST" && losing !== undefined) {
				const { instead: given, done } = losing;
				losing = undefined;
				done();
				const instead = await given;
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
		lose: (instead: Response | true | Promise<true> = true) =>
			new Promise<void>((done) => {
				losing = { instead: Promise.resolve(instead), done };
			}),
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
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		lose();
		await expect(source.sandboxes.create({ accountId, name: "c", kind: "isolate" })).rejects.toThrow();
		vi.advanceTimersByTime(9 * 60_000);
		// Its answer lost again: its ten minutes start afresh.
		lose();
		await expect(source.sandboxes.create({ accountId, name: "c", kind: "isolate" })).rejects.toThrow();
		expect(await names(source, accountId)).toHaveLength(4);
		vi.advanceTimersByTime(9 * 60_000);
		lose();
		await expect(source.sandboxes.create({ accountId, name: "c", kind: "isolate" })).rejects.toThrow();
		expect(await names(source, accountId)).toHaveLength(4);
		vi.advanceTimersByTime(10 * 60_000);
		await source.sandboxes.create({ accountId, name: "c", kind: "isolate" });
		expect(await names(source, accountId)).toHaveLength(5);
	});

	it("keeps nothing of what was asked, as an app's private key is", async () => {
		const keys: string[] = [];
		const failing = async (_app: unknown, options?: { readonly idempotencyKey?: string }) => {
			keys.push(options?.idempotencyKey ?? "");
			throw new TypeError("Failed to fetch");
		};
		const api = withCreateKeys({ createGithubRunners: failing } as unknown as KantelClient);
		const kept = vi.spyOn(Map.prototype, "set");
		const app = { name: "octo-org", owner: "octo-org", appId: 1, privateKey: "PRIVATE", runnerGroupId: 1 };
		for (const each of [app, { ...app }, { ...app, privateKey: "PRIVATE2" }]) {
			await expect(api.createGithubRunners(each)).rejects.toThrow("Failed to fetch");
		}
		const held = JSON.stringify(kept.mock.calls);
		kept.mockRestore();
		// It is kept to know a second go by, and to tell another key from it.
		expect([keys[1] === keys[0], keys[2] === keys[0]]).toEqual([true, false]);
		expect(held).toContain(keys[0]);
		expect(held).not.toContain("PRIVATE");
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

	it("runs a command once under its key, whatever ran meanwhile, in the folder it was given", async () => {
		const { source, accountId, lose } = await setup();
		const { id } = await source.sandboxes.create({ accountId, kind: "isolate" });
		const run = (command: string, key: string, cwd?: string) =>
			source.sandboxes.runCommand?.(id, { command, ...(cwd === undefined ? {} : { cwd }) }, key);
		const ran = async () => (await source.sandboxes.history(id)).items.map(({ command }) => command).sort();
		lose();
		await expect(run("echo one", "key-1")).rejects.toThrow("Failed to fetch");
		await run("echo two", "key-2", "/workspace/app");
		const again = await run("echo one", "key-1");
		expect(again).toMatchObject({ command: "echo one", cwd: "/workspace" });
		expect(await ran()).toEqual(["echo one", "echo two"]);
		const { items } = await source.sandboxes.history(id);
		expect(items.find(({ command }) => command === "echo two")?.cwd).toBe("/workspace/app");
		const refusal = (idempotencyKey: string) =>
			Response.json(
				{ error: { code: "conflict", message: "A call with this Idempotency-Key", details: { idempotencyKey } } },
				{ status: 409 },
			);
		lose(refusal("held"));
		await expect(run("echo three", "key-3")).rejects.toThrow("it may have run. Check the list before you run it again");
		lose(refusal("in_progress"));
		// With what says that it may have started, for the page.
		await expect(run("echo four", "key-4")).rejects.toMatchObject({
			message: "Kantel is still starting it.",
			details: { idempotencyKey: "in_progress" },
		});
	});

	it("is answered it too where the answer came but can't be read", async () => {
		const { source, accountId, lose } = await setup();
		const input = { accountId, name: "lab", kind: "isolate" as const };
		lose(new Response('{"id":"sbx_', { status: 201, headers: { "content-type": "application/json" } }));
		await expect(source.sandboxes.create(input)).rejects.toThrow(SyntaxError);
		await source.sandboxes.create(input);
		expect(await names(source, accountId)).toEqual(["lab"]);
	});

	it("goes by the last press, whatever order two on their way at once are lost in", async () => {
		const { source, accountId, lose } = await setup();
		const [a, b] = [
			{ accountId, name: "a", kind: "isolate" as const },
			{ accountId, name: "b", kind: "isolate" as const },
		];
		let loseFirst = (_: true) => {};
		const made = lose(
			new Promise<true>((resolve) => {
				loseFirst = resolve;
			}),
		);
		const first = source.sandboxes.create(a);
		first.catch(() => undefined);
		await made;
		lose();
		await expect(source.sandboxes.create(b)).rejects.toThrow("Failed to fetch");
		loseFirst(true);
		await expect(first).rejects.toThrow("Failed to fetch");
		await source.sandboxes.create(b);
		expect(await names(source, accountId)).toEqual(["a", "b"]);
		// Nor, once the last press is answered, is the one before it remembered: this is one more.
		await source.sandboxes.create(a);
		expect(await names(source, accountId)).toHaveLength(3);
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
