/** The stores a test of races between gateways runs on, in memory and in SQL. */
import { pgliteDatabase } from "@kantel/sql/testing";
import { afterEach } from "vitest";
import { createSqlComputeStore, migrateComputeStore } from "../src/sql-store.ts";
import { type ComputeStore, createMemoryStore } from "../src/store.ts";

/** The stores the deletion races are run on: they coordinate only through the store, so each must hold them off. */
const databases: { close(): Promise<void> }[] = [];
afterEach(async () => {
	for (const database of databases.splice(0)) await database.close();
});
export const STORES: readonly { readonly name: string; readonly make: () => Promise<ComputeStore> }[] = [
	{ name: "in memory", make: async () => createMemoryStore() },
	{
		name: "in SQL",
		make: async () => {
			const database = await pgliteDatabase.open();
			databases.push(database);
			await migrateComputeStore(database.driver);
			return createSqlComputeStore(database.driver);
		},
	},
];
export const sqlTimeout = pgliteDatabase.testTimeoutMs === undefined ? {} : { timeout: pgliteDatabase.testTimeoutMs };
