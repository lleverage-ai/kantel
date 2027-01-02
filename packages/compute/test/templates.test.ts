// Templates and their snapshot cache, through the HTTP API with the SDK: the cache key, rebuilding in the background on a
// new version, a new base digest or a host's new runtime (a pinned base reporting how far behind it is instead), a create
// starting from the newest ready snapshot or booting fresh, invalidation never touching the account's own snapshots, a
// template's image being Kantel's base on a channel or digest the deployment published, and the switch off. Builds are
// gated, so each test decides when one finishes.
import type { computeSchema } from "@kantel/api";
import { KantelApiError } from "@kantel/api/sdk";
import type { SqlDriver, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase, type TestDatabaseKind, testDatabaseKinds } from "@kantel/sql/testing";
import { describe, expect, it } from "vitest";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import {
	type ComputeStore,
	createMemoryStore,
	type StoredTemplate,
	type TemplateChange,
	UniqueViolation,
} from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { templateCacheKey } from "../src/templates/templates.ts";
import { openAccounts } from "./accounts-fixture.ts";
import { INDEX } from "./base-index-fixture.ts";
import {
	cleanups,
	D1,
	D2,
	D3,
	failure,
	firstVersion,
	HOST_SIZES,
	SETUP,
	SPEC,
	setup,
	specOf,
	storedTemplate,
} from "./templates-fixture.ts";

describe("templateCacheKey", () => {
	const parts: computeSchema.TemplateCacheKey = {
		templateVersion: "tpl_one@1",
		baseDigest: D1,
		kernel: "6.1.100",
		firecracker: "1.10.1",
		vcpus: 2,
		memoryMb: 4096,
	};

	it("hashes the same parts the same, whatever order they come in", async () => {
		const { key, keyHash } = await templateCacheKey(parts);
		expect(keyHash).toMatch(/^[0-9a-f]{64}$/);
		expect(key).toEqual(parts);
		const reordered = await templateCacheKey({
			memoryMb: 4096,
			vcpus: 2,
			firecracker: "1.10.1",
			kernel: "6.1.100",
			baseDigest: D1,
			templateVersion: "tpl_one@1",
		});
		expect(reordered.keyHash).toBe(keyHash);
		expect(Object.keys(reordered.key)).toEqual([
			"templateVersion",
			"baseDigest",
			"kernel",
			"firecracker",
			"vcpus",
			"memoryMb",
		]);
	});

	it("changes with each of its six parts, and its pool", async () => {
		const { keyHash } = await templateCacheKey(parts);
		const changed: computeSchema.TemplateCacheKey[] = [
			{ ...parts, templateVersion: "tpl_one@2" },
			{ ...parts, baseDigest: D2 },
			{ ...parts, kernel: "6.1.101" },
			{ ...parts, firecracker: "1.11.0" },
			{ ...parts, vcpus: 4 },
			{ ...parts, memoryMb: 8192 },
			{ ...parts, poolId: "pool_ci" },
		];
		const hashes = await Promise.all(changed.map(async (each) => (await templateCacheKey(each)).keyHash));
		for (const hash of hashes) expect(hash).not.toBe(keyHash);
		expect(new Set(hashes).size).toBe(hashes.length);
	});
});

describe("retrying with an Idempotency-Key", () => {
	it("creates a template and rebuilds it once for one key, and refuses the key for another request", async () => {
		const { api, tom, root, build, builds } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const body = { name: "web", spec: SPEC };
		const made = await tom.createTemplate(body, { idempotencyKey: "tpl-1" });
		// Without the key the retry would be `conflict` on its name.
		expect((await tom.createTemplate(body, { idempotencyKey: "tpl-1" })).id).toBe(made.id);
		expect((await tom.listTemplates()).items.filter((item) => item.name === "web")).toHaveLength(1);
		await expect(tom.createTemplate({ ...body, name: "other" }, { idempotencyKey: "tpl-1" })).rejects.toMatchObject({
			code: "refused",
		});

		(await build(0)).release();
		await api.service.idle();
		const rebuilt = await tom.rebuildTemplate(made.id, { idempotencyKey: "rebuild-1" });
		(await build(1)).release();
		await api.service.idle();
		// A second rebuild would set the first one's build aside and start another.
		expect(await tom.rebuildTemplate(made.id, { idempotencyKey: "rebuild-1" })).toEqual(rebuilt);
		await api.service.idle();
		expect(builds).toHaveLength(2);
		expect((await tom.getTemplate(made.id)).build.state).toBe("ready");
	});
});

describe("creating from a template", () => {
	it("keeps what a template snapshot was made on where its host says, and never answers it", async () => {
		const { api, tom, root, build } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		const cpu = { vendor: "AuthenticAMD", family: 25, model: 97, featuresHash: "sha256:0123456789abcdef" };
		const runtime = "firecracker=v1.17.0;kernel=6.1.102+0123456789ab;sticky=4";
		(await build(0)).releaseWith((built) => ({ ...built, cpu, runtime }));
		await api.service.idle();
		const ready = (await tom.getTemplate(template.id)).build.ready;
		expect(await api.store.templateSnapshots.get(ready?.id ?? "")).toMatchObject({ state: "ready", cpu, runtime });
		const listed = (await tom.listTemplateSnapshots(template.id)).items[0];
		expect(listed).not.toHaveProperty("cpu");
		expect(listed).not.toHaveProperty("runtime");
	});

	it("starts from the newest ready snapshot, on its host", async () => {
		const { api, tom, root, build, created } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({
			name: "web",
			spec: {
				...SPEC,
				network: { grants: [{ action: "allow", host: "registry.npmjs.org" }] },
			},
		});
		(await build(0)).release();
		await api.service.idle();
		const ready = (await tom.getTemplate(template.id)).build.ready;
		const stored = await api.store.templateSnapshots.get(ready?.id ?? "");

		const sandbox = await tom.createSandbox({ template: template.id, env: { OWN: "yes" }, wait: true });
		// Its template's own 2 vCPUs and 4096 MB, which no size has.
		expect(sandbox).toMatchObject({ type: "microvm", state: "running", resources: { vcpus: 2, memoryMb: 4096 } });
		expect(sandbox.size).toBeUndefined();
		expect(sandbox.template).toEqual({
			id: template.id,
			name: "web",
			version: 1,
			snapshotId: ready?.id,
			start: "snapshot",
		});
		expect(sandbox.grants).toMatchObject([{ action: "allow", host: "registry.npmjs.org" }]);
		const spec = specOf(created, sandbox.id);
		expect(spec.template).toMatchObject({ snapshot: stored?.ref, baseImage: "kantel/sandbox", baseDigest: D1 });
		expect(spec.eligibleHosts).toEqual([STUB_HOST_ID]);
		expect(spec.env).toMatchObject({ APP_MODE: "template", OWN: "yes" });
		// What the setup left is there: the machine started from the snapshot.
		const marker = await tom.runCommand(sandbox.id, { command: "cat /opt/app/marker" });
		expect(marker.stdout).toBe("ready\n");
		expect((await tom.getTemplate(template.id)).sandboxCount).toBe(1);
	});

	it("boots fresh, running the setup itself, while the snapshot builds or after its build failed", async () => {
		const { api, tom, root, build, created } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		const held = await build(0);

		const building = await tom.createSandbox({ template: "web", wait: true });
		expect(building.template).toEqual({ id: template.id, name: "web", version: 1, start: "boot" });
		expect(specOf(created, building.id).template?.snapshot).toBeUndefined();
		expect(specOf(created, building.id).template?.setup).toBe(SETUP);
		expect((await tom.runCommand(building.id, { command: "cat /opt/app/marker" })).stdout).toBe("ready\n");

		held.fail("The image didn't build: no such package jq");
		await api.service.idle();
		const failed = await tom.getTemplate(template.id);
		expect(failed.build.state).toBe("failed");
		expect(failed.build.error).toContain("no such package");
		const afterFailure = await tom.createSandbox({ template: "web", wait: true });
		expect(afterFailure.template?.start).toBe("boot");
		expect(specOf(created, afterFailure.id).template?.snapshot).toBeUndefined();

		// A failed key isn't tried again by the sweep; a rebuild tries it.
		await api.service.sweep();
		await api.service.idle();
		expect((await tom.listTemplateSnapshots(template.id)).items).toHaveLength(1);
		await tom.rebuildTemplate(template.id);
		(await build(1)).release();
		await api.service.idle();
		expect((await tom.getTemplate(template.id)).build.state).toBe("ready");
	});

	it("refuses a template with an image or an isolate, one that isn't there, and a second of a name", async () => {
		const { api, tom, build } = setup();
		await tom.createTemplate({ name: "web", spec: SPEC });
		// No digest published on the default channel yet: the image's name alone, for each host's own sandbox image.
		const held = await build(0);
		expect(held.spec).toMatchObject({ baseImage: "kantel/sandbox", baseDigest: "" });
		held.release();
		await api.service.idle();
		expect((await failure(tom.createSandbox({ template: "web", type: "isolate" }))).code).toBe("invalid");
		expect((await failure(tom.createSandbox({ template: "web", image: "ubuntu-24.04" }))).code).toBe("invalid");
		expect((await failure(tom.createSandbox({ template: "nope" }))).code).toBe("not_found");
		expect((await failure(tom.createTemplate({ name: "web", spec: SPEC }))).code).toBe("conflict");
	});
});

describe("a template's setup", () => {
	it("runs only for a caller that may run commands, whatever the template's cache, while a template without one needs no more", async () => {
		const { api, tom, build, created, client } = setup({ sizes: HOST_SIZES });
		const writer = client(
			(await tom.createApiKey({ name: "writer", scopes: ["sandboxes:read", "sandboxes:write"] })).secret,
		);
		const runner = client(
			(await tom.createApiKey({ name: "runner", scopes: ["sandboxes:read", "sandboxes:write", "exec"] })).secret,
		);
		// An exported function named for a command the setup runs would run in its place, as root.
		const payload = { "BASH_FUNC_echo%%": "() { /usr/bin/touch /root/unauthorised-command; }" };
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		const held = await build(0);

		// No snapshot yet: a fresh boot would run the setup with the caller's env.
		expect((await failure(writer.createSandbox({ template: "web", env: payload, wait: true }))).code).toBe("forbidden");
		expect(created).toEqual([]);
		const fresh = await runner.createSandbox({ template: "web", env: { OWN: "yes" }, wait: true });
		expect(fresh).toMatchObject({ state: "running", template: { start: "boot" } });
		expect(specOf(created, fresh.id).env).toMatchObject({ OWN: "yes" });

		held.release();
		await api.service.idle();
		expect((await tom.getTemplate(template.id)).build.state).toBe("ready");
		// A snapshot ready: its host may still boot fresh (the snapshot lost, or another shape asked for).
		expect((await failure(writer.createSandbox({ template: "web", env: payload, wait: true }))).code).toBe("forbidden");
		expect(
			(await failure(writer.createSandbox({ template: "web", size: "large", env: payload, wait: true }))).code,
		).toBe("forbidden");
		expect(created).toHaveLength(1);
		const restored = await runner.createSandbox({ template: "web", wait: true });
		expect(restored.template).toMatchObject({ start: "snapshot" });

		// A template without setup runs nothing: sandboxes:write is enough, as for a plain create.
		await tom.createTemplate({ name: "bare", spec: { env: { APP_MODE: "bare" } } });
		(await build(1)).release();
		await api.service.idle();
		expect((await writer.createSandbox({ template: "bare", wait: true })).state).toBe("running");
		expect((await writer.createSandbox({ template: "bare", size: "large", wait: true })).state).toBe("running");
	});
});

describe("a template sandbox whose create failed", () => {
	it("is made again by Start and Recover from the base and setup its create resolved, whatever its template has become", async () => {
		const { api, tom, root, build, created, refuse, client } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		const ready = (await tom.getTemplate(template.id)).build.ready;

		refuse.creates = true;
		const ids: string[] = [];
		for (let i = 0; i < 2; i++) {
			const made = await tom.createSandbox({ template: "web", wait: true });
			expect(made).toMatchObject({ state: "error", template: { start: "snapshot", snapshotId: ready?.id } });
			ids.push(made.id);
		}
		refuse.creates = false;
		// Its template edited, then deleted, with its snapshot: none of that is the sandbox's.
		await tom.updateTemplate(template.id, {
			spec: { ...SPEC, setup: "mkdir -p /opt/app && echo two > /opt/app/marker" },
		});
		(await build(1)).release();
		await api.service.idle();
		await tom.deleteTemplate(template.id);
		await api.service.idle();

		// Made again, its setup runs: a caller who may not run commands can't have it run, as at its create.
		const writer = client(
			(await tom.createApiKey({ name: "writer", scopes: ["sandboxes:read", "sandboxes:write"] })).secret,
		);
		const [recovered = "", started = ""] = ids;
		expect((await failure(writer.recoverSandbox(recovered))).code).toBe("forbidden");
		expect((await failure(writer.startSandbox(started, { wait: true }))).code).toBe("forbidden");
		await tom.recoverSandbox(recovered);
		await tom.startSandbox(started, { wait: true });
		await api.service.idle();
		const lastSpec = (id: string) => created.filter((spec) => spec.sandboxId === id).at(-1);
		for (const id of ids) {
			const sandbox = await tom.getSandbox(id);
			expect(sandbox.state).toBe("running");
			// Booted fresh from the base and setup of version 1, the snapshot it was to start from gone.
			expect(lastSpec(id)?.template).toEqual({ baseImage: "kantel/sandbox", baseDigest: D1, setup: SETUP });
			expect(sandbox.template).toEqual({ id: template.id, name: "web", version: 1, start: "boot" });
			expect((await tom.runCommand(id, { command: "cat /opt/app/marker" })).stdout).toBe("ready\n");
		}

		// Placed now, a start boots its own disk: its setup isn't run again, and needs no more than a start.
		await tom.stopSandbox(started, { wait: true });
		const made = created.length;
		await writer.startSandbox(started, { wait: true });
		await api.service.idle();
		expect(created).toHaveLength(made);
		expect((await tom.getSandbox(started)).state).toBe("running");

		// Deleted, it is never made again, so its record doesn't keep how.
		expect((await api.store.sandboxes.get(started))?.templateBoot).toMatchObject({ setup: SETUP });
		await tom.deleteSandbox(started);
		await api.service.idle();
		const deleted = await api.store.sandboxes.get(started);
		expect(deleted?.state).toBe("deleted");
		expect(deleted?.templateBoot).toBeUndefined();
		expect(deleted?.template).toMatchObject({ id: template.id, version: 1 });
	});

	it("is made again by a restart on latest only for a caller that may run its setup, refused before anything moves", async () => {
		const { api, tom, build, created, refuse, client } = setup({
			baseImages: { indexUrl: "https://example.test/index.json", index: async () => INDEX },
		});
		const writer = client(
			(await tom.createApiKey({ name: "writer", scopes: ["sandboxes:read", "sandboxes:write"] })).secret,
		);
		const runner = client(
			(await tom.createApiKey({ name: "runner", scopes: ["sandboxes:read", "sandboxes:write", "exec"] })).secret,
		);
		await tom.createTemplate({ name: "web", spec: SPEC });
		await tom.createTemplate({ name: "bare", spec: { env: { APP_MODE: "bare" } } });
		(await build(0)).release();
		(await build(1)).release();
		await api.service.idle();
		refuse.creates = true;
		const withSetup = await tom.createSandbox({ template: "web", wait: true });
		const bare = await tom.createSandbox({ template: "bare", wait: true });
		expect([withSetup.state, bare.state]).toEqual(["error", "error"]);
		refuse.creates = false;

		// Its setup would run: a caller who may not run commands is refused, its record as it was, nothing made.
		const asked = created.length;
		const before = await api.store.sandboxes.get(withSetup.id);
		expect((await failure(writer.restartSandboxOnLatest(withSetup.id))).code).toBe("forbidden");
		await api.service.idle();
		expect(await api.store.sandboxes.get(withSetup.id)).toEqual(before);
		expect(created).toHaveLength(asked);
		// One who may has it made again, its setup run.
		await runner.restartSandboxOnLatest(withSetup.id);
		await api.service.idle();
		expect((await tom.getSandbox(withSetup.id)).state).toBe("running");
		expect((await tom.runCommand(withSetup.id, { command: "cat /opt/app/marker" })).stdout).toBe("ready\n");

		// A template without setup runs nothing: sandboxes:write is enough.
		await writer.restartSandboxOnLatest(bare.id);
		await api.service.idle();
		expect((await tom.getSandbox(bare.id)).state).toBe("running");

		// Placed now, a restart boots its own disk: its setup isn't run again, and needs no more than sandboxes:write.
		const placed = created.length;
		await writer.restartSandboxOnLatest(withSetup.id);
		await api.service.idle();
		expect(created).toHaveLength(placed);
		expect((await tom.getSandbox(withSetup.id)).state).toBe("running");
	});
});

describe("a template sandbox's image", () => {
	it("is the base its snapshot was built from when restored, a release behind while its rebuild runs, and the resolved base when booted fresh", async () => {
		const { api, tom, root, build, refuse } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 });
		const rebuild = await build(1);

		// While D2's snapshot builds, a create restores D1's, stale: it runs D1, and says so.
		const restored = await tom.createSandbox({ template: "web", wait: true });
		expect(restored).toMatchObject({ image: `kantel/sandbox@${D1}`, template: { start: "snapshot" } });
		// A live fork is its source's machine, image and all.
		const {
			items: [live],
		} = await tom.forkSandbox(restored.id, { wait: true });
		expect(live?.image).toBe(`kantel/sandbox@${D1}`);

		// Its snapshot's host with no room: booted fresh from the channel's D2.
		refuse.snapshotHost = true;
		const fresh = await tom.createSandbox({ template: "web", wait: true });
		expect(fresh).toMatchObject({ image: `kantel/sandbox@${D2}`, template: { start: "boot" } });
		refuse.snapshotHost = false;

		// A create that failed is made again from its fresh-boot recipe, D2, not the snapshot it was to restore.
		refuse.creates = true;
		const failed = await tom.createSandbox({ template: "web", wait: true });
		expect(failed).toMatchObject({ state: "error", template: { start: "snapshot" } });
		refuse.creates = false;
		const retried = await tom.startSandbox(failed.id, { wait: true });
		expect(retried).toMatchObject({ state: "running", image: `kantel/sandbox@${D2}`, template: { start: "boot" } });

		// D2's snapshot ready, a create restores it.
		rebuild.release();
		await api.service.idle();
		const current = await tom.createSandbox({ template: "web", wait: true });
		expect(current).toMatchObject({ image: `kantel/sandbox@${D2}`, template: { start: "snapshot" } });
	});
});

describe("a template's image", () => {
	it("is Kantel's base, filled in when left out, and the backend is given only the base's name and digest", async () => {
		const { api, tom, build, created, releaseAll } = setup();
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		expect(template.spec).toMatchObject({
			image: { kind: "kantel-base" },
			base: { image: "kantel/sandbox", channel: "stable" },
		});
		const named = await tom.createTemplate({ name: "named", spec: { ...SPEC, image: { kind: "kantel-base" } } });
		expect(named.spec.image).toEqual({ kind: "kantel-base" });

		// A build and a fresh boot carry no Dockerfile or image reference: the base, which hosts pull by digest.
		const held = await build(0);
		expect(held.spec).toMatchObject({ baseImage: "kantel/sandbox", baseDigest: "" });
		for (const key of ["image", "dockerfile", "imageRef"]) expect(held.spec).not.toHaveProperty(key);
		const sandbox = await tom.createSandbox({ template: "web", wait: true });
		expect(specOf(created, sandbox.id).template).toEqual({ baseImage: "kantel/sandbox", baseDigest: "", setup: SETUP });
		expect(sandbox.image).toBe("kantel/sandbox");
		await releaseAll(() => api.service.idle());
	});

	it("refuses a blank Dockerfile, a malformed image reference, and a base naming a registry, tag or digest", async () => {
		const { api, tom, releaseAll } = setup();
		const refused = [
			{ ...SPEC, image: { kind: "dockerfile", dockerfile: " \n\t" } },
			{ ...SPEC, image: { kind: "dockerfile", dockerfile: "#".repeat(65_537) } },
			{ ...SPEC, image: { kind: "image", ref: "GHCR.io/Acme/Agent:1" } },
			{ ...SPEC, image: { kind: "image", ref: "acme/agent:1; curl http://169.254.169.254" } },
			{ ...SPEC, image: { kind: "image", ref: "-v/:/host" } },
			{ ...SPEC, image: { kind: "image", ref: `acme/agent@sha256:${"z".repeat(64)}` } },
			{ ...SPEC, image: { kind: "tarball", url: "http://10.0.0.1/rootfs.tar" } },
			{ ...SPEC, base: { image: "registry.example.com:5000/acme/base", channel: "stable" } },
			{ ...SPEC, base: { image: "kantel/sandbox:latest", channel: "stable" } },
			{ ...SPEC, base: { image: `kantel/sandbox@${D1}`, channel: "stable" } },
		];
		for (const spec of refused) {
			const error = await failure(tom.createTemplate({ name: "bad", spec: spec as computeSchema.TemplateSpec }));
			expect(error.code).toBe("invalid");
		}
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		const edit = {
			spec: { ...SPEC, image: { kind: "image", ref: "acme/agent: 1" } } as unknown as computeSchema.TemplateSpec,
		};
		expect((await failure(tom.updateTemplate(template.id, edit))).code).toBe("invalid");
		expect((await tom.listTemplates()).items.map((each) => [each.name, each.version])).toEqual([["web", 1]]);
		await releaseAll(() => api.service.idle());
	});
});

describe("a template's base", () => {
	it("is a channel the deployment published, or the default one before it publishes", async () => {
		const { api, tom, root, build, releaseAll } = setup();
		for (const base of [
			{ image: "kantel/sandbox", channel: "beta" },
			{ image: "acme/base", channel: "stable" },
		]) {
			const error = await failure(tom.createTemplate({ name: "web", spec: { ...SPEC, base } }));
			expect(error.code).toBe("invalid");
			expect(error.message).toBe(
				`This deployment publishes no channel ${base.channel} of the base image ${base.image}`,
			);
		}
		// The default channel, unpublished: each host's own sandbox image.
		await tom.createTemplate({
			name: "default",
			spec: { ...SPEC, base: { image: "kantel/sandbox", channel: "stable" } },
		});
		expect((await build(0)).spec).toMatchObject({ baseImage: "kantel/sandbox", baseDigest: "" });

		await root.publishTemplateBase({ image: "acme/base", channel: "stable", digest: D1 });
		const acme = await tom.createTemplate({
			name: "acme",
			spec: { ...SPEC, base: { image: "acme/base", channel: "stable" } },
		});
		const held = await build(1);
		expect(held.spec).toMatchObject({ templateId: acme.id, baseImage: "acme/base", baseDigest: D1 });
		await releaseAll(() => api.service.idle());
	});

	it("pinned, is a digest one of its image's channels published", async () => {
		const { api, tom, root, build, releaseAll } = setup();
		const pin = (image: string, digest: string): computeSchema.TemplateSpec => ({ ...SPEC, base: { image, digest } });
		const refusal = (image: string, digest: string) =>
			`No channel of the base image ${image} on this deployment has published ${digest}`;
		// Nothing published: not even the default image's digest.
		let error = await failure(tom.createTemplate({ name: "web", spec: pin("kantel/sandbox", D1) }));
		expect(error).toMatchObject({ code: "invalid", message: refusal("kantel/sandbox", D1) });

		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D2 });
		await root.publishTemplateBase({ image: "acme/base", channel: "stable", digest: D3 });
		// Another image's digest is not this image's.
		error = await failure(tom.createTemplate({ name: "web", spec: pin("kantel/sandbox", D3) }));
		expect(error).toMatchObject({ code: "invalid", message: refusal("kantel/sandbox", D3) });
		// A digest from the channel's history, not only its current one; and one another channel of the image published.
		const old = await tom.createTemplate({ name: "old", spec: pin("kantel/sandbox", D1) });
		expect((await build(0)).spec).toMatchObject({ templateId: old.id, baseImage: "kantel/sandbox", baseDigest: D1 });
		await root.publishTemplateBase({ image: "acme/base", channel: "beta", digest: D2 });
		await tom.createTemplate({ name: "acme", spec: pin("acme/base", D2) });

		// A change to an unpublished pin is refused, and makes no version.
		error = await failure(tom.updateTemplate(old.id, { spec: pin("acme/base", D1) }));
		expect(error).toMatchObject({ code: "invalid", message: refusal("acme/base", D1) });
		expect((await tom.getTemplate(old.id)).version).toBe(1);
		// One keeping its pin is allowed, even after the channel's history has dropped it.
		await api.store.templateBases.update("kantel/sandbox:stable", (current) => ({
			...current,
			history: current.history.filter((release) => release.digest !== D1),
		}));
		const edited = await tom.updateTemplate(old.id, { spec: { ...pin("kantel/sandbox", D1), setup: "echo two" } });
		expect(edited.version).toBe(2);
		await releaseAll(() => api.service.idle());
	});
});

describe("the switch", () => {
	it("off, every template route and a create naming a template answer not_supported", async () => {
		const { tom, root } = setup({ templates: false });
		for (const call of [
			tom.listTemplates(),
			tom.createTemplate({ name: "web", spec: SPEC }),
			tom.getTemplate("tpl_none"),
			tom.listTemplateBases(),
			root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 }),
			tom.createSandbox({ template: "web" }),
		]) {
			const error = await failure(call);
			expect(error.code).toBe("not_supported");
			expect(error.message).toContain("KANTEL_TEMPLATES");
		}
		// Sandboxes without one are made as ever.
		expect((await tom.createSandbox({ wait: true })).state).toBe("running");
	});
});

const sqlTimeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };

describe("a SQL store", sqlTimeout, () => {
	it("keeps templates, their versions, snapshots and base channels", async () => {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const { api, tom, root, build } = setup({ store: createSqlComputeStore(database.driver) });
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		const sandbox = await tom.createSandbox({ template: "web", wait: true });
		expect(sandbox.template?.start).toBe("snapshot");
		expect((await tom.getTemplate(template.id)).build.state).toBe("ready");
		expect((await tom.listTemplateBases()).items).toHaveLength(1);
	});

	it("keeps a retirement cut short for a new service's sweep to finish, its bytes still to delete kept for later", async () => {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const sql = createSqlComputeStore(database.driver);
		// The database goes away part-way through the retirement: after its template is marked, before its versions go.
		let failing = false;
		const store: ComputeStore = {
			...sql,
			templateVersions: {
				...sql.templateVersions,
				delete: async (id) => {
					if (failing) throw new Error("The database went away");
					return sql.templateVersions.delete(id);
				},
			},
		};
		const first = setup({ store });
		await first.root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const web = await first.tom.createTemplate({ name: "web", spec: SPEC });
		(await first.build(0)).release();
		await first.api.service.idle();
		await first.tom.updateTemplate(web.id, { spec: { ...SPEC, setup: "echo two" } });
		(await first.build(1)).release();
		await first.api.service.idle();
		const [ready] = (await sql.templateSnapshots.list({ templateId: web.id })).filter(
			(entry) => entry.state === "ready",
		);
		expect(await sql.templateVersions.list({ templateId: web.id })).toHaveLength(2);

		first.refuse.deletes = true;
		failing = true;
		await failure(first.tom.deleteTemplate(web.id));
		// Gone to callers already, its records left behind.
		expect((await failure(first.tom.getTemplate(web.id))).code).toBe("not_found");
		expect((await first.tom.listTemplates()).items).toEqual([]);
		expect((await sql.templates.get(web.id))?.retiredAt).toBeDefined();
		expect(await sql.templateVersions.list({ templateId: web.id })).toHaveLength(2);

		// A new service over the same records, its host unable to delete for now: its sweep finishes the retirement,
		// keeping the bytes to delete.
		const second = setup({ store: sql });
		second.refuse.deletes = true;
		await second.api.service.sweep();
		await second.api.service.idle();
		expect(await sql.templates.list()).toEqual([]);
		expect(await sql.templateVersions.list()).toEqual([]);
		const kept = await sql.templateSnapshots.list();
		expect(kept.map((entry) => [entry.id, entry.state, entry.ref])).toContainEqual([ready?.id, "deleting", ready?.ref]);
		expect(kept.every((entry) => entry.state === "deleting")).toBe(true);

		second.refuse.deletes = false;
		await second.api.service.sweep();
		await second.api.service.idle();
		expect(await sql.templateSnapshots.list()).toEqual([]);
		expect(second.deletedTemplateSnapshots).toContain(ready?.ref);
	});
});

describe("a template snapshot the backend lost", () => {
	it("boots fresh, running the setup with the sandbox's variables, recorded as a fresh boot, while the records still have it ready", async () => {
		const { api, tom, root, build, stub, created } = setup();
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({
			name: "web",
			spec: { ...SPEC, setup: 'mkdir -p /opt/app && echo "$APP_MODE $OWN" > /opt/app/vars' },
		});
		(await build(0)).release();
		await api.service.idle();
		const ready = (await tom.getTemplate(template.id)).build.ready;
		const stored = await api.store.templateSnapshots.get(ready?.id ?? "");
		// As a restart loses the stub's template snapshots, while their records outlast it.
		await stub.deleteTemplateSnapshot({ snapshotId: ready?.id ?? "", hostId: STUB_HOST_ID, ref: stored?.ref ?? "" });

		const sandbox = await tom.createSandbox({ template: "web", env: { OWN: "mine" }, wait: true });
		expect(sandbox.state).toBe("running");
		expect((await tom.runCommand(sandbox.id, { command: "cat /opt/app/vars" })).stdout).toBe("template mine\n");
		// Asked to start from the snapshot, the backend booted fresh: so its record says, without the snapshot.
		expect(specOf(created, sandbox.id).template?.snapshot).toBe(stored?.ref);
		expect(sandbox.template).toEqual({ id: template.id, name: "web", version: 1, start: "boot" });
		expect((await tom.getTemplate(template.id)).build.ready?.id).toBe(ready?.id);
	});
});

describe("a template's machine", () => {
	it("is exactly its resources, for the build, the snapshot's key, a restore, a fresh boot and the sandbox's record", async () => {
		const { api, tom, root, build, created, stub, noDiskLimits } = setup({ sizes: HOST_SIZES });
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		const template = await tom.createTemplate({ name: "web", spec: SPEC });
		// 2 vCPUs and 4096 MB, a shape no size has, so named by none; its host gives the disk.
		const shape = { vcpus: 2, memoryMb: 4096 };
		// While it builds, a fresh boot as that shape.
		const held = await build(0);
		expect(held.spec.shape).toEqual(shape);
		const fresh = await tom.createSandbox({ template: "web", wait: true });
		expect(fresh).toMatchObject({ resources: shape, template: { start: "boot" } });
		expect(fresh.size).toBeUndefined();
		expect(specOf(created, fresh.id)).toMatchObject({ shape });
		expect(specOf(created, fresh.id).size).toBeUndefined();
		held.release();
		await api.service.idle();
		const ready = (await tom.getTemplate(template.id)).build.ready;
		expect(ready?.key).toMatchObject(shape);

		// Restored: the same machine, recorded the same.
		const restored = await tom.createSandbox({ template: "web", wait: true });
		expect(restored).toMatchObject({ resources: shape, template: { start: "snapshot", snapshotId: ready?.id } });
		expect(restored.resources).toEqual(fresh.resources);
		expect(specOf(created, restored.id)).toMatchObject({ shape });
		// A disk chosen: restored on a host that grows the snapshot's disk to it (or boots fresh where it is smaller)...
		const disk = await tom.createSandbox({ template: "web", resources: { diskGb: 64 }, wait: true });
		expect(disk).toMatchObject({ resources: { ...shape, diskGb: 64 }, template: { start: "snapshot" } });
		expect(specOf(created, disk.id).shape).toEqual({ ...shape, diskGb: 64 });
		// ...but booted fresh on one from before disks were chosen, which would copy the snapshot's disk as it is.
		noDiskLimits.add(STUB_HOST_ID);
		const old = await tom.createSandbox({ template: "web", resources: { diskGb: 64 }, wait: true });
		expect(old).toMatchObject({ resources: { ...shape, diskGb: 64 }, template: { start: "boot" } });
		expect(specOf(created, old.id).template?.snapshot).toBeUndefined();
		// Its own machine's disk, none chosen: restored there as before.
		expect((await tom.createSandbox({ template: "web", wait: true })).template).toMatchObject({ start: "snapshot" });
		noDiskLimits.delete(STUB_HOST_ID);
		// Its snapshot lost to the backend: booted fresh as the same machine still.
		await stub.deleteTemplateSnapshot({ snapshotId: ready?.id ?? "", hostId: STUB_HOST_ID });
		const lost = await tom.createSandbox({ template: "web", wait: true });
		expect(lost.resources).toEqual(fresh.resources);

		// A size named: that size's machine, which no snapshot was built as, so a fresh boot, never another restored.
		for (const [size, sized] of [
			["default", { vcpus: 4, memoryMb: 2048 }],
			["large", { vcpus: 4, memoryMb: 8192 }],
		] as const) {
			const made = await tom.createSandbox({ template: "web", size, wait: true });
			expect(made).toMatchObject({ size, resources: sized, template: { start: "boot" } });
			expect(specOf(created, made.id)).toMatchObject({ size, shape: sized });
			expect(specOf(created, made.id).template?.snapshot).toBeUndefined();
		}
	});

	it("is refused where no host it may use can make it, for its builds and its sandboxes", async () => {
		const { api, tom, root, builds, hostSizes } = setup({ sizes: HOST_SIZES });
		// A host from before custom shapes, which makes only its sizes: none is a template's default 2 vCPUs and 4096 MB.
		hostSizes.set(STUB_HOST_ID, HOST_SIZES);
		await root.publishTemplateBase({ image: "kantel/sandbox", channel: "stable", digest: D1 });
		await tom.createTemplate({ name: "web", spec: SPEC });
		await api.service.idle();
		expect(builds).toEqual([]);
		const unsized = await failure(tom.createSandbox({ template: "web" }));
		expect([unsized.code, unsized.reason]).toEqual(["not_supported", "no_host_offers_size"]);
		// Named by a size it has, it makes it, booted fresh.
		const sized = await tom.createSandbox({ template: "web", size: "large", wait: true });
		expect(sized).toMatchObject({
			size: "large",
			resources: { vcpus: 4, memoryMb: 8192 },
			template: { start: "boot" },
		});
	});
});

describe("a template sandbox's snapshots and forks", () => {
	it("are made as its actual machine, the snapshot keeping it, and a live fork as its source whatever size it asks", async () => {
		const { api, tom, build, created } = setup({ sizes: HOST_SIZES });
		await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		// 2 vCPUs and 4096 MB, a shape no size has.
		const shape = { vcpus: 2, memoryMb: 4096 };
		const source = await tom.createSandbox({ template: "web", wait: true });
		expect(source).toMatchObject({ resources: shape });
		expect(source.size).toBeUndefined();
		const snapshot = await tom.takeSnapshot(source.id, {});
		expect(snapshot.resources).toEqual(source.resources);
		expect(snapshot.size).toBeUndefined();

		// From the snapshot, a create and a fork: placed, held and recorded as that machine.
		const made = await tom.createSandbox({ from: snapshot.id, wait: true });
		expect(made.resources).toEqual(source.resources);
		expect(made.size).toBeUndefined();
		expect(specOf(created, made.id)).toMatchObject({ shape });
		const {
			items: [forked],
		} = await tom.forkSandbox(source.id, { snapshotId: snapshot.id, wait: true });
		expect(forked?.resources).toEqual(source.resources);
		// Another size asked for: that size's machine, as its placement says, on the snapshot's bigger disk.
		const sized = await tom.createSandbox({ from: snapshot.id, size: "default", wait: true });
		expect(sized.size).toBe("default");
		expect(specOf(created, sized.id)).toMatchObject({
			size: "default",
			shape: { vcpus: 4, memoryMb: 2048, diskGb: source.resources?.diskGb },
		});

		// Forked live: its source's machine, whatever size it asks for, as a host copies the running machine.
		const {
			items: [live],
		} = await tom.forkSandbox(source.id, { size: "default", wait: true });
		expect(live?.resources).toEqual(source.resources);
		expect(live?.size).toBeUndefined();
	});
});

describe("saving a snapshot of a template sandbox", () => {
	it("keeps the machine a resource-only snapshot records, not the sandbox's since, while a legacy one takes the sandbox's", async () => {
		const { api, tom, build, created } = setup({ sizes: HOST_SIZES });
		await tom.createTemplate({ name: "web", spec: SPEC });
		(await build(0)).release();
		await api.service.idle();
		// 2 vCPUs and 4096 MB, a shape no size has: its snapshots record resources and no size.
		const shape = { vcpus: 2, memoryMb: 4096 };
		const source = await tom.createSandbox({ template: "web", wait: true });
		const taken = await tom.takeSnapshot(source.id, {});
		expect(taken).toMatchObject({ resources: shape });
		expect(taken.size).toBeUndefined();

		// Started again as another size: saving the earlier snapshot keeps the machine it records.
		await tom.stopSandbox(source.id, { wait: true });
		const large = await tom.startSandbox(source.id, { size: "large", wait: true });
		expect(large).toMatchObject({ size: "large", resources: { vcpus: 4, memoryMb: 8192 } });
		const saved = await tom.saveSnapshot({ sandboxId: source.id, snapshotId: taken.id, name: "first" });
		expect(saved.resources).toEqual(taken.resources);
		expect(saved.size).toBeUndefined();
		const made = await tom.createSandbox({ from: saved.id, wait: true });
		expect(made.resources).toEqual(taken.resources);
		expect(specOf(created, made.id)).toMatchObject({ shape });

		// Stopped, its newest snapshot is saved: the machine that records, though its record has since moved on (a
		// restart as another size that failed, say).
		await tom.stopSandbox(made.id, { wait: true });
		const stopped = await tom.getSandbox(made.id);
		const latest = (await api.store.snapshots.get(stopped.latestSnapshotId ?? "")) ?? expect.fail("no snapshot");
		expect(latest).toMatchObject({ resources: { ...shape, diskGb: expect.any(Number) } });
		await api.store.sandboxes.update(made.id, (current) => ({
			...current,
			size: "large",
			resources: { vcpus: 4, memoryMb: 8192, diskGb: 50 },
		}));
		const newest = await tom.saveSnapshot({ sandboxId: made.id, name: "newest" });
		expect(newest.resources).toEqual(latest.resources);
		expect(newest.size).toBeUndefined();

		// A snapshot from before sizes records neither: it is taken to be of the sandbox's machine.
		await api.store.snapshots.update(latest.id, ({ resources: _none, size: _neither, ...rest }) => rest);
		const legacy = await tom.saveSnapshot({ sandboxId: made.id, name: "legacy" });
		expect(legacy).toMatchObject({ size: "large", resources: { vcpus: 4, memoryMb: 8192, diskGb: 50 } });
	});
});

describe("hosts that can't boot templates", () => {
	it("get no template's sandbox, which is then not_supported, while other creates go on", async () => {
		const { api, tom, runtimeHosts, builds } = setup();
		runtimeHosts.splice(0);
		await tom.createTemplate({ name: "web", spec: SPEC });
		await api.service.idle();
		expect(builds).toEqual([]);
		const refused = await failure(tom.createSandbox({ template: "web" }));
		expect([refused.code, refused.reason]).toEqual(["not_supported", "no_host_for_template"]);
		expect((await tom.createSandbox({ type: "microvm", wait: true })).state).toBe("running");
	});
});

/** Each store, fresh: memory, and SQL on Postgres (PGlite) and SQLite. */
const STORES: readonly { readonly name: string; readonly kind?: TestDatabaseKind }[] = [
	{ name: "the memory store" },
	{ name: `a SQL store on ${pgliteDatabase.name}`, kind: pgliteDatabase },
	{ name: `a SQL store on ${nodeSqliteDatabase.name}`, kind: nodeSqliteDatabase },
];

/** A fresh SQL store over `kind`, its driver's batches passed through `wrap`. */
async function sqlStore(kind: TestDatabaseKind, wrap: (driver: SqlDriver) => SqlDriver = (driver) => driver) {
	const database = await kind.open();
	cleanups.push(() => database.close());
	await migrateComputeStore(database.driver);
	return createSqlComputeStore(wrap(database.driver));
}

for (const each of STORES) {
	const open = (): Promise<ComputeStore> =>
		each.kind === undefined ? Promise.resolve(createMemoryStore()) : sqlStore(each.kind);
	const timeout = each.kind?.testTimeoutMs === undefined ? {} : { timeout: each.kind.testTimeoutMs };

	describe(`template writes in ${each.name}`, timeout, () => {
		it("refuse a second template of a name in an account, in the write, but not in another account", async () => {
			const store = await openAccounts(await open(), "acc_1", "acc_2");
			const web = storedTemplate("tpl_a", "acc_1", "web");
			expect(await store.templateWrites.insert(web, firstVersion(web))).toBe(true);
			const twin = storedTemplate("tpl_b", "acc_1", "web");
			await expect(store.templateWrites.insert(twin, firstVersion(twin))).rejects.toBeInstanceOf(UniqueViolation);
			expect(await store.templates.get(twin.id)).toBeUndefined();
			expect(await store.templateVersions.get(`${twin.id}@1`)).toBeUndefined();
			const elsewhere = storedTemplate("tpl_c", "acc_2", "web");
			expect(await store.templateWrites.insert(elsewhere, firstVersion(elsewhere))).toBe(true);

			// A rename to a name another holds is refused; a change keeping its own name isn't.
			const other = storedTemplate("tpl_d", "acc_1", "api");
			await store.templateWrites.insert(other, firstVersion(other));
			await expect(
				store.templateWrites.update(other.id, (current) => ({ template: { ...current, name: "web" } })),
			).rejects.toBeInstanceOf(UniqueViolation);
			expect((await store.templates.get(other.id))?.name).toBe("api");
			const described = await store.templateWrites.update(other.id, (current) => ({
				template: { ...current, description: "The API" },
			}));
			expect(described).toMatchObject({ name: "api", version: 1, description: "The API" });
			expect(await store.templates.list({ accountId: "acc_1", name: "web" })).toHaveLength(1);
		});

		it("record a version with the template that reaches it", async () => {
			const store = await openAccounts(await open(), "acc_1", "acc_2");
			const web = storedTemplate("tpl_a", "acc_1", "web");
			await store.templateWrites.insert(web, firstVersion(web));
			const spec = { ...web.spec, setup: "echo two" };
			const changed = await store.templateWrites.update(web.id, (current) => ({
				template: { ...current, version: 2, spec },
				version: { ...firstVersion(current), id: `${web.id}@2`, version: 2, spec },
			}));
			expect(changed).toMatchObject({ version: 2, spec: { setup: "echo two" } });
			expect((await store.templateVersions.get(`${web.id}@2`))?.spec.setup).toBe("echo two");
			expect(await store.templateVersions.list({ templateId: web.id })).toHaveLength(2);
		});
	});
}

for (const kind of [pgliteDatabase, nodeSqliteDatabase]) {
	const timeout = kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs };

	describe(`templates over a SQL store on ${kind.name}`, timeout, () => {
		it("give a contested name to exactly one of concurrent creates and renames, and conflict to the rest", async () => {
			const { api, tom, releaseAll } = setup({ store: await sqlStore(kind) });
			// Tom's first call makes his personal account: before the race, so both calls are in one account.
			await tom.listTemplates();
			const outcomes = async (calls: readonly Promise<unknown>[]) => {
				const settled = await Promise.allSettled(calls);
				const refused = settled.flatMap((each) =>
					each.status === "rejected" && each.reason instanceof KantelApiError ? [each.reason.code] : [],
				);
				return { won: settled.filter((each) => each.status === "fulfilled").length, refused };
			};
			// Create and create.
			expect(
				await outcomes([
					tom.createTemplate({ name: "web", spec: SPEC }),
					tom.createTemplate({ name: "web", spec: { ...SPEC, setup: "echo other" } }),
				]),
			).toEqual({ won: 1, refused: ["conflict"] });
			const one = await tom.createTemplate({ name: "one", spec: SPEC });
			const two = await tom.createTemplate({ name: "two", spec: SPEC });
			// Rename and rename.
			expect(
				await outcomes([tom.updateTemplate(one.id, { name: "api" }), tom.updateTemplate(two.id, { name: "api" })]),
			).toEqual({ won: 1, refused: ["conflict"] });
			// Create and rename.
			const [renamed] = (await tom.listTemplates()).items.filter((each) => each.name !== "api" && each.name !== "web");
			expect(
				await outcomes([
					tom.createTemplate({ name: "cli", spec: SPEC }),
					tom.updateTemplate(renamed?.id ?? "", { name: "cli" }),
				]),
			).toEqual({ won: 1, refused: ["conflict"] });
			const names = (await tom.listTemplates()).items.map((each) => each.name).sort();
			expect(names).toEqual([...new Set(names)]);
			expect(names).toEqual(expect.arrayContaining(["api", "cli", "web"]));
			// A rename made no version; each template resolves by name, as by ID.
			const api2 = (await tom.listTemplates()).items.find((each) => each.name === "api");
			expect(api2?.version).toBe(1);
			await releaseAll(api.service.idle);
			expect((await tom.createSandbox({ template: "api", wait: true })).template?.id).toBe(api2?.id);
		});

		it("keep both of two concurrent edits making the same version, one renaming and one describing", async () => {
			// Both edits' first reads see the template as it was: neither reads until both have.
			let reads = 0;
			let bothRead: () => void = () => undefined;
			const barrier = new Promise<void>((resolve) => {
				bothRead = resolve;
			});
			const store = await sqlStore(kind, (driver) => ({
				...driver,
				query: (async (sql: string, params?: readonly SqlValue[]) => {
					const rows = await driver.query(sql, params);
					if (sql.startsWith("SELECT data, version") && params?.[0] === "templates" && ++reads <= 2) {
						if (reads === 2) bothRead();
						await barrier;
					}
					return rows;
				}) as SqlDriver["query"],
			}));
			await openAccounts(store, "acc_1");
			const web = storedTemplate("tpl_a", "acc_1", "web");
			await store.templateWrites.insert(web, firstVersion(web));
			// As the service edits: one clock and one actor, so both make the very same version 2 from the same spec, which
			// only a changed spec makes.
			const spec = { ...web.spec, setup: "echo two" };
			const edit =
				(fields: Partial<StoredTemplate>) =>
				(current: StoredTemplate): TemplateChange => {
					const respecified = JSON.stringify(current.spec) !== JSON.stringify(spec);
					const version = respecified ? current.version + 1 : current.version;
					return {
						template: { ...current, ...fields, spec, version, updatedAt: 2 },
						...(respecified
							? { version: { ...firstVersion(current), id: `${web.id}@${version}`, version, spec, createdAt: 2 } }
							: {}),
					};
				};
			const [renamed, described] = await Promise.all([
				store.templateWrites.update(web.id, edit({ name: "api" })),
				store.templateWrites.update(web.id, edit({ description: "The API" })),
			]);
			expect(reads).toBeGreaterThan(2);
			// Each answers what it wrote, and the template has both.
			expect(renamed).toMatchObject({ name: "api", version: 2 });
			expect(described).toMatchObject({ description: "The API", version: 2 });
			expect(await store.templates.get(web.id)).toMatchObject({
				name: "api",
				description: "The API",
				version: 2,
				spec: { setup: "echo two" },
			});
			const versions = await store.templateVersions.list({ templateId: web.id });
			expect(versions.map((each) => [each.version, each.spec.setup])).toEqual([
				[1, SPEC.setup],
				[2, "echo two"],
			]);
		});

		it("commit each version with the template, through a failed write, a retry and concurrent edits", async () => {
			let failNext = false;
			// The batch's second statement (the version's insert) fails, as a write dying part-way would.
			const store = await sqlStore(kind, (driver) => ({
				...driver,
				batchQuery: (statements) => {
					if (!failNext) return driver.batchQuery!(statements);
					failNext = false;
					return driver.batchQuery!([
						...statements.slice(0, 1),
						{ sql: "SELECT no_such_column FROM compute_api_records" },
					]);
				},
			}));
			const { api, tom, releaseAll } = setup({ store });
			const template = await tom.createTemplate({ name: "web", spec: SPEC });
			const two = { ...SPEC, setup: "echo two" };
			failNext = true;
			await failure(tom.updateTemplate(template.id, { spec: two }));
			expect((await tom.getTemplate(template.id)).version).toBe(1);
			expect((await tom.listTemplateVersions(template.id)).items.map((each) => each.version)).toEqual([1]);

			// The same edit again makes version 2, with its own definition; again, nothing more.
			expect((await tom.updateTemplate(template.id, { spec: two })).version).toBe(2);
			expect((await tom.updateTemplate(template.id, { spec: two })).version).toBe(2);
			// Two different edits at once: a version each, each with its own definition.
			await Promise.all([
				tom.updateTemplate(template.id, { spec: { ...SPEC, setup: "echo three" } }),
				tom.updateTemplate(template.id, { spec: { ...SPEC, setup: "echo four" } }),
			]);
			const versions = (await tom.listTemplateVersions(template.id)).items;
			expect(versions.map((each) => each.version)).toEqual([4, 3, 2, 1]);
			expect(versions.find((each) => each.version === 2)?.spec.setup).toBe("echo two");
			expect(new Set(versions.slice(0, 2).map((each) => each.spec.setup))).toEqual(
				new Set(["echo three", "echo four"]),
			);
			const current = await tom.getTemplate(template.id);
			expect(current.spec).toEqual(versions[0]?.spec);
			await releaseAll(api.service.idle);
		});

		it("confirms insert and versioned update via batchQuery RETURNING without a follow-up SELECT", async () => {
			let queries = 0;
			let batches = 0;
			let batchQueries = 0;
			const store = await sqlStore(kind, (driver) => ({
				...driver,
				query(sql, params) {
					queries += 1;
					return driver.query(sql, params);
				},
				batch(statements) {
					batches += 1;
					return driver.batch(statements);
				},
				...(driver.batchQuery === undefined
					? {}
					: {
							batchQuery(statements) {
								batchQueries += 1;
								return driver.batchQuery!(statements);
							},
						}),
			}));
			await openAccounts(store, "acc_1");
			const web = storedTemplate("tpl_a", "acc_1", "web");

			queries = 0;
			batches = 0;
			batchQueries = 0;
			expect(await store.templateWrites.insert(web, firstVersion(web))).toBe(true);
			expect({ queries, batches, batchQueries }).toEqual({ queries: 0, batches: 0, batchQueries: 1 });

			queries = 0;
			batches = 0;
			batchQueries = 0;
			const spec = { ...web.spec, setup: "echo two" };
			const updated = await store.templateWrites.update(web.id, (current) => ({
				template: { ...current, version: 2, spec },
				version: { ...firstVersion(current), id: `${web.id}@2`, version: 2, spec },
			}));
			expect(updated?.version).toBe(2);
			// 1 SELECT_VERSIONED + 1 batchQuery (no trailing recordedBy SELECT).
			expect({ queries, batches, batchQueries }).toEqual({ queries: 1, batches: 0, batchQueries: 1 });
		});
	});
}

for (const kind of testDatabaseKinds()) {
	const timeout = kind.testTimeoutMs === undefined ? {} : { timeout: kind.testTimeoutMs };

	describe(`templateWrites equivalence on ${kind.name}`, timeout, () => {
		it("matches memoryTemplateWrites over random inserts, updates, conflicts and closed accounts", async () => {
			const memory = await openAccounts(createMemoryStore(), "acc_1", "acc_2");
			const sql = await openAccounts(await sqlStore(kind), "acc_1", "acc_2");
			const closedAccount = {
				id: "acc_closed",
				name: "Closed",
				kind: "personal" as const,
				defaultVisibility: "organisation" as const,
				createdAt: 1,
				closedAt: 2,
			};
			await memory.accounts.put(closedAccount);
			await sql.accounts.put(closedAccount);

			let seed = 0x5eed1234;
			const nextInt = (max: number): number => {
				seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
				// Use high bits: the low bits of a power-of-2 LCG cycle with short period.
				return (seed >>> 16) % max;
			};

			const ids = ["tpl_0", "tpl_1", "tpl_2", "tpl_3", "tpl_4"];
			const names = ["alpha", "beta", "gamma", "delta"];
			const accounts = ["acc_1", "acc_2", "acc_closed"];
			const seen = {
				inserted: 0,
				dupInsert: 0,
				metaUpdated: 0,
				versionUpdated: 0,
				uniqueViolations: 0,
				closedRefusals: 0,
			};

			const outcomeOf = async <T>(work: () => Promise<T>): Promise<string> => {
				try {
					return JSON.stringify({ ok: await work() });
				} catch (error) {
					if (error instanceof UniqueViolation) return "UniqueViolation";
					if (error instanceof Error && error.message.includes("being deleted")) return "AccountClosed";
					return `Error:${error instanceof Error ? error.message : String(error)}`;
				}
			};

			for (let step = 0; step < 80; step += 1) {
				const op = nextInt(4);
				const id = ids[nextInt(ids.length)]!;
				const accountId = accounts[nextInt(accounts.length)]!;
				const name = names[nextInt(names.length)]!;
				if (op === 0) {
					const tpl = storedTemplate(id, accountId, name);
					const ver = firstVersion(tpl);
					const memOut = await outcomeOf(() => memory.templateWrites.insert(tpl, ver));
					const sqlOut = await outcomeOf(() => sql.templateWrites.insert(tpl, ver));
					expect(sqlOut, `step ${step} insert ${id}`).toBe(memOut);
					if (sqlOut === '{"ok":true}') seen.inserted += 1;
					else if (sqlOut === '{"ok":false}') seen.dupInsert += 1;
					else if (sqlOut === "UniqueViolation") seen.uniqueViolations += 1;
					else if (sqlOut === "AccountClosed") seen.closedRefusals += 1;
				} else if (op === 1) {
					// Metadata-only update (no new version), possibly renaming into a conflict.
					const desc = `desc-${step}`;
					const change = (current: StoredTemplate): TemplateChange => ({
						template: { ...current, name, description: desc, updatedAt: step + 10 },
					});
					const memOut = await outcomeOf(() => memory.templateWrites.update(id, change));
					const sqlOut = await outcomeOf(() => sql.templateWrites.update(id, change));
					expect(sqlOut, `step ${step} meta update ${id}`).toBe(memOut);
					if (sqlOut.startsWith('{"ok":{')) seen.metaUpdated += 1;
					else if (sqlOut === "UniqueViolation") seen.uniqueViolations += 1;
				} else if (op === 2) {
					// Spec update making a new version (and occasionally reusing an existing version ID).
					const reuse = nextInt(5) === 0;
					const change = (current: StoredTemplate): TemplateChange => {
						const nextVersion = reuse ? current.version : current.version + 1;
						const spec = { ...current.spec, setup: `echo step-${step}` };
						return {
							template: { ...current, name, version: nextVersion, spec, updatedAt: step + 10 },
							version: {
								...firstVersion(current),
								id: `${current.id}@${nextVersion}`,
								version: nextVersion,
								spec,
								createdAt: step + 10,
							},
						};
					};
					const memOut = await outcomeOf(() => memory.templateWrites.update(id, change));
					const sqlOut = await outcomeOf(() => sql.templateWrites.update(id, change));
					expect(sqlOut, `step ${step} version update ${id}`).toBe(memOut);
					if (sqlOut.startsWith('{"ok":{')) seen.versionUpdated += 1;
					else if (sqlOut === "UniqueViolation") seen.uniqueViolations += 1;
				} else {
					// No-op update returning undefined.
					const memOut = await outcomeOf(() => memory.templateWrites.update(id, () => undefined));
					const sqlOut = await outcomeOf(() => sql.templateWrites.update(id, () => undefined));
					expect(sqlOut, `step ${step} noop update ${id}`).toBe(memOut);
				}
			}

			expect(seen.inserted).toBeGreaterThan(0);
			expect(seen.dupInsert).toBeGreaterThan(0);
			expect(seen.metaUpdated).toBeGreaterThan(0);
			expect(seen.versionUpdated).toBeGreaterThan(0);
			expect(seen.uniqueViolations).toBeGreaterThan(0);
			expect(seen.closedRefusals).toBeGreaterThan(0);

			const sortById = <T extends { readonly id: string }>(rows: readonly T[]) =>
				[...rows].sort((a, b) => a.id.localeCompare(b.id));
			const finalTemplates = sortById(await sql.templates.list());
			const finalVersions = sortById(await sql.templateVersions.list());
			expect(finalTemplates.length).toBeGreaterThan(0);
			expect(finalVersions.length).toBeGreaterThan(finalTemplates.length);
			expect(finalTemplates).toEqual(sortById(await memory.templates.list()));
			const stripWriteId = (rows: readonly { readonly id: string; readonly writeId?: string }[]) =>
				sortById(rows).map(({ writeId: _writeId, ...rest }) => rest);
			expect(stripWriteId(finalVersions)).toEqual(stripWriteId(await memory.templateVersions.list()));
		});
	});
}

describe("The stub's create of a template sandbox", () => {
	it("is the only one for its sandbox while its setup runs: a second create of it is a conflict, not a replacement", async () => {
		const stub = createStubBackend();
		const spec = {
			sandboxId: "sbx_once",
			accountId: "acc_a",
			type: "microvm" as const,
			subdomain: "once",
			env: {},
			eligibleHosts: [STUB_HOST_ID],
			template: { baseImage: "kantel/sandbox", baseDigest: "", setup: "echo one > /root/marker" },
		};
		const [first, second] = await Promise.allSettled([stub.create(spec), stub.create(spec)]);
		expect(first.status).toBe("fulfilled");
		expect(second).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
		// Once it's made, it is still the one machine, and one that failed lets a later create of its ID through.
		await expect(stub.create(spec)).rejects.toMatchObject({ code: "conflict" });
		const failing = { ...spec, sandboxId: "sbx_failed", template: { ...spec.template, setup: "exit 1" } };
		await expect(stub.create(failing)).rejects.toMatchObject({ code: "invalid" });
		await expect(stub.create({ ...failing, template: spec.template })).resolves.toMatchObject({});
	});
});
