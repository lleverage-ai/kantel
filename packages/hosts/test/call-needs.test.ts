// What a call needs of its host holds for the host it is sent to: one that comes back as an older version, between the
// check and the send or under the call, is sent nothing it would drop.
import { KantelError, placementReasonOf } from "@kantel/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fitted } from "../src/call-needs.ts";
import type { HostCallError } from "../src/host-call-error.ts";
import { HOST_FEATURES, type HostEgress, type HostGitSigning } from "../src/protocol.ts";
import { createHostsService, type HostsService } from "../src/service.ts";
import { createMemoryHostStore } from "../src/store.ts";
import { FakeHost, facts } from "./fake-host.ts";
import { HeldPlane } from "./held.ts";

const services: HostsService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.close();
});

const GRANTS: HostEgress = { grants: [{ action: "allow", host: "example.com", rule: "allow example.com" }] };
const PROTECTED: HostEgress = { protected: { version: 1, intercept: ["api.example.com"] } };
const SIGNING: HostGitSigning = { format: "ssh", keyId: "k", fingerprint: "f", publicKey: "p", version: 1 };
const mount = (kind: string) => ({ mounts: [{ kind, path: "/m" }] });

interface Need {
	readonly what: string;
	readonly method: string;
	readonly params: object;
	readonly feature: string;
	/** Why a boot is refused for it. */
	readonly reason?: string;
}

const { egressPolicy, gitSigning } = HOST_FEATURES;
/** What each call carries, and what of its host it needs. */
const NEEDS: readonly Need[] = [
	{ what: "grants", method: "sandbox.egress", params: { egress: GRANTS, revision: 2 }, feature: egressPolicy },
	{
		what: "protected values",
		method: "sandbox.egress",
		params: { egress: PROTECTED, revision: 2 },
		feature: egressPolicy,
	},
	{
		what: "a boot's grants",
		method: "sandbox.resume",
		params: { egress: GRANTS },
		feature: egressPolicy,
		reason: "no_host_enforces_egress",
	},
	{ what: "a signing key", method: "sandbox.signing", params: { signing: SIGNING, version: 1 }, feature: gitSigning },
	{
		what: "a boot's signing key",
		method: "sandbox.start",
		params: { gitSigning: SIGNING },
		feature: gitSigning,
		reason: "no_host_for_type",
	},
	{ what: "a bundle", method: "sandbox.start", params: mount("bundle"), feature: HOST_FEATURES.mountsBundle },
	{ what: "a bucket", method: "sandbox.start", params: mount("bucket"), feature: HOST_FEATURES.mountsBucket },
	{ what: "a manifest", method: "sandbox.start", params: mount("manifest"), feature: HOST_FEATURES.mountsManifest },
	{ what: "a refresh", method: "sandbox.mounts.refresh", params: { sync: true }, feature: HOST_FEATURES.mountsSync },
	{
		what: "a file for where there is none",
		method: "sandbox.files.write",
		params: { path: "/a", data: "YQ==", ifAbsent: true },
		feature: HOST_FEATURES.fileIfAbsent,
	},
];

const ALL = Object.values(HOST_FEATURES);

async function setup(held: boolean) {
	const store = createMemoryHostStore();
	const plane = held ? new HeldPlane() : undefined;
	const service = createHostsService({
		store,
		publicUrl: "https://kantel.test",
		log: () => undefined,
		...(plane === undefined ? {} : { hub: plane.hub }),
	});
	services.push(service);
	const { token } = await service.createJoinToken({ name: "box" });
	const { hostId } = await service.register({ token, facts: facts({}, ALL) });
	const front = (plane?.front ?? service) as HostsService;
	const host = new FakeHost(front, hostId, ALL);
	host.connect();
	await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
	await service.sandboxes.create({ tier: "microvm", sandboxId: "sbx-a" });
	/** The host gone, and back without `feature`. */
	const back = (feature: string) => {
		const older = new FakeHost(
			front,
			hostId,
			ALL.filter((each) => each !== feature),
		);
		for (const [id, sandbox] of host.sandboxes) older.sandboxes.set(id, sandbox);
		host.connection.closed(1006, "gone");
		setTimeout(() => older.connect(), 30);
		return older;
	};
	return { store, service, host, hostId, back };
}

const failure = (call: Promise<unknown>) =>
	call.then(
		() => undefined,
		(error: KantelError | HostCallError) => error,
	);

describe.each([
	["here", false],
	["by an object of its own", true],
] as const)("a call to a host whose link is held %s", (_, held) => {
	it.each(NEEDS)(
		"with $what isn't sent once it is back as a version that can't",
		async ({ method, params, feature, reason }) => {
			const { service, host, hostId, back } = await setup(held);
			// Checked against the host as it was: its link goes as the call is about to be sent.
			const older = back(feature);
			await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(false), { interval: 1 });
			const error = await failure(service.sandboxes.call("sbx-a", method, params));
			expect(error).toBeInstanceOf(KantelError);
			expect(error).toMatchObject({ code: "not_supported" });
			expect(placementReasonOf(error)).toBe(reason);
			for (const each of [host, older]) expect(each.calls.map((call) => call.method)).not.toContain(method);
		},
	);

	it.each(NEEDS)(
		"with $what isn't sent again to such a version, its answer lost",
		async ({ method, params, feature }) => {
			const { service, host, back } = await setup(held);
			let older: FakeHost | undefined;
			host.hold = (called) => {
				if (called !== method) return undefined;
				older = back(feature);
				return new Promise(() => undefined);
			};
			// What came of the first isn't known: it isn't said to have been refused.
			const error = await failure(service.sandboxes.call("sbx-a", method, params));
			expect(error).toMatchObject({ code: "unavailable" });
			expect(older?.calls.map((call) => call.method)).not.toContain(method);
		},
	);
});

describe.each([
	["here", false],
	["by an object of its own", true],
] as const)("an upload for where there is no file, to a host whose link is held %s", (_, held) => {
	const upload = async (service: HostsService, ifAbsent: boolean) => {
		const { stream } = await service.sandboxes.openFile(
			"sbx-a",
			{ path: "/a", op: "write", ...(ifAbsent ? { ifAbsent } : {}) },
			{ data: () => undefined, end: () => undefined },
		);
		stream.write(new TextEncoder().encode("ours"));
		stream.finish();
	};
	const opens = (host: FakeHost) => host.calls.filter(({ method }) => method === "sandbox.files.open").length;

	it("is refused, and nothing sent, once it is back as a version that would replace one", async () => {
		const { service, host, hostId, back } = await setup(held);
		await upload(service, true);
		await vi.waitFor(() => expect(host.files.has("/a")).toBe(true));
		const older = back(HOST_FEATURES.fileIfAbsent);
		older.files.set("/a", new TextEncoder().encode("theirs"));
		await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(false), { interval: 1 });
		// As its link is waited for, and once it is there.
		for (let twice = 0; twice < 2; twice++) {
			expect(await failure(upload(service, true))).toMatchObject({ code: "not_supported" });
		}
		expect(opens(older)).toBe(0);
		expect(new TextDecoder().decode(older.files.get("/a"))).toBe("theirs");
		// Any other upload is as it was.
		await upload(service, false);
		await vi.waitFor(() => expect(new TextDecoder().decode(older.files.get("/a"))).toBe("ours"));
	});

	it("is refused where it is back as one as the stream opens", async () => {
		const { service, host, back } = await setup(held);
		let older: FakeHost | undefined;
		host.hold = (called) => {
			if (called !== "sandbox.files.open") return undefined;
			older = back(HOST_FEATURES.fileIfAbsent);
			return new Promise(() => undefined);
		};
		expect(await failure(upload(service, true))).toMatchObject({ code: "not_supported" });
		expect(older === undefined ? undefined : opens(older)).toBe(0);
	});
});

describe("what a host is sent", () => {
	it.each([
		["sticky disks", "sandbox.create", { stickyDisks: [{}] }, HOST_FEATURES.stickyDisks],
		["a template", "sandbox.create", { template: {} }, HOST_FEATURES.templates],
		["a template's custom image", "sandbox.create", { template: { image: {} } }, HOST_FEATURES.templateImages],
		["a build's custom image", "template.build", { image: {} }, HOST_FEATURES.templateImages],
		["a copy of a build", "template.build", { copy: {} }, HOST_FEATURES.templateImageCopies],
	] as const)("has %s only where it said it can take it", (_, method, params, feature) => {
		expect(fitted("host_1", ALL, method, params)).toEqual(params);
		const without = ALL.filter((each) => each !== feature);
		expect(() => fitted("host_1", without, method, params)).toThrow(
			/^The host host_1 doesn't .*; upgrade its kantel-host$/,
		);
		expect(fitted("host_1", [], method, {})).toEqual({});
	});
});

describe("a host that comes back while its record is read", () => {
	it("is sent a call by what it says now, not by the record read", async () => {
		const { store, service, host, hostId } = await setup(false);
		const older = new FakeHost(service, hostId, []);
		const { getHost } = store;
		let swapped = false;
		store.getHost = async (id) => {
			const read = await getHost(id);
			if (!swapped) {
				swapped = true;
				host.connection.closed(1006, "gone");
				older.connect([...host.sandboxes.values()]);
				await vi.waitFor(() => expect(service.hub.connected(hostId)).toBe(true));
			}
			return read;
		};
		expect(await failure(service.sandboxes.call("sbx-a", "sandbox.egress", { egress: GRANTS }))).toMatchObject({
			code: "not_supported",
		});
		expect(older.calls.map((call) => call.method)).not.toContain("sandbox.egress");
	});
});
