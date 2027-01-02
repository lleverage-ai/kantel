/**
 * Where the host registry keeps its records: hosts, their one-time join tokens, and which host each sandbox is on.
 * They are kept in SQL (SQLite on D1 or a Durable Object, Postgres self-hosted) or in memory, and both behave the same.
 *
 * Secrets are never stored: a join token's row and a host's row hold the SHA-256 of the token or credential. A join
 * token is spent by one conditional update, so two hosts racing with the same token can't both join.
 *
 * The parts are in `store/`, laid out as `@kantel/compute`'s are: each kind of record with its memory store, its
 * statements in a module beside it (`store/placements-sql.ts` by `store/placements.ts`), what those share in
 * `store/memory.ts` and `store/sql.ts`, and the tables, their indexes and their migration in `store/schema.ts`.
 */
import type { SqlDriver } from "@kantel/sql";
import { type HostRecord, type HostRecordsStore, memoryHosts } from "./store/hosts.ts";
import { sqlHosts } from "./store/hosts-sql.ts";
import { type JoinTokensStore, memoryJoinTokens } from "./store/join-tokens.ts";
import { sqlJoinTokens } from "./store/join-tokens-sql.ts";
import { memoryPlacements, type PlacementsStore } from "./store/placements.ts";
import { sqlPlacements } from "./store/placements-sql.ts";

export { admits, type HostRecord, type SaidOn } from "./store/hosts.ts";
export { hostIsntSql } from "./store/hosts-sql.ts";
export type { JoinTokenRecord } from "./store/join-tokens.ts";
export {
	BOOKING_STATES,
	bookedOn,
	type HostPlacementSummary,
	isLeftover,
	type PlacementRecord,
} from "./store/placements.ts";
export { hostsSchema, migrateHosts } from "./store/schema.ts";

/** Every record the host registry keeps. */
export interface HostStore extends JoinTokensStore, HostRecordsStore, PlacementsStore {}

/** Records in memory, for tests and a deployment with no database. */
export function createMemoryHostStore(): HostStore {
	const hosts = new Map<string, HostRecord>();
	return { ...memoryJoinTokens(), ...memoryHosts(hosts), ...memoryPlacements(hosts) };
}

/** Records in SQL. Run `migrateHosts` first. */
export function createSqlHostStore(driver: SqlDriver): HostStore {
	return { ...sqlJoinTokens(driver), ...sqlHosts(driver), ...sqlPlacements(driver) };
}
