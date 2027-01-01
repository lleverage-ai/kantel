/**
 * Hosts, how they join, their pools and their evacuations (`HostsStore`), in memory here and in SQL in
 * `hosts-sql.ts`.
 */
import type { computeSchema } from "@kantel/api";
import type { BackendDiskUsage } from "../backend.ts";
import type { StoredAccount, StoredMember } from "./accounts.ts";
import type { Collection } from "./collection.ts";
import type { StoredDeletion } from "./deletions.ts";
import { type MemoryTable, memoryCollection, memoryTable } from "./memory.ts";
import type { StoredSandbox } from "./sandboxes.ts";

/** A host, its disk as it measured it (`BackendDiskUsage`), answered split by the snapshot records (`hostView`). */
export type StoredHost = Omit<computeSchema.Host, "diskUsage"> & {
	readonly diskUsage?: BackendDiskUsage;
	/**
	 * Counts its drains and undrains, each taking the next here before its registry is told, with it: the registry takes
	 * a drain or undrain only over an older one's, so one held up can't undo a later one there. A move to another pool
	 * lands only under the count its check of the host's sandboxes was made under, still draining, so admission stayed
	 * shut from the check to the move.
	 */
	readonly drainEpoch?: number;
	/**
	 * When it was last moved to another pool (`moveHost`); absent for a host never moved. A template's root filesystem it
	 * reports with no pool stamp (made before hosts stamped them) is its pool's only while this is absent
	 * (`DiskHolders.recordHoldings`).
	 */
	readonly poolSince?: number;
	/**
	 * When a gateway that had only just started found it away past its deadline: it has a while from then to come back
	 * (`HOST_RETURN_MS`), whichever gateway looks next. Of no account once it has been seen since.
	 */
	readonly overdueAt?: number;
	/** When its sandboxes were all counted as lost with it (`markLostHosts`). Of no account once it has been seen since. */
	readonly lostMarkedAt?: number;
	/** On a revoked host: its sandboxes are still to be marked as out of reach (`HostAdmin.finishRevocations`). */
	readonly strandOwed?: true;
};

export interface StoredJoinToken {
	readonly id: string;
	/** The SHA-256 hex of the token. */
	readonly tokenHash: string;
	readonly name?: string;
	readonly labels: { readonly [key: string]: string };
	readonly expiresAt: number;
	readonly createdAt: number;
	readonly usedAt?: number;
	/**
	 * The account an account's join token joins the host to: only its sandboxes run there. Absent for a super-admin's
	 * join token, whose host is shared by every account.
	 */
	readonly accountId?: string;
	/** Who made it, for an account's join token. */
	readonly createdBy?: string;
	/** The membership it was made under, in an organisation (`membershipOf`): absent on one an older gateway made. */
	readonly membership?: string;
	/** The host that spent it. */
	readonly hostId?: string;
	/** The pool the host joins (`StoredPool`); absent, its owner's default pool. */
	readonly poolId?: string;
}

/** What decides whether an account's join token is still good: its account, and its maker's place there. */
export interface JoinTokenMaker {
	readonly account?: StoredAccount;
	readonly member?: StoredMember;
	/** Their account's deletion, once begun. */
	readonly deletion?: StoredDeletion;
}

/** Whose pools the deployment's own are: its shared hosts'. No account's ID is this. */
export const OPERATOR_POOLS = "operator";

/**
 * A pool: a set of an account's hosts, or of the deployment's shared hosts, each host in exactly one
 * (`StoredHost.poolId`). docs/design/disk-store.md, "Pools".
 */
export interface StoredPool {
	readonly id: string;
	/** The account whose pool it is, or `OPERATOR_POOLS` for the deployment's. */
	readonly owner: string;
	/** Unique among its owner's pools (`poolNameKey`). */
	readonly name: string;
	readonly createdAt: number;
	/**
	 * When it was made its owner's default pool: of an owner's pools, the one made so latest is the default. Absent from
	 * a pool that never was.
	 */
	readonly defaultAt?: number;
	/**
	 * Whether its hosts sync with each other: those that run the mesh peer over WireGuard (docs/design/disk-store.md,
	 * "2a. The mesh"). Off (absent) by default.
	 */
	readonly sync?: boolean;
	/**
	 * The most vCPUs each of its hosts may book for each of its CPUs: placement counts a host past it as full
	 * (`Pool.vcpusPerCpu`). Absent: no cap.
	 */
	readonly vcpusPerCpu?: number;
	/**
	 * How placement chooses among its hosts (`Pool.placement`): `balanced` spreads its sandboxes evenly, a sticky disk's
	 * head or a template's snapshot only deciding between hosts as full. Absent: `warm`, the default.
	 */
	readonly placement?: "balanced";
}

/** The key no two pools may share: an owner's and a name, so the store refuses a second pool of a name in an owner. */
export const poolNameKey = (pool: { readonly owner: string; readonly name: string }) => `${pool.owner}\n${pool.name}`;

/** One sandbox of a host's evacuation (`StoredEvacuation`), as the API's `HostEvacuationSandbox` and what it was. */
export interface StoredEvacuationSandbox {
	readonly sandboxId: string;
	readonly accountId: string;
	readonly name?: string;
	readonly type: computeSchema.SandboxType;
	/** Who may see it, as its record said when taken: the view names it only to them. */
	readonly visibility?: StoredSandbox["visibility"];
	readonly ownerUserId?: string;
	readonly state: computeSchema.HostEvacuationSandbox["state"];
	readonly reason?: string;
	readonly hostId?: string;
	readonly keptMemory?: boolean;
	/** The moves of it begun and ended without an answer (a gateway gone): it is tried again up to a few times. */
	readonly attempts?: number;
	/** Its claim while `moving`, this evacuation's: a move's outcome lands only on the claim that began it. */
	readonly claim?: string;
}

/**
 * Moving every sandbox off a draining host (`POST /hosts/{hostId}/evacuation`): its ID is the host's, one at a time,
 * the last kept once it ends. Carried on by one gateway at a time (`lease`), by the call that began it and then by the
 * sweep, so it outlives a control plane restart: each move is the sandbox's own (`StoredSandbox.moving`), settled as
 * any is, and read back from the sandbox's record.
 */
export interface StoredEvacuation {
	readonly id: string;
	/** This evacuation, of those the host has had: a later one's writes never land on an earlier one's record. */
	readonly run: string;
	readonly state: computeSchema.HostEvacuationState;
	readonly reason?: string;
	readonly startedAt: number;
	readonly endedAt?: number;
	/**
	 * Who began it, whose moves it makes: a super-admin (the deployment's hosts) or the account's admin, and the scopes
	 * their key or personal access token was held to (`scopes`), which its moves are held to as well.
	 */
	readonly by: {
		readonly userId: string;
		readonly superAdmin: boolean;
		readonly scopes?: readonly computeSchema.ApiKeyScope[];
	};
	readonly sandboxes: readonly StoredEvacuationSandbox[];
	/** Who is carrying it on, until when: one gateway at a time. */
	readonly lease?: { readonly token: string; readonly until: number };
}

/** The hosts, and what is kept of them. */
export interface HostsStore {
	readonly hosts: Collection<StoredHost>;
	readonly joinTokens: Collection<StoredJoinToken>;
	/**
	 * Changes a join token as `joinTokens.update` does, by `change`, which is given what its maker's place in its account
	 * is then too, and only while that stays so: a removal, a demotion or a deletion that lands first refuses it.
	 */
	updateJoinToken(
		id: string,
		change: (token: StoredJoinToken, maker: JoinTokenMaker) => StoredJoinToken | undefined,
	): Promise<StoredJoinToken | undefined>;
	/** No two with one owner and name (`poolNameKey`): a write that would make two throws. */
	readonly pools: Collection<StoredPool>;
	/** Each host's last evacuation (`StoredEvacuation`), by the host's ID. */
	readonly evacuations: Collection<StoredEvacuation>;
}

/** `HostsStore` in memory, but the tables of who made a join token. */
export function memoryHosts(
	accounts: MemoryTable<StoredAccount>,
	members: MemoryTable<StoredMember>,
	deletions: MemoryTable<StoredDeletion>,
	joinTokens: MemoryTable<StoredJoinToken> = memoryTable<StoredJoinToken>(),
): HostsStore {
	return {
		hosts: memoryCollection(),
		joinTokens: joinTokens.collection,
		updateJoinToken: (id, change) =>
			joinTokens.collection.update(id, (token) => {
				const account = accounts.records.get(token.accountId ?? "");
				const member = members.records.get(`${token.accountId}:${token.createdBy}`);
				const deletion = deletions.records.get(token.createdBy ?? "");
				return change(token, {
					...(account === undefined ? {} : { account: structuredClone(account) }),
					...(member === undefined ? {} : { member: structuredClone(member) }),
					...(deletion === undefined ? {} : { deletion: structuredClone(deletion) }),
				});
			}),
		pools: memoryCollection<StoredPool>(poolNameKey),
		evacuations: memoryCollection(),
	};
}
