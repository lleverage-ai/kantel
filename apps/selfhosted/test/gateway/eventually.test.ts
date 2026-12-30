import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { eventually } from "./eventually.ts";

it("waits until a check passes, and fails as it last did", async () => {
	let tries = 0;
	expect(
		await eventually(() => {
			tries++;
			expect(tries).toBe(3);
			return "passed";
		}),
	).toBe("passed");
	await expect(eventually(() => Promise.reject(new Error("still not")), 30)).rejects.toThrow("still not");
});

it("is what these tests wait with, as Bun runs them too and has no `vi.waitFor` or `expect.poll`", () => {
	const directory = new URL("./", import.meta.url);
	const using = readdirSync(directory)
		.filter((name) => name.endsWith(".ts") && !name.startsWith("eventually."))
		.filter((name) => /\bvi\.wait(For|Until)\(|\bexpect\.poll\(/.test(readFileSync(new URL(name, directory), "utf8")));
	expect(using).toEqual([]);
});
