import { KantelError } from "@kantel/contracts";
import { describe, expect, it } from "vitest";
import { BACKGROUND_ERROR_LOG_MS, createGatewayWork } from "../src/work.ts";

describe("createGatewayWork", () => {
	it("logs named background rejections rate-limited per name without leaking error messages", async () => {
		let clock = 1_000_000;
		const lines: string[] = [];
		const work = createGatewayWork({
			now: () => clock,
			onError: (line) => lines.push(line),
		});

		const secret = "ksk_super_secret_token_12345";
		work.keepGoing(Promise.reject(new KantelError("unavailable", `failed with ${secret}`)), "templates");
		work.keepGoing(Promise.reject(new Error(`boom ${secret}`)), "templates");
		work.keepGoing(Promise.reject(new TypeError(`bad ${secret}`)), "templates");
		work.keepGoing(Promise.reject(new Error(`other ${secret}`)), "sticky-disks");
		await work.idle();

		expect(lines).toEqual([
			expect.stringMatching(/^kantel: background work "templates" failed \(unavailable\) at .*work\.test\.ts:\d+:\d+/),
			expect.stringMatching(/^kantel: background work "sticky-disks" failed \(Error\) at .*work\.test\.ts:\d+:\d+/),
		]);
		for (const line of lines) expect(line).not.toContain(secret);

		// Once the rate-limit window elapses, the next failure reports the suppressed count.
		clock += BACKGROUND_ERROR_LOG_MS;
		work.keepGoing(Promise.reject(new RangeError("still failing")), "templates");
		await work.idle();
		expect(lines).toHaveLength(3);
		expect(lines[2]).toMatch(/^kantel: background work "templates" failed \(RangeError; 2 earlier suppressed\) at /);
	});

	it("waits for captured background work within the bound and does not hang on stalled work", async () => {
		const work = createGatewayWork({ onError: () => undefined });
		let finished = false;
		let chained = false;

		const captured = work.capture();
		work.keepGoing(
			(async () => {
				await new Promise((resolve) => setTimeout(resolve, 10));
				finished = true;
				work.keepGoing(
					(async () => {
						await new Promise((resolve) => setTimeout(resolve, 10));
						chained = true;
					})(),
					"chained",
				);
			})(),
			"fast",
		);
		await captured.settle(1_000);
		expect(finished).toBe(true);
		expect(chained).toBe(true);

		// A stalled promise is bounded by settle(limitMs) rather than blocking indefinitely.
		let releaseStalled!: () => void;
		const stalled = new Promise<void>((resolve) => {
			releaseStalled = resolve;
		});
		const bounded = work.capture();
		work.keepGoing(stalled, "stalled");
		const start = Date.now();
		await bounded.settle(25);
		expect(Date.now() - start).toBeLessThan(500);
		releaseStalled();
		await work.idle();
	});
});
