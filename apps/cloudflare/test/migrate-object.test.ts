import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The compute store's migration in a real Durable Object (workerd, through Miniflare). `node:sqlite` can't stand in for
 * it here: there every batch is a commit, where an object keeps batches with no wait between them as one transaction.
 */
const OBJECT = `
	import { DurableObject } from "cloudflare:workers";
	import { migrateComputeStore } from "@kantel/compute/sql";
	import { objectSqlDriver } from "./src/audit-outbox.ts";

	export class Store extends DurableObject {
		async fetch(request) {
			const { storage } = this.ctx;
			const { pathname, searchParams } = new URL(request.url);
			const own = objectSqlDriver(storage.sql, (work) => storage.transactionSync(work), {
				sync: () => storage.sync(),
			});
			const stop = () => this.ctx.abort("exceeded its CPU time limit");
			let flushes = 0;
			let left = Number(searchParams.get("stopAfter") ?? Number.POSITIVE_INFINITY);
			const driver = {
				...own,
				async flush() {
					flushes += 1;
					await own.flush();
				},
				async batch(statements) {
					// Stopped as the platform stops an object that has used its CPU: at once, with nothing more kept.
					if (statements.some(({ sql }) => sql.includes("INDEX IF NOT EXISTS")) && left-- === 0) {
						stop();
						await new Promise(() => {});
					}
					await own.batch(statements);
				},
			};
			if (pathname === "/migrate") await migrateComputeStore(driver);
			const [{ indexes }] = await own.query(
				"SELECT count(*) AS indexes FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL",
			);
			return Response.json({ indexes, flushes });
		}
	}

	export default { fetch: (request, env) => env.STORE.get(env.STORE.idFromName("store")).fetch(request) };
`;

describe("the compute store's migration in a Durable Object", { timeout: 60_000 }, () => {
	let miniflare: Miniflare;

	beforeAll(async () => {
		const bundle = await build({
			stdin: { contents: OBJECT, resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "js" },
			bundle: true,
			write: false,
			format: "esm",
			target: "es2024",
			conditions: ["workerd", "worker"],
			external: ["cloudflare:*", "node:*"],
			logLevel: "silent",
		});
		miniflare = new Miniflare(
			convertV4MiniflareOptions({
				modules: true,
				script: bundle.outputFiles[0]?.text ?? "",
				compatibilityDate: "2026-10-01",
				compatibilityFlags: ["nodejs_compat"],
				durableObjects: { STORE: { className: "Store", useSQLite: true } },
			}),
		);
		await miniflare.ready;
	}, 60_000);

	afterAll(() => miniflare?.dispose());

	const ask = async (path: string) => {
		const response = await miniflare.dispatchFetch(`http://store.test${path}`);
		return response.ok ? ((await response.json()) as { indexes: number; flushes: number }) : response.status;
	};

	it("keeps each index it built before the object was stopped, and goes on from there", async () => {
		expect(await ask("/migrate?stopAfter=3")).toBe(500);
		expect(await ask("/")).toEqual({ indexes: 3, flushes: 0 });

		const finished = await ask("/migrate");
		if (typeof finished === "number") throw new Error(`answered ${finished}`);
		expect(finished.indexes).toBeGreaterThan(3);
		expect(finished.flushes).toBe(finished.indexes - 3);

		// A start with nothing to build waits for nothing.
		expect(await ask("/migrate")).toEqual({ indexes: finished.indexes, flushes: 0 });
	});
});
