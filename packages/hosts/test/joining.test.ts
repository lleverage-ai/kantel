/** A host joining an account, where its token stops being good, or can't be asked about, as it does. */
import { KantelError, systemClock } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { createJoining } from "../src/joining.ts";
import { createMemoryHostStore } from "../src/store.ts";

async function joins(stillGood: () => Promise<boolean>) {
	const store = createMemoryHostStore();
	const joining = createJoining({ store, publicUrl: "https://kantel.test", clock: systemClock, log: () => undefined });
	joining.useJoinTokens({
		spendJoinToken: async () => ({ id: "hjt_1", labels: {}, accountId: "acc_1" }),
		stillGood,
	});
	const answer = await joining.register({ token: "kth_a" }).catch((error: unknown) => error);
	return { answer, revoked: (await store.listHosts()).map((host) => host.revoked) };
}

describe("a host joining an account", () => {
	it("is joined while its token is good", async () => {
		const { answer, revoked } = await joins(async () => true);
		expect(answer).toHaveProperty("credential");
		expect(revoked).toEqual([false]);
	});

	it("is left revoked where its token has stopped being good, or can't be asked about", async () => {
		const closed = await joins(async () => false);
		expect(closed.answer).toMatchObject({ code: "forbidden" });
		expect(closed.revoked).toEqual([true]);
		const unasked = await joins(async () => {
			throw new KantelError("unavailable", "the store is away");
		});
		expect(unasked.answer).toMatchObject({ code: "unavailable" });
		expect(unasked.revoked).toEqual([true]);
	});
});
