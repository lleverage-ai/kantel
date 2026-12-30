/**
 * The compute plane's handlers: one per route of `@kantel/api`'s `computeRoutes`, over a `ComputeStore` and a
 * `SandboxBackend`. The service keeps every record (accounts, sandboxes and their lifecycle, commands, snapshots, keys,
 * webhooks, telemetry, hosts) and asks the backend only for machines and bytes.
 *
 * A sandbox moves `starting` → `running` → `stopping` → `stopped` or `paused`, into `error` when the backend fails, and
 * through `deleting` to `deleted`. A lifecycle call puts the sandbox in its passing state and answers at once, leaving
 * the backend's work running in the background, or answers when it is done with `wait`; calls on one sandbox run one
 * after another. Every change is an event (`EVENT_TYPES`), stored, queued for the account's webhooks and exported as an
 * OpenTelemetry log record.
 *
 * Cost uses a rate table per vCPU and per GB of memory an hour; the default, `PLACEHOLDER_RATES`, is a placeholder until
 * real pricing exists. CPU seconds are estimated from the usage readings taken while a sandbox runs.
 *
 * An environment is what a sandbox starts with: plain variables, protected ones, secret files, repositories and egress
 * grants. A protected variable's value is sealed (`secrets.ts`) and never answered: the sandbox gets a placeholder of
 * its own, and only the sandbox's host is given the value (`protectedTable`, over its link), for its egress proxy to
 * swap in on requests to the variable's bindings.
 *
 * A template (experimental, `templates.ts`) is a versioned microVM profile whose snapshots are built in the background
 * and kept as a cache apart from the account's snapshots; a create naming one starts from its newest ready snapshot, or
 * boots fresh.
 */
import { computeSchema, type PublicComputeRoutes, type RouteHandlers, type SignedInComputeRoutes } from "@kantel/api";
import {
	INVITE_EMAIL_MAX_LENGTH,
	KantelError,
	MOUNTS_OFF,
	mountCovering,
	mountsTouching,
	normaliseEmail,
	type PlacementReason,
	placementError,
	placementReasonOf,
} from "@kantel/contracts";
import { MOUNT_SYSTEM_PATHS } from "@kantel/contracts/mounts";
import {
	type Acting,
	accountById,
	actingAccount,
	beingDeleted,
	cleanupPrincipal,
	decodeGrantee,
	defaultAccountOf,
	encodeGrantee,
	keyPrincipal,
	liveKeyPrincipal,
	liveTokenPrincipal,
	memberId,
	membershipOf,
	newApiKeySecret,
	newPersonalTokenSecret,
	ownerRemains,
	type PersonPrincipal,
	type Principal,
	personalAccountIdOf,
	requireGrantable,
	requirePerson,
	requireScope,
	requireSignIn,
	requireUnlimitedToken,
	roleIn,
	tokenRefusal,
	UnauthenticatedError,
} from "./auth.ts";
import {
	type BackendCapabilities,
	type BackendDiskUsage,
	type BackendEgress,
	type BackendEgressGrant,
	type BackendFileEntry,
	type BackendGitSigning,
	type BackendHost,
	type BackendMountStatus,
	type BackendShape,
	type BackendSize,
	type BackendStickyDisk,
	type BackendStickyDiskStatus,
	type BootOptions,
	type CommandOutputPart,
	type CommandProgress,
	type ExecResult,
	type FileRange,
	type HostSandboxRef,
	hostNotConnected,
	isBootDroppedMemory,
	isCommandProgress,
	isCreateOutcomeUnknown,
	isDetachedWaitEnded,
	isStartOutcomeUnknown,
	isUpgradeOutcomeUnknown,
	type MoveOutcome,
	type Placement,
	type ReportedSigning,
	type ResolvedSigningKey,
	refusedBeforeTheMachine,
	type SandboxBackend,
	type SandboxSpec,
	type SandboxTemplateBoot,
	type SharedSnapshotBytes,
	SNAPSHOT_KEEP_FEATURE,
	type SnapshotCopies,
	type SnapshotMadeOn,
	type TakenSnapshot,
	type UpgradedPlacement,
	type UpgradeOutcome,
} from "./backend.ts";
import type { BaseImageIndex, BaseImageVersion } from "./base-images.ts";
import { type BaseImages, baseImageOf, baseStatus, HOST_BASE_IMAGE, hostImageChannel } from "./base-status.ts";
import { MAX_OUTPUT_CHARS, outputCut, recordOutput } from "./command-output.ts";
import {
	createDiskHolders,
	type DiskLocateRequest,
	type DiskLocation,
	GRANT_KEY_UNAVAILABLE,
	type GrantKeyring,
	type GrantKeyView,
	type HoldingsReport,
} from "./disk-holders.ts";
import {
	composeEnv,
	type EnvironmentResolution,
	environmentFields,
	environmentIdsOf,
	envLayersOf,
	MAX_SANDBOX_ENVIRONMENTS,
	protectedClashes,
	protectedWinners,
	resolveEnvironments,
	secretsVersionOf,
	shadowedOf,
	signingVersionOf,
} from "./environment-resolution.ts";
import { createCommandFollows } from "./follow.ts";
import { normaliseAllowedEmails, parseGitSigningKey } from "./git-signing.ts";
import { convertManifest, createGithubApp, type GithubApp, importAppKey } from "./github-app.ts";
import { openManifestState, startManifest } from "./github-manifest.ts";
import {
	createGithubRunners,
	IDLE_TICK_MS,
	kindView,
	newGithubRunnersId,
	RUNNER_LABEL,
	type RunnerPool,
	type StoredGithubRunners,
	WAITING_REASONS,
} from "./github-runners.ts";
import { createLiveFeed, type LiveRelay, type WatchVerdict, watchResponse, watchSandboxes } from "./live.ts";
import {
	type AskedMachine,
	copiedOn,
	copiedResources,
	diskLimitsOf,
	grownDisk,
	makesCustom,
	makesShape,
	memoryOf,
	recordedMachine,
	recordsMachine,
	requireMinMemory,
	restoreAsked,
	sandboxMachine,
} from "./machine.ts";
import type { MountsOptions, ResolvedBucketSource, StoredBlob } from "./mounts.ts";
import {
	backendMounts,
	createMounts,
	laterMountsAt,
	type MountHandlers,
	mountsAfter,
	pendingMounts,
	reportMountStatuses,
} from "./mounts-service.ts";
import { isPlaceholderName, personName } from "./names.ts";
import {
	delay,
	portNotRunningText,
	START_HOLD_MS,
	START_POLL_MS,
	sandboxNotRunning,
	sandboxUnresponsive,
} from "./not-running.ts";
import type { Outbound } from "./outbound.ts";
import { createPoolService, defaultPoolOf, type PoolRunners, poolOwnerOf } from "./pools.ts";
import { type SealedValue, type Sealer, sameSealedValue, sealedAt } from "./secrets.ts";
import { COPY_RETRY_MS, type CopyHost, copyTarget, keepingCopies, SNAPSHOT_COPIES } from "./snapshot-copies.ts";
import {
	type Collection,
	type ComputeStore,
	type DeletionJob,
	diskHolderId,
	type MemberWritten,
	type NewestCursor,
	type OOMPending,
	OPERATOR_POOLS,
	type ProvisionWork,
	type RunPeriod,
	type SandboxRuns,
	type SandboxRunsCursor,
	STICKY_PREFETCH_MS,
	type StoredAccount,
	type StoredApiKey,
	type StoredCommand,
	type StoredDeletion,
	type StoredDeparture,
	type StoredDeviceLogin,
	type StoredDiskHolder,
	type StoredEgressEntry,
	type StoredEnvironment,
	type StoredEnvironmentFile,
	type StoredEnvironmentGitSigning,
	type StoredEnvironmentVariable,
	type StoredEvacuation,
	type StoredEvacuationSandbox,
	type StoredEvent,
	type StoredHost,
	type StoredIdempotency,
	type StoredInvite,
	type StoredJoinToken,
	type StoredMember,
	type StoredOrganisationDeletion,
	type StoredPeak,
	type StoredPersonalToken,
	type StoredPool,
	type StoredProxy,
	type StoredSample,
	type StoredSandbox,
	type StoredSnapshot,
	type StoredStickyDisk,
	type StoredStickyDiskVersion,
	type StoredTelemetry,
	type StoredUsageClaim,
	type StoredUser,
	type StoredWebhook,
	SWEEP_SANDBOX_STATES,
	type SweepSandboxSummary,
	stickyDiskNameId,
	sweepSummaryOf,
	UNDELETED_SANDBOX_STATES,
	UniqueViolation,
	usageClaimId,
} from "./store.ts";
import { openAnswer, type StoredSecrets, sealedAnswer } from "./stored-secrets.ts";
import type { TelemetryExporter, TelemetryUsageSample } from "./telemetry.ts";
import { createTemplateService, DEFAULT_TEMPLATE_RESOURCES, templateBootImage } from "./templates.ts";
import {
	type BackendUsageReport,
	createUsageSeries,
	RAW_WINDOW_MS,
	type ReportedUsage,
	ROLLUP_MS,
	type Rollup,
	SPARKLINE_POINTS,
	USAGE_INTERVAL_MS,
} from "./usage-series.ts";
import {
	base64ToBytes,
	bytesToBase64,
	HOME,
	homeFor,
	paginate,
	parsePage,
	randomId,
	randomSecret,
	randomSlug,
	randomUserCode,
	resolvePath,
	sha256Hex,
} from "./util.ts";
import { deliveryView, newWebhookSecret, type WebhookDispatcher } from "./webhooks.ts";

type Sandbox = computeSchema.Sandbox;
type SandboxState = computeSchema.SandboxState;
type SandboxType = computeSchema.SandboxType;
type MemberRole = computeSchema.MemberRole;
type EventType = computeSchema.EventType;
type EventData = computeSchema.Event["data"];

/** Whether two lists of IDs are the same, in the same order. */
const sameIds = (a: readonly string[], b: readonly string[]) =>
	a.length === b.length && a.every((id, index) => id === b[index]);

/** `pendingProvision` without an environment's own set-up (its files and repositories). */
const pendingWithout = (
	sandbox: Pick<StoredSandbox, "pendingProvision">,
	environmentId: string,
): Pick<StoredSandbox, "pendingProvision"> => {
	const pending = (sandbox.pendingProvision ?? []).filter((work) => work.environmentId !== environmentId);
	return { pendingProvision: pending.length === 0 ? undefined : pending };
};

/** The set-up an environment a sandbox has just been given needs: its files, and its repositories. */
const workFor = (environment: StoredEnvironment): ProvisionWork[] => [
	...(environment.files.length > 0
		? [{ id: randomId("pw", 8), kind: "files" as const, environmentId: environment.id }]
		: []),
	...(environment.repos.length > 0
		? [{ id: randomId("pw", 8), kind: "repos" as const, environmentId: environment.id }]
		: []),
];

/** The secret file paths whose winning environment differs between two resolutions, and that one of `after` wins. */
const changedWinners = (before: EnvironmentResolution, after: EnvironmentResolution): string[] =>
	[...after.files.entries()]
		.filter(([path, winner]) => before.files.get(path)?.environment.id !== winner.environment.id)
		.map(([path]) => path);

/** The environments whose repositories a boot's set-up may clone once it runs, as the call read them. */
interface Provisioning {
	readonly environments: readonly StoredEnvironment[];
}

/** What decides a sandbox's egress besides its account's proxy settings. */
type EgressSubject = Pick<
	StoredSandbox,
	| "environmentId"
	| "environmentIds"
	| "placeholders"
	| "grants"
	| "egressRevision"
	| "env"
	| "secretsFloor"
	| "signingFloor"
>;

/** What an hour of running costs: a microVM by its vCPUs and memory, an isolate by its memory (its CPU is shared). */
export interface RateTable {
	/** ISO 4217. */
	readonly currency: string;
	readonly microvmPerVcpuHour: number;
	readonly microvmPerGbHour: number;
	readonly isolatePerGbHour: number;
}

/** A placeholder until real pricing exists: rough figures so the console has something to show. */
export const PLACEHOLDER_RATES: RateTable = {
	currency: "USD",
	microvmPerVcpuHour: 0.0075,
	microvmPerGbHour: 0.00125,
	isolatePerGbHour: 0.02,
};

/** What an hour of a sandbox of `type` with these resources costs at `rates`. */
export function hourlyRate(
	rates: RateTable,
	type: computeSchema.SandboxType,
	resources: { readonly vcpus: number; readonly memoryMb: number },
): number {
	const gb = resources.memoryMb / 1024;
	const rate =
		type === "isolate"
			? gb * rates.isolatePerGbHour
			: resources.vcpus * rates.microvmPerVcpuHour + gb * rates.microvmPerGbHour;
	return Math.round(rate * 1e6) / 1e6;
}

/** A microVM's memory may be this much per vCPU, at least and at most. */
export const MEMORY_MB_PER_VCPU = { min: 512, max: 8192 } as const;
/** A microVM's memory moves in steps of this. */
const MICROVM_MEMORY_STEP_MB = 512;
/** No host takes more vCPUs than this (Firecracker's limit). */
const MAX_VCPUS = 32;
/** No host takes a disk larger than this (`kantel-host`'s most for a custom shape). */
const MAX_DISK_GB = 4096;

/** Limits on every account, where the deployment sets any. */
export interface ComputeLimits {
	readonly concurrentSandboxes?: number;
	/** Reported only; not enforced yet. */
	readonly startsPerMinute?: number;
	readonly savedSnapshots?: number;
}

export interface ComputeServiceOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly dispatcher: WebhookDispatcher;
	readonly exporter: TelemetryExporter;
	/** What webhooks' and telemetry exports' URLs are checked with as they are saved: the guard they are sent through. */
	readonly outbound: Outbound;
	/** Webhooks' signing secrets, and exports' and upstreams' header values, as they are stored. */
	readonly secrets: StoredSecrets;
	readonly now: () => number;
	/** The control plane's public URL, for host join commands. Default the request's origin. */
	readonly publicUrl?: string;
	/** The API's base path, where its routes are served (`createComputeApi`'s `basePath`), for the URLs it mints. Default `/v1`. */
	readonly apiBasePath?: string;
	/** Default `selfhosted`. */
	readonly mode?: "selfhosted" | "hosted";
	/**
	 * The domain sandboxes' addresses are under (`<subdomain>.<domain>`, ports `<port>-<subdomain>.<domain>`), which the
	 * caller is told so the console names them as the deployment serves them. Absent, none is named.
	 */
	readonly sandboxDomain?: string;
	/** The join command shown with a host join token, with `{url}` and `{token}`. Default the npm package's. */
	readonly hostJoinCommand?: string;
	/**
	 * Account hosts (experimental): an account's people add hosts of its own (`/v1/hosts`), which only its
	 * sandboxes use. Off, those routes answer `not_supported`. Default off; the gateways turn it on with
	 * `KANTEL_ACCOUNT_HOSTS=experimental`, and only where sandboxes run on hosts.
	 */
	readonly accountHosts?: boolean;
	/**
	 * Read-only mounts, bundles, bucket sources, signed file URLs and archive extraction (experimental). Absent, off:
	 * their routes, and a create naming `mounts`, answer `not_supported`. The gateways turn it on with
	 * `KANTEL_MOUNTS=experimental`.
	 */
	readonly mounts?: MountsOptions;
	/**
	 * Templates (experimental, `templates.ts`): versioned microVM profiles and their snapshot cache (`/v1/templates`).
	 * Off, those routes and a create naming a template answer `not_supported`, as they do with a backend that has no
	 * templates. Default off; the gateways turn it on with `KANTEL_TEMPLATES=experimental`.
	 */
	readonly templates?: boolean;
	/** The console page where a person approves a device sign-in, with `{url}` for the public URL. */
	readonly deviceLoginUrl?: string;
	/** Default `PLACEHOLDER_RATES`. */
	readonly rates?: RateTable;
	readonly limits?: ComputeLimits;
	/**
	 * Whether a sign-in a person's access was given under (`PersonIdentity.session`) is still live. Absent, sign-ins are
	 * taken to last.
	 */
	readonly sessionLive?: (session: string) => Promise<boolean>;
	/**
	 * Whether a user (a person, or the person a key acts for) may use the deployment's shared hosts: have sandboxes
	 * placed on them, or use one already there. Without, only their accounts' own hosts (account hosts). Absent,
	 * everyone may. The hosted gateway keeps its stub, in the stack object's memory, to the deployment's organisation.
	 */
	readonly sharedHosts?: (userId: string) => Promise<boolean>;
	/**
	 * Removes a person from the deployment's sign-in once `deleteCaller` has removed them here: their user, the ways
	 * they sign in and their sessions, so they are signed out everywhere. Absent, only the compute plane's records go.
	 */
	readonly deletePerson?: (userId: string) => Promise<void>;
	/**
	 * Wakes the deployment at `at` to carry on account deletions (`carryOnDeletions`), where nothing else would: the hosted
	 * stack object sleeps between requests. Absent, the sweep carries them on (self-hosted sweeps on a timer).
	 */
	readonly wakeAt?: (at: number) => Promise<void> | void;
	/**
	 * Whether a person administers the deployment, whichever organisation a call names: `deleteCaller` refuses them, as
	 * the deployment needs its administrators. Absent, `superAdmin` on the call alone decides.
	 */
	readonly deploymentAdmin?: (userId: string) => Promise<boolean>;
	/**
	 * Seals protected variable values and secret files (`sealerFor`, over the deployment's `KANTEL_SECRETS_KEY`). Absent,
	 * they are refused (`not_supported`), and plain variables still work.
	 */
	readonly sealer?: Sealer;
	/**
	 * Image patching (experimental): Kantel's base image index (`base-status.ts`), which sandboxes' and snapshots' `base`,
	 * `restartSandboxOnLatest` and the admin's `listBaseImages` read. Absent, the feature is off: no `base` is answered
	 * and those routes answer `not_supported`. The gateways set it with `KANTEL_IMAGE_PATCHING=experimental`, and cache
	 * the index themselves.
	 */
	readonly baseImages?: BaseImages;
	/** Emails an invite made for an address, with a link that joins with its code. Absent, Kantel sends none. */
	readonly invites?: InviteMailing;
	/**
	 * Carries sandboxes' changes between gateways over one database (`live.ts`), so a console watching on one sees what
	 * another did. Absent, one process alone: its own changes only.
	 */
	readonly liveRelay?: LiveRelay;
	/**
	 * How long a call that needs a running sandbox (a command, a file) waits for one that is starting, before it answers
	 * `conflict` with `sandbox_starting`. Not counted against a command's own timeout. Default `START_HOLD_MS`, 60 s.
	 */
	readonly startHoldMs?: number;
	/**
	 * Expiry of automatic snapshots (`expireSnapshots`). Off by default: it relies on every gateway adopting a snapshot
	 * it makes a sandbox from (`adopt`), so a replicated install turns it on only once every gateway runs a version that
	 * does. On, the first pass waits `snapshotExpiryDelayMs` after the process starts, so the requests an older version's
	 * process still had in flight (a single instance being replaced) have ended.
	 */
	readonly snapshotExpiry?: boolean;
	/** How long after it starts a process first expires snapshots. Default `SNAPSHOT_EXPIRY_START_DELAY_MS`, 15 minutes. */
	readonly snapshotExpiryDelayMs?: number;
	/**
	 * How long a host may stay disconnected before it counts as lost (`markLostHosts`): its sandboxes move to `lost`, with
	 * a `sandbox.lost` event each, and its placements are fenced, so the host deletes them when it connects again. Counted
	 * from when it was last seen, and never from before this process started, so a gateway's restart alone loses nothing.
	 * Default `HOST_LOST_AFTER_MS`, 5 minutes; the gateways set it with `KANTEL_HOST_LOST_AFTER_MINUTES`.
	 */
	readonly hostLostAfterMs?: number;
	/** How often such a call reads a starting sandbox again, for a start another gateway carries out. Default 250 ms. */
	readonly startPollMs?: number;
	/**
	 * GitHub Actions runners (experimental, `github-runners.ts`): GitHub Apps whose `workflow_job` webhooks get ephemeral
	 * microVM runners (`/v1/github-runners`). Absent, off: their routes answer `not_supported`. The gateways turn it on
	 * with `KANTEL_GITHUB_RUNNERS=experimental`, and only where sandboxes run on hosts.
	 */
	readonly githubRunners?: GithubRunnersSettings;
	/**
	 * Sticky disks (experimental, docs/design/disk-store.md): an account's named, versioned disks, cloned into microVMs
	 * (`/v1/sticky-disks`, `stickyDisks` in a create). Absent, off: their routes and a create naming them answer
	 * `not_supported`, as they do with a backend that has none. The gateways turn it on with
	 * `KANTEL_STICKY_DISKS=experimental`.
	 */
	readonly stickyDisks?: boolean;
}

/** How the GitHub runner broker reaches GitHub (`ComputeServiceOptions.githubRunners`). */
export interface GithubRunnersSettings {
	/** Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	readonly log?: (message: string) => void;
	/** Makes the App's client; tests give a stand-in. Default `createGithubApp`. */
	readonly app?: (credentials: { readonly appId: number; readonly privateKey: string }) => GithubApp;
}

/** One invite to email: the same message as identity's `InviteMessage`, so its mailers send it as they are. */
export interface InviteMail {
	readonly to: string;
	/** The organisation's name. */
	readonly organisation: string;
	/** Who made the invite: their email, or their name without one. */
	readonly invitedBy: string;
	/** The console, opened on the join with the invite's code (`inviteLink`). */
	readonly link: string;
	readonly expiresAt: number;
}

/** How a deployment emails invites (`ComputeServiceOptions.invites`). */
export interface InviteMailing {
	send(mail: InviteMail): Promise<void>;
	/**
	 * Whether `email` can sign in to follow the link. An invite to an address that can't isn't emailed (its code is shown
	 * to pass on instead), since its link would lead nowhere. Without it, every address can (open sign-up).
	 */
	readonly canSignIn?: (email: string) => Promise<boolean>;
	/** The console's address, which the link opens. Default the address the invite was made at. */
	readonly consoleUrl?: string;
	/** A send that failed, for the log: the invite stands, and the console shows its code to pass on instead. */
	readonly onMailError?: (error: unknown, to: string) => void;
}

/**
 * The link in an invite's email: the console, which opens Join with the code. The code goes in the fragment, which a
 * browser never sends, so it stays out of every request log on the way.
 */
export function inviteLink(consoleUrl: string, code: string): string {
	return `${consoleUrl.replace(/\/+$/, "")}/organisation#join=${encodeURIComponent(code)}`;
}

/** A destination a protected value may go to, as the host's proxy is given it: every list present, empty for any. */
export interface ProtectedBinding {
	readonly host: string;
	readonly pathPrefixes: readonly string[];
	readonly methods: readonly string[];
}

/** One protected variable as a sandbox's host is given it: the sandbox's placeholder and the value it stands for. */
export interface ProtectedEntry {
	readonly placeholder: string;
	readonly name: string;
	readonly value: string;
	readonly bindings: readonly ProtectedBinding[];
}

/** A sandbox's protected values, the answer to its host's `secrets.fetch`. */
export interface ProtectedTable {
	readonly version: number;
	readonly entries: readonly ProtectedEntry[];
}

/** One request or connection a host's egress proxy reports for a sandbox: never a value nor a query string. */
export interface ReportedEgress {
	readonly at: number;
	readonly sandboxId: string;
	readonly method: string;
	readonly host: string;
	readonly port: number;
	readonly path?: string;
	readonly allowed: boolean;
	readonly reason?: string;
	readonly rule?: string;
	readonly code?: string;
	readonly swapped: readonly string[];
	readonly inspected: boolean;
	readonly status?: number;
	readonly bytesUp: number;
	readonly bytesDown: number;
}

/** What someone kept off the shared hosts is told about a sandbox on one. */
/** How often an upgrade under way says it is (`upgrading.heartbeatAt`). */
export const UPGRADE_HEARTBEAT_MS = 20_000;
/**
 * How long an upgrade may go without saying so before the sweep settles it with its backend. An ordinary boot's lease
 * (`booting.heartbeatAt`), which its gateway moves on as often, goes quiet after as long.
 */
export const UPGRADE_STALE_MS = 2 * 60_000;
/**
 * How long after its host reported a create whose answer was lost (made, or not) the sweep settles it
 * (`settleLostCreate`): time for a gateway still making it, which got the answer, to record it itself.
 */
export const CREATE_SETTLE_GRACE_MS = 30_000;
/** How long a command's end that needs a microVM waits for its owner to record it with its run again. */
export const RERUN_CLAIM_MS = 10 * 60_000;
/** What an upgrade whose outcome can't be told yet answers. */
export const UPGRADE_OUTCOME_UNKNOWN =
	"The sandbox's host didn't answer, so whether it is a microVM yet isn't known: it stays starting until Kantel " +
	"settles the upgrade with its host, and is then the microVM or the isolate it was";

/** What an upgrade is refused with where no backend upgrades isolates. */
export const UPGRADE_UNSUPPORTED =
	"This deployment's hosts don't upgrade isolates to microVMs; make a microVM and copy the files across";

/** What a move whose outcome can't be told yet answers. */
const MOVE_OUTCOME_UNKNOWN =
	"The move's outcome can't be told yet: a host it used doesn't answer. The sandbox stays moving until Kantel " +
	"settles the move with its hosts, and is then on its new host, running, or stopped where it was";

/** What a move is refused with where no backend moves sandboxes. */
const MOVE_UNSUPPORTED = "This deployment's hosts don't move sandboxes between them";

/** What an evacuation's move is refused with when its sandbox has left the host meanwhile: reconciled as moved. */
const MOVED_ELSEWHERE = "The sandbox has left the host being evacuated";
/** How many sandboxes a host's evacuation moves at once (docs/design/disk-store.md, "Draining a host"). */
const EVACUATION_MOVES = 2;
/** How long an evacuation's gateway holds it without saying so before another (the sweep) takes it on. */
export const EVACUATION_LEASE_MS = 60_000;
/** How often an evacuation's gateway says it still holds it. */
const EVACUATION_HEARTBEAT_MS = 15_000;
/** How long an evacuation's gateway waits before it looks at the host again, when no move of its has ended. */
const EVACUATION_TICK_MS = 2_000;
/** How many of a sandbox's moves may end with no answer (their gateway gone) before an evacuation gives it up. */
const EVACUATION_ATTEMPTS = 3;
/** The states a sandbox on a draining host is moved off from; one starting or stopping waits until it is in one. */
const EVACUABLE: ReadonlySet<computeSchema.SandboxState> = new Set(["running", "stopped", "paused"]);

/** What an upgrade into a snapshot whose pool can't be told is told to do instead (`poolOfSnapshot`). */
const UPGRADE_IN_POOL = "upgrade into a snapshot saved in the sandbox's pool";

export const SHARED_HOSTS_REFUSED =
	"This sandbox is on the deployment's shared hosts, which are for its own organisation; use a host of your own";

/** A sandbox whose making from another failed, with nothing left to make it from. */
export const NEVER_MADE =
	"This sandbox was never made from its source, and there's no snapshot left to make it from; fork or create it again";

/** A sandbox's reason once its host is revoked (`strandOn`). */
export const HOST_REVOKED_REASON = "Its host was revoked, so it can't be reached; delete it to write it off";

/**
 * Why a sandbox whose guest agent stopped answering is in `error`: the host's words (how long, whether it is out of
 * memory), and what to do, which a host's reason may already say.
 */
export function unresponsiveReason(reported: string | undefined): string {
	const said = reported?.trim().replace(/\.$/, "") ?? "";
	const why = said === "" ? "Its guest agent stopped answering" : said;
	return /\brecover\b/i.test(why) ? why : `${why}. Recover it: a restart that keeps its disk`;
}
/**
 * Why a running sandbox whose host ended its VM (`ComputeService.reportExit`) is in `error`: the host's words (its memory
 * guard stopped it, the kernel killed it at the host's memory limit, it crashed, the host restarted), and what to do. Its
 * disk is kept on its host, so a start boots it from there.
 */
export function hostExitReason(reported: string | undefined): string {
	const said = reported?.trim().replace(/\.$/, "").slice(0, 1000) ?? "";
	const why = said === "" ? "Its host stopped its VM" : `${said.charAt(0).toUpperCase()}${said.slice(1)}`;
	return `${why}. Start it again to boot it from its disk, which is kept`;
}
/** A host whose credential no running backend holds (an account's own, account hosts off) can't be revoked. */
export const HOST_NOT_REVOCABLE =
	"This host's credential is kept by a part of the deployment that is off (account hosts); turn it on to revoke the host";

/** What someone kept off the shared hosts is told when they rotate a key that isn't. */
export const SHARED_KEY_REFUSED =
	"This key may use the deployment's shared hosts, which you may not, so you can't take its secret; revoke it instead";

/**
 * What someone joining with an invite made for another email is told: both emails, so they can sign in as the one it
 * was made for. Whoever holds the code was given it, so naming the invited email tells them nothing new.
 */
export function inviteForSomeoneElse(invited: string, signedInAs: string | undefined): string {
	const as = signedInAs === undefined || signedInAs === "" ? "with no email" : `as ${normaliseEmail(signedInAs)}`;
	return `This invite is for ${normaliseEmail(invited)}, but you're signed in ${as}. Sign in as ${normaliseEmail(invited)} to join.`;
}

/** An invite's email as it is kept: trimmed and lower-cased, so it matches the email the person signs in with. */
function inviteEmail(email: string): string {
	const normalised = normaliseEmail(email);
	if (normalised.length > INVITE_EMAIL_MAX_LENGTH || !/^[^\s@]+@[^\s@]+$/.test(normalised)) {
		throw new KantelError("invalid", "The invite's email is not an email address");
	}
	return normalised;
}

export interface ComputeService {
	/** A handler for every compute route that signs the caller in, given the signed-in caller. */
	readonly handlers: RouteHandlers<SignedInComputeRoutes, Principal>;
	/** A handler for each route that takes no credential (`publicComputeRoutes`), given no caller. */
	readonly publicHandlers: RouteHandlers<PublicComputeRoutes, undefined>;
	/**
	 * Stops every running sandbox whose `stopsAt` has passed, and with templates on reconciles every template's snapshot
	 * cache (which notices hosts' runtimes changing). Single-flight: a call while one is under way waits for it rather
	 * than starting another. Waits by default for the stuck moves and upgrades this pass settles, which may take as long
	 * as a disk's copy. `wait` changes that: `stops` waits for every stop a sweep here began instead, an earlier pass's
	 * too (for a Durable Object alarm that drains webhooks right after), and `scan` for neither, both going on in the
	 * background.
	 */
	sweep(options?: { readonly wait?: "stops" | "scan" }): Promise<void>;
	/**
	 * When the next sweep has work due (an auto-stop, an idle stop, a stale boot/move/upgrade/stop lease, an owed delete
	 * or a running evacuation's lease), or undefined with none: for a deployment that wakes for it (`wakeAt`).
	 */
	nextSweepAt(): Promise<number | undefined>;
	/**
	 * Answers a GitHub App's webhook for a runner integration (`POST /v1/github-runners/{id}/webhook`, no sign-in: its
	 * signature is the check). `not_supported` while GitHub runners are off.
	 */
	githubWebhook(integrationId: string, request: Request): Promise<Response>;
	/**
	 * One pass of the GitHub runner broker over every integration: runners made for queued jobs, booted ones registered,
	 * ended ones deleted. Answers when the next is due (undefined with none, or while it is off): for a deployment that
	 * wakes for it (`wakeAt`).
	 */
	tickGithubRunners(): Promise<number | undefined>;
	/**
	 * Carries on every deletion, a person's account or an organisation, and every member's removal, whose pass is due,
	 * waiting for each, and answers when the next is due (undefined with none): for a deployment that wakes for them
	 * (`wakeAt`).
	 */
	carryOnDeletions(): Promise<number | undefined>;
	/**
	 * Counts a use of a sandbox toward its idle stop (`idleStopMinutes`): a relayed port stream opened or carrying bytes
	 * (SSH, the desktop or browser, a hosted port's request or WebSocket). Cheap enough for every frame: it is kept in
	 * memory, and written as the sandbox's `lastActiveAt` at most once each `ACTIVITY_WRITE_MS` (the sweep writes what
	 * was held). Calls that need a running sandbox (commands, files, ports) count by themselves.
	 */
	noteActivity(sandboxId: string): void;
	/**
	 * What a request to a hosted port of a sandbox that isn't running is told, in words: that it is stopped (or paused,
	 * starting, in error) and why, and how it is resumed. Undefined while it runs, or when it is gone. Nothing resumes it:
	 * Kantel never resumes a sandbox for a call, as for a command (`not-running.ts`).
	 */
	portNotRunning(sandboxId: string): Promise<string | undefined>;
	/**
	 * Makes `digest` a template base channel's current one (the image patching pipeline's call, as the super-admin's
	 * `POST /v1/template-bases` is), and rebuilds the templates following it in the background. `not_supported` while
	 * templates are off.
	 */
	publishTemplateBase(input: computeSchema.PublishTemplateBaseBody): Promise<computeSchema.TemplateBaseChannel>;
	/**
	 * Whether `grantee` (`encodeGrantee`) may still open `sandboxId`'s access: the key unrevoked and unexpired, or the
	 * person's sign-in live, and either still able to see the sandbox with the `access` scope. A relay asks while access
	 * it carries lasts. No grantee named: true.
	 */
	stillAllowed(grantee: string | undefined, sandboxId: string): Promise<boolean>;
	/**
	 * The running sandboxes' readings since the last call, for the metrics export: what their hosts reported
	 * (`recordUsage`), and for a host that doesn't report, one read now by running a command in the sandbox.
	 */
	sampleUsage(): Promise<TelemetryUsageSample[]>;
	/**
	 * Takes a host's usage tick (`HostUsageReport` in @kantel/hosts): its own readings and its sandboxes', kept in
	 * memory for an hour as they came and as 5-minute means, a sandbox's in its record. Readings for a sandbox not on
	 * `hostId` are dropped. A host's ticks are taken in the order they came. `shared`: another gateway replica, the one
	 * holding the host's connection, passed it on; that one exports it to telemetry, so this one doesn't. A numbered tick
	 * (`seq` and `run`) taken already, as one sent again after a reconnect is, resolves without being taken twice. It
	 * resolves once the tick is in its series: what the host's link acknowledges (`usage.ack`).
	 */
	recordUsage(hostId: string, report: ReportedUsage, how?: { readonly shared?: boolean }): Promise<void>;
	/**
	 * A sandbox's protected values, opened, for the host that asked over its link (`secrets.fetch`): `undefined` unless
	 * the sandbox's recorded host is `hostId`, so a host learns only its own sandboxes' values. `unavailable` when a value
	 * doesn't open.
	 */
	protectedTable(hostId: string, sandboxId: string): Promise<ProtectedTable | undefined>;
	/**
	 * A sandbox's env as it is now, for the host that asked over its link (`env.fetch`), which applies a `sandbox.env`
	 * from it: `undefined` unless the sandbox's recorded host is `hostId`.
	 */
	sandboxEnv(hostId: string, sandboxId: string): Promise<{ env: { [name: string]: string } } | undefined>;
	/**
	 * A sandbox's host-side Git signing key, opened, for the host that asked over its link (`signing.fetch`): `undefined`
	 * unless the sandbox is placed on `hostId`. Never persisted on the host or shown to sandboxes.
	 */
	signingKey(hostId: string, sandboxId: string): Promise<ResolvedSigningKey | undefined>;
	/**
	 * Keeps what a host's egress proxy reported, in each sandbox's log (the newest `MAX_EGRESS_ENTRIES`). Records for a
	 * sandbox not on `hostId` are dropped, and a path's query string is never kept.
	 */
	recordEgress(hostId: string, records: readonly ReportedEgress[]): Promise<void>;
	/**
	 * Records host-side Git signing audit events (`sandbox.git_signed` / `sandbox.git_sign_refused`) reported by a host
	 * for sandboxes placed on `hostId`.
	 */
	recordSigning(hostId: string, records: readonly ReportedSigning[]): Promise<void>;
	/**
	 * Fills in the bases a host says its sandboxes' disks and its snapshots are on (image patching, experimental: its
	 * hello, its events and its snapshot list), so what was made before the host versioned its images shows its base
	 * without another boot. Only a sandbox on `hostId`, or a snapshot whose ref is that host's. A sandbox's report is
	 * ordered by its `baseAt`, the time the host put it on that base: it fills a missing base, and replaces one only when
	 * later than the time recorded (a rebase boot whose answer was lost), so one read before a boot never undoes it. A
	 * snapshot's base never changes, so only a missing one is filled. Only a base that looks like one (a host images
	 * version or a digest).
	 */
	recordBases(hostId: string, reports: BaseReports): Promise<void>;
	/**
	 * Updates the sizes of a host's snapshots to the space they take on its disk now, as it measures them (`snapshot.list`
	 * with `HOST_FEATURES.snapshotSizes`): only a snapshot whose ref is that host's, and only where the size changed.
	 * Where the host says what is each snapshot's own (`uniqueBytes`) and which files several share (`shared`), each
	 * shared file counts once, for the holder this plane's records say keeps it (`attributeSnapshotBytes`). Every record
	 * of the same bytes (a save shares its source's ref) gets the same size.
	 */
	recordSnapshotSizes(
		hostId: string,
		sizes: readonly SnapshotSizeReport[],
		shared?: readonly SharedSnapshotBytes[],
	): Promise<void>;
	/**
	 * A bundle's tar, for the host that asked (`GET /v1/hosts/bundles/{digest}`): `undefined` unless `sandboxId` is on
	 * `hostId` (or still starting, so being placed there) and mounts `digest`. Mounts off: always `undefined`.
	 */
	bundleForHost(hostId: string, sandboxId: string, digest: string): Promise<StoredBlob | undefined>;
	/**
	 * A bucket source with its credentials opened, for the host that asked over its link (`bucket.fetch`): `undefined`
	 * unless `sandboxId` is on `hostId` (or still starting) and mounts `bucketSourceId`. `unavailable` when its
	 * credentials don't open. Mounts off: always `undefined`.
	 */
	bucketSourceForHost(
		hostId: string,
		sandboxId: string,
		bucketSourceId: string,
	): Promise<ResolvedBucketSource | undefined>;
	/**
	 * A host's word on whether a running microVM's guest agent answers (`HOST_FEATURES.guestHealth`), from its events and
	 * its hello: `health` `unresponsive`, with the host's `reason`, marks a `running` sandbox on `hostId` so, which
	 * refuses its commands and files at once (they would hang); anything else, once its agent answers again, makes it `ok`.
	 * `healthAt` is the host's clock when it set the health: a report no later than the last taken is dropped. Dropped for
	 * a sandbox on another host or in any other state (one being recovered, stopped or started is that call's).
	 */
	reportHealth(
		hostId: string,
		sandboxId: string,
		health: string | undefined,
		reason: string | undefined,
		healthAt?: number,
	): Promise<void>;
	/**
	 * A host's word that a microVM it ran ended without Kantel asking (its memory guard stopped it, the kernel killed it
	 * at the host's memory limit, it crashed, or the host restarted under it): a `running` sandbox on `hostId` moves to
	 * `error` with the host's `error` as its reason (`hostExitReason`) and its ports cleared, its commands end, and it
	 * emits `sandbox.error`. Dropped for a sandbox on another host or in any other state: a stop, start, recovery or
	 * delete under way owns its outcome. `healthAt` is the host's last health stamp for the machine that ended (its clock,
	 * from that machine's start on): one earlier than the stamp the sandbox's run was booted with (`machineAt`, the same
	 * host's clock) is an earlier machine's exit, reported late, and dropped, as is one without a stamp for a run that
	 * has one.
	 */
	reportExit(hostId: string, sandboxId: string, error: string | undefined, healthAt?: number): Promise<void>;
	/**
	 * A host's capacity report's holdings (`HostCapacity.stickyDisks` and `HostCapacity.holdings`) and fetches
	 * (`HostCapacity.fetches`), received at `at`: its copies in the catalogue (`StoredDiskHolder`), held and being
	 * fetched, are made what it reports (`DiskHolders.recordHoldings`). Nothing of sticky disks with them off, nor of
	 * templates' root filesystems with templates off.
	 */
	recordHoldings(hostId: string, at: number, report: HoldingsReport): Promise<void>;
	/**
	 * A host's `disk.locate`: the version's block map digest, the online hosts in the asker's pool holding it with their
	 * mesh addresses, and a grant to fetch it from them (docs/design/disk-store.md, 2c). `not_found` for a version the
	 * catalogue doesn't have or the host may not have; `not_supported` with its kind off (sticky disks, templates) or no
	 * grant key.
	 */
	locateDisk(hostId: string, request: DiskLocateRequest): Promise<DiskLocation>;
	/**
	 * A grant for host `to` to fetch a version of an object of `accountId`'s from the hosts `from`, whose holders the
	 * host registry knows rather than the catalogue: a move's export (kind `sandbox`), and its memory (`sandbox-memory`).
	 * `not_supported` with no grant key.
	 */
	grantFetch(grant: {
		readonly kind: "sandbox" | "sandbox-memory";
		readonly objectId: string;
		readonly version: string;
		readonly accountId: string;
		readonly from: readonly string[];
		readonly to: string;
	}): Promise<string>;
	/**
	 * The control plane's grant key's public key (base64url), for hosts' welcomes, made on first use; undefined with no
	 * secrets key over a persistent store.
	 */
	grantPublicKey(): Promise<string | undefined>;
	/**
	 * Every grant key hosts accept grants from now, for their welcomes (`HostWelcome.grantKeys`): the one that signs first,
	 * then one a rotation published (with when it signs), then those rotated out, each until it stops being accepted.
	 * Undefined as for `grantPublicKey`.
	 */
	grantKeys(): Promise<readonly GrantKeyView[] | undefined>;
	/**
	 * A host connected to this gateway, or its connection here ended: each of its sandboxes that isn't deleted is
	 * published to the live feed as it is (its state unchanged), so an open console reads it again and shows whether it can
	 * be reached (`hostReachable`). Nothing is written.
	 */
	reportHostConnection(hostId: string, connected: boolean): Promise<void>;
	/**
	 * What was due on one host's sandboxes while it was away, done now it is back rather than at the next `sweep`: stops
	 * past their time, egress and signing changes that didn't reach it, and starts whose gateway went. It reads that
	 * host's sandboxes alone.
	 */
	sweepHost(hostId: string): Promise<void>;
	/**
	 * A lost host's fenced sandbox is about to be deleted on it, as the host connects again: it is moved to `lost`, with
	 * its `sandbox.lost` event, if the loss pass that fenced it stopped before it did (`hostLostAfterMs`); one lost whose
	 * event isn't stored yet has it stored. `attempt` is the create attempt its placement was admitted for: one whose
	 * record names no host is lost only at that attempt. Resolves whether the host may delete it now: true once it is lost
	 * with its loss finished (`finishLoss`), deleted or being deleted, or the copy isn't its record's (another host's, or
	 * an earlier attempt's); false while a move or upgrade under way defers its loss, when the host keeps it, fenced, to
	 * be asked again. Throws when it can't be recorded, so the host keeps it until it is.
	 */
	reportSandboxLost(hostId: string, sandboxId: string, attempt?: number): Promise<boolean>;
	/**
	 * Whether a pool has sync on (`Pool.sync`): its hosts that run the mesh peer with each other. False for a pool that
	 * has gone.
	 */
	poolSync(poolId: string): Promise<boolean>;
	/** A pool's placement settings (`Pool.vcpusPerCpu`, `Pool.placement`): undefined for a pool that has gone. */
	poolPlacement(poolId: string): Promise<{ readonly vcpusPerCpu?: number; readonly balanced?: boolean } | undefined>;
	/**
	 * A host's later word on a sandbox's mounts (a `sandbox.mounts` event): each status replaces the one at its path.
	 * Dropped unless the sandbox is on `hostId`, or is starting (its boot's host not recorded yet: the caller checks that
	 * `hostId` holds its placement); a path the sandbox doesn't mount is ignored. `mountsAt` is when the host set them:
	 * one set no later than the record's is dropped (`reportMountStatuses`).
	 */
	reportMounts(
		hostId: string,
		sandboxId: string,
		mounts: readonly BackendMountStatus[],
		mountsAt?: number,
	): Promise<void>;
	/**
	 * Answers a signed file URL (`GET` or `PUT /v1/file-urls/{token}`), which takes no credential: the token is the
	 * grant. Streams the file out, or the request's body in.
	 */
	serveFileUrl(token: string, request: Request): Promise<Response>;
	/** Resolves once every lifecycle operation and detached command started so far has ended. */
	idle(): Promise<void>;
	/** Kills the detached commands and waits for the work under way. */
	close(): Promise<void>;
}

/** What a mounts route answers with mounts off. */
async function mountsOff(): Promise<never> {
	throw new KantelError("not_supported", MOUNTS_OFF);
}

/** Refuses a write into one of the sandbox's mounts, which are read-only. */
/** Why a sandbox's files aren't written in parts. */
function partsUnsupported(sandbox: StoredSandbox): KantelError {
	return new KantelError(
		"not_supported",
		sandbox.type === "isolate"
			? "An isolate's files aren't written in parts: write each with a file write, or upgrade it to a microVM"
			: "This deployment's sandboxes can't take files in parts",
	);
}

/** Passes at most `limit` bytes on, failing the stream (`invalid`) past them. */
function atMost(limit: number): TransformStream<Uint8Array, Uint8Array> {
	let seen = 0;
	return new TransformStream({
		transform(chunk, controller) {
			seen += chunk.byteLength;
			if (seen > limit) {
				controller.error(
					new KantelError(
						"invalid",
						`A part is at most ${computeSchema.MAX_FILE_PART_BYTES} bytes, and a file written in parts at most ${computeSchema.MAX_FILE_PARTS_BYTES}`,
					),
				);
				return;
			}
			controller.enqueue(chunk);
		},
	});
}

function refuseInMount(sandbox: StoredSandbox, path: string): void {
	const mount = mountCovering(sandbox.mounts, path);
	if (mount !== undefined) throw new KantelError("conflict", `${path} is in the read-only mount at ${mount.path}`);
}

const MOUNTS_OFF_HANDLERS: MountHandlers = {
	refreshSandboxMounts: mountsOff,
	createUploadUrl: mountsOff,
	createDownloadUrl: mountsOff,
	extractArchive: mountsOff,
	uploadBundle: mountsOff,
	listBundles: mountsOff,
	getBundle: mountsOff,
	deleteBundle: mountsOff,
	createBucketSource: mountsOff,
	listBucketSources: mountsOff,
	getBucketSource: mountsOff,
	setBucketSourceCredentials: mountsOff,
	deleteBucketSource: mountsOff,
};

/** A port's URL as a sandbox's record keeps it: without its token, which only the answer to exposing it shows. */
function withoutPortToken(url: string): string {
	const parsed = new URL(url);
	if (!parsed.searchParams.has("_token")) return url;
	parsed.searchParams.delete("_token");
	return parsed.toString();
}

/** The largest file the files routes read or write. */
/**
 * The join command shown with a host join token: the host installer from Kantel's latest GitHub Release
 * (`apps/host/install.sh`), which downloads kantel-host, checks its SHA-256 and runs its `install`. It pastes into
 * bash, zsh and fish alike.
 */
export const DEFAULT_HOST_JOIN_COMMAND =
	"curl -fsSL https://github.com/lleverage-ai/kantel/releases/latest/download/install.sh | sudo sh -s -- --url {url} --token {token}";
/**
 * An account deletion's last pass comes this long after its first: long enough for any write already under way when
 * the account closed (a request in flight, a host registering) to have landed, so that pass clears it.
 */
const DELETION_LAST_PASS_MS = 10 * 60_000;
/**
 * How long a deletion waits for its account's hosts to finish removing its template caches before revoking them all
 * the same: long enough for a host that is away for a while to come back, not so long a host gone for good holds the
 * deletion up for ever.
 */
const DELETION_HOST_WAIT_MS = 24 * 60 * 60_000;
/** How long one gateway carries on a deletion before another may (should it have died). */
const DELETION_LEASE_MS = 5 * 60_000;
/** A failed pass is tried again after this, doubling to at most `DELETION_RETRY_MAX_MS`. */
const DELETION_RETRY_MS = 30_000;
const DELETION_RETRY_MAX_MS = 15 * 60_000;
/**
 * A member's removal is taken up by the sweep this long after a gateway last took it, if it isn't finished: longer than
 * any pass takes, so another gateway's is never cut across.
 */
const DEPARTURE_RETRY_MS = 60_000;
/** Keeps a deletion's pass its gateway's as it goes on; throws once another gateway has taken it over. */
type HoldDeletion = () => Promise<void>;
/** What an owner is told who deletes an organisation with something left that only its people may let go. */
const ORGANISATION_NOT_EMPTY = "Delete the organisation's sandboxes, saved snapshots and bundles first";
/** How long deleting an organisation holds its call for the first pass; one that takes longer goes on after the answer. */
const DELETION_ANSWER_MS = 10_000;
/** How many of an account's records of a kind that grows without end (its events, say) its deletion reads at a time. */
const DELETION_PAGE = 100;

/** The console's page where a person approves a device sign-in. */
export const DEFAULT_DEVICE_LOGIN_URL = "{url}/device";
/** How long a device sign-in waits for a person, and how often its device may poll. */
export const DEVICE_LOGIN_TTL_MS = 15 * 60_000;
export const DEVICE_LOGIN_INTERVAL_SECONDS = 2;
/** A device sign-in's key works this long unless its approver says otherwise. */
export const DEVICE_LOGIN_KEY_DAYS = 90;
/** At most this many device sign-ins wait at once, as their start takes no credential. */
export const MAX_PENDING_DEVICE_LOGINS = 1000;

export const MAX_FILE_BYTES = 1024 * 1024;
/** A command's default time limit. */
export const DEFAULT_TIMEOUT_MS = 30_000;
/** How long after its start a detached command its backend doesn't know is taken as lost, not as not yet started. */
const LOST_COMMAND_MS = 60_000;
/** How long after a boot let go of a sandbox's memory the sweep looks for its commands from before (`killDroppedOf`). */
const DROPPED_SWEEP_MS = 60 * 60_000;
/** How often a foreground call whose follow can't say asks for its command's end: from the first to the second. */
const EXEC_FOLLOW_MIN_MS = 1_000;
const EXEC_FOLLOW_MAX_MS = 30_000;
/** How many sandboxes' running time is read at once for an account's usage. */
const ACCOUNT_USAGE_PAGE = 1_000;
/** The longest a command's failed call waits for its sandbox's stop to settle before its failure is recorded. */
const STOP_SETTLE_MS = 120_000;
/** The longest a stop or delete waits to bring in the ends of a sandbox's detached commands no gateway here follows. */
const RECONCILE_MS = 5_000;
/** How many of each base image's versions the admin list answers, newest first. */
export const BASE_IMAGE_VERSIONS_LISTED = 10;
/** The routes whose answers carry a sandbox's or snapshot's `base`, which read the base image index first. */
const BASE_ROUTES = [
	"listSandboxes",
	"createSandbox",
	"getSandbox",
	"updateSandbox",
	"startSandbox",
	"stopSandbox",
	"resumeSandbox",
	"forkSandbox",
	"recoverSandbox",
	"restartSandboxOnLatest",
	"deleteSandbox",
	"listSnapshots",
	"takeSnapshot",
	"saveSnapshot",
	"getSnapshot",
] as const satisfies readonly (keyof SignedInComputeRoutes)[];
/** How long an automatic snapshot is kept. */
export const AUTOMATIC_SNAPSHOT_TTL_MS = 7 * 24 * 3_600_000;
/** How often the sweep looks for automatic snapshots past their `expiresAt` to delete (`expireSnapshots`). */
export const SNAPSHOT_EXPIRY_EVERY_MS = 10 * 60_000;
/** How often the sweep counts every saved snapshot's copies, and asks for those missing (`keepEverySnapshotsCopies`). */
export const SNAPSHOT_COPIES_EVERY_MS = 5 * 60_000;
/**
 * How long after it starts a process first expires snapshots (`snapshotExpiry`): longer than any create or fork an older
 * version's process, replaced by this one, could still have had in flight.
 */
export const SNAPSHOT_EXPIRY_START_DELAY_MS = 15 * 60_000;
/** How long a host may stay disconnected before it counts as lost, by default (`hostLostAfterMs`). */
export const HOST_LOST_AFTER_MS = 5 * 60_000;
/** How often a gateway's sweep looks for hosts past that deadline, at most. */
const HOST_LOST_CHECK_MS = 5_000;
/**
 * How often a gateway's sweep settles every sandbox loss begun and not finished (`StoredSandbox.losing`, `lostEvent`),
 * at most (or each deadline, when that is shorter): those a pass, a host's return or a delete didn't finish.
 */
const LOSS_RECOVERY_MS = 60_000;
/** The deployment setting for `hostLostAfterMs`, in minutes. */
export const HOST_LOST_AFTER_SETTING = "KANTEL_HOST_LOST_AFTER_MINUTES";

/**
 * KANTEL_HOST_LOST_AFTER_MINUTES: how long a host may stay disconnected before it counts as lost (`hostLostAfterMs`),
 * in minutes, at least 1 (fractions allowed); unset or empty, 5. Answers milliseconds. Anything else is refused, so a
 * typo stops the gateway rather than losing hosts early or never.
 */
export function hostLostAfterSetting(raw: string | undefined): number {
	const value = raw?.trim() ?? "";
	if (value === "") return HOST_LOST_AFTER_MS;
	const minutes = Number(value);
	if (!/^\d+(\.\d+)?$/.test(value) || !Number.isFinite(minutes) || minutes < 1) {
		throw new KantelError("invalid", `${HOST_LOST_AFTER_SETTING} is a number of minutes, at least 1`);
	}
	return Math.round(minutes * 60_000);
}
/** How long a process holds an expiry's mark (`markExpiring`) before another may take it over. */
export const RETIRE_LEASE_MS = 10 * 60_000;
/**
 * How long a save may stay `creating` while its host's limit admits it (`admitSave`, a few reads) before the sweep
 * takes it back as one whose gateway died, releasing its bytes (`withdrawSave`).
 */
export const SAVE_ADMISSION_LEASE_MS = 10 * 60_000;
/** The usage readings kept per sandbox: a day of 5-minute means. */
export const MAX_SAMPLES = 288;
/** The hourly means kept per sandbox before its day of 5-minute ones (`keptSamples`): six more days, a week in all. */
export const HOURLY_SAMPLES = 144;
/** How far apart readings are taken by running a command in a sandbox, for a host that doesn't send its own. */
export const FALLBACK_INTERVAL_MS = 60_000;
/** How often a read may run that command at most, per sandbox. */
export const FALLBACK_READ_GAP_MS = 15_000;
/** How often a host's tick also closes the 5-minute means of sandboxes that stopped reporting. */
const SETTLE_EVERY_MS = 60_000;
/** How far ahead of the control plane's a host's clock may be before its ticks are stamped on arrival instead. */
const MAX_CLOCK_SKEW_MS = 30_000;
/** The most numbered ticks held for a host while they can't be taken: its own backlog's bound (kantel-host's). */
export const MAX_HELD_USAGE = 120;
const HOUR_MS = 3_600_000;
/** The runs of a host's sampler whose taken ticks are kept (`takenSeq`): a restart or two, and a late tick of the last. */
const MAX_RUNS_KEPT = 4;
/** Expired usage claims removed at once, and the pause between batches (`sweepUsageClaims`). */
const CLAIM_SWEEP_BATCH = 50;
const CLAIM_SWEEP_PAUSE_MS = 50;

/** A tick from a host with acknowledged ticks (`usage-acks`): its `seq` and `run` both there. */
type NumberedUsage = ReportedUsage & { readonly seq: number; readonly run: string };

/**
 * A numbered tick on its way in. `shared`: another replica passed it on. `exported`: whether this replica exports it,
 * once its claim (`claimUsage`) is settled; kept while it is held, so trying it again doesn't claim it again.
 */
interface HeldUsage {
	readonly report: NumberedUsage;
	readonly shared: boolean;
	exported?: boolean;
}
/** A host is reporting while its last tick came within this, or 3 of its intervals if longer. */
const REPORTING_WITHIN_MS = 15_000;
/** How far back the metrics export reaches for a sandbox it hasn't exported before. */
const EXPORT_LOOKBACK_MS = 5 * 60_000;

/**
 * The mean CPU and memory over `[from, to)` of a sandbox's kept samples, each weighted by how much of the span it
 * covers. A 5-minute mean (one with `readings`, what hosts' ticks are kept as) covers its 5 minutes, the one under way
 * included; a single reading (kept before ticks, a minute apart) counts for a minute when it falls in the span, wherever
 * it was taken. A response interval that isn't on a 5-minute boundary so gets the means it overlaps.
 */
export function spanMean(
	samples: readonly StoredSample[],
	from: number,
	to: number,
): {
	cpu: number;
	memoryMb: number;
	measured: boolean;
	cpuMax?: number;
	memoryMbMax?: number;
	diskMb?: number;
	io?: number;
} {
	let weight = 0;
	let cpu = 0;
	let memoryMb = 0;
	let cpuMax = 0;
	let memoryMbMax = 0;
	const disk = { weight: 0, sum: 0 };
	const io = { weight: 0, sum: 0 };
	for (const sample of samples) {
		const readings = sample.readings ?? 1;
		const covered =
			sample.readings !== undefined
				? Math.min(to, sample.at + (sample.spanMs ?? ROLLUP_MS)) - Math.max(from, sample.at)
				: sample.at >= from && sample.at < to
					? FALLBACK_INTERVAL_MS
					: 0;
		if (covered <= 0) continue;
		weight += covered;
		cpu += covered * sample.cpu;
		memoryMb += covered * sample.memoryMb;
		// The highest of any mean the span touches: a peak isn't spread over its neighbours.
		cpuMax = Math.max(cpuMax, sample.cpuMax ?? sample.cpu);
		memoryMbMax = Math.max(memoryMbMax, sample.memoryMbMax ?? sample.memoryMb);
		// Disk and IO count for the share of its readings that had them.
		if (sample.diskMb !== undefined) {
			const share = covered * (diskReadings(sample) / readings);
			disk.weight += share;
			disk.sum += share * sample.diskMb;
		}
		if (sample.io !== undefined) {
			const share = covered * (ioReadings(sample) / readings);
			io.weight += share;
			io.sum += share * sample.io;
		}
	}
	if (weight === 0) return { cpu: 0, memoryMb: 0, measured: false };
	return {
		cpu: cpu / weight,
		memoryMb: memoryMb / weight,
		measured: true,
		cpuMax,
		memoryMbMax,
		...(disk.weight === 0 ? {} : { diskMb: disk.sum / disk.weight }),
		...(io.weight === 0 ? {} : { io: io.sum / io.weight }),
	};
}

/**
 * A sandbox's samples with a new 5-minute mean in its place (`keepRollup`), at most a day of 5-minute means: older ones
 * are folded into hourly means, each the mean of the 5-minute means of one clock hour weighted by their readings and
 * covering from its first to the end of its last (`spanMs`), at most `HOURLY_SAMPLES` of them. Oldest first.
 */
export function keptSamples(samples: readonly StoredSample[]): StoredSample[] {
	const folded = samples.filter((sample) => sample.spanMs !== undefined);
	const fine = samples.filter((sample) => sample.spanMs === undefined);
	if (fine.length <= MAX_SAMPLES) return [...samples];
	const hourly = [...folded];
	for (const sample of fine.slice(0, fine.length - MAX_SAMPLES)) {
		const last = hourly[hourly.length - 1];
		const end = sample.at + (sample.readings === undefined ? FALLBACK_INTERVAL_MS : ROLLUP_MS);
		if (last !== undefined && Math.floor(last.at / HOUR_MS) === Math.floor(sample.at / HOUR_MS)) {
			hourly[hourly.length - 1] = foldSample(last, sample, end);
		} else {
			hourly.push({ ...sample, readings: sample.readings ?? 1, spanMs: end - sample.at });
		}
	}
	return [...hourly.slice(-HOURLY_SAMPLES), ...fine.slice(-MAX_SAMPLES)];
}

/** Of a sample's readings, those with a disk figure: all of them unless it says (`diskReadings`), none without one. */
const diskReadings = (sample: StoredSample): number =>
	sample.diskMb === undefined ? 0 : (sample.diskReadings ?? sample.readings ?? 1);
/** Of a sample's readings, those with IO pressure, likewise. */
const ioReadings = (sample: StoredSample): number =>
	sample.io === undefined ? 0 : (sample.ioReadings ?? sample.readings ?? 1);

/**
 * An hourly mean with one more 5-minute mean (or reading) in it, to `end`. CPU and memory are weighted by all their
 * readings; disk and IO only by those that had them, so a gap between two figures doesn't dilute either.
 */
function foldSample(into: StoredSample, sample: StoredSample, end: number): StoredSample {
	const a = into.readings ?? 1;
	const b = sample.readings ?? 1;
	const readings = a + b;
	const fold = (x: number | undefined, wx: number, y: number | undefined, wy: number) =>
		x === undefined || wx === 0 ? y : y === undefined || wy === 0 ? x : (x * wx + y * wy) / (wx + wy);
	const disks = diskReadings(into) + diskReadings(sample);
	const ios = ioReadings(into) + ioReadings(sample);
	const diskMb = fold(into.diskMb, diskReadings(into), sample.diskMb, diskReadings(sample));
	const io = fold(into.io, ioReadings(into), sample.io, ioReadings(sample));
	return {
		at: into.at,
		cpu: (into.cpu * a + sample.cpu * b) / readings,
		memoryMb: (into.memoryMb * a + sample.memoryMb * b) / readings,
		cpuMax: Math.max(into.cpuMax ?? into.cpu, sample.cpuMax ?? sample.cpu),
		memoryMbMax: Math.max(into.memoryMbMax ?? into.memoryMb, sample.memoryMbMax ?? sample.memoryMb),
		readings,
		spanMs: Math.max(into.at + (into.spanMs ?? ROLLUP_MS), end) - into.at,
		...(diskMb === undefined ? {} : { diskMb, ...(disks === readings ? {} : { diskReadings: disks }) }),
		...(io === undefined ? {} : { io, ...(ios === readings ? {} : { ioReadings: ios }) }),
	};
}
const MIB = 1024 * 1024;
/** The egress log entries kept per sandbox, newest first. */
export const MAX_EGRESS_ENTRIES = 1000;
/** How long a deleted sandbox's egress log stays readable before background pruning removes it. */
const DELETED_EGRESS_RETENTION_MS = 24 * 3_600_000;
/** Egress pruning batch size and max batches per sweep so historical backlogs drain without spiking DO CPU. */
const EGRESS_PRUNE_BATCH = 500;
const EGRESS_PRUNE_BATCHES_PER_SWEEP = 4;
const EGRESS_PRUNE_PAUSE_MS = 25;
/** How many of a placeholder's characters the API shows: `kph_` and 4 more, to tell it apart, never to use it. */
export const PLACEHOLDER_PREFIX_CHARS = 8;
/** An environment's limits: its variables, its secret files, and their bytes in all (one record must hold them). */
export const MAX_ENVIRONMENT_VARIABLES = 200;
export const MAX_ENVIRONMENT_FILES = 20;
export const MAX_ENVIRONMENT_FILE_BYTES = 1024 * 1024;
/** How long a repository's clone may take when a sandbox starts. */
const CLONE_TIMEOUT_MS = 10 * 60_000;

/** How many times a boot sends egress changed while it started (or tries again), before it is stopped instead. */
const BOOT_RECONCILE_ROUNDS = 5;
/**
 * How long a gateway has to carry out a stop a sandbox was due for (`stopFor`) once it took it on, before the sweep
 * takes it as abandoned (its gateway gone) and stops it again.
 */
const STOP_LEASE_MS = 5 * 60_000;
/** Why a sandbox whose host can't enforce its egress grants or protected variables is stopped. */
const UNENFORCED = "Its host doesn't enforce egress grants or protected variables";
/** Why a microVM whose host can't apply its host-side Git signing configuration is stopped. */
const UNSUPPORTED_SIGNING = "Its host doesn't support host-side Git signing";
/** What a host reports when it enforces egress grants and protected variables (`HOST_FEATURES` in @kantel/hosts). */
const EGRESS_POLICY_FEATURE = "egress-policy";
const GIT_SIGNING_FEATURE = "git-signing";
/** What a host reports when it sends its own usage ticks (`HOST_FEATURES.usage` in @kantel/hosts). */
const USAGE_FEATURE = "usage";
/**
 * How long an idempotency key's claim lasts without a renewal: a gateway that dies mid-call frees its key within this,
 * and a retry then does the work. The holder renews it every `IDEMPOTENCY_RENEW_MS` while the work runs.
 */
export const IDEMPOTENCY_CLAIM_MS = 60_000;
export const IDEMPOTENCY_RENEW_MS = 20_000;
/**
 * What a user is told when the deployment has no secrets key (`ComputeApiOptions.secretsKey`) and a persistent store:
 * nothing they can do about it, so no operator advice. The gateways log that (`secretsKeyMissing`), and the caller says
 * it up front (`Caller.protectedValues`).
 */
/** What sticky disks' routes answer while they are off. */
const STICKY_DISKS_OFF =
	"Sticky disks are off here; the deployment turns them on with KANTEL_STICKY_DISKS=experimental";
/** How long a deleted sticky disk's tombstone is kept, its versions deleted from hosts that come back meanwhile. */
const STICKY_TOMBSTONE_MS = 30 * 24 * 3_600_000;
/**
 * How often the sweep deletes tombstoned sticky disks' versions from hosts again, and forgets versions their hosts no
 * longer hold.
 */
const STICKY_SWEEP_EVERY_MS = 10 * 60_000;
/**
 * How long before a host's report arrived a version must have been committed for the report to say whether the host
 * holds it: the host measures its holdings a moment before it sends them, so a version committed meanwhile may be
 * missing from them.
 */
const STICKY_REPORT_GRACE_MS = 2 * 60_000;
/** How many of a disk's versions a get answers. */
const STICKY_VERSIONS_LISTED = 20;
/** How long the sweep leaves between the broker's passes when it has no word of when the next is due. */
const IDLE_RUNNER_PASS_MS = 60_000;
/** What GitHub runners' routes answer while they are off. */
const GITHUB_RUNNERS_OFF =
	"GitHub runners are off here; the deployment turns them on with KANTEL_GITHUB_RUNNERS=experimental";
/** What an integration's own key may do: make, run commands in and delete its runners' sandboxes. */
const GITHUB_RUNNER_SCOPES: readonly computeSchema.ApiKeyScope[] = [
	"sandboxes:read",
	"sandboxes:write",
	"sandboxes:delete",
	"exec",
];
/** What a broker key needs as well while one of its integration's pools commits sticky disks. */
const GITHUB_RUNNER_COMMIT_SCOPE: computeSchema.ApiKeyScope = "snapshots:write";
/** The most runner kinds an integration has, across its pools: as many as its `pools` take. */
const MAX_RUNNER_KINDS = 20;
/** The runner group every GitHub organization starts with. Which its runners join can be changed once it is connected. */
const DEFAULT_RUNNER_GROUP = 1;
/** Runner pools as the integration's `pools` take them: never with a pool, which those don't say. */
const unpooled = (pools: readonly RunnerPool[]): RunnerPool[] => pools.map(({ poolId: _pool, ...pool }) => pool);
/** Whether one of `pools` commits its runners' copies of its sticky disks. */
const poolsCommit = (pools: readonly RunnerPool[]): boolean =>
	pools.some((pool) => pool.stickyDisks?.some((sticky) => sticky.commit !== undefined) === true);
/** The scopes a broker key needs for `pools`. */
const githubRunnerScopes = (pools: readonly RunnerPool[]): computeSchema.ApiKeyScope[] => [
	...GITHUB_RUNNER_SCOPES,
	...(poolsCommit(pools) ? [GITHUB_RUNNER_COMMIT_SCOPE] : []),
];

export const PROTECTED_VALUES_UNSUPPORTED =
	"This deployment doesn't support protected variables or secret files; plain variables still work";
export const BUCKET_CREDENTIALS_UNSUPPORTED = "This deployment doesn't support bucket sources with credentials";
/**
 * What a gateway logs at start for its operator when it has a persistent store and no secrets key: what is refused,
 * and the setting that turns it on. Never shown to a user.
 */
export const secretsKeyMissing = (how: string): string =>
	`kantel: KANTEL_SECRETS_KEY is not set, so protected variables, secret files and bucket sources' credentials are refused. ${how}`;
/** A retry of a call whose answer held a secret the deployment had no key to seal, so didn't keep. */
export const ANSWER_WITHHELD =
	"The call with this Idempotency-Key was done, and its answer held a secret this deployment keeps no copy of without " +
	"KANTEL_SECRETS_KEY: look the record up instead, or rotate its secret";
/** A retry of a call that stopped answering or failed part way: it may have taken effect (or yet will), so it is never done again. */
export const CLAIM_LAPSED =
	"A call with this Idempotency-Key didn't finish (it stopped answering, or failed part way), so whether it took effect is " +
	"unknown: check, then use a new key";
/**
 * The errors a call refuses with before it does anything (a check, a state, a limit), which free its Idempotency-Key.
 * `unavailable`, `aborted` and an error that isn't Kantel's may come after an effect, so they keep it.
 */
const REFUSALS: ReadonlySet<string> = new Set([
	"invalid",
	"forbidden",
	"not_found",
	"conflict",
	"refused",
	"exhausted",
	"not_supported",
	"expired",
]);
const refusedBeforeEffects = (error: unknown): boolean =>
	error instanceof KantelError && (REFUSALS.has(error.code) || refusedBeforeTheMachine(error));
/** Whether a stored key is for this request: a key kept before fingerprints were is taken to be. */
const sameRequest = (record: StoredIdempotency, fingerprint: string) =>
	record.fingerprint === undefined || record.fingerprint === fingerprint;
const keyReused = () =>
	new KantelError("refused", "This Idempotency-Key was used for a different request; use a new key for each new call");

/** `value` as JSON with each object's keys in order, so the same request always reads the same. */
export function canonicalJson(value: unknown): string {
	if (value === undefined) return "null";
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value))
		return `[${value.map((each) => (each === undefined ? "null" : canonicalJson(each))).join(",")}]`;
	const entries = Object.entries(value as { [key: string]: unknown })
		.filter(([, each]) => each !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonicalJson(each)}`).join(",")}}`;
}
const DEFAULT_AUTO_STOP_MINUTES = 60;
/** The `reason` of a stop for a sandbox's idle stop (`idleStopMinutes`), kept apart from its auto-stop's `auto-stop`. */
export const IDLE_STOP_REASON = "idle-stop";
/** The `reason` of a stop for a sandbox's auto-stop time. */
export const AUTO_STOP_REASON = "auto-stop";
/**
 * How often a gateway writes a sandbox's `lastActiveAt` while it is used: at once for the first use after a quiet spell,
 * then at most once in this long, the rest held until the sweep after it. So a sandbox's recorded use is at most about
 * this (and a sweep) behind, and a busy port costs a write per sandbox per window, not one per request or frame.
 */
export const ACTIVITY_WRITE_MS = 15_000;

/**
 * How long past its idle time a sandbox's idle stop waits before it is due: longer than any gateway takes to store a use
 * it saw (held for up to `ACTIVITY_WRITE_MS`, then written at its next sweep, every 5 s on a self-hosted gateway). So a
 * use seen only by another gateway, whose record of it is held back or on its way, has landed before this gateway's
 * sweep can claim the stop; its own unstored use counts directly (`idleStopDue`'s `seenAt`). It delays only the idle
 * stop, never an auto-stop or a stop a sandbox is owed.
 */
export const IDLE_STOP_GRACE_MS = 2 * ACTIVITY_WRITE_MS;

/** When a running sandbox was last used, for its idle stop: its latest recorded use, else its start. */
function lastUse(sandbox: Pick<StoredSandbox, "lastActiveAt" | "startedAt">): number | undefined {
	return sandbox.lastActiveAt ?? sandbox.startedAt;
}

/**
 * Whether a running sandbox's idle stop is due at `at`: it has one, and has gone that long without use, and
 * `IDLE_STOP_GRACE_MS` more for other gateways' use to land. `seenAt` is a later use this gateway saw that may not be
 * stored yet (its write held back, in flight or failed): it counts too.
 */
export function idleStopDue(
	sandbox: Pick<StoredSandbox, "idleStopMinutes" | "lastActiveAt" | "startedAt">,
	at: number,
	seenAt?: number,
): boolean {
	const minutes = sandbox.idleStopMinutes;
	if (minutes === undefined || minutes === null) return false;
	const stored = lastUse(sandbox);
	const last = seenAt === undefined ? stored : Math.max(stored ?? seenAt, seenAt);
	return last !== undefined && last + minutes * 60_000 + IDLE_STOP_GRACE_MS <= at;
}
/**
 * How stale a host record's `lastSeenAt` may get before it is written again: it moves on every heartbeat, and the host
 * list answers it fresh from the backend anyway, so the record needn't be written on every create.
 */
export const HOST_SEEN_PRECISION_MS = 60_000;

/** Whether a host record needs writing: anything but `lastSeenAt` changed, or that is `HOST_SEEN_PRECISION_MS` stale. */
/** "a" or "an" before a sandbox type: an isolate, a microvm. */
function article(type: string): string {
	return /^[aeiou]/i.test(type) ? "an" : "a";
}

/** What a named size stood for before hosts reported theirs (`kantel-host`'s defaults), to price an old sandbox by. */
const LEGACY_SIZES: { readonly [size: string]: { readonly vcpus: number; readonly memoryMb: number } } & {
	readonly default: { readonly vcpus: number; readonly memoryMb: number };
} = {
	small: { vcpus: 1, memoryMb: 1024 },
	default: { vcpus: 4, memoryMb: 2048 },
	large: { vcpus: 4, memoryMb: 8192 },
	xlarge: { vcpus: 16, memoryMb: 32768 },
};

/** `value` down to a multiple of `step`. */
const floorTo = (value: number, step: number) => Math.floor(value / step) * step;

/**
 * What a microVM may be on `hosts` (those the account may use that run microVMs): their presets, and, where a host
 * makes custom shapes, any vCPUs and memory it has. Undefined with no such host.
 *
 * A preset is a name and its whole shape: hosts that give one name different shapes each keep theirs. A disk may be
 * asked for apart from the vCPUs and memory where a host makes custom shapes: from the least its hosts give to the most
 * any gives, no more than the free disk it last reported, the default preset's by default. Without one, a custom
 * shape's disk is its host's to give, and the sandbox's resources say what it got.
 */
export function microvmShapes(
	hosts: readonly BackendHost[],
	deploymentSizes: readonly BackendSize[],
): computeSchema.SandboxShapes["microvm"] {
	if (hosts.length === 0) return undefined;
	const presets = new Map<string, computeSchema.ShapePreset>();
	let maxVcpus = 1;
	let maxMemory = MICROVM_MEMORY_STEP_MB;
	let minDisk: number | undefined;
	let maxDisk: number | undefined;
	for (const host of hosts) {
		const sizes = host.sizes ?? deploymentSizes;
		for (const size of sizes) {
			const key = `${size.name}/${size.vcpus}/${size.memoryMb}/${size.diskGb}`;
			presets.set(key, { name: size.name, vcpus: size.vcpus, memoryMb: size.memoryMb, diskGb: size.diskGb });
			maxVcpus = Math.max(maxVcpus, size.vcpus);
			maxMemory = Math.max(maxMemory, size.memoryMb);
		}
		if (makesCustom(host)) {
			maxVcpus = Math.max(maxVcpus, Math.min(MAX_VCPUS, host.capacity.vcpus));
			maxMemory = Math.max(maxMemory, floorTo(host.capacity.memoryMb, MICROVM_MEMORY_STEP_MB));
			const limits = diskLimitsOf(host, deploymentSizes);
			// No more than it had free when it last reported (none free is none), else when it started, else its own limit: a
			// create of more waits for room, so the slider doesn't offer it. A host without room for its least offers none.
			const reported = host.freeDiskGb ?? (host.capacity.diskGb > 0 ? host.capacity.diskGb : undefined);
			const free = reported === undefined ? limits.maxGb : Math.min(limits.maxGb, Math.max(0, reported));
			if (free >= limits.minGb) {
				minDisk = Math.min(minDisk ?? limits.minGb, limits.minGb);
				maxDisk = Math.max(maxDisk ?? 0, free);
			}
		}
	}
	const list = [...presets.values()].sort(
		(a, b) => a.vcpus - b.vcpus || a.memoryMb - b.memoryMb || a.diskGb - b.diskGb || a.name.localeCompare(b.name),
	);
	const preferred = list.find((preset) => preset.name === "default") ?? list[0];
	const minMemory = Math.min(MEMORY_MB_PER_VCPU.min, ...list.map((preset) => preset.memoryMb));
	const disk =
		minDisk === undefined || maxDisk === undefined
			? undefined
			: {
					min: minDisk,
					max: Math.min(MAX_DISK_GB, maxDisk),
					step: 1,
					default: Math.min(Math.min(MAX_DISK_GB, maxDisk), Math.max(minDisk, preferred?.diskGb ?? minDisk)),
				};
	return {
		vcpus: { min: 1, max: maxVcpus, step: 1, default: preferred?.vcpus ?? Math.min(2, maxVcpus) },
		memoryMb: {
			min: minMemory,
			max: maxMemory,
			step: MICROVM_MEMORY_STEP_MB,
			default: preferred?.memoryMb ?? Math.min(2048, maxMemory),
		},
		memoryMbPerVcpu: { ...MEMORY_MB_PER_VCPU },
		...(disk === undefined ? {} : { diskGb: disk }),
		presets: list,
		custom: hosts.some(makesCustom),
	};
}

/**
 * Checks a create's `resources` for its type: an isolate's memory is 128 to 512 MB in steps of 64 and it has no vCPUs;
 * a microVM's is whole vCPUs (at most 32) and memory in steps of 512 MB that its vCPUs may hold, unless it is one of
 * the presets. Whether a host has room is placement's to say.
 */
export function checkShape(
	type: computeSchema.SandboxType,
	shape: computeSchema.SandboxShapeInput,
	presets: readonly { readonly vcpus: number; readonly memoryMb: number }[] = [],
): { readonly vcpus: number; readonly memoryMb: number } {
	const { memoryMb } = shape;
	if (memoryMb === undefined) {
		throw new KantelError("invalid", "resources need memoryMb, unless they give a microVM's diskGb alone");
	}
	if (type === "isolate") {
		const range = computeSchema.ISOLATE_MEMORY_MB;
		if (shape.diskGb !== undefined) {
			throw new KantelError("invalid", "An isolate has no disk of its own: it shares its account's VM");
		}
		if (shape.vcpus !== undefined && shape.vcpus !== 0) {
			throw new KantelError("invalid", "An isolate has no vCPUs of its own: it shares its account's VM's CPU");
		}
		if (memoryMb < range.min || memoryMb > range.max || memoryMb % range.step !== 0) {
			throw new KantelError("invalid", "An isolate's memory is 128 to 512 MB in steps of 64");
		}
		return { vcpus: 0, memoryMb };
	}
	const vcpus = shape.vcpus;
	if (vcpus === undefined) throw new KantelError("invalid", "A microVM's resources need vcpus as well as memoryMb");
	if (vcpus < 1 || vcpus > MAX_VCPUS) throw new KantelError("invalid", `A microVM has 1 to ${MAX_VCPUS} vCPUs`);
	if (presets.some((preset) => preset.vcpus === vcpus && preset.memoryMb === memoryMb)) return { vcpus, memoryMb };
	if (memoryMb % MICROVM_MEMORY_STEP_MB !== 0) {
		throw new KantelError("invalid", `A microVM's memory is in steps of ${MICROVM_MEMORY_STEP_MB} MB`);
	}
	if (memoryMb < vcpus * MEMORY_MB_PER_VCPU.min || memoryMb > vcpus * MEMORY_MB_PER_VCPU.max) {
		throw new KantelError(
			"invalid",
			`A microVM's memory is ${MEMORY_MB_PER_VCPU.min} MB to ${MEMORY_MB_PER_VCPU.max / 1024} GB a vCPU`,
		);
	}
	return { vcpus, memoryMb };
}

/**
 * A microVM's disk as a create asks for it (`resources.diskGb`), checked: a whole number of GB, at least 1 and at most
 * `MAX_DISK_GB`. Whether a host gives that much, and has it free, is `machineFor`'s and placement's to say.
 */
export function checkDisk(type: computeSchema.SandboxType, diskGb: number | undefined): number | undefined {
	if (diskGb === undefined) return undefined;
	if (type === "isolate") {
		throw new KantelError("invalid", "An isolate has no disk of its own: it shares its account's VM");
	}
	if (!Number.isInteger(diskGb) || diskGb < 1 || diskGb > MAX_DISK_GB) {
		throw new KantelError("invalid", `A microVM's disk is 1 to ${MAX_DISK_GB} GB, in whole GB`);
	}
	return diskGb;
}

/** `resources` without its disk: its vCPUs and memory, or undefined where it names neither. */
export function withoutDisk(
	resources: computeSchema.SandboxShapeInput | undefined,
): computeSchema.SandboxShapeInput | undefined {
	if (resources === undefined || (resources.vcpus === undefined && resources.memoryMb === undefined)) return undefined;
	return {
		...(resources.vcpus === undefined ? {} : { vcpus: resources.vcpus }),
		...(resources.memoryMb === undefined ? {} : { memoryMb: resources.memoryMb }),
	};
}

/**
 * A create's shape, checked: what it asked for, against the hosts it may go to (`hosts`), however full they are now.
 * An isolate that asks for nothing gets the default 256 MB; a microVM, its deployment's default size (undefined), as
 * one that asks for a disk alone does (its disk is `checkDisk`'s). A microVM shape none of them can make is
 * `not_supported` before anything is stored, unless `checkHosts` is false (a create from a snapshot, which goes to the
 * snapshot's host and boots as it was).
 */
export function shapeFor(
	type: computeSchema.SandboxType,
	resources: computeSchema.SandboxShapeInput | undefined,
	hosts: readonly BackendHost[],
	deploymentSizes: readonly BackendSize[],
	checkHosts = true,
): BackendShape | undefined {
	if (resources === undefined) {
		return type === "isolate" ? { vcpus: 0, memoryMb: computeSchema.ISOLATE_MEMORY_MB.default } : undefined;
	}
	const diskGb = checkDisk(type, resources.diskGb);
	if (resources.vcpus === undefined && resources.memoryMb === undefined && diskGb !== undefined) return undefined;
	const presets = hosts.flatMap((host) => host.sizes ?? deploymentSizes);
	const checked = checkShape(type, resources, presets);
	const shape: BackendShape = diskGb === undefined ? checked : { ...checked, diskGb };
	if (type === "microvm" && checkHosts) requireMaker(hosts, deploymentSizes, shape);
	return shape;
}

/** `not_supported` unless one of `hosts` can make a microVM of `shape` (`makesShape`), however full it is now. */
export function requireMaker(
	hosts: readonly BackendHost[],
	deploymentSizes: readonly BackendSize[],
	shape: BackendShape,
): void {
	if (hosts.some((host) => makesShape(host, deploymentSizes, shape))) return;
	const disk = shape.diskGb === undefined ? "" : ` and a ${shape.diskGb} GB disk`;
	throw placementError(
		"not_supported",
		"no_host_offers_size",
		`No host this sandbox may use can make a microVM of ${shape.vcpus} vCPU and ${shape.memoryMb} MB${disk}; see getSandboxShapes`,
	);
}

/** How long an update asked for is shown as under way before it's taken not to have happened: 10 minutes. */
const HOST_UPDATE_WINDOW_MS = 10 * 60 * 1000;

/** The version a host should run, as its backend says, and whether it's behind it. */
function hostVersions(host: BackendHost): Pick<StoredHost, "latestVersion" | "updateAvailable"> {
	return {
		...(host.latestVersion === undefined ? {} : { latestVersion: host.latestVersion }),
		...(host.updateAvailable === true ? { updateAvailable: true } : {}),
	};
}

/** A delete's error that says there was nothing to delete: a backend's `not_found`, or a host's. */
function goneAlready(error: unknown): boolean {
	return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "not_found";
}

/**
 * The host a snapshot's ref names, `<hostId>/<id>` as a host backend's are; undefined for one that names none (a saved
 * snapshot's ID alone, or another backend's).
 */
function refHost(ref: string): string | undefined {
	const slash = ref.indexOf("/");
	return slash > 0 ? ref.slice(0, slash) : undefined;
}

/** A snapshot's ID on its hosts (a disk store object's, kind `snapshot`): a ref's second half, or one naming no host whole. */
function refId(ref: string): string {
	const slash = ref.indexOf("/");
	return slash > 0 ? ref.slice(slash + 1) : ref;
}

/**
 * A snapshot's ref naming its host, for a call to that host (its files, a keep, a fork or upgrade from it, its delete):
 * its ref, or for one naming none, its copy on the host it was taken on (`StoredSnapshot.hostId`), `<hostId>/<ref>`.
 */
function hostRef(snapshot: Pick<StoredSnapshot, "ref" | "hostId">): string | undefined {
	const { ref, hostId } = snapshot;
	if (ref === undefined || hostId === undefined || refHost(ref) !== undefined) return ref;
	return `${hostId}/${ref}`;
}

/** Whether a ref `hostId` reports its snapshots by is one of its own: `<hostId>/<id>`, or one naming no host. */
const reportsOwn = (hostId: string, ref: string): boolean => ref.startsWith(`${hostId}/`) || refHost(ref) === undefined;

/**
 * Whether a record's bytes are those `hostId` took, which it reports by their ref: a ref naming that host, or one naming
 * none whose record says it was taken there (a copy elsewhere is reported by the same ref).
 */
const takenHere = (hostId: string, snapshot: StoredSnapshot): snapshot is StoredSnapshot & { readonly ref: string } =>
	snapshot.ref !== undefined &&
	(refHost(snapshot.ref) === undefined ? snapshot.hostId === hostId : refHost(snapshot.ref) === hostId);

/** A byte count for a message: in GiB to one decimal place, or MiB below 1 GiB. */
function bytesText(bytes: number): string {
	const gib = bytes / 2 ** 30;
	return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${Math.round(bytes / 2 ** 20)} MiB`;
}

/** What a snapshot was made on (`SnapshotMadeOn`), copied for another record: none where it says none. */
function madeOnOf(made: SnapshotMadeOn): SnapshotMadeOn {
	return {
		...(made.cpu === undefined ? {} : { cpu: { ...made.cpu } }),
		...(made.runtime === undefined ? {} : { runtime: made.runtime }),
	};
}

/** A host's CPU and runtime fingerprints as its backend says them now, for its record: none where it says none. */
function fingerprintsOf(host: BackendHost): Pick<StoredHost, "cpuFingerprint" | "runtimeFingerprints"> {
	return {
		...(host.cpuFingerprint === undefined ? {} : { cpuFingerprint: host.cpuFingerprint }),
		...(host.runtimeFingerprints === undefined ? {} : { runtimeFingerprints: [...host.runtimeFingerprints] }),
	};
}

function hostChanged(known: StoredHost, next: StoredHost): boolean {
	const { lastSeenAt: knownSeen, ...knownRest } = known;
	const { lastSeenAt: nextSeen, ...nextRest } = next;
	if (JSON.stringify(knownRest) !== JSON.stringify(nextRest)) return true;
	if (nextSeen === undefined || knownSeen === nextSeen) return false;
	return knownSeen === undefined || Math.abs(nextSeen - knownSeen) >= HOST_SEEN_PRECISION_MS;
}
const NOT_DELETED: readonly computeSchema.SandboxState[] = [
	"starting",
	"running",
	"stopping",
	"stopped",
	"paused",
	"error",
	"lost",
	"deleting",
];
/**
 * Every state a sandbox list may show, each a stored record may hold but `deleted`: the list reads only these
 * (`listSandboxes`). A record, so a new state can't be left out of it.
 */
const LISTED_STATES = UNDELETED_SANDBOX_STATES;
/**
 * The states a host's sandbox is in while it still counts as the host's (`sandboxRecordsOn`): every one but deleting,
 * and lost (its host was lost, and its placement fenced: `markLostHosts`).
 */
const PLACED_STATES = LISTED_STATES.filter((state) => state !== "deleting" && state !== "lost");
/**
 * The states a lost host's sandbox is moved to `lost` from (`markLostHosts`): a delete under way is left to it, and one
 * already lost stays as it is.
 */
const LOSABLE: readonly computeSchema.SandboxState[] = [
	"starting",
	"running",
	"stopping",
	"stopped",
	"paused",
	"moving",
	"error",
];
/** How a read of one of several refuses what the caller may not see or is gone (`eachSeen`). */
const UNSEEN: ReadonlySet<string> = new Set(["not_found", "forbidden"]);
/** The states in which a sandbox has given back what it had of its host's memory and vCPUs. */
const OFF_HOST: ReadonlySet<computeSchema.SandboxState> = new Set(["stopped", "paused", "error", "lost", "deleted"]);
/** The scopes of the only calls a lost sandbox takes: reads of it, and its delete. Any other is refused (`sandboxLost`). */
const LOST_SCOPES: ReadonlySet<computeSchema.ApiKeyScope> = new Set([
	"sandboxes:read",
	"sandboxes:delete",
	"account:read",
]);
/** What a lost sandbox's `reason` says. */
export const HOST_LOST_REASON = "its host stayed disconnected past the deadline, and was counted as lost";
/** Why a lost sandbox whose `onHostLost` is `recreate` wasn't made again on another host (`recreationOf`). */
export const NOT_RECREATED = {
	isolate: "an isolate isn't made again on another host",
	pinned: "it is kept to its host",
	left: "it is private, and its person has left the organisation",
	snapshot: "it has no saved snapshot to make it again from",
	host: "no other connected host in its pool can take it",
	copy: "no host it may go on holds its newest saved snapshot, or can fetch it",
	failed: "its create on another host failed",
} as const;
/** A lost sandbox's `reason` where it wasn't made again on another host, saying why. */
export const notRecreated = (why: string): string =>
	`${HOST_LOST_REASON}; it wasn't made again on another host: ${why}`;
/** Why a sandbox made again on another host was stopped again (`stopFor`): it was lost stopped, paused or in error. */
export const RECREATED_STOP_REASON =
	"It was made again on another host after its host was lost, and stopped again as it was before";
/** The states a sandbox made again on another host is left running in; from any other, it is stopped again. */
const RECREATED_RUNNING: readonly computeSchema.SandboxState[] = ["starting", "running", "moving"];
/** The states a sandbox counts against an account's concurrent sandboxes in (`requireCapacity`). */
const ACTIVE_STATES: readonly computeSchema.SandboxState[] = ["starting", "running", "stopping"];
/** The states a revoked host's sandbox is moved to `error` from (`strandOn`): a delete under way is left to it. */
const STRANDABLE: readonly computeSchema.SandboxState[] = ["starting", "running", "stopping", "stopped", "paused"];
/**
 * How long SSH, desktop and browser access can be opened for, unless the call says: a bearer URL that leaks is good for
 * minutes, as boat.dev's are. A connection opened in time stays open; the schema caps a request at an hour.
 */
const ACCESS_TTL_MINUTES = 10;
const DAY_MS = 24 * 3_600_000;

/**
 * An isolate's until its host says what its runtime has (the placement's capabilities): no `node` or `python` yet,
 * which a host from before kantel-isolate never has.
 */
const ISOLATE_CAPABILITIES: computeSchema.SandboxCapabilities = {
	exec: true,
	files: true,
	javascript: false,
	python: false,
	ssh: false,
	desktop: false,
	browser: false,
	ports: true,
	docker: false,
	kvm: false,
	pause: false,
};
const MICROVM_CAPABILITIES: computeSchema.SandboxCapabilities = {
	exec: true,
	files: true,
	javascript: true,
	python: true,
	ssh: true,
	desktop: true,
	browser: true,
	ports: true,
	docker: true,
	kvm: true,
	pause: true,
};

/**
 * A sandbox's capabilities with `javascript` and `python`, which a sandbox recorded before them lacks: a microVM has
 * both, and an isolate placed before its host said has neither (its next placement says).
 */
function withLanguages(
	type: SandboxType,
	capabilities: computeSchema.SandboxCapabilities,
): computeSchema.SandboxCapabilities {
	if (typeof capabilities.javascript === "boolean" && typeof capabilities.python === "boolean") return capabilities;
	const vm = type === "microvm";
	return { ...capabilities, javascript: capabilities.javascript ?? vm, python: capabilities.python ?? vm };
}

const ADJECTIVES = ["brave", "calm", "eager", "fond", "gentle", "keen", "lucky", "merry", "quick", "quiet", "swift"];
const ANIMALS = ["otter", "heron", "badger", "lynx", "marten", "puffin", "wren", "hare", "stoat", "newt", "plover"];
const pick = (items: readonly string[]): string => items[Math.floor(Math.random() * items.length)] ?? "sandbox";
const generatedName = () => `${pick(ADJECTIVES)}-${pick(ANIMALS)}`;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** A host's `poolId` field, where it has one. */
const pooled = (poolId: string | undefined) => (poolId === undefined ? {} : { poolId });

/**
 * The pools a sandbox may be placed in, before its labels choose among their hosts: of the account's own hosts, those in
 * `own`, and of the shared hosts, those in `shared`; none of either where it is absent. `name`: the pool it named, which a
 * refusal says.
 */
interface PoolChoice {
	readonly own?: string;
	readonly shared?: string;
	readonly name?: string;
}
const notFound = (what: string) => new KantelError("not_found", `No such ${what}`);
const round = (value: number) => Math.round(value * 1_000_000) / 1_000_000;
const unique = <T>(items: readonly T[]): T[] => [...new Set(items)];

/**
 * The sandbox limit a key made or rotated by `principal` may carry: a limited key grants only sandboxes in its own list,
 * and a key it makes with none named gets its list.
 */
function grantableSandboxes(principal: Principal, wanted: readonly string[] | undefined): string[] | undefined {
	if (principal.kind !== "key" || principal.limits.sandboxIds === undefined) {
		return wanted === undefined ? undefined : [...wanted];
	}
	const allowed = principal.limits.sandboxIds;
	if (wanted === undefined) return [...allowed];
	if (!wanted.every((id) => allowed.includes(id))) {
		throw new KantelError("forbidden", "A limited key can't grant sandboxes beyond its own");
	}
	return [...wanted];
}
const newestFirst = <T extends { readonly createdAt: number }>(items: readonly T[]): T[] =>
	[...items].sort((a, b) => b.createdAt - a.createdAt);

/** The milliseconds of `runs` inside `[from, to)`. */
function runningMs(runs: readonly RunPeriod[], from: number, to: number): number {
	let total = 0;
	for (const run of runs) {
		const start = Math.max(run.from, from);
		const end = Math.min(run.to ?? to, to);
		if (end > start) total += end - start;
	}
	return total;
}

function subdomainFor(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40);
	return `${slug === "" ? "sandbox" : slug}-${randomSlug(6)}`;
}

/**
 * An egress proxy's upstream. The control plane never connects to it: hosts do, and each judges the address as it dials
 * (its `egressAllowCIDRs`), so only its form is checked here. Webhooks' and exports' URLs go through `outbound.check`.
 */
function checkUrl(url: string, what: string): void {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new KantelError("invalid", `${what} is not a URL`);
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new KantelError("invalid", `${what} must be an HTTPS (or, self-hosted, HTTP) URL`);
	}
}

/**
 * Refuses a change of settings that gives no header values where it would take the saved ones to another origin than
 * they were given for, as they are credentials for it: they are to be given again (or `{}`, for none). It goes by the
 * headers' names, however their values are kept, and names them in the error, never a value.
 */
function requireSameOrigin(
	saved: { readonly url: string; readonly headerNames: readonly string[] } | undefined,
	next: { readonly url: string; readonly headers?: object | undefined },
	what: string,
): void {
	if (saved === undefined || saved.headerNames.length === 0 || next.headers !== undefined) return;
	if (URL.canParse(saved.url) && new URL(saved.url).origin === new URL(next.url).origin) return;
	throw new KantelError(
		"invalid",
		`${what} is at a different address, and its saved header values are for the old one only: enter ${saved.headerNames.join(", ")} again for the new address, or remove the headers`,
	);
}

/**
 * A host the join command can carry as plain data: a DNS name (an international one in its punycode form, as the URL
 * parser writes it) or an IPv4 address, or an IPv6 literal in brackets. The URL parser alone lets through hosts such as
 * `$(id).example.com`, which a shell would run when the command is pasted.
 */
const PLAIN_HOST = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$|^\[[0-9a-f:.]+\]$/;

/**
 * A public URL as an origin, `https://kantel.example.com`: http(s), with nothing after the host but a trailing slash,
 * and a host that's a DNS name or an IP address, so the origin goes into a shell command as data.
 */
export function publicOrigin(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		throw new KantelError("invalid", "The public URL is not a URL, such as https://kantel.example.com");
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new KantelError("invalid", "The public URL starts with https:// or http://");
	}
	if (
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.pathname !== "/" ||
		parsed.search !== "" ||
		parsed.hash !== ""
	) {
		throw new KantelError("invalid", "The public URL is an origin, with no path, such as https://kantel.example.com");
	}
	if (!PLAIN_HOST.test(parsed.hostname)) {
		throw new KantelError(
			"invalid",
			"The public URL's host is a domain name or an IP address, such as kantel.example.com",
		);
	}
	return parsed.origin;
}

/** Whether only a host on the same machine could reach `url`: `127.0.0.1`, `localhost`, `::1` or `0.0.0.0`. */
export function isLoopbackUrl(url: string): boolean {
	let host: string;
	try {
		host = new URL(url).hostname.toLowerCase();
	} catch {
		return false;
	}
	return (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		/^127\.\d+\.\d+\.\d+$/.test(host) ||
		host === "[::1]" ||
		host === "0.0.0.0"
	);
}

function decodeUtf8(bytes: Uint8Array, path: string): string {
	try {
		// `ignoreBOM` is the default, given because workers-types requires it (apps/cloudflare serves this API).
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
	} catch {
		throw new KantelError("invalid", `${path} is not UTF-8 text; read it with encoding base64`);
	}
}

/**
 * A part of a command's stream as its record holds it (`stdout` or `stderr`): as much of its start as a record keeps
 * (`keptOutput`), and what followed it when Kantel ended the command.
 */
function recordedOutput(command: StoredCommand, stream: "stdout" | "stderr", range: FileRange): CommandOutputPart {
	const text = command[stream];
	const bytes = new TextEncoder().encode(text);
	const offset = Math.min(range.offset, bytes.byteLength);
	const truncated = outputCut(command, stream);
	return {
		bytes: bytes.subarray(offset, Math.min(offset + range.length, bytes.byteLength)),
		offset,
		size: bytes.byteLength,
		ended: command.state !== "running",
		truncated,
		limit: truncated ? Math.min(MAX_OUTPUT_CHARS, bytes.byteLength) : MAX_OUTPUT_CHARS,
	};
}

// Environments: names, destinations and grants, checked and kept in one form.

const RESERVED_VARIABLES = new Set(["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"]);

/** Whether Kantel keeps a variable's name for itself: `KANTEL_*` and the proxy's, in any case. */
export function isReservedVariable(name: string): boolean {
	const upper = name.toUpperCase();
	return upper.startsWith("KANTEL_") || RESERVED_VARIABLES.has(upper);
}

function refuseReserved(name: string): void {
	if (isReservedVariable(name)) {
		throw new KantelError(
			"invalid",
			`${name} is Kantel's own (KANTEL_*, HTTP_PROXY, HTTPS_PROXY and NO_PROXY are); choose another name`,
		);
	}
}

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,254}$/;

function checkVariableName(name: string): void {
	if (!VARIABLE_NAME.test(name)) {
		throw new KantelError("invalid", "A variable's name is letters, digits and underscores, not starting with a digit");
	}
	refuseReserved(name);
}

const HOST_LABEL = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?";
const HOST_NAME = new RegExp(`^(\\*\\.)?(${HOST_LABEL}\\.)*${HOST_LABEL}$`);

/** A host or a `*.` pattern, in lower case; `invalid` when it is neither. */
function checkHost(host: string, what: string): string {
	const lower = host.trim().toLowerCase();
	if (lower.length > 253 || !HOST_NAME.test(lower)) {
		throw new KantelError(
			"invalid",
			`${what} must be a host, such as api.github.com, or *.example.com for its subdomains`,
		);
	}
	return lower;
}

function checkPaths(paths: readonly string[] | undefined, what: string): string[] {
	const checked = unique(paths ?? []);
	for (const path of checked) {
		// Never a query: the proxy matches paths only, and a query could carry what shouldn't be kept.
		if (!path.startsWith("/") || /[?#\s]/.test(path)) {
			throw new KantelError("invalid", `${what} must start with / and have no query, fragment or spaces`);
		}
	}
	return checked;
}

const methodsOf = (methods: readonly string[] | undefined): string[] =>
	unique((methods ?? []).map((method) => method.toUpperCase()));

/** A request body's binding (readonly) or a stored one. */
type BindingInput = {
	readonly host: string;
	readonly pathPrefixes?: readonly string[];
	readonly methods?: readonly string[];
};

function normaliseBinding(binding: BindingInput): computeSchema.DestinationBinding {
	const pathPrefixes = checkPaths(binding.pathPrefixes, "A binding's path prefix");
	const methods = methodsOf(binding.methods);
	return {
		host: checkHost(binding.host, "A binding's host"),
		...(pathPrefixes.length === 0 ? {} : { pathPrefixes }),
		...(methods.length === 0 ? {} : { methods }),
	};
}

const copyBinding = (binding: computeSchema.DestinationBinding): computeSchema.DestinationBinding => ({
	host: binding.host,
	...(binding.pathPrefixes === undefined ? {} : { pathPrefixes: [...binding.pathPrefixes] }),
	...(binding.methods === undefined ? {} : { methods: [...binding.methods] }),
});

const GRANT_ID = /^grt_[a-z0-9]{1,32}$/;

/** Grants as given, checked: a well-formed ID is kept (so an edit keeps its grants'), anything else gets a new one. */
function normaliseGrants(
	inputs: readonly {
		readonly id?: string;
		readonly action: "allow" | "deny";
		readonly host: string;
		readonly methods?: readonly string[];
		readonly paths?: readonly string[];
	}[],
): computeSchema.EgressGrant[] {
	const ids = new Set<string>();
	return inputs.map((input) => {
		const id = input.id !== undefined && GRANT_ID.test(input.id) && !ids.has(input.id) ? input.id : randomId("grt", 8);
		ids.add(id);
		const methods = methodsOf(input.methods);
		const paths = checkPaths(input.paths, "A grant's path");
		return {
			id,
			action: input.action,
			// `*` is every host, for a grant (never a binding: a value can't be allowed everywhere).
			host: input.host.trim() === "*" ? "*" : checkHost(input.host, "A grant's host"),
			...(methods.length === 0 ? {} : { methods }),
			...(paths.length === 0 ? {} : { paths }),
		};
	});
}

const copyGrant = (grant: computeSchema.EgressGrant): computeSchema.EgressGrant => ({
	id: grant.id,
	action: grant.action,
	host: grant.host,
	...(grant.methods === undefined ? {} : { methods: [...grant.methods] }),
	...(grant.paths === undefined ? {} : { paths: [...grant.paths] }),
});

/** A grant as the egress log names it, such as `deny DELETE api.github.com /repos/*`. */
export function grantRule(grant: computeSchema.EgressGrant): string {
	return [
		grant.action,
		...(grant.methods === undefined || grant.methods.length === 0 ? [] : [grant.methods.join(",")]),
		grant.host,
		...(grant.paths === undefined || grant.paths.length === 0 ? [] : [grant.paths.join(",")]),
	].join(" ");
}

const backendGrant = (grant: computeSchema.EgressGrant): BackendEgressGrant => ({
	action: grant.action,
	host: grant.host,
	...(grant.methods === undefined || grant.methods.length === 0 ? {} : { methods: [...grant.methods] }),
	...(grant.paths === undefined || grant.paths.length === 0 ? {} : { paths: [...grant.paths] }),
	rule: grantRule(grant),
});

/** A path in the sandbox: absolute, or from its user's home (`~/` or relative). */
const sandboxPath = (path: string): string => resolvePath(path.startsWith("~/") ? path.slice(2) : path);

const REPO_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,254}$/;

function normaliseRepo(repo: computeSchema.EnvironmentRepo): computeSchema.EnvironmentRepo {
	let url: URL;
	try {
		url = new URL(repo.url);
	} catch {
		throw new KantelError("invalid", "A repository's URL is not a URL");
	}
	if (url.protocol !== "https:") throw new KantelError("invalid", "A repository's URL must be HTTPS");
	if (url.username !== "" || url.password !== "") {
		throw new KantelError(
			"invalid",
			"A repository's URL may not carry credentials; keep them in a protected variable bound to its host",
		);
	}
	if (url.search !== "" || url.hash !== "") {
		throw new KantelError("invalid", "A repository's URL has no query or fragment");
	}
	// Starting with a letter or digit, a ref is never taken for one of git's options.
	if (repo.ref !== undefined && !REPO_REF.test(repo.ref)) {
		throw new KantelError("invalid", "A repository's ref must be a branch or tag name");
	}
	const path = repo.path === undefined ? undefined : sandboxPath(repo.path);
	if (path === "/") throw new KantelError("invalid", "A repository can't be cloned into /");
	return {
		url: url.toString(),
		...(path === undefined ? {} : { path }),
		...(repo.ref === undefined ? {} : { ref: repo.ref }),
	};
}

const copyRepo = (repo: computeSchema.EnvironmentRepo): computeSchema.EnvironmentRepo => ({
	url: repo.url,
	...(repo.path === undefined ? {} : { path: repo.path }),
	...(repo.ref === undefined ? {} : { ref: repo.ref }),
});

/** Repositories as text that is the same when they are: for a write's `expected`. */
const reposKey = (repos: readonly computeSchema.EnvironmentRepo[]): string =>
	JSON.stringify(repos.map((repo) => [repo.url, repo.path ?? "", repo.ref ?? ""]));

/** Grants as text that is the same when they are: for a write's `expected`. */
const grantsKey = (
	grants: readonly {
		readonly id?: string;
		readonly action: string;
		readonly host: string;
		readonly methods?: readonly string[];
		readonly paths?: readonly string[];
	}[],
): string =>
	JSON.stringify(
		grants.map((grant) => [
			grant.id ?? "",
			grant.action,
			grant.host.trim().toLowerCase(),
			[...(grant.methods ?? [])].map((method) => method.toUpperCase()),
			[...(grant.paths ?? [])],
		]),
	);

/** An account's proxy settings before any are written: off, everything allowed. */
const unsetProxy = (account: StoredAccount): StoredProxy => ({
	id: account.id,
	accountId: account.id,
	enabled: false,
	defaultAction: "allow",
	allow: [],
	deny: [],
	attribution: false,
	updatedAt: account.createdAt,
});

/** Proxy settings as text that is the same when they are: for a write's `expected`. Header values aren't in it. */
const proxyKey = (settings: {
	readonly enabled: boolean;
	readonly defaultAction: string;
	readonly allow: readonly string[];
	readonly deny: readonly string[];
	readonly upstream?: { readonly url: string; readonly headerNames: readonly string[] };
	readonly attribution: boolean;
}): string =>
	JSON.stringify([
		settings.enabled,
		settings.defaultAction,
		settings.allow,
		settings.deny,
		settings.upstream === undefined ? null : [settings.upstream.url, [...settings.upstream.headerNames].sort()],
		settings.attribution,
	]);

/** Refuses a write made from a read of `what` that is out of date: `expected` isn't what is there now. */
function requireUnchanged(expected: string | undefined, now: string, what: string): void {
	if (expected !== undefined && expected !== now) {
		throw new KantelError("conflict", `${what} changed since you read them; read them again and redo the change`);
	}
}

/** Where a repository is cloned: its path, or `~/<name>` after the URL's last segment. */
function clonePath(repo: computeSchema.EnvironmentRepo): string {
	if (repo.path !== undefined) return repo.path;
	const last =
		new URL(repo.url).pathname
			.split("/")
			.filter((part) => part !== "")
			.pop() ?? "";
	const name = last.replace(/\.git$/, "").replace(/[^A-Za-z0-9._-]/g, "-");
	return `${HOME}/${name === "" || name.startsWith(".") ? "repo" : name}`;
}

/** One word for `sh`, quoted. */
const shellWord = (word: string): string => `'${word.replaceAll("'", `'\\''`)}'`;

/** Whether a binding's host pattern (`example.com`, `*.example.com`) covers a host. */
function coversHost(pattern: string, host: string): boolean {
	const want = host.toLowerCase();
	const have = pattern.toLowerCase();
	return have.startsWith("*.") ? want.endsWith(have.slice(1)) : want === have;
}

/**
 * The protected variable a repository's clone authenticates with: the environment's first one, which this sandbox has a
 * placeholder for, whose bindings between them let its value go with each request a smart-HTTP clone makes (`GET
 * <repo>/info/refs`, then `POST <repo>/git-upload-pack`), one binding or two. None: the clone is anonymous. The proxy
 * still judges every request itself; this only decides whether Git is given the placeholder.
 */
export function repoCredential(
	environment: Pick<StoredEnvironment, "variables">,
	repo: computeSchema.EnvironmentRepo,
	placeholders: { readonly [name: string]: string },
): string | undefined {
	const url = new URL(repo.url);
	if (url.port !== "" && url.port !== "443") return undefined;
	const base = url.pathname.replace(/\/+$/, "");
	const requests = [
		{ method: "GET", path: `${base}/info/refs` },
		{ method: "POST", path: `${base}/git-upload-pack` },
	];
	const lets = (binding: computeSchema.DestinationBinding, request: { method: string; path: string }) =>
		coversHost(binding.host, url.hostname) &&
		(binding.pathPrefixes === undefined ||
			binding.pathPrefixes.length === 0 ||
			binding.pathPrefixes.some((prefix) => request.path.startsWith(prefix))) &&
		(binding.methods === undefined ||
			binding.methods.length === 0 ||
			binding.methods.some((method) => method.toUpperCase() === request.method));
	return environment.variables.find(
		(variable) =>
			variable.protected &&
			placeholders[variable.name] !== undefined &&
			requests.every((request) => variable.bindings.some((binding) => lets(binding, request))),
	)?.name;
}

/**
 * `git -c …` arguments that give Git the variable's placeholder as its HTTPS password (user `x-access-token`, which
 * GitHub and most forges accept with a token), from the clone's environment: a helper, as Git reads no token from
 * the environment itself, and none of the guest's own helpers. The name is a checked variable name, so plain.
 */
export function gitCredentialArgs(name: string): string[] {
	const helper = `!f() { test "$1" = get || exit 0; echo username=x-access-token; echo "password=$${name}"; }; f`;
	return ["-c", shellWord("credential.helper="), "-c", shellWord(`credential.helper=${helper}`)];
}

/** A protected variable's placeholder in one sandbox: `kph_` and 40 characters from the CSPRNG. */
const newPlaceholder = (): string => randomSecret("kph_", 40);

const variableAad = (environmentId: string, name: string) =>
	sealedAt("environments", environmentId, `variables.${name}`);
const fileAad = (environmentId: string, path: string) => sealedAt("environments", environmentId, `files.${path}`);
const gitSigningAad = (environmentId: string, field: "privateKey" | "passphrase") =>
	sealedAt("environments", environmentId, `gitSigning.${field}`);

/** An environment's protected values' next version: it only moves on, and a time keeps it so across a deletion. */
const nextSecretsVersion = (previous: number, at: number) => Math.max(previous + 1, at);

const clip = (text: string, length: number) => (text.length > length ? text.slice(0, length) : text);
const whole = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;

/** The compute plane's handlers over a store and a backend. */
export function createComputeService(options: ComputeServiceOptions): ComputeService {
	const { backend, dispatcher, exporter, outbound, secrets, now } = options;
	// Every change of a sandbox's state is a write of its record, so the feed publishes from the store itself: whoever moved
	// it (a call, the sweep's auto-stop, a host's report), the watchers hear of it (`live.ts`).
	const live = createLiveFeed({
		read: (sandboxId) => options.store.sandboxes.get(sandboxId),
		...(options.liveRelay === undefined ? {} : { relay: options.liveRelay }),
	});
	const store: ComputeStore = {
		...options.store,
		sandboxes: watchSandboxes(
			options.store.sandboxes,
			(change) => live.publish(change),
			now,
			(record, before) => tellRunners(record, before),
		),
	};
	/**
	 * The sandboxes `where` names but deleted ones, in one read that names the states it wants, so the store never reads
	 * the deleted ones: they are kept, and in a busy account (a GitHub runner pool's) outnumber the rest many times over.
	 * Read whole and parsed, they are enough to run the stack object out of memory.
	 */
	const undeleted = (where: Partial<StoredSandbox>) => store.sandboxes.list(where, { state: LISTED_STATES });
	const rates = options.rates ?? PLACEHOLDER_RATES;
	const limits = options.limits ?? {};
	const mode = options.mode ?? "selfhosted";
	const deploymentDomain = options.sandboxDomain === undefined ? {} : { sandboxDomain: options.sandboxDomain };
	const apiBasePath = (options.apiBasePath ?? "/v1").replace(/\/+$/, "");
	const startHoldMs = options.startHoldMs ?? START_HOLD_MS;
	const startPollMs = options.startPollMs ?? START_POLL_MS;
	/**
	 * The base image index as last read (image patching on), for the views, which answer synchronously: the routes that
	 * answer sandboxes or snapshots read it first (`BASE_ROUTES`). One that fails to read keeps the last one read.
	 */
	let baseIndex: BaseImageIndex | undefined;
	const refreshBase = async (): Promise<void> => {
		if (options.baseImages === undefined) return;
		baseIndex = (await options.baseImages.index().catch(() => undefined)) ?? baseIndex;
	};
	const requireImagePatching = (): BaseImages => {
		if (options.baseImages === undefined) {
			throw new KantelError("not_supported", "Image patching is off on this deployment (KANTEL_IMAGE_PATCHING)");
		}
		return options.baseImages;
	};
	/** How far behind a recorded base is, while image patching is on and the index knows its image. */
	const baseView = (base: string | undefined): computeSchema.SandboxBase | undefined =>
		options.baseImages === undefined || baseIndex === undefined || base === undefined
			? undefined
			: baseStatus(baseIndex, baseImageOf(base), base, now());
	const { sealer } = options;
	/**
	 * How `once` keeps an answer holding a webhook's signing secret: sealed, as any secret answer. Without a key it is kept
	 * as the webhook's own secret is, so such a deployment's retries are answered as they were.
	 */
	const webhookSecretAnswer = sealer === undefined ? {} : { secret: true as const };
	const requireSealer = (): Sealer => {
		if (sealer === undefined) throw new KantelError("not_supported", PROTECTED_VALUES_UNSUPPORTED);
		return sealer;
	};

	/** Each sandbox's queue of lifecycle work; settled promises, so a failure doesn't stop the next. */
	const pending = new Map<string, Promise<void>>();
	/** The commands this gateway is waiting for, and what ends each wait. */
	const runningCommands = new Map<string, AbortController>();
	const background = new Set<Promise<unknown>>();
	/** Idempotent calls working on this gateway, by their key's ID, with their request's fingerprint. */
	const inflight = new Map<string, { readonly fingerprint: string; readonly promise: Promise<unknown> }>();
	/** Each sandbox's readings, and each host's, as they came (`recordUsage`); in this process's memory. */
	const sandboxSeries = createUsageSeries();
	const hostSeries = createUsageSeries();
	/** When each sandbox was last read by running a command in it (the fallback, `readUsage`). */
	const fallbackReadAt = new Map<string, number>();
	/** The newest point of each sandbox's series the metrics export has looked at (taking those not passed on). */
	const exportedUntil = new Map<string, number>();
	/** When each host's last tick arrived, by this process's clock: whether it is reporting. */
	const tickArrivedAt = new Map<string, number>();
	/**
	 * The newest tick taken from each host that numbers them (`ReportedUsage.seq`, `usage-acks`), in each of its
	 * sampler's recent runs (`MAX_RUNS_KEPT`, newest last): one sent again after a reconnect, at or before it, is
	 * acknowledged without being taken twice. By run, so a late tick of a host's old run (passed on from another replica)
	 * never moves its new run's back. A run's ticks are taken in order (`ingestInTurn`), so every one at or before it is in.
	 */
	const takenSeq = new Map<string, Map<string, number>>();
	/**
	 * Each host's numbered ticks that couldn't be taken (the store failing), oldest first, with every numbered tick after
	 * them: taken in order before anything newer (`ingestInTurn`).
	 */
	const heldUsage = new Map<string, HeldUsage[]>();
	/** Up to when the backend's own ticks (the stub's) are in. */
	let pulledUntil = Number.NEGATIVE_INFINITY;
	/** The stub's past ticks being taken (`catchUpUsage`), if they are. */
	let replaying: Promise<void> | undefined;
	let settledAt = Number.NEGATIVE_INFINITY;
	/** This process, as the owner of the usage ticks it claims to export (`StoredUsageClaim.owner`). */
	const usageOwner = crypto.randomUUID();
	let claimsSweptAt = Number.NEGATIVE_INFINITY;
	/** Cursor and last completed full-pass time for background pruning of deleted sandboxes' egress rows. */
	let egressPruneSeq = 0;
	let egressPrunedAt = Number.NEGATIVE_INFINITY;
	let pruningEgress = false;
	/** When `expireSnapshots` last began a pass. */
	let snapshotsExpiredAt = Number.NEGATIVE_INFINITY;
	/** When `keepEverySnapshotsCopies` last began a pass. */
	let copiesKeptAt = Number.NEGATIVE_INFINITY;
	/** When this process may first expire snapshots (`snapshotExpiryDelayMs` after it started). */
	const expiryStartsAt = now() + (options.snapshotExpiryDelayMs ?? SNAPSHOT_EXPIRY_START_DELAY_MS);
	/** How long a host may be away before it is lost (`markLostHosts`). */
	const hostLostAfter = options.hostLostAfterMs ?? HOST_LOST_AFTER_MS;
	if (!Number.isFinite(hostLostAfter) || hostLostAfter <= 0) throw new Error("hostLostAfterMs is a positive duration");
	/**
	 * When this process started, as far as losing hosts goes: a host's time away counts from here at the earliest, so one
	 * that was away only while the control plane was down (a restart, an upgrade) has the whole deadline to come back.
	 */
	const lossCountsFrom = now();
	/** When `markLostHosts` last began a pass. */
	let lostCheckedAt = Number.NEGATIVE_INFINITY;
	/** When `markLostHosts` last settled every loss begun and not finished (`LOSS_RECOVERY_MS`). */
	let lossesRecoveredAt = Number.NEGATIVE_INFINITY;
	/** Whether a `markLostHosts` pass is under way here: one at a time. */
	let markingLost = false;
	/** This process, as the owner of the expiry marks it makes (`markExpiring`). */
	const retireOwner = crypto.randomUUID();
	/** Set by `close`: a claim sweep under way stops. */
	let closing = false;
	/** The sweep scan currently running on this service, so overlapping ticks coalesce rather than piling up. */
	let sweeping: Promise<void> | undefined;
	/** Stops a sweep here began that are still under way, whichever pass began them: what a sweep's `wait: "stops"` waits for. */
	const sweepStops = new Set<Promise<unknown>>();
	/** Sandboxes whose stuck move or upgrade settlement is currently in flight on this service. */
	const settling = new Set<string>();
	/** Aborted by `close`: a wait on a command's end here (`awaitedEnd`, `finish`'s retries) is let go. */
	const closed = new AbortController();
	/** Waits `ms`, or until `close`. */
	const pauseUnlessClosed = (ms: number): Promise<void> =>
		new Promise<void>((resolve) => {
			if (closed.signal.aborted) return resolve();
			const done = () => {
				clearTimeout(timer);
				closed.signal.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			closed.signal.addEventListener("abort", done, { once: true });
		});

	/** The held follows of commands on this gateway (`followCommand`). */
	const follows = createCommandFollows({
		backend,
		closed: closed.signal,
		awaited: (commandId) => runningCommands.has(commandId),
		fetched: fetchedCommand,
		recorded: recordedOutput,
		now,
	});

	/** A timestamp after `previous`, for a field that must move on with every write whatever the gateways' clocks say. */
	const later = (previous: number | undefined) => Math.max(now(), (previous ?? 0) + 1);

	const keepGoing = (work: Promise<unknown>) => {
		const tracked: Promise<unknown> = work.catch(() => undefined).finally(() => background.delete(tracked));
		background.add(tracked);
	};

	/**
	 * Each sandbox's use this gateway has seen (`noteActivity`): its latest use, the latest the store has taken, when it
	 * last tried a write (the throttle's window) and the write on its way. A use stays here until a write of it succeeds,
	 * so one held back, in flight or failed still counts for the sweep's idle stop, and a failed one is tried again.
	 */
	const activity = new Map<string, { latest: number; persisted: number; tried: number; writing?: Promise<void> }>();

	/**
	 * Writes `at` as the sandbox's `lastActiveAt`, while it runs with an idle stop and has no later use recorded: true
	 * once the store has it (or doesn't need it), false if the write failed.
	 */
	const writeActivity = (sandboxId: string, at: number): Promise<boolean> =>
		store.sandboxes
			.update(sandboxId, (current) =>
				current.state !== "running" ||
				current.idleStopMinutes === undefined ||
				current.idleStopMinutes === null ||
				(current.lastActiveAt ?? Number.NEGATIVE_INFINITY) >= at
					? undefined
					: { ...current, lastActiveAt: at },
			)
			.then(
				() => true,
				() => false,
			);

	/** Writes a sandbox's latest use, marking it taken only once the write succeeds. */
	function persistActivity(
		sandboxId: string,
		seen: { latest: number; persisted: number; tried: number; writing?: Promise<void> },
	) {
		const at = seen.latest;
		seen.tried = now();
		const writing = writeActivity(sandboxId, at).then((ok) => {
			if (ok) seen.persisted = Math.max(seen.persisted, at);
			if (seen.writing === writing) seen.writing = undefined;
		});
		seen.writing = writing;
		return writing;
	}

	function noteActivity(sandboxId: string): void {
		const at = now();
		let seen = activity.get(sandboxId);
		if (seen === undefined) {
			seen = { latest: at, persisted: Number.NEGATIVE_INFINITY, tried: Number.NEGATIVE_INFINITY };
			activity.set(sandboxId, seen);
		} else seen.latest = Math.max(seen.latest, at);
		// Within the window, or with a write on its way, it's held for the sweep after it.
		if (seen.writing !== undefined || at - seen.tried < ACTIVITY_WRITE_MS) return;
		keepGoing(persistActivity(sandboxId, seen));
	}

	/** The latest use this gateway saw of a sandbox, stored or not, for the sweep's idle stop. */
	const seenActivity = (sandboxId: string): number | undefined => activity.get(sandboxId)?.latest;

	/**
	 * Writes the use held back (or whose write failed) once its window has passed, and forgets sandboxes whose latest use
	 * is stored and that were quiet for a window. A write still on its way is left to finish: the sweep counts its use
	 * from here meanwhile (`seenActivity`), so a slow store doesn't hold the sweep up.
	 */
	async function flushActivity(): Promise<void> {
		const at = now();
		const writes: Promise<unknown>[] = [];
		for (const [sandboxId, seen] of activity) {
			if (seen.writing !== undefined || at - seen.tried < ACTIVITY_WRITE_MS) continue;
			if (seen.latest <= seen.persisted) {
				activity.delete(sandboxId);
				continue;
			}
			writes.push(persistActivity(sandboxId, seen));
		}
		await Promise.all(writes);
	}

	// GitHub Actions runners: the broker, acting through each integration's own key with the handlers below.
	const runnerSettings = options.githubRunners;
	/** What an internal call to a handler is given for its request: the broker's calls come from no request. */
	const internalRequest = () => new Request("http://kantel.internal/github-runners");
	const answered = <T>(value: T | Response): T => {
		if (value instanceof Response)
			throw new KantelError("unavailable", "A handler answered a raw response to the broker");
		return value;
	};
	/**
	 * Tells the broker what a sandbox's change means to it: a runner's own that runs or failed to start, and any that left
	 * its host, whose room another may take. One that was never on a host gave nothing back.
	 */
	function tellRunners(record: StoredSandbox, before: StoredSandbox | undefined): void {
		if (runnerSettings === undefined || before === undefined || before.state === record.state) return;
		const integration = record.labels?.[RUNNER_LABEL];
		if (integration !== undefined && record.createdBy.kind === "api_key") {
			if (record.state === "running" || (record.state === "error" && before.state === "starting")) {
				const refused = record.placementReason !== undefined && WAITING_REASONS.has(record.placementReason);
				githubRunners.moved(integration, record.createdBy.id, record.id, refused);
			}
		}
		if (record.hostId !== undefined && OFF_HOST.has(record.state) && before.state !== "stopped") {
			githubRunners.freed({ hostId: record.hostId, ...pooled(record.poolId), accountId: record.accountId });
		}
	}
	/** A host connected or takes sandboxes again: there may be room on it for many runners. */
	async function tellRunnersOfHost(hostId: string): Promise<void> {
		if (runnerSettings === undefined) return;
		const host = await store.hosts.get(hostId);
		githubRunners.freed({ hostId, ...pooled(host?.poolId), many: true });
	}
	const githubRunners = createGithubRunners({
		store,
		now,
		sealer: requireSealer,
		principalOf: (keyId) => liveKeyPrincipal(store, keyId, now()),
		// Ending runners outlives the key: revoking it stops new runners, not the deletion of those it made.
		cleanupPrincipalOf: async (keyId) => {
			const key = await store.apiKeys.get(keyId);
			return key === undefined ? undefined : cleanupPrincipal(key);
		},
		github:
			runnerSettings?.app ??
			((credentials) =>
				createGithubApp({
					...credentials,
					now,
					...(runnerSettings?.fetch === undefined ? {} : { fetch: runnerSettings.fetch }),
				})),
		wakeAt: async (at) => {
			runnersDueAt = Math.min(runnersDueAt, at);
			await options.wakeAt?.(at);
		},
		roomAt: async ({ hostId, poolId }) => {
			const [host, pool] = await Promise.all([
				store.hosts.get(hostId),
				poolId === undefined ? undefined : store.pools.get(poolId),
			]);
			// What a host that takes no more gives back is room for nobody.
			if (host === undefined || host.state === "draining" || host.state === "revoked") return undefined;
			return { labels: host.labels, counted: pool?.vcpusPerCpu !== undefined };
		},
		...(runnerSettings?.log === undefined ? {} : { log: runnerSettings.log }),
		// A webhook's pass runs after its answer, tracked, so `idle()` waits for it.
		background: keepGoing,
		place: (record) => placeRunnerKinds(record),
		sandboxes: {
			async create(principal, body) {
				return answered(await handlers.createSandbox(principal, { params: {}, query: {}, body }, internalRequest()));
			},
			async get(principal, sandboxId) {
				try {
					return answered(
						await handlers.getSandbox(
							principal,
							{ params: { sandboxId }, query: {}, body: undefined },
							internalRequest(),
						),
					);
				} catch (error) {
					if (error instanceof KantelError && error.code === "not_found") return undefined;
					throw error;
				}
			},
			async delete(principal, sandboxId) {
				answered(
					await handlers.deleteSandbox(
						principal,
						{ params: { sandboxId }, query: {}, body: undefined },
						internalRequest(),
					),
				);
			},
			async exec(principal, sandboxId, command, timeoutMs) {
				// As root, as a pool's `beforeCommit` is documented to run (stopping Docker, say), whatever the image's default
				// user: only this internal call can ask for that, never a caller's command.
				const { sandbox } = await sandboxFor(principal, sandboxId, "exec");
				const ran = await runCommandOnce(principal, sandbox.id, { command, timeoutMs }, { asRoot: true });
				return ran.exitCode ?? 1;
			},
			async commit(principal, sandboxId, disk) {
				answered(
					await handlers.commitStickyDisk(
						principal,
						{ params: { sandboxId, stickyDiskId: disk }, query: {}, body: undefined },
						internalRequest(),
					),
				);
			},
			async run(principal, sandboxId, command, env) {
				const started = answered(
					await handlers.runCommand(
						principal,
						{ params: { sandboxId }, query: {}, body: { command, env, detached: true } },
						internalRequest(),
					),
				);
				return started.id;
			},
			async commandRunning(principal, sandboxId, commandId) {
				try {
					const command = answered(
						await handlers.getCommand(
							principal,
							{ params: { sandboxId, commandId }, query: {}, body: undefined },
							internalRequest(),
						),
					);
					return command.state === "running";
				} catch (error) {
					if (error instanceof KantelError && error.code === "not_found") return false;
					return undefined;
				}
			},
			async listMadeBy(accountId, keyId, labels) {
				return (await undeleted({ accountId }))
					.filter(
						(sandbox) =>
							sandbox.state !== "deleted" &&
							sandbox.createdBy.kind === "api_key" &&
							sandbox.createdBy.id === keyId &&
							Object.entries(labels).every(([key, value]) => sandbox.labels?.[key] === value),
					)
					.map((sandbox) => ({ id: sandbox.id, createdAt: sandbox.createdAt }));
			},
		},
	});
	/** When the sweep next runs the broker's pass (`tickGithubRunners` moves it on). */
	let runnersDueAt = 0;
	const requireGithubRunners = (): void => {
		if (runnerSettings === undefined) throw new KantelError("not_supported", GITHUB_RUNNERS_OFF);
	};
	/** The account's integration `id`, for a caller who may administer it; `not_found` for any other. */
	async function githubRunnersFor(principal: Principal, id: string): Promise<StoredGithubRunners> {
		requireGithubRunners();
		const record = await store.githubRunners.get(id);
		if (record === undefined || record.retiringAt !== undefined) {
			throw new KantelError("not_found", "No such GitHub runner integration");
		}
		const { role } = await actingAccount(store, principal, record.accountId).catch(() => {
			throw new KantelError("not_found", "No such GitHub runner integration");
		});
		requireScope(principal, "account:admin", role);
		return record;
	}
	const githubWebhookUrl = async (request: Request, id: string) =>
		`${(await publicUrlView(request)).publicUrl}${apiBasePath}/github-runners/${id}/webhook`;
	/** Checks a pool list: labels unique, and each template one the account has. */
	async function checkPools(accountId: string, pools: readonly RunnerPool[]): Promise<void> {
		const labels = new Set<string>();
		const capabilities = await backend.capabilities();
		const presets = [...capabilities.sizes, ...capabilities.hosts.flatMap((host) => host.sizes ?? [])];
		for (const pool of pools) {
			if (labels.has(pool.label)) throw new KantelError("invalid", `Two pools have the label ${pool.label}`);
			labels.add(pool.label);
			// The constraints a create holds the shape to, its hosts' preset sizes included, so a pool that can never make a
			// runner is refused now.
			checkShape("microvm", pool.resources, presets);
			checkDisk("microvm", pool.resources.diskGb);
			await templates.templateIn(accountId, pool.template);
			if ((pool.stickyDisks?.length ?? 0) > 0) {
				requireSticky();
				const attached = await stickyDisksFor(accountId, pool.stickyDisks ?? []);
				// A kind's runners are made in its pool, and a sticky disk is attached only in its own.
				const held = pool.poolId === undefined ? undefined : await poolOfStickyDisks(attached, await ensureHosts());
				if (held !== undefined && held.poolId !== pool.poolId) {
					throw new KantelError(
						"invalid",
						`The sticky disk ${held.disk} is in pool ${await poolName(held.poolId)}, not ${pool.label}'s pool ${await poolName(pool.poolId ?? "")}: a runner kind's sticky disks are in its pool`,
					);
				}
			}
		}
	}
	/** Makes an integration of a GitHub App, and the API key its runners act through. */
	async function connectGithub(
		principal: Principal,
		acting: Awaited<ReturnType<typeof actingAccount>>,
		id: string,
		app: Pick<StoredGithubRunners, "name" | "appId" | "owner" | "scope" | "pools"> & {
			readonly runnerGroupId?: number;
			readonly repositories?: readonly string[];
			readonly privateKey: string;
			/** The one its App has already; absent, a new one. */
			readonly webhookSecret?: string;
		},
	): Promise<{ readonly record: StoredGithubRunners; readonly webhookSecret: string }> {
		// Its key acts for runners with what a create, a command and a delete need, and a commit where a pool commits,
		// and no more.
		const scopes = githubRunnerScopes(app.pools);
		requireGrantable(principal, scopes);
		const sealed = await githubRunners.seal(id, app.privateKey, app.webhookSecret);
		const { prefix, hash } = await newApiKeySecret();
		const t = now();
		const key: StoredApiKey = {
			id: randomId("key"),
			accountId: acting.account.id,
			name: `GitHub runners: ${app.name}`.slice(0, 100),
			prefix,
			scopes,
			sandboxIds: undefined,
			createdBy: actorOf(principal),
			createdAt: t,
			expiresAt: undefined,
			// Its secret is never shown: only the broker acts as it, by its ID.
			secretHash: hash,
			ownerUserId: principal.userId,
			...boundTo(acting),
		};
		await store.apiKeys.put(key);
		await holdKey(key);
		const record: StoredGithubRunners = {
			id,
			accountId: acting.account.id,
			name: app.name,
			appId: app.appId,
			owner: app.owner,
			scope: app.scope,
			...(app.runnerGroupId === undefined ? {} : { runnerGroupId: app.runnerGroupId }),
			...(app.repositories === undefined ? {} : { repositories: [...app.repositories] }),
			pools: app.pools,
			enabled: true,
			keyId: key.id,
			privateKey: sealed.privateKey,
			webhookSecret: sealed.webhookSecret,
			createdAt: t,
			updatedAt: t,
		};
		await store.githubRunners.put(record);
		// Arm the idle tick so reconcile and cleanup run even if the first webhooks are missed or unmatched.
		await wake(t + IDLE_TICK_MS);
		return { record, webhookSecret: sealed.secret };
	}
	/** Forgets an account's GitHub runner records: its sandboxes and keys go with it. */
	const forgetGithubRunners = (accountId: string): Promise<void> => githubRunners.forgetAccount(accountId);
	/**
	 * Gives an integration's broker key the scope its runners' sticky disk commits need, when it lacks it: only from a
	 * caller who may grant that scope, and never to a revoked key, which stays as it is.
	 */
	async function grantRunnerCommits(principal: Principal, keyId: string): Promise<void> {
		const key = await store.apiKeys.get(keyId);
		if (key === undefined || key.revokedAt !== undefined || key.scopes.includes(GITHUB_RUNNER_COMMIT_SCOPE)) return;
		requireGrantable(principal, [GITHUB_RUNNER_COMMIT_SCOPE]);
		await store.apiKeys.update(keyId, (current) =>
			current.revokedAt !== undefined || current.scopes.includes(GITHUB_RUNNER_COMMIT_SCOPE)
				? undefined
				: { ...current, scopes: [...current.scopes, GITHUB_RUNNER_COMMIT_SCOPE] },
		);
	}

	/** What the broker logs: the deployment's runner log, else the process's. */
	const runnerLog = (message: string): void => (runnerSettings?.log ?? console.log)(`[github-runners] ${message}`);
	/**
	 * The pool a runner kind with none goes in, and why. The pool its sticky disks are in, where its runners went before
	 * kinds were in pools; else the one pool whose hosts its `hostLabels` select, of the hosts that could run its runners
	 * (microVM hosts its integration's runners may use, the account's own first, as placement prefers them); else, with
	 * no labels or labels that select hosts in several pools or none, the default pool its runners went to before: the
	 * account's own default where one of its hosts there could run them, else the deployment's where it may use that.
	 * Judged on the hosts as they are, not whether each is online now, so a host away for a moment doesn't move it. A
	 * failed read rejects, so the kind is placed on a later try rather than from what couldn't be read.
	 */
	async function kindPool(
		accountId: string,
		/** Whether its runners may run on the deployment's shared hosts (`mayShare` of its integration's key). */
		shared: boolean,
		kind: RunnerPool,
	): Promise<{ readonly poolId: string; readonly why: string }> {
		const hosts = await ensureHosts();
		if ((kind.stickyDisks?.length ?? 0) > 0) {
			// A disk gone, or two in different pools, says nothing of a pool; any other failure is thrown.
			const settled = (error: unknown) => {
				if (error instanceof KantelError && (error.code === "not_found" || error.code === "invalid")) return undefined;
				throw error;
			};
			const attached = await stickyDisksFor(accountId, kind.stickyDisks ?? []).catch(settled);
			const held = attached === undefined ? undefined : await poolOfStickyDisks(attached, hosts).catch(settled);
			if (held !== undefined) return { poolId: held.poolId, why: `its sticky disk ${held.disk} is there` };
		}
		const labels = Object.entries(kind.hostLabels ?? {});
		const could = hosts.filter(
			(host) =>
				host.state !== "revoked" &&
				host.tiers.includes("microvm") &&
				(host.accountId === accountId || (shared && host.accountId === undefined)) &&
				labels.every(([name, value]) => host.labels[name] === value),
		);
		const fallback = async (why: string) => {
			const choice = await placementPool(accountId, undefined, hosts, shared);
			const ran = (poolId: string | undefined) => poolId !== undefined && could.some((host) => host.poolId === poolId);
			const poolId = ran(choice.own) ? choice.own : ran(choice.shared) ? choice.shared : (choice.own ?? choice.shared);
			return { poolId: poolId ?? (await pools.defaultPool(accountId)).id, why };
		};
		if (labels.length === 0) return fallback("it has no host labels, so it went in the default pool");
		const own = could.filter((host) => host.accountId === accountId);
		const selected = unique((own.length > 0 ? own : could).flatMap((host) => host.poolId ?? []));
		const [only] = selected;
		if (selected.length === 1 && only !== undefined) return { poolId: only, why: "its host labels select hosts there" };
		return fallback(
			selected.length === 0
				? "its host labels select no host, so it went in the default pool"
				: "its host labels select hosts in several pools, so it went in the default pool",
		);
	}
	/**
	 * `kinds` each in a pool: one already in one stays there, one `current` has (by label) stays in that one's, and a new
	 * one goes where `kindPool` says.
	 */
	async function placedKinds(
		accountId: string,
		shared: boolean,
		kinds: readonly RunnerPool[],
		current: readonly RunnerPool[],
		/** The integration, by ID or name, for the log. */
		integration: string,
	): Promise<RunnerPool[]> {
		const placed: RunnerPool[] = [];
		for (const kind of kinds) {
			const kept = kind.poolId ?? current.find((other) => other.label === kind.label)?.poolId;
			if (kept !== undefined && (await store.pools.get(kept)) !== undefined) {
				placed.push({ ...kind, poolId: kept });
				continue;
			}
			const { poolId, why } = await kindPool(accountId, shared, kind);
			runnerLog(`${integration}: runner kind ${kind.label} is in pool ${await poolName(poolId)}: ${why}`);
			placed.push({ ...kind, poolId });
		}
		return placed;
	}
	/**
	 * Puts an integration's kinds that have no pool (kept before kinds were in pools, or whose pool went) in one, once:
	 * a kind given a pool meanwhile keeps it. Answers the record as it is then; one that couldn't be placed now is
	 * answered as it was, and placed on a later read.
	 */
	async function placeRunnerKinds(record: StoredGithubRunners): Promise<StoredGithubRunners> {
		const live = await Promise.all(
			record.pools.map(async (kind) => kind.poolId !== undefined && (await store.pools.get(kind.poolId)) !== undefined),
		);
		if (live.every(Boolean)) return record;
		try {
			const lacking = record.pools.filter((_kind, at) => live[at] !== true).map(({ poolId: _pool, ...kind }) => kind);
			const key = await store.apiKeys.get(record.keyId);
			const shared = key === undefined || (await mayShare(keyPrincipal(key)));
			const placed = await placedKinds(record.accountId, shared, lacking, [], record.id);
			// Only a kind still as it was read: one placed or moved meanwhile keeps that.
			const seen = new Map(record.pools.map((kind) => [kind.label, kind.poolId]));
			const updated = await store.githubRunners.update(record.id, (current) => {
				let changed = false;
				const kinds = current.pools.map((kind) => {
					const into = placed.find((other) => other.label === kind.label)?.poolId;
					if (into === undefined || !seen.has(kind.label) || seen.get(kind.label) !== kind.poolId) return kind;
					changed = true;
					return { ...kind, poolId: into };
				});
				return changed ? { ...current, pools: kinds } : undefined;
			});
			return updated ?? (await store.githubRunners.get(record.id)) ?? record;
		} catch (error) {
			runnerLog(
				`${record.id}: its runner kinds couldn't be put in pools yet: ${error instanceof Error ? error.message : String(error)}`,
			);
			return record;
		}
	}

	/** GitHub runner kinds as the account pools' `runners` read and write them: kept with their integrations. */
	const poolRunners: PoolRunners = {
		async of(owner, list) {
			const byPool = new Map<string, computeSchema.GithubRunnerKind[]>();
			for (const found of await store.githubRunners.list({ accountId: owner })) {
				if (found.retiringAt !== undefined) continue;
				const record = await placeRunnerKinds(found);
				for (const kind of record.pools) {
					if (kind.poolId === undefined || !list.some((pool) => pool.id === kind.poolId)) continue;
					byPool.set(kind.poolId, [...(byPool.get(kind.poolId) ?? []), kindView(record.id, kind)]);
				}
			}
			return byPool;
		},
		async in(pool) {
			const labels: string[] = [];
			const integrations =
				pool.owner === OPERATOR_POOLS
					? await store.githubRunners.list()
					: await store.githubRunners.list({ accountId: pool.owner });
			for (const found of integrations) {
				if (found.retiringAt !== undefined) continue;
				const record = await placeRunnerKinds(found);
				for (const kind of record.pools) if (kind.poolId === pool.id) labels.push(kind.label);
			}
			return labels;
		},
		async set(principal, pool, kinds) {
			requireGithubRunners();
			const accountId = pool.owner;
			// The integrations the call names, each the account's, and those with kinds in the pool now, which it replaces.
			const records = new Map<string, StoredGithubRunners>();
			for (const id of unique(kinds.map((kind) => kind.integration))) {
				const found = await store.githubRunners.get(id);
				if (found === undefined || found.retiringAt !== undefined || found.accountId !== accountId) {
					throw new KantelError("not_found", `No GitHub runner integration ${id} in the pool's account`);
				}
				records.set(id, await placeRunnerKinds(found));
			}
			for (const found of await store.githubRunners.list({ accountId })) {
				if (found.retiringAt !== undefined || records.has(found.id)) continue;
				const record = await placeRunnerKinds(found);
				if (record.pools.some((kind) => kind.poolId === pool.id)) records.set(found.id, record);
			}
			/** Each integration's kinds in the pool from now: the call's, a label it has in another pool moving here. */
			const mine = (id: string): RunnerPool[] =>
				kinds
					.filter((kind) => kind.integration === id)
					.map(({ integration: _integration, ...kind }) => ({ ...kind, poolId: pool.id }));
			const merged = (id: string, current: readonly RunnerPool[]): RunnerPool[] => {
				const here = mine(id);
				const labels = new Set(here.map((kind) => kind.label));
				return [...current.filter((kind) => kind.poolId !== pool.id && !labels.has(kind.label)), ...here];
			};
			// Every integration's kinds checked as they would be, before any is written.
			for (const [id, record] of records) {
				const next = merged(id, record.pools);
				if (next.length > MAX_RUNNER_KINDS) {
					throw new KantelError("invalid", `${record.name} would have more than ${MAX_RUNNER_KINDS} runner kinds`);
				}
				await checkPools(accountId, next);
				// Kinds that commit need the key to commit, given it first, as the integration's own update does.
				if (poolsCommit(next)) await grantRunnerCommits(principal, record.keyId);
			}
			// Each integration's write merges into its kinds as they are then, held to the limit again. Each is atomic; a call
			// changing several integrations writes them one after another.
			for (const id of records.keys()) {
				await store.githubRunners.update(id, (current) => {
					if (current.retiringAt !== undefined) return undefined;
					const next = merged(id, current.pools);
					if (next.length > MAX_RUNNER_KINDS) {
						throw new KantelError("invalid", `${current.name} would have more than ${MAX_RUNNER_KINDS} runner kinds`);
					}
					return { ...current, pools: next, updatedAt: now() };
				});
			}
		},
	};

	// Sticky disks.
	const requireSticky = (): void => {
		if (options.stickyDisks !== true || backend.commitStickyDisk === undefined) {
			throw new KantelError("not_supported", STICKY_DISKS_OFF);
		}
	};
	/** The account's sticky disk by ID or name; `not_found` for any other. */
	async function stickyDiskIn(accountId: string, ref: string): Promise<StoredStickyDisk> {
		const byId = ref.startsWith("sdk_") ? await store.stickyDisks.get(ref) : undefined;
		const named =
			byId?.accountId === accountId ? undefined : await store.stickyDiskNames.get(stickyDiskNameId(accountId, ref));
		const disk = byId?.accountId === accountId ? byId : named && (await store.stickyDisks.get(named.diskId));
		if (disk === undefined || disk.deletedAt !== undefined) throw new KantelError("not_found", "No such sticky disk");
		return disk;
	}
	/**
	 * A create's sticky disks, checked: each the account's, once, at a path the guest takes for a mount (absolute, clean,
	 * not its system's own: `MOUNT_SYSTEM_PATHS`), apart from the others and from the sandbox's read-only mounts.
	 */
	async function stickyDisksFor(
		accountId: string,
		inputs: readonly computeSchema.SandboxStickyDiskInput[],
		mountPaths: readonly string[] = [],
	): Promise<computeSchema.SandboxStickyDisk[]> {
		const disks: computeSchema.SandboxStickyDisk[] = [];
		const meets = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
		for (const input of inputs) {
			const path = input.path.replace(/\/+$/, "") || "/";
			const unclean = path.split("/").some((part, at) => at > 0 && (part === "" || part === "." || part === ".."));
			if (
				path === "/" ||
				unclean ||
				MOUNT_SYSTEM_PATHS.some((reserved) => path === reserved || path.startsWith(`${reserved}/`))
			) {
				throw new KantelError("invalid", `A sticky disk can't be mounted at ${input.path}`);
			}
			if (mountPaths.some((mount) => meets(mount, path))) {
				throw new KantelError("invalid", `A sticky disk at ${path} would meet one of the sandbox's mounts`);
			}
			const disk = await stickyDiskIn(accountId, input.disk);
			if (disks.some((other) => other.diskId === disk.id)) {
				throw new KantelError("invalid", `${disk.name} is attached twice`);
			}
			if (disks.some((other) => meets(other.path, path))) {
				throw new KantelError("invalid", `Two sticky disks can't be mounted at ${path} and inside each other`);
			}
			disks.push({ diskId: disk.id, name: disk.name, path, state: "pending" });
		}
		return disks;
	}
	/** What a create sends its backend for the sandbox's sticky disks: each one's size, read now. */
	async function stickySpecOf(sandbox: StoredSandbox): Promise<{ stickyDisks?: BackendStickyDisk[] }> {
		if (sandbox.stickyDisks === undefined || sandbox.stickyDisks.length === 0) return {};
		const specs: BackendStickyDisk[] = [];
		for (const attached of sandbox.stickyDisks) {
			const disk = await store.stickyDisks.get(attached.diskId);
			if (disk === undefined || disk.deletedAt !== undefined) {
				throw new KantelError("not_found", `The sticky disk ${attached.name} was deleted`);
			}
			// Its head, which placement prefers a host holding (docs/design/disk-store.md, 2d).
			specs.push({
				diskId: disk.id,
				path: attached.path,
				sizeGiB: disk.sizeGb,
				...(disk.head === undefined ? {} : { version: disk.head }),
			});
		}
		return { stickyDisks: specs };
	}
	/**
	 * A sandbox's sticky disks once its backend answered: what it reported for each, `failed` for one it didn't, and those
	 * its host has that the record doesn't name.
	 */
	const stickyAfter = (
		stored: readonly computeSchema.SandboxStickyDisk[],
		reported: readonly BackendStickyDiskStatus[] | undefined,
	): computeSchema.SandboxStickyDisk[] => [
		...stored.map((disk) => {
			const status = reported?.find((candidate) => candidate.diskId === disk.diskId);
			if (status === undefined) {
				return disk.state === "pending"
					? { ...disk, state: "failed" as const, reason: "Its host didn't attach it" }
					: disk;
			}
			const { version: _version, reason: _reason, ...rest } = disk;
			return {
				...rest,
				...(status.version === undefined ? {} : { version: status.version }),
				state: status.state,
				...(status.reason === undefined ? {} : { reason: status.reason }),
			};
		}),
		// Disks its host has that the record doesn't name: inherited from the snapshot it was made from. Named by ID until
		// a commit or get reads the disk; a commit checks the disk is the sandbox's account's.
		...(reported ?? [])
			.filter((status) => !stored.some((disk) => disk.diskId === status.diskId))
			.map((status) => ({
				diskId: status.diskId,
				name: status.diskId,
				path: status.path,
				...(status.version === undefined ? {} : { version: status.version }),
				state: status.state,
				...(status.reason === undefined ? {} : { reason: status.reason }),
			})),
	];
	const stickyVersionView = (version: StoredStickyDiskVersion): computeSchema.StickyDiskVersion => ({
		id: version.id,
		...(version.parent === undefined ? {} : { parent: version.parent }),
		hostId: version.hostId,
		sandboxId: version.sandboxId,
		sizeBytes: version.sizeBytes,
		allocatedBytes: version.allocatedBytes,
		createdAt: version.createdAt,
	});
	/** A sticky disk as the API answers it, with the newest of `versions`, its own. */
	function stickyDiskView(
		disk: StoredStickyDisk,
		versions: readonly StoredStickyDiskVersion[],
	): computeSchema.StickyDisk {
		return {
			id: disk.id,
			accountId: disk.accountId,
			name: disk.name,
			...(disk.description === undefined ? {} : { description: disk.description }),
			sizeGb: disk.sizeGb,
			...(disk.head === undefined ? {} : { head: disk.head }),
			versions: [...versions]
				.sort((a, b) => b.seq - a.seq)
				.slice(0, STICKY_VERSIONS_LISTED)
				.map(stickyVersionView),
			...pooled(disk.poolId),
			createdAt: disk.createdAt,
			updatedAt: disk.updatedAt,
		};
	}
	/** The sticky disk by ID or name in an account the caller may act in, with `scope`; `not_found` for any other. */
	async function stickyDiskFor(
		principal: Principal,
		ref: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredStickyDisk> {
		const found = ref.startsWith("sdk_") ? await store.stickyDisks.get(ref) : undefined;
		const byId = found?.deletedAt === undefined ? found : undefined;
		if (byId !== undefined) {
			const { role } = await actingAccount(store, principal, byId.accountId).catch(() => {
				throw new KantelError("not_found", "No such sticky disk");
			});
			requireScope(principal, scope, role);
			return byId;
		}
		const { account, role } = await actingAccount(store, principal, undefined);
		requireScope(principal, scope, role);
		return stickyDiskIn(account.id, ref);
	}
	/**
	 * Deletes a sticky disk: a tombstone, with its name's claim released, so it is gone to callers and to a commit from
	 * now on and its name is free; then its catalogue versions, and its versions on the hosts there are now. The tombstone
	 * is kept (`STICKY_TOMBSTONE_MS`) for the sweep to delete its versions from hosts again, so a host away now, or a
	 * commit finishing meanwhile, leaves nothing behind.
	 */
	async function deleteStickyDiskNow(diskId: string): Promise<void> {
		if ((await store.stickyDiskWrites.tombstone(diskId, now())) === undefined) return;
		for (const version of await store.stickyDiskVersions.list({ diskId })) {
			await store.stickyDiskVersions.delete(version.id);
		}
		await diskHolders.forget("sticky", diskId);
		await backend.deleteStickyDisk?.(diskId).catch(() => undefined);
	}
	/**
	 * Deletes an account's sticky disks, as a delete does: their sandboxes go with the account, and their tombstones
	 * outlive it (the fence lets them be written in a closed account), so the sweep still deletes their versions from
	 * hosts that were away. A disk made since is refused by the fence.
	 */
	async function forgetStickyDisks(accountId: string): Promise<void> {
		for (const disk of await store.stickyDisks.list({ accountId })) await deleteStickyDiskNow(disk.id);
	}

	/** When the sweep last went over sticky disks. */
	let stickySweptAt = Number.NEGATIVE_INFINITY;
	/**
	 * Deletes deleted sticky disks' versions from every connected host again (a host away at the delete, or a commit
	 * that finished after it), and their catalogue versions a delete stopped before, and forgets tombstones past
	 * `STICKY_TOMBSTONE_MS`. Tombstones of a deleted account's disks too: they outlive it. Then sweeps the holders of
	 * every kind (`DiskHolders.sweep`), and forgets the versions of live disks their hosts no longer hold
	 * (`forgetDroppedStickyVersions`). With sticky disks off and templates on, it sweeps the holders alone: templates'
	 * root filesystems have holders too.
	 */
	async function sweepStickyDisks(): Promise<void> {
		if (options.stickyDisks !== true && options.templates !== true) return;
		const t = now();
		if (t - stickySweptAt < STICKY_SWEEP_EVERY_MS) return;
		stickySweptAt = t;
		if (options.stickyDisks !== true) {
			await diskHolders.sweep(t);
			return;
		}
		const disks = await store.stickyDisks.list();
		if (backend.deleteStickyDisk !== undefined) {
			for (const disk of disks) {
				if (disk.deletedAt === undefined) continue;
				for (const version of await store.stickyDiskVersions.list({ diskId: disk.id })) {
					await store.stickyDiskVersions.delete(version.id);
				}
				await diskHolders.forget("sticky", disk.id);
				await backend.deleteStickyDisk(disk.id).catch(() => undefined);
				if (t - disk.deletedAt > STICKY_TOMBSTONE_MS) await store.stickyDisks.delete(disk.id);
			}
		}
		await diskHolders.sweep(t);
		await forgetDroppedStickyVersions(disks);
	}
	/**
	 * Forgets each version of a live disk that its host, connected and reporting what it holds, no longer holds (it
	 * keeps only its newest few), so a disk lists the versions there are. Never the disk's head, which a later commit
	 * replaces; never on the word of a host that doesn't say what it holds (absent isn't none); never a version
	 * committed within `STICKY_REPORT_GRACE_MS` of the report, which may have been measured before it; and never a version
	 * another host still holds (its holders, `StoredDiskHolder`), which the version's own host's report can't speak for.
	 * Its holders go with it.
	 *
	 * A version without its block map's digest (its map took longer than its commit, or it was committed before maps)
	 * gets the one its host reports.
	 */
	async function forgetDroppedStickyVersions(disks: readonly StoredStickyDisk[]): Promise<void> {
		if (backend.stickyHoldings === undefined) return;
		const live = disks.filter((disk) => disk.deletedAt === undefined);
		if (live.length === 0) return;
		const reports = new Map<
			string,
			{ readonly reportedAt: number; readonly held: ReadonlySet<string>; readonly digests: ReadonlyMap<string, string> }
		>();
		for (const report of await backend.stickyHoldings()) {
			if (report.disks === undefined) continue;
			const held = new Set(report.disks.flatMap((disk) => disk.versions.map((version) => `${disk.diskId}/${version}`)));
			const digests = new Map(
				report.disks.flatMap((disk) =>
					Object.entries(disk.mapDigests ?? {}).map(
						([version, digest]) => [`${disk.diskId}/${version}`, digest] as const,
					),
				),
			);
			reports.set(report.hostId, { reportedAt: report.reportedAt, held, digests });
		}
		if (reports.size === 0) return;
		const hosts = new Map((await ensureHosts()).map((host) => [host.id, host]));
		for (const disk of live) {
			const holders = await diskHolders.holdersOf("sticky", disk.id);
			for (const version of await store.stickyDiskVersions.list({ diskId: disk.id })) {
				const report = reports.get(version.hostId);
				const digest = report?.digests.get(`${disk.id}/${version.id}`);
				if (version.mapDigest === undefined && digest !== undefined) {
					const given = await store.stickyDiskVersions.update(version.id, (current) =>
						current.mapDigest === undefined ? { ...current, mapDigest: digest } : undefined,
					);
					// A head committed before its map was made is sent to its disk's hosts now it can be fetched. Whether it is the
					// head is read again there: one committed since this pass read the disk is too.
					if (given !== undefined) keepGoing(prefetchStickyHead(disk.id, version.id));
				}
				if (version.id === disk.head || report === undefined) continue;
				if (version.createdAt > report.reportedAt - STICKY_REPORT_GRACE_MS) continue;
				if (report.held.has(`${disk.id}/${version.id}`)) continue;
				// A copy elsewhere keeps it: one held, not one being fetched (which needs a copy held to finish) or deleted.
				const elsewhere = (holder: StoredDiskHolder) =>
					holder.hostId !== version.hostId && holder.state === "held" && hosts.get(holder.hostId)?.state !== "revoked";
				if ((holders.get(version.id) ?? []).some(elsewhere)) continue;
				// Checked again as it is forgotten: a host that records holding it meanwhile keeps it.
				if (!(await store.stickyDiskWrites.forget(version.id, (latest) => latest.some(elsewhere)))) continue;
				await diskHolders.forget("sticky", disk.id, version.id);
			}
		}
	}

	/**
	 * Writes down that a sandbox with sticky disks started on its host (`StoredStickyDisk.ranOn`), so each new head is sent
	 * there (`prefetchStickyHead`): only where the host's entry is older than `STICKY_RAN_EVERY_MS`, so most starts only
	 * read, and entries past `STICKY_PREFETCH_MS` go as it writes (`stickyRunNoted`). Through `StickyDiskWrites`, which
	 * the account fence leaves alone, so a note landing as the account closes never removes the disk or its tombstone.
	 */
	async function noteStickyRuns(sandbox: StoredSandbox): Promise<void> {
		const hostId = sandbox.hostId;
		if (options.stickyDisks !== true || hostId === undefined) return;
		for (const attached of sandbox.stickyDisks ?? [])
			await store.stickyDiskWrites.noteRun(attached.diskId, hostId, now());
	}

	/**
	 * Sends a sticky disk's head to the hosts in its pool that started a sandbox with it within `STICKY_PREFETCH_MS`
	 * (`StoredStickyDisk.ranOn`), so the next sandbox there starts warm (docs/design/disk-store.md, 2d): `disk.fetch` with
	 * its pool's holders and a grant, as `fetchHostStickyDisk` sends it. Only while the version is still the head, where
	 * the disk's pool syncs, and once the head has its block map's digest, which the fetch checks against (a commit whose
	 * map took longer is sent once the sweep has it). A host that holds or is fetching it, that is away or draining, or
	 * that doesn't sync is left out, and nothing waits for the fetches, which progress in the hosts' reports.
	 */
	async function prefetchStickyHead(diskId: string, versionId: string): Promise<void> {
		const fetchDisk = backend.fetchDisk;
		if (fetchDisk === undefined) return;
		const disk = await store.stickyDisks.get(diskId);
		if (disk === undefined || disk.deletedAt !== undefined || disk.head !== versionId || disk.poolId === undefined)
			return;
		const since = now() - STICKY_PREFETCH_MS;
		const recent = Object.entries(disk.ranOn ?? {})
			.filter(([, at]) => at > since)
			.map(([hostId]) => hostId);
		if (recent.length === 0) return;
		const [version, pool] = await Promise.all([store.stickyDiskVersions.get(versionId), store.pools.get(disk.poolId)]);
		if (version?.mapDigest === undefined || pool?.sync !== true) return;
		const hosts = new Map((await ensureHosts()).map((host) => [host.id, host]));
		const holding = new Set(
			((await diskHolders.holdersOf("sticky", diskId)).get(versionId) ?? [])
				.filter((holder) => holder.state !== "deleting")
				.map((holder) => holder.hostId),
		);
		const request = { kind: "sticky", objectId: diskId, version: versionId };
		await Promise.all(
			recent.map(async (hostId) => {
				const host = hosts.get(hostId);
				if (host?.state !== "online" || host.poolId !== disk.poolId || holding.has(hostId)) return;
				// One host's refusal (it doesn't sync, it went away, nothing it can reach holds the head) is no other's.
				try {
					const location = await diskHolders.locate(hostId, request);
					if (location.holders.length > 0) await fetchDisk(hostId, { ...request, ...location });
				} catch {
					// Its next sandbox starts on the version it has, and fetches the head then.
				}
			}),
		);
	}

	/**
	 * Has `hostId` fetch a saved snapshot's disk (`ref`) from the hosts in its pool that hold it, as its own `disk.locate`
	 * would find them; its memory follows where it restores there. The host is recorded fetching it first, so a delete of
	 * the snapshot meanwhile reaches it at once, as one before its first report of the copy does; kept when the call fails,
	 * as the host may have started it anyway. A fast path only: whatever it misses, the host's report of a copy of a
	 * snapshot the catalogue no longer has gets it deleted (`DiskHolders.recordHoldings`), and the host asks before it
	 * publishes one. `conflict` when no other host there holds it.
	 */
	async function sendSnapshotFetch(hostId: string, ref: string): Promise<void> {
		if (backend.fetchDisk === undefined) {
			throw new KantelError("not_supported", "This deployment's hosts don't fetch disks from each other");
		}
		const objectId = refId(ref);
		const request = { kind: "snapshot", objectId, version: "disk" };
		const location = await diskHolders.locate(hostId, request);
		if (location.holders.length === 0) {
			throw new KantelError("conflict", "No other host in the host's pool holds that snapshot where it can fetch it");
		}
		await diskHolders.recordSnapshotFetch(objectId, "disk", hostId, ref);
		await backend.fetchDisk(hostId, { ...request, ...location });
	}

	/**
	 * Every host as saved snapshots' copies are counted and placed (`CopyHost`): its record's state, pool, owner and
	 * fingerprints, and what the backend says of its features, connection and free disk; its mesh address only while its
	 * pool syncs (`hostMeshAddress`).
	 */
	async function copyHosts(): Promise<Map<string, CopyHost>> {
		const [records, capabilities] = await Promise.all([ensureHosts(), backend.capabilities()]);
		const reported = new Map(capabilities.hosts.map((host) => [host.id, host]));
		const hosts = new Map<string, CopyHost>();
		for (const record of records) {
			const host = reported.get(record.id);
			const meshAddress = hostMeshAddress.get(record.id);
			hosts.set(record.id, {
				id: record.id,
				state: record.state,
				...(record.poolId === undefined ? {} : { poolId: record.poolId }),
				...(record.accountId === undefined ? {} : { accountId: record.accountId }),
				...(record.arch === undefined ? {} : { arch: record.arch }),
				...(record.lastSeenAt === undefined ? {} : { lastSeenAt: record.lastSeenAt }),
				...(record.cpuFingerprint === undefined ? {} : { cpuFingerprint: record.cpuFingerprint }),
				...(record.runtimeFingerprints === undefined ? {} : { runtimeFingerprints: record.runtimeFingerprints }),
				...(record.savedSnapshotBytesLimit === undefined
					? {}
					: { savedSnapshotBytesLimit: record.savedSnapshotBytesLimit }),
				...(meshAddress === undefined ? {} : { meshAddress }),
				// One the backend no longer has isn't connected, whatever its record says.
				connected: host !== undefined && host.connected !== false,
				...(host?.features === undefined ? {} : { features: host.features }),
				...(host?.freeDiskGb === undefined ? {} : { freeDiskGb: host.freeDiskGb }),
			});
		}
		return hosts;
	}

	/**
	 * Keeps a saved snapshot on `SNAPSHOT_COPIES` hosts of its pool (`snapshot-copies.ts`): where it has fewer, the host
	 * `copyTarget` picks is told to fetch it (`sendSnapshotFetch`). Only a saved snapshot named by its ID alone (an older
	 * ref's host-local ID may name another snapshot on the host that would fetch it), where snapshots are synced, in an
	 * account with `snapshotCopies` on. One ask for each snapshot every `COPY_RETRY_MS`, of every gateway, unless the last
	 * was answered (its host holds the copy): written over its record as it was read (`StoredSnapshot.copying`), which the
	 * next pick passes that host over by while it hasn't it.
	 * `read` is a pass's one read of what it needs for every snapshot; absent, it is read for this one.
	 */
	async function keepSnapshotCopies(
		snapshot: StoredSnapshot,
		read?: {
			readonly hosts: ReadonlyMap<string, CopyHost>;
			readonly holders: Map<string, StoredDiskHolder[]>;
			readonly accounts: Map<string, Promise<StoredAccount | undefined>>;
			readonly saved: readonly StoredSnapshot[];
		},
	): Promise<void> {
		const { ref } = snapshot;
		if (backend.fetchDisk === undefined || !diskHolders.syncsSnapshots) return;
		if (snapshot.kind !== "saved" || snapshot.state !== "ready" || ref === undefined || refHost(ref) !== undefined)
			return;
		let account = read?.accounts.get(snapshot.accountId);
		if (account === undefined) {
			account = store.accounts.get(snapshot.accountId);
			read?.accounts.set(snapshot.accountId, account);
		}
		const owner = await account;
		if (owner === undefined || owner.closedAt !== undefined || owner.snapshotCopies === false) return;
		const holders = (
			read === undefined
				? ((await diskHolders.holdersOf("snapshot", ref)).get("disk") ?? [])
				: (read.holders.get(ref) ?? [])
		).filter((holder) => holder.ref === ref && holder.version === "disk");
		// Nothing to copy from until its host has reported it.
		if (!holders.some((holder) => holder.state === "held")) return;
		const hosts = read?.hosts ?? (await copyHosts());
		const taken = await hostOfSnapshot(snapshot);
		const poolId = snapshot.poolId ?? (taken === undefined ? undefined : hosts.get(taken)?.poolId);
		if (poolId === undefined) return;
		const at = now();
		if (keepingCopies(holders, hosts, poolId, at).length >= SNAPSHOT_COPIES) return;
		const target = copyTarget(snapshot, holders, await withAllowances(snapshot, hosts, read), poolId, at);
		if (target === undefined) return;
		// An ask the host it named has answered (it holds the copy) holds back no other.
		const held = new Set(holders.filter((holder) => holder.state === "held").map((holder) => holder.hostId));
		const claimed = await store.snapshots.update(snapshot.id, (latest) =>
			latest.state !== "ready" ||
			(latest.copying !== undefined && latest.copying.at > at - COPY_RETRY_MS && !held.has(latest.copying.hostId))
				? undefined
				: { ...latest, copying: { hostId: target, at } },
		);
		if (claimed === undefined) return;
		// Counted as fetching it for the rest of the pass, so a host's allowance isn't spent twice.
		read?.holders.set(ref, [
			...(read.holders.get(ref) ?? []),
			{
				id: diskHolderId("snapshot", refId(ref), "disk", target),
				kind: "snapshot",
				objectId: refId(ref),
				version: "disk",
				hostId: target,
				state: "fetching",
				since: at,
				ref,
			},
		]);
		// One that fails is asked of another host on a later pass: this one is passed over meanwhile.
		await sendSnapshotFetch(target, ref).catch(() => undefined);
	}

	/**
	 * `hosts` with what `snapshot`'s account may still keep in saved snapshots on each that limits it
	 * (`CopyHost.savedBytesLeft`): its limit less the full size of each of the account's saved snapshots there, by ref,
	 * once each, whether the host saved it or holds or is fetching a copy (`savedBytesOver` counts its own saves alone,
	 * so a copy never keeps an account from saving), all but `snapshot` itself, which `copyTarget` adds. A host without a
	 * limit is as it was.
	 */
	async function withAllowances(
		snapshot: StoredSnapshot,
		hosts: ReadonlyMap<string, CopyHost>,
		read?: {
			readonly holders: ReadonlyMap<string, readonly StoredDiskHolder[]>;
			readonly saved: readonly StoredSnapshot[];
		},
	): Promise<ReadonlyMap<string, CopyHost>> {
		const limited = [...hosts.values()].filter((host) => host.savedSnapshotBytesLimit !== undefined);
		if (limited.length === 0) return hosts;
		const saved = (
			read?.saved ?? (await store.snapshots.list({ accountId: snapshot.accountId, kind: "saved" }))
		).filter(
			(record) => record.accountId === snapshot.accountId && record.state !== "deleting" && record.ref !== undefined,
		);
		const used = new Map<string, Map<string, number>>();
		for (const record of saved) {
			const ref = record.ref ?? "";
			// This one's own charge, where a host holds or is fetching it already, is the copy's: asked again (a fetch that
			// ran too long), it costs nothing more there.
			if (ref === snapshot.ref) continue;
			const copies =
				read?.holders.get(ref) ??
				((await diskHolders.holdersOf("snapshot", refId(ref))).get("disk") ?? []).filter(
					(holder) => holder.ref === ref,
				);
			const on = new Set(copies.filter((holder) => holder.state !== "deleting").map((holder) => holder.hostId));
			const taken = await hostOfSnapshot(record);
			if (taken !== undefined) on.add(taken);
			for (const hostId of on) {
				const refs = used.get(hostId) ?? new Map<string, number>();
				refs.set(ref, Math.max(refs.get(ref) ?? 0, fullSize(record)));
				used.set(hostId, refs);
			}
		}
		const out = new Map(hosts);
		for (const host of limited) {
			let total = 0;
			for (const size of used.get(host.id)?.values() ?? []) total += size;
			out.set(host.id, { ...host, savedBytesLeft: (host.savedSnapshotBytesLimit ?? 0) - total });
		}
		return out;
	}

	/** Keeps the copies of each saved snapshot with `ref` (`keepSnapshotCopies`): a host holds its disk now. */
	async function keepCopiesOf(ref: string): Promise<void> {
		for (const snapshot of await store.snapshots.list({ ref })) await keepSnapshotCopies(snapshot);
	}

	/**
	 * Keeps every saved snapshot's copies (`keepSnapshotCopies`), each in turn, over one read of the hosts, the holders of
	 * saved snapshots' disks and the accounts: run by the sweep every `SNAPSHOT_COPIES_EVERY_MS`, and on a host's
	 * revocation, so a copy lost with a host revoked or away is made again from the one left.
	 */
	async function keepEverySnapshotsCopies(): Promise<void> {
		if (backend.fetchDisk === undefined || !diskHolders.syncsSnapshots) return;
		const saved = (await store.snapshots.list({ kind: "saved", state: "ready" })).filter(
			(snapshot) => snapshot.ref !== undefined && refHost(snapshot.ref) === undefined,
		);
		if (saved.length === 0) return;
		const holders = new Map<string, StoredDiskHolder[]>();
		for (const holder of await store.diskHolders.list()) {
			if (holder.kind !== "snapshot" || holder.version !== "disk" || holder.ref === undefined) continue;
			holders.set(holder.ref, [...(holders.get(holder.ref) ?? []), holder]);
		}
		const read = {
			hosts: await copyHosts(),
			holders,
			accounts: new Map<string, Promise<StoredAccount | undefined>>(),
			saved: await store.snapshots.list({ kind: "saved" }),
		};
		for (const snapshot of saved) {
			if (closing) return;
			await keepSnapshotCopies(snapshot, read).catch(() => undefined);
		}
	}

	// Templates: their routes, their snapshot cache's builds (tracked, so `idle()` waits for them) and a create's start.
	const templates = createTemplateService({
		store,
		backend,
		now,
		enabled: options.templates === true,
		keepGoing,
		buildHosts: async (accountId, userId) => {
			const shared = options.sharedHosts === undefined || (await options.sharedHosts(userId));
			const known = await ensureHosts();
			try {
				return requireHosts(known, accountId, "microvm", {}, false, shared).map((id) => ({
					id,
					...pooled(known.find((host) => host.id === id)?.poolId),
				}));
			} catch {
				return [];
			}
		},
		// In its pool's mesh, with the pool's sync on, as the latest read of the hosts says.
		takesCopies: (hostId) => hostMeshAddress.has(hostId),
		buildEgress: async (accountId, grants) => (await egressFor(accountId, { grants, env: {} })).egress,
		normaliseGrants,
		checkVariableName,
		checkResources: (resources) => checkShape("microvm", resources),
		actorOf: (principal) => actorOf(principal),
		once: (principal, operation, input, work) => once(principal, operation, input, work),
	});

	// Pools: an account's hosts, or the shared ones, in sets (`pools.ts`).
	const pools = createPoolService({
		store,
		now,
		hosts: () => ensureHosts(),
		syncChanged: async (poolId, sync) => {
			await backend.updatePool?.(poolId, { sync });
		},
		requireAccountHosts: () => requireAccountHosts(),
		once: (principal, operation, input, work) => once(principal, operation, input, work),
		...(runnerSettings === undefined ? {} : { runners: poolRunners }),
	});

	// Which hosts hold which disk versions, and grants to fetch them from each other (`disk-holders.ts`).
	const diskHolders = createDiskHolders({
		store,
		now,
		stickyDisks: options.stickyDisks === true,
		templates: options.templates === true,
		sealer,
		hosts: () => ensureHosts(),
		meshAddress: (hostId) => hostMeshAddress.get(hostId),
		reportGraceMs: STICKY_REPORT_GRACE_MS,
		// Connected hosts are told at once; the hosts service's check on their heartbeats makes good a telling missed.
		keysChanged: () => {
			if (backend.grantKeysChanged !== undefined) keepGoing(backend.grantKeysChanged());
		},
		// A copy of a saved snapshot the catalogue no longer has, whatever became of its record: deleted from its host.
		deleteSnapshotCopy: (hostId, objectId) => backend.deleteSnapshot(`${hostId}/${objectId}`),
		// A save its host has mapped, or a copy one has fetched: its copies are counted now, so a second is asked for at once.
		snapshotHeld: (ref) => keepGoing(keepCopiesOf(ref)),
	});

	/** Runs `work` after every operation already queued on the sandboxes, and answers its promise. */
	function track<T>(ids: readonly string[], work: () => Promise<T>): Promise<T> {
		const previous = Promise.all(ids.map((id) => pending.get(id) ?? Promise.resolve()));
		const next = previous.then(work);
		const settled: Promise<void> = next
			.then(
				() => undefined,
				() => undefined,
			)
			.finally(() => {
				for (const id of ids) if (pending.get(id) === settled) pending.delete(id);
			});
		for (const id of ids) pending.set(id, settled);
		return next;
	}
	const settledOn = async (id: string) => {
		await pending.get(id);
	};

	// Hosts: the backend's, refreshed whenever they are needed (hosts join, connect and drop off at any time). The
	// super-admin's name, labels, drain and revocation are kept; what the host is and whether it's connected follow it.
	// Answers every host record as it is now, oldest first. The records are read in one statement, beside the backend's
	// hosts (or the caller's read of them), and one is written only when it changed: a host's `lastSeenAt` alone moves
	// on every heartbeat, so it is written once it is `HOST_SEEN_PRECISION_MS` stale, and the answer has it fresh.
	let hostsReady: Promise<StoredHost[]> | undefined;
	// The pools as the latest read of the hosts read them, beside the hosts (`placementPool`'s, saving a read a create).
	let poolsRead: readonly StoredPool[] = [];
	// Each host's memory as the backend last said, answered with it (`hostView`) but never stored: it moves on every
	// heartbeat.
	const hostMemory = new Map<string, computeSchema.HostMemory>();
	// Each host's mesh address as the backend last said, for `disk.locate`'s answers; not stored either.
	const hostMeshAddress = new Map<string, string>();
	// Each host's mesh health as the backend last said, kept as its memory is: it moves on every heartbeat too.
	const hostMesh = new Map<string, computeSchema.HostMesh>();
	const ensureHosts = (read?: Promise<BackendCapabilities>): Promise<StoredHost[]> => {
		hostsReady ??= (async () => {
			const [capabilities, records, allPools] = await Promise.all([
				read ?? backend.capabilities(),
				store.hosts.list(),
				store.pools.list(),
			]);
			const byId = new Map(records.map((record) => [record.id, record]));
			const writes: Promise<void>[] = [];
			hostMemory.clear();
			poolsRead = allPools;
			hostMeshAddress.clear();
			// Mesh addresses are up only in pools with sync on: a host in another is no holder to fetch from (taken below).
			const syncing = new Set(allPools.filter((pool) => pool.sync === true).map((pool) => pool.id));
			hostMesh.clear();
			// Each owner's pools, read in the one statement above; an owner with none gets its default made.
			const ownerPools = new Map<string, Promise<StoredPool[]>>();
			const grouped = new Map<string, StoredPool[]>();
			for (const pool of allPools) grouped.set(pool.owner, [...(grouped.get(pool.owner) ?? []), pool]);
			for (const [owner, owned] of grouped) ownerPools.set(owner, Promise.resolve(owned));
			/**
			 * The pool a host is in: `wanted` where it is one of the owner's pools, else the owner's default. So a host is in
			 * a pool that exists whatever raced: one from before pools, one joined with a token whose pool was deleted
			 * meanwhile, and one in a pool deleted as it was moved or joined there all go to the default. None where the
			 * owner's pools can't be made (an account closing, whose hosts are being revoked).
			 */
			const poolFor = async (owner: string, wanted: string | undefined): Promise<string | undefined> => {
				let read = ownerPools.get(owner);
				if (read === undefined) {
					// An account gone or closing gets none made: its hosts are being revoked.
					read = (async () => {
						if (owner !== OPERATOR_POOLS) {
							const account = await store.accounts.get(owner);
							if (account === undefined || account.closedAt !== undefined) return [];
						}
						return pools.poolsOf(owner).catch(() => []);
					})();
					ownerPools.set(owner, read);
				}
				const known = await read;
				if (wanted === undefined) return defaultPoolOf(known)?.id;
				if (known.some((pool) => pool.id === wanted)) return wanted;
				// Not in the pools read: made since (a move into it read after them) unless it has gone.
				const since = await store.pools.get(wanted);
				if (since !== undefined && since.owner === owner) return wanted;
				return defaultPoolOf(known)?.id ?? wanted;
			};
			for (const host of capabilities.hosts) {
				if (host.memory !== undefined) hostMemory.set(host.id, host.memory);
				if (host.mesh !== undefined) hostMesh.set(host.id, host.mesh);
				const known = byId.get(host.id);
				const reachable = host.connected !== false;
				// A host enrolled into an account stays that account's: the registry says so, or the enrolment it spent does
				// (looked up once, when the host is first seen). Once private, never shared again.
				const enrolment =
					known === undefined && (host.accountId === undefined || host.poolId === undefined)
						? await enrolmentOf(host.id)
						: undefined;
				const accountId = known?.accountId ?? host.accountId ?? enrolment?.accountId;
				// Its pool: the one it is in; else, first seen, the one its join token named; else (one from before pools, or
				// a pool that has gone) its owner's default (`poolFor`). A revoked host's is left.
				const poolId =
					known?.state === "revoked"
						? known.poolId
						: await poolFor(accountId ?? OPERATOR_POOLS, known?.poolId ?? host.poolId ?? enrolment?.poolId);
				// Applied to the record as it is when written, not only as read above: a revocation or drain that lands
				// meanwhile (another request, another gateway) is kept.
				const refresh = (current: StoredHost): StoredHost => {
					const held = current.state === "revoked" || current.state === "draining";
					const owner = current.accountId ?? accountId;
					// The version to run is the backend's now; an update under way ends once the host is on it, or isn't
					// after `HOST_UPDATE_WINDOW_MS` (the host couldn't, and says so in its log).
					const {
						latestVersion: _latest,
						updateAvailable: _available,
						updating,
						diskUsage: keptDisk,
						cpuFingerprint: _cpu,
						runtimeFingerprints: _runtimes,
						drainedAt: keptDrainedAt,
						...rest
					} = current;
					const nextState = held ? current.state : reachable ? "online" : "unreachable";
					const drainedAt = nextState === "draining" ? (keptDrainedAt ?? host.drainedAt) : undefined;
					const pending =
						updating !== undefined &&
						updating.version !== host.version &&
						now() - updating.requestedAt < HOST_UPDATE_WINDOW_MS;
					return {
						...rest,
						...(owner === undefined ? {} : { accountId: owner }),
						// A move written meanwhile (another gateway) stands.
						...pooled(current.poolId === known?.poolId ? poolId : current.poolId),
						state: nextState,
						...(drainedAt === undefined ? {} : { drainedAt }),
						...hostVersions(host),
						...(pending ? { updating } : {}),
						version: host.version,
						os: host.os,
						arch: host.arch,
						tiers: [...host.tiers],
						kvm: host.kvm,
						nestedVirtualisation: host.nestedVirtualisation,
						...fingerprintsOf(host),
						capacity: { ...host.capacity },
						// What its disk holds: the latest measure it sent, else the one kept.
						...(host.diskUsage === undefined
							? keptDisk === undefined
								? {}
								: { diskUsage: keptDisk }
							: { diskUsage: { ...host.diskUsage } }),
						lastSeenAt: host.lastSeenAt ?? (reachable ? now() : current.lastSeenAt),
					};
				};
				const kept = (written: StoredHost | undefined) => {
					if (written !== undefined) byId.set(host.id, written);
				};
				if (known !== undefined) {
					const next = refresh(known);
					byId.set(host.id, next);
					if (hostChanged(known, next)) writes.push(store.hosts.update(host.id, refresh).then(kept));
					continue;
				}
				const joined: StoredHost = {
					id: host.id,
					name: host.name,
					state: reachable ? "online" : "unreachable",
					version: host.version,
					...hostVersions(host),
					os: host.os,
					arch: host.arch,
					tiers: [...host.tiers],
					kvm: host.kvm,
					nestedVirtualisation: host.nestedVirtualisation,
					...fingerprintsOf(host),
					capacity: { ...host.capacity },
					...(host.diskUsage === undefined ? {} : { diskUsage: { ...host.diskUsage } }),
					allocated: { sandboxes: 0, vcpus: 0, memoryMb: 0, diskGb: 0 },
					labels: { ...host.labels },
					...(accountId === undefined ? {} : { accountId }),
					...(poolId === undefined ? {} : { poolId }),
					joinedAt: now(),
					lastSeenAt: now(),
				};
				byId.set(host.id, joined);
				// Another gateway saw it first: refresh what that one wrote.
				writes.push(
					store.hosts
						.insert(joined)
						.then(async (inserted) => (inserted ? undefined : kept(await store.hosts.update(host.id, refresh)))),
				);
			}
			// A host the backend no longer has (account hosts switched off, say) can't take sandboxes: it is unreachable,
			// so placement passes it over, its record (owner, revocation, sandboxes) kept for when the backend has it again.
			const advertised = new Set(capabilities.hosts.map((host) => host.id));
			for (const record of records) {
				// One that isn't here now goes into a pool that exists too.
				const poolId =
					advertised.has(record.id) || record.state === "revoked"
						? record.poolId
						: await poolFor(poolOwnerOf(record), record.poolId);
				if (poolId !== undefined && poolId !== record.poolId) {
					byId.set(record.id, { ...(byId.get(record.id) ?? record), poolId });
					writes.push(
						store.hosts
							.update(record.id, (current) => (current.poolId === record.poolId ? { ...current, poolId } : undefined))
							.then(() => undefined),
					);
				}
				if (advertised.has(record.id) || record.state !== "online") continue;
				byId.set(record.id, { ...(byId.get(record.id) ?? record), state: "unreachable" });
				writes.push(
					store.hosts
						.update(record.id, (current) =>
							current.state === "online" ? { ...current, state: "unreachable" } : undefined,
						)
						.then(() => undefined),
				);
			}
			await Promise.all(writes);
			const answer = [...byId.values()];
			for (const host of capabilities.hosts) {
				const record = byId.get(host.id);
				if (record === undefined || record.state === "revoked") continue;
				// Its mesh address, given in the registry's pool: only while that is the pool here too (a move the registry
				// hasn't taken yet has an address in the pool it left) and it has sync on.
				if (host.meshAddress !== undefined && host.poolId === record.poolId && syncing.has(record.poolId ?? "")) {
					hostMeshAddress.set(host.id, host.meshAddress);
				}
				// The registry keeps each host's pool too, for what runs on the hosts (the mesh): told where it differs.
				if (record.poolId !== undefined && host.poolId !== record.poolId) {
					tellPool(record.id, record.poolId, host.poolId !== undefined);
				}
			}
			return answer;
		})().finally(() => {
			hostsReady = undefined;
		});
		return hostsReady;
	};

	/** The join token a host spent, where this store minted it: the account and pool it joined the host to. */
	async function enrolmentOf(hostId: string): Promise<StoredJoinToken | undefined> {
		const [token] = await store.joinTokens.list({ hostId });
		return token;
	}

	// The hosts whose registry is being told their pool (`tellPool`), and the pool told to each that keeps none.
	const telling = new Set<string>();
	const toldUnkept = new Map<string, string>();

	/**
	 * Tells the backend's registry the pool a host is in, in the background, one call at a time per host. A registry that
	 * keeps a pool (`kept`) and has another is told whenever it is read so, from any gateway, so it is put right after a
	 * move whose call to it failed; one that keeps none (a routed backend's other side) is told once per pool from this
	 * gateway, not on every read.
	 */
	function tellPool(hostId: string, poolId: string, kept: boolean): void {
		const updateHost = backend.updateHost?.bind(backend);
		if (updateHost === undefined || telling.has(hostId) || (!kept && toldUnkept.get(hostId) === poolId)) return;
		telling.add(hostId);
		keepGoing(
			updateHost(hostId, { poolId })
				.then(() => {
					if (!kept) toldUnkept.set(hostId, poolId);
				})
				.finally(() => telling.delete(hostId)),
		);
	}

	/**
	 * Whether a host holds a sandbox. Its backend's scheduler says first where it can (`hostHolds`: a placement, one
	 * being made included, which a drained host takes no more of). Then the records here: a create, fork or upgrade that
	 * doesn't name the host yet (starting, or `error` from a call never answered, which the host may still have made),
	 * found by where its backend placed it, as `strandOn` finds them; and one whose record names the host, in any state
	 * but `deleted`. Read in that order, so one that comes to name it between the reads is found by the last.
	 */
	async function holdsSandboxes(hostId: string): Promise<boolean> {
		if ((await backend.hostHolds?.(hostId)) === true) return true;
		if (backend.placedOn !== undefined) {
			const unnamed = (
				await Promise.all([store.sandboxes.list({ state: "starting" }), store.sandboxes.list({ state: "error" })])
			)
				.flat()
				.filter((sandbox) => sandbox.hostId === undefined);
			for (const sandbox of unnamed) {
				if ((await backend.placedOn(sandbox.id)) === hostId) return true;
			}
		}
		// Only the states it asks about, so a host's deleted sandboxes (a runner pool's host has thousands) aren't read.
		const named = await store.sandboxes.list({ hostId }, { state: NOT_DELETED });
		return named.some((sandbox) => NOT_DELETED.includes(sandbox.state));
	}

	/**
	 * Moves a drained host with no sandboxes to another of its owner's pools: one conditional write, made only while the
	 * host is still draining and in the pool it was read in, so a host undrained or moved meanwhile isn't moved. A draining
	 * host takes no new sandbox (here or in the registry, whose scheduler refuses one too), so none can land after the
	 * check. Then the registry is told, which a later read tells again should that fail (`tellPool`). It stays draining:
	 * whoever moved it undrains it.
	 */
	async function moveHost(host: StoredHost, into: StoredPool): Promise<StoredHost> {
		if (into.id === host.poolId) return host;
		if (host.state !== "draining") {
			throw new KantelError(
				"conflict",
				"Drain the host before moving it to another pool, and move it once it has no sandboxes",
			);
		}
		if (await holdsSandboxes(host.id)) {
			throw new KantelError("conflict", "The host still has sandboxes: move it once they are deleted");
		}
		const from = host.poolId;
		const drain = host.drainEpoch;
		let refused: string | undefined;
		const moved = await store.hosts.update(host.id, (current) => {
			refused =
				current.state === "revoked"
					? "The host is revoked"
					: current.state !== "draining" || current.drainEpoch !== drain
						? "The host was undrained meanwhile: drain it again to move it"
						: current.poolId !== from
							? "The host was moved meanwhile"
							: undefined;
			return refused === undefined ? { ...current, poolId: into.id, poolSince: now() } : undefined;
		});
		if (refused !== undefined) throw new KantelError("conflict", refused);
		if (moved === undefined) throw new KantelError("not_found", "No such host");
		await backend.updateHost?.(host.id, { poolId: into.id }).catch(() => undefined);
		return moved;
	}

	/**
	 * The hosts of `hosts` (`ensureHosts`'s answer) an account's sandbox of `type` may go on: online, running the type
	 * and carrying every label; `unavailable` when none does. An account with hosts of its own (account hosts) that
	 * qualify uses only those; otherwise the deployment's shared hosts. Another account's hosts never qualify.
	 *
	 * `affine`: for a machine or snapshot that already has a disk somewhere (start, resume, recover, fork, a create from
	 * a snapshot), every qualifying host the account may use, its own and shared alike, draining ones too (a drain stops
	 * new sandboxes, not what a host already holds). The backend boots it where its disk is, only if that host is in the
	 * list; preferring the account's hosts there would leave a disk on a shared host with nowhere eligible to boot.
	 *
	 * `shared`: whether the caller may use the shared hosts at all (`ComputeServiceOptions.sharedHosts`); without, only
	 * the account's own.
	 *
	 * `pin`: the one host it was asked to go on (`CreateSandboxBody.host`), whether or not the account has hosts of its
	 * own; `host_unavailable` when that host can't take it now.
	 *
	 * `pool`: the pools it may go in (`PoolChoice`), before its labels choose among their hosts; absent, any.
	 */
	function requireHosts(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean,
		shared: boolean,
		pin?: string,
		pool?: PoolChoice,
	): string[] {
		if (pin !== undefined) {
			const pinned = hosts.find((host) => host.id === pin);
			const eligible =
				pinned === undefined ? [] : requireHostsOrNone([pinned], accountId, type, labels, affine, shared, false, pool);
			if (eligible.length === 0) {
				throw placementError(
					"unavailable",
					"host_unavailable",
					`The host ${pinned?.name ?? pin} can't run ${article(type)} ${type} sandbox now: it is offline, draining, doesn't run ${type} sandboxes or lacks the host labels asked for`,
				);
			}
			return eligible;
		}
		return requireHostsOrNone(hosts, accountId, type, labels, affine, shared, true, pool);
	}

	/** `requireHosts` without a pin: the eligible hosts, or with `refuse` an `unavailable` error when there are none. */
	function requireHostsOrNone(
		hosts: readonly StoredHost[],
		accountId: string,
		type: SandboxType,
		labels: { readonly [key: string]: string },
		affine: boolean,
		shared: boolean,
		refuse = false,
		pool?: PoolChoice,
	): string[] {
		// The hosts it may use, narrowed a check at a time, so a refusal says which check left none: its pool first.
		const up = hosts
			.filter((host) => host.accountId === accountId || (shared && host.accountId === undefined))
			.filter(
				(host) =>
					pool === undefined || (host.accountId === undefined ? host.poolId === pool.shared : host.poolId === pool.own),
			)
			.filter((host) => host.state === "online" || (affine && host.state === "draining"));
		const typed = up.filter((host) => host.tiers.includes(type));
		const qualifying = typed.filter((host) =>
			Object.entries(labels).every(([key, value]) => host.labels[key] === value),
		);
		const own = qualifying.filter((host) => host.accountId === accountId);
		const common = shared ? qualifying.filter((host) => host.accountId === undefined) : [];
		const eligible = (affine ? [...own, ...common] : own.length > 0 ? own : common).map((host) => host.id);
		if (eligible.length === 0 && refuse) {
			// Bound to its disk or snapshot, it can go only on that one host, whatever else the fleet has: that host is the
			// reason, as it is when the boot finds it gone with other hosts up.
			const reason: PlacementReason = affine
				? "host_unavailable"
				: up.length === 0
					? "no_host"
					: typed.length === 0
						? "no_host_for_type"
						: "no_host_with_labels";
			const what = `${article(type)} ${type} sandbox${reason === "no_host_with_labels" ? " with those host labels" : ""}`;
			throw placementError(
				"unavailable",
				reason,
				pool?.name !== undefined
					? `No host in pool ${pool.name} can run ${what} now`
					: shared
						? `No host can run ${what} now`
						: `No host of this account's own can run ${what} now. Add one with kantel hosts add, or under Hosts in the console`,
			);
		}
		return eligible;
	}

	/**
	 * The pools a new sandbox may go in. Named (`CreateSandboxBody.pool`), one of the account's pools, else (where the
	 * caller may use shared hosts) one of the deployment's: that pool only. Not named, the account's default pool for its
	 * own hosts (where it has any) and the deployment's default for the shared ones, so it goes as before pools: on its
	 * own hosts where one qualifies, else a shared one.
	 */
	async function placementPool(
		accountId: string,
		ref: string | undefined,
		hosts: readonly StoredHost[],
		shared: boolean,
	): Promise<PoolChoice> {
		// An owner's pools as the hosts' read had them, else read (and its default made) now.
		const poolsOf = async (owner: string) => {
			const read = poolsRead.filter((pool) => pool.owner === owner);
			return read.length > 0 ? read : pools.poolsOf(owner);
		};
		const named = (list: readonly StoredPool[], name: string) =>
			list.find((pool) => pool.id === name) ?? list.find((pool) => pool.name === name);
		if (ref !== undefined) {
			// The account's pools as the hosts' read had them, else read again (one made since): none made by naming one.
			const mine =
				named(
					poolsRead.filter((pool) => pool.owner === accountId),
					ref,
				) ?? named(await store.pools.list({ owner: accountId }), ref);
			if (mine !== undefined) return { own: mine.id, name: mine.name };
			if (shared) {
				const theirs =
					named(await poolsOf(OPERATOR_POOLS), ref) ?? named(await store.pools.list({ owner: OPERATOR_POOLS }), ref);
				if (theirs !== undefined) return { shared: theirs.id, name: theirs.name };
			}
			throw new KantelError("not_found", `No pool named ${ref}`);
		}
		const hasOwn = hosts.some((host) => host.accountId === accountId && host.state !== "revoked");
		const [own, common] = await Promise.all([
			hasOwn ? poolsOf(accountId).then(defaultPoolOf) : undefined,
			shared ? poolsOf(OPERATOR_POOLS).then(defaultPoolOf) : undefined,
		]);
		return { ...(own === undefined ? {} : { own: own.id }), ...(common === undefined ? {} : { shared: common.id }) };
	}

	/**
	 * The pools a sandbox placed before may be placed in again: its own (`poolId`) only; any, for one from before pools;
	 * none, where its pool has gone (it isn't placed elsewhere).
	 */
	async function poolOfSandbox(sandbox: StoredSandbox): Promise<PoolChoice | undefined> {
		return sandbox.poolId === undefined ? undefined : poolChoiceOf(sandbox.poolId);
	}

	/** The pool `poolId` as a placement's choice: that pool only; none, where it has gone. */
	async function poolChoiceOf(poolId: string): Promise<PoolChoice> {
		const pool = await store.pools.get(poolId);
		if (pool === undefined) return { name: poolId };
		return pool.owner === OPERATOR_POOLS ? { shared: pool.id, name: pool.name } : { own: pool.id, name: pool.name };
	}

	/**
	 * `poolId` where that pool is still there (as the hosts' read had the pools, else read now), else undefined: data
	 * whose pool was deleted under it (a delete racing its create) is taken to have none, so it isn't left unusable.
	 */
	async function livePool(poolId: string | undefined): Promise<string | undefined> {
		if (poolId === undefined) return undefined;
		if (poolsRead.some((pool) => pool.id === poolId)) return poolId;
		return (await store.pools.get(poolId)) === undefined ? undefined : poolId;
	}

	/** A pool's name for a message, or its ID where it has gone; "no pool" for none. */
	async function poolName(poolId: string | undefined): Promise<string> {
		if (poolId === undefined) return "no pool";
		return (await store.pools.get(poolId))?.name ?? poolId;
	}

	/**
	 * The pool a sandbox made or forked from `snapshot` goes in: the snapshot's own (`poolId`), else (one from before
	 * pools, or whose pool has since been deleted) the pool of the host holding it, among `hosts`. Refused,
	 * `host_unavailable`, when that host is in another pool than the snapshot's now (moved since): a snapshot stays in its
	 * pool, and nothing is made from it in another. Undefined where neither can be told.
	 *
	 * One that must go in a pool (`kept`: the pool a create named, or the one an upgrading isolate is in) is refused,
	 * `host_unavailable`, when the snapshot is in another, or when its pool can't be told, which isn't guessed. `name`:
	 * that pool as the caller knows it; `instead`: what to do then.
	 */
	async function poolOfSnapshot(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		kept?: { readonly id: string; readonly name: string; readonly instead: string },
	): Promise<string | undefined> {
		const holderId = await hostOfSnapshot(snapshot);
		const holderPool = holderId === undefined ? undefined : hosts.find((host) => host.id === holderId)?.poolId;
		const recorded = await livePool(snapshot.poolId);
		// A ref naming no host (a saved snapshot's ID alone) is its pool's, on any of its holders there: the host it was
		// taken on moving to another pool leaves the copies in its own.
		const named = snapshot.ref !== undefined && refHost(snapshot.ref) !== undefined;
		if (recorded !== undefined && holderPool !== undefined && holderPool !== recorded && named) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				`The snapshot is in pool ${await poolName(recorded)}, and the host holding it is in pool ${await poolName(holderPool)} now: nothing is made from it outside its pool`,
			);
		}
		const pool = recorded ?? holderPool;
		if (kept !== undefined && pool !== kept.id) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				pool === undefined
					? `The snapshot's pool can't be told, so it can't be made in ${kept.name}: ${kept.instead}`
					: `The snapshot is in pool ${await poolName(pool)}, not ${kept.name}: a sandbox made from it runs only in its pool`,
			);
		}
		return pool;
	}

	/** The pool a sandbox is kept to (a `PoolChoice`), as `poolOfSnapshot` takes it: none for one kept to none. */
	function keptPool(pool: PoolChoice | undefined, instead: string) {
		const id = pool?.own ?? pool?.shared;
		return id === undefined || pool?.name === undefined ? undefined : { id, name: pool.name, instead };
	}

	/**
	 * The pool a sandbox's sticky disks hold it to, and the disk that says so: each disk's own (`StoredStickyDisk.poolId`),
	 * or for one from before pools with versions, the pool of the host its newest was made on, among `hosts`. Undefined
	 * where none has a pool yet. `invalid` when two are in different pools.
	 */
	async function poolOfStickyDisks(
		attached: readonly computeSchema.SandboxStickyDisk[],
		hosts: readonly StoredHost[],
	): Promise<{ readonly poolId: string; readonly disk: string } | undefined> {
		let held: { readonly poolId: string; readonly disk: string } | undefined;
		for (const each of attached) {
			const disk = await store.stickyDisks.get(each.diskId);
			const recorded = await livePool(disk?.poolId);
			const head = recorded !== undefined || disk?.head === undefined ? undefined : disk.head;
			const madeOn = head === undefined ? undefined : (await store.stickyDiskVersions.get(head))?.hostId;
			const poolId = recorded ?? hosts.find((host) => host.id === madeOn)?.poolId;
			if (poolId === undefined) continue;
			if (held !== undefined && held.poolId !== poolId) {
				throw new KantelError(
					"invalid",
					`The sticky disks ${held.disk} and ${each.name} are in different pools (${await poolName(held.poolId)} and ${await poolName(poolId)}): a sandbox's sticky disks are all of its pool`,
				);
			}
			held = { poolId, disk: each.name };
		}
		return held;
	}

	/** Refusal of a sticky disk in pool `diskPool` for a sandbox in `sandboxPool`, naming both. */
	async function stickyPoolRefusal(disk: string, diskPool: string, sandboxPool: string | undefined) {
		return placementError(
			"unavailable",
			"host_unavailable",
			`The sticky disk ${disk} is in pool ${await poolName(diskPool)}, not ${sandboxPool === undefined ? "no pool" : `pool ${await poolName(sandboxPool)}`}: a sticky disk is attached only to sandboxes in its own pool`,
		);
	}

	/**
	 * Gives a sandbox's sticky disks with no pool yet the sandbox's, `poolId`, all of them or none
	 * (`StickyDiskWrites.pool`): refused, naming both pools, while any is in another. So of two sandboxes in different
	 * pools attaching new disks at once, one gives them its pool and the other is refused, leaving none in its own.
	 */
	async function bindStickyDisks(attached: readonly computeSchema.SandboxStickyDisk[], poolId: string): Promise<void> {
		// A disk whose pool was deleted under it (a delete racing its create) has none again, only while it still names it.
		for (const each of attached) {
			const gone = (await store.stickyDisks.get(each.diskId))?.poolId;
			if (gone === undefined || gone === poolId || (await livePool(gone)) !== undefined) continue;
			await store.stickyDisks.update(each.diskId, ({ poolId: was, ...rest }) => (was === gone ? rest : undefined));
		}
		const other = await store.stickyDiskWrites.pool(
			attached.map((disk) => disk.diskId),
			poolId,
		);
		if (other === undefined) return;
		const name = attached.find((disk) => disk.diskId === other.diskId)?.name ?? other.diskId;
		throw await stickyPoolRefusal(name, other.poolId, poolId);
	}

	/**
	 * Whether `principal` may use the deployment's shared hosts (`ComputeServiceOptions.sharedHosts`). A super-admin
	 * always may.
	 */
	async function mayShare(principal: Principal): Promise<boolean> {
		if (options.sharedHosts === undefined || principal.superAdmin) return true;
		return options.sharedHosts(principal.userId);
	}

	/**
	 * The hosts a sandbox made from `snapshot` can start on (`SandboxSpec.snapshotCopies`, docs/design/disk-store.md,
	 * "Phase 3 notes"): the host it was taken on (`hostOfSnapshot`), its first holder, then each host with a copy of its
	 * disk (the catalogue's `snapshot` holders of its ref), each with whether its copy restores the snapshot's memory (the
	 * host it was taken on, or a copy whose memory came too, which a host fetches only where it restores it). It may be
	 * fetched by another host where snapshots are synced, its pool can be told (a copy is offered only in it), and a
	 * holder online in it has reported its disk.
	 */
	async function snapshotCopiesOf(
		snapshot: StoredSnapshot,
		hosts: readonly StoredHost[],
		poolId: string | undefined,
	): Promise<SnapshotCopies> {
		const memory = await holdsMemory(snapshot);
		const origin = await hostOfSnapshot(snapshot);
		const holders: { hostId: string; memory: boolean }[] = origin === undefined ? [] : [{ hostId: origin, memory }];
		const { ref } = snapshot;
		if (ref === undefined) return { holders, memory, fetch: false };
		const byVersion = await diskHolders.holdersOf("snapshot", refId(ref));
		const held = (version: string) =>
			(byVersion.get(version) ?? []).filter((holder) => holder.ref === ref && holder.state === "held");
		const withMemory = new Set(held("memory").map((holder) => holder.hostId));
		const disks = held("disk");
		for (const holder of disks) {
			if (holders.some((each) => each.hostId === holder.hostId)) continue;
			holders.push({ hostId: holder.hostId, memory: memory && withMemory.has(holder.hostId) });
		}
		const online = new Map(
			hosts
				.filter((host) => (host.state === "online" || host.state === "draining") && host.poolId === poolId)
				.map((host) => [host.id, host]),
		);
		// The holders that serve it (a full or draining one too), which a host fetches from only of its architecture.
		const serving = disks.filter((holder) => holder.mapDigest !== undefined && online.has(holder.hostId));
		const architectures = [...new Set(serving.flatMap((holder) => online.get(holder.hostId)?.arch ?? []))];
		// Only a saved snapshot's ID alone: an older ref's host-local ID may name another snapshot on the host fetching it.
		const fetch =
			diskHolders.syncsSnapshots && poolId !== undefined && refHost(ref) === undefined && serving.length > 0;
		return { holders, memory, fetch, ...(fetch && architectures.length > 0 ? { architectures } : {}) };
	}

	/**
	 * The hosts a saved snapshot is on, for its details (`Snapshot.hosts`), as their hosts report them: the catalogue's
	 * holders of its disk under its ref (`snapshot` holders), held or being fetched, the host it was taken on first, each
	 * with whether a sandbox made from it there restores its memory (its own host, or a copy whose memory is held there
	 * too). One rule for every snapshot whose holdings are reported. Those that aren't, an isolate's (only the microVM
	 * tier reports snapshots) and a ref naming its host with no holder (its host may be from before hosts reported them),
	 * are listed on the host they were taken on, as their save said, the only word there is. A revoked host holds
	 * nothing. Each is named only to a caller who may be told of it (`mayKnowHost`). Undefined for an automatic
	 * snapshot, or one not yet ready.
	 */
	async function snapshotHostsView(
		principal: Principal,
		snapshot: StoredSnapshot,
	): Promise<computeSchema.SnapshotHost[] | undefined> {
		const { ref } = snapshot;
		if (snapshot.kind !== "saved" || ref === undefined) return undefined;
		const origin = await hostOfSnapshot(snapshot);
		const byVersion = await diskHolders.holdersOf("snapshot", refId(ref));
		const of = (version: string) => (byVersion.get(version) ?? []).filter((holder) => holder.ref === ref);
		const disks = of("disk").filter((holder) => holder.state !== "deleting");
		const unreported = snapshot.sandboxType === "isolate" || (refHost(ref) !== undefined && disks.length === 0);
		let entries: { hostId: string; state: "held" | "fetching"; memory: boolean }[];
		if (unreported) {
			entries = origin === undefined ? [] : [{ hostId: origin, state: "held", memory: snapshot.memory }];
		} else {
			const withMemory = new Set(
				of("memory")
					.filter((holder) => holder.state === "held")
					.map((holder) => holder.hostId),
			);
			entries = disks
				.map((holder) => {
					const held = holder.state === "held";
					const memory = snapshot.memory && held && (holder.hostId === origin || withMemory.has(holder.hostId));
					return { hostId: holder.hostId, state: held ? ("held" as const) : ("fetching" as const), memory };
				})
				.sort((a, b) => Number(b.hostId === origin) - Number(a.hostId === origin));
		}
		const hosts = new Map((await store.hosts.list()).map((host) => [host.id, host]));
		return entries.flatMap(({ hostId, state, memory }) => {
			const host = hosts.get(hostId);
			if (host?.state === "revoked") return [];
			const named = host !== undefined && mayKnowHost(principal, host, snapshot.accountId);
			return [{ ...(named ? { hostId: host.id, hostName: host.name } : {}), state, memory }];
		});
	}

	/**
	 * Whether `principal` may be told that `host` exists, and which of an account's sandboxes run on it: a super-admin any
	 * host, anyone else only a host of the account the sandbox is in (account hosts).
	 */
	const mayKnowHost = (principal: Principal, host: StoredHost, accountId: string): boolean =>
		principal.superAdmin || (host.accountId !== undefined && host.accountId === accountId);

	/**
	 * The host `ref` (an ID or a name) names, for a sandbox of `accountId` to be pinned to (or, with `revoked`, for its
	 * sandboxes to be listed by): one of the account's own hosts, or for a super-admin a shared one. Another account's host, and for anyone else a shared host, is `not_found`,
	 * as `accountHostFor` answers, so a host's existence isn't given away.
	 */
	function pinnableHost(
		principal: Principal,
		accountId: string,
		hosts: readonly StoredHost[],
		ref: string,
		{ revoked = false }: { readonly revoked?: boolean } = {},
	): StoredHost {
		const known = hosts.filter(
			(host) =>
				(revoked || host.state !== "revoked") &&
				(host.accountId === undefined ? principal.superAdmin : host.accountId === accountId),
		);
		const byId = known.find((host) => host.id === ref);
		if (byId !== undefined) return byId;
		const named = known.filter((host) => host.name === ref);
		if (named.length > 1) throw new KantelError("invalid", `${named.length} hosts are named ${ref}: give its ID`);
		const [host] = named;
		if (host === undefined) throw notFound("host");
		return host;
	}

	// Views: what the API answers for a record.

	/**
	 * What an hour of it costs: by what its host gave it, else what it asked for, else its named size (an isolate made
	 * before shapes counts as the default 256 MB).
	 */
	const rateOf = (sandbox: SandboxRuns) => {
		const resources =
			sandbox.resources ??
			sandbox.shape ??
			(sandbox.type === "isolate"
				? { vcpus: 0, memoryMb: computeSchema.ISOLATE_MEMORY_MB.default }
				: (LEGACY_SIZES[sandbox.size ?? "default"] ?? LEGACY_SIZES.default));
		return hourlyRate(rates, sandbox.type, resources);
	};

	/**
	 * What a sandbox's runs over `[from, to)` cost: each at its own rate where it has one (an upgraded isolate's run before
	 * its upgrade, priced as the isolate it was), else at the sandbox's rate now.
	 */
	const costOf = (sandbox: SandboxRuns, from: number, to: number): number => {
		const rate = rateOf(sandbox);
		let cost = 0;
		for (const run of sandbox.runs) cost += (runningMs([run], from, to) / 3_600_000) * (run.ratePerHour ?? rate);
		return cost;
	};

	/**
	 * A sandbox's mean CPU over `[from, to)` (all it has kept, without): its kept means and the one under way, each
	 * weighted by the time it covers, so an hourly mean counts for its hour and one outside the span not at all.
	 */
	const meanCpu = (sandbox: StoredSandbox, from = 0, to = now()) => spanMean(withPartial(sandbox), from, to).cpu;

	/** Its idle stop, and while it runs with one, its last use and when the stop comes if nothing uses it first. */
	function idleView(sandbox: StoredSandbox): Pick<Sandbox, "idleStopMinutes" | "lastActiveAt" | "idleStopsAt"> {
		const minutes = sandbox.idleStopMinutes ?? null;
		if (minutes === null || sandbox.state !== "running") return { idleStopMinutes: minutes };
		const last = lastUse(sandbox);
		return last === undefined
			? { idleStopMinutes: minutes }
			: { idleStopMinutes: minutes, lastActiveAt: last, idleStopsAt: last + minutes * 60_000 };
	}

	/**
	 * The host a sandbox is on, as `principal` may be told it (`mayKnowHost`): its ID and name, or nothing. `hosts` keeps
	 * the host records read for one answer, so a page of sandboxes on a few hosts reads each once.
	 */
	async function hostOfView(
		sandbox: StoredSandbox,
		principal: Principal,
		hosts: Map<string, Promise<StoredHost | undefined>> = new Map(),
	): Promise<Pick<Sandbox, "hostId" | "hostName">> {
		const id = sandbox.hostId;
		if (id === undefined) return {};
		let read = hosts.get(id);
		if (read === undefined) {
			read = store.hosts.get(id);
			hosts.set(id, read);
		}
		const host = await read;
		// A super-admin is shown the ID of a host it has no record of, as before hosts were recorded.
		if (host === undefined) return principal.superAdmin ? { hostId: id } : {};
		return mayKnowHost(principal, host, sandbox.accountId) ? { hostId: id, hostName: host.name } : {};
	}

	/**
	 * Whether the host a sandbox is placed on is connected now (`Sandbox.hostReachable`), told to anyone who sees the
	 * sandbox, whether or not they may know which host it is; absent until it's placed. A host the backend has no word on
	 * (the stub's) is. `reach` keeps the answers for one response, so a page of sandboxes asks once per host.
	 */
	async function hostReachableOf(
		sandbox: StoredSandbox,
		reach: Map<string, Promise<boolean | undefined>> = new Map(),
	): Promise<Pick<Sandbox, "hostReachable">> {
		const id = sandbox.hostId;
		if (id === undefined) return {};
		if (backend.hostConnected === undefined) return { hostReachable: true };
		let read = reach.get(id);
		if (read === undefined) {
			// One that can't be read says nothing: it's left as reachable rather than failing the answer.
			read = backend.hostConnected(id).catch(() => undefined);
			reach.set(id, read);
		}
		return { hostReachable: (await read) ?? true };
	}

	/** Whether a host is connected now, or is back within moments of its connection dropping (`hostReached`). */
	const hostBack = async (hostId: string): Promise<boolean> =>
		(await backend.hostReached?.(hostId).catch(() => undefined)) ?? false;

	/**
	 * Whether a call that needs the sandbox's machine can reach it: refused while its host isn't connected, once a host
	 * that has only just gone has had its moment to come back.
	 */
	async function requireHostReachable(sandbox: StoredSandbox): Promise<void> {
		if ((await hostReachableOf(sandbox)).hostReachable !== false) return;
		if (sandbox.hostId === undefined || !(await hostBack(sandbox.hostId))) throw hostNotConnected();
	}

	/**
	 * `requireHostReachable` for what's on a snapshot's host (its files, a copy of its bytes): refused at once, without
	 * naming the host, rather than failing in the host call. A ref no host backend names (the stub's) always passes.
	 */
	async function requireSnapshotHostReachable(ref: string): Promise<void> {
		const hostId = refHost(ref);
		if (hostId === undefined || backend.hostConnected === undefined) return;
		if ((await backend.hostConnected(hostId).catch(() => undefined)) !== false) return;
		if (!(await hostBack(hostId))) throw hostNotConnected();
	}

	/** The stop a move owed its sandbox (`moving.stopAfter`), as its `stopFor` once it runs again; none kept otherwise. */
	const owedStop = (sandbox: StoredSandbox): Pick<StoredSandbox, "stopFor"> =>
		sandbox.moving?.stopAfter === undefined || sandbox.stopFor !== undefined
			? {}
			: { stopFor: sandbox.moving.stopAfter };

	const movingConflict = () =>
		new KantelError("conflict", "The sandbox is moving to another host; try again once the move ends");

	/**
	 * Whether a sandbox is moving as the API answers it: a move under way is `starting` here, as a boot is, and `running`
	 * while a running sandbox's first copy is made.
	 */
	const movingNow = (sandbox: StoredSandbox): boolean =>
		sandbox.moving !== undefined && (sandbox.state === "starting" || sandbox.state === "running");

	/** Its state as the API answers it: a move under way is answered `moving`. */
	function publicState(sandbox: StoredSandbox): SandboxState {
		return movingNow(sandbox) ? "moving" : sandbox.state;
	}

	/** A move under way, as the API answers it: its target only where the caller may know the host. */
	function moveView(sandbox: StoredSandbox, host: { readonly hostId?: string }): { readonly move?: Sandbox["move"] } {
		const moving = sandbox.moving;
		if (moving === undefined || !movingNow(sandbox)) return {};
		// Its new host only for a caller who may know its host.
		const to = moving.to !== undefined && host.hostId !== undefined ? moving.to : undefined;
		return {
			move: {
				phase: moving.phase,
				keepMemory: moving.keepMemory === true,
				...(moving.restartReason === undefined ? {} : { restartReason: moving.restartReason }),
				startedAt: moving.at,
				...(to === undefined ? {} : { hostId: to }),
			},
		};
	}

	async function sandboxView(
		sandbox: StoredSandbox,
		principal: Principal,
		hosts?: Map<string, Promise<StoredHost | undefined>>,
		reach?: Map<string, Promise<boolean | undefined>>,
	): Promise<Sandbox> {
		const [host, reachable] = await Promise.all([
			hostOfView(sandbox, principal, hosts),
			hostReachableOf(sandbox, reach),
		]);
		const at = now();
		const seconds = runningMs(sandbox.runs, 0, at) / 1000;
		const rate = rateOf(sandbox);
		return {
			id: sandbox.id,
			accountId: sandbox.accountId,
			name: sandbox.name,
			subdomain: sandbox.subdomain,
			type: sandbox.type,
			size: sandbox.size,
			// What it asked for, so a sandbox of a shape no size names reads as that shape while it starts.
			shape: sandbox.shape === undefined ? undefined : { ...sandbox.shape },
			resources: sandbox.resources,
			image: sandbox.image,
			state: publicState(sandbox),
			...moveView(sandbox, host),
			health: sandbox.health,
			reason: sandbox.reason,
			placementReason: sandbox.placementReason,
			visibility: sandbox.visibility,
			capabilities: withLanguages(sandbox.type, sandbox.capabilities),
			labels: sandbox.labels,
			autoStopMinutes: sandbox.autoStopMinutes,
			stopsAt: sandbox.state === "running" ? sandbox.stopsAt : undefined,
			...idleView(sandbox),
			...(sandbox.autoUpgrade === true ? { autoUpgrade: true } : {}),
			...(sandbox.autoUpgradeFrom === undefined ? {} : { autoUpgradeFrom: sandbox.autoUpgradeFrom }),
			...(sandbox.onHostLost === "recreate" ? { onHostLost: "recreate" as const } : {}),
			...(sandbox.upgradedFrom === undefined ? {} : { upgradedFrom: { ...sandbox.upgradedFrom } }),
			...(sandbox.moved === undefined ? {} : { moved: { ...sandbox.moved } }),
			latestSnapshotId: sandbox.latestSnapshotId,
			latestSnapshotAt: sandbox.latestSnapshotId === undefined ? undefined : sandbox.latestSnapshotAt,
			source: sandbox.source,
			...environmentFields(environmentIdsOf(sandbox)),
			template: sandbox.template === undefined ? undefined : { ...sandbox.template },
			grants: (sandbox.grants ?? []).map(copyGrant),
			createdBy: sandbox.createdBy,
			createdAt: sandbox.createdAt,
			startedAt: sandbox.startedAt,
			stoppedAt: sandbox.stoppedAt,
			...(sandbox.mounts === undefined
				? {}
				: { mounts: sandbox.mounts.map((mount) => ({ ...mount, source: { ...mount.source } })) }),
			...(sandbox.stickyDisks === undefined ? {} : { stickyDisks: sandbox.stickyDisks.map((disk) => ({ ...disk })) }),
			cost: { currency: rates.currency, total: round(costOf(sandbox, 0, at)), ratePerHour: rate },
			usage: {
				runningSeconds: round(seconds),
				cpuSeconds: round(seconds * meanCpu(sandbox)),
				...sparklines(sandbox),
				...(sandbox.state === "running" ? guestMemoryView(sandbox.id) : {}),
				...peakView(peakOf(sandbox)),
			},
			...host,
			...pooled(sandbox.poolId),
			...reachable,
			base: baseView(sandbox.base),
			...(sandbox.startup === undefined ? {} : { startup: { ...sandbox.startup } }),
		};
	}

	/**
	 * How many of an account's sandboxes were made from each snapshot (`source.snapshotId`: a create from it, or a fork
	 * from it; `upgradedFrom.snapshotId`: an upgrade into it), deleted ones included, by the snapshot's ID: a snapshot's
	 * `uses`.
	 */
	async function usesIn(accountId: string): Promise<Map<string, number>> {
		if (store.snapshotUses !== undefined) return store.snapshotUses(accountId);
		const uses = new Map<string, number>();
		for (const sandbox of await store.sandboxes.list({ accountId })) {
			const from = sandbox.source?.snapshotId;
			if (from !== undefined) uses.set(from, (uses.get(from) ?? 0) + 1);
			// And what an upgrade started its microVM from.
			const into = sandbox.upgradedFrom?.snapshotId;
			if (into !== undefined) uses.set(into, (uses.get(into) ?? 0) + 1);
		}
		return uses;
	}

	/** A snapshot as the API answers it; `uses` from `usesIn`, 0 for one just made. */
	const snapshotView = (snapshot: StoredSnapshot, uses = 0): computeSchema.Snapshot => ({
		id: snapshot.id,
		accountId: snapshot.accountId,
		kind: snapshot.kind,
		name: snapshot.name,
		description: snapshot.description,
		...(snapshot.labels === undefined ? {} : { labels: snapshot.labels }),
		sandboxId: snapshot.sandboxId,
		sandboxType: snapshot.sandboxType,
		state: snapshot.state,
		trigger: snapshot.trigger,
		memory: snapshot.memory,
		...recordedMachine(snapshot),
		...(snapshot.minMemoryMb === undefined ? {} : { minMemoryMb: snapshot.minMemoryMb }),
		sizeBytes: snapshot.sizeBytes,
		uses,
		createdAt: snapshot.createdAt,
		// An automatic snapshot's state is from when it was taken; a saved one's only where it was kept, since one saved
		// before then may be a copy of an older snapshot.
		...(snapshot.takenAt !== undefined
			? { takenAt: snapshot.takenAt }
			: snapshot.kind === "automatic"
				? { takenAt: snapshot.createdAt }
				: {}),
		createdBy: snapshot.createdBy,
		expiresAt: snapshot.expiresAt,
		base: baseView(snapshot.base),
		...pooled(snapshot.poolId),
	});

	/** A version of a base image as the admin list answers it: what the index says of it, its commit left out. */
	const baseVersionView = (version: BaseImageVersion): computeSchema.BaseImageVersion => ({
		version: version.version,
		digest: version.digest,
		builtAt: version.builtAt,
		signed: version.signed,
		...(version.reason === undefined ? {} : { reason: version.reason }),
		...(version.scan === undefined
			? {}
			: {
					scan: {
						scanner: version.scan.scanner,
						scannedAt: version.scan.scannedAt,
						counts: { ...version.scan.counts },
						fixable: { ...version.scan.fixable },
						findings: version.scan.findings.map((finding) => ({
							id: finding.id,
							severity: finding.severity,
							package: finding.package,
							installed: finding.installed,
							...(finding.fixed === undefined ? {} : { fixed: finding.fixed }),
							...(finding.title === undefined ? {} : { title: finding.title }),
						})),
					},
				}),
	});

	const commandView = (command: StoredCommand): computeSchema.Command => ({
		id: command.id,
		sandboxId: command.sandboxId,
		command: command.command,
		cwd: command.cwd,
		state: command.state,
		exitCode: command.exitCode,
		stdout: command.stdout,
		stderr: command.stderr,
		truncated: command.truncated,
		startedAt: command.startedAt,
		endedAt: command.endedAt,
		durationMs: command.durationMs,
		...(command.needsMicrovm === undefined ? {} : { needsMicrovm: { ...command.needsMicrovm } }),
		...(command.terminated === undefined ? {} : { terminated: command.terminated }),
		...(command.rerunAs === undefined ? {} : { rerunAs: command.rerunAs }),
		...(command.rerunOf === undefined ? {} : { rerunOf: command.rerunOf }),
	});

	const apiKeyView = (key: StoredApiKey): computeSchema.ApiKey => ({
		id: key.id,
		accountId: key.accountId,
		name: key.name,
		prefix: key.prefix,
		scopes: [...key.scopes],
		sandboxIds: key.sandboxIds === undefined ? undefined : [...key.sandboxIds],
		createdBy: key.createdBy,
		createdAt: key.createdAt,
		expiresAt: key.expiresAt,
		lastUsedAt: key.lastUsedAt,
		revokedAt: key.revokedAt,
	});

	const webhookView = (webhook: StoredWebhook): computeSchema.Webhook => ({
		id: webhook.id,
		accountId: webhook.accountId,
		name: webhook.name,
		url: webhook.url,
		events: [...webhook.events],
		enabled: webhook.enabled,
		createdAt: webhook.createdAt,
		lastDelivery: webhook.lastDelivery,
	});

	const telemetryView = (telemetry: StoredTelemetry): computeSchema.TelemetryExport => ({
		accountId: telemetry.accountId,
		endpoint: telemetry.endpoint,
		headerNames: telemetry.sealedHeaders === undefined ? Object.keys(telemetry.headers) : [...telemetry.headerNames],
		signals: [...telemetry.signals],
		lastExport: telemetry.lastExport,
		updatedAt: telemetry.updatedAt,
	});

	const proxyView = (proxy: StoredProxy): computeSchema.ProxySettings => ({
		accountId: proxy.accountId,
		enabled: proxy.enabled,
		defaultAction: proxy.defaultAction,
		allow: [...proxy.allow],
		deny: [...proxy.deny],
		upstream:
			proxy.upstream === undefined
				? undefined
				: {
						url: proxy.upstream.url,
						headerNames:
							proxy.sealedUpstreamHeaders === undefined
								? Object.keys(proxy.upstreamHeaders ?? {})
								: [...proxy.upstream.headerNames],
					},
		attribution: proxy.attribution,
		updatedAt: proxy.updatedAt,
	});

	/** A sandbox's environments as they are now, in order; one deleted meanwhile is left out. */
	async function environmentsOf(
		sandbox: Pick<StoredSandbox, "environmentIds" | "environmentId">,
	): Promise<StoredEnvironment[]> {
		const found = await Promise.all(environmentIdsOf(sandbox).map((id) => store.environments.get(id)));
		return found.filter((environment): environment is StoredEnvironment => environment !== undefined);
	}

	/** What `environments` give a sandbox, in order (`resolveEnvironments`). */
	const resolved = (environments: readonly StoredEnvironment[]): EnvironmentResolution =>
		resolveEnvironments(environments, clonePath);

	/** States where a microVM may still be running on its host and hold cached signing authority. */
	const SIGNING_LIVE_STATES: ReadonlySet<SandboxState> = new Set(["running", "stopping", "error"]);

	/**
	 * Canonical token for the committed signing inputs of a sandbox: the ordered (id, signingVersion) pairs of its
	 * attached environments that have (or had) a signing key, plus its own `signingFloor`. Empty string when none apply.
	 */
	const signingStateToken = (environments: readonly StoredEnvironment[], floor: number | undefined): string => {
		const parts: string[] = [];
		for (const environment of environments) {
			const version = environment.signingVersion ?? environment.gitSigning?.version;
			if (version !== undefined) parts.push(`${environment.id}=${version}`);
		}
		if (floor !== undefined) parts.push(`floor=${floor}`);
		return parts.join(",");
	};

	const hasPendingSigning = (
		sandbox: Pick<StoredSandbox, "signingFloor" | "signingApplied" | "signingAppliedState">,
		environments: readonly StoredEnvironment[],
	): boolean => {
		const state = signingStateToken(environments, sandbox.signingFloor);
		const appliedState = sandbox.signingAppliedState ?? "";
		if (state !== appliedState) return true;
		const version = signingVersionOf(environments, sandbox.signingFloor);
		return version !== undefined && (sandbox.signingApplied ?? Number.NEGATIVE_INFINITY) < version;
	};

	type EgressResolution = {
		egress?: BackendEgress;
		egressRevision?: number;
		gitSigning?: BackendGitSigning;
		clearGitSigning?: boolean;
		signingVersion?: number;
		signingState?: string;
	};

	const backendEgressOf = (egress: EgressResolution): Omit<EgressResolution, "signingState"> => {
		const { signingState: _state, ...rest } = egress;
		return rest;
	};

	const sentSigningOf = (egress: { readonly signingVersion?: number; readonly signingState?: string }) => ({
		...(egress.signingVersion === undefined ? {} : { signingVersion: egress.signingVersion }),
		...(egress.signingState === undefined ? {} : { signingState: egress.signingState }),
	});

	/**
	 * A sandbox's egress for the backend, `{ egress }` to spread into a spec: the account's proxy settings when they're
	 * on, with its protected variables' hosts (never a value) and its environment's and its own grants. With the proxy
	 * off, a sandbox with protected variables or grants still goes through it, open but for the grants, so its
	 * placeholders are swapped. With neither, nothing.
	 */
	const egressFor = async (accountId: string, subject?: EgressSubject): Promise<EgressResolution> => {
		// The revision goes with no egress too: a boot states its egress, none being the host's default, and an update
		// read before it (an empty egress included) is then older and refused.
		const revision = subject?.egressRevision === undefined ? {} : { egressRevision: subject.egressRevision };
		const [proxy, environments] = await Promise.all([
			store.proxies.get(accountId),
			subject === undefined ? [] : environmentsOf(subject),
		]);
		const resolution = resolved(environments);
		const signingWinner = subject === undefined ? undefined : resolution.gitSigning;
		const resolvedSigningVersion =
			subject === undefined ? undefined : signingVersionOf(environments, subject.signingFloor);
		const resolvedSigningState =
			subject === undefined ? undefined : signingStateToken(environments, subject.signingFloor);
		const signing =
			subject === undefined
				? {}
				: signingWinner !== undefined
					? {
							gitSigning: {
								format: signingWinner.item.format,
								keyId: signingWinner.item.keyId,
								fingerprint: signingWinner.item.fingerprint,
								publicKey: signingWinner.item.publicKey,
								version: resolvedSigningVersion ?? signingWinner.item.version,
							},
							signingVersion: resolvedSigningVersion ?? signingWinner.item.version,
							signingState: resolvedSigningState,
						}
					: {
							clearGitSigning: true as const,
							...(resolvedSigningVersion === undefined ? {} : { signingVersion: resolvedSigningVersion }),
							signingState: resolvedSigningState,
						};
		const bound = subject === undefined ? [] : protectedWinners(subject, resolution).map(({ winner }) => winner.item);
		const grants = [...resolution.grants, ...(subject?.grants ?? [])];
		const on = proxy?.enabled;
		if (!on && bound.length === 0 && grants.length === 0) return { ...revision, ...signing };
		const base: BackendEgress = proxy?.enabled
			? {
					defaultAction: proxy.defaultAction,
					allow: [...proxy.allow],
					deny: [...proxy.deny],
					...(proxy.upstream === undefined
						? {}
						: { upstream: { url: proxy.upstream.url, headers: { ...(await secrets.upstream.open(proxy)) } } }),
					attribution: proxy.attribution,
				}
			: { defaultAction: "allow", allow: [], deny: [], attribution: false };
		return {
			egress: {
				...base,
				...(bound.length === 0
					? {}
					: {
							protected: {
								version: secretsVersionOf(environments, subject?.secretsFloor) ?? now(),
								intercept: unique(bound.flatMap((variable) => variable.bindings.map((binding) => binding.host))),
							},
						}),
				...(grants.length === 0 ? {} : { grants: grants.map(backendGrant) }),
				...(subject?.egressRevision === undefined ? {} : { revision: subject.egressRevision }),
			},
			...revision,
			...signing,
		};
	};

	/**
	 * `egressFor` a sandbox already stored `starting`, for its boot. A failure (the upstream's header values can't be
	 * opened, say) is thrown by `spec`, called as it boots, so it ends in `error`, said so: thrown here, before its boot,
	 * it would leave it `starting` with nothing to end it.
	 */
	const bootEgressFor = (accountId: string, subject: EgressSubject) =>
		egressFor(accountId, subject).then(
			(egress) => ({ spec: () => backendEgressOf(egress), signing: sentSigningOf(egress) }),
			(error: unknown) => ({
				spec: (): ReturnType<typeof backendEgressOf> => {
					throw error;
				},
				signing: {},
			}),
		);

	/**
	 * Moves a sandbox's `egressRevision` on, after a change to what its egress is made of has been written: an egress
	 * read after this has the change in it and a later revision than any read before, which its host then ignores.
	 */
	const bumpEgress = (sandboxId: string) =>
		patchSandbox(sandboxId, (current) => ({ ...current, egressRevision: later(current.egressRevision) }));

	/** A refusal by a host that can't enforce egress grants or protected variables. */
	const unenforceable = (error: unknown) => error instanceof KantelError && error.code === "not_supported";

	/**
	 * Takes a starting or running sandbox out of service because its egress, as stored, isn't what its host enforces
	 * (its host lacks the feature, or a boot couldn't get its egress there). It is first made due to stop now, durably
	 * (`stopsAt`, with `stopFor` the reason), so that whatever happens next it is stopped: then it is stopped as the
	 * sweep stops a sandbox past its time, and a stop that doesn't reach its host (its link lost) leaves it running and
	 * due, for the sweep to stop once its host is connected (and one whose gateway went before it was carried out, once
	 * its claim on it lapses, `STOP_LEASE_MS`).
	 *
	 * Only for what was found unenforceable: the sandbox in the state and at the `egressRevision` the refused delivery
	 * (or the boot) was for. A newer egress (a clear, a boot's fresh revision) or another lifecycle step since leaves it
	 * to its own delivery, and it answers `false`. A boot gives its `placement`, written with the intent, so the stop
	 * and its retries know the host. `publishing` is what else changes with the intent: a boot's (an upgrade's microVM,
	 * its type, which its stop and snapshot are then), or an undone upgrade's (the isolate's runs and stop times as they
	 * were, `restoreUpgrade`). `wait` awaits the stop (never from inside the sandbox's own queued work,
	 * which the stop queues behind).
	 */
	async function enforceStop(
		sandboxId: string,
		reason: string,
		wait: boolean,
		evaluated: Pick<StoredSandbox, "state" | "egressRevision" | "signingFloor">,
		placement?: Placement,
		publishing?: (sandbox: StoredSandbox) => Partial<StoredSandbox>,
		/**
		 * Only while this holds (a settled create's attempt, `settleLostCreate`) is it made due to stop. Its move to
		 * `stopping`, which is what sends the stop, is then fenced to that intent and the lifecycle it was made in, which
		 * making it due doesn't move on and any later attempt does: so it stops the attempt it was decided for, never a
		 * later one.
		 */
		fence: (sandbox: StoredSandbox) => boolean = () => true,
	): Promise<boolean> {
		const at = now();
		const due = await patchSandbox(sandboxId, (current) =>
			fence(current) &&
			current.state === evaluated.state &&
			current.egressRevision === evaluated.egressRevision &&
			current.signingFloor === evaluated.signingFloor &&
			// Its host revoked under its boot (`strandOn`): its boot ends it `error`, not a stop its host can't take.
			(placement === undefined || !(current.strandedOn ?? []).includes(placement.hostId))
				? {
						...current,
						...publishing?.(current),
						...(placement === undefined
							? {}
							: {
									hostId: placement.hostId,
									resources: placement.resources ?? current.resources,
									capabilities: placement.capabilities,
									...placedBase(placement),
								}),
						stopsAt: at,
						stopFor: reason,
					}
				: undefined,
		);
		if (due === undefined) return false;
		const lifecycle = due.lifecycle ?? 0;
		const still = (current: StoredSandbox) => current.stopFor === reason && (current.lifecycle ?? 0) === lifecycle;
		const began = await beginStop(due, false, reason, undefined, still, true).catch(() => undefined);
		if (began !== undefined) {
			if (wait) await began.work.catch(() => undefined);
			else keepGoing(began.work);
		}
		return true;
	}

	/** Records that a sandbox's backend took its egress at `revision`: `egressApplied` only moves on. */
	const markApplied = (sandboxId: string, revision: number | undefined) =>
		revision === undefined
			? Promise.resolve(undefined)
			: patchSandbox(sandboxId, (current) =>
					(current.egressApplied ?? Number.NEGATIVE_INFINITY) >= revision
						? undefined
						: { ...current, egressApplied: revision },
				);

	/**
	 * Sends a sandbox (as just read) its egress as it is now, and records the revision once its backend has taken it.
	 * What its egress is made of is read after the sandbox, so the revision sent is never later than what was read with
	 * it. A failure leaves `egressApplied` behind, for the sweep to send again.
	 */
	async function deliverEgress(sandbox: StoredSandbox): Promise<void> {
		const update = backend.updateEgress?.bind(backend);
		if (update === undefined) return;
		const { egress } = await egressFor(sandbox.accountId, sandbox);
		await update(sandbox.id, egress, sandbox.egressRevision);
		await markApplied(sandbox.id, sandbox.egressRevision);
	}

	/** How many sends of each sandbox's egress are under way, by ID: the sweep leaves those sandboxes be. */
	const delivering = new Map<string, number>();

	/**
	 * Sends each running sandbox its egress as it is now, to the backend, where it can take it while the sandbox runs:
	 * the sandbox is read again first. A starting one is left to its boot, which reconciles before it runs; one whose
	 * update fails (its host away) is sent again by the sweep, as it is then.
	 */
	const pushEgress = (sandboxes: readonly StoredSandbox[]) => {
		if (backend.updateEgress === undefined) return;
		for (const sandbox of sandboxes) {
			delivering.set(sandbox.id, (delivering.get(sandbox.id) ?? 0) + 1);
			const work = (async () => {
				const current = await store.sandboxes.get(sandbox.id);
				if (current === undefined || current.state !== "running") return;
				try {
					await deliverEgress(current);
				} catch (error) {
					if (!unenforceable(error)) throw error;
					// Its host can't enforce what its egress now holds (a grant written as it was placed on a host without the
					// feature): it doesn't run on without it. Stopped, its disk kept; it starts again only where it is enforced.
					await enforceStop(current.id, UNENFORCED, true, current);
				}
			})();
			keepGoing(
				work.finally(() => {
					const left = (delivering.get(sandbox.id) ?? 1) - 1;
					if (left > 0) delivering.set(sandbox.id, left);
					else delivering.delete(sandbox.id);
				}),
			);
		}
	};

	/**
	 * The sandboxes that have an environment, but deleted ones. Environments and their sandboxes share an account:
	 * `account`, the account's sandboxes as `undeleted` read them, when the caller has them already.
	 */
	const sandboxesWith = async (
		environment: Pick<StoredEnvironment, "id" | "accountId">,
		account?: readonly StoredSandbox[],
	) =>
		(account ?? (await undeleted({ accountId: environment.accountId }))).filter(
			(sandbox) => sandbox.state !== "deleted" && environmentIdsOf(sandbox).includes(environment.id),
		);

	/** The sandboxes with an environment that run, or are starting (and will reconcile when they run). */
	const liveFrom = async (environment: Pick<StoredEnvironment, "id" | "accountId">) =>
		(await sandboxesWith(environment)).filter((sandbox) => sandbox.state === "running" || sandbox.state === "starting");

	/**
	 * Whether a variable of this name in an environment decides which protected value a running sandbox's placeholder
	 * stands for: one with other environments has a placeholder of the name, so the variable shadows (or shadowed) one.
	 */
	const shadowsProtected = async (environment: Pick<StoredEnvironment, "id" | "accountId">, name: string) =>
		(await liveFrom(environment)).some(
			(sandbox) => environmentIdsOf(sandbox).length > 1 && Object.hasOwn(sandbox.placeholders ?? {}, name),
		);

	/**
	 * A sandbox's next protected-values version: past every version it may have been given, which is at most the newest
	 * of its environments' and its floor, and past now.
	 */
	const nextFloorOf = async (sandbox: StoredSandbox): Promise<number> =>
		nextSecretsVersion(secretsVersionOf(await environmentsOf(sandbox), sandbox.secretsFloor) ?? 0, now());

	/**
	 * Tells the hosts of an environment's running sandboxes that its protected values changed, so they drop what they
	 * hold and fetch them again, and gives them its egress as it is now (the hosts to intercept, the grants). A starting
	 * one's revision moves on too, so its boot sees the change and reconciles.
	 */
	async function pushEnvironment(
		environment: Pick<StoredEnvironment, "id" | "accountId">,
		version: number | undefined,
	): Promise<void> {
		const live = await liveFrom(environment);
		const bumped = (
			await Promise.all(
				live.map(async (sandbox) => {
					if (version === undefined) return bumpEgress(sandbox.id);
					// Its protected values changed: its own version moves past any it was given, from all its environments
					// (this one as it is now), so one of several whose version is behind another's still counts as a change.
					const floor = await nextFloorOf(sandbox);
					return patchSandbox(sandbox.id, (current) => ({
						...current,
						secretsFloor: Math.max(floor, current.secretsFloor ?? 0),
						egressRevision: later(current.egressRevision),
					}));
				}),
			)
		).filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined);
		const running = bumped.filter((sandbox) => sandbox.state === "running");
		const updateSecrets = backend.updateSecrets?.bind(backend);
		if (version !== undefined && updateSecrets !== undefined) {
			for (const sandbox of running) {
				if (sandbox.secretsFloor !== undefined) keepGoing(updateSecrets(sandbox.id, sandbox.secretsFloor));
			}
		}
		pushEgress(running);
	}

	/** Records that a sandbox's backend took its signing config at `version` / `state`: `signingApplied` only moves on. */
	const markSigningApplied = (sandboxId: string, version: number | undefined, state: string | undefined) =>
		version === undefined
			? Promise.resolve(undefined)
			: patchSandbox(sandboxId, (current) => {
					const applied = current.signingApplied ?? Number.NEGATIVE_INFINITY;
					if (applied > version) return undefined;
					const nextState = state === undefined || state === "" ? undefined : state;
					if (applied === version && current.signingAppliedState === nextState) return undefined;
					return { ...current, signingApplied: version, signingAppliedState: nextState };
				});

	/**
	 * Sends a live (or booting) microVM its current host-side Git signing config (or null to clear), and records
	 * `signingApplied` and `signingAppliedState` only once the host acknowledges it. A failure leaves them behind the
	 * committed policy so the sweep retries once the host is reachable again.
	 */
	async function deliverSigning(sandbox: StoredSandbox): Promise<{ version: number; state: string } | undefined> {
		if (sandbox.type !== "microvm") return undefined;
		const update = backend.updateSigning?.bind(backend);
		if (update === undefined) return undefined;
		let current = sandbox;
		let environments = await environmentsOf(current);
		let resolution = resolved(environments);
		let winner = resolution.gitSigning;
		let resolvedVersion = signingVersionOf(environments, current.signingFloor);
		let state = signingStateToken(environments, current.signingFloor);
		const appliedState = current.signingAppliedState ?? "";
		if (winner === undefined && resolvedVersion === undefined && appliedState === "") return undefined;
		// If committed signing inputs changed (e.g. a key or environment deletion committed before `signingFloor` was
		// written, or a lower-versioned attached environment changed under a higher-versioned one) without producing a
		// version strictly past what the host last acknowledged, raise `signingFloor` first so the host rejects older
		// in-flight `signing.fetch` responses and serves this version on any subsequent fetch.
		if (
			state !== appliedState &&
			(resolvedVersion === undefined || resolvedVersion <= (current.signingApplied ?? Number.NEGATIVE_INFINITY))
		) {
			const floor = nextSecretsVersion(
				Math.max(resolvedVersion ?? 0, current.signingApplied ?? 0, current.signingFloor ?? 0),
				now(),
			);
			const bumped = await patchSandbox(current.id, (latest) => ({
				...latest,
				signingFloor: Math.max(floor, latest.signingFloor ?? 0),
			}));
			if (bumped === undefined) return undefined;
			current = bumped;
			environments = await environmentsOf(current);
			resolution = resolved(environments);
			winner = resolution.gitSigning;
			resolvedVersion = signingVersionOf(environments, current.signingFloor);
			state = signingStateToken(environments, current.signingFloor);
		}
		const version = resolvedVersion ?? now();
		const signing: BackendGitSigning | null =
			winner === undefined
				? null
				: {
						format: winner.item.format,
						keyId: winner.item.keyId,
						fingerprint: winner.item.fingerprint,
						publicKey: winner.item.publicKey,
						version,
					};
		try {
			await update(current.id, signing, version);
		} catch (error) {
			// A sandbox in `error` may never have been created on a host or already be gone there; `not_found` confirms
			// no running VM remains on any host to hold cached signing authority.
			if (current.state === "error" && error instanceof KantelError && error.code === "not_found") {
				await markSigningApplied(current.id, version, state);
				return { version, state };
			}
			throw error;
		}
		await markSigningApplied(current.id, version, state);
		return { version, state };
	}

	/** How many sends of each sandbox's Git signing config are under way, by ID: the sweep leaves those sandboxes be. */
	const deliveringSigning = new Map<string, number>();

	const pushSigning = (sandboxes: readonly StoredSandbox[]) => {
		if (backend.updateSigning === undefined) return;
		for (const sandbox of sandboxes) {
			if (sandbox.type !== "microvm") continue;
			deliveringSigning.set(sandbox.id, (deliveringSigning.get(sandbox.id) ?? 0) + 1);
			const work = (async () => {
				const current = await store.sandboxes.get(sandbox.id);
				if (current === undefined || !SIGNING_LIVE_STATES.has(current.state) || current.type !== "microvm") return;
				try {
					await deliverSigning(current);
				} catch (error) {
					if (!unenforceable(error)) throw error;
					// Its host doesn't support host-side Git signing: don't leave a running VM pretending signing applied.
					if (current.state === "running") {
						await enforceStop(current.id, UNSUPPORTED_SIGNING, true, current);
					}
				}
			})();
			keepGoing(
				work.finally(() => {
					const left = (deliveringSigning.get(sandbox.id) ?? 1) - 1;
					if (left > 0) deliveringSigning.set(sandbox.id, left);
					else deliveringSigning.delete(sandbox.id);
				}),
			);
		}
	};

	/** Moves every potentially live or booting sandbox of `environment` past its previous signing version and pushes to hosts. */
	async function pushEnvironmentSigning(
		environment: Pick<StoredEnvironment, "id" | "accountId" | "signingVersion">,
	): Promise<void> {
		const tracked = (await sandboxesWith(environment)).filter(
			(sandbox) => sandbox.state === "starting" || SIGNING_LIVE_STATES.has(sandbox.state),
		);
		const bumped = (
			await Promise.all(
				tracked.map(async (sandbox) => {
					const currentVersion = signingVersionOf(await environmentsOf(sandbox), sandbox.signingFloor) ?? 0;
					const floor = nextSecretsVersion(Math.max(currentVersion, environment.signingVersion ?? 0), now());
					return patchSandbox(sandbox.id, (current) => ({
						...current,
						signingFloor: Math.max(floor, current.signingFloor ?? 0),
						egressRevision: later(current.egressRevision),
					}));
				}),
			)
		).filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined);
		pushSigning(bumped.filter((sandbox) => SIGNING_LIVE_STATES.has(sandbox.state)));
	}

	/**
	 * Refuses a change that needs its sandboxes' hosts to enforce egress grants or protected variables when one of them
	 * says it doesn't: it would drop them and carry on, and the change would show as applied. A sandbox on no host yet
	 * is placed only where they are enforced.
	 */
	async function requireEnforcing(sandboxes: readonly StoredSandbox[]): Promise<void> {
		const placed = sandboxes.filter(
			(sandbox) => sandbox.hostId !== undefined && (sandbox.state === "running" || sandbox.state === "starting"),
		);
		if (placed.length === 0) return;
		const { hosts } = await backend.capabilities();
		for (const sandbox of placed) {
			const host = hosts.find((each) => each.id === sandbox.hostId);
			// A backend that names no features (the stub) enforces what it is given however its sandboxes run.
			if (host?.features === undefined || host.features.includes(EGRESS_POLICY_FEATURE)) continue;
			throw new KantelError(
				"not_supported",
				`The sandbox ${sandbox.name}'s host (${host.name}) doesn't enforce egress grants or protected variables; upgrade its kantel-host first`,
			);
		}
	}

	async function requireSigningCapable(sandboxes: readonly StoredSandbox[]): Promise<void> {
		const placed = sandboxes.filter(
			(sandbox) =>
				sandbox.type === "microvm" &&
				sandbox.hostId !== undefined &&
				(sandbox.state === "running" || sandbox.state === "starting"),
		);
		if (placed.length === 0) return;
		const { hosts } = await backend.capabilities();
		for (const sandbox of placed) {
			const host = hosts.find((each) => each.id === sandbox.hostId);
			// A backend that names no features (the stub) accepts signing without host-feature checks.
			if (host?.features === undefined || host.features.includes(GIT_SIGNING_FEATURE)) continue;
			throw new KantelError(
				"not_supported",
				`The sandbox ${sandbox.name}'s host (${host.name}) doesn't support host-side Git signing; upgrade its kantel-host first`,
			);
		}
	}

	const variableView = (variable: StoredEnvironmentVariable): computeSchema.EnvironmentVariable => ({
		name: variable.name,
		protected: variable.protected,
		// Never a protected one's: it is kept sealed, and only its sandboxes' hosts are given it.
		...(variable.protected || variable.value === undefined ? {} : { value: variable.value }),
		bindings: variable.protected ? variable.bindings.map(copyBinding) : [],
		updatedAt: variable.updatedAt,
	});

	const fileView = (file: StoredEnvironmentFile): computeSchema.EnvironmentFile => ({
		path: file.path,
		mode: file.mode,
		sizeBytes: file.sizeBytes,
		updatedAt: file.updatedAt,
	});

	const gitSigningView = (signing: StoredEnvironmentGitSigning): computeSchema.EnvironmentGitSigning => ({
		format: signing.format,
		keyId: signing.keyId,
		fingerprint: signing.fingerprint,
		publicKey: signing.publicKey,
		allowedEmails: [...signing.allowedEmails],
		updatedAt: signing.updatedAt,
	});

	/** An environment as the API answers it; `account`, its account's sandboxes as `undeleted` read them, if read already. */
	async function environmentView(
		environment: StoredEnvironment,
		account?: readonly StoredSandbox[],
	): Promise<computeSchema.Environment> {
		const made = await sandboxesWith(environment, account);
		return {
			id: environment.id,
			accountId: environment.accountId,
			name: environment.name,
			...(environment.description === undefined ? {} : { description: environment.description }),
			variables: environment.variables.map(variableView),
			files: environment.files.map(fileView),
			repos: environment.repos.map(copyRepo),
			grants: environment.grants.map(copyGrant),
			...(environment.gitSigning === undefined ? {} : { gitSigning: gitSigningView(environment.gitSigning) }),
			sandboxCount: made.length,
			createdAt: environment.createdAt,
			updatedAt: environment.updatedAt,
		};
	}

	const egressEntryView = (entry: StoredEgressEntry): computeSchema.EgressEntry => ({
		id: entry.id,
		at: entry.at,
		method: entry.method,
		host: entry.host,
		port: entry.port,
		...(entry.path === undefined ? {} : { path: entry.path }),
		decision: entry.decision,
		...(entry.reason === undefined ? {} : { reason: entry.reason }),
		...(entry.rule === undefined ? {} : { rule: entry.rule }),
		...(entry.code === undefined ? {} : { code: entry.code }),
		swapped: [...entry.swapped],
		inspected: entry.inspected,
		...(entry.status === undefined ? {} : { status: entry.status }),
		bytesUp: entry.bytesUp,
		bytesDown: entry.bytesDown,
	});

	/** A sandbox's egress log, newest first. */
	async function egressLog(sandboxId: string): Promise<StoredEgressEntry[]> {
		const entries = await store.egress.list({ sandboxId });
		// Oldest first by arrival from the store; newest first by time, and the later arrival first of two at one time.
		return entries
			.map((entry, index) => ({ entry, index }))
			.sort((a, b) => b.entry.at - a.entry.at || b.index - a.index)
			.map(({ entry }) => entry);
	}

	async function sandboxEgressView(sandbox: StoredSandbox, limit: number): Promise<computeSchema.SandboxEgress> {
		const [environments, log] = await Promise.all([environmentsOf(sandbox), egressLog(sandbox.id)]);
		const resolution = resolved(environments);
		// One whose variable is gone, plain now or shadowed no longer resolves: it isn't protected any more.
		const protectedVariables: computeSchema.SandboxProtectedVariable[] = protectedWinners(sandbox, resolution).map(
			({ name, placeholder, winner }) => ({
				name,
				placeholderPrefix: placeholder.slice(0, PLACEHOLDER_PREFIX_CHARS),
				bindings: winner.item.bindings.map(copyBinding),
				environmentId: winner.environment.id,
			}),
		);
		const [first] = environments;
		return {
			sandboxId: sandbox.id,
			sandboxName: sandbox.name,
			accountId: sandbox.accountId,
			...(first === undefined ? {} : { environment: { id: first.id, name: first.name } }),
			environments: environments.map((environment) => ({ id: environment.id, name: environment.name })),
			protectedVariables,
			environmentGrants: resolution.grants.map(copyGrant),
			grants: (sandbox.grants ?? []).map(copyGrant),
			entries: log.slice(0, limit).map(egressEntryView),
		};
	}

	/** An environment the caller may act on with `scope`; `not_found` when it doesn't exist or isn't in their accounts. */
	async function environmentFor(
		principal: Principal,
		environmentId: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredEnvironment> {
		const environment = await store.environments.get(environmentId);
		if (environment === undefined) throw notFound("environment");
		const role = await roleIn(store, principal, environment.accountId);
		if (role === undefined) throw notFound("environment");
		requireScope(principal, scope, role);
		return environment;
	}

	/** The environment a create names in an account: an environment's ID, or its name. */
	async function environmentIn(accountId: string, ref: string): Promise<StoredEnvironment> {
		const byId = await store.environments.get(ref);
		if (byId !== undefined && byId.accountId === accountId) return byId;
		const [byName] = await store.environments.list({ accountId, name: ref });
		if (byName === undefined) throw notFound(`environment ${ref}`);
		return byName;
	}

	/** The environments a create names, `environment` or `environments`, in order; each once. */
	async function environmentsNamed(
		accountId: string,
		one: string | undefined,
		many: readonly string[] | undefined,
	): Promise<StoredEnvironment[]> {
		if (one !== undefined && many !== undefined) {
			throw new KantelError("invalid", "Give environment or environments, not both");
		}
		const refs = many ?? (one === undefined ? [] : [one]);
		if (refs.length > MAX_SANDBOX_ENVIRONMENTS) {
			throw new KantelError("invalid", `A sandbox has at most ${MAX_SANDBOX_ENVIRONMENTS} environments`);
		}
		const environments = await Promise.all(refs.map((ref) => environmentIn(accountId, ref)));
		const seen = new Set<string>();
		for (const environment of environments) {
			if (seen.has(environment.id))
				throw new KantelError("invalid", `The environment ${environment.name} is named twice`);
			seen.add(environment.id);
		}
		return environments;
	}

	/** Refuses a sandbox's own variable that would hide a protected variable of its environments. */
	function refuseProtectedClashes(
		own: { readonly [name: string]: string },
		resolution: EnvironmentResolution,
		count: number,
	): void {
		const [name] = protectedClashes(own, resolution);
		if (name === undefined) return;
		const of =
			count > 1 ? `of the environment ${resolution.variables.get(name)?.environment.name}` : "of the environment";
		throw new KantelError("invalid", `${name} is a protected variable ${of}; leave it out of env`);
	}

	/** A sandbox's environments, in order, with what each gives it and whether its files and repositories are to come. */
	async function sandboxEnvironmentsView(sandbox: StoredSandbox): Promise<computeSchema.SandboxEnvironments> {
		const environments = await environmentsOf(sandbox);
		const resolution = resolved(environments);
		const { own } = envLayersOf(sandbox);
		// Pending: its own files or repositories, or a path a move gave it whose file isn't written yet.
		const pending = new Set(
			(sandbox.pendingProvision ?? []).flatMap((work) =>
				work.kind === "paths"
					? (work.paths ?? []).map((path) => resolution.files.get(path)?.environment.id)
					: [work.environmentId],
			),
		);
		return {
			sandboxId: sandbox.id,
			environments: environments.map((environment) => ({
				id: environment.id,
				name: environment.name,
				shadowed: shadowedOf(environment, resolution, own, clonePath),
				pending: pending.has(environment.id),
			})),
			...(resolution.gitSigning === undefined
				? {}
				: {
						gitSigning: {
							environmentId: resolution.gitSigning.environment.id,
							format: resolution.gitSigning.item.format,
							keyId: resolution.gitSigning.item.keyId,
							fingerprint: resolution.gitSigning.item.fingerprint,
							allowedEmails: [...resolution.gitSigning.item.allowedEmails],
						},
					}),
		};
	}

	/**
	 * Gives a sandbox the environments `change` makes of its own, then works its env out again from them as they are now
	 * (its own variables over them), and moves its egress and its protected values' version on. A running sandbox takes
	 * the change at once: its egress and protected values, its env (for new shells, where its host can), and an attached
	 * environment's secret files and repositories, set up in the background. A stopped one gets those when it next runs.
	 */
	async function changeSandboxEnvironments(
		sandbox: StoredSandbox,
		change: (ids: string[]) => string[],
		how: { attached: StoredEnvironment } | { detached: string },
	): Promise<computeSchema.SandboxEnvironments> {
		const before = environmentIdsOf(sandbox);
		const ids = change([...before]);
		if (ids.length > MAX_SANDBOX_ENVIRONMENTS) {
			throw new KantelError("invalid", `A sandbox has at most ${MAX_SANDBOX_ENVIRONMENTS} environments`);
		}
		const settled = ["running", "stopped", "paused", "error"];
		if (!settled.includes(sandbox.state)) throw new KantelError("conflict", `The sandbox is ${sandbox.state}`);
		const read = await Promise.all(ids.map((id) => store.environments.get(id)));
		const environments = read.filter((environment): environment is StoredEnvironment => environment !== undefined);
		// The version its host was last given: the new floor goes past it, so no fetch answers below what it holds.
		const had = await environmentsOf(sandbox);
		const given = secretsVersionOf(had, sandbox.secretsFloor) ?? 0;
		const hadSigning = signingVersionOf(had, sandbox.signingFloor);
		const resolution = resolved(environments);
		const signingTouched =
			hadSigning !== undefined ||
			had.some((environment) => environment.gitSigning !== undefined) ||
			resolution.gitSigning !== undefined;
		const attached = "attached" in how ? how.attached : undefined;
		const moved = attached !== undefined && before.includes(attached.id);
		// The set-up it needs, recorded with the change: a newly attached environment's files and repositories, and the
		// paths whose winning file another environment now has (a move). A detach needs none: what it wrote stays.
		const newly = attached !== undefined && !moved ? workFor(attached) : [];
		const repaths = changedWinners(resolved(had), resolution).filter(
			(path) => moved || resolution.files.get(path)?.environment.id !== attached?.id,
		);
		const work: ProvisionWork[] = [
			...newly,
			...(attached !== undefined && repaths.length > 0
				? [{ id: randomId("pw", 8), kind: "paths" as const, paths: repaths }]
				: []),
		];
		if (attached !== undefined) {
			refuseProtectedClashes(envLayersOf(sandbox).own, resolution, environments.length);
			const enforced = attached.grants.length > 0 || attached.variables.some((variable) => variable.protected);
			if (enforced) await requireEnforcing([sandbox]);
			if (attached.gitSigning !== undefined) await requireSigningCapable([sandbox]);
		}
		let changed = await patchSandbox(sandbox.id, (current) => {
			if (!sameIds(environmentIdsOf(current), before)) {
				throw new KantelError("conflict", "The sandbox's environments changed meanwhile; try again");
			}
			if (!settled.includes(current.state)) throw new KantelError("conflict", `The sandbox is ${current.state}`);
			const envLayers = envLayersOf(current);
			const { env, placeholders } = composeEnv(envLayers, resolution, current.placeholders ?? {}, newPlaceholder);
			// Pending until a set-up has done it, running or not: if a stop gets there first, its next start does it.
			const kept =
				"detached" in how ? pendingWithout(current, how.detached).pendingProvision : current.pendingProvision;
			const pending = [...(kept ?? []), ...work];
			return {
				...current,
				...environmentFields(environments.map((environment) => environment.id)),
				pendingProvision: pending.length === 0 ? undefined : pending,
				env,
				envLayers,
				placeholders,
				// Past any version its host was given: it drops what it held, and fetches them again as they are now.
				secretsFloor: nextSecretsVersion(Math.max(given, current.secretsFloor ?? 0), now()),
				...(signingTouched
					? { signingFloor: nextSecretsVersion(Math.max(hadSigning ?? 0, current.signingFloor ?? 0), now()) }
					: {}),
				egressRevision: later(current.egressRevision),
			};
		});
		if (changed === undefined) throw notFound("sandbox");
		// Deleted while it was being attached, after the delete looked for its sandboxes: taken off again here, as the
		// delete would have, with the floor moved past what it may have given.
		let gone = false;
		if (attached !== undefined && (await store.environments.get(attached.id)) === undefined) {
			gone = true;
			const floor = nextSecretsVersion(Math.max(given, attached.secretsVersion, changed.secretsFloor ?? 0), now());
			changed = await patchSandbox(sandbox.id, (current) => ({
				...current,
				...environmentFields(environmentIdsOf(current).filter((id) => id !== attached.id)),
				...pendingWithout(current, attached.id),
				secretsFloor: Math.max(floor, current.secretsFloor ?? 0),
				...(signingTouched
					? {
							signingFloor: nextSecretsVersion(
								Math.max(hadSigning ?? 0, attached.signingVersion ?? 0, current.signingFloor ?? 0),
								now(),
							),
						}
					: {}),
				egressRevision: later(current.egressRevision),
			}));
			if (changed === undefined) throw notFound("sandbox");
		}
		const done = changed;
		await emit("sandbox.environments_changed", done.accountId, {
			sandbox: done,
			data: {
				...("attached" in how ? { attached: how.attached.id } : { detached: how.detached }),
				environmentIds: [...environmentIdsOf(done)],
			},
		}).catch(() => undefined);
		if (done.state === "running") {
			pushEgress([done]);
			const updateSecrets = backend.updateSecrets?.bind(backend);
			if (updateSecrets !== undefined && done.secretsFloor !== undefined) {
				keepGoing(updateSecrets(done.id, done.secretsFloor));
			}
			if (signingTouched) pushSigning([done]);
			keepGoing(deliverEnv(done));
			if (!gone && work.length > 0) {
				// Its repositories as this call read them, which the caller (who may run commands) authorised.
				keepGoing(track([done.id], () => provision(done.id, attached === undefined ? [] : [attached])));
			}
		} else if (signingTouched && SIGNING_LIVE_STATES.has(done.state)) {
			pushSigning([done]);
		}
		return sandboxEnvironmentsView(done);
	}

	/**
	 * Tells a running sandbox's host its env changed (`updateEnv`). The host applies the env Kantel has when it takes
	 * the notification (`sandboxEnv`, over its link), not the one sent, so however late one lands it never puts an older
	 * env back. A failure is an event; its next boot has the env anyway.
	 */
	async function deliverEnv(sandbox: StoredSandbox): Promise<void> {
		const updateEnv = backend.updateEnv?.bind(backend);
		if (updateEnv === undefined) return;
		try {
			await updateEnv(sandbox.id, sandbox.env);
		} catch (error) {
			await emit("sandbox.degraded", sandbox.accountId, {
				sandbox,
				data: {
					reason: `New commands have its environments' variables, but its env file (/etc/kantel/env) won't until it restarts: ${messageOf(error)}`,
				},
			}).catch(() => undefined);
		}
	}

	const nameTaken = (name: string) => new KantelError("conflict", `The account has an environment named ${name}`);

	/**
	 * Makes a write that may give an environment `name`. The store refuses one that would give a second environment of
	 * the account a name (`UniqueViolation`, a unique index in SQL), in the write itself: a create or rename, on any
	 * gateway, however long after it read, never commits a name another holds, and nothing is left to recover if it
	 * dies part-way. The refusal is `conflict`.
	 */
	async function naming<T>(name: string, write: () => Promise<T>): Promise<T> {
		try {
			return await write();
		} catch (error) {
			if (error instanceof UniqueViolation) throw nameTaken(name);
			throw error;
		}
	}

	/**
	 * Replaces an account's proxy settings with `replacing` of them, only while they are still `expected` (`proxyKey`):
	 * otherwise `conflict`. Settings never written read as `unsetProxy`'s, and the first write inserts them; another
	 * writer's insert meanwhile is read and compared like any change. The settings appearing and going again and again
	 * meanwhile is a `conflict` too.
	 */
	async function replaceProxyAsRead(
		account: StoredAccount,
		expected: string,
		replacing: (existing: StoredProxy | undefined) => StoredProxy,
	): Promise<StoredProxy> {
		const what = "The proxy settings";
		for (let attempt = 0; attempt < 3; attempt++) {
			const existing = await store.proxies.get(account.id);
			if (existing === undefined) {
				requireUnchanged(expected, proxyKey(proxyView(unsetProxy(account))), what);
				const settings = replacing(undefined);
				if (await store.proxies.insert(settings)) return settings;
				continue;
			}
			const changed = await store.proxies.update(account.id, (current) => {
				requireUnchanged(expected, proxyKey(proxyView(current)), what);
				return replacing(current);
			});
			if (changed !== undefined) return changed;
		}
		throw new KantelError("conflict", `${what} keep changing; read them again and redo the change`);
	}

	/** Changes an environment with `update`, answering it as written; `not_found` when it went meanwhile. */
	async function changeEnvironment(
		environmentId: string,
		change: (current: StoredEnvironment) => StoredEnvironment,
	): Promise<StoredEnvironment> {
		const changed = await store.environments.update(environmentId, change);
		if (changed === undefined) throw notFound("environment");
		return changed;
	}

	/**
	 * Does a running sandbox's pending environment set-up (`pendingProvision`): writes the secret files each item names
	 * (an environment's, at the paths it wins; or whatever wins the paths a move changed), and clones an environment's
	 * repositories through the sandbox's egress proxy (so a protected token bound to a repository's host is swapped in).
	 * A failure is an event on the sandbox, which keeps running: what failed is named, never a file's contents.
	 *
	 * Each item comes off by its ID once done, never before, so a set-up that stops leaves the rest for the next start,
	 * and never one another change added. Each set-up takes a fence past every earlier one's (in the store), which its
	 * writes carry: the host drops one below a fence it has taken, so an older set-up's write, however late it lands,
	 * never overwrites a newer one's. Every change that moves a file's winner records the item that writes it, so the
	 * newest set-up writes the newest winner.
	 *
	 * `authorised` is the environments whose repositories the call that started it may have cloned (its caller may run
	 * commands, and a clone runs with the sandbox's env), as it read them: not any added since. A repositories item of
	 * another environment waits for a set-up that may.
	 */
	async function provision(sandboxId: string, authorised: readonly StoredEnvironment[]): Promise<void> {
		const fenced = await patchSandbox(sandboxId, (latest) =>
			latest.state === "running" && (latest.pendingProvision?.length ?? 0) > 0
				? { ...latest, provisionFence: (latest.provisionFence ?? 0) + 1 }
				: undefined,
		);
		if (fenced === undefined) return;
		const fence = fenced.provisionFence ?? 1;
		const work = fenced.pendingProvision ?? [];
		const asAuthorised = new Map(authorised.map((environment) => [environment.id, environment]));
		const environments = await environmentsOf(fenced);
		const resolution = resolved(
			environments.map((latest) => {
				const read = asAuthorised.get(latest.id);
				return read === undefined ? latest : { ...latest, repos: read.repos };
			}),
		);
		const degraded = (reason: string) =>
			emit("sandbox.degraded", fenced.accountId, { sandbox: fenced, data: { reason } }).catch(() => undefined);
		const label = (environment: StoredEnvironment) =>
			environments.length > 1 ? `The environment ${environment.name}'s` : "The environment's";
		const credentials = { variables: protectedWinners(fenced, resolution).map(({ winner }) => winner.item) };
		/** Writes a file; false when its outcome is unknown (it failed in flight), so its item stays pending. */
		const write = async ({
			environment,
			item: file,
		}: {
			environment: StoredEnvironment;
			item: StoredEnvironmentFile;
		}) => {
			let bytes: Uint8Array;
			try {
				bytes = await requireSealer().open(file.sealed, fileAad(environment.id, file.path));
			} catch (error) {
				await degraded(`${label(environment)} secret file ${file.path} wasn't written: ${messageOf(error)}`);
				return true;
			}
			try {
				// Fenced (dropped by its host): a newer set-up's write of this path landed, whose winner is newer than this
				// one's, so this item's part there is done.
				await backend.writeFile(sandboxId, file.path, bytes, file.mode, { fence });
				return true;
			} catch (error) {
				await degraded(`${label(environment)} secret file ${file.path} wasn't written: ${messageOf(error)}`);
				return false;
			}
		};
		/** Clones a repository; false when its outcome is unknown, so its item stays pending. */
		const clone = async ({
			environment,
			item: repo,
		}: {
			environment: StoredEnvironment;
			item: computeSchema.EnvironmentRepo;
		}) => {
			const path = clonePath(repo);
			// Git reads no token from the environment: a credential helper answers with the placeholder of the protected
			// variable bound to the repository, which the host's proxy swaps for the token inside Basic auth.
			const credential = repoCredential(credentials, repo, fenced.placeholders ?? {});
			const command = [
				"git",
				...(credential === undefined ? [] : gitCredentialArgs(credential)),
				"clone --depth 1",
				...(repo.ref === undefined ? [] : [`--branch ${shellWord(repo.ref)}`]),
				"--",
				shellWord(repo.url),
				shellWord(path),
			].join(" ");
			try {
				const result = await backend.exec(sandboxId, {
					command,
					// No terminal to ask on: a repository that wants a login fails at once, saying so.
					env: { ...fenced.env, GIT_TERMINAL_PROMPT: "0" },
					timeoutMs: CLONE_TIMEOUT_MS,
				});
				if (result.exitCode !== 0 || result.timedOut) {
					const why = result.timedOut
						? "it took too long"
						: clip(result.stderr.trim(), 500) || `exit ${result.exitCode}`;
					await degraded(`${label(environment)} repository ${repo.url} wasn't cloned into ${path}: ${why}`);
				}
				return true;
			} catch (error) {
				await degraded(`${label(environment)} repository ${repo.url} wasn't cloned into ${path}: ${messageOf(error)}`);
				return false;
			}
		};
		const done: string[] = [];
		for (const item of work) {
			let finished = true;
			if (item.kind === "repos") {
				// Only for a set-up a caller who may run commands started; otherwise it waits for one.
				if (item.environmentId === undefined || !asAuthorised.has(item.environmentId)) continue;
				for (const winner of resolution.repos.values()) {
					if (winner.environment.id === item.environmentId && !(await clone(winner))) finished = false;
				}
			} else {
				const targets =
					item.kind === "files"
						? [...resolution.files.values()].filter((winner) => winner.environment.id === item.environmentId)
						: (item.paths ?? []).flatMap((path) => {
								const winner = resolution.files.get(path);
								return winner === undefined ? [] : [winner];
							});
				for (const target of targets) if (!(await write(target))) finished = false;
			}
			if (finished) done.push(item.id);
		}
		if (done.length === 0) return;
		await patchSandbox(sandboxId, (latest) => {
			const pending = (latest.pendingProvision ?? []).filter((item) => !done.includes(item.id));
			return { ...latest, pendingProvision: pending.length === 0 ? undefined : pending };
		});
	}

	/**
	 * Takes environments deleted since a create or fork read them off the sandbox it has just stored: the delete looked
	 * for its sandboxes before this one was there. Nothing was given its host yet, so only the record changes.
	 */
	async function dropDeleted(sandbox: StoredSandbox): Promise<void> {
		const ids = environmentIdsOf(sandbox);
		if (ids.length === 0) return;
		const found = await Promise.all(ids.map((id) => store.environments.get(id)));
		const missing = new Set(ids.filter((_, index) => found[index] === undefined));
		if (missing.size === 0) return;
		await patchSandbox(sandbox.id, (current) => {
			let pending: Pick<StoredSandbox, "pendingProvision"> = current;
			for (const id of missing) pending = pendingWithout(pending, id);
			return {
				...current,
				...environmentFields(environmentIdsOf(current).filter((id) => !missing.has(id))),
				pendingProvision: pending.pendingProvision,
			};
		});
	}

	/**
	 * Emails an invite with a link that joins with its code, when the deployment sends mail; whether it went. A send that
	 * fails leaves the invite standing: the console shows the code to pass on instead.
	 */
	const mailInvite = async (
		principal: Principal,
		invite: StoredInvite,
		to: string,
		code: string,
		request: Request,
	): Promise<boolean> => {
		const mailing = options.invites;
		if (mailing === undefined) return false;
		try {
			if (mailing.canSignIn !== undefined && !(await mailing.canSignIn(to))) return false;
			const [account, inviter] = await Promise.all([
				store.accounts.get(invite.accountId),
				principal.kind === "person" ? principal : store.users.get(principal.userId),
			]);
			const consoleUrl = mailing.consoleUrl ?? new URL(request.url).origin;
			await mailing.send({
				to,
				organisation: account?.name ?? "an organisation",
				// Never a user ID, which a record made before people were named by their names may still have.
				invitedBy: inviter?.email || (isPlaceholderName(inviter?.name) ? undefined : inviter?.name) || "Someone",
				link: inviteLink(consoleUrl, code),
				expiresAt: invite.expiresAt,
			});
			return true;
		} catch (error) {
			mailing.onMailError?.(error, to);
			return false;
		}
	};

	const inviteView = (invite: StoredInvite, code?: string): computeSchema.Invite => ({
		id: invite.id,
		accountId: invite.accountId,
		role: invite.role,
		email: invite.email,
		code,
		expiresAt: invite.expiresAt,
		createdAt: invite.createdAt,
	});

	/**
	 * A personal account named for its person (`name`) when it was made with their user ID for a name, as gateways named
	 * people once; any other account as it is.
	 */
	const personalNamed = (account: StoredAccount, name: string | undefined): StoredAccount =>
		account.kind === "personal" && name !== undefined && isPlaceholderName(account.name)
			? { ...account, name }
			: account;

	const accountView = (account: StoredAccount, role: MemberRole): computeSchema.Account => ({
		id: account.id,
		kind: account.kind,
		name: account.name,
		role,
		defaultVisibility: account.defaultVisibility,
		personalTokens: account.personalTokens ?? "allowed",
		snapshotCopies: account.snapshotCopies !== false,
		createdAt: account.createdAt,
	});

	const personalTokenView = (token: StoredPersonalToken): computeSchema.PersonalToken => ({
		id: token.id,
		name: token.name,
		prefix: token.prefix,
		...(token.scopes === undefined ? {} : { scopes: [...token.scopes] }),
		...(token.accounts === undefined ? {} : { accounts: [...token.accounts] }),
		createdAt: token.createdAt,
		expiresAt: token.expiresAt,
		lastUsedAt: token.lastUsedAt,
		revokedAt: token.revokedAt,
	});

	/**
	 * A personal access token for `person`, as `createPersonalToken` and a personal device sign-in make one: its scopes
	 * and accounts held to the token `person` signed in with, if any, and every account named checked as one they may act
	 * in now. Not stored: the caller stores it, once the rest of what it does is done.
	 */
	async function newPersonalToken(
		person: PersonPrincipal,
		input: {
			readonly name: string;
			readonly scopes?: readonly computeSchema.ApiKeyScope[];
			readonly accounts?: readonly string[];
			readonly expiresInDays?: number;
		},
	): Promise<{ token: StoredPersonalToken; secret: string }> {
		const days = input.expiresInDays ?? computeSchema.PERSONAL_TOKEN_DEFAULT_DAYS;
		if (days > computeSchema.PERSONAL_TOKEN_MAX_DAYS) {
			throw new KantelError(
				"invalid",
				`A personal access token lasts at most ${computeSchema.PERSONAL_TOKEN_MAX_DAYS} days`,
			);
		}
		const scopes = input.scopes === undefined ? undefined : unique([...input.scopes]);
		if (scopes?.includes("hosts:admin")) {
			throw new KantelError("invalid", "A personal access token can't hold hosts:admin: use a super-admin's API key");
		}
		const limits = person.token;
		const accounts =
			input.accounts === undefined
				? limits?.accounts === undefined
					? undefined
					: [...limits.accounts]
				: unique([...input.accounts]);
		if (limits !== undefined) {
			if (limits.scopes !== undefined) {
				if (scopes === undefined)
					throw new KantelError("forbidden", "A token with scopes can only make tokens with scopes");
				requireGrantable(person, scopes);
			}
			if (limits.accounts !== undefined && accounts?.some((id) => !limits.accounts?.includes(id))) {
				throw new KantelError("forbidden", "A token can only make tokens for the accounts it has");
			}
		}
		for (const accountId of accounts ?? []) {
			if ((await roleIn(store, person, accountId)) === undefined) {
				throw new KantelError("forbidden", `You can't act in ${accountId}`);
			}
		}
		const expiresAt = Math.min(now() + days * DAY_MS, limits?.expiresAt ?? Number.POSITIVE_INFINITY);
		const { secret, prefix, hash } = await newPersonalTokenSecret();
		return {
			token: {
				id: randomId("pat"),
				name: input.name,
				prefix,
				...(scopes === undefined ? {} : { scopes }),
				...(accounts === undefined ? {} : { accounts }),
				createdAt: now(),
				expiresAt,
				secretHash: hash,
				userId: person.userId,
			},
			secret,
		};
	}

	/** A host's memory, as it last reported it, when it is connected. */
	function hostMemoryOf(hostId: string): { memory?: computeSchema.HostMemory } {
		const memory = hostMemory.get(hostId);
		return memory === undefined ? {} : { memory: { ...memory } };
	}

	/** How a host reaches its mesh peers, as it last reported it, when it is connected and has a mesh. */
	function hostMeshOf(hostId: string): { mesh?: computeSchema.HostMesh } {
		const mesh = hostMesh.get(hostId);
		return mesh === undefined
			? {}
			: { mesh: { address: mesh.address, peers: mesh.peers.map((peer) => ({ ...peer })) } };
	}

	async function hostView(host: StoredHost): Promise<computeSchema.Host> {
		await catchUpUsage();
		// Isolates share their owner's VM, so what one asked for isn't a share of the host: they count as sandboxes only.
		// Read in those states only: GET /v1/hosts views every host, and each has its deleted sandboxes too.
		const placed = (
			await store.sandboxes.list({ hostId: host.id }, { state: ["running", "starting", "paused", "deleting", "error"] })
		).filter(
			(sandbox) =>
				sandbox.state === "running" ||
				sandbox.state === "starting" ||
				sandbox.state === "paused" ||
				sandbox.state === "deleting" ||
				(sandbox.state === "error" && sandbox.deleteOwed !== undefined),
		);
		const machines = placed.filter((sandbox) => sandbox.type !== "isolate");
		const sum = (pickOf: (sandbox: StoredSandbox) => number) =>
			machines.reduce((total, sandbox) => total + pickOf(sandbox), 0);
		// An update that hasn't happened in its window isn't under way, whether or not the record was refreshed since.
		const {
			updating,
			diskUsage,
			drainEpoch: _drain,
			poolSince: _since,
			evacuation: _evacuation,
			drainedAt,
			...rest
		} = host;
		const pending = updating !== undefined && now() - updating.requestedAt < HOST_UPDATE_WINDOW_MS;
		const evacuation = await store.evacuations.get(host.id);
		return {
			...rest,
			...(host.state === "draining" && drainedAt !== undefined ? { drainedAt } : {}),
			...(evacuation === undefined ? {} : { evacuation: evacuationProgress(evacuation) }),
			...(diskUsage === undefined ? {} : { diskUsage: await diskView(host.id, diskUsage) }),
			...(pending ? { updating } : {}),
			usage: hostSparklines(host.id),
			...hostMemoryOf(host.id),
			// A revoked or dropped host's last report says nothing about now (a revoke answers before the next read).
			...(host.state === "revoked" || host.state === "unreachable" ? {} : hostMeshOf(host.id)),
			allocated: {
				sandboxes: placed.length,
				vcpus: sum((sandbox) => sandbox.resources?.vcpus ?? 0),
				memoryMb: sum((sandbox) => sandbox.resources?.memoryMb ?? 0),
				diskGb: sum((sandbox) => sandbox.resources?.diskGb ?? 0),
			},
		};
	}

	const fileEntry = (entry: BackendFileEntry): computeSchema.FileEntry => ({
		name: entry.name,
		path: entry.path,
		kind: entry.kind,
		size: entry.size,
		modifiedAt: entry.modifiedAt,
	});

	/** A file written in parts' sandbox, running, and its absolute path: a microVM's, not in a read-only mount. */
	const filePartsTarget = async (principal: Principal, sandboxId: string, rawPath: string) => {
		const { sandbox } = await sandboxFor(principal, sandboxId, "files");
		if (sandbox.type !== "microvm") throw partsUnsupported(sandbox);
		const running = await requireRunning(principal, sandbox.id);
		const path = resolvePath(rawPath, homeFor(sandbox.type));
		refuseInMount(sandbox, path);
		return { sandbox, running, path };
	};

	const actorOf = (principal: Principal): Sandbox["createdBy"] =>
		principal.kind === "key"
			? { kind: "api_key", id: principal.keyId, name: principal.keyName }
			: { kind: "user", id: principal.userId, name: personName(principal) };

	/** What a person is called now, by user ID: undefined for someone the store doesn't know. */
	async function nameOfUser(userId: string): Promise<string | undefined> {
		const user = await store.users.get(userId);
		return user === undefined ? undefined : personName({ userId: user.id, name: user.name, email: user.email });
	}

	/**
	 * `items` with each person who made one named as they are now when their record names them by a user ID: gateways
	 * named everyone that way once, and what they made then still says so. Each person is looked up once.
	 */
	async function withMakersNamed<T extends { readonly createdBy: Sandbox["createdBy"] }>(
		items: readonly T[],
	): Promise<T[]> {
		const names = new Map<string, Promise<string | undefined>>();
		return Promise.all(
			items.map(async (item) => {
				const maker = item.createdBy;
				if (maker.kind !== "user" || !isPlaceholderName(maker.name, maker.id)) return item;
				let name = names.get(maker.id);
				if (name === undefined) {
					name = nameOfUser(maker.id);
					names.set(maker.id, name);
				}
				const named = await name;
				return named === undefined || named === maker.name ? item : { ...item, createdBy: { ...maker, name: named } };
			}),
		);
	}

	const withMakerNamed = async <T extends { readonly createdBy: Sandbox["createdBy"] }>(item: T): Promise<T> =>
		(await withMakersNamed([item]))[0] ?? item;

	/**
	 * Sandboxes with when their latest snapshot was taken, for those whose record has the snapshot but not when (kept
	 * before records had it): from the snapshot's own record, if it is still there.
	 */
	async function withSnapshotTimes(items: readonly Sandbox[]): Promise<Sandbox[]> {
		return Promise.all(
			items.map(async (item) => {
				if (item.latestSnapshotId === undefined || item.latestSnapshotAt !== undefined) return item;
				const snapshot = await store.snapshots.get(item.latestSnapshotId);
				return snapshot === undefined ? item : { ...item, latestSnapshotAt: snapshot.createdAt };
			}),
		);
	}

	// Events.

	async function emit(
		type: EventType,
		accountId: string,
		fields: { sandbox?: StoredSandbox; snapshotId?: string; data?: EventData },
		/** Its ID, for an event that may be stored again (written over, not added twice); default a new one. */
		eventId: string = randomId("evt"),
	): Promise<void> {
		const { sandbox } = fields;
		const event: computeSchema.Event = {
			id: eventId,
			type,
			accountId,
			createdAt: now(),
			sandboxId: sandbox?.id,
			snapshotId: fields.snapshotId,
			data: {
				...(sandbox === undefined ? {} : { name: sandbox.name, state: sandbox.state }),
				...fields.data,
			},
		};
		// The webhooks are looked up while the event is written, but a delivery is queued only once the event is stored. The
		// event's outbox record is written with it, and deleted once its deliveries are queued: should queueing fail, or this
		// gateway die first, a dispatcher's `drain()` queues them from the record (`webhooks.ts`).
		const written = store.eventWrites.put(event);
		await Promise.all([written, dispatcher.enqueue(event, written).catch(() => undefined)]);
		exporter.record({ event, sandboxType: sandbox?.type });
	}

	// Sandbox records.

	async function mustGetSandbox(id: string): Promise<StoredSandbox> {
		const sandbox = await store.sandboxes.get(id);
		if (sandbox === undefined) throw notFound("sandbox");
		return sandbox;
	}

	/**
	 * Moves a sandbox on with `update`, only while it is still in one of the states `from`: so of two calls racing on
	 * different gateways (or a stale background step and a newer call) only the first wins, and the other loses cleanly.
	 * Answers the sandbox as written, or `lost` with the sandbox as it is when it had already moved on (or `still` says
	 * no).
	 */
	async function transition(
		sandboxId: string,
		from: SandboxState | readonly SandboxState[],
		next: (current: StoredSandbox) => StoredSandbox,
		still: (current: StoredSandbox) => boolean = () => true,
		expected?: StoredSandbox,
	): Promise<{ readonly moved: StoredSandbox; readonly was: StoredSandbox } | { readonly lost: StoredSandbox }> {
		const allowed: readonly SandboxState[] = typeof from === "string" ? [from] : from;
		let seen: StoredSandbox | undefined;
		// With `expected` (the record as this call wrote it), the store may skip reading it: see `Collection.update`.
		const moved = await store.sandboxes.update(
			sandboxId,
			(current) => {
				seen = current;
				return allowed.includes(current.state) && still(current) ? next(current) : undefined;
			},
			expected,
		);
		if (seen === undefined) throw notFound("sandbox");
		if (moved !== undefined) {
			wakeForSandbox(moved);
			return { moved, was: seen };
		}
		return { lost: seen };
	}

	/** Whether `principal` may make calls that need `scope` where they have `role` (`requireScope`), without refusing. */
	const mayUse = (principal: Principal, scope: computeSchema.ApiKeyScope, role: MemberRole): boolean => {
		try {
			requireScope(principal, scope, role);
			return true;
		} catch {
			return false;
		}
	};

	/** Changes a sandbox's fields other than its state with `update`, so it never writes over a newer state. */
	const patchSandbox = async (sandboxId: string, change: (current: StoredSandbox) => StoredSandbox | undefined) => {
		const updated = await store.sandboxes.update(sandboxId, change);
		if (updated !== undefined) wakeForSandbox(updated);
		return updated;
	};

	/**
	 * Exposes a fork's source's ports (`ports`, as the source had them when it was forked) on the fork once it runs, each
	 * as it was there: the same port, public or behind a token. Each gets its own URL under the fork's subdomain, exposed
	 * as `grantee` (whoever forked it), so it ends when their access does, as a port they exposed would. A gated port's
	 * token is shown to no one, as nobody asked for it: exposing the port again gives a new one, as it always does. A port
	 * that can't be exposed is left off (the fork runs all the same).
	 *
	 * A port exposed on the fork by hand meanwhile wins, whichever lands first: each copy is made only where the port
	 * isn't exposed at all (`ifAbsent`, one step in the relay's store, shared by every replica), so it never replaces an
	 * exposure (its access, token and grantee), and its record is added only where the fork's record has none for it.
	 */
	async function copyPorts(
		fork: StoredSandbox,
		ports: readonly computeSchema.ExposedPort[],
		grantee: string,
	): Promise<void> {
		if (!fork.capabilities.ports) return;
		for (const port of ports) {
			const latest = await store.sandboxes.get(fork.id);
			if (latest?.state !== "running") return;
			if (latest.ports.some((entry) => entry.port === port.port)) continue;
			let url: string;
			try {
				({ url } = await backend.exposePort(fork.id, port.port, {
					public: port.public,
					subdomain: fork.subdomain,
					grantee,
					ifAbsent: true,
				}));
			} catch {
				// Exposed by hand meanwhile (`conflict`), or it couldn't be: left as it is.
				continue;
			}
			const exposed: computeSchema.ExposedPort = {
				port: port.port,
				url: withoutPortToken(url),
				public: port.public,
				createdAt: now(),
			};
			await patchSandbox(fork.id, (latest) =>
				// Stopped or gone meanwhile (its ports went with it), or the port exposed on it by hand already: as it is.
				latest.state !== "running" || latest.ports.some((entry) => entry.port === port.port)
					? undefined
					: { ...latest, ports: [...latest.ports, exposed] },
			);
		}
	}

	/** The sandbox in a new state, with its run periods, stop time and timestamps kept in step. */
	function withState(sandbox: StoredSandbox, state: SandboxState, extra: Partial<StoredSandbox> = {}): StoredSandbox {
		const at = now();
		const wasRunning = sandbox.state === "running";
		const running = state === "running";
		let runs = sandbox.runs;
		if (wasRunning && !running) runs = runs.map((run) => (run.to === undefined ? { ...run, to: at } : run));
		if (!wasRunning && running) runs = [...runs, { from: at }];
		const autoStop = extra.autoStopMinutes === undefined ? sandbox.autoStopMinutes : extra.autoStopMinutes;
		// Its agent's health is its running machine's: a boot, or a stop once done, leaves none unresponsive
		// (`reportHealth`). A stop under way keeps it and its reason, for one handed back running with the same machine.
		const stillUnresponsive =
			sandbox.health === "unresponsive" && extra.health === undefined && (state === "stopping" || state === "running");
		return {
			...sandbox,
			...extra,
			state,
			runs,
			// Its idle time counts from each start: what it was used for before it stopped doesn't carry over.
			lastActiveAt: running && !wasRunning ? at : sandbox.lastActiveAt,
			stopsAt: !running
				? undefined
				: wasRunning
					? sandbox.stopsAt
					: autoStop === null
						? undefined
						: at + autoStop * 60_000,
			startedAt: running && !wasRunning ? at : sandbox.startedAt,
			stoppedAt: state === "stopped" || state === "paused" ? at : sandbox.stoppedAt,
			lifecycle: (sandbox.lifecycle ?? 0) + 1,
			reason: extra.reason ?? (stillUnresponsive ? sandbox.reason : undefined),
			placementReason: extra.placementReason,
			// Stranded only in the state its stranding wrote (`strandOn`).
			strandedOn: extra.strandedOn,
			// An owed delete stays attached only across `deleting`/`error` retries; deleting or recovering clears it.
			deleteOwed:
				state === "deleting" || state === "error"
					? "deleteOwed" in extra
						? extra.deleteOwed
						: sandbox.deleteOwed
					: undefined,
			...(sandbox.health === "unresponsive" && extra.health === undefined && !stillUnresponsive
				? { health: "ok" as const }
				: {}),
			// An ordinary boot's lease only in the `starting` its boot wrote (`bootLease`).
			booting: extra.booting,
			// A stop it was due for is done with once it boots again.
			...(state === "starting" ? { stopFor: undefined } : {}),
			// A drop of its memory pending only while it starts: its boot's publishing makes it `memoryDropped`, and any
			// other way out of `starting` (its boot failed, so its host may hold that memory still) lets it go.
			...(state === "starting" ? {} : { memoryDropping: undefined }),
		};
	}

	/**
	 * A watcher as they are now: a key's current scopes and limits, or a person whose sign-in is still live; undefined once
	 * the key is revoked or expired, the sign-in has ended, or the person has deleted their account (their deletion is
	 * recorded, or their user record retired), whatever memberships of theirs remain.
	 */
	/**
	 * Who was given access (`encodeGrantee`'s text), as they are now: undefined once the key or personal token is revoked
	 * or expired, the sign-in has ended, or the person is gone or being deleted. Their rights are checked by the caller.
	 */
	async function granteePrincipal(text: string): Promise<Principal | undefined> {
		const grantee = decodeGrantee(text);
		if (grantee === undefined) return undefined;
		if (grantee.kind === "key") return liveKeyPrincipal(store, grantee.keyId, now());
		if (grantee.kind === "token") {
			// Given with a personal token: it lasts as long as the token, within the token's limits.
			const token = await liveTokenPrincipal(store, grantee.tokenId, now());
			return token === undefined || token.userId !== grantee.userId ? undefined : token;
		}
		const user = await store.users.get(grantee.userId);
		// Gone, or being (or having been) deleted: nothing they were given goes on.
		if (user === undefined || (await store.deletions.get(grantee.userId)) !== undefined) return undefined;
		if (grantee.session !== undefined && options.sessionLive !== undefined) {
			if (!(await options.sessionLive(grantee.session))) return undefined;
		}
		return {
			kind: "person",
			userId: user.id,
			name: personName({ userId: user.id, name: user.name, email: user.email }),
			superAdmin: user.superAdmin,
			personalAccountId: user.personalAccountId,
		};
	}

	async function watcherNow(principal: Principal): Promise<Principal | undefined> {
		if (principal.kind === "key") return liveKeyPrincipal(store, principal.keyId, now());
		if (principal.token !== undefined) return liveTokenPrincipal(store, principal.token.id, now());
		if (principal.session !== undefined && options.sessionLive !== undefined) {
			if (!(await options.sessionLive(principal.session))) return undefined;
		}
		const [user, deletion] = await Promise.all([
			store.users.get(principal.userId),
			store.deletions.get(principal.userId),
		]);
		return user === undefined || user.retiredAt !== undefined || deletion !== undefined ? undefined : principal;
	}

	/** Whether the caller may see a sandbox in an account where they have `role`. */
	async function canSee(principal: Principal, sandbox: StoredSandbox, role: MemberRole): Promise<boolean> {
		if (principal.kind === "key" && principal.limits.sandboxIds !== undefined) {
			const madeByKey = sandbox.createdBy.kind === "api_key" && sandbox.createdBy.id === principal.keyId;
			if (!principal.limits.sandboxIds.includes(sandbox.id) && !madeByKey) return false;
		}
		if (sandbox.visibility === "organisation" || sandbox.ownerUserId === principal.userId) return true;
		// A private sandbox whose person has left its organisation is left for an admin to delete or share.
		if (role === "member") return false;
		return (await store.members.get(memberId(sandbox.accountId, sandbox.ownerUserId))) === undefined;
	}

	/** A sandbox the caller may see, checked for `scope`; `not_found` when it is deleted, unless `deleted` allows it. */
	async function sandboxFor(
		principal: Principal,
		sandboxId: string,
		scope: computeSchema.ApiKeyScope,
		deleted = false,
	): Promise<{ sandbox: StoredSandbox; role: MemberRole }> {
		const sandbox = await store.sandboxes.get(sandboxId);
		if (sandbox === undefined || (!deleted && sandbox.state === "deleted")) throw notFound("sandbox");
		const role = await roleIn(store, principal, sandbox.accountId);
		if (role === undefined || !(await canSee(principal, sandbox, role))) throw notFound("sandbox");
		requireScope(principal, scope, role);
		await refuseShared(principal, sandbox);
		// A lost sandbox (`markLostHosts`) takes reads and its delete alone: anything else is a conflict saying so.
		if (sandbox.state === "lost" && !LOST_SCOPES.has(scope)) throw sandboxNotRunning(sandbox, apiBasePath);
		return { sandbox, role };
	}

	/**
	 * Refuses someone kept off the shared hosts (`mayShare`) a sandbox on one, though a member shared its account. A
	 * sandbox with no host yet passes, so whatever then waits on it checks again once it is placed (`settledFor`): a
	 * create or start under way may put it on a shared host before the caller's call reaches it.
	 */
	async function refuseShared(principal: Principal, sandbox: StoredSandbox): Promise<void> {
		if (sandbox.hostId === undefined || (await mayShare(principal))) return;
		const host = (await ensureHosts()).find((known) => known.id === sandbox.hostId);
		if (host?.accountId === undefined) throw new KantelError("forbidden", SHARED_HOSTS_REFUSED);
	}

	/** The sandbox once its queued operations end (a placement among them), checked again with `refuseShared`. */
	async function settledFor(principal: Principal, sandboxId: string): Promise<StoredSandbox> {
		await settledOn(sandboxId);
		const sandbox = await mustGetSandbox(sandboxId);
		await refuseShared(principal, sandbox);
		return sandbox;
	}

	/** Refuses a desktop or browser the sandbox doesn't have, with its image's reason where it reported one. */
	function requireScreen(sandbox: StoredSandbox, screen: "desktop" | "browser"): void {
		if (sandbox.capabilities[screen]) return;
		throw new KantelError(
			"not_supported",
			sandbox.type === "microvm"
				? (sandbox.capabilities.guest?.[screen].reason ?? `No ${screen} in this image`)
				: `The ${screen} needs a microVM; this is an isolate`,
		);
	}

	/**
	 * `settledFor`, refused with `conflict` (`sandboxNotRunning`) unless the sandbox is running. One that is starting is
	 * waited for, up to `startHoldMs`: its start's own work when this gateway carries it out, else read again every
	 * `startPollMs` (another gateway's). It moves nothing itself: concurrent callers each wait, and a stopped sandbox
	 * stays stopped.
	 */
	function requireRunning(principal: Principal, sandboxId: string): Promise<StoredSandbox> {
		return runningOnce(
			sandboxId,
			(id) => settledFor(principal, id),
			(sandbox) => refuseShared(principal, sandbox),
		);
	}

	/**
	 * `requireRunning` for a call a token authorises rather than a principal (a signed file URL): the same wait and the
	 * same refusals, with no check of who may use the sandbox, which the token already made.
	 */
	function requireRunningByToken(sandboxId: string): Promise<StoredSandbox> {
		return runningOnce(sandboxId, async (id) => {
			await settledOn(id);
			return mustGetSandbox(id);
		});
	}

	/** The wait behind `requireRunning`: `settled` reads the sandbox once its queued work ends. */
	async function runningOnce(
		sandboxId: string,
		settled: (sandboxId: string) => Promise<StoredSandbox>,
		authorise: (sandbox: StoredSandbox) => Promise<void> = async () => undefined,
	): Promise<StoredSandbox> {
		let held = false;
		const hold = delay(startHoldMs);
		const holdOver = hold.done.then(() => {
			held = true;
		});
		try {
			for (;;) {
				const latest = await mustGetSandbox(sandboxId);
				// Its host isn't connected: refused at once, before waiting for its start (a placed sandbox starting again on a
				// host that went), behind what's queued on it (a stop waits up to minutes for the host), or on anything its guest
				// said, which can't be known now. One not yet placed has no host to ask, and waits for its start as before.
				if (latest.state !== "deleted") {
					await authorise(latest);
					await requireHostReachable(latest);
				}
				if (latest.state !== "starting") {
					// As before: whatever is queued on it (a stop, a fork of it) ends first, however long that takes. But a
					// running sandbox's move, whose first copy is made as it runs on: until its move stops it, it is used as it is.
					const sandbox =
						latest.state === "running" && latest.moving?.from === "running" ? latest : await settled(sandboxId);
					if (sandbox.state === "running") {
						// Its host went while the call waited: nothing reaches the machine (an SSH or desktop grant would only
						// fail when used).
						await requireHostReachable(sandbox);
						// Its guest agent doesn't answer its host: the call would only hang.
						if (sandbox.health === "unresponsive") throw sandboxUnresponsive(sandbox, apiBasePath);
						// Owed a stop (`enforceStop`: its egress as stored isn't what its host enforces) that didn't reach its host:
						// running only until the sweep stops it, and never used meanwhile, its host back or not.
						if (sandbox.stopFor !== undefined) {
							throw new KantelError("conflict", `The sandbox is being stopped: ${sandbox.stopFor}`);
						}
						// A call that needs it running (a command, its files, a port, SSH, the desktop) is a use of it.
						noteActivity(sandbox.id);
						return sandbox;
					}
					// Started by what was queued (a start queued behind a stop): waited for as any start.
					if (sandbox.state === "starting") continue;
					if (sandbox.state === "deleted") throw notFound("sandbox");
					throw sandboxNotRunning(sandbox, apiBasePath);
				}
				if (held) throw sandboxNotRunning(latest, apiBasePath, startHoldMs);
				// Its start's own work, when this gateway carries it out; never a tight loop on the store when it doesn't.
				const work = pending.get(sandboxId);
				const poll = delay(startPollMs);
				await Promise.race([...(work === undefined ? [] : [work]), poll.done, holdOver]);
				poll.cancel();
			}
		} finally {
			hold.cancel();
		}
	}

	/** Mounts, bundles, bucket sources, file URLs and archives, when the deployment turned them on. */
	const mounts =
		options.mounts === undefined
			? undefined
			: createMounts({
					store,
					backend,
					options: options.mounts,
					now,
					sealer: () => {
						if (sealer === undefined) throw new KantelError("not_supported", BUCKET_CREDENTIALS_UNSUPPORTED);
						return sealer;
					},
					publicUrl: (request) => (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, ""),
					apiBasePath,
					sandboxFor,
					requireRunning,
					requireRunningByToken,
					granteePrincipal,
					accountOpen: takesNew,
					once: (principal, operation, input, work) => once(principal, operation, input, work),
				});

	async function requireCapacity(accountId: string, adding: number): Promise<void> {
		if (limits.concurrentSandboxes === undefined) return;
		const active = (await store.sandboxes.list({ accountId }, { state: ACTIVE_STATES })).filter((sandbox) =>
			ACTIVE_STATES.includes(sandbox.state),
		).length;
		if (active + adding > limits.concurrentSandboxes) {
			throw placementError(
				"exhausted",
				"account_limit",
				`The account may run ${limits.concurrentSandboxes} sandboxes at once`,
			);
		}
	}

	/**
	 * The snapshot a start or recovery makes the sandbox from: its newest, or, when it was never placed (its create or
	 * fork failed), the one it was to be made from (none for a plain create: its image, as its create had). A sandbox
	 * made from another that has no such snapshot (a running sandbox's fork) can't be made again here, so it is refused
	 * rather than started empty under its source's name; the same keeps an account's own host's snapshot with the host
	 * (routed there, or refused while it is unreachable).
	 */
	async function latestRef(sandbox: StoredSandbox): Promise<string | undefined> {
		if (sandbox.latestSnapshotId !== undefined) {
			const latest = await store.snapshots.get(sandbox.latestSnapshotId);
			return latest === undefined ? undefined : hostRef(latest);
		}
		if (!neverPlaced(sandbox) || sandbox.source === undefined) return undefined;
		const from = sandbox.source.snapshotId;
		const source = from === undefined ? undefined : await store.snapshots.get(from);
		if (source === undefined) throw new KantelError("conflict", NEVER_MADE);
		return readyRef(source);
	}

	/**
	 * A sandbox whose create or fork failed: it was never placed on a host, so no backend has it (a backend lets a failed
	 * create's placement go), and it has no snapshot of its own. Made from a snapshot or not.
	 */
	const neverPlaced = (sandbox: StoredSandbox): boolean =>
		sandbox.hostId === undefined && sandbox.latestSnapshotId === undefined;

	/**
	 * The hosts a start or recovery may boot the sandbox on: as for its create when it was never placed and isn't made
	 * from a snapshot (the account's own hosts first, online ones only), else any qualifying host, so a backend that
	 * holds its disk or snapshot finds its own host among them.
	 */
	async function hostsToBoot(principal: Principal, sandbox: StoredSandbox): Promise<string[]> {
		const affine = !neverPlaced(sandbox) || sandbox.source !== undefined;
		return requireHosts(
			await ensureHosts(),
			sandbox.accountId,
			sandbox.type,
			sandbox.hostLabels,
			affine,
			await mayShare(principal),
			sandbox.hostPin,
			// Placed afresh, in its pool again.
			affine ? undefined : await poolOfSandbox(sandbox),
		);
	}

	/**
	 * Boots a sandbox for a start or recovery with `boot`: `booted` where a backend has it, or, when it was never placed
	 * (`neverPlaced`), made as its create would make it (from its source's snapshot, `latestRef`, or its image, or its
	 * template's base and setup as its create resolved them, booted fresh, at its own size and shape), placed as a create
	 * is, since no backend has it to start. `sandbox` is the record as the boot moved it (a restart's new size and shape
	 * included), and `boot` its sizing.
	 */
	async function bootAgain(
		sandbox: StoredSandbox,
		boot: BootOptions,
		booted: (boot: BootOptions) => Promise<Placement>,
	): Promise<Placement> {
		if (!neverPlaced(sandbox)) return booted(boot);
		const stored = sandbox.source === undefined ? sandbox.templateBoot : undefined;
		let template:
			| Omit<SandboxTemplateBoot, "snapshot" | "snapshotHosts" | "hostSnapshots" | "hostSnapshotImages">
			| undefined;
		let eligibleHosts = boot.eligibleHosts;
		if (stored !== undefined) {
			const { holders, ...fresh } = stored;
			template = fresh;
			// A custom image boots only where it was built: on its holders the sandbox may still use.
			if (holders !== undefined) {
				eligibleHosts = holders.filter((hostId) => boot.eligibleHosts.includes(hostId));
				if (eligibleHosts.length === 0) {
					throw placementError(
						"unavailable",
						"host_unavailable",
						"No host this sandbox may use holds its template's image now; make a new sandbox from the template once it's built",
					);
				}
			}
		}
		// From a saved snapshot named by its ID alone: on its holders in its pool, or a host that fetches it, as its create.
		const source =
			sandbox.source?.snapshotId === undefined || boot.fromSnapshot === undefined
				? undefined
				: await store.snapshots.get(sandbox.source.snapshotId);
		let fromCopies: Pick<SandboxSpec, "fromSnapshot" | "snapshotCopies"> = {};
		// Either kind of ref: an older one names its host and is never fetched, but goes on a copy held under it too.
		if (source?.ref !== undefined && (refHost(source.ref) !== undefined || source.hostId !== undefined)) {
			const known = await ensureHosts();
			const poolId = sandbox.poolId ?? source.poolId;
			fromCopies = { fromSnapshot: source.ref, snapshotCopies: await snapshotCopiesOf(source, known, poolId) };
			if (poolId !== undefined) {
				const inPool = new Set(known.filter((host) => host.poolId === poolId).map((host) => host.id));
				eligibleHosts = eligibleHosts.filter((hostId) => inPool.has(hostId));
			}
		}
		const placement = await backend.create({
			...boot,
			...fromCopies,
			// This attempt, as the boot moved it to starting.
			attempt: sandbox.lifecycle ?? 0,
			eligibleHosts,
			// Placed afresh (from its source's snapshot too): in its pool, kept to it as the host admits it.
			...pooled(sandbox.poolId),
			sandboxId: sandbox.id,
			accountId: sandbox.accountId,
			type: sandbox.type,
			subdomain: sandbox.subdomain,
			...(boot.shape === undefined ? {} : { shape: boot.shape }),
			...(sandbox.image === undefined ? {} : { image: sandbox.image }),
			...(template === undefined ? {} : { template: { ...template } }),
			...(await stickySpecOf(sandbox)),
		});
		// Made again from its template's base, its setup run: no longer the snapshot its create was to start from.
		return template === undefined || sandbox.template?.start !== "snapshot"
			? placement
			: { ...placement, bootedFresh: true };
	}

	/** A template's boot as a sandbox keeps it for a retry of its create (`templateBoot`): its base and setup, no snapshot. */
	const freshBoot = ({
		snapshot: _cached,
		snapshotHosts: _copies,
		hostSnapshots: _byHost,
		hostSnapshotImages: _imagesByHost,
		...fresh
	}: SandboxTemplateBoot): Omit<
		SandboxTemplateBoot,
		"snapshot" | "snapshotHosts" | "hostSnapshots" | "hostSnapshotImages"
	> => fresh;

	/**
	 * Template snapshot and image provenance as a placement outcome reports it (both live creates and lost-create
	 * settlements, running or ended): a fresh boot clears the snapshot and uses the resolved base; a secondary runtime's
	 * snapshot updates both `template.snapshotId` and (for base-image templates) `image`.
	 */
	const placedTemplate = (
		sandbox: StoredSandbox,
		placement: Placement,
	): Partial<Pick<StoredSandbox, "template" | "image">> => {
		if (placement.bootedFresh === true) {
			return {
				...(sandbox.template === undefined
					? {}
					: {
							template: (() => {
								const { snapshotId: _none, ...rest } = sandbox.template;
								return { ...rest, start: "boot" as const };
							})(),
						}),
				...(sandbox.templateBoot === undefined ? {} : { image: templateBootImage(sandbox.templateBoot) }),
			};
		}
		if (placement.templateSnapshotId !== undefined && sandbox.template !== undefined) {
			return {
				template: { ...sandbox.template, snapshotId: placement.templateSnapshotId, start: "snapshot" as const },
				...(placement.templateImage !== undefined && sandbox.templateBoot?.rootfsKey === undefined
					? { image: placement.templateImage }
					: {}),
			};
		}
		return {};
	};

	/** A boot's sizing from the record as it moved: its named size and, where it has one, its shape. */
	const sizingOf = (sandbox: StoredSandbox): Pick<BootOptions, "size" | "shape"> => ({
		...(sandbox.size === undefined ? {} : { size: sandbox.size }),
		...(sandbox.shape === undefined ? {} : { shape: sandbox.shape }),
	});

	/**
	 * What a boot's set-up may do once the sandbox runs, if it has any pending (`pendingProvision`): the environments whose
	 * repositories it may clone, checked as a create checks it (only a caller that may run commands has repositories
	 * cloned; `lenient` leaves them pending for one that may, rather than refuse). A sandbox made before set-up was
	 * recorded, whose create never placed it, has its environments' set-up recorded now.
	 */
	async function provisionedAgain(
		principal: Principal,
		role: MemberRole,
		sandbox: StoredSandbox,
		lenient = false,
	): Promise<Provisioning | undefined> {
		let pending = sandbox.pendingProvision ?? [];
		const environments = await environmentsOf(sandbox);
		const older = sandbox.envLayers === undefined && neverPlaced(sandbox) && sandbox.source === undefined;
		if (pending.length === 0 && older) {
			const work = environments.flatMap(workFor);
			if (work.length === 0) return undefined;
			await patchSandbox(sandbox.id, (latest) =>
				(latest.pendingProvision?.length ?? 0) > 0 ? undefined : { ...latest, pendingProvision: work },
			);
			pending = work;
		}
		if (pending.length === 0) return undefined;
		const cloning = new Set(pending.filter((work) => work.kind === "repos").map((work) => work.environmentId));
		let authorised = environments.filter((environment) => cloning.has(environment.id));
		if (authorised.length > 0) {
			if (!lenient) requireScope(principal, "exec", role);
			else if (!mayScope(principal, "exec", role)) authorised = [];
		}
		return { environments: authorised };
	}

	/** Whether a caller may act with `scope`, as `requireScope` would let them. */
	function mayScope(principal: Principal, scope: computeSchema.ApiKeyScope, role: MemberRole): boolean {
		try {
			requireScope(principal, scope, role);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Refuses a start, recovery or restart on latest that makes a sandbox again from its template (`bootAgain`), running
	 * the template's setup with its env, to a caller that may not run commands, as its create does.
	 */
	function requireSetupScope(principal: Principal, role: MemberRole, sandbox: StoredSandbox): void {
		if (!neverPlaced(sandbox) || sandbox.source !== undefined || sandbox.templateBoot?.setup === undefined) return;
		requireScope(principal, "exec", role);
	}

	/**
	 * An ordinary boot's lease (`StoredSandbox.booting`), written with its move to `starting` from `latest`: said now, and,
	 * from paused, what it was paused as, for its settling to put back.
	 */
	const bootLease = (latest: StoredSandbox): Pick<StoredSandbox, "booting"> => ({
		booting: {
			heartbeatAt: now(),
			...(latest.state === "paused"
				? {
						paused: {
							...(latest.stoppedAt === undefined ? {} : { stoppedAt: latest.stoppedAt }),
							...(latest.pausedSnapshotId === undefined ? {} : { pausedSnapshotId: latest.pausedSnapshotId }),
							...(latest.size === undefined ? {} : { size: latest.size }),
							...(latest.shape === undefined ? {} : { shape: latest.shape }),
							...(latest.mounts === undefined ? {} : { mounts: latest.mounts }),
							...(latest.mountsAt === undefined ? {} : { mountsAt: latest.mountsAt }),
						},
					}
				: {}),
		},
	});

	/**
	 * The heartbeat of the ordinary boot of `starting` (as its move to `starting` wrote it, with its lease): begun as soon
	 * as that move is made, its lease moved on every `UPGRADE_HEARTBEAT_MS` through the boot's preparation, queueing and
	 * publishing, until `end`, or the boot `over` it settles. So the sweep, on any gateway, never settles a boot this
	 * gateway is still at. Once it ends with the sandbox still `starting` (its preparation or publish failed, its host's
	 * answer was lost), the lease goes quiet, and the sweep settles it from what its host has (`settleStuckStart`).
	 */
	function bootHeartbeat(starting: StoredSandbox): {
		readonly over: <T>(work: () => Promise<T>) => Promise<T>;
		readonly end: () => void;
	} {
		const lifecycle = starting.lifecycle ?? 0;
		const beat = () =>
			patchSandbox(starting.id, (latest) =>
				latest.state === "starting" && (latest.lifecycle ?? 0) === lifecycle && latest.booting !== undefined
					? { ...latest, booting: { ...latest.booting, heartbeatAt: Math.max(now(), latest.booting.heartbeatAt) } }
					: undefined,
			).catch(() => undefined);
		const heartbeat = setInterval(() => void beat(), UPGRADE_HEARTBEAT_MS);
		(heartbeat as { unref?: () => void }).unref?.();
		const end = () => clearInterval(heartbeat);
		return {
			end,
			over: <T>(work: () => Promise<T>) => {
				try {
					return work().finally(end);
				} catch (error) {
					end();
					throw error;
				}
			},
		};
	}

	/** `boot`, then, once it runs, the provisioning its create would have done (`provisionedAgain`). */
	async function bootProvisioned(
		sandboxId: string,
		run: () => Promise<Placement>,
		provisioning: Provisioning | undefined,
		sent: {
			readonly egressRevision: number | undefined;
			readonly signingVersion?: number;
			readonly signingState?: string;
		},
	): Promise<StoredSandbox | undefined> {
		const booted = await boot(sandboxId, run, undefined, sent);
		if (booted?.state === "running" && provisioning !== undefined)
			await provision(booted.id, provisioning.environments).catch(() => undefined);
		return booted;
	}

	/** Lets the backend drop a snapshot's bytes once no snapshot record shares them. */
	/**
	 * Whether a snapshot's bytes hold memory: its own say, or that of another snapshot of the same bytes (a save made
	 * before saves kept the flag shares its pause's ref but says no). Reads report it, so a client sees what a create
	 * from it will be held to.
	 */
	async function holdsMemory(snapshot: StoredSnapshot): Promise<boolean> {
		if (snapshot.memory) return true;
		if (snapshot.ref === undefined) return false;
		return (await store.snapshots.list({ ref: snapshot.ref, memory: true })).length > 0;
	}

	/**
	 * Deletes a snapshot's record. One that holds memory first passes that on to every other record of its bytes (a save
	 * made before saves kept the flag says no), so none of them stops saying so once it is gone.
	 */
	async function forgetSnapshot(snapshot: StoredSnapshot): Promise<void> {
		if (snapshot.memory && snapshot.ref !== undefined) {
			for (const other of await store.snapshots.list({ ref: snapshot.ref, memory: false })) {
				await store.snapshots.update(other.id, (latest) => (latest.memory ? undefined : { ...latest, memory: true }));
			}
		}
		await store.snapshots.delete(snapshot.id);
	}

	/** Lets the backend drop a snapshot's bytes (`ref`, on `hostId` where it names none) once no record has their ref. */
	async function releaseRef(bytes: Pick<StoredSnapshot, "ref" | "hostId">): Promise<void> {
		const { ref } = bytes;
		if (ref === undefined) return;
		if ((await store.snapshots.list({ ref })).length > 0) return;
		await deleteSnapshotBytes({ ...bytes, ref }).catch(() => undefined);
	}

	/**
	 * Deletes a snapshot's bytes on the host they were taken on (its ref's, or `hostId` for a ref naming none), then the
	 * copies other hosts fetched of it, or are fetching (`disk-holders.ts`, kind `snapshot`: the holders recorded as copies
	 * of this ref, never of another ref that shares its host's ID), whose holders go with them. That is the prompt path
	 * only: a copy it doesn't reach (its host away, or told to fetch it just as this ran) is deleted when its host next
	 * reports it (`DiskHolders.recordHoldings`). Bytes their host no longer has count as deleted; any other failure there
	 * is thrown, and the copies are left for a retry.
	 */
	async function deleteSnapshotBytes(bytes: { readonly ref: string; readonly hostId?: string }): Promise<void> {
		const { ref } = bytes;
		const named = hostRef(bytes) ?? ref;
		try {
			await backend.deleteSnapshot(named);
		} catch (error) {
			if (!goneAlready(error)) throw error;
		}
		const hostId = refHost(named);
		if (hostId === undefined) return;
		const objectId = refId(named);
		const copies = [...(await diskHolders.holdersOf("snapshot", objectId)).values()]
			.flat()
			.filter((holder) => holder.ref === ref);
		for (const host of new Set(copies.map((holder) => holder.hostId))) {
			if (host === hostId) continue;
			await backend.deleteSnapshot(`${host}/${objectId}`).catch(() => undefined);
		}
		for (const holder of copies) await store.diskHolders.delete(holder.id);
	}

	/**
	 * Refuses bytes just taken of `read` (a running sandbox, as read before they were taken) when what they are of can't
	 * be told: the sandbox began or ended an upgrade meanwhile, so they may be the isolate's or the microVM's. The bytes go
	 * again (`taken`). A snapshot's `sandboxType` is then always what its bytes are of.
	 */
	async function requireSameTier(read: StoredSandbox, taken: Pick<StoredSnapshot, "ref" | "hostId">): Promise<void> {
		const latest = await store.sandboxes.get(read.id);
		if (latest === undefined) return;
		if (
			latest.type === read.type &&
			latest.upgrading === undefined &&
			latest.upgradedFrom?.at === read.upgradedFrom?.at
		) {
			return;
		}
		await releaseRef(taken);
		throw new KantelError("conflict", "The sandbox was upgraded while its snapshot was taken; take it again");
	}

	// Expiry of automatic snapshots. A record goes ready → marked (`deleting`, `retiring` {by, token, at}, which may be
	// put back) → settling (`retiring.settling`, never put back) → gone; each move a compare-and-set on the record
	// (`update`, which the SQL store writes only over the version it read):
	//
	// - `markExpiring` marks only a ready automatic snapshot past its `expiresAt`, on a host that keeps a saved snapshot's
	//   own copy (`keepsCopies`, `snapshot-keep`), whose ref no other record has. On such a host nothing newly shares a
	//   ref (only a save on a host without `snapshot.keep` does), so expiry never touches bytes another record names. A
	//   host without it prunes its automatic snapshots itself, as before.
	// - `settleSnapshot` is the only way from a mark to settling: by the mark's owner (or another process once the mark
	//   is past `RETIRE_LEASE_MS`, taking it over with a new token), after reading afresh what depends on the snapshot
	//   (`dependents`: what a sandbox resumes from, its pause, what a never-placed one is to be made from) for that very
	//   token; something does, the mark is put back; the read fails, nothing moves.
	// - `adopt` is the only way a create, a fork or a sandbox's newest moved back to an older one comes to depend on an
	//   existing snapshot: the dependency is written first, then the snapshot read again, and anything but ready (or a
	//   failed read) rolls it back. A mark happens before every dependents read, so either expiry sees the dependency or
	//   the adopter sees the mark.
	// - `releaseBytes` deletes a settling record's bytes, unless another record has their ref, and then the record; a
	//   host that can't delete them leaves it settling, and the sweep tries again.
	// - `withdrawSave` moves a save's own record that its host's limit refused (`admitSave`) from `creating` straight to
	//   settling: nothing can depend on a snapshot that was never ready. The sweep retries these with expiry off too, and
	//   takes back a save left `creating` past `SAVE_ADMISSION_LEASE_MS` the same way.
	//
	// A delete by hand, a save and a sandbox's delete are as they were: a delete of a snapshot expiry has marked simply
	// wins (expiry's compare-and-sets then find no record and do nothing), and a record a delete removes is no holder.

	/**
	 * Whether the host a snapshot's bytes are on keeps a copy of its own for every save (`snapshot.keep`), so nothing
	 * there ever shares the snapshot's ref. The host is its ref's (`<hostId>/<id>`), else its sandbox's. A backend that
	 * can't keep copies, or a host that can't be told, doesn't.
	 */
	async function keepsCopies(snapshot: StoredSnapshot, hosts: ReadonlyMap<string, BackendHost>): Promise<boolean> {
		if (backend.keepSnapshot === undefined || snapshot.ref === undefined) return false;
		const slash = snapshot.ref.indexOf("/");
		const hostId =
			slash > 0
				? snapshot.ref.slice(0, slash)
				: snapshot.sandboxId === undefined
					? undefined
					: (await store.sandboxes.get(snapshot.sandboxId))?.hostId;
		const host = hostId === undefined ? undefined : hosts.get(hostId);
		// A backend's own hosts that say nothing of features (the stub) keep copies when the backend does.
		return host !== undefined && (host.features === undefined || host.features.includes(SNAPSHOT_KEEP_FEATURE));
	}

	/** Marks an expired automatic snapshot `deleting`, provisionally, owned by this process; undefined when it isn't to be. */
	async function markExpiring(snapshotId: string): Promise<StoredSnapshot | undefined> {
		return store.snapshots.update(snapshotId, (latest) =>
			latest.state !== "ready" || latest.kind !== "automatic"
				? undefined
				: { ...latest, state: "deleting", retiring: { by: retireOwner, token: randomId("ret"), at: now() } },
		);
	}

	/** Puts this process's provisional mark back (`ready`), while it is still the mark with `token`. */
	async function unmarkExpiring(snapshotId: string, token: string | undefined): Promise<void> {
		await store.snapshots.update(snapshotId, (latest) => {
			if (
				latest.state !== "deleting" ||
				latest.retiring?.by !== retireOwner ||
				latest.retiring.token !== token ||
				latest.retiring.settling === true
			) {
				return undefined;
			}
			const { retiring: _, ...rest } = latest;
			return { ...rest, state: "ready" };
		});
	}

	/**
	 * Of `snapshotIds`, those a sandbox depends on, read afresh: what one resumes from (its newest), its pause while it is
	 * paused or resuming, and what a never-placed one is to be made from. Only a deleted sandbox depends on nothing: one
	 * being deleted may yet fail back to `error`, as it was. Throws when the read fails.
	 */
	async function dependents(snapshotIds: ReadonlySet<string>): Promise<Set<string>> {
		const needed = new Set<string>();
		for (const sandbox of await store.sandboxes.list(undefined, { state: LISTED_STATES })) {
			if (sandbox.state === "deleted") continue;
			for (const id of [
				sandbox.latestSnapshotId,
				sandbox.state === "paused" || sandbox.state === "starting" ? sandbox.pausedSnapshotId : undefined,
				neverPlaced(sandbox) ? sandbox.source?.snapshotId : undefined,
				// What an upgrade under way starts its microVM from.
				sandbox.upgrading?.snapshotId,
			]) {
				if (id !== undefined && snapshotIds.has(id)) needed.add(id);
			}
		}
		return needed;
	}

	/**
	 * Carries an expiry's mark on to settling (the model above): this process's mark, or one held past its lease, taken
	 * over; one that is fresh and not this process's is left to its owner. Answers `kept` when it isn't this process's to
	 * settle, something depends on it (put back), or a read failed; `settling` when its bytes couldn't be released yet;
	 * `gone` when its record is gone.
	 */
	async function settleSnapshot(
		snapshot: StoredSnapshot,
		/** What depends on it, read after it was marked (a pass's one read for all it marked). */
		read?: ReadonlySet<string>,
	): Promise<"kept" | "settling" | "gone"> {
		const at = now();
		const mine = (latest: StoredSnapshot) => latest.retiring?.by === retireOwner;
		const stale = (latest: StoredSnapshot) =>
			latest.retiring === undefined || latest.retiring.at + RETIRE_LEASE_MS <= at;
		let current = await store.snapshots.get(snapshot.id);
		if (current === undefined) return "gone";
		if (current.state !== "deleting") return "kept";
		if (!mine(current) || current.retiring?.token === undefined) {
			current = await store.snapshots.update(current.id, (latest) =>
				latest.state === "deleting" && stale(latest)
					? { ...latest, retiring: { ...latest.retiring, by: retireOwner, token: randomId("ret"), at } }
					: undefined,
			);
			if (current === undefined) return "kept";
		}
		if (current.retiring?.settling !== true) {
			const token = current.retiring?.token;
			let needed: boolean;
			try {
				// A pass's one read stands only for the mark it was read after.
				const fresh = read !== undefined && snapshot.retiring?.token === token;
				needed = (fresh ? read : await dependents(new Set([current.id]))).has(current.id);
			} catch {
				return "kept";
			}
			if (needed) {
				await unmarkExpiring(current.id, token);
				return "kept";
			}
			const claimed = await store.snapshots.update(current.id, (latest) =>
				latest.state === "deleting" &&
				mine(latest) &&
				latest.retiring?.token === token &&
				latest.retiring?.settling !== true
					? {
							...latest,
							retiring: { ...latest.retiring, by: retireOwner, at: latest.retiring?.at ?? at, settling: true },
						}
					: undefined,
			);
			if (claimed === undefined) return (await store.snapshots.get(current.id)) === undefined ? "gone" : "kept";
			current = claimed;
		}
		return (await releaseBytes(current).catch(() => false)) ? "gone" : "settling";
	}

	/**
	 * Deletes a settling record: its bytes, unless another record has their ref, then the record. False, the record
	 * kept for the sweep to try again, when a read failed or the host couldn't delete them; bytes the host no longer
	 * has count as deleted.
	 */
	async function releaseBytes(snapshot: StoredSnapshot): Promise<boolean> {
		const { ref } = snapshot;
		if (ref !== undefined && !(await store.snapshots.list({ ref })).some((other) => other.id !== snapshot.id)) {
			try {
				await deleteSnapshotBytes({ ref, ...(snapshot.hostId === undefined ? {} : { hostId: snapshot.hostId }) });
			} catch (error) {
				if (!goneAlready(error)) return false;
			}
		}
		await store.snapshots.deleteIf(snapshot.id, (latest) => latest.state === "deleting");
		return true;
	}

	/**
	 * Makes something depend on an existing snapshot (the model above): `depend` writes the dependency, then the snapshot
	 * is read again, and anything but ready, or a read that fails, has `undo` roll it back. Answers whether it stands.
	 */
	async function adopt(snapshotId: string, depend: () => Promise<void>, undo: () => Promise<void>): Promise<boolean> {
		await depend();
		const still = await store.snapshots.get(snapshotId).then(
			(read) => read?.state === "ready",
			() => false,
		);
		if (still) return true;
		await undo();
		return false;
	}

	/** The error a create or fork answers when the snapshot it is made from was deleted under it. */
	const deletedMeanwhile = () => new KantelError("conflict", "The snapshot was deleted while it was being used");

	/** An upgrade starts its microVM from a microVM's snapshot, never an isolate's (`invalid`). */
	function requireMicrovmSnapshot(snapshot: StoredSnapshot): void {
		if (snapshot.sandboxType === "isolate") {
			throw new KantelError(
				"invalid",
				`Snapshot ${snapshot.id} is of an isolate: an isolate upgrades into a snapshot of a microVM`,
			);
		}
	}

	/**
	 * What an isolate's automatic upgrade is to start from (`autoUpgradeFrom`), checked as its upgrade will take it: the
	 * snapshot's pool too, by the caller, once the sandbox's is known (`poolOfSnapshot`).
	 */
	async function checkAutoUpgradeFrom(principal: Principal, accountId: string, from: string): Promise<StoredSnapshot> {
		const snapshot = await snapshotFrom(principal, accountId, from);
		requireMicrovmSnapshot(snapshot);
		return snapshot;
	}

	/**
	 * Expires automatic snapshots past their `expiresAt` (the model above), at most once each `SNAPSHOT_EXPIRY_EVERY_MS`,
	 * in the background: first what is left `deleting` (settling ones, and marks past their lease), then the expired,
	 * marked, one read of what depends on them, and each settled for its own mark. With expiry off, only the settling
	 * ones (a refused save's bytes, `withdrawSave`) are tried again. Either way, a save left `creating` past
	 * `SAVE_ADMISSION_LEASE_MS` (its gateway died) is taken back first.
	 */
	function expireSnapshots(): void {
		const expiring = options.snapshotExpiry === true;
		if (expiring && now() < expiryStartsAt) return;
		if (now() - snapshotsExpiredAt < SNAPSHOT_EXPIRY_EVERY_MS) return;
		snapshotsExpiredAt = now();
		keepGoing(
			(async () => {
				const at = now();
				// A save left `creating` past its lease (its gateway died mid-admission): taken back, its bytes with it.
				for (const creating of await store.snapshots.list({ state: "creating", kind: "saved" })) {
					if (closing) return;
					if (creating.createdAt + SAVE_ADMISSION_LEASE_MS > at) continue;
					await withdrawSave(creating.id, at).catch(() => undefined);
				}
				for (const deleting of await store.snapshots.list({ state: "deleting" })) {
					if (closing) return;
					const fresh = deleting.retiring !== undefined && deleting.retiring.at + RETIRE_LEASE_MS > at;
					if (deleting.retiring?.settling !== true && (fresh || !expiring)) continue;
					await settleSnapshot(deleting).catch(() => "kept");
				}
				if (!expiring) return;
				const ready = await store.snapshots.list({ kind: "automatic", state: "ready" });
				const expired = ready.filter((snapshot) => snapshot.expiresAt !== undefined && snapshot.expiresAt <= at);
				if (expired.length === 0) return;
				const hosts = new Map((await backend.capabilities()).hosts.map((host) => [host.id, host]));
				const candidates: StoredSnapshot[] = [];
				for (const snapshot of expired) {
					if (snapshot.ref === undefined || !(await keepsCopies(snapshot, hosts))) continue;
					candidates.push(snapshot);
				}
				if (candidates.length === 0) return;
				// Count how many snapshot records name each candidate ref in one bulk read (indexed by snapshots_by_ref on
				// SQLite; a single pass on Postgres rather than one full scan per expired ref).
				const candidateRefs = [...new Set(candidates.flatMap((snapshot) => (snapshot.ref ? [snapshot.ref] : [])))];
				const named = new Map<string, number>();
				if (candidateRefs.length <= 500) {
					for (const snapshot of await store.snapshots.list(undefined, { ref: candidateRefs })) {
						if (snapshot.ref !== undefined) named.set(snapshot.ref, (named.get(snapshot.ref) ?? 0) + 1);
					}
				} else if (store.snapshots.listNewest !== undefined) {
					const wanted = new Set(candidateRefs);
					let beforeSeq: number | undefined;
					for (;;) {
						const batch = await store.snapshots.listNewest(undefined, { limit: 500, beforeSeq });
						for (const snapshot of batch.items) {
							if (snapshot.ref !== undefined && wanted.has(snapshot.ref)) {
								named.set(snapshot.ref, (named.get(snapshot.ref) ?? 0) + 1);
							}
						}
						if (batch.nextBeforeSeq === undefined) break;
						beforeSeq = batch.nextBeforeSeq;
					}
				} else {
					const wanted = new Set(candidateRefs);
					for (const snapshot of await store.snapshots.list()) {
						if (snapshot.ref !== undefined && wanted.has(snapshot.ref)) {
							named.set(snapshot.ref, (named.get(snapshot.ref) ?? 0) + 1);
						}
					}
				}
				const marked: StoredSnapshot[] = [];
				for (const snapshot of candidates) {
					if (snapshot.ref === undefined || (named.get(snapshot.ref) ?? 0) > 1) continue;
					const written = await markExpiring(snapshot.id).catch(() => undefined);
					if (written !== undefined) marked.push(written);
				}
				if (marked.length === 0) return;
				const read = await dependents(new Set(marked.map((snapshot) => snapshot.id))).catch(() => undefined);
				if (read === undefined) return;
				for (const snapshot of marked) {
					if (closing) return;
					await settleSnapshot(snapshot, read).catch(() => "kept");
				}
			})(),
		);
	}

	/**
	 * A save's new bytes' size (a kept copy, `keepSnapshot`, or a live save's `takeSnapshot`) as a refresh will count it
	 * (`attributeSnapshotBytes`): its own bytes, and each group of files it shares for the holder the records choose,
	 * itself included as a saved record made now. A backend that doesn't say how its files are shared answers its size
	 * alone.
	 */
	async function keptSize(kept: TakenSnapshot, replacing: StoredSnapshot | undefined): Promise<number> {
		if (kept.uniqueBytes === undefined) return kept.sizeBytes;
		const shared = kept.shared ?? [];
		const records: Pick<StoredSnapshot, "ref" | "kind" | "createdAt" | "state">[] = [
			{ ref: kept.ref, kind: "saved", createdAt: now(), state: "ready" },
		];
		for (const ref of new Set(shared.flatMap((group) => group.refs))) {
			if (ref === kept.ref) continue;
			// Not the save it replaces, which goes once this one is put: its files are this one's to keep. Nor another save
			// still being admitted (`creating`, `admitSave`): refused, it would take its files with it uncounted, so this one
			// counts them too until a refresh says which keeps them.
			records.push(
				...(await store.snapshots.list({ ref })).filter(
					(record) => record.id !== replacing?.id && record.state !== "creating",
				),
			);
		}
		return attributeSnapshotBytes(records, new Map([[kept.ref, kept.uniqueBytes]]), shared).get(kept.ref) ?? 0;
	}

	/**
	 * Records a running command's end; one no longer `running` (a kill or a stop landed first) is kept as it is. Output
	 * already recorded while it ran is kept: a real end's output starts with it, and an end Kantel made up (its result
	 * lost, its host gone) adds its reason after it.
	 */
	async function endCommand(
		commandId: string,
		result: ExecResult,
		rerunAs?: string,
		/** Its owner, the call that ran it: the one that records an end its sandbox's upgrade runs again. */
		owner = false,
	): Promise<StoredCommand | undefined> {
		const at = now();
		const ended = await settleCommand(commandId, (latest) => {
			if (!owner && heldForRerun(latest, result, at)) return undefined;
			return {
				...latest,
				state: result.timedOut ? "timed_out" : "exited",
				exitCode: result.exitCode,
				...recordOutput(latest, result, "end"),
				endedAt: at,
				durationMs: at - latest.startedAt,
				...(result.needsMicrovm === undefined
					? {}
					: {
							needsMicrovm: {
								command: result.needsMicrovm.command,
								reason: result.needsMicrovm.reason,
								...(result.needsMicrovm.inferred === true ? { inferred: true } : {}),
							},
						}),
				...(result.terminated === undefined ? {} : { terminated: result.terminated }),
				...(rerunAs === undefined ? {} : { rerunAs }),
			};
		});
		return ended ?? (await store.commands.get(commandId));
	}

	/**
	 * Moves a command out of `running` with `change`, atomically: `undefined` when it was no longer running (another
	 * end, a kill or a stop got there first, on any gateway), which is then kept as it is.
	 */
	async function settleCommand(
		commandId: string,
		change: (running: StoredCommand) => StoredCommand | undefined,
	): Promise<StoredCommand | undefined> {
		let won = false;
		const written = await store.commands.update(commandId, (latest) => {
			const next = latest.state === "running" ? change(latest) : undefined;
			won = next !== undefined;
			return next;
		});
		if (won) follows.wake(commandId);
		return won ? written : undefined;
	}

	/**
	 * Whether a command's end, needing a microVM (as its runtime said, in a sandbox with `autoUpgrade`), is its owner's to
	 * record with its run again: until `RERUN_CLAIM_MS` after a reader first saw it (`rerunPending`), when its owner is
	 * taken to be gone and the end is recorded as it is.
	 */
	const heldForRerun = (command: StoredCommand, result: ExecResult | CommandProgress, at: number): boolean =>
		command.autoUpgrade === true &&
		!isCommandProgress(result) &&
		result.needsMicrovm !== undefined &&
		result.needsMicrovm.inferred !== true &&
		(command.rerunPending === undefined || at - command.rerunPending < RERUN_CLAIM_MS);

	/**
	 * A running command as its backend has it now: its output so far (what `attach` shows while it runs), and ended once
	 * the backend says so. One no gateway here is waiting for (the one that started it closed, or is another replica) is
	 * lost once the backend no longer knows it; one a gateway here follows is left to that gateway to end.
	 *
	 * `progress`, a held follow's (`follow.ts`), is given its output so far, and says whether to record it: it looks more
	 * often than the record needs writing, and has just read the command with its sandbox (`endedWithMemory`) itself.
	 * `signal` ends its wait for the backend, which leaves the command as it was.
	 */
	async function fetchedCommand(
		command: StoredCommand,
		progress?: (progress: CommandProgress) => boolean,
		signal?: AbortSignal,
	): Promise<StoredCommand> {
		if (command.state !== "running") return command;
		// Its memory let go by a boot since it started: killed, saying why, never asked for.
		const gone = progress === undefined ? await endedWithMemory(command).catch(() => command) : undefined;
		if (gone !== undefined) return gone;
		if (backend.commandResult === undefined) return command;
		const followed = runningCommands.has(command.id);
		// A foreground one a gateway here waits for is ended by that wait, and only its output so far is recorded; one none
		// here does outlived its gateway (on a backend that runs commands on past their call) or is another replica's, and
		// is asked for as a detached one is.
		if (command.detached !== true && followed) return progressOf(command, progress, signal);
		let result: ExecResult | CommandProgress | undefined;
		// Made up here (its backend no longer knows it), not its backend's answer.
		let lost = false;
		try {
			result = await backend.commandResult(command.sandboxId, command.id, { signal });
		} catch (error) {
			// Not just started (a start the backend hasn't recorded yet reads as unknown too).
			// Nor while its sandbox isn't running: paused, its commands run on in its memory; starting, they are its
			// machine before's, which whatever lets that machine go kills, saying why, before it runs again.
			if (
				followed ||
				!(error instanceof KantelError && error.code === "not_found") ||
				now() - command.startedAt < LOST_COMMAND_MS ||
				(await store.sandboxes.get(command.sandboxId).catch(() => undefined))?.state !== "running"
			) {
				return command;
			}
			lost = true;
			result = {
				exitCode: 1,
				stdout: "",
				stderr:
					"Kantel lost this command's result: its sandbox's host no longer knows it (it or the sandbox restarted)\n",
				timedOut: false,
			};
		}
		if (result === undefined) return command;
		if (isCommandProgress(result)) {
			if (progress?.(result) === false) return command;
			return (await recordProgress(command.id, result)) ?? command;
		}
		// Checked again now it has been read: a boot may have let go of its memory meanwhile.
		const may = await endable(command, !lost);
		if (may === "hold" || may === "unknown") return command;
		if (may !== "end") return may.gone;
		// Its owner runs it again in the microVM its sandbox upgrades to, and records its end with that: seen, and left.
		if (heldForRerun(command, result, now())) {
			if (command.rerunPending !== undefined) return command;
			return (
				(await store.commands.update(command.id, (latest) =>
					latest.state === "running" && latest.rerunPending === undefined
						? { ...latest, rerunPending: now() }
						: undefined,
				)) ?? command
			);
		}
		return (await endCommand(command.id, result)) ?? command;
	}

	/**
	 * A running foreground command's output so far, from its backend, for one a gateway here waits for: recorded, while
	 * its end is left to that wait (the backend's answer to it has the whole of its output). A backend that can't say
	 * leaves it as it is.
	 */
	async function progressOf(
		command: StoredCommand,
		progress?: (progress: CommandProgress) => boolean,
		signal?: AbortSignal,
	): Promise<StoredCommand> {
		const result = await backend.commandResult?.(command.sandboxId, command.id, { signal }).catch(() => undefined);
		if (result === undefined || !isCommandProgress(result)) return command;
		if (progress?.(result) === false) return command;
		return (await recordProgress(command.id, result)) ?? command;
	}

	/**
	 * A running command's output so far, written while it is still running and only when it has more than is recorded
	 * (its backend keeps the start of each stream, so it only grows).
	 */
	async function recordProgress(commandId: string, progress: CommandProgress): Promise<StoredCommand | undefined> {
		return store.commands
			.update(commandId, (latest) => {
				if (latest.state !== "running") return undefined;
				const output = recordOutput(latest, progress, "running");
				// Nothing new of it: most of a full command's readings.
				const same =
					output.stdout === latest.stdout &&
					output.stderr === latest.stderr &&
					output.truncated === latest.truncated &&
					String(output.cut) === String(latest.cut ?? []);
				return same ? undefined : { ...latest, ...output };
			})
			.then(async (written) => written ?? (await store.commands.get(commandId)));
	}

	/**
	 * `killCommand`: a running command marked killed and its kill sent to its backend; one ended is answered with its end.
	 * A command its sandbox's upgrade runs again (`autoUpgrade`) has its run again killed with it, whether the kill finds
	 * it running with its run again starting (`rerunStarting`), or ended naming its run again (`rerunAs`): a kill never
	 * leaves its run again running.
	 */
	async function killStored(sandboxId: string, stored: StoredCommand): Promise<StoredCommand> {
		// Killed before, but its kill never reached its backend: sent again.
		if (stored.state === "killed" && stored.killPending === true) {
			return reachRerun(sandboxId, await deliverKill(sandboxId, stored));
		}
		// One that ended where no gateway here saw it is answered with its end, not killed.
		const command = await fetchedCommand(stored);
		if (command.state !== "running") return reachRerun(sandboxId, command);
		noteActivity(sandboxId);
		const at = now();
		// Recorded first, so the end its process now comes to (137) isn't recorded as an exit; and only by the kill
		// that moved it out of running, so an end recorded meanwhile is kept, and its process isn't sent a kill. Its
		// kill is pending from then until its backend takes it, so a gateway that dies before sending it, or a send
		// that fails, leaves it for the next kill to send.
		const killed = await settleCommand(command.id, (latest) => ({
			...latest,
			state: "killed",
			exitCode: 137,
			endedAt: at,
			durationMs: at - latest.startedAt,
			...(backend.killCommand === undefined ? {} : { killPending: true }),
		}));
		if (killed === undefined) return reachRerun(sandboxId, (await store.commands.get(command.id)) ?? command);
		runningCommands.get(command.id)?.abort();
		runningCommands.delete(command.id);
		// Paused: its process is kept in its memory, where nothing reaches it, and its kill goes as it resumes from that
		// memory (`sendPendingKills`, after the resume is published, so one of the two sends it).
		if (killed.killPending === true && (await store.sandboxes.get(sandboxId))?.state === "paused") {
			return reachRerun(sandboxId, killed);
		}
		// Its process, which the gateway that started it may not be: the kill goes to its host whichever it is.
		return reachRerun(sandboxId, await deliverKill(sandboxId, killed));
	}

	/**
	 * A killed or ended command's run again (`autoUpgrade`), killed too while it runs. One whose run again isn't recorded
	 * yet is left to that run's start, which runs it only while this one still runs (`runCommandOnce`). A killed one gets
	 * the `rerunAs` its owner can no longer record.
	 */
	async function reachRerun(sandboxId: string, command: StoredCommand): Promise<StoredCommand> {
		const rerunId = command.rerunAs ?? (command.state === "killed" ? command.rerunStarting : undefined);
		if (rerunId === undefined) return command;
		const rerun = await store.commands.get(rerunId);
		if (rerun === undefined || rerun.sandboxId !== sandboxId) return command;
		if (rerun.state === "running" || (rerun.state === "killed" && rerun.killPending === true)) {
			await killStored(sandboxId, rerun);
		}
		if (command.rerunAs !== undefined) return command;
		return (
			(await store.commands.update(command.id, (latest) =>
				latest.rerunAs === undefined ? { ...latest, rerunAs: rerunId } : undefined,
			)) ?? command
		);
	}

	/**
	 * Sends a killed command's kill to its backend (`killCommand`), the record's `killPending` until it is done: the
	 * backend took it, or can't ever (`not_supported`, an older host). One that failed otherwise (its host out of reach)
	 * stays pending, its stderr saying so, and the next kill of it, on any gateway, sends it again.
	 */
	async function deliverKill(sandboxId: string, command: StoredCommand): Promise<StoredCommand> {
		if (backend.killCommand === undefined) return command;
		let failure: unknown;
		let delivered = false;
		try {
			await backend.killCommand(sandboxId, command.id);
			delivered = true;
		} catch (error) {
			failure = error;
		}
		const final = delivered || (failure instanceof KantelError && failure.code === "not_supported");
		const note = delivered
			? undefined
			: `Kantel marked this command killed but couldn't stop it, so it may still be running: ${messageOf(failure)}${
					final ? "" : "; kill it again to retry"
				}\n`;
		// Only while it is still pending: once another attempt has delivered it, a late failure changes nothing.
		const written = await store.commands.update(command.id, (latest) => {
			if (latest.state !== "killed" || latest.killPending !== true) return undefined;
			const next = note === undefined || latest.stderr.includes(note) ? latest : { ...latest, ...noted(latest, note) };
			if (!final) return { ...next, killPending: true };
			const { killPending: _, ...done } = next;
			return done;
		});
		return written ?? (await store.commands.get(command.id)) ?? command;
	}

	/**
	 * Sends again each kill of a sandbox's commands its backend hasn't taken yet (`killPending`): those made while it
	 * was paused, whose processes its memory kept, once it runs from that memory again.
	 */
	async function sendPendingKills(sandboxId: string): Promise<void> {
		for (const command of await store.commands.list({ sandboxId, state: "killed" })) {
			if (command.killPending === true) await deliverKill(sandboxId, command).catch(() => undefined);
		}
	}

	/**
	 * A sandbox's running commands (`listed`, else all of them now) as its backend has them: one that ended where no
	 * gateway here saw it gets its end. Asked for all at once, for at most RECONCILE_MS in all, so a stop or delete never
	 * waits long on a host that doesn't answer; one not answered in time is as it was.
	 */
	async function reconciledCommands(sandboxId: string, listed?: readonly StoredCommand[]): Promise<StoredCommand[]> {
		const running = listed ?? (await store.commands.list({ sandboxId, state: "running" }));
		if (running.length === 0) return [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const budget = new Promise<undefined>((resolve) => {
			timer = setTimeout(() => resolve(undefined), RECONCILE_MS);
		});
		const reconciled = await Promise.all(
			running.map(
				async (listed) => (await Promise.race([fetchedCommand(listed).catch(() => listed), budget])) ?? listed,
			),
		);
		if (timer !== undefined) clearTimeout(timer);
		return reconciled;
	}

	/**
	 * Marks a sandbox's running commands killed, and stops waiting for them: its stop or delete ends their processes
	 * (a pause keeps them, as it keeps the rest of the sandbox's memory, until something lets that memory go).
	 * `listed`: those to kill, fixed before its next machine was published (a command started on that machine is never
	 * one of them); else all of them now. `note`, added to each one's stderr, says why. Each is first asked of its
	 * backend, so one that ended keeps its end (`reconciledCommands`), unless `reconcile` is false: the sandbox's memory
	 * is gone, and the machine its backend would ask now is a new one, which doesn't know them.
	 */
	async function killCommandsOf(
		sandboxId: string,
		how: { readonly listed?: readonly StoredCommand[]; readonly note?: string; readonly reconcile?: boolean } = {},
	): Promise<void> {
		const { note } = how;
		const reconciled =
			how.reconcile === false
				? (how.listed ?? (await store.commands.list({ sandboxId, state: "running" })))
				: await reconciledCommands(sandboxId, how.listed);
		for (const command of reconciled) {
			if (command.state !== "running") continue;
			const at = now();
			// Only in the memory it was listed in: one moved on to a later memory since (`runCommandOnce`, sent after its
			// sandbox's next boot) runs there, and isn't this kill's.
			const killed = await settleCommand(command.id, (latest) =>
				(latest.memoryGeneration ?? 0) !== (command.memoryGeneration ?? 0)
					? undefined
					: {
							...latest,
							state: "killed",
							endedAt: at,
							durationMs: at - latest.startedAt,
							...(note === undefined ? {} : noted(latest, note)),
						},
			);
			if (killed === undefined) continue;
			runningCommands.get(command.id)?.abort();
			runningCommands.delete(command.id);
		}
	}

	/** A command's stderr with `note`, which says why Kantel ended it, after all that is kept: past the cap if it must be. */
	const noted = (command: StoredCommand, note: string): Pick<StoredCommand, "stderr"> => ({
		stderr: `${command.stderr}${note}`,
	});

	/**
	 * What a running command's failure adds when its sandbox was being moved, from its stop on (`moving.phase` past
	 * `copying`): its call may have broken with that stop, which a move that restarts the sandbox makes to end its
	 * processes, and which a move that keeps its memory carries commands on through, except on a host or guest image from
	 * before that. Undefined while it isn't being moved so. Said beside the failure, never instead of it: the failure
	 * may be the command's own.
	 */
	async function moveNote(sandboxId: string): Promise<string | undefined> {
		const moving = (await store.sandboxes.get(sandboxId).catch(() => undefined))?.moving;
		if (moving === undefined || moving.from !== "running" || moving.phase === "copying") return undefined;
		if (moving.keepMemory !== true) {
			return `kantel: the sandbox's move to another host was stopping it to restart it there (${restartWhy(moving.restartReason)}) as this command ended\n`;
		}
		return "kantel: the sandbox's move to another host was stopping it, keeping its memory, as this command ended; a kantel-host or guest image from before commands carried on across a move ends a command so\n";
	}

	/**
	 * Waits, for at most `STOP_SETTLE_MS`, while a sandbox is `stopping`: a stop kills its commands before it begins, and
	 * a pause brings them up to date and leaves them running, unless its host stops it cold, which kills them once it
	 * says so.
	 */
	async function stopSettled(sandboxId: string): Promise<void> {
		const until = Date.now() + STOP_SETTLE_MS;
		while (Date.now() < until) {
			const state = (await store.sandboxes.get(sandboxId).catch(() => undefined))?.state;
			if (state !== "stopping") return;
			await delay(startPollMs).done;
		}
	}

	/**
	 * A foreground command's end, for a call whose follow of it read an end that can't be recorded yet (`endable`): its
	 * record read, and asked of its backend as a detached one is (`fetchedCommand`, which holds as `endable` does), from
	 * 1 s doubling to 30 s apart, until it ends: killed by the move's commit, or its own end once the move is over.
	 */
	async function awaitedEnd(command: StoredCommand): Promise<StoredCommand> {
		let wait = EXEC_FOLLOW_MIN_MS;
		for (;;) {
			const stored = await store.commands.get(command.id).catch(() => undefined);
			if (stored !== undefined && stored.state !== "running") return stored;
			if (stored !== undefined) {
				const fetched = await fetchedCommand(stored).catch(() => stored);
				if (fetched.state !== "running") return fetched;
			}
			// This gateway closing: the wait is let go, the command left running for the next read, as a closing gateway
			// leaves any it follows.
			if (closed.signal.aborted) return stored ?? command;
			await pauseUnlessClosed(wait);
			wait = Math.min(wait * 2, EXEC_FOLLOW_MAX_MS);
		}
	}

	/**
	 * What may be recorded of a running command once an end of it has been read (its backend's answer, or that its
	 * backend doesn't know it), checked after the read, against its sandbox as it is now:
	 * - `gone`: a boot has let go of its memory since it started, and it is killed, saying why (`endedWithMemory`);
	 * - `hold`: nothing, for now: its sandbox is booting fresh from paused, or being moved without its memory past where
	 *   anything ends in it (paused, or its source being stopped for the move, where only an answer from the source is
	 *   still a real end), and its publishing kills it, or a failed boot or a rollback leaves it running;
	 * - `unknown`: its sandbox or that kill couldn't be read or written, so whether its memory went isn't known: asked
	 *   again;
	 * - `end`: the end is its own, read from the memory it runs in (a boot that lets that memory go writes so before
	 *   any machine that doesn't know it can be asked).
	 */
	async function endable(
		command: StoredCommand,
		/** The end is the backend's answer from where it ran, not a failure of its call (which its machine's stop makes). */
		answered = false,
	): Promise<{ readonly gone: StoredCommand } | "hold" | "unknown" | "end"> {
		let sandbox: StoredSandbox | undefined;
		try {
			sandbox = await store.sandboxes.get(command.sandboxId);
			const gone = await endedWithMemory(command, sandbox);
			if (gone !== undefined) return { gone };
		} catch {
			return "unknown";
		}
		// A boot from its disk under way that lets its paused memory go once it has booted fresh.
		if (sandbox?.memoryDropping !== undefined) return "hold";
		// A move that lets its memory go: from paused, or from running once its source is being stopped. From then on a
		// failed call is its machine's stop, and its kill is the move's. While it is `stopping`, an answer its source gave
		// is still its real end (the source may not have stopped yet); from `final-copy` on, nothing ends there.
		const moving = sandbox?.moving;
		if (moving !== undefined && moving.keepMemory !== true) {
			if (moving.from === "paused") return "hold";
			if (moving.from === "running" && moving.phase !== "copying" && !(answered && moving.phase === "stopping")) {
				return "hold";
			}
		}
		return "end";
	}

	/** Why a command ended with its sandbox's move to another host that restarted it, `reason` its move's restartReason. */
	const restartedByMove = (reason: string | undefined): string =>
		`kantel: killed: the sandbox moved to another host and restarted there (${restartWhy(reason)}), which ended its processes\n`;

	/** Why a move restarted a sandbox, as a clause: its restartReason, or that it was asked to. */
	const restartWhy = (reason: string | undefined): string =>
		reason === undefined ? "the move was asked to restart it" : `${reason.charAt(0).toLowerCase()}${reason.slice(1)}`;

	/**
	 * Why a paused sandbox's commands, kept running in its memory, were killed by what let that memory go: a stop, a
	 * delete, or a boot from its disk (a start, a restart on a new base).
	 */
	const pausedMemoryGone = (by: "stopped" | "deleted" | "started afresh from its disk"): string =>
		`kantel: killed: the sandbox was ${by}, which let go of the memory it was paused with, and its processes with it\n`;

	/**
	 * What a sandbox's record says as a boot lets go of the memory its commands ran in (`memoryDropped`), `why` being
	 * what each of them killed so says: written in the same write that moves it to `starting` (a move's, as it is
	 * published on its new host), so a command started after it (on the machine it boots) carries the new generation.
	 */
	const droppedMemory = (sandbox: StoredSandbox, why: string): Pick<StoredSandbox, "memoryDropped"> => ({
		memoryDropped: { at: now(), generation: (sandbox.memoryDropped?.generation ?? 0) + 1, why },
	});

	/**
	 * The one rule for a command whose memory went: one still `running` whose `memoryGeneration` is behind its
	 * sandbox's `memoryDropped.generation` ran in a memory a boot let go, so it is killed, saying why (`memoryDropped.why`),
	 * never asked of its backend (whose machine now is a new one, which doesn't know it) nor taken as lost. "Behind" is
	 * by generations its sandbox's record counts, never a gateway's clock. Answers the command as it is then, or
	 * undefined where the rule doesn't apply. `sandbox`: its sandbox as just read, if the caller has it.
	 */
	async function endedWithMemory(command: StoredCommand, sandbox?: StoredSandbox): Promise<StoredCommand | undefined> {
		if (command.state !== "running") return undefined;
		const dropped = (sandbox ?? (await store.sandboxes.get(command.sandboxId)))?.memoryDropped;
		if (dropped === undefined || (command.memoryGeneration ?? 0) >= dropped.generation) return undefined;
		const at = now();
		const killed = await settleCommand(command.id, (latest) =>
			(latest.memoryGeneration ?? 0) < dropped.generation
				? { ...latest, state: "killed", endedAt: at, durationMs: at - latest.startedAt, ...noted(latest, dropped.why) }
				: undefined,
		);
		if (killed !== undefined) {
			runningCommands.get(command.id)?.abort();
			runningCommands.delete(command.id);
		}
		return killed ?? (await store.commands.get(command.id)) ?? command;
	}

	/**
	 * Each of a sandbox's commands whose memory went, killed (`endedWithMemory`): straight after the boot that let it go,
	 * and by the sweep after, in case that failed. One that fails is left for the next.
	 */
	async function killDroppedOf(sandbox: StoredSandbox): Promise<void> {
		const dropped = sandbox.memoryDropped;
		if (dropped === undefined || cleared.get(sandbox.id) === dropped.generation) return;
		let all = true;
		for (const command of await store.commands.list({ sandboxId: sandbox.id, state: "running" })) {
			const ended = await endedWithMemory(command, sandbox).catch(() => undefined);
			if (ended?.state === "running" && (ended.memoryGeneration ?? 0) < dropped.generation) all = false;
			if (ended === undefined && (command.memoryGeneration ?? 0) < dropped.generation) all = false;
		}
		// None left from before: this gateway's sweep looks no more, until its memory goes again.
		if (all) cleared.set(sandbox.id, dropped.generation);
	}

	/** The sandboxes whose commands from before their memory went this gateway has seen all ended, by generation. */
	const cleared = new Map<string, number>();

	/** Why a pause's commands were killed when its host stopped the sandbox instead, without its memory. */
	const PAUSE_STOPPED_COLD =
		"kantel: killed: the sandbox's host couldn't pause it keeping its memory, so it stopped it, which ended its processes\n";

	/**
	 * Boots a sandbox in `starting` with `run`, and records `running`, or `error` when it fails; either only while it is
	 * still `starting`, so a delete that landed meanwhile (on any gateway) is kept.
	 */
	async function boot(
		sandboxId: string,
		run: () => Promise<Placement>,
		written?: StoredSandbox,
		/** The `egressRevision`, `signingVersion` and `signingState` of what `run` sent, read before it. */
		sent?: {
			readonly egressRevision: number | undefined;
			readonly signingVersion?: number;
			readonly signingState?: string;
		},
		/** What else changes as it is published (an upgrade's microVM: its type, size and image). */
		publishing?: (sandbox: StoredSandbox) => Partial<StoredSandbox>,
		/** Only while this holds is it published or its egress sent (a settlement's claim, `settleLostCreate`). */
		fence: (sandbox: StoredSandbox) => boolean = () => true,
	): Promise<StoredSandbox | undefined> {
		let placement: Placement;
		const calledAt = now();
		try {
			placement = await run();
		} catch (error) {
			// Its host was sent it and didn't answer (its connection dropped): it may have made it, so it stays starting
			// until the sweep settles it from what the host reports (`settleLostCreate`), never failed on a guess.
			if (isCreateOutcomeUnknown(error)) return undefined;
			// An ordinary boot (one with a lease, `booting`) its host was sent and never answered: it may have booted, or let
			// go of the memory it was paused with, so it stays starting until the sweep settles it from what its host has
			// (`settleStuckStart`), never failed on a guess. One with no lease (a move's start again) fails, as ever.
			if (isStartOutcomeUnknown(error)) {
				return fail(sandboxId, error, "starting", (current) => current.booting === undefined);
			}
			// Failed after its backend let go of the memory it was paused with (a rebase): the drop is recorded with its
			// `error`, as its publishing would have, and the commands that ran in that memory killed, saying why. So too for
			// a retry from `error` of a start that failed before the drop (which cleared the pending one): the backend's
			// word is that the memory went.
			if (isBootDroppedMemory(error)) {
				const failed = await fail(sandboxId, error, "starting", undefined, (sandbox) =>
					droppedMemory(sandbox, sandbox.memoryDropping ?? pausedMemoryGone("started afresh from its disk")),
				);
				if (failed !== undefined) await killDroppedOf(failed).catch(() => undefined);
				return failed;
			}
			return fail(sandboxId, error, "starting");
		}
		// Its machine's phases, from this start: none where its backend didn't say, not a previous start's.
		const startup: computeSchema.SandboxStartup | undefined =
			placement.startup === undefined
				? undefined
				: { ...placement.startup, totalMs: Math.max(placement.startup.hostMs, now() - calledAt) };
		// The revision and signing version/state its backend has: what the boot sent, or what reconciling sent since.
		let applied = sent?.egressRevision;
		let signingApplied = sent?.signingVersion;
		let signingAppliedState = sent?.signingState;
		// What its publishing changes goes with every outcome once its machine exists: running, stopped for its egress, or
		// `error` with its host revoked. An upgrade's isolate is gone by then, so none of them may say it is one.
		// A drop of its memory pending (`memoryDropping`): its machine booted fresh, so that memory is gone, written as it
		// is published (`memoryDropped`), whatever the outcome. `drops`: whether its publishing let go of its memory
		// (pending, or as a move's publishing says), so its commands go.
		let drops = false;
		const published = (stored: StoredSandbox): StoredSandbox => {
			const dropped =
				stored.memoryDropping === undefined
					? stored
					: { ...stored, ...droppedMemory(stored, stored.memoryDropping), memoryDropping: undefined };
			const out = publishing === undefined ? dropped : { ...dropped, ...publishing(dropped) };
			drops = (out.memoryDropped?.generation ?? 0) > (stored.memoryDropped?.generation ?? 0);
			return out;
		};
		const toRunning = (stored: StoredSandbox) => {
			const sandbox = published(stored);
			return withState(sandbox, "running", {
				hostId: placement.hostId,
				// The pool its host was in as its backend admitted it there, where it says: the one it was kept to, or for one
				// from before pools, the one it landed in.
				...pooled(placement.poolId),
				// This run's machine, which fences a late report of an earlier one's exit (`reportExit`); none where not said.
				machineAt: placement.machineAt,
				resources: placement.resources ?? sandbox.resources,
				// A microVM's shape is what its machine runs as, where its backend says: a host that can't resize a stopped or
				// live-forked machine keeps the one it had, and its next restart, fork or revival reads that, not a size it asked for.
				...(sandbox.type === "microvm" && placement.resources !== undefined
					? {
							shape: {
								vcpus: placement.resources.vcpus,
								memoryMb: placement.resources.memoryMb,
								// Its disk too, so a fork or a start from its snapshot asks for the disk it has.
								...(placement.resources.diskGb > 0 ? { diskGb: placement.resources.diskGb } : {}),
							},
						}
					: {}),
				...placedTemplate(sandbox, placement),
				capabilities: placement.capabilities,
				// A fresh boot's agent answers; a machine that ran before this answer (a settled create) is as its host said.
				...(placement.reportedHealth?.unresponsive === true
					? { health: "unresponsive" as const, reason: unresponsiveReason(placement.reportedHealth.reason) }
					: { health: "ok" as const }),
				...(placement.reportedHealth?.healthAt === undefined ? {} : { healthAt: placement.reportedHealth.healthAt }),
				startup,
				// What its root file system is now (a rebase moves it on); a backend that doesn't say leaves what it was.
				...placedBase(placement),
				...(placement.stickyDisks === undefined
					? {}
					: { stickyDisks: stickyAfter(sandbox.stickyDisks ?? [], placement.stickyDisks) }),
				...(sandbox.mounts === undefined
					? {}
					: {
							mounts: mountsAfter(sandbox.mounts, placement.mounts, {
								stored: sandbox.mountsAt,
								reported: placement.mountsAt,
							}),
							mountsAt: laterMountsAt(sandbox.mountsAt, placement.mountsAt),
						}),
				...(applied === undefined || (sandbox.egressApplied ?? Number.NEGATIVE_INFINITY) >= applied
					? {}
					: { egressApplied: applied }),
				...(signingApplied === undefined && signingAppliedState === undefined
					? {}
					: signingApplied !== undefined && (sandbox.signingApplied ?? Number.NEGATIVE_INFINITY) > signingApplied
						? {}
						: {
								...(signingApplied === undefined ? {} : { signingApplied }),
								...(signingAppliedState === undefined
									? {}
									: { signingAppliedState: signingAppliedState === "" ? undefined : signingAppliedState }),
							}),
			});
		};
		const reconciles = sent !== undefined && backend.updateEgress !== undefined;
		const targetType = (sandbox: StoredSandbox) =>
			publishing === undefined ? sandbox.type : (publishing(sandbox).type ?? sandbox.type);
		const signingPending = (sandbox: StoredSandbox) =>
			sent !== undefined &&
			backend.updateSigning !== undefined &&
			targetType(sandbox) === "microvm" &&
			sandbox.signingFloor !== undefined &&
			(signingApplied ?? Number.NEGATIVE_INFINITY) < sandbox.signingFloor;
		const egressUpToDate = (sandbox: StoredSandbox) => !reconciles || sandbox.egressRevision === applied;
		// Running only if its egress and signing are what its backend has (what the boot sent, at first), on every move to
		// running: the usual case, in one write.
		const upToDate = (sandbox: StoredSandbox) => egressUpToDate(sandbox) && !signingPending(sandbox);
		// Its host revoked while it booted, by a scan that found it placed there (`strandOn`): its own move from `starting`
		// is its outcome, `error`, whenever it comes (now, or after its egress is reconciled), and its egress isn't waited
		// for. A host another attempt was placed on, or this one before it moved, isn't its host and doesn't count.
		const revokedUnder = (sandbox: StoredSandbox) => sandbox.strandedOn?.includes(placement.hostId) === true;
		const publish = (sandbox: StoredSandbox) =>
			revokedUnder(sandbox)
				? withState(published(sandbox), "error", { reason: HOST_REVOKED_REASON, ports: [] })
				: toRunning(sandbox);
		const ready = (sandbox: StoredSandbox) => fence(sandbox) && (revokedUnder(sandbox) || upToDate(sandbox));
		// Its record deleted, or being deleted, while it booted (a delete, or its account's deletion, whose destroy may have
		// come before this machine existed): what booted is destroyed, so no machine outlives its record.
		const orphaned = async () => {
			await backend.destroy(sandboxId).catch(() => undefined);
			return undefined;
		};
		let result: Awaited<ReturnType<typeof transition>>;
		try {
			result = await transition(sandboxId, "starting", publish, ready, written);
			// What its egress or Git signing is made of changed while it started (a grant, its environment, the proxy
			// settings, a signing key): a change skips a starting sandbox, so it is sent now, before it is running, and
			// again for each change made while that was sent. One whose egress or signing can't be got there (its host can't
			// enforce or sign, or it fails or keeps changing for every round) never runs: it is stopped, as `enforceStop`
			// does, never given up on.
			for (let round = 0; "lost" in result && result.lost.state === "starting" && fence(result.lost); round++) {
				const lost = result.lost;
				if (round >= BOOT_RECONCILE_ROUNDS) {
					const reason = signingPending(lost)
						? "Its Git signing configuration couldn't be applied to it while it started"
						: "Its egress couldn't be applied to it while it started";
					if (await enforceStop(sandboxId, reason, false, lost, placement, published, fence)) return undefined;
					result = await transition(sandboxId, "starting", publish, ready);
					continue;
				}
				let reconcilingSigning = false;
				try {
					if (!egressUpToDate(lost)) {
						await deliverEgress(lost);
						applied = lost.egressRevision;
					}
					if (signingPending(lost)) {
						reconcilingSigning = true;
						const appliedSigning = await deliverSigning(published(lost));
						if (appliedSigning !== undefined) {
							signingApplied = appliedSigning.version;
							signingAppliedState = appliedSigning.state;
						}
						reconcilingSigning = false;
					}
				} catch (error) {
					// Refused for the egress or signing it has still: stopped. One changed since is sent next round.
					if (unenforceable(error)) {
						const reason = reconcilingSigning ? UNSUPPORTED_SIGNING : UNENFORCED;
						if (await enforceStop(sandboxId, reason, false, lost, placement, published, fence)) return undefined;
					}
					// A call that didn't get through: tried again, a moment on.
					await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** round));
				}
				result = await transition(sandboxId, "starting", publish, ready);
			}
		} catch (error) {
			if (error instanceof KantelError && error.code === "not_found") return orphaned();
			throw error;
		}
		// Deleted, or being deleted (whose destroy, on another replica, may have come before this machine existed): either
		// way the machine goes. Destroying is idempotent, so one the delete destroys too is no harm.
		if ("lost" in result && (result.lost.state === "deleted" || result.lost.state === "deleting")) return orphaned();
		if (!("moved" in result)) return undefined;
		const next = result.moved;
		if (next.state === "error") {
			await emit("sandbox.error", next.accountId, {
				sandbox: next,
				data: { previousState: "starting", reason: HOST_REVOKED_REASON },
			});
			return undefined;
		}
		// Changed again while that was sent (or committed to an environment before `signingFloor` was written): now it
		// runs, an ordinary update.
		if (sent !== undefined && next.egressRevision !== applied) pushEgress([next]);
		if (
			sent !== undefined &&
			next.type === "microvm" &&
			(next.signingFloor !== undefined ||
				next.signingAppliedState !== undefined ||
				environmentIdsOf(next).length > 0) &&
			hasPendingSigning(next, await environmentsOf(next))
		) {
			pushSigning([next]);
		}
		// Its memory let go as it was published: the commands it ran killed, saying why (and by any later read or sweep,
		// if not now).
		if (drops) await killDroppedOf(next).catch(() => undefined);
		// Its host uses its sticky disks: sent their new heads from now on.
		if (next.stickyDisks !== undefined && next.stickyDisks.length > 0) keepGoing(noteStickyRuns(next));
		await emit("sandbox.running", next.accountId, {
			sandbox: next,
			data: { previousState: "starting", ...(startup === undefined ? {} : { startup }) },
		});
		// Running with an agent its host said doesn't answer (a settled create): said as `reportHealth` says it.
		if (next.health === "unresponsive") {
			await emit("sandbox.degraded", next.accountId, { sandbox: next, data: { reason: next.reason } });
		}
		return next;
	}

	/**
	 * `ComputeService.reportHealth`: a running sandbox whose guest agent its host says doesn't answer stays `running`
	 * (its machine is up: its egress, auto-stop, idle stop and allocation go on as for any running sandbox) with `health`
	 * `unresponsive` and the host's reason, and its commands and files are refused at once (`sandbox_unresponsive`)
	 * rather than left to hang. Recover it (a reset that keeps its disk), or stop and start it; its agent answering
	 * again makes it `ok`. Reports are ordered by `healthAt`, the host's clock when it set them: one no later than the
	 * last taken is dropped, so a delayed report never undoes a newer one.
	 */
	async function reportHealth(
		hostId: string,
		sandboxId: string,
		health: string | undefined,
		reason: string | undefined,
		healthAt?: number,
	): Promise<void> {
		const unresponsive = health === "unresponsive";
		const at = typeof healthAt === "number" && Number.isSafeInteger(healthAt) && healthAt > 0 ? healthAt : undefined;
		let changed: "unresponsive" | "ok" | undefined;
		const written = await store.sandboxes.update(sandboxId, (current) => {
			changed = undefined;
			if (current.hostId !== hostId || current.state !== "running") return undefined;
			// Ordered: one no later than the last taken is older. An unstamped one (a host that doesn't stamp them) never
			// replaces a stamped one.
			if (current.healthAt !== undefined && (at === undefined || at <= current.healthAt)) return undefined;
			const stamped = at === undefined ? {} : { healthAt: at };
			if (unresponsive) {
				const why = unresponsiveReason(reason);
				if (current.health !== "unresponsive") changed = "unresponsive";
				else if (current.reason === why) return at === undefined ? undefined : { ...current, ...stamped };
				return { ...current, ...stamped, health: "unresponsive", reason: why };
			}
			if (current.health !== "unresponsive") return at === undefined ? undefined : { ...current, ...stamped };
			changed = "ok";
			return { ...current, ...stamped, health: "ok", reason: undefined };
		});
		if (changed === undefined || written === undefined) return;
		if (changed === "unresponsive") {
			await emit("sandbox.degraded", written.accountId, { sandbox: written, data: { reason: written.reason } });
		} else {
			await emit("sandbox.recovered", written.accountId, {
				sandbox: written,
				data: { reason: "Its guest agent answers again" },
			});
		}
	}

	/** `ComputeService.sweepHost`. The rules are `sweep`'s own, which still does all of this for any host left out. */
	async function sweepHost(hostId: string): Promise<void> {
		if ((await backend.hostConnected?.(hostId).catch(() => undefined)) === false) return;
		await flushActivity();
		const at = now();
		const environments = new Map<string, Promise<StoredEnvironment | undefined>>();
		const environmentOf = (id: string) => {
			const read = environments.get(id) ?? store.environments.get(id);
			environments.set(id, read);
			return read;
		};
		for (const sandbox of await store.sandboxes.list(
			{ hostId },
			{ state: ["starting", "running", "stopping", "error"] },
		)) {
			if (pending.has(sandbox.id)) continue;
			if (sandbox.state === "starting") {
				if (
					backend.settleStart !== undefined &&
					unsettledStart(sandbox) &&
					sandbox.booting !== undefined &&
					sandbox.booting.heartbeatAt + UPGRADE_STALE_MS <= at
				) {
					keepGoing(settleStuckStart(sandbox).catch(() => undefined));
				}
				continue;
			}
			if (backend.updateSigning !== undefined && sandbox.type === "microvm" && !deliveringSigning.has(sandbox.id)) {
				const read = await Promise.all(environmentIdsOf(sandbox).map(environmentOf));
				const found = read.filter((environment): environment is StoredEnvironment => environment !== undefined);
				if (hasPendingSigning(sandbox, found)) pushSigning([sandbox]);
			}
			if (sandbox.state !== "running") continue;
			if (
				backend.updateEgress !== undefined &&
				sandbox.egressRevision !== undefined &&
				(sandbox.egressApplied ?? Number.NEGATIVE_INFINITY) < sandbox.egressRevision &&
				!delivering.has(sandbox.id)
			) {
				pushEgress([sandbox]);
			}
			const timeUp = (current: StoredSandbox) => current.stopsAt !== undefined && current.stopsAt <= at;
			const due = (current: StoredSandbox) =>
				current.stopFor !== undefined || timeUp(current) || idleStopDue(current, at, seenActivity(current.id));
			if (!due(sandbox) || sandbox.moving !== undefined) continue;
			const reason = sandbox.stopFor ?? (timeUp(sandbox) ? AUTO_STOP_REASON : IDLE_STOP_REASON);
			const began = await beginStop(sandbox, false, reason, undefined, due, true).catch(() => undefined);
			if (began !== undefined) keepGoing(began.work);
		}
	}

	/** `ComputeService.reportHostConnection`: its sandboxes, published as they are, for a console to read again. */
	async function reportHostConnection(hostId: string, connected: boolean): Promise<void> {
		// Never its deleted sandboxes, which it isn't told of anyway: every host connects again at once after the stack
		// object restarts, and a runner pool's host has thousands.
		for (const sandbox of await store.sandboxes.list({ hostId }, { state: LISTED_STATES })) {
			if (sandbox.state === "deleted") continue;
			live.publish({
				sandboxId: sandbox.id,
				accountId: sandbox.accountId,
				state: sandbox.state,
				previousState: sandbox.state,
				at: now(),
			});
			// A delete that couldn't reach this host while it was away (or was interrupted mid-retry) is finished once the host
			// reconnects (#967).
			if (
				connected &&
				(sandbox.state === "error" || sandbox.state === "deleting") &&
				sandbox.deleteOwed !== undefined &&
				!pending.has(sandbox.id)
			) {
				keepGoing(finishOwedDelete(sandbox).catch(() => undefined));
			}
		}
		if (connected) await tellRunnersOfHost(hostId);
	}

	/**
	 * Counts each host away past the deadline (`hostLostAfterMs`) as lost (`loseHost`): its sandboxes are fenced on it, so
	 * it deletes them when it connects again, before it is used (`SandboxBackend.fenceHost`), and move to `lost`, with a
	 * `sandbox.lost` event each. A host's time away counts from when it was last seen, and never from before this process
	 * started, so a host away only while the control plane was down isn't lost unless it stays away the whole deadline
	 * after. Every gateway sweeps, and each sandbox's loss has one owner, its record (`losing`, then `lostEvent`), so one
	 * event is stored for each. Every loss begun and not finished is settled here too (`settleLoss`), every
	 * `LOSS_RECOVERY_MS`, whatever became of its host since. At most every `HOST_LOST_CHECK_MS`, one pass at a time.
	 */
	async function markLostHosts(at: number): Promise<void> {
		if (backend.fenceHost === undefined || markingLost) return;
		if (at - lostCheckedAt < Math.min(HOST_LOST_CHECK_MS, hostLostAfter)) return;
		lostCheckedAt = at;
		markingLost = true;
		try {
			// Begun and not finished (a gateway stopped, or a write failed): revoked, back or gone from the backend's hosts
			// since. Before the deadline too, as nothing new is begun here.
			if (at - lossesRecoveredAt >= Math.min(LOSS_RECOVERY_MS, hostLostAfter)) {
				lossesRecoveredAt = at;
				for (const sandbox of await store.sandboxes.list({}, { state: [...LOSABLE, "lost"] })) {
					// One made again on another host whose finish (its event, its stop again) a gateway didn't see through.
					if (sandbox.recreating !== undefined && sandbox.state !== "starting" && !pending.has(sandbox.id)) {
						await finishRecreate(sandbox).catch(() => undefined);
					}
					if (sandbox.losing === undefined && sandbox.lostEvent === undefined) continue;
					await settleLoss(sandbox).catch(() => undefined);
				}
			}
			if (at - lossCountsFrom < hostLostAfter) return;
			const { hosts } = await backend.capabilities();
			for (const host of hosts) {
				if (host.connected !== false) continue;
				const since = Math.max(host.lastSeenAt ?? lossCountsFrom, lossCountsFrom);
				if (at - since < hostLostAfter) continue;
				await loseHost(host.id, host.lastSeenAt).catch(() => undefined);
			}
		} finally {
			markingLost = false;
		}
	}

	/**
	 * Whether a sandbox goes to `lost` with a lost host: one in a state it may be lost from (`LOSABLE`, so not one being
	 * deleted) and not moving, that its record places on that host; or, with `attempt`, one whose record places it on no
	 * host yet and is still at that attempt (`lifecycle`): a create or fork admitted there whose answer was never seen
	 * (`SandboxBackend.hostSandboxes`), and never a later attempt of it.
	 */
	const losableOn = (hostId: string, sandbox: StoredSandbox, attempt?: number) =>
		LOSABLE.includes(sandbox.state) &&
		// A move or an upgrade under way is settled first (each knows of a copy on another host): a later pass takes it.
		sandbox.moving === undefined &&
		sandbox.upgrading === undefined &&
		// Being made again after an earlier loss (`recreating`): never lost to the host it left, whose copy is fenced. Its
		// create admitted on another host that is lost too is lost to that one, as any create is (LLE-19676).
		sandbox.recreating?.hostId !== hostId &&
		(sandbox.hostId === hostId ||
			(sandbox.hostId === undefined && attempt !== undefined && (sandbox.lifecycle ?? 0) === attempt));

	/**
	 * Whether a placement admitted for `placedFor` (absent: one that names none, such as a fork's) is a sandbox's current
	 * attempt: what `losableOn` takes as its attempt, or undefined when it is an earlier one's.
	 */
	const attemptOf = (sandbox: StoredSandbox, placedFor: number | undefined): number | undefined => {
		const current = sandbox.lifecycle ?? 0;
		return placedFor === undefined || placedFor === current ? current : undefined;
	};

	/**
	 * A lost host's sandboxes lost (`markLostHosts`): those its records place on it, and those its backend placed there
	 * whose records don't name a host yet, at the attempt placed there. Each has its intent written first (`intendLoss`),
	 * under the `lastSeenAt` the host was judged lost by (`seenAt`), then all are fenced at once, only while the host is
	 * still unseen since then, then each is settled as its intent says (`settleLosing`), which fences one alone when the
	 * batch failed. One already being lost to this host (an earlier pass's intent) is settled with the rest, under its own.
	 */
	async function loseHost(hostId: string, seenAt: number | undefined): Promise<void> {
		const candidates = new Map<string, number | undefined>();
		for (const sandbox of await store.sandboxes.list({ hostId }, { state: LOSABLE })) {
			if (losableOn(hostId, sandbox) || sandbox.losing?.hostId === hostId) candidates.set(sandbox.id, undefined);
		}
		for (const placed of (await backend.hostSandboxes?.(hostId)) ?? []) {
			if (candidates.has(placed.sandboxId)) continue;
			const sandbox = await store.sandboxes.get(placed.sandboxId);
			if (sandbox === undefined || sandbox.hostId !== undefined) continue;
			const attempt = attemptOf(sandbox, placed.attempt);
			if (attempt !== undefined && losableOn(hostId, sandbox, attempt)) candidates.set(sandbox.id, attempt);
		}
		const intended: StoredSandbox[] = [];
		for (const [sandboxId, attempt] of candidates) {
			const sandbox = await intendLoss(hostId, sandboxId, attempt, seenAt).catch(() => undefined);
			if (sandbox !== undefined) intended.push(sandbox);
		}
		if (intended.length === 0) return;
		const ours = intended.filter((sandbox) => sandbox.losing?.seenAt === seenAt);
		if (ours.length > 0) {
			await backend
				.fenceHost?.(
					hostId,
					ours.map((sandbox) => sandbox.id),
					seenAt,
				)
				.catch(() => undefined);
		}
		for (const sandbox of intended) await settleLosing(sandbox).catch(() => undefined);
	}

	/**
	 * Writes the intent to lose a sandbox with `hostId` (`StoredSandbox.losing`), under the `lastSeenAt` the host was judged
	 * lost by (`seenAt`), before anything fences it, and answers the record holding it: only where it is `losableOn` that host (at `attempt`, for one whose record names no host) and
	 * no other intent is, as it is when written, so a delete that went `deleting` first is never lost, and a delete after
	 * finds the intent (`deleteSandbox`). One already intended for this host is answered as it is. Undefined otherwise.
	 */
	async function intendLoss(
		hostId: string,
		sandboxId: string,
		attempt: number | undefined,
		seenAt: number | undefined,
	): Promise<StoredSandbox | undefined> {
		let intended: StoredSandbox | undefined;
		await store.sandboxes.update(sandboxId, (current) => {
			intended = undefined;
			if (current.losing !== undefined) {
				if (current.losing.hostId === hostId) intended = current;
				return undefined;
			}
			if (!losableOn(hostId, current, attempt)) return undefined;
			intended = {
				...current,
				losing: {
					hostId,
					...(attempt === undefined ? {} : { attempt }),
					eventId: randomId("evt"),
					// One being made again is lost in the state its first loss found it in, so a further making again comes
					// back as that would have.
					previousState: current.recreating?.previousState ?? current.state,
					at: now(),
					...(seenAt === undefined ? {} : { seenAt }),
				},
			};
			return intended;
		});
		return intended;
	}

	/**
	 * Settles a loss begun (`losing`), the one way for every caller (the pass that began it, a later one, the host's return
	 * or a delete), each step safe to do again or at once: where its placement is fenced on the lost host (now, by this
	 * call, or before), it moves to `lost` under the intent, its `sandbox.lost` event's ID and previous state written with
	 * it (`lostEvent`), and its loss is finished (`finishLoss`). Where nothing fences it (its host seen since the intent's
	 * `seenAt`, so the fence is refused, or its placement no longer there), the intent is dropped and nothing is lost. The
	 * refusal is final: the fence lands only in a write that finds the host unseen since then (`SandboxBackend.fenceHost`),
	 * and one fenced already is answered, so no fence for this intent, another caller's under way included, lands after. A move or an upgrade under
	 * way keeps it, fenced and intended, until settled. Any other failure leaves the intent for a later try.
	 */
	async function settleLosing(sandbox: StoredSandbox): Promise<void> {
		const intent = sandbox.losing;
		if (intent === undefined) return;
		const holds = (fence: HostSandboxRef | undefined) =>
			fence?.sandboxId === sandbox.id &&
			(fence.attempt === undefined || intent.attempt === undefined || fence.attempt === intent.attempt);
		const fencedThere = await backend.fencedOn?.(sandbox.id);
		let fenced = fencedThere?.hostId === intent.hostId && holds(fencedThere);
		if (!fenced) {
			try {
				fenced = ((await backend.fenceHost?.(intent.hostId, [sandbox.id], intent.seenAt)) ?? []).some(holds);
			} catch (error) {
				// Refused, as its host was seen since: back, so not lost.
				if (!(error instanceof KantelError && error.code === "conflict")) throw error;
			}
		}
		if (!fenced) {
			await dropLosing(sandbox.id, intent.eventId);
			return;
		}
		const result = await transition(
			sandbox.id,
			LOSABLE,
			(current) => {
				// One being made again (`recreating`) whose new host is lost too: that making again is over with it.
				const { losing: _, recreating: _recreating, ...rest } = current;
				return withState(rest, "lost", {
					reason: HOST_LOST_REASON,
					ports: [],
					hostId: intent.hostId,
					lostEvent: {
						eventId: intent.eventId,
						previousState: intent.previousState,
						// Its choice as it is lost: made again on another host first (`recreateLost`).
						...(current.onHostLost === "recreate" ? { recreate: true as const } : {}),
					},
				});
			},
			(current) => current.losing?.eventId === intent.eventId && losableOn(intent.hostId, current, intent.attempt),
		).catch((error: unknown) => {
			// Its record gone meanwhile: nothing to lose.
			if (error instanceof KantelError && error.code === "not_found") return undefined;
			throw error;
		});
		if (result === undefined) return;
		if ("moved" in result) {
			await finishLoss(result.moved);
			return;
		}
		const left = result.lost;
		// Not lost under it: settled by another caller, or deferred by a move or upgrade (both keep it); or no longer the
		// copy fenced (a later attempt of a create), when it goes.
		if (left.losing?.eventId === intent.eventId && left.moving === undefined && left.upgrading === undefined) {
			await dropLosing(sandbox.id, intent.eventId);
		}
	}

	/** Drops a loss's intent (`losing`), only while it is still the one with `eventId`. */
	async function dropLosing(sandboxId: string, eventId: string): Promise<void> {
		await store.sandboxes.update(sandboxId, (current) => {
			if (current.losing?.eventId !== eventId) return undefined;
			const { losing: _, ...rest } = current;
			return rest;
		});
	}

	/**
	 * Settles whatever of a sandbox's loss is begun and not finished: its intent (`settleLosing`), then `finishLoss`.
	 * `recreate` false (its delete): one to be made again on another host is recorded lost instead.
	 */
	async function settleLoss(sandbox: StoredSandbox, recreate = true): Promise<void> {
		if (sandbox.losing !== undefined) await settleLosing(sandbox);
		const latest = await store.sandboxes.get(sandbox.id);
		if (latest?.lostEvent !== undefined) await finishLoss(latest, recreate);
	}

	/**
	 * Finishes a sandbox's loss, the one path for all of it, as its record says it is still owed (`lostEvent`): its
	 * `sandbox.lost` event stored under the ID the record keeps (a retry writes over it rather than add another), its
	 * commands ended (its host can't be asked), and its automatic snapshots on the lost host forgotten, with the record's
	 * pointers to them, as the host deletes their bytes with it (`sandbox.delete`). Only then is the marker cleared: a
	 * failure anywhere leaves it, for a later loss pass, the host's return (`reportSandboxLost`) or its delete to finish.
	 * Each step may be done again.
	 */
	async function finishLoss(lost: StoredSandbox, recreate = true): Promise<void> {
		let sandbox = lost;
		let due = sandbox.lostEvent;
		if (due === undefined) return;
		// To be made again on another host: taken on there (`recreateLost`), or, where it can't be, lost saying why.
		if (due.recreate === true && recreate) {
			if (await recreateLost(sandbox, due)) return;
			const latest = await store.sandboxes.get(sandbox.id);
			if (latest?.lostEvent?.eventId !== due.eventId) return;
			sandbox = latest;
			due = latest.lostEvent;
		}
		const reason = due.reason ?? HOST_LOST_REASON;
		await emit(
			"sandbox.lost",
			sandbox.accountId,
			{ sandbox, data: { previousState: due.previousState, reason } },
			due.eventId,
		);
		const withoutStale = await endWithLostHost(sandbox, due.eventId);
		await store.sandboxes.update(sandbox.id, (current) => {
			if (current.lostEvent?.eventId !== due.eventId) return undefined;
			const { lostEvent: _, ...rest } = withoutStale(current);
			return rest;
		});
	}

	/**
	 * What a sandbox's loss (its `lostEvent`, `eventId`) ends, whether its loss stands or it is made again elsewhere: its
	 * commands (its host can't be asked), and its automatic snapshots on the lost host, forgotten with the record's
	 * pointers to them, as the host deletes their bytes with it (`sandbox.delete`). Each step may be done again. Answers
	 * the rule for those pointers, for the write that clears its marker to keep too.
	 *
	 * Its commands are only the lost machine's: those of its memory as `sandbox` (the lost record) has it
	 * (`memoryDropped.generation`) or before. A sandbox made again moves that generation on as it leaves `lost`
	 * (`recreateLost`), so a pass that read the lost record late never ends a command its replacement runs.
	 */
	async function endWithLostHost(
		sandbox: StoredSandbox,
		eventId: string,
	): Promise<(current: StoredSandbox) => StoredSandbox> {
		const generation = sandbox.memoryDropped?.generation ?? 0;
		const listed = (await store.commands.list({ sandboxId: sandbox.id, state: "running" })).filter(
			(command) => (command.memoryGeneration ?? 0) <= generation,
		);
		await killCommandsOf(sandbox.id, {
			listed,
			note: `kantel: killed: the sandbox was lost: ${HOST_LOST_REASON}\n`,
			reconcile: false,
		});
		// Only those on the lost host: one a move left on another keeps its record and its bytes; saved ones stay.
		const doomed = (await store.snapshots.list({ sandboxId: sandbox.id })).filter(
			(snapshot) =>
				snapshot.kind === "automatic" &&
				sandbox.hostId !== undefined &&
				refHost(hostRef(snapshot) ?? "") === sandbox.hostId,
		);
		// One rule for the record's pointers, kept by every write here as the record is then: none names a snapshot doomed
		// here, or one whose record is gone (a retry's, forgotten by the try it follows). They go before the records, and
		// once more with the marker, so no interruption or concurrent change between leaves one behind.
		const doomedIds = new Set(doomed.map((snapshot) => snapshot.id));
		const missing = new Set<string>();
		const stale = (id: string | undefined) => id !== undefined && (doomedIds.has(id) || missing.has(id));
		const withoutStale = (current: StoredSandbox): StoredSandbox => ({
			...current,
			...(stale(current.latestSnapshotId) ? { latestSnapshotId: undefined, latestSnapshotAt: undefined } : {}),
			...(stale(current.pausedSnapshotId) ? { pausedSnapshotId: undefined } : {}),
		});
		await store.sandboxes.update(sandbox.id, (current) =>
			current.lostEvent?.eventId !== eventId || (!stale(current.latestSnapshotId) && !stale(current.pausedSnapshotId))
				? undefined
				: withoutStale(current),
		);
		for (const snapshot of doomed) {
			await forgetSnapshot(snapshot);
			await releaseRef(snapshot);
		}
		const latest = await store.sandboxes.get(sandbox.id);
		for (const id of [latest?.latestSnapshotId, latest?.pausedSnapshotId]) {
			if (id !== undefined && (await store.snapshots.get(id)) === undefined) missing.add(id);
		}
		await store.sandboxes.update(sandbox.id, (current) =>
			current.lostEvent?.eventId !== eventId || (!stale(current.latestSnapshotId) && !stale(current.pausedSnapshotId))
				? undefined
				: withoutStale(current),
		);
		return withoutStale;
	}

	/**
	 * Where a lost sandbox to be made again (`onHostLost` `recreate`) can be made, as things are now: its newest saved
	 * snapshot (ready, of a microVM), the hosts it may go on (connected, in its pool, as its labels and account allow,
	 * never the lost host), and the hosts holding that snapshot (`snapshotCopiesOf`), one of them eligible or one able to
	 * fetch it. Else why not: an isolate, one kept to its host, the private one of a person who has left, one with no saved
	 * snapshot, or no host to take it.
	 */
	async function recreationOf(
		sandbox: StoredSandbox,
		lostHost: string,
	): Promise<
		{ readonly snapshot: StoredSnapshot; readonly eligibleHosts: string[]; readonly copies: SnapshotCopies } | string
	> {
		if (sandbox.type !== "microvm") return NOT_RECREATED.isolate;
		if (sandbox.hostPin !== undefined) return NOT_RECREATED.pinned;
		// Their leaving stops what of theirs runs, which a lost one doesn't.
		if (sandbox.visibility === "private" && !(await ownerRemains(store, sandbox))) return NOT_RECREATED.left;
		const saved = (await store.snapshots.list({ sandboxId: sandbox.id, kind: "saved", state: "ready" }))
			.filter((snapshot) => snapshot.ref !== undefined && (snapshot.sandboxType ?? "microvm") === "microvm")
			.sort((a, b) => b.createdAt - a.createdAt);
		const snapshot = saved[0];
		if (snapshot === undefined) return NOT_RECREATED.snapshot;
		const hosts = await ensureHosts();
		// Shared hosts as its owner may use them (`mayShare`).
		const shared =
			options.sharedHosts === undefined || sandbox.ownerUserId === undefined
				? true
				: await options.sharedHosts(sandbox.ownerUserId);
		const eligibleHosts = requireHostsOrNone(
			hosts.filter((host) => host.id !== lostHost),
			sandbox.accountId,
			"microvm",
			sandbox.hostLabels,
			false,
			shared,
			false,
			await poolOfSandbox(sandbox),
		);
		if (eligibleHosts.length === 0) return NOT_RECREATED.host;
		const copies = await snapshotCopiesOf(snapshot, hosts, sandbox.poolId ?? snapshot.poolId);
		if (!copies.fetch && !copies.holders.some((holder) => eligibleHosts.includes(holder.hostId))) {
			return NOT_RECREATED.copy;
		}
		return { snapshot, eligibleHosts, copies };
	}

	/**
	 * Makes a lost sandbox whose `onHostLost` was `recreate` again (`finishLoss`), under its ID, on another connected host
	 * in its pool, from its newest saved snapshot. Its loss's end (`endWithLostHost`) first; then, where it can be made
	 * (`recreationOf`), it moves from `lost` to `starting`, never placed, its loss's event ID and previous state kept on it
	 * (`recreating`), and its create goes in the background (`recreate`). Answers whether it was taken on so (by this
	 * call or another); where it can't be made, its loss's record says why (`lostEvent.reason`), and it is answered false,
	 * for its loss to be said.
	 */
	async function recreateLost(sandbox: StoredSandbox, due: NonNullable<StoredSandbox["lostEvent"]>): Promise<boolean> {
		const lostHost = sandbox.hostId;
		const { eventId } = due;
		const ours = (current: StoredSandbox) =>
			current.lostEvent?.eventId === eventId && current.lostEvent.recreate === true;
		await endWithLostHost(sandbox, eventId);
		const plan = lostHost === undefined ? NOT_RECREATED.host : await recreationOf(sandbox, lostHost);
		if (typeof plan === "string" || lostHost === undefined) {
			const reason = notRecreated(typeof plan === "string" ? plan : NOT_RECREATED.host);
			await store.sandboxes.update(sandbox.id, (current) => {
				if (!ours(current) || current.lostEvent === undefined) return undefined;
				const { recreate: _, ...lost } = current.lostEvent;
				return { ...current, reason, lostEvent: { ...lost, reason } };
			});
			return false;
		}
		const began = await transition(
			sandbox.id,
			"lost",
			(current) => {
				const { lostEvent: _, ...rest } = current;
				return withState(rest, "starting", {
					// Never placed: it is made as a create from the snapshot, and its settling is a create's (`settleLostCreate`).
					hostId: undefined,
					latestSnapshotId: undefined,
					latestSnapshotAt: undefined,
					pausedSnapshotId: undefined,
					reason: undefined,
					ports: [],
					...(rest.mounts === undefined ? {} : { mounts: pendingMounts(rest.mounts), mountsAt: undefined }),
					// Its egress read afresh for the boot, as a start's is.
					egressRevision: later(rest.egressRevision),
					// A new machine: the lost one's commands are behind it, and ended as such (`endWithLostHost`, `killDroppedOf`),
					// while those its replacement runs carry the new generation, so no late loss pass ends one of them.
					...droppedMemory(rest, `kantel: killed: the sandbox was lost: ${HOST_LOST_REASON}\n`),
					recreating: {
						hostId: lostHost,
						eventId,
						previousState: due.previousState,
						snapshotId: plan.snapshot.id,
						heartbeatAt: now(),
					},
				});
			},
			ours,
		);
		if (!("moved" in began)) return began.lost.recreating?.eventId === eventId;
		keepGoing(recreate(began.moved, plan));
		return true;
	}

	/**
	 * The create of a sandbox being made again (`recreating`, `starting`), from `plan`'s snapshot on one of its hosts, over
	 * the lost host's fence (`SandboxSpec.replacesLost`), as attempt `lifecycle`: its gateway's lease kept fresh
	 * (`recreating.heartbeatAt`) all the while. Running, it is published as any boot is (`boot`), then finished
	 * (`finishRecreate`). A create refused (no room, no copy, its fence changed) puts it back in `lost`, saying why
	 * (`loseRecreation`); one whose outcome isn't known is left `starting`, for the sweep (`settleLostCreate`).
	 */
	async function recreate(
		starting: StoredSandbox,
		plan: Exclude<Awaited<ReturnType<typeof recreationOf>>, string>,
		/** A retry of a quiet gateway's (`retryRecreate`): a `conflict` (its earlier try's create was admitted) leaves it. */
		retry = false,
	): Promise<void> {
		const marker = starting.recreating;
		if (marker === undefined) return;
		const lifecycle = starting.lifecycle ?? 0;
		const still = (current: StoredSandbox) =>
			current.state === "starting" &&
			(current.lifecycle ?? 0) === lifecycle &&
			current.recreating?.eventId === marker.eventId;
		const beat = () =>
			patchSandbox(starting.id, (latest) =>
				still(latest) && latest.recreating !== undefined
					? {
							...latest,
							recreating: { ...latest.recreating, heartbeatAt: Math.max(now(), latest.recreating.heartbeatAt) },
						}
					: undefined,
			).catch(() => undefined);
		const heartbeat = setInterval(() => void beat(), UPGRADE_HEARTBEAT_MS);
		(heartbeat as { unref?: () => void }).unref?.();
		// Its create's answer is published only while no loss of its new host has begun (`losing`): that loss settles it.
		const unlost = (current: StoredSandbox) => still(current) && current.losing === undefined;
		try {
			await track([starting.id], async () => {
				let placement: Placement;
				let egress: Awaited<ReturnType<typeof egressFor>>;
				try {
					const { snapshot, eligibleHosts, copies } = plan;
					if (snapshot.ref === undefined) throw new KantelError("conflict", "The snapshot isn't ready");
					egress = await egressFor(starting.accountId, starting);
					placement = await backend.create({
						sandboxId: starting.id,
						attempt: lifecycle,
						accountId: starting.accountId,
						type: starting.type,
						subdomain: starting.subdomain,
						...sizingOf(starting),
						...(starting.image === undefined ? {} : { image: starting.image }),
						env: starting.env,
						eligibleHosts,
						...pooled(starting.poolId),
						fromSnapshot: snapshot.ref,
						snapshotCopies: copies,
						...backendEgressOf(egress),
						...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
						...(await stickySpecOf(starting)),
						replacesLost: { hostId: marker.hostId },
					});
				} catch (error) {
					// Its host's word on it settles it (`settleLostCreate`).
					if (isCreateOutcomeUnknown(error)) return;
					if (retry && error instanceof KantelError && error.code === "conflict") return;
					await loseRecreation(starting.id, still, notRecreated(`${NOT_RECREATED.failed} (${messageOf(error)})`));
					return;
				}
				const booted = await boot(
					starting.id,
					async () => placement,
					undefined,
					{
						egressRevision: starting.egressRevision,
						...sentSigningOf(egress),
					},
					undefined,
					unlost,
				);
				// Its environments' files now it runs, as a settled create's are; their repositories wait for a start by someone
				// who may clone them.
				if (booted?.state === "running") await provision(booted.id, []).catch(() => undefined);
				if (booted !== undefined) await finishRecreate((await store.sandboxes.get(booted.id)) ?? booted);
			});
		} finally {
			clearInterval(heartbeat);
		}
	}

	/**
	 * The sweep's settling of a sandbox being made again whose gateway went quiet at it: as a create whose answer was lost
	 * first (`settleLostCreate`: its host's word, where its create was admitted), then, once that is done and still
	 * nothing settles it, tried again (`retryRecreate`), unless this gateway is at it. Only one whose create its backend
	 * doesn't hold admitted (`createAdmitted`: never sent, refused, or its placement gone, the lost host's fenced copy
	 * deleted as that host came back). One admitted whose host hasn't said yet keeps its attempt for its host's word
	 * (`settleLostCreate`), never planned again over it.
	 */
	async function retryStaleRecreate(sandboxId: string, at: number): Promise<void> {
		await settleLostCreate(sandboxId);
		const latest = await store.sandboxes.get(sandboxId);
		const marker = latest?.recreating;
		if (latest === undefined || marker === undefined || !unsettledCreate(latest) || pending.has(sandboxId)) return;
		// Its new host being lost (`losing`): that loss settles it, never a retry planned against the host it left.
		if (latest.losing !== undefined) return;
		if (marker.heartbeatAt + UPGRADE_STALE_MS > at) return;
		if ((await backend.createAdmitted?.(sandboxId, latest.lifecycle ?? 0)) === true) return;
		await retryRecreate(latest);
	}

	/**
	 * Tries again the making again of a sandbox whose gateway went quiet at it (`recreating.heartbeatAt`), taken on first
	 * (its lease moved on from the one read), so one gateway does. Its create may never have been sent: it is sent again,
	 * as the same attempt, over the lost host's fence; one whose earlier try was admitted is refused, and its host's word
	 * settles it (`settleLostCreate`). Where it can't be made now, it is lost again, saying why.
	 */
	async function retryRecreate(read: StoredSandbox): Promise<void> {
		const marker = read.recreating;
		if (marker === undefined) return;
		const lifecycle = read.lifecycle ?? 0;
		const still = (current: StoredSandbox) =>
			current.state === "starting" &&
			(current.lifecycle ?? 0) === lifecycle &&
			current.recreating?.eventId === marker.eventId;
		const at = Math.max(now(), marker.heartbeatAt + 1);
		let won = false;
		const claimed = await patchSandbox(read.id, (latest) => {
			won = still(latest) && latest.losing === undefined && latest.recreating?.heartbeatAt === marker.heartbeatAt;
			return won ? { ...latest, recreating: { ...marker, heartbeatAt: at } } : undefined;
		});
		if (!won || claimed?.recreating?.heartbeatAt !== at) return;
		const plan = await recreationOf(claimed, marker.hostId);
		if (typeof plan === "string") {
			await loseRecreation(claimed.id, still, notRecreated(plan));
			return;
		}
		await recreate(claimed, plan, true);
	}

	/**
	 * Puts a sandbox whose making again failed (`recreating`, `starting`, while `still` holds) back in `lost`, with its
	 * loss's event owed (`lostEvent`, the same ID) saying why, then finishes that loss (`finishLoss`).
	 */
	async function loseRecreation(
		sandboxId: string,
		still: (current: StoredSandbox) => boolean,
		reason: string,
	): Promise<void> {
		const result = await transition(
			sandboxId,
			"starting",
			(current) => {
				const { recreating: marker, ...rest } = current;
				if (marker === undefined) return current;
				return withState(rest, "lost", {
					reason,
					ports: [],
					hostId: marker.hostId,
					lostEvent: { eventId: marker.eventId, previousState: marker.previousState, reason },
				});
			},
			// Never over a loss of its new host begun (`losing`), which settles it: lost, made again, or, where its fence
			// didn't land, dropped, for a later retry (`retryStaleRecreate`).
			(current) => still(current) && current.recreating !== undefined && current.losing === undefined,
		);
		if ("moved" in result) await finishLoss(result.moved, false);
	}

	/**
	 * Finishes a sandbox made again on another host, once it is no longer `starting` (it runs, or its new machine ended):
	 * its `sandbox.recreated` event, under its loss's ID (a retry writes over it), naming the snapshot it was made from;
	 * then its marker cleared, in the one write that makes it owe a stop (`stopFor`, `RECREATED_STOP_REASON`) where it
	 * runs and was lost stopped, paused or in error. That stop is the sweep's durable kind (`stopClaimedAt`, handed back
	 * if its gateway goes), begun here at once. Each step may be done again, by any gateway (the loss pass finds one left).
	 */
	async function finishRecreate(sandbox: StoredSandbox): Promise<void> {
		const marker = sandbox.recreating;
		if (marker === undefined || sandbox.state === "starting") return;
		await emit(
			"sandbox.recreated",
			sandbox.accountId,
			{ sandbox, snapshotId: marker.snapshotId, data: { previousState: marker.previousState } },
			marker.eventId,
		);
		const stopAgain = !RECREATED_RUNNING.includes(marker.previousState);
		const finished = await store.sandboxes.update(sandbox.id, (current) => {
			if (current.recreating?.eventId !== marker.eventId || current.state === "starting") return undefined;
			const { recreating: _, ...rest } = current;
			return stopAgain && rest.state === "running" && rest.stopFor === undefined
				? { ...rest, stopFor: RECREATED_STOP_REASON }
				: rest;
		});
		if (finished?.state !== "running" || finished.stopFor !== RECREATED_STOP_REASON) return;
		// Queued behind whatever is at it now (`track`, never awaited here, so a caller inside one doesn't wait on itself).
		const owed = (current: StoredSandbox) => current.stopFor === RECREATED_STOP_REASON;
		const began = await beginStop(finished, false, RECREATED_STOP_REASON, undefined, owed, true).catch(() => undefined);
		if (began !== undefined) keepGoing(began.work);
	}

	/** `ComputeService.reportSandboxLost`. */
	async function reportSandboxLost(hostId: string, sandboxId: string, placedFor?: number): Promise<boolean> {
		// The copy is its record's: on the host the record names, or (one naming no host yet) at the attempt placed here.
		const mine = (sandbox: StoredSandbox) =>
			sandbox.hostId !== undefined ? sandbox.hostId === hostId : attemptOf(sandbox, placedFor) !== undefined;
		for (let tries = 0; tries < 3; tries += 1) {
			const read = await store.sandboxes.get(sandboxId);
			if (read === undefined || read.state === "deleted" || read.state === "deleting") return true;
			if (read.state === "lost" && read.lostEvent === undefined) return true;
			// Made again on another host since it was lost here (`recreating`): this copy is no longer its record's.
			if (read.recreating?.hostId === hostId) return true;
			if (read.state !== "lost") {
				// Another host's record, or a later attempt of a create (the copy is an earlier one's): it goes, unless a move
				// or upgrade under way still needs it.
				if (!mine(read)) return read.moving === undefined && read.upgrading === undefined;
				// Its own, deferred by a move or upgrade: kept, fenced, until that is settled.
				if (read.moving !== undefined || read.upgrading !== undefined) return false;
				// Its intent is there, as every fence has one; one gone meanwhile (dropped by a caller that found its host
				// back) is begun again, so the copy is never deleted while its record is not lost.
				// Under no `seenAt`: its fence is here already, and its host is back, so it never fences anew.
				if (read.losing === undefined && LOSABLE.includes(read.state)) {
					await intendLoss(
						hostId,
						sandboxId,
						read.hostId === undefined ? attemptOf(read, placedFor) : undefined,
						undefined,
					);
				}
			}
			const latest = await store.sandboxes.get(sandboxId);
			if (latest !== undefined) await settleLoss(latest);
		}
		// Not settled yet: the host keeps it, fenced, and its next heartbeat tries again.
		return false;
	}

	/**
	 * `ComputeService.reportExit`: a running sandbox whose host ended its VM is in `error`, saying why, rather than left
	 * `running` until something else touches it. Its run ends (`withState`), its ports go (an exposure ends with its next
	 * boot), and the commands Kantel had running on that machine are ended. Its disk is kept on its host, so a start
	 * boots it from there; a stop or delete works from `error` too.
	 */
	async function reportExit(
		hostId: string,
		sandboxId: string,
		error: string | undefined,
		healthAt?: number,
	): Promise<void> {
		const at = typeof healthAt === "number" && Number.isSafeInteger(healthAt) && healthAt > 0 ? healthAt : undefined;
		const reason = hostExitReason(error);
		// The machine's commands, read while it is still `running`: once it is `error` a start may boot another, whose
		// commands are its own.
		const commands = await store.commands.list({ sandboxId, state: "running" });
		const result = await transition(
			sandboxId,
			"running",
			(current) => withState(current, "error", { reason, ports: [] }),
			// Its host's, and this run's machine: both stamps are that host's clock, and a machine's stamps only move on, so
			// one before the run's machine started is an earlier machine's (a delayed event, or one from before a reconnect).
			// A run whose machine was stamped is on a host that stamps every exit, so a report without one is stale too;
			// only a run booted by a host that names no machine (one from before it did) takes an unstamped report.
			(current) =>
				current.hostId === hostId && (current.machineAt === undefined || (at !== undefined && at >= current.machineAt)),
		).catch((cause: unknown) => {
			if (cause instanceof KantelError && cause.code === "not_found") return undefined;
			throw cause;
		});
		if (result === undefined || !("moved" in result)) return;
		const next = result.moved;
		await emit("sandbox.error", next.accountId, { sandbox: next, data: { previousState: "running", reason } });
		// In the background: each is asked of its host first, which may take a while, and the report (a host's hello) needn't
		// wait for that.
		keepGoing(track([sandboxId], () => killCommandsOf(sandboxId, { listed: commands })));
	}

	/**
	 * Records `error` for work that failed, only while the sandbox is still in `from`, the passing state that work set: a
	 * stale step that lost to another call (a second stop, a delete) never writes `error` over the state that call left.
	 */
	async function fail(
		sandboxId: string,
		error: unknown,
		from: SandboxState,
		still?: (current: StoredSandbox) => boolean,
		/** What else the move to `error` writes, from the sandbox as it is then. */
		also?: (current: StoredSandbox) => Partial<StoredSandbox>,
	): Promise<StoredSandbox | undefined> {
		const reason = messageOf(error);
		const placementReason = placementReasonOf(error);
		const result = await transition(
			sandboxId,
			from,
			(sandbox) =>
				withState(sandbox, "error", {
					...also?.(sandbox),
					reason,
					...(placementReason === undefined ? {} : { placementReason }),
				}),
			still,
		).catch(() => undefined);
		if (result === undefined || !("moved" in result)) return undefined;
		const next = result.moved;
		await emit("sandbox.error", next.accountId, {
			sandbox: next,
			data: { previousState: from, reason, ...(placementReason === undefined ? {} : { placementReason }) },
		});
		return next;
	}

	/**
	 * Puts a running (or paused) sandbox in `stopping` and stops or pauses it in the background; answers once it is
	 * `stopping`, with the work (wrapped, so awaiting the answer doesn't await the work). The move is conditional on the
	 * state `sandbox` was read in: when another call (on any gateway) moved it first, it is `conflict` and nothing is
	 * stopped.
	 */
	/**
	 * Runs the backend destroy, automatic-snapshot cleanup, and `deleting` → `deleted` transition for a sandbox already
	 * moved to `deleting`. On an `unavailable` failure, records `deleteOwed` on the resulting `error` record so the host's
	 * next reconnect (`reportHostConnection`) or the sweep finishes the delete instead of leaving a running VM stranded.
	 */
	async function completeDelete(
		current: StoredSandbox,
		was: SandboxState,
		actor: StoredSandbox["createdBy"],
	): Promise<void> {
		try {
			// A paused one's commands, kept in its memory, go with it, as its guest can't be asked.
			await killCommandsOf(
				current.id,
				was === "paused"
					? { note: pausedMemoryGone("deleted"), reconcile: false }
					: // A lost one's host can't be asked.
						was === "lost"
						? { reconcile: false }
						: {},
			);
			// With the host its record names: a backend whose placement of it went (its host deleted it, and the answer was
			// lost) settles it by that host, rather than leave it in error with nothing to delete.
			// A lost one is deleted on its host by its fence when the host is back (`markLostHosts`): one that host can't
			// be asked about now is deleted all the same.
			await backend
				.destroy(current.id, current.hostId === undefined ? undefined : { hostId: current.hostId })
				.catch((error: unknown) => {
					if (was !== "lost") throw error;
				});
			for (const snapshot of await store.snapshots.list({ sandboxId: current.id })) {
				if (snapshot.kind === "automatic") {
					await forgetSnapshot(snapshot);
					await releaseRef(snapshot);
				} else {
					// As it is now: forgetting an automatic one may have just passed its memory flag on to it.
					await store.snapshots.update(snapshot.id, (latest) => ({ ...latest, sandboxId: undefined }));
				}
			}
			const result = await transition(current.id, "deleting", (latest) =>
				withState(latest, "deleted", {
					ports: [],
					latestSnapshotId: undefined,
					latestSnapshotAt: undefined,
					pausedSnapshotId: undefined,
				}),
			);
			if (!("moved" in result)) return;
			const deleted = result.moved;
			await emit("sandbox.deleted", deleted.accountId, {
				sandbox: deleted,
				data: { previousState: current.deleteOwed?.previousState ?? was, actor },
			});
		} catch (error) {
			await fail(current.id, error, "deleting", undefined, (latest) =>
				error instanceof KantelError && error.code === "unavailable"
					? { deleteOwed: latest.deleteOwed ?? { at: now(), previousState: was, actor } }
					: {},
			);
			throw error;
		}
	}

	/** Whether an owed delete in `error` or an abandoned `deleting` attempt is eligible to be claimed now. */
	function owedDeleteEligible(sandbox: StoredSandbox, at: number): boolean {
		if (
			sandbox.deleteOwed === undefined ||
			sandbox.moving !== undefined ||
			sandbox.losing !== undefined ||
			sandbox.lostEvent !== undefined
		) {
			return false;
		}
		if (sandbox.state === "error") return true;
		if (sandbox.state === "deleting") {
			const claimed = sandbox.deleteOwed.claimedAt;
			return claimed === undefined || at - claimed >= STOP_LEASE_MS;
		}
		return false;
	}

	/** Retries an owed delete once its host is connected again (`reportHostConnection`, `sweep`). */
	async function finishOwedDelete(sandbox: StoredSandbox): Promise<void> {
		const owed = sandbox.deleteOwed;
		const at = now();
		if (owed === undefined || pending.has(sandbox.id) || !owedDeleteEligible(sandbox, at)) return;
		if (
			sandbox.hostId !== undefined &&
			backend.hostConnected !== undefined &&
			!(await backend.hostConnected(sandbox.hostId).catch(() => false))
		) {
			return;
		}
		const claimAt = now();
		const began = await transition(
			sandbox.id,
			["error", "deleting"],
			(latest) =>
				withState(latest, "deleting", {
					deleteOwed: { ...(latest.deleteOwed ?? owed), claimedAt: claimAt },
				}),
			(latest) => owedDeleteEligible(latest, claimAt),
		);
		if (!("moved" in began)) return;
		const deleting = began.moved;
		await track([deleting.id], async () => {
			await completeDelete(deleting, owed.previousState, owed.actor).catch(() => undefined);
		});
	}

	async function beginStop(
		sandbox: StoredSandbox,
		keepMemory: boolean,
		reason: string | undefined,
		actor: Principal | undefined,
		still?: (current: StoredSandbox) => boolean,
		handBack = false,
	): Promise<{ readonly work: Promise<void>; readonly stopping: StoredSandbox }> {
		// The record as the move to stopping found it: what is stopped (its type and machine, for its snapshot) and what a
		// handed-back stop puts back, never the caller's earlier read, which an upgrade may have changed since.
		let was = sandbox;
		// Never while it moves (a running sandbox's first copy being made, on any gateway): its move stops it, and it is
		// stopped once it runs where it went.
		const began = await transition(
			sandbox.id,
			sandbox.state,
			(current) => {
				was = current;
				return withState(current, "stopping", current.stopFor === undefined ? {} : { stopClaimedAt: now() });
			},
			(current) => current.moving === undefined && (still?.(current) ?? true),
		);
		if (!("moved" in began)) {
			if (began.lost.moving !== undefined) throw movingConflict();
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}`);
		}
		const work = track([sandbox.id], async () => {
			// How far it is: `before` its host is asked, while it is `asked`, and once it has `taken` the machine down.
			let at: "before" | "asked" | "taken" = "before";
			// Whether this is still the stop that is being made: not one whose claim lapsed and was taken over (`stopFor`),
			// its sandbox perhaps started again since. Asked before each step that acts, and of each write, whoever began the
			// stop: a gateway held up past its claim touches nothing of what is there now.
			const ours = (current: StoredSandbox) =>
				current.state === "stopping" && (current.lifecycle ?? 0) === (began.moved.lifecycle ?? 0);
			const stillOurs = async () => {
				const current = await store.sandboxes.get(sandbox.id);
				return current !== undefined && ours(current);
			};
			try {
				// Listed before the check, so those ended below are the run's this stops, never a later one's.
				const listed = await store.commands.list({ sandboxId: sandbox.id, state: "running" });
				if (!(await stillOurs())) return;
				// A stop ends its commands' processes. A pause keeps them in its memory, its commands running on (followed by
				// their IDs once it runs again), so they are only brought up to date first: one that ended keeps its end, as
				// its memory, which a later boot may let go, can't be asked once it is paused. A paused sandbox's stop lets
				// that memory go, and its commands with it: they are killed as they are, saying so, as its guest can't be asked.
				if (keepMemory) await reconciledCommands(sandbox.id, listed);
				else if (was.state === "paused") {
					await killCommandsOf(sandbox.id, { listed, note: pausedMemoryGone("stopped"), reconcile: false });
				} else await killCommandsOf(sandbox.id, { listed });
				// A stop someone asked for waits a while for a host that is away, rather than leaving the sandbox in error
				// (#737); a sweep's hands the sandbox back for a later sweep instead (`handBack`).
				if (!(await stillOurs())) return;
				at = "asked";
				const taken = await backend.stop(sandbox.id, { keepMemory, waitForHost: !handBack });
				at = "taken";
				// What it kept: a host that couldn't pause the machine (its Firecracker not answering) stops it cold, and says
				// so (`memory: false`); it is then stopped, not paused, and its commands ended with it.
				const kept = keepMemory && taken.memory !== false;
				// Best effort: its stop records its memory gone (below), so a later read or the sweep kills any not killed now.
				if (keepMemory && !kept) {
					await killCommandsOf(sandbox.id, { listed, note: PAUSE_STOPPED_COLD, reconcile: false }).catch(
						() => undefined,
					);
				}
				const stoppedAt = now();
				const snapshot: StoredSnapshot = {
					id: randomId("snap"),
					accountId: sandbox.accountId,
					kind: "automatic",
					sandboxId: sandbox.id,
					sandboxType: was.type,
					state: "ready",
					trigger: "stop",
					memory: kept,
					...recordedMachine(was),
					sizeBytes: taken.sizeBytes,
					createdAt: stoppedAt,
					expiresAt: stoppedAt + AUTOMATIC_SNAPSHOT_TTL_MS,
					ref: taken.ref,
					...(taken.hostId === undefined ? {} : { hostId: taken.hostId }),
					...(taken.base === undefined ? {} : { base: taken.base }),
					...madeOnOf(taken),
					...pooled(await poolOfTaken(was, taken.ref)),
				};
				await store.snapshots.put(snapshot);
				await holdSnapshot(snapshot);
				const finished = (current: StoredSandbox) =>
					withState(current, kept ? "paused" : "stopped", {
						// A pause its host turned into a cold stop: its memory, and the processes it kept, are gone, recorded
						// with the stop, so that the rule kills any of its commands the kill above couldn't write.
						...(keepMemory && !kept ? droppedMemory(current, PAUSE_STOPPED_COLD) : {}),
						latestSnapshotId: snapshot.id,
						latestSnapshotAt: snapshot.createdAt,
						// Its ports are kept: their exposures outlast the stop (a request is told it is stopped), and its start or
						// resume keeps them as they were, the same URL and token (`BootOptions.ports`).
						pausedSnapshotId: kept ? snapshot.id : undefined,
						// Why Kantel stopped it (its auto-stop time, a rule), for a call refused while it is stopped; until it starts.
						reason,
					});
				const result = await transition(sandbox.id, "stopping", finished, ours);
				if (!("moved" in result)) return;
				const next = result.moved;
				await emit(kept ? "sandbox.paused" : "sandbox.stopped", next.accountId, {
					sandbox: next,
					data: {
						previousState: sandbox.state,
						...(reason === undefined ? {} : { reason }),
						...(actor === undefined ? {} : { actor: actorOf(actor) }),
					},
				});
			} catch (error) {
				// What the host itself refused is an answer; any other failure to ask it (a read of where it is placed, say),
				// isn't.
				const refused = error instanceof KantelError && error.code !== "unavailable";
				const answered = at === "taken" || (at === "asked" && refused);
				// A stop that is owed is the sweep's to make again, whoever began this one: it may have come to be owed since.
				const owed = handBack || (await store.sandboxes.get(sandbox.id).catch(() => undefined))?.stopFor !== undefined;
				if (owed && !answered) {
					// It failed before its host was asked (its commands couldn't be read, say), or the stop wasn't carried out
					// (its host away, its connection lost or replaced on the way, a replica's view of it stale, no answer in
					// time), so the machine may still be running there: it is running again as it was (its stop time and run
					// unchanged), for a later sweep to stop. What the host refused outright (`conflict`, `not_found`, ...) is an
					// error as before. It is decided by the failure, not by whether the host is connected by now, which a
					// reconnection or a stale view could answer either way.
					//
					// One that wasn't running (paused, or in error) isn't said to be: it is left as it is, its claim on it, for
					// the sweep to take up once that lapses, as it does the stop of a gateway that went.
					if (was.state === "paused" || was.state === "error") return;
					await transition(
						sandbox.id,
						"stopping",
						(current) => ({
							...current,
							state: "running",
							runs: was.runs,
							stopsAt: was.stopsAt,
							// The same machine: its guest agent's health (and why) as the stop found it.
							reason: current.health === "unresponsive" ? current.reason : undefined,
						}),
						ours,
					);
					return;
				}
				// Of the record as this is written, too: one that is owed keeps its claim instead, for the sweep, even where it
				// came to be owed only just now or that couldn't be read above.
				await fail(
					sandbox.id,
					error,
					"stopping",
					(current) => ours(current) && (answered || current.stopFor === undefined),
				);
				throw error;
			}
		});
		return { work, stopping: began.moved };
	}

	/** The backend's connected hosts now: the stub's always are. */
	async function connectedHosts(): Promise<Set<string>> {
		const { hosts } = await backend.capabilities();
		return new Set(hosts.filter((host) => host.connected !== false).map((host) => host.id));
	}

	/** The snapshot `from` names in an account: a snapshot's ID, or a saved snapshot's name. */
	async function snapshotFrom(principal: Principal, accountId: string, from: string): Promise<StoredSnapshot> {
		const byId = await store.snapshots.get(from);
		if (byId !== undefined && byId.accountId === accountId && (await canSeeSnapshot(principal, byId))) {
			if (byId.state !== "ready" || byId.ref === undefined)
				throw new KantelError("conflict", "The snapshot isn't ready");
			return byId;
		}
		// Not a refused save of the name still having its bytes deleted (`withdrawSave`).
		const [byName] = (await store.snapshots.list({ accountId, kind: "saved", name: from })).filter(
			(record) => record.state !== "deleting",
		);
		if (byName === undefined || byName.ref === undefined) throw notFound(`snapshot named ${from}`);
		return byName;
	}

	async function canSeeSnapshot(principal: Principal, snapshot: StoredSnapshot): Promise<boolean> {
		const role = await roleIn(store, principal, snapshot.accountId);
		if (role === undefined) return false;
		if (snapshot.kind === "saved" || snapshot.sandboxId === undefined) return true;
		const sandbox = await store.sandboxes.get(snapshot.sandboxId);
		return sandbox === undefined || (await canSee(principal, sandbox, role));
	}

	async function snapshotFor(
		principal: Principal,
		snapshotId: string,
		scope: computeSchema.ApiKeyScope,
	): Promise<StoredSnapshot> {
		const snapshot = await store.snapshots.get(snapshotId);
		// One expiry is deleting is gone to every read.
		if (snapshot === undefined || snapshot.state === "deleting" || !(await canSeeSnapshot(principal, snapshot))) {
			throw notFound("snapshot");
		}
		requireScope(principal, scope, (await roleIn(store, principal, snapshot.accountId)) ?? "member");
		return snapshot;
	}

	/** A ready snapshot's ref naming its host (`hostRef`), for a call to that host. */
	const readyRef = (snapshot: StoredSnapshot): string => {
		const ref = hostRef(snapshot);
		if (snapshot.state !== "ready" || ref === undefined) {
			throw new KantelError("conflict", "The snapshot isn't ready");
		}
		return ref;
	};

	async function apiKeyFor(principal: Principal, apiKeyId: string, scope: computeSchema.ApiKeyScope) {
		const key = await store.apiKeys.get(apiKeyId);
		const role = key === undefined ? undefined : await roleIn(store, principal, key.accountId);
		if (key === undefined || role === undefined) throw notFound("API key");
		requireScope(principal, scope, role);
		return key;
	}

	async function webhookFor(principal: Principal, webhookId: string): Promise<StoredWebhook> {
		const webhook = await store.webhooks.get(webhookId);
		const role = webhook === undefined ? undefined : await roleIn(store, principal, webhook.accountId);
		if (webhook === undefined || role === undefined) throw notFound("webhook");
		requireScope(principal, "account:admin", role);
		return webhook;
	}

	async function hostFor(principal: Principal, hostId: string): Promise<StoredHost> {
		requireScope(principal, "hosts:admin");
		const host = (await ensureHosts()).find((known) => known.id === hostId);
		if (host === undefined) throw notFound("host");
		return host;
	}

	const requireAccountHosts = () => {
		if (options.accountHosts !== true) {
			throw new KantelError("not_supported", "Account hosts are off on this deployment (KANTEL_ACCOUNT_HOSTS)");
		}
	};

	/**
	 * One of an account's own hosts, for a caller in that account with `scope`. A host of an account the caller isn't
	 * in, and a shared host, are `not_found`, so a host's existence isn't given away.
	 */
	async function accountHostFor(
		principal: Principal,
		hostId: string,
		scope: "account:read" | "account:admin",
	): Promise<{ host: StoredHost; acting: Acting }> {
		requireAccountHosts();
		const host = (await ensureHosts()).find((known) => known.id === hostId);
		if (host?.accountId === undefined) throw notFound("host");
		const acting = await accountById(store, principal, host.accountId).catch(() => {
			throw notFound("host");
		});
		requireScope(principal, scope, acting.role);
		return { host, acting };
	}

	/** A join token, shown once, and its command; an account's joins the host to `owner.accountId`. */
	/**
	 * Where hosts reach this control plane: the URL a super-admin set in the console, else the deployment's own
	 * (`publicUrl`, or the address the call came in at).
	 */
	/** The grant keys as the API answers them. */
	function grantKeysView(keys: GrantKeyring): computeSchema.GrantKeys {
		return {
			current: { id: keys.current.id, publicKey: keys.current.publicKey, since: keys.since },
			...(keys.next === undefined
				? {}
				: { next: { id: keys.next.id, publicKey: keys.next.publicKey, from: keys.next.from } }),
			retired: keys.retired.map((key) => ({ id: key.id, publicKey: key.publicKey, until: key.until })),
		};
	}

	async function publicUrlView(request: Request): Promise<computeSchema.PublicUrl> {
		const deploymentUrl = (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, "");
		const set = await store.settings.get("publicUrl");
		const publicUrl = set?.value ?? deploymentUrl;
		return {
			publicUrl,
			source: set === undefined ? "deployment" : "console",
			deploymentUrl,
			loopback: isLoopbackUrl(publicUrl),
		};
	}

	async function mintJoinToken(
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly pool?: string;
			readonly expiresInMinutes?: number;
		},
		request: Request,
		owner?: { readonly accountId: string; readonly createdBy: string },
	): Promise<computeSchema.HostJoinToken> {
		// The pool it joins the host to, by ID: absent, its owner's default when it joins.
		const pool =
			body.pool === undefined ? undefined : await pools.poolIn(owner?.accountId ?? OPERATOR_POOLS, body.pool);
		const token = randomSecret("kth_", 32);
		const expiresAt = now() + (body.expiresInMinutes ?? 60) * 60_000;
		const id = randomId(owner === undefined ? "hjt" : "enr");
		await store.joinTokens.put({
			id,
			tokenHash: await sha256Hex(token),
			name: body.name,
			labels: { ...body.labels },
			expiresAt,
			createdAt: now(),
			...(owner === undefined ? {} : { accountId: owner.accountId, createdBy: owner.createdBy }),
			...(pool === undefined ? {} : { poolId: pool.id }),
		});
		const { publicUrl } = await publicUrlView(request);
		return {
			id,
			token,
			command: (options.hostJoinCommand ?? DEFAULT_HOST_JOIN_COMMAND)
				.replaceAll("{url}", publicUrl)
				.replaceAll("{token}", token),
			expiresAt,
		};
	}

	/**
	 * The host a snapshot's bytes are on: its ref's (`<hostId>/<id>`, a host backend's), else its sandbox's while that
	 * is placed. Undefined when neither says.
	 */
	/**
	 * The pool a snapshot of `sandbox` at `ref` belongs to (`StoredSnapshot.poolId`): its host's, the host the ref names
	 * (else, a backend's opaque ref, the sandbox's host), where Kantel knows it; else the sandbox's pool. Absent only for a
	 * sandbox from before pools on a host with none.
	 */
	async function poolOfTaken(sandbox: StoredSandbox, ref: string | undefined): Promise<string | undefined> {
		const hostId = (ref === undefined ? undefined : refHost(ref)) ?? sandbox.hostId;
		const host = hostId === undefined ? undefined : await store.hosts.get(hostId);
		return host?.poolId ?? sandbox.poolId;
	}

	async function hostOfSnapshot(snapshot: StoredSnapshot): Promise<string | undefined> {
		const named = snapshot.hostId ?? (snapshot.ref === undefined ? undefined : refHost(snapshot.ref));
		if (named !== undefined) return named;
		if (snapshot.sandboxId === undefined) return undefined;
		return (await store.sandboxes.get(snapshot.sandboxId))?.hostId;
	}

	/**
	 * The refs of `hostId` that saved records of `saved` hold, each with its size by `sizeOf`; records of the same ref (a
	 * save that shares its source's) count once. A record being deleted holds nothing.
	 */
	async function savedRefsOn(
		hostId: string,
		saved: readonly StoredSnapshot[],
		sizeOf: (record: StoredSnapshot) => number = (record) => record.sizeBytes ?? 0,
	): Promise<Map<string, number>> {
		const held = new Map<string, number>();
		for (const record of saved) {
			if (record.kind !== "saved" || record.state === "deleting" || record.ref === undefined) continue;
			if ((await hostOfSnapshot(record)) !== hostId) continue;
			held.set(record.ref, Math.max(held.get(record.ref) ?? 0, sizeOf(record)));
		}
		return held;
	}

	/**
	 * `saved` with a full size for each live save on `hostId` recorded before full sizes were (`fullSizeBytes`), whose
	 * `sizeBytes` may count files it shares for another holder only: read from the host now (`snapshotSizes`, as the
	 * refresh reads it) and written back. A host that doesn't measure its snapshots never attributed their sizes, which
	 * stand. A host that can't answer refuses the save, `unavailable`, rather than count less than the saves keep.
	 */
	async function withFullSizes(hostId: string, saved: readonly StoredSnapshot[]): Promise<readonly StoredSnapshot[]> {
		const legacy: StoredSnapshot[] = [];
		for (const record of saved) {
			if (record.fullSizeBytes !== undefined || record.state === "deleting" || record.ref === undefined) continue;
			if ((await hostOfSnapshot(record)) === hostId) legacy.push(record);
		}
		if (legacy.length === 0 || backend.snapshotSizes === undefined) return saved;
		let sizes: ReadonlyMap<string, number> | undefined;
		try {
			sizes = await backend.snapshotSizes(hostId);
		} catch {
			throw new KantelError(
				"unavailable",
				"The host couldn't say how much its saved snapshots take, which its limit on saved snapshots needs. Try again once it's back.",
			);
		}
		if (sizes === undefined) return saved;
		const filled = new Map<string, StoredSnapshot>();
		for (const record of legacy) {
			const fullSizeBytes = record.ref === undefined ? undefined : sizes.get(record.ref);
			if (fullSizeBytes === undefined) continue;
			filled.set(record.id, { ...record, fullSizeBytes });
			await store.snapshots
				.update(record.id, (current) =>
					current.ref === record.ref && current.fullSizeBytes === undefined ? { ...current, fullSizeBytes } : undefined,
				)
				.catch(() => undefined);
		}
		return saved.map((record) => filled.get(record.id) ?? record);
	}

	/** A save's full size, its shared files included, which a host's limit counts it at (`fullSizeBytes`). */
	const fullSize = (record: StoredSnapshot): number => record.fullSizeBytes ?? record.sizeBytes ?? 0;

	/**
	 * A host's disk as the API answers it (`Host.diskUsage`): the snapshots the host measured, split by this plane's
	 * records, as the host can't tell (`BackendDiskUsage`). Saved: what the saved records on it hold of the files the
	 * host counted as snapshots, by its split by snapshot in this very measure (each saved ref's own files, and each
	 * group a saved one holds, once), so files it counted elsewhere first (a stop's memory, a bundle drive, another
	 * filesystem's) are in neither; automatic: the rest. A ref its split doesn't name (an isolate's, whose snapshots are
	 * its sandbox's files) counts nothing. From a backend that doesn't split, the records' sizes, at most the snapshots
	 * in all. For display only: the limit counts by full sizes (`savedBytesOver`).
	 */
	async function diskView(hostId: string, measure: BackendDiskUsage): Promise<computeSchema.HostDiskUsage> {
		const { snapshotsBytes, snapshotOwnBytes, snapshotShared, ...rest } = measure;
		const held = await savedRefsOn(hostId, await store.snapshots.list({ kind: "saved" }));
		let saved = 0;
		if (snapshotOwnBytes !== undefined) {
			for (const ref of held.keys()) saved += snapshotOwnBytes[ref] ?? 0;
			for (const group of snapshotShared ?? []) {
				if (group.refs.some((ref) => held.has(ref))) saved += group.bytes;
			}
		} else {
			// An isolate's snapshots are among its sandbox's files on the host, not its snapshots.
			const microvm = (await store.snapshots.list({ kind: "saved" })).filter(
				(record) => record.sandboxType !== "isolate",
			);
			for (const size of (await savedRefsOn(hostId, microvm)).values()) saved += size;
		}
		saved = Math.min(saved, snapshotsBytes);
		return { ...rest, savedSnapshotsBytes: saved, automaticSnapshotsBytes: snapshotsBytes - saved };
	}

	/**
	 * The `exhausted` error when an account's saved snapshots on a host are past the host's limit
	 * (`Host.savedSnapshotBytesLimit`), or undefined when they aren't or it sets none. Each saved snapshot counts at its
	 * full size (`fullSizeBytes`), the files it shares with others included: copies that share files count apart, so the
	 * total is never less than what they keep, however they share. Records of the same ref (a save that shares its
	 * source's) count once. A save being deleted counts nothing, nor does `replacing`, the save a new one replaces;
	 * others still `creating` count, as they may yet be let through.
	 *
	 * `adding`: a save's own record, stored already (`creating`, `admitSave`). Without one (a live save about to take
	 * its bytes), the limit reached already refuses.
	 */
	async function savedBytesOver(
		accountId: string,
		hostId: string | undefined,
		replacing: StoredSnapshot | undefined,
		adding?: StoredSnapshot,
	): Promise<KantelError | undefined> {
		if (hostId === undefined) return undefined;
		const limit = (await store.hosts.get(hostId))?.savedSnapshotBytesLimit;
		if (limit === undefined) return undefined;
		const records = await withFullSizes(
			hostId,
			(await store.snapshots.list({ accountId, kind: "saved" })).filter(
				(saved) => saved.id !== replacing?.id && saved.id !== adding?.id,
			),
		);
		const held = await savedRefsOn(hostId, records, fullSize);
		let total = 0;
		for (const size of held.values()) total += size;
		const own = adding?.ref === undefined || held.has(adding.ref) ? 0 : fullSize(adding);
		if (adding === undefined ? total < limit : total + own <= limit) return undefined;
		return new KantelError(
			"exhausted",
			`The account may keep ${bytesText(limit)} of saved snapshots on this host, and has ${bytesText(total)}` +
				(own > 0 ? `; this one is ${bytesText(own)}` : "") +
				". Delete saved snapshots you no longer need, and try again.",
		);
	}

	/**
	 * Admits a save's record against its host's limit on saved snapshot bytes (`savedBytesOver`): stored first,
	 * `creating`, so every other save counts it from then on, on any gateway; then the account's total read again with
	 * it in, and the record made `ready` only when that fits. Of two saves at once, the one that reads second counts
	 * both: both may be refused, never both let through. Refused, or failing on the way, the record is taken back
	 * (`withdrawSave`) and the error thrown. One whose gateway died on the way is taken back by the sweep once it is
	 * `SAVE_ADMISSION_LEASE_MS` old; `ready` is written only over `creating` (compare-and-set), so an admission the sweep
	 * took back meanwhile fails, `conflict`, its bytes already released.
	 */
	async function admitSave(snapshot: StoredSnapshot, replacing: StoredSnapshot | undefined): Promise<StoredSnapshot> {
		await store.snapshots.put({ ...snapshot, state: "creating" });
		try {
			const over = await savedBytesOver(snapshot.accountId, await hostOfSnapshot(snapshot), replacing, snapshot);
			if (over !== undefined) throw over;
			const ready = await store.snapshots.update(snapshot.id, (latest) =>
				latest.state === "creating" ? { ...latest, state: "ready" } : undefined,
			);
			if (ready === undefined) {
				throw new KantelError("conflict", "The snapshot was deleted, or given up on, while it was being saved");
			}
			return ready;
		} catch (error) {
			await withdrawSave(snapshot.id).catch(() => undefined);
			throw error;
		}
	}

	/**
	 * Takes back a save's record that wasn't admitted (`admitSave`) as expiry deletes a snapshot: settling, then its
	 * bytes deleted unless another record has their ref (a save that shares its source's), then the record
	 * (`releaseBytes`). A host that can't delete them now leaves it settling, and the sweep (`expireSnapshots`) tries
	 * again, so bytes taken for a refused save are never left on the host unrecorded.
	 */
	async function withdrawSave(snapshotId: string, expiredBy?: number): Promise<void> {
		const settling = await store.snapshots.update(snapshotId, (latest) =>
			latest.state !== "creating" || (expiredBy !== undefined && latest.createdAt + SAVE_ADMISSION_LEASE_MS > expiredBy)
				? undefined
				: {
						...latest,
						state: "deleting",
						retiring: { by: retireOwner, token: randomId("ret"), at: now(), settling: true },
					},
		);
		if (settling !== undefined) await releaseBytes(settling);
	}

	async function changeHost(
		host: StoredHost,
		body: {
			readonly name?: string;
			readonly labels?: { readonly [key: string]: string };
			readonly draining?: boolean;
			readonly pool?: string;
			readonly savedSnapshotBytesLimit?: number | null;
		},
	): Promise<computeSchema.Host> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		// A move to another pool of its owner's (`moveHost`), made on its own.
		if (body.pool !== undefined) {
			if (
				body.name !== undefined ||
				body.labels !== undefined ||
				body.draining !== undefined ||
				body.savedSnapshotBytesLimit !== undefined
			) {
				throw new KantelError("invalid", "Move a host to another pool on its own, with no other change");
			}
			return hostView(await moveHost(host, await pools.poolIn(poolOwnerOf(host), body.pool)));
		}
		// A drain or undrain takes the next place in order here first (an undrain ending the drain here with it, so a move
		// checked under the drain won't land), then is told the registry with it, which takes it only over an older one.
		let epoch: number | undefined;
		if (body.draining !== undefined) {
			const draining = body.draining;
			const ordered = await store.hosts.update(host.id, (current) => {
				if (current.state === "revoked") return undefined;
				const next = (current.drainEpoch ?? 0) + 1;
				if (draining === false && current.state === "draining") {
					const { drainedAt: _drainedAt, ...rest } = current;
					return { ...rest, drainEpoch: next, state: "online" as const };
				}
				return {
					...current,
					drainEpoch: next,
				};
			});
			if (ordered === undefined) throw new KantelError("conflict", "The host is revoked");
			epoch = ordered.drainEpoch;
		}
		await backend.updateHost?.(host.id, {
			...(body.name === undefined ? {} : { name: body.name }),
			...(body.labels === undefined ? {} : { labels: { ...body.labels } }),
			...(body.draining === undefined ? {} : { draining: body.draining, drainEpoch: epoch }),
		});
		// On the record as it is now: a revocation that landed meanwhile stays (and the change is refused).
		let revoked = false;
		const updated = await store.hosts.update(host.id, (current) => {
			revoked = current.state === "revoked";
			if (revoked) return undefined;
			let state = current.state;
			const { savedSnapshotBytesLimit: kept, drainedAt: keptDrainedAt, ...rest } = current;
			let drainedAt = keptDrainedAt;
			// A drain only while it is still the latest: a later undrain stands.
			if (body.draining === true && current.drainEpoch === epoch) {
				if (current.state !== "draining") drainedAt = now();
				state = "draining";
			}
			if (state !== "draining") drainedAt = undefined;
			const limit = body.savedSnapshotBytesLimit === undefined ? kept : (body.savedSnapshotBytesLimit ?? undefined);
			return {
				...rest,
				name: body.name ?? current.name,
				labels: body.labels === undefined ? current.labels : { ...body.labels },
				state,
				...(drainedAt === undefined ? {} : { drainedAt }),
				...(limit === undefined ? {} : { savedSnapshotBytesLimit: limit }),
			};
		});
		if (revoked) throw new KantelError("conflict", "The host is revoked");
		if (updated === undefined) throw new KantelError("not_found", "No such host");
		if (body.draining === false || body.labels !== undefined) await tellRunnersOfHost(host.id);
		return hostView(updated);
	}

	/**
	 * Asks the backend to move a host to the version it should run, and records that it's on its way (`updating`) until
	 * the host connects on it.
	 */
	async function updateHostAgentOf(host: StoredHost): Promise<computeSchema.Host> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		if (backend.updateHostAgent === undefined) {
			throw new KantelError("not_supported", "This deployment's hosts aren't updated from the control plane");
		}
		const { version } = await backend.updateHostAgent(host.id);
		const updating = { version, requestedAt: now() };
		const updated = await store.hosts.update(host.id, (current) => ({ ...current, updating }));
		return hostView(updated ?? { ...host, updating });
	}

	/**
	 * Whether an account takes new records: it exists, and its person's account deletion hasn't closed it
	 * (`StoredAccount.closedAt`). Closing is for good, so what lands in a closed account is always the deletion's to
	 * clear: a write checks before it starts and again once it has written, and undoes itself if the account closed
	 * meanwhile. Of a write and a deletion that overlap, one always sees the other: the deletion's sweep finds what was
	 * written before its close, and anything written after finds the account closed.
	 */
	async function accountOpen(accountId: string): Promise<boolean> {
		const account = await store.accounts.get(accountId);
		return account !== undefined && account.closedAt === undefined;
	}

	/** Whether an account takes new sandboxes, saved snapshots and bundles: open, and its deletion not being decided. */
	async function takesNew(accountId: string, reading = store.accounts.get(accountId)): Promise<boolean> {
		const account = await reading;
		return account !== undefined && account.closedAt === undefined && account.closingAt === undefined;
	}

	const accountClosed = (): KantelError => new KantelError("conflict", "This account is being deleted");

	/**
	 * Visits every record matching `where`, a page at a time where the store can, so a whole history is never in memory
	 * at once. Older each time, whatever a page holds: what is stored newer meanwhile isn't visited.
	 */
	async function forEachPage<T extends { readonly id: string }>(
		collection: Collection<T>,
		where: Partial<T>,
		visit: (record: T) => Promise<void>,
	): Promise<void> {
		if (collection.listNewest !== undefined) {
			let beforeSeq: number | undefined;
			for (;;) {
				const page = await collection.listNewest(where, {
					limit: DELETION_PAGE,
					...(beforeSeq === undefined ? {} : { beforeSeq }),
				});
				for (const record of page.items) await visit(record);
				if (page.nextBeforeSeq === undefined) break;
				beforeSeq = page.nextBeforeSeq;
			}
			return;
		}
		for (const record of await collection.list(where)) await visit(record);
	}

	/**
	 * A sandbox of an account being deleted: its machine destroyed (a boot under way destroys what it makes once it finds
	 * the record gone), then its snapshots, commands and record.
	 */
	async function forgetSandbox(sandbox: StoredSandbox): Promise<void> {
		if (sandbox.state !== "deleted") {
			await killCommandsOf(sandbox.id);
			await backend.destroy(sandbox.id, sandbox.hostId === undefined ? undefined : { hostId: sandbox.hostId });
		}
		await forEachPage(store.snapshots, { sandboxId: sandbox.id }, async (snapshot) => {
			await forgetSnapshot(snapshot);
			await releaseRef(snapshot);
		});
		if (store.deleteCommandsForSandbox !== undefined) {
			while ((await store.deleteCommandsForSandbox(sandbox.id, 200)) === 200) {
				// Bounded SQL batches without loading command stdout/stderr JSON into memory.
			}
		} else {
			for (const command of await store.commands.list({ sandboxId: sandbox.id }))
				await store.commands.delete(command.id);
		}
		if (store.egressWrites !== undefined) await store.egressWrites.deleteForSandbox(sandbox.id);
		else for (const entry of await store.egress.list({ sandboxId: sandbox.id })) await store.egress.delete(entry.id);
		await store.sandboxes.delete(sandbox.id);
	}

	/**
	 * One pass of a person's account deletion (`StoredDeletion`). Every step can be made again, and finds only what is
	 * left, so a pass that fails partway is finished by the next, and the last pass clears whatever writes already under
	 * way when the account closed stored since the first.
	 */
	async function deletionPass(job: StoredDeletion, hold: HoldDeletion): Promise<void> {
		const userId = job.id;
		const principal: PersonPrincipal = {
			kind: "person",
			userId,
			name: job.name,
			superAdmin: false,
			personalAccountId: job.personalAccountId,
			...(job.email === undefined ? {} : { email: job.email }),
		};
		// Retired first, for good: from here nothing more is made for them (`PersonWrites`), so what the accounts below hold
		// is all there will be. Their record stays, with nothing of theirs but their ID, so no sign-in makes them afresh.
		await retireUser(job);
		// Every personal account of theirs: the one the deletion began with, the one a sign-in racing it would make
		// (`personalAccountIdOf`, written before the deletion was recorded, as one written after undid itself), and any other
		// their memberships name.
		const personal = new Set([job.personalAccountId, personalAccountIdOf(userId)]);
		const memberships = await store.members.list({ userId });
		for (const member of memberships) {
			const account = await store.accounts.get(member.accountId);
			if (account === undefined || account.kind === "personal") personal.add(member.accountId);
		}
		// No host joins with a token of theirs before the accounts' hosts are revoked below.
		for (const token of await store.joinTokens.list({ createdBy: userId })) {
			if (token.usedAt === undefined) await store.joinTokens.delete(token.id);
		}
		// Before their accounts are cleared: the last pass counts a live key left there.
		// Every key that acts for them, in any account (one stored after this works nowhere either: `ownerRemains`).
		const keys = await store.apiKeys.list({ ownerUserId: userId });
		for (const key of keys) {
			if (key.revokedAt === undefined) await store.apiKeys.put({ ...key, revokedAt: now() });
		}
		// And every personal access token of theirs.
		const tokens = await store.personalTokens.list({ userId });
		for (const token of tokens) {
			if (token.revokedAt === undefined) await store.personalTokens.put({ ...token, revokedAt: now() });
		}
		for (const accountId of personal) await clearAccount(accountId, job, hold);
		// They leave each organisation as anyone does. An owner too: `recordDeletion` saw that it keeps another.
		for (const member of memberships) {
			if (personal.has(member.accountId)) continue;
			await depart(member, principal, async () => {
				await store.members.delete(member.id);
				return { member };
			});
		}
		// And the answers kept for their retries (`once`), theirs, their keys' and their tokens': some hold what they made.
		await forgetAnswers([
			`user:${userId}:`,
			...keys.map((key) => `key:${key.id}:`),
			...tokens.map((token) => `pat:${token.id}:`),
		]);
		// Signed out and forgotten by sign-in: on every pass, so a session made as the first ran goes in the last.
		await options.deletePerson?.(userId);
	}

	/** Whether an organisation has what only its people may let go: a deletion of it is refused while it does. */
	async function holdsItsPeoples(accountId: string): Promise<boolean> {
		return (
			(await undeleted({ accountId })).length > 0 ||
			(await store.snapshots.list({ accountId, kind: "saved" })).length > 0 ||
			(await store.bundles.list({ accountId })).length > 0
		);
	}

	/** Forgets the answers kept for callers' retries (`once`), by the start of their IDs. */
	async function forgetAnswers(callers: readonly string[]): Promise<void> {
		if (callers.length === 0) return;
		if (store.deleteIdempotencyByPrefix !== undefined) {
			for (const caller of callers) {
				while ((await store.deleteIdempotencyByPrefix(caller, DELETION_PAGE)) >= DELETION_PAGE);
			}
			return;
		}
		for (const kept of await store.idempotency.list()) {
			if (callers.some((caller) => kept.id.startsWith(caller))) await store.idempotency.delete(kept.id);
		}
	}

	/**
	 * One pass of an organisation's deletion (`StoredOrganisationDeletion`), made again as a person's is. Closed first, so
	 * nothing new is stored in it (its first pass decides whether it may be); then everyone out, and its keys with them, so nobody acts in it while the rest goes.
	 */
	async function organisationPass(
		job: StoredOrganisationDeletion,
		hold: HoldDeletion,
		accepted: () => void = () => undefined,
	): Promise<void> {
		const accountId = job.id;
		// Decided once: an organisation that has closed (or gone) is one whose deletion was accepted.
		if (await accountOpen(accountId)) {
			await store.accounts.update(accountId, (account) =>
				account.closedAt === undefined ? { ...account, closingAt: now() } : undefined,
			);
			// Asked once nothing more is made (`takesNew`), so of this and something being made, one sees the other: what was
			// kept before is found here, and what is stored after is undone by its maker. Nothing is closed yet, as that is for
			// good: what is written in a closed account is taken out (`fenceClosedAccounts`), what was there before included.
			if (await holdsItsPeoples(accountId)) {
				await hold();
				await store.accounts.update(accountId, ({ closingAt: _closing, ...account }) => account);
				await store.organisationDeletions.deleteIf(accountId, (current) => current.lease?.token === job.lease?.token);
				throw new KantelError("conflict", ORGANISATION_NOT_EMPTY);
			}
			await hold();
			await closeAccount(accountId);
		}
		accepted();
		for (const invite of await store.invites.list({ accountId })) await store.invites.delete(invite.id);
		for (const member of await store.members.list({ accountId })) await store.members.delete(member.id);
		const keys = await store.apiKeys.list({ accountId });
		for (const key of keys) {
			if (key.revokedAt !== undefined) continue;
			await store.apiKeys.update(key.id, (current) =>
				current.revokedAt === undefined ? { ...current, revokedAt: now() } : undefined,
			);
		}
		await clearAccount(accountId, job, hold);
		await forgetAnswers(keys.map((key) => `key:${key.id}:`));
	}

	/** Retires a person's user record (`StoredUser.retiredAt`), making a retired one should theirs be missing. */
	async function retireUser(job: StoredDeletion): Promise<void> {
		const retired = (current?: StoredUser): StoredUser => ({
			id: job.id,
			name: "",
			superAdmin: false,
			personalAccountId: current?.personalAccountId ?? job.personalAccountId,
			createdAt: current?.createdAt ?? job.startedAt,
			retiredAt: now(),
		});
		for (let attempt = 0; attempt < 5; attempt++) {
			const current = await store.users.get(job.id);
			if (current?.retiredAt !== undefined) return;
			if (current === undefined) {
				if (await store.users.insert(retired())) return;
				continue;
			}
			if (
				(await store.users.update(job.id, (latest) =>
					latest.retiredAt === undefined ? retired(latest) : undefined,
				)) !== undefined
			) {
				return;
			}
		}
		throw new KantelError("unavailable", "The person kept changing while they were retired; the deletion tries again");
	}

	/** Closes an account for good (`accountOpen`). */
	async function closeAccount(accountId: string): Promise<void> {
		await store.accounts.update(accountId, (account) =>
			account.closedAt === undefined ? { ...account, closedAt: now() } : undefined,
		);
	}

	/** Does `forget` to each of an account's records of a kind (`forEachPage`), the deletion's pass kept its gateway's. */
	const forgetEach = <T extends { readonly id: string; readonly accountId: string }>(
		collection: Collection<T>,
		accountId: string,
		hold: HoldDeletion,
		forget: (record: T) => Promise<unknown>,
	): Promise<void> =>
		forEachPage(collection, { accountId } as Partial<T>, async (record) => {
			await forget(record);
			await hold();
		});

	/** Deletes an account's records of a kind that grows without end: in the database alone, where the store can. */
	async function forgetHistory(
		kind: "deliveries" | "events" | "eventOutbox" | "egress",
		accountId: string,
		hold: HoldDeletion,
	): Promise<void> {
		if (store.deleteAccountHistory === undefined) {
			const records: Collection<{ readonly id: string; readonly accountId: string }> = store[kind];
			return forgetEach(records, accountId, hold, ({ id }) => records.delete(id));
		}
		while ((await store.deleteAccountHistory(kind, accountId, DELETION_PAGE)) >= DELETION_PAGE) await hold();
		await hold();
	}

	/**
	 * An account being deleted (a person's own, or an organisation), cleared and removed: closed for good first
	 * (`accountOpen`), then everything it holds. Every step finds only what is left, so it can be made again. The last
	 * pass then checks that nothing is left (`stillOwned`), and is made again while something is.
	 */
	async function clearAccount(accountId: string, job: DeletionJob, hold: HoldDeletion): Promise<void> {
		const { startedAt } = job;
		await closeAccount(accountId);
		for (const token of await store.joinTokens.list({ accountId })) await store.joinTokens.delete(token.id);
		// Sandboxes (their machines destroyed), saved snapshots, bundles (bytes and all).
		await forgetEach(store.sandboxes, accountId, hold, forgetSandbox);
		for (const url of await store.fileUrls.list({ accountId })) await store.fileUrls.delete(url.id);
		await forgetEach(store.snapshots, accountId, hold, async (snapshot) => {
			await forgetSnapshot(snapshot);
			await releaseRef(snapshot);
		});
		for (const bundle of await store.bundles.list({ accountId })) {
			if (mounts === undefined) throw new KantelError("unavailable", "Bundles can't be deleted while mounts are off");
			await mounts.forgetBundle(bundle);
		}
		// Its templates before its hosts: a template cache's bytes go only over its host's connection, which revoking the
		// host ends for good. So the pass waits (fails, to be made again) while an entry on a host of the account's is still
		// being removed, connected now or not, as one away may come back and finish; for `DELETION_HOST_WAIT_MS` from the
		// deletion's start, after which a host that hasn't is revoked all the same.
		await templates.retireAccount(accountId);
		const own = (await ensureHosts()).filter((host) => host.accountId === accountId && host.state !== "revoked");
		if (own.length > 0 && now() - startedAt < DELETION_HOST_WAIT_MS) {
			const ownIds = new Set(own.map((host) => host.id));
			const waiting = (await store.templateSnapshots.list({ accountId })).filter(
				(entry) => entry.hostId !== undefined && ownIds.has(entry.hostId),
			);
			if (waiting.length > 0) {
				throw new KantelError("unavailable", "The account's template caches are still being removed from its hosts");
			}
		}
		// Its hosts: a revoke that can't be made fails the pass, to be made again.
		for (const host of own) await revokeStoredHost(host);
		await hold();
		for (const source of await store.bucketSources.list({ accountId })) await store.bucketSources.delete(source.id);
		for (const invite of await store.invites.list({ accountId })) await store.invites.delete(invite.id);
		for (const webhook of await store.webhooks.list({ accountId })) await store.webhooks.delete(webhook.id);
		await forgetHistory("deliveries", accountId, hold);
		// Its GitHub runners' and sticky disks' records: their sandboxes went with the account's.
		await forgetGithubRunners(accountId);
		await forgetStickyDisks(accountId);
		for (const environment of await store.environments.list({ accountId })) {
			await store.environments.delete(environment.id);
		}
		await forgetHistory("eventOutbox", accountId, hold);
		await forgetHistory("events", accountId, hold);
		await forgetHistory("egress", accountId, hold);
		await store.telemetry.delete(accountId);
		await store.proxies.delete(accountId);
		for (const pool of await store.pools.list({ owner: accountId })) await store.pools.delete(pool.id);
		if (job.clearedAt !== undefined) {
			const left = await stillOwned(accountId);
			if (left.length > 0) throw new KantelError("unavailable", `Still there: ${left.join(", ")}`);
		}
		// The account before its memberships: should what follows fail, a membership left names it, for the next pass.
		await store.accounts.delete(accountId);
		for (const member of await store.members.list({ accountId })) await store.members.delete(member.id);
	}

	/**
	 * The kinds of record a cleared account still has any of. Not those something else sees to the end, which outlive the
	 * account on purpose: a revoked host's or key's record, a deleted sticky disk's tombstone (`sweepStickyDisks`), and a
	 * template snapshot whose bytes are still being deleted (`reconcileAll`).
	 */
	async function stillOwned(accountId: string): Promise<string[]> {
		const owned = async <T extends { readonly id: string; readonly accountId?: string }>(
			collection: Collection<T>,
			counts: (record: T) => boolean = () => true,
		) => (await collection.list({ accountId } as Partial<T>)).some(counts);
		const kinds: Record<string, Promise<boolean>> = {
			sandboxes: owned(store.sandboxes),
			snapshots: owned(store.snapshots),
			bundles: owned(store.bundles),
			hosts: owned(store.hosts, (host) => host.state !== "revoked"),
			"join tokens": owned(store.joinTokens),
			"bucket sources": owned(store.bucketSources),
			"file URLs": owned(store.fileUrls),
			invites: owned(store.invites),
			webhooks: owned(store.webhooks),
			deliveries: owned(store.deliveries),
			"API keys": owned(store.apiKeys, (key) => key.revokedAt === undefined),
			environments: owned(store.environments),
			templates: owned(store.templates),
			"template snapshots": owned(
				store.templateSnapshots,
				(entry) => entry.state !== "deleting" && entry.state !== "discarded",
			),
			"GitHub runners": owned(store.githubRunners),
			"runner jobs": owned(store.githubRunnerJobs),
			runners: owned(store.githubRunnerMachines),
			"sticky disks": owned(store.stickyDisks, (disk) => disk.deletedAt === undefined),
			events: owned(store.events),
			"events to deliver": owned(store.eventOutbox),
			egress: owned(store.egress),
			telemetry: store.telemetry.get(accountId).then((found) => found !== undefined),
			"proxy settings": store.proxies.get(accountId).then((found) => found !== undefined),
			pools: store.pools.list({ owner: accountId }).then((found) => found.length > 0),
		};
		const answers = await Promise.all(Object.values(kinds));
		return Object.keys(kinds).filter((_kind, at) => answers[at] === true);
	}

	/**
	 * The soonest the next pass of a running deletion's, or of a member's removal, can be taken, or undefined with none:
	 * its due time, or, while a pass holds it, when that pass's lease runs out (should it die, the next takes over then).
	 */
	async function nextDeletionDue(): Promise<number | undefined> {
		const [deletions, organisations, departures] = await Promise.all([
			store.deletions.list({ stage: "running" }),
			store.organisationDeletions.list(),
			store.departures.list(),
		]);
		const running: readonly DeletionJob[] = [...deletions, ...organisations];
		const due = [
			...running.map((deletion) => Math.max(deletion.dueAt, deletion.lease?.until ?? 0)),
			...departures.map((departure) => departure.dueAt),
		];
		return due.length === 0 ? undefined : Math.min(...due);
	}

	/** How long a Durable Object alarm waits before retrying work that was already overdue (such as a stop on an offline host). */
	const OVERDUE_SWEEP_RETRY_MS = 60_000;

	/** Reads every sandbox the sweep checks in one indexed query, without parsing full records where the store projects them. */
	const listSweepSandboxes = (): Promise<SweepSandboxSummary[]> =>
		store.listSandboxesForSweep !== undefined
			? store.listSandboxesForSweep()
			: store.sandboxes.list({}, { state: SWEEP_SANDBOX_STATES }).then((items) => items.map(sweepSummaryOf));

	/**
	 * The soonest time `summary` needs a sweep pass (auto-stop, idle stop, stale boot/move/upgrade/stop lease or an owed
	 * delete), one already past put off by `OVERDUE_SWEEP_RETRY_MS`, or undefined when nothing is scheduled for it.
	 */
	function sandboxSweepAt(summary: SweepSandboxSummary, at: number): number | undefined {
		let earliest: number | undefined;
		const consider = (when: number | undefined) => {
			if (when === undefined) return;
			const target = when <= at ? at + OVERDUE_SWEEP_RETRY_MS : when;
			earliest = earliest === undefined ? target : Math.min(earliest, target);
		};
		if (summary.state === "running") {
			if (summary.stopFor !== undefined) consider(at);
			if (summary.stopsAt !== undefined) consider(summary.stopsAt);
			if (summary.idleStopMinutes !== undefined && summary.idleStopMinutes !== null) {
				const stored = lastUse(summary);
				const seen = seenActivity(summary.id);
				const last = seen === undefined ? stored : Math.max(stored ?? seen, seen);
				if (last !== undefined) consider(last + summary.idleStopMinutes * 60_000 + IDLE_STOP_GRACE_MS);
			}
			if (summary.movingHeartbeatAt !== undefined) consider(summary.movingHeartbeatAt + UPGRADE_STALE_MS);
		} else if (summary.state === "starting") {
			if (summary.stopFor !== undefined && summary.stopsAt !== undefined) consider(summary.stopsAt + STOP_LEASE_MS);
			if (summary.recreatingHeartbeatAt !== undefined) consider(summary.recreatingHeartbeatAt + UPGRADE_STALE_MS);
			if (summary.bootingHeartbeatAt !== undefined) consider(summary.bootingHeartbeatAt + UPGRADE_STALE_MS);
			if (summary.movingHeartbeatAt !== undefined) consider(summary.movingHeartbeatAt + UPGRADE_STALE_MS);
			if (summary.upgradingHeartbeatAt !== undefined) consider(summary.upgradingHeartbeatAt + UPGRADE_STALE_MS);
		} else if (summary.state === "stopping") {
			if (summary.stopFor !== undefined && summary.stopClaimedAt !== undefined) {
				consider(summary.stopClaimedAt + STOP_LEASE_MS);
			}
		} else if (summary.state === "error") {
			if (summary.movingHeartbeatAt !== undefined) consider(summary.movingHeartbeatAt + UPGRADE_STALE_MS);
			if (summary.deleteOwedAt !== undefined && !summary.hasLosing && !summary.hasLostEvent) {
				consider(at + OVERDUE_SWEEP_RETRY_MS);
			}
		} else if (summary.state === "deleting") {
			if (summary.deleteOwedAt !== undefined && !summary.hasLosing && !summary.hasLostEvent) {
				consider(
					summary.deleteOwedClaimedAt !== undefined
						? summary.deleteOwedClaimedAt + STOP_LEASE_MS
						: at + OVERDUE_SWEEP_RETRY_MS,
				);
			}
		}
		return earliest;
	}

	/**
	 * Arms the deployment's alarm (`wakeAt`) for a sandbox's soonest sweep deadline, without holding up the caller. Work
	 * already overdue is due after its retry's wait, never at once: a sweep's own failed stop is written back overdue, and
	 * would otherwise have the alarm sweep again straight away, for as long as its host fails.
	 */
	function wakeForSandbox(sandbox: StoredSandbox): void {
		if (options.wakeAt === undefined) return;
		const due = sandboxSweepAt(sweepSummaryOf(sandbox), now());
		if (due !== undefined) void Promise.resolve(options.wakeAt(due)).catch(() => undefined);
	}

	/** Asks the deployment to wake at `at` (`ComputeServiceOptions.wakeAt`), and waits: a failure is the caller's. */
	async function wake(at: number): Promise<void> {
		await options.wakeAt?.(at);
	}

	/** Asks the deployment to wake for the soonest next deletion pass. */
	async function wakeForDeletions(): Promise<void> {
		const at = await nextDeletionDue();
		if (at !== undefined) await wake(at);
	}

	/** What a key made by a call in `acting`'s account keeps of the membership it is made under; none in a personal one. */
	const boundTo = ({ account, membership }: Acting): Pick<StoredApiKey, "membership"> =>
		account.kind === "organisation" && membership !== undefined ? { membership } : {};

	/**
	 * Revokes a person's keys in an organisation whose membership has ended, never one made under the membership they
	 * have now. The membership is read after the keys: a key listed was made under it or an earlier one, so however long
	 * this takes, and whoever joins again meanwhile, what it revokes had ended.
	 */
	async function revokeEndedKeys(accountId: string, userId: string): Promise<void> {
		const keys = await store.apiKeys.list({ accountId, ownerUserId: userId });
		const member = await store.members.get(memberId(accountId, userId));
		const current = member === undefined ? undefined : membershipOf(member);
		for (const key of keys) {
			const ended = key.membership === undefined ? current === undefined : key.membership !== current;
			if (key.revokedAt !== undefined || !ended) continue;
			await store.apiKeys.update(key.id, (latest) =>
				latest.revokedAt === undefined ? { ...latest, revokedAt: now() } : undefined,
			);
		}
	}

	/**
	 * A key, once stored: revoked and refused if its person left its account (or was removed) as it was being made, though
	 * they may be back by now. It works nowhere either way (`ownerRemains`); this says so to whoever asked for it.
	 */
	async function holdKey(key: StoredApiKey): Promise<void> {
		if (await ownerRemains(store, key)) return;
		await store.apiKeys.update(key.id, (current) =>
			current.revokedAt === undefined ? { ...current, revokedAt: now() } : undefined,
		);
		throw new KantelError("forbidden", "You are not a member of that account");
	}

	/**
	 * What follows a membership's end (`StoredDeparture`): the person's keys in the organisation revoked, then their
	 * private sandboxes there stopped. Every step finds only what is left, so it can be made again, by two gateways at
	 * once too. It touches nothing of a member's: the removal may never have got as far as their membership, or they may
	 * have joined again since.
	 */
	async function finishDeparture(departure: StoredDeparture, principal: Principal | undefined): Promise<void> {
		// Their keys first: nothing below keeps them working.
		await revokeEndedKeys(departure.accountId, departure.userId);
		await stopPrivateSandboxesOf(departure.accountId, departure.userId, principal);
		await store.departures.deleteIf(departure.id, (current) => current.startedAt === departure.startedAt);
	}

	/**
	 * Takes someone out of an organisation with `remove`, and does what follows (`finishDeparture`). Written down first,
	 * with a wake for it, so it is finished whatever becomes of this gateway. One that can't be written down fails before
	 * anything changes; one `remove` refuses is taken back, and does nothing to someone who is still a member should that
	 * fail.
	 */
	async function depart(
		{ id, accountId, userId }: StoredMember,
		principal: Principal,
		remove: () => Promise<MemberWritten>,
	): Promise<MemberWritten> {
		const departure: StoredDeparture = {
			id,
			accountId,
			userId,
			startedAt: now(),
			dueAt: now() + DEPARTURE_RETRY_MS,
		};
		await wake(departure.dueAt);
		await store.departures.put(departure);
		const removed = await remove();
		if ("kept" in removed) {
			await store.departures.deleteIf(id, (current) => current.startedAt === departure.startedAt);
			return removed;
		}
		// They are out, and their keys refused, from here: should the rest fail, the sweep carries it on.
		await finishDeparture(departure, principal).catch(() => undefined);
		return removed;
	}

	/** Takes up a member's removal whose gateway stopped before it finished, unless another gateway has. */
	async function carryOnDeparture(id: string): Promise<void> {
		const departure = await store.departures.update(id, (current) =>
			current.dueAt > now() ? undefined : { ...current, dueAt: now() + DEPARTURE_RETRY_MS },
		);
		if (departure !== undefined) await finishDeparture(departure, undefined);
	}

	/**
	 * Stops a person's private sandboxes in an organisation they have left: they stay there, stopped. Each stop is written
	 * down as owed before it begins, so the sweep carries it out should this gateway stop, or its host be away: on the
	 * sandbox (`stopFor`), running or being stopped by someone else, or, for one moving (whose stop and boot are its move's), on its move (`stopAfter`), which
	 * becomes its `stopFor` as it runs again.
	 */
	async function stopPrivateSandboxesOf(
		accountId: string,
		userId: string,
		principal: Principal | undefined,
	): Promise<void> {
		const left = "Its person left the organisation";
		/** Whether they are out: asked after a sandbox is read, so what was read is from before any return of theirs. */
		const out = async () => (await store.members.get(memberId(accountId, userId))) === undefined;
		let unsettled = false;
		for (const listed of await store.sandboxes.list(
			{ accountId, ownerUserId: userId },
			{ state: UNDELETED_SANDBOX_STATES },
		)) {
			let sandbox: StoredSandbox | undefined = listed;
			for (let attempt = 0; sandbox !== undefined; attempt++) {
				const seen: StoredSandbox = sandbox;
				if (seen.visibility !== "private") break;
				if (seen.moving === undefined && seen.state !== "running" && seen.state !== "stopping") {
					// On its way to running: looked at again once it has got there, or failed to.
					if (seen.state === "starting") unsettled = true;
					break;
				}
				if (!(await out())) return;
				// Only while it is as it was read. One that has moved on (a move ended, or they are back and restarted it) is
				// read again, and so is whether they are out.
				let changed = false;
				const due: StoredSandbox | undefined = await patchSandbox(seen.id, (latest) => {
					changed =
						(latest.lifecycle ?? 0) !== (seen.lifecycle ?? 0) ||
						latest.state !== seen.state ||
						latest.visibility !== seen.visibility ||
						latest.moving?.operationId !== seen.moving?.operationId;
					if (changed) return undefined;
					if (latest.moving !== undefined) {
						return latest.moving.stopAfter !== undefined
							? undefined
							: { ...latest, moving: { ...latest.moving, stopAfter: left } };
					}
					if (latest.stopFor !== undefined) return undefined;
					// One being stopped already, by a call whose gateway may go before it is: owed too, from now, so the sweep
					// takes it up once its lease has gone, as it does any stop taken on and not finished.
					return latest.state === "stopping"
						? { ...latest, stopFor: left, stopClaimedAt: latest.stopClaimedAt ?? now() }
						: { ...latest, stopFor: left };
				});
				if (changed) {
					if (attempt >= 4) {
						unsettled = true;
						break;
					}
					sandbox = await store.sandboxes.get(seen.id);
					continue;
				}
				if (due !== undefined && due.moving === undefined && due.state === "running") {
					// Now rather than at the next sweep, which has it from here if this can't be made or doesn't finish.
					const owed = (current: StoredSandbox) =>
						current.stopFor === left && (current.lifecycle ?? 0) === (due.lifecycle ?? 0);
					const began = await beginStop(due, false, left, principal, owed, true).catch(() => undefined);
					if (began !== undefined) keepGoing(began.work);
				}
				break;
			}
		}
		// The removal isn't finished: it is kept, and made again.
		if (unsettled) throw new KantelError("unavailable", "Some of their sandboxes are still starting");
	}

	/** Makes the pass of a person's account deletion that is due. */
	const carryOnDeletion = (userId: string): Promise<void> =>
		carryOn(store.deletions, userId, deletionPass, async (mine) => {
			// Done: kept as the user ID alone, for good, so it is never let in or made afresh again.
			await store.deletions.update(userId, (current) =>
				mine(current)
					? {
							id: current.id,
							stage: "done",
							personalAccountId: current.personalAccountId,
							name: "",
							startedAt: current.startedAt,
							clearedAt: now(),
							dueAt: Number.MAX_SAFE_INTEGER,
							attempts: 0,
						}
					: undefined,
			);
		});

	/** Makes the pass of an organisation's deletion that is due. */
	const carryOnOrganisationDeletion = (accountId: string, accepted?: () => void): Promise<void> =>
		carryOn(
			store.organisationDeletions,
			accountId,
			(job, hold) => organisationPass(job, hold, accepted),
			async (mine) => {
				await store.organisationDeletions.deleteIf(accountId, mine);
			},
		);

	/**
	 * Makes a deletion's pass, if one is due and no other gateway has it: its first, which clears everything, then, once
	 * writes already under way have landed, its last, after which `finish` ends it. One that fails is made again later.
	 */
	async function carryOn<T extends StoredDeletion | StoredOrganisationDeletion>(
		jobs: Collection<T>,
		id: string,
		pass: (job: T, hold: HoldDeletion) => Promise<void>,
		finish: (mine: (current: T) => boolean) => Promise<void>,
	): Promise<void> {
		const token = randomSlug(12);
		// Only a running deletion whose pass is due now, as stored now: a caller holding an older copy can't bring its last
		// pass forward, nor take one another gateway is carrying on.
		const job = await jobs.update(id, (current) =>
			current.stage !== "running" ||
			current.dueAt > now() ||
			(current.lease !== undefined && current.lease.until > now())
				? undefined
				: { ...current, lease: { token, until: now() + DELETION_LEASE_MS } },
		);
		if (job === undefined) return;
		const mine = (current: T) => current.lease?.token === token;
		// A wake for when this lease runs out, before any work: should this pass die, the next takes over then.
		let until = job.lease?.until ?? now() + DELETION_LEASE_MS;
		await wake(until);
		// A long pass keeps its lease, renewed once half of it has gone; one that has lost it stops at its next step, for
		// the gateway that took it over.
		const hold: HoldDeletion = async () => {
			if (until - now() > DELETION_LEASE_MS / 2) return;
			const next = now() + DELETION_LEASE_MS;
			const held = await jobs.update(id, (current) =>
				mine(current) ? { ...current, lease: { token, until: next } } : undefined,
			);
			if (held === undefined) throw new KantelError("unavailable", "Another gateway has taken the deletion over");
			until = next;
			await wake(until);
		};
		const released = ({ lease: _lease, ...current }: T) => current as T;
		try {
			await pass(job, hold);
		} catch (error) {
			const attempts = job.attempts + 1;
			await jobs.update(id, (current) =>
				mine(current)
					? {
							...released(current),
							attempts,
							lastError: messageOf(error),
							dueAt: now() + Math.min(DELETION_RETRY_MS * 2 ** (attempts - 1), DELETION_RETRY_MAX_MS),
						}
					: undefined,
			);
			await wakeForDeletions();
			throw error;
		}
		if (job.clearedAt === undefined) {
			await jobs.update(id, (current) => {
				if (!mine(current)) return undefined;
				const { lastError: _error, ...rest } = released(current);
				return { ...rest, clearedAt: now(), dueAt: now() + DELETION_LAST_PASS_MS, attempts: 0 } as T;
			});
			await wakeForDeletions();
		} else await finish(mine);
	}

	/**
	 * A snapshot, once stored: forgotten, its bytes released as a delete does (`forgetSnapshot`, `releaseRef`), if its
	 * account has closed or gone meanwhile, so a snapshot taken as the account was deleted never outlives it.
	 */
	async function holdSnapshot(snapshot: StoredSnapshot): Promise<void> {
		// A stop's own snapshot is its sandbox's disk, and that sandbox refuses the deletion: only a new save waits on it.
		const { accountId } = snapshot;
		if (await (snapshot.kind === "saved" ? takesNew(accountId) : accountOpen(accountId))) return;
		await forgetSnapshot(snapshot);
		await releaseRef(snapshot);
		throw accountClosed();
	}

	/**
	 * What a call will boot (new sandboxes, or one on its way to running again), once stored and before anything boots:
	 * undone and refused if its account has closed, or whoever asked may no longer act there. Of this and their departure,
	 * one sees the other: `stopPrivateSandboxesOf` finds what was stored before their membership went.
	 */
	async function holdAccount(principal: Principal, accountId: string, undo: () => Promise<unknown>): Promise<void> {
		const reading = store.accounts.get(accountId);
		const [open, role] = await Promise.all([
			takesNew(accountId, reading),
			roleIn(store, principal, accountId, reading),
		]);
		if (open && role !== undefined) return;
		await undo();
		throw open ? new KantelError("forbidden", "You are not a member of that account") : accountClosed();
	}

	/**
	 * `holdAccount` for a sandbox a call moved to `starting` from `was`: put back as it was, but for what else changed on it
	 * since, its machine never asked for anything.
	 */
	const holdStart = (principal: Principal, was: StoredSandbox, starting: StoredSandbox): Promise<void> =>
		holdAccount(principal, starting.accountId, () => {
			const fields = Object.keys({ ...was, ...starting }) as (keyof StoredSandbox)[];
			const written = fields.filter((field) => JSON.stringify(was[field]) !== JSON.stringify(starting[field]));
			const before = Object.fromEntries(written.map((field) => [field, was[field]]));
			return transition(
				starting.id,
				"starting",
				(latest) => ({
					...latest,
					...before,
					lifecycle: (latest.lifecycle ?? 0) + 1,
					egressRevision: latest.egressRevision,
				}),
				(latest) => latest.lifecycle === starting.lifecycle,
			);
		});

	async function revokeStoredHost(host: StoredHost): Promise<computeSchema.Host> {
		if (backend.revokeHost !== undefined) await backend.revokeHost(host.id);
		else if (!(await backend.capabilities()).hosts.some((known) => known.id === host.id)) {
			// Its credential is with a backend that isn't running here now (account hosts, switched off): marked revoked,
			// it would still sign in once that backend is back.
			throw new KantelError("unavailable", HOST_NOT_REVOCABLE);
		}
		const revoked = await store.hosts.update(host.id, (current) => ({ ...current, state: "revoked" }));
		await strandOn(host.id);
		// Its copies of saved snapshots no longer count: each is made again on another host from the one left.
		keepGoing(keepEverySnapshotsCopies());
		return hostView(revoked ?? { ...host, state: "revoked" });
	}

	/**
	 * The sandboxes of a revoked host: it never connects again, so none of them can be reached, run or started there, and
	 * none is claimed to. Each whose record names the host is `error`, saying so, for its owner to delete, which writes it
	 * off; one being deleted is left to its delete. A first create or fork under way there doesn't name its host until
	 * its boot writes `running`: it is found by where its backend placed it (recorded before the host was asked to make
	 * it), and marked (`strandedOn`) rather than moved, because only its boot knows which host it ends up on. Its boot's
	 * one move from `starting` is then `error` if that host is marked (`boot`). A boot that writes `running` before the
	 * scan's write is found here by its host either way.
	 *
	 * A lookup or write that fails fails the revocation, which may be made again to finish, its host revoked already.
	 */
	async function strandOn(hostId: string): Promise<void> {
		const unattributed =
			backend.placedOn === undefined
				? []
				: (await store.sandboxes.list({ state: "starting" })).filter((sandbox) => sandbox.hostId === undefined);
		const placedHere: StoredSandbox[] = [];
		for (const sandbox of unattributed) {
			if ((await backend.placedOn?.(sandbox.id)) === hostId) placedHere.push(sandbox);
		}
		for (const sandbox of [...(await store.sandboxes.list({ hostId }, { state: LISTED_STATES })), ...placedHere]) {
			// From whatever it is when written, not as listed: a boot or stop that lands in between is still caught.
			let previous: SandboxState | undefined;
			await store.sandboxes.update(sandbox.id, (current) => {
				previous = undefined;
				// A move under way stays as it is, for its gateway or the sweep to settle: its outcome (a copy running on
				// another host, perhaps) is known only from its hosts, and settlement allows for its source being revoked.
				if (current.moving !== undefined && (current.state === "starting" || current.state === "running")) {
					// Its source revoked: kept, so a rollback that puts it back there publishes the revocation (`restoreMove`).
					if (current.hostId !== hostId || current.strandedOn?.includes(hostId) === true) return undefined;
					return { ...current, strandedOn: [...(current.strandedOn ?? []), hostId] };
				}
				if (current.hostId === hostId && STRANDABLE.includes(current.state)) {
					previous = current.state;
					return withState(current, "error", { reason: HOST_REVOKED_REASON, ports: [] });
				}
				if (current.hostId === undefined && current.state === "starting") {
					if (current.strandedOn?.includes(hostId) === true) return undefined;
					return { ...current, strandedOn: [...(current.strandedOn ?? []), hostId] };
				}
				// Moved on since (deleted, being deleted, on another host now): left.
				return undefined;
			});
			const stranded = previous === undefined ? undefined : await store.sandboxes.get(sandbox.id);
			if (stranded === undefined || previous === undefined) continue;
			await emit("sandbox.error", stranded.accountId, {
				sandbox: stranded,
				data: { previousState: previous, reason: HOST_REVOKED_REASON },
			});
		}
	}

	/**
	 * Takes the key's claim for `claim` by inserting it. Answers the first call's stored record when it has answered, and
	 * `true` when the claim is now `claim`'s. A key kept for a different request (another `fingerprint`) is `refused`,
	 * whatever its state. A key another call holds is `conflict`: while it works, retry later; once its claim lapsed (its
	 * gateway stalled or died), for good (`CLAIM_LAPSED`). A lapsed claim is never taken over, because its holder may yet
	 * go on and do the work too: whether it took effect is the caller's to check, under a new key.
	 */
	async function claimKey(id: string, claim: string, fingerprint: string): Promise<StoredIdempotency | true> {
		const claimed = { id, createdAt: now(), fingerprint, claim, claimExpiresAt: now() + IDEMPOTENCY_CLAIM_MS };
		// Twice at most: the claim may be released (its call failed) between the insert and the read.
		for (let attempt = 0; attempt < 2; attempt++) {
			if (await store.idempotency.insert(claimed)) return true;
			const found = await store.idempotency.get(id);
			if (found === undefined) continue;
			if (!sameRequest(found, fingerprint)) throw keyReused();
			if (found.body !== undefined) return found;
			if ((found.claimExpiresAt ?? 0) <= now())
				throw new KantelError("conflict", CLAIM_LAPSED, { idempotencyKey: "held" });
			break;
		}
		throw new KantelError(
			"conflict",
			"A call with this Idempotency-Key is still in progress; retry it with the same key once that call has answered",
			{ idempotencyKey: "in_progress" },
		);
	}

	/** The first call's answer again, from its stored record. */
	async function storedAnswer<T>(record: StoredIdempotency): Promise<T> {
		const body = record.body as string;
		if (record.secret === "withheld")
			throw new KantelError("conflict", ANSWER_WITHHELD, { idempotencyKey: "withheld" });
		if (record.secret === "sealed") return JSON.parse(await openAnswer(requireSealer(), record.id, body)) as T;
		return JSON.parse(body) as T;
	}

	/**
	 * Answers an idempotent call's first answer again for the same caller, operation and key, on every gateway. The key is
	 * claimed before the work starts, so only one call does it: a call with the same key while it works waits for it on
	 * this gateway, and is `conflict` on another. The claim is renewed while the work runs and lapses
	 * `IDEMPOTENCY_CLAIM_MS` after the last renewal: a retry of a call whose gateway stalled or died is then `conflict` for
	 * good, never done again under the key, since the stalled call may still finish (`claimKey`). A call refused
	 * before it did anything (`REFUSALS`) releases the key, so a retry does the work; any other failure keeps it, lapsed.
	 *
	 * The key is kept with a fingerprint of the request (its path parameters, query and body), so the same key with a
	 * different request is `refused` rather than answered with another call's answer. An answer that holds a secret
	 * (`secret`), such as a new API key's, is kept sealed with the deployment's secrets key; where there is none it isn't
	 * kept at all, and a retry is `conflict`, saying so, rather than doing the work again.
	 */
	async function once<T>(
		principal: Principal,
		operation: string,
		input: {
			readonly params?: unknown;
			readonly query?: unknown;
			readonly body?: unknown;
			readonly idempotencyKey?: string;
		},
		work: () => Promise<T>,
		options: {
			readonly secret?: true;
			/** Keep no copy of the secret answer, as with no secrets key: for one no retry could sign in to fetch. */
			readonly withhold?: true;
		} = {},
	): Promise<T> {
		const key = input.idempotencyKey;
		if (key === undefined) return work();
		// Each credential its own: a personal token never gets an answer its person, or another of their tokens, was given,
		// which may hold a credential it couldn't make itself (and its default account may differ).
		const caller =
			principal.kind === "key"
				? `key:${principal.keyId}`
				: principal.token !== undefined
					? `pat:${principal.token.id}`
					: `user:${principal.userId}`;
		const id = `${caller}:${operation}:${key}`;
		const fingerprint = await sha256Hex(canonicalJson({ params: input.params, query: input.query, body: input.body }));
		const running = inflight.get(id);
		if (running !== undefined) {
			if (running.fingerprint !== fingerprint) throw keyReused();
			return running.promise as Promise<T>;
		}
		const promise = (async () => {
			const claim = randomId("claim");
			const held = await claimKey(id, claim, fingerprint);
			if (held !== true) return storedAnswer<T>(held);
			const renew = setInterval(() => {
				void store.idempotency
					.update(id, (current) =>
						current.claim === claim && current.body === undefined
							? { ...current, claimExpiresAt: now() + IDEMPOTENCY_CLAIM_MS }
							: undefined,
					)
					.catch(() => undefined);
			}, IDEMPOTENCY_RENEW_MS);
			(renew as { unref?: () => void }).unref?.();
			// Only while the claim is still this call's: one that lapsed (this gateway stalled) and was taken over is the
			// other call's to answer or release, so this one neither deletes nor overwrites what that one keeps.
			const holding = (current: StoredIdempotency) => current.claim === claim && current.body === undefined;
			let answer: T;
			try {
				answer = await work();
			} catch (error) {
				clearInterval(renew);
				// A refusal frees the key, for a retry to do the work. Any other failure may have come after an effect (a write
				// done, a host call sent and never answered): its key stays held, lapsed, so a retry is `CLAIM_LAPSED`.
				if (refusedBeforeEffects(error)) await store.idempotency.deleteIf(id, holding).catch(() => undefined);
				else {
					await store.idempotency
						.update(id, (current) => (holding(current) ? { ...current, claimExpiresAt: 0 } : undefined))
						.catch(() => undefined);
				}
				throw error;
			}
			clearInterval(renew);
			const text = JSON.stringify(answer);
			const kept: Pick<StoredIdempotency, "body" | "secret"> =
				options.secret !== true
					? { body: text }
					: sealer === undefined || options.withhold === true
						? { body: "null", secret: "withheld" }
						: await sealedAnswer(sealer, id, text);
			await store.idempotency.update(id, (current) =>
				holding(current) ? { id, ...kept, fingerprint, createdAt: now() } : undefined,
			);
			return answer;
		})();
		inflight.set(id, { fingerprint, promise });
		try {
			return await promise;
		} finally {
			inflight.delete(id);
		}
	}

	// Usage: what hosts report every tick (`recordUsage`), kept in `sandboxSeries` and `hostSeries` (usage-series.ts).
	// A sandbox's 5-minute means go into its record's `samples`, which its sparkline and `points` are read from.

	/**
	 * Keeps a sandbox's closed 5-minute mean in its record, oldest first, a day of them and hourly means before it
	 * (`keptSamples`). Only a replica that took
	 * some of its readings itself keeps one: one that was only passed them on may have joined part way through. Of two
	 * for the same 5 minutes (the host moved replica within them, and each kept what it had), the one of more readings.
	 */
	async function keepRollup(sandboxId: string, rollup: Rollup): Promise<void> {
		if (!rollup.local) return;
		await patchSandbox(sandboxId, (latest) => {
			const peak = peakWith(latest.peak, rollup);
			const peaked = peak === latest.peak ? undefined : { ...latest, peak };
			// A deleted sandbox keeps no more means, but its last 5 minutes (closed once it stopped reporting) may hold its peak.
			if (latest.state === "deleted") return peaked;
			const sample = sampleOf(rollup);
			const index = latest.samples.findIndex((each) => each.at >= rollup.at);
			if (index === -1) return { ...latest, peak, samples: keptSamples([...latest.samples, sample]) };
			const there = latest.samples[index];
			if (there?.at !== rollup.at) return peaked;
			// The fuller mean is kept, but the highest readings of both: the other may have seen a peak this one didn't.
			const fuller = (there.readings ?? Number.POSITIVE_INFINITY) >= rollup.readings ? there : sample;
			const merged = withHighest(fuller, there, sample);
			if (merged === there) return peaked;
			return { ...latest, peak, samples: latest.samples.map((each, at) => (at === index ? merged : each)) };
		});
	}

	/** `mean` with the higher of `a`'s and `b`'s highest CPU and memory (a mean stands for its own where it has none). */
	function withHighest(mean: StoredSample, a: StoredSample, b: StoredSample): StoredSample {
		const cpuMax = Math.max(a.cpuMax ?? a.cpu, b.cpuMax ?? b.cpu);
		const memoryMbMax = Math.max(a.memoryMbMax ?? a.memoryMb, b.memoryMbMax ?? b.memoryMb);
		if (mean.cpuMax === cpuMax && mean.memoryMbMax === memoryMbMax) return mean;
		return { ...mean, cpuMax, memoryMbMax };
	}

	/**
	 * Keeps the 5-minute means that ended with no point to close them (a sandbox that stopped), once every tick that
	 * could be in them is: the stub's are taken in first (`catchUpUsage`), and nothing is settled past the time they are
	 * in to (`settleTaken`), so a 5 minutes is never closed with its later ticks still to come. The one way to settle, but
	 * for the replay's own once its ticks are in (`replay`).
	 */
	async function settleUsage(): Promise<void> {
		await catchUpUsage();
		// A replay begun meanwhile settles when it ends.
		if (replaying !== undefined) return;
		await settleTaken();
	}

	/**
	 * Settles what the series hold, as of the time the backend's own ticks are in to (`pulledUntil`, for a backend that
	 * makes them; else now), however long taking them in took: a 5 minutes ending after that may have ticks still to
	 * fetch. Only after the stub's ticks are in (`settleUsage`, `replay`).
	 */
	async function settleTaken(): Promise<void> {
		settledAt = now();
		const asOf = backend.usageReports === undefined ? now() : Math.min(now(), pulledUntil);
		hostSeries.settle(asOf);
		for (const { key, rollup } of sandboxSeries.settle(asOf)) await keepRollup(key, rollup).catch(() => undefined);
		for (const [hostId, at] of tickArrivedAt) if (at < now() - RAW_WINDOW_MS) tickArrivedAt.delete(hostId);
		// A host's backlog is minutes long: an hour without a tick, none of what it would send again is still to come.
		for (const hostId of takenSeq.keys()) if (!tickArrivedAt.has(hostId)) takenSeq.delete(hostId);
		for (const hostId of heldUsage.keys()) if (!tickArrivedAt.has(hostId)) heldUsage.delete(hostId);
		sweepUsageClaims();
	}

	/**
	 * Takes a tick from `hostId`: its own readings, and those of its sandboxes it holds. Every reading goes into its
	 * series before anything is written, so a slow write can't let the next tick in ahead of this one; `recordUsage`
	 * takes a host's ticks one at a time. `settle`: close what stopped reporting, now and then (not while replaying the
	 * stub's past ticks, whose later ones would find their 5 minutes already closed). `shared`: it came from the replica
	 * holding the host, which exports it, so this one doesn't (`UsagePoint.shared`). `exports`, instead: asked whether this
	 * replica exports it (`claimUsage`), once nothing else can stop the tick going in. It throws only before any reading
	 * is in (the lookup of the host's sandboxes, or `exports`), so a tick that failed can be taken again whole.
	 */
	async function ingest(
		hostId: string,
		report: ReportedUsage,
		how: {
			readonly known?: ReadonlySet<string>;
			readonly settle?: boolean;
			readonly shared?: boolean;
			readonly exports?: () => Promise<boolean>;
		} = {},
	): Promise<void> {
		const meta = { intervalMs: report.intervalMs };
		// The host's own time, unless its clock runs ahead: a reading stamped in the future would hold back every one after
		// it (a series takes only newer points).
		const received = now();
		const at = report.at - received > MAX_CLOCK_SKEW_MS ? received : report.at;
		// Whether the host is reporting goes by when its ticks arrive, not by its clock.
		tickArrivedAt.set(hostId, received);
		// A host reports only its own sandboxes: one statement for all of them, not one per sandbox. Read before any
		// reading goes in, so a tick it fails for has none in.
		// Their records too, as read for this, for their OOM counts (`takeOOMKills`): no read of its own each tick.
		const records =
			report.sandboxes.length === 0 || how.known !== undefined ? undefined : await sandboxRecordsOn(hostId);
		const held = report.sandboxes.length === 0 ? new Set<string>() : (how.known ?? new Set(records?.keys()));
		const shared = how.exports === undefined ? how.shared === true : !(await how.exports());
		hostSeries.add(
			hostId,
			{
				at,
				cpu: report.host.cpu,
				memUsedBytes: report.host.memUsedBytes,
				diskUsedBytes: report.host.diskUsedBytes,
			},
			{ ...meta, memTotalBytes: report.host.memTotalBytes, diskTotalBytes: report.host.diskTotalBytes },
		);
		if (report.sandboxes.length > 0) {
			const closed: { readonly id: string; readonly rollup: Rollup }[] = [];
			const oomCounts: { readonly id: string; readonly count: number; readonly limit: number }[] = [];
			for (const reading of report.sandboxes) {
				if (!held.has(reading.id)) continue;
				// The last disk size a reading had: one without (a guest that didn't answer in time) keeps it.
				const diskTotal = reading.diskTotalBytes ?? sandboxSeries.meta(reading.id)?.diskTotalBytes;
				// Whether the series takes it (only a point newer than its newest): an older one leaves the OOM count be.
				const before = sandboxSeries.latest(reading.id);
				const inOrder = Number.isFinite(at) && (before === undefined || Math.round(at) > before.at);
				const rollup = sandboxSeries.add(
					reading.id,
					{
						at,
						cpu: reading.cpu,
						memUsedBytes: reading.memUsedBytes,
						...(reading.diskUsedBytes === undefined
							? { diskUsedBytes: 0, noDisk: true }
							: { diskUsedBytes: reading.diskUsedBytes }),
						...(reading.ioPressure === undefined ? {} : { ioPressure: reading.ioPressure }),
						...guestMemoryOf(reading),
						...(shared ? { shared: true } : {}),
					},
					{
						...meta,
						memLimitBytes: reading.memLimitBytes,
						...(diskTotal === undefined ? {} : { diskTotalBytes: diskTotal }),
					},
				);
				if (rollup !== undefined) closed.push({ id: reading.id, rollup });
				// Another replica's tick is that replica's to count. A count its record keeps already, as read for this tick,
				// needs nothing, unless an event for it is still to be stored.
				const count = reading.oomKills;
				const kept = records?.get(reading.id)?.oomKills;
				const due =
					records === undefined ||
					kept === undefined ||
					kept.pending !== undefined ||
					(kept.unreported ?? 0) > 0 ||
					(count !== kept.count && Math.round(at) > kept.at);
				if (inOrder && !shared && count !== undefined && due) {
					oomCounts.push({ id: reading.id, count, limit: reading.memLimitBytes });
				}
			}
			for (const { id, rollup } of closed) await keepRollup(id, rollup).catch(() => undefined);
			for (const each of oomCounts) {
				// Not taken: its record is as it was, so the next reading tries again.
				await takeOOMKills(each.id, each.count, Math.round(at), each.limit).catch(() => undefined);
			}
		}
		// The tick is in: settling that fails is tried again with the next.
		if (how.settle !== false && now() - settledAt >= SETTLE_EVERY_MS) await settleUsage().catch(() => undefined);
	}

	/**
	 * Takes a sandbox's guest's OOM-kill count since boot, read at `at`, against the one its record keeps
	 * (`StoredSandbox.oomKills`), which every gateway shares: so a rise is counted once, whichever gateway the host is on
	 * and however its readings were passed between them. The first count it keeps is a starting point (kills before it are
	 * not new); one lower than kept means the VM booted again since, so all of it is new; a reading no newer than the one
	 * kept is left out.
	 *
	 * One path for every reading, in one write: a newer, different count moves the count on and adds its kills to
	 * `unreported` (a rise, or a reset's whole count), whatever is pending; then, with no event pending, what is
	 * unreported becomes a pending `sandbox.oom_kill`, with its event's ID and all it says. The pending event is then
	 * stored under that ID and cleared, and each later reading stores it again until it is (written over under its ID,
	 * never changed). So no reading's kills are dropped, an event once tried never says anything else on any gateway,
	 * and none is lost to a write that failed.
	 */
	async function takeOOMKills(sandboxId: string, count: number, at: number, memLimitBytes: number): Promise<void> {
		let record: StoredSandbox | undefined;
		let pending: OOMPending | undefined;
		const written = await store.sandboxes.update(sandboxId, (current) => {
			record = current;
			pending = undefined;
			if (current.state === "deleted" || current.state === "deleting") return undefined;
			const kept = current.oomKills;
			if (kept === undefined) return { ...current, oomKills: { count, at } };
			// 1. The reading, if newer and different: the count moves on, and the kills it adds are unreported.
			const moves = at > kept.at && count !== kept.count;
			const added = !moves ? 0 : count < kept.count ? count : count - kept.count;
			let unreported = (kept.unreported ?? 0) + added;
			// 2. With no event pending, what is unreported becomes one, never changed after.
			pending = kept.pending;
			if (pending === undefined && unreported > 0) {
				pending = { eventId: randomId("evt"), kills: unreported, memLimitBytes, at: moves ? at : kept.at };
				unreported = 0;
			}
			if (!moves && pending === kept.pending) return undefined;
			return {
				...current,
				oomKills: {
					count: moves ? count : kept.count,
					at: moves ? at : kept.at,
					...(unreported > 0 ? { unreported } : {}),
					...(pending === undefined ? {} : { pending }),
				},
			};
		});
		const sandbox = written ?? record;
		const due: OOMPending | undefined = pending;
		if (sandbox === undefined || due === undefined) return;
		const memory = due.memLimitBytes > 0 ? ` (${Math.round((due.memLimitBytes / 1024 ** 3) * 10) / 10} GB)` : "";
		const processes = due.kills === 1 ? "a process" : `${due.kills} processes`;
		await emit(
			"sandbox.oom_kill",
			sandbox.accountId,
			{
				sandbox,
				data: {
					oomKills: due.kills,
					reason: `It ran out of memory${memory}, and its kernel killed ${processes}. Give it more memory, or run less at once.`,
				},
			},
			due.eventId,
		);
		// Cleared once stored; kills unreported since stay, for the next reading to make an event of.
		await store.sandboxes.update(sandboxId, (current) => {
			const kept = current.oomKills;
			if (kept?.pending?.eventId !== due.eventId) return undefined;
			const { pending: _, ...rest } = kept;
			return { ...current, oomKills: rest };
		});
	}

	/**
	 * A sandbox's guest's newest memory figures (`GuestMemory`): from the newest point of its series that has any, so a
	 * tick its agent missed doesn't hide them. None without one.
	 */
	function guestMemoryView(sandboxId: string): { memory?: computeSchema.GuestMemory } {
		// Most often the newest point has them: no copy of the series for each sandbox a list shows.
		const newest = sandboxSeries.latest(sandboxId);
		if (newest === undefined) return {};
		const { points } =
			newest.oomKills === undefined && newest.memPressureSome === undefined
				? sandboxSeries.read(sandboxId)
				: { points: [newest] };
		for (let index = points.length - 1; index >= 0; index -= 1) {
			const point = points[index];
			if (point === undefined) continue;
			const { oomKills, memPressureSome, memPressureFull } = point;
			if (oomKills === undefined && memPressureSome === undefined && memPressureFull === undefined) continue;
			return {
				memory: {
					at: point.at,
					...(oomKills === undefined ? {} : { oomKills }),
					...(memPressureSome === undefined ? {} : { pressureSome: memPressureSome }),
					...(memPressureFull === undefined ? {} : { pressureFull: memPressureFull }),
				},
			};
		}
		return {};
	}

	/** A reading's guest memory figures, those it has, for its series. */
	const guestMemoryOf = (reading: ReportedUsage["sandboxes"][number]) => ({
		...(reading.oomKills === undefined ? {} : { oomKills: reading.oomKills }),
		...(reading.memPressureSome === undefined ? {} : { memPressureSome: reading.memPressureSome }),
		...(reading.memPressureFull === undefined ? {} : { memPressureFull: reading.memPressureFull }),
	});

	/** Each host's tick being taken, so the next waits for it (`recordUsage`). */
	const ingesting = new Map<string, Promise<void>>();

	/**
	 * Whether a numbered tick is one already taken: its run's, at or before the newest taken. A series takes only newer
	 * points too, but a tick stamped with this process's clock (its host's ran ahead, `MAX_CLOCK_SKEW_MS`) would get a
	 * new time each time it came, and this doesn't depend on it.
	 */
	const takenAlready = (hostId: string, report: ReportedUsage): boolean => {
		if (report.seq === undefined || report.run === undefined) return false;
		const taken = takenSeq.get(hostId)?.get(report.run);
		return taken !== undefined && report.seq <= taken;
	};

	/** Notes a numbered tick as taken (`takenSeq`), its run as the host's newest. */
	const noteTaken = (hostId: string, report: NumberedUsage): void => {
		const runs = takenSeq.get(hostId) ?? new Map<string, number>();
		const taken = runs.get(report.run);
		if (taken !== undefined && taken >= report.seq) return;
		runs.delete(report.run);
		runs.set(report.run, report.seq);
		for (const run of runs.keys()) if (runs.size > MAX_RUNS_KEPT) runs.delete(run);
		takenSeq.set(hostId, runs);
	};

	/**
	 * Claims a numbered tick from its host for this process to export (`StoredUsageClaim`), and answers whether the claim
	 * is its own: made now, or by this process before (a claim written whose answer was lost, tried again). A claim of
	 * another's means that replica took the tick and exports it.
	 */
	async function claimUsage(hostId: string, report: NumberedUsage): Promise<boolean> {
		const id = usageClaimId(hostId, report.run, report.seq);
		// While the host could still send it again: its backlog is MAX_HELD_USAGE ticks; twice that, and an hour at least.
		const keepUntil = now() + Math.max(HOUR_MS, 2 * MAX_HELD_USAGE * report.intervalMs);
		const claim: StoredUsageClaim = { id, hostId, owner: usageOwner, keepUntil };
		for (let attempt = 0; attempt < 2; attempt += 1) {
			if (await store.usageClaims.insert(claim)) return true;
			const current = await store.usageClaims.get(id);
			// None any more (removed between the two, long past): claim it afresh.
			if (current !== undefined) return current.owner === usageOwner;
		}
		return false;
	}

	/**
	 * Prunes egress entries belonging to deleted or missing sandboxes once past `DELETED_EGRESS_RETENTION_MS`, walking
	 * by `seq` in bounded batches so historical backlogs drain smoothly without blocking the DO event loop.
	 */
	function sweepDeletedEgress(): void {
		const egressWrites = store.egressWrites;
		if (egressWrites === undefined || pruningEgress) return;
		if (egressPruneSeq === 0 && now() - egressPrunedAt < HOUR_MS) return;
		pruningEgress = true;
		keepGoing(
			(async () => {
				try {
					const before = now() - DELETED_EGRESS_RETENTION_MS;
					for (let step = 0; step < EGRESS_PRUNE_BATCHES_PER_SWEEP && !closing; step += 1) {
						const result = await egressWrites.pruneDeleted(egressPruneSeq, before, EGRESS_PRUNE_BATCH);
						if (result.done) {
							egressPruneSeq = 0;
							egressPrunedAt = now();
							return;
						}
						egressPruneSeq = result.nextAfterSeq;
						if (step + 1 < EGRESS_PRUNE_BATCHES_PER_SWEEP) {
							await pauseUnlessClosed(EGRESS_PRUNE_PAUSE_MS);
						}
					}
				} catch {
					// Retried on the next sweep.
				} finally {
					pruningEgress = false;
				}
			})(),
		);
	}

	/**
	 * Removes the claims to ticks no host can send again, at most once an hour (`settleTaken`): in the background, so no
	 * tick and no export waits for it, a batch at a time, and stopped by `close`.
	 */
	function sweepUsageClaims(): void {
		if (now() - claimsSweptAt < HOUR_MS) return;
		claimsSweptAt = now();
		keepGoing(
			(async () => {
				if (store.pruneUsageClaims !== undefined) {
					while (!closing) {
						const removed = await store.pruneUsageClaims(now(), CLAIM_SWEEP_BATCH).catch(() => 0);
						if (removed < CLAIM_SWEEP_BATCH) break;
						await new Promise((resolve) => setTimeout(resolve, CLAIM_SWEEP_PAUSE_MS));
					}
					return;
				}
				const expired = (await store.usageClaims.list()).filter((claim) => claim.keepUntil < now());
				for (let from = 0; from < expired.length && !closing; from += CLAIM_SWEEP_BATCH) {
					const batch = expired.slice(from, from + CLAIM_SWEEP_BATCH);
					await Promise.all(batch.map((claim) => store.usageClaims.delete(claim.id).catch(() => false)));
					// Room for the ticks' own statements between batches.
					await new Promise((resolve) => setTimeout(resolve, CLAIM_SWEEP_PAUSE_MS));
				}
			})(),
		);
	}

	/**
	 * Takes a numbered tick unless it is taken already: exported here only if this process claims it (`claimUsage`),
	 * which it does once nothing else can stop the tick going in, so a claim made is a tick in.
	 */
	async function takeNumbered(hostId: string, entry: HeldUsage): Promise<void> {
		if (takenAlready(hostId, entry.report)) return;
		const exports = async () => {
			entry.exported ??= await claimUsage(hostId, entry.report);
			return entry.exported;
		};
		await ingest(hostId, entry.report, entry.shared ? { shared: true } : { exports });
		noteTaken(hostId, entry.report);
	}

	/** Takes the host's held ticks, oldest first; one that fails again stays, with every one after it. */
	async function takeHeld(hostId: string): Promise<void> {
		const held = heldUsage.get(hostId);
		while (held !== undefined && held.length > 0) {
			const [next] = held;
			if (next !== undefined) await takeNumbered(hostId, next);
			held.shift();
		}
		heldUsage.delete(hostId);
	}

	/** Holds a numbered tick that couldn't be taken, behind those held already, at most MAX_HELD_USAGE of them. */
	function hold(hostId: string, entry: HeldUsage): void {
		const held = heldUsage.get(hostId) ?? [];
		const { run, seq } = entry.report;
		if (held.some((each) => each.report.run === run && each.report.seq === seq)) return;
		held.push(entry);
		if (held.length > MAX_HELD_USAGE) held.splice(0, held.length - MAX_HELD_USAGE);
		heldUsage.set(hostId, held);
	}

	/**
	 * Takes a host's tick after the one before it from the same host. A numbered tick taken already isn't taken again,
	 * and one that can't be taken (the store failing) is held, with every numbered tick after it, until they can be, in
	 * order: so a tick's promise resolves only once it and every numbered tick before it from the host are in, which is
	 * what makes the hub's cumulative `usage.ack` true, and no later point gets into a series ahead of a held one (which
	 * the series would then refuse as older). The held ones are tried again before each tick and each export.
	 */
	function ingestInTurn(hostId: string, report: ReportedUsage, shared: boolean): Promise<void> {
		return inTurn(hostId, async () => {
			if (report.seq === undefined || report.run === undefined) {
				await ingest(hostId, report, { shared });
				return;
			}
			const entry: HeldUsage = { report: { ...report, seq: report.seq, run: report.run }, shared };
			try {
				await takeHeld(hostId);
				await takeNumbered(hostId, entry);
			} catch (error) {
				hold(hostId, entry);
				throw error;
			}
		});
	}

	/** Tries every host's held ticks again, each in its host's turn (before an export). */
	async function retryHeldUsage(): Promise<void> {
		await Promise.all(
			[...heldUsage.keys()].map((hostId) => inTurn(hostId, () => takeHeld(hostId)).catch(() => undefined)),
		);
	}

	/** Runs `work` after the host's tick before it, and before its next. */
	function inTurn(hostId: string, work: () => Promise<void>): Promise<void> {
		const before = ingesting.get(hostId) ?? Promise.resolve();
		const turn = before.then(work);
		const settled = turn.catch(() => undefined);
		ingesting.set(hostId, settled);
		void settled.then(() => {
			if (ingesting.get(hostId) === settled) ingesting.delete(hostId);
		});
		return turn;
	}

	/**
	 * Brings in the ticks a backend makes itself (the stub's), since the last time: at most once per tick's interval,
	 * on reads, so its graphs move with no timer running.
	 */
	async function catchUpUsage(): Promise<boolean> {
		const reportsOf = backend.usageReports;
		if (reportsOf === undefined) return false;
		// One at a time: a caller while one is under way waits for it, so none reads (or settles) half a replay.
		if (replaying !== undefined) {
			await replaying;
			return true;
		}
		const until = now();
		if (until - pulledUntil < USAGE_INTERVAL_MS) return false;
		const since = pulledUntil;
		pulledUntil = until;
		const run = replay(() => reportsOf(since, until)).finally(() => {
			if (replaying === run) replaying = undefined;
		});
		replaying = run;
		await run;
		return true;
	}

	/** Takes the stub's past ticks in order, then settles what they left closed. */
	async function replay(reportsOf: () => Promise<readonly BackendUsageReport[]>): Promise<void> {
		const reports = await reportsOf().catch(() => []);
		const held = new Map<string, ReadonlySet<string>>();
		for (const report of reports) {
			let known: ReadonlySet<string> | undefined;
			if (report.sandboxes.length > 0) {
				known = held.get(report.hostId);
				if (known === undefined) {
					known = await sandboxesOn(report.hostId).catch(() => new Set<string>());
					held.set(report.hostId, known);
				}
			}
			await ingest(report.hostId, report, { ...(known === undefined ? {} : { known }), settle: false }).catch(
				() => undefined,
			);
		}
		// Once every past tick is in: only now can a 5 minutes be closed for want of more.
		if (reports.length > 0 && now() - settledAt >= SETTLE_EVERY_MS) await settleTaken();
	}

	/**
	 * The sandboxes placed on a host and not deleted, by ID: read every tick, so only in the states wanted, never the
	 * host's deleted sandboxes, of which a GitHub runner pool's host has thousands.
	 */
	async function sandboxRecordsOn(hostId: string): Promise<ReadonlyMap<string, StoredSandbox>> {
		return new Map(
			(await store.sandboxes.list({ hostId }, { state: PLACED_STATES }))
				.filter((sandbox) => sandbox.state !== "deleted" && sandbox.state !== "deleting")
				.map((sandbox) => [sandbox.id, sandbox]),
		);
	}

	/** The sandboxes placed on a host and not deleted, read as `sandboxRecordsOn` reads them. */
	async function sandboxesOn(hostId: string): Promise<ReadonlySet<string>> {
		return new Set(
			(await store.sandboxes.list({ hostId }, { state: PLACED_STATES }))
				.filter((sandbox) => sandbox.state !== "deleted" && sandbox.state !== "deleting")
				.map((sandbox) => sandbox.id),
		);
	}

	/** Whether a sandbox's host sends its readings: then none is read by running a command in the sandbox. */
	const hostReports = (hostId: string | undefined) => {
		const arrived = hostId === undefined ? undefined : tickArrivedAt.get(hostId);
		if (hostId === undefined || arrived === undefined) return false;
		const intervalMs = hostSeries.meta(hostId)?.intervalMs ?? USAGE_INTERVAL_MS;
		return now() - arrived <= Math.max(3 * intervalMs, REPORTING_WITHIN_MS);
	};

	/**
	 * The hosts the backend names, read once however many sandboxes ask (`readUsage`); `undefined` when they can't be read.
	 */
	function hostsOnce(): () => Promise<readonly BackendHost[] | undefined> {
		let hosts: Promise<readonly BackendHost[] | undefined> | undefined;
		return () => {
			hosts ??= backend.capabilities().then(
				(capabilities) => capabilities.hosts,
				() => undefined,
			);
			return hosts;
		};
	}

	/**
	 * The fallback for a host that doesn't send its readings (an older kantel-host): one reading by running a command in
	 * the sandbox, at most once per `minGapMs`, added to its series as a host's tick would be. Never for a host that says
	 * it sends them (`usage`), even while its ticks are late: they wait on the host while it can't reach the control plane
	 * and come when it can, and a reading here, stamped later than they are, would keep them out of the series (it takes
	 * only newer points). Nor when the hosts can't be read: the host may well be one that sends them. Answers whether it
	 * closed a 5-minute mean, which is written in the sandbox's record.
	 */
	async function readUsage(
		sandbox: StoredSandbox,
		minGapMs: number,
		hosts: () => Promise<readonly BackendHost[] | undefined> = hostsOnce(),
	): Promise<boolean> {
		if (sandbox.state !== "running" || hostReports(sandbox.hostId)) return false;
		const at = now();
		if (at - (fallbackReadAt.get(sandbox.id) ?? Number.NEGATIVE_INFINITY) < minGapMs) return false;
		fallbackReadAt.set(sandbox.id, at);
		const known = await hosts();
		if (known === undefined) return false;
		const host = known.find((each) => each.id === sandbox.hostId);
		if (host?.features?.includes(USAGE_FEATURE) === true) return false;
		const reading = await backend.usage(sandbox.id).catch(() => undefined);
		if (reading === undefined) return false;
		const limit = sandbox.resources?.memoryMb === undefined ? {} : { memLimitBytes: sandbox.resources.memoryMb * MIB };
		const closed = sandboxSeries.add(
			sandbox.id,
			{ at, cpu: reading.cpu, memUsedBytes: reading.memoryBytes, diskUsedBytes: 0, noDisk: true },
			{ intervalMs: FALLBACK_INTERVAL_MS, ...limit },
		);
		if (closed !== undefined) await keepRollup(sandbox.id, closed);
		return closed !== undefined;
	}

	/**
	 * A sandbox's sparklines: its kept 5-minute means and the one under way, the newest `SPARKLINE_POINTS`.
	 */
	function sparklines(sandbox: StoredSandbox): { recentCpu: number[]; recentMemory: number[] } {
		const recent = withPartial(sandbox).slice(-SPARKLINE_POINTS);
		return {
			recentCpu: recent.map((sample) => sample.cpu),
			recentMemory: recent.map((sample) => Math.round(sample.memoryMb * MIB)),
		};
	}

	/** A sandbox's kept 5-minute means, and the one under way in this process's memory, if any. */
	function withPartial(sandbox: StoredSandbox): readonly StoredSample[] {
		const partial = sandbox.state === "deleted" ? undefined : sandboxSeries.partial(sandbox.id);
		const last = sandbox.samples[sandbox.samples.length - 1];
		if (partial === undefined || (last !== undefined && partial.at <= last.at)) return sandbox.samples;
		return [...sandbox.samples, sampleOf(partial)];
	}

	/** A sandbox's readings after `since` as they came, and what they are out of: its memory and its disk. */
	function readingsView(
		sandbox: StoredSandbox,
		since: number | undefined,
	): Pick<computeSchema.SandboxReadings, "memLimitBytes" | "diskTotalBytes" | "series"> {
		const { meta, points } = sandboxSeries.read(sandbox.id, since);
		const { memoryMb, diskGb } = sandbox.resources ?? {};
		const memLimit = meta?.memLimitBytes ?? (memoryMb === undefined ? undefined : memoryMb * MIB);
		// The disk's size as its guest last counted it; else, where it has disk figures kept from before this process
		// started, its size's.
		const diskTotal =
			meta?.diskTotalBytes ??
			(diskGb !== undefined && withPartial(sandbox).some((sample) => sample.diskMb !== undefined)
				? diskGb * 1024 * MIB
				: undefined);
		return {
			...(memLimit === undefined ? {} : { memLimitBytes: Math.round(memLimit) }),
			...(diskTotal === undefined ? {} : { diskTotalBytes: diskTotal }),
			series: {
				intervalMs: meta?.intervalMs ?? (hostReports(sandbox.hostId) ? USAGE_INTERVAL_MS : FALLBACK_INTERVAL_MS),
				points: points.map((point) => ({
					at: point.at,
					cpu: point.cpu,
					memUsedBytes: point.memUsedBytes,
					...(point.noDisk === true ? {} : { diskUsedBytes: point.diskUsedBytes }),
					...(point.ioPressure === undefined ? {} : { ioPressure: point.ioPressure }),
					...(point.oomKills === undefined ? {} : { oomKills: point.oomKills }),
					...(point.memPressureSome === undefined ? {} : { memPressureSome: point.memPressureSome }),
					...(point.memPressureFull === undefined ? {} : { memPressureFull: point.memPressureFull }),
				})),
			},
		};
	}

	/** `read` of each ID and its time, leaving out those the caller may not see and those that are gone. */
	async function eachSeen<T>(
		since: { readonly [id: string]: number },
		read: (id: string, since: number) => Promise<T>,
	): Promise<T[]> {
		const items = await Promise.all(
			Object.entries(since).map(([id, after]) =>
				read(id, after).catch((error: unknown) => {
					if (error instanceof KantelError && UNSEEN.has(error.code)) return undefined;
					throw error;
				}),
			),
		);
		return items.filter((item) => item !== undefined);
	}

	/** A sandbox's peak with a 5-minute mean's highest readings in it: `peak` itself where they are no higher. */
	function peakWith(peak: StoredPeak | undefined, rollup: Rollup): StoredPeak | undefined {
		const memory = peak === undefined || rollup.memMaxBytes > peak.memoryBytes;
		const cpu = peak === undefined || rollup.cpuMax > peak.cpu;
		if (!memory && !cpu) return peak;
		return {
			memoryBytes: memory ? rollup.memMaxBytes : peak.memoryBytes,
			memoryAt: memory ? rollup.memMaxAt : peak.memoryAt,
			cpu: cpu ? rollup.cpuMax : peak.cpu,
		};
	}

	/** A sandbox's peak, with the 5-minute mean under way in this process's memory, if any. */
	function peakOf(sandbox: StoredSandbox): StoredPeak | undefined {
		// A deleted one's too: its last 5 minutes are still settled into its record (`keepRollup`).
		const partial = sandboxSeries.partial(sandbox.id);
		return partial === undefined ? sandbox.peak : peakWith(sandbox.peak, partial);
	}

	/** A peak as the API answers it, in `Sandbox.usage` and `SandboxUsage`. */
	function peakView(peak: StoredPeak | undefined): {
		peakMemoryBytes?: number;
		peakMemoryAt?: number;
		peakCpu?: number;
	} {
		if (peak === undefined) return {};
		return {
			peakMemoryBytes: Math.round(peak.memoryBytes),
			peakMemoryAt: peak.memoryAt,
			peakCpu: Math.min(1, peak.cpu),
		};
	}

	/** A 5-minute mean as a sandbox's record keeps it. */
	function sampleOf(rollup: Rollup): StoredSample {
		return {
			at: rollup.at,
			cpu: rollup.cpu,
			memoryMb: rollup.memUsedBytes / MIB,
			cpuMax: rollup.cpuMax,
			memoryMbMax: rollup.memMaxBytes / MIB,
			readings: rollup.readings,
			...(rollup.noDisk === true
				? {}
				: {
						diskMb: rollup.diskUsedBytes / MIB,
						...(rollup.diskReadings === rollup.readings ? {} : { diskReadings: rollup.diskReadings }),
					}),
			...(rollup.ioPressure === undefined
				? {}
				: {
						io: rollup.ioPressure,
						...(rollup.ioReadings === rollup.readings ? {} : { ioReadings: rollup.ioReadings }),
					}),
		};
	}

	function hostSparklines(hostId: string): computeSchema.UsageSparklines {
		const recent = hostSeries.rollups(hostId, SPARKLINE_POINTS);
		return { recentCpu: recent.map((point) => point.cpu), recentMemory: recent.map((point) => point.memUsedBytes) };
	}

	async function hostUsage(hostId: string, since: number | undefined): Promise<computeSchema.HostUsage> {
		await catchUpUsage();
		const { meta, points } = hostSeries.read(hostId, since);
		return {
			hostId,
			intervalMs: meta?.intervalMs ?? USAGE_INTERVAL_MS,
			memTotalBytes: Math.round(meta?.memTotalBytes ?? 0),
			diskTotalBytes: Math.round(meta?.diskTotalBytes ?? 0),
			points: points.map((point) => ({
				at: point.at,
				cpu: point.cpu,
				memUsedBytes: point.memUsedBytes,
				diskUsedBytes: point.diskUsedBytes,
			})),
		};
	}

	/** The cost and running time of an account's sandboxes since `since`. */
	async function accountUsage(account: StoredAccount, since: number) {
		const at = now();
		let seconds = 0;
		let total = 0;
		let running = 0;
		// Each once: one deleted between the read of the undeleted ones and that of the deleted ones is in both.
		const counted = new Set<string>();
		const count = (sandbox: SandboxRuns) => {
			if (counted.has(sandbox.id)) return;
			counted.add(sandbox.id);
			seconds += runningMs(sandbox.runs, since, at) / 1000;
			total += costOf(sandbox, since, at);
			if (sandbox.state === "running") running++;
		};
		if (store.sandboxRuns !== undefined) {
			let after: SandboxRunsCursor | undefined;
			do {
				const page = await store.sandboxRuns(account.id, since, { limit: ACCOUNT_USAGE_PAGE, after });
				for (const sandbox of page.items) count(sandbox);
				after = page.next;
			} while (after !== undefined);
		} else {
			for (const sandbox of await store.sandboxes.list({ accountId: account.id })) count(sandbox);
		}
		const hasLimits =
			limits.concurrentSandboxes !== undefined ||
			limits.startsPerMinute !== undefined ||
			limits.savedSnapshots !== undefined;
		return {
			accountId: account.id,
			since,
			running,
			runningSeconds: round(seconds),
			cost: { currency: rates.currency, total: round(total), ratePerHour: 0 },
			limits: hasLimits ? { ...limits } : undefined,
		};
	}

	async function membersView(accountId: string): Promise<computeSchema.Member[]> {
		const members: computeSchema.Member[] = [];
		for (const member of await store.members.list({ accountId })) {
			const user = await store.users.get(member.userId);
			members.push({
				userId: member.userId,
				// A record made while gateways named people by their user ID still has it: their email, then.
				name: personName({ userId: member.userId, name: user?.name, email: user?.email }),
				email: user?.email,
				role: member.role,
				joinedAt: member.joinedAt,
			});
		}
		return members;
	}

	async function accountsOf(principal: Principal): Promise<computeSchema.Account[]> {
		if (principal.kind === "key") {
			const account = await store.accounts.get(principal.accountId);
			const role = await roleIn(store, principal, principal.accountId);
			if (account === undefined || role === undefined) return [];
			const named =
				account.kind === "personal" && isPlaceholderName(account.name)
					? personalNamed(account, await nameOfUser(principal.userId))
					: account;
			return [accountView(named, role)];
		}
		const accounts: computeSchema.Account[] = [];
		for (const member of await store.members.list({ userId: principal.userId })) {
			const account = await store.accounts.get(member.accountId);
			// A personal token lists only the accounts it may act in.
			if (account === undefined || beingDeleted(account)) continue;
			if (tokenRefusal(principal, account.id, account) !== undefined) continue;
			accounts.push(accountView(personalNamed(account, personName(principal)), member.role));
		}
		return accounts.sort((a, b) =>
			a.id === principal.personalAccountId ? -1 : b.id === principal.personalAccountId ? 1 : a.createdAt - b.createdAt,
		);
	}

	const requireOrganisation = (acting: Acting) => {
		if (acting.account.kind !== "organisation") {
			throw new KantelError("invalid", "A personal account has no other members");
		}
	};

	// Device sign-ins.

	const deviceLoginView = (login: StoredDeviceLogin): computeSchema.DeviceLoginRequest => ({
		userCode: login.userCode ?? login.personalUserCode ?? "",
		clientName: login.clientName,
		...(login.personal === true ? { personal: true } : {}),
		state: login.state === "pending" && login.expiresAt <= now() ? "expired" : login.state,
		createdAt: login.createdAt,
		expiresAt: login.expiresAt,
	});

	/** The pending sign-in a person typed or followed the code of; `not_found` for an unknown or finished one. */
	async function pendingDeviceLogin(userCode: string): Promise<StoredDeviceLogin> {
		const typed = userCode.toUpperCase().replace(/[^A-Z]/g, "");
		const code = typed.length === 8 ? `${typed.slice(0, 4)}-${typed.slice(4)}` : userCode;
		const [keyed] = await store.deviceLogins.list({ userCode: code });
		const login = keyed ?? (await store.deviceLogins.list({ personalUserCode: code }))[0];
		if (login === undefined || login.expiresAt <= now()) throw new KantelError("not_found", "No such sign-in code");
		return login;
	}

	const publicHandlers: RouteHandlers<PublicComputeRoutes, undefined> = {
		startDeviceLogin: async (_none, { body }, request) => {
			const at = now();
			let waiting = 0;
			if (store.pruneExpiredDeviceLogins !== undefined && store.countPendingDeviceLogins !== undefined) {
				// Prune a bounded batch of expired logins per start request and count active pending logins in SQL
				// without loading expired or completed sign-ins into memory.
				await store.pruneExpiredDeviceLogins(at, 100);
				waiting = await store.countPendingDeviceLogins(at);
			} else {
				for (const login of await store.deviceLogins.list()) {
					if (login.expiresAt <= at) await store.deviceLogins.delete(login.id);
					else if (login.state === "pending") waiting++;
				}
			}
			if (waiting >= MAX_PENDING_DEVICE_LOGINS) {
				throw new KantelError("exhausted", "Too many sign-ins are waiting; try again in a few minutes");
			}
			const deviceCode = randomSecret("kdc_", 40);
			const taken = async (code: string) =>
				(await store.deviceLogins.list({ userCode: code })).length > 0 ||
				(await store.deviceLogins.list({ personalUserCode: code })).length > 0;
			let userCode = randomUserCode();
			while (await taken(userCode)) userCode = randomUserCode();
			const login: StoredDeviceLogin = {
				id: await sha256Hex(deviceCode),
				// A personal sign-in's code where only a gateway that knows personal tokens looks (`personalUserCode`).
				...(body.personal === true ? { personalUserCode: userCode } : { userCode }),
				clientName: body.clientName ?? "kantel",
				...(body.personal === true ? { personal: true } : {}),
				state: "pending",
				createdAt: at,
				expiresAt: at + DEVICE_LOGIN_TTL_MS,
			};
			await store.deviceLogins.put(login);
			const publicUrl = (options.publicUrl ?? new URL(request.url).origin).replace(/\/+$/, "");
			const verificationUrl = (options.deviceLoginUrl ?? DEFAULT_DEVICE_LOGIN_URL).replaceAll("{url}", publicUrl);
			const complete = new URL(verificationUrl);
			complete.searchParams.set("code", userCode);
			return {
				deviceCode,
				userCode,
				verificationUrl,
				verificationUrlComplete: complete.toString(),
				intervalSeconds: DEVICE_LOGIN_INTERVAL_SECONDS,
				expiresAt: login.expiresAt,
			};
		},

		pollDeviceLogin: async (_none, { body }) => {
			const id = await sha256Hex(body.deviceCode);
			const login = await store.deviceLogins.get(id);
			if (login === undefined) throw new KantelError("not_found", "No such sign-in");
			// Only the first poll that sees it gets the secret, which is then dropped. The credential is read first: one an
			// approval hasn't stored yet (or that failed to store) leaves the secret for the next poll, never spent on nothing.
			if (login.state === "approved" && login.secret !== undefined && login.personalTokenId !== undefined) {
				const token = await store.personalTokens.get(login.personalTokenId);
				if (token === undefined) return { state: "pending" };
				const collected = await store.deviceLogins.update(id, (current) =>
					current.secret === undefined ? undefined : { ...current, secret: undefined, collectedAt: now() },
				);
				if (collected === undefined) return { state: "expired" };
				return { state: "approved", token: { token: personalTokenView(token), secret: login.secret } };
			}
			if (login.state === "approved" && login.secret !== undefined && login.apiKeyId !== undefined) {
				const key = await store.apiKeys.get(login.apiKeyId);
				if (key === undefined) return { state: "pending" };
				const collected = await store.deviceLogins.update(id, (current) =>
					current.secret === undefined ? undefined : { ...current, secret: undefined, collectedAt: now() },
				);
				if (collected === undefined) return { state: "expired" };
				return { state: "approved", issued: { key: apiKeyView(key), secret: login.secret } };
			}
			if (login.state === "approved") return { state: "expired" };
			return { state: deviceLoginView(login).state };
		},
	};

	const handlers: RouteHandlers<SignedInComputeRoutes, Principal> = {
		// Device sign-ins, which a person approves on the console's page.

		getDeviceLogin: async (principal, { params }) => {
			requireSignIn(principal, "Approving a sign-in");
			return deviceLoginView(await pendingDeviceLogin(params.userCode));
		},

		approveDeviceLogin: async (principal, { params, body }) => {
			const person = requireSignIn(principal, "Approving a sign-in");
			const login = await pendingDeviceLogin(params.userCode);
			if (login.state !== "pending") throw new KantelError("conflict", `The sign-in is already ${login.state}`);
			if (login.personal === true) {
				// Consent to a personal token must be explicit: a console from before them shows an API key in one account and
				// sends only `account`, and its approval mustn't hand out a token for all of the person's accounts.
				if (body.personal !== true) {
					throw new KantelError(
						"invalid",
						"This sign-in asks for a personal access token, which acts as you in your accounts: reload the page to approve it",
					);
				}
				// A personal token acts as its approver with their role, so any member may approve one: no account:admin.
				const { token, secret } = await newPersonalToken(person, {
					name: login.clientName,
					...(body.preset === undefined
						? {}
						: { scopes: computeSchema.API_KEY_PRESETS[body.preset].filter((scope) => scope !== "hosts:admin") }),
					...(body.accounts === undefined ? {} : { accounts: body.accounts }),
					expiresInDays: Math.min(body.expiresInDays ?? DEVICE_LOGIN_KEY_DAYS, computeSchema.PERSONAL_TOKEN_MAX_DAYS),
				});
				// The token is stored before the approval names it, so a poll never finds an approval without it; should the
				// approval lose to another decision, the token is revoked, never handed to anyone.
				await store.personalTokens.put(token);
				const approved = await store.deviceLogins.update(login.id, (current) =>
					current.state === "pending"
						? { ...current, state: "approved", personalTokenId: token.id, secret, decidedBy: person.userId }
						: undefined,
				);
				if (approved === undefined) {
					await store.personalTokens.put({ ...token, revokedAt: now() });
					throw new KantelError("conflict", "The sign-in was decided meanwhile");
				}
				return deviceLoginView(approved);
			}
			const acting = await actingAccount(store, person, body.account);
			const { account, role } = acting;
			requireScope(person, "account:admin", role);
			const scopes =
				body.preset === undefined
					? computeSchema.API_KEY_SCOPES.filter((scope) => scope !== "hosts:admin" || person.superAdmin)
					: [...computeSchema.API_KEY_PRESETS[body.preset]];
			requireGrantable(person, scopes);
			const { secret, prefix, hash } = await newApiKeySecret();
			const key: StoredApiKey = {
				id: randomId("key"),
				accountId: account.id,
				name: login.clientName,
				prefix,
				scopes,
				createdBy: actorOf(person),
				createdAt: now(),
				expiresAt: now() + (body.expiresInDays ?? DEVICE_LOGIN_KEY_DAYS) * DAY_MS,
				secretHash: hash,
				ownerUserId: person.userId,
				...boundTo(acting),
			};
			// The key is stored first, as a personal token is above.
			await store.apiKeys.put(key);
			await holdKey(key);
			const approved = await store.deviceLogins.update(login.id, (current) =>
				current.state === "pending"
					? { ...current, state: "approved", apiKeyId: key.id, secret, decidedBy: person.userId }
					: undefined,
			);
			if (approved === undefined) {
				await store.apiKeys.put({ ...key, revokedAt: now() });
				throw new KantelError("conflict", "The sign-in was decided meanwhile");
			}
			return deviceLoginView(approved);
		},

		denyDeviceLogin: async (principal, { params }) => {
			const person = requireSignIn(principal, "Denying a sign-in");
			const login = await pendingDeviceLogin(params.userCode);
			if (login.state !== "pending") throw new KantelError("conflict", `The sign-in is already ${login.state}`);
			const denied = await store.deviceLogins.update(login.id, (current) =>
				current.state === "pending" ? { ...current, state: "denied", decidedBy: person.userId } : undefined,
			);
			if (denied === undefined) throw new KantelError("conflict", "The sign-in was decided meanwhile");
			return deviceLoginView(denied);
		},

		// Who is calling, accounts and organisations.

		getCaller: async (principal) => {
			const accounts = await accountsOf(principal);
			const features: computeSchema.CallerFeatures = {
				accountHosts: options.accountHosts === true,
				mounts: mounts !== undefined,
				stickyDisks: options.stickyDisks === true && backend.commitStickyDisk !== undefined,
				templates: templates.enabled,
				images: options.baseImages !== undefined,
				githubRunners: runnerSettings !== undefined,
			};
			if (principal.kind === "key") {
				const key = await store.apiKeys.get(principal.keyId);
				return {
					apiKey: { id: principal.keyId, name: principal.keyName, scopes: [...principal.scopes] },
					user: key === undefined ? undefined : await personSummary(key.ownerUserId),
					accountId: principal.accountId,
					accounts,
					superAdmin: principal.superAdmin,
					mode,
					...deploymentDomain,
					protectedValues: sealer !== undefined,
					features,
				};
			}
			return {
				user: { id: principal.userId, name: personName(principal), email: principal.email },
				...(principal.token === undefined
					? {}
					: {
							personalToken: {
								id: principal.token.id,
								name: principal.token.name,
								...(principal.token.scopes === undefined ? {} : { scopes: [...principal.token.scopes] }),
								...(principal.token.accounts === undefined ? {} : { accounts: [...principal.token.accounts] }),
								expiresAt: principal.token.expiresAt,
							},
						}),
				accountId: defaultAccountOf(principal),
				accounts,
				superAdmin: principal.superAdmin,
				mode,
				...deploymentDomain,
				protectedValues: sealer !== undefined,
				features,
			};
		},

		deleteCaller: async (principal) => {
			const person = requireSignIn(principal, "Deleting your account");
			// The deployment's own administrators are its operator's to remove, not their own: the deployment needs one.
			if (person.superAdmin || (await options.deploymentAdmin?.(person.userId)) === true) {
				throw new KantelError("forbidden", "A deployment super-admin can't delete their account");
			}
			const personal = person.personalAccountId;
			// The checks, before anything changes: a refusal leaves everything as it was. Once the deletion is recorded, it is
			// carried on to the end (`carryOnDeletion`), and the person can't sign in to change anything meanwhile.
			if ((await store.deletions.get(person.userId)) === undefined) {
				// Bundles too: deleting one (`deleteBundle`) removes its bytes from the deployment's store, which only it checks.
				if (
					(await undeleted({ accountId: personal })).length > 0 ||
					(await store.snapshots.list({ accountId: personal, kind: "saved" })).length > 0 ||
					(await store.bundles.list({ accountId: personal })).length > 0
				) {
					throw new KantelError("conflict", "Delete your sandboxes, saved snapshots and bundles first");
				}
				// A wake first, covering the first pass's lease: should it be cut off, the deletion is carried on with no
				// request needed. One that can't be arranged refuses the deletion before anything changes.
				await wake(now() + DELETION_LEASE_MS);
				// Recorded only if every organisation they own keeps an owner, checked as it is written: from here they don't
				// count as one (`OwnerWrites`), so the others can't leave on the strength of them.
				const refused = await store.ownerWrites.recordDeletion({
					id: person.userId,
					stage: "running",
					personalAccountId: personal,
					name: person.name,
					...(person.email === undefined ? {} : { email: person.email }),
					startedAt: now(),
					dueAt: now(),
					attempts: 0,
				});
				if (refused !== undefined) {
					const organisation = await store.accounts.get(refused.lastOwnerOf);
					throw new KantelError(
						"conflict",
						`You're the last owner of ${organisation?.name ?? "an organisation"}: make someone else an owner, or delete it, first`,
					);
				}
			}
			// Its first pass now; should it fail, the sweep carries it on.
			await carryOnDeletion(person.userId).catch(() => undefined);
			return undefined;
		},

		listAccounts: async (principal) => {
			requireScope(principal, "account:read");
			return { items: await accountsOf(principal) };
		},

		createOrganisation: async (principal, { body, idempotencyKey }) => {
			const person = requirePerson(principal);
			requireUnlimitedToken(principal, "Making an organisation");
			return once(principal, "createOrganisation", { body, idempotencyKey }, async () => {
				const account: StoredAccount = {
					id: randomId("acc"),
					kind: "organisation",
					name: body.name,
					defaultVisibility: body.defaultVisibility ?? "organisation",
					createdAt: now(),
				};
				await store.accounts.put(account);
				await store.members.put({
					id: memberId(account.id, person.userId),
					accountId: account.id,
					userId: person.userId,
					role: "owner",
					joinedAt: now(),
					joinId: randomId("mbr"),
				});
				return accountView(account, "owner");
			});
		},

		joinOrganisation: async (principal, { body }) => {
			const person = requirePerson(principal);
			requireUnlimitedToken(principal, "Joining an organisation");
			const [invite] = await store.invites.list({ codeHash: await sha256Hex(body.code) });
			if (invite === undefined) throw notFound("invite");
			if (invite.revokedAt !== undefined || invite.usedAt !== undefined || invite.expiresAt <= now()) {
				throw new KantelError("expired", "The invite has expired or been used");
			}
			if (invite.email !== undefined && normaliseEmail(invite.email) !== normaliseEmail(person.email ?? "")) {
				throw new KantelError("forbidden", inviteForSomeoneElse(invite.email, person.email));
			}
			const account = await store.accounts.get(invite.accountId);
			if (account === undefined || beingDeleted(account)) throw notFound("organisation");
			// An organisation that blocks personal tokens isn't joined with one: membership is changed at the console.
			const refusal = tokenRefusal(principal, account.id, account);
			if (refusal !== undefined) throw new KantelError("forbidden", refusal);
			const id = memberId(account.id, person.userId);
			if ((await store.members.get(id)) !== undefined) {
				throw new KantelError("conflict", "You are already a member");
			}
			// Someone who left and is back: their leaving is finished first, with any key it missed. A key made since keys
			// were bound to a membership wouldn't work under the new one anyway; one from before that might.
			const departure = await store.departures.get(id);
			if (departure !== undefined) await finishDeparture(departure, undefined);
			await revokeEndedKeys(account.id, person.userId);
			// Only if they still aren't one: of two joins at once, the second never replaces the first's membership, which
			// would end the keys made under it.
			const joined = await store.personWrites.join(
				invite,
				{
					id,
					accountId: account.id,
					userId: person.userId,
					role: invite.role,
					joinedAt: now(),
					joinId: randomId("mbr"),
				},
				now(),
			);
			if (joined) return accountView(account, invite.role);
			if ((await store.members.get(id)) !== undefined) throw new KantelError("conflict", "You are already a member");
			if (!(await accountOpen(account.id))) throw notFound("organisation");
			throw new KantelError("expired", "The invite has expired or been used");
		},

		getAccount: async (principal, { params }) => {
			const { account, role } = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:read", role);
			if (account.kind !== "personal" || !isPlaceholderName(account.name)) return accountView(account, role);
			// Only its person, or a key of theirs, gets here.
			return accountView(personalNamed(account, await nameOfUser(principal.userId)), role);
		},

		updateAccount: async (principal, { params, body }) => {
			const { account, role } = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", role);
			if (account.kind === "personal" && body.defaultVisibility === "organisation") {
				throw new KantelError("invalid", "A personal account's sandboxes are always private");
			}
			if (account.kind === "personal" && body.personalTokens === "blocked") {
				throw new KantelError("invalid", "Your personal tokens always work in your personal account");
			}
			// Only the fields asked for, on the account as it is when written: never a stale copy over a closure (`closedAt`)
			// written meanwhile, nor an account its deletion has removed.
			const updated = await store.accounts.update(account.id, (current) => ({
				...current,
				name: body.name ?? current.name,
				defaultVisibility: body.defaultVisibility ?? current.defaultVisibility,
				...(body.personalTokens === undefined && current.personalTokens === undefined
					? {}
					: { personalTokens: body.personalTokens ?? current.personalTokens }),
				...(body.snapshotCopies === undefined && current.snapshotCopies === undefined
					? {}
					: { snapshotCopies: body.snapshotCopies ?? current.snapshotCopies }),
			}));
			if (updated === undefined) throw notFound("account");
			// Turned on: its saved snapshots get their second copies now, not on the sweep's next pass.
			if (body.snapshotCopies === true && account.snapshotCopies === false) keepGoing(keepEverySnapshotsCopies());
			return accountView(updated, role);
		},

		deleteOrganisation: async (principal, { params }) => {
			requirePerson(principal);
			const acting = await accountById(store, principal, params.accountId);
			const { account, role } = acting;
			if (account.kind === "personal") throw new KantelError("invalid", "A personal account can't be deleted here");
			if (role !== "owner") throw new KantelError("forbidden", "Only an owner deletes an organisation");
			requireScope(principal, "account:admin", role);
			// Checked first as it is, so a refusal that is plain already changes nothing, not for a moment.
			if (await holdsItsPeoples(account.id)) throw new KantelError("conflict", ORGANISATION_NOT_EMPTY);
			// Written down, with a wake for it, before the organisation closes: once accepted (`organisationPass`) it is
			// carried on to the end, by this call and then by the sweep, whatever becomes of this gateway.
			await wake(now() + DELETION_LEASE_MS);
			await store.organisationDeletions.insert({
				id: account.id,
				stage: "running",
				startedAt: now(),
				dueAt: now(),
				attempts: 0,
			});
			// Answered once it is accepted, the organisation then closed and gone to everyone, and its first pass has ended or
			// had its time: a failure from there on is the sweep's to make good. One before it is the caller's.
			await new Promise<void>((resolve, reject) => {
				let accepted = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				const first = carryOnOrganisationDeletion(account.id, () => {
					accepted = true;
					timer = setTimeout(resolve, DELETION_ANSWER_MS);
				});
				keepGoing(first);
				const ended = (error?: unknown) => {
					if (timer !== undefined) clearTimeout(timer);
					if (accepted) resolve();
					else reject(error ?? new KantelError("conflict", "The organisation is already being deleted"));
				};
				first.then(() => ended(), ended);
			});
			return undefined;
		},

		getAccountUsage: async (principal, { params, query }) => {
			const { account, role } = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:read", role);
			return accountUsage(account, query.since ?? now() - DAY_MS);
		},

		listMembers: async (principal, { params }) => {
			const { account, role } = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:read", role);
			return { items: await membersView(account.id) };
		},

		updateMember: async (principal, { params, body }) => {
			const acting = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", acting.role);
			requireOrganisation(acting);
			const target = await store.members.get(memberId(params.accountId, params.userId));
			if (target === undefined) throw notFound("member");
			// The membership as it is now, never one an account deletion (or a removal) took away meanwhile put back, and
			// never the last owner's.
			const changed = await store.ownerWrites.update(target.id, (current) =>
				(body.role === "owner" || current.role === "owner") && acting.role !== "owner"
					? undefined
					: { ...current, role: body.role },
			);
			if ("kept" in changed) {
				if (changed.kept === "refused") throw new KantelError("forbidden", "Only an owner makes or unmakes an owner");
				if (changed.kept === "last_owner") throw new KantelError("conflict", "The last owner stays an owner");
				throw notFound("member");
			}
			const [member] = (await membersView(params.accountId)).filter((entry) => entry.userId === params.userId);
			if (member === undefined) throw notFound("member");
			return member;
		},

		removeMember: async (principal, { params }) => {
			const acting = await accountById(store, principal, params.accountId);
			requireOrganisation(acting);
			const leaving = principal.kind === "person" && params.userId === principal.userId;
			if (!leaving) requireScope(principal, "account:admin", acting.role);
			// Any member may leave, but a token held to scopes leaves only with account:admin among them: a leaked read-only
			// token mustn't take its person out of an organisation, nor revoke their keys there.
			const capped = principal.kind === "person" ? principal.token?.scopes : undefined;
			if (leaving && capped !== undefined && !capped.includes("account:admin")) {
				throw new KantelError("forbidden", "This personal access token lacks the account:admin scope");
			}
			const target = await store.members.get(memberId(params.accountId, params.userId));
			if (target === undefined) throw notFound("member");
			const removed = await depart(target, principal, () =>
				store.ownerWrites.remove(
					target.id,
					(current) => leaving || current.role !== "owner" || acting.role === "owner",
				),
			);
			if ("kept" in removed) {
				if (removed.kept === "refused") throw new KantelError("forbidden", "Only an owner removes an owner");
				if (removed.kept === "last_owner") throw new KantelError("conflict", "The last owner can't leave");
				throw notFound("member");
			}
			return undefined;
		},

		listInvites: async (principal, { params }) => {
			const acting = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", acting.role);
			const open = (await store.invites.list({ accountId: params.accountId })).filter(
				(invite) => invite.revokedAt === undefined && invite.usedAt === undefined && invite.expiresAt > now(),
			);
			return { items: newestFirst(open).map((invite) => inviteView(invite)) };
		},

		createInvite: async (principal, { params, body, idempotencyKey }, request) => {
			const acting = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", acting.role);
			requireOrganisation(acting);
			// Checked before `once`, so a retry answered the first call's code is held to the caller's role now too.
			const role = body.role ?? "member";
			if (role === "owner" && acting.role !== "owner") {
				throw new KantelError("forbidden", "Only an owner invites an owner");
			}
			// A retry would make a second invite and mail it again; with the key it answers the first, its code sealed.
			return once(
				principal,
				"createInvite",
				{ params, body, idempotencyKey },
				async () => {
					const email = body.email === undefined ? undefined : inviteEmail(body.email);
					const code = randomSecret("kji_", 32);
					const invite: StoredInvite = {
						id: randomId("inv"),
						accountId: params.accountId,
						role,
						...(email === undefined ? {} : { email }),
						codeHash: await sha256Hex(code),
						expiresAt: now() + (body.expiresInHours ?? 168) * 3_600_000,
						createdAt: now(),
					};
					await store.invites.put(invite);
					const emailed = email === undefined ? false : await mailInvite(principal, invite, email, code, request);
					return { ...inviteView(invite, code), emailed };
				},
				{ secret: true },
			);
		},

		revokeInvite: async (principal, { params }) => {
			const acting = await accountById(store, principal, params.accountId);
			requireScope(principal, "account:admin", acting.role);
			const invite = await store.invites.get(params.inviteId);
			if (invite === undefined || invite.accountId !== params.accountId) throw notFound("invite");
			// On the invite as it is now: one being used meanwhile keeps who used it.
			await store.invites.update(invite.id, (current) =>
				current.revokedAt === undefined ? { ...current, revokedAt: now() } : undefined,
			);
			return undefined;
		},

		// Sandboxes.

		listSandboxes: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			const active: readonly SandboxState[] = ["starting", "running", "stopping"];
			const hosts = new Map<string, Promise<StoredHost | undefined>>();
			const reach = new Map<string, Promise<boolean | undefined>>();
			const onHost =
				query.host === undefined
					? undefined
					: pinnableHost(principal, account.id, await ensureHosts(), query.host, { revoked: true }).id;
			const visible: StoredSandbox[] = [];
			const owned = query.mine === true ? { ownerUserId: principal.userId } : {};
			// Only the states it may show, in one read, so the store never reads the account's deleted sandboxes, which are
			// kept and in a busy account outnumber the rest many times over, and a sandbox changing state as it reads is
			// answered once. Checked again below as before.
			const states = query.all === true || query.state !== undefined ? LISTED_STATES : active;
			for (const sandbox of await store.sandboxes.list({ accountId: account.id, ...owned }, { state: states })) {
				if (sandbox.state === "deleted") continue;
				if (onHost !== undefined && sandbox.hostId !== onHost) continue;
				if (query.name !== undefined && sandbox.name !== query.name) continue;
				const wanted =
					query.state !== undefined
						? publicState(sandbox) === query.state
						: query.all === true || active.includes(sandbox.state);
				if (!wanted) continue;
				const labels = query.label ?? {};
				if (!Object.entries(labels).every(([key, value]) => sandbox.labels[key] === value)) continue;
				if (await canSee(principal, sandbox, role)) visible.push(sandbox);
			}
			const page = paginate(newestFirst(visible), query.limit, query.cursor);
			// Catch up the stub's synthetic ticks in the background only when this page actually shows a running sandbox,
			// so listing sandboxes never blocks on replaying ticks or querying hosts when none are needed.
			if (backend.usageReports !== undefined && page.items.some((sandbox) => sandbox.state === "running")) {
				keepGoing(catchUpUsage());
			}
			return {
				items: await withSnapshotTimes(
					await withMakersNamed(
						await Promise.all(page.items.map((sandbox) => sandboxView(sandbox, principal, hosts, reach))),
					),
				),
				nextCursor: page.nextCursor,
			};
		},

		getSandboxShapes: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			const read = backend.capabilities();
			const [records, capabilities, shared] = await Promise.all([ensureHosts(read), read, mayShare(principal)]);
			const byId = new Map(capabilities.hosts.map((host) => [host.id, host]));
			// requireHosts's rule, unlabelled: the account's own hosts that run the type, else the shared ones; or the one host
			// a sandbox is to be pinned to.
			const pinned = query.host === undefined ? undefined : pinnableHost(principal, account.id, records, query.host).id;
			// The pool a create would go in (`placementPool`): a pinned one, naming none, wherever its host is.
			const pool =
				pinned !== undefined && query.pool === undefined
					? undefined
					: await placementPool(account.id, query.pool, records, shared);
			const usableFor = (type: SandboxType) => {
				const running = records.filter(
					(record) =>
						record.state === "online" &&
						record.tiers.includes(type) &&
						(pinned === undefined || record.id === pinned) &&
						(pool === undefined ||
							(record.accountId === undefined ? record.poolId === pool.shared : record.poolId === pool.own)),
				);
				const own = running.filter((record) => record.accountId === account.id);
				const usable =
					pinned !== undefined
						? running
						: own.length > 0
							? own
							: shared
								? running.filter((record) => record.accountId === undefined)
								: [];
				return usable.flatMap((record) => {
					const host = byId.get(record.id);
					return host === undefined ? [] : [host];
				});
			};
			const microvm = microvmShapes(usableFor("microvm"), capabilities.sizes);
			// An isolate's memory is a hard limit only if it is wherever the isolate may go: every such host's runtime says so.
			const isolateHosts = usableFor("isolate");
			const enforced = isolateHosts.length > 0 && isolateHosts.every((host) => host.isolate?.memoryEnforced === true);
			return {
				isolate: { memoryMb: { ...computeSchema.ISOLATE_MEMORY_MB }, enforced },
				...(microvm === undefined ? {} : { microvm }),
				// Self-hosted, a sandbox costs its operator nothing per hour, so New sandbox shows no price.
				...(mode === "hosted"
					? {
							rates: {
								currency: rates.currency,
								microvmPerVcpuHour: rates.microvmPerVcpuHour,
								microvmPerGbHour: rates.microvmPerGbHour,
								isolatePerGbHour: rates.isolatePerGbHour,
							},
						}
					: {}),
			};
		},

		createSandbox: async (principal, { body, idempotencyKey }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "sandboxes:write", role);
			return once(principal, "createSandbox", { body, idempotencyKey }, async () => {
				const from = body.from === undefined ? undefined : await snapshotFrom(principal, account.id, body.from);
				const template =
					body.template === undefined ? undefined : await templates.templateIn(account.id, body.template);
				if (template !== undefined) {
					if (from !== undefined)
						throw new KantelError("invalid", "Make a sandbox from a template or a snapshot, not both");
					if (body.image !== undefined)
						throw new KantelError("invalid", "A template names its own image; leave image out");
					if (body.type === "isolate") throw new KantelError("invalid", "A template makes microVMs, not isolates");
					// Its setup runs as root with the env this call chooses (a shell reads functions from it) whenever it boots
					// fresh, which a host may do whatever snapshot it is given: only a caller that may run commands may have it run.
					if (template.spec.setup !== undefined) requireScope(principal, "exec", role);
				}
				const type = body.type ?? from?.sandboxType ?? (template === undefined ? "isolate" : "microvm");
				if (body.mounts !== undefined && body.mounts.length > 0 && mounts === undefined) {
					throw new KantelError("not_supported", MOUNTS_OFF);
				}
				const sandboxMounts = await mounts?.checkCreate(account.id, type, body.mounts);
				let sandboxSticky: computeSchema.SandboxStickyDisk[] | undefined;
				if (body.stickyDisks !== undefined && body.stickyDisks.length > 0) {
					requireSticky();
					if (type !== "microvm") throw new KantelError("invalid", "Sticky disks are a microVM's");
					sandboxSticky = await stickyDisksFor(
						account.id,
						body.stickyDisks,
						(body.mounts ?? []).map((mount) => mount.path),
					);
				}
				const environments = await environmentsNamed(account.id, body.environment, body.environments);
				// Their repositories are cloned with a command that runs with the env this call chooses (a shell reads functions
				// from it): only a caller that may run commands may have them cloned.
				if (environments.some((environment) => environment.repos.length > 0)) requireScope(principal, "exec", role);
				const resolution = resolved(environments);
				for (const name of Object.keys(body.env ?? {})) refuseReserved(name);
				refuseProtectedClashes(body.env ?? {}, resolution, environments.length);
				// The sandbox's own placeholder for each protected variable, minted now and never changed (a rotation changes
				// the value it stands for). Its env: its template's variables, its environments' plain variables and
				// placeholders in order, then its own.
				const envLayers = { base: { ...template?.spec.env }, own: { ...body.env } };
				const { env, placeholders } = composeEnv(envLayers, resolution, {}, newPlaceholder);
				const egressRevision = now();
				// Its own grants: its template's, if it has one.
				const grants = template === undefined ? [] : normaliseGrants(template.spec.network?.grants ?? []);
				const subject: EgressSubject = {
					...environmentFields(environments.map((environment) => environment.id)),
					placeholders,
					grants,
					egressRevision,
					env,
				};
				// The backend's hosts and the host records, read at once: one round trip, not one each. The backend's hosts
				// are read once, for the checks below and the host records alike.
				const read = backend.capabilities();
				const known = ensureHosts(read);
				// A check below may refuse the call before this is awaited.
				known.catch(() => undefined);
				const capabilities = await read;
				// The host it was asked to go on, resolved first: a host the caller may not name is `not_found` whatever the
				// fleet runs.
				const hostPin =
					body.host === undefined ? undefined : pinnableHost(principal, account.id, await known, body.host).id;
				// The pool it goes in, by name or the default (`placementPool`): one it named that the caller has none of is
				// `not_found`. Made from a snapshot, or on a host it named, it goes there, in a pool it named only.
				// From a snapshot, the snapshot's pool (below). With sticky disks that have a pool, theirs (`poolOfStickyDisks`),
				// naming none.
				const stickyPool =
					sandboxSticky === undefined ? undefined : await poolOfStickyDisks(sandboxSticky, await known);
				const pool =
					body.pool !== undefined
						? await placementPool(account.id, body.pool, await known, await mayShare(principal))
						: from !== undefined
							? undefined
							: stickyPool !== undefined
								? await poolChoiceOf(stickyPool.poolId)
								: hostPin !== undefined
									? undefined
									: await placementPool(account.id, undefined, await known, await mayShare(principal));
				const named = body.pool === undefined ? undefined : (pool?.own ?? pool?.shared);
				// From a snapshot, the snapshot's pool (`poolOfSnapshot`: refused where its host has since gone to another), which
				// must be the pool it named: one whose pool can't be told (from before pools, its host's ref opaque and its
				// sandbox gone) can't be, and isn't guessed.
				const snapshotPool =
					from === undefined
						? undefined
						: await poolOfSnapshot(
								from,
								await known,
								named === undefined ? undefined : { id: named, name: body.pool ?? named, instead: "name no pool" },
							);
				if (stickyPool !== undefined && named !== undefined && named !== stickyPool.poolId) {
					throw await stickyPoolRefusal(stickyPool.disk, stickyPool.poolId, named);
				}
				// Where a sandbox made from the snapshot can start: its holders, or a host that fetches it first.
				const copies = from === undefined ? undefined : await snapshotCopiesOf(from, await known, snapshotPool);
				// From a snapshot that can't be fetched, a pin can only be a host that holds it: refused now, before anything is
				// stored, rather than left as a sandbox that can never start.
				if (hostPin !== undefined && copies !== undefined && !copies.fetch) {
					const holder = (await known).find((host) => host.id === copies.holders[0]?.hostId);
					if (holder !== undefined && !copies.holders.some((each) => each.hostId === hostPin)) {
						throw placementError(
							"unavailable",
							"host_unavailable",
							`The snapshot is on another host (${mayKnowHost(principal, holder, account.id) ? holder.name : "not one you can name"}), and can't be fetched from it here: a sandbox made from it runs only there`,
						);
					}
				}
				if (!capabilities.types.includes(type)) {
					// Why, as `requireHosts` would say it: of the hosts the caller may use, and from a snapshot its own host.
					let reason: PlacementReason = "no_host_for_type";
					try {
						requireHosts(
							await known,
							account.id,
							type,
							{ ...body.hostLabels },
							from !== undefined,
							await mayShare(principal),
							hostPin,
							pool,
						);
					} catch (error) {
						reason = placementReasonOf(error) ?? reason;
					}
					throw placementError("unavailable", reason, `No host runs ${type} sandboxes`);
				}
				if (type === "isolate" && body.size !== undefined) throw new KantelError("invalid", "Isolates have no size");
				let autoUpgradeFrom: StoredSnapshot | undefined;
				if (body.autoUpgradeFrom !== undefined) {
					if (type !== "isolate")
						throw new KantelError("invalid", "autoUpgradeFrom is an isolate's: a microVM isn't upgraded");
					autoUpgradeFrom = await checkAutoUpgradeFrom(principal, account.id, body.autoUpgradeFrom);
				}
				// A size takes a disk beside it (`resources.diskGb` alone), but not vCPUs or memory.
				if (
					body.size !== undefined &&
					body.resources !== undefined &&
					(body.resources.vcpus !== undefined || body.resources.memoryMb !== undefined)
				) {
					throw new KantelError("invalid", "Give resources or a size, not both");
				}
				// From a snapshot, a disk asked for is the snapshot's grown (`grownDisk`: never smaller, and not where it holds
				// memory), given to the machine the rest of the create makes as a disk asked for alone is, so vCPUs and memory
				// beside it are still checked as a shape.
				let grown: number | undefined;
				if (from !== undefined && body.resources?.diskGb !== undefined) {
					const diskGb = checkDisk(type, body.resources.diskGb);
					if (diskGb !== undefined) grown = grownDisk({ ...from, memory: await holdsMemory(from) }, diskGb);
				}
				// A snapshot's own size is its machine, whatever the hosts name now (`restoreAsked` decides a snapshot's).
				if (
					body.size !== undefined &&
					body.size !== from?.size &&
					!capabilities.sizes.some((size) => size.name === body.size)
				) {
					throw placementError(
						"not_supported",
						"no_host_offers_size",
						`This deployment doesn't offer the size ${body.size}`,
					);
				}
				if (account.kind === "personal" && body.visibility === "organisation") {
					throw new KantelError("invalid", "A personal account's sandboxes are always private");
				}
				await requireCapacity(account.id, 1);
				const hostLabels = { ...body.hostLabels };
				const hosts = requireHosts(
					await known,
					account.id,
					type,
					hostLabels,
					from !== undefined,
					await mayShare(principal),
					hostPin,
					pool,
				);
				// From a snapshot, placed in its pool, where a copy of it may be fetched as well as on its holders. None there
				// now: the create is kept, and fails as it boots, to be made again once one is.
				const inSnapshotPool = new Set(
					(await known).filter((host) => host.poolId === snapshotPool).map((host) => host.id),
				);
				const placeOn =
					from === undefined || snapshotPool === undefined
						? hosts
						: hosts.filter((hostId) => inSnapshotPool.has(hostId));
				// The pool it is placed in: its eligible hosts' (one pool, as chosen), or from a snapshot the snapshot's.
				const placedPool =
					from === undefined ? (await known).find((host) => host.id === hosts[0])?.poolId : snapshotPool;
				// What its automatic upgrade is to start from, in the pool it is placed in, as its upgrade will check it.
				if (autoUpgradeFrom !== undefined) {
					await poolOfSnapshot(
						autoUpgradeFrom,
						await known,
						keptPool(placedPool === undefined ? undefined : await poolChoiceOf(placedPool), UPGRADE_IN_POOL),
					);
				}
				// Its sticky disks are in its pool (those with none yet are given it just before it is stored).
				if (stickyPool !== undefined && placedPool !== stickyPool.poolId) {
					throw await stickyPoolRefusal(stickyPool.disk, stickyPool.poolId, placedPool);
				}
				// Its shape, checked against the hosts it may go to, as placement will choose among them: what it asks for, else
				// its template's resources (unless it names a size), which a template snapshot was built as.
				const eligible = capabilities.hosts.filter((host) => hosts.includes(host.id));
				// A disk asked for alone goes to the machine its size, template or the default gives.
				// A grown snapshot's disk goes the same way, whatever else it asks for.
				const shapeAsked = grown === undefined ? body.resources : withoutDisk(body.resources);
				const diskAlone =
					grown ??
					(body.resources !== undefined && body.resources.vcpus === undefined && body.resources.memoryMb === undefined
						? checkDisk(type, body.resources.diskGb)
						: undefined);
				const asked =
					(grown !== undefined ? shapeAsked : diskAlone === undefined ? body.resources : undefined) ??
					(template !== undefined && body.size === undefined ? template.spec.resources : undefined);
				const shape = shapeFor(type, asked, eligible, capabilities.sizes, from === undefined);
				const presets = eligible.flatMap((host) => host.sizes ?? capabilities.sizes);
				// From a snapshot that holds memory: its own machine, and nothing else (`restoreAsked`), refused here rather than
				// by its host once the sandbox is stored.
				const wanted: AskedMachine = {
					...(body.size === undefined ? {} : { size: body.size }),
					...(shape === undefined ? {} : { shape }),
					...(diskAlone === undefined ? {} : { diskGb: diskAlone }),
				};
				const machineAsked =
					type === "microvm" && from !== undefined
						? restoreAsked({ ...from, memory: await holdsMemory(from) }, wanted)
						: wanted;
				// Its machine, as every create and fork decides it (`sandboxMachine`): the shape asked for, its template's, that of
				// the sandbox its snapshot was taken of, or its size's; a shape named by the preset it matches, so a host restores
				// that size's template snapshot rather than booting it.
				// A snapshot's disk is on the host its sandbox is on: another size or shape is that host's.
				// Named by its ref, else its sandbox's (`hostOfSnapshot`), so still known once that sandbox is deleted.
				const fromHostId = from === undefined ? undefined : await hostOfSnapshot(from);
				const fromOn =
					from === undefined
						? undefined
						: copiedOn(
								capabilities.hosts.find((host) => host.id === fromHostId),
								capabilities.sizes,
							);
				const machine =
					type !== "microvm"
						? undefined
						: sandboxMachine(
								template !== undefined
									? { template: template.spec.resources ?? DEFAULT_TEMPLATE_RESOURCES }
									: from === undefined
										? undefined
										: { copies: from, on: fromOn },
								machineAsked,
								presets,
							);
				if (type === "microvm" && machine === undefined) {
					throw placementError(
						"not_supported",
						"no_host_offers_size",
						`No host this sandbox may use offers the size ${body.size ?? "default"}`,
					);
				}
				// Not less memory than its snapshot's save asked for (`minMemoryMb`), refused before anything is stored.
				if (type === "microvm" && from !== undefined) {
					requireMinMemory(from, memoryOf(machine, fromOn?.presets ?? presets, from));
				}
				// A disk asked for alone, on the machine it went to: some host must give it, as `shapeFor` checks a whole shape.
				if (diskAlone !== undefined && machine?.shape !== undefined) {
					requireMaker(eligible, capabilities.sizes, machine.shape);
				}
				// From the template's newest ready snapshot built as that machine, on its host, or a fresh boot.
				const start =
					template === undefined || machine?.shape === undefined
						? undefined
						: await templates.startFor(template, {
								shape: machine.shape,
								eligibleHosts: hosts,
								hostPools: new Map((await known).map((host) => [host.id, host.poolId])),
								// A copy of its snapshot on another host is restored only where its memory restores.
								hostFingerprints: new Map((await known).map((host) => [host.id, host])),
								// A disk asked for is given from a template snapshot only by hosts that say their disk limits (this
								// kantel-host and later), which grow the snapshot's disk to it or boot fresh where it is bigger.
								restoreOn: eligible.filter((host) => host.disk !== undefined).map((host) => host.id),
							});
				const name = body.name ?? generatedName();
				const sandbox: StoredSandbox = {
					id: randomId("sbx"),
					accountId: account.id,
					name,
					subdomain: subdomainFor(name),
					type,
					size: machine?.size,
					...(machine?.shape === undefined ? {} : { shape: machine.shape }),
					// An isolate's memory is what it asked for (its host has no say); a microVM's is what its host gives it.
					...(type === "isolate" && shape !== undefined
						? { shape, resources: { vcpus: 0, memoryMb: shape.memoryMb, diskGb: 0 } }
						: {}),
					image: type === "microvm" ? (start?.image ?? body.image ?? capabilities.defaultImage) : undefined,
					state: "starting",
					visibility: account.kind === "personal" ? "private" : (body.visibility ?? account.defaultVisibility),
					capabilities: type === "microvm" ? MICROVM_CAPABILITIES : ISOLATE_CAPABILITIES,
					labels: { ...body.labels },
					autoStopMinutes: body.autoStopMinutes === undefined ? DEFAULT_AUTO_STOP_MINUTES : body.autoStopMinutes,
					idleStopMinutes: body.idleStopMinutes ?? null,
					...(body.autoUpgrade === true ? { autoUpgrade: true } : {}),
					...(body.autoUpgradeFrom === undefined ? {} : { autoUpgradeFrom: body.autoUpgradeFrom }),
					...(body.onHostLost === "recreate" ? { onHostLost: "recreate" as const } : {}),
					source: from === undefined ? undefined : { snapshotId: from.id },
					createdBy: actorOf(principal),
					createdAt: now(),
					ownerUserId: principal.userId,
					env,
					envLayers,
					// Its environments' set-up, done once it runs (and, if its boot fails, by its next start).
					...(environments.some((environment) => workFor(environment).length > 0)
						? { pendingProvision: environments.flatMap(workFor) }
						: {}),
					...environmentFields(environments.map((environment) => environment.id)),
					...(start === undefined
						? {}
						: {
								template: start.record,
								templateBoot: {
									...freshBoot(start.boot),
									// A custom image's holders, which a retry of the create keeps to.
									...(start.boot.rootfsKey === undefined ? {} : { holders: [...start.eligibleHosts] }),
								},
							}),
					grants,
					placeholders,
					egressRevision,
					hostLabels,
					...(hostPin === undefined ? {} : { hostPin }),
					...pooled(placedPool),
					runs: [],
					samples: [],
					ports: [],
					...(sandboxMounts === undefined ? {} : { mounts: sandboxMounts }),
					...(sandboxSticky === undefined ? {} : { stickyDisks: sandboxSticky }),
				};
				// Its sticky disks with no pool yet get its pool, once every check that could refuse it has passed: a create
				// refused never gives a disk its pool.
				if (sandboxSticky !== undefined && placedPool !== undefined) await bindStickyDisks(sandboxSticky, placedPool);
				// The record before its event: who may see an event is decided by its sandbox, so the event is never stored
				// (or delivered) before the sandbox is.
				const put = () => store.sandboxes.put(sandbox);
				if (from === undefined) await put();
				else if (!(await adopt(from.id, put, () => store.sandboxes.delete(sandbox.id).then(() => undefined)))) {
					throw deletedMeanwhile();
				}
				await holdAccount(principal, account.id, () => store.sandboxes.delete(sandbox.id));
				await dropDeleted(sandbox);
				// Its mounts' sources, still there now it is stored (so a delete from now on counts it): one deleted meanwhile
				// refuses the create, which forgets the sandbox before anything else saw it.
				if (sandboxMounts !== undefined && mounts !== undefined) {
					await mounts.holdSources(sandbox).catch(async (error: unknown) => {
						await store.sandboxes.delete(sandbox.id);
						throw error;
					});
				}
				// Its egress is read once it is stored: a change to its environment or the proxy settings from then on moves its
				// revision on (and its boot reconciles), which one read before couldn't promise. Read with the event's write.
				const [egress] = await Promise.all([
					bootEgressFor(account.id, subject),
					emit("sandbox.created", account.id, { sandbox, data: { actor: actorOf(principal) } }),
				]);
				const work = track([sandbox.id], async () => {
					const booted = await boot(
						sandbox.id,
						// Its sticky disks read in the boot, so a disk deleted since (or a read that fails) ends it in `error`, said
						// so, rather than leave it `starting` for good.
						async () =>
							backend.create({
								sandboxId: sandbox.id,
								attempt: sandbox.lifecycle ?? 0,
								accountId: account.id,
								type,
								subdomain: sandbox.subdomain,
								size: sandbox.size,
								...(sandbox.shape === undefined ? {} : { shape: sandbox.shape }),
								image: sandbox.image,
								env: sandbox.env,
								eligibleHosts: start?.eligibleHosts ?? placeOn,
								// Kept to its pool as the host admits it, from a snapshot too (its host's pool, as recorded).
								...pooled(sandbox.poolId),
								fromSnapshot: from?.ref,
								...(copies === undefined ? {} : { snapshotCopies: copies }),
								...(start === undefined ? {} : { template: start.boot }),
								...egress.spec(),
								...(sandboxMounts === undefined ? {} : { mounts: backendMounts(sandboxMounts) }),
								...(await stickySpecOf(sandbox)),
							}),
						sandbox,
						{
							egressRevision,
							...egress.signing,
						},
					);
					// Queued with the boot, so a call after the create (an exec, a stop) finds the files and repositories there.
					if (booted?.state === "running" && environments.length > 0) {
						// As read when the call was authorised, not as they may be now.
						await provision(booted.id, environments).catch(() => undefined);
					}
					return booted;
				});
				// Its host's record from those read for placement, not read again.
				const placedOn = new Map((await known).map((host) => [host.id, Promise.resolve<StoredHost | undefined>(host)]));
				if (body.wait !== true) {
					keepGoing(work);
					// As written: it is starting.
					return sandboxView(sandbox, principal, placedOn);
				}
				// As the boot wrote it (`running` or `error`), unless something else moved it meanwhile, such as a delete.
				const booted = await work;
				return sandboxView(booted ?? (await mustGetSandbox(sandbox.id)), principal, placedOn);
			});
		},

		getSandbox: async (principal, { params }) => {
			let { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:read", true);
			if (backend.usageReports !== undefined && sandbox.state === "running" && (await catchUpUsage())) {
				sandbox = (await store.sandboxes.get(sandbox.id)) ?? sandbox;
			}
			const [view] = await withSnapshotTimes([await withMakerNamed(await sandboxView(sandbox, principal))]);
			return view as Sandbox;
		},

		updateSandbox: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			// `extendMinutes` and `autoStopMinutes` count from now: a retry with the key keeps the first call's stop time.
			return once(principal, "updateSandbox", { params, body, idempotencyKey }, async () => {
				const current = await settledFor(principal, sandbox.id);
				const account = await store.accounts.get(current.accountId);
				if (body.visibility === "organisation" && account?.kind === "personal") {
					throw new KantelError("invalid", "A personal account's sandboxes are always private");
				}
				if (typeof body.autoUpgradeFrom === "string") {
					if (current.type !== "isolate") {
						throw new KantelError("invalid", "autoUpgradeFrom is an isolate's: this sandbox is a microVM already");
					}
					await poolOfSnapshot(
						await checkAutoUpgradeFrom(principal, current.accountId, body.autoUpgradeFrom),
						await ensureHosts(),
						keptPool(await poolOfSandbox(current), UPGRADE_IN_POOL),
					);
				}
				const updated = await patchSandbox(current.id, (latest) => {
					let stopsAt = latest.stopsAt;
					if (body.autoStopMinutes !== undefined && latest.state === "running") {
						stopsAt = body.autoStopMinutes === null ? undefined : now() + body.autoStopMinutes * 60_000;
					}
					if (body.extendMinutes !== undefined) {
						if (latest.state !== "running") throw new KantelError("conflict", "Only a running sandbox has a stop time");
						stopsAt = now() + body.extendMinutes * 60_000;
					}
					return {
						...latest,
						name: body.name ?? latest.name,
						autoStopMinutes: body.autoStopMinutes === undefined ? latest.autoStopMinutes : body.autoStopMinutes,
						idleStopMinutes: body.idleStopMinutes === undefined ? latest.idleStopMinutes : body.idleStopMinutes,
						// A running sandbox's idle time counts from the change, as its auto-stop's does.
						...(body.idleStopMinutes !== undefined && latest.state === "running" ? { lastActiveAt: now() } : {}),
						visibility: body.visibility ?? latest.visibility,
						labels: body.labels === undefined ? latest.labels : { ...body.labels },
						autoUpgrade: body.autoUpgrade === undefined ? latest.autoUpgrade : body.autoUpgrade || undefined,
						autoUpgradeFrom:
							body.autoUpgradeFrom === undefined ? latest.autoUpgradeFrom : (body.autoUpgradeFrom ?? undefined),
						// Read as its host is lost (`settleLosing`): a change after that is for its next loss.
						onHostLost:
							body.onHostLost === undefined
								? latest.onHostLost
								: body.onHostLost === "recreate"
									? ("recreate" as const)
									: undefined,
						stopsAt,
					};
				});
				if (updated === undefined) throw notFound("sandbox");
				return sandboxView(updated, principal);
			});
		},

		startSandbox: async (principal, { params, body }) => restart(principal, params.sandboxId, body, "start"),

		stopSandbox: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			const current = await settledFor(principal, sandbox.id);
			const keepMemory = body.keepMemory === true;
			if (keepMemory && !current.capabilities.pause) {
				throw new KantelError("not_supported", "Pausing with memory needs a microVM; stop an isolate instead");
			}
			if ((current.state === "stopped" && !keepMemory) || (current.state === "paused" && keepMemory)) {
				return sandboxView(current, principal);
			}
			// One in `error` on a host (its host lost while it ran, a stop that failed) is stopped too, without its memory:
			// its host ends its machine, or answers its disk where it has none running, rather than the stop being refused
			// until a resume. One in `error` that never got a host has nothing to stop.
			const stopsError = current.state === "error" && current.hostId !== undefined && !keepMemory;
			if (current.state !== "running" && !(current.state === "paused" && !keepMemory) && !stopsError) {
				throw new KantelError("conflict", `The sandbox is ${current.state}`);
			}
			const { work } = await beginStop(current, keepMemory, undefined, principal);
			if (body.wait === true) await work;
			else keepGoing(work);
			return sandboxView(await mustGetSandbox(sandbox.id), principal);
		},

		resumeSandbox: async (principal, { params, body }) => restart(principal, params.sandboxId, body, "resume"),

		forkSandbox: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox: source, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			return once(principal, "forkSandbox", { params, body, idempotencyKey }, async () => {
				const current = await settledFor(principal, source.id);
				const count = body.count ?? 1;
				let snapshot: StoredSnapshot | undefined;
				if (body.snapshotId !== undefined) {
					snapshot = await store.snapshots.get(body.snapshotId);
					if (snapshot === undefined || snapshot.sandboxId !== current.id) throw notFound("snapshot of this sandbox");
				} else if (current.state !== "running") {
					snapshot =
						current.latestSnapshotId === undefined ? undefined : await store.snapshots.get(current.latestSnapshotId);
					if (snapshot === undefined) throw new KantelError("conflict", "The sandbox has no snapshot to fork from");
				}
				const ref = snapshot === undefined ? undefined : readyRef(snapshot);
				// What they are: what the snapshot was taken of (an upgraded sandbox's snapshots from before are an isolate's),
				// or forked live, what the source is now.
				const type = snapshot?.sandboxType ?? current.type;
				const sameType = type === current.type;
				if (type === "isolate" && body.size !== undefined) {
					throw new KantelError("invalid", "Isolates have no size");
				}
				const account = await store.accounts.get(current.accountId);
				if (account?.kind === "personal" && body.visibility === "organisation") {
					throw new KantelError("invalid", "A personal account's sandboxes are always private");
				}
				await requireCapacity(current.accountId, count);
				const known = await ensureHosts();
				// Their pool: from a snapshot, the snapshot's (refused where its host has since gone to another), else the
				// source's, whose host they stay on.
				const forkPool =
					snapshot === undefined ? current.poolId : ((await poolOfSnapshot(snapshot, known)) ?? current.poolId);
				const hosts = requireHosts(
					known,
					current.accountId,
					type,
					current.hostLabels,
					true,
					await mayShare(principal),
					current.hostPin,
				);
				const forks: StoredSandbox[] = [];
				// Their machine, as every create decides it (`sandboxMachine`): from a snapshot, that of the sandbox it was taken
				// of (the source's now, for one from before snapshots kept it) unless `size` names another. Forked live, the
				// source's own, whatever `size` says: a host copies the running machine as it is.
				const copies = snapshot !== undefined && recordsMachine(snapshot) ? snapshot : current;
				const machine =
					type !== "microvm"
						? undefined
						: snapshot === undefined
							? sandboxMachine({ copies: current }, {}, [])
							: sandboxMachine(
									{
										copies,
										// Its snapshot is on the source's host, which another size is then made as: its preset, keeping a
										// copied disk bigger than the preset's own.
										on: await backend.capabilities().then((capabilities) =>
											copiedOn(
												capabilities.hosts.find((host) => host.id === current.hostId),
												capabilities.sizes,
											),
										),
									},
									// From a snapshot holding memory, only its own machine (`restoreAsked`), refused before any fork is stored.
									restoreAsked(
										{ id: snapshot.id, memory: await holdsMemory(snapshot), ...recordedMachine(snapshot) },
										body.size === undefined ? {} : { size: body.size },
									),
									[],
								);
				// What they will be given, where that is the machine they copy: on their records from the start, so a fork never
				// reads as having no machine (shown as the smallest size) while it starts. Their placements then say what they got.
				const resources = type === "microvm" ? copiedResources(copies, machine) : undefined;
				// The source's exposed ports, as they are now: each fork gets them once it runs (`copyPorts`).
				// Only for a caller who may open them (`access`): a port is exposed as its caller, and stops working once they
				// may not (`stillAllowed`), so one copied for a key without the scope would be listed but refuse everyone. Such a
				// key still forks; its forks get no ports.
				const forkCapabilities = sameType ? current.capabilities : ISOLATE_CAPABILITIES;
				const sourcePorts =
					forkCapabilities.ports && mayUse(principal, "access", role) ? current.ports.map((port) => ({ ...port })) : [];
				const grantee = encodeGrantee(principal);
				// One for them all, as their egress is read once for them all.
				const egressRevision = now();
				for (let index = 0; index < count; index++) {
					// Fresh placeholders: the parent's may be on the copied disk, and they stand for nothing in the fork.
					const placeholders: { [name: string]: string } = {};
					const env: { [name: string]: string } = { ...current.env };
					for (const [variable, parent] of Object.entries(current.placeholders ?? {})) {
						const own = newPlaceholder();
						placeholders[variable] = own;
						if (env[variable] === parent) env[variable] = own;
					}
					const name =
						body.name === undefined
							? `${current.name}-fork-${randomSlug(4)}`
							: count === 1
								? body.name
								: `${body.name}-${index + 1}`;
					forks.push({
						id: randomId("sbx"),
						accountId: current.accountId,
						name,
						subdomain: subdomainFor(name),
						type,
						size: machine?.size,
						...(machine?.shape === undefined ? {} : { shape: { ...machine.shape } }),
						...(resources === undefined ? {} : { resources: { ...resources } }),
						// An isolate asks for its source's memory, where its source is one; from an isolate's snapshot of a sandbox
						// since upgraded, the memory that isolate had, as its snapshot recorded it.
						...(type === "isolate" && sameType && current.shape !== undefined ? { shape: { ...current.shape } } : {}),
						...(type === "isolate" && sameType && current.resources !== undefined
							? { resources: current.resources }
							: {}),
						...(type === "isolate" && !sameType && snapshot?.resources !== undefined
							? {
									shape: { vcpus: 0, memoryMb: snapshot.resources.memoryMb },
									resources: { ...snapshot.resources },
								}
							: {}),
						// An isolate has no image: not the microVM's its source became.
						image: sameType ? current.image : undefined,
						state: "starting",
						visibility: account?.kind === "personal" ? "private" : (body.visibility ?? current.visibility),
						capabilities: forkCapabilities,
						labels: body.labels === undefined ? { ...current.labels } : { ...body.labels },
						autoStopMinutes: current.autoStopMinutes,
						idleStopMinutes: current.idleStopMinutes ?? null,
						source: { sandboxId: current.id, snapshotId: snapshot?.id },
						createdBy: actorOf(principal),
						createdAt: now(),
						ownerUserId: principal.userId,
						env,
						...environmentFields(environmentIdsOf(current)),
						...(current.envLayers === undefined ? {} : { envLayers: current.envLayers }),
						...(current.secretsFloor === undefined ? {} : { secretsFloor: current.secretsFloor }),
						...(current.signingFloor === undefined ? {} : { signingFloor: current.signingFloor }),
						...(current.pendingProvision === undefined ? {} : { pendingProvision: [...current.pendingProvision] }),
						grants: (current.grants ?? []).map(copyGrant),
						placeholders,
						egressRevision,
						hostLabels: { ...current.hostLabels },
						...(current.hostPin === undefined ? {} : { hostPin: current.hostPin }),
						...pooled(forkPool),
						runs: [],
						samples: [],
						ports: [],
						// A fork keeps its source's mounts, put in place afresh on its own machine.
						...(current.mounts === undefined ? {} : { mounts: pendingMounts(current.mounts), mountsAt: undefined }),
					});
				}
				const putForks = async () => {
					for (const fork of forks) await store.sandboxes.put(fork);
				};
				const dropForks = async () => {
					for (const fork of forks) await store.sandboxes.delete(fork.id);
				};
				if (snapshot === undefined) await putForks();
				else if (!(await adopt(snapshot.id, putForks, dropForks))) throw deletedMeanwhile();
				await holdAccount(principal, current.accountId, dropForks);
				// Each fork holds its own reference to the source's mounts' sources: checked once they are all stored, as a
				// create's are, so the source's delete (and the sources' deletes) can't leave one mounting what is gone.
				const first = forks[0];
				if (mounts !== undefined && first?.mounts !== undefined) {
					try {
						await mounts.holdSources(first);
					} catch (error) {
						for (const fork of forks) await store.sandboxes.delete(fork.id);
						throw error;
					}
				}
				for (const fork of forks) {
					await dropDeleted(fork);
					await emit("sandbox.created", fork.accountId, { sandbox: fork, data: { actor: actorOf(principal) } });
				}
				// Queued behind the source too, so it isn't stopped while its live disk is copied. The forks' egress is alike:
				// their placeholders differ, but not the variables they stand for.
				const egress = await bootEgressFor(current.accountId, forks[0] ?? current);
				// One target at a time, each placement recorded as it lands: a backend makes a batch's targets one by one, so
				// a failure part-way leaves the earlier ones made, and they must keep their host (a start or recovery uses that
				// machine) rather than be taken for never made (`neverPlaced`).
				const work = track([current.id, ...forks.map((fork) => fork.id)], async () => {
					for (const fork of forks) {
						const booted = await boot(
							fork.id,
							async () => {
								const [placement] = await backend.fork(
									{ sandboxId: current.id, ...(ref === undefined ? {} : { snapshot: ref }) },
									[
										{
											sandboxId: fork.id,
											accountId: fork.accountId,
											type: fork.type,
											subdomain: fork.subdomain,
											size: fork.size,
											...(fork.shape === undefined ? {} : { shape: fork.shape }),
											image: fork.image,
											env: fork.env,
											eligibleHosts: hosts,
											// Its pool, which its source's host (or its snapshot's) admits it only while in.
											...pooled(fork.poolId),
											...egress.spec(),
											...(fork.mounts === undefined ? {} : { mounts: backendMounts(fork.mounts) }),
										},
									],
								);
								if (placement === undefined) throw new KantelError("unavailable", "The fork was not placed");
								return placement;
							},
							undefined,
							{
								egressRevision,
								...egress.signing,
							},
						);
						// An environment attached to its source while stopped: its files and repositories, which the copied disk
						// never had.
						if (booted?.state === "running" && (booted.pendingProvision?.length ?? 0) > 0) {
							const provisioning = await provisionedAgain(principal, role, booted, true).catch(() => undefined);
							if (provisioning !== undefined)
								await provision(booted.id, provisioning.environments).catch(() => undefined);
						}
						// Best effort, as each port is: a failure here (its records' store down, say) leaves this fork running without
						// them, and never stops the batch's other forks booting.
						if (booted?.state === "running") await copyPorts(booted, sourcePorts, grantee).catch(() => undefined);
					}
				});
				if (body.wait === true) await work;
				else keepGoing(work);
				const items: Sandbox[] = [];
				for (const fork of forks) items.push(await sandboxView(await mustGetSandbox(fork.id), principal));
				return { items };
			});
		},

		upgradeSandbox: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			return once(principal, "upgradeSandbox", { params, body, idempotencyKey }, async () =>
				sandboxView(await upgradeIsolate(principal, role, sandbox.id, body), principal),
			);
		},

		planSandboxMove: async (principal, { params }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			return planMoveOf(principal, role, sandbox.id);
		},

		moveSandbox: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			return once(principal, "moveSandbox", { params, body, idempotencyKey }, async () =>
				sandboxView(await moveToHost(principal, role, sandbox.id, body), principal),
			);
		},

		recoverSandbox: async (principal, { params, idempotencyKey }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			// A running sandbox is recovered too, so a retry would restart it again: with the key it answers the first.
			return once(principal, "recoverSandbox", { params, idempotencyKey }, async () => {
				const current = await settledFor(principal, sandbox.id);
				if (current.state !== "running" && current.state !== "error") {
					throw new KantelError("conflict", `A ${current.state} sandbox is started or resumed, not recovered`);
				}
				if (current.moving !== undefined) throw movingConflict();
				const hosts = await hostsToBoot(principal, current);
				const fromSnapshot = await latestRef(current);
				requireSetupScope(principal, role, current);
				// Refused now, as its create would be; read again once it is starting, for an attach meanwhile.
				await provisionedAgain(principal, role, current);
				// A boot's egress is read afresh, so it gets a revision of its own: an update read before (from when it last ran,
				// say, still being retried) never equals it, and loses.
				// Never over a move begun since the read above (on another gateway): its stop and publish are its own.
				const began = await transition(
					current.id,
					current.state,
					(latest) =>
						withState(latest, "starting", {
							ports: [],
							egressRevision: later(latest.egressRevision),
							...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
							...bootLease(latest),
						}),
					(latest) => latest.moving === undefined,
				);
				if (!("moved" in began)) {
					if (began.lost.moving !== undefined) throw movingConflict();
					throw new KantelError("conflict", `The sandbox is ${began.lost.state}`);
				}
				const starting = began.moved;
				await holdStart(principal, began.was, starting);
				// Its lease is kept fresh from now, through its preparation, to its end.
				const heartbeat = bootHeartbeat(starting);
				let provisioning: Provisioning | undefined;
				let egress: Awaited<ReturnType<typeof bootEgressFor>>;
				try {
					provisioning = await provisionedAgain(principal, role, starting, true);
					// As written now it is starting: a change from here on moves its revision on, and its boot reconciles.
					egress = await bootEgressFor(starting.accountId, starting);
				} catch (error) {
					heartbeat.end();
					throw error;
				}
				keepGoing(
					heartbeat.over(() =>
						track([current.id], () =>
							bootProvisioned(
								current.id,
								() =>
									bootAgain(
										starting,
										{
											fromSnapshot,
											env: starting.env,
											eligibleHosts: hosts,
											...sizingOf(starting),
											...egress.spec(),
											...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
										},
										(options) => backend.recover(current.id, options),
									),
								provisioning,
								{
									egressRevision: starting.egressRevision,
									...egress.signing,
								},
							),
						),
					),
				);
				return sandboxView(starting, principal);
			});
		},

		restartSandboxOnLatest: async (principal, { params, idempotencyKey }) => {
			requireImagePatching();
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "sandboxes:write");
			// Once it is running again, a retry would stop and reboot it a second time: with the key it answers the first.
			return once(principal, "restartSandboxOnLatest", { params, idempotencyKey }, async () => {
				// Mid-lifecycle (another restart's boot, a stop, a delete): refused as it is, rather than waited for and then
				// restarted again over what that work did.
				if (sandbox.state === "starting" || sandbox.state === "stopping" || sandbox.state === "deleting") {
					throw new KantelError("conflict", `The sandbox is ${sandbox.state}`);
				}
				let current = await settledFor(principal, sandbox.id);
				if (
					current.state !== "running" &&
					current.state !== "stopped" &&
					current.state !== "paused" &&
					current.state !== "error"
				) {
					throw new KantelError("conflict", `The sandbox is ${current.state}`);
				}
				// One never placed is made again from its template (`bootAgain`), its setup run: checked before anything moves.
				requireSetupScope(principal, role, current);
				// Its lifecycle as checked here: the stop and the boot below are claimed only while nothing else (another restart, a
				// recovery, on any gateway) has moved it since, even if it is back in the state read.
				// Nor while it moves (on any gateway): its move's stop and boot are its own.
				if (current.moving !== undefined) throw movingConflict();
				const unmoved = (seen: StoredSandbox) => (latest: StoredSandbox) =>
					(latest.lifecycle ?? 0) === (seen.lifecycle ?? 0) && latest.moving === undefined;
				// A running one holds its place already; the hosts are checked before it is stopped, so a sandbox no host can
				// take now is refused as it is, not left stopped.
				if (current.state !== "running") await requireCapacity(current.accountId, 1);
				const hosts = requireHosts(
					await ensureHosts(),
					current.accountId,
					current.type,
					current.hostLabels,
					true,
					await mayShare(principal),
					current.hostPin,
				);
				// Where it is to land: the host images version the index's `stable` names, whatever base it reported (none, for
				// one from before image patching); a container's image (a digest) is its backend's to pick. Checked with the
				// machine its disk is on before anything stops, so a restart that can't get there (no stable host images in the
				// index, a host that isn't eligible, doesn't patch images, or hasn't taken that version yet) leaves the sandbox
				// as it is.
				await refreshBase();
				const onHostImages = current.base === undefined || baseImageOf(current.base) === HOST_BASE_IMAGE;
				const rebaseTo = onHostImages && baseIndex !== undefined ? hostImageChannel(baseIndex)?.version : undefined;
				const prepared = await backend.prepareRebase?.(current.id, {
					eligibleHosts: hosts,
					...(rebaseTo === undefined ? {} : { rebaseTo }),
				});
				// One recorded as `error` may still be running on its host (a boot that finished after its call gave up): it is
				// stopped as a running one is, since the host's start would otherwise find it running and not boot it anew.
				// Once this restart has stopped it, a move it then loses is `aborted` (409 too), not `conflict`: its key stays held
				// (`once`), so a retry never stops whatever started the sandbox since.
				let stoppedIt = false;
				if (current.state === "running" || (current.state === "error" && prepared?.running === true)) {
					// Its disk is saved first, as a stop saves it (without its memory, which a new base can't take): the boot below
					// starts from that snapshot. Waited for, as the boot needs it.
					const { work, stopping } = await beginStop(current, false, undefined, principal, unmoved(current));
					// Its stop has begun (its commands are ended): from here any failure is `aborted`, which keeps the key.
					stoppedIt = true;
					try {
						await work;
					} catch (error) {
						throw new KantelError("aborted", `The restart stopped part way: ${messageOf(error)}`);
					}
					current = await mustGetSandbox(current.id);
					// Stopped by this stop and nothing since: one step on from the `stopping` it wrote.
					if (current.state !== "stopped" || (current.lifecycle ?? 0) !== (stopping.lifecycle ?? 0) + 1) {
						throw new KantelError("aborted", `The sandbox is ${current.state}`);
					}
				}
				const fromSnapshot = await latestRef(current);
				// A boot's egress is read afresh, so it gets a revision of its own, as a recovery's does. A paused sandbox's memory
				// is let go: the machine boots cold on the new base.
				const began = await transition(
					current.id,
					current.state,
					(latest) =>
						withState(latest, "starting", {
							ports: [],
							pausedSnapshotId: undefined,
							egressRevision: later(latest.egressRevision),
							// Its mounts go with it, as a start's do, each pending until the boot says.
							...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
							// Paused: the commands its memory kept running go with that memory, once it has booted fresh
							// (`memoryDropping`, made `memoryDropped` as it is published).
							...(latest.state === "paused"
								? { memoryDropping: pausedMemoryGone("started afresh from its disk") }
								: {}),
							...bootLease(latest),
						}),
					unmoved(current),
				);
				if (!("moved" in began))
					throw new KantelError(stoppedIt ? "aborted" : "conflict", `The sandbox is ${began.lost.state}`);
				const starting = began.moved;
				await holdStart(principal, began.was, starting);
				const stopped = current;
				// Its lease is kept fresh from now, through its preparation, to its end.
				const heartbeat = bootHeartbeat(starting);
				let provisioning: Provisioning | undefined;
				let egress: Awaited<ReturnType<typeof bootEgressFor>>;
				try {
					// An environment attached while it was stopped: its files and repositories, once it runs.
					provisioning = await provisionedAgain(principal, role, starting, true);
					// As written now it is starting: a change from here on moves its revision on, and its boot reconciles.
					egress = await bootEgressFor(starting.accountId, starting);
				} catch (error) {
					heartbeat.end();
					throw error;
				}
				keepGoing(
					heartbeat.over(() =>
						track([stopped.id], () =>
							bootProvisioned(
								stopped.id,
								() =>
									bootAgain(
										stopped,
										{
											fromSnapshot,
											env: starting.env,
											eligibleHosts: hosts,
											// Its size and shape as recorded, as a start keeps them: only its base changes.
											...sizingOf(stopped),
											...egress.spec(),
											...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
											rebase: true,
											...(rebaseTo === undefined ? {} : { rebaseTo }),
										},
										(options) => backend.start(stopped.id, options),
									),
								provisioning,
								{
									egressRevision: starting.egressRevision,
									...egress.signing,
								},
							),
						),
					),
				);
				return sandboxView(starting, principal);
			});
		},

		// Without a key, a delete once it is done is `not_found`, as a deleted sandbox is. With one, a retry answers the first
		// call's answer: the check is inside, as a deleted sandbox isn't found, and the key is the caller's own.
		deleteSandbox: async (principal, { params, idempotencyKey }) =>
			once(principal, "deleteSandbox", { params, idempotencyKey }, async () => {
				const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:delete");
				let current = await settledFor(principal, sandbox.id);
				if (current.state === "deleted") return sandboxView(current, principal);
				// A move under way is settled first, so a delete never leaves one unsettled (its copy on another host unknown):
				// one another gateway is at is waited for by the caller; one gone quiet is settled here, and one that can't be
				// settled yet (a host it used away) is refused as it is, still moving. That is in any state: a running sandbox's
				// move leaves it running until it is stopped, and a stop or exit meanwhile leaves its move to be settled.
				if (current.moving !== undefined) {
					if (current.moving.heartbeatAt + UPGRADE_STALE_MS > now()) {
						throw new KantelError("conflict", "The sandbox is moving to another host; delete it once the move ends");
					}
					await settleStuckMove(current).catch(() => undefined);
					current = await mustGetSandbox(sandbox.id);
					if (current.moving !== undefined) {
						throw new KantelError(
							"unavailable",
							"The sandbox's move can't be settled yet (a host it used doesn't answer); delete it once it has been",
						);
					}
				}
				// A sandbox is deleted from any state, so the move is refused only once another call has deleted it. A delete
				// already under way (on another gateway, or one that died) is done again: destroying is idempotent, and only one
				// of them writes `deleted`.
				// Never over a move begun since the read above (on another gateway): that is refused as one seen would be.
				// What it was as it went `deleting`, which may have changed since the read above.
				let was = current.state;
				// A loss begun and not finished (`losing`, `lostEvent`) is settled first, the one way every caller does
				// (`settleLoss`): where a lost host's fence holds it, it is recorded lost, with its event, before it is deleted,
				// so a delete never consumes a fence without its loss. It never goes `deleting` over one, and one begun since the
				// read above (another gateway's pass) is settled too. A pass that finds it `deleting` begins none.
				const pending = (sandbox: StoredSandbox) => sandbox.losing !== undefined || sandbox.lostEvent !== undefined;
				let began: Awaited<ReturnType<typeof transition>> | undefined;
				for (let tries = 0; tries < 3; tries += 1) {
					if (pending(current)) {
						// Recorded lost, never made again on another host only to be deleted.
						await settleLoss(current, false);
						current = await mustGetSandbox(current.id);
					}
					began = await transition(
						current.id,
						NOT_DELETED,
						(latest) => {
							was = latest.state;
							return withState(latest, "deleting");
						},
						(latest) => latest.moving === undefined && !pending(latest),
					);
					if ("moved" in began || !pending(began.lost) || began.lost.state === "deleted") break;
					current = began.lost;
				}
				if (began === undefined) throw new KantelError("unavailable", "The sandbox couldn't be deleted; try again");
				if (!("moved" in began)) {
					if (pending(began.lost) && began.lost.state !== "deleted") {
						throw new KantelError("unavailable", "The sandbox's loss is still being recorded; delete it again shortly");
					}
					if (began.lost.moving !== undefined && began.lost.state !== "deleted") {
						throw new KantelError("conflict", "The sandbox is moving to another host; delete it once the move ends");
					}
					return sandboxView(began.lost, principal);
				}
				await track([current.id], async () => {
					await completeDelete(current, was, actorOf(principal));
				});
				return sandboxView(await mustGetSandbox(current.id), principal);
			}),

		getSandboxUsage: async (principal, { params, query }) => {
			await catchUpUsage();
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:read", true);
			// Its record moves only when the fallback's reading closed a 5-minute mean, which is kept in it.
			const current = (await readUsage(sandbox, FALLBACK_READ_GAP_MS)) ? await mustGetSandbox(sandbox.id) : sandbox;
			const kept = withPartial(current);
			const at = now();
			const intervalMs = (query.intervalSeconds ?? 300) * 1000;
			const since = Math.max(query.since ?? at - DAY_MS, current.createdAt - intervalMs);
			const rate = rateOf(current);
			const start = Math.max(since, at - 1000 * intervalMs);
			const points: computeSchema.SandboxUsagePoint[] = [];
			for (let from = start; from < at; from += intervalMs) {
				const to = Math.min(from + intervalMs, at);
				const seconds = runningMs(current.runs, from, to) / 1000;
				const mean = spanMean(kept, from, to);
				points.push({
					at: from,
					cpu: Math.min(1, mean.cpu),
					memoryMb: round(mean.memoryMb),
					runningSeconds: round(seconds),
					cost: round(costOf(current, from, to)),
					measured: mean.measured,
					...(mean.cpuMax === undefined ? {} : { cpuMax: Math.min(1, mean.cpuMax) }),
					...(mean.memoryMbMax === undefined ? {} : { memoryMbMax: round(mean.memoryMbMax) }),
					...(mean.diskMb === undefined ? {} : { diskUsedBytes: Math.round(mean.diskMb * MIB) }),
					...(mean.io === undefined ? {} : { ioPressure: Math.min(1, mean.io) }),
				});
			}
			const seconds = runningMs(current.runs, since, at) / 1000;
			return {
				sandboxId: current.id,
				intervalSeconds: intervalMs / 1000,
				points,
				totals: {
					runningSeconds: round(seconds),
					cpuSeconds: round(seconds * meanCpu(current, since, at)),
					cost: { currency: rates.currency, total: round(costOf(current, since, at)), ratePerHour: rate },
				},
				...peakView(peakOf(current)),
				...readingsView(current, query.since),
				...guestMemoryView(current.id),
			};
		},

		listSandboxUsage: async (principal, { query }) => {
			requireScope(principal, "sandboxes:read");
			await catchUpUsage();
			const hosts = hostsOnce();
			return {
				items: await eachSeen(query.since, async (id, since) => {
					const { sandbox } = await sandboxFor(principal, id, "sandboxes:read");
					// The fallback's reading runs a command in the sandbox: the next poll has it, so one slow sandbox holds up none.
					keepGoing(readUsage(sandbox, FALLBACK_READ_GAP_MS, hosts));
					return { sandboxId: sandbox.id, ...readingsView(sandbox, since) };
				}),
			};
		},

		// Commands and files.

		runCommand: async (principal, { params, body, idempotencyKey }, request) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "exec");
			const started = await once(principal, "runCommand", { params, body, idempotencyKey }, async () => {
				let rerun: StoredCommand | undefined;
				// An isolate with `autoUpgrade` whose command needed a microVM: upgraded, and the command run again there,
				// once, where it ran (`/workspace` is the same files in the microVM), before the first is recorded as ended,
				// with the run again's ID (`rerunAs`). A detached one's run again is detached too, and followed by its ID.
				// Whichever command's upgrade made the microVM: one that ran in the isolate with it (`command.autoUpgrade`),
				// whose answer comes once another's upgrade has begun or ended, is run again in that microVM, still opted in.
				const beforeEnd = async (command: StoredCommand, result: ExecResult) => {
					// Only what the isolate's runtime says: an inferred one is text the command may have printed.
					if (result.needsMicrovm === undefined || result.needsMicrovm.inferred === true) return undefined;
					if (command.autoUpgrade !== true) return undefined;
					// Another command's upgrade under way (on another gateway, whose queue this one doesn't see): its outcome is
					// waited for as a command's is, start hold after start hold, for up to half the time a reader holds this
					// command's end for it (`RERUN_CLAIM_MS`), by the clock, then read again.
					const waitOutUpgrade = async () => {
						let latest = await store.sandboxes.get(sandbox.id);
						const until = Date.now() + RERUN_CLAIM_MS / 2;
						while (latest?.upgrading !== undefined && Date.now() < until) {
							await requireRunning(principal, sandbox.id).catch(() => delay(startPollMs).done);
							latest = await store.sandboxes.get(sandbox.id);
						}
						return latest;
					};
					const latest = await waitOutUpgrade();
					if (latest?.autoUpgrade !== true) return undefined;
					if (latest.type !== "isolate" && latest.upgradedFrom === undefined) return undefined;
					// Claimed before the upgrade, so another reader of its end leaves it to this one.
					const claimed = await store.commands.update(command.id, (stored) =>
						stored.state === "running" ? { ...stored, rerunPending: stored.rerunPending ?? now() } : undefined,
					);
					if (claimed === undefined) return undefined;
					try {
						// Into what it names, read afresh: a saved snapshot saved again under the name gives its newest.
						await upgradeIsolate(
							principal,
							role,
							sandbox.id,
							latest.autoUpgradeFrom === undefined ? {} : { from: latest.autoUpgradeFrom },
						);
					} catch (error) {
						// Another command's upgrade began between the read above and this one's (`conflict` while it starts): its
						// outcome is waited for, and its microVM, if it made one, runs this command again too, still opted in.
						const after =
							error instanceof KantelError && error.code === "conflict" ? await waitOutUpgrade() : undefined;
						if (after?.type === "isolate" || after?.upgradedFrom === undefined || after.autoUpgrade !== true) {
							// The isolate is as it was: the command's answer stands, saying why it wasn't upgraded.
							return { note: `kantel: the isolate couldn't be upgraded to a microVM: ${messageOf(error)}\n` };
						}
					}
					// Run again only if it wasn't killed while its sandbox upgraded (the upgrade stands either way): its run
					// again's ID is written first, while it still runs, so a kill from then on reaches that run too.
					const rerunId = randomId("cmd");
					const fenced = await store.commands.update(command.id, (stored) =>
						stored.state === "running" ? { ...stored, rerunStarting: rerunId } : undefined,
					);
					if (fenced?.rerunStarting !== rerunId) return undefined;
					rerun = await runCommandOnce(
						principal,
						sandbox.id,
						{ ...body, cwd: command.cwd },
						{ rerunOf: command.id, id: rerunId },
					);
					return { rerunAs: rerun.id };
				};
				const first = await runCommandOnce(principal, sandbox.id, body, { beforeEnd });
				return commandView(rerun ?? first);
			});
			if (started.state !== "running" || body.detached !== true || (body.waitMs ?? 0) === 0) return started;
			// Held only once its start is kept under its key, so a retry after a dropped connection waits for the same command.
			// Whatever keeps it from being held (too many are), it has started: its caller follows it.
			const held = await follows
				.follow({
					caller: encodeGrantee(principal),
					read: followedBy(principal, sandbox.id, started.id),
					offsets: {},
					waitMs: body.waitMs ?? 0,
					signal: request.signal,
				})
				.catch(() => undefined);
			return held === undefined ? started : commandView(held.command);
		},

		listCommands: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			const { offset, size } = parsePage(query.limit, query.cursor);
			let pageItems: StoredCommand[];
			let nextCursor: string | undefined;
			if (store.listCommandsPage !== undefined) {
				const page = await store.listCommandsPage(sandbox.id, { offset, limit: size });
				pageItems = page.items;
				if (page.hasMore) nextCursor = btoa(String(offset + size));
			} else {
				const page = paginate(
					newestFirst(
						(await store.commands.list({ sandboxId: sandbox.id })).map((command) => ({
							...command,
							createdAt: command.startedAt,
						})),
					),
					query.limit,
					query.cursor,
				);
				pageItems = page.items;
				nextCursor = page.nextCursor;
			}
			// A detached command no gateway here follows is brought up to date from its backend first, as getCommand does.
			const items = await Promise.all(pageItems.map((command) => fetchedCommand(command)));
			return { items: items.map(commandView), nextCursor };
		},
		getCommand: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			const command = await store.commands.get(params.commandId);
			if (command === undefined || command.sandboxId !== sandbox.id) throw notFound("command");
			const fetched = await fetchedCommand(command);
			// Following a command that still runs (`kantel exec --attach`, an MCP client's `command_get`) is a use.
			if (fetched.state === "running") noteActivity(sandbox.id);
			return commandView(fetched);
		},

		readCommandOutput: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			const stored = await store.commands.get(params.commandId);
			if (stored === undefined || stored.sandboxId !== sandbox.id) throw notFound("command");
			const command = await fetchedCommand(stored);
			if (command.state === "running") noteActivity(sandbox.id);
			const stream = query.stream ?? "stdout";
			const encoding = query.encoding ?? "utf8";
			const range = { offset: query.offset ?? 0, length: Math.min(query.length ?? MAX_FILE_BYTES, MAX_FILE_BYTES) };
			const answer = (part: CommandOutputPart) => ({
				commandId: command.id,
				stream,
				encoding,
				content:
					encoding === "base64" ? bytesToBase64(part.bytes) : decodeUtf8(part.bytes, `${command.id}'s ${stream}`),
				offset: part.offset,
				size: part.size,
				ended: part.ended,
				truncated: part.truncated,
				limit: part.limit,
			});
			// Its sandbox may keep it all (a microVM's guest agent, on its disk), read while it runs, as files are: from there
			// whenever it can, so one reader's offsets stay the sandbox's bytes. Stopped, the record answers for a command that
			// exited (its end its backend's own) with none of it cut; anything else needs the sandbox running.
			// A record with U+FFFD may stand for bytes that weren't UTF-8 (its host's JSON replaced them), so its offsets
			// wouldn't be the sandbox's: it doesn't answer for it.
			const whole =
				(command.state === "exited" || command.state === "timed_out") &&
				!command.truncated &&
				!command.stdout.includes("\uFFFD") &&
				!command.stderr.includes("\uFFFD");
			const read = sandbox.type === "isolate" ? undefined : backend.commandOutput?.bind(backend);
			if (read !== undefined && (sandbox.state === "running" || !whole)) {
				await requireRunning(principal, sandbox.id);
				try {
					return answer(await read(sandbox.id, command.id, stream, range));
				} catch (error) {
					// A sandbox that keeps none (an older kantel-host or guest agent), or none of this command (it ran on one).
					if (!(error instanceof KantelError && (error.code === "not_supported" || error.code === "not_found"))) {
						throw error;
					}
				}
			}
			return answer(recordedOutput(command, stream, range));
		},

		followCommand: async (principal, { params, query }, request) => {
			const followed = await follows.follow({
				caller: encodeGrantee(principal),
				read: followedBy(principal, params.sandboxId, params.commandId),
				offsets: { stdout: query.stdoutOffset, stderr: query.stderrOffset },
				waitMs: query.waitMs ?? computeSchema.FOLLOW_DEFAULT_WAIT_MS,
				signal: request.signal,
			});
			const { stdout: _stdout, stderr: _stderr, truncated: _truncated, ...command } = commandView(followed.command);
			return {
				command,
				...(followed.stdout === undefined ? {} : { stdout: followed.stdout }),
				...(followed.stderr === undefined ? {} : { stderr: followed.stderr }),
			};
		},

		killCommand: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			const stored = await store.commands.get(params.commandId);
			if (stored === undefined || stored.sandboxId !== sandbox.id) throw notFound("command");
			return commandView(await killStored(sandbox.id, stored));
		},
		readFile: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "files");
			await requireRunning(principal, sandbox.id);
			const path = resolvePath(query.path, homeFor(sandbox.type));
			const ranged = query.offset !== undefined || query.length !== undefined;
			const offset = query.offset ?? 0;
			// Without a range, a file over 1 MiB is refused: one more byte is enough to tell, and the host sends no more.
			const length = ranged ? Math.min(query.length ?? MAX_FILE_BYTES, MAX_FILE_BYTES) : MAX_FILE_BYTES + 1;
			const { bytes, size } = await backend.readFile(sandbox.id, path, { offset, length });
			if (!ranged && size > MAX_FILE_BYTES) {
				throw new KantelError("invalid", `${path} is larger than 1 MiB; read it in parts with offset and length`);
			}
			const encoding = query.encoding ?? "utf8";
			return {
				path,
				encoding,
				content: encoding === "base64" ? bytesToBase64(bytes) : decodeUtf8(bytes, path),
				size,
				...(ranged ? { offset: Math.min(offset, size) } : {}),
			};
		},

		writeFile: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "files");
			await requireRunning(principal, sandbox.id);
			const path = resolvePath(body.path, homeFor(sandbox.type));
			refuseInMount(sandbox, path);
			const bytes = body.encoding === "base64" ? base64ToBytes(body.content) : new TextEncoder().encode(body.content);
			if (bytes.byteLength > MAX_FILE_BYTES) throw new KantelError("invalid", "A file written here is at most 1 MiB");
			let mode: number | undefined;
			if (body.mode !== undefined) {
				if (!/^0?[0-7]{3,4}$/.test(body.mode)) throw new KantelError("invalid", "mode must be octal, such as 0755");
				mode = Number.parseInt(body.mode, 8);
			}
			return fileEntry(await backend.writeFile(sandbox.id, path, bytes, mode));
		},

		writeFilePart: async (principal, { params, query }, request) => {
			const { sandbox, running, path } = await filePartsTarget(principal, params.sandboxId, query.path);
			if (request.body === null) throw new KantelError("invalid", "Send the part as the request's body");
			if (backend.writeFilePart === undefined) throw partsUnsupported(sandbox);
			const limit = Math.min(computeSchema.MAX_FILE_PART_BYTES, computeSchema.MAX_FILE_PARTS_BYTES - query.offset);
			const { size } = await backend.writeFilePart(
				running.id,
				path,
				query.upload,
				query.offset,
				request.body.pipeThrough(atMost(limit)),
			);
			return { path, upload: query.upload, offset: query.offset, size };
		},

		completeFileParts: async (principal, { params, body }) => {
			const { sandbox, running, path } = await filePartsTarget(principal, params.sandboxId, body.path);
			if (backend.completeFileParts === undefined) throw partsUnsupported(sandbox);
			let mode: number | undefined;
			if (body.mode !== undefined) {
				mode = /^0?[0-7]{3}$/.test(body.mode) ? Number.parseInt(body.mode, 8) : 0;
				// 0 would read as no mode given, and the file would be 0644.
				if (mode === 0) throw new KantelError("invalid", "mode must be octal permissions, such as 0755, not 0000");
			}
			return fileEntry(
				await backend.completeFileParts(running.id, path, body.upload, body.size, body.sha256.toLowerCase(), mode),
			);
		},

		abortFileParts: async (principal, { params, query }) => {
			const { sandbox, running, path } = await filePartsTarget(principal, params.sandboxId, query.path);
			if (backend.abortFileParts === undefined) throw partsUnsupported(sandbox);
			await backend.abortFileParts(running.id, path, query.upload);
			return undefined;
		},

		deleteFile: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "files");
			await requireRunning(principal, sandbox.id);
			const path = resolvePath(query.path, homeFor(sandbox.type));
			const touching = mountsTouching(sandbox.mounts, path);
			if (touching.length > 0) {
				throw new KantelError("conflict", `${path} is in or over the read-only mount at ${touching[0]?.path}`);
			}
			await backend.deleteFile(sandbox.id, path);
			return undefined;
		},

		listFiles: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "files");
			await requireRunning(principal, sandbox.id);
			const path = resolvePath(query.path ?? homeFor(sandbox.type), homeFor(sandbox.type));
			const page = paginate(await backend.listFiles(sandbox.id, path), query.limit, query.cursor);
			return { path, items: page.items.map(fileEntry), nextCursor: page.nextCursor };
		},

		// Read from the sandbox's machine when asked (its guest agent samples its CPU for half a second) and kept nowhere. A
		// metrics dialog asks every few seconds while it's open, so it isn't a use of the sandbox: unlike `requireRunning`,
		// it neither waits for a start nor notes activity, which would hold off the sandbox's idle stop.
		listSandboxProcesses: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			if (sandbox.type === "isolate") {
				throw new KantelError(
					"not_supported",
					"An isolate's processes aren't listed: it shares its runtime with the account's other isolates",
				);
			}
			if (backend.processes === undefined) {
				throw new KantelError("not_supported", "This deployment's sandboxes can't list their processes");
			}
			if (sandbox.state !== "running") throw sandboxNotRunning(sandbox, apiBasePath);
			await requireHostReachable(sandbox);
			const { processes, total } = await backend.processes(sandbox.id, query.limit ?? 10);
			return {
				items: processes.map(({ pid, command, cpuPercent, memoryBytes }) => ({
					pid,
					command,
					cpuPercent,
					memoryBytes,
				})),
				total,
			};
		},

		// Ports, desktop, browser and SSH.

		listPorts: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			return { items: [...sandbox.ports] };
		},

		exposePort: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			if (!sandbox.capabilities.ports) throw new KantelError("not_supported", "This sandbox can't expose ports");
			// A gated port's URL holds its token, which each expose replaces: its answer is kept sealed.
			const secret = body.public === true ? {} : { secret: true as const };
			return once(
				principal,
				"exposePort",
				{ params, body, idempotencyKey },
				async () => {
					const current = await requireRunning(principal, sandbox.id);
					const isPublic = body.public === true;
					const existing = current.ports.find((entry) => entry.port === body.port);
					// A public port's URL holds no secret, so exposing it again answers it as it is. A gated port's token is shown
					// once and kept only as a hash, so exposing it again gives it a new one, ending the old.
					if (existing?.public && isPublic) return existing;
					const { url } = await backend.exposePort(current.id, body.port, {
						public: isPublic,
						subdomain: current.subdomain,
						grantee: encodeGrantee(principal),
					});
					const exposed: computeSchema.ExposedPort = {
						port: body.port,
						url,
						public: isPublic,
						createdAt: existing?.createdAt ?? now(),
					};
					await patchSandbox(current.id, (latest) => ({
						...latest,
						ports: [
							...latest.ports.filter((entry) => entry.port !== body.port),
							{ ...exposed, url: withoutPortToken(url) },
						],
					}));
					return exposed;
				},
				secret,
			);
		},

		hidePort: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			const current = await settledFor(principal, sandbox.id);
			const port = Number(params.port);
			if (!current.ports.some((entry) => entry.port === port)) throw notFound("exposed port");
			await backend.hidePort(current.id, port);
			await patchSandbox(current.id, (latest) => ({
				...latest,
				ports: latest.ports.filter((entry) => entry.port !== port),
			}));
			return undefined;
		},

		openSsh: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			if (!sandbox.capabilities.ssh) throw new KantelError("not_supported", "SSH needs a microVM; this is an isolate");
			const current = await requireRunning(principal, sandbox.id);
			const ttlMinutes = body.ttlMinutes ?? ACCESS_TTL_MINUTES;
			const grant = await backend.openSsh(current.id, {
				ttlMinutes,
				grantee: encodeGrantee(principal),
				...(body.publicKey === undefined ? {} : { publicKey: body.publicKey }),
			});
			return {
				host: grant.host,
				port: grant.port,
				user: grant.user,
				command: grant.command ?? `ssh -p ${grant.port} ${grant.user}@${grant.host}`,
				...(grant.proxyUrl === undefined ? {} : { proxyUrl: grant.proxyUrl }),
				privateKey: grant.privateKey,
				hostKeyFingerprint: grant.hostKeyFingerprint,
				expiresAt: now() + ttlMinutes * 60_000,
			};
		},

		openDesktop: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			requireScreen(sandbox, "desktop");
			const current = await requireRunning(principal, sandbox.id);
			// Again once it's placed: a new sandbox's image reports what it has only then.
			requireScreen(current, "desktop");
			const ttlMinutes = body.ttlMinutes ?? ACCESS_TTL_MINUTES;
			const viewOnly = body.viewOnly === true;
			const access = await backend.openDesktop(current.id, { viewOnly, ttlMinutes, grantee: encodeGrantee(principal) });
			return { url: access.url, embedUrl: access.embedUrl, viewOnly, expiresAt: now() + ttlMinutes * 60_000 };
		},

		openBrowser: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "access");
			requireScreen(sandbox, "browser");
			const current = await requireRunning(principal, sandbox.id);
			requireScreen(current, "browser");
			const ttlMinutes = body.ttlMinutes ?? ACCESS_TTL_MINUTES;
			const viewOnly = body.viewOnly === true;
			// The browser alone where the machine runs it on its own surface, as the backend finds it there (not the image's
			// report, which another boot of it made); else the desktop it runs on.
			const access = await backend.openBrowser(current.id, { viewOnly, ttlMinutes, grantee: encodeGrantee(principal) });
			return {
				url: access.url,
				embedUrl: access.url,
				cdpUrl: access.cdpUrl,
				surface: access.surface ?? "desktop",
				viewOnly,
				expiresAt: now() + ttlMinutes * 60_000,
			};
		},

		// Snapshots.

		listSnapshots: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "snapshots:read", role);
			const { offset, size } = parsePage(query.limit, query.cursor);
			// Cache per-sandbox visibility within this call so repeated automatic snapshots don't re-read the sandbox or role.
			const seen = new Map<string, boolean>();
			const canSeeListed = async (snapshot: StoredSnapshot): Promise<boolean> => {
				if (snapshot.kind === "saved" || snapshot.sandboxId === undefined) return true;
				let visible = seen.get(snapshot.sandboxId);
				if (visible === undefined) {
					const sandbox = await store.sandboxes.get(snapshot.sandboxId);
					visible = sandbox === undefined || (await canSee(principal, sandbox, role));
					seen.set(snapshot.sandboxId, visible);
				}
				return visible;
			};
			let pageItems: StoredSnapshot[];
			let nextCursor: string | undefined;
			let allForMemory: StoredSnapshot[] | undefined;
			if (store.listSnapshotsPage !== undefined) {
				pageItems = [];
				let skipped = 0;
				let hasMore = false;
				let after: NewestCursor | undefined;
				let first = true;
				for (;;) {
					const remaining = offset - skipped + size + 1 - pageItems.length;
					const batchLimit = first ? Math.min(200, Math.max(remaining, 1)) : Math.min(200, Math.max(remaining * 2, 50));
					first = false;
					const batch = await store.listSnapshotsPage(
						{
							accountId: account.id,
							...(query.sandboxId !== undefined ? { sandboxId: query.sandboxId } : {}),
							...(query.kind !== undefined ? { kind: query.kind } : {}),
						},
						{ limit: batchLimit, after },
					);
					for (const snapshot of batch.items) {
						if (snapshot.accountId !== account.id) continue;
						if (query.kind !== undefined && snapshot.kind !== query.kind) continue;
						if (query.sandboxId !== undefined && snapshot.sandboxId !== query.sandboxId) continue;
						if (snapshot.state === "deleting") continue;
						if (!(await canSeeListed(snapshot))) continue;
						if (skipped < offset) {
							skipped++;
							continue;
						}
						if (pageItems.length < size) {
							pageItems.push(snapshot);
						} else {
							hasMore = true;
							break;
						}
					}
					if (hasMore || batch.next === undefined) break;
					after = batch.next;
				}
				if (hasMore) nextCursor = btoa(String(offset + size));
			} else {
				const visible: StoredSnapshot[] = [];
				// When a sandbox is named, seek by sandboxId (compute_api_records_by_sandbox) rather than reading every
				// snapshot in the account; otherwise seek by (accountId, kind).
				const all =
					query.sandboxId !== undefined
						? await store.snapshots.list({ sandboxId: query.sandboxId })
						: await store.snapshots.list({
								accountId: account.id,
								...(query.kind !== undefined ? { kind: query.kind } : {}),
							});
				if (query.sandboxId === undefined && query.kind === undefined) allForMemory = all;
				for (const snapshot of all) {
					if (snapshot.accountId !== account.id) continue;
					if (query.kind !== undefined && snapshot.kind !== query.kind) continue;
					if (query.sandboxId !== undefined && snapshot.sandboxId !== query.sandboxId) continue;
					if (snapshot.state === "deleting") continue;
					if (await canSeeListed(snapshot)) visible.push(snapshot);
				}
				const page = paginate(newestFirst(visible), query.limit, query.cursor);
				pageItems = page.items;
				nextCursor = page.nextCursor;
			}
			const uses = pageItems.length === 0 ? new Map<string, number>() : await usesIn(account.id);
			// The bytes that hold memory (`holdsMemory`): derive from `allForMemory` when the account's whole snapshot list
			// was already read (memory store); otherwise resolve missing refs in bounded bulk reads (indexed on SQLite).
			let memoryRefs: Set<string>;
			if (allForMemory !== undefined) {
				memoryRefs = new Set(
					allForMemory.flatMap((snapshot) => (snapshot.memory && snapshot.ref ? [snapshot.ref] : [])),
				);
			} else {
				const missingRefs = [
					...new Set(pageItems.flatMap((snapshot) => (!snapshot.memory && snapshot.ref ? [snapshot.ref] : []))),
				];
				memoryRefs = new Set();
				for (let from = 0; from < missingRefs.length; from += 80) {
					const chunk = missingRefs.slice(from, from + 80);
					for (const snapshot of await store.snapshots.list({ memory: true }, { ref: chunk })) {
						if (snapshot.ref !== undefined) memoryRefs.add(snapshot.ref);
					}
				}
			}
			const items = pageItems.map((snapshot) =>
				snapshotView(
					{
						...snapshot,
						memory: snapshot.memory || (snapshot.ref !== undefined && memoryRefs.has(snapshot.ref)),
					},
					uses.get(snapshot.id) ?? 0,
				),
			);
			return { items, nextCursor };
		},

		takeSnapshot: async (principal, { params, body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "snapshots:write");
			return once(principal, "takeSnapshot", { params, body, idempotencyKey }, async () => {
				const current = await requireRunning(principal, sandbox.id);
				const taken = await backend.takeSnapshot(current.id, { memory: body.memory === true });
				await requireSameTier(current, taken);
				const at = now();
				const snapshot: StoredSnapshot = {
					id: randomId("snap"),
					accountId: current.accountId,
					kind: "automatic",
					description: body.description,
					...(body.labels === undefined ? {} : { labels: body.labels }),
					sandboxId: current.id,
					sandboxType: current.type,
					state: "ready",
					trigger: "manual",
					memory: taken.memory === true,
					...recordedMachine(current),
					sizeBytes: taken.sizeBytes,
					createdAt: at,
					takenAt: at,
					createdBy: actorOf(principal),
					expiresAt: at + AUTOMATIC_SNAPSHOT_TTL_MS,
					ref: taken.ref,
					...(taken.hostId === undefined ? {} : { hostId: taken.hostId }),
					...(taken.base === undefined ? {} : { base: taken.base }),
					...madeOnOf(taken),
					...pooled(await poolOfTaken(current, taken.ref)),
				};
				await store.snapshots.put(snapshot);
				await holdSnapshot(snapshot);
				// What it resumes from, only while it is still what the snapshot is of (an upgrade since makes it a microVM).
				await patchSandbox(current.id, (latest) =>
					latest.type === snapshot.sandboxType
						? { ...latest, latestSnapshotId: snapshot.id, latestSnapshotAt: snapshot.createdAt }
						: undefined,
				);
				return snapshotView(snapshot);
			});
		},

		saveSnapshot: async (principal, { body, idempotencyKey }) => {
			const { sandbox } = await sandboxFor(principal, body.sandboxId, "snapshots:write");
			// A retry would be `conflict` on its own name, or with `replace` save it again and delete the first.
			return once(principal, "saveSnapshot", { body, idempotencyKey }, async () => {
				// Its host away: refused before waiting behind what's queued on it (a stop waits minutes for the host).
				await requireHostReachable(sandbox);
				const current = await settledFor(principal, sandbox.id);
				// Not a refused save of the name still having its bytes deleted (`withdrawSave`).
				const [existing] = (
					await store.snapshots.list({ accountId: current.accountId, kind: "saved", name: body.name })
				).filter((saved) => saved.state !== "deleting");
				if (existing !== undefined && body.replace !== true) {
					throw new KantelError("conflict", `A saved snapshot is already named ${body.name}`);
				}
				// A history entry, or a stopped sandbox's newest snapshot: its bytes kept under a ref of the saved snapshot's
				// own (`keepSnapshot`), since a host prunes automatic snapshots, and removes them with their sandbox. The
				// entry stays in the sandbox's history, automatic, on its own ref.
				const source =
					body.snapshotId !== undefined
						? await store.snapshots.get(body.snapshotId)
						: current.state === "running" || current.latestSnapshotId === undefined
							? undefined
							: await store.snapshots.get(current.latestSnapshotId);
				if (body.snapshotId !== undefined && (source === undefined || source.sandboxId !== current.id)) {
					throw notFound("snapshot of this sandbox");
				}
				// What its bytes are of: a copied snapshot's own (an upgraded sandbox's from before are an isolate's), else what
				// the sandbox is now.
				const type = source?.sandboxType ?? current.type;
				if (body.minMemoryMb !== undefined && body.minMemoryMb > 0 && type !== "microvm") {
					throw new KantelError("invalid", "Only a microVM's snapshot takes minMemoryMb");
				}
				// The least memory a sandbox made from it may have: as given, 0 for none, else the one it replaces keeps its own.
				const minMemoryMb =
					body.minMemoryMb === undefined ? existing?.minMemoryMb : body.minMemoryMb > 0 ? body.minMemoryMb : undefined;
				if (existing === undefined && limits.savedSnapshots !== undefined) {
					const saved = (await store.snapshots.list({ accountId: current.accountId, kind: "saved" })).filter(
						(record) => record.state !== "deleting",
					);
					if (saved.length >= limits.savedSnapshots) {
						throw new KantelError("exhausted", `The account may keep ${limits.savedSnapshots} saved snapshots`);
					}
				}
				let ref: string;
				// The host its bytes were taken on, where the backend said: where its ref names none, its first holder.
				let takenOn: string | undefined;
				let sizeBytes: number | undefined;
				// All its files take, shared ones included: what the host's limit counts it at.
				let fullSizeBytes: number | undefined;
				// The base its disk is on, from what it is saved from: kept so a template made from it shows how far behind it is.
				let base: string | undefined;
				// Whether the bytes hold memory: a copied snapshot's own say, or the host's for one taken now.
				let memory = false;
				// What its memory was made on, where its host said.
				let made: SnapshotMadeOn = {};
				// When the bytes were taken: a copied snapshot's own time (its source's, for one saved before this was kept), else now.
				let takenAt: number | undefined;
				// The machine of the sandbox when the bytes were taken: a copied snapshot's own, where it records one, else the
				// sandbox's where it is still what they were taken of (an isolate's records none).
				let machine = type === current.type ? recordedMachine(current) : {};
				if (source !== undefined) {
					const from = readyRef(source);
					await requireSnapshotHostReachable(from);
					const kept = await backend.keepSnapshot?.(from);
					// Sharing its source's bytes, it names them as its source does.
					ref = kept?.ref ?? source.ref ?? from;
					takenOn = kept === undefined ? source.hostId : kept.hostId;
					// Its new bytes are recorded (`admitSave`) whatever happens here: a size not worked out is its whole size.
					sizeBytes =
						kept === undefined ? source.sizeBytes : await keptSize(kept, existing).catch(() => kept.sizeBytes);
					// Sharing its source's ref: the source's full size, where recorded (else read from the host when counted).
					fullSizeBytes = kept === undefined ? source.fullSizeBytes : kept.sizeBytes;
					base = kept?.base ?? source.base;
					made = madeOnOf(kept?.runtime === undefined ? source : kept);
					memory = kept?.memory ?? (await holdsMemory(source));
					takenAt = source.takenAt ?? (source.kind === "automatic" ? source.createdAt : undefined);
					if (recordsMachine(source)) machine = recordedMachine(source);
				} else if (current.state === "running") {
					// Its host went while the save waited.
					await requireHostReachable(current);
					// At the host's limit already: nothing is taken.
					const full = await savedBytesOver(current.accountId, current.hostId, existing);
					if (full !== undefined) throw full;
					const taken = await backend.takeSnapshot(current.id, { memory: body.memory === true });
					await requireSameTier(current, taken);
					ref = taken.ref;
					takenOn = taken.hostId;
					sizeBytes = await keptSize(taken, existing).catch(() => taken.sizeBytes);
					fullSizeBytes = taken.sizeBytes;
					base = taken.base;
					made = madeOnOf(taken);
					memory = taken.memory === true;
				} else {
					throw new KantelError("conflict", "The sandbox has no state to save yet");
				}
				const savedAt = now();
				// Stored and counted before it's let through, so saves at once can't pass the limit together; refused, its
				// new bytes go again (a shared source's stay).
				const snapshot: StoredSnapshot = {
					id: randomId("snap"),
					accountId: current.accountId,
					kind: "saved",
					name: body.name,
					description: body.description,
					...(body.labels === undefined ? {} : { labels: body.labels }),
					sandboxId: current.id,
					sandboxType: type,
					state: "ready",
					trigger: "save",
					memory,
					...machine,
					...(minMemoryMb === undefined ? {} : { minMemoryMb }),
					sizeBytes,
					...(fullSizeBytes === undefined ? {} : { fullSizeBytes }),
					createdAt: savedAt,
					...(source === undefined ? { takenAt: savedAt } : takenAt === undefined ? {} : { takenAt }),
					createdBy: actorOf(principal),
					ref,
					...(takenOn === undefined ? {} : { hostId: takenOn }),
					...(base === undefined ? {} : { base }),
					...made,
					// A copy's is its source's: the pool it was taken in.
					...pooled(source?.poolId ?? (await poolOfTaken(current, ref))),
				};
				await admitSave(snapshot, existing);
				await holdSnapshot(snapshot);
				if (existing !== undefined) {
					await forgetSnapshot(existing);
					await releaseRef(existing);
					await emit("snapshot.deleted", existing.accountId, {
						snapshotId: existing.id,
						data: { name: existing.name, actor: actorOf(principal) },
					});
				}
				await emit("snapshot.saved", snapshot.accountId, {
					snapshotId: snapshot.id,
					data: { name: snapshot.name, actor: actorOf(principal) },
				});
				return snapshotView(snapshot);
			});
		},

		getSnapshot: async (principal, { params }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			const uses = (await usesIn(snapshot.accountId)).get(snapshot.id) ?? 0;
			const memory = await holdsMemory(snapshot);
			const hosts = await snapshotHostsView(principal, { ...snapshot, memory });
			return { ...snapshotView({ ...snapshot, memory }, uses), ...(hosts === undefined ? {} : { hosts }) };
		},

		listSnapshotFiles: async (principal, { params, query }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			const home = homeFor(snapshot.sandboxType);
			const path = resolvePath(query.path ?? home, home);
			const ref = readyRef(snapshot);
			// Its files are on its host: refused at once while that's away (its record and history are still answered).
			await requireSnapshotHostReachable(ref);
			const page = paginate(await backend.listSnapshotFiles(ref, path), query.limit, query.cursor);
			return { path, items: page.items.map(fileEntry), nextCursor: page.nextCursor };
		},

		readSnapshotFile: async (principal, { params, query }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:read");
			const path = resolvePath(query.path, homeFor(snapshot.sandboxType));
			const ref = readyRef(snapshot);
			await requireSnapshotHostReachable(ref);
			const bytes = await backend.readSnapshotFile(ref, path);
			if (bytes.byteLength > MAX_FILE_BYTES) throw new KantelError("invalid", `${path} is larger than 1 MiB`);
			const encoding = query.encoding ?? "utf8";
			return {
				path,
				encoding,
				content: encoding === "base64" ? bytesToBase64(bytes) : decodeUtf8(bytes, path),
				size: bytes.byteLength,
			};
		},

		deleteSnapshot: async (principal, { params }) => {
			const snapshot = await snapshotFor(principal, params.snapshotId, "snapshots:write");
			const sandbox = snapshot.sandboxId === undefined ? undefined : await store.sandboxes.get(snapshot.sandboxId);
			if (sandbox !== undefined) await settledOn(sandbox.id);
			const current = sandbox === undefined ? undefined : await mustGetSandbox(sandbox.id);
			if (current !== undefined && current.latestSnapshotId === snapshot.id) {
				if (current.state === "stopped" || current.state === "paused" || current.state === "error") {
					throw new KantelError("conflict", "A stopped sandbox's newest snapshot is what it resumes from");
				}
			}
			await forgetSnapshot(snapshot);
			await releaseRef(snapshot);
			// Its running sandbox's newest moves back to the one before it, by `adopt` (expiry may be deleting that one): the
			// first still there, else none; a pointer another write moved meanwhile is left as it is. Only one of what the
			// sandbox is now: an upgraded sandbox's from before are an isolate's, which its microVM never starts from.
			if (current !== undefined && current.latestSnapshotId === snapshot.id) {
				const older = newestFirst(
					(await store.snapshots.list({ sandboxId: current.id, kind: "automatic" })).filter(
						(entry) => entry.state === "ready" && entry.sandboxType === current.type,
					),
				);
				const pointAt = async (to: StoredSnapshot | undefined, was: string | undefined) =>
					(await patchSandbox(current.id, (latest) =>
						latest.latestSnapshotId === was
							? { ...latest, latestSnapshotId: to?.id, latestSnapshotAt: to?.createdAt }
							: undefined,
					)) !== undefined;
				let was: string | undefined = snapshot.id;
				let pointed = false;
				for (const candidate of older) {
					let wrote = false;
					const kept = await adopt(
						candidate.id,
						async () => {
							wrote = await pointAt(candidate, was);
						},
						async () => {
							if (wrote) await pointAt(undefined, candidate.id);
						},
					);
					if (!wrote || kept) {
						pointed = true;
						break;
					}
					was = undefined;
				}
				if (!pointed) await pointAt(undefined, was);
			}
			if (snapshot.kind === "saved") {
				await emit("snapshot.deleted", snapshot.accountId, {
					snapshotId: snapshot.id,
					data: { name: snapshot.name, actor: actorOf(principal) },
				});
			}
			return undefined;
		},

		// API keys.

		listApiKeys: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			return {
				items: await withMakersNamed(newestFirst(await store.apiKeys.list({ accountId: account.id })).map(apiKeyView)),
			};
		},

		createApiKey: async (principal, { body, idempotencyKey }) => {
			const acting = await actingAccount(store, principal, body.account);
			const { account, role } = acting;
			requireScope(principal, "account:admin", role);
			// Checked before `once`, so a retry answered the first call's secret is held to what the caller may grant now.
			const scopes = unique([
				...(body.scopes ?? []),
				...(body.preset === undefined ? [] : computeSchema.API_KEY_PRESETS[body.preset]),
			]);
			if (scopes.length === 0) throw new KantelError("invalid", "Give scopes or a preset");
			requireGrantable(principal, scopes);
			const sandboxIds = grantableSandboxes(principal, body.sandboxIds);
			return once(
				principal,
				"createApiKey",
				{ body, idempotencyKey },
				async () => {
					const { secret, prefix, hash } = await newApiKeySecret();
					const key: StoredApiKey = {
						id: randomId("key"),
						accountId: account.id,
						name: body.name,
						prefix,
						scopes,
						sandboxIds,
						createdBy: actorOf(principal),
						createdAt: now(),
						expiresAt: body.expiresInDays === undefined ? undefined : now() + body.expiresInDays * DAY_MS,
						secretHash: hash,
						ownerUserId: principal.userId,
						...boundTo(acting),
					};
					await store.apiKeys.put(key);
					await holdKey(key);
					return { key: apiKeyView(key), secret };
				},
				{ secret: true },
			);
		},

		getApiKey: async (principal, { params }) =>
			withMakerNamed(apiKeyView(await apiKeyFor(principal, params.apiKeyId, "account:read"))),

		rotateApiKey: async (principal, { params, idempotencyKey }) => {
			const key = await apiKeyFor(principal, params.apiKeyId, "account:admin");
			// Rotating answers the key's new secret, so it is as much as making the key: the caller must be able to grant
			// everything it holds. Checked before `once`, so a retry answered the first call's secret is held to it now too.
			requireGrantable(principal, key.scopes);
			grantableSandboxes(principal, key.sandboxIds);
			if (principal.kind === "key" && principal.limits.sandboxIds !== undefined && key.sandboxIds === undefined) {
				throw new KantelError("forbidden", "A limited key can't rotate a key without limits");
			}
			// A key acts as its owner, shared hosts included (`mayShare`), so someone kept off them can't take one that
			// isn't, as another of the account's admins' key would be.
			if (!(await mayShare(principal)) && (await mayShare(keyPrincipal(key)))) {
				throw new KantelError("forbidden", SHARED_KEY_REFUSED);
			}
			// A key rotating itself can't sign in to a retry once it is done (its secret has changed), so its answer isn't
			// kept (`withhold`). Its key still holds the claim, so a retry while it works waits or is `conflict` rather than
			// rotating it again.
			const self = principal.kind === "key" && principal.keyId === key.id;
			// Each rotation ends the secret before: a retry with the key answers the first one's rather than ending it.
			return once(
				principal,
				"rotateApiKey",
				{ params, idempotencyKey },
				async () => {
					if (key.revokedAt !== undefined) throw new KantelError("conflict", "The key is revoked");
					const { secret, prefix, hash } = await newApiKeySecret();
					const rotated = await store.apiKeys.update(key.id, (current) =>
						current.revokedAt === undefined ? { ...current, prefix, secretHash: hash } : undefined,
					);
					if (rotated === undefined) throw new KantelError("conflict", "The key is revoked");
					return { key: apiKeyView(rotated), secret };
				},
				{ secret: true, ...(self ? { withhold: true as const } : {}) },
			);
		},

		revokeApiKey: async (principal, { params }) => {
			const key = await apiKeyFor(principal, params.apiKeyId, "account:admin");
			const revoked: StoredApiKey = key.revokedAt === undefined ? { ...key, revokedAt: now() } : key;
			await store.apiKeys.put(revoked);
			return apiKeyView(revoked);
		},

		// Personal access tokens: a person's own, whichever account they act in.

		listPersonalTokens: async (principal) => {
			const person = requirePerson(principal);
			return { items: newestFirst(await store.personalTokens.list({ userId: person.userId })).map(personalTokenView) };
		},

		createPersonalToken: async (principal, { body, idempotencyKey }) => {
			const person = requirePerson(principal);
			const scopes =
				body.scopes === undefined && body.preset === undefined
					? undefined
					: unique([
							...(body.scopes ?? []),
							...(body.preset === undefined
								? []
								: computeSchema.API_KEY_PRESETS[body.preset].filter((scope) => scope !== "hosts:admin")),
						]);
			// Checked before `once`, so a retry answered the first call's secret is held to what the caller may make now.
			await newPersonalToken(person, {
				name: body.name,
				...(scopes === undefined ? {} : { scopes }),
				...(body.accounts === undefined ? {} : { accounts: body.accounts }),
				...(body.expiresInDays === undefined ? {} : { expiresInDays: body.expiresInDays }),
			});
			return once(
				principal,
				"createPersonalToken",
				{ body, idempotencyKey },
				async () => {
					const { token, secret } = await newPersonalToken(person, {
						name: body.name,
						...(scopes === undefined ? {} : { scopes }),
						...(body.accounts === undefined ? {} : { accounts: body.accounts }),
						...(body.expiresInDays === undefined ? {} : { expiresInDays: body.expiresInDays }),
					});
					await store.personalTokens.put(token);
					return { token: personalTokenView(token), secret };
				},
				{ secret: true },
			);
		},

		revokePersonalToken: async (principal, { params }) => {
			const person = requirePerson(principal);
			const token = await store.personalTokens.get(params.tokenId);
			if (token === undefined || token.userId !== person.userId) throw notFound("personal access token");
			const revoked = await store.personalTokens.update(token.id, (current) =>
				current.revokedAt === undefined ? { ...current, revokedAt: now() } : undefined,
			);
			// Another revoke may have won: answer the token as it is stored now, revoked, not as it was read.
			return personalTokenView(revoked ?? (await store.personalTokens.get(token.id)) ?? token);
		},

		// The proxy.

		getProxySettings: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const stored = await store.proxies.get(account.id);
			return proxyView(stored ?? unsetProxy(account));
		},

		putProxySettings: async (principal, { body }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			if (body.upstream !== undefined && body.upstream !== null) checkUrl(body.upstream.url, "The upstream");
			const given = body.upstream?.headers;
			const withGiven = given === undefined ? undefined : await secrets.upstream.keep(account.id, given);
			/** The settings the body makes of `existing`, which keeps its upstream's header values when none are given. */
			const replacing = (existing: StoredProxy | undefined): StoredProxy => {
				const settings: StoredProxy = {
					id: account.id,
					accountId: account.id,
					enabled: body.enabled,
					defaultAction: body.defaultAction ?? "allow",
					allow: [...(body.allow ?? [])],
					deny: [...(body.deny ?? [])],
					attribution: body.attribution === true,
					updatedAt: now(),
				};
				if (body.upstream === undefined || body.upstream === null) return settings;
				const { url } = body.upstream;
				if (given !== undefined && withGiven !== undefined) {
					return withGiven({ ...settings, upstream: { url, headerNames: Object.keys(given) } });
				}
				return {
					...settings,
					upstream: {
						url,
						headerNames: existing === undefined ? [] : (proxyView(existing).upstream?.headerNames ?? []),
					},
					upstreamHeaders: existing?.upstreamHeaders ?? {},
					...(existing?.sealedUpstreamHeaders === undefined
						? {}
						: { sealedUpstreamHeaders: existing.sealedUpstreamHeaders }),
				};
			};
			let settings: StoredProxy;
			const checked = (existing: StoredProxy | undefined): StoredProxy => {
				if (body.upstream) requireSameOrigin(existing?.upstream, body.upstream, "The upstream");
				return replacing(existing);
			};
			if (body.expected === undefined) {
				settings = checked(await store.proxies.get(account.id));
				await store.proxies.put(settings);
			} else {
				settings = await replaceProxyAsRead(account, proxyKey(body.expected), checked);
			}
			// Header values kept from before may be in the clear.
			await secrets.upstream.convert(settings);
			// Running sandboxes take them now where the backend can; the rest when they next boot. Each with its own
			// protected hosts and grants.
			if (backend.updateEgress !== undefined) {
				// Each one's revision moves on first, so a boot under way reconciles, and an egress read before is ignored.
				const live = await store.sandboxes.list({ accountId: account.id }, { state: ["running", "starting"] });
				const bumped = await Promise.all(live.map((sandbox) => bumpEgress(sandbox.id)));
				pushEgress(
					bumped.filter((sandbox): sandbox is StoredSandbox => sandbox !== undefined && sandbox.state === "running"),
				);
			}
			return proxyView(settings);
		},

		// Environments, and sandboxes' egress.

		listEnvironments: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const environments = await store.environments.list({ accountId: account.id });
			// The account's sandboxes once for every environment's count, not once each, all at once.
			const sandboxes = environments.length === 0 ? [] : await undeleted({ accountId: account.id });
			return { items: await Promise.all(environments.map((environment) => environmentView(environment, sandboxes))) };
		},

		createEnvironment: async (principal, { body, idempotencyKey }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			// Its name is the account's only once: a retry would be `conflict`, though the first call made it.
			return once(principal, "createEnvironment", { body, idempotencyKey }, async () => {
				const environmentId = randomId("env", 8);
				const at = now();
				const environment: StoredEnvironment = {
					id: environmentId,
					accountId: account.id,
					name: body.name,
					...(body.description === undefined || body.description === "" ? {} : { description: body.description }),
					variables: [],
					files: [],
					repos: [],
					grants: [],
					secretsVersion: 1,
					createdAt: at,
					updatedAt: at,
				};
				// An insert: its ID is new, so it never overwrites; the name is the store's to refuse.
				await naming(body.name, () => store.environments.insert(environment));
				return environmentView(environment);
			});
		},

		getEnvironment: async (principal, { params }) =>
			environmentView(await environmentFor(principal, params.environmentId, "account:read")),

		updateEnvironment: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			// Whatever name it writes (a new one, or the one it read, which it may no longer have), the store refuses it if
			// another environment holds it by then.
			const changed = await naming(body.name ?? environment.name, () =>
				changeEnvironment(environment.id, (current) => {
					const { description: _kept, ...rest } = current;
					const description = body.description === undefined ? current.description : body.description;
					return {
						...rest,
						name: body.name ?? current.name,
						...(description === undefined || description === "" ? {} : { description }),
						updatedAt: later(current.updatedAt),
					};
				}),
			);
			return environmentView(changed);
		},

		deleteEnvironment: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			// Its sandboxes keep their env and files, but lose it from their environments: their placeholders for its
			// variables stop resolving at once, at a floor past any version it gave them, and its grants go. Deleted first,
			// then its sandboxes looked for: one attached meanwhile is either found here or sees it gone after its own write.
			await store.environments.delete(environment.id);
			const holding = await sandboxesWith(environment);
			const hadSigning = environment.gitSigning !== undefined || environment.signingVersion !== undefined;
			const detached = await Promise.all(
				holding.map(async (sandbox) => {
					// Past the version its host was last given, from all its environments (this one included).
					const envList = await environmentsOf(sandbox);
					const given = secretsVersionOf(envList, sandbox.secretsFloor) ?? 0;
					const floor = nextSecretsVersion(Math.max(given, environment.secretsVersion), now());
					const signingGiven = signingVersionOf(envList, sandbox.signingFloor) ?? 0;
					const signingFloor = hadSigning
						? nextSecretsVersion(Math.max(signingGiven, environment.signingVersion ?? 0), now())
						: undefined;
					return patchSandbox(sandbox.id, (current) => ({
						...current,
						...environmentFields(environmentIdsOf(current).filter((id) => id !== environment.id)),
						secretsFloor: Math.max(floor, current.secretsFloor ?? 0),
						...(signingFloor === undefined ? {} : { signingFloor: Math.max(signingFloor, current.signingFloor ?? 0) }),
						...pendingWithout(current, environment.id),
						egressRevision: later(current.egressRevision),
					}));
				}),
			);
			const running = detached.filter((sandbox): sandbox is StoredSandbox => sandbox?.state === "running");
			const liveSigning = detached.filter(
				(sandbox): sandbox is StoredSandbox => sandbox !== undefined && SIGNING_LIVE_STATES.has(sandbox.state),
			);
			const updateSecrets = backend.updateSecrets?.bind(backend);
			if (updateSecrets !== undefined) {
				for (const sandbox of running) {
					if (sandbox.secretsFloor !== undefined) keepGoing(updateSecrets(sandbox.id, sandbox.secretsFloor));
				}
			}
			if (hadSigning) pushSigning(liveSigning);
			pushEgress(running);
			return undefined;
		},

		setEnvironmentVariable: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const name = params.name;
			checkVariableName(name);
			if (body.value === "" && body.protected === true) {
				throw new KantelError("invalid", "A protected variable's value can't be empty");
			}
			const bindingsGiven = body.bindings?.map(normaliseBinding);
			if ((body.protected ?? environment.variables.find((variable) => variable.name === name)?.protected) === true) {
				await requireEnforcing(await liveFrom(environment));
			}
			// A value given is sealed up front (sealing is async; the change below isn't) when it will be protected, as far as
			// the read above can tell; the change checks it again against the variable as it is.
			const sealsUpFront =
				body.value !== undefined &&
				body.value !== "" &&
				(body.protected ?? environment.variables.find((variable) => variable.name === name)?.protected) === true;
			const sealedGiven = sealsUpFront
				? await requireSealer().seal(body.value as string, variableAad(environment.id, name))
				: undefined;
			const at = now();
			// A running sandbox with a placeholder of this name may take its protected value from another of its
			// environments, which this one, later, now shadows or no longer does: its host must fetch them again.
			const shadowing = await shadowsProtected(environment, name);
			let touchesSecrets = false;
			// Built from the variable as the store has it, each time the change runs: a field left out is kept as it is now,
			// never as an earlier read had it (a bindings edit doesn't undo a rotation that landed meanwhile).
			const changed = await changeEnvironment(environment.id, (current) => {
				const existing = current.variables.find((variable) => variable.name === name);
				if (existing === undefined && current.variables.length >= MAX_ENVIRONMENT_VARIABLES) {
					throw new KantelError("invalid", `An environment has at most ${MAX_ENVIRONMENT_VARIABLES} variables`);
				}
				// Left out, a variable stays as protected as it is; a new one is plain.
				const wantProtected = body.protected ?? existing?.protected ?? false;
				const switching = existing !== undefined && existing.protected !== wantProtected;
				if (body.value === undefined && (existing === undefined || switching)) {
					throw new KantelError("invalid", "A new variable, or one turning protected or plain, needs a value");
				}
				let next: StoredEnvironmentVariable;
				if (wantProtected) {
					const bindings = bindingsGiven ?? (existing?.protected === true ? existing.bindings.map(copyBinding) : []);
					if (bindings.length === 0) {
						throw new KantelError("invalid", "A protected variable needs at least one binding: where its value may go");
					}
					if (body.value === "") throw new KantelError("invalid", "A protected variable's value can't be empty");
					if (body.value !== undefined && sealedGiven === undefined) {
						// It turned protected after the read above: the value wasn't sealed.
						throw new KantelError("conflict", `${name} changed meanwhile; try again`);
					}
					const sealed = sealedGiven ?? existing?.sealed;
					if (sealed === undefined) throw new KantelError("invalid", "The variable needs a value");
					next = { name, protected: true, sealed, bindings, updatedAt: at };
				} else {
					if (sealedGiven !== undefined) {
						// It turned plain after the read above: a value meant to be protected is never kept in the clear.
						throw new KantelError("conflict", `${name} changed meanwhile; try again`);
					}
					if (bindingsGiven !== undefined && bindingsGiven.length > 0) {
						throw new KantelError("invalid", "Only a protected variable has bindings");
					}
					next = { name, protected: false, value: body.value ?? existing?.value ?? "", bindings: [], updatedAt: at };
				}
				touchesSecrets = wantProtected || existing?.protected === true || shadowing;
				return {
					...current,
					// In its place, or last when it is new.
					variables:
						existing !== undefined
							? current.variables.map((variable) => (variable.name === name ? next : variable))
							: [...current.variables, next],
					secretsVersion: touchesSecrets ? nextSecretsVersion(current.secretsVersion, at) : current.secretsVersion,
					updatedAt: later(current.updatedAt),
				};
			});
			if (touchesSecrets) await pushEnvironment(changed, changed.secretsVersion);
			return environmentView(changed);
		},

		deleteEnvironmentVariable: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const existing = environment.variables.find((variable) => variable.name === params.name);
			if (existing === undefined) throw notFound("variable");
			const at = now();
			const touchesSecrets = existing.protected || (await shadowsProtected(environment, params.name));
			const changed = await changeEnvironment(environment.id, (current) => ({
				...current,
				variables: current.variables.filter((variable) => variable.name !== params.name),
				secretsVersion: touchesSecrets ? nextSecretsVersion(current.secretsVersion, at) : current.secretsVersion,
				updatedAt: at,
			}));
			if (touchesSecrets) await pushEnvironment(changed, changed.secretsVersion);
			return environmentView(changed);
		},

		setEnvironmentFile: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const path = sandboxPath(body.path);
			if (path === "/") throw new KantelError("invalid", "A secret file needs a file's path");
			// New contents are sealed up front (sealing is async; the change below isn't).
			let given: { readonly sealed: SealedValue; readonly sizeBytes: number } | undefined;
			if (body.content !== undefined) {
				const bytes = body.encoding === "base64" ? base64ToBytes(body.content) : new TextEncoder().encode(body.content);
				if (bytes.byteLength > MAX_ENVIRONMENT_FILE_BYTES) {
					throw new KantelError("invalid", "An environment's secret files are at most 1 MiB in all");
				}
				given = {
					sealed: await requireSealer().seal(bytes, fileAad(environment.id, path)),
					sizeBytes: bytes.byteLength,
				};
			}
			const at = now();
			// Built from the file as the store has it, each time the change runs: a mode-only edit keeps the contents as they
			// are now, and new contents keep the mode as it is now.
			const changed = await changeEnvironment(environment.id, (current) => {
				const existing = current.files.find((file) => file.path === path);
				if (existing === undefined && current.files.length >= MAX_ENVIRONMENT_FILES) {
					throw new KantelError("invalid", `An environment has at most ${MAX_ENVIRONMENT_FILES} secret files`);
				}
				const contents = given ?? existing;
				if (contents === undefined) throw new KantelError("invalid", "A new secret file needs its contents");
				const others = current.files
					.filter((file) => file.path !== path)
					.reduce((total, file) => total + file.sizeBytes, 0);
				if (given !== undefined && others + given.sizeBytes > MAX_ENVIRONMENT_FILE_BYTES) {
					throw new KantelError("invalid", "An environment's secret files are at most 1 MiB in all");
				}
				const file: StoredEnvironmentFile = {
					path,
					mode: body.mode ?? existing?.mode ?? 0o600,
					sizeBytes: contents.sizeBytes,
					sealed: contents.sealed,
					updatedAt: at,
				};
				return {
					...current,
					files:
						existing !== undefined
							? current.files.map((each) => (each.path === path ? file : each))
							: [...current.files, file],
					updatedAt: later(current.updatedAt),
				};
			});
			return environmentView(changed);
		},

		deleteEnvironmentFile: async (principal, { params, query }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const path = sandboxPath(query.path);
			if (!environment.files.some((file) => file.path === path)) throw notFound("secret file");
			const changed = await changeEnvironment(environment.id, (current) => ({
				...current,
				files: current.files.filter((file) => file.path !== path),
				updatedAt: now(),
			}));
			return environmentView(changed);
		},

		putEnvironmentRepos: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const repos = body.repos.map(normaliseRepo);
			const paths = repos.map(clonePath);
			if (new Set(paths).size !== paths.length) {
				throw new KantelError("invalid", "Two repositories would be cloned into one path; give one a path");
			}
			const expected = body.expected === undefined ? undefined : reposKey(body.expected);
			const changed = await changeEnvironment(environment.id, (current) => {
				requireUnchanged(expected, reposKey(current.repos), "The environment's repositories");
				return { ...current, repos, updatedAt: now() };
			});
			return environmentView(changed);
		},

		putEnvironmentGrants: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			const grants = normaliseGrants(body.grants);
			if (grants.length > 0) await requireEnforcing(await liveFrom(environment));
			const expected = body.expected === undefined ? undefined : grantsKey(body.expected);
			const changed = await changeEnvironment(environment.id, (current) => {
				requireUnchanged(expected, grantsKey(current.grants), "The environment's grants");
				return { ...current, grants, updatedAt: later(current.updatedAt) };
			});
			await pushEnvironment(changed, undefined);
			return environmentView(changed);
		},

		setEnvironmentGitSigning: async (principal, { params, body }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			await requireSigningCapable(await liveFrom(environment));
			const sealer = requireSealer();
			const at = now();
			if (body.privateKey !== undefined) {
				const parsed = await parseGitSigningKey(body.privateKey, body.format);
				if (parsed.encrypted && (body.passphrase === undefined || body.passphrase === "")) {
					throw new KantelError("invalid", "This private key is passphrase-protected; supply its passphrase");
				}
				const emails =
					body.allowedEmails !== undefined
						? normaliseAllowedEmails(body.allowedEmails)
						: parsed.format === "gpg" && parsed.userIdEmails.length > 0
							? normaliseAllowedEmails(parsed.userIdEmails)
							: (() => {
									throw new KantelError("invalid", "allowedEmails is required for this signing key");
								})();
				const sealedKey = await sealer.seal(body.privateKey, gitSigningAad(environment.id, "privateKey"));
				const sealedPassphrase =
					body.passphrase !== undefined && body.passphrase !== ""
						? await sealer.seal(body.passphrase, gitSigningAad(environment.id, "passphrase"))
						: undefined;
				const changed = await changeEnvironment(environment.id, (current) => {
					const version = nextSecretsVersion(current.signingVersion ?? current.gitSigning?.version ?? 0, at);
					return {
						...current,
						gitSigning: {
							format: parsed.format,
							keyId: parsed.keyId,
							fingerprint: parsed.fingerprint,
							publicKey: parsed.publicKey,
							allowedEmails: emails,
							sealedKey,
							...(sealedPassphrase === undefined ? {} : { sealedPassphrase }),
							version,
							updatedAt: at,
						},
						signingVersion: version,
						updatedAt: later(current.updatedAt),
					};
				});
				await pushEnvironmentSigning(changed);
				return environmentView(changed);
			}
			if (environment.gitSigning === undefined) {
				throw new KantelError("invalid", "privateKey is required when setting a new Git signing key");
			}
			if (body.format !== undefined && body.format !== environment.gitSigning.format) {
				throw new KantelError(
					"invalid",
					`Cannot change format from ${environment.gitSigning.format} to ${body.format} without supplying a new privateKey`,
				);
			}
			if (body.allowedEmails === undefined && body.passphrase === undefined) {
				throw new KantelError("invalid", "Supply privateKey, allowedEmails or passphrase to update Git signing");
			}
			const nextEmails = body.allowedEmails === undefined ? undefined : normaliseAllowedEmails(body.allowedEmails);
			const nextSealedPassphrase =
				body.passphrase !== undefined && body.passphrase !== ""
					? await sealer.seal(body.passphrase, gitSigningAad(environment.id, "passphrase"))
					: undefined;
			const clearPassphrase = body.passphrase === "";
			if (clearPassphrase) {
				const openedKey = await sealer.openText(
					environment.gitSigning.sealedKey,
					gitSigningAad(environment.id, "privateKey"),
				);
				const parsed = await parseGitSigningKey(openedKey, environment.gitSigning.format);
				if (parsed.encrypted) {
					throw new KantelError("invalid", "Cannot clear the passphrase of a passphrase-protected private key");
				}
			}
			// A passphrase-only change (clear or replace) is validated against the private key read above; reject with
			// conflict if the key rotated before the atomic update runs so the stale passphrase can't overwrite the new key's.
			const expectedSealedKey = body.passphrase !== undefined ? environment.gitSigning.sealedKey : undefined;
			const changed = await changeEnvironment(environment.id, (current) => {
				const existing = current.gitSigning;
				if (existing === undefined) {
					throw new KantelError("invalid", "privateKey is required when setting a new Git signing key");
				}
				if (body.format !== undefined && body.format !== existing.format) {
					throw new KantelError(
						"invalid",
						`Cannot change format from ${existing.format} to ${body.format} without supplying a new privateKey`,
					);
				}
				if (expectedSealedKey !== undefined && !sameSealedValue(existing.sealedKey, expectedSealedKey)) {
					throw new KantelError(
						"conflict",
						"The environment's Git signing key changed concurrently; retry the passphrase update",
					);
				}
				const version = nextSecretsVersion(current.signingVersion ?? existing.version, at);
				const passphraseField = clearPassphrase
					? {}
					: nextSealedPassphrase !== undefined
						? { sealedPassphrase: nextSealedPassphrase }
						: existing.sealedPassphrase === undefined
							? {}
							: { sealedPassphrase: existing.sealedPassphrase };
				return {
					...current,
					gitSigning: {
						format: existing.format,
						keyId: existing.keyId,
						fingerprint: existing.fingerprint,
						publicKey: existing.publicKey,
						allowedEmails: nextEmails ?? existing.allowedEmails,
						sealedKey: existing.sealedKey,
						...passphraseField,
						version,
						updatedAt: at,
					},
					signingVersion: version,
					updatedAt: later(current.updatedAt),
				};
			});
			await pushEnvironmentSigning(changed);
			return environmentView(changed);
		},

		deleteEnvironmentGitSigning: async (principal, { params }) => {
			const environment = await environmentFor(principal, params.environmentId, "account:admin");
			if (environment.gitSigning === undefined) throw notFound("git signing key");
			const at = now();
			const changed = await changeEnvironment(environment.id, (current) => {
				const { gitSigning: _removed, ...rest } = current;
				const version = nextSecretsVersion(current.signingVersion ?? current.gitSigning?.version ?? 0, at);
				return {
					...rest,
					signingVersion: version,
					updatedAt: later(current.updatedAt),
				};
			});
			await pushEnvironmentSigning(changed);
			return environmentView(changed);
		},

		getSandboxEgress: async (principal, { params, query }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "account:read", true);
			return sandboxEgressView(sandbox, query.limit ?? 100);
		},

		putSandboxGrants: async (principal, { params, body }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "account:admin");
			const grants = normaliseGrants(body.grants);
			if (grants.length > 0) await requireEnforcing([sandbox]);
			// Its revision moves on with them, in the one write: an egress read before has the older revision, which its host
			// ignores once this one's has come; a boot under way sees it changed and reconciles.
			const expected = body.expected === undefined ? undefined : grantsKey(body.expected);
			const changed = await patchSandbox(sandbox.id, (current) => {
				requireUnchanged(expected, grantsKey(current.grants ?? []), "The sandbox's grants");
				return { ...current, grants, egressRevision: later(current.egressRevision) };
			});
			if (changed === undefined) throw notFound("sandbox");
			if (changed.state === "running") pushEgress([changed]);
			return sandboxEgressView(changed, 100);
		},

		listSandboxEnvironments: async (principal, { params }) => {
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "sandboxes:read");
			return sandboxEnvironmentsView(sandbox);
		},

		attachSandboxEnvironment: async (principal, { params, body }) => {
			// An environment's variables reach every command it runs, and its repositories are cloned with its env: as a
			// command it runs, so only for a caller that may run commands.
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "exec");
			const environment = await environmentIn(sandbox.accountId, body.environment);
			return changeSandboxEnvironments(
				sandbox,
				(ids) => {
					const others = ids.filter((id) => id !== environment.id);
					others.splice(Math.min(body.position ?? others.length, others.length), 0, environment.id);
					return others;
				},
				{ attached: environment },
			);
		},

		detachSandboxEnvironment: async (principal, { params }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "exec");
			if (!environmentIdsOf(sandbox).includes(params.environmentId)) throw notFound("environment on the sandbox");
			// Its deny grants are egress rules only an admin may change (as its grants and the sandbox's own are): taking
			// them off the sandbox needs that too.
			const environment = await store.environments.get(params.environmentId);
			if (environment?.grants.some((grant) => grant.action === "deny")) requireScope(principal, "account:admin", role);
			return changeSandboxEnvironments(sandbox, (ids) => ids.filter((id) => id !== params.environmentId), {
				detached: params.environmentId,
			});
		},

		// Events, webhooks and telemetry.

		listEvents: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			const { offset, size } = parsePage(query.limit, query.cursor);
			// A sandbox's events are seen only by who may see the sandbox (a private one, a limited key's list); one whose
			// sandbox is gone stays with the account's admins and unlimited keys.
			const seen = new Map<string, boolean>();
			const canSeeEvent = async (event: StoredEvent): Promise<boolean> => {
				if (event.sandboxId === undefined) return true;
				let visible = seen.get(event.sandboxId);
				if (visible === undefined) {
					const sandbox = await store.sandboxes.get(event.sandboxId);
					const limited = principal.kind === "key" && principal.limits.sandboxIds !== undefined;
					visible =
						sandbox === undefined
							? !limited && (role === "owner" || role === "admin")
							: await canSee(principal, sandbox, role);
					seen.set(event.sandboxId, visible);
				}
				return visible;
			};
			if (store.events.listNewest !== undefined) {
				const need = offset + size + 1;
				const where = query.sandboxId !== undefined ? { sandboxId: query.sandboxId } : { accountId: account.id };
				const visible: StoredEvent[] = [];
				let beforeSeq: number | undefined;
				while (visible.length < need) {
					const batch = await store.events.listNewest(where, { limit: Math.max(200, size + 1), beforeSeq });
					for (const event of batch.items) {
						if (event.accountId !== account.id) continue;
						if (query.sandboxId !== undefined && event.sandboxId !== query.sandboxId) continue;
						if (query.type !== undefined && event.type !== query.type) continue;
						if (query.since !== undefined && event.createdAt < query.since) continue;
						if (await canSeeEvent(event)) {
							visible.push(event);
							if (visible.length >= need) break;
						}
					}
					if (batch.nextBeforeSeq === undefined) break;
					beforeSeq = batch.nextBeforeSeq;
				}
				const items = visible.slice(offset, offset + size);
				const next = offset + size;
				return next < visible.length ? { items, nextCursor: btoa(String(next)) } : { items };
			}
			const matching = (await store.events.list({ accountId: account.id })).filter(
				(event) =>
					(query.sandboxId === undefined || event.sandboxId === query.sandboxId) &&
					(query.type === undefined || event.type === query.type) &&
					(query.since === undefined || event.createdAt >= query.since),
			);
			const events: StoredEvent[] = [];
			for (const event of matching) {
				if (await canSeeEvent(event)) events.push(event);
			}
			const page = paginate([...events].reverse(), query.limit, query.cursor);
			return { items: page.items, nextCursor: page.nextCursor };
		},

		watchEvents: async (principal, { query }, request) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "sandboxes:read", role);
			return watchResponse({
				feed: live,
				accountId: account.id,
				now,
				signal: request.signal,
				// Each change is checked as `listSandboxes` and `listEvents` check what they answer, against the caller as they
				// are now: one whose key or sign-in has ended, or who has left the account, watches no more.
				mayWatch: async (published): Promise<WatchVerdict> => {
					const current = await watcherNow(principal);
					if (current === undefined) return "end";
					const roleNow = await roleIn(store, current, account.id);
					if (roleNow === undefined) return "end";
					try {
						requireScope(current, "sandboxes:read", roleNow);
					} catch {
						return "end";
					}
					const sandbox = await published.sandbox();
					const limited = current.kind === "key" && current.limits.sandboxIds !== undefined;
					// One whose record is gone (a create that failed) stays with the account's admins and unlimited keys.
					if (sandbox === undefined) return !limited && (roleNow === "owner" || roleNow === "admin") ? "send" : "skip";
					return (await canSee(current, sandbox, roleNow)) ? "send" : "skip";
				},
			});
		},

		listWebhooks: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:admin", role);
			return { items: (await store.webhooks.list({ accountId: account.id })).map(webhookView) };
		},

		createWebhook: async (principal, { body, idempotencyKey }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			return once(
				principal,
				"createWebhook",
				{ body, idempotencyKey },
				async () => {
					await outbound.check(body.url, "The webhook's URL");
					const secret = newWebhookSecret();
					const id = randomId("whk");
					const webhook = (await secrets.webhook.keep(id, secret))({
						id,
						accountId: account.id,
						name: body.name,
						url: body.url,
						events: unique(body.events),
						enabled: true,
						createdAt: now(),
						consecutiveFailures: 0,
					});
					await store.webhooks.put(webhook);
					return { webhook: webhookView(webhook), secret };
				},
				webhookSecretAnswer,
			);
		},

		getWebhook: async (principal, { params }) => webhookView(await webhookFor(principal, params.webhookId)),

		updateWebhook: async (principal, { params, body }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			if (body.url !== undefined) await outbound.check(body.url, "The webhook's URL");
			// Onto the webhook as it is now: checking the URL waits on DNS, and its secret may be rotated meanwhile.
			const updated = await store.webhooks.update(webhook.id, (current) => ({
				...current,
				name: body.name ?? current.name,
				url: body.url ?? current.url,
				events: body.events === undefined ? current.events : unique(body.events),
				enabled: body.enabled ?? current.enabled,
				consecutiveFailures: body.enabled === true ? 0 : current.consecutiveFailures,
			}));
			if (updated === undefined) throw notFound("webhook");
			await secrets.webhook.convert(updated);
			return webhookView(updated);
		},

		deleteWebhook: async (principal, { params }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			if (store.deleteDeliveriesForWebhook !== undefined) {
				while ((await store.deleteDeliveriesForWebhook(webhook.id, 200)) === 200) {
					// Bounded SQL batches so deleting a busy webhook never loads its delivery history into memory.
				}
			} else {
				for (const delivery of await store.deliveries.list({ webhookId: webhook.id })) {
					await store.deliveries.delete(delivery.id);
				}
			}
			await store.webhooks.delete(webhook.id);
			return undefined;
		},

		// Sticky disks.

		listStickyDisks: async (principal, { query }) => {
			requireSticky();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const [disks, versions] = await Promise.all([
				store.stickyDisks.list({ accountId: account.id }),
				store.stickyDiskVersions.list({ accountId: account.id }),
			]);
			return {
				items: disks
					.filter((disk) => disk.deletedAt === undefined)
					.map((disk) =>
						stickyDiskView(
							disk,
							versions.filter((version) => version.diskId === disk.id),
						),
					),
			};
		},

		createStickyDisk: async (principal, { body, idempotencyKey }) => {
			requireSticky();
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			return once(principal, "createStickyDisk", { body, idempotencyKey }, async () => {
				// The pool it names, as a sandbox's create names one; naming none, the first sandbox's it is attached to.
				const pool =
					body.pool === undefined
						? undefined
						: await placementPool(account.id, body.pool, await ensureHosts(), await mayShare(principal));
				const t = now();
				const disk: StoredStickyDisk = {
					id: randomId("sdk"),
					accountId: account.id,
					name: body.name,
					...(body.description === undefined ? {} : { description: body.description }),
					sizeGb: body.sizeGb,
					...pooled(pool?.own ?? pool?.shared),
					createdAt: t,
					updatedAt: t,
				};
				// The disk with its name's claim, in one write: of two creates of one name only one lands, and an
				// interrupted create leaves neither.
				if (!(await store.stickyDiskWrites.create(disk))) {
					throw new KantelError("conflict", `The account has a sticky disk named ${body.name}`);
				}
				return stickyDiskView(disk, []);
			});
		},

		getStickyDisk: async (principal, { params }) => {
			requireSticky();
			const disk = await stickyDiskFor(principal, params.stickyDiskId, "account:read");
			return stickyDiskView(disk, await store.stickyDiskVersions.list({ diskId: disk.id }));
		},

		deleteStickyDisk: async (principal, { params }) => {
			requireSticky();
			const disk = await stickyDiskFor(principal, params.stickyDiskId, "account:admin");
			await deleteStickyDiskNow(disk.id);
			return undefined;
		},

		commitStickyDisk: async (principal, { params }) => {
			requireSticky();
			const { sandbox } = await sandboxFor(principal, params.sandboxId, "snapshots:write");
			const attached = sandbox.stickyDisks?.find(
				(disk) => disk.diskId === params.stickyDiskId || disk.name === params.stickyDiskId,
			);
			if (attached === undefined) throw new KantelError("not_found", "The sandbox has no such sticky disk");
			if (attached.state !== "mounted") throw new KantelError("conflict", "Its sticky disk isn't mounted");
			const disk = await store.stickyDisks.get(attached.diskId);
			if (disk === undefined || disk.deletedAt !== undefined || disk.accountId !== sandbox.accountId) {
				throw new KantelError("not_found", "The sticky disk was deleted");
			}
			const running = await requireRunning(principal, sandbox.id);
			// Its versions are made in its pool only: one attached before disks had pools gets the sandbox's now (its host's,
			// for a sandbox from before pools), and one in another pool is refused.
			const inPool =
				running.poolId ?? (running.hostId === undefined ? undefined : (await store.hosts.get(running.hostId))?.poolId);
			if (inPool !== undefined) await bindStickyDisks([attached], inPool);
			const id = randomId("sdv");
			const committed = await backend.commitStickyDisk?.(sandbox.id, disk.id, id);
			if (committed === undefined) throw new KantelError("not_supported", STICKY_DISKS_OFF);
			const version: StoredStickyDiskVersion = {
				id,
				diskId: disk.id,
				accountId: disk.accountId,
				...(attached.version === undefined ? {} : { parent: attached.version }),
				hostId: committed.hostId,
				sandboxId: sandbox.id,
				sizeBytes: committed.sizeBytes,
				allocatedBytes: committed.allocatedBytes,
				...(committed.mapDigest === undefined ? {} : { mapDigest: committed.mapDigest }),
				seq: 0,
				createdAt: now(),
			};
			// The version and the disk's head, with the next place in its order, in one write that needs the disk live: two
			// commits from one version are both kept, and the later one wins. Deleted while it was made (an account's
			// teardown too): its version goes from its host again rather than outliving its disk, and the catalogue never
			// records it.
			const recorded = await store.stickyDiskWrites.commit(version, now());
			if (recorded === undefined) {
				await backend.deleteStickyDisk?.(disk.id).catch(() => undefined);
				throw new KantelError("not_found", "The sticky disk was deleted");
			}
			// Its host holds it from now; its reports keep that so (`recordHoldings`).
			await diskHolders.recordCommit("sticky", disk.id, recorded.id, recorded.hostId);
			// The hosts that use the disk fetch it now, not when their next sandbox asks.
			keepGoing(prefetchStickyHead(disk.id, recorded.id));
			return stickyVersionView(recorded);
		},

		// GitHub Actions runners.

		listGithubRunners: async (principal, { query }, request) => {
			requireGithubRunners();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:admin", role);
			const records = (await store.githubRunners.list({ accountId: account.id })).filter(
				(record) => record.retiringAt === undefined,
			);
			return {
				items: await Promise.all(
					records.map(async (record) => githubRunners.view(record, await githubWebhookUrl(request, record.id), false)),
				),
			};
		},

		createGithubRunners: async (principal, { body, idempotencyKey }, request) => {
			requireGithubRunners();
			const acting = await actingAccount(store, principal, body.account);
			const { account, role } = acting;
			requireScope(principal, "account:admin", role);
			const scope = body.scope ?? "organization";
			if (scope === "organization" && body.runnerGroupId === undefined) {
				throw new KantelError("invalid", "An organization's runners need runnerGroupId: the runner group they join");
			}
			await importAppKey(body.privateKey);
			// Its kinds, each in a pool: where its sticky disks are, else where its host labels select (`kindPool`).
			const kinds = await placedKinds(account.id, await mayShare(principal), unpooled(body.pools ?? []), [], body.name);
			await checkPools(account.id, kinds);
			requireGrantable(principal, githubRunnerScopes(kinds));
			return once(
				principal,
				"createGithubRunners",
				{ body, idempotencyKey },
				async () => {
					const connected = await connectGithub(principal, acting, newGithubRunnersId(), {
						...body,
						scope,
						pools: kinds,
					});
					return {
						githubRunners: await githubRunners.view(
							connected.record,
							await githubWebhookUrl(request, connected.record.id),
							true,
						),
						webhookSecret: connected.webhookSecret,
					};
				},
				{ secret: true },
			);
		},

		getGithubRunners: async (principal, { params }, request) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return githubRunners.view(record, await githubWebhookUrl(request, record.id), true);
		},

		updateGithubRunners: async (principal, { params, body }, request) => {
			const found = await githubRunnersFor(principal, params.githubRunnersId);
			if (body.privateKey !== undefined) await importAppKey(body.privateKey);
			// Its kinds as runner pools: each it has keeps its pool, and a new one goes where `kindPool` says.
			const record = body.pools === undefined ? found : await placeRunnerKinds(found);
			const key = body.pools === undefined ? undefined : await store.apiKeys.get(record.keyId);
			const kinds =
				body.pools === undefined
					? undefined
					: await placedKinds(
							record.accountId,
							key === undefined || (await mayShare(keyPrincipal(key))),
							unpooled(body.pools),
							record.pools,
							record.id,
						);
			if (kinds !== undefined) await checkPools(record.accountId, kinds);
			// Pools that commit need the key to commit: an integration made without that (or before it was granted) has its
			// key given it, by a caller who may grant it. Before the pools change, so no pool commits with a key that can't.
			if (kinds !== undefined && poolsCommit(kinds)) await grantRunnerCommits(principal, record.keyId);
			const resealed =
				body.privateKey === undefined
					? undefined
					: await requireSealer().seal(body.privateKey, sealedAt("githubRunners", record.id, "privateKey"));
			const updated = await store.githubRunners.update(record.id, (current) => {
				// Its kinds were placed and checked in the pools they were in then: a kind moved meanwhile (through a pool's
				// `runners`) isn't moved back, and the call is tried again from where it now is.
				const was = (pools: readonly RunnerPool[], label: string) => pools.find((kind) => kind.label === label)?.poolId;
				if (kinds?.some((kind) => was(current.pools, kind.label) !== was(record.pools, kind.label)) === true) {
					throw new KantelError("conflict", "The integration's runner kinds moved between pools meanwhile: try again");
				}
				const scope = body.scope ?? current.scope;
				const runnerGroupId = body.runnerGroupId === null ? undefined : (body.runnerGroupId ?? current.runnerGroupId);
				if (scope === "organization" && runnerGroupId === undefined) {
					throw new KantelError("invalid", "An organization's runners need runnerGroupId: the runner group they join");
				}
				const repositories = body.repositories === null ? undefined : (body.repositories ?? current.repositories);
				// Another owner or App: the installation is found again from that owner's next delivery.
				const moved =
					(body.owner !== undefined && body.owner.toLowerCase() !== current.owner.toLowerCase()) ||
					(body.appId !== undefined && body.appId !== current.appId);
				const { runnerGroupId: _group, repositories: _repositories, installationId, ...rest } = current;
				return {
					...rest,
					...(moved || installationId === undefined ? {} : { installationId }),
					...(body.name === undefined ? {} : { name: body.name }),
					...(body.appId === undefined ? {} : { appId: body.appId }),
					...(body.owner === undefined ? {} : { owner: body.owner }),
					...(kinds === undefined ? {} : { pools: kinds }),
					...(body.enabled === undefined ? {} : { enabled: body.enabled }),
					...(resealed === undefined ? {} : { privateKey: resealed }),
					scope,
					...(runnerGroupId === undefined ? {} : { runnerGroupId }),
					...(repositories === undefined ? {} : { repositories: [...repositories] }),
					updatedAt: now(),
				};
			});
			if (updated === undefined) throw new KantelError("not_found", "No such GitHub runner integration");
			return githubRunners.view(updated, await githubWebhookUrl(request, updated.id), true);
		},

		deleteGithubRunners: async (principal, { params }) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			// Its key first, so nothing makes another runner; the runners it made are still ended with it. The
			// integration is hidden from now, and kept until its runners have gone, which passes finish if this can't.
			const key = await store.apiKeys.get(record.keyId);
			if (key !== undefined && key.revokedAt === undefined) await store.apiKeys.put({ ...key, revokedAt: now() });
			await githubRunners.retire(record.id);
			return undefined;
		},

		startGithubApp: async (principal, { body }, request) => {
			requireGithubRunners();
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			const id = newGithubRunnersId();
			return startManifest(
				requireSealer(),
				{
					id,
					accountId: account.id,
					userId: principal.userId,
					...(body.owner === undefined ? {} : { owner: body.owner }),
					webhookUrl: await githubWebhookUrl(request, id),
					pageUrl: `${(await publicUrlView(request)).publicUrl}/runners`,
				},
				now(),
			);
		},

		finishGithubApp: async (principal, { body }, request) => {
			requireGithubRunners();
			const started = await openManifestState(requireSealer(), body.state, principal.userId, now());
			const acting = await actingAccount(store, principal, started.accountId);
			requireScope(principal, "account:admin", acting.role);
			// GitHub answers a code once, so all that could refuse the call has to come first.
			requireGrantable(principal, githubRunnerScopes([]));
			const made = await store.githubRunners.get(started.id);
			if (made !== undefined) throw new KantelError("conflict", "This GitHub App is already connected");
			const app = await convertManifest(body.code, runnerSettings?.fetch === undefined ? {} : runnerSettings);
			const { record } = await connectGithub(principal, acting, started.id, {
				...app,
				name: app.owner,
				scope: started.scope,
				...(started.scope === "organization" ? { runnerGroupId: DEFAULT_RUNNER_GROUP } : {}),
				pools: [],
			});
			return githubRunners.view(record, await githubWebhookUrl(request, record.id), true);
		},

		checkGithubRunners: async (principal, { params }, request) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return githubRunners.check(record, await githubWebhookUrl(request, record.id));
		},

		putGithubRunnerKind: async (principal, { params, body }, request) => {
			const record = await placeRunnerKinds(await githubRunnersFor(principal, params.githubRunnersId));
			const { pool, ...settings } = body;
			const key = await store.apiKeys.get(record.keyId);
			const asked: RunnerPool = {
				label: params.label,
				...settings,
				...(pool === undefined ? {} : { poolId: (await pools.poolIn(record.accountId, pool)).id }),
			};
			const shared = key === undefined || (await mayShare(keyPrincipal(key)));
			const placed = await placedKinds(record.accountId, shared, [asked], record.pools, record.id);
			await checkPools(record.accountId, placed);
			if (poolsCommit(placed)) await grantRunnerCommits(principal, record.keyId);
			const updated = await store.githubRunners.update(record.id, (current) => {
				if (current.retiringAt !== undefined) return undefined;
				const known = current.pools.some((kind) => kind.label === params.label);
				if (!known && current.pools.length >= MAX_RUNNER_KINDS) {
					throw new KantelError("invalid", `${current.name} has ${MAX_RUNNER_KINDS} runner kinds, the most it may`);
				}
				// In its place, so the list keeps its order.
				const kinds = known
					? current.pools.flatMap((kind) => (kind.label === params.label ? placed : [kind]))
					: [...current.pools, ...placed];
				return { ...current, pools: kinds, updatedAt: now() };
			});
			if (updated === undefined) throw new KantelError("not_found", "No such GitHub runner integration");
			return githubRunners.view(updated, await githubWebhookUrl(request, updated.id), true);
		},

		deleteGithubRunnerKind: async (principal, { params }) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			if (!record.pools.some((kind) => kind.label === params.label)) {
				throw new KantelError("not_found", `No runner kind ${params.label}`);
			}
			await store.githubRunners.update(record.id, (current) => ({
				...current,
				pools: current.pools.filter((kind) => kind.label !== params.label),
				updatedAt: now(),
			}));
			return undefined;
		},

		listGithubRunnerJobs: async (principal, { params }) => {
			const record = await githubRunnersFor(principal, params.githubRunnersId);
			return { items: await githubRunners.jobs(record.id) };
		},

		rotateWebhookSecret: async (principal, { params, idempotencyKey }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			return once(
				principal,
				"rotateWebhookSecret",
				{ params, idempotencyKey },
				async () => {
					const secret = newWebhookSecret();
					const rotated = await store.webhooks.update(webhook.id, await secrets.webhook.keep(webhook.id, secret));
					if (rotated === undefined) throw notFound("webhook");
					return { webhook: webhookView(rotated), secret };
				},
				webhookSecretAnswer,
			);
		},

		testWebhook: async (principal, { params }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			return deliveryView(await dispatcher.test(webhook.id));
		},

		listWebhookDeliveries: async (principal, { params, query }) => {
			const webhook = await webhookFor(principal, params.webhookId);
			const since = now() - 30 * DAY_MS;
			const { offset, size } = parsePage(query.limit, query.cursor);
			if (store.listDeliveriesPage !== undefined) {
				const page = await store.listDeliveriesPage(webhook.id, since, { offset, limit: size });
				return {
					items: page.items.map(deliveryView),
					...(page.hasMore ? { nextCursor: btoa(String(offset + size)) } : {}),
				};
			}
			const recent = (await store.deliveries.list({ webhookId: webhook.id })).filter(
				(delivery) => delivery.createdAt >= since,
			);
			const page = paginate(newestFirst(recent), query.limit, query.cursor);
			return { items: page.items.map(deliveryView), nextCursor: page.nextCursor };
		},

		getTelemetry: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:admin", role);
			const telemetry = await store.telemetry.get(account.id);
			if (telemetry === undefined) throw notFound("telemetry export");
			return telemetryView(telemetry);
		},

		putTelemetry: async (principal, { body }) => {
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			await outbound.check(body.endpoint, "The endpoint");
			const existing = await store.telemetry.get(account.id);
			const given = existing && { url: existing.endpoint, headerNames: existing.headerNames };
			requireSameOrigin(given, { url: body.endpoint, headers: body.headers }, "The endpoint");
			const signals: readonly ("metrics" | "logs")[] = body.signals ?? ["metrics", "logs"];
			const headers = body.headers ?? (existing === undefined ? {} : await secrets.telemetry.open(existing));
			const configured = { endpoint: body.endpoint, signals: unique(signals), updatedAt: now() };
			const test = await exporter.test({ ...configured, headers });
			// Header values kept from before stay in the form they are in until they are converted, below.
			const place =
				body.headers !== undefined || existing === undefined
					? await secrets.telemetry.keep(account.id, headers)
					: (record: StoredTelemetry): StoredTelemetry => ({
							...record,
							headers: existing.headers,
							...(existing.sealedHeaders === undefined ? {} : { sealedHeaders: existing.sealedHeaders }),
						});
			const saved = place({
				id: account.id,
				accountId: account.id,
				...configured,
				headerNames: Object.keys(headers),
				headers: {},
				lastExport: { at: now(), ok: test.ok, status: test.status, error: test.error },
			});
			await store.telemetry.put(saved);
			await secrets.telemetry.convert(saved);
			return { telemetry: telemetryView(saved), test: { ok: test.ok, status: test.status, error: test.error } };
		},

		deleteTelemetry: async (principal, { query }) => {
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:admin", role);
			await store.telemetry.delete(account.id);
			return undefined;
		},

		// Hosts.

		listHosts: async (principal) => {
			requireScope(principal, "hosts:admin");
			const items: computeSchema.Host[] = [];
			for (const host of await ensureHosts()) items.push(await hostView(host));
			return { items };
		},

		createHostJoinToken: async (principal, { body, idempotencyKey }, request) => {
			requireScope(principal, "hosts:admin");
			return once(principal, "createHostJoinToken", { body, idempotencyKey }, () => mintJoinToken(body, request), {
				secret: true,
			});
		},

		getPublicUrl: async (principal, _input, request) => {
			requireScope(principal, "hosts:admin");
			return publicUrlView(request);
		},

		setPublicUrl: async (principal, { body }, request) => {
			requireScope(principal, "hosts:admin");
			if (body.publicUrl === null) await store.settings.delete("publicUrl");
			else {
				await store.settings.put({
					id: "publicUrl",
					value: publicOrigin(body.publicUrl),
					updatedAt: now(),
					updatedBy: principal.userId,
				});
			}
			return publicUrlView(request);
		},

		getGrantKeys: async (principal) => {
			requireScope(principal, "hosts:admin");
			const keys = await diskHolders.keys();
			if (keys === undefined) throw new KantelError("not_supported", GRANT_KEY_UNAVAILABLE);
			return grantKeysView(keys);
		},

		rotateGrantKey: async (principal) => {
			requireScope(principal, "hosts:admin");
			return grantKeysView(await diskHolders.rotate(principal.userId));
		},

		getHost: async (principal, { params }) => hostView(await hostFor(principal, params.hostId)),

		getHostUsage: async (principal, { params, query }) =>
			hostUsage((await hostFor(principal, params.hostId)).id, query.since),

		updateHost: async (principal, { params, body }) => changeHost(await hostFor(principal, params.hostId), body),

		updateHostAgent: async (principal, { params }) => updateHostAgentOf(await hostFor(principal, params.hostId)),

		startHostEvacuation: async (principal, { params }) =>
			startEvacuation(principal, await hostFor(principal, params.hostId), true),

		getHostEvacuation: async (principal, { params }) =>
			evacuationOf(principal, (await hostFor(principal, params.hostId)).id, true),

		fetchHostStickyDisk: async (principal, { params, body }) => {
			const host = await hostFor(principal, params.hostId);
			if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
			if (backend.fetchDisk === undefined) {
				throw new KantelError("not_supported", "This deployment's hosts don't fetch disks from each other");
			}
			const disk = await store.stickyDisks.get(body.stickyDiskId);
			if (disk === undefined || disk.deletedAt !== undefined) throw notFound("sticky disk");
			// Where it is, for this host: its pool's holders and a grant naming it, as its own disk.locate would get.
			const request = { kind: "sticky", objectId: disk.id, version: body.version };
			const location = await diskHolders.locate(host.id, request);
			if (location.holders.length === 0) {
				throw new KantelError("conflict", "No other host in the host's pool holds that version where it can fetch it");
			}
			await backend.fetchDisk(host.id, { ...request, ...location });
			return undefined;
		},

		fetchHostSnapshot: async (principal, { params, body }) => {
			const host = await hostFor(principal, params.hostId);
			if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
			if (backend.fetchDisk === undefined) {
				throw new KantelError("not_supported", "This deployment's hosts don't fetch disks from each other");
			}
			const snapshot = await store.snapshots.get(body.snapshotId);
			const ref = snapshot?.ref;
			const objectId = ref === undefined ? undefined : refId(ref);
			if (
				snapshot === undefined ||
				snapshot.kind !== "saved" ||
				snapshot.state !== "ready" ||
				ref === undefined ||
				objectId === undefined
			) {
				throw notFound("saved snapshot");
			}
			// Not before its host has reported it: there is nowhere to fetch it from.
			const held = (await diskHolders.holdersOf("snapshot", objectId)).get("disk") ?? [];
			if (!held.some((holder) => holder.ref === ref && holder.state === "held" && holder.hostId !== host.id)) {
				throw new KantelError("conflict", "No other host in the host's pool holds that snapshot where it can fetch it");
			}
			await sendSnapshotFetch(host.id, ref);
			return undefined;
		},

		checkHostUpdates: async (principal) => {
			requireScope(principal, "hosts:admin");
			if (backend.checkHostUpdates === undefined) {
				throw new KantelError("not_supported", "This deployment doesn't read Kantel's latest kantel-host release");
			}
			const found = await backend.checkHostUpdates();
			return {
				checked: found.checked,
				...(found.latestVersion === undefined ? {} : { latestVersion: found.latestVersion }),
			};
		},

		revokeHost: async (principal, { params }) => revokeStoredHost(await hostFor(principal, params.hostId)),

		// Base images (image patching, experimental).

		listBaseImages: async (principal) => {
			const baseImages = requireImagePatching();
			requireScope(principal, "hosts:admin");
			let index: BaseImageIndex | undefined;
			let error: string | undefined;
			try {
				index = await baseImages.index();
			} catch (failure) {
				error = messageOf(failure);
			}
			return {
				images: (index?.images ?? []).map((image) => {
					const head = image.channels.stable;
					const latest = head === undefined ? undefined : image.versions.find((version) => version.digest === head);
					return {
						name: image.name,
						repository: image.repository,
						channel: "stable" as const,
						...(latest === undefined ? {} : { latest: baseVersionView(latest) }),
						// The index keeps them newest first.
						versions: image.versions.slice(0, BASE_IMAGE_VERSIONS_LISTED).map(baseVersionView),
					};
				}),
				// Templates and their bases come with the templates feature; none until then.
				templates: [],
				indexUrl: baseImages.indexUrl,
				...(index === undefined ? {} : { generatedAt: index.generatedAt }),
				...(error === undefined ? {} : { error }),
			};
		},

		// Templates (experimental): `templates.ts`.

		...templates.handlers,

		// An account's own hosts.

		createAccountJoinToken: async (principal, { body, idempotencyKey }, request) => {
			requireAccountHosts();
			const { account, role } = await actingAccount(store, principal, body.account);
			requireScope(principal, "account:admin", role);
			return once(
				principal,
				"createAccountJoinToken",
				{ body, idempotencyKey },
				async () => {
					const made = await mintJoinToken(body, request, { accountId: account.id, createdBy: principal.userId });
					return { ...made, accountId: account.id };
				},
				{ secret: true },
			);
		},

		listAccountHosts: async (principal, { query }) => {
			requireAccountHosts();
			const { account, role } = await actingAccount(store, principal, query.account);
			requireScope(principal, "account:read", role);
			const items: computeSchema.Host[] = [];
			for (const host of await ensureHosts()) {
				if (host.accountId === account.id) items.push(await hostView(host));
			}
			return { items };
		},

		getAccountHost: async (principal, { params }) =>
			hostView((await accountHostFor(principal, params.hostId, "account:read")).host),

		getAccountHostUsage: async (principal, { params, query }) =>
			hostUsage((await accountHostFor(principal, params.hostId, "account:read")).host.id, query.since),

		listHostUsage: async (principal, { query }) => {
			const anyHost = mayUse(principal, "hosts:admin", "member");
			if (!anyHost) requireScope(principal, "account:read");
			return {
				items: await eachSeen(query.since, async (id, since) => {
					const host = anyHost
						? await hostFor(principal, id)
						: (await accountHostFor(principal, id, "account:read")).host;
					return hostUsage(host.id, since);
				}),
			};
		},

		updateAccountHost: async (principal, { params, body }) =>
			changeHost((await accountHostFor(principal, params.hostId, "account:admin")).host, body),

		updateAccountHostAgent: async (principal, { params }) =>
			updateHostAgentOf((await accountHostFor(principal, params.hostId, "account:admin")).host),

		startAccountHostEvacuation: async (principal, { params }) => {
			const { host, acting } = await accountHostFor(principal, params.hostId, "account:admin");
			return startEvacuation(principal, host, false, acting.role);
		},

		getAccountHostEvacuation: async (principal, { params }) => {
			const { host, acting } = await accountHostFor(principal, params.hostId, "account:read");
			return evacuationOf(principal, host.id, false, acting.role);
		},

		removeAccountHost: async (principal, { params }) =>
			revokeStoredHost((await accountHostFor(principal, params.hostId, "account:admin")).host),

		// Pools: `pools.ts`.

		...pools.handlers,

		...(mounts?.handlers ?? MOUNTS_OFF_HANDLERS),
	};

	// With image patching on, the routes that answer sandboxes or snapshots read the base image index first, so their
	// views (which answer synchronously) say how far behind each base is. The gateway caches the index; this only asks.
	if (options.baseImages !== undefined) {
		const wrapped = handlers as unknown as { [route: string]: (...args: never[]) => Promise<unknown> };
		for (const route of BASE_ROUTES) {
			const handler = wrapped[route];
			if (handler === undefined) continue;
			wrapped[route] = async (...args) => {
				await refreshBase();
				return handler(...args);
			};
		}
	}

	async function idle(): Promise<void> {
		for (;;) {
			const waiting = [...pending.values(), ...background];
			if (waiting.length === 0) return;
			await Promise.all(waiting);
		}
	}

	async function personSummary(userId: string) {
		const user = await store.users.get(userId);
		return user === undefined
			? undefined
			: { id: user.id, name: personName({ userId: user.id, name: user.name, email: user.email }), email: user.email };
	}

	/** A command and its sandbox for a call held on them (`follows`), read as its caller may see them each time. */
	function followedBy(principal: Principal, sandboxId: string, commandId: string) {
		let checked = false;
		return async () => {
			// Read again while the call is held, it is for the caller as they are now, as `watchEvents` checks: one whose
			// key or token was revoked or has run out, or whose sign-in has ended, is told no more.
			const current = checked ? await watcherNow(principal) : principal;
			checked = true;
			if (current === undefined) throw new UnauthenticatedError("The credentials are no longer valid");
			const { sandbox } = await sandboxFor(current, sandboxId, "exec");
			const stored = await store.commands.get(commandId);
			if (stored === undefined || stored.sandboxId !== sandbox.id) throw notFound("command");
			const command = (await endedWithMemory(stored, sandbox).catch(() => undefined)) ?? stored;
			// Followed, it is a use of its sandbox for as long as the call is held, written no more often than any.
			if (command.state === "running") noteActivity(sandbox.id);
			return { sandbox, command };
		};
	}

	/**
	 * Runs a command once in a running sandbox (`runCommand`): recorded, run by its backend, and answered once it ends
	 * (detached: at once, its end recorded later). `rerunOf`: it is a command run again in the microVM its isolate was
	 * just upgraded to (`autoUpgrade`). `beforeEnd`: what is done once its result is in and before it is recorded as
	 * ended, so a follower never sees it end without it (an upgrade and its run again), and what to add to its record.
	 */
	async function runCommandOnce(
		principal: Principal,
		sandboxId: string,
		body: computeSchema.RunCommandBody,
		how: {
			readonly rerunOf?: string;
			/** Its ID, given beforehand (a run again's, `rerunStarting`). */
			readonly id?: string;
			/** Run as root (`ExecRequest.asRoot`): Kantel's own commands only, never a caller's. */
			readonly asRoot?: boolean;
			readonly beforeEnd?: (
				command: StoredCommand,
				result: ExecResult,
			) => Promise<{ readonly rerunAs?: string; readonly note?: string } | undefined>;
		} = {},
	): Promise<StoredCommand> {
		const { rerunOf } = how;
		const current = await requireRunning(principal, sandboxId);
		if (!current.capabilities.exec) throw new KantelError("not_supported", "This sandbox runs no commands");
		const detached = body.detached === true;
		const command: StoredCommand = {
			id: how.id ?? randomId("cmd"),
			sandboxId: current.id,
			accountId: current.accountId,
			command: body.command,
			...(rerunOf === undefined ? {} : { rerunOf }),
			...(current.type === "isolate" && current.autoUpgrade === true ? { autoUpgrade: true } : {}),
			cwd: resolvePath(body.cwd ?? homeFor(current.type), homeFor(current.type)),
			state: "running",
			stdout: "",
			stderr: "",
			truncated: false,
			startedAt: now(),
			...(detached ? { detached: true } : {}),
			// The memory it runs in, as its sandbox was read running.
			...(current.memoryDropped === undefined ? {} : { memoryGeneration: current.memoryDropped.generation }),
		};
		await store.commands.put(command);
		// Checked once stored, as a create is: a command landing as its sandbox's account is deleted (its sandbox gone
		// or the account closed) is forgotten and never run.
		if ((await store.sandboxes.get(current.id)) === undefined || !(await accountOpen(current.accountId))) {
			await store.commands.delete(command.id);
			throw accountClosed();
		}
		// Read again last, just before it is sent, and only once it runs (a boot under way is waited for, as its start
		// was): a boot that let go of the memory it was read in since then (which a pause, or a move's stop, had to come
		// before, and which is recorded as that boot is published) means it runs in the one after, as it isn't sent yet.
		// One whose sandbox no longer runs is refused as its start would be, and forgotten; one killed meanwhile (with
		// that memory, or by anyone) never runs. A drop between this read and its sending would need a whole stop and
		// boot in that time.
		let running: StoredSandbox;
		try {
			running = await requireRunning(principal, current.id);
		} catch (error) {
			await store.commands.delete(command.id).catch(() => undefined);
			throw error;
		}
		const generation = running.memoryDropped?.generation ?? 0;
		let admitted = false;
		await store.commands.update(command.id, (latest) => {
			admitted = latest.state === "running";
			return admitted && generation > (latest.memoryGeneration ?? 0)
				? { ...latest, memoryGeneration: generation }
				: undefined;
		});
		if (!admitted) return (await store.commands.get(command.id)) ?? command;
		const controller = new AbortController();
		runningCommands.set(command.id, controller);
		// A run again starts only while the command it runs again still runs: one killed meanwhile (the kill found no run
		// again recorded to reach, `reachRerun`) has it killed before it starts, as one killed since is.
		if (rerunOf !== undefined) {
			const original = await store.commands.get(rerunOf);
			if (original?.state !== "running") {
				runningCommands.delete(command.id);
				const at = now();
				const unrun = await settleCommand(command.id, (latest) => ({
					...latest,
					state: "killed",
					exitCode: 137,
					stderr: "kantel: not run again: the command it runs again was killed while its sandbox upgraded\n",
					endedAt: at,
					durationMs: at - latest.startedAt,
				}));
				// The kill found no run again to link (it wasn't recorded yet): link it now, leaving the original as it ended,
				// so the killed command still says which run again it had.
				if (original !== undefined) {
					await store.commands.update(original.id, (latest) =>
						latest.rerunAs === undefined && latest.sandboxId === command.sandboxId
							? { ...latest, rerunAs: command.id }
							: undefined,
					);
				}
				return unrun ?? (await store.commands.get(command.id)) ?? command;
			}
		}
		// Someone waits on an attached command for as long as it runs: it is a use of the sandbox throughout, so a
		// long build isn't stopped under them. A detached one counts only while it is followed (`getCommand`).
		const using: ReturnType<typeof setInterval> | undefined = detached
			? undefined
			: setInterval(() => noteActivity(current.id), ACTIVITY_WRITE_MS);
		(using as { unref?: () => void } | undefined)?.unref?.();
		const stopUsing = (): void => {
			if (using !== undefined) clearInterval(using);
		};
		const finish = async (
			result: ExecResult,
			/** Its backend's answer from where it ran: not a failure of its call made into an end (`failed`), nor one its
			 * backend made up as it no longer knows it (`ExecResult.unknown`). */
			answered = result.unknown !== true,
		): Promise<StoredCommand> => {
			stopUsing();
			// What of its end may be recorded (`endable`): its memory let go by a boot since it started (the end read is its
			// new machine not knowing it), it is killed, saying why; a move that lets its memory go under way, or what
			// became of its memory not known, nothing yet: a detached one's follow lets it go, and a foreground call waits
			// on for its end, as recorded or as its backend says.
			const read = async () =>
				endable((await store.commands.get(command.id).catch(() => undefined)) ?? command, answered);
			let may = await read();
			// Not known (its store not answering): asked again, the end it read kept, from 1 s doubling to 30 s apart, until
			// this gateway closes, which lets it go, left running for the next read.
			for (let wait = EXEC_FOLLOW_MIN_MS; may === "unknown"; wait = Math.min(wait * 2, EXEC_FOLLOW_MAX_MS)) {
				if (closed.signal.aborted) {
					runningCommands.delete(command.id);
					return (await store.commands.get(command.id).catch(() => undefined)) ?? command;
				}
				await pauseUnlessClosed(wait);
				may = await read();
			}
			if (may !== "end") {
				runningCommands.delete(command.id);
				if (may !== "hold") return may.gone;
				if (detached) return (await store.commands.get(command.id).catch(() => undefined)) ?? command;
				return awaitedEnd(command);
			}
			const more = await how.beforeEnd?.(command, result).catch(() => undefined);
			runningCommands.delete(command.id);
			const said = more?.note === undefined ? result : { ...result, stderr: `${result.stderr}${more.note}` };
			return (await endCommand(command.id, said, more?.rerunAs, true)) ?? command;
		};
		const failed = async (error: unknown): Promise<StoredCommand> => {
			// Only the wait ended (this gateway closing), and the backend can still be asked for the command's end:
			// it runs on, and getCommand fetches its end. A foreground one too, on a backend that keeps it past its call.
			// This gateway's wait is over either way, so its use ends; following the command counts on its own.
			if (isDetachedWaitEnded(error)) {
				stopUsing();
				runningCommands.delete(command.id);
				return (await store.commands.get(command.id)) ?? command;
			}
			// Its call may have broken as its sandbox was paused, by a host that then stopped it cold instead: that stop's
			// kill, saying so, is waited for, and lands first.
			if ((await store.commands.get(command.id).catch(() => undefined))?.state === "running") {
				await stopSettled(current.id);
			}
			// Its call may have broken as its sandbox's move stopped it: said so, beside the failure.
			const note = await moveNote(current.id);
			return finish({ exitCode: 1, stdout: "", stderr: `${messageOf(error)}\n${note ?? ""}`, timedOut: false }, false);
		};
		const run = backend.exec(current.id, {
			command: body.command,
			cwd: command.cwd,
			env: { ...current.env, ...body.env },
			stdin: body.stdin,
			// A detached command has no limit unless the caller gave one.
			timeoutMs: detached ? body.timeoutMs : (body.timeoutMs ?? DEFAULT_TIMEOUT_MS),
			signal: controller.signal,
			commandId: command.id,
			...(detached ? { detached: true } : {}),
			...(how.asRoot === true ? { asRoot: true } : {}),
		});
		if (detached) {
			keepGoing(run.then(finish, failed));
			return command;
		}
		return run.then(finish, failed);
	}

	/**
	 * `POST /sandboxes/{id}/upgrade`: an isolate made a microVM with the same ID, its files, settings and history.
	 *
	 * The record goes `starting` with its upgrade (`upgrading`: an operation ID its backend does at most once, and what
	 * the record was), so its commands and file calls wait for it as they wait for a start (`requireRunning`), every
	 * other lifecycle call queues behind it (`track`), and a gateway that dies meanwhile leaves it for the sweep to settle
	 * (`settleStuckUpgrade`). Its isolate time ends there: every run it had is priced as an isolate's
	 * (`RunPeriod.ratePerHour`). Its backend's microVM is published as a boot's is (`commitUpgrade`, through `boot`), its
	 * egress reconciled first, so a grant revoked meanwhile is enforced before it runs. A failure the backend is sure of
	 * puts the record back exactly as it was (its state, runs and stop times): the isolate is untouched. An outcome the
	 * backend can't tell (`isUpgradeOutcomeUnknown`) is settled with it at once where it can say, else left `starting`
	 * for the sweep, never guessed. A microVM is answered as it is. Answers the record once the upgrade ends, or with
	 * `wait: false` as soon as it is `starting`.
	 */
	async function upgradeIsolate(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.UpgradeSandboxBody,
	): Promise<StoredSandbox> {
		const current = await settledFor(principal, sandboxId);
		if (current.type === "microvm") return current;
		if (current.state !== "running" && current.state !== "stopped") {
			throw new KantelError(
				"conflict",
				`The sandbox is ${current.state}: an isolate is upgraded while it is running or stopped`,
			);
		}
		const upgrade = backend.upgrade;
		if (upgrade === undefined) throw new KantelError("not_supported", UPGRADE_UNSUPPORTED);
		// A microVM's snapshot to start from, as a create from it takes one.
		const from = body.from === undefined ? undefined : await snapshotFrom(principal, current.accountId, body.from);
		if (from !== undefined) requireMicrovmSnapshot(from);
		if (
			body.size !== undefined &&
			body.resources !== undefined &&
			(body.resources.vcpus !== undefined || body.resources.memoryMb !== undefined)
		) {
			throw new KantelError("invalid", "Give resources or a size, not both");
		}
		if (from !== undefined && body.resources?.diskGb !== undefined) {
			throw new KantelError("invalid", "A sandbox made from a snapshot keeps the snapshot's disk; leave out diskGb");
		}
		const read = backend.capabilities();
		const known = ensureHosts(read);
		known.catch(() => undefined);
		const capabilities = await read;
		if (!capabilities.types.includes("microvm")) {
			throw placementError("unavailable", "no_host_for_type", "No host runs microvm sandboxes");
		}
		// A snapshot's own size is its machine, whatever the hosts name now, as for a create from it.
		if (
			body.size !== undefined &&
			body.size !== from?.size &&
			!capabilities.sizes.some((size) => size.name === body.size)
		) {
			throw placementError(
				"not_supported",
				"no_host_offers_size",
				`This deployment doesn't offer the size ${body.size}`,
			);
		}
		// The hosts its microVM may go on, as a create of one would choose: its labels, pin and pool kept. From a snapshot,
		// as a create from it: its host draining too, where only that host holds it.
		const pool = await poolOfSandbox(current);
		const hosts = requireHosts(
			await known,
			current.accountId,
			"microvm",
			{ ...current.hostLabels },
			from !== undefined,
			await mayShare(principal),
			current.hostPin,
			pool,
		);
		// From a snapshot, in the pool the sandbox is kept to, as a create naming that pool takes one (`poolOfSnapshot`).
		if (from !== undefined) await poolOfSnapshot(from, await known, keptPool(pool, UPGRADE_IN_POOL));
		// From a snapshot, the microVM goes only on the host that holds it: refused now, the isolate untouched, when that
		// host isn't one the sandbox may use.
		const into = from === undefined ? undefined : hostRef(from);
		const holder = into === undefined ? undefined : refHost(into);
		if (holder !== undefined && !hosts.includes(holder)) {
			const named = (await known).find((host) => host.id === holder);
			throw placementError(
				"unavailable",
				"host_unavailable",
				`The snapshot is on a host this sandbox can't use now (${named !== undefined && mayKnowHost(principal, named, current.accountId) ? named.name : "not one you can name"}): it is offline, or outside the sandbox's host labels or pin`,
			);
		}
		const eligible = capabilities.hosts.filter((host) => hosts.includes(host.id));
		const diskAlone =
			body.resources !== undefined && body.resources.vcpus === undefined && body.resources.memoryMb === undefined
				? checkDisk("microvm", body.resources.diskGb)
				: undefined;
		const shape = shapeFor(
			"microvm",
			diskAlone === undefined ? body.resources : undefined,
			eligible,
			capabilities.sizes,
			from === undefined,
		);
		const presets = eligible.flatMap((host) => host.sizes ?? capabilities.sizes);
		const wanted: AskedMachine = {
			...(body.size === undefined ? {} : { size: body.size }),
			...(shape === undefined ? {} : { shape }),
			...(diskAlone === undefined ? {} : { diskGb: diskAlone }),
		};
		// Its machine as a create from the snapshot decides it: one that holds memory restores it, so it is that machine.
		const fromOn =
			from === undefined
				? undefined
				: copiedOn(
						capabilities.hosts.find((host) => host.id === holder),
						capabilities.sizes,
					);
		const machine = sandboxMachine(
			from === undefined ? undefined : { copies: from, on: fromOn },
			from === undefined ? wanted : restoreAsked({ ...from, memory: await holdsMemory(from) }, wanted),
			presets,
		);
		if (machine === undefined) {
			throw placementError(
				"not_supported",
				"no_host_offers_size",
				`No host this sandbox may use offers the size ${body.size ?? "default"}`,
			);
		}
		if (from !== undefined) requireMinMemory(from, memoryOf(machine, fromOn?.presets ?? presets, from));
		if (diskAlone !== undefined && machine.shape !== undefined)
			requireMaker(eligible, capabilities.sizes, machine.shape);
		// A stopped one comes back running, as a microVM: it counts against the account's sandboxes as a start does.
		if (current.state === "stopped") await requireCapacity(current.accountId, 1);
		// A stopped isolate's files, for a backend that keeps them in its stop's snapshot (the stub); a host keeps them.
		const fromSnapshot = current.state === "stopped" ? await latestRef(current) : undefined;
		const image = body.image ?? capabilities.defaultImage;
		const operationId = randomId("upg");
		const began = await transition(
			current.id,
			current.state,
			(latest) => {
				const at = now();
				const isolateRate = rateOf(latest);
				const egressRevision = later(latest.egressRevision);
				return {
					...latest,
					state: "starting",
					lifecycle: (latest.lifecycle ?? 0) + 1,
					// Its egress is read afresh for the microVM: an update read before it is older, and loses.
					egressRevision,
					// Its time as an isolate ends now, and every run it had is priced as an isolate's, so none is billed at the
					// microVM's rate once it is one.
					runs: latest.runs.map((run) => ({ ...run, to: run.to ?? at, ratePerHour: run.ratePerHour ?? isolateRate })),
					upgrading: {
						operationId,
						at,
						heartbeatAt: at,
						from: latest.state === "stopped" ? "stopped" : "running",
						before: {
							runs: latest.runs,
							...(latest.stopsAt === undefined ? {} : { stopsAt: latest.stopsAt }),
							...(latest.startedAt === undefined ? {} : { startedAt: latest.startedAt }),
							...(latest.stoppedAt === undefined ? {} : { stoppedAt: latest.stoppedAt }),
							...(latest.lastActiveAt === undefined ? {} : { lastActiveAt: latest.lastActiveAt }),
							// Whether the isolate's host had its egress as it was (an update not yet delivered, it hadn't).
							egressInSync:
								latest.egressRevision === undefined ||
								(latest.egressApplied ?? Number.NEGATIVE_INFINITY) >= latest.egressRevision,
						},
						...(machine.size === undefined ? {} : { size: machine.size }),
						...(machine.shape === undefined ? {} : { shape: machine.shape }),
						...(image === undefined ? {} : { image }),
						...(from === undefined ? {} : { snapshotId: from.id }),
						egressRevision,
						...(latest.signingFloor === undefined ? {} : { signingVersion: latest.signingFloor }),
					},
				};
			},
			(latest) => latest.type === "isolate" && latest.lifecycle === current.lifecycle,
		);
		if (!("moved" in began)) {
			if (began.lost.type === "microvm") return began.lost;
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}; try the upgrade again`);
		}
		// Depending on its snapshot from the record on (`dependents`), as a create does (`adopt`): one deleted or expired
		// meanwhile puts the isolate back, nothing sent.
		if (
			from !== undefined &&
			!(await adopt(
				from.id,
				async () => undefined,
				() => restoreUpgrade(sandboxId, operationId),
			))
		) {
			throw deletedMeanwhile();
		}
		const starting = began.moved;
		await holdAccount(principal, starting.accountId, () => restoreUpgrade(sandboxId, operationId));
		const work = track([current.id], async (): Promise<StoredSandbox> => {
			// Said every so often while this gateway is at it: a record gone quiet is a gateway gone, settled by the sweep.
			const heartbeat = setInterval(() => {
				patchSandbox(sandboxId, (latest) =>
					latest.upgrading?.operationId === operationId
						? { ...latest, upgrading: { ...latest.upgrading, heartbeatAt: now() } }
						: undefined,
				).catch(() => undefined);
			}, UPGRADE_HEARTBEAT_MS);
			(heartbeat as { unref?: () => void }).unref?.();
			try {
				let egress: Awaited<ReturnType<typeof egressFor>>;
				try {
					egress = await egressFor(starting.accountId, starting);
				} catch (error) {
					await restoreUpgrade(sandboxId, operationId);
					throw error;
				}
				let placement: UpgradedPlacement;
				try {
					placement = await upgrade(
						current.id,
						{
							sandboxId: current.id,
							accountId: current.accountId,
							type: "microvm",
							subdomain: current.subdomain,
							...(machine.size === undefined ? {} : { size: machine.size }),
							...(machine.shape === undefined ? {} : { shape: machine.shape }),
							image,
							env: starting.env,
							eligibleHosts: hosts,
							// Its microVM in its pool: kept to it as its host admits it.
							...pooled(current.poolId),
							...(fromSnapshot === undefined ? {} : { fromSnapshot }),
							...(into === undefined ? {} : { intoSnapshot: into }),
							...backendEgressOf(egress),
						},
						operationId,
					);
				} catch (error) {
					if (!isUpgradeOutcomeUnknown(error)) {
						await restoreUpgrade(sandboxId, operationId);
						throw error;
					}
					// Sent, and not answered: asked what became of it, never guessed. One that can't be told yet stays
					// `starting`, for the sweep to settle once its host answers.
					let outcome: UpgradeOutcome | undefined;
					try {
						outcome = await backend.settleUpgrade?.(sandboxId, operationId);
					} catch {
						throw new KantelError("unavailable", UPGRADE_OUTCOME_UNKNOWN);
					}
					if (outcome?.state !== "done") {
						await restoreUpgrade(sandboxId, operationId);
						throw new KantelError("unavailable", `The upgrade didn't happen: ${outcome?.reason ?? messageOf(error)}`);
					}
					placement = outcome.placement;
				}
				return (
					(await commitUpgrade(
						sandboxId,
						operationId,
						placement,
						{ principal, role },
						egress.signingVersion,
						egress.signingState,
					)) ?? (await mustGetSandbox(sandboxId))
				);
			} finally {
				clearInterval(heartbeat);
			}
		});
		if (body.wait === false) {
			keepGoing(work);
			return starting;
		}
		return work;
	}

	/**
	 * Puts an upgrading record back as it was before upgrade `operationId` (its state, runs and stop times), once its
	 * backend has said it didn't happen. Nothing happens to one no longer upgrading by that operation.
	 *
	 * A running isolate runs again only with its egress as it is now. A change made while it upgraded (a grant revoked, a
	 * protected variable unbound) skipped it, as one skips any starting sandbox, so it is sent to the isolate while the
	 * record is still `starting`, and again for each change made while that was sent, as a boot does (`boot`). Where its
	 * host refuses it, or it can't be got there in `BOOT_RECONCILE_ROUNDS`, the isolate is stopped instead (`enforceStop`),
	 * never run with what it had. Nothing changed meanwhile (its revision the one the upgrade read), it runs again at
	 * once. A stopped one is put back stopped: its next start sends its egress.
	 */
	async function restoreUpgrade(sandboxId: string, operationId: string): Promise<void> {
		const ours = (latest: StoredSandbox) => latest.upgrading?.operationId === operationId;
		/** What it was before the upgrade, but its state. */
		const before = (latest: StoredSandbox): Partial<StoredSandbox> => {
			const upgrading = latest.upgrading;
			if (upgrading === undefined) return {};
			const { before } = upgrading;
			return {
				runs: before.runs,
				stopsAt: before.stopsAt,
				startedAt: before.startedAt,
				stoppedAt: before.stoppedAt,
				lastActiveAt: before.lastActiveAt,
				upgrading: undefined,
			};
		};
		try {
			const read = await store.sandboxes.get(sandboxId);
			const upgrading = read?.upgrading;
			if (read === undefined || upgrading === undefined || !ours(read)) return;
			const reconciles = upgrading.from === "running" && backend.updateEgress !== undefined;
			// What the isolate's host has: the egress the upgrade read (the same as the isolate's before it), where its host
			// had taken that; else none it can be said to have, so it is sent whatever changed.
			let applied = upgrading.before.egressInSync === false ? undefined : upgrading.egressRevision;
			let sent = false;
			const restored = (latest: StoredSandbox): StoredSandbox => ({
				...latest,
				...before(latest),
				state: latest.upgrading?.from ?? latest.state,
				lifecycle: (latest.lifecycle ?? 0) + 1,
				...(sent && applied !== undefined && (latest.egressApplied ?? Number.NEGATIVE_INFINITY) < applied
					? { egressApplied: applied }
					: {}),
			});
			const ready = (latest: StoredSandbox) =>
				ours(latest) && (!reconciles || (applied !== undefined && latest.egressRevision === applied));
			let result = await transition(sandboxId, "starting", restored, ready);
			for (let round = 0; "lost" in result && result.lost.state === "starting" && ours(result.lost); round++) {
				const lost = result.lost;
				// Stopped, its isolate's time ending now, never running again with the egress it had.
				const stop = (reason: string) =>
					enforceStop(sandboxId, reason, false, lost, undefined, (latest) => {
						const at = now();
						const was = before(latest);
						return {
							...was,
							runs: (was.runs ?? latest.runs).map((run) => (run.to === undefined ? { ...run, to: at } : run)),
						};
					});
				if (round >= BOOT_RECONCILE_ROUNDS) {
					if (await stop("Its egress couldn't be applied to it as its upgrade was undone")) return;
				} else {
					try {
						await deliverEgress(lost);
						applied = lost.egressRevision ?? applied;
						sent = true;
					} catch (error) {
						// Refused for the egress it has still: stopped. One changed since is sent next round.
						if (unenforceable(error) && (await stop(UNENFORCED))) return;
						if (!unenforceable(error)) await new Promise((resolve) => setTimeout(resolve, 100 * 2 ** round));
					}
				}
				result = await transition(sandboxId, "starting", restored, ready);
			}
		} catch {
			// Deleted meanwhile, or its store away: an upgrade still on the record is the sweep's to settle.
		}
	}

	/**
	 * Publishes upgrade `operationId`'s microVM as a boot publishes one (`boot`): its egress reconciled before it runs, a
	 * delete meanwhile destroying it, then the record a microVM with its run begun; then `sandbox.upgraded`, its ports
	 * exposed again (for a caller who may open them) and its environments set up where a microVM keeps them. `by` is who
	 * asked; absent (the sweep), no ports, and only set-up that clones nothing.
	 */
	async function commitUpgrade(
		sandboxId: string,
		operationId: string,
		placement: UpgradedPlacement,
		by?: { readonly principal: Principal; readonly role: MemberRole },
		signingVersion?: number,
		signingState?: string,
	): Promise<StoredSandbox | undefined> {
		const latest = await store.sandboxes.get(sandboxId);
		const upgrading = latest?.upgrading;
		if (latest === undefined || upgrading?.operationId !== operationId) return latest;
		const environments = await environmentsOf(latest);
		const work = environments.flatMap(workFor);
		const becomes = () => ({
			type: "microvm" as const,
			size: upgrading.size,
			shape: upgrading.shape,
			image: upgrading.image,
			upgradedFrom: {
				type: "isolate" as const,
				at: upgrading.at,
				...(upgrading.snapshotId === undefined ? {} : { snapshotId: upgrading.snapshotId }),
			},
			upgrading: undefined,
			// The isolate's snapshots stay theirs, an isolate's: the microVM's own come with its first stop.
			latestSnapshotId: undefined,
			latestSnapshotAt: undefined,
			ports: [],
			// Its environments' files and repositories, where a microVM keeps them, once it runs.
			...(work.length > 0 ? { pendingProvision: work } : {}),
		});
		const sentSigningVersion = signingVersion ?? upgrading.signingVersion;
		const committed = await boot(
			sandboxId,
			async () => placement,
			undefined,
			{
				egressRevision: upgrading.egressRevision,
				...(sentSigningVersion === undefined ? {} : { signingVersion: sentSigningVersion }),
				...(signingState === undefined ? {} : { signingState }),
			},
			becomes,
		);
		// Its host revoked after it replaced the isolate but before the microVM was published: the revocation put the record
		// in error (strandOn) while it still said isolate, and boot found it no longer starting. The isolate is gone all the
		// same, so the record says what replaced it, still in error (and not published: no ports, no set-up below).
		if (committed === undefined) {
			await store.sandboxes.update(sandboxId, (current) =>
				current.state === "error" && current.upgrading?.operationId === operationId
					? { ...current, ...becomes(), pendingProvision: undefined }
					: undefined,
			);
		}
		const upgraded = (sandbox: StoredSandbox) =>
			emit("sandbox.upgraded", sandbox.accountId, {
				sandbox,
				data: {
					...(by === undefined ? {} : { actor: actorOf(by.principal) }),
					from: "isolate",
					to: "microvm",
					previousState: upgrading.from,
					path: placement.path,
					files: placement.files,
					bytes: placement.bytes,
					durationMs: Math.max(0, now() - upgrading.at),
				},
			});
		if (committed === undefined) {
			// Not published running (stopped because its egress couldn't be got there, or its host revoked): the microVM
			// it became all the same, which its event says.
			const ended = await store.sandboxes.get(sandboxId);
			if (ended?.type === "microvm" && ended.upgradedFrom?.at === upgrading.at) await upgraded(ended);
			return ended;
		}
		await upgraded(committed);
		// Its isolate's exposed ports, on the microVM, where a caller who may open them asked.
		if (by !== undefined && latest.ports.length > 0 && mayUse(by.principal, "access", by.role)) {
			await copyPorts(committed, latest.ports, encodeGrantee(by.principal)).catch(() => undefined);
		}
		if (committed.pendingProvision !== undefined) {
			const authorised = environments.filter(
				(environment) => environment.repos.length === 0 || (by !== undefined && mayUse(by.principal, "exec", by.role)),
			);
			await provision(committed.id, authorised).catch(() => undefined);
		}
		return (await store.sandboxes.get(sandboxId)) ?? committed;
	}

	/**
	 * A create (or fork) the sweep may settle: `starting`, never placed (`neverPlaced`), and no move, upgrade or stop of
	 * its own under way, so a backend's word on its create is the only word there is to wait for.
	 */
	const unsettledCreate = (sandbox: StoredSandbox): boolean =>
		sandbox.state === "starting" &&
		neverPlaced(sandbox) &&
		sandbox.moving === undefined &&
		sandbox.upgrading === undefined &&
		sandbox.stopFor === undefined;

	/**
	 * The sweep's settling of a create (or fork) whose answer was lost: its host's connection dropped before it answered
	 * (`isCreateOutcomeUnknown`), or the gateway making it went (a stack object restarted, a replica gone), leaving it
	 * `starting` with no host. Taken from what its host has reported since (`SandboxBackend.settleCreate`: its hello's
	 * sandboxes once it reconnects, or an event), as a report of that machine, never by acting on the host:
	 *
	 * - running there, it runs, published as its boot would have (`boot`: its egress sent again, its guest's health as the
	 *   host has it, its `sandbox.running` event, its pending set-up);
	 * - made there and ended since, it is `error` on that host with the host's reason, as an exit its host reports is
	 *   (`reportExit`): its machine is kept, for a start to boot again or a delete to end;
	 * - not made, it is `error` saying so, never placed, and a start makes it again (`bootAgain`).
	 *
	 * One whose host hasn't said is left `starting`. A report under `CREATE_SETTLE_GRACE_MS` old is left to the gateway
	 * that may still be finishing it.
	 *
	 * Everything is keyed on the attempt it read (`lifecycle`, which every move of its state moves on, and which its create
	 * sent as `SandboxSpec.attempt`). Its evidence is the host's word on that attempt alone: its placement, stamped with
	 * the attempt it was admitted for, and nothing from another attempt or with no stamp (`settleCreate` answers
	 * `pending`). Each outcome is one conditional write over that attempt, and the only call to the host that can follow
	 * (a stop for egress it can't take, `enforceStop`) is sent once a write so fenced has moved it to `stopping`. So any
	 * number of gateways may settle the same attempt at once and one wins, and a late one, or one whose gateway went,
	 * neither reads another attempt's word nor writes over another attempt.
	 */
	async function settleLostCreate(sandboxId: string): Promise<void> {
		const settleCreate = backend.settleCreate;
		if (settleCreate === undefined) return;
		await track([sandboxId], async () => {
			const read = await store.sandboxes.get(sandboxId);
			if (read === undefined || !unsettledCreate(read)) return;
			const lifecycle = read.lifecycle ?? 0;
			// Never while a loss of its host has begun (`losing`), which settles it; one whose fence didn't land drops it.
			const attempt = (current: StoredSandbox) =>
				unsettledCreate(current) && (current.lifecycle ?? 0) === lifecycle && current.losing === undefined;
			const outcome = await settleCreate.call(backend, sandboxId, lifecycle);
			if (outcome.state === "pending" || outcome.reportedAt + CREATE_SETTLE_GRACE_MS > now()) return;
			if (outcome.state === "running") {
				// What egress the lost create sent isn't known: its boot sends what it has now before it runs.
				const booted = await boot(
					sandboxId,
					async () => outcome.placement,
					undefined,
					{ egressRevision: undefined },
					undefined,
					attempt,
				);
				// Its environments' files now it runs; their repositories wait for a start by someone who may clone them.
				if (booted?.state === "running") await provision(booted.id, []).catch(() => undefined);
				return;
			}
			if (outcome.state === "lost") {
				// One being made again on another host (`recreating`) is lost again, saying why.
				if (read.recreating !== undefined) {
					await loseRecreation(sandboxId, attempt, notRecreated(`${NOT_RECREATED.failed} (${outcome.reason})`));
					return;
				}
				await fail(sandboxId, new KantelError("unavailable", outcome.reason), "starting", attempt);
				return;
			}
			const { placement, reason } = outcome;
			const result = await transition(
				sandboxId,
				"starting",
				(current) =>
					withState(current, "error", {
						reason,
						ports: [],
						hostId: placement.hostId,
						...pooled(placement.poolId),
						resources: placement.resources ?? current.resources,
						...placedTemplate(current, placement),
						capabilities: placement.capabilities,
						...(placement.machineAt === undefined ? {} : { machineAt: placement.machineAt }),
						...placedBase(placement),
					}),
				attempt,
			);
			if (!("moved" in result)) return;
			await emit("sandbox.error", result.moved.accountId, {
				sandbox: result.moved,
				data: { previousState: "starting", reason },
			});
		});
	}

	/** What the commands a paused sandbox's memory kept running say once a start of it, never seen through, lost that memory. */
	const START_LOST_MEMORY =
		"kantel: killed: the sandbox's start was never seen through, and its host let go of the memory it was paused with, and its processes with it\n";

	/**
	 * An ordinary boot the sweep may settle (a start, resume, recovery or restart on the latest base): `starting`, placed
	 * before (never a create, `unsettledCreate`), and no move, upgrade or stop of its own under way.
	 */
	const unsettledStart = (sandbox: StoredSandbox): boolean =>
		sandbox.state === "starting" &&
		!neverPlaced(sandbox) &&
		sandbox.moving === undefined &&
		sandbox.upgrading === undefined &&
		sandbox.stopFor === undefined;

	/**
	 * An ordinary boot left `starting` with no lease (`booting`): one begun by a gateway from before leases were kept,
	 * which may still be at it. Given one, said now, so it is settled only once it has gone as long quiet as a boot with
	 * a lease would have (`settleStuckStart`).
	 */
	async function leaseStart(sandbox: StoredSandbox, at: number): Promise<void> {
		const lifecycle = sandbox.lifecycle ?? 0;
		await patchSandbox(sandbox.id, (latest) =>
			unsettledStart(latest) && (latest.lifecycle ?? 0) === lifecycle && latest.booting === undefined
				? { ...latest, booting: { heartbeatAt: at } }
				: undefined,
		);
	}

	/**
	 * The sweep's settling of an ordinary boot whose gateway has gone quiet (`booting.heartbeatAt`): its publish failed,
	 * its host's answer was lost (`isStartOutcomeUnknown`), or the gateway went, leaving it `starting`. Taken from what its
	 * host has now (`SandboxBackend.settleStart`), never by acting on the host:
	 *
	 * - running there, it runs, published as its boot would have (`boot`: its egress sent again, a memory drop it was due
	 *   recorded and its commands killed, its `sandbox.running` event, its pending set-up);
	 * - stopped there, still holding the memory it was paused with, it is `paused` again, as it was before (its pause's
	 *   time, snapshot, size and mounts), with the host's word on why;
	 * - otherwise (failed there, stopped without that memory, or no longer there) it is `error` with the host's reason, and
	 *   one started from paused that lost that memory has the drop recorded and the commands it ran killed, saying why.
	 *
	 * One whose host can't say yet (starting or stopping it, away, not answering) is left `starting`, quiet again, for a
	 * later sweep.
	 *
	 * Taken on first, as a stuck upgrade is: its lease moved on from the quiet one this sweep read, and kept moving while
	 * its host is asked, so another gateway's sweep leaves it. Each outcome is one write conditional on the boot it read
	 * (its `lifecycle`) and on the lease being this sweep's still, so it never lands over a publish or stop that got there
	 * first, a later boot, the original gateway coming back to it (whose heartbeat moves the lease on), or another
	 * gateway's settling once this one's hold lapsed.
	 */
	async function settleStuckStart(sandbox: StoredSandbox): Promise<void> {
		const settleStart = backend.settleStart;
		const booting = sandbox.booting;
		if (settleStart === undefined || booting === undefined) return;
		const lifecycle = sandbox.lifecycle ?? 0;
		const attempt = (current: StoredSandbox) =>
			unsettledStart(current) && (current.lifecycle ?? 0) === lifecycle && current.booting !== undefined;
		// The lease this gateway last wrote: moved on only from it, so a write by anyone else ends this one's hold.
		let mine = booting.heartbeatAt;
		const beat = async (to: number) => {
			const from = mine;
			const written = await patchSandbox(sandbox.id, (latest) =>
				attempt(latest) && latest.booting?.heartbeatAt === from
					? { ...latest, booting: { ...latest.booting, heartbeatAt: to } }
					: undefined,
			);
			if (written !== undefined) mine = to;
			return written !== undefined;
		};
		if (!(await beat(now()))) return;
		const heartbeat = setInterval(() => beat(now()).catch(() => undefined), UPGRADE_HEARTBEAT_MS);
		(heartbeat as { unref?: () => void }).unref?.();
		// Written only while the lease is the one this sweep holds: the heartbeat stops first, so it stays put.
		const held = (current: StoredSandbox) => attempt(current) && current.booting?.heartbeatAt === mine;
		let settled = false;
		try {
			await track([sandbox.id], async () => {
				const outcome = await settleStart.call(backend, sandbox.id);
				if (outcome.state === "pending") return;
				settled = true;
				clearInterval(heartbeat);
				const read = await store.sandboxes.get(sandbox.id);
				if (read === undefined || !held(read)) return;
				if (outcome.state === "running") {
					// Resumed: a kill made while it was paused reaches the command its memory kept, as its boot would have sent it.
					if (read.memoryDropping === undefined) await sendPendingKills(sandbox.id).catch(() => undefined);
					// What egress its boot sent isn't known: its boot sends what it has now before it runs.
					const booted = await boot(
						sandbox.id,
						async () => outcome.placement,
						undefined,
						{ egressRevision: undefined },
						undefined,
						held,
					);
					// Its environments' files now it runs; their repositories wait for a start by someone who may clone them.
					if (booted?.state === "running") await provision(booted.id, []).catch(() => undefined);
					return;
				}
				const { reason } = outcome;
				// Paused again only where its host has checked the memory it was paused with is there to resume.
				if (outcome.hostState === "stopped" && outcome.memory === "held") {
					const result = await transition(
						sandbox.id,
						"starting",
						(current) => {
							const paused = current.booting?.paused;
							// Its ports as its stop kept them: its relay's exposures are kept for them too (`BootOptions.ports`).
							const restored = withState(current, "paused", {
								reason,
								...(paused === undefined
									? {}
									: {
											pausedSnapshotId: paused.pausedSnapshotId,
											size: paused.size,
											shape: paused.shape,
											mounts: paused.mounts,
											mountsAt: paused.mountsAt,
										}),
							});
							// Paused when it was, not now: its machine has been as its pause left it since.
							const stoppedAt = paused?.stoppedAt ?? current.stoppedAt;
							return stoppedAt === undefined ? restored : { ...restored, stoppedAt };
						},
						held,
					);
					if (!("moved" in result)) return;
					await emit("sandbox.paused", result.moved.accountId, {
						sandbox: result.moved,
						data: { previousState: "starting", reason },
					});
					return;
				}
				// Started from paused and its memory gone with it: the drop recorded with its `error`, as a boot's would be. A boot
				// begun by an older gateway didn't say it was paused: commands still running say so, as only a pause keeps them.
				const wasPaused =
					read.memoryDropping !== undefined ||
					read.booting?.paused !== undefined ||
					(await store.commands.list({ sandboxId: sandbox.id, state: "running" })).length > 0;
				// Only where its host says that memory is gone: one it can't check is neither promised nor written off, and a
				// resume finds out.
				const lostMemory = (current: StoredSandbox) =>
					outcome.memory === "gone" &&
					(wasPaused || current.memoryDropping !== undefined || current.booting?.paused !== undefined);
				const failed = await fail(sandbox.id, new KantelError("unavailable", reason), "starting", held, (current) =>
					lostMemory(current) ? droppedMemory(current, current.memoryDropping ?? START_LOST_MEMORY) : {},
				);
				if (
					failed?.memoryDropped !== undefined &&
					failed.memoryDropped.generation > (read.memoryDropped?.generation ?? 0)
				) {
					await killDroppedOf(failed).catch(() => undefined);
				}
			});
		} finally {
			clearInterval(heartbeat);
			// Not settled (its host can't say yet): let go, quiet as it was, for the next sweep on any gateway.
			if (!settled) await beat(booting.heartbeatAt).catch(() => undefined);
		}
	}

	/**
	 * The sweep's settling of an upgrade whose gateway has gone quiet (`upgrading.heartbeatAt`), or whose outcome its
	 * backend couldn't tell: done, published; failed, put back. One its backend still can't tell is left for next time.
	 *
	 * Taken on in the store every gateway shares first: its heartbeat moved on from the quiet one this sweep read, as
	 * its upgrading gateway's would be, and kept moving while this gateway settles it. So another gateway's sweep finds
	 * it under way and leaves it, and only one settles it at a time; one already taken on, or settled, is left.
	 */
	async function settleStuckUpgrade(sandbox: StoredSandbox): Promise<void> {
		const upgrading = sandbox.upgrading;
		if (upgrading === undefined) return;
		const { operationId } = upgrading;
		// The heartbeat this gateway last wrote: moved on only from it, so a write by anyone else ends this one's hold.
		let mine = upgrading.heartbeatAt;
		const beat = async (to: number) => {
			const from = mine;
			const written = await patchSandbox(sandbox.id, (latest) =>
				latest.upgrading?.operationId === operationId && latest.upgrading.heartbeatAt === from
					? { ...latest, upgrading: { ...latest.upgrading, heartbeatAt: to } }
					: undefined,
			);
			if (written !== undefined) mine = to;
			return written !== undefined;
		};
		if (!(await beat(now()))) return;
		const heartbeat = setInterval(() => beat(now()).catch(() => undefined), UPGRADE_HEARTBEAT_MS);
		(heartbeat as { unref?: () => void }).unref?.();
		try {
			await track([sandbox.id], async () => {
				const outcome: UpgradeOutcome =
					backend.settleUpgrade === undefined
						? { state: "failed" }
						: await backend.settleUpgrade(sandbox.id, operationId);
				if (outcome.state === "done") await commitUpgrade(sandbox.id, operationId, outcome.placement);
				else await restoreUpgrade(sandbox.id, operationId);
			});
		} catch (error) {
			// Not settled (its backend can't tell yet): let go, quiet as it was, for the next sweep on any gateway.
			clearInterval(heartbeat);
			await beat(upgrading.heartbeatAt).catch(() => undefined);
			throw error;
		} finally {
			clearInterval(heartbeat);
		}
	}

	/**
	 * Refuses a sandbox that can't move to another host as it is: not a microVM, moving or upgrading already, not
	 * running, stopped or paused, kept to its host by its create, or not on a host yet.
	 */
	function requireMovable(current: StoredSandbox): void {
		if (current.type !== "microvm") throw new KantelError("not_supported", "Only a microVM moves to another host");
		if (current.moving !== undefined || current.upgrading !== undefined) {
			throw new KantelError("conflict", "The sandbox is being moved or upgraded already");
		}
		if (current.state !== "stopped" && current.state !== "paused" && current.state !== "running") {
			throw new KantelError(
				"conflict",
				`The sandbox is ${current.state}: only a running, stopped or paused sandbox moves to another host`,
			);
		}
		if (current.hostPin !== undefined) {
			throw new KantelError(
				"conflict",
				"The sandbox is kept to its host (its create named the host), so it doesn't move",
			);
		}
		if (current.hostId === undefined)
			throw new KantelError("conflict", "The sandbox isn't on a host yet; start it instead");
	}

	/**
	 * The hosts a sandbox may move to, as a start would choose them: its labels and its pool kept (it never leaves its
	 * pool), its own host among them, which its backend leaves out.
	 */
	async function moveHostsOf(principal: Principal, current: StoredSandbox): Promise<readonly string[]> {
		return requireHosts(
			await ensureHosts(),
			current.accountId,
			"microvm",
			{ ...current.hostLabels },
			true,
			await mayShare(principal),
			undefined,
			await poolOfSandbox(current),
		);
	}

	/**
	 * A move's dry run (`GET /sandboxes/{id}/move`): each host it may move to now, whether a move there keeps its memory
	 * (and why not) and the pause it takes. Refused as the move would be; nothing changes. None for a caller who may not
	 * know its host, as its view leaves its host out.
	 */
	async function planMoveOf(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
	): Promise<computeSchema.SandboxMovePlan> {
		const current = await settledFor(principal, sandboxId);
		if (backend.move === undefined) throw new KantelError("not_supported", MOVE_UNSUPPORTED);
		requireMovable(current);
		requireSetupScope(principal, role, current);
		const hosts = await moveHostsOf(principal, current);
		const own = current.hostId;
		const { gitSigning } = await egressFor(current.accountId, current);
		const options = await backend.planMove?.(current.id, {
			accountId: current.accountId,
			eligibleHosts: hosts.filter((hostId) => hostId !== own),
			...pooled(current.poolId),
			...(current.state === "running" ? { running: true } : {}),
			...(gitSigning === undefined ? {} : { gitSigning }),
		});
		// A backend that can't say answers none: the caller lists hosts as it would without a dry run.
		if (options === undefined) return {};
		if ((await sandboxView(current, principal)).hostId === undefined) return {};
		// A stopped sandbox has no memory: it boots there, as any start does.
		const memory = current.state !== "stopped";
		return {
			targets: options.map((option) => ({
				hostId: option.hostId,
				keepsMemory: memory && option.memory.kept,
				...(memory && option.memory.reason !== undefined ? { restartReason: option.memory.reason } : {}),
				...(memory && option.memory.kept && option.pauseMs !== undefined
					? {
							pauseMs: option.pauseMs,
							...(option.memoryBytes === undefined ? {} : { memoryBytes: option.memoryBytes }),
							...(option.bytesPerSecond === undefined
								? {}
								: { bytesPerSecond: Math.max(1, Math.round(option.bytesPerSecond)) }),
							...(option.rateMeasured === undefined ? {} : { rateMeasured: option.rateMeasured }),
						}
					: {}),
			})),
		};
	}

	/**
	 * `POST /sandboxes/{id}/move`: a microVM moved to another host in its pool, with its ID, settings and URLs, and
	 * started there on its disk.
	 *
	 * The record goes `starting` with its move (`moving`: an operation ID its backend does at most once, and what the
	 * record was), so its commands and file calls wait for it as for a start, every other lifecycle call queues behind it
	 * (`track`), and a gateway that dies meanwhile leaves it for the sweep to settle (`settleStuckMove`). Its backend
	 * copies it, starts it on the new host and only then places it there (`SandboxBackend.move`); it is published as a
	 * boot's is (`commitMove`, through `boot`), its egress reconciled first. A failure the backend is sure of puts the
	 * record back exactly as it was, stopped (or paused) where it was. An outcome the backend can't tell is settled with
	 * it at once where it can say, else left for the sweep. A paused or running sandbox keeps its memory unless
	 * `keepMemory` is `false`, where its new host's CPU and runtime match its own (its backend chooses one that does
	 * first): its backend says which as it chooses the host (`onPlanned`), before anything is copied, and the record's
	 * move says so (`keepMemory`, and `restartReason` where it restarts), its `moved` once it runs there. Answers once it
	 * runs on its new host, or with `wait: false` as soon as it is moving.
	 *
	 * A running sandbox moves with a restart (docs/design/disk-store.md, "Moving a sandbox to another host"): it stays
	 * `running` with its move while its first copy is made, so its commands and files work on, and goes `starting` only
	 * as its backend stops it for its final copy (`onStopping`, conditional on its being running with this move still:
	 * a stop, pause, exit or revocation that landed first ends the move, rolled back, and the record stays as that left
	 * it). Rolled back before it is stopped, it runs on where it was; after, it is started there again (`restoreMove`).
	 */
	async function moveToHost(
		principal: Principal,
		role: MemberRole,
		sandboxId: string,
		body: computeSchema.MoveSandboxBody,
		settled = false,
		from?: string,
	): Promise<StoredSandbox> {
		const current = await settledFor(principal, sandboxId);
		const move = backend.move;
		if (move === undefined) throw new KantelError("not_supported", MOVE_UNSUPPORTED);
		if (current.type !== "microvm") throw new KantelError("not_supported", "Only a microVM moves to another host");
		if (current.moving !== undefined && current.moving.heartbeatAt + UPGRADE_STALE_MS <= now()) {
			// A move gone quiet (its gateway gone), left on it in any state: settled first, once.
			if (settled) {
				throw new KantelError(
					"unavailable",
					"The sandbox's last move can't be settled yet (a host it used doesn't answer); try the move again once it has been",
				);
			}
			await settleStuckMove(current).catch(() => undefined);
			return moveToHost(principal, role, sandboxId, body, true, from);
		}
		// An evacuation's move, only off the host it evacuates: one moved elsewhere meanwhile (another call) is left there.
		if (from !== undefined && current.hostId !== from) throw new KantelError("conflict", MOVED_ELSEWHERE);
		requireMovable(current);
		const running = current.state === "running";
		// Its memory too, unless asked not to: a running or paused one's, where its new host matches its own.
		const keepMemory = body.keepMemory !== false && current.state !== "stopped";
		// Comes back running, on its new host: it counts against the account's sandboxes as a start does (a running one
		// counts already).
		if (!running) await requireCapacity(current.accountId, 1);
		const hosts = await moveHostsOf(principal, current);
		if (body.hostId !== undefined && !hosts.includes(body.hostId)) {
			throw placementError(
				"unavailable",
				"host_unavailable",
				"The host asked for isn't one this sandbox may use: an online host in its pool, within its host labels and pin",
			);
		}
		if (body.hostId !== undefined && body.hostId === current.hostId) {
			throw new KantelError("invalid", "The sandbox is on that host already");
		}
		requireSetupScope(principal, role, current);
		await provisionedAgain(principal, role, current);
		const operationId = randomId("mov");
		const began = running
			? // Running on while its first copy is made: only its move, and the egress revision its start on the new host
				// sends (an update read before it is older, and loses).
				await transition(
					current.id,
					"running",
					(latest) => {
						const egressRevision = later(latest.egressRevision);
						return {
							...latest,
							egressRevision,
							moving: {
								operationId,
								at: now(),
								heartbeatAt: now(),
								phase: "copying",
								from: "running",
								...(body.hostId === undefined ? {} : { to: body.hostId }),
								before: {},
								egressRevision,
								...(latest.signingFloor === undefined ? {} : { signingVersion: latest.signingFloor }),
								// A stop it owes already (its stop's `stopFor`, which the move's own stop clears): owed still once it ends.
								...(latest.stopFor === undefined ? {} : { stopAfter: latest.stopFor }),
							},
						};
					},
					(latest) =>
						latest.type === "microvm" &&
						latest.lifecycle === current.lifecycle &&
						latest.moving === undefined &&
						latest.upgrading === undefined &&
						(from === undefined || latest.hostId === from),
				)
			: await transition(
					current.id,
					current.state,
					(latest) =>
						withState(latest, "starting", {
							ports: [],
							pausedSnapshotId: undefined,
							...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
							// Its egress is read afresh for its start on the new host: an update read before is older, and loses.
							egressRevision: later(latest.egressRevision),
							moving: {
								operationId,
								at: now(),
								heartbeatAt: now(),
								phase: "copying",
								from: latest.state === "paused" ? "paused" : "stopped",
								...(body.hostId === undefined ? {} : { to: body.hostId }),
								before: {
									...(latest.stoppedAt === undefined ? {} : { stoppedAt: latest.stoppedAt }),
									...(latest.reason === undefined ? {} : { reason: latest.reason }),
									...(latest.pausedSnapshotId === undefined ? {} : { pausedSnapshotId: latest.pausedSnapshotId }),
									...(latest.mounts === undefined ? {} : { mounts: latest.mounts }),
									...(latest.mountsAt === undefined ? {} : { mountsAt: latest.mountsAt }),
								},
								egressRevision: later(latest.egressRevision),
								...(latest.signingFloor === undefined ? {} : { signingVersion: latest.signingFloor }),
							},
						}),
					(latest) =>
						latest.type === "microvm" &&
						latest.lifecycle === current.lifecycle &&
						(from === undefined || latest.hostId === from),
				);
		if (!("moved" in began))
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}; try the move again`);
		const starting = began.moved;
		// An evacuation's is the deployment's, whoever's account the sandbox is in.
		if (from === undefined) {
			await holdAccount(principal, starting.accountId, () => restoreMove(sandboxId, operationId));
		}
		const provisioning = await provisionedAgain(principal, role, starting, true);
		const work = track([current.id], async (): Promise<StoredSandbox> => {
			// Said every so often while this gateway is at it: a record gone quiet is a gateway gone, settled by the sweep.
			const heartbeat = setInterval(() => {
				patchSandbox(sandboxId, (latest) =>
					latest.moving?.operationId === operationId
						? { ...latest, moving: { ...latest.moving, heartbeatAt: now() } }
						: undefined,
				).catch(() => undefined);
			}, UPGRADE_HEARTBEAT_MS);
			(heartbeat as { unref?: () => void }).unref?.();
			try {
				let egress: Awaited<ReturnType<typeof egressFor>>;
				try {
					egress = await egressFor(starting.accountId, starting);
				} catch (error) {
					await restoreMove(sandboxId, operationId);
					throw error;
				}
				let placement: Placement;
				// Whether its memory goes too, as its backend chose with the host (`onPlanned`), and why not.
				let keptMemory = false;
				let restartReason: string | undefined;
				// A running one's commands as its stop for a restart found them (`onStopping`), which that stop ends.
				let stoppedWith: StoredCommand[] | undefined;
				try {
					placement = await move(
						current.id,
						{
							accountId: current.accountId,
							env: starting.env,
							eligibleHosts: hosts.filter((hostId) => hostId !== current.hostId),
							...(body.hostId === undefined ? {} : { to: body.hostId }),
							...pooled(current.poolId),
							...backendEgressOf(egress),
							egressRevision: starting.egressRevision,
							...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
							...(running
								? {
										running: true,
										onStopping: async (hostId) => {
											await stopForMove(sandboxId, operationId, hostId);
											// To restart it: its commands brought up to date while its machine still runs, so one that ended
											// keeps its end, and the rest, listed now it is `starting` (none starts until it runs on its new
											// machine), end with its stop (`onFinalCopy`).
											if (!keptMemory) {
												stoppedWith = (await reconciledCommands(sandboxId).catch(() => [])).filter(
													(command) => command.state === "running",
												);
											}
										},
									}
								: {}),
							onFinalCopy: (hostId) => {
								patchSandbox(sandboxId, (latest) =>
									latest.moving?.operationId === operationId
										? { ...latest, moving: { ...latest.moving, phase: "final-copy", to: hostId } }
										: undefined,
								).catch(() => undefined);
								// Its processes ended with its stop, its commands with them; kept in its memory, they carry on. Those its
								// stop found, not asked of its backend again (brought up to date before its stop): the move may place it
								// on its new machine meanwhile, and a command started there is never one of them.
								if (!keptMemory && stoppedWith !== undefined) {
									keepGoing(
										killCommandsOf(sandboxId, {
											listed: stoppedWith,
											note: restartedByMove(restartReason),
											reconcile: false,
										}),
									);
								}
							},
							onStarting: (hostId) => {
								patchSandbox(sandboxId, (latest) =>
									latest.moving?.operationId === operationId
										? { ...latest, moving: { ...latest.moving, phase: "starting", to: hostId } }
										: undefined,
								).catch(() => undefined);
							},
							...(keepMemory ? { keepMemory: true } : {}),
							// Said before anything is copied: where it goes, and whether its memory goes too, or why it restarts.
							// Must land: the record says so, and its commands are kept or ended by it. Its backend gives the move up,
							// nothing sent, if it doesn't.
							onPlanned: async (hostId, memory) => {
								const written = await patchSandbox(sandboxId, (latest) =>
									latest.moving?.operationId === operationId
										? {
												...latest,
												moving: {
													...latest.moving,
													to: hostId,
													keepMemory: memory.kept,
													...(memory.reason === undefined ? {} : { restartReason: memory.reason }),
												},
											}
										: undefined,
								);
								if (written === undefined) throw new KantelError("conflict", "The sandbox changed as its move began");
								keptMemory = memory.kept;
								restartReason = memory.reason;
							},
						},
						operationId,
					);
				} catch (error) {
					if (!isUpgradeOutcomeUnknown(error)) {
						await restoreMove(sandboxId, operationId);
						throw error;
					}
					// Sent, and not answered: asked what became of it, never guessed. One that can't be told yet stays moving, for
					// the sweep to settle once its hosts answer.
					let outcome: MoveOutcome | undefined;
					try {
						outcome = await backend.settleMove?.(sandboxId, operationId);
					} catch {
						throw new KantelError("unavailable", MOVE_OUTCOME_UNKNOWN);
					}
					if (outcome?.state !== "done") {
						await restoreMove(sandboxId, operationId);
						throw new KantelError("unavailable", `The move didn't happen: ${outcome?.reason ?? messageOf(error)}`);
					}
					placement = outcome.placement;
				}
				const committed = await commitMove(
					sandboxId,
					operationId,
					placement,
					egress.signingVersion,
					egress.signingState,
				);
				if (committed?.state === "running" && provisioning !== undefined) {
					await provision(committed.id, provisioning.environments).catch(() => undefined);
				}
				return committed ?? (await mustGetSandbox(sandboxId));
			} finally {
				clearInterval(heartbeat);
			}
		});
		if (body.wait === false) {
			keepGoing(work);
			return starting;
		}
		return work;
	}

	// Evacuations: every sandbox moved off a draining host (docs/design/disk-store.md, "Draining a host").

	/** The hosts whose evacuation this gateway is carrying on. */
	const evacuating = new Set<string>();

	const evacuationDone = (item: StoredEvacuationSandbox) =>
		item.state === "moved" || item.state === "skipped" || item.state === "failed";

	/** An evacuation's counts and state, as the host's summary and its own view have them. */
	function evacuationProgress(evacuation: StoredEvacuation): computeSchema.HostEvacuationProgress {
		const count = (state: StoredEvacuationSandbox["state"]) =>
			evacuation.sandboxes.filter((item) => item.state === state).length;
		return {
			state: evacuation.state,
			...(evacuation.reason === undefined ? {} : { reason: evacuation.reason }),
			startedAt: evacuation.startedAt,
			...(evacuation.endedAt === undefined ? {} : { endedAt: evacuation.endedAt }),
			moved: count("moved"),
			remaining: count("waiting") + count("moving"),
			skipped: count("skipped"),
			failed: count("failed"),
		};
	}

	/**
	 * An evacuation as the API answers it. Each sandbox is named only to a caller who may see it now: the deployment's
	 * super-admin (`everyName`), else one who may see its record as it is (`canSee`, in the account where they have
	 * `role`); one gone is judged as it was when taken. One moving says where its move has got, read from its record.
	 */
	async function evacuationView(
		principal: Principal,
		evacuation: StoredEvacuation,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		const sandboxes = await Promise.all(
			evacuation.sandboxes.map(async (item): Promise<computeSchema.HostEvacuationSandbox> => {
				const record = item.state === "moving" || !everyName ? await store.sandboxes.get(item.sandboxId) : undefined;
				const phase = item.state === "moving" ? record?.moving?.phase : undefined;
				// Its record as it is now, deleted or not; only one gone altogether is judged as it was, and never to a key
				// held to some sandboxes.
				const named =
					everyName ||
					(record !== undefined
						? role !== undefined && (await canSee(principal, record, role))
						: !(principal.kind === "key" && principal.limits.sandboxIds !== undefined) &&
							(item.visibility !== "private" || item.ownerUserId === principal.userId));
				return {
					sandboxId: item.sandboxId,
					...(named && item.name !== undefined ? { name: item.name } : {}),
					type: item.type,
					state: item.state,
					...(phase === undefined ? {} : { phase }),
					...(item.hostId === undefined ? {} : { hostId: item.hostId }),
					...(item.keptMemory === undefined ? {} : { keptMemory: item.keptMemory }),
					...(item.reason === undefined ? {} : { reason: item.reason }),
				};
			}),
		);
		return { hostId: evacuation.id, ...evacuationProgress(evacuation), sandboxes };
	}

	/** A host's last evacuation, `not_found` when it has had none. */
	async function evacuationOf(
		principal: Principal,
		hostId: string,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		const read = await store.evacuations.get(hostId);
		if (read === undefined) throw new KantelError("not_found", "The host has had no evacuation");
		const evacuation = (await settleEndedEvacuation(read)) ?? read;
		return evacuationView(principal, evacuation, everyName, role);
	}

	/**
	 * `POST /hosts/{hostId}/evacuation`: drains the host, where it isn't draining, and begins moving every sandbox off
	 * it, carried on in the background (`carryOnEvacuation`) by this gateway, and should it go, by the sweep's. The one
	 * running already is answered as it is; one that has ended is begun again, with what is on the host now.
	 */
	async function startEvacuation(
		principal: Principal,
		host: StoredHost,
		everyName: boolean,
		role?: MemberRole,
	): Promise<computeSchema.HostEvacuation> {
		if (host.state === "revoked") throw new KantelError("conflict", "The host is revoked");
		if (backend.move === undefined) throw new KantelError("not_supported", MOVE_UNSUPPORTED);
		const running = await store.evacuations.get(host.id);
		if (running?.state === "running") return evacuationView(principal, running, everyName, role);
		if (!(await connectedHosts()).has(host.id)) {
			throw new KantelError("unavailable", "The host isn't connected: move its sandboxes off once it is back");
		}
		// Drained first, so no new sandbox lands on it as its sandboxes go.
		if (host.state !== "draining") await changeHost(host, { draining: true });
		// Its sandboxes listed as it begins, so the answer has them: written with the record, before any gateway holds it.
		const sandboxes = (await store.sandboxes.list({ hostId: host.id }, { state: LISTED_STATES })).flatMap((sandbox) => {
			const item = evacuationSandboxOf(host.id, undefined, sandbox, false);
			return item === undefined ? [] : [item];
		});
		const fresh: StoredEvacuation = {
			id: host.id,
			run: randomId("evac"),
			state: "running",
			startedAt: now(),
			by: {
				userId: principal.userId,
				superAdmin: everyName,
				...(principal.kind === "key"
					? { scopes: [...principal.scopes] }
					: principal.token?.scopes === undefined
						? {}
						: { scopes: [...principal.token.scopes] }),
			},
			sandboxes,
		};
		// One at a time: of two calls at once, one begins it and the other answers it.
		const begun =
			((await store.evacuations.insert(fresh))
				? fresh
				: await store.evacuations.update(host.id, (current) => (current.state === "running" ? undefined : fresh))) ??
			(await store.evacuations.get(host.id));
		if (begun === undefined) throw new KantelError("conflict", "The host's evacuation changed as it began; try again");
		keepGoing(carryOnEvacuation(host.id));
		return evacuationView(principal, begun, everyName, role);
	}

	/**
	 * Writes an evacuation's sandboxes as `change` makes them from the record as it is now, only while it is the run
	 * `run`: a write never lands on a later evacuation of the host. With `token`, only while that lease holds it, running,
	 * so a gateway that lost it (its lease run out, another taking it on) looks and begins moves no more; without, a
	 * move's outcome, which lands whoever holds it, and after it ended (undrained as the move went on).
	 */
	function changeEvacuation(
		hostId: string,
		run: string,
		change: (sandboxes: readonly StoredEvacuationSandbox[]) => readonly StoredEvacuationSandbox[] | undefined,
		token?: string,
	): Promise<StoredEvacuation | undefined> {
		return store.evacuations.update(hostId, (current) => {
			if (current.run !== run) return undefined;
			if (
				token !== undefined &&
				(current.state !== "running" || current.lease?.token !== token || current.lease.until <= now())
			) {
				return undefined;
			}
			const sandboxes = change(current.sandboxes);
			return sandboxes === undefined ? undefined : { ...current, sandboxes };
		});
	}

	/** One sandbox of an evacuation as its record is now (`undefined`: gone, so it is left out). */
	function evacuationSandboxOf(
		hostId: string,
		item: StoredEvacuationSandbox | undefined,
		sandbox: StoredSandbox | undefined,
		ours: boolean,
	): StoredEvacuationSandbox | undefined {
		if (sandbox === undefined || sandbox.state === "deleted" || sandbox.state === "deleting") return undefined;
		const base: StoredEvacuationSandbox = item ?? {
			sandboxId: sandbox.id,
			accountId: sandbox.accountId,
			...(sandbox.name === undefined ? {} : { name: sandbox.name }),
			type: sandbox.type,
			visibility: sandbox.visibility,
			ownerUserId: sandbox.ownerUserId,
			state: "waiting",
		};
		if (item !== undefined && evacuationDone(item)) return item;
		// Its move is this gateway's: its outcome is written as it ends.
		if (ours) return base;
		// Moved, by this evacuation or by anyone.
		if (sandbox.hostId !== hostId && sandbox.moving === undefined) {
			return {
				...base,
				state: "moved",
				...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
				keptMemory: sandbox.moved?.keptMemory ?? false,
				...(sandbox.moved?.restartReason === undefined ? {} : { reason: sandbox.moved.restartReason }),
			};
		}
		// A move under way, this evacuation's (its gateway gone, for the sweep to settle) or anyone's: waited for.
		if (sandbox.moving !== undefined) return { ...base, state: "moving" };
		const waiting = (from: StoredEvacuationSandbox): StoredEvacuationSandbox => {
			if (sandbox.type !== "microvm") {
				return { ...from, state: "skipped", reason: "An isolate doesn't move to another host" };
			}
			if (sandbox.hostPin !== undefined) {
				return { ...from, state: "skipped", reason: "It's kept to this host: its create named the host" };
			}
			if (sandbox.state === "error") {
				return { ...from, state: "skipped", reason: "It's in error: recover or delete it, then move it" };
			}
			return { ...from, state: "waiting" };
		};
		// This evacuation's move of it, ended with no answer to its gateway (gone): tried again, a few times.
		if (base.state === "moving") {
			const attempts = (base.attempts ?? 0) + 1;
			if (attempts >= EVACUATION_ATTEMPTS) {
				return {
					...base,
					attempts,
					state: "failed",
					reason: `Its move was cut short ${attempts} times; it's where it was`,
				};
			}
			const { claim: _claim, ...unclaimed } = base;
			return waiting({ ...unclaimed, attempts });
		}
		return waiting(base);
	}

	/**
	 * Looks at an evacuation's host again, and writes its sandboxes as they are now (`evacuationSandboxOf`): each on it,
	 * in the order the store has them, those it had that are elsewhere now, and those gone left out. `ours` are this
	 * gateway's moves under way; written only while its lease (`token`) holds it.
	 */
	async function lookAtEvacuation(
		hostId: string,
		run: string,
		token: string,
		ours: ReadonlySet<string>,
	): Promise<StoredEvacuation | undefined> {
		const read = await store.evacuations.get(hostId);
		if (read === undefined || read.run !== run || read.state !== "running") return undefined;
		const onHost = await store.sandboxes.list({ hostId }, { state: LISTED_STATES });
		const records = new Map(onHost.map((sandbox) => [sandbox.id, sandbox]));
		for (const item of read.sandboxes) {
			if (!records.has(item.sandboxId) && !evacuationDone(item)) {
				const elsewhere = await store.sandboxes.get(item.sandboxId);
				if (elsewhere !== undefined) records.set(item.sandboxId, elsewhere);
			}
		}
		return changeEvacuation(
			hostId,
			run,
			(sandboxes) => {
				const known = new Set(sandboxes.map((item) => item.sandboxId));
				const kept = sandboxes.flatMap((item) => {
					if (evacuationDone(item)) return [item];
					const next = evacuationSandboxOf(hostId, item, records.get(item.sandboxId), ours.has(item.sandboxId));
					return next === undefined ? [] : [next];
				});
				const added = onHost.flatMap((sandbox) => {
					if (known.has(sandbox.id)) return [];
					const next = evacuationSandboxOf(hostId, undefined, sandbox, false);
					return next === undefined ? [] : [next];
				});
				return [...kept, ...added];
			},
			token,
		);
	}

	/** Ends an evacuation as `state`, said `reason`, its lease let go. */
	async function endEvacuation(
		hostId: string,
		run: string,
		token: string,
		state: "done" | "failed" | "stopped",
		reason?: string,
	): Promise<void> {
		await store.evacuations.update(hostId, (current) => {
			// Only by the gateway holding it: one that lost it never ends another's.
			if (current.run !== run || current.state !== "running") return undefined;
			if (current.lease?.token !== token || current.lease.until <= now()) return undefined;
			const { lease: _lease, ...rest } = current;
			return { ...rest, state, ...(reason === undefined ? {} : { reason }), endedAt: now() };
		});
	}

	/**
	 * The person an evacuation's moves are made as: who began it, with the rights they began it with, held to the scopes
	 * of the key or personal access token they began it with (a move that would set up repositories needs `exec`).
	 */
	async function evacuatorOf(evacuation: StoredEvacuation): Promise<PersonPrincipal> {
		const user = await store.users.get(evacuation.by.userId);
		const { scopes } = evacuation.by;
		return {
			kind: "person",
			userId: evacuation.by.userId,
			name: user?.name ?? "",
			superAdmin: evacuation.by.superAdmin,
			personalAccountId: user?.personalAccountId ?? "",
			...(scopes === undefined
				? {}
				: {
						token: {
							id: `evacuation-${evacuation.run}`,
							name: "Host evacuation",
							scopes: [...scopes],
							expiresAt: Number.MAX_SAFE_INTEGER,
						},
					}),
		};
	}

	/**
	 * What a move's failure makes of its sandbox in an evacuation: `skipped` where it can't move at all (no other host in
	 * its pool takes it, the account is at its limit, its hosts don't move sandboxes), `waiting` again where it changed
	 * under the move (tried again, a few times), `failed` where the move began and was rolled back. Undefined where its
	 * outcome isn't known yet: it is still moving, and looked at again.
	 */
	function evacuationOutcome(
		item: StoredEvacuationSandbox,
		error: unknown,
	): Pick<StoredEvacuationSandbox, "state" | "reason" | "attempts"> | undefined {
		const reason = messageOf(error);
		if (!(error instanceof KantelError)) return { state: "failed", reason };
		// Not known yet, or moved by another call: looked at again, from its record.
		if (error.message === MOVE_OUTCOME_UNKNOWN || error.message === MOVED_ELSEWHERE) return undefined;
		if (
			placementReasonOf(error) !== undefined ||
			error.code === "exhausted" ||
			error.code === "not_supported" ||
			error.code === "invalid" ||
			error.code === "forbidden"
		) {
			return { state: "skipped", reason };
		}
		if (error.code === "conflict") {
			const attempts = (item.attempts ?? 0) + 1;
			return attempts >= EVACUATION_ATTEMPTS ? { state: "failed", reason, attempts } : { state: "waiting", attempts };
		}
		return { state: "failed", reason };
	}

	/**
	 * Moves one sandbox off an evacuation's host as a move does by default, only while it is still there, and writes what
	 * became of it on its claim (`claim`): never on a later claim of it, whoever holds the evacuation then.
	 */
	async function moveOff(
		hostId: string,
		run: string,
		claim: string,
		sandboxId: string,
		evacuator: PersonPrincipal,
	): Promise<void> {
		const ours = (item: StoredEvacuationSandbox) =>
			item.sandboxId === sandboxId && item.state === "moving" && item.claim === claim;
		let ended: (item: StoredEvacuationSandbox) => Partial<StoredEvacuationSandbox> | undefined;
		try {
			const moved = await moveToHost(evacuator, "admin", sandboxId, {}, false, hostId);
			const outcome: Partial<StoredEvacuationSandbox> =
				moved.hostId !== undefined && moved.hostId !== hostId
					? {
							state: "moved",
							hostId: moved.hostId,
							keptMemory: moved.moved?.keptMemory ?? false,
							...(moved.moved?.restartReason === undefined ? {} : { reason: moved.moved.restartReason }),
						}
					: { state: "failed", reason: "It's still on this host" };
			ended = () => outcome;
		} catch (error) {
			ended = (item) => evacuationOutcome(item, error);
		}
		await changeEvacuation(hostId, run, (sandboxes) =>
			sandboxes.map((item) => {
				if (!ours(item)) return item;
				const outcome = ended(item);
				if (outcome === undefined) return item;
				const { claim: _claim, ...rest } = item;
				return { ...rest, ...outcome };
			}),
		);
	}

	/**
	 * Settles the sandboxes an evacuation that has ended left `moving` (its moves inherited from a gateway gone, or under
	 * way as its host was revoked), from their records: one moving still is left for later, one elsewhere has moved,
	 * and one still on the host failed. Answers what was written, if anything.
	 */
	async function settleEndedEvacuation(evacuation: StoredEvacuation): Promise<StoredEvacuation | undefined> {
		if (evacuation.state === "running") return undefined;
		const moving = evacuation.sandboxes.filter((item) => item.state === "moving");
		if (moving.length === 0) return undefined;
		const records = new Map<string, StoredSandbox | undefined>();
		for (const item of moving) records.set(item.sandboxId, await store.sandboxes.get(item.sandboxId));
		return changeEvacuation(evacuation.id, evacuation.run, (sandboxes) => {
			let changed = false;
			const next = sandboxes.map((item): StoredEvacuationSandbox => {
				if (item.state !== "moving") return item;
				const sandbox = records.get(item.sandboxId);
				if (sandbox?.moving !== undefined) return item;
				changed = true;
				const { claim: _claim, ...rest } = item;
				if (sandbox !== undefined && sandbox.hostId !== evacuation.id && sandbox.state !== "deleted") {
					return {
						...rest,
						state: "moved",
						...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
						keptMemory: sandbox.moved?.keptMemory ?? false,
						...(sandbox.moved?.restartReason === undefined ? {} : { reason: sandbox.moved.restartReason }),
					};
				}
				return { ...rest, state: "failed", reason: "Its move didn't finish; it's where it was" };
			});
			return changed ? next : undefined;
		});
	}

	/**
	 * Carries on a host's evacuation, holding it (`lease`, said every `EVACUATION_HEARTBEAT_MS`) so one gateway at a
	 * time does. Each look at the host (`lookAtEvacuation`) takes in what changed, then up to `EVACUATION_MOVES` moves
	 * are under way at once, counting those it finds moving that it didn't begin (a gateway gone, settled by the sweep).
	 * It ends once each sandbox has moved, been skipped or failed, or as the host is undrained (`stopped`, once every move
	 * under way has ended, those taken on included) or revoked (`failed`, once its own have; the rest are settled after,
	 * `settleEndedEvacuation`). While the host isn't connected, it waits. A gateway that dies leaves it held until its lease runs out, and the
	 * sweep then carries it on.
	 */
	async function carryOnEvacuation(hostId: string): Promise<void> {
		if (evacuating.has(hostId)) return;
		const token = randomSlug(12);
		const claimed = await store.evacuations.update(hostId, (current) =>
			current.state !== "running" || (current.lease !== undefined && current.lease.until > now())
				? undefined
				: { ...current, lease: { token, until: now() + EVACUATION_LEASE_MS } },
		);
		if (claimed === undefined) return;
		evacuating.add(hostId);
		const { run } = claimed;
		let held = true;
		const heartbeat = setInterval(() => {
			store.evacuations
				.update(hostId, (current) =>
					current.lease?.token === token && current.state === "running"
						? { ...current, lease: { token, until: now() + EVACUATION_LEASE_MS } }
						: undefined,
				)
				.then((written) => {
					if (written === undefined) held = false;
				})
				.catch(() => undefined);
		}, EVACUATION_HEARTBEAT_MS);
		(heartbeat as { unref?: () => void }).unref?.();
		const moves = new Map<string, Promise<void>>();
		try {
			const evacuator = await evacuatorOf(claimed);
			// Why it is ending (undrained, revoked): no move begins after, and it ends once those under way have.
			let stopping: { readonly state: "stopped" | "failed"; readonly reason: string } | undefined;
			while (!closing && held) {
				const host = (await ensureHosts()).find((known) => known.id === hostId);
				if (host === undefined || host.state === "revoked") {
					stopping = { state: "failed", reason: "The host was revoked" };
				} else if (host.state !== "draining") {
					stopping ??= { state: "stopped", reason: "The host was undrained" };
				}
				const looked = await lookAtEvacuation(hostId, run, token, new Set(moves.keys()));
				if (looked === undefined || looked.lease?.token !== token) return;
				// Under way: those its record has moving (this gateway's, and any it took on from one gone), and this one's.
				const underWay = new Set([
					...looked.sandboxes.filter((item) => item.state === "moving").map((item) => item.sandboxId),
					...moves.keys(),
				]);
				if (stopping !== undefined) {
					// A revoked host's moves may never settle: they are settled after it ends (`settleEndedEvacuation`).
					if (moves.size === 0 && (underWay.size === 0 || stopping.state === "failed")) {
						await endEvacuation(hostId, run, token, stopping.state, stopping.reason);
						return;
					}
				} else if (underWay.size === 0 && looked.sandboxes.every(evacuationDone)) {
					await endEvacuation(
						hostId,
						run,
						token,
						looked.sandboxes.some((item) => item.state === "failed") ? "failed" : "done",
					);
					return;
				} else if ((await connectedHosts()).has(hostId)) {
					let free = EVACUATION_MOVES - underWay.size;
					for (const item of looked.sandboxes) {
						if (free <= 0 || !held || closing) break;
						if (item.state !== "waiting") continue;
						const sandbox = await store.sandboxes.get(item.sandboxId);
						if (
							sandbox === undefined ||
							sandbox.hostId !== hostId ||
							!EVACUABLE.has(sandbox.state) ||
							sandbox.moving !== undefined ||
							sandbox.upgrading !== undefined
						) {
							continue;
						}
						// Claimed under the lease, and only while fewer than two are moving as the record is now.
						const claim = randomSlug(10);
						const marked = await changeEvacuation(
							hostId,
							run,
							(sandboxes) =>
								sandboxes.some((other) => other.sandboxId === item.sandboxId && other.state === "waiting") &&
								sandboxes.filter((other) => other.state === "moving").length < EVACUATION_MOVES
									? sandboxes.map((other) =>
											other.sandboxId === item.sandboxId ? { ...other, state: "moving" as const, claim } : other,
										)
									: undefined,
							token,
						);
						if (marked === undefined) continue;
						free--;
						const move = moveOff(hostId, run, claim, item.sandboxId, evacuator)
							.catch(() => undefined)
							.finally(() => moves.delete(item.sandboxId));
						moves.set(item.sandboxId, move);
					}
				}
				const tick = delay(EVACUATION_TICK_MS);
				await Promise.race([tick.done, ...moves.values()]);
				tick.cancel();
			}
		} finally {
			clearInterval(heartbeat);
			evacuating.delete(hostId);
			// Let go, so another gateway may take it on at once (a move of this one's still under way is waited for there).
			await store.evacuations
				.update(hostId, (current) => {
					if (current.lease?.token !== token) return undefined;
					const { lease: _lease, ...rest } = current;
					return rest;
				})
				.catch(() => undefined);
		}
	}

	/**
	 * A running sandbox's move `operationId` as its backend stops it for its final copy: `starting` from here, as a boot
	 * is (its commands and files wait, its ports' exposures end, its mounts to be made again on its new host), only while
	 * it is running with this move still. Rejects otherwise (a stop, pause, exit or revocation landed first), and its
	 * backend rolls the move back, never stopping it. Asked again for the same move once it is `starting`, it is done.
	 */
	async function stopForMove(sandboxId: string, operationId: string, hostId: string): Promise<void> {
		const stopping = await transition(
			sandboxId,
			["running", "starting"],
			(latest) =>
				latest.state === "starting" || latest.moving === undefined
					? latest
					: withState(latest, "starting", {
							ports: [],
							...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
							moving: { ...latest.moving, phase: "stopping", to: hostId },
						}),
			(latest) =>
				latest.moving?.operationId === operationId &&
				latest.moving.from === "running" &&
				// `starting` only as this move's own stop left it (its phase on from copying), never another's start.
				(latest.state === "running" || latest.moving.phase !== "copying") &&
				// Its source revoked meanwhile: not stopped for a move that can only roll back there.
				!(latest.hostId !== undefined && latest.strandedOn?.includes(latest.hostId) === true),
		);
		if (!("moved" in stopping)) {
			throw new KantelError("conflict", `The sandbox is ${stopping.lost.state} now, so its move was stopped`);
		}
	}

	/**
	 * Puts a moving record back as it was before move `operationId` (stopped or paused, with its stop's time, reason and
	 * mounts), once its backend has said it didn't happen: it never left its host. Nothing happens to one no longer
	 * moving by that operation. A running sandbox's is as its move left it: running still where it was never stopped
	 * for it (or as a stop, pause or exit meanwhile left it), else started there again (`startAfterMove`).
	 */
	async function restoreMove(sandboxId: string, operationId: string): Promise<void> {
		const read = await store.sandboxes.get(sandboxId);
		if (read?.moving?.operationId !== operationId) return;
		if (read.moving.from === "running") {
			if (read.state === "starting") return startAfterMove(sandboxId, operationId);
			// Its move cleared off it, as it is: a record moved to `starting` since is the stop's for this move, and started.
			// Running still on a source revoked while it moved (`strandOn` kept it for this): `error`, as a revocation leaves it.
			const cleared = await patchSandbox(sandboxId, (latest) => {
				if (latest.moving?.operationId !== operationId || latest.state === "starting") return undefined;
				const { moving: _done, ...rest } = latest;
				return latest.state === "running" &&
					latest.hostId !== undefined &&
					latest.strandedOn?.includes(latest.hostId) === true
					? withState(rest, "error", { reason: HOST_REVOKED_REASON, ports: [] })
					: latest.state === "running"
						? { ...rest, ...owedStop(latest) }
						: rest;
			}).catch(() => undefined);
			if (cleared === undefined && (await store.sandboxes.get(sandboxId))?.moving?.operationId === operationId) {
				return startAfterMove(sandboxId, operationId);
			}
			return;
		}
		await transition(
			sandboxId,
			"starting",
			(latest) => {
				const moving = latest.moving;
				if (moving === undefined) return latest;
				const { before } = moving;
				// Back on a source revoked while it moved: that is its state, as a revocation would have left it.
				if (latest.hostId !== undefined && latest.strandedOn?.includes(latest.hostId) === true) {
					return {
						...withState(latest, "error", { reason: HOST_REVOKED_REASON, ports: [] }),
						mounts: before.mounts,
						mountsAt: before.mountsAt,
						moving: undefined,
					};
				}
				return {
					...latest,
					state: moving.from,
					lifecycle: (latest.lifecycle ?? 0) + 1,
					stoppedAt: before.stoppedAt,
					reason: before.reason,
					pausedSnapshotId: before.pausedSnapshotId,
					mounts: before.mounts,
					mountsAt: before.mountsAt,
					moving: undefined,
				};
			},
			(latest) => latest.moving?.operationId === operationId,
		).catch(() => undefined);
	}

	/**
	 * Starts a running sandbox again where it was, once its move `operationId` was rolled back after it was stopped for
	 * it: still `starting`, its egress read afresh, it boots as a start boots it there (`boot`), and is `error` if that
	 * fails. Its move stays on it until that boot is published (cleared with it), so a gateway gone meanwhile leaves it
	 * for the sweep, whose settling finds the move undone and starts it again here. Back on a source revoked meanwhile,
	 * it is `error`, as a revocation leaves it.
	 */
	async function startAfterMove(sandboxId: string, operationId: string): Promise<void> {
		const cleared = await transition(
			sandboxId,
			"starting",
			(latest) => {
				if (latest.hostId !== undefined && latest.strandedOn?.includes(latest.hostId) === true) {
					const { moving: _done, ...rest } = latest;
					return withState(rest, "error", { reason: HOST_REVOKED_REASON, ports: [] });
				}
				return { ...latest, egressRevision: later(latest.egressRevision) };
			},
			(latest) => latest.moving?.operationId === operationId,
		).catch(() => undefined);
		if (cleared === undefined || !("moved" in cleared) || cleared.moved.state !== "starting") return;
		const again = cleared.moved;
		const hostId = again.hostId;
		// Stopped keeping its memory for a move that kept it (its record says so before anything is sent: `onPlanned`
		// must land): resumed from that memory, its programs carrying on. Otherwise started on its disk.
		const resumes = again.moving?.keepMemory === true;
		const egress = await bootEgressFor(again.accountId, again);
		await boot(
			sandboxId,
			async () => {
				if (hostId === undefined) throw new KantelError("unavailable", "The sandbox has no host to start on again");
				const placement = await (resumes ? backend.resume : backend.start).call(backend, sandboxId, {
					...sizingOf(again),
					env: again.env,
					eligibleHosts: [hostId],
					...egress.spec(),
					...(again.mounts === undefined ? {} : { mounts: backendMounts(again.mounts) }),
				});
				// Resumed from its memory: a kill made while it was stopped for the move reaches its command now.
				if (resumes) await sendPendingKills(sandboxId).catch(() => undefined);
				return placement;
			},
			undefined,
			{
				egressRevision: again.egressRevision,
				...egress.signing,
			},
			(latest) => ({ moving: undefined, ...owedStop(latest) }),
		).catch(() => undefined);
		// A boot that failed leaves it `error` with its move, which is undone: cleared, as the error leaves it.
		await patchSandbox(sandboxId, (latest) =>
			latest.moving?.operationId === operationId && latest.state === "error"
				? { ...latest, moving: undefined }
				: undefined,
		).catch(() => undefined);
	}

	/**
	 * Publishes move `operationId`'s sandbox, running on its new host, as a boot publishes one (`boot`): its egress
	 * reconciled before it runs, a delete meanwhile destroying it. Its snapshots from before stay on its old host, its
	 * history: none is what a later start or fork there takes, so its newest snapshot is let go.
	 */
	async function commitMove(
		sandboxId: string,
		operationId: string,
		placement: Placement,
		signingVersion?: number,
		signingState?: string,
	): Promise<StoredSandbox | undefined> {
		const latest = await store.sandboxes.get(sandboxId);
		const moving = latest?.moving;
		if (latest === undefined || moving?.operationId !== operationId) return latest;
		// Restarted there: the memory its commands ran in (a paused one's, a running one's its move stopped) is let go as
		// it is published on its new host, in that write (`memoryDropped`): a command another gateway starts there once it
		// runs is of the new generation, and the commands of the old one are killed, saying why, straight after (`boot`),
		// and by any later read or sweep. Whichever gateway commits the move (its own, or the sweep's for one whose gateway went)
		// does it, and nothing is put back.
		const drops = moving.from !== "stopped" && moving.keepMemory !== true;
		// Its memory kept: a kill made while it was stopped for the move (or paused before it) reaches its command, which
		// runs on its new machine already, before it is published (whatever happens to its publishing).
		if (moving.from !== "stopped" && moving.keepMemory === true)
			await sendPendingKills(sandboxId).catch(() => undefined);
		const sentSigningVersion = signingVersion ?? moving.signingVersion;
		const committed = await boot(
			sandboxId,
			async () => placement,
			undefined,
			{
				egressRevision: moving.egressRevision,
				...(sentSigningVersion === undefined ? {} : { signingVersion: sentSigningVersion }),
				...(signingState === undefined ? {} : { signingState }),
			},
			(latest) => ({
				moving: undefined,
				latestSnapshotId: undefined,
				latestSnapshotAt: undefined,
				pausedSnapshotId: undefined,
				// What became of its memory, as its move said before it began.
				moved: {
					at: now(),
					keptMemory: latest.moving?.keepMemory === true,
					...(latest.moving?.restartReason === undefined ? {} : { restartReason: latest.moving.restartReason }),
				},
				...(drops ? droppedMemory(latest, restartedByMove(moving.restartReason)) : {}),
				...owedStop(latest),
			}),
		);
		return committed;
	}

	/**
	 * The sweep's settling of a move whose gateway has gone quiet (`moving.heartbeatAt`), or whose outcome its backend
	 * couldn't tell, as `settleStuckUpgrade` settles an upgrade: done, published; failed, put back; one its backend still
	 * can't tell left for next time. Taken on by moving its heartbeat on from the quiet one read, so one gateway settles it.
	 */
	async function settleStuckMove(sandbox: StoredSandbox): Promise<void> {
		const moving = sandbox.moving;
		if (moving === undefined) return;
		const { operationId } = moving;
		let mine = moving.heartbeatAt;
		const beat = async (to: number) => {
			const from = mine;
			const written = await patchSandbox(sandbox.id, (latest) =>
				latest.moving?.operationId === operationId && latest.moving.heartbeatAt === from
					? { ...latest, moving: { ...latest.moving, heartbeatAt: to } }
					: undefined,
			);
			if (written !== undefined) mine = to;
			return written !== undefined;
		};
		if (!(await beat(now()))) return;
		const heartbeat = setInterval(() => beat(now()).catch(() => undefined), UPGRADE_HEARTBEAT_MS);
		(heartbeat as { unref?: () => void }).unref?.();
		try {
			await track([sandbox.id], async () => {
				const outcome: MoveOutcome =
					backend.settleMove === undefined ? { state: "failed" } : await backend.settleMove(sandbox.id, operationId);
				if (outcome.state === "done") await commitMove(sandbox.id, operationId, outcome.placement);
				else await restoreMove(sandbox.id, operationId);
			});
		} catch (error) {
			clearInterval(heartbeat);
			await beat(moving.heartbeatAt).catch(() => undefined);
			throw error;
		} finally {
			clearInterval(heartbeat);
		}
	}

	/** Starts (fresh from the newest snapshot) or resumes (from memory when paused) a sandbox. */
	async function restart(
		principal: Principal,
		sandboxId: string,
		body: { readonly size?: computeSchema.SandboxSizeName; readonly wait?: boolean },
		how: "start" | "resume",
		settled = false,
	): Promise<Sandbox> {
		const { sandbox, role } = await sandboxFor(principal, sandboxId, "sandboxes:write");
		const current = await settledFor(principal, sandbox.id);
		// A move not yet settled may have a copy running on another host: settled first (one gone quiet here, else the
		// sweep), never booted over; a running one's too, before it is answered as running.
		if (current.moving !== undefined && !settled && current.moving.heartbeatAt + UPGRADE_STALE_MS <= now()) {
			await settleStuckMove(current).catch(() => undefined);
			return restart(principal, sandboxId, body, how, true);
		}
		if (current.state === "running") return sandboxView(current, principal);
		if (current.moving !== undefined) {
			throw new KantelError("conflict", "The sandbox's move to another host isn't settled yet; try again shortly");
		}
		if (current.state !== "stopped" && current.state !== "paused" && current.state !== "error") {
			throw new KantelError("conflict", `The sandbox is ${current.state}`);
		}
		if (current.type === "isolate" && body.size !== undefined)
			throw new KantelError("invalid", "Isolates have no size");
		await requireCapacity(current.accountId, 1);
		const hosts = await hostsToBoot(principal, current);
		const fromSnapshot = await latestRef(current);
		requireSetupScope(principal, role, current);
		// Refused now, as its create would be; read again once it is starting, for an attach meanwhile.
		await provisionedAgain(principal, role, current);
		const began = await transition(current.id, current.state, (latest) =>
			withState(latest, "starting", {
				size: body.size ?? latest.size,
				// A size it names replaces the shape it had; without one it keeps its shape.
				shape: body.size === undefined ? latest.shape : undefined,
				pausedSnapshotId: how === "resume" ? latest.pausedSnapshotId : undefined,
				...(latest.mounts === undefined ? {} : { mounts: pendingMounts(latest.mounts), mountsAt: undefined }),
				// Paused, and started from its disk rather than resumed: the commands its memory kept running go with that
				// memory. (One in `error` is left as it is: its machine may still be running, as a pause whose snapshot failed
				// resumes it, and a start finds it running.)
				...(how === "start" && latest.state === "paused"
					? { memoryDropping: pausedMemoryGone("started afresh from its disk") }
					: {}),
				// Its egress is read afresh for the boot: a revision of its own, so an update read before (from when it last
				// ran, still being retried) never equals it, and loses.
				egressRevision: later(latest.egressRevision),
				...bootLease(latest),
			}),
		);
		if (!("moved" in began)) {
			// Another call (on another gateway) got there first: a sandbox it has started is answered as it is.
			if (began.lost.state === "running" || began.lost.state === "starting") return sandboxView(began.lost, principal);
			throw new KantelError("conflict", `The sandbox is ${began.lost.state}`);
		}
		const starting = began.moved;
		await holdStart(principal, began.was, starting);
		// Its lease is kept fresh from now, through its preparation, to its end.
		const heartbeat = bootHeartbeat(starting);
		let provisioning: Provisioning | undefined;
		let bootOptions: BootOptions;
		let egress: Awaited<ReturnType<typeof bootEgressFor>>;
		try {
			provisioning = await provisionedAgain(principal, role, starting, true);
			// As written now it is starting: a change from here on moves its revision on, and its boot reconciles.
			egress = await bootEgressFor(starting.accountId, starting);
			bootOptions = {
				fromSnapshot,
				...sizingOf(starting),
				env: starting.env,
				eligibleHosts: hosts,
				...(starting.mounts === undefined ? {} : { mounts: backendMounts(starting.mounts) }),
				// The ports it kept through its stop come back as they were. One in `error` has none (its exit cleared them).
				...(starting.ports.length === 0 ? {} : { ports: starting.ports.map((entry) => entry.port) }),
			};
		} catch (error) {
			heartbeat.end();
			throw error;
		}
		const work = heartbeat.over(() =>
			track([current.id], async () => {
				// Resumed (from paused, or from error after a resume that failed): a kill made while it was paused reaches the
				// command its memory kept, if that memory came back; a guest that doesn't know the command takes it as done.
				const resumes = how === "resume";
				return bootProvisioned(
					current.id,
					async () => {
						const placement = await bootAgain(starting, { ...bootOptions, ...egress.spec() }, (options) =>
							how === "start" ? backend.start(current.id, options) : backend.resume(current.id, options),
						);
						// As soon as it runs, before it is published (whatever happens to its publishing).
						if (resumes) await sendPendingKills(current.id).catch(() => undefined);
						return placement;
					},
					provisioning,
					{
						egressRevision: starting.egressRevision,
						...egress.signing,
					},
				);
			}),
		);
		if (body.wait === true) await work;
		else keepGoing(work);
		return sandboxView(await mustGetSandbox(current.id), principal);
	}

	return {
		handlers,
		publicHandlers,

		async stillAllowed(text, sandboxId) {
			if (text === undefined) return true;
			const principal = await granteePrincipal(text);
			if (principal === undefined) return false;
			try {
				await sandboxFor(principal, sandboxId, "access");
				return true;
			} catch (error) {
				if (error instanceof KantelError) return false;
				throw error;
			}
		},

		noteActivity,

		async portNotRunning(sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || sandbox.state === "running" || sandbox.state === "deleted") return undefined;
			return portNotRunningText(sandbox, apiBasePath);
		},

		async carryOnDeletions() {
			for (const deletion of await store.deletions.list({ stage: "running" })) {
				if (deletion.dueAt <= now()) await carryOnDeletion(deletion.id).catch(() => undefined);
			}
			for (const departure of await store.departures.list()) {
				if (departure.dueAt <= now()) await carryOnDeparture(departure.id).catch(() => undefined);
			}
			for (const deletion of await store.organisationDeletions.list()) {
				if (deletion.dueAt <= now()) await carryOnOrganisationDeletion(deletion.id).catch(() => undefined);
			}
			return nextDeletionDue();
		},

		async githubWebhook(integrationId, request) {
			requireGithubRunners();
			return githubRunners.receive(integrationId, request);
		},

		async tickGithubRunners() {
			if (runnerSettings === undefined) return undefined;
			// A wake asked for while it runs stands.
			runnersDueAt = now() + IDLE_RUNNER_PASS_MS;
			const next = await githubRunners.tick();
			runnersDueAt = Math.min(runnersDueAt, next ?? runnersDueAt);
			return next;
		},

		async sweep(sweepOptions) {
			if (closing) return;
			const wait = sweepOptions?.wait;
			const settlements: Promise<unknown>[] = [];
			const startSettlement = (id: string, work: () => Promise<void>) => {
				if (settling.has(id)) return;
				settling.add(id);
				const settled = work()
					.catch(() => undefined)
					.finally(() => {
						settling.delete(id);
					});
				keepGoing(settled);
				settlements.push(settled);
			};
			const run = async (): Promise<void> => {
				const at = now();
				keepGoing(sweepStickyDisks().catch(() => undefined));
				// Webhook secrets and header values stored in the other form, a page at a time.
				keepGoing(secrets.pass());
				// Hosts away past the deadline: their sandboxes fenced and lost, in the background (one pass at a time).
				keepGoing(markLostHosts(at));
				if (at - copiesKeptAt >= SNAPSHOT_COPIES_EVERY_MS) {
					copiesKeptAt = at;
					keepGoing(keepEverySnapshotsCopies());
				}
				// The GitHub runner broker's pass, when one is due: in the background, as it calls hosts and GitHub.
				if (runnerSettings !== undefined && at >= runnersDueAt) {
					runnersDueAt = at + IDLE_RUNNER_PASS_MS;
					keepGoing(
						githubRunners.tick().then(
							(next) => {
								runnersDueAt = Math.min(runnersDueAt, next ?? runnersDueAt);
							},
							() => undefined,
						),
					);
				}
				// Account deletions whose next pass is due: carried on in the background, one gateway each.
				for (const deletion of await store.deletions.list({ stage: "running" })) {
					if (deletion.dueAt <= at) keepGoing(carryOnDeletion(deletion.id));
				}
				for (const deletion of await store.organisationDeletions.list()) {
					if (deletion.dueAt <= at) keepGoing(carryOnOrganisationDeletion(deletion.id));
				}
				// Members' removals a gateway began and didn't finish: carried on the same way.
				for (const departure of await store.departures.list()) {
					if (departure.dueAt <= at) keepGoing(carryOnDeparture(departure.id));
				}
				// Evacuations no gateway holds (or ended with sandboxes still moving): read in one pass.
				for (const evacuation of await store.evacuations.list(undefined, { state: ["running", "stopped", "failed"] })) {
					if (evacuation.state === "running") {
						if (evacuating.has(evacuation.id) || (evacuation.lease !== undefined && evacuation.lease.until > at))
							continue;
						keepGoing(carryOnEvacuation(evacuation.id));
					} else if (evacuation.sandboxes.some((item) => item.state === "moving")) {
						keepGoing(settleEndedEvacuation(evacuation));
					}
				}
				// The use this gateway held back goes in first, so the single sandbox read below sees it and never stops a
				// sandbox that was just used.
				await flushActivity();
				// One indexed read of every live sandbox state, projecting only the small fields the sweep checks; a full
				// record (with its day of metric samples) is loaded only for a sandbox that actually needs action.
				const byState: Record<(typeof SWEEP_SANDBOX_STATES)[number], SweepSandboxSummary[]> = {
					starting: [],
					stopping: [],
					error: [],
					deleting: [],
					running: [],
				};
				for (const summary of await listSweepSandboxes()) {
					if (summary.state in byState) byState[summary.state as (typeof SWEEP_SANDBOX_STATES)[number]].push(summary);
				}
				const loaded = new Map<string, Promise<StoredSandbox | undefined>>();
				const loadSandbox = (id: string): Promise<StoredSandbox | undefined> => {
					let read = loaded.get(id);
					if (read === undefined) {
						read = store.sandboxes.get(id);
						loaded.set(id, read);
					}
					return read;
				};
				// The sweep alone stops a sandbox past its time, and only where its host is connected: one on a host that is
				// away (or whose stop didn't get through, `beginStop`) stays running, and a later sweep, as on its host's
				// reconnection, stops it.
				let connected: Set<string> | undefined;
				const envCache = new Map<string, Promise<StoredEnvironment | undefined>>();
				const cachedEnvironmentsOf = async (
					sandbox: Pick<StoredSandbox, "environmentId" | "environmentIds">,
				): Promise<StoredEnvironment[]> => {
					const ids = environmentIdsOf(sandbox);
					if (ids.length === 0) return [];
					const found = await Promise.all(
						ids.map((id) => {
							let read = envCache.get(id);
							if (read === undefined) {
								read = store.environments.get(id);
								envCache.set(id, read);
							}
							return read;
						}),
					);
					return found.filter((environment): environment is StoredEnvironment => environment !== undefined);
				};
				// Reconciles pending Git signing updates or revocations across every state where a microVM may still be live
				// on its host (`running`, `stopping`, `error`), including changes committed to an environment before the
				// gateway could write `sandbox.signingFloor`.
				const reconcileSigningIfDue = async (summary: SweepSandboxSummary) => {
					if (backend.updateSigning === undefined || summary.type !== "microvm" || deliveringSigning.has(summary.id)) {
						return;
					}
					if (
						summary.signingFloor === undefined &&
						summary.signingAppliedState === undefined &&
						environmentIdsOf(summary).length === 0
					) {
						return;
					}
					const environments = await cachedEnvironmentsOf(summary);
					if (!hasPendingSigning(summary, environments)) return;
					const hostId = summary.hostId ?? (await backend.placedOn?.(summary.id).catch(() => undefined));
					if (hostId === undefined) {
						if (summary.state === "error") {
							const state = signingStateToken(environments, summary.signingFloor);
							const version = signingVersionOf(environments, summary.signingFloor) ?? summary.signingApplied ?? now();
							await markSigningApplied(summary.id, version, state);
						}
						return;
					}
					connected ??= await connectedHosts();
					if (connected.has(hostId)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) pushSigning([full]);
					}
				};
				// A stop it was due for (`stopFor`) that a gateway went before carrying out: decided by a boot that went before
				// taking it on (`starting`, since `stopsAt`), or taken on and never sent (`stopping`, since `stopClaimedAt`).
				// Running again, where its machine may be, and due now, for the pass below to stop. One this gateway is still
				// working on is left to it, as is one within its lease (its gateway may be at it).
				const handedBackStarting = new Set<string>();
				for (const state of ["starting", "stopping"] as const) {
					for (const summary of byState[state]) {
						const since = state === "stopping" ? summary.stopClaimedAt : summary.stopsAt;
						if (
							summary.stopFor === undefined ||
							since === undefined ||
							pending.has(summary.id) ||
							since + STOP_LEASE_MS > at
						) {
							if (state === "stopping") await reconcileSigningIfDue(summary);
							continue;
						}
						const marker = (current: StoredSandbox) =>
							// One whose host was revoked under its boot (`strandOn`) isn't handed back as running.
							(current.strandedOn ?? []).length === 0 &&
							current.stopFor === summary.stopFor &&
							(state === "stopping" ? current.stopClaimedAt : current.stopsAt) === since;
						const handedBack = await transition(
							summary.id,
							state,
							(current) => ({
								...current,
								state: "running",
								stopsAt: at,
								stopClaimedAt: undefined,
								// Its boot is over: running, its lease gone with it.
								booting: undefined,
								// The same machine: its guest agent's health (and why) as the stop found it.
								reason: current.health === "unresponsive" ? current.reason : undefined,
							}),
							marker,
						).catch(() => undefined);
						if (handedBack !== undefined && "moved" in handedBack) {
							if (state === "starting") handedBackStarting.add(summary.id);
							byState.running.push(sweepSummaryOf(handedBack.moved));
							loaded.set(summary.id, Promise.resolve(handedBack.moved));
						} else if (state === "stopping") {
							await reconcileSigningIfDue(summary);
						}
					}
				}
				// Upgrades whose gateway has gone quiet (gone mid-upgrade), or whose outcome wasn't known: settled with their
				// backend, one under way on this gateway left to it. Creates whose answer was lost likewise, in the background, as
				// each may ask its host.
				for (const summary of byState.starting) {
					if (handedBackStarting.has(summary.id)) continue;
					const neverPlacedSummary = summary.hostId === undefined && summary.latestSnapshotId === undefined;
					const noOverlay =
						summary.movingHeartbeatAt === undefined &&
						summary.upgradingHeartbeatAt === undefined &&
						summary.stopFor === undefined;
					// One being made again on another host whose gateway went quiet (`recreating.heartbeatAt`) is settled as a create
					// is, then, where that settles nothing, tried again (`retryStaleRecreate`).
					if (!pending.has(summary.id) && neverPlacedSummary && noOverlay) {
						keepGoing(
							summary.recreatingHeartbeatAt !== undefined && summary.recreatingHeartbeatAt + UPGRADE_STALE_MS <= at
								? retryStaleRecreate(summary.id, at).catch(() => undefined)
								: settleLostCreate(summary.id),
						);
					}
					// Ordinary boots (starts, resumes, recoveries) whose gateway has gone quiet: settled from what their host has,
					// in the background, as each may wait on its host. One with no lease (begun before leases were kept) gets one.
					if (backend.settleStart !== undefined && !pending.has(summary.id) && !neverPlacedSummary && noOverlay) {
						if (summary.bootingHeartbeatAt === undefined) {
							const full = await loadSandbox(summary.id);
							if (full !== undefined) await leaseStart(full, at).catch(() => undefined);
						} else if (summary.bootingHeartbeatAt + UPGRADE_STALE_MS <= at) {
							const full = await loadSandbox(summary.id);
							if (full !== undefined) keepGoing(settleStuckStart(full).catch(() => undefined));
						}
					}
					// Moves likewise: started outside the single-flight scan so a slow host RPC never stalls later ticks.
					if (
						summary.movingHeartbeatAt !== undefined &&
						!pending.has(summary.id) &&
						!settling.has(summary.id) &&
						summary.movingHeartbeatAt + UPGRADE_STALE_MS <= at
					) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
					}
					if (
						summary.upgradingHeartbeatAt === undefined ||
						pending.has(summary.id) ||
						settling.has(summary.id) ||
						summary.upgradingHeartbeatAt + UPGRADE_STALE_MS > at
					) {
						continue;
					}
					const full = await loadSandbox(summary.id);
					if (full !== undefined) startSettlement(summary.id, () => settleStuckUpgrade(full));
				}
				// A running sandbox's move whose sandbox exited meanwhile (`error`, its move left on it) and whose gateway has gone
				// quiet: settled as one starting is, its record left as the exit left it.
				for (const summary of byState.error) {
					if (
						summary.movingHeartbeatAt !== undefined &&
						!pending.has(summary.id) &&
						!settling.has(summary.id) &&
						summary.movingHeartbeatAt + UPGRADE_STALE_MS <= at
					) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
					}
					// A delete whose host was away is retried once the host is connected again (#967).
					if (summary.deleteOwedAt !== undefined && !pending.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(finishOwedDelete(full).catch(() => undefined));
					}
					// A boot that failed after its backend let go of its memory, lately: as for a running one below, in case the
					// failure's own kill didn't finish.
					if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(killDroppedOf(full));
					}
					await reconcileSigningIfDue(summary);
				}
				// Owed deletes interrupted mid-retry (stuck in `deleting` past their retry lease) are reclaimed too (#967).
				for (const summary of byState.deleting) {
					const eligible =
						summary.deleteOwedAt !== undefined &&
						summary.movingHeartbeatAt === undefined &&
						!summary.hasLosing &&
						!summary.hasLostEvent &&
						(summary.deleteOwedClaimedAt === undefined || at - summary.deleteOwedClaimedAt >= STOP_LEASE_MS);
					if (eligible && !pending.has(summary.id)) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined && owedDeleteEligible(full, at)) {
							keepGoing(finishOwedDelete(full).catch(() => undefined));
						}
					}
				}
				for (const summary of byState.running) {
					// A running sandbox's move whose gateway has gone quiet, as for one starting above.
					if (
						summary.movingHeartbeatAt !== undefined &&
						!pending.has(summary.id) &&
						!settling.has(summary.id) &&
						summary.movingHeartbeatAt + UPGRADE_STALE_MS <= at
					) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) startSettlement(summary.id, () => settleStuckMove(full));
						continue;
					}
					// A boot let go of its memory lately: any of its commands still running from before are killed, saying why, in
					// case the boot's own kill failed (a read of one does the same). Only lately, as each pass lists its commands.
					if (summary.memoryDroppedAt !== undefined && at - summary.memoryDroppedAt < DROPPED_SWEEP_MS) {
						const full = await loadSandbox(summary.id);
						if (full !== undefined) keepGoing(killDroppedOf(full));
					}
					// An egress update that didn't get through (its host away, a call that failed) is sent again, as it is now,
					// once its host is there: a later revision the host has taken already makes this one moot.
					if (
						backend.updateEgress !== undefined &&
						summary.egressRevision !== undefined &&
						(summary.egressApplied ?? Number.NEGATIVE_INFINITY) < summary.egressRevision &&
						!delivering.has(summary.id)
					) {
						connected ??= await connectedHosts();
						if (summary.hostId !== undefined && connected.has(summary.hostId)) {
							const full = await loadSandbox(summary.id);
							if (full !== undefined) pushEgress([full]);
						}
					}
					await reconcileSigningIfDue(summary);
					// Due: past its time, owed a stop (`stopFor`) whatever its time says, or gone its idle stop's time unused. A use
					// recorded before the stop moves it (`lastActiveAt`), or seen here and not yet stored, keeps it running:
					// `beginStop` asks again as it moves it.
					const timeUpSummary = summary.stopsAt !== undefined && summary.stopsAt <= at;
					const summaryDue =
						summary.stopFor !== undefined || timeUpSummary || idleStopDue(summary, at, seenActivity(summary.id));
					// Not while it moves: its move stops it on its old host and starts it on its new, where it is stopped once due.
					if (!summaryDue || pending.has(summary.id) || summary.movingHeartbeatAt !== undefined) continue;
					connected ??= await connectedHosts();
					if (summary.hostId === undefined || !connected.has(summary.hostId)) continue;
					const full = await loadSandbox(summary.id);
					if (full === undefined || full.state !== "running") continue;
					const timeUp = (current: StoredSandbox) => current.stopsAt !== undefined && current.stopsAt <= at;
					const due = (current: StoredSandbox) =>
						current.stopFor !== undefined || timeUp(current) || idleStopDue(current, at, seenActivity(current.id));
					// Every gateway sweeps: `beginStop` moves it only while it is still running, so one of them stops it and the
					// rest skip it. Its auto-stop's reason where both are due: a later resume for idleness alone may not undo it.
					const reason = full.stopFor ?? (timeUp(full) ? AUTO_STOP_REASON : IDLE_STOP_REASON);
					const began = await beginStop(full, false, reason, undefined, due, true).catch(() => undefined);
					if (began !== undefined) {
						keepGoing(began.work);
						const stop = began.work.then(
							() => undefined,
							() => undefined,
						);
						sweepStops.add(stop);
						void stop.then(() => sweepStops.delete(stop));
					}
				}
				// Each template's cache, against the hosts' runtimes as they are now, in the background (one pass at a time).
				keepGoing(templates.reconcileAll());
				expireSnapshots();
				sweepDeletedEgress();
			};
			if (sweeping !== undefined) {
				await sweeping;
				if (wait !== "stops" || closing) return;
				// If a non-waiting sweep was already in flight, settle stops by running one short follow-up pass.
			}
			const pass = run().finally(() => {
				if (sweeping === pass) sweeping = undefined;
			});
			sweeping = pass;
			await pass;
			if (wait === "stops") await Promise.all(sweepStops);
			else if (wait === undefined) await Promise.all(settlements);
		},

		async nextSweepAt() {
			const at = now();
			let earliest: number | undefined;
			const consider = (when: number | undefined) => {
				if (when === undefined) return;
				earliest = earliest === undefined ? when : Math.min(earliest, when);
			};
			for (const summary of await listSweepSandboxes()) {
				consider(sandboxSweepAt(summary, at));
			}
			for (const evacuation of await store.evacuations.list({ state: "running" })) {
				const when = evacuation.lease?.until ?? at + OVERDUE_SWEEP_RETRY_MS;
				consider(when <= at ? at + OVERDUE_SWEEP_RETRY_MS : when);
			}
			return earliest;
		},

		publishTemplateBase: (input) => templates.publishTemplateBase(input),

		async sampleUsage() {
			await catchUpUsage();
			// Ticks held while the store failed go in first, so they are in this export, not left for a tick that may not come.
			await retryHeldUsage();
			const samples: TelemetryUsageSample[] = [];
			const running = await store.sandboxes.list({ state: "running" });
			// The export's own timer is the fallback's pace: one read per flush for a host that doesn't send its own.
			const hosts = hostsOnce();
			for (const sandbox of running) await readUsage(sandbox, 0, hosts);
			const byId = new Map(running.map((sandbox) => [sandbox.id, sandbox]));
			// Every reading not yet taken, whatever the sandbox's state now: one that stopped since still sends what it had.
			for (const id of sandboxSeries.keys()) {
				// A sandbox the export hasn't taken from yet (this process just began exporting): its last few minutes, not
				// the hour kept.
				const from = exportedUntil.get(id) ?? now() - EXPORT_LOOKBACK_MS;
				const { points } = sandboxSeries.read(id, from);
				const last = points[points.length - 1];
				if (last === undefined) continue;
				exportedUntil.set(id, last.at);
				// What another replica passed on, the one holding the host exports. A host that moved between replicas leaves
				// each its own points to send, and a newer passed-on point doesn't skip an older one taken here.
				const taken = points.filter((point) => point.shared !== true);
				if (taken.length === 0) continue;
				const sandbox = byId.get(id) ?? (await store.sandboxes.get(id));
				if (sandbox === undefined) continue;
				for (const point of taken) {
					samples.push({
						accountId: sandbox.accountId,
						sandboxId: sandbox.id,
						sandboxType: sandbox.type,
						cpu: point.cpu,
						memoryBytes: point.memUsedBytes,
						runningSeconds: runningMs(sandbox.runs, 0, point.at) / 1000,
						at: point.at,
						startedAt: sandbox.startedAt,
					});
				}
			}
			await settleUsage();
			// A cursor lasts as long as its series' points, so a sandbox resumed within the hour doesn't send them again.
			const kept = new Set(sandboxSeries.keys());
			for (const id of exportedUntil.keys()) if (!kept.has(id)) exportedUntil.delete(id);
			for (const id of fallbackReadAt.keys()) if (!byId.has(id)) fallbackReadAt.delete(id);
			return samples;
		},

		recordUsage(hostId, report, how) {
			return ingestInTurn(hostId, report, how?.shared === true);
		},

		async sandboxEnv(hostId, sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || sandbox.state === "deleted" || sandbox.hostId !== hostId) return undefined;
			return { env: { ...sandbox.env } };
		},

		async protectedTable(hostId, sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			// Only the host the sandbox is on: another host asking learns nothing, not even that it exists.
			if (sandbox === undefined || sandbox.state === "deleted" || sandbox.hostId !== hostId) return undefined;
			const environments = await environmentsOf(sandbox);
			// No environment left (deleted, or detached): nothing resolves, at a version past any it was given.
			if (environments.length === 0) return { version: Math.max(now(), sandbox.secretsFloor ?? 0), entries: [] };
			const entries: ProtectedEntry[] = [];
			for (const { name, placeholder, winner } of protectedWinners(sandbox, resolved(environments))) {
				const variable = winner.item;
				if (variable.sealed === undefined) continue;
				const value = await requireSealer().openText(variable.sealed, variableAad(winner.environment.id, name));
				entries.push({
					placeholder,
					name,
					value,
					bindings: variable.bindings.map((binding) => ({
						host: binding.host,
						pathPrefixes: [...(binding.pathPrefixes ?? [])],
						methods: [...(binding.methods ?? [])],
					})),
				});
			}
			return { version: secretsVersionOf(environments, sandbox.secretsFloor) ?? now(), entries };
		},

		async signingKey(hostId, sandboxId) {
			const sandbox = await store.sandboxes.get(sandboxId);
			if (sandbox === undefined || sandbox.state === "deleted") return undefined;
			let allowedHost = sandbox.hostId === hostId;
			if (!allowedHost && sandbox.state === "starting" && backend.placedOn !== undefined) {
				allowedHost = (await backend.placedOn(sandbox.id).catch(() => undefined)) === hostId;
			}
			if (!allowedHost) return undefined;
			const environments = await environmentsOf(sandbox);
			const version = signingVersionOf(environments, sandbox.signingFloor) ?? now();
			const winner = resolved(environments).gitSigning;
			if (winner === undefined) return { version, enabled: false };
			const signing = winner.item;
			const sealer = requireSealer();
			const privateKey = await sealer.openText(signing.sealedKey, gitSigningAad(winner.environment.id, "privateKey"));
			const passphrase =
				signing.sealedPassphrase === undefined
					? undefined
					: await sealer.openText(signing.sealedPassphrase, gitSigningAad(winner.environment.id, "passphrase"));
			return {
				version,
				enabled: true,
				format: signing.format,
				keyId: signing.keyId,
				fingerprint: signing.fingerprint,
				allowedEmails: [...signing.allowedEmails],
				privateKey,
				...(passphrase === undefined ? {} : { passphrase }),
			};
		},

		async recordBases(hostId, reports) {
			const valid = (base: unknown): base is string => typeof base === "string" && REPORTED_BASE.test(base);
			// A report replaces what the record has when the record has no base, or when the host says it put the sandbox on
			// this base after the time the record has (a boot whose answer was lost); one from before never does.
			const newer = (current: StoredSandbox, base: string, at: number | undefined) =>
				current.base === undefined || (at !== undefined && current.base !== base && at > (current.baseAt ?? 0));
			for (const { sandboxId, base, baseAt } of reports.sandboxes ?? []) {
				if (typeof sandboxId !== "string" || !valid(base)) continue;
				const at = typeof baseAt === "number" && Number.isFinite(baseAt) && baseAt > 0 ? baseAt : undefined;
				const sandbox = await store.sandboxes.get(sandboxId);
				if (sandbox === undefined || sandbox.hostId !== hostId || !newer(sandbox, base, at)) continue;
				// Decided again on the record as it is when written (the SQL store's conditional update reruns it): a boot that
				// recorded a later base meanwhile wins.
				await store.sandboxes.update(sandboxId, (current) =>
					current.hostId === hostId &&
					newer(current, base, at) &&
					current.state !== "deleted" &&
					current.state !== "deleting"
						? { ...current, base, baseAt: at ?? 0 }
						: undefined,
				);
			}
			// Snapshots by their ref, looked up in indexed chunks rather than scanning the whole snapshots kind on reconnect.
			const reported = new Map<string, string>();
			for (const { ref, base } of reports.snapshots ?? []) {
				if (typeof ref !== "string" || !reportsOwn(hostId, ref) || !valid(base)) continue;
				reported.set(ref, base);
			}
			if (reported.size === 0) return;
			const baseRefs = [...reported.keys()];
			// Keep each `IN (...)` lookup within Cloudflare SQLite/D1's 100 bind-parameter limit.
			for (let from = 0; from < baseRefs.length; from += 80) {
				const chunk = baseRefs.slice(from, from + 80);
				for (const snapshot of await store.snapshots.list(undefined, { ref: chunk })) {
					const base = takenHere(hostId, snapshot) ? reported.get(snapshot.ref) : undefined;
					if (base === undefined || snapshot.base !== undefined) continue;
					const { ref } = snapshot;
					await store.snapshots.update(snapshot.id, (current) =>
						current.ref === ref && current.base === undefined ? { ...current, base } : undefined,
					);
				}
			}
		},

		async recordSnapshotSizes(hostId, sizes, shared = []) {
			const own = (ref: unknown): ref is string => typeof ref === "string" && reportsOwn(hostId, ref);
			const whole = (value: unknown): value is number =>
				typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
			const reported = new Map<string, number>();
			const unique = new Map<string, number>();
			for (const { ref, sizeBytes, uniqueBytes } of sizes) {
				if (!own(ref) || !whole(sizeBytes)) continue;
				reported.set(ref, sizeBytes);
				if (whole(uniqueBytes)) unique.set(ref, uniqueBytes);
			}
			if (reported.size === 0) return;
			const full = new Map(reported);
			// Look up only the reported refs via the snapshots_by_ref index in chunks under Cloudflare's 100-param cap.
			const sizeRefs = [...reported.keys()];
			const records: (StoredSnapshot & { readonly ref: string })[] = [];
			for (let from = 0; from < sizeRefs.length; from += 80) {
				const chunk = sizeRefs.slice(from, from + 80);
				for (const snapshot of await store.snapshots.list(undefined, { ref: chunk })) {
					if (takenHere(hostId, snapshot)) records.push(snapshot);
				}
			}
			// Each snapshot whose host says what is its own (a microVM's; an isolate's says nothing): its shared files counted
			// once, by this plane's records. One that doesn't say keeps the size it was reported with.
			if (unique.size > 0) {
				const groups = shared.filter(
					(group) => whole(group.bytes) && group.refs.every((ref) => own(ref) && unique.has(ref)),
				);
				const attributed = attributeSnapshotBytes(records, unique, groups);
				for (const ref of unique.keys()) reported.set(ref, attributed.get(ref) ?? 0);
			}
			for (const snapshot of records) {
				const sizeBytes = reported.get(snapshot.ref);
				// All its files, shared ones included: what a host's limit on saved bytes counts it at.
				const fullSizeBytes = full.get(snapshot.ref);
				if (sizeBytes === undefined || fullSizeBytes === undefined) continue;
				if (snapshot.sizeBytes === sizeBytes && snapshot.fullSizeBytes === fullSizeBytes) continue;
				const { ref } = snapshot;
				await store.snapshots.update(snapshot.id, (current) =>
					current.ref === ref && (current.sizeBytes !== sizeBytes || current.fullSizeBytes !== fullSizeBytes)
						? { ...current, sizeBytes, fullSizeBytes }
						: undefined,
				);
			}
		},

		async recordEgress(hostId, records) {
			const bySandbox = new Map<string, ReportedEgress[]>();
			for (const record of records) {
				if (typeof record?.sandboxId !== "string") continue;
				const batch = bySandbox.get(record.sandboxId) ?? [];
				batch.push(record);
				bySandbox.set(record.sandboxId, batch);
			}
			for (const [sandboxId, batch] of bySandbox) {
				const sandbox = await store.sandboxes.get(sandboxId);
				// A host reports only its own live sandboxes, in an open account; anything else is dropped.
				if (sandbox === undefined || sandbox.hostId !== hostId || sandbox.state === "deleted") continue;
				if (!(await accountOpen(sandbox.accountId))) continue;
				// Checked again once written (`accountOpen`): a report that lands as its account closes goes, and so does what
				// one that failed partway wrote, its error kept.
				const forget = async () => {
					if (store.egressWrites !== undefined) await store.egressWrites.deleteForSandbox(sandboxId);
					else for (const entry of await store.egress.list({ sandboxId })) await store.egress.delete(entry.id);
				};
				const at = now();
				const entries = batch.slice(-MAX_EGRESS_ENTRIES).map((record) => egressEntryFrom(record, sandbox, at));
				try {
					if (store.egressWrites !== undefined) {
						await store.egressWrites.append(sandboxId, entries, MAX_EGRESS_ENTRIES);
					} else {
						for (const entry of entries) await store.egress.put(entry);
					}
				} catch (error) {
					if (!(await accountOpen(sandbox.accountId))) await forget().catch(() => undefined);
					throw error;
				}
				if (!(await accountOpen(sandbox.accountId))) {
					await forget();
					continue;
				}
				if (store.egressWrites === undefined) {
					const log = await egressLog(sandboxId);
					for (const stale of log.slice(MAX_EGRESS_ENTRIES)) await store.egress.delete(stale.id);
				}
			}
		},

		async recordSigning(hostId, records) {
			const batch = records.slice(-100);
			for (const record of batch) {
				if (typeof record?.sandboxId !== "string" || record.sandboxId === "") continue;
				const sandbox = await store.sandboxes.get(record.sandboxId);
				if (sandbox === undefined || sandbox.state === "deleted" || sandbox.hostId !== hostId) continue;
				if (!(await accountOpen(sandbox.accountId))) continue;
				const type: EventType = record.allowed ? "sandbox.git_signed" : "sandbox.git_sign_refused";
				const format = record.format === "gpg" || record.format === "ssh" ? record.format : undefined;
				const objectType =
					record.objectType === "commit" || record.objectType === "tag" || record.objectType === "unknown"
						? record.objectType
						: undefined;
				await emit(type, sandbox.accountId, {
					sandbox,
					data: {
						...(format === undefined ? {} : { format }),
						...(typeof record.keyId === "string" && record.keyId !== "" ? { keyId: clip(record.keyId, 64) } : {}),
						...(typeof record.fingerprint === "string" && record.fingerprint !== ""
							? { fingerprint: clip(record.fingerprint, 128) }
							: {}),
						...(objectType === undefined ? {} : { objectType }),
						...(typeof record.committer === "string" && record.committer !== ""
							? { committer: clip(record.committer, 320) }
							: {}),
						...(typeof record.object === "string" && record.object !== "" ? { object: clip(record.object, 128) } : {}),
						...(typeof record.reason === "string" && record.reason !== "" ? { reason: clip(record.reason, 500) } : {}),
					},
				}).catch(() => undefined);
			}
		},

		async close() {
			closing = true;
			closed.abort();
			for (const controller of runningCommands.values()) controller.abort();
			await sweeping?.catch(() => undefined);
			await live.close();
			await idle();
		},

		async bundleForHost(hostId, sandboxId, digest) {
			return mounts?.bundleForHost(hostId, sandboxId, digest);
		},

		async bucketSourceForHost(hostId, sandboxId, bucketSourceId) {
			return mounts?.bucketSourceForHost(hostId, sandboxId, bucketSourceId);
		},

		async reportMounts(hostId, sandboxId, statuses, mountsAt) {
			// Kept even with mounts off now: a sandbox made while they were on still has them.
			await reportMountStatuses(store, hostId, sandboxId, statuses, mountsAt);
		},

		reportHealth,

		reportExit,
		reportHostConnection,
		sweepHost,
		reportSandboxLost,

		async poolSync(poolId) {
			return (await store.pools.get(poolId))?.sync === true;
		},

		async poolPlacement(poolId) {
			const pool = await store.pools.get(poolId);
			if (pool === undefined) return undefined;
			return {
				...(pool.vcpusPerCpu === undefined ? {} : { vcpusPerCpu: pool.vcpusPerCpu }),
				...(pool.placement === "balanced" ? { balanced: true } : {}),
			};
		},

		recordHoldings: (hostId, at, report) => diskHolders.recordHoldings(hostId, at, report),
		locateDisk: (hostId, request) => diskHolders.locate(hostId, request),
		grantFetch: (grant) => diskHolders.grant({ ...grant, from: [...grant.from] }),
		grantPublicKey: async () => (await diskHolders.keys())?.current.publicKey,
		grantKeys: async () => {
			const keys = await diskHolders.keys();
			return keys === undefined
				? undefined
				: [keys.current, ...(keys.next === undefined ? [] : [keys.next]), ...keys.retired];
		},

		async serveFileUrl(token, request) {
			return mounts === undefined ? mountsOff() : mounts.serveFileUrl(token, request);
		},

		idle,
	};
}

/** A boot's base for the sandbox's record: the base and when it was put on it (0: not said); nothing when not said. */
function placedBase(placement: Placement): { base?: string; baseAt?: number } {
	return placement.base === undefined ? {} : { base: placement.base, baseAt: placement.baseAt ?? 0 };
}

/** A snapshot's size as its host measures it (`ComputeService.recordSnapshotSizes`), by its ref. */
export interface SnapshotSizeReport {
	readonly ref: string;
	/** All its files take, shared ones included. */
	readonly sizeBytes: number;
	/** What of that is in files no other snapshot holds; absent from a host that doesn't say. */
	readonly uniqueBytes?: number;
}

/**
 * Each ref's size with every shared file counted once (`ComputeService.recordSnapshotSizes`, and a keep's answer): its
 * own bytes (`unique`), and each group of shared files (`shared`) for one of its holders, chosen by the records: a ref
 * an API-saved record has first (a kept copy keeps its files once its automatic source expires; a manual take, which a
 * host keeps as saved, is automatic here), then the one recorded first, then by ref. A group none of whose holders has
 * a record counts for none of them.
 */
export function attributeSnapshotBytes(
	records: readonly Pick<StoredSnapshot, "ref" | "kind" | "createdAt" | "state">[],
	unique: ReadonlyMap<string, number>,
	shared: readonly SharedSnapshotBytes[],
): Map<string, number> {
	const saved = new Set<string>();
	const first = new Map<string, number>();
	for (const record of records) {
		if (record.ref === undefined || record.state === "deleting") continue;
		if (record.kind === "saved") saved.add(record.ref);
		first.set(record.ref, Math.min(first.get(record.ref) ?? Number.POSITIVE_INFINITY, record.createdAt));
	}
	const sizes = new Map(unique);
	for (const group of shared) {
		const [keeper] = group.refs
			.filter((ref) => first.has(ref))
			.sort(
				(a, b) =>
					Number(saved.has(b)) - Number(saved.has(a)) ||
					(first.get(a) ?? 0) - (first.get(b) ?? 0) ||
					a.localeCompare(b),
			);
		if (keeper !== undefined) sizes.set(keeper, (sizes.get(keeper) ?? 0) + group.bytes);
	}
	return sizes;
}

/** What a host says its sandboxes and snapshots are on (`ComputeService.recordBases`). */
export interface BaseReports {
	/** `baseAt`: when the host put it on `base` (`HostSandbox.baseAt`), which orders reports; absent from older hosts. */
	readonly sandboxes?: readonly { readonly sandboxId: string; readonly base: string; readonly baseAt?: number }[];
	/** By the snapshot's ref, `<hostId>/<snapshot ID on the host>`. */
	readonly snapshots?: readonly { readonly ref: string; readonly base: string }[];
}

/** A base a host may report: a host images version (such as host-images-20261104.812) or an image digest. */
const REPORTED_BASE = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127}|sha256:[0-9a-f]{64})$/;

/** A host's report as a log entry: checked field by field, as a host is trusted with no more than its own sandboxes. */
function egressEntryFrom(record: ReportedEgress, sandbox: StoredSandbox, at: number): StoredEgressEntry {
	const text = (value: unknown, length: number): string | undefined =>
		typeof value === "string" && value !== "" ? clip(value, length) : undefined;
	// Never a query string or a fragment, even when a host sends one.
	const path = text(record.path, 2048)?.split(/[?#]/, 1)[0];
	const reason = text(record.reason, 500);
	const rule = text(record.rule, 500);
	const code = text(record.code, 64);
	const status = whole(record.status);
	const swapped: unknown[] = Array.isArray(record.swapped) ? [...record.swapped] : [];
	return {
		id: randomId("egr", 12),
		sandboxId: sandbox.id,
		accountId: sandbox.accountId,
		at: typeof record.at === "number" && Number.isFinite(record.at) ? record.at : at,
		method: text(record.method, 16)?.toUpperCase() ?? "CONNECT",
		host: text(record.host, 253) ?? "",
		port: whole(record.port),
		...(path === undefined || path === "" ? {} : { path }),
		decision: record.allowed === true ? "allowed" : "denied",
		...(reason === undefined ? {} : { reason }),
		...(rule === undefined ? {} : { rule }),
		...(code === undefined ? {} : { code }),
		swapped: swapped.filter((name): name is string => typeof name === "string").map((name) => clip(name, 255)),
		inspected: record.inspected === true,
		...(status === 0 ? {} : { status }),
		bytesUp: whole(record.bytesUp),
		bytesDown: whole(record.bytesDown),
	};
}
