/** Organisations, their invites and members, and people's names. */
import { createKantelClient } from "@kantel/api/sdk";
import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { type InviteMail, inviteForSomeoneElse, inviteLink } from "../src/accounts/accounts.ts";
import type { SandboxBackend } from "../src/backend.ts";
import { SHARED_KEY_REFUSED } from "../src/credentials.ts";
import { type ComputeApi, createComputeApi } from "../src/http.ts";
import { createRoutedBackend, NOT_HELD } from "../src/routed-backend.ts";
import { SHARED_HOSTS_REFUSED } from "../src/sandbox-access.ts";
import { createMemoryStore } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { BASE_URL, failure, opened, PEOPLE, setup } from "./service-fixture.ts";

describe("organisations", () => {
	it("creates an organisation, invites someone and lets them join", async () => {
		const { tom, ann } = setup();
		const org = await tom.createOrganisation({ name: "Acme" });
		expect(org).toMatchObject({ kind: "organisation", role: "owner", defaultVisibility: "organisation" });

		const invite = await tom.createInvite(org.id, { role: "member" });
		const code = invite.code ?? "";
		expect(code).toMatch(/^kji_/);
		const joined = await ann.joinOrganisation({ code });
		expect(joined).toMatchObject({ id: org.id, role: "member" });
		expect((await failure(ann.joinOrganisation({ code }))).code).toBe("expired");

		const members = await tom.listMembers(org.id);
		expect(members.items.map((member) => member.userId).sort()).toEqual(["usr_ann", "usr_tom"]);
		expect((await ann.getCaller()).accounts.map((account) => account.id)).toContain(org.id);
		expect((await failure(ann.createInvite(org.id, {}))).code).toBe("forbidden");

		const shared = await tom.createSandbox({ account: org.id, wait: true });
		const mine = await tom.createSandbox({ account: org.id, visibility: "private", wait: true });
		const seen = await ann.listSandboxes({ account: org.id });
		expect(seen.items.map((item) => item.id)).toEqual([shared.id]);
		expect((await ann.listSandboxes({ account: org.id, mine: true })).items).toEqual([]);
		const annOwn = await ann.createSandbox({ account: org.id, wait: true });
		expect((await ann.listSandboxes({ account: org.id, mine: true })).items.map((item) => item.id)).toEqual([
			annOwn.id,
		]);
		expect((await tom.listSandboxes({ account: org.id, mine: true })).items.map((item) => item.id).sort()).toEqual(
			[shared.id, mine.id].sort(),
		);
		await ann.deleteSandbox(annOwn.id);
		expect((await failure(ann.getSandbox(mine.id))).code).toBe("not_found");
		const annEvents = await ann.listEvents({ account: org.id });
		expect(annEvents.items.some((event) => event.sandboxId === shared.id)).toBe(true);
		expect(annEvents.items.some((event) => event.sandboxId === mine.id)).toBe(false);
		const tomEvents = await tom.listEvents({ account: org.id });
		expect(tomEvents.items.some((event) => event.sandboxId === mine.id)).toBe(true);
		expect((await failure(ann.listSandboxes({ account: "acc_elsewhere" }))).code).toBe("forbidden");

		expect((await failure(tom.removeMember(org.id, "usr_tom"))).code).toBe("conflict");
		await ann.removeMember(org.id, "usr_ann");
		expect((await failure(ann.listSandboxes({ account: org.id }))).code).toBe("forbidden");
	});

	it("revokes a leaving member's keys while their private sandbox moves, and owes the sandbox its stop", async () => {
		const { api, client, tom, ann } = setup();
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { role: "admin" });
		await ann.joinOrganisation({ code: invite.code ?? "" });
		const key = client((await ann.createApiKey({ name: "theirs", preset: "read-only", account: org.id })).secret);
		const theirs = await ann.createSandbox({ account: org.id, visibility: "private", wait: true });
		// A running sandbox's move under way (on any gateway): its stop is its move's.
		const at = Date.now();
		await api.store.sandboxes.update(theirs.id, (latest) => ({
			...latest,
			moving: { operationId: "mov_1", at, heartbeatAt: at, phase: "copying", from: "running", before: {} },
		}));
		await tom.removeMember(org.id, "usr_ann");
		expect((await failure(key.listSandboxes({ account: org.id }))).code).toBe("unauthenticated");
		expect(await api.store.sandboxes.get(theirs.id)).toMatchObject({
			state: "running",
			moving: { operationId: "mov_1", stopAfter: "Its person left the organisation" },
		});
	});

	it("lets only the person an emailed invite is for join, whatever case either email is in, and says who it's for (#657)", async () => {
		const { tom, ann, root } = setup();
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { email: "  Ann@Example.COM ", role: "admin" });
		expect(invite.email).toBe("ann@example.com");
		const code = invite.code ?? "";

		const refused = await failure(root.joinOrganisation({ code }));
		expect(refused.code).toBe("forbidden");
		expect(refused.message).toBe(
			"This invite is for ann@example.com, but you're signed in as root@example.com. Sign in as ann@example.com to join.",
		);
		expect(await ann.joinOrganisation({ code })).toMatchObject({ id: org.id, role: "admin" });
		expect((await failure(tom.createInvite(org.id, { email: "not an email" }))).code).toBe("invalid");
	});

	it("emails an invite made for an address, with a link that joins with its code", async () => {
		const sent: InviteMail[] = [];
		const { tom, ann } = setup(createStubBackend(), {
			invites: { send: async (mail) => void sent.push(mail), consoleUrl: "https://kantel.example.com/" },
		});
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { email: "Ann@Example.com", role: "member" });
		expect(invite.emailed).toBe(true);
		expect(sent).toEqual([
			{
				to: "ann@example.com",
				organisation: "Acme",
				invitedBy: "tom@example.com",
				link: `https://kantel.example.com/organisation#join=${invite.code}`,
				expiresAt: invite.expiresAt,
			},
		]);
		// The link's code is the invite's: following it joins.
		const code = decodeURIComponent(new URL(sent[0]?.link ?? "").hash.replace(/^#join=/, ""));
		expect(await ann.joinOrganisation({ code })).toMatchObject({ id: org.id, role: "member" });

		// An invite for anyone with the code goes to nobody.
		expect((await tom.createInvite(org.id, {})).emailed).toBe(false);
		expect(sent).toHaveLength(1);
	});

	it("keeps an invite whose email didn't go, and says so; without mail it sends none", async () => {
		const failed: string[] = [];
		const { tom, ann } = setup(createStubBackend(), {
			invites: {
				send: async () => {
					throw new Error("mail is down");
				},
				onMailError: (_error, to) => void failed.push(to),
			},
		});
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { email: "ann@example.com" });
		expect(invite.emailed).toBe(false);
		expect(failed).toEqual(["ann@example.com"]);
		expect(await ann.joinOrganisation({ code: invite.code ?? "" })).toMatchObject({ id: org.id });

		const unmailed = setup();
		const other = await unmailed.tom.createOrganisation({ name: "Beta" });
		expect((await unmailed.tom.createInvite(other.id, { email: "ann@example.com" })).emailed).toBe(false);
	});

	it("emails an invite only to an address that can sign in to follow its link, where the deployment says", async () => {
		const sent: InviteMail[] = [];
		const asked: string[] = [];
		const { tom, ann } = setup(createStubBackend(), {
			invites: {
				send: async (mail) => void sent.push(mail),
				canSignIn: async (email) => {
					asked.push(email);
					return email === "ann@example.com";
				},
			},
		});
		const org = await tom.createOrganisation({ name: "Acme" });
		const stranger = await tom.createInvite(org.id, { email: "stranger@example.com" });
		expect(stranger).toMatchObject({ email: "stranger@example.com", emailed: false });
		expect(stranger.code).toMatch(/^kji_/);
		const invite = await tom.createInvite(org.id, { email: "Ann@Example.com" });
		expect(invite.emailed).toBe(true);
		expect(asked).toEqual(["stranger@example.com", "ann@example.com"]);
		expect(sent.map((mail) => mail.to)).toEqual(["ann@example.com"]);
		expect(await ann.joinOrganisation({ code: invite.code ?? "" })).toMatchObject({ id: org.id });
	});

	it("links an invite to the console where the call came in, without a console URL", async () => {
		const sent: InviteMail[] = [];
		const { tom } = setup(createStubBackend(), { invites: { send: async (mail) => void sent.push(mail) } });
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { email: "ann@example.com" });
		expect(sent[0]?.link).toBe(`http://compute.test/organisation#join=${invite.code}`);
		expect(inviteLink("https://kantel.example.com//", "kji_a/b")).toBe(
			"https://kantel.example.com/organisation#join=kji_a%2Fb",
		);
	});

	it("tells someone signed in with no email which email an invite is for", () => {
		expect(inviteForSomeoneElse("Ann@Example.com", undefined)).toBe(
			"This invite is for ann@example.com, but you're signed in with no email. Sign in as ann@example.com to join.",
		);
	});

	it("keeps someone off the shared hosts (sharedHosts) out of a sandbox there, though a member shared its account", async () => {
		const { tom, ann, root, client } = setup(createStubBackend(), {
			sharedHosts: async (userId) => userId === "usr_tom",
		});
		const org = await tom.createOrganisation({ name: "Acme" });
		const invite = await tom.createInvite(org.id, { role: "member" });
		await ann.joinOrganisation({ code: invite.code ?? "" });
		// On the stub, the deployment's one shared host.
		const shared = await tom.createSandbox({ account: org.id, wait: true });

		// Ann sees it listed, but can't use it, nor put a sandbox of her own on the shared hosts.
		expect((await ann.listSandboxes({ account: org.id })).items.map((item) => item.id)).toEqual([shared.id]);
		expect((await failure(ann.getSandbox(shared.id))).code).toBe("forbidden");
		expect((await failure(ann.runCommand(shared.id, { command: "true" }))).code).toBe("forbidden");
		const placed = await failure(ann.createSandbox({ account: org.id, wait: true }));
		expect(placed.code).toBe("unavailable");
		expect(placed.message).toMatch(/host of this account's own/);
		// Which each is told of themselves, and a key says of whom it acts for.
		const key = await ann.createApiKey({ name: "ci", preset: "read-only" });
		const callers = [tom, ann, client(key.secret), root].map((caller) => caller.getCaller());
		expect((await Promise.all(callers)).map(({ sharedHosts }) => sharedHosts)).toEqual([true, false, false, true]);
		// Tom, who may, still can; and so can the super-admin with sandboxes of their own.
		expect((await tom.runCommand(shared.id, { command: "echo hi" })).stdout).toBe("hi\n");
		const roots = await root.createSandbox({ wait: true });
		expect((await root.runCommand(roots.id, { command: "echo hi" })).stdout).toBe("hi\n");
	});

	it("asks only whose a sandbox's own host is, of someone kept off the shared ones, each time as it is now", async () => {
		const store = createMemoryStore();
		const { tom, ann } = setup(createStubBackend(), { store, sharedHosts: async (userId) => userId === "usr_tom" });
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "admin" })).code ?? "" });
		const [first, second] = [
			await tom.createSandbox({ account: org.id, wait: true }),
			await tom.createSandbox({ account: org.id, wait: true }),
		];
		const [every, one] = [vi.spyOn(store.hosts, "list"), vi.spyOn(store.hosts, "get")];
		expect((await failure(ann.getSandbox(first.id))).message).toBe(SHARED_HOSTS_REFUSED);
		// The host is the organisation's own, from the very next check.
		await store.hosts.update(STUB_HOST_ID, (host) => ({ ...host, accountId: org.id }));
		expect((await ann.getSandbox(first.id)).id).toBe(first.id);
		expect(every).not.toHaveBeenCalled();
		expect(one).toHaveBeenCalledWith(STUB_HOST_ID);
		// Several sandboxes' hosts are read together.
		const sent = { method: "CONNECT", host: "example.test", port: 443, inspected: false, bytesUp: 0, bytesDown: 0 };
		await store.egressWrites.append(
			[first, second].map(({ id }, at) => ({
				...sent,
				id: `egr_${at}`,
				accountId: org.id,
				sandboxId: id,
				at,
				decision: "allowed",
				swapped: [],
			})),
		);
		one.mockClear();
		expect((await ann.listEgress({ account: org.id })).items).toHaveLength(2);
		expect(every.mock.calls).toEqual([[{}, { id: [STUB_HOST_ID] }]]);
		expect(one).not.toHaveBeenCalled();
		// Nobody's, as a host with no record is: refused again.
		await store.hosts.delete(STUB_HOST_ID);
		expect((await failure(ann.runCommand(second.id, { command: "true" }))).message).toBe(SHARED_HOSTS_REFUSED);
	});

	it("sends a sandbox the routed backend's fallback has just made its egress before it runs, and refuses one never made", async () => {
		const stub = createStubBackend();
		let release = () => {};
		const booting = new Promise<void>((resolve) => {
			release = resolve;
		});
		let failing = false;
		const fallback: SandboxBackend = {
			...stub,
			create: async (spec) => {
				if (failing) throw new KantelError("unavailable", "The disk couldn't be made");
				await booting;
				return stub.create(spec);
			},
		};
		// An account-hosts side with no hosts: everything is the fallback's, as is the records' say of what it holds.
		const primary: SandboxBackend = {
			...createStubBackend(),
			capabilities: async () => ({ types: ["isolate", "microvm"], sizes: [], hosts: [] }),
		};
		const records: { api?: ComputeApi } = {};
		const routed = createRoutedBackend({
			primary,
			fallback,
			hostOf: async () => undefined,
			fallbackHolds: async (id) => (await records.api?.store.sandboxes.get(id))?.hostId === STUB_HOST_ID,
			holdsSnapshot: () => false,
		});
		const { api, tom } = setup(routed);
		records.api = api;

		// Its grants change while it is made: sent once it is placed, before its record says where, so it runs.
		const sandbox = await tom.createSandbox({});
		await tom.putSandboxGrants(sandbox.id, { grants: [{ action: "deny", host: "evil.example" }] });
		release();
		await api.service.idle();
		expect(await tom.getSandbox(sandbox.id)).toMatchObject({ state: "running" });
		expect((await tom.runCommand(sandbox.id, { command: "echo hi" })).stdout).toBe("hi\n");

		// One whose create failed is the fallback's no more than anyone's.
		failing = true;
		const lost = await tom.createSandbox({ wait: true });
		expect(lost.state).toBe("error");
		await expect(routed.exec(lost.id, { command: "true" })).rejects.toMatchObject({ message: NOT_HELD });
	});

	it("keeps a fork that was made when a later one in its batch fails, rather than taking it for never made", async () => {
		const stub = createStubBackend();
		// Room for one more machine: as a host's backend does, it makes a batch's targets one by one, so the first is made
		// and the second refused.
		let room = 1;
		const backend: SandboxBackend = {
			...stub,
			async fork(source, targets) {
				const out = [];
				for (const target of targets) {
					if (room-- <= 0) throw new KantelError("unavailable", "The host is full");
					out.push(...(await stub.fork(source, [target])));
				}
				return out;
			},
		};
		const { tom } = setup(backend);
		for (const live of [false, true]) {
			room = 1;
			const source = await tom.createSandbox({ type: "microvm", wait: true });
			await tom.writeFile(source.id, { path: "/home/user/kept.txt", content: "kept" });
			if (!live) await tom.stopSandbox(source.id, { wait: true });
			const { items } = await tom.forkSandbox(source.id, { count: 2, wait: true });
			const [made, refused] = await Promise.all(items.map((fork) => tom.getSandbox(fork.id)));
			// The one made is running, its disk the source's; only the other failed.
			expect(made?.state).toBe("running");
			expect((await tom.readFile(made?.id ?? "", { path: "/home/user/kept.txt" })).content).toBe("kept");
			expect(refused?.state).toBe("error");
			// Stopped and started, the one made is its own machine again, never made anew or refused as never made.
			await tom.stopSandbox(made?.id ?? "", { wait: true });
			expect((await tom.startSandbox(made?.id ?? "", { wait: true })).state).toBe("running");
			expect((await tom.readFile(made?.id ?? "", { path: "/home/user/kept.txt" })).content).toBe("kept");
		}
	});

	it("won't rotate a key that may use the shared hosts for an admin who may not", async () => {
		const { tom, ann, client } = setup(createStubBackend(), { sharedHosts: async (userId) => userId === "usr_tom" });
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "admin" })).code ?? "" });
		const scopes = ["sandboxes:read", "sandboxes:write", "exec"] as const;
		const toms = await tom.createApiKey({ account: org.id, name: "tom's", scopes: [...scopes] });
		const anns = await ann.createApiKey({ account: org.id, name: "ann's", scopes: [...scopes] });

		// Ann, an admin of the account but kept off the shared hosts, can't take Tom's key; it still works, unchanged.
		const refused = await failure(ann.rotateApiKey(toms.key.id));
		expect(refused).toMatchObject({ code: "forbidden", message: SHARED_KEY_REFUSED });
		expect((await client(toms.secret).createSandbox({ wait: true })).state).toBe("running");
		// Her own she may rotate, and it stays off them; Tom may rotate either.
		const hers = await ann.rotateApiKey(anns.key.id);
		expect((await failure(client(hers.secret).createSandbox({ wait: true }))).code).toBe("unavailable");
		expect((await tom.rotateApiKey(anns.key.id)).key.id).toBe(anns.key.id);
		const his = await tom.rotateApiKey(toms.key.id);
		expect((await client(his.secret).createSandbox({ wait: true })).state).toBe("running");
	});

	it("checks again once a sandbox is placed, so a call queued while it starts can't reach a shared host", async () => {
		// The host's reply to the first create is held until `release`, so calls queue behind the placement.
		const stub = createStubBackend();
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const backend: SandboxBackend = { ...stub, create: async (input) => held.then(() => stub.create(input)) };
		const { tom, ann } = setup(backend, { sharedHosts: async (userId) => userId === "usr_tom" });
		const org = await tom.createOrganisation({ name: "Acme" });
		await ann.joinOrganisation({ code: (await tom.createInvite(org.id, { role: "member" })).code ?? "" });

		const starting = await tom.createSandbox({ account: org.id });
		expect(starting.state).toBe("starting");
		// Ann finds it while it has no host yet, and queues calls on it; so does Tom.
		expect((await ann.listSandboxes({ account: org.id })).items.map((item) => item.id)).toEqual([starting.id]);
		const annRuns = failure(ann.runCommand(starting.id, { command: "echo hi" }));
		const annWrites = failure(ann.writeFile(starting.id, { path: "/tmp/x", content: "x" }));
		const annStops = failure(ann.stopSandbox(starting.id, {}));
		const tomRuns = tom.runCommand(starting.id, { command: "echo hi" });
		// Long enough for each to be let in (no host yet) and wait on the placement; nothing here takes a millisecond.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect((await tom.getSandbox(starting.id)).state).toBe("starting");
		release();

		// Once it is on the shared host, hers are refused there and none of them reached it; Tom's ran.
		for (const refused of await Promise.all([annRuns, annWrites, annStops])) {
			expect(refused).toMatchObject({ code: "forbidden", message: SHARED_HOSTS_REFUSED });
		}
		expect((await tomRuns).stdout).toBe("hi\n");
		const after = await tom.getSandbox(starting.id);
		expect(after.state).toBe("running");
		await expect(tom.readFile(starting.id, { path: "/tmp/x" })).rejects.toMatchObject({ code: "not_found" });
	});
});

describe("people's names", () => {
	it("shows a person whose record has their user ID for a name by their email, without them signing in again", async () => {
		// Gateways once named everyone by their user ID, and wrote it back on every sign-in.
		const store = createMemoryStore();
		const legacy = "usr_4e473b3d-2b96-4bbf-9427-98be4e40ecff";
		const api = createComputeApi({
			backend: createStubBackend(),
			store,
			authenticatePerson: async (request) => {
				const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
				return token === undefined ? undefined : PEOPLE[token];
			},
			fetch: async () => new Response(null, { status: 204 }),
		});
		opened.push(api);
		const tom = createKantelClient({
			baseUrl: BASE_URL,
			token: "tom-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const org = await tom.createOrganisation({ name: "Acme" });
		await store.accounts.put({
			id: "acc_alex",
			kind: "personal",
			name: legacy,
			defaultVisibility: "private",
			createdAt: 1,
		});
		await store.users.put({
			id: legacy,
			name: legacy,
			email: "alex@example.com",
			superAdmin: false,
			personalAccountId: "acc_alex",
			createdAt: 1,
		});
		await store.members.put({
			id: `${org.id}:${legacy}`,
			accountId: org.id,
			userId: legacy,
			role: "owner",
			joinedAt: 2,
		});
		await store.apiKeys.put({
			id: "key_alex",
			accountId: org.id,
			name: "alex's",
			prefix: "ksk_abcd",
			scopes: ["sandboxes:read"],
			createdBy: { kind: "user", id: legacy, name: legacy },
			createdAt: 3,
			secretHash: "0".repeat(64),
			ownerUserId: legacy,
		});

		const members = await tom.listMembers(org.id);
		expect(members.items.map((member) => [member.userId, member.name])).toEqual(
			expect.arrayContaining([
				["usr_tom", "Tom"],
				[legacy, "alex@example.com"],
			]),
		);
		const keys = await tom.listApiKeys({ account: org.id });
		expect(keys.items.find((key) => key.id === "key_alex")?.createdBy).toEqual({
			kind: "user",
			id: legacy,
			name: "alex@example.com",
		});
		expect((await tom.getApiKey("key_alex")).createdBy.name).toBe("alex@example.com");
		// What Tom makes says who he is, and so does what he made while his record said only his user ID.
		const sandbox = await tom.createSandbox({ account: org.id, wait: true });
		expect(sandbox.createdBy).toEqual({ kind: "user", id: "usr_tom", name: "Tom" });
		await store.sandboxes.update(sandbox.id, (current) => ({
			...current,
			createdBy: { kind: "user", id: "usr_tom", name: "usr_tom" },
		}));
		expect((await tom.getSandbox(sandbox.id)).createdBy.name).toBe("Tom");
		const listed = await tom.listSandboxes({ account: org.id });
		expect(listed.items.find((item) => item.id === sandbox.id)?.createdBy.name).toBe("Tom");
	});

	it("names a personal account made with its person's user ID as they are now", async () => {
		const store = createMemoryStore();
		const api = createComputeApi({
			backend: createStubBackend(),
			store,
			authenticatePerson: async () => PEOPLE["ann-token"],
			fetch: async () => new Response(null, { status: 204 }),
		});
		opened.push(api);
		const ann = createKantelClient({
			baseUrl: BASE_URL,
			token: "ann-token",
			fetch: (input, init) =>
				api.fetch(new Request(input, init)).then((response) => response ?? new Response(null, { status: 404 })),
		});
		const caller = await ann.getCaller();
		const personal = caller.accounts.find((account) => account.kind === "personal");
		if (personal === undefined) throw new Error("no personal account");
		await store.accounts.update(personal.id, (current) => ({ ...current, name: "usr_ann" }));
		expect((await ann.getCaller()).accounts.find((account) => account.id === personal.id)?.name).toBe("Ann");
		expect((await ann.getAccount(personal.id)).name).toBe("Ann");
	});
});
