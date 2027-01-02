/**
 * What a deployment gives the compute service (`ComputeServiceOptions`) and what it gets back (`ComputeService`):
 * `service.ts` makes the one from the other, out of the modules that each do a part.
 */
import type { computeSchema, PublicComputeRoutes, RouteHandlers, SignedInComputeRoutes } from "@kantel/api";
import type { InviteMailing } from "./accounts/accounts.ts";
import type { Principal } from "./auth.ts";
import type {
	BackendMountStatus,
	ReportedSigning,
	ResolvedSigningKey,
	SandboxBackend,
	SharedSnapshotBytes,
} from "./backend.ts";
import type { GrantKeyView } from "./disks/disk-grant-keys.ts";
import type { DiskLocateRequest, DiskLocation } from "./disks/disk-locate.ts";
import type { HoldingsReport } from "./disks/holdings-report.ts";
import type { ReportedEgress } from "./egress/egress-reports.ts";
import type { ProtectedTable } from "./egress/egress-values.ts";
import type { LiveRelay } from "./live.ts";
import type { MountsOptions, ResolvedBucketSource, StoredBlob } from "./mounts/mounts.ts";
import type { Outbound } from "./outbound.ts";
import type { GithubRunnersSettings } from "./runners/runner-integrations.ts";
import type { Sealer } from "./secrets.ts";
import type { SnapshotSizeReport } from "./snapshots/snapshot-bytes.ts";
import type { ComputeStore } from "./store.ts";
import type { StoredSecrets } from "./stored-secrets.ts";
import type { TelemetryExporter, TelemetryUsageSample } from "./telemetry.ts";
import type { BaseImages, BaseReports } from "./templates/base-status.ts";
import type { ComputeLimits, RateTable, WaitingSummaries } from "./usage/usage.ts";
import type { ReportedUsage } from "./usage/usage-series.ts";
import type { WebhookDispatcher } from "./webhooks.ts";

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
	 * Read-only mounts, bundles, bucket sources and archive extraction (experimental). Absent, off:
	 * their routes, and a create naming `mounts`, answer `not_supported`. The gateways turn it on with
	 * `KANTEL_MOUNTS=experimental`.
	 */
	readonly mounts?: MountsOptions;
	/**
	 * Templates (experimental, `templates/templates.ts`): versioned microVM profiles and their snapshot cache
	 * (`/v1/templates`). Off, those routes and a create naming a template answer `not_supported`, as they do with a
	 * backend that has no templates. Default off; the gateways turn it on with `KANTEL_TEMPLATES=experimental`.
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
	 * `fresh`: as it is now, whatever was answered lately, for telling them of it.
	 */
	readonly sharedHosts?: (userId: string, options?: { readonly fresh?: boolean }) => Promise<boolean>;
	/**
	 * Whether a host several accounts share takes a new microVM only once it says that it confines each VM's process
	 * (`Host.vmsConfined`): `KANTEL_REQUIRE_CONFINED_VMS`. Absent, off: hosts from before they said so are used as before.
	 */
	readonly requireConfinedVms?: boolean;
	/**
	 * Removes a person from the deployment's sign-in once `deleteCaller` has removed them here: their user, the ways
	 * they sign in and their sessions, so they are signed out everywhere. Absent, only the compute plane's records go.
	 */
	readonly deletePerson?: (userId: string) => Promise<void>;
	/**
	 * Wakes the deployment at `at` to do what falls due then (`runDuties`), where nothing else would: the hosted stack
	 * object sleeps between requests. Absent, the sweep does it (self-hosted sweeps on a timer).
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

export interface ComputeService {
	/** A handler for every compute route that signs the caller in, given the signed-in caller. */
	readonly handlers: RouteHandlers<SignedInComputeRoutes, Principal>;
	/** A handler for each route that takes no credential (`publicComputeRoutes`), given no caller. */
	readonly publicHandlers: RouteHandlers<PublicComputeRoutes, undefined>;
	/**
	 * Stops every running sandbox whose `stopsAt` has passed, settles stuck boots/moves/upgrades and evacuations, checks
	 * lost hosts, and with templates on reconciles every template's snapshot cache. Single-flight: a call while one is
	 * under way waits for it rather than starting another. Does not run the other duties (webhooks, deletions, GitHub
	 * runners): use `runDuties()` (or `ComputeApiOptions.duties`) for all duties. With `scanOnly`, skips waiting for
	 * settlements and leaves lost-host checks to `runDuties()`. Answers when to sweep next: once the next sandbox or
	 * evacuation falls due, or in `SWEEP_AGAIN_MS` for what still is (`NEVER` with none).
	 */
	sweep(options?: { readonly scanOnly?: boolean }): Promise<number>;
	/**
	 * Does everything the control plane owes that is due: the sweep, account deletions and members' removals, the GitHub
	 * runner broker's pass and webhook deliveries (`Duty`), each in a turn of its own, waited for no longer than `TURN_MS`.
	 * Answers when the next is due (undefined with nothing owed): for a deployment that wakes for it (`wakeAt`).
	 */
	runDuties(options?: { readonly settleMs?: number }): Promise<number | undefined>;
	/**
	 * Answers a GitHub App's webhook for a runner integration (`POST /v1/github-runners/{id}/webhook`, no sign-in: its
	 * signature is the check). `not_supported` while GitHub runners are off.
	 */
	githubWebhook(integrationId: string, request: Request): Promise<Response>;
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
	 * Whether a sandbox's record lists `port`, and as public where `isPublic`: a relay serves no other, whatever it has
	 * kept of one, so what `listPorts` answers is all that can be reached.
	 */
	portListed(sandboxId: string, port: number, isPublic: boolean): Promise<boolean>;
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
	sampleUsage(accountIds?: ReadonlySet<string>): Promise<TelemetryUsageSample[]>;
	/**
	 * Takes a host's usage tick (`HostUsageReport` in @kantel/hosts): its own readings and its sandboxes', kept in
	 * memory for an hour as they came and as 5-minute means, a sandbox's in its record. Readings for a sandbox not on
	 * `hostId` are dropped. A host's ticks are taken in the order they came. `shared`: another gateway replica, the one
	 * holding the host's connection, passed it on; that one exports it to telemetry, so this one doesn't. A numbered tick
	 * (`seq` and `run`) taken already, as one sent again after a reconnect is, resolves without being taken twice. It
	 * resolves once the tick is in its series: what the host's link acknowledges (`usage.ack`).
	 */
	recordUsage(
		hostId: string,
		report: ReportedUsage,
		how?: { readonly shared?: boolean; readonly checked?: boolean },
	): Promise<ReadonlySet<string> | undefined>;
	/** The sandboxes' 5-minute means still to be written to the store, which this process ending would lose. */
	waitingSummaries(): WaitingSummaries;
	/**
	 * A sandbox's protected values, opened, for the host that asked over its link (`secrets.fetch`): `undefined` unless
	 * the sandbox is on `hostId` or starting there (`isServedBy`), so a host learns only its own sandboxes' values. With
	 * `upstream`, the credentials of its account's upstream proxy too. `unavailable` when a value doesn't open.
	 */
	protectedTable(
		hostId: string,
		sandboxId: string,
		options?: { readonly upstream?: boolean },
	): Promise<ProtectedTable | undefined>;
	/**
	 * A sandbox's env as it is now, for the host that asked over its link (`env.fetch`), which applies a `sandbox.env`
	 * from it: `undefined` unless the sandbox is on `hostId` or starting there.
	 */
	sandboxEnv(hostId: string, sandboxId: string): Promise<{ env: { [name: string]: string } } | undefined>;
	/**
	 * A sandbox's host-side Git signing key, opened, for the host that asked over its link (`signing.fetch`): `undefined`
	 * unless the sandbox is on `hostId` or starting there. Never persisted on the host or shown to sandboxes.
	 */
	signingKey(hostId: string, sandboxId: string): Promise<ResolvedSigningKey | undefined>;
	/**
	 * Keeps what a host's egress proxy reported, in each sandbox's log (the newest `MAX_EGRESS_ENTRIES`). Records for a
	 * sandbox not on `hostId` are dropped, and a path's query string is never kept.
	 */
	recordEgress(hostId: string, records: readonly ReportedEgress[]): Promise<void>;
	/**
	 * Records host-side Git signing audit events (`sandbox.git_signed` / `sandbox.git_sign_refused`) reported by a host
	 * for the sandboxes on `hostId`, or that were on no other since (`isHeardOfSigning`), and of when it had them before
	 * (`signedBefore`); any other is no event, and is written to the gateway's log. Resolves once each is stored or written,
	 * and rejects where any couldn't be, for the host to report them again: one with an `id` stays one event, queued and
	 * exported once, however often it is reported.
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
	 * emits `sandbox.error`. Dropped for a sandbox on another host or in any other state: a stop or
	 * delete under way owns its outcome. Rejects for one being started, which may be the machine that ended: it is to be
	 * told again once that is done. `healthAt` is the host's last health stamp for the machine that ended (its clock,
	 * from that machine's start on): one earlier than the stamp the sandbox's run was booted with (`machineAt`, the same
	 * host's clock) is an earlier machine's exit, reported late, and dropped, as is one without a stamp for a run that
	 * has one. `said`, where it is told late: when the host said so (this clock), whether it has said nothing of
	 * the sandbox since (`isNewest`), and whether that stands yet, asked last. A run with no stamp takes it only if begun by
	 * then, or while the host has said nothing since: it says that a machine runs before its boot can be published.
	 */
	reportExit(
		hostId: string,
		sandboxId: string,
		error: string | undefined,
		healthAt?: number,
		said?: { readonly at: number; readonly isNewest?: () => boolean; readonly still: () => Promise<boolean> },
	): Promise<void>;
	/**
	 * A host connected, and has nothing of a sandbox placed there: one `running` on it is in `error`, as for `reportExit`
	 * and dropped as that is, but for the stamps, which a host has none of for a machine it doesn't know. What it says is of
	 * runs begun by `at`, when it connected, or published while it has said nothing since (`isNewest`). It is taken only
	 * while `still` says that connection is the host's last: one that takes over may have said otherwise, and a sandbox
	 * have been started on it. One in `error` already is so for this from then on, each time its host loses it: whatever it
	 * was in `error` for, it can't be started until its host has it again. Not one whose host is revoked, or on which work
	 * is owed.
	 */
	reportGone(
		hostId: string,
		sandboxId: string,
		said: { readonly at: number; readonly isNewest?: () => boolean; readonly still: () => Promise<boolean> },
	): Promise<void>;
	/**
	 * A host connected with a sandbox it had last said it hasn't: one in `error` for that says it can be started again,
	 * while `still` says that this is the host's last word on it, unless work on it is owed (its delete).
	 */
	reportBack(hostId: string, sandboxId: string, said: { readonly still: () => Promise<boolean> }): Promise<void>;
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
	/** Placement settings for several pools in one store read. */
	poolPlacements(
		poolIds: readonly string[],
	): Promise<ReadonlyMap<string, { readonly vcpusPerCpu?: number; readonly balanced?: boolean }>>;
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
