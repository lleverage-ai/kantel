import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { computeStoreSchema } from "../src/sql-store.ts";

/**
 * Every index of the compute store as a store out there may have it. One is looked for by its name alone, so a new
 * definition under an old name never reaches a store that has the old one. To change an index that is on `main`, give the
 * new one a new name and drop the old; then write this file again with `UPDATE_INDEX_DEFINITIONS=1`.
 */
const FILE = fileURLToPath(new URL("./index-definitions.json", import.meta.url));

const indexes = (dialect: "sqlite" | "postgres") =>
	Object.fromEntries(
		computeStoreSchema(dialect).flatMap((sql) => {
			const name = /^CREATE (?:UNIQUE )?INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
			return name === undefined ? [] : [[name, sql]];
		}),
	);

describe("the compute store's indexes", () => {
	if (process.env.UPDATE_INDEX_DEFINITIONS === "1" || !existsSync(FILE)) {
		const all = { sqlite: indexes("sqlite"), postgres: indexes("postgres") };
		writeFileSync(FILE, `${JSON.stringify(all, null, "\t")}\n`);
	}
	const kept = JSON.parse(readFileSync(FILE, "utf8")) as Record<"sqlite" | "postgres", Record<string, string>>;
	for (const dialect of ["sqlite", "postgres"] as const) {
		it(`on ${dialect}, are as they were under the names they had, and any gone are dropped`, () => {
			const now = indexes(dialect);
			const dropped = computeStoreSchema(dialect).filter((sql) => sql.startsWith("DROP INDEX"));
			for (const [name, sql] of Object.entries(kept[dialect])) {
				if (name in now) expect(now[name], `${name} changed: give the new one a new name`).toBe(sql);
				else expect(dropped, `${name} is gone but never dropped`).toContain(`DROP INDEX IF EXISTS ${name}`);
			}
			expect(Object.keys(now).sort(), "write index-definitions.json again").toEqual(Object.keys(kept[dialect]).sort());
		});
	}
});
