// What a host has said is kept only while it is still to be taken, only the newest of each sandbox, and only so much of it.
import { describe, expect, it } from "vitest";
import { createPendingReports, type HostReport } from "../src/pending-reports.ts";
import { barrier } from "./barrier.ts";

/** Reports by name, each failing while it is in `away`, and what came of their tries. */
function setup() {
	const away = new Set<string>();
	const tried: string[] = [];
	const failures: string[] = [];
	const names = new Map<HostReport, string>();
	const pending = createPendingReports((report, _, kept) =>
		failures.push(`${names.get(report)} ${kept ? "kept" : "dropped"}`),
	);
	const report = (name: string, said: Partial<HostReport> & { readonly until?: Promise<void> } = {}): HostReport => {
		const { until, ...rest } = said;
		const made: HostReport = {
			sandboxId: "sbx-a",
			...rest,
			async take(again) {
				tried.push(again ? `${name} again` : name);
				await until;
				if (away.has(name)) throw new Error("the store is away");
			},
		};
		names.set(made, name);
		return made;
	};
	return { away, tried, failures, pending, report };
}

describe("what a host has said of a sandbox", () => {
	it("is taken again until it is taken, and then no more", async () => {
		const { away, tried, pending, report } = setup();
		away.add("exit");
		await pending.event(report("exit"));
		await pending.retry();
		away.clear();
		await pending.retry();
		await pending.retry();
		expect(tried).toEqual(["exit", "exit again", "exit again"]);
	});

	it("is taken no more once the host has said more of it, whether that could be taken or not", async () => {
		for (const fails of [true, false]) {
			const { away, tried, pending, report } = setup();
			away.add("exit");
			if (fails) away.add("running");
			await pending.event(report("exit"));
			await pending.event(report("running"));
			tried.length = 0;
			await pending.retry();
			expect(tried).toEqual(fails ? ["running again"] : []);
		}
	});

	it("is dropped where it fails only once the host has said more, and that is taken", async () => {
		for (const again of [true, false]) {
			const { away, tried, failures, pending, report } = setup();
			const late = barrier();
			away.add("exit");
			const exit = report("exit", { until: late.pass() });
			let trying = pending.event(exit);
			if (again) {
				late.open();
				await trying;
				const later = barrier();
				Object.assign(exit, {
					take: async () => {
						await later.pass();
						throw new Error("the store is away");
					},
				});
				trying = pending.retry();
				await later.entered;
				await pending.event(report("running"));
				later.open();
			} else {
				await pending.event(report("running"));
				expect(pending.isNewest(exit)).toBe(false);
				late.open();
			}
			await trying;
			expect(failures.at(-1)).toBe("exit dropped");
			tried.length = 0;
			await pending.retry();
			expect(tried).toEqual([]);
		}
	});

	it("isn't taken twice at once by two heartbeats", async () => {
		const { away, tried, pending, report } = setup();
		const slow = barrier();
		away.add("exit");
		const exit = report("exit");
		await pending.event(exit);
		Object.assign(exit, {
			take: () => {
				tried.push("slow");
				return slow.pass();
			},
		});
		const first = pending.retry();
		await slow.entered;
		await pending.retry();
		slow.open();
		await first;
		expect(tried).toEqual(["exit", "slow"]);
	});

	it("isn't taken again where the host says more as it waits its turn on a heartbeat", async () => {
		const { away, tried, pending, report } = setup();
		const slow = barrier();
		const ids = Array.from({ length: 20 }, (_, n) => `sbx-${n}`);
		for (const sandboxId of ids) away.add(sandboxId);
		const reports = ids.map((sandboxId) => report(sandboxId, { sandboxId }));
		await pending.hello(reports);
		// The first of them hold up the last.
		for (const held of reports.slice(0, 10)) Object.assign(held, { take: () => slow.pass() });
		tried.length = 0;
		const again = pending.retry();
		await slow.entered;
		await pending.event(report("newer", { sandboxId: "sbx-19" }));
		slow.open();
		await again;
		expect(tried).toContain("sbx-18 again");
		expect(tried).not.toContain("sbx-19 again");
	});

	it("in its hello is older than what an event said before the hello was taken", async () => {
		const { away, tried, pending, report } = setup();
		away.add("hello").add("event");
		await pending.event(report("event"));
		await pending.hello([report("hello")]);
		tried.length = 0;
		await pending.retry();
		expect(tried).toEqual(["event again"]);
	});

	it("isn't replaced by what it says of another machine made under the same ID", async () => {
		const { away, tried, pending, report } = setup();
		away.add("exit");
		await pending.event(report("exit", { admission: "adm_now" }));
		await pending.event(report("deleted", { admission: "adm_earlier", once: true }));
		tried.length = 0;
		await pending.retry();
		expect(tried).toEqual(["exit again"]);
	});

	it("isn't kept where there is nothing more to take of it", async () => {
		const { away, tried, failures, pending, report } = setup();
		away.add("exit").add("deleted");
		await pending.event(report("exit"));
		await pending.event(report("deleted", { once: true }));
		expect(failures).toEqual(["exit kept", "deleted dropped"]);
		tried.length = 0;
		await pending.retry();
		expect(tried).toEqual([]);
	});
});

it("keeps one for each sandbox of its hello, and only so many more of others it names", async () => {
	const { away, tried, pending, report } = setup();
	away.add("hello").add("event");
	await pending.hello(Array.from({ length: 50 }, (_, n) => report("hello", { sandboxId: `sbx-placed-${n}` })));
	for (let n = 0; n < 3_000; n++) await pending.event(report("event", { sandboxId: `sbx-named-${n}` }));
	tried.length = 0;
	await pending.retry();
	expect(tried.filter((name) => name === "hello again")).toHaveLength(50);
	expect(tried.filter((name) => name === "event again")).toHaveLength(1_000);
});
