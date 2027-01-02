/**
 * The control plane's hot reads each seek into `compute_api_records` by an index that narrows the rows to the ones they
 * want, rather than walking every record of their kind. On both SQLite (the hosted stack object's) and Postgres
 * (self-hosted, tested via PGlite with `ANALYZE`), every hot read here is the one a call site makes, with the same
 * fields and states, and must use the index that serves it rather than scanning the table or the whole kind.
 * The answers are checked against the memory store's on both, beside the plans.
 */
import type { SqlDriver, SqlValue } from "@kantel/sql";
import { nodeSqliteDatabase, pgliteDatabase } from "@kantel/sql/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSqlComputeStore, migrateComputeStore, pendingIndexChanges, sqlCollection } from "../src/sql-store.ts";
import { ACCOUNT_OPEN } from "../src/store/sql.ts";
import {
	type AnyOf,
	memoryCollection,
	type StoredSandbox,
	SWEEP_SANDBOX_STATES,
	sweepSummaryOf,
	UniqueViolation,
} from "../src/store.ts";
import { openAccounts } from "./accounts-fixture.ts";

/** The fields these reads filter by, on every kind they read. */
interface Row {
	readonly id: string;
	readonly accountId?: string;
	readonly owner?: string;
	readonly ownerUserId?: string;
	readonly userId?: string;
	readonly hostId?: string;
	readonly objectId?: string;
	readonly state?: string;
	readonly stage?: string;
	readonly name?: string;
	readonly kind?: string;
	readonly secretHash?: string;
	readonly ref?: string;
	readonly memory?: boolean;
	readonly enabled?: boolean;
	readonly sandboxId?: string;
	readonly templateId?: string;
	readonly diskId?: string;
	readonly integrationId?: string;
	readonly userCode?: string;
	readonly personalUserCode?: string;
}

/** Every sandbox state but `deleted`, as `listSandboxes` and `undeleted` read them (`LISTED_STATES`). */
const LISTED = ["starting", "running", "stopping", "stopped", "paused", "moving", "error", "lost", "deleting"];
/** A host's sandboxes as its usage tick reads them (`PLACED_STATES`). */
const PLACED = ["starting", "running", "stopping", "stopped", "paused", "moving", "error"];
/** What `markLostHosts` reads across every host (`LOSABLE` and `lost`). */
const LOSABLE_OR_LOST = ["starting", "running", "stopping", "stopped", "paused", "moving", "error", "lost"];

/** Every account of the records below, each open. */
const ACCOUNTS = ["acc_a", "acc_b", "acc_del", ...Array.from({ length: 30 }, (_, index) => `acc_${index}`)];

/** The records: mostly deleted sandboxes, as a GitHub runner pool leaves them, and a few of every other kind. */
function seed(count = 2_000): Record<string, Row[]> {
	const sandboxes: Row[] = [];
	for (let index = 0; index < count; index++) {
		sandboxes.push({
			id: `sbx_${index}`,
			accountId: index % 3 === 0 ? "acc_b" : "acc_a",
			ownerUserId: `usr_${index % 5}`,
			name: `box-${index}`,
			hostId: `host_${index % 4}`,
			state: index % 25 === 0 ? "running" : index % 25 === 1 ? "paused" : index % 77 === 0 ? "lost" : "deleted",
		});
	}
	return {
		sandboxes,
		snapshots: Array.from({ length: 300 }, (_, index) => ({
			id: `snap_${index}`,
			accountId: "acc_a",
			sandboxId: `sbx_${index}`,
			kind: index % 5 === 0 ? "saved" : "automatic",
			state: index % 20 === 0 ? "deleting" : "ready",
			ref: `host_${index % 4}/ref_${index % 100}`,
			memory: index % 2 === 0,
		})),
		apiKeys: Array.from({ length: 50 }, (_, index) => ({
			id: `key_${index}`,
			accountId: `acc_${index % 10}`,
			secretHash: `hash_${index}`,
		})),
		personalTokens: Array.from({ length: 50 }, (_, index) => ({
			id: `pat_${index}`,
			userId: `usr_${index % 10}`,
			secretHash: `pat_${index}`,
		})),
		members: Array.from({ length: 120 }, (_, index) => ({
			id: `acc_${index % 20}:usr_${index % 30}`,
			accountId: `acc_${index % 20}`,
			userId: `usr_${index % 30}`,
		})),
		deletions: Array.from({ length: 60 }, (_, index) => ({
			id: `usr_${index}`,
			stage: index % 20 === 0 ? "running" : "done",
		})),
		evacuations: Array.from({ length: 60 }, (_, index) => ({
			id: `evac_${index}`,
			state: index % 20 === 0 ? "running" : "completed",
		})),
		githubRunners: Array.from({ length: 40 }, (_, index) => ({
			id: `ghr_${index}`,
			accountId: `acc_${index % 10}`,
		})),
		githubRunnerJobs: Array.from({ length: 300 }, (_, index) => ({
			id: `ghr_${index % 3}:${index}`,
			integrationId: `ghr_${index % 3}`,
			state: index % 17 === 0 ? "queued" : index % 17 === 1 ? "in_progress" : "completed",
		})),
		deliveries: Array.from({ length: 200 }, (_, index) => ({
			id: `dlv_${index}`,
			state: index % 40 === 0 ? "pending" : "delivered",
		})),
		githubRunnerMachines: Array.from({ length: 60 }, (_, index) => ({
			id: `sbx_${index}`,
			integrationId: `ghr_${index % 3}`,
		})),
		commands: Array.from({ length: 300 }, (_, index) => ({
			id: `cmd_${index}`,
			sandboxId: `sbx_${index % 10}`,
			state: index % 30 === 0 ? "running" : "exited",
		})),
		diskHolders: Array.from({ length: 100 }, (_, index) => ({
			id: `hold_${index}`,
			hostId: `host_${index % 4}`,
			objectId: `obj_${index % 20}`,
		})),
		webhooks: Array.from({ length: 120 }, (_, index) => ({
			id: `whk_${index}`,
			accountId: `acc_${index % 20}`,
			enabled: index % 3 !== 0,
		})),
		deviceLogins: Array.from({ length: 60 }, (_, index) => ({
			id: `dev_${index}`,
			...(index % 2 === 0
				? { userCode: `AAAA-${String(index).padStart(4, "0")}` }
				: { personalUserCode: `BBBB-${String(index).padStart(4, "0")}` }),
			state: index % 5 === 0 ? "pending" : "approved",
		})),
		environments: Array.from({ length: 80 }, (_, index) => ({
			id: `env_${index}`,
			accountId: `acc_${index % 20}`,
			name: `env-${index}`,
		})),
		templates: Array.from({ length: 80 }, (_, index) => ({
			id: `tpl_${index}`,
			accountId: `acc_${index % 20}`,
			name: `tpl-${index}`,
		})),
		pools: Array.from({ length: 80 }, (_, index) => ({
			id: `pool_${index}`,
			owner: index % 20 === 0 ? "operator" : `acc_${index % 20}`,
			name: `pool-${index}`,
		})),
		templateSnapshots: Array.from({ length: 120 }, (_, index) => ({
			id: `tsnap_${index}`,
			accountId: `acc_${index % 20}`,
			templateId: `tpl_${index % 20}`,
			state: index % 20 === 0 ? "deleting" : "ready",
		})),
		templateVersions: Array.from({ length: 120 }, (_, index) => ({
			id: `tver_${index}`,
			accountId: `acc_${index % 20}`,
			templateId: `tpl_${index % 20}`,
		})),
		stickyDisks: Array.from({ length: 120 }, (_, index) => ({
			id: `sdk_${index}`,
			accountId: `acc_${index % 20}`,
			name: `disk-${index}`,
		})),
		stickyDiskVersions: Array.from({ length: 120 }, (_, index) => ({
			id: `sdv_${index}`,
			accountId: `acc_${index % 20}`,
			diskId: `sdk_${index % 20}`,
		})),
		bundles: Array.from({ length: 120 }, (_, index) => ({
			id: `bnd_${index}`,
			accountId: `acc_${index % 20}`,
		})),
	};
}

/**
 * A hot read: the kind, the fields and states it names, where the code makes it, the index that must serve it, and how
 * many of that index's fields it must seek by after the kind. All of them: an index named but sought by a shorter prefix
 * (a host's sandboxes by the host alone, its deleted ones and all) reads the rows the read means to skip.
 */
interface Read {
	readonly name: string;
	readonly kind: string;
	readonly where: Partial<Row>;
	readonly anyOf?: AnyOf<Row>;
	readonly index: string;
	/** Postgres index name when it differs from SQLite's (replaced unique indexes). */
	readonly postgresIndex?: string;
	/** Whether the SQLite index leads with `kind` (all non-unique partial indexes do; unique ones omit `kind`). */
	readonly sqliteHasKind?: boolean;
	readonly fields: number;
}

const READS: readonly Read[] = [
	{
		name: "an account's sandboxes in a list's states (listSandboxes, undeleted)",
		kind: "sandboxes",
		where: { accountId: "acc_a" },
		anyOf: { state: LISTED },
		index: "compute_api_records_sandboxes_by_account_state",
		fields: 2,
	},
	{
		name: "a person's sandboxes in an account, in a list's states (listSandboxes ?mine)",
		kind: "sandboxes",
		where: { accountId: "acc_a", ownerUserId: "usr_1" },
		anyOf: { state: LISTED },
		index: "compute_api_records_sandboxes_by_account_state",
		fields: 2,
	},
	{
		name: "a named sandbox in an account, in a list's states (listSandboxes ?name=)",
		kind: "sandboxes",
		where: { accountId: "acc_a", name: "box-25" },
		anyOf: { state: LISTED },
		index: "compute_api_records_sandboxes_by_account_state",
		fields: 2,
	},
	{
		name: "a user's memberships (sign-in, GET /v1/accounts, console boot)",
		kind: "members",
		where: { userId: "usr_3" },
		index: "compute_api_records_members_by_user",
		fields: 1,
	},
	{
		name: "an account's memberships (GET /v1/accounts/{id}/members, teardown)",
		kind: "members",
		where: { accountId: "acc_3" },
		index: "compute_api_records_members_by_account",
		fields: 1,
	},
	{
		name: "running account deletions (carryOnDeletions)",
		kind: "deletions",
		where: { stage: "running" },
		index: "compute_api_records_deletions_by_stage",
		fields: 1,
	},
	{
		name: "active or interrupted host evacuations (sweep, nextSweepDue)",
		kind: "evacuations",
		where: {},
		anyOf: { state: ["running", "stopped", "failed"] },
		index: "compute_api_records_evacuations_by_state",
		fields: 1,
	},
	{
		name: "an account's API keys (GET /v1/keys, teardown)",
		kind: "apiKeys",
		where: { accountId: "acc_3" },
		index: "compute_api_records_api_keys_by_account",
		fields: 1,
	},
	{
		name: "a user's personal tokens (GET /v1/tokens, account deletion)",
		kind: "personalTokens",
		where: { userId: "usr_3" },
		index: "compute_api_records_personal_tokens_by_user",
		fields: 1,
	},
	{
		name: "an account's GitHub runner integrations (GET /v1/github-runners)",
		kind: "githubRunners",
		where: { accountId: "acc_3" },
		index: "compute_api_records_github_runners_by_account",
		fields: 1,
	},
	{
		name: "an API key by its secret's hash (every call signed in with one)",
		kind: "apiKeys",
		where: { secretHash: "hash_7" },
		index: "compute_api_records_api_keys_by_secret_hash",
		fields: 1,
	},
	{
		name: "a personal token by its secret's hash (every call signed in with one)",
		kind: "personalTokens",
		where: { secretHash: "pat_7" },
		index: "compute_api_records_personal_tokens_by_secret_hash",
		fields: 1,
	},
	{
		name: "an integration's active runner jobs (every runner pass, reconcile)",
		kind: "githubRunnerJobs",
		where: { integrationId: "ghr_1" },
		anyOf: { state: ["queued", "in_progress"] },
		index: "compute_api_records_runner_jobs_by_integration_state",
		fields: 2,
	},
	{
		name: "an integration's queued runner jobs (integration view)",
		kind: "githubRunnerJobs",
		where: { integrationId: "ghr_1", state: "queued" },
		index: "compute_api_records_runner_jobs_by_integration_state",
		fields: 2,
	},
	{
		name: "an integration's runners (every runner pass)",
		kind: "githubRunnerMachines",
		where: { integrationId: "ghr_1" },
		index: "compute_api_records_runner_machines_by_integration",
		fields: 1,
	},
	{
		name: "a snapshot's copies by its ref (each heartbeat's holdings)",
		kind: "snapshots",
		where: { ref: "host_1/ref_5" },
		index: "compute_api_records_snapshots_by_ref",
		fields: 1,
	},
	{
		name: "a ref's disk snapshots (keepSnapshotCopies)",
		kind: "snapshots",
		where: { ref: "host_1/ref_5", memory: false },
		index: "compute_api_records_snapshots_by_ref",
		fields: 1,
	},
	{
		name: "bulk ref memory check (listSnapshots)",
		kind: "snapshots",
		where: { memory: true },
		anyOf: { ref: ["host_1/ref_5", "host_2/ref_6"] },
		index: "compute_api_records_snapshots_by_ref",
		fields: 1,
	},
	{
		name: "bulk ref share count (expireSnapshots)",
		kind: "snapshots",
		where: {},
		anyOf: { ref: ["host_1/ref_5", "host_2/ref_6"] },
		index: "compute_api_records_snapshots_by_ref",
		fields: 1,
	},
	{
		name: "sandboxes in one state across accounts (the sweep, usage sampling)",
		kind: "sandboxes",
		where: { state: "running" },
		index: "compute_api_records_sandboxes_by_state",
		fields: 1,
	},
	{
		name: "sandboxes in several states across accounts (markLostHosts)",
		kind: "sandboxes",
		where: {},
		anyOf: { state: LOSABLE_OR_LOST },
		index: "compute_api_records_sandboxes_by_state",
		fields: 1,
	},
	{
		name: "a host's placed sandboxes (its usage tick)",
		kind: "sandboxes",
		where: { hostId: "host_1" },
		anyOf: { state: PLACED },
		index: "compute_api_records_sandboxes_by_host_state",
		fields: 2,
	},
	{
		name: "a host's live sandboxes (its view in GET /v1/hosts)",
		kind: "sandboxes",
		where: { hostId: "host_1" },
		anyOf: { state: ["running", "starting", "paused"] },
		index: "compute_api_records_sandboxes_by_host_state",
		fields: 2,
	},
	{
		name: "a host's undeleted sandboxes (its connection, holdsSandboxes)",
		kind: "sandboxes",
		where: { hostId: "host_1" },
		anyOf: { state: LISTED },
		index: "compute_api_records_sandboxes_by_host_state",
		fields: 2,
	},
	{
		name: "a sandbox's snapshots",
		kind: "snapshots",
		where: { sandboxId: "sbx_3" },
		index: "compute_api_records_snapshots_by_sandbox_kind_state",
		fields: 1,
	},
	{
		name: "a sandbox's ready saved snapshots (recreationOf)",
		kind: "snapshots",
		where: { sandboxId: "sbx_5", kind: "saved", state: "ready" },
		index: "compute_api_records_snapshots_by_sandbox_kind_state",
		fields: 3,
	},
	{
		name: "an account's snapshots by kind (listSnapshots)",
		kind: "snapshots",
		where: { accountId: "acc_a", kind: "saved" },
		index: "compute_api_records_snapshots_by_account_kind_created",
		fields: 2,
	},
	{
		name: "snapshots by kind and state (keepEverySnapshotsCopies, expireSnapshots)",
		kind: "snapshots",
		where: { kind: "automatic", state: "ready" },
		index: "compute_api_records_snapshots_by_kind_state",
		fields: 2,
	},
	{
		name: "deleting snapshots (expireSnapshots)",
		kind: "snapshots",
		where: { state: "deleting" },
		index: "compute_api_records_snapshots_by_state",
		fields: 1,
	},
	{
		name: "a sandbox's commands",
		kind: "commands",
		where: { sandboxId: "sbx_3" },
		index: "compute_api_records_commands_by_sandbox_state",
		fields: 1,
	},
	{
		name: "a sandbox's running commands (stopSandbox, deleteSandbox, lostHost)",
		kind: "commands",
		where: { sandboxId: "sbx_0", state: "running" },
		index: "compute_api_records_commands_by_sandbox_state",
		fields: 2,
	},
	{
		name: "a device sign-in by userCode (pendingDeviceLogin, startDeviceLogin)",
		kind: "deviceLogins",
		where: { userCode: "AAAA-0004" },
		index: "compute_api_records_device_logins_user_code",
		fields: 1,
	},
	{
		name: "a device sign-in by personalUserCode (pendingDeviceLogin, startDeviceLogin)",
		kind: "deviceLogins",
		where: { personalUserCode: "BBBB-0005" },
		index: "compute_api_records_device_logins_personal_user_code",
		fields: 1,
	},
	{
		name: "a host's disk holders (each capacity report)",
		kind: "diskHolders",
		where: { hostId: "host_2" },
		index: "compute_api_records_disk_holders_by_host",
		fields: 1,
	},
	{
		name: "an object's disk holders (template/sticky placement)",
		kind: "diskHolders",
		where: { objectId: "obj_3" },
		index: "compute_api_records_disk_holders_by_object",
		fields: 1,
	},
	{
		name: "an account's enabled webhooks (webhook dispatch)",
		kind: "webhooks",
		where: { accountId: "acc_3", enabled: true },
		index: "compute_api_records_webhooks_by_account",
		fields: 2,
	},
	{
		name: "an account's environments (listEnvironments)",
		kind: "environments",
		where: { accountId: "acc_3" },
		index: "compute_api_records_environment_name",
		postgresIndex: "compute_api_records_environments_by_account_name",
		sqliteHasKind: false,
		fields: 1,
	},
	{
		name: "an environment by name (environmentFor)",
		kind: "environments",
		where: { accountId: "acc_3", name: "env-3" },
		index: "compute_api_records_environment_name",
		postgresIndex: "compute_api_records_environments_by_account_name",
		sqliteHasKind: false,
		fields: 2,
	},
	{
		name: "an account's templates (listTemplates, teardown)",
		kind: "templates",
		where: { accountId: "acc_3" },
		index: "compute_api_records_template_name",
		postgresIndex: "compute_api_records_templates_by_account_name",
		sqliteHasKind: false,
		fields: 1,
	},
	{
		name: "a template by name (templateFor)",
		kind: "templates",
		where: { accountId: "acc_3", name: "tpl-3" },
		index: "compute_api_records_template_name",
		postgresIndex: "compute_api_records_templates_by_account_name",
		sqliteHasKind: false,
		fields: 2,
	},
	{
		name: "an owner's pools (poolsOf)",
		kind: "pools",
		where: { owner: "acc_3" },
		index: "compute_api_records_pool_name",
		postgresIndex: "compute_api_records_pools_by_owner_name",
		sqliteHasKind: false,
		fields: 1,
	},
	{
		name: "a pool by owner and name",
		kind: "pools",
		where: { owner: "acc_3", name: "pool-3" },
		index: "compute_api_records_pool_name",
		postgresIndex: "compute_api_records_pools_by_owner_name",
		sqliteHasKind: false,
		fields: 2,
	},
	{
		name: "a template's snapshots (template starts, reconcile, GET /v1/templates/{id})",
		kind: "templateSnapshots",
		where: { templateId: "tpl_3" },
		index: "compute_api_records_template_snapshots_by_template",
		postgresIndex: "compute_api_records_template_snapshots_by_template",
		fields: 1,
	},
	{
		name: "an account's template snapshots (GET /v1/templates, teardown)",
		kind: "templateSnapshots",
		where: { accountId: "acc_3" },
		index: "compute_api_records_template_snapshots_by_account",
		postgresIndex: "compute_api_records_template_snapshots_by_account",
		fields: 1,
	},
	{
		name: "deleting template snapshots (template cleanup sweep)",
		kind: "templateSnapshots",
		where: { state: "deleting" },
		index: "compute_api_records_template_snapshots_by_state",
		postgresIndex: "compute_api_records_template_snapshots_by_state",
		fields: 1,
	},
	{
		name: "a template's versions (GET /v1/templates/{id}/versions, retire)",
		kind: "templateVersions",
		where: { templateId: "tpl_3" },
		index: "compute_api_records_template_versions_by_template",
		postgresIndex: "compute_api_records_template_versions_by_template",
		fields: 1,
	},
	{
		name: "an account's sticky disks (GET /v1/sticky-disks, teardown)",
		kind: "stickyDisks",
		where: { accountId: "acc_3" },
		index: "compute_api_records_sticky_disks_by_account",
		postgresIndex: "compute_api_records_sticky_disks_by_account",
		fields: 1,
	},
	{
		name: "a sticky disk's versions (GET /v1/sticky-disks/{id}, forgetStickyDisk)",
		kind: "stickyDiskVersions",
		where: { diskId: "sdk_3" },
		index: "compute_api_records_sticky_disk_versions_by_disk",
		postgresIndex: "compute_api_records_sticky_disk_versions_by_disk",
		fields: 1,
	},
	{
		name: "an account's sticky disk versions (GET /v1/sticky-disks)",
		kind: "stickyDiskVersions",
		where: { accountId: "acc_3" },
		index: "compute_api_records_sticky_disk_versions_by_account",
		postgresIndex: "compute_api_records_sticky_disk_versions_by_account",
		fields: 1,
	},
	{
		name: "an account's bundles (GET /v1/bundles, teardown)",
		kind: "bundles",
		where: { accountId: "acc_3" },
		index: "compute_api_records_bundles_by_account",
		postgresIndex: "compute_api_records_bundles_by_account",
		fields: 1,
	},
];

/** A driver that remembers the last list it ran, so the test can ask the database how it planned it. */
function recording(driver: SqlDriver) {
	let last: { sql: string; params: readonly SqlValue[] } | undefined;
	const wrapped: SqlDriver = {
		dialect: driver.dialect,
		query(sql, params = []) {
			if (sql.startsWith("SELECT seq, data FROM compute_api_records WHERE")) last = { sql, params };
			return driver.query(sql, params);
		},
		batch: (statements) => driver.batch(statements),
	};
	/** The plan of the last list, a line a step. */
	async function plan(): Promise<string[]> {
		if (last === undefined) throw new Error("no list yet");
		const rows = await driver.query(`EXPLAIN QUERY PLAN ${last.sql}`, last.params);
		return rows.map((row) => String(row.detail));
	}
	return { driver: wrapped, plan };
}

/** Whether a plan reads the table without seeking by the fields asked for: a scan, or a search by the kind alone. */
function walksKind(plan: readonly string[]): boolean {
	return plan.some((step) =>
		/\bSCAN compute_api_records\b|USING INDEX compute_api_records_order \(kind=\?\)$/.test(step),
	);
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("walksKind", () => {
	it("flags scans and searches by the kind alone, and passes searches by an index on the fields", () => {
		expect(walksKind(["SCAN compute_api_records"])).toBe(true);
		expect(walksKind(["SEARCH compute_api_records USING INDEX compute_api_records_order (kind=?)"])).toBe(true);
		expect(
			walksKind([
				"SEARCH compute_api_records USING INDEX compute_api_records_by_account_state (kind=? AND <expr>=? AND <expr>=?)",
				"USE TEMP B-TREE FOR ORDER BY",
			]),
		).toBe(false);
	});
});

// Storing the records takes seconds on a busy machine.
describe("hot compute store reads on SQLite (node:sqlite)", { timeout: 30_000 }, () => {
	it("each seek by the index that serves it, and answer as the memory store does, oldest first", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const { driver, plan } = recording(database.driver);
		const records = seed();
		await openAccounts(createSqlComputeStore(database.driver), ...ACCOUNTS);
		for (const [kind, rows] of Object.entries(records)) {
			const collection = sqlCollection<Row>(driver, kind);
			for (const row of rows) await collection.put(row);
		}
		for (const read of READS) {
			const memory = memoryCollection<Row>();
			for (const row of records[read.kind] ?? []) await memory.put(row);
			const answer = await sqlCollection<Row>(driver, read.kind).list(read.where, read.anyOf);
			expect(answer, read.name).toEqual(await memory.list(read.where, read.anyOf));
			expect(answer.length, read.name).toBeGreaterThan(0);
			const steps = await plan();
			expect(walksKind(steps), `${read.name}: ${steps.join("; ")}`).toBe(false);
			const seek = [
				...(read.sqliteHasKind === false ? [] : ["kind=?"]),
				...Array.from({ length: read.fields }, () => "<expr>=?"),
			].join(" AND ");
			expect(steps[0], read.name).toBe(`SEARCH compute_api_records USING INDEX ${read.index} (${seek})`);
		}
	});

	it("still walks a whole kind in order, with no sort", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const { driver, plan } = recording(database.driver);
		const sandboxes = sqlCollection<Row>(driver, "sandboxes");
		for (const id of ["c", "a", "b"]) await sandboxes.put({ id, state: "running" });
		expect((await sandboxes.list()).map((row) => row.id)).toEqual(["c", "a", "b"]);
		expect(await plan()).toEqual(["SEARCH compute_api_records USING INDEX compute_api_records_order (kind=?)"]);
	});

	it("looks 500 refs' snapshots up in one statement, seeking each through snapshots_by_ref", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const selects: { sql: string; params: readonly SqlValue[] }[] = [];
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (params.length > 100) throw new Error(`too many SQL variables (${params.length})`);
				if (sql.startsWith("SELECT ") && sql.includes("kind = 'snapshots'")) selects.push({ sql, params });
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};
		const snapshots = sqlCollection<Row>(driver, "snapshots");
		const refs: string[] = [];
		for (let i = 0; i < 500; i++) {
			const ref = `host_0/ref_${i}`;
			refs.push(ref);
			if (i % 50 === 0) await snapshots.put({ id: `snap_${i}`, ref, state: "ready" });
		}
		selects.splice(0);
		const found = await snapshots.list(undefined, { ref: refs });
		expect(found.map((row) => row.id)).toEqual(Array.from({ length: 10 }, (_, k) => `snap_${k * 50}`));
		expect(selects).toHaveLength(1);
		for (const query of selects) {
			const steps = (await database.driver.query(`EXPLAIN QUERY PLAN ${query.sql}`, query.params)).map((row) =>
				String(row.detail),
			);
			expect(walksKind(steps), steps.join("; ")).toBe(false);
			expect(steps[0]).toContain("USING INDEX compute_api_records_snapshots_by_ref");
		}
	});

	it("counts snapshot uses from a covering partial index without reading template-backed sandboxes", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		let lastSql = "";
		let lastParams: readonly SqlValue[] = [];
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (sql.includes("$.source.snapshotId")) {
					lastSql = sql;
					lastParams = params;
				}
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};
		const store = createSqlComputeStore(driver);
		const rawSandboxes = sqlCollection<Record<string, unknown> & { readonly id: string }>(driver, "sandboxes");
		for (let i = 0; i < 500; i++) {
			await rawSandboxes.put({ id: `sbx_runner_${i}`, accountId: "acc_a", state: "deleted" });
		}
		await rawSandboxes.put({
			id: "sbx_from_snap_1",
			accountId: "acc_a",
			state: "deleted",
			source: { snapshotId: "snap_1" },
		});
		await rawSandboxes.put({
			id: "sbx_from_snap_2",
			accountId: "acc_a",
			state: "running",
			source: { snapshotId: "snap_1" },
			upgradedFrom: { snapshotId: "snap_2" },
		});
		await rawSandboxes.put({
			id: "sbx_other_acc",
			accountId: "acc_b",
			state: "running",
			source: { snapshotId: "snap_1" },
		});

		const uses = await store.snapshotUses("acc_a", ["snap_1", "snap_2"]);
		expect(uses).toEqual(
			new Map([
				["snap_1", 2],
				["snap_2", 1],
			]),
		);
		const planRows = await database.driver.query(`EXPLAIN QUERY PLAN ${lastSql}`, lastParams);
		const details = planRows.map((row) => String(row.detail));
		// Never from the records: those made from the snapshots named are sought by them, those upgraded passed over for.
		const seek = "SEARCH compute_api_records USING COVERING INDEX compute_api_records_sandboxes_by_snapshot_source";
		expect(details.filter((step) => step.includes("compute_api_records"))).toEqual([
			`${seek} (kind=? AND <expr>=? AND <expr>=? AND <expr>=?)`,
			`${seek} (kind=? AND <expr>=?)`,
		]);
	});

	it("reads an account's running time through indexes, its deleted sandboxes by when they ended, with nothing sorted", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const reads: { sql: string; params: readonly SqlValue[] }[] = [];
		const store = createSqlComputeStore({
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (sql.startsWith("SELECT json_object(")) reads.push({ sql, params });
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		});
		await store.sandboxRuns?.("acc_a", 1_000, { limit: 10 });
		await store.sandboxesRead(["sbx_1", "sbx_2"]);
		expect(reads).toHaveLength(3);
		for (const [index, seek] of [
			"compute_api_records_sandboxes_by_account_state (kind=? AND <expr>=? AND <expr>=?)",
			"compute_api_records_sandboxes_deleted_by_last_run (kind=? AND <expr>=? AND <expr>>?)",
			// Those named, by their key.
			"sqlite_autoindex_compute_api_records_1 (kind=? AND id=?)",
		].entries()) {
			const read = reads[index];
			if (read === undefined) throw new Error("no such read");
			const plan = await database.driver.query(`EXPLAIN QUERY PLAN ${read.sql}`, read.params);
			expect(plan.map((row) => String(row.detail))).toEqual([`SEARCH compute_api_records USING INDEX ${seek}`]);
		}
		// Those a sweep asks after, by their key too, however many are named.
		await store.sandboxesSetUp(["sbx_1", "sbx_2"]);
		const asked = reads.at(-1);
		const plan = await database.driver.query(`EXPLAIN QUERY PLAN ${asked?.sql}`, asked?.params);
		expect(String(plan[0]?.detail)).toBe(
			"SEARCH compute_api_records USING INDEX sqlite_autoindex_compute_api_records_1 (kind=? AND id=?)",
		);
	});

	it("pages events newest-first and prunes expired usage claims through their partial indexes", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		let lastSelect: { sql: string; params: readonly SqlValue[] } | undefined;
		let lastDelete: { sql: string; params: readonly SqlValue[] } | undefined;
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (sql.startsWith("SELECT seq, data FROM compute_api_records")) lastSelect = { sql, params };
				if (sql.startsWith("DELETE FROM compute_api_records") && sql.includes("usageClaims")) {
					lastDelete = { sql, params };
				}
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};
		const store = createSqlComputeStore(driver);
		const rawEvents = sqlCollection<Record<string, unknown> & { readonly id: string }>(driver, "events");
		for (let i = 0; i < 10; i++) {
			await rawEvents.put({
				id: `evt_${i}`,
				accountId: "acc_a",
				sandboxId: i % 2 === 0 ? "sbx_1" : "sbx_2",
				createdAt: 1000 + i,
			});
		}
		const page1 = await store.events.listNewest?.({ accountId: "acc_a" }, { limit: 3 });
		expect(page1?.items.map((e) => e.id)).toEqual(["evt_9", "evt_8", "evt_7"]);
		expect(page1?.nextBeforeSeq).toBeDefined();
		const page2 = await store.events.listNewest?.(
			{ accountId: "acc_a" },
			{ limit: 3, beforeSeq: page1?.nextBeforeSeq },
		);
		expect(page2?.items.map((e) => e.id)).toEqual(["evt_6", "evt_5", "evt_4"]);
		const selectPlan = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastSelect?.sql}`, lastSelect?.params)).map(
			(row) => String(row.detail),
		);
		expect(selectPlan[0]).toContain("USING INDEX compute_api_records_events_by_account_seq");
		expect(selectPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");

		const sbxEvents = await store.events.listNewest({ sandboxId: "sbx_1" }, { limit: 3 });
		expect(sbxEvents.items.map((e) => e.id)).toEqual(["evt_8", "evt_6", "evt_4"]);
		const sbxSelectPlan = (
			await database.driver.query(`EXPLAIN QUERY PLAN ${lastSelect?.sql}`, lastSelect?.params)
		).map((row) => String(row.detail));
		expect(sbxSelectPlan[0]).toContain("USING INDEX compute_api_records_events_by_sandbox_seq");
		expect(sbxSelectPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");

		// Filtering event type in SQL still seeks events_by_account_seq without sorting, with or without `since`.
		await store.events.listNewest({ accountId: "acc_a" }, { limit: 3, filter: { type: "sandbox.running" } });
		const typedPlan = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastSelect?.sql}`, lastSelect?.params)).map(
			(row) => String(row.detail),
		);
		expect(typedPlan[0]).toContain("USING INDEX compute_api_records_events_by_account_seq");
		expect(typedPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");

		let lastCte: { sql: string; params: readonly SqlValue[] } | undefined;
		const cteStore = createSqlComputeStore({
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (
					sql.startsWith("WITH scanned") ||
					sql.startsWith("SELECT r.seq, r.data") ||
					sql.startsWith("SELECT seq, data FROM compute_api_records")
				) {
					lastCte = { sql, params };
				}
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		});
		await cteStore.events.listNewest(
			{ accountId: "acc_a" },
			{ limit: 3, filter: { type: "sandbox.running" }, since: { field: "createdAt", at: 1005 } },
		);
		const ctePlan = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastCte?.sql}`, lastCte?.params)).map((row) =>
			String(row.detail),
		);
		expect(ctePlan.join(" ")).toContain("USING INDEX compute_api_records_events_by_account_seq");
		expect(ctePlan.join(" ")).not.toMatch(/\bSCAN compute_api_records\b/);

		// Paging sandboxes newest-first seeks sandboxes_by_account_state per state (covering on SQLite when unfiltered)
		// and never scans deleted rows or sorts more than the bounded per-state branches.
		const rawBoxes = sqlCollection<Record<string, unknown> & { readonly id: string }>(database.driver, "sandboxes");
		for (let i = 0; i < 10; i++) {
			await rawBoxes.put({
				id: `sbx_p_${i}`,
				accountId: "acc_a",
				state: i % 3 === 0 ? "running" : i % 3 === 1 ? "stopped" : "deleted",
				name: `box-${i}`,
				ownerUserId: "usr_1",
			});
		}
		await cteStore.sandboxes.listNewest(
			{ accountId: "acc_a" },
			{ limit: 5, anyOf: { state: ["starting", "running", "stopping"] } },
		);
		const multiSbxPlan = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastCte?.sql}`, lastCte?.params)).map(
			(row) => String(row.detail),
		);
		expect(multiSbxPlan.join(" ")).toContain("USING COVERING INDEX compute_api_records_sandboxes_by_account_state");
		expect(multiSbxPlan.join(" ")).not.toMatch(/\bSCAN compute_api_records\b/);

		await cteStore.sandboxes.listNewest(
			{ accountId: "acc_a" },
			{ limit: 5, anyOf: { state: ["stopped"] }, filter: { ownerUserId: "usr_1" } },
		);
		const singleSbxPlan = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastCte?.sql}`, lastCte?.params)).map(
			(row) => String(row.detail),
		);
		expect(singleSbxPlan[0]).toContain("USING INDEX compute_api_records_sandboxes_by_account_state");
		expect(singleSbxPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");

		await store.usageClaims.put({ id: "c1", hostId: "h1", owner: "o1", keepUntil: 100 });
		await store.usageClaims.put({ id: "c2", hostId: "h1", owner: "o1", keepUntil: 200 });
		await store.usageClaims.put({ id: "c3", hostId: "h1", owner: "o1", keepUntil: 500 });
		const removed = await store.pruneUsageClaims?.(300, 10);
		expect(removed).toBe(2);
		expect((await store.usageClaims.list()).map((c) => c.id)).toEqual(["c3"]);
		const deletePlan = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastDelete?.sql}`, lastDelete?.params)).map(
			(row) => String(row.detail),
		);
		expect(deletePlan.join(" ")).toContain("compute_api_records_usage_claims_keep_until");
	});

	it("prunes expired runner jobs, appends/trims egress by event time in SQL, lists recent jobs by queuedAt, and stays within Cloudflare's 100-param limit", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		let lastJobDelete: { sql: string; params: readonly SqlValue[] } | undefined;
		let lastJobListRecent: { sql: string; params: readonly SqlValue[] } | undefined;
		let lastEgressTrim: { sql: string; params: readonly SqlValue[] } | undefined;
		let lastEgressPruneScan: { sql: string; params: readonly SqlValue[] } | undefined;
		let maxBoundParams = 0;
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				maxBoundParams = Math.max(maxBoundParams, params.length);
				if (sql.includes("githubRunnerJobs") && sql.startsWith("DELETE FROM compute_api_records")) {
					lastJobDelete = { sql, params };
				}
				if (sql.includes("githubRunnerJobs") && sql.includes("$.queuedAt")) {
					lastJobListRecent = { sql, params };
				}
				if (sql.includes("FROM compute_api_records e") && sql.includes("e.kind = 'egress'")) {
					lastEgressPruneScan = { sql, params };
				}
				if (sql.startsWith("DELETE FROM compute_api_records") && sql.includes("OFFSET")) {
					lastEgressTrim = { sql, params };
				}
				return database.driver.query(sql, params);
			},
			batch(statements) {
				for (const stmt of statements) {
					maxBoundParams = Math.max(maxBoundParams, (stmt.params ?? []).length);
				}
				return database.driver.batch(statements);
			},
		};
		const store = await openAccounts(createSqlComputeStore(driver), ...ACCOUNTS);
		// Insert out-of-order queuedAt and equal-queuedAt ties (simulating reconcileNow backfilling older jobs later).
		const jobsToPut = [
			{ jobId: 10, state: "queued" as const, queuedAt: 300, updatedAt: 100 },
			{ jobId: 20, state: "in_progress" as const, queuedAt: 400, updatedAt: 200 },
			{ jobId: 30, state: "ignored" as const, queuedAt: 400, updatedAt: 300 },
			{ jobId: 40, state: "completed" as const, queuedAt: 200, updatedAt: 400 },
			{ jobId: 50, state: "completed" as const, queuedAt: 500, updatedAt: 500 },
			// Inserted last (highest seq), but oldest queuedAt — must NOT displace newer queuedAt jobs.
			{ jobId: 60, state: "completed" as const, queuedAt: 50, updatedAt: 600 },
		];
		for (const item of jobsToPut) {
			await store.githubRunnerJobs.put({
				id: `ghr_1:${item.jobId}`,
				integrationId: "ghr_1",
				accountId: "acc_a",
				jobId: item.jobId,
				runId: 1,
				repository: "o/r",
				name: `job-${item.jobId}`,
				labels: ["self-hosted"],
				state: item.state,
				queuedAt: item.queuedAt,
				updatedAt: item.updatedAt,
			});
		}
		const recentJobs = await store.listRecentGithubRunnerJobs?.("ghr_1", 3);
		expect(recentJobs?.map((job) => job.jobId)).toEqual([50, 30, 20]);
		const recentPlan = (
			await database.driver.query(`EXPLAIN QUERY PLAN ${lastJobListRecent?.sql}`, lastJobListRecent?.params)
		).map((row) => String(row.detail));
		expect(recentPlan[0]).toContain("USING INDEX compute_api_records_runner_jobs_by_queued");
		expect(recentPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");

		const removedJobs = await store.pruneGithubRunnerJobs?.("ghr_1", 450, 10);
		expect(removedJobs).toBe(2); // job 30 (ignored, updatedAt 300) and job 40 (completed, updatedAt 400); queued/in_progress kept
		expect((await store.githubRunnerJobs.list({ integrationId: "ghr_1" })).map((job) => job.jobId)).toEqual([
			10, 20, 50, 60,
		]);
		const jobDeletePlan = (
			await database.driver.query(`EXPLAIN QUERY PLAN ${lastJobDelete?.sql}`, lastJobDelete?.params)
		).map((row) => String(row.detail));
		expect(jobDeletePlan.join(" ")).toContain("compute_api_records_runner_jobs_ended_updated_at");

		// Egress append + SQL-side trim: retains largest `at`, breaking ties by later arrival (`seq DESC`).
		const rawSandboxes = sqlCollection<Record<string, unknown> & { readonly id: string }>(driver, "sandboxes");
		await rawSandboxes.put({ id: "sbx_live", accountId: "acc_a", state: "running" });
		await rawSandboxes.put({ id: "sbx_dead", accountId: "acc_a", state: "deleted" });
		const makeEgress = (sandboxId: string, i: number, at: number) => ({
			id: `egr_${sandboxId}_${i}`,
			sandboxId,
			accountId: "acc_a",
			at,
			method: "CONNECT",
			host: "example.com",
			port: 443,
			decision: "allowed" as const,
			swapped: [],
			inspected: false,
			bytesUp: 0,
			bytesDown: 0,
		});
		// First 3 entries: at=200 (early), at=300 (tie-1), at=300 (tie-2).
		await store.egressWrites?.append([
			makeEgress("sbx_live", 1, 200),
			makeEgress("sbx_live", 2, 300),
			makeEgress("sbx_live", 3, 300),
		]);
		// Late-arriving old tunnel (at=100) and newer tie (at=300) + newest (at=400):
		// top 3 by (at DESC, seq DESC) must be id=6 (400), id=5 (300, later), id=3 (300, later than id=2); old tunnel id=4 (100) dropped.
		await store.egressWrites?.append([
			makeEgress("sbx_live", 4, 100),
			makeEgress("sbx_live", 5, 300),
			makeEgress("sbx_live", 6, 400),
		]);
		await store.egressWrites.trim("sbx_live", 3);
		expect((await store.egress.list({ sandboxId: "sbx_live" })).map((entry) => entry.id)).toEqual([
			"egr_sbx_live_3",
			"egr_sbx_live_5",
			"egr_sbx_live_6",
		]);
		const trimPlan = (
			await database.driver.query(`EXPLAIN QUERY PLAN ${lastEgressTrim?.sql}`, lastEgressTrim?.params)
		).map((row) => String(row.detail));
		expect(trimPlan.join(" ")).toContain("compute_api_records_egress_by_sandbox_at");
		expect(trimPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");

		// Dead-sandbox egress pruning: 500 expired rows in one batch must succeed while keeping every statement <= 100 params.
		const bulkDead = Array.from({ length: 500 }, (_, i) => makeEgress("sbx_dead", i, 100));
		for (let from = 0; from < bulkDead.length; from += 50) {
			await store.egressWrites?.append(bulkDead.slice(from, from + 50));
		}
		await store.egressWrites?.append([makeEgress("sbx_dead", 999, 1000)]);
		maxBoundParams = 0;
		const firstPrune = await store.egressWrites?.pruneDeleted(0, 500, 500);
		const secondPrune = await store.egressWrites?.pruneDeleted(firstPrune?.nextAfterSeq ?? 0, 500, 500);
		expect((firstPrune?.removed ?? 0) + (secondPrune?.removed ?? 0)).toBe(500);
		expect(secondPrune?.done).toBe(true);
		expect(maxBoundParams).toBeLessThanOrEqual(100);
		expect((await store.egress.list({ sandboxId: "sbx_live" })).length).toBe(3);
		expect((await store.egress.list({ sandboxId: "sbx_dead" })).map((entry) => entry.id)).toEqual(["egr_sbx_dead_999"]);
		const prunePlan = (
			await database.driver.query(`EXPLAIN QUERY PLAN ${lastEgressPruneScan?.sql}`, lastEgressPruneScan?.params)
		).map((row) => String(row.detail));
		expect(prunePlan[0]).toContain("compute_api_records_order");
	});

	it("seeks compute_api_records_order without an aggregate scan for multi-row seq inserts (egress, usageClaims, diskHolders)", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const inserts: { sql: string; params: readonly SqlValue[] }[] = [];
		const record = (sql: string, params: readonly SqlValue[] = []) => {
			if (sql.includes("WITH base AS") && sql.includes("INSERT INTO compute_api_records")) {
				inserts.push({ sql, params });
			}
		};
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				record(sql, params);
				return database.driver.query(sql, params);
			},
			batch(statements) {
				for (const stmt of statements) record(stmt.sql, stmt.params);
				return database.driver.batch(statements);
			},
		};
		const store = createSqlComputeStore(driver);
		await openAccounts(store, "acc_a");
		await store.diskHolderWrites.claim("host_1", 100);

		const expectDescendingSeqSeek = async (label: string, stmt: { sql: string; params: readonly SqlValue[] }) => {
			const planRows = await database.driver.query(`EXPLAIN QUERY PLAN ${stmt.sql}`, stmt.params);
			const plan = planRows.map((row) => String(row.detail)).join("\n");
			expect(plan, `${label} query plan`).toContain("SCALAR SUBQUERY");
			expect(plan, `${label} query plan`).toContain("USING COVERING INDEX compute_api_records_order");
			expect(plan, `${label} query plan`).not.toContain("compute_api_records_egress_by_account");
			expect(plan, `${label} query plan`).not.toContain("compute_api_records_disk_holders_by_object");
			expect(plan, `${label} query plan`).not.toContain("compute_api_records_usage_claims_keep_until");
			const ops = await database.driver.query<{ opcode: string }>(`EXPLAIN ${stmt.sql}`, stmt.params);
			const opcodes = ops.map((row) => String(row.opcode));
			expect(opcodes, `${label} bytecode`).toContain("SeekLE");
			expect(opcodes, `${label} bytecode`).not.toContain("AggStep");
		};

		// 1. Egress batch append
		inserts.splice(0);
		expect(
			await store.egressWrites.append([
				{
					id: "egr_1",
					sandboxId: "sbx_1",
					accountId: "acc_a",
					at: 100,
					method: "GET",
					host: "example.com",
					port: 443,
					path: "/",
					decision: "allowed",
					swapped: [],
					inspected: true,
					bytesUp: 0,
					bytesDown: 0,
				},
				{
					id: "egr_2",
					sandboxId: "sbx_1",
					accountId: "acc_a",
					at: 101,
					method: "GET",
					host: "example.com",
					port: 443,
					path: "/b",
					decision: "allowed",
					swapped: [],
					inspected: true,
					bytesUp: 0,
					bytesDown: 0,
				},
			]),
		).toBe(true);
		expect(inserts).toHaveLength(1);
		await expectDescendingSeqSeek("egress", inserts[0]!);

		// 2. Usage claims batch insert
		inserts.splice(0);
		expect(
			await store.claimUsageTicks([
				{ id: "claim_1", hostId: "host_1", owner: "gw_1", keepUntil: 500 },
				{ id: "claim_2", hostId: "host_1", owner: "gw_1", keepUntil: 600 },
			]),
		).toEqual(new Set(["claim_1", "claim_2"]));
		expect(inserts).toHaveLength(1);
		await expectDescendingSeqSeek("usageClaims", inserts[0]!);

		// 3. Disk holders batch reconcile
		inserts.splice(0);
		await store.diskHolderWrites.reconcile("host_1", 100, {
			release: [],
			hold: [
				{
					id: "host_1:snapshot:ref_1",
					hostId: "host_1",
					kind: "snapshot",
					objectId: "ref_1",
					version: "v1",
					state: "held",
					since: 100,
				},
				{
					id: "host_1:snapshot:ref_2",
					hostId: "host_1",
					kind: "snapshot",
					objectId: "ref_2",
					version: "v1",
					state: "held",
					since: 100,
				},
			],
		});
		expect(inserts).toHaveLength(1);
		await expectDescendingSeqSeek("diskHolders", inserts[0]!);

		// Verify sequences started at 1, 2 for each kind and advance strictly on a second batch.
		expect(await store.claimUsageTicks([{ id: "claim_3", hostId: "host_1", owner: "gw_1", keepUntil: 700 }])).toEqual(
			new Set(["claim_3"]),
		);
		const claimSeqs = await database.driver.query<{ id: string; seq: number }>(
			"SELECT id, seq FROM compute_api_records WHERE kind = 'usageClaims' ORDER BY seq",
		);
		expect(claimSeqs).toEqual([
			{ id: "claim_1", seq: 1 },
			{ id: "claim_2", seq: 2 },
			{ id: "claim_3", seq: 3 },
		]);
		const holderSeqs = await database.driver.query<{ id: string; seq: number }>(
			"SELECT id, seq FROM compute_api_records WHERE kind = 'diskHolders' ORDER BY seq",
		);
		expect(holderSeqs).toEqual([
			{ id: "host_1:snapshot:ref_1", seq: 1 },
			{ id: "host_1:snapshot:ref_2", seq: 2 },
		]);
	});

	it("projects sweep sandbox summaries from a covering partial index without sorting or reading full records", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		let lastSweepSql = "";
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (sql.includes("AS stops_at")) lastSweepSql = sql;
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};
		const store = createSqlComputeStore(driver);
		const makeSandbox = (overrides: Partial<StoredSandbox> & { readonly id: string }): StoredSandbox => ({
			accountId: "acc_a",
			ownerUserId: "usr_1",
			name: overrides.id,
			type: "microvm",
			state: "running",
			visibility: "private",
			subdomain: overrides.id,
			labels: {},
			env: {},
			hostLabels: {},
			capabilities: {
				exec: true,
				files: true,
				javascript: true,
				python: true,
				ports: true,
				ssh: true,
				desktop: false,
				browser: false,
				docker: false,
				kvm: false,
				pause: true,
			},
			createdBy: { kind: "user", id: "usr_1", name: "Tom" },
			createdAt: 1000,
			runs: [],
			samples: [{ at: 1000, cpu: 0.5, memoryMb: 512 }],
			ports: [],
			autoStopMinutes: 60,
			idleStopMinutes: null,
			...overrides,
		});
		const records: StoredSandbox[] = [
			makeSandbox({
				id: "sbx_run",
				state: "running",
				hostId: "host_1",
				stopsAt: 5000,
				idleStopMinutes: 10,
				lastActiveAt: 2000,
				startedAt: 1500,
				egressRevision: 3,
				egressApplied: 2,
				signingFloor: 4,
				signingApplied: 3,
				signingAppliedState: "tok",
				environmentIds: ["env_1", "env_2"],
				memoryDropped: { at: 1800, generation: 1, why: "restart" },
			}),
			makeSandbox({
				id: "sbx_start",
				state: "starting",
				booting: { heartbeatAt: 2100 },
				moving: {
					operationId: "op_1",
					at: 2000,
					heartbeatAt: 2200,
					phase: "copying",
					from: "running",
					before: {},
				},
			}),
			makeSandbox({ id: "sbx_stop", state: "stopping", stopFor: "egress", stopClaimedAt: 2300 }),
			makeSandbox({
				id: "sbx_err",
				state: "error",
				deleteOwed: { at: 2400, previousState: "running", actor: { kind: "user", id: "usr_1", name: "Tom" } },
				losing: { hostId: "host_1", eventId: "evt_1", previousState: "running", at: 2500 },
			}),
			makeSandbox({
				id: "sbx_del_ing",
				state: "deleting",
				deleteOwed: {
					at: 2400,
					claimedAt: 2600,
					previousState: "running",
					actor: { kind: "user", id: "usr_1", name: "Tom" },
				},
			}),
			makeSandbox({ id: "sbx_stopped", state: "stopped" }),
			makeSandbox({ id: "sbx_paused", state: "paused" }),
			makeSandbox({ id: "sbx_lost", state: "lost" }),
			makeSandbox({ id: "sbx_deleted", state: "deleted" }),
		];
		for (const record of records) await store.sandboxes.put(record);

		const projected = await store.listSandboxesForSweep?.();
		const expected = records
			.filter((record) => (SWEEP_SANDBOX_STATES as readonly string[]).includes(record.state))
			.map((record) => {
				const summary = sweepSummaryOf(record);
				// `idleStopMinutes: null` projects as absent (`undefined`), which `sandboxDue` treats identically.
				return summary.idleStopMinutes === null ? (({ idleStopMinutes: _, ...rest }) => rest)(summary) : summary;
			});
		expect(projected).toEqual(expected);

		const planRows = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastSweepSql}`)).map((row) =>
			String(row.detail),
		);
		expect(planRows[0]).toContain("USING COVERING INDEX compute_api_records_sandboxes_sweep");
		expect(planRows.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");
	});

	it("pages commands (covering IDs), snapshots and deliveries newest-first and deletes idempotency by prefix via indexes", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const queries: { sql: string; params: readonly SqlValue[] }[] = [];
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				queries.push({ sql, params });
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};
		const store = await openAccounts(createSqlComputeStore(driver), ...ACCOUNTS);
		const planOf = async (sql: string, params: readonly SqlValue[]) =>
			(await database.driver.query(`EXPLAIN QUERY PLAN ${sql}`, params)).map((row) => String(row.detail));

		// Commands: covering index for IDs, then primary-key lookup only for the page answered.
		for (let i = 0; i < 6; i++) {
			await store.commands.put({
				id: `cmd_${i}`,
				sandboxId: "sbx_1",
				accountId: "acc_a",
				command: `echo ${i}`,
				cwd: "/",
				state: "exited",
				exitCode: 0,
				stdout: `out_${i}`,
				stderr: "",
				truncated: false,
				startedAt: 1_000 + Math.floor(i / 2) * 100,
				endedAt: 1_050 + Math.floor(i / 2) * 100,
				durationMs: 50,
			});
		}
		queries.splice(0);
		const cmdPage = await store.listCommandsPage("sbx_1", { offset: 1, limit: 2, outputBytes: 4, maxBytes: 1e6 });
		expect(cmdPage.items.map((c) => c.id)).toEqual(["cmd_4", "cmd_3"]);
		expect(cmdPage.next).toBeDefined();
		const cmdIdQuery = queries.find((q) => q.sql.startsWith("SELECT id FROM compute_api_records"));
		const cmdDataQuery = queries.find((q) => q.sql.includes("json_remove(data, '$.stdout'"));
		expect(cmdIdQuery).toBeDefined();
		expect(cmdDataQuery).toBeDefined();
		expect(cmdDataQuery?.params).toEqual(["cmd_4", "cmd_3", 1e6]);
		const cmdIdPlan = await planOf(cmdIdQuery!.sql, cmdIdQuery!.params);
		expect(cmdIdPlan[0]).toContain("USING COVERING INDEX compute_api_records_commands_by_sandbox_started");
		expect(cmdIdPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");

		// Those that may run: only the sandbox's running and killed ones are read.
		queries.splice(0);
		expect(await store.unendedCommands("sbx_1")).toEqual([]);
		expect(queries).toHaveLength(1);
		const searches = (await planOf(queries[0]!.sql, queries[0]!.params)).filter((step) =>
			step.includes("compute_api_records"),
		);
		expect(searches).toHaveLength(2);
		for (const step of searches) {
			expect(step).toContain("compute_api_records_commands_by_sandbox_state (kind=? AND <expr>=? AND <expr>=?)");
		}

		// Snapshots: all four filter shapes walk their partial indexes without sorting, both first page and cursor page.
		for (let i = 0; i < 5; i++) {
			await store.snapshots.put({
				id: `snap_${i}`,
				accountId: "acc_a",
				kind: i % 2 === 0 ? "saved" : "automatic",
				sandboxId: "sbx_1",
				sandboxType: "isolate",
				state: "ready",
				trigger: "manual",
				memory: false,
				sizeBytes: 100,
				createdAt: 2_000 + Math.floor(i / 2) * 100,
				takenAt: 2_000 + Math.floor(i / 2) * 100,
				createdBy: { kind: "user", id: "usr_1", name: "Tom" },
			});
		}
		const snapshotCases: {
			readonly where: {
				readonly accountId: string;
				readonly sandboxId?: string;
				readonly kind?: "saved" | "automatic";
			};
			readonly index: string;
		}[] = [
			{ where: { accountId: "acc_a" }, index: "compute_api_records_snapshots_by_account_created" },
			{ where: { accountId: "acc_a", kind: "saved" }, index: "compute_api_records_snapshots_by_account_kind_created" },
			{ where: { accountId: "acc_a", sandboxId: "sbx_1" }, index: "compute_api_records_snapshots_by_sandbox_created" },
			{
				where: { accountId: "acc_a", sandboxId: "sbx_1", kind: "saved" },
				index: "compute_api_records_snapshots_by_sandbox_created",
			},
		];
		for (const testCase of snapshotCases) {
			queries.splice(0);
			const p1 = await store.listSnapshotsPage?.(testCase.where, { limit: 2 });
			const q1 = queries.find((q) => q.sql.includes("kind = 'snapshots'"));
			const plan1 = await planOf(q1!.sql, q1!.params);
			expect(plan1[0], testCase.index).toContain(`USING INDEX ${testCase.index}`);
			expect(plan1.join(" "), testCase.index).not.toContain("TEMP B-TREE FOR ORDER BY");
			if (p1?.next !== undefined) {
				queries.splice(0);
				await store.listSnapshotsPage?.(testCase.where, { limit: 2, after: p1.next });
				const q2 = queries.find((q) => q.sql.includes("kind = 'snapshots'"));
				const plan2 = await planOf(q2!.sql, q2!.params);
				expect(plan2[0], `${testCase.index} cursor`).toContain(`USING INDEX ${testCase.index}`);
				expect(plan2.join(" "), `${testCase.index} cursor`).not.toContain("TEMP B-TREE FOR ORDER BY");
			}
		}

		// Deliveries: seeks by (webhookId, createdAt >= since) in newest-first order with no sort.
		for (let i = 0; i < 4; i++) {
			await store.deliveries.put({
				id: `dlv_${i}`,
				webhookId: "whk_1",
				accountId: "acc_a",
				eventId: `evt_${i}`,
				eventType: "sandbox.created",
				state: "delivered",
				attempts: 1,
				createdAt: 3_000 + i * 100,
				body: "{}",
				history: [],
			});
		}
		queries.splice(0);
		const dlvPage = await store.listDeliveriesPage?.("whk_1", 3_050, { limit: 2 });
		expect(dlvPage?.items.map((d) => d.id)).toEqual(["dlv_3", "dlv_2"]);
		expect(dlvPage?.next).toBeDefined();
		const dlvQuery = queries.find((q) => q.sql.includes("kind = 'deliveries'"));
		const dlvPlan = await planOf(dlvQuery!.sql, dlvQuery!.params);
		expect(dlvPlan[0]).toContain("USING INDEX compute_api_records_deliveries_by_webhook_created");
		expect(dlvPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");
		queries.splice(0);
		const dlvPage2 = await store.listDeliveriesPage?.("whk_1", 3_050, { limit: 2, after: dlvPage?.next });
		expect(dlvPage2?.items.map((d) => d.id)).toEqual(["dlv_1"]);
		expect(dlvPage2?.next).toBeUndefined();
		const dlvQuery2 = queries.find((q) => q.sql.includes("kind = 'deliveries'"));
		const dlvPlan2 = await planOf(dlvQuery2!.sql, dlvQuery2!.params);
		expect(dlvPlan2[0]).toContain("USING INDEX compute_api_records_deliveries_by_webhook_created");
		expect(dlvPlan2.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");

		// Idempotency prefix delete: range seek on the primary key (kind, id).
		await store.idempotency.put({ id: "user:usr_Abc:op:1", createdAt: 1_000, body: "{}" });
		await store.idempotency.put({ id: "user:usr_abc:op:2", createdAt: 1_000, body: "{}" });
		queries.splice(0);
		const deleted = await store.deleteIdempotencyByPrefix?.("user:usr_Abc:", 10);
		expect(deleted).toBe(1);
		expect((await store.idempotency.list()).map((r) => r.id)).toEqual(["user:usr_abc:op:2"]);
		const idemQuery = queries.find((q) => q.sql.includes("kind = 'idempotency'"));
		const idemPlan = await planOf(idemQuery!.sql, idemQuery!.params);
		expect(idemPlan.join(" ")).toContain("USING COVERING INDEX sqlite_autoindex_compute_api_records_1");
	});

	it("reads due webhook deliveries and prunes old finished deliveries through their partial indexes", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		let lastDue: { sql: string; params: readonly SqlValue[] } | undefined;
		let lastOutbox: { sql: string; params: readonly SqlValue[] } | undefined;
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (sql.includes("nextAttemptAt")) lastDue = { sql, params };
				if (sql.includes("'eventOutbox' AND")) lastOutbox = { sql, params };
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};
		const store = await openAccounts(createSqlComputeStore(driver), ...ACCOUNTS);
		const make = (
			id: string,
			state: "pending" | "delivered" | "failed",
			createdAt: number,
			nextAttemptAt?: number,
		) => ({
			id,
			webhookId: "whk_1",
			accountId: "acc_a",
			eventId: `evt_${id}`,
			eventType: "sandbox.running" as const,
			state,
			attempts: 0,
			createdAt,
			...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
			body: "{}",
			history: [],
		});
		await store.deliveries.put(make("dlv_later", "pending", 1_000, 5_000));
		await store.deliveries.put(make("dlv_due_2", "pending", 1_000, 2_000));
		await store.deliveries.put(make("dlv_due_1", "pending", 1_000, 1_500));
		await store.deliveries.put(make("dlv_old_ok", "delivered", 100));
		await store.deliveries.put(make("dlv_old_fail", "failed", 200));
		await store.deliveries.put(make("dlv_fresh_ok", "delivered", 900));

		const due = await store.listDueDeliveries(2_000, 10);
		expect(due.map((d) => d.id)).toEqual(["dlv_due_1", "dlv_due_2"]);
		const duePlan = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastDue?.sql}`, lastDue?.params)).map((row) =>
			String(row.detail),
		);
		expect(duePlan[0]).toContain("USING INDEX compute_api_records_deliveries_pending_due");
		expect(duePlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");
		// Whose each is comes from the index, so passing over a webhook left out reads none of its deliveries.
		const [index] = await database.driver.query("SELECT sql FROM sqlite_master WHERE name = ?", [
			"compute_api_records_deliveries_pending_due",
		]);
		expect(index?.sql).toContain("json_extract(data, '$.webhookId')");

		// One an older gateway wrote says no more than when its event was.
		await store.eventOutbox.put({ id: "evt_older", accountId: "acc_a", createdAt: 1_500 });
		await store.eventOutbox.put({ id: "evt_held", accountId: "acc_a", createdAt: 1_000, claimedUntil: 5_000 });
		await store.eventOutbox.put({ id: "evt_due", accountId: "acc_a", createdAt: 1_000, claimedUntil: 1_600 });
		expect((await store.listDueOutbox(2_000, 10)).map(({ id }) => id)).toEqual(["evt_older", "evt_due"]);
		const outboxPlan = (await database.driver.query(`EXPLAIN QUERY PLAN ${lastOutbox?.sql}`, lastOutbox?.params)).map(
			(row) => String(row.detail),
		);
		expect(outboxPlan[0]).toContain("USING INDEX compute_api_records_event_outbox_due");
		expect(outboxPlan.join(" ")).not.toContain("TEMP B-TREE FOR ORDER BY");
	});

	it("runs bounded history deletes, file URL/device login prunes and pending login counts through their partial indexes", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const captured: { sql: string; params: readonly SqlValue[] }[] = [];
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				captured.push({ sql, params });
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};
		const store = await openAccounts(createSqlComputeStore(driver), ...ACCOUNTS);
		const planOfLast = async () => {
			const last = captured.at(-1);
			if (last === undefined) throw new Error("no query captured");
			return (await database.driver.query(`EXPLAIN QUERY PLAN ${last.sql}`, last.params))
				.map((row) => String(row.detail))
				.join(" | ");
		};

		// Commands bulk delete by sandboxId
		for (let i = 0; i < 4; i++) {
			await store.commands.put({
				id: `cmd_${i}`,
				sandboxId: i < 3 ? "sbx_a" : "sbx_b",
				accountId: "acc_a",
				command: "echo hi",
				cwd: "/",
				state: "exited",
				stdout: "hi",
				stderr: "",
				truncated: false,
				startedAt: 1000 + i,
			});
		}
		expect(await store.deleteCommandsForSandbox?.("sbx_a", 2)).toBe(2);
		expect(await planOfLast()).toContain("compute_api_records_commands_by_sandbox_");
		expect(await store.deleteCommandsForSandbox?.("sbx_a", 2)).toBe(1);
		expect((await store.commands.list()).map((c) => c.id)).toEqual(["cmd_3"]);

		// Deliveries bulk delete by webhookId
		for (let i = 0; i < 4; i++) {
			await store.deliveries.put({
				id: `dlv_${i}`,
				webhookId: i < 3 ? "whk_a" : "whk_b",
				accountId: i < 3 ? "acc_a" : "acc_b",
				eventId: `evt_${i}`,
				eventType: "sandbox.created",
				state: "delivered",
				attempts: 1,
				createdAt: 1000 + i,
				body: "{}",
				history: [],
			});
		}
		expect(await store.deleteDeliveriesForWebhook?.("whk_a", 2)).toBe(2);
		expect(await planOfLast()).toContain("compute_api_records_deliveries_by_webhook");
		expect(await store.deleteDeliveriesForWebhook?.("whk_a", 2)).toBe(1);
		expect((await store.deliveries.list()).map((d) => d.id)).toEqual(["dlv_3"]);

		// Account history bulk delete across all 4 history collections
		await store.deliveries.put({
			id: "dlv_acc",
			webhookId: "whk_x",
			accountId: "acc_del",
			eventId: "evt_x",
			eventType: "sandbox.created",
			state: "delivered",
			attempts: 1,
			createdAt: 1000,
			body: "{}",
			history: [],
		});
		await store.events.put({
			id: "evt_acc",
			type: "sandbox.created",
			accountId: "acc_del",
			sandboxId: "sbx_x",
			createdAt: 1000,
			data: { state: "starting" },
		});
		await store.eventOutbox.put({ id: "evt_acc", accountId: "acc_del", createdAt: 1000 });
		await store.egress.put({
			id: "egr_acc",
			sandboxId: "sbx_x",
			accountId: "acc_del",
			at: 1000,
			method: "CONNECT",
			host: "example.test",
			port: 443,
			decision: "allowed",
			swapped: [],
			inspected: false,
			bytesUp: 0,
			bytesDown: 0,
		});
		await store.sandboxSamples.put({ id: "sbx_x", accountId: "acc_del", samples: [] });
		for (const [kind, indexName] of [
			["deliveries", "compute_api_records_deliveries_by_account"],
			["events", "compute_api_records_events_by_account_seq"],
			["eventOutbox", "compute_api_records_event_outbox_by_account"],
			["egress", "compute_api_records_egress_by_account"],
			["sandboxSamples", "compute_api_records_sandbox_samples_by_account"],
		] as const) {
			expect(await store.deleteAccountHistory?.(kind, "acc_del", 10)).toBe(1);
			expect(await planOfLast()).toContain(indexName);
		}

		// File URLs prune
		await store.fileUrls.put({
			id: "fu_old",
			sandboxId: "sbx_a",
			accountId: "acc_a",
			path: "/a",
			method: "GET",
			createdAt: 100,
			expiresAt: 200,
			grantee: "user:u1",
		});
		await store.fileUrls.put({
			id: "fu_live",
			sandboxId: "sbx_a",
			accountId: "acc_a",
			path: "/b",
			method: "GET",
			createdAt: 100,
			expiresAt: 500,
			grantee: "user:u1",
		});
		expect(await store.pruneExpiredFileUrls?.(300, 10)).toBe(1);
		expect(await planOfLast()).toContain("compute_api_records_file_urls_expires_at");
		expect((await store.fileUrls.list()).map((f) => f.id)).toEqual(["fu_live"]);

		// Device logins prune and covering pending count
		await store.deviceLogins.put({
			id: "dl_exp",
			userCode: "AAAA-0001",
			clientName: "cli",
			state: "pending",
			createdAt: 100,
			expiresAt: 200,
		});
		await store.deviceLogins.put({
			id: "dl_pend",
			userCode: "AAAA-0002",
			clientName: "cli",
			state: "pending",
			createdAt: 100,
			expiresAt: 500,
		});
		await store.deviceLogins.put({
			id: "dl_done",
			userCode: "AAAA-0003",
			clientName: "cli",
			state: "approved",
			createdAt: 100,
			expiresAt: 500,
		});
		expect(await store.countPendingDeviceLogins?.(300)).toBe(1);
		expect(await planOfLast()).toContain("USING COVERING INDEX compute_api_records_device_logins_pending_expires");
		expect(await store.pruneExpiredDeviceLogins?.(300, 10)).toBe(1);
		expect(await planOfLast()).toContain("compute_api_records_device_logins_expires_at");
		expect((await store.deviceLogins.list()).map((d) => d.id).sort()).toEqual(["dl_done", "dl_pend"]);
	});

	it("checks webhook interest in eventWrites through webhooks_by_account instead of LIKE-scanning every webhook", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		let outboxStatement: { sql: string; params: readonly SqlValue[] } | undefined;
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query: (sql, params) => database.driver.query(sql, params),
			batch: (statements) => database.driver.batch(statements),
			batchQuery(statements) {
				const found = statements.find((s) => s.sql.includes("'eventOutbox'"));
				if (found !== undefined) outboxStatement = { sql: found.sql, params: found.params ?? [] };
				return database.driver.batchQuery!(statements);
			},
		};
		const store = await openAccounts(createSqlComputeStore(driver), ...ACCOUNTS);
		for (let i = 0; i < 60; i++) {
			await store.webhooks.put({
				id: `whk_${i}`,
				accountId: `acc_${i % 20}`,
				name: `hook-${i}`,
				url: `https://example.test/${i}`,
				secret: "sec",
				events: i === 2 ? ["sandbox.running"] : ["sandbox.created"],
				enabled: i !== 3,
				consecutiveFailures: 0,
				createdAt: 1000 + i,
			});
		}
		await store.eventWrites.put([
			{
				id: "evt_match",
				type: "sandbox.running",
				accountId: "acc_2",
				sandboxId: "sbx_1",
				createdAt: 2000,
				data: { state: "running" },
			},
		]);
		await store.eventWrites.put([
			{
				id: "evt_miss",
				type: "sandbox.running",
				accountId: "acc_9",
				sandboxId: "sbx_2",
				createdAt: 2001,
				data: { state: "running" },
			},
		]);
		expect((await store.eventOutbox.list()).map((r) => r.id)).toEqual(["evt_match"]);
		expect(outboxStatement?.sql.replace(ACCOUNT_OPEN, "")).not.toContain("LIKE");
		const plan = (
			await database.driver.query(`EXPLAIN QUERY PLAN ${outboxStatement!.sql}`, outboxStatement!.params)
		).map((row) => String(row.detail));
		expect(plan.join(" | ")).toContain("USING INDEX compute_api_records_webhooks_by_account");
		expect(plan.join(" | ")).not.toContain("SCAN compute_api_records");
	});

	it("scopes legacy unscoped SQLite indexes and drops replaced/overlapping ones only after replacements exist", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		// Simulate an existing SQLite deployment with the 8 old unscoped/overlapping indexes.
		await database.driver.batch([
			{
				sql: `CREATE TABLE compute_api_records (
					kind TEXT NOT NULL, id TEXT NOT NULL, seq INTEGER NOT NULL, version INTEGER NOT NULL, data TEXT NOT NULL,
					PRIMARY KEY (kind, id)
				)`,
			},
			{
				sql: "CREATE INDEX compute_api_records_by_sandbox ON compute_api_records (kind, json_extract(data, '$.sandboxId'), seq)",
			},
			{
				sql: "CREATE INDEX compute_api_records_by_secret_hash ON compute_api_records (kind, json_extract(data, '$.secretHash'))",
			},
			{
				sql: "CREATE INDEX compute_api_records_by_host ON compute_api_records (kind, json_extract(data, '$.hostId'), seq)",
			},
			{
				sql: "CREATE INDEX compute_api_records_by_account_state ON compute_api_records (kind, json_extract(data, '$.accountId'), json_extract(data, '$.state'), seq)",
			},
			{
				sql: "CREATE INDEX compute_api_records_by_object ON compute_api_records (kind, json_extract(data, '$.objectId'), seq)",
			},
			{
				sql: "CREATE INDEX compute_api_records_snapshots_by_account_kind ON compute_api_records (kind, json_extract(data, '$.accountId'), json_extract(data, '$.kind'), seq) WHERE kind = 'snapshots'",
			},
			{
				sql: "CREATE INDEX compute_api_records_deliveries_by_state ON compute_api_records (kind, json_extract(data, '$.state'), seq) WHERE kind = 'deliveries'",
			},
			{
				sql: "CREATE INDEX compute_api_records_runner_jobs_by_integration ON compute_api_records (kind, json_extract(data, '$.integrationId'), seq) WHERE kind = 'githubRunnerJobs'",
			},
		]);
		const order: string[] = [];
		const traced: SqlDriver = {
			dialect: database.driver.dialect,
			query: (sql, params) => database.driver.query(sql, params),
			batch(statements) {
				for (const stmt of statements) {
					if (stmt.sql.startsWith("CREATE INDEX") || stmt.sql.startsWith("DROP INDEX")) order.push(stmt.sql);
				}
				return database.driver.batch(statements);
			},
		};
		await migrateComputeStore(traced);
		const firstDrop = order.findIndex((sql) => sql.startsWith("DROP INDEX"));
		const lastCreate = order.findLastIndex((sql) => sql.startsWith("CREATE INDEX"));
		expect(firstDrop).toBeGreaterThan(lastCreate);

		const remaining = await database.driver.query<{ name: string; sql: string }>(
			"SELECT name, sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL",
		);
		const names = new Set(remaining.map((r) => r.name));
		for (const obsolete of [
			"compute_api_records_by_sandbox",
			"compute_api_records_by_secret_hash",
			"compute_api_records_by_host",
			"compute_api_records_by_account_state",
			"compute_api_records_by_object",
			"compute_api_records_snapshots_by_account_kind",
			"compute_api_records_deliveries_by_state",
			"compute_api_records_runner_jobs_by_integration",
		]) {
			expect(names.has(obsolete), obsolete).toBe(false);
		}
		// Every secondary index beyond compute_api_records_order must be partial (`WHERE kind = '...'`).
		for (const idx of remaining) {
			if (idx.name === "compute_api_records_order") continue;
			expect(idx.sql, idx.name).toMatch(/WHERE kind = '/);
		}
	});
});

/** Runs Postgres `EXPLAIN` and returns the full plan text. */
async function pgExplain(driver: SqlDriver, sql: string, params: readonly SqlValue[] = []): Promise<string> {
	const rows = await driver.query(`EXPLAIN ${sql}`, params);
	return rows.map((row) => String(row["QUERY PLAN"] ?? Object.values(row)[0])).join("\n");
}

describe("hot compute store reads on Postgres (PGlite)", { timeout: pgliteDatabase.testTimeoutMs }, () => {
	it("each seek by an index (no Seq Scan) and answer as the memory store does, oldest first", async () => {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		// Seed enough records across kinds so Postgres's cost planner prefers index scans after ANALYZE.
		const records = seed(600);
		await openAccounts(createSqlComputeStore(database.driver), ...ACCOUNTS);
		for (const [kind, rows] of Object.entries(records)) {
			const collection = sqlCollection<Row>(database.driver, kind);
			for (const row of rows) await collection.put(row);
		}
		await database.driver.query("ANALYZE compute_api_records");

		let lastQuery: { sql: string; params: readonly SqlValue[] } | undefined;
		const driver: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (sql.startsWith("SELECT seq, data FROM compute_api_records WHERE")) lastQuery = { sql, params };
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};

		for (const read of READS) {
			const memory = memoryCollection<Row>();
			for (const row of records[read.kind] ?? []) await memory.put(row);
			const answer = await sqlCollection<Row>(driver, read.kind).list(read.where, read.anyOf);
			expect(answer, read.name).toEqual(await memory.list(read.where, read.anyOf));
			expect(answer.length, read.name).toBeGreaterThan(0);
			const plan = await pgExplain(database.driver, lastQuery!.sql, lastQuery!.params);
			expect(plan, `${read.name}:\n${plan}`).not.toContain("Seq Scan on compute_api_records");
			expect(plan, `${read.name}:\n${plan}`).not.toContain("compute_api_records_order");
			expect(plan, `${read.name}:\n${plan}`).toMatch(/Index (?:Only )?Scan|Bitmap Index Scan/);
			expect(plan, `${read.name}:\n${plan}`).toContain(read.postgresIndex ?? "compute_api_records_");
		}
	});

	it("runs sweep, snapshotUses, sandboxRuns, paging, pruning, counts and eventWrites through Postgres indexes without Seq Scan", async () => {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);

		const store = await openAccounts(createSqlComputeStore(database.driver), ...ACCOUNTS);
		const raw = (kind: string) =>
			sqlCollection<Record<string, unknown> & { readonly id: string }>(database.driver, kind);

		// Populate realistic background volume so Postgres's planner chooses index scans on every hot query.
		for (let i = 0; i < 400; i++) {
			await raw("sandboxes").put({
				id: `sbx_${i}`,
				accountId: `acc_${i % 15}`,
				hostId: `host_${i % 4}`,
				type: "microvm",
				state: i < 15 ? "running" : "deleted",
				capabilities: { ports: i !== 1 },
				runs: [{ from: 1000, to: 2000 + i }],
				...(i < 5 ? { source: { snapshotId: "snap_hot" } } : {}),
			});
		}
		for (let i = 0; i < 150; i++) {
			await store.commands.put({
				id: `cmd_${i}`,
				sandboxId: `sbx_${i % 20}`,
				accountId: `acc_${i % 15}`,
				command: `echo ${i}`,
				cwd: "/",
				state: i % 15 === 0 ? "running" : "exited",
				stdout: i === 0 ? "bin\u0000out" : "ok",
				stderr: "",
				truncated: false,
				startedAt: 1000 + i,
			});
		}
		for (let i = 0; i < 150; i++) {
			await store.snapshots.put({
				id: `snap_${i}`,
				accountId: `acc_${i % 15}`,
				kind: i % 3 === 0 ? "saved" : "automatic",
				sandboxId: `sbx_${i % 20}`,
				sandboxType: "isolate",
				state: i % 20 === 0 ? "deleting" : "ready",
				trigger: "manual",
				memory: false,
				sizeBytes: 100,
				createdAt: 2000 + i,
				...(i % 3 !== 0 ? { expiresAt: 500 + i * 10 } : {}),
				takenAt: 2000 + i,
				createdBy: { kind: "user", id: "usr_1", name: "Tom" },
			});
		}
		for (let i = 0; i < 150; i++) {
			await store.deliveries.put({
				id: `dlv_${i}`,
				webhookId: `whk_${i % 20}`,
				accountId: `acc_${i % 15}`,
				eventId: `evt_${i}`,
				eventType: "sandbox.running",
				state: i < 10 ? "pending" : "delivered",
				attempts: i < 10 ? 0 : 1,
				createdAt: 1000 + i,
				...(i < 10 ? { nextAttemptAt: 500 + i * 10 } : {}),
				body: "{}",
				history: [],
			});
		}
		for (let i = 0; i < 120; i++) {
			await store.webhooks.put({
				id: `whk_${i}`,
				accountId: `acc_${i % 30}`,
				name: `hook-${i}`,
				url: `https://example.test/${i}`,
				secret: "sec",
				events: i === 2 ? ["sandbox.running"] : ["sandbox.created"],
				enabled: i % 3 !== 0,
				consecutiveFailures: 0,
				createdAt: 1000 + i,
			});
		}
		for (let i = 0; i < 150; i++) {
			await store.events.put({
				id: `evt_${i}`,
				type: "sandbox.running",
				accountId: `acc_${i % 15}`,
				sandboxId: `sbx_${i % 20}`,
				createdAt: 1000 + i,
				data: { state: "running" },
			});
			await store.eventOutbox.put({ id: `evt_${i}`, accountId: `acc_${i % 15}`, createdAt: 1000 + i });
		}
		for (let i = 0; i < 120; i++) {
			await store.egress.put({
				id: `egr_${i}`,
				sandboxId: `sbx_${i % 20}`,
				accountId: `acc_${i % 15}`,
				at: 1000 + i,
				method: "CONNECT",
				host: "example.test",
				port: 443,
				decision: "allowed",
				swapped: [],
				inspected: false,
				bytesUp: 0,
				bytesDown: 0,
			});
		}
		for (let i = 0; i < 120; i++) {
			await store.githubRunnerJobs.put({
				id: `ghr_${i % 10}:${i}`,
				integrationId: `ghr_${i % 10}`,
				accountId: "acc_1",
				jobId: i,
				runId: 1,
				repository: "o/r",
				name: `job-${i}`,
				labels: ["self-hosted"],
				state: i % 5 === 0 ? "queued" : "completed",
				queuedAt: 1000 + i,
				updatedAt: 1000 + i,
			});
		}
		for (let i = 0; i < 80; i++) {
			await store.usageClaims.put({ id: `clm_${i}`, hostId: "h1", owner: "o1", keepUntil: 100 + i * 10 });
			await store.fileUrls.put({
				id: `fu_${i}`,
				sandboxId: "sbx_1",
				accountId: "acc_1",
				path: `/p/${i}`,
				method: "GET",
				createdAt: 100,
				expiresAt: 100 + i * 10,
				grantee: "user:u1",
			});
			await store.deviceLogins.put({
				id: `dl_${i}`,
				userCode: `AAAA-${String(i).padStart(4, "0")}`,
				clientName: "cli",
				state: i < 5 ? "pending" : "approved",
				createdAt: 100,
				expiresAt: 100 + i * 10,
			});
			await store.idempotency.put({
				id: `idem_${i}`,
				createdAt: 100 + i * 10,
				body: "{}",
			});
			await store.environments.put({
				...{ id: `env_${i}`, accountId: "acc_1", name: `env-${i}`, variables: [], files: [], repos: [], grants: [] },
				...{ secretsVersion: 1, createdAt: 100, updatedAt: 100 },
			});
		}
		await database.driver.query("ANALYZE compute_api_records");

		const captured: { sql: string; params: readonly SqlValue[] }[] = [];
		const traced: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				captured.push({ sql, params });
				return database.driver.query(sql, params);
			},
			batch(statements) {
				for (const s of statements) captured.push({ sql: s.sql, params: s.params ?? [] });
				return database.driver.batch(statements);
			},
			batchQuery(statements) {
				for (const s of statements) captured.push({ sql: s.sql, params: s.params ?? [] });
				return database.driver.batchQuery!(statements);
			},
		};
		const tracedStore = createSqlComputeStore(traced);

		const expectIndexed = async (
			label: string,
			query: { sql: string; params: readonly SqlValue[] },
			indexPart: string,
		) => {
			const plan = await pgExplain(database.driver, query.sql, query.params);
			expect(plan, `${label}:\n${plan}`).not.toContain("Seq Scan on compute_api_records");
			expect(plan, `${label}:\n${plan}`).toContain(indexPart);
		};

		// 1. listSandboxesForSweep
		captured.splice(0);
		const sweep = await tracedStore.listSandboxesForSweep();
		expect(sweep.length).toBe(15);
		await expectIndexed("listSandboxesForSweep", captured[0]!, "compute_api_records_sandboxes_sweep");

		// 2. snapshotUses
		captured.splice(0);
		const uses = await tracedStore.snapshotUses("acc_0", ["snap_hot"]);
		expect(uses.get("snap_hot")).toBe(1);
		await expectIndexed("snapshotUses", captured[0]!, "compute_api_records_sandboxes_by_snapshot_source");

		// 3. sandboxRuns (undeleted + deleted page)
		captured.splice(0);
		await tracedStore.sandboxRuns("acc_1", 1000, { limit: 10 });
		expect(captured).toHaveLength(2);
		await expectIndexed("sandboxRuns undeleted", captured[0]!, "compute_api_records_sandboxes_by_account_");
		await expectIndexed("sandboxRuns deleted", captured[1]!, "compute_api_records_sandboxes_deleted_by_last_run");

		// 4. events.listNewest by account and by sandbox (including SQL type filter and bounded since window)
		captured.splice(0);
		await tracedStore.events.listNewest({ accountId: "acc_1" }, { limit: 5 });
		await expectIndexed("events by account", captured[0]!, "compute_api_records_events_by_account_seq");
		captured.splice(0);
		await tracedStore.events.listNewest({ accountId: "acc_1" }, { limit: 5, filter: { type: "sandbox.running" } });
		await expectIndexed("events by account + type", captured[0]!, "compute_api_records_events_by_account_seq");
		captured.splice(0);
		await tracedStore.events.listNewest(
			{ accountId: "acc_1" },
			{ limit: 5, filter: { type: "sandbox.running" }, since: { field: "createdAt", at: 1000 } },
		);
		await expectIndexed("events by account + type + since", captured[0]!, "compute_api_records_events_by_account_seq");
		captured.splice(0);
		await tracedStore.events.listNewest({ sandboxId: "sbx_1" }, { limit: 5 });
		await expectIndexed("events by sandbox", captured[0]!, "compute_api_records_events_by_sandbox_seq");

		// 4b. sandboxes.listNewest (single-state and multi-state UNION ALL merge)
		captured.splice(0);
		await tracedStore.sandboxes.listNewest({ accountId: "acc_1" }, { limit: 5, anyOf: { state: ["running"] } });
		await expectIndexed(
			"sandboxes newest single state",
			captured[0]!,
			"compute_api_records_sandboxes_by_account_state",
		);
		captured.splice(0);
		await tracedStore.sandboxes.listNewest(
			{ accountId: "acc_1" },
			{ limit: 5, anyOf: { state: ["starting", "running", "stopping"] } },
		);
		await expectIndexed(
			"sandboxes newest active states",
			captured[0]!,
			"compute_api_records_sandboxes_by_account_state",
		);

		// 4c. unendedCommands (each state's by index)
		captured.splice(0);
		await tracedStore.unendedCommands("sbx_1");
		await expectIndexed("unendedCommands", captured[0]!, "compute_api_records_commands_by_sandbox_");

		// 5. eventWrites.put (webhook interest check without LIKE or Seq Scan)
		captured.splice(0);
		await tracedStore.eventWrites.put([
			{
				id: "evt_new_pg",
				type: "sandbox.running",
				accountId: "acc_2",
				sandboxId: "sbx_1",
				createdAt: 5000,
				data: { state: "running" },
			},
		]);
		expect(captured[0]!.sql.replace(ACCOUNT_OPEN, "")).not.toContain("LIKE");
		await expectIndexed("eventWrites.put", captured[0]!, "compute_api_records_webhooks_by_account");

		// 6. listCommandsPage (including NUL-bearing cmd_0!)
		captured.splice(0);
		const cmdPage = await tracedStore.listCommandsPage("sbx_0", { limit: 3, outputBytes: 64, maxBytes: 1e6 });
		expect(cmdPage.items.length).toBe(3);
		await expectIndexed("listCommandsPage", captured[0]!, "compute_api_records_commands_by_sandbox_");

		// 7. listSnapshotsPage (all 4 filter shapes + cursor)
		for (const [where, index] of [
			[{ accountId: "acc_1" }, "compute_api_records_snapshots_by_account_created"],
			[{ accountId: "acc_1", kind: "saved" as const }, "compute_api_records_snapshots_by_account_kind_created"],
			[{ accountId: "acc_1", sandboxId: "sbx_1" }, "compute_api_records_snapshots_by_sandbox_created"],
			[
				{ accountId: "acc_1", sandboxId: "sbx_1", kind: "saved" as const },
				"compute_api_records_snapshots_by_sandbox_created",
			],
		] as const) {
			captured.splice(0);
			const page = await tracedStore.listSnapshotsPage(where, { limit: 2 });
			await expectIndexed(`listSnapshotsPage ${index}`, captured[0]!, index);
			if (page.next !== undefined) {
				captured.splice(0);
				await tracedStore.listSnapshotsPage(where, { limit: 2, after: page.next });
				await expectIndexed(`listSnapshotsPage cursor ${index}`, captured[0]!, index);
			}
		}

		// 8. listDeliveriesPage, listDueDeliveries
		captured.splice(0);
		const dlvP1 = await tracedStore.listDeliveriesPage("whk_1", 1000, { limit: 2 });
		await expectIndexed("listDeliveriesPage", captured[0]!, "compute_api_records_deliveries_by_webhook_created");
		if (dlvP1.next !== undefined) {
			captured.splice(0);
			await tracedStore.listDeliveriesPage("whk_1", 1000, { limit: 2, after: dlvP1.next });
			await expectIndexed(
				"listDeliveriesPage cursor",
				captured[0]!,
				"compute_api_records_deliveries_by_webhook_created",
			);
		}

		captured.splice(0);
		const due = await tracedStore.listDueDeliveries(520, 5);
		expect(due.length).toBe(3);
		await expectIndexed("listDueDeliveries", captured[0]!, "compute_api_records_deliveries_pending_due");

		captured.splice(0);
		await tracedStore.listDueOutbox(Number.MAX_SAFE_INTEGER, 1);
		await expectIndexed("listDueOutbox", captured[0]!, "compute_api_records_event_outbox_due");

		// 9. listRecentGithubRunnerJobs, pruneGithubRunnerJobs, pruneUsageClaims
		captured.splice(0);
		await tracedStore.listRecentGithubRunnerJobs("ghr_1", 5);
		await expectIndexed("listRecentGithubRunnerJobs", captured[0]!, "compute_api_records_runner_jobs_by_");

		captured.splice(0);
		await tracedStore.pruneGithubRunnerJobs("ghr_1", 1030, 5);
		await expectIndexed("pruneGithubRunnerJobs", captured[0]!, "compute_api_records_runner_jobs_ended_updated_at");

		captured.splice(0);
		await tracedStore.pruneUsageClaims(130, 5);
		await expectIndexed("pruneUsageClaims", captured[0]!, "compute_api_records_usage_claims_keep_until");

		// 10. egressWrites.trim
		await tracedStore.egressWrites.append([
			{
				id: "egr_new",
				sandboxId: "sbx_1",
				accountId: "acc_1",
				at: 9999,
				method: "CONNECT",
				host: "example.test",
				port: 443,
				decision: "allowed",
				swapped: [],
				inspected: false,
				bytesUp: 0,
				bytesDown: 0,
			},
		]);
		captured.splice(0);
		await tracedStore.egressWrites.trim("sbx_1", 5);
		await expectIndexed("egressWrites.trim", captured[0]!, "compute_api_records_egress_by_sandbox_at");

		// 11. deleteCommandsForSandbox, deleteDeliveriesForWebhook, deleteAccountHistory (every kind)
		captured.splice(0);
		await tracedStore.deleteCommandsForSandbox("sbx_2", 2);
		await expectIndexed("deleteCommandsForSandbox", captured[0]!, "compute_api_records_commands_by_sandbox_");

		captured.splice(0);
		await tracedStore.deleteDeliveriesForWebhook("whk_2", 2);
		await expectIndexed(
			"deleteDeliveriesForWebhook",
			captured[0]!,
			"compute_api_records_deliveries_by_webhook_created",
		);

		for (const [kind, indexName] of [
			["deliveries", "compute_api_records_deliveries_by_account"],
			["events", "compute_api_records_events_by_account_seq"],
			["eventOutbox", "compute_api_records_event_outbox_by_account"],
			["egress", "compute_api_records_egress_by_account"],
			["sandboxSamples", "compute_api_records_sandbox_samples_by_account"],
		] as const) {
			captured.splice(0);
			await tracedStore.deleteAccountHistory(kind, "acc_3", 2);
			await expectIndexed(`deleteAccountHistory ${kind}`, captured[0]!, indexName);
		}

		// 12. fileUrls & deviceLogins
		captured.splice(0);
		await tracedStore.pruneExpiredFileUrls(130, 5);
		await expectIndexed("pruneExpiredFileUrls", captured[0]!, "compute_api_records_file_urls_expires_at");

		captured.splice(0);
		await tracedStore.countPendingDeviceLogins(50);
		await expectIndexed("countPendingDeviceLogins", captured[0]!, "compute_api_records_device_logins_pending_expires");

		captured.splice(0);
		await tracedStore.pruneExpiredDeviceLogins(130, 5);
		await expectIndexed("pruneExpiredDeviceLogins", captured[0]!, "compute_api_records_device_logins_expires_at");

		// 13. Hot write/read indexes: host usage projection, active sandbox count, missing-ports microVMs, idempotency prune
		captured.splice(0);
		await tracedStore.listHostSandboxesForUsage("host_1");
		await expectIndexed("listHostSandboxesForUsage", captured[0]!, "compute_api_records_sandboxes_by_host_state");
		expect(captured[0]!.sql).toContain("strpos(data, '\"oomKills\"')");

		captured.splice(0);
		await tracedStore.listHostSandboxesForUsage("host_1", ["sbx_1", "sbx_2"]);
		await expectIndexed("listHostSandboxesForUsage(ids)", captured[0]!, "compute_api_records_pkey");

		captured.splice(0);
		await tracedStore.listHostSandboxesForUsage(
			"host_1",
			Array.from({ length: 100 }, (_, i) => `sbx_${i}`),
		);
		await expectIndexed("listHostSandboxesForUsage(>80 ids via inJson)", captured[0]!, "compute_api_records_pkey");

		captured.splice(0);
		await tracedStore.countActiveSandboxes("acc_1");
		await expectIndexed("countActiveSandboxes", captured[0]!, "compute_api_records_sandboxes_by_account_");

		captured.splice(0);
		await tracedStore.listMicrovmsMissingPorts();
		await expectIndexed("listMicrovmsMissingPorts", captured[0]!, "compute_api_records_sandboxes_missing_ports");

		captured.splice(0);
		await tracedStore.listSandboxesForLossRecovery();
		await expectIndexed("listSandboxesForLossRecovery", captured[0]!, "compute_api_records_sandboxes_loss_recovery");

		captured.splice(0);
		await tracedStore.listHostAllocatedSandboxes();
		await expectIndexed("listHostAllocatedSandboxes (all)", captured[0]!, "compute_api_records_sandboxes_by_state");

		captured.splice(0);
		await tracedStore.listHostAllocatedSandboxes(["host_1"]);
		await expectIndexed(
			"listHostAllocatedSandboxes (subset)",
			captured[0]!,
			"compute_api_records_sandboxes_by_host_state",
		);

		captured.splice(0);
		await tracedStore.listHostAllocatedSandboxes(Array.from({ length: 100 }, (_, i) => `host_${i}`));
		await expectIndexed(
			"listHostAllocatedSandboxes (>80 hosts via inJson)",
			captured[0]!,
			"compute_api_records_sandboxes_by_host_state",
		);

		captured.splice(0);
		await tracedStore.loadRollupBatch(["sbx_1", "sbx_2"]);
		await expectIndexed("loadRollupBatch", captured[0]!, "compute_api_records_pkey");

		captured.splice(0);
		await tracedStore.savedRefs();
		await expectIndexed("savedRefs", captured[0]!, "compute_api_records_snapshots_by_kind_state");

		captured.splice(0);
		await tracedStore.savedRefs(["host_1/snap_1", "ssnap_2"]);
		await expectIndexed("savedRefs of some", captured[0]!, "compute_api_records_snapshots_by_ref");

		captured.splice(0);
		const expiredP1 = await tracedStore.listExpiredAutomaticSnapshots(800, { limit: 2 });
		await expectIndexed(
			"listExpiredAutomaticSnapshots",
			captured[0]!,
			"compute_api_records_snapshots_automatic_ready_expires",
		);
		if (expiredP1.next !== undefined) {
			captured.splice(0);
			await tracedStore.listExpiredAutomaticSnapshots(800, { limit: 2, after: expiredP1.next });
			await expectIndexed(
				"listExpiredAutomaticSnapshots cursor",
				captured[0]!,
				"compute_api_records_snapshots_automatic_ready_expires",
			);
		}

		captured.splice(0);
		await tracedStore.snapshotDependents([
			{ id: "snap_1", accountId: "acc_1" },
			{ id: "snap_2", accountId: "acc_2" },
		]);
		await expectIndexed("snapshotDependents", captured[0]!, "compute_api_records_sandboxes_by_account_");

		captured.splice(0);
		await tracedStore.environmentSandboxCounts("acc_1");
		await expectIndexed("environmentSandboxCounts", captured[0]!, "compute_api_records_sandboxes_by_account_");

		captured.splice(0);
		await tracedStore.environmentSigning(["env_1", "env_2"]);
		await expectIndexed("environmentSigning", captured[0]!, "compute_api_records_pkey");

		captured.splice(0);
		await tracedStore.existingEnvironmentIds(["env_1", "env_2"]);
		await expectIndexed("existingEnvironmentIds", captured[0]!, "compute_api_records_pkey");

		captured.splice(0);
		await tracedStore.listHostConnectionSandboxes("host_1");
		await expectIndexed("listHostConnectionSandboxes", captured[0]!, "compute_api_records_sandboxes_by_host_state");

		captured.splice(0);
		await tracedStore.listUsageExportSandboxes({ state: "running", accountIds: ["acc_1"] });
		await expectIndexed(
			"listUsageExportSandboxes(accountIds)",
			captured[0]!,
			"compute_api_records_sandboxes_by_account_state",
		);

		captured.splice(0);
		await tracedStore.listUsageExportSandboxes({ ids: ["sbx_1", "sbx_2"] });
		await expectIndexed("listUsageExportSandboxes(ids)", captured[0]!, "compute_api_records_pkey");
	});

	it("uses covering/partial SQLite indexes for usage projection, active counts and missing ports, and enforces concurrent limits atomically", async () => {
		for (const factory of [nodeSqliteDatabase, pgliteDatabase] as const) {
			const database = await factory.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const store = createSqlComputeStore(database.driver);

			const fullCapabilities = (ports: boolean): StoredSandbox["capabilities"] => ({
				exec: true,
				files: true,
				javascript: true,
				python: true,
				ssh: true,
				desktop: false,
				browser: false,
				ports,
				docker: false,
				kvm: false,
				pause: true,
			});

			const makeSandbox = (id: string, extra: Partial<StoredSandbox> = {}): StoredSandbox => ({
				id,
				accountId: "acc_1",
				ownerUserId: "usr_1",
				visibility: "organisation",
				name: id,
				subdomain: id,
				type: "microvm",
				state: "running",
				image: "kantel/base:1",
				hostId: "host_1",
				capabilities: fullCapabilities(true),
				env: {},
				labels: {},
				hostLabels: {},
				ports: [],
				runs: [{ from: 1000 }],
				samples: [],
				autoStopMinutes: null,
				idleStopMinutes: null,
				createdBy: { kind: "user", id: "usr_1", name: "Tom" },
				createdAt: 1000,
				...extra,
			});

			for (let i = 0; i < 60; i++) {
				await store.sandboxes.put(
					makeSandbox(`sbx_${i}`, {
						hostId: `host_${i % 3}`,
						state: i < 12 ? "running" : i === 12 ? "lost" : i === 13 ? "deleting" : "deleted",
						...(i === 0 ? { oomKills: { count: 2, at: 1500 } } : {}),
						...(i === 1 ? { capabilities: fullCapabilities(false) } : {}),
						...(i === 2
							? {
									losing: { hostId: "host_2", eventId: "evt_l", previousState: "running", at: 1200 },
								}
							: {}),
						...(i === 12 ? { lostEvent: { eventId: "evt_le", previousState: "running" } } : {}),
						...(i === 13
							? {
									losing: { hostId: "host_1", eventId: "evt_del", previousState: "deleting", at: 1200 },
								}
							: {}),
					}),
				);
			}
			for (let i = 0; i < 40; i++) {
				await store.idempotency.put({ id: `idem_${i}`, createdAt: 100 + i * 10, body: "{}" });
			}

			if (database.driver.dialect === "sqlite") {
				const captured: { sql: string; params: readonly SqlValue[] }[] = [];
				const traced: SqlDriver = {
					dialect: "sqlite",
					query(sql, params = []) {
						captured.push({ sql, params });
						return database.driver.query(sql, params);
					},
					batch: (stmts) => database.driver.batch(stmts),
				};
				const tracedStore = createSqlComputeStore(traced);
				const explain = async (q: { sql: string; params: readonly SqlValue[] }) =>
					(await database.driver.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, q.params))
						.map((row) => row.detail)
						.join("\n");

				captured.splice(0);
				const usageRows = await tracedStore.listHostSandboxesForUsage("host_0");
				expect(usageRows.find((r) => r.id === "sbx_0")).toEqual({ id: "sbx_0", oomKills: { count: 2, at: 1500 } });
				expect(await explain(captured[0]!)).toContain("USING COVERING INDEX compute_api_records_sandboxes_host_usage");

				captured.splice(0);
				const scopedUsageRows = await tracedStore.listHostSandboxesForUsage("host_0", ["sbx_0", "sbx_3"]);
				expect(scopedUsageRows).toEqual([{ id: "sbx_0", oomKills: { count: 2, at: 1500 } }, { id: "sbx_3" }]);
				expect(await explain(captured[0]!)).toContain("USING COVERING INDEX compute_api_records_sandboxes_host_usage");

				captured.splice(0);
				expect(await tracedStore.countActiveSandboxes("acc_1")).toBe(12);
				expect(await explain(captured[0]!)).toContain(
					"USING COVERING INDEX compute_api_records_sandboxes_by_account_state",
				);

				captured.splice(0);
				expect(await tracedStore.listMicrovmsMissingPorts()).toEqual(["sbx_1"]);
				expect(await explain(captured[0]!)).toContain(
					"USING COVERING INDEX compute_api_records_sandboxes_missing_ports",
				);

				captured.splice(0);
				expect((await tracedStore.listSandboxesForLossRecovery()).map((row) => row.id)).toEqual(["sbx_2", "sbx_12"]);
				expect(await explain(captured[0]!)).toContain("compute_api_records_sandboxes_loss_recovery");

				captured.splice(0);
				await tracedStore.listExpiredAutomaticSnapshots(500);
				const expiredPlan = await explain(captured[0]!);
				expect(expiredPlan).toContain("USING INDEX compute_api_records_snapshots_automatic_ready_expires");
				expect(expiredPlan).not.toContain("TEMP B-TREE");

				captured.splice(0);
				await tracedStore.listExpiredAutomaticSnapshots(500, { limit: 10, after: { at: 200, seq: 1 } });
				const expiredCursorPlan = await explain(captured[0]!);
				expect(expiredCursorPlan).toContain("USING INDEX compute_api_records_snapshots_automatic_ready_expires");
				expect(expiredCursorPlan).not.toContain("TEMP B-TREE");

				captured.splice(0);
				await tracedStore.snapshotDependents([{ id: "snap_1", accountId: "acc_1" }]);
				expect(await explain(captured[0]!)).toContain(
					"USING INDEX compute_api_records_sandboxes_by_account_state (kind=? AND <expr>=? AND <expr>=?)",
				);

				captured.splice(0);
				await tracedStore.environmentSandboxCounts("acc_1");
				expect(await explain(captured[0]!)).toContain(
					"USING INDEX compute_api_records_sandboxes_by_account_state (kind=? AND <expr>=? AND <expr>=?)",
				);

				captured.splice(0);
				await tracedStore.listHostAllocatedSandboxes(Array.from({ length: 100 }, (_, i) => `host_${i}`));
				expect(await explain(captured[0]!)).toContain(
					"USING INDEX compute_api_records_sandboxes_by_host_state (kind=? AND <expr>=? AND <expr>=?)",
				);

				captured.splice(0);
				await tracedStore.loadRollupBatch(["sbx_0", "sbx_1"]);
				expect(await explain(captured[0]!)).toContain("USING INDEX sqlite_autoindex_compute_api_records_1");
			} else {
				expect((await store.listSandboxesForLossRecovery()).map((row) => row.id)).toEqual(["sbx_2", "sbx_12"]);
			}

			// Atomic capacity insert: 8 concurrent attempts against a limit of 15 (12 already active) admit exactly 3.
			const outcomes = await Promise.all(
				Array.from({ length: 8 }, (_, i) =>
					store.insertSandboxesWithinLimit(
						[makeSandbox(`sbx_race_${i}`, { state: "starting", booting: { heartbeatAt: 1 } })],
						"acc_1",
						15,
					),
				),
			);
			expect(outcomes.filter((outcome) => outcome)).toHaveLength(3);
			expect(outcomes.filter((outcome) => !outcome)).toHaveLength(5);
			expect(await store.countActiveSandboxes("acc_1")).toBe(15);
		}
	});

	it("lets a save through by its account's saved snapshots alone, read and checked through their index", async () => {
		for (const factory of [nodeSqliteDatabase, pgliteDatabase] as const) {
			const database = await factory.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const snapshots = sqlCollection<Row & { readonly createdAt: number }>(database.driver, "snapshots");
			for (const index of Array(600).keys()) {
				await snapshots.put({
					id: `snap_${index}`,
					accountId: `acc_${index % 30}`,
					kind: index % 5 === 0 ? "saved" : "automatic",
					name: index === 0 ? "name_60" : `name_${index}`,
					state: index === 0 ? "creating" : "ready",
					createdAt: index,
				});
			}
			const accounts = sqlCollection<Row>(database.driver, "accounts");
			for (const index of Array(30).keys()) await accounts.put({ id: `acc_${index}` });
			const postgres = database.driver.dialect === "postgres";
			if (postgres) await database.driver.query("ANALYZE compute_api_records");
			const ran: { sql: string; params?: readonly SqlValue[] }[] = [];
			const store = createSqlComputeStore({
				dialect: database.driver.dialect,
				query(sql, params) {
					ran.push({ sql, params });
					return database.driver.query(sql, params);
				},
				batch: (statements) => database.driver.batch(statements),
				async batchQuery(statements) {
					ran.push(...statements);
					return (await database.driver.batchQuery?.(statements)) ?? [];
				},
			});
			const replaced = await store.admitSavedSnapshot(
				{ id: "snap_0", accountId: "acc_0", name: "name_60" },
				({ named }) => named,
			);
			expect(replaced).toHaveLength(1);
			const byAccount = ran.filter(({ sql }) => sql.includes("'accountId'") || sql.includes("$.accountId"));
			expect(byAccount).toHaveLength(2);
			for (const { sql, params = [] } of ran) {
				if (sql.includes("advisory")) continue;
				const plan = postgres
					? await pgExplain(database.driver, sql, params)
					: (await database.driver.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, params))
							.map((row) => row.detail)
							.join("\n");
				expect(plan).not.toMatch(/Seq Scan on compute_api_records|SCAN compute_api_records|compute_api_records_order/);
				if (byAccount.some((read) => read.sql === sql)) {
					expect(plan).toContain("compute_api_records_snapshots_by_account_");
				}
			}
		}
	});

	it("builds Postgres indexes CONCURRENTLY outside a transaction and indexes NUL/lone-surrogate rows cleanly", async () => {
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		const createCalls: string[] = [];
		const traced: SqlDriver = {
			dialect: database.driver.dialect,
			query(sql, params = []) {
				if (sql.startsWith("CREATE ") && sql.includes("INDEX ")) createCalls.push(sql);
				return database.driver.query(sql, params);
			},
			batch: (statements) => database.driver.batch(statements),
		};
		await migrateComputeStore(traced);
		expect(createCalls.length).toBeGreaterThan(30);
		for (const sql of createCalls) {
			expect(sql, sql).toContain("CONCURRENTLY");
		}
		// Running migrate again skips already-valid indexes.
		createCalls.splice(0);
		await migrateComputeStore(traced);
		expect(createCalls).toEqual([]);

		// Records with NUL bytes and lone surrogates write cleanly with all expression indexes present,
		// are found via indexed SQL queries without fallback, and preserve raw JSON verbatim on readback.
		const store = await openAccounts(createSqlComputeStore(database.driver), "acc_bin");
		await store.commands.put({
			id: "cmd_bin",
			sandboxId: "sbx_bin",
			accountId: "acc_bin",
			command: "cat /bin/ls",
			cwd: "/",
			state: "exited",
			stdout: "hello\u0000world\uD800end",
			stderr: "",
			truncated: false,
			startedAt: 1000,
		});
		const listed = await store.commands.list({ sandboxId: "sbx_bin" });
		expect(listed.map((c) => c.id)).toEqual(["cmd_bin"]);
		expect(listed[0]?.stdout).toBe("hello\u0000world\uD800end");

		// Environments, templates and pools also use `compute_api_jsonb(data)` in their unique indexes,
		// so escaped NULs and lone surrogates in values or names write, read back verbatim and enforce uniqueness.
		const odd = "v\u0000\uD800";
		await store.environments.put({
			id: "env_bin",
			accountId: "acc_bin",
			name: "env-\u0000-\uD800",
			variables: [{ name: "SECRET", protected: false, value: odd, bindings: [], updatedAt: 1000 }],
			files: [],
			repos: [],
			grants: [],
			secretsVersion: 1,
			createdAt: 1000,
			updatedAt: 1000,
		});
		const listedEnvs = await store.environments.list({ accountId: "acc_bin", name: "env-\u0000-\uD800" });
		expect(listedEnvs.map((e) => e.id)).toEqual(["env_bin"]);
		expect(listedEnvs[0]?.name).toBe("env-\u0000-\uD800");
		expect(listedEnvs[0]?.variables[0]?.value).toBe(odd);
		await expect(
			store.environments.insert({
				...listedEnvs[0]!,
				id: "env_bin_dup",
			}),
		).rejects.toThrow(UniqueViolation);

		// Those no cast takes, with a backslash between two, would have no name there: refused, not stored to clash with none.
		await expect(
			store.environments.insert({
				...listedEnvs[0]!,
				id: "env_unnamed",
				name: "unnamed",
				variables: [{ name: "SECRET", protected: false, value: "\u0000\\\u0000", bindings: [], updatedAt: 1000 }],
			}),
		).rejects.toThrow();
		expect(await store.environments.get("env_unnamed")).toBeUndefined();

		await store.templates.put({
			id: "tpl_bin",
			accountId: "acc_bin",
			name: "tpl-\u0000-\uD800",
			description: odd,
			version: 1,
			cacheEpoch: 1,
			ownerUserId: "usr_bin",
			createdBy: { kind: "user", id: "usr_bin", name: "Bin" },
			spec: { env: { K: odd } },
			createdAt: 1000,
			updatedAt: 1000,
		});
		const listedTemplates = await store.templates.list({ accountId: "acc_bin", name: "tpl-\u0000-\uD800" });
		expect(listedTemplates.map((t) => t.id)).toEqual(["tpl_bin"]);
		expect(listedTemplates[0]?.name).toBe("tpl-\u0000-\uD800");
		expect(listedTemplates[0]?.description).toBe(odd);
		await expect(
			store.templates.insert({
				...listedTemplates[0]!,
				id: "tpl_bin_dup",
			}),
		).rejects.toThrow(UniqueViolation);

		await store.pools.put({
			id: "pool_bin",
			owner: "acc_bin",
			name: "pool-\u0000-\uD800",
			createdAt: 1000,
		});
		const listedPools = await store.pools.list({ owner: "acc_bin", name: "pool-\u0000-\uD800" });
		expect(listedPools.map((p) => p.id)).toEqual(["pool_bin"]);
		expect(listedPools[0]?.name).toBe("pool-\u0000-\uD800");
		await expect(
			store.pools.insert({
				...listedPools[0]!,
				id: "pool_bin_dup",
			}),
		).rejects.toThrow(UniqueViolation);
	});

	it("replaces old Postgres data::jsonb unique indexes only once the compute_api_jsonb replacements are valid, and refuses colliding rows with no previous unique index", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const database = await pgliteDatabase.open();
		cleanups.push(() => database.close());
		try {
			await migrateComputeStore(database.driver);
			// Simulate an existing Postgres deployment still holding the three old `data::jsonb` unique indexes.
			await database.driver.query("DROP INDEX IF EXISTS compute_api_records_environments_by_account_name");
			await database.driver.query("DROP INDEX IF EXISTS compute_api_records_templates_by_account_name");
			await database.driver.query("DROP INDEX IF EXISTS compute_api_records_pools_by_owner_name");
			await database.driver.query(
				"CREATE UNIQUE INDEX compute_api_records_environment_name ON compute_api_records (((data::jsonb ->> 'accountId')), ((data::jsonb ->> 'name'))) WHERE kind = 'environments'",
			);
			await database.driver.query(
				"CREATE UNIQUE INDEX compute_api_records_template_name ON compute_api_records (((data::jsonb ->> 'accountId')), ((data::jsonb ->> 'name'))) WHERE kind = 'templates'",
			);
			await database.driver.query(
				"CREATE UNIQUE INDEX compute_api_records_pool_name ON compute_api_records (((data::jsonb ->> 'owner')), ((data::jsonb ->> 'name'))) WHERE kind = 'pools'",
			);
			const ddl: string[] = [];
			const traced: SqlDriver = {
				dialect: database.driver.dialect,
				query(sql, params = []) {
					if (/^(CREATE|DROP)\b/.test(sql)) ddl.push(sql);
					return database.driver.query(sql, params);
				},
				batch: (statements) => database.driver.batch(statements),
			};
			await migrateComputeStore(traced);
			// Every replacement was built CONCURRENTLY before its old index was dropped CONCURRENTLY.
			const idx = (pattern: RegExp) => ddl.findIndex((sql) => pattern.test(sql));
			expect(idx(/CREATE UNIQUE INDEX CONCURRENTLY.*environments_by_account_name/)).toBeGreaterThanOrEqual(0);
			expect(idx(/DROP INDEX CONCURRENTLY.*compute_api_records_environment_name/)).toBeGreaterThan(
				idx(/CREATE UNIQUE INDEX CONCURRENTLY.*environments_by_account_name/),
			);
			expect(idx(/DROP INDEX CONCURRENTLY.*compute_api_records_template_name/)).toBeGreaterThan(
				idx(/CREATE UNIQUE INDEX CONCURRENTLY.*templates_by_account_name/),
			);
			expect(idx(/DROP INDEX CONCURRENTLY.*compute_api_records_pool_name/)).toBeGreaterThan(
				idx(/CREATE UNIQUE INDEX CONCURRENTLY.*pools_by_owner_name/),
			);

			// If a store somehow holds colliding rows with no previous unique index left to protect it,
			// migration must refuse to start rather than serving without uniqueness, and leave no invalid index behind.
			await database.driver.query("DROP INDEX IF EXISTS compute_api_records_environments_by_account_name");
			await database.driver.query(
				`INSERT INTO compute_api_records (kind, id, seq, version, data) VALUES
					('environments', 'env_col_1', 1001, 1, '{"id":"env_col_1","accountId":"acc_col","name":"dup\\u0000"}'),
					('environments', 'env_col_2', 1002, 1, '{"id":"env_col_2","accountId":"acc_col","name":"dup\\ufffd"}')`,
			);
			warn.mockClear();
			await expect(migrateComputeStore(database.driver)).rejects.toThrow(/unique|duplicate/i);
			expect(warn).not.toHaveBeenCalled();
			const rows = await database.driver.query<{ name: string; valid: boolean }>(
				`SELECT c.relname AS name, i.indisvalid AS valid
				FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
				WHERE i.indrelid = 'compute_api_records'::regclass
					AND c.relname LIKE 'compute_api_records_%'`,
			);
			const byName = new Map(rows.map((row) => [row.name, row.valid]));
			expect(byName.has("compute_api_records_environments_by_account_name")).toBe(false);
			expect([...byName.values()].every((valid) => valid === true)).toBe(true);
		} finally {
			warn.mockRestore();
		}
	});

	it("starts a large store without the indexes it lacks, all but the unique ones, and builds them in a small one", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		await migrateComputeStore(database.driver);
		const lost = ["compute_api_records_sandboxes_by_state", "compute_api_records_pool_name"];
		const lose = () => database.driver.batch(lost.map((name) => ({ sql: `DROP INDEX ${name}` })));
		const record = (rowid: number) => ({
			sql: "INSERT INTO compute_api_records (rowid, kind, id, seq, version, data) VALUES (?, 'events', ?, ?, 1, '{}')",
			params: [rowid, `evt_${rowid}`, rowid],
		});
		await lose();
		await database.driver.batch([record(1), record(50_001)]);
		await migrateComputeStore(database.driver);
		expect(await pendingIndexChanges(database.driver)).toEqual([]);
		expect(warn).not.toHaveBeenCalled();

		await lose();
		await database.driver.batch([record(50_002)]);
		await migrateComputeStore(database.driver);
		expect((await pendingIndexChanges(database.driver)).map(({ name }) => name)).toEqual([lost[0]]);
		expect(warn).toHaveBeenCalledTimes(1);
		warn.mockRestore();
	});

	it("keeps the indexes a migration built before it was cut short, and builds the rest the next time", async () => {
		const database = await nodeSqliteDatabase.open();
		cleanups.push(() => database.close());
		const indexes = async () =>
			(await database.driver.query("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")).length;
		let left = 3;
		const cut: SqlDriver = {
			...database.driver,
			async batch(statements) {
				if (statements.some(({ sql }) => sql.includes("INDEX IF NOT EXISTS")) && left-- === 0) {
					throw new Error("exceeded its CPU time limit");
				}
				return database.driver.batch(statements);
			},
		};
		await expect(migrateComputeStore(cut)).rejects.toThrow("CPU time limit");
		expect(await indexes()).toBe(3);
		// The store works meanwhile, and the next start finishes it.
		await createSqlComputeStore(database.driver).users.put({
			id: "usr_1",
			name: "Tom",
			superAdmin: false,
			personalAccountId: "acc_1",
			createdAt: 1,
		});
		await migrateComputeStore(database.driver);
		const built = await indexes();
		expect(built).toBeGreaterThan(3);
		await migrateComputeStore(database.driver);
		expect(await indexes()).toBe(built);
	});

	it("uses indexes (no table scan) for loadApiKey, loadPerson with account, targeted snapshotUses, host PK batch and excluded due deliveries", async () => {
		for (const kind of [nodeSqliteDatabase, pgliteDatabase]) {
			const database = await kind.open();
			cleanups.push(() => database.close());
			await migrateComputeStore(database.driver);
			const postgres = database.driver.dialect === "postgres";
			const queries: { sql: string; params: readonly SqlValue[] }[] = [];
			const driver: SqlDriver = {
				...database.driver,
				query(sql, params = []) {
					queries.push({ sql, params });
					return database.driver.query(sql, params);
				},
			};
			const store = createSqlComputeStore(driver);
			await store.users.put({
				id: "usr_1",
				name: "Tom",
				superAdmin: false,
				personalAccountId: "acc_1",
				createdAt: 1,
			});
			await store.accounts.put({
				id: "acc_1",
				kind: "personal",
				name: "Tom",
				defaultVisibility: "private",
				createdAt: 1,
			});
			await store.members.put({ id: "acc_1:usr_1", accountId: "acc_1", userId: "usr_1", role: "owner", joinedAt: 1 });
			await store.apiKeys.put({
				id: "key_1",
				accountId: "acc_1",
				ownerUserId: "usr_1",
				name: "k",
				prefix: "knt_test",
				secretHash: "hash_1",
				scopes: ["sandboxes:read"],
				createdBy: { kind: "user", id: "usr_1", name: "Tom" },
				createdAt: 1,
			});
			for (let i = 0; i < 60; i += 1) {
				await store.hosts.put({
					id: `host_${i}`,
					name: `h-${i}`,
					state: "online",
					tiers: ["microvm"],
					kvm: true,
					nestedVirtualisation: false,
					capacity: { vcpus: 8, memoryMb: 16_384, diskGb: 100 },
					allocated: { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 },
					labels: {},
					joinedAt: i,
				});
			}

			const explainLast = async (): Promise<string> => {
				const last = queries.at(-1)!;
				if (postgres) {
					const rows = await database.driver.query(`EXPLAIN ${last.sql}`, last.params);
					return rows.map((row) => String(row["QUERY PLAN"])).join("\n");
				}
				const rows = await database.driver.query(`EXPLAIN QUERY PLAN ${last.sql}`, last.params);
				return rows.map((row) => String(row.detail)).join("\n");
			};

			queries.splice(0);
			const loadedKey = await store.loadApiKey({ secretHash: "hash_1" });
			expect(loadedKey.key?.id).toBe("key_1");
			expect(loadedKey.account?.id).toBe("acc_1");
			expect(loadedKey.member?.role).toBe("owner");
			expect(queries).toHaveLength(1);
			const keyPlan = await explainLast();
			if (!postgres) {
				expect(keyPlan).not.toContain("SCAN compute_api_records");
				expect(keyPlan).toContain("compute_api_records_api_keys_by_secret_hash");
			}

			await store.personalTokens.put({
				id: "pat_1",
				userId: "usr_1",
				name: "cli",
				prefix: "kpt_test",
				secretHash: "hash_2",
				createdAt: 1,
				expiresAt: 2,
			});
			for (const by of [{ secretHash: "hash_2" }, { id: "pat_1" }]) {
				queries.splice(0);
				const loadedToken = await store.loadPersonalToken(by, "acc_1");
				expect(loadedToken).toMatchObject({ token: { id: "pat_1" }, user: { id: "usr_1" }, member: { role: "owner" } });
				expect(loadedToken.account?.id).toBe("acc_1");
				expect(queries).toHaveLength(1);
				if (!postgres) {
					const tokenPlan = await explainLast();
					expect(tokenPlan).not.toContain("SCAN compute_api_records");
					if ("secretHash" in by) expect(tokenPlan).toContain("compute_api_records_personal_tokens_by_secret_hash");
				}
			}
			// Without an account, their personal one, which this person has under another ID.
			expect(await store.loadPersonalToken({ id: "pat_1" })).not.toHaveProperty("account");

			queries.splice(0);
			const loadedPerson = await store.loadPerson("usr_1", "acc_1");
			expect(loadedPerson.user?.id).toBe("usr_1");
			expect(loadedPerson.account?.id).toBe("acc_1");
			expect(loadedPerson.member?.role).toBe("owner");
			expect(queries).toHaveLength(1);
			if (!postgres) {
				const personPlan = await explainLast();
				expect(personPlan).not.toContain("SCAN compute_api_records");
				expect(personPlan).toContain("sqlite_autoindex_compute_api_records_1");
			}

			queries.splice(0);
			const hostBatch = await store.hosts.list(undefined, { id: ["host_1", "host_2"] });
			expect(hostBatch.map((h) => h.id)).toEqual(["host_1", "host_2"]);
			if (!postgres) {
				const hostPlan = await explainLast();
				expect(hostPlan).toContain("sqlite_autoindex_compute_api_records_1");
				expect(hostPlan).not.toContain("SCAN compute_api_records");
			}

			queries.splice(0);
			await store.snapshotUses("acc_1", ["snp_1", "snp_2"]);
			if (!postgres) {
				const usesPlan = await explainLast();
				expect(usesPlan).toContain("compute_api_records_sandboxes_by_snapshot_source");
				expect(usesPlan).not.toContain("SCAN compute_api_records");
			}

			for (let i = 0; i < 60; i += 1) {
				await store.snapshots.put({
					id: `snp_${i}`,
					accountId: "acc_1",
					sandboxId: `sbx_${i}`,
					sandboxType: "microvm",
					kind: "automatic",
					state: "ready",
					memory: false,
					sizeBytes: 1024,
					createdAt: i,
					ref: `host_1/ref_${i % 30}`,
				});
			}
			if (postgres) await database.driver.query("ANALYZE compute_api_records");
			queries.splice(0);
			const refCounts = await store.snapshotRefCounts(["host_1/ref_1", "host_1/ref_2", "host_1/ref_missing"]);
			expect(refCounts).toEqual(
				new Map([
					["host_1/ref_1", 2],
					["host_1/ref_2", 2],
				]),
			);
			expect(queries).toHaveLength(1);
			const refCountsPlan = await explainLast();
			expect(refCountsPlan).toContain("compute_api_records_snapshots_by_ref");
			if (!postgres) expect(refCountsPlan).not.toContain("SCAN compute_api_records");

			queries.splice(0);
			expect(await store.accountsCounted(["acc_1", "acc_none"])).toMatchObject([{ id: "acc_1", memberCount: 1 }]);
			expect(queries).toHaveLength(1);
			if (!postgres) {
				const countPlan = await explainLast();
				expect(countPlan).toContain("compute_api_records_members_by_account");
				expect(countPlan).not.toContain("SCAN");
			}

			queries.splice(0);
			await store.listDueDeliveries(1000, 10, { excludeWebhookIds: ["whk_slow"] });
			if (!postgres) {
				const duePlan = await explainLast();
				expect(duePlan).toContain("compute_api_records_deliveries_pending_due");
				expect(duePlan).not.toContain("SCAN compute_api_records");
			}

			// Postgres creates a COLLATE "C" partial index for idempotency prefix deletes (SQLite adds no new index),
			// and account-scoped snapshot/sticky-disk counts seek the account indexes.
			if (postgres) {
				const idxRows = await database.driver.query<{ indexname: string }>(
					"SELECT indexname FROM pg_indexes WHERE tablename = 'compute_api_records' AND indexname = 'compute_api_records_idempotency_by_prefix'",
				);
				expect(idxRows).toHaveLength(1);
				await store.idempotency.put({ id: "user:u_plan:op:1", createdAt: 1, body: "{}" });
				queries.splice(0);
				expect(await store.deleteIdempotencyByPrefix("user:u_plan:", 10)).toBe(1);
				expect(queries.at(-1)?.sql).toContain('id COLLATE "C" >= ? AND id COLLATE "C" < ?');
			} else {
				const idxRows = await database.driver.query<{ name: string }>(
					"SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'compute_api_records_idempotency_by_prefix'",
				);
				expect(idxRows).toHaveLength(0);
			}

			queries.splice(0);
			await store.snapshots.count({ accountId: "acc_1", poolId: "pool_1" }, { exclude: { state: ["deleting"] } });
			const snapCountPlan = await explainLast();
			expect(snapCountPlan).toContain("compute_api_records_snapshots_by_account_created");
			if (!postgres) expect(snapCountPlan).not.toContain("SCAN compute_api_records");

			queries.splice(0);
			await store.stickyDisks.count({ accountId: "acc_1", poolId: "pool_1" }, { absent: ["deletedAt"] });
			const diskCountPlan = await explainLast();
			expect(diskCountPlan).toContain("compute_api_records_sticky_disks_by_account");
			if (!postgres) expect(diskCountPlan).not.toContain("SCAN compute_api_records");

			// `sandboxBases` seeks the primary key `(kind, id)` and omits large fields like `env` and `templateBoot`.
			await store.sandboxes.put({
				id: "sbx_base_1",
				accountId: "acc_1",
				ownerUserId: "usr_1",
				name: "base-1",
				type: "microvm",
				state: "running",
				hostId: "host_1",
				visibility: "private",
				createdAt: 1,
				createdBy: { kind: "user", id: "usr_1" },
				env: { SECRET_PLACEHOLDER: "x".repeat(4096) },
				hostLabels: {},
				runs: [],
				samples: [],
				ports: [],
				capabilities: { ports: true },
				base: "host-images-20261104.812",
				baseAt: 1234,
			} as unknown as StoredSandbox);
			queries.splice(0);
			expect(await store.sandboxBases(["sbx_base_1", "sbx_missing"])).toEqual([
				{
					id: "sbx_base_1",
					hostId: "host_1",
					state: "running",
					base: "host-images-20261104.812",
					baseAt: 1234,
				},
			]);
			expect(queries).toHaveLength(1);
			if (!postgres) {
				const basesPlan = await explainLast();
				expect(basesPlan).toContain("sqlite_autoindex_compute_api_records_1");
				expect(basesPlan).not.toContain("SCAN compute_api_records");
			}

			// `holdsSandboxes` seeks positive states in `compute_api_records_sandboxes_by_host_state` instead of scanning
			// deleted sandbox history with `NOT IN`.
			for (let i = 0; i < 60; i += 1) {
				await store.sandboxes.put({
					id: `sbx_drained_${i}`,
					accountId: "acc_1",
					ownerUserId: "usr_1",
					name: `drained-${i}`,
					type: "microvm",
					state: "deleted",
					hostId: "host_drained",
					visibility: "private",
					createdAt: i,
					createdBy: { kind: "user", id: "usr_1" },
					env: {},
					hostLabels: {},
					runs: [],
					samples: [],
					ports: [],
					capabilities: { ports: true },
				} as unknown as StoredSandbox);
			}
			if (postgres) await database.driver.query("ANALYZE compute_api_records");
			const heldStates = LISTED.filter((state) => state !== "moving") as StoredSandbox["state"][];
			queries.splice(0);
			expect(await store.sandboxes.hasAny({ hostId: "host_drained" }, { anyOf: { state: heldStates } })).toBe(false);
			const heldPlan = await explainLast();
			expect(heldPlan).toContain("compute_api_records_sandboxes_by_host_state");
			if (postgres) {
				expect(heldPlan).not.toContain("Filter:");
			} else {
				expect(heldPlan).toContain(
					"SEARCH compute_api_records USING COVERING INDEX compute_api_records_sandboxes_by_host_state (kind=? AND <expr>=? AND <expr>=?)",
				);
			}
			expect(await store.sandboxes.hasAny({ hostId: "host_1" }, { anyOf: { state: heldStates } })).toBe(true);
			expect(await store.sandboxes.hasAny({ hostId: "host_1" }, { anyOf: { state: [] } })).toBe(false);
			expect(await store.sandboxes.count({ hostId: "host_1" }, { anyOf: { state: [] } })).toBe(0);
		}
	});
});
