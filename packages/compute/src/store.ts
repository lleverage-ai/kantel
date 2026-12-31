/**
 * The compute plane's records behind one interface, `ComputeStore`: a collection per kind, each found by ID or by equal
 * fields. `createMemoryStore` keeps them in memory, for tests and local runs; `createSqlComputeStore` (`./sql`,
 * `sql-store.ts`) keeps them in SQL, so a gateway keeps them across restarts and its replicas share them, and the
 * service doesn't change. Records are copied in and out, so a caller changes one only by putting it back.
 *
 * Each kind's records are in a module of their own in `store/`: what one holds, the part of `ComputeStore` that reads and
 * writes them, and that part in memory, with its SQL beside it (`webhooks.ts` and `webhooks-sql.ts`). This one makes the
 * whole of them.
 *
 * API keys, invite codes, device codes and host join tokens are kept as the SHA-256 hex of the secret. What has to be
 * read again is kept sealed (AES-256-GCM, `secrets.ts`) and opened only to use it: an environment's protected variable
 * values and secret files, to send them to a sandbox's host; and webhooks' signing secrets and the header values of
 * telemetry exports and proxies' upstreams, to send with them (`stored-secrets.ts`). Those last three are in the clear
 * on a deployment without a secrets key, and until it turns their sealing on (`KANTEL_SEAL_STORED_SECRETS`).
 *
 * Kept in the clear besides: an approved device sign-in's key secret, until the device collects it (at most 15 minutes).
 * No secret kept is ever answered again, but that one.
 */

import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { BackendDiskUsage } from "./backend.ts";
import type { StoredGithubRunnerJob, StoredGithubRunnerMachine, StoredGithubRunners } from "./github-runners.ts";
import type { SealedValue } from "./secrets.ts";
import type { Collection, CursorsStore } from "./store/collection.ts";
import { type CommandsStore, memoryCommands, type StoredCommand } from "./store/commands.ts";
import { type DiskHoldersStore, memoryDiskHolders, type StoredDiskHolder } from "./store/disk-holders.ts";
import { type EgressStore, memoryEgress, type StoredEgressEntry } from "./store/egress.ts";
import {
	type EventsStore,
	memoryEvents,
	memoryPutEvent,
	type StoredEvent,
	type StoredEventOutbox,
} from "./store/events.ts";
import { type ExpiryStore, memoryExpiry } from "./store/expiry.ts";
import { type IdempotencyStore, memoryIdempotency, type StoredIdempotency } from "./store/idempotency.ts";
import { type MemoryTable, memoryCollection, memoryCursors, memoryTable } from "./store/memory.ts";
import { memorySandboxPlaces, type SandboxPlacesStore } from "./store/sandbox-places.ts";
import { memorySandboxSweep, type SandboxSweepStore } from "./store/sandbox-sweep.ts";
import { memorySandboxes, type SandboxesStore, type Says, type StoredSandbox } from "./store/sandboxes.ts";
import { memorySnapshots, type SnapshotsStore, type StoredSnapshot } from "./store/snapshots.ts";
import {
	memoryStickyDisks,
	type StickyDisksStore,
	type StoredStickyDiskVersion,
	stickyDiskNameId,
} from "./store/sticky-disks.ts";
import { memoryTemplates, type TemplatesStore } from "./store/templates.ts";
import { memoryUsage, type StoredSandboxSamples, type UsageStore } from "./store/usage.ts";
import { memoryWebhooks, type StoredDelivery, type StoredWebhook, type WebhooksStore } from "./store/webhooks.ts";

export {
	type AnyOf,
	type Collection,
	hasLabels,
	type Labels,
	matches,
	type NewestCursor,
	type NewestPage,
	type PagedBy,
	type PagedKind,
	replaceRecord,
	UniqueViolation,
} from "./store/collection.ts";
export type { CommandsPage, CommandsPageOptions, StoredCommand } from "./store/commands.ts";
export {
	type DiskHolderWrites,
	diskHolderId,
	type StoredDiskHolder,
	type StoredDiskReport,
} from "./store/disk-holders.ts";
export type { EgressReads, EgressWrites, StoredEgressEntry } from "./store/egress.ts";
export {
	type EventWrites,
	eventOutboxOf,
	OUTBOX_GRACE_MS,
	outboxDue,
	type StoredEvent,
	type StoredEventOutbox,
} from "./store/events.ts";
export type { ExpiryWrites } from "./store/expiry.ts";
export type { StoredIdempotency } from "./store/idempotency.ts";
export { memoryCollection } from "./store/memory.ts";
export { ACTIVE_SANDBOX_STATES, holdsPlace, takesPlace } from "./store/sandbox-places.ts";
export { SWEEP_SANDBOX_STATES, type SweepSandboxSummary, sweepSummaryOf } from "./store/sandbox-sweep.ts";
export {
	LOSS_RECOVERY_SANDBOX_STATES,
	type OOMPending,
	PLACED_SANDBOX_STATES,
	type ProvisionWork,
	type ReadSandbox,
	type SandboxCollection,
	type SandboxRuns,
	type SandboxRunsCursor,
	type Says,
	type SeenSandbox,
	type StoredSandbox,
	UNDELETED_SANDBOX_STATES,
} from "./store/sandboxes.ts";
export type { StoredSnapshot } from "./store/snapshots.ts";
export {
	STICKY_PREFETCH_MS,
	STICKY_RAN_EVERY_MS,
	type StickyDiskWrites,
	type StoredStickyDisk,
	type StoredStickyDiskName,
	type StoredStickyDiskVersion,
	stickyDiskNameId,
	stickyRunNoted,
} from "./store/sticky-disks.ts";
export {
	type StoredTemplate,
	type StoredTemplateBase,
	type StoredTemplateSnapshot,
	type StoredTemplateVersion,
	type TemplateChange,
	type TemplateWrites,
	templateNameKey,
} from "./store/templates.ts";
export {
	type HostSandboxUsageInfo,
	type RunPeriod,
	type StoredPeak,
	type StoredSample,
	type StoredSampleSummary,
	type StoredSandboxSamples,
	type StoredUsageClaim,
	usageClaimId,
} from "./store/usage.ts";
export { type DeliveryAttempt, type StoredDelivery, type StoredWebhook, webhookWants } from "./store/webhooks.ts";

export interface StoredUser {
	readonly id: string;
	readonly email?: string;
	readonly name: string;
	readonly superAdmin: boolean;
	readonly personalAccountId: string;
	readonly createdAt: number;
	/**
	 * When their account deletion retired them: kept for good, with nothing else of theirs, so nothing is made for them
	 * again (`PersonWrites`) and they are never let back in.
	 */
	readonly retiredAt?: number;
	/**
	 * Set once the person's personal account and owner membership have been provisioned (`ensurePerson`), so warm
	 * signed-in calls skip checking `accounts` and `members` on every request while still repairing half-provisioned
	 * first sign-ins.
	 */
	readonly provisioned?: true;
}

/**
 * A person's first records, written only while they are active: their user record exists and isn't retired. Checked in
 * the same write, so a retirement and one of these never pass each other: the write lands first (and the deletion that
 * retired them finds it), or it doesn't land. (SQL: one conditional insert, which on Postgres holds the user's row.)
 */
export interface PersonWrites {
	/** Inserts a personal account of `userId`'s; whether it did (not when it is there already, or they aren't active). */
	insertAccount(account: StoredAccount, userId: string): Promise<boolean>;
	/** Inserts a membership; whether it did (not when it is there already, or its person isn't active). */
	insertMember(member: StoredMember): Promise<boolean>;
	/**
	 * Inserts a membership by an invite, used up in the same write: both land or neither does. Whether they did: not when
	 * the invite is no longer as it was read (used or revoked since), its organisation has closed or gone, or
	 * `insertMember` wouldn't.
	 */
	join(invite: StoredInvite, member: StoredMember, usedAt: number): Promise<boolean>;
}

/** What a write of `OwnerWrites` did: the membership written (or removed), or why nothing was. */
export type MemberWritten =
	| { readonly member: StoredMember }
	/** `refused`: the caller's own check of the membership as it is now (`change`, `should`) said no. */
	| { readonly kept: "missing" | "last_owner" | "refused" };

/**
 * The writes that can take an owner from an organisation. Each checks that another stays and writes in one step, so of
 * several at once, on any gateway, the one that would leave none is refused. Whoever is deleting their account (a
 * `StoredDeletion` is recorded) doesn't count as staying, though their membership goes a little later, and taking them
 * needs no check: recording it made theirs. Every write that may take an owner goes through here. (SQL: one conditional
 * statement; on Postgres they also take turns, as two there would each still see the owner the other is removing.)
 */
export interface OwnerWrites {
	/** Changes a membership as it is now; `change` answers undefined to refuse it, and may run more than once. */
	update(id: string, change: (current: StoredMember) => StoredMember | undefined): Promise<MemberWritten>;
	/**
	 * Removes the membership `departure` is of (its ID) as it is now, if `should` (given) approves it; it may run more
	 * than once. The departure is written in the same step, over any there is, so there is one exactly when someone has
	 * been taken out, and a removal that isn't made leaves whatever another wrote.
	 */
	remove(departure: StoredDeparture, should?: (current: StoredMember) => boolean): Promise<MemberWritten>;
	/**
	 * Records a person's account deletion, unless they are the last owner of an organisation (any account that exists
	 * and isn't closing, but their personal one): then answers that account's ID and records nothing. One recorded
	 * already stays as it is.
	 */
	recordDeletion(deletion: StoredDeletion): Promise<{ readonly lastOwnerOf: string } | undefined>;
	/**
	 * Inserts a new organisation and its first owner's membership, both or neither, only while that person is there and
	 * isn't deleting their account. Whether it did.
	 */
	found(account: StoredAccount, owner: StoredMember): Promise<boolean>;
}

export interface StoredAccount {
	readonly id: string;
	readonly kind: computeSchema.AccountKind;
	readonly name: string;
	readonly defaultVisibility: computeSchema.SandboxVisibility;
	/** An organisation's members' personal tokens may act in it unless `blocked`; absent is `allowed`. */
	readonly personalTokens?: computeSchema.PersonalTokenPolicy;
	/** Each saved snapshot is kept on two hosts of its pool (`snapshot-copies.ts`) unless this is false; absent is on. */
	readonly snapshotCopies?: boolean;
	readonly createdAt: number;
	/**
	 * When its deletion closed it, for good: its person's account deletion (`deleteCaller`), or an organisation's own
	 * (`deleteOrganisation`). From then on nothing new is stored in it, and the deletion, made again if it fails, clears
	 * it and removes it.
	 */
	readonly closedAt?: number;
	/**
	 * Since when an organisation's deletion is being decided: while it is, nothing its people must delete themselves is
	 * newly made in it (a sandbox, a saved snapshot, a bundle), so that none lands as it is checked for them. Everything
	 * else goes on as before, as the deletion may be refused: then this goes, and else it closes (`closedAt`).
	 */
	readonly closingAt?: number;
}

/** A person's role in an account; its ID is `<accountId>:<userId>`. */
export interface StoredMember {
	readonly id: string;
	readonly accountId: string;
	readonly userId: string;
	readonly role: computeSchema.MemberRole;
	readonly joinedAt: number;
	/**
	 * Tells this membership from any other the person has had or will have here, made at random as they join. Absent from
	 * one an older gateway wrote, which its `joinedAt` tells apart (`membershipOf`).
	 */
	readonly joinId?: string;
}

export interface StoredInvite {
	readonly id: string;
	readonly accountId: string;
	readonly role: computeSchema.MemberRole;
	readonly email?: string;
	/** The SHA-256 hex of the join code. */
	readonly codeHash: string;
	readonly expiresAt: number;
	readonly createdAt: number;
	readonly usedAt?: number;
	readonly usedBy?: string;
	readonly revokedAt?: number;
}

export type StoredApiKey = computeSchema.ApiKey & {
	/**
	 * The membership of its person's in its organisation that it was made under (`membershipOf`): it ends with that one,
	 * and works under no later one. Absent for a personal account's key, and for one an older gateway made, which is
	 * taken as made under theirs now unless it is older than that (`madeUnder`).
	 */
	readonly membership?: string;
	/** The SHA-256 hex of the secret. */
	readonly secretHash: string;
	/** The person the key acts for: its maker, or its maker key's person. */
	readonly ownerUserId: string;
};

export type StoredPersonalToken = computeSchema.PersonalToken & {
	/** The SHA-256 hex of the secret. */
	readonly secretHash: string;
	/** The person it acts as. */
	readonly userId: string;
};

/** An account's telemetry export; its ID is the account's. */
export type StoredTelemetry = computeSchema.TelemetryExport & {
	readonly id: string;
	/** In the clear, or empty when they are sealed. Read and written through `StoredSecrets.telemetry`; never answered. */
	readonly headers: { readonly [name: string]: string };
	/** The headers' JSON, sealed at `sealedAt("telemetry", id, "headers")`; their names are in `headerNames`. */
	readonly sealedHeaders?: SealedValue;
};

/** An account's proxy settings; its ID is the account's. */
export type StoredProxy = computeSchema.ProxySettings & {
	readonly id: string;
	/** The upstream's headers, as `StoredTelemetry.headers`. Through `StoredSecrets.upstream`; never answered. */
	readonly upstreamHeaders?: { readonly [name: string]: string };
	/** The same, sealed at `sealedAt("proxies", id, "upstreamHeaders")`; their names are in `upstream.headerNames`. */
	readonly sealedUpstreamHeaders?: SealedValue;
};

/** An environment's variable: a plain one's value, or a protected one's sealed. */
export interface StoredEnvironmentVariable {
	readonly name: string;
	readonly protected: boolean;
	/** A plain variable's value. */
	readonly value?: string;
	/** A protected variable's value, sealed with `environmentAad(id, "variables", name)`. Never answered. */
	readonly sealed?: SealedValue;
	readonly bindings: readonly computeSchema.DestinationBinding[];
	readonly updatedAt: number;
}

/** An environment's secret file; its contents sealed with `environmentAad(id, "files", path)`. */
export interface StoredEnvironmentFile {
	readonly path: string;
	readonly mode: number;
	readonly sizeBytes: number;
	readonly sealed: SealedValue;
	readonly updatedAt: number;
}

/** An environment's host-side Git signing key; its private key and optional passphrase stay sealed at rest. */
export interface StoredEnvironmentGitSigning {
	readonly format: computeSchema.GitSigningFormat;
	readonly keyId: string;
	readonly fingerprint: string;
	readonly publicKey: string;
	readonly allowedEmails: readonly string[];
	/** Sealed with `gitSigningAad(envId, "privateKey")`. Never answered. */
	readonly sealedKey: SealedValue;
	/** Sealed with `gitSigningAad(envId, "passphrase")`. Never answered. */
	readonly sealedPassphrase?: SealedValue;
	readonly version: number;
	readonly updatedAt: number;
}

export interface StoredEnvironment {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	readonly variables: readonly StoredEnvironmentVariable[];
	readonly files: readonly StoredEnvironmentFile[];
	readonly repos: readonly computeSchema.EnvironmentRepo[];
	readonly grants: readonly computeSchema.EgressGrant[];
	readonly gitSigning?: StoredEnvironmentGitSigning;
	/** Moves on with every change to its protected variables, so a host knows its copy of them is stale. */
	readonly secretsVersion: number;
	/** Moves on with every change to its Git signing key (set, rotate, update or remove). */
	readonly signingVersion?: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

/**
 * The key no two environments may share, an account's and a name: the store refuses a write that would give a second
 * environment one (`UniqueViolation`), in the write itself, so a create or rename on any gateway, however delayed,
 * never commits a name another environment holds.
 */
export const environmentNameKey = (environment: { readonly accountId: string; readonly name: string }) =>
	JSON.stringify([environment.accountId, environment.name]);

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

/**
 * A delete's claim on a record (mounts): while it is fresh, a create mounting the source refuses, so the delete's count
 * of sandboxes mounting it can't miss one. A claim older than a minute is a delete that never finished, and ignored.
 */
export interface DeleteClaim {
	readonly token: string;
	readonly at: number;
}

/**
 * A bundle an account uploaded (mounts): its ID is `<accountId>/<digest>`, so an account has a digest once. Its bytes
 * are the bundle store's, kept as `generation` of the digest, which this record alone owns: they are kept before it is
 * published and removed only once it is gone, so they are there for as long as it is.
 */
export interface StoredBundle {
	readonly id: string;
	readonly accountId: string;
	/** `sha256:<hex>`. */
	readonly digest: string;
	readonly sizeBytes: number;
	readonly createdAt: number;
	readonly createdBy?: string;
	/** The generation of the digest its bytes are kept as (`BundleBlobStore`). Absent: 0, from before generations. */
	readonly generation?: number;
	readonly deleting?: DeleteClaim;
}

/** A bucket an account's sandboxes may mount prefixes of (mounts). Its credentials are sealed, and never answered. */
export interface StoredBucketSource {
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly provider: computeSchema.BucketProvider;
	readonly bucket: string;
	readonly endpoint?: string;
	readonly region?: string;
	/** The credentials' JSON, sealed at `bucketSources:<id>:credentials`. */
	readonly credentials?: SealedValue;
	readonly createdAt: number;
	readonly deleting?: DeleteClaim;
}

/**
 * A signed file URL (mounts): its ID is the SHA-256 hex of its token, which only its answer shows. It is for one file
 * of one sandbox, one way, until `expiresAt`.
 */
export interface StoredFileUrl {
	readonly id: string;
	readonly sandboxId: string;
	readonly accountId: string;
	/** Absolute. */
	readonly path: string;
	/** `GET` downloads the file, `PUT` uploads it. */
	readonly method: "GET" | "PUT";
	readonly expiresAt: number;
	readonly createdAt: number;
	/**
	 * Who made it (`encodeGrantee`): checked again each time it is used. Such a URL's ID is `boundFileUrlId`'s, so a
	 * gateway from before it never finds it. Absent from one made before it was kept, whose ID is its token's SHA-256.
	 */
	readonly grantee?: string;
}

/**
 * A deployment-wide setting, by name: `publicUrl`, where hosts reach the control plane, ahead of the deployment's own,
 * as a super-admin changed it in the console; `bundleStore`, the mark the first gateway to keep a bundle left in its
 * bundle store, which any gateway's must hold for it to keep, serve or remove bundles' bytes (`BundleBlobStore.mark`);
 * `sealKeys`, the IDs of the secrets keys that may have sealed a stored value (`resealing.ts`).
 */
export interface StoredSetting {
	/**
	 * `grantKey`: the control plane's Ed25519 key for fetch grants (`grants.ts`), made by the first gateway that needs it
	 * and claimed (`insert`), so every gateway over one database signs with the same key. `value` is its public key, and
	 * `sealed` its private key, sealed with the deployment's secrets key. A rotation writes `next` in one conditional
	 * write (`update`); once `next.from` has passed it is the key that signs and the one before it is retired, whether or
	 * not a later write has moved them into `value` and `retired` yet (`disk-holders.ts`).
	 */
	readonly id: "publicUrl" | "bundleStore" | "grantKey" | "sealKeys";
	readonly value: string;
	/** A value kept sealed beside `value`: the grant key's private key. */
	readonly sealed?: SealedValue;
	/** When the grant key in `value` began signing (absent: `updatedAt`). Only `grantKey` has it. */
	readonly since?: number;
	/**
	 * The grant key a rotation published, which signs from `from` (milliseconds since the epoch): its public key and its
	 * private key, sealed as `sealed` is. Only `grantKey` has it.
	 */
	readonly next?: { readonly publicKey: string; readonly sealed: SealedValue; readonly from: number };
	/**
	 * The grant keys rotated out, by their public keys, each still accepted until `until` (milliseconds since the epoch)
	 * so grants signed with it just before stay good for their lifetime. Only `grantKey` has them.
	 */
	readonly retired?: readonly { readonly publicKey: string; readonly until: number }[];
	readonly updatedAt: number;
	readonly updatedBy: string;
}

/**
 * A person's account deletion, from when it is accepted until everything of theirs has gone: its ID is their user ID.
 * The deletion is carried on from here, by the call that started it and then by the sweep, never by the person (who
 * can't sign in once it exists), so one that fails partway is finished all the same.
 */
export interface StoredDeletion extends DeletionJob {
	/**
	 * `running` until its last pass is done; then `done`, kept for good, with nothing of the person's but their user ID,
	 * so that ID is never let in, made afresh or honoured on a key again (`authenticate`, `ownerRemains`).
	 */
	readonly stage: "running" | "done";
	readonly personalAccountId: string;
	readonly name: string;
	readonly email?: string;
}

/**
 * An organisation's deletion, from when its owner asks for it until everything it had has gone: its ID is the account's.
 * It is carried on as a person's is, and removed once done: an account's ID is random, and never made again.
 */
export interface StoredOrganisationDeletion extends DeletionJob {
	readonly stage: "running";
}

/** What carrying on a deletion, pass by pass, keeps of how far it is and who has it. */
export interface DeletionJob {
	readonly id: string;
	readonly startedAt: number;
	/** When its first pass finished; its last pass, which clears what writes already under way left, comes after. */
	readonly clearedAt?: number;
	/** When it is due to be carried on (`sweep`). */
	readonly dueAt: number;
	readonly attempts: number;
	readonly lastError?: string;
	/** Who is carrying it on, until when: one gateway at a time. */
	readonly lease?: { readonly token: string; readonly until: number };
}

/**
 * What is still to do for someone who is out of an organisation, removed, having left it or having deleted their
 * account: their keys there revoked and their private sandboxes stopped. Its ID is the membership's, which it takes the
 * place of in one write (`OwnerWrites.remove`), and it stays until all of it is done. The call that removes them
 * finishes it, and the sweep does should that gateway stop first. Nothing waits on it for safety: a key without its
 * person's membership is refused already (`ownerRemains`).
 */
export interface StoredDeparture {
	readonly id: string;
	readonly accountId: string;
	readonly userId: string;
	readonly startedAt: number;
	/** When the sweep takes it up, moved on by each pass that takes it: one gateway at a time. */
	readonly dueAt: number;
}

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

/** A device sign-in (`kantel login` in a browser); its ID is the SHA-256 hex of its device code. */
export interface StoredDeviceLogin {
	readonly id: string;
	/**
	 * `ABCD-EFGH`, as the device shows it: an API key's sign-in's. A personal token's keeps it in `personalUserCode`
	 * instead, which a gateway from before personal tokens never looks up, so it can't approve one as an API key.
	 */
	readonly userCode?: string;
	readonly personalUserCode?: string;
	readonly clientName: string;
	readonly state: computeSchema.DeviceLoginState;
	readonly createdAt: number;
	readonly expiresAt: number;
	/** It asked for a personal access token rather than an API key. */
	readonly personal?: boolean;
	/** The key, or personal token, made when it was approved, and its secret until the device collects it. */
	readonly apiKeyId?: string;
	readonly personalTokenId?: string;
	readonly secret?: string;
	readonly decidedBy?: string;
	readonly collectedAt?: number;
}

/** Every record the compute plane keeps. */
export interface ComputeStore
	extends SandboxesStore,
		SandboxPlacesStore,
		SandboxSweepStore,
		UsageStore,
		EventsStore,
		WebhooksStore,
		CommandsStore,
		SnapshotsStore,
		EgressStore,
		TemplatesStore,
		StickyDisksStore,
		DiskHoldersStore,
		IdempotencyStore,
		ExpiryStore,
		CursorsStore {
	/**
	 * The records outlast the process (SQL). Sealed values then need the deployment's own key: a key made at random for
	 * one process would leave them unreadable after a restart.
	 */
	readonly persistent?: boolean;
	readonly users: Collection<StoredUser>;
	/**
	 * Reads a user's `users` and `deletions` records together in one store lookup (`authenticate`, `liveToken`), and
	 * optionally their `accounts` and `members` records for `accountId` (`watchEvents`), cutting multiple point reads
	 * down to one without caching.
	 */
	loadPerson(
		userId: string,
		accountId?: string,
	): Promise<{
		readonly user?: StoredUser;
		readonly deletion?: StoredDeletion;
		readonly account?: StoredAccount;
		readonly member?: StoredMember;
	}>;
	/**
	 * Reads an API key (by `secretHash` or `id`) together with its owner's deletion, account and membership in one store
	 * lookup (`authenticate`, `liveKeyPrincipal`), cutting four reads down to one without caching.
	 */
	loadApiKey(by: { readonly secretHash: string } | { readonly id: string }): Promise<{
		readonly key?: StoredApiKey;
		readonly deletion?: StoredDeletion;
		readonly account?: StoredAccount;
		readonly member?: StoredMember;
	}>;
	readonly accounts: Collection<StoredAccount>;
	readonly members: Collection<StoredMember>;
	readonly invites: Collection<StoredInvite>;
	readonly apiKeys: Collection<StoredApiKey>;
	readonly personalTokens: Collection<StoredPersonalToken>;
	readonly telemetry: Collection<StoredTelemetry>;
	readonly proxies: Collection<StoredProxy>;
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
	readonly deviceLogins: Collection<StoredDeviceLogin>;
	/** No two with one account and name (`environmentNameKey`): a write that would make two throws. */
	readonly environments: Collection<StoredEnvironment>;
	/** Mounts' bundles, bucket sources and signed file URLs (experimental). */
	readonly bundles: Collection<StoredBundle>;
	readonly bucketSources: Collection<StoredBucketSource>;
	readonly fileUrls: Collection<StoredFileUrl>;
	readonly settings: Collection<StoredSetting>;
	/** Account deletions under way (`StoredDeletion`). */
	readonly deletions: Collection<StoredDeletion>;
	/** Members' removals not finished yet (`StoredDeparture`). */
	readonly departures: Collection<StoredDeparture>;
	/** Organisations' deletions under way (`StoredOrganisationDeletion`). */
	readonly organisationDeletions: Collection<StoredOrganisationDeletion>;
	/** Each host's last evacuation (`StoredEvacuation`), by the host's ID. */
	readonly evacuations: Collection<StoredEvacuation>;
	/** GitHub Actions runners (`github-runners.ts`): the integrations, the jobs their webhooks told of, and their runners. */
	readonly githubRunners: Collection<StoredGithubRunners>;
	/** Stores a new integration and the key its runners act through: both, or neither. */
	connectGithubRunners(record: StoredGithubRunners, key: StoredApiKey): Promise<void>;
	readonly githubRunnerJobs: Collection<StoredGithubRunnerJob>;
	/**
	 * Returns up to `limit` newest `githubRunnerJobs` of `integrationId`, ordered by `queuedAt DESC, jobId DESC`
	 * directly in the database without loading older jobs into memory.
	 */
	listRecentGithubRunnerJobs(integrationId: string, limit: number): Promise<StoredGithubRunnerJob[]>;
	/**
	 * Deletes up to `limit` ended (`completed` or `ignored`) `githubRunnerJobs` of `integrationId` whose `updatedAt < before`
	 * directly in the database without loading them into memory; answers how many rows were removed.
	 */
	pruneGithubRunnerJobs(integrationId: string, before: number, limit: number): Promise<number>;
	readonly githubRunnerMachines: Collection<StoredGithubRunnerMachine>;
	/** A person's first records, only while they are active. */
	readonly personWrites: PersonWrites;
	/** Writes that may take an owner from an organisation, which never leave it without one. */
	readonly ownerWrites: OwnerWrites;
	/**
	 * Deletes up to `limit` expired signed file URLs (`expiresAt <= before`) directly in the database without loading
	 * the collection into memory; answers how many rows were removed.
	 */
	pruneExpiredFileUrls(before: number, limit: number): Promise<number>;
	/**
	 * Deletes up to `limit` expired device sign-ins (`expiresAt <= before`) directly in the database without loading
	 * the collection into memory; answers how many rows were removed.
	 */
	pruneExpiredDeviceLogins(before: number, limit: number): Promise<number>;
	/**
	 * Counts active pending device sign-ins (`state === "pending" && expiresAt > at`) directly in the database
	 * without loading device login records into memory.
	 */
	countPendingDeviceLogins(at: number): Promise<number>;
}

/** `OwnerWrites` over memory tables: each is made in one turn, so nothing changes between its check and its write. */
function memoryOwnerWrites(
	members: MemoryTable<StoredMember>,
	accounts: MemoryTable<StoredAccount>,
	deletions: MemoryTable<StoredDeletion>,
	departures: MemoryTable<StoredDeparture>,
	active: (userId: string) => boolean,
): OwnerWrites {
	const lastOwner = (member: StoredMember) =>
		member.role === "owner" &&
		!deletions.records.has(member.userId) &&
		![...members.records.values()].some(
			(other) =>
				other.accountId === member.accountId &&
				other.id !== member.id &&
				other.role === "owner" &&
				!deletions.records.has(other.userId),
		);
	return {
		async update(id, change) {
			const current = members.records.get(id);
			if (current === undefined) return { kept: "missing" };
			const next = change(structuredClone(current));
			if (next === undefined) return { kept: "refused" };
			if (next.role !== "owner" && lastOwner(current)) return { kept: "last_owner" };
			members.set(next);
			return { member: structuredClone(next) };
		},
		async remove(departure, should) {
			const current = members.records.get(departure.id);
			if (current === undefined) return { kept: "missing" };
			if (should !== undefined && !should(structuredClone(current))) return { kept: "refused" };
			if (lastOwner(current)) return { kept: "last_owner" };
			members.remove(departure.id);
			departures.set(departure);
			return { member: structuredClone(current) };
		},
		async recordDeletion(deletion) {
			if (deletions.records.has(deletion.id)) return undefined;
			for (const member of members.records.values()) {
				if (member.userId !== deletion.id || member.accountId === deletion.personalAccountId) continue;
				const account = accounts.records.get(member.accountId);
				if (account === undefined || account.closedAt !== undefined || !lastOwner(member)) continue;
				return { lastOwnerOf: member.accountId };
			}
			deletions.set(deletion);
			return undefined;
		},
		async found(account, owner) {
			if (!active(owner.userId) || deletions.records.has(owner.userId)) return false;
			// Both copied before either is written.
			const made = structuredClone({ account, owner });
			accounts.set(made.account);
			members.set(made.owner);
			return true;
		},
	};
}

/** A `ComputeStore` in memory. */
export function createMemoryStore(): ComputeStore {
	const users = memoryTable<StoredUser>();
	const accounts = memoryTable<StoredAccount>();
	const members = memoryTable<StoredMember>();
	const invites = memoryTable<StoredInvite>();
	const sandboxes = memoryTable<StoredSandbox>();
	const commands = memoryTable<StoredCommand>();
	const snapshots = memoryTable<StoredSnapshot>();
	const apiKeys = memoryTable<StoredApiKey>();
	const deletions = memoryTable<StoredDeletion>();
	const departures = memoryTable<StoredDeparture>();
	const stickyDiskVersions = memoryTable<StoredStickyDiskVersion>();
	const diskHolders = memoryTable<StoredDiskHolder>();
	const events = memoryTable<StoredEvent>();
	const eventOutbox = memoryTable<StoredEventOutbox>();
	const webhooks = memoryTable<StoredWebhook>();
	const deliveries = memoryTable<StoredDelivery>();
	const idempotency = memoryTable<StoredIdempotency>();
	const deviceLogins = memoryTable<StoredDeviceLogin>();
	const egress = memoryTable<StoredEgressEntry>();
	const fileUrls = memoryTable<StoredFileUrl>();
	const githubRunners = memoryTable<StoredGithubRunners>();
	const githubRunnerJobs = memoryTable<StoredGithubRunnerJob>();
	const sandboxSamples = memoryTable<StoredSandboxSamples>();
	// Read and written with no await between, so nothing else runs in the middle.
	const active = (userId: string) => {
		const user = users.records.get(userId);
		return user !== undefined && user.retiredAt === undefined;
	};
	const joinTokens = memoryTable<StoredJoinToken>();
	const putEvent = memoryPutEvent(events, eventOutbox, webhooks);
	return {
		...memorySandboxes(sandboxes, putEvent),
		...memorySandboxPlaces(sandboxes),
		...memorySandboxSweep(sandboxes),
		...memoryUsage(sandboxes, sandboxSamples),
		...memoryEvents(events, eventOutbox, putEvent),
		...memoryWebhooks(webhooks, deliveries),
		...memoryCommands(commands),
		...memorySnapshots(snapshots, sandboxes),
		...memoryEgress(egress, sandboxes),
		...memoryTemplates(),
		...memoryStickyDisks(stickyDiskVersions, diskHolders),
		...memoryDiskHolders(diskHolders, stickyDiskVersions),
		...memoryIdempotency(idempotency),
		...memoryExpiry({ commands, sandboxes, idempotency, deliveries, events, eventOutbox, egress, sandboxSamples }),
		...memoryCursors({ sandboxes, events, snapshots, deliveries, commands, egress }),
		users: users.collection,
		async loadPerson(userId, accountId) {
			const [user, deletion, account, member] = await Promise.all([
				users.collection.get(userId),
				deletions.collection.get(userId),
				accountId === undefined ? Promise.resolve(undefined) : accounts.collection.get(accountId),
				accountId === undefined ? Promise.resolve(undefined) : members.collection.get(`${accountId}:${userId}`),
			]);
			return {
				...(user === undefined ? {} : { user }),
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		async loadApiKey(by) {
			const key =
				"id" in by
					? await apiKeys.collection.get(by.id)
					: (await apiKeys.collection.list({ secretHash: by.secretHash }))[0];
			if (key === undefined) return {};
			const [deletion, account, member] = await Promise.all([
				deletions.collection.get(key.ownerUserId),
				accounts.collection.get(key.accountId),
				members.collection.get(`${key.accountId}:${key.ownerUserId}`),
			]);
			return {
				key,
				...(deletion === undefined ? {} : { deletion }),
				...(account === undefined ? {} : { account }),
				...(member === undefined ? {} : { member }),
			};
		},
		accounts: accounts.collection,
		members: members.collection,
		personWrites: {
			async insertAccount(account, userId) {
				if (!active(userId) || accounts.records.has(account.id)) return false;
				accounts.set(account);
				return true;
			},
			async insertMember(member) {
				if (!active(member.userId) || members.records.has(member.id)) return false;
				members.set(member);
				return true;
			},
			async join(invite, member, usedAt) {
				const account = accounts.records.get(member.accountId);
				if (account === undefined || account.closedAt !== undefined) return false;
				if (JSON.stringify(invites.records.get(invite.id)) !== JSON.stringify(invite)) return false;
				if (!active(member.userId) || members.records.has(member.id)) return false;
				members.set(member);
				invites.set({ ...invite, usedAt, usedBy: member.userId });
				return true;
			},
		},
		invites: invites.collection,
		apiKeys: apiKeys.collection,
		personalTokens: memoryCollection(),
		telemetry: memoryCollection(),
		proxies: memoryCollection(),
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
		deviceLogins: deviceLogins.collection,
		environments: memoryCollection<StoredEnvironment>(environmentNameKey),
		bundles: memoryCollection(),
		bucketSources: memoryCollection(),
		fileUrls: fileUrls.collection,
		settings: memoryCollection(),
		deletions: deletions.collection,
		ownerWrites: memoryOwnerWrites(members, accounts, deletions, departures, active),
		departures: departures.collection,
		organisationDeletions: memoryCollection(),
		evacuations: memoryCollection(),
		githubRunners: githubRunners.collection,
		async connectGithubRunners(record, key) {
			// Both copied before either is written.
			const made = structuredClone({ record, key });
			apiKeys.set(made.key);
			githubRunners.set(made.record);
		},
		githubRunnerJobs: githubRunnerJobs.collection,
		async listRecentGithubRunnerJobs(integrationId, limit) {
			const batch = Math.max(1, limit);
			return githubRunnerJobs
				.entries()
				.filter(({ record }) => record.integrationId === integrationId)
				.sort((a, b) => b.record.queuedAt - a.record.queuedAt || b.record.jobId - a.record.jobId)
				.slice(0, batch)
				.map(({ record }) => structuredClone(record));
		},
		async pruneGithubRunnerJobs(integrationId, before, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of githubRunnerJobs.entries()) {
				if (removed >= batch) break;
				if (
					record.integrationId === integrationId &&
					(record.state === "completed" || record.state === "ignored") &&
					record.updatedAt < before &&
					githubRunnerJobs.remove(record.id)
				) {
					removed++;
				}
			}
			return removed;
		},
		githubRunnerMachines: memoryCollection(),
		async pruneExpiredFileUrls(before, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of fileUrls.entries()) {
				if (removed >= batch) break;
				if (record.expiresAt <= before && fileUrls.remove(record.id)) removed++;
			}
			return removed;
		},
		async pruneExpiredDeviceLogins(before, limit) {
			const batch = Math.max(1, limit);
			let removed = 0;
			for (const { record } of deviceLogins.entries()) {
				if (removed >= batch) break;
				if (record.expiresAt <= before && deviceLogins.remove(record.id)) removed++;
			}
			return removed;
		},
		async countPendingDeviceLogins(at) {
			let count = 0;
			for (const login of deviceLogins.records.values()) {
				if (login.state === "pending" && login.expiresAt > at) count++;
			}
			return count;
		},
	};
}

/** Personal accounts made for a person get this, then their user ID (`personalAccountIdOf` in auth.ts). */
export const PERSONAL_ACCOUNT_PREFIX = "acc_p_";

/** Refused: the account a write is for has closed (its person deleted their account) or gone. */
export const ACCOUNT_CLOSED_MESSAGE = "This account is being deleted";

/**
 * The store, with the records an account keeps beside its sandboxes (environments, bucket sources, webhooks and their
 * deliveries, telemetry, proxy settings, join tokens, pools, events and their outbox, GitHub runner integrations and their jobs, new sticky disks, sandboxes' samples) fenced against its deletion: a write is checked once it
 * has landed, and one that landed in an account that has closed or gone is taken out again and refused. So a write
 * already under way when the account closed, however late it lands, never leaves a record behind, and an update never
 * brings a deleted record back (`update` writes only a record that is there). Sandboxes, snapshots and commands have
 * fences of their own, which know their lifecycles. Events, written on every sandbox's change, are checked behind the
 * write, so the caller waits no longer; one that landed in a closed account is still taken out again.
 */
export function fenceClosedAccounts(store: ComputeStore): ComputeStore {
	const open = async (accountId: string) => {
		const account = await store.accounts.get(accountId);
		return account !== undefined && account.closedAt === undefined;
	};
	function fenced<T extends { readonly id: string }>(
		collection: Collection<T>,
		accountOf: (record: T) => string | undefined,
		/**
		 * Check the account after the write without making the caller wait for it: no round trip added, for writes on a hot
		 * path. A record that landed in a closed account is still taken out again, a moment later.
		 */
		behind = false,
		/**
		 * Fence changes to records that exist, not only new ones. Off for records whose own cleanup must outlive the
		 * account's closing (GitHub runners: their leases and ending runners), which a closed account's writes can't add to.
		 */
		updates = true,
	): Collection<T> {
		const refuse = async (record: T): Promise<never> => {
			await collection.delete(record.id).catch(() => false);
			throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
		};
		const check = async (record: T | undefined): Promise<void> => {
			const accountId = record === undefined ? undefined : accountOf(record);
			if (record === undefined || accountId === undefined || (await open(accountId))) return;
			await refuse(record);
		};
		return {
			get: (id) => collection.get(id),
			list: (where, anyOf) => collection.list(where, anyOf),
			listNewest: (where, options) => collection.listNewest(where, options),
			delete: (id) => collection.delete(id),
			deleteIf: (id, should) => collection.deleteIf(id, should),
			async put(record) {
				await collection.put(record);
				if (behind) {
					check(record).catch(() => undefined);
					return;
				}
				await check(record);
			},
			async insert(record) {
				const inserted = await collection.insert(record);
				if (inserted) await check(record);
				return inserted;
			},
			async update(id, change, expected) {
				const updated = await collection.update(id, change, expected);
				if (updates) await check(updated);
				return updated;
			},
		};
	}
	// An event that landed in a closed account is taken out again, its outbox record first. Behind the write: one is
	// written on every sandbox's change, so a read more, but no round trip more for the caller.
	const holdEvent = (event: StoredEvent): void => {
		open(event.accountId)
			.then(async (yes) => {
				if (yes) return;
				await store.eventOutbox.delete(event.id);
				await store.events.delete(event.id);
			})
			.catch(() => undefined);
	};
	const heldSays = (says: Says | undefined): Says | undefined =>
		says && {
			events: (written, was) => says.events(written, was),
			stored(event, sandbox, wanted) {
				holdEvent(event);
				return says.stored(event, sandbox, wanted);
			},
		};
	const byAccount = <T extends { readonly accountId?: string }>(record: T) => record.accountId;
	const isAccount = <T extends { readonly id: string }>(record: T) => record.id;
	return {
		...store,
		environments: fenced(store.environments, byAccount),
		bucketSources: fenced(store.bucketSources, byAccount),
		webhooks: fenced(store.webhooks, byAccount),
		deliveries: fenced(store.deliveries, byAccount),
		completeDelivery: async (deliveryId, webhookId, apply) => {
			const updated = await store.completeDelivery(deliveryId, webhookId, apply);
			if (updated !== undefined && !(await open(updated.accountId))) {
				await store.deliveries.delete(updated.id).catch(() => false);
				await store.webhooks.delete(webhookId).catch(() => false);
				throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
			}
			return updated;
		},
		joinTokens: fenced(store.joinTokens, byAccount),
		pools: fenced(store.pools, (pool) => (pool.owner === OPERATOR_POOLS ? undefined : pool.owner)),
		// Written on every sandbox's change, so checked behind the write: one read more, no round trip more for the caller.
		events: fenced(store.events, byAccount, true),
		eventOutbox: fenced(store.eventOutbox, byAccount),
		eventWrites: {
			async put(event) {
				const wanted = await store.eventWrites.put(event);
				holdEvent(event);
				return wanted;
			},
		},
		sandboxes: {
			get: (id) => store.sandboxes.get(id),
			list: (where, anyOf) => store.sandboxes.list(where, anyOf),
			listNewest: (where, options) => store.sandboxes.listNewest(where, options),
			put: (record) => store.sandboxes.put(record),
			insert: (record) => store.sandboxes.insert(record),
			update: (id, change, expected, says) => store.sandboxes.update(id, change, expected, heldSays(says)),
			delete: (id) => store.sandboxes.delete(id),
			deleteIf: (id, should) => store.sandboxes.deleteIf(id, should),
		},
		sandboxSamples: fenced(store.sandboxSamples, byAccount),
		// Keyed by their account.
		telemetry: fenced(store.telemetry, isAccount),
		proxies: fenced(store.proxies, isAccount),
		// New ones only: their cleanup (leases, ending runners) runs on while their account closes, and consumes them.
		githubRunners: fenced(store.githubRunners, byAccount, false, false),
		async connectGithubRunners(record, key) {
			await store.connectGithubRunners(record, key);
			if (await open(record.accountId)) return;
			await store.githubRunners.delete(record.id).catch(() => false);
			await store.apiKeys.delete(key.id).catch(() => false);
			throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
		},
		githubRunnerJobs: fenced(store.githubRunnerJobs, byAccount, true),
		githubRunnerMachines: fenced(store.githubRunnerMachines, byAccount, false, false),
		stickyDisks: fenced(store.stickyDisks, byAccount),
		stickyDiskVersions: fenced(store.stickyDiskVersions, byAccount),
		stickyDiskNames: fenced(store.stickyDiskNames, byAccount),
		// A new disk only. Tombstones aren't fenced: an account's teardown writes them after it has closed, and they
		// outlive it, so hosts that were away still have the disk's versions deleted (`STICKY_TOMBSTONE_MS`). A commit
		// needs a live disk, and the teardown tombstones every disk before it reads their versions.
		stickyDiskWrites: {
			...store.stickyDiskWrites,
			async create(disk) {
				const created = await store.stickyDiskWrites.create(disk);
				if (created && !(await open(disk.accountId))) {
					await store.stickyDiskNames
						.deleteIf(stickyDiskNameId(disk.accountId, disk.name), (claim) => claim.diskId === disk.id)
						.catch(() => false);
					await store.stickyDisks.delete(disk.id).catch(() => false);
					throw new KantelError("conflict", ACCOUNT_CLOSED_MESSAGE);
				}
				return created;
			},
		},
	};
}
