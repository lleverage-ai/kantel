// Where a client of a sandbox's port is sent: to the object with its host's link, by where the sandbox was placed and on
// which of the host's seats that was read, or to the stack, which refuses what is for a sandbox its host hasn't.
import type { HeldHosts } from "@kantel/hosts/held-hosts";
import type { HostsService } from "@kantel/hosts/service";
import { expect, it } from "vitest";
import { createHostObjects, type HostWay } from "../src/host-ways.ts";

const PLACED = { sandboxId: "sbx_1", hostId: "host_1", createdAt: 5, admission: "adm_1", state: "running" };

/** `welcomedAt`: the host's seat is welcomed as the placement is read, or was before. */
function ways(placement: object | undefined, { held = true, welcomedMeanwhile = false } = {}) {
	let moment = 3;
	const ticket = { sandboxId: "sbx_1", port: 22 };
	const objects = createHostObjects({
		links: {
			held: () => held,
			moment: () => moment,
			seat: (_: string, by: number) => (moment <= by ? "seat_1" : undefined),
		} as unknown as HeldHosts,
		service: {
			sandboxes: {
				async placement() {
					if (welcomedMeanwhile) moment += 1;
					return placement;
				},
			},
			hub: { connected: () => false, expected: () => true },
		} as unknown as HostsService,
		hostStore: { getHost: async () => ({ id: "host_1" }) } as never,
		portsDomain: "ports.test",
		inObject: () => true,
		hostOf: async () => undefined,
		ports: { admit: async () => ({ ...ticket, gated: false }) } as never,
		pages: async () => new Response("the stack's"),
		grants: {
			tunnelTarget: async () => ticket,
			socketGrant: async () => ({ ...ticket, accountId: "acc_1", kind: "ssh" }),
		} as never,
		accountOf: async () => "acc_1",
		stillAllowed: async () => true,
		notRunning: async () => undefined,
	});
	const upgrade = { headers: { upgrade: "websocket" } };
	return {
		tunnel: () => objects.wayTo(new Request("https://kantel.test/v1/hosts/tunnel/a.b", upgrade)),
		socket: () => objects.wayTo(new Request("https://kantel.test/v1/hosts/tunnel/a.b/path", upgrade)),
		page: () => objects.wayTo(new Request("https://name.ports.test/")),
	};
}
const KINDS = ["tunnel", "socket", "page"] as const;
const placed = { hostId: "host_1", createdAt: 5, admission: "adm_1" };

it.each(KINDS)("a %s's names the placement, no more of its record, and the seat it was read on", async (kind) => {
	expect(await ways(PLACED)[kind]()).toMatchObject({ hostId: "host_1", to: kind });
	expect(((await ways(PLACED)[kind]()) as HostWay).sent).toEqual({ placed, seat: "seat_1" });
	// The host said hello as the placement was read, or is still to be back: the object asks.
	expect(((await ways(PLACED, { welcomedMeanwhile: true })[kind]()) as HostWay).sent).toEqual({ placed });
});

it.each(KINDS)("a %s of a sandbox its host hasn't is the stack's to refuse", async (kind) => {
	for (const gone of [undefined, { ...PLACED, state: "lost" }, { ...PLACED, fenced: 1 }]) {
		const way = await ways(gone)[kind]();
		if (kind === "page") expect(await (way as Response).text()).toBe("the stack's");
		else expect(way).toBeUndefined();
	}
});
