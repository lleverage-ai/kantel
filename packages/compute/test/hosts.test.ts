/** Hosts as their admin sees them, their updates, and the public URL they join at. */
import type { computeSchema } from "@kantel/api";
import { describe, expect, it, vi } from "vitest";
import type { BackendDiskUsage, SandboxBackend } from "../src/backend.ts";
import { isLoopbackUrl, publicOrigin } from "../src/hosts/host-admin.ts";
import { HOST_SEEN_PRECISION_MS } from "../src/hosts/host-records.ts";
import { createMemoryStore, type StoredSnapshot } from "../src/store.ts";
import { createStubBackend, STUB_HOST_ID } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";
import { refOf } from "./snapshot-fixture.ts";
import { whole } from "./whole.ts";

describe("hosts", () => {
	it("needs hosts:admin", async () => {
		const { api, client, root, tom } = setup();
		expect((await failure(tom.listHosts())).code).toBe("forbidden");
		const plain = client((await root.createApiKey({ name: "plain", preset: "admin" })).secret);
		expect((await failure(plain.listHosts())).code).toBe("forbidden");

		const ops = client((await root.createApiKey({ name: "ops", scopes: ["hosts:admin"] })).secret);
		const hosts = await ops.listHosts();
		expect(hosts.items.map((host) => host.id)).toEqual([STUB_HOST_ID]);
		const token = await ops.createHostJoinToken({ name: "box" });
		expect(token.token).toMatch(/^kth_/);
		expect(token.command).toBe(
			`curl -fsSL https://kantel.dev/host.sh | sudo sh -s -- --url http://compute.test --token ${token.token}`,
		);

		const drained = await ops.updateHost(STUB_HOST_ID, { draining: true });
		expect(drained.state).toBe("draining");
		expect((await failure(tom.createSandbox({}))).code).toBe("unavailable");

		expect(await api.fetch(new Request("http://compute.test/v1/sessions"))).toBeUndefined();
		expect(await api.fetch(new Request("http://compute.test/elsewhere"))).toBeUndefined();
	});

	it("shows a host's memory as the backend last said, without writing it to the host's record", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const report: computeSchema.HostMemory = {
			mode: "used",
			state: "ok",
			totalMiB: 128_000,
			reserveMiB: 12_800,
			capacityMiB: 115_200,
			reservedMiB: 131_072,
			committedMiB: 45_056,
			guestUsedMiB: 12_288,
			residentMiB: 24_576,
			availableMiB: 100_000,
			swapUsedMiB: 0,
			pressureSome: 0,
			pressureFull: 0,
			maxRatio: 2.5,
			measuredAt: 1_700_000_000_000,
		};
		let memory: computeSchema.HostMemory | undefined;
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				return {
					...read,
					hosts: (read.hosts ?? []).map((host) => (memory === undefined ? host : { ...host, memory })),
				};
			},
		};
		const { root } = setup(backend, { store });
		expect((await root.getHost(STUB_HOST_ID)).memory).toBeUndefined();
		memory = report;
		expect((await root.listHosts()).items[0]?.memory).toEqual(report);
		// It moves on every heartbeat: the record is never written for it.
		const written = await store.hosts.get(STUB_HOST_ID);
		memory = { ...report, committedMiB: 50_000 };
		expect((await root.listHosts()).items[0]?.memory?.committedMiB).toBe(50_000);
		expect(await store.hosts.get(STUB_HOST_ID)).toEqual(written);
		expect(written).not.toHaveProperty("memory");
		// A host that stops saying has none.
		memory = undefined;
		expect((await root.listHosts()).items[0]?.memory).toBeUndefined();
	});

	it("shows how a host reaches its mesh peers as the backend last said, without writing it to the host's record", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const report: computeSchema.HostMesh = {
			address: "fd4b:91c2:7e10:0:5a1e:3f20:9c4d:1b07",
			peers: [
				{
					hostId: "host_b",
					path: "direct",
					endpoint: "203.0.113.24:51820",
					lastHandshake: 1_700_000_000_000,
					rttMs: 0.4,
				},
				{ hostId: "host_c", path: "none" },
			],
		};
		let mesh: computeSchema.HostMesh | undefined;
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				return {
					...read,
					hosts: (read.hosts ?? []).map((host) => (mesh === undefined ? host : { ...host, mesh })),
				};
			},
		};
		const { root } = setup(backend, { store });
		expect((await root.getHost(STUB_HOST_ID)).mesh).toBeUndefined();
		mesh = report;
		expect((await root.getHost(STUB_HOST_ID)).mesh).toEqual(report);
		expect((await root.listHosts()).items[0]?.mesh).toEqual(report);
		const written = await store.hosts.get(STUB_HOST_ID);
		expect(written).not.toHaveProperty("mesh");
		// A host whose mesh went down (its pool's sync off) has none.
		mesh = undefined;
		expect((await root.listHosts()).items[0]?.mesh).toBeUndefined();
		// Nor has a revoked one, though its last report is still read.
		mesh = report;
		expect((await root.listHosts()).items[0]?.mesh).toEqual(report);
		const revoked = await root.revokeHost(STUB_HOST_ID);
		expect(revoked.state).toBe("revoked");
		expect(revoked.mesh).toBeUndefined();
	});

	it("shows what takes a host's disk as the host last measured it, its snapshots split by their records", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const rest = {
			totalBytes: 1_000,
			usedBytes: 600,
			sandboxesBytes: 150,
			imagesBytes: 50,
			templatesBytes: 40,
			bundlesBytes: 10,
			otherBytes: 50,
			measuredAt: 1_700_000_000_000,
		};
		const measured = { ...rest, snapshotsBytes: 300 };
		let disk: BackendDiskUsage | undefined;
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				return {
					...read,
					hosts: (read.hosts ?? []).map((host) => (disk === undefined ? host : { ...host, diskUsage: disk })),
				};
			},
		};
		const { root, tom } = setup(backend, { store });
		expect((await root.getHost(STUB_HOST_ID)).diskUsage).toBeUndefined();
		disk = measured;
		await root.createHostJoinToken({});
		// No saved snapshots: all of it is automatic, a manual take (which a host keeps as saved) included.
		const sandbox = await tom.createSandbox({ type: "microvm", autoStopMinutes: null, wait: true });
		await tom.takeSnapshot(sandbox.id, {});
		// An isolate's save is among its sandbox's files on the host, not its snapshots: it counts for neither.
		const isolate = await tom.createSandbox({ type: "isolate", autoStopMinutes: null, wait: true });
		const isolateSave = await tom.saveSnapshot({ name: "isolate", sandboxId: isolate.id });
		await store.snapshots.update(isolateSave.id, (current) => ({ ...current, sizeBytes: 100 }));
		expect((await root.listHosts()).items[0]?.diskUsage).toEqual({
			...rest,
			savedSnapshotsBytes: 0,
			automaticSnapshotsBytes: 300,
		});
		// Split by snapshot: saved is what the saved ones hold of those files, each group once, whatever their sizes say
		// (memory the save shares with its sandbox, say, is the sandbox's).
		const saved = await tom.saveSnapshot({ name: "golden", sandboxId: sandbox.id });
		const savedRef = await refOf(store, saved.id);
		const autoRef = `${STUB_HOST_ID}/snap-auto`;
		const otherRef = `${STUB_HOST_ID}/snap-other`;
		disk = {
			...measured,
			snapshotOwnBytes: { [savedRef]: 40, [autoRef]: 100, [otherRef]: 60 },
			snapshotShared: [
				{ refs: [savedRef, autoRef], bytes: 70 },
				{ refs: [autoRef, otherRef], bytes: 30 },
			],
		};
		await root.createHostJoinToken({});
		const split = { ...rest, savedSnapshotsBytes: 110, automaticSnapshotsBytes: 190 };
		expect((await root.getHost(STUB_HOST_ID)).diskUsage).toEqual(split);
		expect((await root.listHosts()).items[0]?.diskUsage).toEqual(split);
		// Never more than the host measured for its snapshots, and nothing once the save is on its way out.
		disk = { ...measured, snapshotOwnBytes: { [savedRef]: 1_000 } };
		await root.createHostJoinToken({});
		expect((await root.getHost(STUB_HOST_ID)).diskUsage).toMatchObject({
			savedSnapshotsBytes: 300,
			automaticSnapshotsBytes: 0,
		});
		await store.snapshots.update(saved.id, (current) => ({ ...current, state: "deleting" }));
		expect((await root.getHost(STUB_HOST_ID)).diskUsage?.savedSnapshotsBytes).toBe(0);
	});

	it("counts a copy of a saved snapshot as saved on each host that has it", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		const ref = `ssnap_${"a".repeat(32)}`;
		const diskOn = (id: string): BackendDiskUsage => ({
			totalBytes: 1_000,
			usedBytes: 300,
			snapshotsBytes: 300,
			snapshotOwnBytes: { [ref]: 100, [`${id}/snap_auto`]: 200 },
			sandboxesBytes: 0,
			imagesBytes: 0,
			templatesBytes: 0,
			bundlesBytes: 0,
			otherBytes: 0,
			measuredAt: 1_700_000_000_000,
		});
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				const [host] = read.hosts ?? [];
				if (host === undefined) throw new Error("no host");
				return { ...read, hosts: ["host_a", "host_b"].map((id) => ({ ...host, id, name: id, diskUsage: diskOn(id) })) };
			},
		};
		const { root } = setup(backend, { store });
		// Taken on one host, and copied to the other under the same ref.
		const snapshot = { id: "snap_1", accountId: "acc_1", kind: "saved", state: "ready", hostId: "host_a", ref };
		await store.snapshots.put(snapshot as StoredSnapshot);
		for (const host of (await root.listHosts()).items) {
			expect(host.diskUsage, host.id).toMatchObject({ savedSnapshotsBytes: 100, automaticSnapshotsBytes: 200 });
			expect((await root.getHost(host.id)).diskUsage, host.id).toEqual(host.diskUsage);
		}
	});

	it("answers a host's room as it is now, and writes it down once a minute", async () => {
		const store = createMemoryStore();
		const stub = createStubBackend();
		let [clock, diskGb] = [Date.now(), 500];
		const held = {
			snapshotsBytes: 0,
			sandboxesBytes: 0,
			imagesBytes: 0,
			templatesBytes: 0,
			bundlesBytes: 0,
			otherBytes: 0,
		};
		const backend: SandboxBackend = {
			...stub,
			capabilities: async () => {
				const read = await stub.capabilities();
				return {
					...read,
					hosts: read.hosts.map((host) => ({
						...host,
						capacity: { ...host.capacity, diskGb },
						diskUsage: { ...held, totalBytes: 1_000, usedBytes: 1_000 - diskGb, measuredAt: clock },
					})),
				};
			},
		};
		const { root } = setup(backend, { store, now: () => clock });
		const kept = async () => (await store.hosts.get(STUB_HOST_ID))?.capacity.diskGb;
		// The second read writes the new record once more, its fields in another order.
		await root.listHosts();
		await root.listHosts();
		const written = vi.spyOn(store.hosts, "update");
		clock += HOST_SEEN_PRECISION_MS - 1;
		diskGb = 400;
		const now = { capacity: { diskGb: 400 }, diskUsage: { usedBytes: 600 } };
		expect((await root.listHosts()).items[0]).toMatchObject(now);
		expect(written).not.toHaveBeenCalled();
		// A change to the host answers it as fresh, though its record has the older.
		expect(await root.updateHost(STUB_HOST_ID, { savedSnapshotBytesLimit: 5 })).toMatchObject(now);
		expect(await kept()).toBe(500);
		clock += 1;
		await root.listHosts();
		expect(await kept()).toBe(400);
	});

	it("sets the public URL join commands use, and goes back to the deployment's own", async () => {
		const { root, tom } = setup();
		const before = await root.getPublicUrl();
		expect(before).toEqual({
			publicUrl: "http://compute.test",
			source: "deployment",
			deploymentUrl: "http://compute.test",
			loopback: false,
		});
		expect((await failure(tom.getPublicUrl())).code).toBe("forbidden");
		expect((await failure(tom.setPublicUrl({ publicUrl: "https://kantel.example.com" }))).code).toBe("forbidden");

		const set = await root.setPublicUrl({ publicUrl: "https://kantel.example.com/" });
		expect(set).toEqual({
			publicUrl: "https://kantel.example.com",
			source: "console",
			deploymentUrl: "http://compute.test",
			loopback: false,
		});
		const token = await root.createHostJoinToken({});
		expect(token.command).toContain(`--url https://kantel.example.com --token ${token.token}`);

		for (const bad of ["kantel.example.com", "ftp://kantel.example.com", "https://kantel.example.com/console"]) {
			expect((await failure(root.setPublicUrl({ publicUrl: bad }))).code).toBe("invalid");
		}
		// A host the URL parser allows but a shell would run, when the join command is pasted.
		for (const bad of [
			"https://$(id).example.com",
			"https://`id`.example.com",
			"http://a;id.example.com",
			"http://a&b.com",
		]) {
			expect((await failure(root.setPublicUrl({ publicUrl: bad }))).code).toBe("invalid");
		}
		expect((await root.getPublicUrl()).publicUrl).toBe("https://kantel.example.com");
		const safe = await root.createHostJoinToken({});
		expect(safe.command).toContain(`--url https://kantel.example.com --token ${safe.token}`);

		expect(await root.setPublicUrl({ publicUrl: "http://127.0.0.1:58090" })).toMatchObject({ loopback: true });
		expect(await root.setPublicUrl({ publicUrl: null })).toEqual(before);
		expect((await root.createHostJoinToken({})).command).toContain("--url http://compute.test --token");
	});

	it("tells a loopback public URL from one other machines can reach", () => {
		for (const url of ["http://127.0.0.1:58090", "http://localhost:8080", "http://[::1]:58090", "http://0.0.0.0"]) {
			expect(isLoopbackUrl(url)).toBe(true);
		}
		for (const url of ["https://kantel.example.com", "http://10.0.0.5:58090", "http://kantel.tail1234.ts.net"]) {
			expect(isLoopbackUrl(url)).toBe(false);
		}
		expect(publicOrigin(" https://Kantel.Example.com/ ")).toBe("https://kantel.example.com");
		// DNS names, ports, IPv4 and IPv6, and an international name in its punycode form.
		expect(publicOrigin("http://10.0.0.5:58090")).toBe("http://10.0.0.5:58090");
		expect(publicOrigin("http://[fd00::5]:58090/")).toBe("http://[fd00::5]:58090");
		expect(publicOrigin("https://kantel.tail1234.ts.net:8443")).toBe("https://kantel.tail1234.ts.net:8443");
		expect(publicOrigin("https://bücher.example")).toBe("https://xn--bcher-kva.example");
		for (const bad of ["https://$(id).example.com", "https://a'b.example.com", "https://a!b.example.com"]) {
			expect(() => publicOrigin(bad)).toThrow("domain name or an IP address");
		}
	});

	it("says which hosts are out of date, updates one, and shows it updating until it's back on the version", async () => {
		const stub = createStubBackend();
		let version = "0.4.1";
		const asked: string[] = [];
		const backend: SandboxBackend = {
			...stub,
			async capabilities() {
				const caps = await stub.capabilities();
				return {
					...caps,
					hosts: caps.hosts.map((host) => ({
						...host,
						version,
						latestVersion: "0.4.2",
						...(version === "0.4.2" ? {} : { updateAvailable: true }),
					})),
				};
			},
			joinedHosts: whole({
				update: async () => undefined,
				async updateAgent(hostId) {
					asked.push(hostId);
					return { version: "0.4.2" };
				},
			}),
		};
		const { root, tom } = setup(backend);
		const listed = await root.listHosts();
		expect(listed.items[0]).toMatchObject({ version: "0.4.1", latestVersion: "0.4.2", updateAvailable: true });
		expect(listed.items[0]?.updating).toBeUndefined();
		// Only the deployment's super-admin updates its hosts.
		expect((await failure(tom.updateHostAgent(STUB_HOST_ID))).code).toBe("forbidden");

		const started = Date.now();
		const updating = await root.updateHostAgent(STUB_HOST_ID);
		expect(asked).toEqual([STUB_HOST_ID]);
		expect(updating.updating).toEqual({ version: "0.4.2", requestedAt: expect.any(Number) });
		expect((await root.getHost(STUB_HOST_ID)).updating?.version).toBe("0.4.2");
		// Ten minutes on without coming back on it, it isn't said to be updating any more.
		const clock = vi.spyOn(Date, "now").mockReturnValue(started + 11 * 60 * 1000);
		try {
			expect((await root.getHost(STUB_HOST_ID)).updating).toBeUndefined();
		} finally {
			clock.mockRestore();
		}
		await root.updateHostAgent(STUB_HOST_ID);
		// Back on the new version: no longer updating, nor out of date.
		version = "0.4.2";
		const back = await root.getHost(STUB_HOST_ID);
		expect(back).toMatchObject({ version: "0.4.2", latestVersion: "0.4.2" });
		expect(back.updating).toBeUndefined();
		expect(back.updateAvailable).toBeUndefined();
	});

	it("ends an update once the host says it failed since it was asked for, and says why", async () => {
		const stub = createStubBackend();
		let updateFailed: { version: string; reason: string; at: number } | undefined;
		const { root } = setup({
			...stub,
			async capabilities() {
				const capabilities = await stub.capabilities();
				return {
					...capabilities,
					hosts: (capabilities.hosts ?? []).map((host) => ({
						...host,
						version: "0.4.1",
						latestVersion: "0.4.2",
						updateAvailable: true,
						...(updateFailed === undefined ? {} : { updateFailed }),
					})),
				};
			},
			joinedHosts: whole({
				update: async () => undefined,
				updateAgent: async () => ({ version: "0.4.2" }),
			}),
		});
		await root.listHosts();
		// Its last one's failure, which its next report no longer has, doesn't end this one.
		updateFailed = { version: "0.4.2", reason: "GitHub is down", at: Date.now() - 60_000 };
		expect((await root.getHost(STUB_HOST_ID)).updateFailed).toEqual(updateFailed);
		await root.updateHostAgent(STUB_HOST_ID);
		const under = await root.getHost(STUB_HOST_ID);
		expect(under.updating?.version).toBe("0.4.2");
		expect(under.updateFailed).toBeUndefined();

		updateFailed = { version: "0.4.2", reason: "it isn't Kantel's", at: Date.now() + 1 };
		const failed = await root.getHost(STUB_HOST_ID);
		expect(failed.updating).toBeUndefined();
		expect(failed.updateFailed).toEqual(updateFailed);
	});

	it("checks for host updates for the super-admin only, where the backend reads releases", async () => {
		const stub = createStubBackend();
		let checks = 0;
		const { root, tom } = setup({
			...stub,
			joinedHosts: whole({
				update: async () => undefined,
				async checkUpdates() {
					checks += 1;
					return checks === 1 ? { checked: true, latestVersion: "0.3.1" } : { checked: false };
				},
			}),
		});
		expect((await failure(tom.checkHostUpdates())).code).toBe("forbidden");
		expect(checks).toBe(0);
		expect(await root.checkHostUpdates()).toEqual({ checked: true, latestVersion: "0.3.1" });
		expect(await root.checkHostUpdates()).toEqual({ checked: false });
		expect((await failure(setup().root.checkHostUpdates())).code).toBe("not_supported");
	});

	it("refuses an update where the backend doesn't update hosts", async () => {
		const { root } = setup();
		expect((await failure(root.updateHostAgent(STUB_HOST_ID))).code).toBe("not_supported");
		// A host the stub reports names no version to run, so it isn't said to be out of date.
		const [host] = (await root.listHosts()).items;
		expect(host?.latestVersion).toBeUndefined();
		expect(host?.updateAvailable).toBeUndefined();
	});
});
