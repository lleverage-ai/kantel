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

/**
 * The kinds held so, and the field that has each one's account. Sandboxes, snapshots and commands have fences of their
 * own, which know their lifecycles; an event and its outbox record are held where they are written (`EventWrites`).
 */
const HELD = {
	environments: "accountId",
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
} as const satisfies { readonly [kind in keyof ComputeStore]?: string };

/** The account that must be open for a new record of this kind; none for the deployment's own, or a kind not held. */
export function accountHolding(kind: string, record: object): string | undefined {
	const field = (HELD as { readonly [kind: string]: string | undefined })[kind];
	const account = field === undefined ? undefined : (record as { readonly [field: string]: unknown })[field];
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
	const held = Object.keys(HELD).map((kind) => {
		const collection = store[kind as keyof typeof HELD] as Collection<{ readonly id: string }>;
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
