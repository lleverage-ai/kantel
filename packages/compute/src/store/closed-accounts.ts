/**
 * What an account keeps beside its sandboxes, which it is given no new record of once it has closed. The write itself
 * asks: in memory here, and in SQL by one condition on the account's row (`ACCOUNT_OPEN`).
 *
 * So nothing lands after its deletion's last pass, whatever becomes of the gateway that sent it. SQLite (a Durable
 * Object's, and D1) has one writer at a time, so a write comes before the close, and the deletion finds it, or after, and
 * is refused. On Postgres one may have begun just before the close is committed and land just after: nothing waits for a
 * lock on the account's row, which every event would take, as the deletion's last pass, ten minutes after its first
 * (`DELETION_LAST_PASS_MS`), finds what those statements left.
 *
 * Only a new record is held: a change is made only to one that is there, which the deletion finds as it is.
 */
import { KantelError } from "@kantel/contracts";
import type { ComputeStore } from "../store.ts";
import type { StoredAccount } from "./accounts.ts";
import type { Collection } from "./collection.ts";
import { OPERATOR_POOLS } from "./hosts.ts";
import type { MemoryTable } from "./memory.ts";

/** The kinds whose records name an account. */
type KindOfAccount = {
	[kind in keyof ComputeStore]-?: ComputeStore[kind] extends { put(record: infer Stored): unknown }
		? "accountId" extends keyof Stored
			? kind
			: never
		: never;
}[keyof ComputeStore];

/**
 * The field that has the account of each kind held so. Every kind whose records name an account is here: one that isn't
 * held is `undefined`, and why.
 */
const HELD = {
	environments: "accountId",
	templates: "accountId",
	templateSnapshots: "accountId",
	bundles: "accountId",
	bucketSources: "accountId",
	webhooks: "accountId",
	deliveries: "accountId",
	joinTokens: "accountId",
	invites: "accountId",
	fileUrls: "accountId",
	sandboxSamples: "accountId",
	githubRunners: "accountId",
	githubRunnerJobs: "accountId",
	githubRunnerMachines: "accountId",
	pools: "owner",
	telemetry: "id",
	proxies: "id",
	// Fences of their own, which know their lifecycles (`AccountFence`, and `CommandRuns` for a command).
	sandboxes: undefined,
	snapshots: undefined,
	commands: undefined,
	// Held by the writes that make them: `EventWrites`, `EgressWrites`, and `StickyDiskWrites.create`.
	events: undefined,
	eventOutbox: undefined,
	egress: undefined,
	stickyDisks: undefined,
	stickyDiskNames: undefined,
	// Written only with the disk, or the record whose policy changed, that they are of, as it is there.
	stickyDiskVersions: undefined,
	policyChanges: undefined,
	// Made only by a join token, which is held, and refused once more as it is spent (`updateJoinToken`).
	hosts: undefined,
	// Good for nothing once the account closes, as each use asks (`ownerRemains`), and a revoked one is put back whole.
	apiKeys: undefined,
	// Made only while its person is active and its organisation open (`PersonWrites`, `OwnerWrites`).
	members: undefined,
	// What a closing account's own clean-up is recorded in.
	departures: undefined,
} as const satisfies { readonly [kind in KindOfAccount]: string | undefined } & {
	readonly [kind in keyof ComputeStore]?: string | undefined;
};

type HeldKind = { [kind in keyof typeof HELD]: (typeof HELD)[kind] extends string ? kind : never }[keyof typeof HELD];
const HELD_KINDS = Object.entries(HELD).flatMap(([kind, field]) => (field === undefined ? [] : [kind as HeldKind]));

/** A template's cache entry that only says which bytes are still to be deleted, or that they have been. */
const thrownAway = (kind: string, record: object): boolean =>
	kind === "templateSnapshots" &&
	["deleting", "discarded"].includes((record as { readonly state?: string }).state ?? "");

/**
 * The account that must be open for a new record of this kind; none for the deployment's own, a kind not held, or an
 * entry thrown away, without which a build that ends after its account closed would leave its bytes on their host.
 */
export function accountHolding(kind: string, record: object): string | undefined {
	const field = (HELD as { readonly [kind: string]: string | undefined })[kind];
	if (field === undefined || thrownAway(kind, record)) return undefined;
	const account = (record as { readonly [field: string]: unknown })[field];
	return typeof account === "string" && account !== OPERATOR_POOLS ? account : undefined;
}

/** What a write is refused with whose account has closed (its person deleted their account) or gone. */
export const accountClosed = (): KantelError => new KantelError("conflict", "This account is being deleted");

/** Whether an account, by its ID, is open, in memory. */
export const memoryOpen =
	(accounts: MemoryTable<StoredAccount>) =>
	(accountId: string): boolean => {
		const account = accounts.records.get(accountId);
		return account !== undefined && account.closedAt === undefined;
	};

/** The memory store with its new records held: asked and written in one turn, so no close comes between. */
export function memoryHeld(store: ComputeStore, open: (accountId: string) => boolean): ComputeStore {
	const hold = (accountId: string | undefined) => {
		if (accountId !== undefined && !open(accountId)) throw accountClosed();
	};
	const held = HELD_KINDS.map((kind) => {
		const collection = store[kind] as Collection<{ readonly id: string }>;
		const { put, insert }: typeof collection = collection;
		const writes: Pick<typeof collection, "put" | "insert"> = {
			async put(record) {
				hold(accountHolding(kind, record));
				return put(record);
			},
			async insert(record, ...owes) {
				hold(accountHolding(kind, record));
				return insert(record, ...owes);
			},
		};
		return [kind, { ...collection, ...writes }];
	});
	return {
		...store,
		...Object.fromEntries(held),
		async connectGithubRunners(record, key) {
			hold(record.accountId);
			return store.connectGithubRunners(record, key);
		},
		templateWrites: {
			...store.templateWrites,
			async insert(template, version) {
				hold(template.accountId);
				return store.templateWrites.insert(template, version);
			},
		},
		stickyDiskWrites: {
			...store.stickyDiskWrites,
			async create(disk) {
				hold(disk.accountId);
				return store.stickyDiskWrites.create(disk);
			},
		},
		egressWrites: {
			...store.egressWrites,
			async append(entries) {
				const [first] = entries;
				if (first === undefined || !open(first.accountId)) return false;
				return store.egressWrites.append(entries);
			},
		},
	};
}
