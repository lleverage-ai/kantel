// A change to what sandboxes may reach, or to the protected values they are given, comes to every sandbox it is for: with
// the gateway stopping straight after the change is stored, and with the sandbox part way through a stop.
import { createKantelClient, type KantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { nodeSqliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendEgress, SandboxBackend } from "../src/backend.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { bytesToBase64 } from "../src/util.ts";
import { buildSshEd25519Key } from "./signing-keys-fixture.ts";
import { policyUpdates } from "./whole.ts";

const KEY = bytesToBase64(new Uint8Array(32).fill(7));
const GITHUB = [{ host: "api.github.com" }];
const GITLAB = [{ host: "gitlab.com" }];
/** Longer than a change is left to the gateway that made it. */
const LATER_MS = 60_000;

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

const STORES: readonly (readonly [string, () => Promise<ComputeStore>])[] = [
	["in memory", async () => createMemoryStore()],
	[
		"in SQL",
		async () => {
			const database = await nodeSqliteDatabase.open();
			closers.push(() => database.close());
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	],
];

/** A gateway's store that answers nothing more once a write of an environment or of proxy settings has landed. */
function stoppingAtPolicy(store: ComputeStore): { readonly store: ComputeStore; readonly gone: { yes: boolean } } {
	const gone = { yes: false };
	const sources = new Set(["environments", "proxies"]);
	const writes = new Set(["put", "insert", "update", "delete", "deleteIf"]);
	const guard =
		(call: (...args: unknown[]) => Promise<unknown>, last: boolean) =>
		async (...args: unknown[]) => {
			if (gone.yes) throw new Error("the gateway stopped");
			const answer = await call(...args);
			if (last && answer !== undefined && answer !== false) gone.yes = true;
			return answer;
		};
	const guarded = Object.entries(store).map(([name, value]) => {
		if (typeof value === "function") return [name, guard(value as never, false)];
		if (typeof value !== "object" || value === null) return [name, value];
		const calls = Object.entries(value as Record<string, (...args: unknown[]) => Promise<unknown>>);
		return [
			name,
			Object.fromEntries(calls.map(([method, call]) => [method, guard(call, sources.has(name) && writes.has(method))])),
		];
	});
	return { store: Object.fromEntries(guarded) as ComputeStore, gone };
}

function gateways(store: ComputeStore, over: Partial<SandboxBackend> = {}) {
	const clock = { at: Date.UTC(2026, 0, 1) };
	const sent: { readonly sandboxId: string; readonly egress: BackendEgress | undefined }[] = [];
	const backend: SandboxBackend = {
		...createStubBackend({ now: () => clock.at }),
		policyUpdates: policyUpdates({
			egress: async (sandboxId, egress) => {
				sent.push({ sandboxId, egress });
			},
			secrets: async () => undefined,
		}),
		...over,
	};
	const gateway = (on: ComputeStore = store): { readonly api: ComputeApi; readonly tom: KantelClient } => {
		const api = createComputeApi({
			store: on,
			backend,
			secretsKey: KEY,
			now: () => clock.at,
			authenticatePerson: async () => ({ userId: "usr_tom", name: "Tom", superAdmin: true }),
		});
		closers.push(async () => {
			await api.service.idle();
			await api.close();
		});
		const tom = createKantelClient({
			baseUrl: "http://compute.test/v1",
			token: "tom",
			fetch: async (input, init) => (await api.fetch(new Request(input, init))) ?? new Response(null, { status: 404 }),
		});
		return { api, tom };
	};
	return { clock, sent, gateway };
}

const CHANGES: readonly {
	readonly what: string;
	readonly before?: (tom: KantelClient) => Promise<unknown>;
	readonly change: (tom: KantelClient, environmentId: string) => Promise<unknown>;
	readonly reached: (egress: BackendEgress | undefined) => unknown;
	readonly expected: unknown;
}[] = [
	{
		what: "an environment's grants",
		change: (tom, id) => tom.putEnvironmentGrants(id, { grants: [{ action: "deny", host: "evil.example" }] }),
		reached: (egress) => egress?.grants?.map((grant) => grant.rule),
		expected: ["deny evil.example"],
	},
	{
		what: "a protected variable's bindings",
		change: (tom, id) => tom.setEnvironmentVariable(id, "TOKEN", { bindings: GITLAB }),
		reached: (egress) => egress?.protected?.intercept,
		expected: ["gitlab.com"],
	},
	{
		what: "a protected variable deleted",
		change: (tom, id) => tom.deleteEnvironmentVariable(id, "TOKEN"),
		reached: (egress) => egress,
		expected: undefined,
	},
	{
		what: "an environment deleted",
		change: (tom, id) => tom.deleteEnvironment(id),
		reached: (egress) => egress,
		expected: undefined,
	},
	{
		what: "proxy settings first written",
		change: (tom) => tom.putProxySettings({ enabled: true, deny: ["evil.example"] }),
		reached: (egress) => egress?.deny,
		expected: ["evil.example"],
	},
	{
		what: "proxy settings replaced",
		before: (tom) => tom.putProxySettings({ enabled: true, deny: ["old.example"] }),
		change: (tom) => tom.putProxySettings({ enabled: true, deny: ["evil.example"] }),
		reached: (egress) => egress?.deny,
		expected: ["evil.example"],
	},
];

describe.each(STORES)("a policy changed by a gateway that then stops, %s", (_name, open) => {
	it.each(CHANGES)("reaches its sandbox through another: $what", async ({ before, change, reached, expected }) => {
		const store = await open();
		const { clock, sent, gateway } = gateways(store);
		const { api, tom } = gateway();
		const environment = await tom.createEnvironment({ name: "work" });
		await tom.setEnvironmentVariable(environment.id, "TOKEN", { value: "secret", protected: true, bindings: GITHUB });
		await before?.(tom);
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true, autoStopMinutes: null });
		await api.service.idle();
		const floor = (await store.sandboxes.get(sandbox.id))?.secretsFloor ?? 0;
		sent.length = 0;

		const { store: doomed, gone } = stoppingAtPolicy(store);
		await change(gateway(doomed).tom, environment.id).catch(() => undefined);
		expect(gone.yes).toBe(true);
		expect(sent).toEqual([]);

		// Left at first to the gateway that made it, which may be at it still.
		await api.service.sweep();
		await api.service.idle();
		expect(sent).toEqual([]);
		clock.at += LATER_MS;
		await api.service.sweep();
		await api.service.idle();
		expect(sent.map(({ sandboxId, egress }) => [sandboxId, reached(egress)])).toEqual([[sandbox.id, expected]]);
		const after = await store.sandboxes.get(sandbox.id);
		expect(after?.egressApplied).toBe(after?.egressRevision);
		expect(after?.secretsFloor ?? 0).toBeGreaterThanOrEqual(floor);

		// Once: nothing is left of it to do.
		clock.at += LATER_MS;
		await api.service.sweep();
		await api.service.idle();
		expect(sent).toHaveLength(1);
	});
});

describe("a policy changed in an account with stopped sandboxes", () => {
	it("reads none of them, unless the change takes a deleted environment off them", async () => {
		const memory = createMemoryStore();
		const read: string[] = [];
		const { list } = memory.sandboxes;
		memory.sandboxes.list = async (...asked) => {
			const found = await list(...asked);
			read.push(...found.map((sandbox) => sandbox.state));
			return found;
		};
		const { api, tom } = gateways(memory).gateway();
		const { id: environment } = await tom.createEnvironment({ name: "work" });
		const stopped = await tom.createSandbox({ environment, wait: true });
		await tom.stopSandbox(stopped.id, { wait: true });
		await tom.createSandbox({ environment, wait: true });
		await api.service.idle();
		read.length = 0;
		await tom.putProxySettings({ enabled: true, deny: ["evil.example"] });
		expect(read).toEqual(["running"]);
		await tom.deleteEnvironment(environment);
		expect((await memory.sandboxes.get(stopped.id))?.environmentId).toBeUndefined();
		expect((await memory.sandboxes.get(stopped.id))?.environmentIds ?? []).toEqual([]);
	});
});

describe("a policy changed while its sandbox stops", () => {
	it.each(CHANGES)(
		"reaches it when the stop leaves it running: $what",
		async ({ before, change, reached, expected }) => {
			const store = createMemoryStore();
			let refuse = (_error: Error) => {};
			const stop = new Promise<never>((_resolve, reject) => {
				refuse = reject;
			});
			stop.catch(() => undefined);
			const { clock, sent, gateway } = gateways(store, { stop: () => stop });
			const { api, tom } = gateway();
			const environment = await tom.createEnvironment({ name: "work" });
			await tom.setEnvironmentVariable(environment.id, "TOKEN", { value: "secret", protected: true, bindings: GITHUB });
			await before?.(tom);
			const sandbox = await tom.createSandbox({ environment: environment.id, wait: true, autoStopMinutes: 5 });
			await api.service.idle();
			sent.length = 0;

			clock.at += 6 * 60_000;
			await api.service.sweep();
			expect((await store.sandboxes.get(sandbox.id))?.state).toBe("stopping");
			await change(tom, environment.id);
			refuse(new KantelError("unavailable", "The host is away"));
			await api.service.idle();
			expect((await store.sandboxes.get(sandbox.id))?.state).toBe("running");
			await store.sandboxes.update(sandbox.id, (current) => ({ ...current, stopsAt: undefined }));
			await api.service.sweep();
			await api.service.idle();
			expect(reached(sent.at(-1)?.egress)).toEqual(expected);
			expect(sent).toHaveLength(1);
		},
	);
});

describe("a policy changed while its sandbox is deleted", () => {
	/** One whose delete is with its host when the change is made, and then ends as `answered`. */
	async function changedAsItIsDeleted(
		{ before, change }: (typeof CHANGES)[number],
		answered: (answer: { readonly gone: () => void; readonly fails: (error: Error) => void }) => void,
	) {
		const store = createMemoryStore();
		let answer: Parameters<typeof answered>[0] | undefined;
		const { clock, sent, gateway } = gateways(store, {
			destroy: () =>
				new Promise<void>((gone, fails) => {
					answer = { gone, fails };
				}),
		});
		const { api, tom } = gateway();
		const environment = await tom.createEnvironment({ name: "work" });
		await tom.setEnvironmentVariable(environment.id, "TOKEN", { value: "secret", protected: true, bindings: GITHUB });
		await before?.(tom);
		const sandbox = await tom.createSandbox({ environment: environment.id, wait: true, autoStopMinutes: null });
		await api.service.idle();
		sent.length = 0;

		const deleted = tom.deleteSandbox(sandbox.id).catch(() => undefined);
		await vi.waitFor(() => expect(answer).toBeDefined());
		await change(tom, environment.id);
		expect((await store.sandboxes.get(sandbox.id))?.state).toBe("deleting");
		if (answer !== undefined) answered(answer);
		await deleted;
		await api.service.idle();
		expect(sent).toEqual([]);
		for (let sweeps = 0; sweeps < 2; sweeps++) {
			clock.at += LATER_MS;
			await api.service.sweep();
			await api.service.idle();
		}
		return { sent, after: await store.sandboxes.get(sandbox.id) };
	}

	it.each(CHANGES)("reaches it when the delete fails and leaves its machine: $what", async (changed) => {
		const { sent, after } = await changedAsItIsDeleted(changed, ({ fails }) =>
			fails(new KantelError("conflict", "The host couldn't delete it")),
		);
		expect(after?.state).toBe("error");
		expect(sent.map(({ egress }) => changed.reached(egress))).toEqual([changed.expected]);
		expect(after?.egressApplied).toBe(after?.egressRevision);
	});

	it.each(CHANGES)("isn't sent for one that is gone: $what", async (changed) => {
		const { sent, after } = await changedAsItIsDeleted(changed, ({ gone }) => gone());
		expect(after?.state).toBe("deleted");
		expect(sent).toEqual([]);
	});
});

describe("changes to many sandboxes, one of their hosts slow", () => {
	const SLOW = 20;
	const QUICK = 4;

	it("are sent to each host a few at a time, and hold up no other host's", async () => {
		const store = createMemoryStore();
		let writing = 0;
		let mostWrites = 0;
		let counting = false;
		const { update } = store.sandboxes;
		store.sandboxes.update = async (...asked) => {
			mostWrites = Math.max(mostWrites, ++writing);
			await new Promise((resolve) => setTimeout(resolve, 0));
			writing--;
			return update(...asked);
		};
		const slow = new Set<string>();
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		closers.push(async () => answer());
		let mark = () => {};
		const marked = new Promise<void>((resolve) => {
			mark = resolve;
		});
		let held = 0;
		let most = 0;
		const took: string[] = [];
		const take = async (id: string, what: string) => {
			if (slow.has(id)) {
				most = Math.max(most, ++held);
				await answered;
				held--;
			}
			// Only the marks are written as the first change is made.
			if (counting) await marked;
			took.push(`${what} ${id}`);
		};
		const revisions = new Map<string, number | undefined>();
		const { gateway } = gateways(store, {
			policyUpdates: policyUpdates({
				egress: async (id, _egress, revision) => {
					await take(id, "egress");
					revisions.set(id, revision);
				},
				secrets: (id) => take(id, "secrets"),
				signing: (id) => take(id, "signing"),
			}),
		});
		const { api, tom } = gateway();
		const { id: environment } = await tom.createEnvironment({ name: "work" });
		await tom.setEnvironmentVariable(environment, "TOKEN", { value: "secret", protected: true, bindings: GITHUB });
		const quick: string[] = [];
		for (let at = 0; at < SLOW + QUICK; at++) {
			const { id } = await tom.createSandbox({ type: "microvm", environment, wait: true, autoStopMinutes: null });
			if (at >= SLOW) quick.push(id);
			else {
				slow.add(id);
				await store.sandboxes.update(id, (current) => ({ ...current, hostId: "host_slow" }));
			}
		}
		await api.service.idle();
		took.length = 0;

		counting = true;
		mostWrites = 0;
		await tom.setEnvironmentGitSigning(environment, {
			privateKey: buildSshEd25519Key(),
			allowedEmails: ["tom@example.com"],
		});
		expect(mostWrites).toBeGreaterThan(1);
		expect(mostWrites).toBeLessThanOrEqual(8);
		mark();
		// Twice: the second change finds sends of the first still waiting their turn.
		await tom.setEnvironmentVariable(environment, "TOKEN", { bindings: GITLAB });
		await tom.putEnvironmentGrants(environment, { grants: [{ action: "deny", host: "evil.example" }] });
		// All of the quick host's have both, with the slow one's still at its first.
		await vi.waitFor(async () => {
			for (const id of quick) {
				expect(took).toContain(`signing ${id}`);
				expect(took).toContain(`secrets ${id}`);
				expect(revisions.get(id)).toBe((await store.sandboxes.get(id))?.egressRevision);
			}
		});
		expect(took.filter((what) => slow.has(what.split(" ")[1] ?? ""))).toEqual([]);
		expect(most).toBeLessThanOrEqual(8);
		answer();
		await api.service.idle();
		expect(most).toBeLessThanOrEqual(8);
		for (const id of slow) {
			expect(took).toContain(`signing ${id}`);
			const after = await store.sandboxes.get(id);
			expect(revisions.get(id)).toBe(after?.egressRevision);
			expect(after?.egressApplied).toBe(after?.egressRevision);
		}
	});
});

describe("a policy changed in an account with many sandboxes", () => {
	it("is written to a few at a time, and after a failure to those left alone", async () => {
		const store = createMemoryStore();
		const { update } = store.sandboxes;
		let failing: string | undefined;
		let under = 0;
		let most = 0;
		store.sandboxes.update = async (id, ...rest) => {
			under++;
			most = Math.max(most, under);
			await new Promise((resolve) => setTimeout(resolve, 0));
			under--;
			if (id === failing) throw new KantelError("unavailable", "The store is away");
			return update(id, ...rest);
		};
		const sent: string[] = [];
		const secrets: string[] = [];
		// Held as the marks are counted: what a host answers is written too.
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		let holding = false;
		const { clock, gateway } = gateways(store, {
			policyUpdates: policyUpdates({
				secrets: async (id) => void secrets.push(id),
				egress: async (id) => {
					sent.push(id);
					if (holding) await answered;
				},
			}),
		});
		const { api, tom } = gateway();
		const { id: environment } = await tom.createEnvironment({ name: "work" });
		await tom.setEnvironmentVariable(environment, "TOKEN", { value: "secret", protected: true, bindings: GITHUB });
		const ids: string[] = [];
		for (let at = 0; at < 20; at++) {
			ids.push((await tom.createSandbox({ environment, wait: true, autoStopMinutes: null })).id);
		}
		await api.service.idle();
		const revisions = async () =>
			Promise.all(ids.map(async (id) => (await store.sandboxes.get(id))?.egressRevision ?? 0));
		const before = await revisions();
		sent.length = 0;
		secrets.length = 0;
		most = 0;

		failing = ids[3];
		holding = true;
		await expect(tom.setEnvironmentVariable(environment, "TOKEN", { bindings: GITLAB })).rejects.toThrow();
		expect(most).toBeLessThanOrEqual(8);
		answer();
		await api.service.idle();
		// All but that one have it, and are sent it, at once.
		const first = await revisions();
		expect(first.map((revision, at) => revision > (before[at] ?? 0))).toEqual(ids.map((id) => id !== failing));
		const others = ids.filter((id) => id !== failing).sort();
		expect([...sent].sort()).toEqual(others);
		expect([...secrets].sort()).toEqual(others);

		sent.length = 0;
		secrets.length = 0;
		const left = failing;
		failing = undefined;
		clock.at += LATER_MS;
		await api.service.sweep();
		await api.service.idle();
		// The one left alone: the rest keep the revision they have.
		expect((await revisions()).map((revision, at) => revision > (first[at] ?? 0))).toEqual(
			ids.map((id) => id === left),
		);
		expect(sent).toEqual([left]);
		expect(secrets).toEqual([left]);
		expect(await store.policyChanges.list()).toEqual([]);
	});
});

describe.each(STORES)("a change tried again for the sandboxes an earlier try left, %s", (_name, open) => {
	it.each(["stopped", "deleted"] as const)("reads those alone, and marks none that is %s by then", async (state) => {
		const store = await open();
		const { clock, sent, gateway } = gateways(store);
		const { api, tom } = gateway();
		const { id: environment } = await tom.createEnvironment({ name: "work" });
		const ids: string[] = [];
		for (let at = 0; at < 6; at++) {
			ids.push((await tom.createSandbox({ environment, wait: true, autoStopMinutes: null })).id);
		}
		await api.service.idle();
		// Looks once at each of them for set-up a gateway left.
		await api.service.sweep();
		const [left = "", gone = ""] = ids;
		await store.sandboxes.update(gone, (current) => ({ ...current, state }));
		const before = await store.sandboxes.get(gone);
		const change = { id: "pch_left", accountId: before?.accountId ?? "", environmentId: environment, createdAt: 0 };
		await store.policyChanges.insert({
			...change,
			left: [left, gone],
			...(state === "deleted" ? { deleted: {} } : {}),
		});
		const list = vi.spyOn(store.sandboxes, "list");
		sent.length = 0;
		clock.at += LATER_MS;
		await api.service.sweep();
		await api.service.idle();
		const read = (await Promise.all(list.mock.results.map(({ value }) => value))).flat();
		// The one marked is read again for clones that wait for its rules.
		expect([...new Set(read.map(({ id }) => id))].sort()).toEqual([left, gone].sort());
		expect(sent.map(({ sandboxId }) => sandboxId)).toEqual([left]);
		expect(await store.sandboxes.get(gone)).toEqual(before);
		expect(await store.policyChanges.list()).toEqual([]);
	});
});

describe.each(STORES)("a change its host has no such sandbox for, %s", (_name, open) => {
	it.each([
		["deleted", 0],
		["stopped", 0],
		["running", 1],
	] as const)("is reported only where it is still running: %s", async (state, reports) => {
		const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
		const store = await open();
		let gone = false;
		const { gateway } = gateways(store, {
			policyUpdates: policyUpdates({
				egress: async (sandboxId) => {
					if (!gone) return;
					await store.sandboxes.update(sandboxId, (current) => ({ ...current, state }));
					throw new KantelError("not_found", "No such sandbox");
				},
			}),
		});
		const { api, tom } = gateway();
		const sandbox = await tom.createSandbox({ wait: true, autoStopMinutes: null });
		await api.service.idle();
		gone = true;
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host: "evil.example" }] });
		await api.service.idle();
		const lines = said.mock.calls.map(([line]) => String(line));
		said.mockRestore();
		expect(lines.filter((line) => line.includes("egress-delivery"))).toHaveLength(reports);
	});
});

describe.each(STORES)(
	"a policy changed for a sandbox whose pause failed, its machine running on, %s",
	(_name, open) => {
		const DENY = { enabled: true, deny: ["evil.example"] } as const;
		/** One in `error`, its host answering an update of its egress as `answer` says. */
		async function pauseFailed(
			answer: { with?: KantelError },
			stop: SandboxBackend["stop"] = () => Promise.reject(FAILED),
		) {
			const opened = await open();
			/** Called once, as a sweep has read the sandboxes and not yet acted on them. */
			const between: { run?: () => Promise<void> } = {};
			const store: ComputeStore = {
				...opened,
				listSandboxesForSweep: async () => {
					const summaries = await opened.listSandboxesForSweep();
					const run = between.run;
					between.run = undefined;
					await run?.();
					return summaries;
				},
			};
			const asked: string[] = [];
			const over: Partial<SandboxBackend> = {
				stop,
				policyUpdates: policyUpdates({
					egress: async (sandboxId, egress) => {
						asked.push(sandboxId);
						if (answer.with !== undefined) throw answer.with;
						sent.push({ sandboxId, egress });
					},
				}),
			};
			const { clock, sent, gateway } = gateways(store, over);
			const { api, tom } = gateway();
			const environment = await tom.createEnvironment({ name: "work" });
			await tom.setEnvironmentVariable(environment.id, "TOKEN", { value: "secret", protected: true, bindings: GITHUB });
			const sandbox = await tom.createSandbox({
				type: "microvm",
				environment: environment.id,
				wait: true,
				autoStopMinutes: null,
			});
			await tom.stopSandbox(sandbox.id, { keepMemory: true, wait: true }).catch(() => undefined);
			await api.service.idle();
			expect((await store.sandboxes.get(sandbox.id))?.state).toBe("error");
			asked.length = 0;
			sent.length = 0;
			const sweep = async () => {
				clock.at += LATER_MS;
				await api.service.sweep();
				await api.service.idle();
			};
			const settled = async () => {
				await api.service.idle();
				const after = await store.sandboxes.get(sandbox.id);
				return after?.egressApplied === after?.egressRevision;
			};
			return { api, tom, store, environment, sandbox, asked, sent, sweep, settled, between };
		}
		const FAILED = new KantelError("unavailable", "The host couldn't snapshot it, and left it running");

		it.each(CHANGES)("reaches it: $what", async ({ before, change, reached, expected }) => {
			const { tom, environment, sent, sweep, settled } = await pauseFailed({});
			await before?.(tom);
			await settled();
			sent.length = 0;
			await change(tom, environment.id);
			expect(await settled()).toBe(true);
			expect(sent.map(({ egress }) => reached(egress))).toEqual([expected]);
			await sweep();
			expect(sent).toHaveLength(1);
		});

		it("is sent again until its host takes it: by the sweep, and as its host reconnects", async () => {
			const answer: { with?: KantelError } = { with: new KantelError("unavailable", "The host is away") };
			const { api, tom, store, sandbox, asked, sent, sweep, settled } = await pauseFailed(answer);
			await tom.putProxySettings(DENY);
			expect(await settled()).toBe(false);
			await sweep();
			expect(await settled()).toBe(false);
			expect(asked).toHaveLength(2);
			answer.with = undefined;
			await api.service.sweepHost((await store.sandboxes.get(sandbox.id))?.hostId ?? "");
			expect(await settled()).toBe(true);
			expect(sent.map(({ egress }) => egress?.deny)).toEqual([["evil.example"]]);
		});

		it("is said to be on its way until its host has it", async () => {
			const answer: { with?: KantelError } = { with: new KantelError("unavailable", "The host is away") };
			const { tom, environment, sandbox, sweep } = await pauseFailed(answer);
			const grants = [{ action: "deny" as const, host: "evil.example" }];
			expect(await tom.putSandboxGrants(sandbox.id, { grants })).toMatchObject({ pending: true });
			expect(await tom.detachSandboxEnvironment(sandbox.id, environment.id)).toMatchObject({ rulesPending: true });
			answer.with = undefined;
			await sweep();
			expect(await tom.getSandboxEgress(sandbox.id)).not.toHaveProperty("pending");
			expect(await tom.listSandboxEnvironments(sandbox.id)).not.toHaveProperty("rulesPending");
		});

		it("isn't sent twice by a sweep that read it just before it got through", async () => {
			const answer: { with?: KantelError } = { with: new KantelError("unavailable", "The host is away") };
			const { api, tom, store, sandbox, sent, sweep, settled, between } = await pauseFailed(answer);
			await tom.putProxySettings(DENY);
			expect(await settled()).toBe(false);
			answer.with = undefined;
			const hostId = (await store.sandboxes.get(sandbox.id))?.hostId ?? "";
			between.run = async () => {
				await api.service.sweepHost(hostId);
				await vi.waitFor(async () => {
					const after = await store.sandboxes.get(sandbox.id);
					expect(after?.egressApplied).toBe(after?.egressRevision);
				});
			};
			await sweep();
			expect(between.run).toBeUndefined();
			expect(sent).toHaveLength(1);
		});

		it("is settled once its host says it has no such sandbox, and not sent again", async () => {
			const { tom, asked, sweep, settled } = await pauseFailed({
				with: new KantelError("not_found", "No such sandbox"),
			});
			await tom.putProxySettings(DENY);
			expect(await settled()).toBe(true);
			await sweep();
			expect(asked).toHaveLength(1);
		});

		it("stops it where its host can't enforce it", async () => {
			const answer: { with?: KantelError } = {};
			let fails = true;
			const { tom, store, sandbox, settled } = await pauseFailed(answer, async () => {
				if (fails) throw FAILED;
				return { ref: "stub:stopped", sizeBytes: 0 };
			});
			fails = false;
			answer.with = new KantelError("not_supported", "This host doesn't enforce grants");
			await tom.putProxySettings(DENY);
			await settled();
			expect((await store.sandboxes.get(sandbox.id))?.state).toBe("stopped");
		});
	},
);
