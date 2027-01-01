/**
 * The compute plane's records in SQL (Postgres self-hosted, SQLite on D1 or `node:sqlite`), so a gateway keeps them
 * across restarts and several gateways over one database share them. It behaves as the memory store does
 * (`store.ts`): records copied in and out, `list` oldest first by first insertion, and `update` and `insert`
 * atomic.
 *
 * Every collection is rows of one table, `compute_api_records`: its kind (the collection's name), its ID, `seq` (when
 * it was first put, which a replace keeps), `version` (bumped on every write) and the record as JSON. The `SqlDriver`
 * has no interactive transactions (D1 has none), so `update` is optimistic: it reads the record and its version,
 * changes it, and writes it only if the version is still the one it read, else reads again and retries.
 *
 * It keeps exactly what the memory store keeps: secrets as their SHA-256 hex, except a webhook's signing secret and a
 * device sign-in's key secret until it is collected, and environments' protected values and secret files sealed with
 * the deployment's key. Nothing here logs a record. A new collection is a new kind in the same table, so it needs no
 * migration.
 *
 * The parts are in `store/`: each kind's statements in a module beside its memory store (`store/webhooks-sql.ts` by
 * `store/webhooks.ts`), what they share in `store/sql.ts`, and the table, its indexes and their migrations in
 * `store/schema.ts`.
 *
 * It is `persistent`: the service seals nothing without the deployment's own secrets key.
 */
import type { SqlDriver } from "@kantel/sql";
import { sqlCommands } from "./store/commands-sql.ts";
import { sqlDiskHolders } from "./store/disk-holders-sql.ts";
import { sqlEgress } from "./store/egress-sql.ts";
import { sqlEnvironments } from "./store/environments-sql.ts";
import { sqlEvents } from "./store/events-sql.ts";
import { sqlExpiry } from "./store/expiry-sql.ts";
import { sqlHosts } from "./store/hosts-sql.ts";
import { sqlIdempotency } from "./store/idempotency-sql.ts";
import { sqlKeys } from "./store/keys-sql.ts";
import { sqlMounts } from "./store/mounts-sql.ts";
import { sqlOwnerWrites } from "./store/owners-sql.ts";
import { sqlPeople } from "./store/people-sql.ts";
import { sqlPolicyChanges } from "./store/policy-changes-sql.ts";
import { sqlRunners } from "./store/runners-sql.ts";
import { sqlSandboxPlaces } from "./store/sandbox-places-sql.ts";
import { sqlSandboxSweep } from "./store/sandbox-sweep-sql.ts";
import { sqlSandboxes } from "./store/sandboxes-sql.ts";
import { sqlSnapshots } from "./store/snapshots-sql.ts";
import { sqlCollection, sqlCursors } from "./store/sql.ts";
import { sqlStickyDisks } from "./store/sticky-disks-sql.ts";
import { sqlTemplates } from "./store/templates-sql.ts";
import { sqlUsage } from "./store/usage-sql.ts";
import { sqlWebhooks } from "./store/webhooks-sql.ts";
import type { ComputeStore } from "./store.ts";

export { computeStoreSchema, type IndexChange, migrateComputeStore, pendingIndexChanges } from "./store/schema.ts";
export { sqlCollection } from "./store/sql.ts";

/** A `ComputeStore` in SQL. Run `migrateComputeStore` first. */
export function createSqlComputeStore(driver: SqlDriver): ComputeStore {
	return {
		persistent: true,
		...sqlPeople(driver),
		...sqlKeys(driver),
		...sqlHosts(driver),
		...sqlRunners(driver),
		...sqlMounts(driver),
		...sqlSandboxes(driver),
		...sqlSandboxPlaces(driver),
		...sqlSandboxSweep(driver),
		...sqlUsage(driver),
		...sqlEvents(driver),
		...sqlWebhooks(driver),
		...sqlCommands(driver),
		...sqlSnapshots(driver),
		...sqlEgress(driver),
		...sqlEnvironments(driver),
		...sqlTemplates(driver),
		...sqlStickyDisks(driver),
		...sqlDiskHolders(driver),
		...sqlIdempotency(driver),
		...sqlExpiry(driver),
		...sqlPolicyChanges(driver),
		...sqlCursors(driver),
		accounts: sqlCollection(driver, "accounts"),
		members: sqlCollection(driver, "members"),
		invites: sqlCollection(driver, "invites"),
		telemetry: sqlCollection(driver, "telemetry"),
		settings: sqlCollection(driver, "settings"),
		deletions: sqlCollection(driver, "deletions"),
		departures: sqlCollection(driver, "departures"),
		organisationDeletions: sqlCollection(driver, "organisationDeletions"),
		ownerWrites: sqlOwnerWrites(driver),
	};
}
