import { KantelError } from "@kantel/contracts";
import { describe, expect, it, vi } from "vitest";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";
import { STUB_HOST_ID } from "../src/stub-backend.ts";
import { TEMPLATE_BUILD_LEASE_MS } from "../src/templates/templates.ts";
import { landLate, openAccounts } from "./accounts-fixture.ts";
import {
	type BytesOnHosts,
	D1,
	D2,
	failure,
	firstVersion,
	SETUP,
	SPEC,
	setup,
	storedTemplate,
} from "./templates-fixture.ts";

describe("invalidating the template cache", () => {
	it("never touches the account's own snapshots", async () => {
		const { api, tom, root, build, deletedSnapshots, deletedTemplateSnapshots } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const own = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.runCommand(own.id, { command: "echo mine > notes.txt" });
		await tom.takeSnapshot(own.id, {});
		await api.service.idle();
		const snapshots = await api.store.snapshots.list();
		expect(snapshots.length).toBeGreaterThan(0);

		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();

		await tom.rebuildTemplate(template.id);
		(await build(1)).release();
		await api.service.idle();
		await tom.updateTemplate(template.id, { spec: { ...SPEC, env: { APP_MODE: "two" } } });
		(await build(2)).release();
		await api.service.idle();
		await tom.deleteTemplate(template.id);
		await api.service.idle();

		expect(deletedTemplateSnapshots).toHaveLength(3);
		expect(deletedSnapshots).toEqual([]);
		expect(await api.store.snapshots.list()).toEqual(snapshots);
		expect(await api.store.templateSnapshots.list()).toEqual([]);
		expect(await api.store.templateVersions.list()).toEqual([]);
		expect((await failure(tom.getTemplate(template.id))).code).toBe("not_found");
	});
});

describe("a template snapshot's bytes", () => {
	it("are kept to delete, and deleted on a later sweep, when its host can't delete them now", async () => {
		const { api, tom, root, build, refuse, deletedTemplateSnapshots } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		const [built] = await api.store.templateSnapshots.list({ templateId: web.id });
		const api2 = await tom.createTemplate({ name: "api", spec: SPEC });
		const inFlight = await build(1);

		// Deleted while its host can't delete: the template goes, and its entry stays, `deleting`; and so does that of
		// the build in flight, whose result is thrown away when it finishes.
		refuse.deletes = true;
		await tom.deleteTemplate(web.id);
		await tom.deleteTemplate(api2.id);
		inFlight.release();
		await api.service.idle();
		expect(await api.store.templates.list()).toEqual([]);
		const kept = await api.store.templateSnapshots.list();
		expect(kept.map((entry) => entry.state)).toEqual(["deleting", "deleting"]);
		expect(kept.map((entry) => entry.ref)).toContain(built?.ref);
		await api.service.sweep();
		await api.service.idle();
		expect(await api.store.templateSnapshots.list()).toHaveLength(2);
		expect(deletedTemplateSnapshots).toEqual([]);

		// Its host back: the sweep deletes them, and their entries go with them.
		refuse.deletes = false;
		await api.service.sweep();
		await api.service.idle();
		expect(await api.store.templateSnapshots.list()).toEqual([]);
		expect([...deletedTemplateSnapshots].sort()).toEqual(kept.map((entry) => entry.ref).sort());
	});

	it("of a stale snapshot replaced while its host can't delete are kept to delete, its key not built again till then", async () => {
		const { api, tom, root, build, refuse, deletedTemplateSnapshots } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		const [first] = await api.store.templateSnapshots.list({ templateId: web.id });
		refuse.deletes = true;
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 });
		(await build(1)).release();
		await api.service.idle();
		const replaced = await api.store.templateSnapshots.get(first?.id ?? "");
		expect(replaced).toMatchObject({ state: "deleting", ref: first?.ref });
		// On the wire it is thrown away.
		expect((await tom.listTemplateSnapshots(web.id)).items.find((entry) => entry.id === first?.id)?.state).toBe(
			"discarded",
		);
		refuse.deletes = false;
		await api.service.sweep();
		await api.service.idle();
		expect(deletedTemplateSnapshots).toEqual([first?.ref]);
		expect(await api.store.templateSnapshots.get(first?.id ?? "")).toMatchObject({ state: "discarded" });
		expect((await api.store.templateSnapshots.get(first?.id ?? ""))?.ref).toBeUndefined();
	});
});

describe("a template snapshot's bytes from a build that never answered", () => {
	it("are deleted by its ID on its host when a rebuild sets it aside, kept to delete while its host can't", async () => {
		const { api, tom, root, build, refuse, deletedTemplateSnapshots } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		// Its host finishes the snapshot after the build's call has given up on it.
		(await build(0)).timeOut();
		await api.service.idle();
		const [failed] = await api.store.templateSnapshots.list({ templateId: web.id });
		expect(failed).toMatchObject({ state: "failed", hostId: STUB_HOST_ID });
		expect(failed?.ref).toBeUndefined();

		refuse.deletes = true;
		await tom.rebuildTemplate(web.id);
		(await build(1)).release();
		await api.service.idle();
		expect(await api.store.templateSnapshots.get(failed?.id ?? "")).toMatchObject({ state: "deleting" });
		await api.service.sweep();
		await api.service.idle();
		expect(await api.store.templateSnapshots.get(failed?.id ?? "")).toMatchObject({ state: "deleting" });

		refuse.deletes = false;
		await api.service.sweep();
		await api.service.idle();
		expect(deletedTemplateSnapshots).toEqual([failed?.id]);
		expect(await api.store.templateSnapshots.get(failed?.id ?? "")).toMatchObject({ state: "discarded" });
		expect((await tom.getTemplate(web.id)).build.state).toBe("ready");
	});

	it("are deleted when its template is deleted, the entry outliving the template until its host has deleted them", async () => {
		const { api, tom, build, refuse, deletedTemplateSnapshots } = setup();
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).timeOut();
		await api.service.idle();
		const [failed] = await api.store.templateSnapshots.list({ templateId: web.id });
		refuse.deletes = true;
		await tom.deleteTemplate(web.id);
		expect(await api.store.templates.list()).toEqual([]);
		expect(await api.store.templateVersions.list()).toEqual([]);
		expect(await api.store.templateSnapshots.list()).toMatchObject([{ id: failed?.id, state: "deleting" }]);

		refuse.deletes = false;
		await api.service.sweep();
		await api.service.idle();
		expect(deletedTemplateSnapshots).toEqual([failed?.id]);
		expect(await api.store.templateSnapshots.list()).toEqual([]);
	});

	it("of a build thrown away while it ran are left to it while it runs, and deleted by its ID once it fails", async () => {
		const { api, tom, build, refuse, deletedTemplateSnapshots } = setup();
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		const held = await build(0);
		await tom.deleteTemplate(web.id);
		// Its host holds the bytes while it builds them: nothing is asked of it till the build ends.
		const [entry] = await api.store.templateSnapshots.list();
		expect(entry).toMatchObject({ state: "deleting" });
		expect(entry?.buildLeaseEnds).toBe((entry?.startedAt ?? 0) + TEMPLATE_BUILD_LEASE_MS);
		expect(deletedTemplateSnapshots).toEqual([]);

		refuse.deletes = true;
		held.timeOut();
		await api.service.idle();
		expect(await api.store.templateSnapshots.list()).toMatchObject([{ id: entry?.id, state: "deleting" }]);
		expect((await api.store.templateSnapshots.get(entry?.id ?? ""))?.buildLeaseEnds).toBeUndefined();
		refuse.deletes = false;
		await api.service.sweep();
		await api.service.idle();
		expect(deletedTemplateSnapshots).toEqual([entry?.id]);
		expect(await api.store.templateSnapshots.list()).toEqual([]);
	});
});

/** Waits for `done`, polling: work another part of the service does in the background meanwhile. */
async function until(done: () => Promise<boolean>): Promise<void> {
	for (let i = 0; i < 400 && !(await done()); i++) await new Promise((resolve) => setTimeout(resolve, 5));
	if (!(await done())) throw new Error("Gave up waiting");
}

// The rule: every obsolete template snapshot's bytes stay scheduled for deletion until their host has deleted them,
// whether their template and account are still there or not. Each test ends with no bytes left on any host but the ready
// snapshots still used.
describe("an obsolete template snapshot's bytes", () => {
	it("from builds its host finished after their calls timed out are deleted by their IDs, through a rebuild and the template's deletion", async () => {
		const { api, tom, build, bytesOnHosts } = setup();
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).timeOut();
		await api.service.idle();
		const [first] = await api.store.templateSnapshots.list({ templateId: web.id });
		expect(first).toMatchObject({ state: "failed", hostId: STUB_HOST_ID });
		expect([...bytesOnHosts]).toEqual([`${STUB_HOST_ID} ${first?.id}`]);

		await tom.rebuildTemplate(web.id);
		const second = await build(1);
		expect([...bytesOnHosts]).toEqual([]);
		second.timeOut();
		await api.service.idle();
		expect([...bytesOnHosts]).toEqual([`${STUB_HOST_ID} ${second.spec.snapshotId}`]);

		await tom.deleteTemplate(web.id);
		await api.service.idle();
		expect([...bytesOnHosts]).toEqual([]);
		expect(await api.store.templateSnapshots.list()).toEqual([]);
	});

	it("from a failed build are deleted by its ID when its key is no longer wanted: a new version, or a new digest of its channel", async () => {
		const { api, tom, root, build, bytesOnHosts } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).timeOut();
		await api.service.idle();
		const [first] = await api.store.templateSnapshots.list({ templateId: web.id });
		expect(first).toMatchObject({ state: "failed" });
		expect([...bytesOnHosts]).toEqual([`${STUB_HOST_ID} ${first?.id}`]);

		// A new version: the failed v1 entry's key is no longer wanted, so its bytes go without a rebuild or a deletion.
		await tom.updateTemplate(web.id, { spec: { ...SPEC, setup: `${SETUP} && echo two >> /opt/app/marker` } });
		const second = await build(1);
		expect(second.spec.version).toBe(2);
		expect([...bytesOnHosts]).toEqual([]);
		second.timeOut();
		await api.service.idle();
		expect([...bytesOnHosts]).toEqual([`${STUB_HOST_ID} ${second.spec.snapshotId}`]);

		// A new digest of the channel it follows: the same.
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 });
		await api.service.sweep();
		(await build(2)).release();
		await api.service.idle();
		const entries = await api.store.templateSnapshots.list({ templateId: web.id });
		const ready = entries.find((entry) => entry.state === "ready");
		expect(ready?.key.baseDigest).toBe(D2);
		expect([...bytesOnHosts]).toEqual([`${STUB_HOST_ID} ${ready?.id}`]);
		expect(entries.filter((entry) => entry.state === "failed" || entry.state === "deleting")).toEqual([]);
	});

	it("answered while a retirement removes its entry are kept to delete: its record goes only while it is discarded", async () => {
		// The memory store, its entries' removal holding back while a build's answer comes in, just before it is made.
		const memory = createMemoryStore();
		let race: ((id: string) => Promise<void>) | undefined;
		const store: ComputeStore = {
			...memory,
			templateSnapshots: {
				...memory.templateSnapshots,
				deleteIf: async (id, when) => {
					const run = race;
					race = undefined;
					await run?.(id);
					return memory.templateSnapshots.deleteIf(id, when);
				},
			},
		};
		const { api, tom, build, refuse, clock, bytesOnHosts } = setup({ store });
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		const held = await build(0);
		await tom.deleteTemplate(web.id);
		expect(await memory.templates.list()).toEqual([]);
		const [entry] = await memory.templateSnapshots.list();
		expect(entry).toMatchObject({ state: "deleting" });

		// Its build outlives its lease: a sweep deletes by its ID what its host has so far (nothing), and its record is to
		// go; meanwhile the build answers, its result thrown away, and its host is gone before its bytes can be deleted.
		clock.skip += TEMPLATE_BUILD_LEASE_MS;
		race = async (id) => {
			refuse.deletes = true;
			held.release();
			await until(async () => (await memory.templateSnapshots.get(id))?.ref !== undefined);
		};
		await api.service.sweep();
		await api.service.idle();
		expect(race).toBeUndefined();
		expect(await memory.templateSnapshots.list()).toMatchObject([{ id: entry?.id, state: "deleting" }]);
		expect([...bytesOnHosts]).toEqual([`${STUB_HOST_ID} ${entry?.id}`]);

		refuse.deletes = false;
		await api.service.sweep();
		await api.service.idle();
		expect([...bytesOnHosts]).toEqual([]);
		expect(await memory.templateSnapshots.list()).toEqual([]);
	});

	it("of a build left running on its host by a gateway that restarted are deleted there when another builds its key elsewhere", async () => {
		const store = createMemoryStore();
		const bytesOnHosts: BytesOnHosts = new Set();
		const first = setup({ store, bytesOnHosts, moreHosts: ["host_b"] });
		const web = await first.tom.createTemplate({ name: "web", spec: SPEC });
		const abandoned = await first.build(0);
		expect(abandoned.spec.hostId).toBe(STUB_HOST_ID);
		// Its gateway is gone: the host finishes the snapshot, and nobody hears.
		abandoned.finishUnanswered();
		await until(async () => bytesOnHosts.size === 1);

		// A new gateway once the build's lease has lapsed, its host now host_b, and the old host unreachable for a while.
		const second = setup({ store, bytesOnHosts, moreHosts: ["host_b"] });
		second.runtimeHosts.splice(0, 1);
		second.clock.skip = TEMPLATE_BUILD_LEASE_MS;
		second.refuse.deletes = true;
		await second.api.service.sweep();
		const again = await second.build(0);
		expect(again.spec).toMatchObject({ hostId: "host_b", keyHash: abandoned.spec.keyHash });
		expect(again.spec.snapshotId).not.toBe(abandoned.spec.snapshotId);
		again.release();
		await second.api.service.idle();
		expect((await second.tom.getTemplate(web.id)).build).toMatchObject({
			state: "ready",
			ready: { id: again.spec.snapshotId, hostId: "host_b" },
		});
		// The abandoned entry keeps its ID and host, its bytes there to delete.
		expect(await store.templateSnapshots.get(abandoned.spec.snapshotId)).toMatchObject({
			state: "deleting",
			hostId: STUB_HOST_ID,
		});
		await second.api.service.sweep();
		await second.api.service.idle();
		expect(bytesOnHosts.has(`${STUB_HOST_ID} ${abandoned.spec.snapshotId}`)).toBe(true);

		// The old host back: the sweep deletes them there.
		second.refuse.deletes = false;
		await second.api.service.sweep();
		await second.api.service.idle();
		expect([...bytesOnHosts]).toEqual([`host_b ${again.spec.snapshotId}`]);
		expect(await store.templateSnapshots.get(abandoned.spec.snapshotId)).toMatchObject({ state: "discarded" });

		// The first gateway's build call ends at last: nothing of it is used, and nothing more is left.
		abandoned.fail("The gateway went away");
		await first.api.service.idle();
		expect([...bytesOnHosts]).toEqual([`host_b ${again.spec.snapshotId}`]);
		expect((await second.tom.getTemplate(web.id)).build.ready?.id).toBe(again.spec.snapshotId);
	});

	it("are kept to delete while their host is down, however they were thrown away, and deleted once it is back", async () => {
		const { api, tom, build, refuse, bytesOnHosts } = setup();
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		await tom.updateTemplate(web.id, { spec: { ...SPEC, setup: "echo two" } });
		const inFlight = await build(1);

		// Its host down: a rebuild throws away the build in flight, whose result is then rejected; the rebuild's
		// snapshot replaces the stale one; and the template is deleted, with its ready one.
		refuse.deletes = true;
		await tom.rebuildTemplate(web.id);
		inFlight.release();
		(await build(2)).release();
		await api.service.idle();
		expect((await tom.getTemplate(web.id)).build).toMatchObject({ state: "ready", ready: { version: 2 } });
		await tom.deleteTemplate(web.id);
		await api.service.sweep();
		await api.service.idle();
		expect(await api.store.templates.list()).toEqual([]);
		const kept = await api.store.templateSnapshots.list();
		expect(kept.map((entry) => entry.state)).toEqual(["deleting", "deleting", "deleting"]);
		expect(bytesOnHosts.size).toBe(3);

		refuse.deletes = false;
		await api.service.sweep();
		await api.service.idle();
		expect([...bytesOnHosts]).toEqual([]);
		expect(await api.store.templateSnapshots.list()).toEqual([]);
	});
});

describe("a build whose key is no longer wanted", () => {
	it("deferred for want of room, is thrown away, so the template is ready once its new version's is", async () => {
		const { api, tom, build, builds } = setup();
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).reject(new KantelError("exhausted", "The host has no room to build the template now"));
		await api.service.idle();
		const [deferred] = await api.store.templateSnapshots.list({ templateId: web.id });
		expect(deferred).toMatchObject({ state: "queued", version: 1 });

		await tom.updateTemplate(web.id, { spec: { ...SPEC, setup: "echo two" } });
		(await build(1)).release();
		await api.service.idle();
		expect((await tom.getTemplate(web.id)).build).toMatchObject({ state: "ready", ready: { version: 2 } });
		expect(await api.store.templateSnapshots.get(deferred?.id ?? "")).toMatchObject({ state: "discarded" });
		await api.service.sweep();
		await api.service.idle();
		expect(builds).toHaveLength(2);
	});

	it("still running, throws its result away when it finishes, its bytes deleted", async () => {
		const { api, tom, build, deletedTemplateSnapshots } = setup();
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		const old = await build(0);
		await tom.updateTemplate(web.id, { spec: { ...SPEC, setup: "echo two" } });
		const current = await build(1);
		// The old one is no longer reported building: the new version's alone is.
		expect((await tom.getTemplate(web.id)).build).toMatchObject({ state: "building", building: { version: 2 } });
		current.release();
		for (let i = 0; i < 200 && (await tom.getTemplate(web.id)).build.state !== "ready"; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		expect((await tom.getTemplate(web.id)).build).toMatchObject({ state: "ready", ready: { version: 2 } });

		old.release();
		await api.service.idle();
		const entries = await api.store.templateSnapshots.list({ templateId: web.id });
		expect(entries.map((entry) => [entry.version, entry.state])).toEqual([
			[1, "discarded"],
			[2, "ready"],
		]);
		expect(deletedTemplateSnapshots).toHaveLength(1);
		expect((await tom.getTemplate(web.id)).build).toMatchObject({ state: "ready", ready: { version: 2 } });
	});
});

describe("deleting an organisation", () => {
	it("retires its templates, their versions and cache, and builds nothing more for it", async () => {
		const { api, tom, root, build, builds, deletedSnapshots, deletedTemplateSnapshots } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const own = await tom.createSandbox({ type: "microvm", wait: true });
		await tom.takeSnapshot(own.id, {});
		await api.service.idle();
		const snapshots = await api.store.snapshots.list();

		const org = await tom.createOrganisation({ name: "Acme" });
		const web = await tom.createTemplate({ account: org.id, name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		const [built] = await api.store.templateSnapshots.list({ templateId: web.id });

		// A sandbox of it left: refused, and nothing retired.
		const left = await tom.createSandbox({ account: org.id, template: "web", wait: true });
		expect((await failure(tom.deleteOrganisation(org.id))).code).toBe("conflict");
		expect(await api.store.templates.list({ accountId: org.id })).toHaveLength(1);
		await tom.deleteSandbox(left.id);
		await api.service.idle();
		await tom.createTemplate({ account: org.id, name: "api", spec: SPEC });
		const inFlight = await build(1);

		await tom.deleteOrganisation(org.id);
		expect(await api.store.templates.list({ accountId: org.id })).toEqual([]);
		expect(await api.store.templateVersions.list()).toEqual([]);
		// The build in flight's entry is kept to delete whatever it leaves on its host, once it ends.
		expect((await api.store.templateSnapshots.list()).map((entry) => [entry.templateId, entry.state])).toEqual([
			[inFlight.spec.templateId, "deleting"],
		]);
		expect(deletedTemplateSnapshots).toEqual([built?.ref]);

		// The build in flight finishes: its result is thrown away, never published.
		inFlight.release();
		await api.service.idle();
		expect(await api.store.templateSnapshots.list()).toEqual([]);
		expect(deletedTemplateSnapshots).toHaveLength(2);

		// Neither a base publication nor a sweep builds for it.
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 });
		await api.service.sweep();
		await api.service.idle();
		expect(builds).toHaveLength(2);
		// The account's own snapshots were never touched.
		expect(deletedSnapshots).toEqual([]);
		expect(await api.store.snapshots.list()).toEqual(snapshots);
	});

	it("retires on the sweep a template its deleted account left behind", async () => {
		const { api, tom, builds } = setup();
		await tom.listSandboxes();
		const orphan = storedTemplate("tpl_orphan", "acc_gone", "web");
		await landLate(api.store, "acc_gone", () => api.store.templateWrites.insert(orphan, firstVersion(orphan)));
		await api.service.sweep();
		await api.service.idle();
		expect(await api.store.templates.get(orphan.id)).toBeUndefined();
		expect(await api.store.templateVersions.list()).toEqual([]);
		expect(builds).toEqual([]);
	});

	it("builds nothing for it once it has closed, and for every other account all the same", async () => {
		const { api, tom, builds } = setup();
		await tom.listSandboxes();
		await openAccounts(api.store, "acc_closing", "acc_open");
		for (const account of ["acc_closing", "acc_open"]) {
			const template = storedTemplate(`tpl_${account}`, account, "web");
			await api.store.templateWrites.insert(template, firstVersion(template));
		}
		// Its deletion hasn't come to its templates yet.
		await api.store.accounts.update("acc_closing", (account) => ({ ...account, closedAt: 1 }));
		await api.service.sweep();
		await vi.waitFor(() => expect(builds.map(({ spec }) => spec.accountId)).toEqual(["acc_open"]));
		expect((await api.store.templateSnapshots.list()).map(({ accountId }) => accountId)).toEqual(["acc_open"]);
		builds[0]?.release();
		await api.service.idle();
	});
});
