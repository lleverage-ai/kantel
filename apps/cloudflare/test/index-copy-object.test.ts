import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The copy of a large compute store in a real Durable Object (workerd, through Miniflare): its SQL is the platform's to
 * allow or refuse (triggers, renames), and what a reset keeps is the platform's too.
 */
const OBJECT = `
	import { DurableObject } from "cloudflare:workers";
	import { createSqlComputeStore, migrateComputeStore, pendingIndexChanges } from "@kantel/compute/sql";
	import { objectSqlDriver } from "./src/audit-outbox.ts";
	import { createIndexCopier } from "./src/index-copy.ts";

	const environment = (id, name) => ({ id, accountId: "acc", name });

	export class Store extends DurableObject {
		async fetch(request) {
			const { storage } = this.ctx;
			const { pathname, searchParams } = new URL(request.url);
			const driver = objectSqlDriver(storage.sql, (work) => storage.transactionSync(work), { sync: () => storage.sync() });
			const { environments } = createSqlComputeStore(driver);
			const copier = (stopAfter) => {
				let left = stopAfter;
				let work;
				const made = createIndexCopier(
					{
						sql: { databaseSize: 1, exec: (query, ...bindings) => storage.sql.exec(query, ...bindings) },
						kv: storage.kv,
						transactionSync: (work) => storage.transactionSync(work),
						sync: async () => {
							// As the platform resets one: at once, with what it last wrote not kept.
							if (left-- === 0) this.ctx.abort("exceeded its memory limit");
							await storage.sync();
						},
					},
					{ background: (running) => (work = running) },
				);
				return { begin: () => made.begin(), goOn: async () => { const more = made.goOn(); await work; return more; } };
			};
			if (pathname === "/seed") {
				await migrateComputeStore(driver);
				storage.sql.exec("DROP INDEX compute_api_records_events_by_sandbox_seq");
				storage.sql.exec("INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES ('accounts', 'acc', 1, 1, '{}')");
				for (let n = 0; n < 400; n++) await environments.insert(environment("env_" + n, "name_" + n));
				copier().begin();
			}
			if (pathname === "/go-on") return Response.json(await copier(Number(searchParams.get("stopAfter"))).goOn());
			if (pathname === "/write") {
				const n = Number(searchParams.get("n"));
				await environments.insert(environment("new_" + n, "new_" + n));
				await environments.update("env_" + n, (from) => ({ ...from, name: "changed_" + n }));
				await environments.delete("env_" + (399 - n));
				return Response.json(await environments.insert(environment("same", "changed_" + n)).catch((error) => error.name));
			}
			return Response.json({
				missing: (await pendingIndexChanges(driver)).length,
				tables: storage.sql.exec("SELECT name FROM sqlite_master WHERE type IN ('table', 'trigger') AND name LIKE 'compute%' ORDER BY name").toArray().map(({ name }) => name),
				names: (await environments.list()).map(({ name }) => name),
			});
		}
	}

	export default { fetch: (request, env) => env.STORE.get(env.STORE.idFromName("store")).fetch(request) };
`;

describe("copying the compute store to its new indexes in a Durable Object", { timeout: 60_000 }, () => {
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

	const ask = async (path: string): Promise<unknown> => {
		const response = await miniflare.dispatchFetch(`http://store.test${path}`);
		return response.ok ? response.json() : response.status;
	};

	it("ends with every record and index, however often the object is reset", async () => {
		const names = Array.from({ length: 400 }, (_, n) => `name_${n}`);
		await ask("/seed");
		let resets = 0;
		for (let n = 0, more: unknown = true; more !== false; n++) {
			expect(n).toBeLessThan(40);
			// The run's own count, a part, and the next part lost.
			more = await ask("/go-on?stopAfter=2");
			if (more === 500) resets += 1;
			expect(await ask(`/write?n=${n}`)).toBe("UniqueViolation");
			names[n] = `changed_${n}`;
			names[399 - n] = "";
			names.push(`new_${n}`);
		}
		expect(resets).toBeGreaterThan(5);
		expect(await ask("/")).toEqual({
			missing: 0,
			tables: ["compute_api_records", "compute_api_records_index_names"],
			names: names.filter((name) => name !== ""),
		});
	});
});
