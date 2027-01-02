/** A call that waited for a sandbox is let in by what its caller may do once the wait ends, not by what they might before. */
import type { KantelClient } from "@kantel/api/sdk";
import { describe, expect, it } from "vitest";
import { cleanupPrincipal, type PersonPrincipal } from "../src/auth.ts";
import type { SandboxBackend } from "../src/backend.ts";
import { createSandboxAccess, type SandboxAccessOptions } from "../src/sandbox-access.ts";
import { createMemoryStore, type StoredApiKey, type StoredSandbox } from "../src/store.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";

/** What only asks the backend what it is, or how a host does, and does nothing to a sandbox. */
const ASKS = new Set(["hostConnected", "hostReached", "available", "sharedHosts", "hosts", "capabilities"]);

/** The stub, with parts and screens, which notes each call made to it and holds resumes until `release`. */
function watchedBackend() {
	const stub = createStubBackend();
	const called: string[] = [];
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const noting = <T extends object>(part: T): T =>
		new Proxy(part, {
			get(target, name, receiver) {
				const value = Reflect.get(target, name, receiver);
				if (typeof value === "function") {
					return (...args: unknown[]) => {
						if (!ASKS.has(String(name))) called.push(String(name));
						return value.apply(target, args);
					};
				}
				return typeof value === "object" && value !== null && !Array.isArray(value) ? noting(value) : value;
			},
		});
	const backend: SandboxBackend = {
		...stub,
		hostConnected: async (hostId) => hostId !== "host_away",
		hostReached: async (hostId) => hostId !== "host_away",
		resume: async (sandboxId, options) => {
			await gate;
			return stub.resume(sandboxId, options);
		},
		fileParts: {
			write: async () => ({ size: 1 }),
			complete: async (_sandboxId, path) => ({ name: "f", path, kind: "file", size: 1, modifiedAt: 1 }),
			abort: async () => undefined,
		},
	};
	return { backend: noting(backend), called, release: () => release() };
}

const FILE = { path: "f.txt", upload: "upload-one" };

/** Every call that needs its sandbox running, and so waits for one that is starting. */
const NEED_IT_RUNNING: Record<string, (client: KantelClient, sandboxId: string) => Promise<unknown>> = {
	readFile: (client, id) => client.readFile(id, { path: "f.txt" }),
	writeFile: (client, id) => client.writeFile(id, { path: "f.txt", content: "x" }),
	createFile: (client, id) => client.createFile(id, { path: "new.txt", content: "x" }),
	writeFilePart: (client, id) => client.writeFilePart(id, new Uint8Array(1), { ...FILE, offset: 0 }),
	abortFileParts: (client, id) => client.abortFileParts(id, FILE),
	deleteFile: (client, id) => client.deleteFile(id, { path: "f.txt" }),
	listFiles: (client, id) => client.listFiles(id),
	createUploadUrl: (client, id) => client.createUploadUrl(id, { path: "f.txt" }),
	createDownloadUrl: (client, id) => client.createDownloadUrl(id, { path: "f.txt" }),
	runCommand: (client, id) => client.runCommand(id, { command: "true" }),
	"runCommand detached": (client, id) => client.runCommand(id, { command: "true", detached: true }),
	exposePort: (client, id) => client.exposePort(id, { port: 3000 }),
	openSsh: (client, id) => client.openSsh(id, {}),
	takeSnapshot: (client, id) => client.takeSnapshot(id, {}),
};

/** Every call that waits for the work queued on its sandbox. */
const WAIT_THEIR_TURN: Record<string, (client: KantelClient, sandboxId: string) => Promise<unknown>> = {
	stopSandbox: (client, id) => client.stopSandbox(id, {}),
	deleteSandbox: (client, id) => client.deleteSandbox(id),
	updateSandbox: (client, id) => client.updateSandbox(id, { name: "renamed" }),
	startSandbox: (client, id) => client.startSandbox(id, {}),
	resumeSandbox: (client, id) => client.resumeSandbox(id, {}),
	recoverSandbox: (client, id) => client.recoverSandbox(id, {}),
	upgradeSandbox: (client, id) => client.upgradeSandbox(id, {}),
	planSandboxMove: (client, id) => client.planSandboxMove(id),
	forkSandbox: (client, id) => client.forkSandbox(id, {}),
	saveSnapshot: (client, id) => client.saveSnapshot({ sandboxId: id, name: "kept" }),
	hidePort: (client, id) => client.hidePort(id, "3000"),
};

/** Long enough for every call made to have come to its wait. */
const waiting = () => new Promise((resolve) => setTimeout(resolve, 60));

/** An organisation's stopped microVM, which Ann, a member, may use too, and a key that may do everything with it. */
async function shared(extra: { readonly startHoldMs?: number } = {}) {
	const watched = watchedBackend();
	const { api, client, tom, ann } = setup(watched.backend, { startPollMs: 10, ...extra });
	const org = await tom.createOrganisation({ name: "Shared" });
	await ann.listAccounts();
	const membership = { id: `${org.id}:usr_ann`, accountId: org.id, userId: "usr_ann", role: "member" as const };
	await api.store.members.put({ ...membership, joinedAt: Date.now() });
	const { key, secret } = await tom.createApiKey({
		name: "agent",
		account: org.id,
		scopes: ["sandboxes:read", "sandboxes:write", "sandboxes:delete", "exec", "files", "access", "snapshots:write"],
	});
	const sandbox = await tom.createSandbox({
		account: org.id,
		type: "microvm",
		visibility: "organisation",
		wait: true,
	});
	const running = await api.store.sandboxes.get(sandbox.id);
	if (running === undefined) throw new Error("No record");
	return { ...watched, api, tom, ann, org, membership, key, agent: client(secret), sandbox, running };
}

describe("a call that waited for a sandbox", () => {
	it("is refused once its key has been revoked while the sandbox started, and does nothing", async () => {
		const { api, tom, org, key, agent, sandbox, running, called } = await shared();
		// As this gateway sees a start another gateway carries out.
		await api.store.sandboxes.put({ ...running, state: "starting" });
		called.length = 0;
		const calls = Object.entries(NEED_IT_RUNNING).map(async ([name, call]) => {
			const { status } = await failure(call(agent, sandbox.id));
			return [name, status];
		});
		await waiting();
		await api.store.apiKeys.update(key.id, (latest) => ({ ...latest, revokedAt: Date.now() }));
		await api.store.sandboxes.put(running);
		expect(Object.fromEntries(await Promise.all(calls))).toEqual(
			Object.fromEntries(Object.keys(NEED_IT_RUNNING).map((name) => [name, 401])),
		);
		expect(called).toEqual([]);
		expect((await tom.listCommands(sandbox.id)).items).toEqual([]);
		expect(await api.store.fileUrls.list({ accountId: org.id } as never)).toEqual([]);
	});

	it("is refused once its person has left while it waited its turn, and does nothing", async () => {
		const { api, tom, ann, membership, sandbox, called, release } = await shared();
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.resumeSandbox(sandbox.id, { wait: false });
		const before = await api.store.sandboxes.get(sandbox.id);
		called.length = 0;
		const calls = Object.entries({ ...NEED_IT_RUNNING, ...WAIT_THEIR_TURN }).map(async ([name, call]) => {
			const { code } = await failure(call(ann, sandbox.id));
			return [name, code];
		});
		await waiting();
		await api.store.members.delete(membership.id);
		release();
		expect(Object.fromEntries(await Promise.all(calls))).toEqual(
			Object.fromEntries(Object.keys({ ...NEED_IT_RUNNING, ...WAIT_THEIR_TURN }).map((name) => [name, "not_found"])),
		);
		await api.service.idle();
		expect(called).toEqual([]);
		expect(await api.store.sandboxes.get(sandbox.id)).toMatchObject({ state: "running", name: before?.name });
	});

	it("is refused once the sandbox is no longer shared with its caller", async () => {
		const { api, ann, sandbox, running } = await shared();
		await api.store.sandboxes.put({ ...running, state: "starting" });
		const call = failure(ann.listFiles(sandbox.id));
		await waiting();
		await api.store.sandboxes.put({ ...running, visibility: "private" });
		expect((await call).code).toBe("not_found");
	});

	it.each([
		["failed to start", "conflict", "Its disk is full", { state: "error", reason: "Its disk is full" }],
		["never started", "conflict", "still starting", {}],
		["lost its host", "unavailable", "connected", { hostId: "host_away" }],
	] as const)("is told that the sandbox %s only if its caller may still see it", async (_what, code, told, became) => {
		const { api, tom, ann, membership, sandbox, running } = await shared({ startHoldMs: 250 });
		await api.store.sandboxes.put({ ...running, state: "starting" });
		const calls = [ann, tom].map((caller) => failure(caller.listFiles(sandbox.id)));
		await waiting();
		await api.store.members.delete(membership.id);
		await api.store.sandboxes.put({ ...running, state: "starting", ...became });
		const [left, still] = await Promise.all(calls);
		expect(left?.code).toBe("not_found");
		expect(left?.message).not.toContain(told);
		expect(still?.code).toBe(code);
		expect(still?.message).toContain(told);
	});

	it("goes on for a caller who still may", async () => {
		const { api, ann, agent, sandbox, running } = await shared();
		await api.store.sandboxes.put({ ...running, state: "starting" });
		const calls = [
			ann.writeFile(sandbox.id, { path: "a.txt", content: "a" }),
			agent.writeFile(sandbox.id, { path: "b.txt", content: "b" }),
		];
		await waiting();
		await api.store.sandboxes.put(running);
		expect((await Promise.all(calls)).map(({ name }) => name)).toEqual(["a.txt", "b.txt"]);
	});

	it("deletes no snapshot for a person who left while its sandbox's work was waited for", async () => {
		const { api, tom, ann, membership, sandbox, release } = await shared();
		const snapshot = await tom.takeSnapshot(sandbox.id, {});
		await tom.stopSandbox(sandbox.id, { wait: true });
		await tom.resumeSandbox(sandbox.id, { wait: false });
		const call = failure(ann.deleteSnapshot(snapshot.id));
		await waiting();
		await api.store.members.delete(membership.id);
		release();
		expect((await call).code).toBe("not_found");
		expect((await api.store.snapshots.get(snapshot.id))?.state).toBe("ready");
	});
});

describe("the deployment's own work on a sandbox, once it has waited", () => {
	const sandbox = { id: "sbx_1", accountId: "acc_1", ownerUserId: "usr_tom", state: "running" } as StoredSandbox;

	/** Waits on `sandbox`, in a store that knows nobody: whoever the work is named for has gone. */
	function access() {
		const pending = new Map([[sandbox.id, Promise.resolve()]]);
		return createSandboxAccess({
			store: createMemoryStore(),
			now: Date.now,
			apiBasePath: "/v1",
			startHoldMs: 1_000,
			startPollMs: 10,
			work: { pending, settledOn: async () => void pending.delete(sandbox.id) },
			records: { mustGetSandbox: async () => sandbox },
			hosts: { mayShare: async () => true, requireHostReachable: async () => undefined },
			activity: { noteActivity: () => undefined },
		} as unknown as SandboxAccessOptions);
	}

	it("goes on ending what a key made once the key has gone", async () => {
		const key = { id: "key_1", accountId: "acc_1", scopes: [], ownerUserId: "usr_tom", revokedAt: 1 };
		const principal = cleanupPrincipal(key as unknown as StoredApiKey);
		expect(await access().settledFor(principal, sandbox.id, "sandboxes:delete")).toBe(sandbox);
		expect(await access().requireRunning(principal, sandbox, "exec")).toBe(sandbox);
	});

	it("goes on moving sandboxes off a host, in accounts that whoever asked doesn't belong to", async () => {
		const principal: PersonPrincipal = {
			kind: "person",
			userId: "usr_root",
			name: "Root",
			superAdmin: true,
			personalAccountId: "acc_root",
		};
		const evacuating = { ...principal, evacuating: true as const };
		expect(await access().settledFor(evacuating, sandbox.id, "sandboxes:write")).toBe(sandbox);
		// The same person's own call is refused.
		await expect(access().settledFor(principal, sandbox.id, "sandboxes:write")).rejects.toThrow();
	});
});
