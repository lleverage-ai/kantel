/** Which of a sandbox's snapshots is its newest, when one is answered late. */

import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { stopLeft, type TakenSnapshot } from "../src/backend.ts";
import { createStubBackend } from "../src/stub-backend.ts";
import { failure, setup } from "./service-fixture.ts";
import { STORES, sqlTimeout } from "./stores-fixture.ts";

/** The stub, each take answered only once the test lets it, in the order asked. */
function lateTakes() {
	const stub = createStubBackend();
	const answers: (() => void)[] = [];
	const failing = { stops: false };
	return {
		answers,
		failing,
		asked: async (count: number) => {
			while (answers.length < count) await new Promise((resolve) => setTimeout(resolve, 2));
		},
		backend: {
			...stub,
			takeSnapshot: async (...args: Parameters<typeof stub.takeSnapshot>): Promise<TakenSnapshot> => {
				const taken = await stub.takeSnapshot(...args);
				await new Promise<void>((resolve) => answers.push(resolve));
				return taken;
			},
			stop: async (...args: Parameters<typeof stub.stop>) => {
				const stopped = await stub.stop(...args);
				if (failing.stops) throw stopLeft(new KantelError("unavailable", "Its disk couldn't be saved"), "stopped");
				return stopped;
			},
		},
	};
}

describe.each(STORES)("a sandbox's newest snapshot, stored $name", sqlTimeout, ({ make }) => {
	async function taking() {
		const store = await make();
		const late = lateTakes();
		const clock = { at: Date.UTC(2026, 0, 1) };
		const { tom } = setup(late.backend, { store, now: () => clock.at++ });
		const { id } = await tom.createSandbox({ autoStopMinutes: null, wait: true });
		return { ...late, store, tom, id };
	}

	it("stays a stop's when a snapshot asked for before it is answered after", async () => {
		const { tom, id, answers, asked } = await taking();
		const take = tom.takeSnapshot(id, {});
		await asked(1);
		const stopped = await tom.stopSandbox(id, { wait: true });
		answers[0]?.();
		const taken = await take;
		expect(stopped.latestSnapshotId).toBeDefined();
		expect(await tom.getSandbox(id)).toMatchObject({
			latestSnapshotId: stopped.latestSnapshotId,
			latestSnapshotAt: stopped.latestSnapshotAt,
		});
		// History, and older there than the stop's.
		const { items } = await tom.listSnapshots({ sandboxId: id });
		expect(items.map((snapshot) => snapshot.id)).toEqual([stopped.latestSnapshotId, taken.id]);
	});

	it("stays none when the stop couldn't save its disk, or the sandbox was deleted", async () => {
		const { store, tom, id, answers, asked, failing } = await taking();
		const beforeStop = tom.takeSnapshot(id, {});
		await asked(1);
		failing.stops = true;
		await tom.stopSandbox(id, { wait: true }).catch(() => undefined);
		answers[0]?.();
		await beforeStop;
		expect((await store.sandboxes.get(id))?.state).toBe("stopped");
		expect((await store.sandboxes.get(id))?.latestSnapshotId).toBeUndefined();

		await tom.startSandbox(id, { wait: true });
		const beforeDelete = tom.takeSnapshot(id, {});
		await asked(2);
		await tom.deleteSandbox(id);
		const refused = failure(beforeDelete);
		answers[1]?.();
		expect(await refused).toMatchObject({ code: "conflict" });
		expect(await store.snapshots.list({ sandboxId: id })).toEqual([]);
		expect((await store.sandboxes.get(id))?.state).toBe("deleted");
		expect((await store.sandboxes.get(id))?.latestSnapshotId).toBeUndefined();
	});

	it("is the last asked for of two taken at once, whichever is answered first", async () => {
		for (const [first, second] of [
			[0, 1],
			[1, 0],
		] as const) {
			const { tom, id, answers, asked } = await taking();
			const takes = [tom.takeSnapshot(id, {})];
			await asked(1);
			takes.push(tom.takeSnapshot(id, {}));
			await asked(2);
			answers[first]?.();
			await takes[first];
			answers[second]?.();
			const last = await takes[1];
			await Promise.all(takes);
			expect((await tom.getSandbox(id)).latestSnapshotId).toBe(last?.id);
		}
	});
});
