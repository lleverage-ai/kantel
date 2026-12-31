import { createKantelClient, type KantelClient, type LiveFrame } from "@kantel/api/sdk";
import { afterEach, describe, expect, it } from "vitest";
import type { PersonIdentity } from "../src/auth.ts";
import { type ComputeApi, type ComputeApiOptions, createComputeApi } from "../src/http.ts";
import {
	createLiveFeed,
	LIVE_OWED,
	LIVE_RECENT_MS,
	LIVE_STALLED_BEATS,
	type LiveRelay,
	type PublishedChange,
	type SandboxChange,
	type WatchOptions,
	watchResponse,
	watchSandboxes,
} from "../src/live.ts";
import { createMemoryStore, type StoredSandbox } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";

const BASE_URL = "http://compute.test/v1";

const PEOPLE: { readonly [token: string]: PersonIdentity } = {
	"tom-token": { userId: "usr_tom", name: "Tom", email: "tom@example.com" },
	"ann-token": { userId: "usr_ann", name: "Ann", email: "ann@example.com" },
};

const opened: ComputeApi[] = [];
const watching: Watch[] = [];

afterEach(async () => {
	for (const watch of watching.splice(0)) watch.close();
	for (const api of opened.splice(0)) await api.close();
});

function setup(extra: Partial<ComputeApiOptions> = {}) {
	const api = createComputeApi({
		backend: createStubBackend(),
		authenticatePerson: async (request) => {
			const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
			return token === undefined ? undefined : PEOPLE[token];
		},
		fetch: async () => new Response(null, { status: 204 }),
		...extra,
	});
	opened.push(api);
	const client = (token: string) =>
		createKantelClient({
			baseUrl: BASE_URL,
			token,
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
	return { api, client, tom: client("tom-token"), ann: client("ann-token") };
}

interface Watch {
	readonly frames: LiveFrame[];
	readonly closed: { code: number; reason: string } | undefined;
	/** The sandbox frames' states for one sandbox, in order. */
	states(sandboxId: string): string[];
	until(done: () => boolean, what: string): Promise<void>;
	close(): void;
}

function watch(client: KantelClient, account?: string): Watch {
	const frames: LiveFrame[] = [];
	let closed: { code: number; reason: string } | undefined;
	const handle = client.watchEvents(
		{
			onFrames: (some) => frames.push(...some),
			onClose: (event) => {
				closed = event;
			},
		},
		account === undefined ? {} : { account },
	);
	const watched: Watch = {
		frames,
		get closed() {
			return closed;
		},
		states: (sandboxId) =>
			frames.flatMap((frame) => (frame.type === "sandbox" && frame.sandboxId === sandboxId ? [frame.state] : [])),
		async until(done, what) {
			const deadline = Date.now() + 3_000;
			while (!done()) {
				if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(frames)}`);
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
		},
		close: () => handle.close(),
	};
	watching.push(watched);
	return watched;
}

const hellos = (watched: Watch) => watched.frames.filter((frame) => frame.type === "hello").length;

describe("the live feed", () => {
	it("tells a watching console of a sandbox another caller starts, stops, resumes and deletes", async () => {
		const { tom, client } = setup();
		const console = watch(tom);
		await console.until(() => hellos(console) === 1, "the hello");
		// The CLI: a key of Tom's, not the console's sign-in.
		const cli = client((await tom.createApiKey({ name: "cli", preset: "ci" })).secret);

		const sandbox = await cli.createSandbox({ wait: true });
		await console.until(() => console.states(sandbox.id).includes("running"), "running");
		await cli.stopSandbox(sandbox.id, {});
		await console.until(() => console.states(sandbox.id).includes("stopped"), "stopped");
		await cli.resumeSandbox(sandbox.id, {});
		await console.until(() => console.states(sandbox.id).filter((state) => state === "running").length === 2, "again");
		await cli.deleteSandbox(sandbox.id);
		await console.until(() => console.states(sandbox.id).includes("deleted"), "deleted");

		// A step it was past by the time it was sent isn't: each is told as the last of what came together.
		const settled = console.states(sandbox.id).filter((state) => !state.endsWith("ing") || state === "running");
		expect(settled).toEqual(["running", "stopped", "running", "deleted"]);
		const created = console.frames.find((frame) => frame.type === "sandbox" && frame.sandboxId === sandbox.id);
		expect(created).toMatchObject({ type: "sandbox", accountId: sandbox.accountId });
		expect(created).not.toHaveProperty("previousState");
	});

	it("tells it when a running sandbox's guest agent stops answering, and answers again", async () => {
		let clock = Date.UTC(2026, 10, 5);
		const { api, tom } = setup({ now: () => clock });
		const sandbox = await tom.createSandbox({ type: "microvm", wait: true });
		clock += LIVE_RECENT_MS;
		const console = watch(tom);
		await console.until(() => hellos(console) === 1, "the hello");
		const host = (await api.store.sandboxes.get(sandbox.id))?.hostId ?? "";
		await api.service.reportHealth(host, sandbox.id, "unresponsive", "It is out of memory", 1_000);
		await console.until(() => console.states(sandbox.id).length === 1, "the unresponsive frame");
		// Its reason changing while it stays unresponsive is told too; the same reason again isn't.
		await api.service.reportHealth(host, sandbox.id, "unresponsive", "It hasn't answered for 2 minutes", 1_500);
		await console.until(() => console.states(sandbox.id).length === 2, "the new reason's frame");
		await api.service.reportHealth(host, sandbox.id, "unresponsive", "It hasn't answered for 2 minutes", 1_600);
		await api.service.reportHealth(host, sandbox.id, undefined, undefined, 2_000);
		await console.until(() => console.states(sandbox.id).length === 3, "the healthy frame");
		expect(console.states(sandbox.id)).toEqual(["running", "running", "running"]);
	});

	it("tells it of an auto-stop, which no call asked for", async () => {
		let clock = Date.UTC(2026, 10, 5);
		const { api, tom } = setup({ now: () => clock });
		const sandbox = await tom.createSandbox({ autoStopMinutes: 5, wait: true });
		clock += LIVE_RECENT_MS;
		const console = watch(tom);
		await console.until(() => hellos(console) === 1, "the hello");
		clock += 6 * 60_000;
		await api.service.sweep();
		await api.service.idle();
		await console.until(() => console.states(sandbox.id).includes("stopped"), "the auto-stop");
		expect(console.states(sandbox.id).at(-1)).toBe("stopped");
	});

	it("tells a new watcher of what changed just before it came, which its list may have been read too early for", async () => {
		let clock = Date.UTC(2026, 10, 5);
		const { tom, ann } = setup({ now: () => clock });
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "member" })).code ?? "" });
		const old = await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
		clock += LIVE_RECENT_MS;
		const shared = await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
		const mine = await tom.createSandbox({ account: org.id, visibility: "private", wait: true });
		await tom.createSandbox({ wait: true });
		const annWatch = watch(ann, org.id);
		await annWatch.until(() => annWatch.states(shared.id).length > 0, "the one just made");
		expect(annWatch.frames[0]).toMatchObject({ type: "hello" });
		expect(annWatch.states(shared.id)).toEqual(["running"]);
		// Only what she may see, of this account, and nothing from longer ago.
		expect(annWatch.states(mine.id)).toEqual([]);
		expect(annWatch.states(old.id)).toEqual([]);
		expect(annWatch.frames).toHaveLength(2);
	});

	it("sends a sandbox made private since it changed to its owner alone, whoever comes to watch or was watching", async () => {
		const store = createMemoryStore();
		let receive: ((change: SandboxChange) => void) | undefined;
		let held: Promise<void> | undefined;
		const { tom, ann } = setup({
			store: {
				...store,
				sandboxesRead: async (ids) => {
					await held;
					return store.sandboxesRead(ids);
				},
			},
			liveRelay: {
				send: () => undefined,
				start: (taken) => {
					receive = taken;
				},
				stop: () => undefined,
			},
		});
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "member" })).code ?? "" });
		const shared = () => tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
		const [here, elsewhere, waiting] = [await shared(), await shared(), await shared()];
		const before = watch(ann, org.id);
		await before.until(() => before.states(waiting.id).length > 0, "the shared ones");
		// One changed here, and one by another gateway, which a watcher has been sent already; then both are made private.
		receive?.({ sandboxId: elsewhere.id, accountId: org.id, state: "running", at: Date.now() });
		await before.until(() => before.states(elsewhere.id).length > 1, "the other gateway's");
		for (const { id } of [here, elsewhere]) await tom.updateSandbox(id, { visibility: "private" });
		const [annWatch, tomWatch] = [watch(ann, org.id), watch(tom, org.id)];
		await tomWatch.until(
			() => tomWatch.states(here.id).length > 0 && tomWatch.states(elsewhere.id).length > 0,
			"tom's",
		);
		await annWatch.until(() => annWatch.states(waiting.id).length > 0, "the one still shared");
		expect([...annWatch.states(here.id), ...annWatch.states(elsewhere.id)]).toEqual([]);

		// And one made private between its change and the check of a watcher who was there all along.
		const told = before.states(waiting.id).length;
		let release = () => {};
		held = new Promise((resolve) => {
			release = resolve;
		});
		await tom.stopSandbox(waiting.id, { wait: true });
		await tom.updateSandbox(waiting.id, { visibility: "private" });
		release();
		await tomWatch.until(() => tomWatch.states(waiting.id).includes("stopped"), "tom's stop");
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(before.states(waiting.id)).toHaveLength(told);
	});

	it("tells of a fork that is refused once it is stored that it is gone", async () => {
		const store = createMemoryStore();
		let stored = false;
		const { tom } = setup({
			store: {
				...store,
				// The snapshot it is made from is deleted as it is stored.
				snapshots: { ...store.snapshots, get: async (id) => (stored ? undefined : store.snapshots.get(id)) },
				async insertSandboxesWithinLimit(...asked) {
					const inserted = await store.insertSandboxesWithinLimit(...asked);
					stored = true;
					return inserted;
				},
			},
		});
		const source = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.stopSandbox(source.id, { wait: true });
		const console = watch(tom);
		await console.until(() => hellos(console) === 1, "the hello");
		stored = false;
		await expect(tom.forkSandbox(source.id, {})).rejects.toThrow();
		const forked = () =>
			console.frames.flatMap((frame) =>
				frame.type === "sandbox" && frame.sandboxId !== source.id ? [frame.state] : [],
			);
		await console.until(() => forked().includes("deleted"), "the fork's end");
		expect(await store.sandboxes.list()).toHaveLength(1);
	});

	it("sends nothing for a write that leaves the state as it was", async () => {
		let clock = Date.UTC(2026, 10, 5);
		const { tom } = setup({ now: () => clock });
		const sandbox = await tom.createSandbox({ wait: true });
		clock += LIVE_RECENT_MS;
		const console = watch(tom);
		await console.until(() => hellos(console) === 1, "the hello");
		await tom.updateSandbox(sandbox.id, { labels: { team: "infra" }, autoStopMinutes: 30 });
		const marker = await tom.createSandbox({ wait: true });
		await console.until(() => console.states(marker.id).includes("running"), "the marker");
		expect(console.states(sandbox.id)).toEqual([]);
	});

	it("sends each watcher only the sandboxes they may see", async () => {
		const { tom, ann, client } = setup();
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "member" })).code ?? "" });
		const annWatch = watch(ann, org.id);
		const tomWatch = watch(tom, org.id);
		const tomPersonal = watch(tom);
		await annWatch.until(() => hellos(annWatch) === 1 && hellos(tomWatch) === 1 && hellos(tomPersonal) === 1, "hellos");

		const mine = await tom.createSandbox({ account: org.id, visibility: "private", wait: true });
		const shared = await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
		await tomWatch.until(() => tomWatch.states(shared.id).includes("running"), "tom's");
		await annWatch.until(() => annWatch.states(shared.id).includes("running"), "the shared one");
		// Ann, a member, sees the organisation's shared sandbox and not Tom's private one; Tom sees both.
		expect(annWatch.states(mine.id)).toEqual([]);
		expect(tomWatch.states(mine.id).at(-1)).toBe("running");
		// Another account's watcher hears nothing of the organisation's.
		expect(tomPersonal.frames.filter((frame) => frame.type === "sandbox")).toEqual([]);

		// A key limited to one sandbox hears of that one only.
		const limitedKey = await tom.createApiKey({
			account: org.id,
			name: "one",
			scopes: ["sandboxes:read"],
			sandboxIds: [shared.id],
		});
		const limited = watch(client(limitedKey.secret));
		await limited.until(() => hellos(limited) === 1, "the key's hello");
		await tom.stopSandbox(mine.id, {});
		await tom.stopSandbox(shared.id, {});
		await limited.until(() => limited.states(shared.id).includes("stopped"), "the key's sandbox");
		await tomWatch.until(() => tomWatch.states(mine.id).includes("stopped"), "tom's private one");
		expect(limited.states(mine.id)).toEqual([]);
	});

	it("sends nothing of another gateway's sandbox it couldn't read, not even to an admin, then says to read again", async () => {
		const store = createMemoryStore();
		let failReads = false;
		let receive: ((change: SandboxChange) => void) | undefined;
		const { tom, ann } = setup({
			store: {
				...store,
				sandboxesRead: (ids) =>
					failReads ? Promise.reject(new Error("the database is away")) : store.sandboxesRead(ids),
			},
			liveRelay: {
				send: () => undefined,
				start: (taken) => {
					receive = taken;
				},
				stop: () => undefined,
			},
		});
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "admin" })).code ?? "" });
		const mine = await tom.createSandbox({ account: org.id, visibility: "private", wait: true });
		const annWatch = watch(ann, org.id);
		await annWatch.until(() => hellos(annWatch) === 1, "the hello");

		failReads = true;
		receive?.({ sandboxId: mine.id, accountId: org.id, state: "stopped", at: Date.now() });
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(annWatch.frames).toHaveLength(1);
		failReads = false;
		await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
		// What it couldn't be told of may have been one she may see: she reads again.
		await annWatch.until(() => hellos(annWatch) === 2, "the second hello");
		// Ann, an admin, may not see Tom's private sandbox: a read that failed doesn't let it through.
		expect(annWatch.states(mine.id)).toEqual([]);
		expect(annWatch.closed).toBeUndefined();
	});

	it("refuses an account the caller isn't in, and ends once they leave it or their key is revoked", async () => {
		const { tom, ann, client } = setup();
		const refused = watch(ann, (await tom.getCaller()).accounts[0]?.id);
		await refused.until(() => refused.closed !== undefined, "the refusal");
		expect(refused.closed?.code).toBe(4403);
		expect(refused.frames).toEqual([]);

		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "member" })).code ?? "" });
		const annWatch = watch(ann, org.id);
		const key = await tom.createApiKey({ name: "cli", preset: "ci" });
		const keyWatch = watch(client(key.secret));
		await annWatch.until(() => hellos(annWatch) === 1 && hellos(keyWatch) === 1, "hellos");

		await tom.removeMember(org.id, "usr_ann");
		await tom.revokeApiKey(key.key.id);
		await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
		await tom.createSandbox({ wait: true });
		await annWatch.until(() => annWatch.closed !== undefined, "ann's end");
		await keyWatch.until(() => keyWatch.closed !== undefined, "the key's end");
		expect(annWatch.frames.filter((frame) => frame.type === "sandbox")).toEqual([]);
		expect(keyWatch.frames.filter((frame) => frame.type === "sandbox")).toEqual([]);
		expect(annWatch.closed?.code).toBe(1000);
	});

	it("ends a deleted person's watch, though a membership of theirs is put back, and tells others still", async () => {
		const store = createMemoryStore();
		const { api, tom, ann } = setup({ store });
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "member" })).code ?? "" });
		const annWatch = watch(ann, org.id);
		const tomWatch = watch(tom, org.id);
		await annWatch.until(() => hellos(annWatch) === 1 && hellos(tomWatch) === 1, "hellos");
		const membership = await store.members.get(`${org.id}:usr_ann`);
		await ann.deleteCaller();
		// As a write that read her membership before the deletion and landed after would: it is back.
		if (membership !== undefined) await store.members.put(membership);
		const made = await tom.createSandbox({ account: org.id, visibility: "organisation", wait: true });
		await tomWatch.until(() => tomWatch.states(made.id).length > 0, "tom's frame");
		await annWatch.until(() => annWatch.closed !== undefined, "ann's end");
		expect(annWatch.states(made.id)).toEqual([]);
		// And once her deletion has finished, its record kept for good, a watch of hers is refused outright.
		for (let round = 0; round < 5 && (await store.deletions.get("usr_ann"))?.stage === "running"; round++) {
			await store.deletions.update("usr_ann", ({ lease: _lease, ...current }) => ({ ...current, dueAt: 0 }));
			await api.service.runDuties();
		}
		expect((await store.deletions.get("usr_ann"))?.stage).toBe("done");
		const again = watch(ann, org.id);
		await again.until(() => again.closed !== undefined, "the refusal");
		expect(again.frames.filter((frame) => frame.type === "sandbox")).toEqual([]);
	});

	it("passes changes to the other gateways through a relay, takes theirs, and says hello again after a gap", async () => {
		const relayed: SandboxChange[] = [];
		let receive: ((change: SandboxChange) => void) | undefined;
		let resync: (() => void) | undefined;
		const relay: LiveRelay = {
			send: (change) => void relayed.push(change),
			start: (taken, gap) => {
				receive = taken;
				resync = gap;
			},
			stop: () => undefined,
		};
		const store = createMemoryStore();
		const { tom } = setup({ store, liveRelay: relay });
		const sandbox = await tom.createSandbox({ wait: true });
		expect(relayed.map((change) => change.state)).toEqual(["starting", "running"]);

		const console = watch(tom);
		await console.until(() => hellos(console) === 1, "the hello");
		// Another gateway stopped it, over the same database.
		const record = (await store.sandboxes.get(sandbox.id)) as StoredSandbox;
		await store.sandboxes.put({ ...record, state: "stopped" });
		receive?.({ sandboxId: sandbox.id, accountId: sandbox.accountId, state: "stopped", at: Date.now() });
		await console.until(() => console.states(sandbox.id).includes("stopped"), "the relayed change");
		// What the relay carried in is not sent back out.
		expect(relayed).toHaveLength(2);

		resync?.();
		await console.until(() => hellos(console) === 2, "the second hello");
	});
});

describe("watchSandboxes", () => {
	const record = (state: StoredSandbox["state"], lifecycle = 1): StoredSandbox =>
		({ id: "sbx_1", accountId: "acc_1", state, lifecycle }) as StoredSandbox;

	it("publishes a new record, each change of state, and a delete, and nothing else", async () => {
		const changes: SandboxChange[] = [];
		const sandboxes = watchSandboxes(
			createMemoryStore().sandboxes,
			(change) => void changes.push(change),
			() => 7,
		);
		await sandboxes.put(record("starting"));
		await sandboxes.update("sbx_1", (current) => ({ ...current, state: "running", lifecycle: 2 }));
		await sandboxes.update("sbx_1", (current) => ({ ...current, labels: { a: "b" } }));
		await sandboxes.update("sbx_1", () => undefined);
		await sandboxes.get("sbx_1");
		await sandboxes.list({ accountId: "acc_1" });
		await sandboxes.deleteIf("sbx_1", () => false);
		await sandboxes.delete("sbx_1");
		await sandboxes.delete("sbx_1");
		expect(changes).toEqual([
			{ sandboxId: "sbx_1", accountId: "acc_1", state: "starting", at: 7 },
			{ sandboxId: "sbx_1", accountId: "acc_1", state: "running", previousState: "starting", at: 7 },
			{ sandboxId: "sbx_1", accountId: "acc_1", state: "deleted", previousState: "running", at: 7 },
		]);
	});

	it("publishes a restart in the same state as a change, by its lifecycle", async () => {
		const changes: SandboxChange[] = [];
		const sandboxes = watchSandboxes(
			createMemoryStore().sandboxes,
			(change) => void changes.push(change),
			() => 7,
		);
		expect(await sandboxes.insert(record("running", 3))).toBe(true);
		expect(await sandboxes.insert(record("running", 3))).toBe(false);
		await sandboxes.update("sbx_1", (current) => ({ ...current, lifecycle: 4 }));
		expect(changes.map((change) => [change.state, change.previousState])).toEqual([
			["running", undefined],
			["running", "running"],
		]);
	});

	it("publishes a move's host as it is chosen, though its phase is the same, and not its heartbeat", async () => {
		const changes: SandboxChange[] = [];
		const sandboxes = watchSandboxes(
			createMemoryStore().sandboxes,
			(change) => void changes.push(change),
			() => 7,
		);
		const moving = { operationId: "op_1", phase: "copying" } as NonNullable<StoredSandbox["moving"]>;
		await sandboxes.insert({ ...record("starting"), moving });
		await sandboxes.update("sbx_1", (current) => ({ ...current, moving: { ...moving, to: "hst_2" } }));
		await sandboxes.update("sbx_1", (current) => ({
			...current,
			moving: { ...moving, to: "hst_2", heartbeatAt: 8 },
		}));
		expect(changes).toHaveLength(2);
	});
});

describe("watchResponse", () => {
	async function read(response: Response, until: (text: string) => boolean): Promise<string> {
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		const decoder = new TextDecoder();
		let text = "";
		while (!until(text)) {
			const { done, value } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
		reader.releaseLock();
		return text;
	}

	it("is server-sent events with keep-alives, and ends after its lifetime and with its request", async () => {
		const feed = createLiveFeed({ now: () => 1 });
		const aborter = new AbortController();
		const response = watchResponse({
			feed,
			accountId: "acc_1",
			mayWatch: async (changes) => changes,
			signal: aborter.signal,
			now: () => 1,
			keepAliveMs: 10,
			lifetimeMs: 60_000,
		});
		expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
		expect(feed.watchers).toBe(1);
		const text = await read(response, (sofar) => sofar.includes(": keep-alive"));
		expect(text.startsWith('event: hello\ndata: {"type":"hello","at":1}\n\n')).toBe(true);
		aborter.abort();
		expect(feed.watchers).toBe(0);

		const short = watchResponse({
			feed,
			accountId: "acc_1",
			mayWatch: async (changes) => changes,
			now: () => 1,
			lifetimeMs: 20,
		});
		expect(feed.watchers).toBe(1);
		await read(short, () => false);
		expect(feed.watchers).toBe(0);
	});

	const record = (id: string) => ({ id, accountId: "acc_1" }) as StoredSandbox;
	const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

	/** A feed and a watcher of it whose checks and reads the test does. */
	function watched(mayWatch: WatchOptions["mayWatch"], keepAliveMs?: number) {
		const feed = createLiveFeed({ now: () => 1 });
		const response = watchResponse({
			feed,
			accountId: "acc_1",
			mayWatch,
			now: () => 1,
			...(keepAliveMs === undefined ? {} : { keepAliveMs }),
		});
		const reader = (response.body as ReadableStream<Uint8Array>).getReader();
		const publish = (sandboxId: string, state: SandboxChange["state"], previousState?: SandboxChange["state"]) =>
			feed.publish(
				{ sandboxId, accountId: "acc_1", state, at: 2, ...(previousState === undefined ? {} : { previousState }) },
				record(sandboxId),
			);
		/** The frames of the next chunk; undefined at the end. */
		const next = async (): Promise<Record<string, unknown>[] | undefined> => {
			const { done, value } = await reader.read();
			if (done) return undefined;
			return [...new TextDecoder().decode(value).matchAll(/^data: (.*)$/gm)].map((line) => JSON.parse(line[1] ?? ""));
		};
		return { feed, publish, next };
	}

	it("checks what changed together once, sends each sandbox's latest, and ends when it may watch no more", async () => {
		const asked: string[][] = [];
		let release: (() => void) | undefined;
		let allowed = true;
		const { feed, publish, next } = watched(async (changes) => {
			asked.push(changes.map(({ change }) => `${change.sandboxId} ${change.state}`));
			if (asked.length === 1)
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			return allowed ? changes.filter(({ change }) => change.sandboxId !== "sbx_hidden") : undefined;
		});
		expect(await next()).toEqual([{ type: "hello", at: 1 }]);
		publish("sbx_1", "starting");
		// While that is checked, a burst: one check, a change a sandbox, from the state last sent.
		publish("sbx_1", "running", "starting");
		publish("sbx_hidden", "running", "starting");
		publish("sbx_2", "starting");
		publish("sbx_2", "running", "starting");
		publish("sbx_1", "stopping", "running");
		release?.();
		expect(await next()).toMatchObject([{ sandboxId: "sbx_1", state: "starting" }]);
		const [one, two, ...rest] = (await next()) ?? [];
		expect(one).toMatchObject({ sandboxId: "sbx_1", state: "stopping", previousState: "starting" });
		expect(two).toMatchObject({ sandboxId: "sbx_2", state: "running" });
		expect(two).not.toHaveProperty("previousState");
		expect(rest).toEqual([]);
		expect(asked).toEqual([["sbx_1 starting"], ["sbx_1 stopping", "sbx_hidden running", "sbx_2 running"]]);

		allowed = false;
		publish("sbx_1", "stopped", "stopping");
		expect(await next()).toBeUndefined();
		expect(feed.watchers).toBe(0);
	});

	it("owes a reader that is behind a change a sandbox, and past the most, one hello, checked as any send is", async () => {
		const asked: (readonly PublishedChange[])[] = [];
		const { publish, next } = watched(async (changes) => {
			asked.push(changes);
			return changes;
		});
		// Nothing is checked, or queued for it, while it hasn't taken the first hello.
		for (let round = 0; round < 20; round++) for (let at = 0; at < 3; at++) publish(`sbx_${at}`, "running");
		await settle();
		expect(asked).toHaveLength(0);
		expect(await next()).toEqual([{ type: "hello", at: 1 }]);
		expect(await next()).toHaveLength(3);
		await settle();
		publish("sbx_taken", "running");
		await settle();
		for (let at = 0; at < LIVE_OWED * 3; at++) publish(`sbx_${at}`, "stopped");
		expect(await next()).toMatchObject([{ sandboxId: "sbx_taken" }]);
		expect(await next()).toEqual([{ type: "hello", at: 1 }]);
		expect(asked.map((changes) => changes.length)).toEqual([3, 1, 0]);
		// Caught up: changes come one by one again.
		publish("sbx_1", "running");
		expect(await next()).toMatchObject([{ sandboxId: "sbx_1" }]);
	});

	describe("at the end of its lifetime", () => {
		/** A feed on a clock and a relay the test drives, and streams of it that live for 20 ms. */
		function timed() {
			let time = 1_000;
			let resync = () => {};
			const feed = createLiveFeed({
				now: () => time,
				relay: {
					send: () => {},
					start: (_receive, gap) => {
						resync = gap;
					},
					stop: () => {},
				},
			});
			const publish = (sandboxId: string) =>
				feed.publish({ sandboxId, accountId: "acc_1", state: "stopped", at: time }, record(sandboxId));
			/** Every frame of a stream, to its end. */
			const stream = async (position?: string, mayWatch: WatchOptions["mayWatch"] = async (changes) => changes) => {
				const text = await read(
					watchResponse({
						feed,
						accountId: "acc_1",
						mayWatch,
						now: () => time,
						lifetimeMs: 20,
						...(position === undefined ? {} : { position }),
					}),
					() => false,
				);
				return [...text.matchAll(/^data: (.*)$/gm)].map((line) => JSON.parse(line[1] ?? "")) as LiveFrame[];
			};
			const endOf = (frames: readonly LiveFrame[]) => {
				const last = frames.at(-1);
				return last?.type === "end" ? last.position : undefined;
			};
			const passes = (ms: number) => {
				time += ms;
			};
			return { publish, stream, endOf, passes, resync: () => resync() };
		}

		it("says where it got to, and the next goes on from there with what changed since, and that alone", async () => {
			const { publish, stream, endOf, passes } = timed();
			publish("sbx_before");
			passes(1);
			const first = await stream();
			expect(first.map((frame) => frame.type)).toEqual(["hello", "sandbox", "end"]);
			expect(first[0]).not.toHaveProperty("resumed");
			passes(1);
			publish("sbx_between");
			const second = await stream(endOf(first));
			expect(second).toMatchObject([
				{ type: "hello", resumed: true },
				{ type: "sandbox", sandboxId: "sbx_between" },
				{ type: "end" },
			]);
			// One made in the very millisecond a stream ended is sent again, rather than maybe not at all.
			passes(1);
			const third = await stream(endOf(second));
			expect(third.map((frame) => frame.type)).toEqual(["hello", "sandbox", "end"]);
			passes(1);
			expect(await stream(endOf(third))).toMatchObject([{ type: "hello", resumed: true }, { type: "end" }]);
		});

		it("doesn't resume where it can't know: too late, another feed's, after a gap in the relay, or nonsense", async () => {
			const { stream, endOf, passes, resync } = timed();
			const position = endOf(await stream());
			const resumes = async (from: string | undefined, by = stream) => {
				const [hello] = await by(from);
				return hello?.type === "hello" && hello.resumed === true;
			};
			passes(LIVE_RECENT_MS - 1);
			expect(await resumes(position)).toBe(true);
			expect(await resumes(position, timed().stream)).toBe(false);
			for (const other of ["", "nonsense", `${position?.split("_")[0]}_x`]) expect(await resumes(other)).toBe(false);
			passes(1);
			expect(await resumes(position)).toBe(false);

			const later = endOf(await stream());
			passes(1);
			resync();
			expect(await resumes(later)).toBe(false);
		});

		it("tells one that comes just after a gap in the relay to read again: its list may be from before it", async () => {
			const { stream, passes, resync } = timed();
			resync();
			passes(1);
			expect((await stream()).map((frame) => frame.type)).toEqual(["hello", "hello", "end"]);
			passes(LIVE_RECENT_MS);
			expect((await stream()).map((frame) => frame.type)).toEqual(["hello", "end"]);
		});

		it("doesn't say where it got to while it still owes a change", async () => {
			const { publish, stream } = timed();
			publish("sbx_1");
			const frames = await stream(undefined, () => new Promise(() => {}));
			expect(frames.map((frame) => frame.type)).toEqual(["hello"]);
		});
	});

	it("closes a reader that has taken nothing for several keep-alives, and no other", async () => {
		const stalled = watched(async (changes) => changes, 10);
		const slow = watched(async (changes) => changes, 10);
		const until = Date.now() + 10 * (LIVE_STALLED_BEATS + 3);
		while (Date.now() < until) await slow.next();
		expect(stalled.feed.watchers).toBe(0);
		expect(slow.feed.watchers).toBe(1);
		await slow.feed.close();
	});
});
