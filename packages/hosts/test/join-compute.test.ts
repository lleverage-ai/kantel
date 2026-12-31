import type { BaseImageIndex, ComputeService } from "@kantel/compute";
import { describe, expect, it } from "vitest";
import type { HostComputeLink } from "../src/compute-link.ts";
import { type JoinComputeOptions, joinCompute } from "../src/join-compute.ts";

const INDEX: BaseImageIndex = {
	images: [
		{
			name: "host",
			repository: "https://images.test/host",
			channels: { stable: "sha256:1" },
			versions: [{ version: "host-images-1", digest: "sha256:1" }],
		},
	],
} as never;

/** The link as joined to a service that notes each call of it, and those notes. */
function joined(options: Partial<JoinComputeOptions> = {}) {
	const calls: unknown[][] = [];
	const service = new Proxy({} as ComputeService, {
		get:
			(_, name) =>
			async (...args: unknown[]) =>
				void calls.push([name, ...args]),
	});
	const given: HostComputeLink[] = [];
	joinCompute({ useCompute: (link) => given.push(link) }, service, {
		baseImages: undefined,
		attributionKey: undefined,
		onConnection: (hostId, connected) => calls.push(["onConnection", hostId, connected]),
		onUsage: () => calls.push(["onUsage"]),
		...options,
	});
	return { calls, link: given[0] as HostComputeLink };
}

describe("joinCompute", () => {
	it("tells the gateway of a connection before the compute service", async () => {
		const { calls, link } = joined();
		await link.hostConnection?.("host_a", true);
		expect(calls).toEqual([
			["onConnection", "host_a", true],
			["reportHostConnection", "host_a", true],
		]);
	});

	it("passes on that a usage tick was shared, and tells the gateway of readings only", async () => {
		const { calls, link } = joined();
		const empty = { sandboxes: [] } as never;
		await link.recordUsage?.("host_a", empty, { shared: true });
		expect(calls).toEqual([["recordUsage", "host_a", empty, { shared: true }]]);
		await link.recordUsage?.("host_a", { sandboxes: [{}] } as never);
		expect(calls[1]).toEqual(["onUsage"]);
	});

	it("passes on snapshot sizes always, and images and bases only with image patching on", async () => {
		const off = joined().link;
		expect(off.recordSnapshotSizes).toBeDefined();
		expect([off.images, off.recordBases]).toEqual([undefined, undefined]);
		const on = joined({ baseImages: { indexUrl: "https://example.test", index: async () => INDEX } }).link;
		expect(on.recordBases).toBeDefined();
		expect(await on.images?.()).toMatchObject({ version: "host-images-1", url: "https://images.test/host" });
	});
});
