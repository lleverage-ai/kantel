/**
 * The compute plane's records behind one interface, `ComputeStore`: a collection per kind, each found by ID or by equal
 * fields. `createMemoryStore` keeps them in memory, for tests and local runs; `createSqlComputeStore` (`./sql`,
 * `sql-store.ts`) keeps them in SQL, so a gateway keeps them across restarts and its replicas share them, and the
 * service doesn't change. Records are copied in and out, so a caller changes one only by putting it back.
 *
 * Each kind's records are in a module of their own in `store/`: what one holds, the part of `ComputeStore` that reads and
 * writes them, and that part in memory, with its SQL beside it (`store/webhooks.ts` and `store/webhooks-sql.ts`). This
 * one makes the whole of them.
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

import type { StoredAccount, StoredInvite, StoredMember } from "./store/accounts.ts";
import { memoryHeld, memoryOpen } from "./store/closed-accounts.ts";
import type { Collection, CursorsStore } from "./store/collection.ts";
import { type CommandsStore, memoryCommands, type StoredCommand } from "./store/commands.ts";
import type { StoredDeletion, StoredDeparture, StoredOrganisationDeletion } from "./store/deletions.ts";
import { type DiskHoldersStore, memoryDiskHolders, type StoredDiskHolder } from "./store/disk-holders.ts";
import { type EgressStore, memoryEgress, type StoredEgressEntry } from "./store/egress.ts";
import {
	type EnvironmentsStore,
	environmentNameKey,
	memoryEnvironments,
	type StoredEnvironment,
} from "./store/environments.ts";
import {
	type EventsStore,
	memoryEvents,
	memoryPutEvent,
	type StoredEvent,
	type StoredEventOutbox,
} from "./store/events.ts";
import { type ExpiryStore, memoryExpiry } from "./store/expiry.ts";
import { type HostsStore, memoryHosts, type StoredJoinToken } from "./store/hosts.ts";
import { type IdempotencyStore, memoryIdempotency, type StoredIdempotency } from "./store/idempotency.ts";
import { type KeysStore, memoryKeys, type StoredApiKey } from "./store/keys.ts";
import { memoryCollection, memoryCursors, memoryTable } from "./store/memory.ts";
import { type MountsStore, memoryMounts } from "./store/mounts.ts";
import { memoryOwnerWrites, type OwnerWrites } from "./store/owners.ts";
import { memoryActive, memoryPeople, type PeopleStore, type StoredUser } from "./store/people.ts";
import { memoryPolicyCollection, type PolicyChangesStore, type StoredPolicyChange } from "./store/policy-changes.ts";
import { memoryRunners, type RunnersStore } from "./store/runners.ts";
import { memorySandboxPlaces, type SandboxPlacesStore } from "./store/sandbox-places.ts";
import { memorySandboxSweep, type SandboxSweepStore } from "./store/sandbox-sweep.ts";
import { memorySandboxes, type SandboxesStore, type StoredSandbox } from "./store/sandboxes.ts";
import type { StoredSetting, StoredTelemetry } from "./store/settings.ts";
import { memorySnapshots, type SnapshotsStore, type StoredSnapshot } from "./store/snapshots.ts";
import { memoryStickyDisks, type StickyDisksStore, type StoredStickyDiskVersion } from "./store/sticky-disks.ts";
import { memoryTemplates, type TemplatesStore } from "./store/templates.ts";
import { memoryUsage, type StoredSandboxSamples, type UsageStore } from "./store/usage.ts";
import { memoryWebhooks, type StoredDelivery, type StoredWebhook, type WebhooksStore } from "./store/webhooks.ts";

export { PERSONAL_ACCOUNT_PREFIX, type StoredAccount, type StoredInvite, type StoredMember } from "./store/accounts.ts";
export { accountClosed } from "./store/closed-accounts.ts";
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
export type { DeletionJob, StoredDeletion, StoredDeparture, StoredOrganisationDeletion } from "./store/deletions.ts";
export {
	type DiskAsk,
	type DiskHolderWrites,
	diskHolderId,
	type StoredDiskHolder,
	type StoredDiskReport,
} from "./store/disk-holders.ts";
export type {
	AccountEgressRow,
	EgressEntryFilter,
	EgressReads,
	EgressWrites,
	StoredEgressEntry,
} from "./store/egress.ts";
export {
	type EnvironmentSigning,
	environmentNameKey,
	environmentSigningVersion,
	type StoredEnvironment,
	type StoredEnvironmentFile,
	type StoredEnvironmentGitSigning,
	type StoredEnvironmentVariable,
} from "./store/environments.ts";
export {
	type EventWrites,
	eventOutboxOf,
	OUTBOX_GRACE_MS,
	outboxDue,
	type StoredEvent,
	type StoredEventOutbox,
} from "./store/events.ts";
export type { ExpiryWrites } from "./store/expiry.ts";
export {
	type JoinTokenMaker,
	OPERATOR_POOLS,
	poolNameKey,
	type StoredEvacuation,
	type StoredEvacuationSandbox,
	type StoredHost,
	type StoredJoinToken,
	type StoredPool,
} from "./store/hosts.ts";
export type { StoredIdempotency } from "./store/idempotency.ts";
export type { StoredApiKey, StoredDeviceLogin, StoredPersonalToken } from "./store/keys.ts";
export { memoryCollection } from "./store/memory.ts";
export type { DeleteClaim, StoredBucketSource, StoredBundle, StoredFileUrl } from "./store/mounts.ts";
export type { MemberWritten, OwnerWrites } from "./store/owners.ts";
export type { CountedAccount, PersonWrites, StoredUser } from "./store/people.ts";
export type { PolicyCollection, StoredPolicyChange } from "./store/policy-changes.ts";
export { ACTIVE_SANDBOX_STATES, holdsPlace, takesPlace } from "./store/sandbox-places.ts";
export { SWEEP_SANDBOX_STATES, type SweepSandboxSummary, sweepSummaryOf } from "./store/sandbox-sweep.ts";
export {
	type BaseSandbox,
	type FilesWork,
	HOST_ALLOCATED_SANDBOX_STATES,
	type HostAllocatedSandbox,
	type HostConnectionSandbox,
	type ListedSandbox,
	LOSS_RECOVERY_SANDBOX_STATES,
	neverPlaced,
	type OOMPending,
	type PathsWork,
	PLACED_SANDBOX_STATES,
	type ProvisionWork,
	type ReadSandbox,
	type ReposWork,
	type SandboxCollection,
	type SandboxRuns,
	type SandboxRunsCursor,
	type Says,
	type SeenSandbox,
	type SetUpSandbox,
	type StoredSandbox,
	UNDELETED_SANDBOX_STATES,
	UNLISTED_SANDBOX_FIELDS,
} from "./store/sandboxes.ts";
export type { StoredProxy, StoredSetting, StoredTelemetry } from "./store/settings.ts";
export type {
	CountedHolder,
	CountedSnapshot,
	SavedForName,
	StoredSnapshot,
} from "./store/snapshots.ts";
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
	type UsageExportSandbox,
	usageClaimId,
} from "./store/usage.ts";
export { type DeliveryAttempt, type StoredDelivery, type StoredWebhook, webhookWants } from "./store/webhooks.ts";

/** Every record the compute plane keeps. */
export interface ComputeStore
	extends PeopleStore,
		KeysStore,
		HostsStore,
		RunnersStore,
		MountsStore,
		SandboxesStore,
		SandboxPlacesStore,
		SandboxSweepStore,
		UsageStore,
		EventsStore,
		WebhooksStore,
		CommandsStore,
		SnapshotsStore,
		EgressStore,
		EnvironmentsStore,
		TemplatesStore,
		StickyDisksStore,
		DiskHoldersStore,
		IdempotencyStore,
		ExpiryStore,
		PolicyChangesStore,
		CursorsStore {
	/**
	 * The records outlast the process (SQL). Sealed values then need the deployment's own key: a key made at random for
	 * one process would leave them unreadable after a restart.
	 */
	readonly persistent?: boolean;
	readonly accounts: Collection<StoredAccount>;
	readonly members: Collection<StoredMember>;
	readonly invites: Collection<StoredInvite>;
	readonly telemetry: Collection<StoredTelemetry>;
	readonly settings: Collection<StoredSetting>;
	/** Account deletions under way (`StoredDeletion`). */
	readonly deletions: Collection<StoredDeletion>;
	/** Members' removals not finished yet (`StoredDeparture`). */
	readonly departures: Collection<StoredDeparture>;
	/** Organisations' deletions under way (`StoredOrganisationDeletion`). */
	readonly organisationDeletions: Collection<StoredOrganisationDeletion>;
	/** Writes that may take an owner from an organisation, which never leave it without one. */
	readonly ownerWrites: OwnerWrites;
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
	const joinTokens = memoryTable<StoredJoinToken>();
	const egress = memoryTable<StoredEgressEntry>();
	const sandboxSamples = memoryTable<StoredSandboxSamples>();
	const policyChanges = memoryTable<StoredPolicyChange>();
	const open = memoryOpen(accounts);
	const putEvent = memoryPutEvent(events, eventOutbox, webhooks, open);
	const environments = memoryCollection<StoredEnvironment>(environmentNameKey);
	const people = memoryPeople(users, accounts, members, invites, deletions);
	const store: ComputeStore = {
		...people,
		...memoryKeys(apiKeys, accounts, members, deletions, people.loadPerson),
		...memoryHosts(accounts, members, deletions, joinTokens),
		...memoryRunners(apiKeys),
		...memoryMounts(),
		...memorySandboxes(sandboxes, putEvent),
		...memorySandboxPlaces(sandboxes),
		...memorySandboxSweep(sandboxes),
		...memoryUsage(sandboxes, sandboxSamples),
		...memoryEvents(events, eventOutbox, putEvent),
		...memoryWebhooks(webhooks, deliveries),
		...memoryCommands(commands),
		...memorySnapshots(snapshots, sandboxes, diskHolders, accounts, putEvent),
		...memoryEgress(egress, sandboxes),
		...memoryTemplates(),
		...memoryStickyDisks(stickyDiskVersions, diskHolders),
		...memoryDiskHolders(diskHolders, stickyDiskVersions),
		...memoryIdempotency(idempotency),
		...memoryExpiry({
			commands,
			sandboxes,
			idempotency,
			joinTokens,
			deliveries,
			events,
			eventOutbox,
			egress,
			sandboxSamples,
		}),
		...memoryCursors({ sandboxes, events, snapshots, deliveries, commands, egress }),
		accounts: accounts.collection,
		members: members.collection,
		invites: invites.collection,
		telemetry: memoryCollection(),
		proxies: memoryPolicyCollection(memoryCollection(), policyChanges),
		environments: memoryPolicyCollection(environments, policyChanges),
		...memoryEnvironments(environments),
		policyChanges: policyChanges.collection,
		settings: memoryCollection(),
		deletions: deletions.collection,
		ownerWrites: memoryOwnerWrites(members, accounts, deletions, departures, memoryActive(users)),
		departures: departures.collection,
		organisationDeletions: memoryCollection(),
	};
	return memoryHeld(store, open);
}
