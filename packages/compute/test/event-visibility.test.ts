/** Whose sandboxes' events a caller is listed, and how often the store is asked about memberships for it. */
import { describe, expect, it } from "vitest";
import { memberId } from "../src/auth.ts";
import { createMemoryStore, type StoredEvent, type StoredMember, type StoredSandbox } from "../src/store.ts";
import { setup } from "./service-fixture.ts";

/** An organisation Tom owns and Ann is a member of, with an event of each of its sandboxes, and the reads of memberships. */
async function organisation() {
	const base = createMemoryStore();
	const reads = { one: 0, many: 0 };
	const store: typeof base = {
		...base,
		members: {
			...base.members,
			get: (id) => {
				reads.one += 1;
				return base.members.get(id);
			},
			list: (...asked) => {
				reads.many += 1;
				return base.members.list(...asked);
			},
		},
	};
	const { tom, ann, client } = setup(undefined, { store });
	const { id: accountId } = await tom.createOrganisation({ name: "Acme" });
	await ann.getCaller();
	await store.members.put({
		id: memberId(accountId, "usr_ann"),
		accountId,
		userId: "usr_ann",
		role: "member",
		joinedAt: 1,
	} as StoredMember);
	const say = (sandboxId: string) =>
		store.events.put({
			id: `evt_${sandboxId}`,
			type: "sandbox.running",
			accountId,
			createdAt: Date.now(),
			sandboxId,
			data: {},
		} as StoredEvent);
	const sandbox = async (id: string, ownerUserId: string, visibility: "private" | "organisation" = "private") => {
		await store.sandboxes.put({
			id,
			accountId,
			name: id,
			state: "stopped",
			type: "microvm",
			ownerUserId,
			visibility,
			createdBy: { kind: "user", id: ownerUserId, name: ownerUserId },
			labels: {},
			runs: [],
			capabilities: {},
			createdAt: 1,
		} as unknown as StoredSandbox);
		await say(id);
	};
	for (let n = 0; n < 5; n++) {
		await sandbox(`sbx_ann_${n}`, "usr_ann");
		await sandbox(`sbx_left_${n}`, `usr_left_${n}`);
	}
	await sandbox("sbx_tom", "usr_tom");
	await sandbox("sbx_shared", "usr_ann", "organisation");
	await say("sbx_gone");
	const seen = async (by: typeof tom) => {
		Object.assign(reads, { one: 0, many: 0 });
		const { items } = await by.listEvents({ account: accountId, type: "sandbox.running" });
		return items.map(({ sandboxId }) => sandboxId ?? "").sort();
	};
	return { accountId, tom, ann, client, reads, seen };
}

const LEFT = [0, 1, 2, 3, 4].map((n) => `sbx_left_${n}`);
const ANNS = [0, 1, 2, 3, 4].map((n) => `sbx_ann_${n}`);

describe("listing an account's events", () => {
	it("gives an admin those of sandboxes whose person has left, or that are gone, and no other's private ones", async () => {
		const { tom, ann, reads, seen } = await organisation();
		expect(await seen(tom)).toEqual([...LEFT, "sbx_gone", "sbx_shared", "sbx_tom"].sort());
		// Whose people have left is asked once for all of them, however many they are.
		expect(reads.one).toBeLessThanOrEqual(2);
		expect(reads.many).toBe(1);
		expect(await seen(ann)).toEqual([...ANNS, "sbx_shared"].sort());
	});

	it("gives a key limited to some sandboxes those alone", async () => {
		const { accountId, tom, client, seen } = await organisation();
		const { secret } = await tom.createApiKey({
			account: accountId,
			name: "limited",
			scopes: ["sandboxes:read"],
			sandboxIds: ["sbx_left_0", "sbx_ann_0", "sbx_gone"],
		});
		expect(await seen(client(secret))).toEqual(["sbx_left_0"]);
	});
});
