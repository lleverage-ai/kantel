import { describe, expect, it } from "vitest";
import { checkStack } from "../scripts/check-stack.ts";

/** Asks a stack object that says each of `answers` in turn, the last one for ever, on a clock that only waiting moves. */
async function against(answers: readonly (() => Response)[], timeoutMs = 60_000) {
	let at = 0;
	let asked = 0;
	const log: string[] = [];
	const outcome = await checkStack({
		origin: "https://app.example.test",
		version: "new",
		timeoutMs,
		fetch: async () => (answers[Math.min(asked++, answers.length - 1)] as () => Response)(),
		wait: async (ms) => {
			at += ms;
		},
		now: () => at,
		log: (line) => log.push(line),
	}).then(
		() => "passed",
		(error: Error) => error.message,
	);
	return { outcome, asked, at, log };
}
const running = (version: string) => () => Response.json({ ok: true, version });
const down = () => Response.json({ error: { code: "unavailable" } }, { status: 503 });
const lost = () => {
	throw new Error("connection reset");
};

describe("the deploy's check of the stack object", () => {
	it("waits through the old version, its restart and a dropped connection for the new one", async () => {
		const { outcome, asked, log } = await against([running("old"), running("old"), down, lost, running("new")]);
		expect(outcome).toBe("passed");
		expect(asked).toBe(5);
		expect(log).toHaveLength(4);
	});

	it("fails with what it last said when the new version never answers", async () => {
		const failed = await against([running("old"), down]);
		expect(failed.outcome).toBe("The stack object answers HTTP 503, not new, after the deploy");
		expect(failed.at).toBeLessThanOrEqual(60_000);
		expect((await against([running("old")])).outcome).toContain("runs old");
		// A gateway from before it said, or anything else in front of it, isn't it.
		expect((await against([() => new Response("<html>")])).outcome).toContain("runs undefined");
	});
});
