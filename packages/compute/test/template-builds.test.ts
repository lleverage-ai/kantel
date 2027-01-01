// Building templates' snapshots, through the HTTP API: what is built, where, again and in copies.
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import type { BackendHost, BackendSize } from "../src/backend.ts";
import { createMemoryStore, OPERATOR_POOLS } from "../src/store.ts";
import { STUB_HOST_ID } from "../src/stub-backend.ts";
import {
	TEMPLATE_BUILD_LEASE_MS,
	TEMPLATE_BUILD_RETRY_MS,
	TEMPLATE_COPY_RETRY_MS,
	TEMPLATE_IMAGE_COPIES_FEATURE,
	TEMPLATE_SYNC_FEATURE,
	templateCacheKey,
} from "../src/templates/templates.ts";
import {
	type BytesOnHosts,
	D1,
	D2,
	D3,
	digest,
	failure,
	HOST_SIZES,
	SETUP,
	SPEC,
	setup,
	sha256,
	specOf,
} from "./templates-fixture.ts";

describe("rebuilding", () => {
	it("builds a new version in the background, keeping the old snapshot stale until the new one is ready", async () => {
		const { api, tom, root, build, builds, deletedTemplateSnapshots } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		expect(template.version).toBe(1);
		expect(template.build.state).toBe("building");
		const first = await build(0);
		expect(first.spec).toMatchObject({
			templateId: template.id,
			version: 1,
			baseImage: "kantel/sandbox",
			baseDigest: D1,
			shape: { vcpus: 2, memoryMb: 4096 },
			env: { APP_MODE: "template" },
			setup: SETUP,
			hostId: STUB_HOST_ID,
		});
		first.release();
		await api.service.idle();
		const built = await tom.getTemplate(template.id);
		expect(built.build.state).toBe("ready");
		const old = built.build.ready;
		expect(old).toMatchObject({ version: 1, state: "ready", hostId: STUB_HOST_ID });
		expect(old?.builtFrom).toMatchObject({ baseDigest: D1, pinned: false, channel: "stable", kernel: "6.1.100" });
		expect(old?.builtFrom.imageDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

		// A name or description alone makes no version, and builds nothing.
		await tom.updateTemplate(template.id, { description: "The web app" });
		expect((await tom.getTemplate(template.id)).version).toBe(1);

		const updated = await tom.updateTemplate(template.id, {
			spec: { ...SPEC, setup: `${SETUP} && echo two >> /opt/app/marker` },
		});
		expect(updated.version).toBe(2);
		const second = await build(1);
		expect(second.spec.version).toBe(2);
		// While it builds, the old one is kept, stale.
		const during = await tom.getTemplate(template.id);
		expect(during.build.state).toBe("building");
		expect(during.build.ready).toMatchObject({ id: old?.id, state: "stale" });
		expect(during.build.building?.version).toBe(2);
		expect(deletedTemplateSnapshots).toEqual([]);

		second.release();
		await api.service.idle();
		const after = await tom.getTemplate(template.id);
		expect(after.build.state).toBe("ready");
		expect(after.build.ready?.version).toBe(2);
		const snapshots = await tom.listTemplateSnapshots(template.id);
		expect(snapshots.items.map((each) => [each.version, each.state])).toEqual([
			[2, "ready"],
			[1, "discarded"],
		]);
		expect(deletedTemplateSnapshots).toHaveLength(1);
		const versions = await tom.listTemplateVersions(template.id);
		expect(versions.items.map((each) => each.version)).toEqual([2, 1]);
		expect(builds).toHaveLength(2);
	});

	it("rebuilds templates following a channel on a new base digest, but not pinned ones, which say how far behind", async () => {
		const { api, tom, root, build, builds, created } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const follower = await tom.createTemplate({ name: "follows", spec: SPEC });
		const pinned = await tom.createTemplate({
			name: "pinned",
			spec: { ...SPEC, base: { image: "kantel/sandbox", digest: D1 } },
		});
		(await build(0)).release();
		(await build(1)).release();
		await api.service.idle();
		const before = (await tom.getTemplate(follower.id)).build.ready;
		const pinnedBefore = await tom.listTemplateSnapshots(pinned.id);
		expect((await tom.getTemplate(pinned.id)).build.behind).toBeUndefined();

		// Only a super-admin publishes.
		expect(
			(await failure(tom.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 }))).code,
		).toBe("forbidden");
		const channel = await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 });
		expect(channel.history.map((release) => release.digest)).toEqual([D2, D1]);
		const rebuild = await build(2);
		expect(rebuild.spec).toMatchObject({ templateId: follower.id, baseDigest: D2 });

		// While it rebuilds, creates start from the stale snapshot: only the base digest differs.
		const during = await tom.getTemplate(follower.id);
		expect(during.build.ready).toMatchObject({ id: before?.id, state: "stale" });
		const sandbox = await tom.createSandbox({ template: "follows", wait: true });
		expect(sandbox.template).toEqual({
			id: follower.id,
			name: "follows",
			version: 1,
			snapshotId: before?.id,
			start: "snapshot",
		});
		expect(specOf(created, sandbox.id).template?.snapshot).toBe(
			(await api.store.templateSnapshots.get(before?.id ?? ""))?.ref,
		);

		rebuild.release();
		await api.service.idle();
		const after = await tom.getTemplate(follower.id);
		expect(after.build).toMatchObject({ state: "ready", ready: { builtFrom: { baseDigest: D2 } } });

		// The pinned one built nothing more, and is a release behind.
		expect(builds).toHaveLength(3);
		expect(await tom.listTemplateSnapshots(pinned.id)).toEqual(pinnedBefore);
		const behind = (await tom.getTemplate(pinned.id)).build.behind;
		expect(behind).toEqual({ releases: 1, since: channel.publishedAt, latestDigest: D2 });
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D3 });
		(await build(3)).release();
		await api.service.idle();
		expect((await tom.getTemplate(pinned.id)).build.behind).toMatchObject({ releases: 2, latestDigest: D3 });
		// The patching pipeline finds what was built from a digest.
		const fromD1 = await tom.listTemplates({ baseDigest: D1 });
		expect(fromD1.items.map((each) => each.name)).toEqual(["pinned"]);
		const bases = await tom.listTemplateBases();
		expect(bases.items).toMatchObject([{ image: "kantel/sandbox", channel: "stable", digest: D3 }]);
	});

	it("rebuilds on the sweep when a host's kernel or Firecracker changes", async () => {
		const { api, tom, root, build, runtime } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();

		runtime.kernel = "6.1.120";
		await api.service.sweep();
		const kernel = await build(1);
		expect(kernel.spec.templateId).toBe(template.id);
		kernel.release();
		await api.service.idle();
		let ready = (await tom.getTemplate(template.id)).build.ready;
		expect(ready?.key).toMatchObject({ kernel: "6.1.120", firecracker: "1.10.1" });

		runtime.firecracker = "1.12.0";
		await api.service.sweep();
		(await build(2)).release();
		await api.service.idle();
		ready = (await tom.getTemplate(template.id)).build.ready;
		expect(ready?.key).toMatchObject({ kernel: "6.1.120", firecracker: "1.12.0" });
		const states = (await tom.listTemplateSnapshots(template.id)).items.map((each) => each.state);
		expect(states).toEqual(["ready", "discarded", "discarded"]);

		// Nothing changed: the sweep builds nothing.
		await api.service.sweep();
		await api.service.idle();
		expect((await tom.listTemplateSnapshots(template.id)).items).toHaveLength(3);
	});
});

describe("a template snapshot's copies", () => {
	const CPU = { vendor: "AuthenticAMD", family: 25, model: 97, featuresHash: "sha256:0123456789abcdef" };
	const CPU_TEXT = "AuthenticAMD family 25 model 97, features sha256:0123456789abcdef";
	const OTHER_CPU = { ...CPU, model: 68 };
	const RUNTIME = "firecracker=v1.17.0;kernel=6.1.102+0123456789ab;sticky=2";
	const MAP = digest("a");
	/**
	 * A pool (pool_a, sync on) of the stub's host and b, c, d and e: b like the stub, c on another CPU, d without
	 * template-sync, e without a mesh address (not in the pool's mesh). Those in `copiesImages` keep a custom image's
	 * copy to its entry's image (`template-image-copies`).
	 */
	async function pooled(copiesImages: readonly string[] = []) {
		const differs: { [hostId: string]: Partial<BackendHost> } = {
			host_c: { cpuFingerprint: "AuthenticAMD family 25 model 68, features sha256:0123456789abcdef" },
			host_d: { features: [] },
			host_e: { meshAddress: undefined },
		};
		const t = setup({
			moreHosts: ["host_b", "host_c", "host_d", "host_e"],
			hostAs: (host) => ({
				...host,
				poolId: "pool_a",
				meshAddress: `fd00:a::${host.id.slice(-1)}`,
				features: [
					...(host.features ?? []),
					TEMPLATE_SYNC_FEATURE,
					...(copiesImages.includes(host.id) ? [TEMPLATE_IMAGE_COPIES_FEATURE] : []),
				],
				cpuFingerprint: CPU_TEXT,
				runtimeFingerprints: [RUNTIME],
				...differs[host.id],
			}),
		});
		await t.api.store.pools.put({ id: "pool_a", owner: OPERATOR_POOLS, name: "a", createdAt: Date.now(), sync: true });
		await t.root.listHosts();
		for (const host of await t.api.store.hosts.list()) {
			await t.api.store.hosts.update(host.id, (current) => ({ ...current, poolId: "pool_a" }));
		}
		await t.root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		return t;
	}
	/** A host reporting the template snapshots it holds, each made on `cpu`. */
	const holds = (
		t: Awaited<ReturnType<typeof pooled>>,
		hostId: string,
		ids: readonly string[],
		cpu: typeof CPU = CPU,
	) =>
		t.api.service.recordHoldings(hostId, Date.now() + t.clock.skip, {
			objects: {
				template: ids.map((objectId) => ({
					objectId,
					versions: [{ version: "1", mapDigest: MAP, allocatedBytes: 1, pool: "pool_a", cpu, runtime: RUNTIME }],
				})),
			},
		});

	it("are asked of the pool's other hosts on its runtime once a host holds it, under its ID and the hash it was built under", async () => {
		const t = await pooled();
		const template = await t.tom.createTemplate({ name: "web", spec: SPEC });
		(await t.build(0)).release();
		await t.api.service.idle();
		const ready = (await t.tom.getTemplate(template.id)).build.ready;
		const entry = await t.api.store.templateSnapshots.get(ready?.id ?? "");
		expect(entry?.hostId).toBe(STUB_HOST_ID);
		// Not until a host holds it, mapped: none could fetch it.
		await t.api.service.sweep();
		await t.api.service.idle();
		expect(t.builds).toHaveLength(1);

		await holds(t, STUB_HOST_ID, [entry?.id ?? ""]);
		await t.api.service.sweep();
		const asked = [await t.build(1), await t.build(2)];
		expect(asked.map((held) => held.spec.hostId).sort()).toEqual(["host_b", "host_c"]);
		for (const held of asked) {
			expect(held.spec).toMatchObject({
				snapshotId: entry?.id,
				keyHash: entry?.keyHash,
				templateId: template.id,
				baseImage: "kantel/sandbox",
				baseDigest: D1,
			});
			held.release();
		}
		await t.api.service.idle();
		// Asked once: not again while their reports bring their copies, nor after.
		await t.api.service.sweep();
		await t.api.service.idle();
		expect(t.builds).toHaveLength(3);
		t.clock.skip += TEMPLATE_COPY_RETRY_MS + 1;
		await holds(t, "host_b", [entry?.id ?? ""]);
		await holds(t, "host_c", [entry?.id ?? ""], OTHER_CPU);
		await t.api.service.sweep();
		await t.api.service.idle();
		expect(t.builds).toHaveLength(3);
	});

	it("are where a create starts from the snapshot, on any host whose copy restores there, and go with it", async () => {
		const t = await pooled();
		const template = await t.tom.createTemplate({ name: "web", spec: SPEC });
		(await t.build(0)).release();
		await t.api.service.idle();
		const id = (await t.tom.getTemplate(template.id)).build.ready?.id ?? "";
		const entry = await t.api.store.templateSnapshots.get(id);
		await holds(t, STUB_HOST_ID, [id]);
		await holds(t, "host_b", [id]);
		// c built its own on its CPU, which restores there; e's copy was made on another CPU than its own.
		await holds(t, "host_c", [id], OTHER_CPU);
		await holds(t, "host_e", [id], OTHER_CPU);
		const sandbox = await t.tom.createSandbox({ template: template.id, wait: true });
		expect(sandbox.template).toMatchObject({ snapshotId: id, start: "snapshot" });
		const spec = specOf(t.created, sandbox.id);
		expect(spec.template?.snapshot).toBe(entry?.ref);
		expect(spec.template?.snapshotHosts).toEqual([STUB_HOST_ID, "host_b", "host_c"]);
		expect(spec.eligibleHosts.slice(0, 3)).toEqual([STUB_HOST_ID, "host_b", "host_c"]);
		// A retry of the create, kept on the record, boots fresh: no snapshot, nor its hosts.
		const record = await t.api.store.sandboxes.get(sandbox.id);
		expect(record?.templateBoot).not.toHaveProperty("snapshotHosts");

		// Rebuilt: the new entry replaces it, which goes with its copies' bytes and holders.
		await t.tom.rebuildTemplate(template.id);
		(await t.build(t.builds.length - 1)).release();
		await t.api.service.idle();
		expect((await t.api.store.templateSnapshots.get(id))?.state).toBe("discarded");
		expect(t.deletedTemplateSnapshots).toEqual(expect.arrayContaining([entry?.ref, id]));
		for (const hostId of ["host_b", "host_c", "host_e"]) expect(t.bytesOnHosts.has(`${hostId} ${id}`)).toBe(false);
		expect((await t.api.store.diskHolders.list()).filter((holder) => holder.objectId === id)).toEqual([]);
	});

	it("maps each host to its own runtime's snapshot when a pool spans multiple kernels", async () => {
		const OTHER_KERNEL = "6.1.158+ed01e4d3b2be";
		const OTHER_RUNTIME = `firecracker=v1.17.0;kernel=${OTHER_KERNEL};sticky=2`;
		const t = setup({
			moreHosts: ["host_b", "host_c"],
			hostRuntime: (hostId) =>
				hostId === "host_c"
					? { kernel: OTHER_KERNEL, firecracker: "v1.17.0" }
					: { kernel: "6.1.102+0123456789ab", firecracker: "v1.17.0" },
			hostAs: (host) => ({
				...host,
				poolId: "pool_a",
				meshAddress: `fd00:a::${host.id.slice(-1)}`,
				features: [...(host.features ?? []), TEMPLATE_SYNC_FEATURE],
				cpuFingerprint: CPU_TEXT,
				runtimeFingerprints: [host.id === "host_c" ? OTHER_RUNTIME : RUNTIME],
			}),
		});
		await t.api.store.pools.put({ id: "pool_a", owner: OPERATOR_POOLS, name: "a", createdAt: Date.now(), sync: true });
		await t.root.listHosts();
		for (const host of await t.api.store.hosts.list()) {
			await t.api.store.hosts.update(host.id, (current) => ({ ...current, poolId: "pool_a" }));
		}
		await t.root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });

		const template = await t.tom.createTemplate({ name: "mixed", spec: SPEC });
		const [b0, b1] = [await t.build(0), await t.build(1)];
		const oldBuild = b0.spec.hostId === "host_c" ? b1 : b0;
		const newBuild = b0.spec.hostId === "host_c" ? b0 : b1;
		// First build finishes on the old kernel; second finishes 5 s later on host_c (new kernel).
		oldBuild.release();
		while ((await t.api.store.templateSnapshots.get(oldBuild.spec.snapshotId))?.state !== "ready") {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		t.clock.skip += 5_000;
		newBuild.release();
		await t.api.service.idle();

		const allEntries = await t.api.store.templateSnapshots.list({ templateId: template.id });
		const oldEntry = allEntries.find((entry) => entry.hostId === STUB_HOST_ID);
		const newEntry = allEntries.find((entry) => entry.hostId === "host_c");
		expect(oldEntry?.state).toBe("ready");
		expect(newEntry?.state).toBe("ready");
		// host_b holds a peer-synced copy of the old-kernel snapshot.
		await holds(t, "host_b", [oldEntry?.id ?? ""]);

		const sandbox = await t.tom.createSandbox({ template: template.id, wait: true });
		const spec = specOf(t.created, sandbox.id);
		expect(spec.template?.snapshot).toBe(newEntry?.ref);
		expect(spec.template?.snapshotHosts).toEqual(["host_c", STUB_HOST_ID, "host_b"]);
		expect(spec.template?.hostSnapshots).toEqual({
			host_c: newEntry?.ref,
			[STUB_HOST_ID]: oldEntry?.ref,
			host_b: oldEntry?.ref,
		});
		// Retry boot record still strips snapshot fields including hostSnapshots.
		const record = await t.api.store.sandboxes.get(sandbox.id);
		expect(record?.templateBoot).not.toHaveProperty("hostSnapshots");

		// When a base channel rolls to D2 and runtime B still serves its stale D1 snapshot, restoring that secondary
		// snapshot updates both template.snapshotId and sandbox.image to D1 (not the primary D2 snapshot's image).
		await t.root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 });
		const [b2, b3] = [await t.build(2), await t.build(3)];
		const newKernelD2 = b2.spec.hostId === "host_c" ? b2 : b3;
		t.clock.skip += 5_000;
		newKernelD2.release();
		while ((await t.api.store.templateSnapshots.get(newKernelD2.spec.snapshotId))?.state !== "ready") {
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		// Simulate the backend choosing host_b and restoring its stale D1 snapshot (even if the snapshot record is deleted
		// before publishing, e.g. after template retirement during lost-create settlement).
		const origCreate = t.backend.create;
		t.backend.create = async (createSpec) => {
			const res = await origCreate(createSpec);
			const restoredImage = createSpec.template?.hostSnapshotImages?.host_b;
			if (oldEntry !== undefined) await t.api.store.templateSnapshots.delete(oldEntry.id);
			return {
				...res,
				hostId: "host_b",
				templateSnapshotId: oldEntry?.id,
				...(restoredImage === undefined ? {} : { templateImage: restoredImage }),
			};
		};
		const onStale = await t.tom.createSandbox({ template: template.id, wait: true });
		expect(onStale.template).toMatchObject({ snapshotId: oldEntry?.id, start: "snapshot" });
		expect(onStale.image).toBe(`kantel/sandbox@${D1}`);
		const onStaleRecord = await t.api.store.sandboxes.get(onStale.id);
		expect(onStaleRecord?.templateBoot).not.toHaveProperty("hostSnapshotImages");
		// Release the remaining D2 build so idle cleanup finishes cleanly.
		(b2.spec.hostId === "host_c" ? b3 : b2).release();
		await t.api.service.idle();
	});

	const DOCKERFILE_SPEC: computeSchema.TemplateSpec = {
		...SPEC,
		image: { kind: "dockerfile", dockerfile: "ARG KANTEL_BASE\nFROM $KANTEL_BASE\n" },
	};

	it("of a custom image's are over only its entry's image, and asked only of hosts that keep a copy to it", async () => {
		// b and c keep a copy to the entry's image; the stub's host doesn't, nor d (no template-sync), nor e (no mesh).
		const t = await pooled(["host_b", "host_c"]);
		t.customImageHosts.delete("host_c");
		const template = await t.tom.createTemplate({ name: "rg", spec: DOCKERFILE_SPEC });
		(await t.build(0)).release();
		await t.api.service.idle();
		const id = (await t.tom.getTemplate(template.id)).build.ready?.id ?? "";
		const entry = await t.api.store.templateSnapshots.get(id);
		expect(entry?.rootfsKey).toMatch(/^[0-9a-f]{64}$/);
		expect(entry?.key.imageDigest).toMatch(/^sha256:/);
		await holds(t, STUB_HOST_ID, [id]);
		await t.api.service.sweep();
		// Only b: c doesn't build custom images, and the others don't keep a copy to its image.
		const asked = await t.build(1);
		expect(asked.spec).toMatchObject({
			hostId: "host_b",
			snapshotId: id,
			// The hash it was claimed and built under, before its build named its digest.
			keyHash: entry?.claimHash,
			image: { kind: "dockerfile", scope: `${template.id}@1#0` },
			copy: { rootfsKey: entry?.rootfsKey, imageDigest: entry?.key.imageDigest },
		});
		asked.release();
		await t.api.service.idle();
		expect(t.builds).toHaveLength(2);
		expect(t.bytesOnHosts.has(`host_b ${id}`)).toBe(true);
		// The builder's own build was never a copy.
		expect(t.builds[0]?.spec.copy).toBeUndefined();
	});

	it("of a custom image's are deleted when their host says they are over another image", async () => {
		const t = await pooled(["host_b"]);
		const template = await t.tom.createTemplate({ name: "rg", spec: DOCKERFILE_SPEC });
		(await t.build(0)).release();
		await t.api.service.idle();
		const id = (await t.tom.getTemplate(template.id)).build.ready?.id ?? "";
		await holds(t, STUB_HOST_ID, [id]);
		await t.api.service.sweep();
		(await t.build(1)).releaseWith((built) => ({ ...built, imageDigest: D3 }));
		await t.api.service.idle();
		expect(t.bytesOnHosts.has(`host_b ${id}`)).toBe(false);
		expect(t.bytesOnHosts.has(`${STUB_HOST_ID} ${id}`)).toBe(true);
	});

	it("of a custom image's serve its creates while its builder can't, and it isn't built again", async () => {
		const t = await pooled(["host_b"]);
		const template = await t.tom.createTemplate({ name: "rg", spec: DOCKERFILE_SPEC });
		(await t.build(0)).release();
		await t.api.service.idle();
		const id = (await t.tom.getTemplate(template.id)).build.ready?.id ?? "";
		const entry = await t.api.store.templateSnapshots.get(id);
		await holds(t, STUB_HOST_ID, [id]);
		await t.api.service.sweep();
		(await t.build(1)).release();
		await t.api.service.idle();
		await holds(t, "host_b", [id]);

		// Both hold it: a create restores it on either, and boots it fresh only on one of them.
		const both = await t.tom.createSandbox({ template: template.id, wait: true });
		expect(both.template).toMatchObject({ snapshotId: id, start: "snapshot" });
		expect(specOf(t.created, both.id).template?.snapshotHosts).toEqual([STUB_HOST_ID, "host_b"]);
		expect(specOf(t.created, both.id).eligibleHosts).toEqual([STUB_HOST_ID, "host_b"]);
		const fresh = await t.tom.createSandbox({ template: template.id, size: "large", wait: true });
		expect(fresh.template).toMatchObject({ start: "boot" });
		expect(specOf(t.created, fresh.id).eligibleHosts).toEqual([STUB_HOST_ID, "host_b"]);
		expect(specOf(t.created, fresh.id).template).toMatchObject({
			rootfsKey: entry?.rootfsKey,
			imageDigest: entry?.key.imageDigest,
		});

		// Its builder stops building custom images: the copy on b serves the template, and the image isn't built again.
		t.customImageHosts.delete(STUB_HOST_ID);
		await t.api.service.sweep();
		await t.api.service.idle();
		expect(t.builds).toHaveLength(2);
		expect((await t.api.store.templateSnapshots.get(id))?.state).toBe("ready");
		const onCopy = await t.tom.createSandbox({ template: template.id, wait: true });
		expect(onCopy.template).toMatchObject({ snapshotId: id, start: "snapshot" });
		expect(specOf(t.created, onCopy.id).template?.snapshotHosts).toEqual(["host_b"]);
		expect(specOf(t.created, onCopy.id).eligibleHosts).toEqual(["host_b"]);
		expect(onCopy.image).toBe(`dockerfile@${entry?.key.imageDigest}`);
	});

	it("are deleted by the sweep when their entry is gone or thrown away", async () => {
		const t = await pooled();
		t.bytesOnHosts.add("host_b tsn_000000000000000000000000_9");
		await holds(t, "host_b", ["tsn_000000000000000000000000_9"]);
		expect(await t.api.store.diskHolders.list()).toHaveLength(1);
		await t.api.service.sweep();
		await t.api.service.idle();
		expect(t.deletedTemplateSnapshots).toContain("tsn_000000000000000000000000_9");
		expect(t.bytesOnHosts.size).toBe(0);
		expect(await t.api.store.diskHolders.list()).toEqual([]);
	});
});

describe("a template's custom image", () => {
	const DOCKERFILE = "ARG KANTEL_BASE\nFROM $KANTEL_BASE\nRUN apt-get install -y ripgrep\n";
	const dockerfileSpec = (dockerfile = DOCKERFILE): computeSchema.TemplateSpec => ({
		...SPEC,
		image: { kind: "dockerfile", dockerfile },
	});

	it("is built from a Dockerfile, its key covering the Dockerfile and then the digest its build made", async () => {
		const { api, tom, build, builds, created } = setup();
		const template = await tom.createTemplate({ name: "rg", spec: dockerfileSpec() });
		expect(template.spec.image).toEqual({ kind: "dockerfile", dockerfile: DOCKERFILE });
		const held = await build(0);
		// The build is given the Dockerfile, scoped to the template's version and rebuild, beside its grants: the host
		// builds it in a build microVM.
		expect(held.spec.image).toEqual({ kind: "dockerfile", dockerfile: DOCKERFILE, scope: `${template.id}@1#0` });
		const claimed = (await api.store.templateSnapshots.list({ templateId: template.id }))[0];
		const source = `dockerfile:sha256:${await sha256(DOCKERFILE)}`;
		expect(claimed?.key).toMatchObject({ source });
		expect(claimed?.key.imageDigest).toBeUndefined();
		held.release();
		await api.service.idle();

		const ready = (await tom.getTemplate(template.id)).build.ready;
		expect(ready?.state).toBe("ready");
		expect(ready?.builtFrom).toMatchObject({
			source: "dockerfile",
			dockerfileDigest: `sha256:${await sha256(DOCKERFILE)}`,
		});
		const digestBuilt = ready?.builtFrom.imageDigest;
		expect(digestBuilt).toMatch(/^sha256:[0-9a-f]{64}$/);
		// Its key has the built digest now, and its hash covers it.
		expect(ready?.key).toMatchObject({ source, imageDigest: digestBuilt });
		expect(ready?.keyHash).toBe((await templateCacheKey(ready?.key as computeSchema.TemplateCacheKey)).keyHash);
		expect(ready?.keyHash).not.toBe(claimed?.keyHash);
		// A reconcile wants it still: nothing is built again.
		await api.service.sweep();
		await api.service.idle();
		expect(builds).toHaveLength(1);

		// A create starts from its snapshot, told the image and its root filesystem, and records the digest it boots.
		const sandbox = await tom.createSandbox({ template: "rg", wait: true });
		const boot = specOf(created, sandbox.id).template;
		expect(boot).toMatchObject({
			image: { kind: "dockerfile", dockerfile: DOCKERFILE, scope: `${template.id}@1#0` },
			imageDigest: digestBuilt,
			snapshot: expect.any(String),
		});
		expect(boot?.rootfsKey).toMatch(/^[0-9a-f]{64}$/);
		expect(sandbox.image).toBe(`dockerfile@${digestBuilt}`);
		expect(sandbox.template).toMatchObject({ start: "snapshot", snapshotId: ready?.id });
	});

	it("is an image reference, a pinned one's digest in its key from the start and checked against the build", async () => {
		const { api, tom, build } = setup();
		const tagged = await tom.createTemplate({
			name: "py",
			spec: { ...SPEC, image: { kind: "image", ref: "python:3.13-slim" } },
		});
		const first = await build(0);
		expect(first.spec.image).toEqual({ kind: "image", ref: "python:3.13-slim", scope: `${tagged.id}@1#0` });
		first.release();
		await api.service.idle();
		const ready = (await tom.getTemplate(tagged.id)).build.ready;
		expect(ready?.builtFrom).toMatchObject({ source: "image", imageRef: "python:3.13-slim" });
		expect(ready?.key).toMatchObject({ source: "image:python:3.13-slim", imageDigest: ready?.builtFrom.imageDigest });

		const ref = `ghcr.io/acme/ci@${D1}`;
		const pinned = await tom.createTemplate({ name: "ci", spec: { ...SPEC, image: { kind: "image", ref } } });
		const claimed = (await api.store.templateSnapshots.list({ templateId: pinned.id }))[0];
		expect(claimed?.key).toMatchObject({ source: `image:${ref}`, imageDigest: D1 });
		(await build(1)).release();
		await api.service.idle();
		expect((await tom.getTemplate(pinned.id)).build.ready?.key.imageDigest).toBe(D1);

		// A host answering another digest than the reference pins: the build failed, and nothing is used.
		const wrong = await tom.createTemplate({
			name: "ci-two",
			spec: { ...SPEC, image: { kind: "image", ref: `ghcr.io/acme/ci@${D2}` } },
		});
		(await build(2)).releaseWith((built) => ({ ...built, imageDigest: D3 }));
		await api.service.idle();
		const failed = await tom.getTemplate(wrong.id);
		expect(failed.build.state).toBe("failed");
		expect(failed.build.error).toContain(D3);
		// A host that doesn't name the image it built (one from before custom images) fails it too.
		const unnamed = await tom.createTemplate({ name: "old", spec: dockerfileSpec("FROM alpine\n") });
		(await build(3)).releaseWith(({ rootfsKey: _none, ...built }) => built);
		await api.service.idle();
		expect((await tom.getTemplate(unnamed.id)).build.state).toBe("failed");
	});

	it("is built and booted only on hosts that build custom images", async () => {
		const { api, tom, build, builds, customImageHosts, created, releaseAll } = setup({ moreHosts: ["hst_two"] });
		customImageHosts.clear();
		const template = await tom.createTemplate({ name: "rg", spec: dockerfileSpec() });
		await api.service.idle();
		expect(builds).toHaveLength(0);
		expect((await tom.getTemplate(template.id)).build.state).toBe("none");
		const refusal = await failure(tom.createSandbox({ template: "rg" }));
		expect(refusal.code).toBe("not_supported");
		expect(refusal.message).toContain("templateBuilder");
		expect(refusal.reason).toBe("no_host_for_template");

		// One host switches its builder on: it alone builds it.
		customImageHosts.add("hst_two");
		await api.service.sweep();
		const held = await build(0);
		expect(held.spec.hostId).toBe("hst_two");
		// Until a build is ready, no host holds the image: a create waits for it, which is no placement's refusal.
		const building = await failure(tom.createSandbox({ template: "rg" }));
		expect([building.code, building.reason]).toEqual(["unavailable", undefined]);
		held.release();
		await releaseAll(() => api.service.idle());
		expect(builds).toHaveLength(1);
		const sandbox = await tom.createSandbox({ template: "rg", wait: true });
		expect(specOf(created, sandbox.id).eligibleHosts).toEqual(["hst_two"]);
	});

	it("is built again on an eligible host when the host holding it can't serve it, the old entry kept for its bytes", async () => {
		const { api, tom, build, builds, customImageHosts, created, bytesOnHosts } = setup({ moreHosts: ["hst_two"] });
		const template = await tom.createTemplate({ name: "rg", spec: dockerfileSpec() });
		const first = await build(0);
		expect(first.spec.hostId).toBe(STUB_HOST_ID);
		first.release();
		await api.service.idle();
		const held = (await tom.getTemplate(template.id)).build.ready;
		expect(held).toMatchObject({ state: "ready", hostId: STUB_HOST_ID });
		// A Kantel-base template on the same host is kept as it is when its host goes: a create boots its base elsewhere.
		const plain = await tom.createTemplate({ name: "plain", spec: SPEC });
		(await build(1)).release();
		await api.service.idle();

		// Its host stops building custom images (its builder switched off): another host with the same runtime builds
		// the image again, as a new attempt, while the old entry keeps its ID and host.
		customImageHosts.delete(STUB_HOST_ID);
		await api.service.sweep();
		const again = await build(2);
		expect(again.spec).toMatchObject({ hostId: "hst_two", templateId: template.id });
		expect(again.spec.snapshotId).not.toBe(held?.id);
		expect(await api.store.templateSnapshots.get(held?.id ?? "")).toMatchObject({
			state: "stale",
			hostId: STUB_HOST_ID,
		});
		// Nothing serves it meanwhile: the old host can't, and the new one hasn't the image yet. Held only where it may
		// not go, its host is the reason.
		const elsewhere = await failure(tom.createSandbox({ template: "rg" }));
		expect([elsewhere.code, elsewhere.reason]).toEqual(["unavailable", "host_unavailable"]);
		again.release();
		await api.service.idle();
		await api.service.sweep();
		await api.service.idle();
		expect((await tom.getTemplate(template.id)).build.ready).toMatchObject({
			id: again.spec.snapshotId,
			hostId: "hst_two",
		});
		// The replaced entry's bytes are deleted on its own host, by its own ID.
		expect(bytesOnHosts.has(`${STUB_HOST_ID} ${held?.id}`)).toBe(false);
		expect(bytesOnHosts.has(`hst_two ${again.spec.snapshotId}`)).toBe(true);
		const sandbox = await tom.createSandbox({ template: "rg", wait: true });
		expect(specOf(created, sandbox.id).eligibleHosts).toEqual(["hst_two"]);
		// The Kantel-base template was never built again.
		expect(builds.filter((each) => each.spec.templateId === plain.id)).toHaveLength(1);
		expect(builds).toHaveLength(3);
	});

	it("is booted again, on a retry of a failed create, only on a host holding its image", async () => {
		const { api, tom, build, refuse, created } = setup({ moreHosts: ["hst_two"] });
		const template = await tom.createTemplate({ name: "rg", spec: dockerfileSpec() });
		(await build(0)).release();
		await api.service.idle();
		const holder = (await tom.getTemplate(template.id)).build.ready?.hostId;
		expect(holder).toBe(STUB_HOST_ID);
		refuse.creates = true;
		const failed = await tom.createSandbox({ template: "rg", wait: true });
		expect(failed.state).toBe("error");
		refuse.creates = false;
		expect((await api.store.sandboxes.get(failed.id))?.templateBoot?.holders).toEqual([STUB_HOST_ID]);
		// Its template edited and deleted meanwhile: the retry boots the same image, on the host holding it alone.
		await tom.deleteTemplate(template.id);
		await api.service.idle();
		await tom.recoverSandbox(failed.id);
		await api.service.idle();
		const retried = created.filter((spec) => spec.sandboxId === failed.id);
		expect(retried).toHaveLength(2);
		expect(retried[1]?.eligibleHosts).toEqual([STUB_HOST_ID]);
		expect(retried[1]?.template).not.toHaveProperty("holders");
		expect(retried[1]?.template?.rootfsKey).toBe(retried[0]?.template?.rootfsKey);
		expect((await tom.getSandbox(failed.id)).state).toBe("running");
	});

	it("is built again for a base release only when it is a Dockerfile, which builds on the base", async () => {
		const { api, tom, root, build, builds, releaseAll } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const py = await tom.createTemplate({
			name: "py",
			spec: { ...SPEC, image: { kind: "image", ref: "python:3.13-slim" } },
		});
		const rg = await tom.createTemplate({ name: "rg", spec: dockerfileSpec() });
		await releaseAll(() => api.service.idle());
		const before = (await tom.getTemplate(py.id)).build.ready;
		expect(builds).toHaveLength(2);

		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 });
		await api.service.sweep();
		const again = await build(2);
		expect(again.spec).toMatchObject({ templateId: rg.id, baseDigest: D2 });
		await releaseAll(() => api.service.idle());
		// The image reference's key, and its pulled image, are as they were: nothing pulled it again.
		expect(builds.filter((each) => each.spec.templateId === py.id)).toHaveLength(1);
		const after = (await tom.getTemplate(py.id)).build;
		expect(after).toMatchObject({ state: "ready", ready: { id: before?.id, keyHash: before?.keyHash } });
	});

	it("is never reclaimed by another gateway while its build may still run, and is once its lease has lapsed", async () => {
		const store = createMemoryStore();
		const bytesOnHosts: BytesOnHosts = new Set();
		const first = setup({ store, bytesOnHosts });
		const template = await first.tom.createTemplate({ name: "rg", spec: dockerfileSpec() });
		const running = await first.build(0);
		const id = running.spec.snapshotId;

		// Another gateway sweeps at the last moment the hosts service still waits for a custom image's build
		// (TEMPLATE_IMAGE_BUILD_TIMEOUT_MS, 100 minutes): the build is left alone.
		const second = setup({ store, bytesOnHosts });
		second.clock.skip = 100 * 60_000;
		await second.api.service.sweep();
		await second.api.service.idle();
		expect(second.builds).toHaveLength(0);
		expect(await store.templateSnapshots.get(id)).toMatchObject({ state: "building" });

		// Its lease lapsed (its gateway taken to have died with it): another attempt, with a new ID, replaces it, and the
		// abandoned one is thrown away with its ID and host kept for its bytes.
		second.clock.skip = TEMPLATE_BUILD_LEASE_MS;
		await second.api.service.sweep();
		const again = await second.build(0);
		expect(again.spec.snapshotId).not.toBe(id);
		const abandoned = await store.templateSnapshots.get(id);
		expect(abandoned).toMatchObject({ hostId: STUB_HOST_ID });
		expect(["deleting", "discarded"]).toContain(abandoned?.state);
		again.release();
		await second.api.service.idle();
		// The first gateway's build answers at last: its result isn't used.
		running.release();
		await first.api.service.idle();
		expect((await second.tom.getTemplate(template.id)).build.ready?.id).toBe(again.spec.snapshotId);
	});

	it("boots fresh, at another shape, only on a host holding the image, from its root filesystem", async () => {
		const { api, tom, build, created } = setup();
		await tom.createTemplate({ name: "rg", spec: dockerfileSpec() });
		(await build(0)).release();
		await api.service.idle();
		const [entry] = await api.store.templateSnapshots.list();
		const sandbox = await tom.createSandbox({ template: "rg", resources: { vcpus: 1, memoryMb: 2048 }, wait: true });
		const spec = specOf(created, sandbox.id);
		expect(spec.template?.snapshot).toBeUndefined();
		expect(spec.template).toMatchObject({
			rootfsKey: entry?.rootfsKey,
			imageDigest: entry?.key.imageDigest,
			setup: SETUP,
		});
		expect(spec.eligibleHosts).toEqual([entry?.hostId]);
		expect(sandbox.template?.start).toBe("boot");
		expect(sandbox.image).toBe(`dockerfile@${entry?.key.imageDigest}`);
	});

	it("is built again for a new Dockerfile and on a rebuild, which re-resolves a tag, never touching user snapshots", async () => {
		const { api, tom, build, builds, deletedSnapshots, releaseAll } = setup();
		const template = await tom.createTemplate({ name: "rg", spec: dockerfileSpec() });
		(await build(0)).release();
		await api.service.idle();
		const sandbox = await tom.createSandbox({ template: "rg", wait: true });
		const snapshot = await tom.takeSnapshot(sandbox.id, {});
		const first = (await tom.getTemplate(template.id)).build.ready;

		const changed = `${DOCKERFILE}RUN apt-get install -y jq\n`;
		await tom.updateTemplate(template.id, { spec: dockerfileSpec(changed) });
		const second = await build(1);
		expect(second.spec.image).toEqual({ kind: "dockerfile", dockerfile: changed, scope: `${template.id}@2#0` });
		// The old one is kept, stale, until the new one is ready.
		expect((await tom.getTemplate(template.id)).build.ready).toMatchObject({ id: first?.id, state: "stale" });
		second.release();
		await api.service.idle();
		const secondReady = (await tom.getTemplate(template.id)).build.ready;
		expect(secondReady?.key.source).toBe(`dockerfile:sha256:${await sha256(changed)}`);
		expect(secondReady?.key.imageDigest).not.toBe(first?.key.imageDigest);

		// A rebuild builds the image again, in its own scope: a tag moved since resolves again.
		await tom.rebuildTemplate(template.id);
		const third = await build(2);
		expect(third.spec.image).toMatchObject({ scope: `${template.id}@2#1` });
		await releaseAll(() => api.service.idle());
		expect(builds).toHaveLength(3);
		expect(deletedSnapshots).toEqual([]);
		expect((await api.store.snapshots.get(snapshot.id))?.id).toBe(snapshot.id);
	});
});

describe("rebuilding on request", () => {
	it("keeps the ready snapshot usable, stale, until the rebuild's is ready, and after a rebuild that failed", async () => {
		const { api, tom, root, build, builds, deletedTemplateSnapshots } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		const ready = (await tom.getTemplate(template.id)).build.ready;
		const ref = (await api.store.templateSnapshots.get(ready?.id ?? ""))?.ref;

		await tom.rebuildTemplate(template.id);
		const failing = await build(1);
		const during = await tom.getTemplate(template.id);
		expect(during.build).toMatchObject({ state: "building", ready: { id: ready?.id, state: "stale" } });
		expect(deletedTemplateSnapshots).toEqual([]);
		const whileBuilding = await tom.createSandbox({ template: "web", wait: true });
		expect(whileBuilding.template).toMatchObject({ start: "snapshot", snapshotId: ready?.id });

		// The rebuild fails: the old snapshot goes on serving creates, through sweeps too.
		failing.fail("The registry was down");
		await api.service.idle();
		await api.service.sweep();
		await api.service.idle();
		const failed = await tom.getTemplate(template.id);
		expect(failed.build).toMatchObject({ state: "failed", ready: { id: ready?.id, state: "stale" } });
		expect(deletedTemplateSnapshots).toEqual([]);
		expect((await tom.createSandbox({ template: "web", wait: true })).template?.snapshotId).toBe(ready?.id);

		// A rebuild that succeeds replaces it, and only then is it thrown away. The failed build is thrown away at once,
		// whatever it may have left on its host deleted by its ID.
		await tom.rebuildTemplate(template.id);
		const succeeding = await build(2);
		expect(deletedTemplateSnapshots).toEqual([failing.spec.snapshotId]);
		succeeding.release();
		await api.service.idle();
		const after = await tom.getTemplate(template.id);
		expect(after.build.state).toBe("ready");
		expect(after.build.ready?.id).not.toBe(ready?.id);
		expect(deletedTemplateSnapshots).toEqual([failing.spec.snapshotId, ref]);
		expect((await api.store.templateSnapshots.get(ready?.id ?? ""))?.state).toBe("discarded");
		expect(builds).toHaveLength(3);
	});
});

describe("a template snapshot's host with no room", () => {
	it("has the create boot the template fresh elsewhere, recorded as a fresh boot", async () => {
		const { api, tom, build, refuse, created } = setup({ moreHosts: ["host_b"] });
		await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		refuse.snapshotHost = true;
		const sandbox = await tom.createSandbox({ template: "web", wait: true });
		expect(sandbox.state).toBe("running");
		expect(sandbox.template?.start).toBe("boot");
		expect(sandbox.template?.snapshotId).toBeUndefined();
		// Asked with the snapshot, and every host it may use, for the fresh boot.
		const spec = specOf(created, sandbox.id);
		expect(spec.template?.snapshot).toBeDefined();
		expect([...spec.eligibleHosts].sort()).toEqual([STUB_HOST_ID, "host_b"].sort());
	});
});

describe("a template's build host", () => {
	it("is built once in each pool it is used in, on hosts of one runtime, and each pool's sandboxes start from its own", async () => {
		const { api, tom, root, build, builds, releaseAll, created } = setup({ moreHosts: ["host_ci", "host_ci_2"] });
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		for (const hostId of ["host_ci", "host_ci_2"]) {
			await root.updateHost(hostId, { draining: true });
			await root.updateHost(hostId, { pool: ci.id });
			await root.updateHost(hostId, { draining: false });
		}
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		await Promise.all([build(0), build(1)]);
		await releaseAll(() => api.service.idle());
		// One build in each pool, the default's on the stub's host and ci's on one of its two: never one for both, nor
		// one for each host.
		expect(builds).toHaveLength(2);
		const hosts = builds.map((held) => held.spec.hostId);
		expect(hosts).toContain(STUB_HOST_ID);
		expect(hosts.filter((hostId) => hostId !== STUB_HOST_ID)).toHaveLength(1);
		const entries = await api.store.templateSnapshots.list({ templateId: web.id });
		expect(entries.map((entry) => entry.state)).toEqual(["ready", "ready"]);
		expect(new Set(entries.map((entry) => entry.key.poolId))).toEqual(new Set(["pool_operator", ci.id]));
		// Reconciled again on the sweep: nothing more is wanted.
		await api.service.sweep();
		await releaseAll(() => api.service.idle());
		expect(builds).toHaveLength(2);
		// A sandbox in ci starts from ci's build, on its host.
		const inCi = entries.find((entry) => entry.key.poolId === ci.id);
		const sandbox = await tom.createSandbox({ template: web.id, pool: "ci", wait: true });
		expect(sandbox.template).toMatchObject({ snapshotId: inCi?.id, start: "snapshot" });
		expect(specOf(created, sandbox.id).template?.snapshot).toBe(inCi?.ref);
	});

	it("isn't served by a host moved to another pool since it was built there, its new pool's build not ready yet", async () => {
		const { api, tom, root, build, releaseAll } = setup();
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		await tom.createTemplate({
			name: "rg",
			spec: { ...SPEC, image: { kind: "dockerfile", dockerfile: "ARG KANTEL_BASE\nFROM $KANTEL_BASE\n" } },
		});
		await Promise.all([build(0), build(1)]);
		await releaseAll(() => api.service.idle());
		expect((await tom.getTemplate(web.id)).build.state).toBe("ready");
		// The stub's host, which holds both builds, is moved (drained, empty) to ci.
		const ci = await root.createPool({ name: "ci" });
		await root.listHosts();
		await root.updateHost(STUB_HOST_ID, { draining: true });
		await root.updateHost(STUB_HOST_ID, { pool: ci.id });
		await root.updateHost(STUB_HOST_ID, { draining: false });
		// ci's own builds are asked for, and held.
		await api.service.sweep();
		await Promise.all([build(2), build(3)]);
		// Meanwhile the default pool's builds serve nothing in ci: a Kantel base boots fresh, a custom image waits.
		const fresh = await tom.createSandbox({ template: "web", pool: "ci", wait: true });
		expect(fresh.template).toMatchObject({ start: "boot" });
		expect(fresh.template?.snapshotId).toBeUndefined();
		const waiting = await failure(tom.createSandbox({ template: "rg", pool: "ci" }));
		expect(waiting.code).toBe("unavailable");
		await releaseAll(() => api.service.idle());
		const built = await tom.createSandbox({ template: "web", pool: "ci", wait: true });
		expect(built.template).toMatchObject({ start: "snapshot" });
		const ready = await api.store.templateSnapshots.get(built.template?.snapshotId ?? "");
		expect(ready?.key.poolId).toBe(ci.id);
	});

	it("is one that can make its shape, of each runtime, not merely the first host with that runtime", async () => {
		const { api, tom, build, hostSizes, runtimeHosts } = setup({ sizes: HOST_SIZES, moreHosts: ["host_small"] });
		// The small host comes first, and makes only `small`, not the template's 2 vCPUs and 4096 MB.
		runtimeHosts.reverse();
		hostSizes.set("host_small", [HOST_SIZES[0] as BackendSize]);
		const web = await tom.createTemplate({ name: "web", spec: SPEC });
		const held = await build(0);
		expect(held.spec.hostId).toBe(STUB_HOST_ID);
		held.release();
		await api.service.idle();
		expect((await tom.getTemplate(web.id)).build.state).toBe("ready");
		// No host can make it: nothing is built.
		hostSizes.set(STUB_HOST_ID, [HOST_SIZES[0] as BackendSize]);
		await tom.updateTemplate(web.id, { spec: { ...SPEC, setup: "true" } });
		await api.service.idle();
		expect((await api.store.templateSnapshots.list()).filter((entry) => entry.version === 2)).toEqual([]);
	});
});

describe("a build its host has no room for", () => {
	it("stays queued, and is tried again once a while has passed", async () => {
		const { api, tom, root, build, builds, clock } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).reject(new KantelError("exhausted", "The host has no room to build the template now"));
		await api.service.idle();
		const waiting = await tom.getTemplate(template.id);
		expect(waiting.build.state).toBe("building");
		expect(waiting.build.error).toBeUndefined();
		// Not straight away: the host needs time to make room.
		await api.service.sweep();
		await api.service.idle();
		expect(builds).toHaveLength(1);

		clock.skip += TEMPLATE_BUILD_RETRY_MS;
		await api.service.sweep();
		(await build(1)).release();
		await api.service.idle();
		expect((await tom.getTemplate(template.id)).build.state).toBe("ready");
	});
});
