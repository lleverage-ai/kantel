// The hosts' own suites again, with every host's link held apart from the service (held-hosts.ts, link-holder.ts) rather
// than by it: a link held elsewhere is to be told from one held here by nothing the service does.
import { vi } from "vitest";
import type { HostsServiceOptions } from "../src/service.ts";
import { HeldPlane } from "./held.ts";

vi.mock("../src/service.ts", async (original) => {
	const real = await original<typeof import("../src/service.ts")>();
	return {
		...real,
		createHostsService(options: HostsServiceOptions) {
			// Replicas have a hub of their own (cluster.ts).
			if (options.cluster !== undefined) return real.createHostsService(options);
			const { heartbeatDeadlineMs } = options;
			const plane = new HeldPlane(heartbeatDeadlineMs === undefined ? {} : { heartbeatDeadlineMs });
			const service = real.createHostsService({ ...options, hub: plane.hub });
			return { ...service, hub: { ...service.hub, ...plane.front.hub } };
		},
	};
});

await import("./host-calls.test.ts");
await import("./service.test.ts");
await import("./move.test.ts");
await import("./reports-in-order.test.ts");
