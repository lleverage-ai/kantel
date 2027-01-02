// Kantel's public API: the TypeScript SDK. Generated from packages/api/src/routes.ts by
// `pnpm --filter @kantel/api generate`; don't edit it by hand. CI fails while it is stale.

// Types

/** An account the caller may act in, with the caller's role in it. */
export interface Account {
	/** The account's ID, such as `acc_7f3k2m9q`. */
	readonly id: string;
	/** `personal`: one person's own account, made at their first sign-in; what they create is theirs alone unless they move it. `organisation`: an account people create or join, where sandboxes and snapshots are shared. */
	readonly kind: AccountKind;
	readonly name: string;
	/** `member`: uses the organisation's shared sandboxes and snapshots and makes their own. `admin`: also manages members, API keys, webhooks, telemetry and the proxy. `owner`: also renames or deletes the organisation. A personal account's person is its `owner`. */
	readonly role: MemberRole;
	/** `private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member of its organisation may. A personal account's sandboxes are always `private`. */
	readonly defaultVisibility: SandboxVisibility;
	/** Whether members' personal access tokens (`kpt_…`) may act in the organisation. `blocked`: a call made with one is `forbidden` there, and members use the console or one of the organisation's API keys. Always `allowed` in a personal account. Absent from a gateway before it: `allowed`. */
	readonly personalTokens?: PersonalTokenPolicy;
	/** Whether Kantel keeps each saved snapshot on two hosts of its pool, where the pool has two or more that can hold it, so losing one host loses none of the account's saved snapshots. Default true. Absent from a gateway before it. */
	readonly snapshotCopies?: boolean;
	/** Only in the list of accounts (`listAccounts`): how many people are in it. Absent from a gateway before it. */
	readonly memberCount?: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
}

export interface AccountJoinToken {
	/** The token's ID. */
	readonly id: string;
	/** The account the host joins: only its sandboxes will run there. */
	readonly accountId: string;
	/** `kth_…`, shown once. It joins one host, once, before `expiresAt`. */
	readonly token: string;
	/** The one-line command that installs the host agent on a Linux machine and joins it with the token. The host dials out to this deployment and keeps that connection open, so it needs no inbound port. */
	readonly command: string;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

/** `personal`: one person's own account, made at their first sign-in; what they create is theirs alone unless they move it. `organisation`: an account people create or join, where sandboxes and snapshots are shared. */
export type AccountKind = "personal" | "organisation";

/** The account's limits, where the deployment sets any. */
export interface AccountLimits {
	readonly concurrentSandboxes?: number;
	readonly startsPerMinute?: number;
	readonly savedSnapshots?: number;
}

export interface AccountList {
	readonly items: readonly Account[];
}

export interface AccountScopedQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
}

export interface AccountUsage {
	readonly accountId: string;
	/** Epoch milliseconds, UTC. */
	readonly since: number;
	/** Sandboxes running now. */
	readonly running: number;
	readonly runningSeconds: number;
	/** What a sandbox costs at the deployment's rates. A deployment that has set none (`getSandboxShapes` then answers no `rates`) works it out from placeholder ones, which are not real prices. */
	readonly cost: Cost;
	/** The account's limits, where the deployment sets any. */
	readonly limits?: AccountLimits;
}

/** A scoped API key. Its secret is never stored or shown after it is made. */
export interface ApiKey {
	/** The key's ID, such as `key_5n2p8r`. */
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	/** The secret's first characters, such as `ksk_5n2p`, to tell keys apart. */
	readonly prefix: string;
	readonly scopes: readonly ApiKeyScope[];
	/** Limited to these sandboxes (and the ones it creates). */
	readonly sandboxIds?: readonly string[];
	readonly createdBy: CreatedBy;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt?: number;
	/** When the key last signed a call in, to within a minute. Absent until its first use. */
	readonly lastUsedAt?: number;
	/** Epoch milliseconds, UTC. */
	readonly revokedAt?: number;
}

export interface ApiKeyList {
	readonly items: readonly ApiKey[];
}

/** A named set of scopes. `read-only`: the `:read` scopes. `agent`: what a coding agent needs to make and drive its own sandboxes, everything but `sandboxes:delete` and the account and host scopes. `ci`: `agent` plus `sandboxes:delete`. `admin`: every scope but `hosts:admin`. */
export type ApiKeyPreset = "read-only" | "agent" | "ci" | "admin";

/** What a key may do. `sandboxes:read`: list and inspect sandboxes, their usage and events. `sandboxes:write`: create, change, start, stop, pause, resume, fork and recover. `sandboxes:delete`: delete for good. `exec`: run commands. `files`: read and write files. `access`: SSH, desktop, browser and public ports. `snapshots:read`, `snapshots:write`: snapshots and saved snapshots. `account:read`: the account, its members, keys, environments, templates and sandboxes' egress. `account:admin`: members, keys, webhooks, telemetry, the proxy, environments, templates and sandboxes' grants. `hosts:admin`: the deployment's hosts and template bases, for a super-admin's key only. */
export type ApiKeyScope =
	| "sandboxes:read"
	| "sandboxes:write"
	| "sandboxes:delete"
	| "exec"
	| "files"
	| "access"
	| "snapshots:read"
	| "snapshots:write"
	| "account:read"
	| "account:admin"
	| "hosts:admin";

/** What the device gets. A sign-in that asked for a personal token is approved with `personal: true`, and gets one acting as the approver, in `accounts` or all of theirs, capped by `preset` when given; `account` is ignored. Any other gets an API key in the approver's personal account unless `account` names an organisation, which needs admin or owner there; without `preset`, every scope the approver may grant there, `hosts:admin` included for a super-admin. */
export interface ApproveDeviceLoginBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** A named set of scopes. `read-only`: the `:read` scopes. `agent`: what a coding agent needs to make and drive its own sandboxes, everything but `sandboxes:delete` and the account and host scopes. `ci`: `agent` plus `sandboxes:delete`. `admin`: every scope but `hosts:admin`. */
	readonly preset?: ApiKeyPreset;
	/** True to approve a sign-in that asked for a personal token, which then acts as the approver in `accounts` or all of theirs. Required for one: an approval without it, as from a console that showed an API key, is refused. */
	readonly personal?: boolean;
	/** For a personal token: only these accounts. Absent: every account of the approver's. */
	readonly accounts?: readonly string[];
	/** Default 90. It stops working after it. A personal token lasts at most 366. */
	readonly expiresInDays?: number;
}

export interface AttachSandboxEnvironmentBody {
	/** The environment, its ID or name in the sandbox's account. */
	readonly environment: string;
	/** Where it goes in the sandbox's environments, from 0 (first, so every other one wins over it). Absent: last, so it wins over the others. */
	readonly position?: number;
}

export interface BaseImage {
	/** `sandbox`, `browser`, `isolate-host`, or `host` for the microVM host images. */
	readonly name: string;
	/** Where it is pulled from, such as `ghcr.io/lleverage-ai/kantel-sandbox`; for `host`, the release's. */
	readonly repository: string;
	/** The channel `latest` is of. */
	readonly channel: "stable";
	/** One build of a base image. */
	readonly latest?: BaseImageVersion;
	/** Its newest versions, newest first, at most 10. */
	readonly versions: readonly BaseImageVersion[];
}

/** One vulnerability a scan found in an image. */
export interface BaseImageFinding {
	/** `CVE-2026-1234`, or the scanner's own ID where there is no CVE. */
	readonly id: string;
	readonly severity: ScanSeverity;
	/** The package it is in, such as `openssl`. */
	readonly package: string;
	/** The package's version in the image. */
	readonly installed: string;
	/** The version that fixes it, where one is out. */
	readonly fixed?: string;
	readonly title?: string;
}

/** Kantel's base images as the index CI publishes them: each image's latest version, its newest versions and what their CVE scans found. */
export interface BaseImageList {
	readonly images: readonly BaseImage[];
	/** Templates and their bases; empty until templates exist. */
	readonly templates: readonly BaseImageTemplate[];
	/** Where the deployment reads the base image index (`KANTEL_BASE_IMAGE_INDEX`). */
	readonly indexUrl: string;
	/** When the index was last written, ISO 8601. */
	readonly generatedAt?: string;
	/** Why the index couldn't be read; `images` is empty then. It is tried again soon. */
	readonly error?: string;
}

/** What the newest CVE scan of a version found. */
export interface BaseImageScan {
	/** What scanned it, such as `trivy 0.68.1`. */
	readonly scanner: string;
	/** When, ISO 8601. */
	readonly scannedAt: string;
	/** Every finding, by severity. */
	readonly counts: BaseImageScanCounts;
	/** Critical and High findings with a fix out: what makes Kantel rebuild the image at once. */
	readonly fixable: BaseImageScanFixable;
	/** The Critical and High findings, most severe first, at most 50. */
	readonly findings: readonly BaseImageFinding[];
}

/** Every finding, by severity. */
export interface BaseImageScanCounts {
	/** Critical findings. */
	readonly critical: number;
	/** High findings. */
	readonly high: number;
	/** Medium findings. */
	readonly medium: number;
	/** Low findings. */
	readonly low: number;
	/** Findings of no known severity. */
	readonly unknown: number;
}

/** Critical and High findings with a fix out: what makes Kantel rebuild the image at once. */
export interface BaseImageScanFixable {
	/** Critical findings with a fix out. */
	readonly critical: number;
	/** High findings with a fix out. */
	readonly high: number;
}

/** A template and the base it is built on. */
export interface BaseImageTemplate {
	readonly id: string;
	readonly name: string;
	/** The base image it is built on. */
	readonly image: string;
	/** The channel it follows, such as `stable`. */
	readonly channel?: string;
	/** The digest it is pinned to, when it doesn't follow a channel. */
	readonly pinned?: string;
	/** The base image a sandbox's (or a snapshot's) root file system is, and how far behind it is. A running sandbox is never patched underneath: an outdated one stays on its base until it is restarted on the latest (`restartSandboxOnLatest`) or made again. Experimental: present only where the deployment has image patching on (`KANTEL_IMAGE_PATCHING`) and knows the version. */
	readonly base: SandboxBase;
	/** Whether it is being rebuilt on the latest base now. */
	readonly rebuilding: boolean;
}

/** One build of a base image. */
export interface BaseImageVersion {
	/** Its tag, such as `2026.11.04.1`. */
	readonly version: string;
	/** `sha256:…`: the digest it is pulled by. A version's digest never changes. */
	readonly digest: string;
	/** When it was built, ISO 8601. */
	readonly builtAt: string;
	/** Signed with cosign, keyless, by Kantel's build. */
	readonly signed: boolean;
	/** Why it was built: the daily build, a fixable Critical or High finding, by hand, or a change. */
	readonly reason?: "daily" | "cve" | "manual" | "push";
	/** What the newest CVE scan of a version found. */
	readonly scan?: BaseImageScan;
}

export interface BrowserAccess {
	/** Watch and drive the sandbox's Chromium in a browser: the browser alone where `surface` is `browser`, else the desktop it runs on. */
	readonly url: string;
	/** The same view, for an `<iframe>` in your own app. */
	readonly embedUrl: string;
	/** Experimental. What `url` shows: `browser`, the browser alone on a display of its own, sized to the viewer and streamed only while someone watches; `desktop`, the sandbox's desktop with Chromium on it (an image without a browser surface). */
	readonly surface: "browser" | "desktop";
	/** A Chrome DevTools Protocol WebSocket URL, for Playwright's `connectOverCDP` or Puppeteer. */
	readonly cdpUrl: string;
	readonly viewOnly: boolean;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

export interface BrowserEmbed {
	/** The page to frame. It holds its token after `#`, so the token reaches no server; treat the URL as a secret. */
	readonly url: string;
	readonly mode: "live" | "replay";
	/** Epoch milliseconds, UTC. */
	readonly expiresAt?: number;
	/** What the page posts to its parent once its stream is over. */
	readonly endMessage?: string;
}

/** An S3 access key (temporary ones with `sessionToken` and `expiresAt`), or a GCS HMAC key. */
export interface BucketAccessKey {
	readonly accessKeyId: string;
	readonly secretAccessKey: string;
	readonly sessionToken?: string;
	/** When they stop working (ms since the epoch). Hosts use them no later, and from a minute before ask for the source again, so replace them ahead of time (`setBucketSourceCredentials`). Once they have expired, a read of a file not already in the host's cache fails (EIO) until they are replaced. */
	readonly expiresAt?: number;
}

/** A Cloud Storage OAuth access token, such as a down-scoped one for the objects the sandboxes may read (`gcs` only). Short-lived: replace it before `expiresAt`. Experimental, as mounts are. */
export interface BucketAccessToken {
	readonly accessToken: string;
	/** When they stop working (ms since the epoch). Hosts use them no later, and from a minute before ask for the source again, so replace them ahead of time (`setBucketSourceCredentials`). Once they have expired, a read of a file not already in the host's cache fails (EIO) until they are replaced. */
	readonly expiresAt: number;
}

/** Write-only: kept encrypted, given only to the host of a sandbox that mounts the bucket, never answered. */
export type BucketCredentials = BucketAccessKey | BucketAccessToken | BucketServiceAccountKey;

/** An object-store prefix, through a bucket source the account holds. The host reads objects as they are opened; the bucket source's credentials stay on the host, never in the sandbox. */
export interface BucketMountSource {
	readonly kind: "bucket";
	/** A bucket source of the sandbox's account, such as `bks_4kq9x2mt`. */
	readonly bucketSourceId: string;
	/** The objects under this key prefix, such as `org/42/skills/`; empty for the whole bucket. */
	readonly prefix: string;
	/** How long the host trusts its listing of the prefix before it looks again, so objects added later appear: it looks when the sandbox next uses the mount after that, and that use still sees the old listing. 0: never look again. Default: the host's (60). To have the sandbox see a change before it next uses the mount, call `refreshSandboxMounts`. */
	readonly refreshTtlSeconds?: number;
}

/** `s3`: Amazon S3 or an S3-compatible store (with `endpoint`). `gcs`: Google Cloud Storage. */
export type BucketProvider = "s3" | "gcs";

export interface BucketServiceAccountKey {
	/** A GCS service account's JSON key, as Google gives it. */
	readonly serviceAccountKey: string;
}

/** A bucket an account's sandboxes may mount prefixes or manifests of, with the credentials that read it. The credentials are write-only. */
export interface BucketSource {
	/** The bucket source's ID, such as `bks_4kq9x2mt`. */
	readonly id: string;
	readonly accountId: string;
	/** A name for people, such as `org files`. */
	readonly name: string;
	/** `s3`: Amazon S3 or an S3-compatible store (with `endpoint`). `gcs`: Google Cloud Storage. */
	readonly provider: BucketProvider;
	/** The bucket's name. */
	readonly bucket: string;
	/** An S3-compatible store's HTTPS endpoint, such as `https://<account>.r2.cloudflarestorage.com`. */
	readonly endpoint?: string;
	/** Such as `eu-west-1`. */
	readonly region?: string;
	/** Whether it was given credentials; they are never answered. */
	readonly hasCredentials: boolean;
	/** How many of the account's sandboxes that still exist mount it. */
	readonly mountedBy: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
}

export interface BucketSourceList {
	readonly items: readonly BucketSource[];
}

/** A tar of files uploaded to an account once, named by its digest, which sandboxes mount read-only. It never changes: other files are another bundle. */
export interface Bundle {
	/** `sha256:` and the hex SHA-256 of the tar: the bundle's name and its ID. */
	readonly digest: string;
	readonly accountId: string;
	/** The tar's size. */
	readonly sizeBytes: number;
	/** How many of the account's sandboxes that still exist mount it. */
	readonly mountedBy: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
}

export interface BundleList {
	readonly items: readonly Bundle[];
}

/** A bundle's files: the tar the account uploaded (`POST /bundles`), unpacked read-only at the mount's path. */
export interface BundleMountSource {
	readonly kind: "bundle";
	/** A bundle uploaded to the sandbox's account, by its digest: `sha256:` and 64 hex digits. */
	readonly digest: string;
}

/** Who is calling, the accounts they may act in, and the deployment's mode and what it supports. */
export interface Caller {
	readonly user?: CallerUser;
	/** The key the call was signed in with, when it was a key. */
	readonly apiKey?: CallerApiKey;
	/** The personal access token the call was signed in with, when it was one, and its limits. */
	readonly personalToken?: CallerPersonalToken;
	/** The account the call acts in when it names none. */
	readonly accountId: string;
	readonly accounts: readonly Account[];
	/** Whether the caller may manage the deployment's hosts. */
	readonly superAdmin: boolean;
	/** Whether the caller's sandboxes may go on the deployment's shared hosts. Where they may not, a sandbox needs a host of its account's own (`/v1/hosts`). Absent from a gateway before it. */
	readonly sharedHosts?: boolean;
	/** `selfhosted`: an install someone runs for themselves. `hosted`: a hosted service with plans. */
	readonly mode: DeploymentMode;
	/** The domain sandboxes' addresses are under: a sandbox's is `<subdomain>.<sandboxDomain>` and its exposed ports `<port>-<subdomain>.<sandboxDomain>`, such as `kantel.run` on Kantel's hosted service. Absent when the deployment names none. */
	readonly sandboxDomain?: string;
	/** Whether the deployment keeps environments' protected variables and secret files (and bucket sources' credentials). `false`: setting one is refused with `not_supported`, and plain variables still work. Absent from a deployment older than this field: try, and read the error. */
	readonly protectedValues?: boolean;
	/** Which optional deployment features are turned on, so a console or client doesn't have to probe each route. Absent from a gateway older than this field: probe the route and check for `not_supported` or 404. */
	readonly features?: CallerFeatures;
}

/** The key the call was signed in with, when it was a key. */
export interface CallerApiKey {
	readonly id: string;
	readonly name: string;
	readonly scopes: readonly ApiKeyScope[];
}

/** Which optional deployment features are turned on, so a console or client doesn't have to probe each route. Absent from a gateway older than this field: probe the route and check for `not_supported` or 404. */
export interface CallerFeatures {
	/** Whether accounts may add their own hosts (`/v1/hosts`). */
	readonly accountHosts?: boolean;
	/** Whether read-only mounts, bundles and bucket sources are on. */
	readonly mounts?: boolean;
	/** Whether sticky disks (`/v1/sticky-disks`) are on. */
	readonly stickyDisks?: boolean;
	/** Whether templates (`/v1/templates`) are on. */
	readonly templates?: boolean;
	/** Whether base image patching (`/v1/admin/hosts/images`) is on. */
	readonly images?: boolean;
	/** Whether GitHub Actions runners (`/v1/github-runners`) are on. */
	readonly githubRunners?: boolean;
}

/** The personal access token the call was signed in with, when it was one, and its limits. */
export interface CallerPersonalToken {
	readonly id: string;
	readonly name: string;
	readonly scopes?: readonly ApiKeyScope[];
	readonly accounts?: readonly string[];
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

export interface CallerUser {
	readonly id: string;
	readonly name: string;
	readonly email?: string;
}

export interface Command {
	/** The command's ID, such as `cmd_9a8b7c`. */
	readonly id: string;
	readonly sandboxId: string;
	readonly command: string;
	readonly cwd?: string;
	readonly state: CommandState;
	readonly exitCode?: number;
	/** Its output, up to 1 MiB; `truncated` says if there was more. While it runs, its output so far where its sandbox reports it (a microVM on a current kantel-host), and empty elsewhere. */
	readonly stdout: string;
	readonly stderr: string;
	readonly truncated: boolean;
	/** In a list: `stdout` or `stderr` here is only the end of what Kantel keeps (`outputBytes`). `readCommandOutput` reads the rest, and `getCommand` answers up to 1 MiB of each. */
	readonly outputCut?: boolean;
	/** It, or the command its sandbox's upgrade ran it again as (`rerunAs`), is `killed`, but its sandbox hasn't been told yet (its host was out of reach, or it is paused), so it may still be running. Kill it again to tell it again. Absent once it has been told or the sandbox has stopped since, and from a gateway before it. */
	readonly mayBeRunning?: true;
	/** Epoch milliseconds, UTC. */
	readonly startedAt: number;
	/** Epoch milliseconds, UTC. */
	readonly endedAt?: number;
	readonly durationMs?: number;
	readonly createdBy?: CreatedBy;
	/** In an isolate: the command failed because it ran something an isolate doesn't have. Upgrade the sandbox (`upgradeSandbox`) and run it again, or give the sandbox `autoUpgrade`. */
	readonly needsMicrovm?: CommandNeedsMicrovm;
	/** In an isolate: its runtime stopped the command for using too much CPU time (`cpu`), memory (`memory`) or wall time (`wall`). */
	readonly terminated?: CommandTermination;
	/** It answered `needsMicrovm` and its sandbox upgraded itself (`autoUpgrade`): the ID of the command run again in the microVM. */
	readonly rerunAs?: string;
	/** It is a command run again in the microVM its sandbox was just upgraded to (`autoUpgrade`): the ID of the command that answered `needsMicrovm` in the isolate. */
	readonly rerunOf?: string;
}

/** A command's state, with each stream asked for by its offset, in base64. While it runs, a stream is there only when there is more of it, or with `waitMs=0` whenever it could be read. Once it has ended, a stream that isn't there can't be read now: `readCommandOutput` says why. */
export interface CommandFollow {
	/** A command without its output. */
	readonly command: CommandStatus;
	/** A part of at most 1 MiB of a command's stdout or stderr. Use `encoding=base64` for parts, as a cut can fall inside a UTF-8 character. */
	readonly stdout?: CommandOutput;
	/** A part of at most 1 MiB of a command's stdout or stderr. Use `encoding=base64` for parts, as a cut can fall inside a UTF-8 character. */
	readonly stderr?: CommandOutput;
}

/** In an isolate: the command failed because it ran something an isolate doesn't have. Upgrade the sandbox (`upgradeSandbox`) and run it again, or give the sandbox `autoUpgrade`. */
export interface CommandNeedsMicrovm {
	/** What it ran that an isolate doesn't have, such as `tar`. */
	readonly command: string;
	/** Why, in one sentence. */
	readonly reason: string;
	/** Read by Kantel from the shell's answer (exit 127 and its message), not said by the isolate's runtime: a hint only. A command can print that text itself, so `autoUpgrade` never acts on it. */
	readonly inferred?: boolean;
}

/** A part of at most 1 MiB of a command's stdout or stderr. Use `encoding=base64` for parts, as a cut can fall inside a UTF-8 character. */
export interface CommandOutput {
	readonly commandId: string;
	/** One of a command's output streams. Reading, `stdout` is the default. */
	readonly stream: CommandStream;
	readonly encoding: FileEncoding;
	/** The part read: at most `length` bytes from `offset`. */
	readonly content: string;
	/** The byte `content` starts at. At `size`, it's empty. */
	readonly offset: number;
	/** How many bytes of the stream Kantel keeps now. While the command runs it grows: read again from `offset` plus the part's length. */
	readonly size: number;
	/** The command has ended, so `size` is the whole of what is kept. */
	readonly ended: boolean;
	/** Some of the stream may be missing past what is kept: it went past `limit` (or past what its sandbox keeps in all), or the command ended with its machine, whose last output may not have reached the disk. */
	readonly truncated: boolean;
	/** The most of each stream Kantel keeps for this command: 64 MiB in a microVM on a current kantel-host, and 1 MiB (the command's own `stdout` and `stderr`) elsewhere. */
	readonly limit: number;
}

export interface CommandPage {
	readonly items: readonly Command[];
	/** Present when more items follow. */
	readonly nextCursor?: string;
}

export type CommandState = "running" | "exited" | "killed" | "timed_out";

/** A command without its output. */
export interface CommandStatus {
	/** The command's ID, such as `cmd_9a8b7c`. */
	readonly id: string;
	readonly sandboxId: string;
	readonly command: string;
	readonly cwd?: string;
	readonly state: CommandState;
	readonly exitCode?: number;
	/** It, or the command its sandbox's upgrade ran it again as (`rerunAs`), is `killed`, but its sandbox hasn't been told yet (its host was out of reach, or it is paused), so it may still be running. Kill it again to tell it again. Absent once it has been told or the sandbox has stopped since, and from a gateway before it. */
	readonly mayBeRunning?: true;
	/** Epoch milliseconds, UTC. */
	readonly startedAt: number;
	/** Epoch milliseconds, UTC. */
	readonly endedAt?: number;
	readonly durationMs?: number;
	readonly createdBy?: CreatedBy;
	/** In an isolate: the command failed because it ran something an isolate doesn't have. Upgrade the sandbox (`upgradeSandbox`) and run it again, or give the sandbox `autoUpgrade`. */
	readonly needsMicrovm?: CommandNeedsMicrovm;
	/** In an isolate: its runtime stopped the command for using too much CPU time (`cpu`), memory (`memory`) or wall time (`wall`). */
	readonly terminated?: CommandTermination;
	/** It answered `needsMicrovm` and its sandbox upgraded itself (`autoUpgrade`): the ID of the command run again in the microVM. */
	readonly rerunAs?: string;
	/** It is a command run again in the microVM its sandbox was just upgraded to (`autoUpgrade`): the ID of the command that answered `needsMicrovm` in the isolate. */
	readonly rerunOf?: string;
}

/** One of a command's output streams. Reading, `stdout` is the default. */
export type CommandStream = "stdout" | "stderr";

/** In an isolate: its runtime stopped the command for using too much CPU time (`cpu`), memory (`memory`) or wall time (`wall`). */
export type CommandTermination = "cpu" | "memory" | "wall";

export interface CompleteFilePartsBody {
	/** The file's path: absolute, or relative to a microVM's `/home/user`. Not in or over a mount. */
	readonly path: string;
	/** Your name for this upload, 8 to 64 letters, digits, `-` or `_`, such as a UUID: the same on each of its parts and its completion. A new one for each upload. */
	readonly upload: string;
	/** The whole file's size in bytes. */
	readonly size: number;
	/** The whole file's SHA-256, in hex. */
	readonly sha256: string;
	/** Octal permissions, such as `0755` (default `0644`); not `0000`. */
	readonly mode?: string;
}

export interface ComputePageQuery {
	/** At most this many; default 50. */
	readonly limit?: number;
	/** A previous page's `nextCursor`. */
	readonly cursor?: string;
}

/** What a sandbox costs at the deployment's rates. A deployment that has set none (`getSandboxShapes` then answers no `rates`) works it out from placeholder ones, which are not real prices. */
export interface Cost {
	/** ISO 4217, such as `USD`. */
	readonly currency: string;
	/** What it has cost so far, in `currency`. */
	readonly total: number;
	/** What an hour of running costs at its size, in `currency`. */
	readonly ratePerHour: number;
}

export interface CreateAccountJoinTokenBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** The host's name. Default: the machine's hostname. */
	readonly name?: string;
	readonly labels?: {
		readonly [key: string]: string;
	};
	/** The pool the host joins, an ID or name. Default: the account's default pool. */
	readonly pool?: string;
	/** Default 60. */
	readonly expiresInMinutes?: number;
}

export interface CreateAccountPoolBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	readonly name: string;
	/** Whether its hosts sync with each other: each that can joins the pool's mesh, a WireGuard network between the pool's hosts alone. Turned off, they leave it. */
	readonly sync?: boolean;
	/** The most vCPUs each of its hosts may book for each of its CPUs (threads), from 0.25 to 16: `1` books no more vCPUs than a host has threads. A microVM that would take a host past it goes on another, or waits for room. `null` removes the cap. */
	readonly vcpusPerCpu?: number | null;
	/** How placement chooses among its hosts: `warm` (the default) prefers a host that already holds what a create needs, its sticky disks' newest versions or its template's snapshot, until it is half full and a quarter fuller than the emptiest; `balanced` spreads sandboxes evenly, such a host winning only over hosts as full as it (within a twentieth of a host). For work whose time is set by the CPUs it shares more than by a warm cache. */
	readonly placement?: "warm" | "balanced";
}

/** Give `scopes` or a `preset` (or both, which adds them). A key can't hold a scope its maker lacks. */
export interface CreateApiKeyBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	readonly name: string;
	readonly scopes?: readonly ApiKeyScope[];
	/** A named set of scopes. `read-only`: the `:read` scopes. `agent`: what a coding agent needs to make and drive its own sandboxes, everything but `sandboxes:delete` and the account and host scopes. `ci`: `agent` plus `sandboxes:delete`. `admin`: every scope but `hosts:admin`. */
	readonly preset?: ApiKeyPreset;
	readonly sandboxIds?: readonly string[];
	/** Absent: it never expires. */
	readonly expiresInDays?: number;
}

export interface CreateBucketSourceBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** A name for people, such as `org files`. */
	readonly name: string;
	/** `s3`: Amazon S3 or an S3-compatible store (with `endpoint`). `gcs`: Google Cloud Storage. */
	readonly provider: BucketProvider;
	/** The bucket's name. */
	readonly bucket: string;
	/** An S3-compatible store's HTTPS endpoint, such as `https://<account>.r2.cloudflarestorage.com`. */
	readonly endpoint?: string;
	/** Such as `eu-west-1`. */
	readonly region?: string;
	/** Write-only: kept encrypted, given only to the host of a sandbox that mounts the bucket, never answered. */
	readonly credentials?: BucketCredentials;
}

export interface CreatedBy {
	readonly kind: "user" | "api_key";
	/** The user's or the API key's ID. */
	readonly id: string;
	readonly name?: string;
}

export interface CreateEnvironmentBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** Unique in the account: lower-case letters, digits and dashes, at most 63. */
	readonly name: string;
	readonly description?: string;
}

export interface CreateGithubRunnersBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	readonly name: string;
	readonly appId: number;
	/** The GitHub App's private key, as GitHub gives it (PEM). Kept sealed; never answered. */
	readonly privateKey: string;
	readonly owner: string;
	/** Where runners are registered: on the GitHub organization (in `runnerGroupId`'s group), or on each job's repository. */
	readonly scope?: "organization" | "repository";
	readonly runnerGroupId?: number;
	readonly repositories?: readonly string[];
	/** Its runner kinds, as runner pools. Absent: none yet, for a pool's `runners` to name it. */
	readonly pools?: readonly GithubRunnerPool[];
}

export interface CreateHostJoinTokenBody {
	readonly name?: string;
	readonly labels?: {
		readonly [key: string]: string;
	};
	/** The pool the host joins, an ID or name among the deployment's pools. Default: its default pool. */
	readonly pool?: string;
	/** Default 60. */
	readonly expiresInMinutes?: number;
}

export interface CreateInviteBody {
	/** `member`: uses the organisation's shared sandboxes and snapshots and makes their own. `admin`: also manages members, API keys, webhooks, telemetry and the proxy. `owner`: also renames or deletes the organisation. A personal account's person is its `owner`. */
	readonly role?: MemberRole;
	/** Only this person may use it. Absent: anyone with the code. */
	readonly email?: string;
	/** Default 168 (a week). */
	readonly expiresInHours?: number;
}

export interface CreateOrganisationBody {
	readonly name: string;
	/** `private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member of its organisation may. A personal account's sandboxes are always `private`. */
	readonly defaultVisibility?: SandboxVisibility;
}

/** `scopes` or a `preset` (or both, which adds them) cap what it may do; with neither, it does whatever your role allows. A token making a token can't make one that does more than it, in more accounts, or for longer. */
export interface CreatePersonalTokenBody {
	readonly name: string;
	readonly scopes?: readonly ApiKeyScope[];
	/** A named set of scopes. `read-only`: the `:read` scopes. `agent`: what a coding agent needs to make and drive its own sandboxes, everything but `sandboxes:delete` and the account and host scopes. `ci`: `agent` plus `sandboxes:delete`. `admin`: every scope but `hosts:admin`. */
	readonly preset?: ApiKeyPreset;
	/** Absent: every account of yours. */
	readonly accounts?: readonly string[];
	/** Default 90, at most 366. */
	readonly expiresInDays?: number;
}

export interface CreatePoolBody {
	readonly name: string;
	/** Whether its hosts sync with each other: each that can joins the pool's mesh, a WireGuard network between the pool's hosts alone. Turned off, they leave it. */
	readonly sync?: boolean;
	/** The most vCPUs each of its hosts may book for each of its CPUs (threads), from 0.25 to 16: `1` books no more vCPUs than a host has threads. A microVM that would take a host past it goes on another, or waits for room. `null` removes the cap. */
	readonly vcpusPerCpu?: number | null;
	/** How placement chooses among its hosts: `warm` (the default) prefers a host that already holds what a create needs, its sticky disks' newest versions or its template's snapshot, until it is half full and a quarter fuller than the emptiest; `balanced` spreads sandboxes evenly, such a host winning only over hosts as full as it (within a twentieth of a host). For work whose time is set by the CPUs it shares more than by a warm cache. */
	readonly placement?: "warm" | "balanced";
}

/** Any other field is refused as `invalid`. */
export interface CreateProjectBody {
	/** The project's name, trimmed: not empty, and at most 100 characters. */
	readonly name: string;
}

/** Every field is optional: `{}` makes a running isolate in the caller's account. */
export interface CreateSandboxBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** Default: a generated name, such as `brave-otter`. */
	readonly name?: string;
	/** What to make: a `SandboxType`, or `auto`, a microVM where a host the sandbox may go on (its `host`, `pool` and `hostLabels`) runs them, else an isolate; the answer's `type` says which. A create of type `auto` that names something only a microVM has (`size`, `image`, `mounts`, `stickyDisks`, vCPUs or a disk) makes a microVM, or is refused as one. A Kantel from before `auto` refuses it (`invalid`) and makes nothing. Default: what `from` is a snapshot of, a microVM from a `template`, else an isolate. */
	readonly type?: NewSandboxType;
	/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
	readonly size?: SandboxSizeName;
	/** What a new sandbox gets. A microVM restores a template snapshot on its host: by default the one its host keeps for its vCPU count, whatever its memory and disk, so a shape off the presets is as fast as a preset once that count's template is made. A host with shared templates turned off keeps one per preset, and a shape off the presets boots from scratch. */
	readonly resources?: SandboxShapeInput;
	/** Chooses nothing: a microVM boots the image its host has, and only that one's name is taken, `ubuntu-26.04` for Kantel's own. Any other is refused, `invalid`. Leave it out; to start with your own tools, use `from` or `template`. */
	readonly image?: string;
	/** Start from this snapshot: a snapshot's ID or a saved snapshot's name in the account. */
	readonly from?: string;
	/** Default 60. `null`: never stop by itself. */
	readonly autoStopMinutes?: number | null;
	/** Stop it once it has gone this long without use (`idle-stop`), whatever its auto-stop says; with `autoStopMinutes: null`, it runs while it is used. Default `null`: no idle stop. See the sandbox's `idleStopMinutes` for what counts as use. */
	readonly idleStopMinutes?: number | null;
	/** `private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member of its organisation may. A personal account's sandboxes are always `private`. */
	readonly visibility?: SandboxVisibility;
	readonly labels?: {
		readonly [key: string]: string;
	};
	/** Environment variables every command sees, after its environments'. Not secrets: they are shown to anyone who may exec. Kantel's own names (`KANTEL_*`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, in any case) are refused. */
	readonly env?: {
		readonly [key: string]: string;
	};
	/** Start with this environment, an environment's ID or name in the account: its plain variables, a placeholder for each protected one, its secret files and repositories, and its grants. `env` may not name one of its protected variables. Give `environments` for more than one. */
	readonly environment?: string;
	/** Start with these environments, each an ID or name in the account, in order: as `environment` gives one, and where two set the same variable, file or repository path, the later one wins. Not with `environment`. */
	readonly environments?: readonly string[];
	/** Make a microVM from this template, a template's ID or name in the account (experimental, `KANTEL_TEMPLATES`): from its newest built snapshot when one is ready, else by booting its image and running its setup. A Dockerfile or image reference boots only once its current version's image is built (`unavailable` until then), on the host that built it. Its variables go under the environment's and `env`, its grants with the sandbox's own, and with `size` left out its resources are the machine's, exactly (`resources`), named by the smallest size with them. Not with `from` or `image`. A template with setup needs a key with `exec` too: a host may boot it fresh whatever its snapshot, running the setup with the sandbox's variables. */
	readonly template?: string;
	/** Sticky disks to attach (experimental, a microVM's): each a copy of the newest version its host has, mounted at its path. Needs a host that runs them. */
	readonly stickyDisks?: readonly SandboxStickyDiskInput[];
	/** Place it only on a host with each label, such as `{ site: "home" }`. */
	readonly hostLabels?: {
		readonly [key: string]: string;
	};
	/** Place it in this pool, an ID or name: one of the account's pools, else (where the caller may use shared hosts) one of the deployment's. Its host is that pool's, and `hostLabels` choose among the pool's hosts. `unavailable` saying which pool when none of its hosts can take it now. Default: the account's default pool when the account has hosts of its own, else the deployment's default pool, as before pools. */
	readonly pool?: string;
	/** Place it on this host, a host's ID or name: one of the account's own hosts, or for a super-admin a shared one (any other is `not_found`). It stays on that host, as every sandbox stays where it was placed. `unavailable` (`host_unavailable`) when that host is offline, draining, doesn't run the type, lacks a `hostLabels` label or (for a create from a snapshot) doesn't hold the snapshot. Default: whichever host placement picks. */
	readonly host?: string;
	/** Files from outside the sandbox, read-only inside it: at most 16, at paths that don't overlap. A bundle or bucket source it names must be the account's. microVMs only: an isolate is refused (`not_supported`). A host that can't mount a source marks that mount `failed`, and the sandbox runs without it. A fork keeps its source's mounts. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). */
	readonly mounts?: readonly Mount[];
	/** For an isolate: when its runtime says a command needs something an isolate lacks (a program such as `tar`, a package manager, Docker), upgrade it to a microVM (`upgradeSandbox`, the deployment's default size) and run the whole command again there, once: what it did before the step that failed is done again. Setting it needs `sandboxes:write`, and with it any caller that may run commands in the sandbox (`exec`) may cause the upgrade. Only a `needsMicrovm` the runtime says counts, never one read from the command's output (`inferred`). Default false: the command answers `needsMicrovm` and the isolate stays as it is. */
	readonly autoUpgrade?: boolean;
	/** What its `autoUpgrade` makes the microVM from: a microVM's snapshot, a snapshot's ID or a saved snapshot's name in the account, as `upgradeSandbox`'s `from` takes it. Checked now and read again at the upgrade, so a saved snapshot saved again under the name gives its newest; one gone by then fails the upgrade, and the command's answer stands. Default: the deployment's default microVM. An isolate's only. */
	readonly autoUpgradeFrom?: string;
	/** What becomes of a sandbox when its host stays disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`). `lost` (the default): it moves to `lost`, with a `sandbox.lost` event, and can only be deleted. `recreate`: it is made again under the same ID on another connected host in its pool, from its newest saved snapshot, and comes back running if it was running or starting, and stopped otherwise, with a `sandbox.recreated` event naming the snapshot. What it did since that snapshot is gone with its host. It is lost instead (`sandbox.lost`, its `reason` saying why) when it has no saved snapshot another host in its pool holds or can fetch, when no other host in its pool can take it, or when it is an isolate or kept to its host (its create named one). Its old host deletes its copy if it comes back, before it is used. */
	readonly onHostLost?: SandboxOnHostLost;
	/** Answer once it is `running` (or `error`) rather than as soon as it is placed. */
	readonly wait?: boolean;
}

export interface CreateStickyDiskBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** Lower-case letters, digits and hyphens, unique in the account. */
	readonly name: string;
	readonly description?: string;
	readonly sizeGb: number;
	/** The pool it belongs to, an ID or name, as a sandbox's create names one: it is attached only to sandboxes in that pool. Default: the pool of the first sandbox it is attached to. */
	readonly pool?: string;
}

export interface CreateTemplateBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** Unique in the account: lower-case letters, digits and dashes, at most 63. */
	readonly name: string;
	readonly description?: string;
	/** A template version's definition, never changed once made. Answered with every default filled in. */
	readonly spec: TemplateSpec;
}

export interface CreateWebhookBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	readonly name: string;
	/** HTTPS; a self-hosted install may allow `http://` to a private address. */
	readonly url: string;
	readonly events: readonly EventType[];
}

/** `selfhosted`: an install someone runs for themselves. `hosted`: a hosted service with plans. */
export type DeploymentMode = "selfhosted" | "hosted";

export interface DesktopAccess {
	/** Opens the desktop in a browser. Anyone holding it may use it until it expires. */
	readonly url: string;
	/** The same, for an iframe. */
	readonly embedUrl: string;
	readonly viewOnly: boolean;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

/** Where a protected variable's value may go: the host's egress proxy swaps the sandbox's placeholder for the value only on a request that matches, and refuses a request that carries the placeholder anywhere else. */
export interface DestinationBinding {
	/** The host, on port 443: `api.github.com`, or `*.example.com` for its subdomains (not `example.com` itself). */
	readonly host: string;
	/** Only paths under these, such as `/repos/`. Absent or empty: any path. */
	readonly pathPrefixes?: readonly string[];
	/** Only these methods. Absent or empty: any method. */
	readonly methods?: readonly string[];
}

/** A sign-in in the browser under way, as RFC 8628's device authorisation grant. */
export interface DeviceLogin {
	/** `kdc_…`: the device's secret, which it polls with. Never show it. */
	readonly deviceCode: string;
	/** `ABCD-EFGH`: the code the person checks in the browser. */
	readonly userCode: string;
	/** The console's page where a signed-in person approves it. */
	readonly verificationUrl: string;
	/** The same page with the code filled in. */
	readonly verificationUrlComplete: string;
	/** Poll no more often than this. */
	readonly intervalSeconds: number;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

/** A device waiting for a person to approve it, as the approval page shows it. */
export interface DeviceLoginRequest {
	readonly userCode: string;
	readonly clientName: string;
	/** It asks for a personal access token, not an API key in one account. */
	readonly personal?: boolean;
	/** `pending`: no one has approved it yet. `approved`: the poll that sees it first gets the key; later polls are `expired`. `denied`: the person refused it. `expired`: too late, or already collected. */
	readonly state: DeviceLoginState;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

/** With `approved`, the new key (`issued`) or, for a sign-in that asked for one, personal access token (`token`), and its secret, shown this once. */
export interface DeviceLoginResult {
	/** `pending`: no one has approved it yet. `approved`: the poll that sees it first gets the key; later polls are `expired`. `denied`: the person refused it. `expired`: too late, or already collected. */
	readonly state: DeviceLoginState;
	readonly issued?: IssuedApiKey;
	readonly token?: IssuedPersonalToken;
}

/** `pending`: no one has approved it yet. `approved`: the poll that sees it first gets the key; later polls are `expired`. `denied`: the person refused it. `expired`: too late, or already collected. */
export type DeviceLoginState = "pending" | "approved" | "denied" | "expired";

/** One request or connection a sandbox made through its host's egress proxy. Never a value. */
export interface EgressEntry {
	/** The entry's ID. */
	readonly id: string;
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** `CONNECT` for a tunnel the proxy didn't look inside. */
	readonly method: string;
	readonly host: string;
	readonly port: number;
	/** The path, when the proxy saw it (plain HTTP or inspected HTTPS); never the query. */
	readonly path?: string;
	readonly decision: "allowed" | "denied";
	/** Why it was denied, or what failed, in words. */
	readonly reason?: string;
	/** The rule that decided it, such as `deny DELETE api.github.com /repos/*`. */
	readonly rule?: string;
	/** A refusal's `X-Kantel-Proxy-Error` code, such as `placeholder-unbound`. */
	readonly code?: string;
	/** The protected variable whose placeholder was refused, by name. An older host names it in `reason` alone. */
	readonly variable?: string;
	/** True where it was denied only because no rule allows its host, so one that does would let it through. An older host says so in `reason` alone. */
	readonly noRule?: boolean;
	/** The protected variables whose values the proxy put in, by name. */
	readonly swapped: readonly string[];
	/** Whether the proxy looked inside the HTTPS. */
	readonly inspected: boolean;
	/** The answer's status, when the proxy saw one. */
	readonly status?: number;
	readonly bytesUp: number;
	readonly bytesDown: number;
}

/** An egress rule on top of the account's proxy settings: let a sandbox reach a host, or refuse it. Deny wins. A grant naming methods or paths makes the proxy look inside that host's HTTPS, as a protected variable's host does. */
export interface EgressGrant {
	/** The grant's ID, such as `grt_4kq9x2mt`. */
	readonly id: string;
	readonly action: "allow" | "deny";
	/** The host: `api.github.com`, or `*.example.com` for its subdomains (not `example.com` itself). */
	readonly host: string;
	/** Only these methods. Absent or empty: every method. */
	readonly methods?: readonly string[];
	/** Path patterns, `*` one segment and `**` the rest, such as `/repos/lleverage-ai/*`. Absent or empty: every path. */
	readonly paths?: readonly string[];
}

export interface EgressGrantInput {
	/** Keep a grant's ID; absent, a new one is made. */
	readonly id?: string;
	readonly action: "allow" | "deny";
	/** The host: `api.github.com`, or `*.example.com` for its subdomains (not `example.com` itself). */
	readonly host: string;
	/** Only these methods. Absent or empty: every method. */
	readonly methods?: readonly string[];
	/** Path patterns, `*` one segment and `**` the rest, such as `/repos/lleverage-ai/*`. Absent or empty: every path. */
	readonly paths?: readonly string[];
}

/** A page of an account's egress log, newest first. */
export interface EgressLog {
	readonly items: readonly EgressLogEntry[];
	/** Present when more may follow. With a filter a page can have few items, or none, and still have one: it looks through a bounded number of entries. */
	readonly nextCursor?: string;
	/** Pass it back as `follow` for only what has arrived since. Absent from an answer to `follow`: too much arrived to say, or where it had got to is gone, so read the newest page again. */
	readonly followCursor?: string;
}

/** One entry of an account's egress log, with the sandbox it came from. */
export interface EgressLogEntry {
	/** The entry's ID. */
	readonly id: string;
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** `CONNECT` for a tunnel the proxy didn't look inside. */
	readonly method: string;
	readonly host: string;
	readonly port: number;
	/** The path, when the proxy saw it (plain HTTP or inspected HTTPS); never the query. */
	readonly path?: string;
	readonly decision: "allowed" | "denied";
	/** Why it was denied, or what failed, in words. */
	readonly reason?: string;
	/** The rule that decided it, such as `deny DELETE api.github.com /repos/*`. */
	readonly rule?: string;
	/** A refusal's `X-Kantel-Proxy-Error` code, such as `placeholder-unbound`. */
	readonly code?: string;
	/** The protected variable whose placeholder was refused, by name. An older host names it in `reason` alone. */
	readonly variable?: string;
	/** True where it was denied only because no rule allows its host, so one that does would let it through. An older host says so in `reason` alone. */
	readonly noRule?: boolean;
	/** The protected variables whose values the proxy put in, by name. */
	readonly swapped: readonly string[];
	/** Whether the proxy looked inside the HTTPS. */
	readonly inspected: boolean;
	/** The answer's status, when the proxy saw one. */
	readonly status?: number;
	readonly bytesUp: number;
	readonly bytesDown: number;
	readonly sandboxId: string;
	readonly sandboxName: string;
}

export interface EmbedBrowserBody {
	/** `live`: the open browser as it is now, watch-only. `replay`: its recording. */
	readonly mode: "live" | "replay";
	/** How long the link lasts. Default 15. */
	readonly minutes?: number;
}

/** What a sandbox starts with: variables, secret files, repositories, egress grants and an optional host-side Git signing key. A change reaches sandboxes made after it, except a protected variable's value, bindings, grants and the Git signing key, which reach running ones within seconds. */
export interface Environment {
	/** The environment's ID, such as `env_4kq9x2mt`. */
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	readonly variables: readonly EnvironmentVariable[];
	readonly files: readonly EnvironmentFile[];
	readonly repos: readonly EnvironmentRepo[];
	readonly grants: readonly EgressGrant[];
	/** Host-side Git commit and tag signing key attached to an environment. The private key stays sealed in Kantel and in host memory only; sandboxes never see it. */
	readonly gitSigning?: EnvironmentGitSigning;
	/** How many sandboxes were made from it and still exist. */
	readonly sandboxCount: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
}

/** A secret file every new sandbox starts with. Its contents are write-only, and kept encrypted. */
export interface EnvironmentFile {
	/** Absolute, such as `/home/user/.npmrc`. */
	readonly path: string;
	/** Its permissions, such as 384 (0o600). */
	readonly mode: number;
	readonly sizeBytes: number;
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
}

export interface EnvironmentFileQuery {
	readonly path: string;
}

/** Host-side Git commit and tag signing key attached to an environment. The private key stays sealed in Kantel and in host memory only; sandboxes never see it. */
export interface EnvironmentGitSigning {
	/** OpenPGP (`gpg`) or OpenSSH (`ssh`, SSHSIG with the `git` namespace). */
	readonly format: GitSigningFormat;
	/** Short identifier for the key: the 16-character OpenPGP key ID, or the SSH key's SHA-256 fingerprint prefix. */
	readonly keyId: string;
	/** Full key fingerprint: 40-character uppercase OpenPGP fingerprint, or `SHA256:...` for SSH. */
	readonly fingerprint: string;
	/** Public key material: ASCII-armored OpenPGP public key, or OpenSSH `authorized_keys` line. */
	readonly publicKey: string;
	/** Lower-case committer/tagger email addresses this key may sign for. */
	readonly allowedEmails: readonly string[];
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
}

export interface EnvironmentList {
	readonly items: readonly Environment[];
}

/** A repository every new sandbox starts with, cloned through the egress proxy once it is running. */
export interface EnvironmentRepo {
	/** HTTPS with no credentials in it, such as `https://github.com/lleverage-ai/kantel`. */
	readonly url: string;
	/** Where it is cloned; default `~/<name>`. */
	readonly path?: string;
	/** A branch or tag; default the repository's default branch. */
	readonly ref?: string;
}

export interface EnvironmentVariable {
	readonly name: string;
	/** A protected variable is a `kph_` placeholder in the sandbox, its own per sandbox, which the host's egress proxy swaps for the value on requests to its bindings: the value never enters the sandbox. */
	readonly protected: boolean;
	/** A plain variable's value. Never answered for a protected one. */
	readonly value?: string;
	/** A protected variable's destinations, at least one. Empty for a plain one. */
	readonly bindings: readonly DestinationBinding[];
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
}

/** Something that happened in an account: what webhooks deliver and the history shows. */
export interface Event {
	/** The event's ID, such as `evt_8x7w6v`: a webhook's delivery ID, so deduplicate on it. */
	readonly id: string;
	/** `sandbox.created`: made, before it runs. `sandbox.running`: it runs commands now, after a create, resume, fork or recovery. `sandbox.stopped`, `sandbox.paused`: it stopped (by a call, its auto-stop or its idle stop), or paused. `sandbox.error`: it entered `error`. `sandbox.degraded`, `sandbox.recovered`: its host lost and regained it; `sandbox.degraded` also when its environment's secret file or repository couldn't be set up (its reason says which), which leaves it running, and when its guest agent stops answering (its `health` `unresponsive`), with `sandbox.recovered` once it answers again. `sandbox.environments_changed`: an environment was attached to it or detached from it (`data.attached` or `data.detached`, and `data.environmentIds`, in order). `sandbox.git_signed`, `sandbox.git_sign_refused`: the host signed or refused a Git commit/tag object for the sandbox (`data.format`, `data.keyId`, `data.fingerprint`, `data.objectType`, `data.committer`, `data.object`, `data.reason`, and `data.occurredAt`, when it did). `sandbox.oom_kill`: a microVM ran out of memory and its kernel killed processes (`data.oomKills` of them since its last reading); it keeps running. `sandbox.upgraded`: an isolate became a microVM with the same ID (`upgradeSandbox`, or its `autoUpgrade`): `data.from` and `data.to` the types, `data.previousState`, `data.path` (`host` when its own host made the microVM, `control-plane` when its files were moved to another host), `data.files`, `data.bytes` and `data.durationMs`. `sandbox.lost`: its host stayed disconnected past the deployment's deadline, so it moved to `lost` (`data.previousState`, and `data.reason`); it can only be deleted now. `sandbox.recreated`: its host was lost, and it was made again on another host in its pool (its `onHostLost` `recreate`), from the saved snapshot `snapshotId` names (`data.previousState`, the state it was lost in). `sandbox.deleted`: erased. `snapshot.saved`, `snapshot.deleted`: a saved snapshot was made or deleted. */
	readonly type: EventType;
	readonly accountId: string;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	readonly sandboxId?: string;
	readonly snapshotId?: string;
	readonly data: EventData;
}

export interface EventData {
	readonly name?: string;
	/** `starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. `moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then started there; commands and file calls wait for it as they do for a start, except while a running sandbox's first copy is made (`copying`), when it still runs them. `stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like `stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. `deleting`, `deleted`: erased for good, with its snapshots. */
	readonly state?: SandboxState;
	/** `starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. `moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then started there; commands and file calls wait for it as they do for a start, except while a running sandbox's first copy is made (`copying`), when it still runs them. `stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like `stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. `deleting`, `deleted`: erased for good, with its snapshots. */
	readonly previousState?: SandboxState;
	readonly reason?: string;
	/** Why a sandbox couldn't be placed on a host. `no_host`: no host it may use is connected. `no_host_for_type`: none runs its type. `no_host_with_labels`: none has every label in `hostLabels`. `no_host_offers_size`: none offers its size or can make its resources. `no_host_enforces_egress`: none that could take it enforces egress grants or protected variables. `no_host_for_template`: none that could take it runs templates, or builds the template's custom image. `insufficient_capacity`: hosts match but none has the memory or disk free now; retry later. `host_unavailable`: the host its disk or snapshot is on can't take it now (offline, draining or not one it may use, or gone during the boot). `account_limit`: the account runs as many sandboxes as it may. */
	readonly placementReason?: PlacementReason;
	readonly actor?: CreatedBy;
	/** `sandbox.oom_kill`: how many processes its kernel killed for memory since its last reading. */
	readonly oomKills?: number;
	/** How its machine's latest start (a create, fork, start or resume) took its time, phase by phase, as its host measured it: a slow disk phase is a full copy of its disk, a slow boot or agent phase a busy host. microVMs only, and only from a host that reports it. */
	readonly startup?: SandboxStartup;
	/** `sandbox.environments_changed`: the environment attached. */
	readonly attached?: string;
	/** `sandbox.environments_changed`: the environment detached. */
	readonly detached?: string;
	/** `sandbox.environments_changed`: the sandbox's environments now, in order. */
	readonly environmentIds?: readonly string[];
	/** `isolate`: a V8 isolate running just-bash, a bash written in TypeScript, over files kept in `/workspace`. Starts in milliseconds and costs almost nothing. It has curl, jq, grep, rg, sed, awk and the usual text tools, and `node` (JavaScript and TypeScript, no npm packages) and `python` (Pyodide: the standard library and numpy, no pip install) where its `capabilities` say so (`javascript`, `python`), but no git, package manager or other program of its own, no Docker, desktop, ports or SSH. It can be upgraded to a microVM in place. `microvm`: a Firecracker microVM with a full Linux, root, Docker and `/dev/kvm` inside, a desktop, a browser and SSH. */
	readonly from?: SandboxType;
	/** `isolate`: a V8 isolate running just-bash, a bash written in TypeScript, over files kept in `/workspace`. Starts in milliseconds and costs almost nothing. It has curl, jq, grep, rg, sed, awk and the usual text tools, and `node` (JavaScript and TypeScript, no npm packages) and `python` (Pyodide: the standard library and numpy, no pip install) where its `capabilities` say so (`javascript`, `python`), but no git, package manager or other program of its own, no Docker, desktop, ports or SSH. It can be upgraded to a microVM in place. `microvm`: a Firecracker microVM with a full Linux, root, Docker and `/dev/kvm` inside, a desktop, a browser and SSH. */
	readonly to?: SandboxType;
	/** `sandbox.upgraded`: `host` when the isolate's own host made the microVM and moved its files, `control-plane` when the microVM went on another host and Kantel moved them. */
	readonly path?: "host" | "control-plane";
	/** `sandbox.upgraded`: the files, links and directories moved. */
	readonly files?: number;
	/** `sandbox.upgraded`: the files' bytes. */
	readonly bytes?: number;
	/** `sandbox.upgraded`: how long the upgrade took. */
	readonly durationMs?: number;
	/** `sandbox.git_signed` / `sandbox.git_sign_refused`: when the host signed or refused, by its own clock, in milliseconds since the epoch. `createdAt` is when Kantel heard of it, which is later where the host was cut off. */
	readonly occurredAt?: number;
	/** OpenPGP (`gpg`) or OpenSSH (`ssh`, SSHSIG with the `git` namespace). */
	readonly format?: GitSigningFormat;
	/** `sandbox.git_signed` / `sandbox.git_sign_refused`: the signing key ID. */
	readonly keyId?: string;
	/** `sandbox.git_signed` / `sandbox.git_sign_refused`: the signing key fingerprint. */
	readonly fingerprint?: string;
	/** `sandbox.git_signed` / `sandbox.git_sign_refused`: the Git object kind. */
	readonly objectType?: "commit" | "tag" | "unknown";
	/** `sandbox.git_signed` / `sandbox.git_sign_refused`: the committer or tagger email. */
	readonly committer?: string;
	/** `sandbox.git_signed` / `sandbox.git_sign_refused`: the commit tree or tag target object hash. */
	readonly object?: string;
}

export interface EventPage {
	readonly items: readonly Event[];
	/** Present when more items follow. */
	readonly nextCursor?: string;
}

/** `sandbox.created`: made, before it runs. `sandbox.running`: it runs commands now, after a create, resume, fork or recovery. `sandbox.stopped`, `sandbox.paused`: it stopped (by a call, its auto-stop or its idle stop), or paused. `sandbox.error`: it entered `error`. `sandbox.degraded`, `sandbox.recovered`: its host lost and regained it; `sandbox.degraded` also when its environment's secret file or repository couldn't be set up (its reason says which), which leaves it running, and when its guest agent stops answering (its `health` `unresponsive`), with `sandbox.recovered` once it answers again. `sandbox.environments_changed`: an environment was attached to it or detached from it (`data.attached` or `data.detached`, and `data.environmentIds`, in order). `sandbox.git_signed`, `sandbox.git_sign_refused`: the host signed or refused a Git commit/tag object for the sandbox (`data.format`, `data.keyId`, `data.fingerprint`, `data.objectType`, `data.committer`, `data.object`, `data.reason`, and `data.occurredAt`, when it did). `sandbox.oom_kill`: a microVM ran out of memory and its kernel killed processes (`data.oomKills` of them since its last reading); it keeps running. `sandbox.upgraded`: an isolate became a microVM with the same ID (`upgradeSandbox`, or its `autoUpgrade`): `data.from` and `data.to` the types, `data.previousState`, `data.path` (`host` when its own host made the microVM, `control-plane` when its files were moved to another host), `data.files`, `data.bytes` and `data.durationMs`. `sandbox.lost`: its host stayed disconnected past the deployment's deadline, so it moved to `lost` (`data.previousState`, and `data.reason`); it can only be deleted now. `sandbox.recreated`: its host was lost, and it was made again on another host in its pool (its `onHostLost` `recreate`), from the saved snapshot `snapshotId` names (`data.previousState`, the state it was lost in). `sandbox.deleted`: erased. `snapshot.saved`, `snapshot.deleted`: a saved snapshot was made or deleted. */
export type EventType =
	| "sandbox.created"
	| "sandbox.running"
	| "sandbox.stopped"
	| "sandbox.paused"
	| "sandbox.error"
	| "sandbox.degraded"
	| "sandbox.recovered"
	| "sandbox.environments_changed"
	| "sandbox.git_signed"
	| "sandbox.git_sign_refused"
	| "sandbox.oom_kill"
	| "sandbox.upgraded"
	| "sandbox.lost"
	| "sandbox.recreated"
	| "sandbox.deleted"
	| "snapshot.saved"
	| "snapshot.deleted";

export interface ExposedPort {
	readonly port: number;
	/** Its HTTPS URL. Unless `public`, the answer to exposing it carries a token anyone holding it may use, shown only then (Kantel keeps its hash); listed, the URL has none. Exposing the port again gives a new token and ends the old. Access through it ends when the key or sign-in that exposed it loses access to the sandbox. */
	readonly url: string;
	readonly public: boolean;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
}

export interface ExposedPortList {
	readonly items: readonly ExposedPort[];
}

export interface ExposePortBody {
	readonly port: number;
	/** Anyone with the URL may open it, with no token. Default false. */
	readonly public?: boolean;
}

export interface ExtractArchiveQuery {
	/** The directory to extract into, made if missing: absolute, or relative to a microVM's `/home/user`. Not in or over a mount. */
	readonly path: string;
}

export interface ExtractedArchive {
	/** The absolute directory it was extracted into. */
	readonly path: string;
	/** Files written. */
	readonly files: number;
	/** Directories made. */
	readonly directories: number;
	/** Symbolic links made. */
	readonly symlinks: number;
	/** Bytes of the files written. */
	readonly bytes: number;
}

export interface FetchHostSnapshotBody {
	/** The saved snapshot's ID. */
	readonly snapshotId: string;
}

export interface FetchHostStickyDiskBody {
	/** The sticky disk's ID. */
	readonly stickyDiskId: string;
	/** The version to fetch: one a host in the same pool holds. */
	readonly version: string;
}

/** A file of at most 1 MiB, or a part of at most 1 MiB of a larger one, read with `offset` and `length`. */
export interface FileContent {
	readonly path: string;
	readonly encoding: FileEncoding;
	/** The file, or with `offset` or `length`, the part read. */
	readonly content: string;
	/** The whole file's size in bytes. */
	readonly size: number;
	/** With `offset` or `length`: the byte `content` starts at. At `size`, it's empty. */
	readonly offset?: number;
}

export type FileEncoding = "utf8" | "base64";

export interface FileEntry {
	readonly name: string;
	readonly path: string;
	readonly kind: "file" | "directory" | "symlink";
	readonly size: number;
	/** Epoch milliseconds, UTC. */
	readonly modifiedAt?: number;
}

export interface FileList {
	readonly path: string;
	readonly items: readonly FileEntry[];
	/** Present when more items follow. */
	readonly nextCursor?: string;
}

/** A part written. Nothing is at `path` until the upload is completed. */
export interface FilePart {
	/** The file's absolute path. */
	readonly path: string;
	readonly upload: string;
	readonly offset: number;
	/** The bytes of this part written. */
	readonly size: number;
}

export interface FilePartsQuery {
	/** The file's path: absolute, or relative to a microVM's `/home/user`. Not in or over a mount. */
	readonly path: string;
	/** Your name for this upload, 8 to 64 letters, digits, `-` or `_`, such as a UUID: the same on each of its parts and its completion. A new one for each upload. */
	readonly upload: string;
}

export interface FilePathQuery {
	/** An absolute path, or one relative to a microVM's `/home/user` or an isolate's `/workspace`. */
	readonly path: string;
}

/** A short-lived URL for one file of one sandbox, streamed to or from the sandbox's host, so a file of any size moves without base64. */
export interface FileUrl {
	/** The signed URL. Send the request straight to it, with no `Authorization` header. Treat it as a secret until it expires. */
	readonly url: string;
	/** `GET` downloads the file. `PUT` uploads the request's raw body as the file. */
	readonly method: "GET" | "PUT";
	/** The absolute path the URL is bound to. */
	readonly path: string;
	/** The `mode` an upload was asked for with, such as `0755`. Absent from a Kantel from before it took one, whose upload would be `0644`. */
	readonly mode?: string;
	/** True where an upload was asked for with `ifAbsent`. Absent from a Kantel from before it took that, whose upload would replace what is there. */
	readonly ifAbsent?: boolean;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

export interface FileUrlBody {
	/** An absolute path, or one relative to a microVM's `/home/user` or an isolate's `/workspace`. */
	readonly path: string;
	/** How long the URL may be used: default 900 (15 minutes), at most 3600. */
	readonly ttlSeconds?: number;
}

export interface FinishGithubAppBody {
	/** The `code` GitHub sent the browser back with. */
	readonly code: string;
	/** The `state` it sent back with it. */
	readonly state: string;
}

export interface FollowCommandQuery {
	/** Answer with stdout from this byte, as soon as there is more of it. Absent, stdout isn't answered. */
	readonly stdoutOffset?: number;
	/** The same, for stderr. */
	readonly stderrOffset?: number;
	/** Wait for the command's end, however much it writes: its output from the offsets comes with that alone. A gateway from before it answers as soon as there is more output. */
	readonly outputAtEnd?: boolean;
	/** Hold the answer at most this many milliseconds: default 20000, at most 25000. 0 answers with what there is now. */
	readonly waitMs?: number;
}

export interface ForkedSandboxes {
	readonly items: readonly Sandbox[];
}

export interface ForkSandboxBody {
	readonly name?: string;
	/** Fork from this snapshot of the sandbox. Default: its newest, or its live state. */
	readonly snapshotId?: string;
	/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
	readonly size?: SandboxSizeName;
	/** How many copies; default 1. */
	readonly count?: number;
	/** `private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member of its organisation may. A personal account's sandboxes are always `private`. */
	readonly visibility?: SandboxVisibility;
	readonly labels?: {
		readonly [key: string]: string;
	};
	readonly wait?: boolean;
}

export interface GithubAppForm {
	/** GitHub's page to post the form to, from the person's browser. */
	readonly url: string;
	/** The form's one field, `manifest`: the App to make, as JSON. */
	readonly manifest: string;
}

export interface GithubRunnerGroup {
	readonly id: number;
	readonly name: string;
	/** Whether public repositories may use it. */
	readonly publicRepositories: boolean;
}

export interface GithubRunnerJob {
	/** GitHub's ID for the job. */
	readonly id: string;
	readonly runId: number;
	readonly repository: string;
	readonly name: string;
	readonly labels: readonly string[];
	/** The pool whose label it matched. */
	readonly pool?: string;
	/** `queued` until a runner takes it, `in_progress` while one runs it, then `completed`. `ignored`: no pool's label matches it, or its repository isn't one the integration, or the pool its label picks, runs jobs for. */
	readonly state: "queued" | "in_progress" | "completed" | "ignored";
	readonly conclusion?: string;
	/** The runner's sandbox that took it. */
	readonly sandboxId?: string;
	/** Epoch milliseconds, UTC. */
	readonly queuedAt: number;
	/** Epoch milliseconds, UTC. */
	readonly startedAt?: number;
	/** Epoch milliseconds, UTC. */
	readonly completedAt?: number;
	/** Why it is ignored, or why it still waits. */
	readonly reason?: string;
}

export interface GithubRunnerJobList {
	/** Every waiting and running job, plus the newest 20 ended jobs, newest first. */
	readonly items: readonly GithubRunnerJob[];
}

/** Runners of one shape in a pool, picked by a `runs-on` label: made only on the pool's hosts, with sticky disks of the pool. An integration's labels are unique across its pools. */
export interface GithubRunnerKind {
	/** The GitHub runner integration whose App registers its runners, such as `ghr_3m4n5b`. */
	readonly integration: string;
	/** The `runs-on` label that picks this pool, such as `kantel-8vcpu`. Lower case. */
	readonly label: string;
	/** The template each runner's microVM is made from, an ID or name in the account. Its image must have the GitHub Actions runner at `runnerCommand`'s path. */
	readonly template: string;
	/** A microVM's shape, held to what a create takes (`SandboxShapeInput`): memory in its steps and per-vCPU range. */
	readonly resources: GithubRunnerResources;
	/** Of the pool's hosts, run only on those with each of these labels. */
	readonly hostLabels?: {
		readonly [key: string]: string;
	};
	/** Environments each runner starts with, IDs or names in the account, such as one holding a cache token. */
	readonly environments?: readonly string[];
	/** The most runners the pool has at once, starting or running. Default 20. */
	readonly maxRunners?: number;
	/** How long a runner may live, start to finish, before it is deleted whatever it is doing. Default 360. */
	readonly timeoutMinutes?: number;
	/** Sticky disks each runner gets a copy of (`KANTEL_STICKY_DISKS`). */
	readonly stickyDisks?: readonly GithubRunnerStickyDisk[];
	/** The shell command that starts the runner, run as the sandbox's default user (`user`, not root) with the just-in-time configuration in `KANTEL_RUNNER_JITCONFIG` and the egress proxy's variables. Default `sudo -n --preserve-env=HTTP_PROXY,HTTPS_PROXY,NO_PROXY,http_proxy,https_proxy,no_proxy,NODE_USE_ENV_PROXY runuser -u runner -- /home/runner/actions-runner/run.sh --jitconfig "$KANTEL_RUNNER_JITCONFIG"`. */
	readonly runnerCommand?: string;
	/** Only jobs of these repositories (`owner/name`) get this pool's runners; a job of any other that asks for its label is `ignored`. Absent: any the integration serves. It keeps one repository's jobs off another's runners only with `scope: repository`: a runner registered on the organization may take any job with its labels. */
	readonly repositories?: readonly string[];
}

/** Runners of one shape, picked by a `runs-on` label: a runner kind, as the integration's `pools` read and write it until callers move to the pools' `runners`. A kind written here stays in the pool it is in; a new one goes in the pool its sticky disks are in, else the one pool whose hosts `hostLabels` select, else the account's default pool. */
export interface GithubRunnerPool {
	/** The `runs-on` label that picks this pool, such as `kantel-8vcpu`. Lower case. */
	readonly label: string;
	/** The template each runner's microVM is made from, an ID or name in the account. Its image must have the GitHub Actions runner at `runnerCommand`'s path. */
	readonly template: string;
	/** A microVM's shape, held to what a create takes (`SandboxShapeInput`): memory in its steps and per-vCPU range. */
	readonly resources: GithubRunnerResources;
	/** Run only on hosts with each of these labels, among the hosts of the pool the kind is in. A new kind goes in the pool whose hosts they select. */
	readonly hostLabels?: {
		readonly [key: string]: string;
	};
	/** Environments each runner starts with, IDs or names in the account, such as one holding a cache token. */
	readonly environments?: readonly string[];
	/** The most runners the pool has at once, starting or running. Default 20. */
	readonly maxRunners?: number;
	/** How long a runner may live, start to finish, before it is deleted whatever it is doing. Default 360. */
	readonly timeoutMinutes?: number;
	/** Sticky disks each runner gets a copy of (`KANTEL_STICKY_DISKS`). */
	readonly stickyDisks?: readonly GithubRunnerStickyDisk[];
	/** The shell command that starts the runner, run as the sandbox's default user (`user`, not root) with the just-in-time configuration in `KANTEL_RUNNER_JITCONFIG` and the egress proxy's variables. Default `sudo -n --preserve-env=HTTP_PROXY,HTTPS_PROXY,NO_PROXY,http_proxy,https_proxy,no_proxy,NODE_USE_ENV_PROXY runuser -u runner -- /home/runner/actions-runner/run.sh --jitconfig "$KANTEL_RUNNER_JITCONFIG"`. */
	readonly runnerCommand?: string;
	/** Only jobs of these repositories (`owner/name`) get this pool's runners; a job of any other that asks for its label is `ignored`. Absent: any the integration serves. It keeps one repository's jobs off another's runners only with `scope: repository`: a runner registered on the organization may take any job with its labels. */
	readonly repositories?: readonly string[];
}

export interface GithubRunnerPoolStatus {
	readonly label: string;
	/** The pool whose hosts its runners are made on. */
	readonly poolId?: string;
	/** Jobs waiting for a runner. */
	readonly queued: number;
	/** Runners being made or booting. */
	readonly starting: number;
	/** Runners up and waiting for GitHub to give them a job. */
	readonly idle: number;
	/** Runners running a job. */
	readonly busy: number;
	/** Epoch milliseconds, UTC. */
	readonly waitingSince?: number;
	/** Why the oldest queued job has no runner yet, when it has waited. */
	readonly waitingFor?: string;
}

/** A microVM's shape, held to what a create takes (`SandboxShapeInput`): memory in its steps and per-vCPU range. */
export interface GithubRunnerResources {
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb?: number;
}

/** A GitHub App whose `workflow_job` webhooks Kantel answers with ephemeral runners: one microVM per job, made from a pool's template on the account's hosts, given a just-in-time runner configuration, and deleted once the job ends. Jobs that find no room wait in a queue until there is. */
export interface GithubRunners {
	/** The runner integration's ID, such as `ghr_3m4n5b`. */
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	/** The GitHub App's ID. */
	readonly appId: number;
	/** The GitHub organization (or user) the App is installed on, such as `octo-org`. */
	readonly owner: string;
	/** Where runners are registered: on the GitHub organization (in `runnerGroupId`'s group), or on each job's repository. */
	readonly scope: "organization" | "repository";
	/** The organization's runner group the runners join. */
	readonly runnerGroupId?: number;
	/** Only jobs of these repositories (`owner/name`) get runners. Absent: any the App is installed on. */
	readonly repositories?: readonly string[];
	readonly pools: readonly GithubRunnerPool[];
	readonly enabled: boolean;
	/** Where the GitHub App sends its webhooks: subscribe it to `workflow_job`, with the webhook secret this answered. */
	readonly webhookUrl: string;
	/** The App's installation, as the first webhook from it named it. */
	readonly installationId?: number;
	/** When a webhook with the right signature last came, to the minute. */
	readonly lastWebhookAt?: number;
	/** The last failure talking to GitHub or making a runner. */
	readonly lastError?: GithubRunnersError;
	/** Each pool's queue and runners, on a get or when `status=true`. */
	readonly status?: readonly GithubRunnerPoolStatus[];
	/** Every waiting and running job, plus the newest 20 ended jobs, newest first; present when `jobs=true`. */
	readonly jobs?: readonly GithubRunnerJob[];
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
}

export interface GithubRunnersCheck {
	/** What keeps jobs from getting runners as GitHub has it, each a sentence. Empty: nothing found. */
	readonly problems: readonly string[];
	/** The one of `problems` that a new webhook secret puts right (`rotateGithubRunnersSecret`). */
	readonly secretProblem?: string;
	/** Where to install the App: it isn't on `owner` yet, so nothing runs. */
	readonly installUrl?: string;
	/** The organization's runner groups, once the App is installed there. */
	readonly runnerGroups?: readonly GithubRunnerGroup[];
}

/** The last failure talking to GitHub or making a runner. */
export interface GithubRunnersError {
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	readonly message: string;
}

export interface GithubRunnersList {
	readonly items: readonly GithubRunners[];
}

/** When a runner's copy becomes the disk's next version: after a job that succeeded on that runner, on a run GitHub says is a scheduled run of one of `branches` in the job's own repository. Push and manual runs don't commit for now: GitHub gives a tag's run the tag's name as its branch, and says nothing that tells them apart. Pull requests never commit. */
export interface GithubRunnerStickyCommit {
	/** Branches whose successful scheduled jobs commit the runner's copy: the repository's default branch, such as `main`. */
	readonly branches: readonly string[];
	/** A shell command run as root in the runner before its copy is committed, such as one that prunes the cache and stops Docker. A commit is skipped when it fails. */
	readonly beforeCommit?: string;
}

export interface GithubRunnerStickyDisk {
	/** A sticky disk of the account, by ID or name. */
	readonly disk: string;
	/** Where each runner mounts it. */
	readonly path: string;
	/** When a runner's copy becomes the disk's next version: after a job that succeeded on that runner, on a run GitHub says is a scheduled run of one of `branches` in the job's own repository. Push and manual runs don't commit for now: GitHub gives a tag's run the tag's name as its branch, and says nothing that tells them apart. Pull requests never commit. */
	readonly commit?: GithubRunnerStickyCommit;
}

export interface GithubRunnersWithSecret {
	/** A GitHub App whose `workflow_job` webhooks Kantel answers with ephemeral runners: one microVM per job, made from a pool's template on the account's hosts, given a just-in-time runner configuration, and deleted once the job ends. Jobs that find no room wait in a queue until there is. */
	readonly githubRunners: GithubRunners;
	/** The secret to give the GitHub App's webhook. Shown once. */
	readonly webhookSecret: string;
}

/** OpenPGP (`gpg`) or OpenSSH (`ssh`, SSHSIG with the `git` namespace). */
export type GitSigningFormat = "gpg" | "ssh";

export interface GrantKeys {
	/** The key that signs grants now. */
	readonly current: {
		/** The key's ID, which each grant it signs names as `kid`. */
		readonly id: string;
		/** The Ed25519 public key, its 32 raw bytes in base64url. */
		readonly publicKey: string;
		/** When it was made, on first use or by a rotation: epoch milliseconds, UTC. */
		readonly since: number;
	};
	/** The key a rotation made, which hosts already accept and which signs from `from`, 3 minutes after the rotation, once every connected host has it. Absent between rotations. */
	readonly next?: {
		/** The key's ID, which each grant it signs names as `kid`. */
		readonly id: string;
		/** The Ed25519 public key, its 32 raw bytes in base64url. */
		readonly publicKey: string;
		/** When it begins signing: epoch milliseconds, UTC. */
		readonly from: number;
	};
	/** Keys rotated out that hosts still accept, oldest first. */
	readonly retired: readonly {
		/** The key's ID, which each grant it signs names as `kid`. */
		readonly id: string;
		/** The Ed25519 public key, its 32 raw bytes in base64url. */
		readonly publicKey: string;
		/** When hosts stop accepting grants it signed, a grant's lifetime and a minute after the next key began signing: epoch milliseconds, UTC. */
		readonly until: number;
	}[];
}

export interface GuestAgent {
	readonly version: string;
	/** Kantel put its guest agent into the image at boot (any Linux image), rather than the image shipping it. */
	readonly injected: boolean;
}

/** What a microVM's image has, as its guest agent found it when it last started: its OS, and whether it has a desktop, a browser (and `browserSurface`, the browser alone on a display of its own) and Docker. */
export interface GuestCapabilities {
	/** Epoch milliseconds, UTC. */
	readonly reportedAt: number;
	readonly agent: GuestAgent;
	readonly os: GuestOs;
	/** The machine, as `uname -m` says it: `x86_64` or `aarch64`. */
	readonly arch: string;
	/** The image's C library; `none` for a static userland such as busybox's. */
	readonly libc: "glibc" | "musl" | "none";
	/** The shell a `command` runs in, such as `/bin/bash`; absent: `argv` only. */
	readonly shell?: string;
	/** PID 1: the image's systemd, or Kantel's own init when the image has none. */
	readonly init: "systemd" | "kantel";
	/** One thing a microVM's image has or lacks. */
	readonly desktop: GuestFeature;
	/** One thing a microVM's image has or lacks. */
	readonly browser: GuestFeature;
	/** One thing a microVM's image has or lacks. */
	readonly browserSurface?: GuestFeature;
	readonly docker: GuestDocker;
}

export interface GuestDocker {
	readonly available: boolean;
	/** What the guest agent found, such as `Xtigervnc, Openbox, Selkies`. */
	readonly detail?: string;
	/** Why it isn't available, in words, such as `No desktop in this image`. */
	readonly reason?: string;
	/** `/dev/kvm` opens inside, so containers and VMs in it can nest. */
	readonly kvm: boolean;
}

/** One thing a microVM's image has or lacks. */
export interface GuestFeature {
	readonly available: boolean;
	/** What the guest agent found, such as `Xtigervnc, Openbox, Selkies`. */
	readonly detail?: string;
	/** Why it isn't available, in words, such as `No desktop in this image`. */
	readonly reason?: string;
}

/** A microVM's newest memory figures from inside its guest, as of `at`: each absent where its guest's agent doesn't send it (an image from before them) or its kernel has none. */
export interface GuestMemory {
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** How many processes its kernel has killed for memory since it booted (its `oom_kill`). It grows until the VM boots again: a stop and start, or a recovery. */
	readonly oomKills?: number;
	/** The share of the last 10 seconds in which at least one of its tasks was stalled waiting for memory (its kernel's memory pressure, `some` avg10). */
	readonly pressureSome?: number;
	/** The share of the last 10 seconds in which every task that wanted to run was stalled waiting for memory (`full` avg10). Near 1, the machine does little but reclaim memory and stops answering. */
	readonly pressureFull?: number;
}

export interface GuestOs {
	/** `/etc/os-release`'s `ID`, such as `debian`, `alpine` or `ubuntu`. */
	readonly id: string;
	/** Its pretty name, such as `Debian GNU/Linux 13 (trixie)`. */
	readonly name: string;
	/** `VERSION_ID`, such as `13` or `3.22.2`. */
	readonly version?: string;
}

/** A machine that runs sandboxes. It dials out to the control plane; it takes no inbound ports. */
export interface Host {
	/** The host's ID, such as `host_6t5r4e`. */
	readonly id: string;
	readonly name: string;
	/** `online`: connected and taking sandboxes. `unreachable`: its connection dropped; its sandboxes can't be reached until it is back. `draining`: connected, but takes no new sandboxes. `revoked`: its credential is revoked. */
	readonly state: HostState;
	/** Its host agent's version. */
	readonly version?: string;
	/** The version hosts should run: the deployment's `KANTEL_HOST_VERSION` when it sets one, otherwise Kantel's latest release. Absent when neither is known. */
	readonly latestVersion?: string;
	/** True when it runs an older version than `latestVersion` (any other, when the deployment sets `KANTEL_HOST_VERSION`), so it can be updated. Absent otherwise. */
	readonly updateAvailable?: boolean;
	/** An update asked for in the last 10 minutes that the host hasn't connected on yet. Absent once it has, once it says it failed (`updateFailed`), or after 10 minutes, when it didn't take. */
	readonly updating?: HostUpdate;
	/** How its last update failed. Absent when none has since its host agent started, while another is under way, and from a host agent from before it said. */
	readonly updateFailed?: HostUpdateFailure;
	readonly os?: string;
	readonly arch?: "x86_64" | "aarch64";
	/** The sandbox types it runs. */
	readonly tiers: readonly SandboxType[];
	readonly kvm: boolean;
	readonly nestedVirtualisation: boolean;
	/** Its CPU as a microVM sees it: vendor, family, model and a hash of the CPUID features it offers a guest, such as `AuthenticAMD family 25 model 97, features sha256:0123456789abcdef`. A snapshot's memory restores only onto a host with the same. Absent for a host without microVMs, or one from before it said. */
	readonly cpuFingerprint?: string;
	/** The microVM runtimes it restores snapshots with, one for each host image it has: Firecracker, guest kernel, image, sticky drives and balloon, such as `firecracker=v1.17.0;kernel=6.1.102+0123456789ab;image=host-images-20261103;sticky=4`. A snapshot's memory restores only onto a host with its runtime among these and the same CPU. Absent for a host without microVMs, or one from before it said. */
	readonly runtimeFingerprints?: readonly string[];
	/** Whether each VM the host starts has its Firecracker process run as a user of its own, seeing only that VM's files. `false`: the machine couldn't do that, so they run as the host agent's own user, and only the VM itself keeps a sandbox in. Absent for a host that runs no VMs, or one from before it said. */
	readonly vmsConfined?: boolean;
	/** `true` when the deployment puts no new microVM on this host: it asks a shared host for `vmsConfined: true` first (`KANTEL_REQUIRE_CONFINED_VMS`), and this one says `false` or nothing. MicroVMs already on it run on, start again and fork there, and move off it. Absent otherwise. */
	readonly refusesNewMicrovms?: boolean;
	readonly capacity: HostCapacity;
	readonly allocated: HostAllocated;
	readonly labels: {
		readonly [key: string]: string;
	};
	/** The account the host belongs to, when it was added to one by its people: only that account's sandboxes run on it. Absent for a host the deployment's super-admin joined, which any account's sandboxes may use. */
	readonly accountId?: string;
	/** The pool it is in (`Pool`): one of its account's pools, or of the deployment's for a shared host. Absent only from a host this control plane hasn't seen since pools came in. */
	readonly poolId?: string;
	/** The ID of the join token it joined with (`HostJoinToken`), so whoever made the token can tell the host is theirs. Absent from a host that joined before this was kept. */
	readonly joinTokenId?: string;
	/** Epoch milliseconds, UTC. */
	readonly joinedAt: number;
	/** Epoch milliseconds, UTC. */
	readonly lastSeenAt?: number;
	/** Unix timestamp in ms when the host entered draining state. Absent when not draining. */
	readonly drainedAt?: number;
	/** A host's recent CPU and memory, for sparklines. */
	readonly usage?: UsageSparklines;
	/** What takes the space on a host's disk, as the host measured it last (every few minutes), counting only files on the filesystem that holds the host's files. Each file counts once, in the first of these it is in: bundles, images, templates, sandboxes, snapshots. Memory a stop's snapshot shares with its sandbox counts for the sandbox. Snapshots are split into saved and automatic by Kantel's own records, not by the host. */
	readonly diskUsage?: HostDiskUsage;
	/** A host's memory, in MiB, as it last reported it (every heartbeat). */
	readonly memory?: HostMemory;
	/** How a host reaches the other hosts of its pool over the pool's WireGuard mesh, as it last reported it (every heartbeat). Absent from a host without a mesh (its pool's sync is off, or its host agent is older) and from one that isn't connected. */
	readonly mesh?: HostMesh;
	/** How far the host's last evacuation (`POST /hosts/{hostId}/evacuation`) has got. */
	readonly evacuation?: HostEvacuationProgress;
	/** The most bytes of saved snapshots each account may keep on this host. Each saved snapshot counts at its full size, the files it shares with other snapshots included, so copies that share files count separately. A save past it answers `exhausted`, counting what the account saved on this host; a copy of a snapshot saved on another host is made here only where the account's saves and copies here leave room for it. Absent: no limit. */
	readonly savedSnapshotBytesLimit?: number;
}

export interface HostAllocated {
	readonly sandboxes: number;
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
}

export interface HostCapacity {
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
}

/** What takes the space on a host's disk, as the host measured it last (every few minutes), counting only files on the filesystem that holds the host's files. Each file counts once, in the first of these it is in: bundles, images, templates, sandboxes, snapshots. Memory a stop's snapshot shares with its sandbox counts for the sandbox. Snapshots are split into saved and automatic by Kantel's own records, not by the host. */
export interface HostDiskUsage {
	/** The size of the filesystem that holds the host's files. */
	readonly totalBytes: number;
	/** What is used on it, by anything. */
	readonly usedBytes: number;
	/** Saved snapshots: of the snapshot files counted here, those every account's saved snapshots on the host hold, each file once. */
	readonly savedSnapshotsBytes: number;
	/** The rest of the host's snapshots: automatic ones, and any Kantel has no record of. */
	readonly automaticSnapshotsBytes: number;
	/** Sandboxes' own disks, and their memory while they're stopped. */
	readonly sandboxesBytes: number;
	/** Base images: the guest kernel and root filesystems, and templates' root filesystems. */
	readonly imagesBytes: number;
	/** Template snapshots, which new sandboxes start from. */
	readonly templatesBytes: number;
	/** The cache of bundle images that sandboxes mount. */
	readonly bundlesBytes: number;
	/** The rest of the used space: the operating system, logs and other programs. */
	readonly otherBytes: number;
	/** Epoch milliseconds, UTC. */
	readonly measuredAt: number;
}

/** Moving every sandbox off a draining host, each to another host in its pool, so it can be updated, resized or retired: two at a time, each as a move does by default (keeping its memory where the hosts match, restarting it otherwise). It carries on across a control plane restart. */
export interface HostEvacuation {
	/** The host's ID. */
	readonly hostId: string;
	/** `running`: its sandboxes are being moved off, at most two at a time. `done`: each has moved, or was skipped with its reason. `failed`: it ended with a move that failed, or it couldn't carry on (`reason`). `stopped`: the host was undrained, which ends it; a move under way then finishes. */
	readonly state: HostEvacuationState;
	/** Why it failed or stopped, where that wasn't a sandbox's move (each says its own). */
	readonly reason?: string;
	/** Epoch milliseconds, UTC. */
	readonly startedAt: number;
	/** Epoch milliseconds, UTC. */
	readonly endedAt?: number;
	/** The sandboxes moved to another host. */
	readonly moved: number;
	/** Those still to move, or moving now. */
	readonly remaining: number;
	/** Those that can't move, each with its reason. */
	readonly skipped: number;
	/** Those whose move failed: each is where it was, as it was. */
	readonly failed: number;
	/** Each sandbox that was on the host when it began, or came onto it since, in the order taken. */
	readonly sandboxes: readonly HostEvacuationSandbox[];
}

/** How far the host's last evacuation (`POST /hosts/{hostId}/evacuation`) has got. */
export interface HostEvacuationProgress {
	/** `running`: its sandboxes are being moved off, at most two at a time. `done`: each has moved, or was skipped with its reason. `failed`: it ended with a move that failed, or it couldn't carry on (`reason`). `stopped`: the host was undrained, which ends it; a move under way then finishes. */
	readonly state: HostEvacuationState;
	/** Why it failed or stopped, where that wasn't a sandbox's move (each says its own). */
	readonly reason?: string;
	/** Epoch milliseconds, UTC. */
	readonly startedAt: number;
	/** Epoch milliseconds, UTC. */
	readonly endedAt?: number;
	/** The sandboxes moved to another host. */
	readonly moved: number;
	/** Those still to move, or moving now. */
	readonly remaining: number;
	/** Those that can't move, each with its reason. */
	readonly skipped: number;
	/** Those whose move failed: each is where it was, as it was. */
	readonly failed: number;
}

/** One sandbox of a host's evacuation. */
export interface HostEvacuationSandbox {
	/** The sandbox's ID. */
	readonly sandboxId: string;
	/** Its name, where the caller may see the sandbox. */
	readonly name?: string;
	/** `isolate`: a V8 isolate running just-bash, a bash written in TypeScript, over files kept in `/workspace`. Starts in milliseconds and costs almost nothing. It has curl, jq, grep, rg, sed, awk and the usual text tools, and `node` (JavaScript and TypeScript, no npm packages) and `python` (Pyodide: the standard library and numpy, no pip install) where its `capabilities` say so (`javascript`, `python`), but no git, package manager or other program of its own, no Docker, desktop, ports or SSH. It can be upgraded to a microVM in place. `microvm`: a Firecracker microVM with a full Linux, root, Docker and `/dev/kvm` inside, a desktop, a browser and SSH. */
	readonly type: SandboxType;
	/** `waiting`: its turn hasn't come (or it is starting or stopping, and is taken once it has). `moving`: its move is under way (`phase`). `moved`: it is on `hostId` now. `skipped`: it can't move (`reason`): an isolate, kept to its host by its create, in error, or no other host in its pool can take it. `failed`: its move failed (`reason`), and it is where it was. */
	readonly state: "waiting" | "moving" | "moved" | "skipped" | "failed";
	/** Where its move has got, while it moves: as its own `move.phase`. */
	readonly phase?: "copying" | "stopping" | "final-copy" | "starting";
	/** The host it moved to. */
	readonly hostId?: string;
	/** Moved, whether its memory went with it, so its programs carried on; `false`, it restarted there. */
	readonly keptMemory?: boolean;
	/** Why it was skipped, why its move failed, or why it restarted where it moved. */
	readonly reason?: string;
}

/** `running`: its sandboxes are being moved off, at most two at a time. `done`: each has moved, or was skipped with its reason. `failed`: it ended with a move that failed, or it couldn't carry on (`reason`). `stopped`: the host was undrained, which ends it; a move under way then finishes. */
export type HostEvacuationState = "running" | "done" | "failed" | "stopped";

export interface HostJoinToken {
	/** The token's ID. */
	readonly id: string;
	/** `kth_…`, shown once. It joins one host. */
	readonly token: string;
	/** The one-line command that installs and registers a host with it. */
	readonly command: string;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

export interface HostList {
	readonly items: readonly Host[];
}

/** A host's memory, in MiB, as it last reported it (every heartbeat). */
export interface HostMemory {
	/** How the host admits microVMs' memory. `reserved`: by what they were given, up to `maxRatio` times `capacityMiB`. `used` (memory over-commit, experimental): by `committedMiB`, what they use and may soon use, within what the machine has available and up to `maxRatio` times `capacityMiB` given. */
	readonly mode: "reserved" | "used";
	/** How short of memory the host is. `tight`: it reclaims guests' page cache. `refusing`: it refuses new sandboxes. `critical`: it ends the largest process in the guest holding the most memory. */
	readonly state: "ok" | "tight" | "refusing" | "critical";
	/** The machine's memory, or the limit of the control group kantel-host runs in. */
	readonly totalMiB: number;
	/** What is kept for the host's own processes and never given to sandboxes. */
	readonly reserveMiB: number;
	/** `totalMiB` less `reserveMiB`. */
	readonly capacityMiB: number;
	/** What the host's sandboxes were given. */
	readonly reservedMiB: number;
	/** What its microVMs count for: each its peak of the last minutes plus headroom, at most its size. */
	readonly committedMiB: number;
	/** What its microVMs' guests say they use, page cache aside. */
	readonly guestUsedMiB: number;
	/** What its microVMs hold of the machine's memory, their guests' page cache included. */
	readonly residentMiB: number;
	/** What the machine has available now (MemAvailable). */
	readonly availableMiB: number;
	/** Swap in use on the machine. */
	readonly swapUsedMiB: number;
	/** Memory pressure: the share of the last 10 seconds some task waited on memory. */
	readonly pressureSome: number;
	/** The share of the last 10 seconds every task waited on memory. */
	readonly pressureFull: number;
	/** The most sandboxes may be given, as a multiple of `capacityMiB`. */
	readonly maxRatio: number;
	/** Epoch milliseconds, UTC. */
	readonly measuredAt?: number;
}

/** How a host reaches the other hosts of its pool over the pool's WireGuard mesh, as it last reported it (every heartbeat). Absent from a host without a mesh (its pool's sync is off, or its host agent is older) and from one that isn't connected. */
export interface HostMesh {
	/** The host's own address on its pool's mesh, an IPv6 address. */
	readonly address: string;
	/** The other hosts of its pool, each as it reaches it. */
	readonly peers: readonly HostMeshPeer[];
}

/** One mesh peer as a host reaches it, as the host last reported it. */
export interface HostMeshPeer {
	/** The peer's host ID: another host of the same pool. */
	readonly hostId: string;
	/** How the host reaches it. `direct`: straight to one of its endpoints, with a handshake in the last 3 minutes. `none`: no handshake in the last 3 minutes, so it can't reach it now. A newer host may say another. */
	readonly path: string;
	/** The address and UDP port it reaches the peer on now, such as `203.0.113.7:51820`. */
	readonly endpoint?: string;
	/** When it last completed a handshake with the peer, epoch milliseconds, UTC. Absent before the first. */
	readonly lastHandshake?: number;
	/** The round trip of its last probe of the peer's mesh address, in milliseconds. Absent when that got no answer. */
	readonly rttMs?: number;
}

export interface HostReadingsQuery {
	/** Each host to read, by ID, with the time (epoch milliseconds) its points are wanted after: `since.<id>=<time>`. At most 100. */
	readonly since: {
		readonly [key: string]: number;
	};
	/** The account the hosts are in, for a quicker answer. One in another account is answered all the same. */
	readonly account?: string;
}

export interface HostReleaseCheck {
	/** True when this call read Kantel's latest release again. False when another check was made in the last 30 seconds, whose answer stands: nothing more was read. */
	readonly checked: boolean;
	/** The latest kantel-host release now known, which hosts' `latestVersion` and `updateAvailable` follow. Absent when none has been read. */
	readonly latestVersion?: string;
}

/** `online`: connected and taking sandboxes. `unreachable`: its connection dropped; its sandboxes can't be reached until it is back. `draining`: connected, but takes no new sandboxes. `revoked`: its credential is revoked. */
export type HostState = "online" | "unreachable" | "draining" | "revoked";

/** An update asked for in the last 10 minutes that the host hasn't connected on yet. Absent once it has, once it says it failed (`updateFailed`), or after 10 minutes, when it didn't take. */
export interface HostUpdate {
	/** The version it's moving to. */
	readonly version: string;
	/** Epoch milliseconds, UTC. */
	readonly requestedAt: number;
}

/** How its last update failed. Absent when none has since its host agent started, while another is under way, and from a host agent from before it said. */
export interface HostUpdateFailure {
	/** The version it was to move to. */
	readonly version: string;
	/** Why it didn't, as the host says. */
	readonly reason: string;
	/** Epoch milliseconds, UTC. */
	readonly at: number;
}

/** A host's readings as they came, for a live graph: poll with `since` set to the last point's `at` for only the newer ones. */
export interface HostUsage {
	readonly hostId: string;
	/** How far apart the points are: 5000 from a current host. */
	readonly intervalMs: number;
	/** 0 until the host has sent a reading. */
	readonly memTotalBytes: number;
	/** 0 until the host has sent a reading. */
	readonly diskTotalBytes: number;
	/** Oldest first, at most the last hour; with `since`, only those after it. Empty for a host that doesn't send its readings yet (an older kantel-host). */
	readonly points: readonly HostUsagePoint[];
}

export interface HostUsageList {
	readonly items: readonly HostUsage[];
}

export interface HostUsagePoint {
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** CPU utilisation over the interval ending at `at`, 0 to 1 of all the host's CPUs. */
	readonly cpu: number;
	readonly memUsedBytes: number;
	readonly diskUsedBytes: number;
}

export interface HostUsageQuery {
	/** Only the points after this time (epoch milliseconds). */
	readonly since?: number;
}

/** A way into an organisation: whoever joins with its code becomes a member. */
export interface Invite {
	/** The invite's ID. */
	readonly id: string;
	readonly accountId: string;
	/** `member`: uses the organisation's shared sandboxes and snapshots and makes their own. `admin`: also manages members, API keys, webhooks, telemetry and the proxy. `owner`: also renames or deletes the organisation. A personal account's person is its `owner`. */
	readonly role: MemberRole;
	readonly email?: string;
	/** The join code, such as `kji_…`. Shown once, when the invite is made. */
	readonly code?: string;
	/** Only when the invite is made: whether Kantel emailed it, with a link that joins with its code. False without an email, where the deployment sends no mail, or when the send failed. */
	readonly emailed?: boolean;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
}

export interface InviteList {
	readonly items: readonly Invite[];
}

export interface IsolateShapes {
	readonly memoryMb: ShapeRange;
	/** Whether an isolate's memory is a hard limit (its heap, ArrayBuffers and WebAssembly memory together): true when every host the account's isolates may run on says its isolate runtime enforces it. Otherwise the runtime records it, and the account VM's memory, shared by its isolates, is the limit. */
	readonly enforced: boolean;
}

export interface IssuedApiKey {
	/** A scoped API key. Its secret is never stored or shown after it is made. */
	readonly key: ApiKey;
	/** The key itself, `ksk_…`. Shown once: store it now. */
	readonly secret: string;
}

export interface IssuedPersonalToken {
	/** A personal access token (`kpt_…`). Its secret is never stored or shown after it is made. */
	readonly token: PersonalToken;
	/** The token itself, `kpt_…`. Shown once: store it now. */
	readonly secret: string;
}

export interface JoinOrganisationBody {
	/** An invite's join code. */
	readonly code: string;
}

export interface ListCommandsQuery {
	/** At most this many; default 50. */
	readonly limit?: number;
	/** A previous page's `nextCursor`. */
	readonly cursor?: string;
	/** Answer at most this many bytes of the end of each command's `stdout` and `stderr`: default 4096, at most 65536. 0 answers none. */
	readonly outputBytes?: number;
	/** Only commands started at or after this time. To follow a list, ask from its newest command's `startedAt`, with those last seen running in `also`, and those that had ended by then in `except`. */
	readonly since?: number;
	/** With `since`: these commands too, whenever they started, after the others. Their IDs, separated by commas. */
	readonly also?: string;
	/** With `since`: not these commands, which the caller has: their output is neither read nor answered. Their IDs, separated by commas. A gateway from before it answers them all the same. */
	readonly except?: string;
}

export interface ListEgressQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** Only this sandbox's, a deleted one's too while kept. */
	readonly sandboxId?: string;
	readonly decision?: "allowed" | "denied";
	/** Only requests a protected variable's value was put into (or, `false`, wasn't). */
	readonly swapped?: boolean;
	/** Only those with this in their host, port (but 80 and 443) and path, in any case. */
	readonly search?: string;
	/** At most this many; default 50. */
	readonly limit?: number;
	/** A previous page's `nextCursor`. */
	readonly cursor?: string;
	/** An earlier answer's `followCursor`: only the entries that arrived since, whenever they were made. One may come twice, so go by its `id`. Takes the place of `cursor` and `limit`. */
	readonly follow?: string;
}

export interface ListEventsQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	readonly sandboxId?: string;
	/** `sandbox.created`: made, before it runs. `sandbox.running`: it runs commands now, after a create, resume, fork or recovery. `sandbox.stopped`, `sandbox.paused`: it stopped (by a call, its auto-stop or its idle stop), or paused. `sandbox.error`: it entered `error`. `sandbox.degraded`, `sandbox.recovered`: its host lost and regained it; `sandbox.degraded` also when its environment's secret file or repository couldn't be set up (its reason says which), which leaves it running, and when its guest agent stops answering (its `health` `unresponsive`), with `sandbox.recovered` once it answers again. `sandbox.environments_changed`: an environment was attached to it or detached from it (`data.attached` or `data.detached`, and `data.environmentIds`, in order). `sandbox.git_signed`, `sandbox.git_sign_refused`: the host signed or refused a Git commit/tag object for the sandbox (`data.format`, `data.keyId`, `data.fingerprint`, `data.objectType`, `data.committer`, `data.object`, `data.reason`, and `data.occurredAt`, when it did). `sandbox.oom_kill`: a microVM ran out of memory and its kernel killed processes (`data.oomKills` of them since its last reading); it keeps running. `sandbox.upgraded`: an isolate became a microVM with the same ID (`upgradeSandbox`, or its `autoUpgrade`): `data.from` and `data.to` the types, `data.previousState`, `data.path` (`host` when its own host made the microVM, `control-plane` when its files were moved to another host), `data.files`, `data.bytes` and `data.durationMs`. `sandbox.lost`: its host stayed disconnected past the deployment's deadline, so it moved to `lost` (`data.previousState`, and `data.reason`); it can only be deleted now. `sandbox.recreated`: its host was lost, and it was made again on another host in its pool (its `onHostLost` `recreate`), from the saved snapshot `snapshotId` names (`data.previousState`, the state it was lost in). `sandbox.deleted`: erased. `snapshot.saved`, `snapshot.deleted`: a saved snapshot was made or deleted. */
	readonly type?: EventType;
	readonly since?: number;
	/** At most this many; default 50. */
	readonly limit?: number;
	/** A previous page's `nextCursor`. */
	readonly cursor?: string;
}

export interface ListFilesQuery {
	/** Default: a microVM's `/home/user` or an isolate's `/workspace`. */
	readonly path?: string;
	/** At most this many; default 50. */
	readonly limit?: number;
	/** A previous page's `nextCursor`. */
	readonly cursor?: string;
}

export interface ListGithubRunnersQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** Include each pool's queue and runners (`status`). */
	readonly status?: boolean;
	/** Include each integration's shown jobs (`jobs`). */
	readonly jobs?: boolean;
}

export interface ListSandboxesQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** `starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. `moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then started there; commands and file calls wait for it as they do for a start, except while a running sandbox's first copy is made (`copying`), when it still runs them. `stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like `stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. `deleting`, `deleted`: erased for good, with its snapshots. */
	readonly state?: SandboxState;
	/** Include stopped, paused and errored sandboxes. Default: only active ones. */
	readonly all?: boolean;
	/** Only those with each label: `label.ticket=PROJ-12`. */
	readonly label?: {
		readonly [key: string]: string;
	};
	/** Only those on this host, a host's ID or name: one of the account's own hosts, or for a super-admin any host. */
	readonly host?: string;
	/** Only those with exactly this name: names needn't be unique. */
	readonly name?: string;
	/** Only the caller's own: the ones they made, in the console or with any of their API keys. */
	readonly mine?: boolean;
	/** At most this many; default 50. */
	readonly limit?: number;
	/** A previous page's `nextCursor`. */
	readonly cursor?: string;
}

export interface ListSnapshotsQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** `automatic`: one of a sandbox's own history, taken at each stop or pause and when asked for; the newest is what a resume, or a fork of a stopped sandbox, uses, and older ones expire. `saved`: kept under a name until deleted, and usable as a template for new sandboxes, even after its sandbox is deleted. */
	readonly kind?: SnapshotKind;
	readonly sandboxId?: string;
	/** Give each saved snapshot its `hosts`, as its details have them. A gateway from before this leaves them out. */
	readonly hosts?: boolean;
	/** At most this many; default 50. */
	readonly limit?: number;
	/** A previous page's `nextCursor`. */
	readonly cursor?: string;
}

export interface ListTemplatesQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** Only those with a snapshot built from this base digest, or pinned to it. */
	readonly baseDigest?: string;
}

/** The server is ending the stream, at the end of its 10 minutes, with everything until now sent. Open the next one at once with this `position`, and its `hello` says whether it `resumed` from there. */
export interface LiveEnd {
	readonly type: "end";
	/** Where the stream got to: `position` of the next one. */
	readonly position: string;
}

/** One frame of the account's live stream. */
export type LiveFrame = LiveHello | LiveSandboxChange | LiveEnd;

/** The stream is open, or, over one that is, changes may have been missed (the gateway lost its own feed for a while, or this stream fell far behind). Read what you show again after each one: changes made while no stream was open are not sent, but for those of the few seconds before it opened, which follow its first. */
export interface LiveHello {
	readonly type: "hello";
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** True when the stream goes on from the `position` it was opened with: nothing was missed, and what changed since follows, so there is nothing to read again. */
	readonly resumed?: boolean;
}

/** A sandbox moved to `state`, whoever moved it (a call from the console, the CLI, the API or an SDK, its auto-stop, its host). Changes that come close together may be sent as one, to the latest state from the one before them all. No `previousState`: it was just made. Read the sandbox for the rest. */
export interface LiveSandboxChange {
	readonly type: "sandbox";
	readonly sandboxId: string;
	readonly accountId: string;
	/** `starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. `moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then started there; commands and file calls wait for it as they do for a start, except while a running sandbox's first copy is made (`copying`), when it still runs them. `stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like `stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. `deleting`, `deleted`: erased for good, with its snapshots. */
	readonly state: SandboxState;
	/** `starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. `moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then started there; commands and file calls wait for it as they do for a start, except while a running sandbox's first copy is made (`copying`), when it still runs them. `stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like `stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. `deleting`, `deleted`: erased for good, with its snapshots. */
	readonly previousState?: SandboxState;
	/** Epoch milliseconds, UTC. */
	readonly at: number;
}

/** Exactly the files a manifest lists, from objects anywhere in a bucket source: for a set of files chosen per sandbox, which a prefix can't express. The manifest is a JSON object the account writes to the bucket, `{"version":1,"entries":[...]}`, one entry per file: `path` (relative to the mount), `key` (the object with its bytes), `size`, and the object's `generation` (Cloud Storage) or `etag`, or both, so a file never reads another version's bytes; optionally `mtimeMs`. An entry `{path, dir: true}` makes an empty directory. At most 200,000 files and 64 MiB. An entry that can't be shown as written fails the mount, naming it. A file whose object changed since reads as a stale file handle. The host reads bytes only as they are read, and the manifest never changes: mount another one for other files. The host must offer manifest mounts; on one that doesn't, the mount is `failed`. */
export interface ManifestMountSource {
	readonly kind: "manifest";
	/** A bucket source of the sandbox's account: it holds the manifest and every file's bytes. */
	readonly bucketSourceId: string;
	/** The object holding the manifest, such as `manifests/session-42.json`. */
	readonly manifestKey: string;
	/** The manifest object's SHA-256, `sha256:` and 64 hex digits: a manifest that doesn't match isn't mounted. */
	readonly manifestDigest: string;
}

export interface Member {
	readonly userId: string;
	readonly name: string;
	readonly email?: string;
	/** `member`: uses the organisation's shared sandboxes and snapshots and makes their own. `admin`: also manages members, API keys, webhooks, telemetry and the proxy. `owner`: also renames or deletes the organisation. A personal account's person is its `owner`. */
	readonly role: MemberRole;
	/** Epoch milliseconds, UTC. */
	readonly joinedAt: number;
}

export interface MemberList {
	readonly items: readonly Member[];
}

/** `member`: uses the organisation's shared sandboxes and snapshots and makes their own. `admin`: also manages members, API keys, webhooks, telemetry and the proxy. `owner`: also renames or deletes the organisation. A personal account's person is its `owner`. */
export type MemberRole = "member" | "admin" | "owner";

/** Absent when no host the account may use runs microVMs. `diskGb` is the disk a microVM may ask for (`resources.diskGb`), whatever its vCPUs and memory: within the hosts' limits and the free disk they last reported, its `default` the default preset's. A sandbox no host has the free disk for now goes to `error` with `placementReason` `insufficient_capacity`. `diskGb` is absent when no host takes a disk off its presets, or none has the free disk for its least. */
export interface MicrovmShapes {
	readonly vcpus: ShapeRange;
	readonly memoryMb: ShapeRange;
	/** Memory follows vCPUs: each vCPU has at least `min` and at most `max` MB. */
	readonly memoryMbPerVcpu: {
		readonly min: number;
		readonly max: number;
	};
	readonly diskGb?: ShapeRange;
	/** Each shape a host makes by name. Hosts may give one name different shapes: each is its own entry. */
	readonly presets: readonly ShapePreset[];
	/** Whether a host takes shapes off the presets; when false, only the presets. Unless a create asks for a disk (`diskGb`), its host gives one; the sandbox's `resources` say what it got. */
	readonly custom: boolean;
}

/** Files from outside the sandbox, read-only inside it: nothing in the sandbox can change them. */
export interface Mount {
	/** Where it appears in the sandbox: absolute and normalised, not `/`, not at or under a system directory (`/proc`, `/sys`, `/dev`, `/etc`, `/usr`, `/bin`, `/lib` and the like), and not overlapping another mount. */
	readonly path: string;
	readonly source: MountSource;
}

export type MountSource = BundleMountSource | BucketMountSource | ManifestMountSource;

/** `pending`: its host is still putting it in place. `ready`: its files are there. `failed`: they aren't, and `error` says why; the sandbox runs without it. */
export type MountStatus = "pending" | "ready" | "failed";

/** Where to move it, and whether its memory goes with it. Every field is optional. */
export interface MoveSandboxBody {
	/** The host to move it to: another host in its pool that it may use. Default: the one the scheduler picks, as for a create, among the pool's hosts that can take a moved sandbox. */
	readonly hostId?: string;
	/** Keep its memory, so a running or paused sandbox carries on where it left off (default true). Its memory moves where both hosts' CPU and runtime fingerprints match: a running one is copied as it runs, then stopped keeping its memory, and what it wrote since and its memory are copied and restored there, so it is paused for about its memory's copy. Kantel picks a host where it can be kept first; on one where it can't (`hostId` names one, or there is no other), it restarts there instead, and its `move` says why (`restartReason`) before anything is copied; `GET /sandboxes/{sandboxId}/move` says which beforehand. `false` restarts it: it boots on its disk on the new host, a running one copied as it runs, stopped, copied again (only what it wrote since) and started, unavailable only for that stop, the last copy and its boot. A stopped sandbox has no memory. */
	readonly keepMemory?: boolean;
	/** Answer once it runs on the new host (the default), or `false` as soon as the move has begun (`moving`). Either way a failed move leaves it where and as it was. */
	readonly wait?: boolean;
}

/** What to make: a `SandboxType`, or `auto`, a microVM where a host the sandbox may go on (its `host`, `pool` and `hostLabels`) runs them, else an isolate; the answer's `type` says which. A create of type `auto` that names something only a microVM has (`size`, `image`, `mounts`, `stickyDisks`, vCPUs or a disk) makes a microVM, or is refused as one. A Kantel from before `auto` refuses it (`invalid`) and makes nothing. Default: what `from` is a snapshot of, a microVM from a `template`, else an isolate. */
export type NewSandboxType = "isolate" | "microvm" | "auto";

/** A personal access token (`kpt_…`). Its secret is never stored or shown after it is made. */
export interface PersonalToken {
	/** The token's ID, such as `pat_5n2p8r`. */
	readonly id: string;
	readonly name: string;
	/** The secret's first characters, such as `kpt_5n2p`, to tell tokens apart. */
	readonly prefix: string;
	/** At most these, on top of the person's role in each account. Absent: whatever their role allows. Never `hosts:admin`: a token doesn't act as a deployment super-admin. */
	readonly scopes?: readonly ApiKeyScope[];
	/** Only these accounts. Absent: every account its person belongs to, ones they join later included. */
	readonly accounts?: readonly string[];
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
	/** When it last signed a call in, to within a minute. Absent until its first use. */
	readonly lastUsedAt?: number;
	/** Epoch milliseconds, UTC. */
	readonly revokedAt?: number;
}

export interface PersonalTokenList {
	readonly items: readonly PersonalToken[];
}

/** Whether members' personal access tokens (`kpt_…`) may act in the organisation. `blocked`: a call made with one is `forbidden` there, and members use the console or one of the organisation's API keys. Always `allowed` in a personal account. Absent from a gateway before it: `allowed`. */
export type PersonalTokenPolicy = "allowed" | "blocked";

/** Why a sandbox couldn't be placed on a host. `no_host`: no host it may use is connected. `no_host_for_type`: none runs its type. `no_host_with_labels`: none has every label in `hostLabels`. `no_host_offers_size`: none offers its size or can make its resources. `no_host_enforces_egress`: none that could take it enforces egress grants or protected variables. `no_host_for_template`: none that could take it runs templates, or builds the template's custom image. `insufficient_capacity`: hosts match but none has the memory or disk free now; retry later. `host_unavailable`: the host its disk or snapshot is on can't take it now (offline, draining or not one it may use, or gone during the boot). `account_limit`: the account runs as many sandboxes as it may. */
export type PlacementReason =
	| "no_host"
	| "no_host_for_type"
	| "no_host_with_labels"
	| "no_host_offers_size"
	| "no_host_enforces_egress"
	| "no_host_for_template"
	| "insufficient_capacity"
	| "host_unavailable"
	| "account_limit";

export interface PollDeviceLoginBody {
	readonly deviceCode: string;
}

/** A set of an account's hosts (or of the deployment's shared hosts), each host in exactly one. Every account and the deployment start with a pool named `default`, which their hosts are in until moved. */
export interface Pool {
	/** The pool's ID, such as `pool_6t5r4e`. */
	readonly id: string;
	/** Its name, unique among its owner's pools. */
	readonly name: string;
	/** The account whose pool it is. Absent for one of the deployment's pools, which hold its shared hosts. */
	readonly accountId?: string;
	/** Whether it is its owner's default pool: where a host joins, and a sandbox goes, naming no pool. */
	readonly default: boolean;
	/** How many hosts are in it, revoked ones not counted. */
	readonly hosts: number;
	/** Whether its hosts sync with each other: each that can joins the pool's mesh, a WireGuard network between the pool's hosts alone. Off by default. */
	readonly sync: boolean;
	/** The most vCPUs each of its hosts may book for each of its CPUs (threads), such as `1` for no more vCPUs than threads: a microVM that would take a host past it goes on another, or waits for room, as one that doesn't fit its memory does. A host with no microVM booked always takes one. Absent: no cap, and vCPUs only decide which host is emptiest. */
	readonly vcpusPerCpu?: number;
	/** How placement chooses among its hosts. `warm` (the default): a host that already holds what a create needs (the newest version of each sticky disk it attaches, its template's snapshot) is preferred until it would be half full and a quarter fuller than the emptiest. `balanced`: such a host wins only over hosts as full as it, so sandboxes spread evenly over the pool's hosts whatever each holds. */
	readonly placement: "warm" | "balanced";
	/** Its GitHub runner kinds, one for each `runs-on` label of an integration: an account's pool, where the deployment runs GitHub runners. */
	readonly runners?: readonly GithubRunnerKind[];
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
}

export interface PoolList {
	readonly items: readonly Pool[];
}

export interface Project {
	/** The project's ID. */
	readonly id: string;
	/** The organisation the project is in: always the caller's. */
	readonly organisationId: string;
	readonly name: string;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
}

/** Where sandboxes' outbound traffic may go, and through what, for one account. Experimental. */
export interface ProxySettings {
	readonly accountId: string;
	/** Send sandboxes' outbound traffic through the proxy. */
	readonly enabled: boolean;
	/** What happens to a host no rule names. */
	readonly defaultAction: "allow" | "deny";
	/** Hosts always let through: `api.github.com`, `*.npmjs.org`. */
	readonly allow: readonly string[];
	/** Hosts always refused; deny wins over allow. */
	readonly deny: readonly string[];
	readonly upstream?: ProxyUpstream;
	/** Tell the upstream which sandbox and account each request came from, in signed `Kantel-Sandbox` and `Kantel-Account` headers. */
	readonly attribution: boolean;
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
}

/** The settings as you last read them: `GET /proxy`'s answer will do. Given, the write is refused with `conflict` if they have changed since, so an edit made from an older read can't undo someone else's: read them again and redo the edit. Left out, the settings are replaced whatever they hold. */
export interface ProxySettingsExpected {
	readonly enabled: boolean;
	readonly defaultAction: "allow" | "deny";
	readonly allow: readonly string[];
	readonly deny: readonly string[];
	readonly upstream?: {
		readonly url: string;
		readonly headerNames: readonly string[];
	};
	readonly attribution: boolean;
}

export interface ProxyUpstream {
	/** Another proxy every allowed request goes on to, such as a Mehen. */
	readonly url: string;
	/** The names of the headers Kantel sends it; their values are never shown. */
	readonly headerNames: readonly string[];
}

export interface PublicUrl {
	/** Where hosts reach this control plane: the address in every join command, such as `https://kantel.example.com`. */
	readonly publicUrl: string;
	/** `console`: a super-admin set it here. `deployment`: the deployment's own (`KANTEL_PUBLIC_URL`, or the address the call came in at). */
	readonly source: "console" | "deployment";
	/** The deployment's own, which `publicUrl` goes back to when cleared. */
	readonly deploymentUrl: string;
	/** `publicUrl` is a loopback address (`127.0.0.1`, `localhost`): only a host on the same machine can join. */
	readonly loopback: boolean;
}

export interface PublishTemplateBaseBody {
	/** The base image, such as `kantel/sandbox`. */
	readonly image: string;
	/** A channel, such as `stable`. */
	readonly channel: string;
	/** The digest the channel publishes from now. */
	readonly digest: string;
}

export interface PutEgressGrantsBody {
	readonly grants: readonly EgressGrantInput[];
	/** The list as you last read it. Given, the write is refused with `conflict` if the list has changed since, so an edit made from an older read can't undo someone else's: read it again and redo the edit. Left out, the list is replaced whatever it holds. */
	readonly expected?: readonly EgressGrantInput[];
}

export interface PutEnvironmentReposBody {
	readonly repos: readonly EnvironmentRepo[];
	/** The list as you last read it. Given, the write is refused with `conflict` if the list has changed since, so an edit made from an older read can't undo someone else's: read it again and redo the edit. Left out, the list is replaced whatever it holds. */
	readonly expected?: readonly EnvironmentRepo[];
}

export interface PutGithubRunnerKindBody {
	/** The account's pool to make its runners on, by ID or name. Absent: the pool it is in; for a new kind, the pool its sticky disks are in, else the one pool whose hosts `hostLabels` select, else the default pool. */
	readonly pool?: string;
	/** The template each runner's microVM is made from, an ID or name in the account. Its image must have the GitHub Actions runner at `runnerCommand`'s path. */
	readonly template: string;
	/** A microVM's shape, held to what a create takes (`SandboxShapeInput`): memory in its steps and per-vCPU range. */
	readonly resources: GithubRunnerResources;
	/** Run only on hosts with each of these labels, among the hosts of the pool the kind is in. A new kind goes in the pool whose hosts they select. */
	readonly hostLabels?: {
		readonly [key: string]: string;
	};
	/** Environments each runner starts with, IDs or names in the account, such as one holding a cache token. */
	readonly environments?: readonly string[];
	/** The most runners the pool has at once, starting or running. Default 20. */
	readonly maxRunners?: number;
	/** How long a runner may live, start to finish, before it is deleted whatever it is doing. Default 360. */
	readonly timeoutMinutes?: number;
	/** Sticky disks each runner gets a copy of (`KANTEL_STICKY_DISKS`). */
	readonly stickyDisks?: readonly GithubRunnerStickyDisk[];
	/** The shell command that starts the runner, run as the sandbox's default user (`user`, not root) with the just-in-time configuration in `KANTEL_RUNNER_JITCONFIG` and the egress proxy's variables. Default `sudo -n --preserve-env=HTTP_PROXY,HTTPS_PROXY,NO_PROXY,http_proxy,https_proxy,no_proxy,NODE_USE_ENV_PROXY runuser -u runner -- /home/runner/actions-runner/run.sh --jitconfig "$KANTEL_RUNNER_JITCONFIG"`. */
	readonly runnerCommand?: string;
	/** Only jobs of these repositories (`owner/name`) get this pool's runners; a job of any other that asks for its label is `ignored`. Absent: any the integration serves. It keeps one repository's jobs off another's runners only with `scope: repository`: a runner registered on the organization may take any job with its labels. */
	readonly repositories?: readonly string[];
}

export interface PutProxySettingsBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	readonly enabled: boolean;
	readonly defaultAction?: "allow" | "deny";
	readonly allow?: readonly string[];
	readonly deny?: readonly string[];
	readonly upstream?: {
		readonly url: string;
		/** Kept encrypted, never shown again. */
		readonly headers?: {
			readonly [key: string]: string;
		};
	} | null;
	readonly attribution?: boolean;
	/** The settings as you last read them: `GET /proxy`'s answer will do. Given, the write is refused with `conflict` if they have changed since, so an edit made from an older read can't undo someone else's: read them again and redo the edit. Left out, the settings are replaced whatever they hold. */
	readonly expected?: ProxySettingsExpected;
}

export interface PutTelemetryBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	readonly endpoint: string;
	readonly headers?: {
		readonly [key: string]: string;
	};
	readonly signals?: readonly ("metrics" | "logs")[];
}

export interface ReadCommandOutputQuery {
	/** One of a command's output streams. Reading, `stdout` is the default. */
	readonly stream?: CommandStream;
	readonly encoding?: FileEncoding;
	/** Read from this byte (default 0). */
	readonly offset?: number;
	/** Read at most this many bytes: default, and at most, 1 MiB (1048576). */
	readonly length?: number;
	/** Read the stream's last this many bytes, or all of a shorter one, whatever `offset` and `length` say. A gateway from before it goes by those. */
	readonly last?: number;
}

export interface ReadFileQuery {
	readonly path: string;
	readonly encoding?: FileEncoding;
	/** Read from this byte (default 0). With `offset` or `length`, a file of any size is read a part at a time. */
	readonly offset?: number;
	/** Read at most this many bytes: default, and at most, 1 MiB (1048576). */
	readonly length?: number;
}

export interface ReadSnapshotFileQuery {
	readonly path: string;
	readonly encoding?: FileEncoding;
}

export interface RecoverSandboxBody {
	/** Answer once it is `running` (or `error`). */
	readonly wait?: boolean;
}

/** A bucket mount as the sandbox shows it after a refresh. */
export interface RefreshedMount {
	readonly path: string;
	readonly source: MountSource;
	/** `pending`: its host is still putting it in place. `ready`: its files are there. `failed`: they aren't, and `error` says why; the sandbox runs without it. */
	readonly status: MountStatus;
	/** Why it is `failed`, in words. */
	readonly error?: string;
	/** How many objects the listing it shows holds. */
	readonly objects?: number;
	/** When the listing it shows began (ms since the epoch), after the call arrived: it has every object the bucket held then. */
	readonly listedAt?: number;
}

export interface RefreshedMountList {
	/** Each bucket mount refreshed, in the sandbox's order. */
	readonly items: readonly RefreshedMount[];
}

export interface RefreshMountsBody {
	/** Just the bucket mount at this path. Default: every bucket mount of the sandbox's. */
	readonly path?: string;
}

export interface ResumeSandboxBody {
	/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
	readonly size?: SandboxSizeName;
	/** Answer once it is `running` (or `error`). */
	readonly wait?: boolean;
}

export interface RunCommandBody {
	/** A shell command line, run with `bash -lc` (or the isolate's shell). */
	readonly command: string;
	/** Default: a microVM's `/home/user` or an isolate's `/workspace`. A relative path starts there. */
	readonly cwd?: string;
	readonly env?: {
		readonly [key: string]: string;
	};
	readonly stdin?: string;
	/** Default 30 000; at most 600 000 (10 minutes), or 86 400 000 (24 hours) for a detached command in a microVM, which has no limit unless this gives one. */
	readonly timeoutMs?: number;
	/** Start it and answer at once; it runs with no time limit unless `timeoutMs` gives one. Read it back by its ID. */
	readonly detached?: boolean;
	/** For a detached command: hold the answer up to this long for its end, so a short one's output comes with it. One still running then is answered `running`, to follow by its ID. */
	readonly waitMs?: number;
}

export interface Sandbox {
	/** The sandbox's ID, such as `sbx_4kq9x2mt`. */
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	/** Its name under the deployment's sandbox domain, which its public port URLs start with. */
	readonly subdomain: string;
	/** `isolate`: a V8 isolate running just-bash, a bash written in TypeScript, over files kept in `/workspace`. Starts in milliseconds and costs almost nothing. It has curl, jq, grep, rg, sed, awk and the usual text tools, and `node` (JavaScript and TypeScript, no npm packages) and `python` (Pyodide: the standard library and numpy, no pip install) where its `capabilities` say so (`javascript`, `python`), but no git, package manager or other program of its own, no Docker, desktop, ports or SSH. It can be upgraded to a microVM in place. `microvm`: a Firecracker microVM with a full Linux, root, Docker and `/dev/kvm` inside, a desktop, a browser and SSH. */
	readonly type: SandboxType;
	/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
	readonly size?: SandboxSizeName;
	/** The vCPUs and memory a sandbox asked for: the shape it was made with (a fork, its source's), and once its host places it, what it runs as. Known from the moment it's made, before its host says what it got (`resources`, with its disk). Absent: made by a named size and not yet placed, or made before shapes. */
	readonly shape?: SandboxShape;
	readonly resources?: SandboxResources;
	/** The image a microVM was made from, where the deployment knows it: a template's, such as `kantel/sandbox@sha256:…`. Absent where its host booted the image it has: `capabilities.guest.os` says what that is. */
	readonly image?: string;
	/** `starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. `moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then started there; commands and file calls wait for it as they do for a start, except while a running sandbox's first copy is made (`copying`), when it still runs them. `stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like `stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. `deleting`, `deleted`: erased for good, with its snapshots. */
	readonly state: SandboxState;
	/** `degraded`: the machine is up but its host can't fully reach it; it keeps running. `unresponsive`: it is running, but its guest agent has stopped answering its host (out of memory, say; its `reason` says why), so its commands and files are refused at once (`sandbox_unresponsive`) rather than left to hang. Recover it (a restart that keeps its disk), or stop and start it; it is `ok` again by itself should its agent answer first. */
	readonly health?: SandboxHealth;
	/** Why it is in `error` or `degraded`, in words; or why Kantel stopped or paused it: `auto-stop` when its auto-stop time came, `idle-stop` when it went `idleStopMinutes` without use, or a rule's reason. A stop someone asked for has none. */
	readonly reason?: string;
	/** What to do first about a sandbox that isn't working. `resume`: it is in `error`, and a resume keeps the most: its disk, any memory it was paused with, and its machine where that still runs. If the resume fails too, `recover` it, which boots it from its disk without its memory. `recover`: it is running, but its guest agent doesn't answer. `delete`: nothing can start it again, or a delete of it failed partway. `wait`: its host no longer has it, so a resume or a recovery fails until whoever runs the host puts that right; a fork of its newest snapshot, if it has one, starts without it. Later versions may add others. */
	readonly nextStep?: SandboxNextStep;
	/** Why a sandbox couldn't be placed on a host. `no_host`: no host it may use is connected. `no_host_for_type`: none runs its type. `no_host_with_labels`: none has every label in `hostLabels`. `no_host_offers_size`: none offers its size or can make its resources. `no_host_enforces_egress`: none that could take it enforces egress grants or protected variables. `no_host_for_template`: none that could take it runs templates, or builds the template's custom image. `insufficient_capacity`: hosts match but none has the memory or disk free now; retry later. `host_unavailable`: the host its disk or snapshot is on can't take it now (offline, draining or not one it may use, or gone during the boot). `account_limit`: the account runs as many sandboxes as it may. */
	readonly placementReason?: PlacementReason;
	/** `private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member of its organisation may. A personal account's sandboxes are always `private`. */
	readonly visibility: SandboxVisibility;
	/** What this sandbox can do, from its type and its host, and for a microVM from what its guest agent found in its image (`guest`): `desktop`, `browser`, `docker` and `kvm` are false where the image lacks them. */
	readonly capabilities: SandboxCapabilities;
	/** The caller's own labels. */
	readonly labels: {
		readonly [key: string]: string;
	};
	/** How long after a start or resume it stops by itself; `null` never. */
	readonly autoStopMinutes: number | null;
	/** When it will stop by itself, while running; the console's stops-in. */
	readonly stopsAt?: number;
	/** How long it may go without use before it stops by itself (`idle-stop`), beside its auto-stop; `null` or absent never. Use is a command (run, followed or killed), and traffic over SSH, the desktop or browser, and its hosted ports. Stopping keeps its disk, as any stop does. */
	readonly idleStopMinutes?: number | null;
	/** When it was last used, while running with an idle stop: its start, or its latest use, to within about 20 seconds. */
	readonly lastActiveAt?: number;
	/** When its idle stop will stop it if it isn't used before then, while running with one: `lastActiveAt` plus `idleStopMinutes`. It stops within about 30 seconds after, once every gateway's record of use is in. */
	readonly idleStopsAt?: number;
	/** What becomes of a sandbox when its host stays disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`). `lost` (the default): it moves to `lost`, with a `sandbox.lost` event, and can only be deleted. `recreate`: it is made again under the same ID on another connected host in its pool, from its newest saved snapshot, and comes back running if it was running or starting, and stopped otherwise, with a `sandbox.recreated` event naming the snapshot. What it did since that snapshot is gone with its host. It is lost instead (`sandbox.lost`, its `reason` saying why) when it has no saved snapshot another host in its pool holds or can fetch, when no other host in its pool can take it, or when it is an isolate or kept to its host (its create named one). Its old host deletes its copy if it comes back, before it is used. */
	readonly onHostLost?: SandboxOnHostLost;
	/** An isolate that becomes a microVM by itself when a command needs one (the command's `needsMicrovm`): Kantel upgrades it (`upgradeSandbox`) and runs the command again there, once. Absent: false. */
	readonly autoUpgrade?: boolean;
	/** The snapshot its `autoUpgrade` starts the microVM from, as it was named (a snapshot's ID or a saved snapshot's name), read again at the upgrade: a saved snapshot saved again under the name gives its newest. Absent: the deployment's default microVM. */
	readonly autoUpgradeFrom?: string;
	/** A microVM that was an isolate until `at`, when it was upgraded with its ID, files and settings. */
	readonly upgradedFrom?: SandboxUpgrade;
	/** A move to another host under way (its `state` is `moving`). */
	readonly move?: SandboxMove;
	/** Its last move to another host: when it ran there (`at`), and whether its memory went with it. Absent from a sandbox never moved, and from one moved before Kantel kept it. */
	readonly moved?: SandboxMoved;
	/** The snapshot a resume or fork would use. */
	readonly latestSnapshotId?: string;
	/** When `latestSnapshotId` was taken (its `createdAt`), in milliseconds. Absent from a gateway before it, and where that snapshot's record is gone. */
	readonly latestSnapshotAt?: number;
	/** What it was made from. */
	readonly source?: SandboxSource;
	/** Its first environment (`environmentIds[0]`). Deprecated: read `environmentIds`. */
	readonly environmentId?: string;
	/** Its environments, in order: where two set the same variable, file or repository path, the later one wins. Absent: none. */
	readonly environmentIds?: readonly string[];
	/** The template a sandbox was made from. */
	readonly template?: SandboxTemplate;
	/** Its own egress grants, on top of its environments'. */
	readonly grants: readonly EgressGrant[];
	/** Its read-only mounts, as its create named them, each with its status. Absent: none. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). */
	readonly mounts?: readonly SandboxMount[];
	/** Its sticky disks, each with the version its copy came from and its state. Absent: none. */
	readonly stickyDisks?: readonly SandboxStickyDisk[];
	readonly createdBy: CreatedBy;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly startedAt?: number;
	/** Epoch milliseconds, UTC. */
	readonly stoppedAt?: number;
	/** What a sandbox costs at the deployment's rates. A deployment that has set none (`getSandboxShapes` then answers no `rates`) works it out from placeholder ones, which are not real prices. */
	readonly cost: Cost;
	readonly usage: UsageSummary;
	/** The host it runs on (or last ran on): shown to a super-admin, and to anyone who can see the sandbox when it is one of its account's own hosts. Absent until it is placed, and for a shared host to anyone else. */
	readonly hostId?: string;
	/** That host's name, with `hostId`. */
	readonly hostName?: string;
	/** The pool it was placed in (`Pool`): its hosts are that pool's. Absent for a sandbox made before pools. */
	readonly poolId?: string;
	/** Whether the host it is placed on is connected to Kantel now. `false`: it isn't, so Kantel can't reach the sandbox or confirm what its machine is doing, and `state` is its last known state. Calls that need it running (commands, files, ports, SSH, the desktop and browser) answer `unavailable` until the host reconnects; a stop waits a while for it. Answered whether or not `hostId` is shown. Absent until it is placed. */
	readonly hostReachable?: boolean;
	/** The base image a sandbox's (or a snapshot's) root file system is, and how far behind it is. A running sandbox is never patched underneath: an outdated one stays on its base until it is restarted on the latest (`restartSandboxOnLatest`) or made again. Experimental: present only where the deployment has image patching on (`KANTEL_IMAGE_PATCHING`) and knows the version. */
	readonly base?: SandboxBase;
	/** How its machine's latest start (a create, fork, start or resume) took its time, phase by phase, as its host measured it: a slow disk phase is a full copy of its disk, a slow boot or agent phase a busy host. microVMs only, and only from a host that reports it. */
	readonly startup?: SandboxStartup;
}

/** The base image a sandbox's (or a snapshot's) root file system is, and how far behind it is. A running sandbox is never patched underneath: an outdated one stays on its base until it is restarted on the latest (`restartSandboxOnLatest`) or made again. Experimental: present only where the deployment has image patching on (`KANTEL_IMAGE_PATCHING`) and knows the version. */
export interface SandboxBase {
	/** The base image it is on, by its name in Kantel's base image index: `host` for a microVM (the host images: kernel and root file system), `sandbox` for the container tier. */
	readonly image: string;
	/** The version of the base it is on, such as `host-images-20261104.812`. */
	readonly version?: string;
	/** Its base isn't the version its channel (`stable`) names now. */
	readonly outdated: boolean;
	/** The version its channel names now. */
	readonly latest?: SandboxBaseLatest;
	/** How far behind its channel it is, while outdated. */
	readonly behind?: SandboxBaseBehind;
	/** A newer version fixes Critical or High vulnerabilities this one has: restart it on the latest. */
	readonly security?: boolean;
}

/** How far behind its channel it is, while outdated. */
export interface SandboxBaseBehind {
	/** Whole days since the version after its own was built: how long it has been superseded. */
	readonly days: number;
	/** How many versions are newer. */
	readonly versions: number;
}

/** The version its channel names now. */
export interface SandboxBaseLatest {
	readonly version: string;
	/** When it was built, ISO 8601. */
	readonly builtAt: string;
}

/** What this sandbox can do, from its type and its host, and for a microVM from what its guest agent found in its image (`guest`): `desktop`, `browser`, `docker` and `kvm` are false where the image lacks them. */
export interface SandboxCapabilities {
	readonly exec: boolean;
	readonly files: boolean;
	/** Whether its commands can run JavaScript with `node`: always in a microVM; in an isolate, where its host's isolate runtime has it (each run a fresh V8 isolate, with no npm packages). */
	readonly javascript: boolean;
	/** Whether its commands can run Python with `python` (`python3`): always in a microVM; in an isolate, where its host's isolate runtime has it (Pyodide, with the packages it ships, none installed from the internet). */
	readonly python: boolean;
	readonly ssh: boolean;
	readonly desktop: boolean;
	readonly browser: boolean;
	/** Experimental. Whether `openBrowser`'s `url` shows the browser alone rather than the desktop it runs on: the image has a display and a stream for its browser. Absent: false. */
	readonly browserSurface?: boolean;
	readonly ports: boolean;
	readonly docker: boolean;
	/** `/dev/kvm` inside, for nested virtualisation. */
	readonly kvm: boolean;
	/** Whether it can be paused with its memory kept. */
	readonly pause: boolean;
	/** What a microVM's image has, as its guest agent found it when it last started: its OS, and whether it has a desktop, a browser (and `browserSurface`, the browser alone on a display of its own) and Docker. */
	readonly guest?: GuestCapabilities;
}

/** A sandbox's egress: what it was made with, its own grants and its log. */
export interface SandboxEgress {
	readonly sandboxId: string;
	readonly sandboxName: string;
	readonly accountId: string;
	/** Its first environment. Deprecated: read `environments`. */
	readonly environment?: SandboxEgressEnvironment;
	/** Its environments, in order. */
	readonly environments: readonly SandboxEgressEnvironmentRef[];
	readonly protectedVariables: readonly SandboxProtectedVariable[];
	/** Its environments' grants, which it has too. */
	readonly environmentGrants: readonly EgressGrant[];
	/** Its own grants, on top of its environments'. */
	readonly grants: readonly EgressGrant[];
	/** Newest first; Kantel keeps the newest 1000. */
	readonly entries: readonly EgressEntry[];
	/** For `GET /egress` with this `sandboxId`: its `follow`, for what arrives after this. */
	readonly followCursor?: string;
	/** True while its machine runs, or may (in `error`), and its host hasn't said it has its latest rules, so it may go by earlier ones: they are sent until the host has them. Otherwise absent, as from a Kantel from before this. */
	readonly pending?: boolean;
}

/** Its first environment. Deprecated: read `environments`. */
export interface SandboxEgressEnvironment {
	readonly id: string;
	readonly name: string;
}

export interface SandboxEgressEnvironmentRef {
	readonly id: string;
	readonly name: string;
}

export interface SandboxEgressQuery {
	/** At most this many entries; default 100. */
	readonly limit?: number;
}

/** One of a sandbox's environments. */
export interface SandboxEnvironment {
	readonly id: string;
	readonly name: string;
	/** What of an environment a sandbox doesn't take from it. */
	readonly shadowed: SandboxEnvironmentShadowed;
	/** Some of its secret files and repositories aren't set up yet: a running sandbox's are being set up, unless `pendingUntilStart`, and any other's are when it next runs. */
	readonly pending: boolean;
	/** True where the sandbox runs and what is `pending` is set up only the next time it starts, as it couldn't be now (a `sandbox.degraded` event says what failed). Otherwise absent, as from a Kantel from before this. */
	readonly pendingUntilStart?: boolean;
}

/** A sandbox's environments, and what each gives it. */
export interface SandboxEnvironments {
	readonly sandboxId: string;
	/** In order: where two set the same variable, file, repository path or Git signing key, the later one wins. */
	readonly environments: readonly SandboxEnvironment[];
	/** The host-side Git signing key active on a sandbox. */
	readonly gitSigning?: SandboxGitSigning;
	/** True while its machine runs, or may (in `error`), and its host hasn't said it has the grants, protected variables and Git signing key these give it, so it may go by earlier ones: they are sent until the host has them. Otherwise absent, as from a Kantel from before this. */
	readonly rulesPending?: boolean;
}

/** What of an environment a sandbox doesn't take from it. */
export interface SandboxEnvironmentShadowed {
	/** Its variables a later environment, or the sandbox's own env, sets instead. */
	readonly variables: readonly string[];
	/** Its secret files' paths a later environment writes instead. */
	readonly files: readonly string[];
	/** Its repositories' paths a later environment clones into instead. */
	readonly repos: readonly string[];
	/** True when a later environment's Git signing key shadows this one's. */
	readonly gitSigning?: boolean;
}

/** The host-side Git signing key active on a sandbox. */
export interface SandboxGitSigning {
	/** The environment supplying the active signing key. */
	readonly environmentId: string;
	/** OpenPGP (`gpg`) or OpenSSH (`ssh`, SSHSIG with the `git` namespace). */
	readonly format: GitSigningFormat;
	readonly keyId: string;
	readonly fingerprint: string;
	readonly allowedEmails: readonly string[];
}

/** `degraded`: the machine is up but its host can't fully reach it; it keeps running. `unresponsive`: it is running, but its guest agent has stopped answering its host (out of memory, say; its `reason` says why), so its commands and files are refused at once (`sandbox_unresponsive`) rather than left to hang. Recover it (a restart that keeps its disk), or stop and start it; it is `ok` again by itself should its agent answer first. */
export type SandboxHealth = "ok" | "degraded" | "unresponsive";

/** A mount of a sandbox's, and whether its files are in place. */
export interface SandboxMount {
	readonly path: string;
	readonly source: MountSource;
	/** `pending`: its host is still putting it in place. `ready`: its files are there. `failed`: they aren't, and `error` says why; the sandbox runs without it. */
	readonly status: MountStatus;
	/** Why it is `failed`, in words. */
	readonly error?: string;
}

/** A move to another host under way (its `state` is `moving`). */
export interface SandboxMove {
	/** `copying`: its disk and sticky disks are being copied to the new host (a running sandbox's as it runs, so it still runs commands). `stopping`: a running sandbox is being stopped, its processes ending. `final-copy`: what it wrote since its first copy is being copied. `starting`: they are there, and it is starting on it. */
	readonly phase: "copying" | "stopping" | "final-copy" | "starting";
	/** The host it is moving to, where the caller may know it, once chosen. */
	readonly hostId?: string;
	/** Whether its memory moves too, so it carries on where it left off on the new host: asked for (the default), and the hosts' CPU and runtime match. `false`: it boots on its disk there, its running programs ending (`restartReason` says why, where it had memory that might have moved). Said once its new host is chosen, before anything is copied. */
	readonly keepMemory: boolean;
	/** Why its memory doesn't move with it although it was asked to: the new host's CPU or runtime differs from its host's, or a host can't move memory yet. */
	readonly restartReason?: string;
	/** Epoch milliseconds, UTC. */
	readonly startedAt: number;
}

/** Its last move to another host: when it ran there (`at`), and whether its memory went with it. Absent from a sandbox never moved, and from one moved before Kantel kept it. */
export interface SandboxMoved {
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** Its memory moved with it, so its programs carried on; `false`, it booted on its disk there. */
	readonly keptMemory: boolean;
	/** Why its memory didn't move with it although that was asked for, as its `move` said. */
	readonly restartReason?: string;
}

/** A move's dry run (`GET /sandboxes/{sandboxId}/move`): where a move may take it, and what each way does with its memory. */
export interface SandboxMovePlan {
	/** Each host it may move to now, as the scheduler would place it (room and all), with what a move there does with its memory and the pause it takes. Absent where its hosts can't say, or the caller may not know its host. */
	readonly targets?: readonly SandboxMoveTarget[];
}

export interface SandboxMoveTarget {
	/** A host it may move to now. */
	readonly hostId: string;
	/** A move there keeps its memory (the hosts' CPU and runtime match), so it carries on there; `false`, it restarts there, booting on its disk. */
	readonly keepsMemory: boolean;
	/** Why a move there restarts it, where it has memory that might have moved. */
	readonly restartReason?: string;
	/** Where it keeps its memory, about how long it is paused for it: its memory's size (`memoryBytes`) over the link's rate (`bytesPerSecond`), in milliseconds. A restart's pause is only its stop, the blocks it wrote since its first copy and its boot. */
	readonly pauseMs?: number;
	/** Where it keeps its memory, the memory a move copies: a running sandbox's resident memory (what its guest has touched; the rest is zero, and costs nothing), a paused one's memory file. */
	readonly memoryBytes?: number;
	/** The rate `pauseMs` is estimated at: the rate the new host's last fetch from its host ran at (or the other way), as the hosts measure it, else 1 Gbit/s (`rateMeasured` false). */
	readonly bytesPerSecond?: number;
	/** `bytesPerSecond` was measured by the hosts, rather than assumed. */
	readonly rateMeasured?: boolean;
}

/** What to do first about a sandbox that isn't working. `resume`: it is in `error`, and a resume keeps the most: its disk, any memory it was paused with, and its machine where that still runs. If the resume fails too, `recover` it, which boots it from its disk without its memory. `recover`: it is running, but its guest agent doesn't answer. `delete`: nothing can start it again, or a delete of it failed partway. `wait`: its host no longer has it, so a resume or a recovery fails until whoever runs the host puts that right; a fork of its newest snapshot, if it has one, starts without it. Later versions may add others. */
export type SandboxNextStep = "resume" | "recover" | "delete" | "wait";

/** The `details` of the `conflict` (409) a call that needs a running sandbox (commands, files, ports, file URLs, archives) answers when the sandbox isn't running. A call made while it is starting waits for it, up to 60 seconds, before it answers `sandbox_starting`. Kantel never resumes a stopped sandbox for such a call. */
export interface SandboxNotRunning {
	/** Why a call that needs a running sandbox was refused. `sandbox_starting`: it was still starting when the call's wait for it ran out; send the call again. `sandbox_stopping`, `sandbox_stopped`, `sandbox_paused`, `sandbox_error`: resume it (`POST /sandboxes/{sandboxId}/resume`), then send the call again. `sandbox_deleting`: it is being deleted. `sandbox_unresponsive`: it is running, but its guest agent doesn't answer (its `health` is `unresponsive`; `stopReason` says why, such as out of memory): recover it (`POST /sandboxes/{sandboxId}/recover`, a restart that keeps its disk), or wait for the agent to answer again. `sandbox_lost`: its host was lost (its state is `lost`); it can only be deleted. */
	readonly code: SandboxNotRunningCode;
	readonly sandboxId: string;
	/** `starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. `moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then started there; commands and file calls wait for it as they do for a start, except while a running sandbox's first copy is made (`copying`), when it still runs them. `stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like `stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. `deleting`, `deleted`: erased for good, with its snapshots. */
	readonly state: SandboxState;
	/** Why it stopped, paused or failed, where Kantel recorded it (the sandbox's `reason`): `auto-stop` when its auto-stop time came, `idle-stop` when it went `idleStopMinutes` without use, a rule's reason when Kantel stopped it, or what failed. A stop someone asked for has none. Not `details.reason`, which is a placement's. */
	readonly stopReason?: string;
	/** What to do, in words, such as `Resume it with kantel resume sbx_4kq9x2mt or POST /v1/sandboxes/sbx_4kq9x2mt/resume, then try again`. */
	readonly hint: string;
	/** What to do first about a sandbox that isn't working. `resume`: it is in `error`, and a resume keeps the most: its disk, any memory it was paused with, and its machine where that still runs. If the resume fails too, `recover` it, which boots it from its disk without its memory. `recover`: it is running, but its guest agent doesn't answer. `delete`: nothing can start it again, or a delete of it failed partway. `wait`: its host no longer has it, so a resume or a recovery fails until whoever runs the host puts that right; a fork of its newest snapshot, if it has one, starts without it. Later versions may add others. */
	readonly nextStep?: SandboxNextStep;
}

/** Why a call that needs a running sandbox was refused. `sandbox_starting`: it was still starting when the call's wait for it ran out; send the call again. `sandbox_stopping`, `sandbox_stopped`, `sandbox_paused`, `sandbox_error`: resume it (`POST /sandboxes/{sandboxId}/resume`), then send the call again. `sandbox_deleting`: it is being deleted. `sandbox_unresponsive`: it is running, but its guest agent doesn't answer (its `health` is `unresponsive`; `stopReason` says why, such as out of memory): recover it (`POST /sandboxes/{sandboxId}/recover`, a restart that keeps its disk), or wait for the agent to answer again. `sandbox_lost`: its host was lost (its state is `lost`); it can only be deleted. */
export type SandboxNotRunningCode =
	| "sandbox_starting"
	| "sandbox_stopping"
	| "sandbox_stopped"
	| "sandbox_paused"
	| "sandbox_error"
	| "sandbox_deleting"
	| "sandbox_unresponsive"
	| "sandbox_lost";

/** What becomes of a sandbox when its host stays disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`). `lost` (the default): it moves to `lost`, with a `sandbox.lost` event, and can only be deleted. `recreate`: it is made again under the same ID on another connected host in its pool, from its newest saved snapshot, and comes back running if it was running or starting, and stopped otherwise, with a `sandbox.recreated` event naming the snapshot. What it did since that snapshot is gone with its host. It is lost instead (`sandbox.lost`, its `reason` saying why) when it has no saved snapshot another host in its pool holds or can fetch, when no other host in its pool can take it, or when it is an isolate or kept to its host (its create named one). Its old host deletes its copy if it comes back, before it is used. */
export type SandboxOnHostLost = "recreate" | "lost";

export interface SandboxPage {
	readonly items: readonly Sandbox[];
	/** Present when more items follow. */
	readonly nextCursor?: string;
}

export interface SandboxProcess {
	readonly pid: number;
	/** Its command line, its arguments joined by spaces (at most 1 KiB of it), or its name in brackets where it has none, as `ps` writes a kernel thread's. */
	readonly command: string;
	/** Its CPU over a short sample, as a share of one vCPU in percent: 150 is one and a half. */
	readonly cpuPercent: number;
	/** Its resident memory (RSS). */
	readonly memoryBytes: number;
}

export interface SandboxProcessesQuery {
	/** How many to list: default 10, at most 50. */
	readonly limit?: number;
}

export interface SandboxProcessList {
	/** By CPU, then memory, most first. */
	readonly items: readonly SandboxProcess[];
	/** How many processes the sandbox has. */
	readonly total: number;
}

/** A protected variable as one sandbox has it: never its value. */
export interface SandboxProtectedVariable {
	readonly name: string;
	/** The first 8 characters of its placeholder, such as `kph_7Qx2`. */
	readonly placeholderPrefix: string;
	readonly bindings: readonly DestinationBinding[];
	/** The environment whose value it takes. */
	readonly environmentId?: string;
}

export interface SandboxReadings {
	readonly sandboxId: string;
	/** As `SandboxUsage`'s. */
	readonly memLimitBytes?: number;
	/** As `SandboxUsage`'s. */
	readonly diskTotalBytes?: number;
	/** The sandbox's readings as they came, for a live graph: poll with `since` set to the last point's `at` for only the newer ones. */
	readonly series: SandboxUsageSeries;
}

export interface SandboxReadingsList {
	readonly items: readonly SandboxReadings[];
}

export interface SandboxReadingsQuery {
	/** Each sandbox to read, by ID, with the time (epoch milliseconds) its points are wanted after: `since.<id>=<time>`. At most 100. */
	readonly since: {
		readonly [key: string]: number;
	};
	/** The account the sandboxes are in, for a quicker answer. One in another account is answered all the same. */
	readonly account?: string;
}

export interface SandboxResources {
	readonly vcpus: number;
	readonly memoryMb: number;
	readonly diskGb: number;
}

export interface SandboxSeriesPoint {
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** CPU utilisation over the interval ending at `at`, 0 to 1 of the sandbox's own vCPUs. */
	readonly cpu: number;
	/** Memory in use at `at`. For a microVM, what its guest counts as used (total less available, page cache not counted), so it falls when the guest frees memory; from a host or VM that can't report that, the memory the VM holds on its host, which stays near its high point. For an isolate, its share of its account's runtime. */
	readonly memUsedBytes: number;
	/** A microVM's own disk in use at `at`, as its guest counts it (df's used). Absent for an isolate, and where the host or the guest's agent doesn't send it. */
	readonly diskUsedBytes?: number;
	/** The share of the interval ending at `at` in which at least one of a microVM's tasks waited on IO (its guest kernel's IO pressure, `some`). Absent where the guest has no pressure figures. */
	readonly ioPressure?: number;
	/** How many processes a microVM's kernel had killed for memory since it booted, at `at`. Absent where its guest's agent doesn't send it or didn't answer in time. */
	readonly oomKills?: number;
	/** A microVM's memory pressure at `at`: the share of the 10 seconds before it in which at least one of its tasks was stalled waiting for memory (`some` avg10). Absent where the guest has no pressure figures. */
	readonly memPressureSome?: number;
	/** As `memPressureSome`, for the share in which every task that wanted to run was stalled (`full` avg10). */
	readonly memPressureFull?: number;
}

/** The vCPUs and memory a sandbox asked for: the shape it was made with (a fork, its source's), and once its host places it, what it runs as. Known from the moment it's made, before its host says what it got (`resources`, with its disk). Absent: made by a named size and not yet placed, or made before shapes. */
export interface SandboxShape {
	/** vCPUs: 0 for an isolate, which shares its account's VM's CPU. */
	readonly vcpus: number;
	readonly memoryMb: number;
}

/** What a new sandbox gets. A microVM restores a template snapshot on its host: by default the one its host keeps for its vCPU count, whatever its memory and disk, so a shape off the presets is as fast as a preset once that count's template is made. A host with shared templates turned off keeps one per preset, and a shape off the presets boots from scratch. */
export interface SandboxShapeInput {
	/** A microVM's vCPUs. An isolate has none of its own: it shares its account's VM's CPU. */
	readonly vcpus?: number;
	/** Memory in MB. An isolate takes 128 to 512 in steps of 64; a microVM up to what a host offers (`getSandboxShapes`). Needed unless `diskGb` is given alone. */
	readonly memoryMb?: number;
	/** A microVM's disk in GB, chosen apart from its vCPUs and memory, within `getSandboxShapes`' `microvm.diskGb`. Alone (with `size` or neither), the vCPUs and memory are that size's or the default's. Default: the disk its host gives the shape. Not for an isolate. With `from`, the snapshot's disk grown to this once the sandbox runs: at least the snapshot's disk (`resources.diskGb`), and only from a snapshot of the disk alone, since one that holds its sandbox's memory keeps that machine's disk. Without it, a sandbox made from a snapshot has the snapshot's disk. */
	readonly diskGb?: number;
}

/** What a new sandbox in the account may be: the ranges its hosts offer, their presets and the rates. */
export interface SandboxShapes {
	readonly isolate: IsolateShapes;
	/** Absent when no host the account may use runs microVMs. `diskGb` is the disk a microVM may ask for (`resources.diskGb`), whatever its vCPUs and memory: within the hosts' limits and the free disk they last reported, its `default` the default preset's. A sandbox no host has the free disk for now goes to `error` with `placementReason` `insufficient_capacity`. `diskGb` is absent when no host takes a disk off its presets, or none has the free disk for its least. */
	readonly microvm?: MicrovmShapes;
	/** What an hour costs, per vCPU and GB; absent where the deployment has set no prices of its own, and a `Cost` is then no real price. */
	readonly rates?: ShapeRates;
}

export interface SandboxShapesQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** The shapes a sandbox pinned to this host (`CreateSandboxBody.host`, its ID or name) may be, from that host alone. Default: from every host the account's sandboxes may use. */
	readonly host?: string;
	/** The shapes a sandbox in this pool (`CreateSandboxBody.pool`, its ID or name) may be, from its hosts. Default: from the hosts a create naming no pool may use, in the default pools. */
	readonly pool?: string;
	/** The shapes a sandbox with these `CreateSandboxBody.hostLabels` may be, from the hosts with every one: `hostLabel.site=home`. */
	readonly hostLabel?: {
		readonly [key: string]: string;
	};
}

/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
export type SandboxSizeName = "small" | "default" | "large" | "xlarge";

/** What it was made from. */
export interface SandboxSource {
	readonly snapshotId?: string;
	/** Set when it was forked from another sandbox. */
	readonly sandboxId?: string;
}

/** How its machine's latest start (a create, fork, start or resume) took its time, phase by phase, as its host measured it: a slow disk phase is a full copy of its disk, a slow boot or agent phase a busy host. microVMs only, and only from a host that reports it. */
export interface SandboxStartup {
	/** How its disk was made: `reflink`, a clone of the snapshot's disk that shares its blocks (at once, on a host whose disk is XFS or btrfs); `copy`, a full copy of the snapshot's data (a host on ext4, which has no reflinks); `move`, a live fork's own snapshot's disk; `new`, an empty disk. Absent when it kept its own (a resume). */
	readonly disk?: "reflink" | "copy" | "move" | "new";
	/** Making its disk, in milliseconds. */
	readonly diskMs: number;
	/** For a sandbox made from a saved snapshot on a host that didn't hold it: its host fetching the snapshot's disk from another host in its pool first, in milliseconds, until the host reported it (each 15 seconds or so). Not in `hostMs`. */
	readonly fetchMs?: number;
	/** For a sandbox made from a snapshot that holds memory: whether its memory was restored, its processes carrying on (`true`), or it booted on the snapshot's disk alone (`false`), on a host whose copy of the snapshot has no memory it can restore (another CPU or runtime, or its memory not fetched yet). */
	readonly restoredMemory?: boolean;
	/** For a fork of a running sandbox: the live snapshot of its source it was made from. */
	readonly snapshotMs?: number;
	/** Its machine booted, or its snapshot loaded into it (a restore with memory), in milliseconds. */
	readonly bootMs: number;
	/** From then until its guest agent answered, in milliseconds: on a cold boot, the guest's kernel and init too. */
	readonly agentMs: number;
	/** The whole start on its host, in milliseconds: these phases and the rest (its network, identity and mounts). */
	readonly hostMs: number;
	/** From Kantel's call to its host until the host answered, in milliseconds, its fetch (`fetchMs`) included. Well over `hostMs` and `fetchMs` is time on the way to and from the host, not on it. */
	readonly totalMs: number;
}

/** `starting`: being placed and booted. `running`: commands run now. `stopping`: its disk is being saved. `moving`: being moved to another host (`POST /sandboxes/{sandboxId}/move`; its `move` says how far), then started there; commands and file calls wait for it as they do for a start, except while a running sandbox's first copy is made (`copying`), when it still runs them. `stopped`: no machine; its disk is kept as its newest snapshot, and running programs are gone. `paused`: like `stopped`, but its memory is kept too, so `resume` carries on where it left off (microVMs only). `error`: the last operation failed or the machine was lost; its `nextStep` says what to do. `lost`: its host stayed disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`, 5 minutes by default), so Kantel no longer counts on its machine or disk; the host deletes it if it comes back, and the only call it takes is a delete. A sandbox whose `onHostLost` is `recreate` is made again on another host instead, where it can be. `deleting`, `deleted`: erased for good, with its snapshots. */
export type SandboxState =
	| "starting"
	| "running"
	| "stopping"
	| "stopped"
	| "paused"
	| "moving"
	| "error"
	| "lost"
	| "deleting"
	| "deleted";

export interface SandboxStickyDisk {
	readonly diskId: string;
	readonly name: string;
	readonly path: string;
	/** The version its copy was cloned from; absent for an empty disk. */
	readonly version?: string;
	readonly state: "pending" | "mounted" | "failed";
	readonly reason?: string;
}

export interface SandboxStickyDiskInput {
	/** The sticky disk, by ID or name. */
	readonly disk: string;
	/** Where it is mounted in the sandbox, such as `/var/lib/ci`: absolute, not `/` or a system directory. */
	readonly path: string;
}

/** The template a sandbox was made from. */
export interface SandboxTemplate {
	/** The template's ID, `tpl_…`. */
	readonly id: string;
	readonly name: string;
	/** The template's version it was made from. */
	readonly version: number;
	/** The template snapshot it started from, `tsn_…`; absent for a fresh boot. */
	readonly snapshotId?: string;
	/** `snapshot`: it started from the template's built snapshot. `boot`: none was ready, so it booted the template's image and ran its setup itself (a custom image: the one its build made). */
	readonly start: "snapshot" | "boot";
}

/** `isolate`: a V8 isolate running just-bash, a bash written in TypeScript, over files kept in `/workspace`. Starts in milliseconds and costs almost nothing. It has curl, jq, grep, rg, sed, awk and the usual text tools, and `node` (JavaScript and TypeScript, no npm packages) and `python` (Pyodide: the standard library and numpy, no pip install) where its `capabilities` say so (`javascript`, `python`), but no git, package manager or other program of its own, no Docker, desktop, ports or SSH. It can be upgraded to a microVM in place. `microvm`: a Firecracker microVM with a full Linux, root, Docker and `/dev/kvm` inside, a desktop, a browser and SSH. */
export type SandboxType = "isolate" | "microvm";

/** A microVM that was an isolate until `at`, when it was upgraded with its ID, files and settings. */
export interface SandboxUpgrade {
	/** `isolate`: a V8 isolate running just-bash, a bash written in TypeScript, over files kept in `/workspace`. Starts in milliseconds and costs almost nothing. It has curl, jq, grep, rg, sed, awk and the usual text tools, and `node` (JavaScript and TypeScript, no npm packages) and `python` (Pyodide: the standard library and numpy, no pip install) where its `capabilities` say so (`javascript`, `python`), but no git, package manager or other program of its own, no Docker, desktop, ports or SSH. It can be upgraded to a microVM in place. `microvm`: a Firecracker microVM with a full Linux, root, Docker and `/dev/kvm` inside, a desktop, a browser and SSH. */
	readonly type: SandboxType;
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** The snapshot its microVM was started from (`upgradeSandbox`'s `from`). */
	readonly snapshotId?: string;
}

export interface SandboxUsage {
	readonly sandboxId: string;
	readonly intervalSeconds: number;
	readonly points: readonly SandboxUsagePoint[];
	readonly totals: {
		readonly runningSeconds: number;
		readonly cpuSeconds: number;
		/** What a sandbox costs at the deployment's rates. A deployment that has set none (`getSandboxShapes` then answers no `rates`) works it out from placeholder ones, which are not real prices. */
		readonly cost: Cost;
	};
	/** The memory it may use, when its host reports it or its size sets it. */
	readonly memLimitBytes?: number;
	/** Its own disk's size, as its guest counts it, when its host sends disk figures. */
	readonly diskTotalBytes?: number;
	/** The most memory it has used in one reading since it was made (5 s apart from a current host), kept after the readings themselves are gone and after it is deleted. Absent until a reading is kept. */
	readonly peakMemoryBytes?: number;
	/** Epoch milliseconds, UTC. */
	readonly peakMemoryAt?: number;
	/** Its highest CPU utilisation in one reading since it was made, 0 to 1 of its own vCPUs. */
	readonly peakCpu?: number;
	/** The sandbox's readings as they came, for a live graph: poll with `since` set to the last point's `at` for only the newer ones. */
	readonly series: SandboxUsageSeries;
	/** A microVM's newest memory figures from inside its guest, as of `at`: each absent where its guest's agent doesn't send it (an image from before them) or its kernel has none. */
	readonly memory?: GuestMemory;
}

/** One interval's means, and its highest CPU and memory. A sandbox keeps a day of 5-minute means and hourly ones for the six days before, so an interval within the day can be as fine as 5 minutes, and one before it is an hour's mean at best. */
export interface SandboxUsagePoint {
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	/** CPU utilisation over the interval. */
	readonly cpu: number;
	readonly memoryMb: number;
	/** The highest CPU reading in the interval, where `measured`. From a mean kept before peaks were, its mean. */
	readonly cpuMax?: number;
	/** The most memory in use in one reading in the interval, where `measured`: a sandbox's peak can be twice its mean or more, so size it from this. From a mean kept before peaks were, its mean. */
	readonly memoryMbMax?: number;
	readonly runningSeconds: number;
	readonly cost: number;
	/** Whether any kept reading covers the interval: false where there is none (stopped, or older than the week kept), and `cpu` and `memoryMb` are then 0 for want of a figure, not measured as 0. Absent from a gateway before it. */
	readonly measured?: boolean;
	/** The sandbox's own disk in use, its mean over the interval; absent where its host doesn't send it. */
	readonly diskUsedBytes?: number;
	/** The share of the interval in which at least one of its tasks waited on IO, its mean; absent where its guest has no pressure figures. */
	readonly ioPressure?: number;
}

/** The sandbox's readings as they came, for a live graph: poll with `since` set to the last point's `at` for only the newer ones. */
export interface SandboxUsageSeries {
	/** How far apart the points are: 5000 from a host that sends its readings, longer from one that doesn't yet. */
	readonly intervalMs: number;
	/** Oldest first, at most the last hour; with `since`, only those after it. */
	readonly points: readonly SandboxSeriesPoint[];
}

/** `private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member of its organisation may. A personal account's sandboxes are always `private`. */
export type SandboxVisibility = "private" | "organisation";

export interface SaveSnapshotBody {
	readonly name: string;
	/** The sandbox to save, running or stopped. */
	readonly sandboxId: string;
	/** Save this snapshot of the sandbox's history. Default: its state now. */
	readonly snapshotId?: string;
	readonly description?: string;
	/** Your own key-value pairs (at most 20, values up to 500 characters), such as `git.base` for the commit a checkout in it is at. Kantel keeps them as given. */
	readonly labels?: {
		readonly [key: string]: string;
	};
	/** Replace a saved snapshot of the same name. */
	readonly replace?: boolean;
	/** The least memory, in MB, a sandbox made or forked from this snapshot may have, such as 16384 for a monorepo whose type-check needs 13 GB: a create or fork asking for less, by size or `resources`, is refused (`invalid`) before anything is made. A microVM's only. Default: a replace keeps the least of the snapshot it replaces, else none; 0 is none. */
	readonly minMemoryMb?: number;
	/** Saving a running microVM: keep its memory as well as its disk, so a sandbox made from the snapshot carries on where it left off instead of booting, on the same machine size only. Default false: the disk alone, which is several GB smaller and makes sandboxes of any size. A stopped sandbox or a snapshot of its history is saved as that snapshot is. */
	readonly memory?: boolean;
}

export type ScanSeverity = "critical" | "high" | "medium" | "low" | "unknown";

export interface SetBucketSourceCredentialsBody {
	/** Write-only: kept encrypted, given only to the host of a sandbox that mounts the bucket, never answered. */
	readonly credentials: BucketCredentials;
}

/** `encoding` says how `content` is written: `utf8` (the default) or `base64`. */
export interface SetEnvironmentFileBody {
	/** Absolute, or relative to `/home/user`. */
	readonly path: string;
	/** Default 384 (0o600). */
	readonly mode?: number;
	/** At most 1 MiB, in `encoding`. Required for a new file; left out, the file keeps its contents. */
	readonly content?: string;
	readonly encoding?: FileEncoding;
}

/** Sets or rotates an environment's host-side Git signing key, or updates its allowed emails. */
export interface SetEnvironmentGitSigningBody {
	/** OpenPGP (`gpg`) or OpenSSH (`ssh`, SSHSIG with the `git` namespace). */
	readonly format?: GitSigningFormat;
	/** ASCII-armored OpenPGP secret key or OpenSSH private key. Sealed at rest and never shown again. Leave out to update `allowedEmails` while keeping the stored key. */
	readonly privateKey?: string;
	/** Passphrase to unlock the private key, if encrypted. Sealed at rest and never shown again. */
	readonly passphrase?: string;
	/** Committer/tagger email addresses permitted to sign with this key. For GPG keys, defaults to the key's User ID email addresses if omitted. */
	readonly allowedEmails?: readonly string[];
}

export interface SetEnvironmentVariableBody {
	/** Default false. */
	readonly protected?: boolean;
	/** Required for a new variable and when it becomes protected or plain. Left out on a protected one, it keeps its value (to change its bindings); a new value for a protected one is a rotation. */
	readonly value?: string;
	/** A protected variable's destinations, at least one. Left out, a protected one keeps its own. */
	readonly bindings?: readonly DestinationBinding[];
}

export interface SetPublicUrlBody {
	/** An http(s) origin, such as `https://kantel.example.com`; `null` goes back to the deployment's own. */
	readonly publicUrl: string | null;
}

export interface ShapePreset {
	/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
	readonly name: SandboxSizeName;
	readonly vcpus: number;
	readonly memoryMb: number;
	/** The disk the host gives a fresh sandbox of this size. One made from a snapshot keeps that snapshot's disk, or a bigger one asked for with `resources.diskGb`. */
	readonly diskGb: number;
}

export interface ShapeRange {
	readonly min: number;
	readonly max: number;
	readonly step: number;
	readonly default: number;
}

/** What an hour costs, per vCPU and GB; absent where the deployment has set no prices of its own, and a `Cost` is then no real price. */
export interface ShapeRates {
	readonly currency: string;
	readonly microvmPerVcpuHour: number;
	readonly microvmPerGbHour: number;
	readonly isolatePerGbHour: number;
}

export interface Snapshot {
	/** The snapshot's ID, such as `snap_2h8d6f`. */
	readonly id: string;
	readonly accountId: string;
	/** `automatic`: one of a sandbox's own history, taken at each stop or pause and when asked for; the newest is what a resume, or a fork of a stopped sandbox, uses, and older ones expire. `saved`: kept under a name until deleted, and usable as a template for new sandboxes, even after its sandbox is deleted. */
	readonly kind: SnapshotKind;
	/** A saved snapshot's name, unique in its account. */
	readonly name?: string;
	readonly description?: string;
	/** Your own key-value pairs (at most 20, values up to 500 characters), such as `git.base` for the commit a checkout in it is at. Kantel keeps them as given. */
	readonly labels?: {
		readonly [key: string]: string;
	};
	/** The sandbox it was taken of; absent once that is deleted. */
	readonly sandboxId?: string;
	/** Only on a saved snapshot in a list (`listSnapshots`) that has a `sandboxId`: that sandbox's name, empty where the caller may not read the sandbox. Absent from a gateway before it. */
	readonly sandboxName?: string;
	/** `isolate`: a V8 isolate running just-bash, a bash written in TypeScript, over files kept in `/workspace`. Starts in milliseconds and costs almost nothing. It has curl, jq, grep, rg, sed, awk and the usual text tools, and `node` (JavaScript and TypeScript, no npm packages) and `python` (Pyodide: the standard library and numpy, no pip install) where its `capabilities` say so (`javascript`, `python`), but no git, package manager or other program of its own, no Docker, desktop, ports or SSH. It can be upgraded to a microVM in place. `microvm`: a Firecracker microVM with a full Linux, root, Docker and `/dev/kvm` inside, a desktop, a browser and SSH. */
	readonly sandboxType: SandboxType;
	readonly state: SnapshotState;
	/** What took it: `stop` a stop or a pause, `manual` someone who asked, `save` a saved snapshot. `periodic` is one taken as it ran, which Kantel doesn't do now. */
	readonly trigger?: "periodic" | "stop" | "manual" | "save";
	/** Whether it holds the sandbox's memory as well as its disk (a pause). */
	readonly memory: boolean;
	/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
	readonly size?: SandboxSizeName;
	readonly resources?: SandboxResources;
	/** A saved microVM snapshot's least memory, in MB, as its save gave it (`SaveSnapshotBody.minMemoryMb`): a create or fork from it with less is refused (`invalid`) before anything is made, rather than started on a machine its work can't run in. Absent: any. */
	readonly minMemoryMb?: number;
	/** The space it takes on its host's disk now, kept up to date from what the host measures: the blocks its files have allocated, each file linked into several snapshots counted once, for one of them (a saved snapshot before an automatic one, then the oldest). So a saved snapshot kept from a sandbox's history counts the files it shares with its source, and its source only what is its own; a size can change when a snapshot it shares files with is deleted. A copy that shares disk blocks without sharing the file (a reflinked copy) counts in full. Memory not yet written to the disk counts nothing. Absent while it is unknown. */
	readonly sizeBytes?: number;
	/** How many sandboxes were made or forked from it, or upgraded into it, deleted ones included. Absent from a gateway before it. */
	readonly uses?: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** When the state it holds was taken, in milliseconds. `createdAt` (when it was taken or saved), except for a saved snapshot copied from an earlier one (a stopped sandbox's newest, or `snapshotId` from its history), which keeps that one's time. Absent for a saved snapshot from before this was kept. */
	readonly takenAt?: number;
	readonly createdBy?: CreatedBy;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt?: number;
	/** The base image a sandbox's (or a snapshot's) root file system is, and how far behind it is. A running sandbox is never patched underneath: an outdated one stays on its base until it is restarted on the latest (`restartSandboxOnLatest`) or made again. Experimental: present only where the deployment has image patching on (`KANTEL_IMAGE_PATCHING`) and knows the version. */
	readonly base?: SandboxBase;
	/** The pool it belongs to (`Pool`): its host's when it was taken. A sandbox made or forked from it goes only in that pool. Absent for one taken before pools, which is in the pool of the host holding it. */
	readonly poolId?: string;
	/** Only in a saved snapshot's details (`getSnapshot`), and in a list asked for them (`listSnapshots` with `hosts`): the hosts it is on, the one it was taken on first, then each with a copy, or fetching one, as they last reported: none until its host has reported it, usually within a minute of the save. An isolate's is listed on the host it was taken on. Kantel keeps a saved snapshot on two hosts of its pool where the account's `snapshotCopies` is on and the pool has two or more that can hold it. */
	readonly hosts?: readonly SnapshotHost[];
}

export interface SnapshotFilesQuery {
	/** A directory; default a microVM's `/home/user` or an isolate's `/workspace`. */
	readonly path?: string;
	/** At most this many; default 50. */
	readonly limit?: number;
	/** A previous page's `nextCursor`. */
	readonly cursor?: string;
}

/** A host a saved snapshot is on (`Snapshot.hosts`). */
export interface SnapshotHost {
	/** The host; absent where the caller may not be told it (a shared host). */
	readonly hostId?: string;
	/** Its name, where `hostId` is given. */
	readonly hostName?: string;
	/** `held`: the host has the snapshot's disk. `fetching`: it is copying it from another host. */
	readonly state: "held" | "fetching";
	/** Whether a sandbox made from it there restores its memory: on the host it was taken on, or a copy whose memory came too, which a host fetches only where it restores. Always false for a snapshot without memory. */
	readonly memory: boolean;
}

/** `automatic`: one of a sandbox's own history, taken at each stop or pause and when asked for; the newest is what a resume, or a fork of a stopped sandbox, uses, and older ones expire. `saved`: kept under a name until deleted, and usable as a template for new sandboxes, even after its sandbox is deleted. */
export type SnapshotKind = "automatic" | "saved";

export interface SnapshotPage {
	readonly items: readonly Snapshot[];
	/** Present when more items follow. */
	readonly nextCursor?: string;
}

export type SnapshotState = "creating" | "ready" | "failed" | "deleting";

export interface SshAccess {
	/** The SSH gateway's host name. */
	readonly host: string;
	readonly port: number;
	/** Names the sandbox to the gateway. */
	readonly user: string;
	/** A command line that connects, such as `ssh -p 2222 sbx_4kq9x2mt@ssh.example`. */
	readonly command: string;
	/** When there is no SSH gateway to dial: a WebSocket URL carrying the sandbox's SSH as binary frames, for an `ssh -o ProxyCommand=…` (`kantel ssh-proxy` is one). Anyone holding it can start a connection until `expiresAt`. */
	readonly proxyUrl?: string;
	/** When Kantel made the key pair: its private key, shown once. */
	readonly privateKey?: string;
	readonly hostKeyFingerprint?: string;
	/** Epoch milliseconds, UTC. */
	readonly expiresAt: number;
}

export interface SshAccessBody {
	/** An OpenSSH public key to let in. Absent: Kantel makes a key pair for this access. */
	readonly publicKey?: string;
	/** How long a connection can be started with this access; one started in time stays open. Default 10. */
	readonly ttlMinutes?: number;
}

export interface StartDeviceLoginBody {
	/** What is signing in, shown to the person who approves it and given to its key: `kantel on build-01`. */
	readonly clientName?: string;
	/** Ask for a personal access token, which acts in every account its approver belongs to, rather than an API key in one account. Default false, for a device from before personal tokens. */
	readonly personal?: boolean;
}

export interface StartGithubAppBody {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** The GitHub organization to make the App on, whose runners join its default runner group. Absent: the person's own GitHub account, with runners on each job's repository. */
	readonly owner?: string;
}

export interface StartSandboxBody {
	/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
	readonly size?: SandboxSizeName;
	/** Answer once it is `running` (or `error`). */
	readonly wait?: boolean;
	/** Whether a paused sandbox's memory may be let go. `false` refuses to start a paused one (`conflict`, with `details.code` `sandbox_paused`), which `resume` carries on instead; any other state starts as usual. Default `true`, as every start did before this field. */
	readonly dropMemory?: boolean;
}

/** A named, versioned disk, attached to microVMs at a path. Each sandbox gets its own copy-on-write copy of the newest version its host has (an empty disk at first), writes what it likes, and its writes go when it does unless it is committed: a commit makes that sandbox's copy the disk's next version. For caches that jobs warm and reuse, such as a pnpm store, Docker's images or a git mirror. Experimental. */
export interface StickyDisk {
	/** The sticky disk's ID, such as `sdk_3m4n5b`. */
	readonly id: string;
	readonly accountId: string;
	/** Lower-case letters, digits and hyphens, unique in the account. */
	readonly name: string;
	readonly description?: string;
	/** Each copy's size: what a sandbox can fill. */
	readonly sizeGb: number;
	/** The newest committed version; absent until one is. */
	readonly head?: string;
	/** The newest 20, newest first; an older gateway has them only on a get. */
	readonly versions?: readonly StickyDiskVersion[];
	/** The pool it belongs to (`Pool`): the one its create named, else the pool of the first sandbox it was attached to. It is attached only to sandboxes in that pool. Absent until then. */
	readonly poolId?: string;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
}

export interface StickyDiskList {
	readonly items: readonly StickyDisk[];
}

export interface StickyDiskVersion {
	/** The version's ID, such as `sdv_3m4n5b`. */
	readonly id: string;
	/** The version it was cloned from; absent for one made empty. */
	readonly parent?: string;
	/** The host it was committed on. */
	readonly hostId: string;
	/** The sandbox it was committed from. */
	readonly sandboxId: string;
	readonly sizeBytes: number;
	/** What it takes on its host's disk, blocks it shares included. */
	readonly allocatedBytes: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
}

export interface StopSandboxBody {
	/** Pause instead: keep its memory as well as its disk (`paused`). microVMs only. Default false. */
	readonly keepMemory?: boolean;
	/** Answer once it is `stopped` or `paused`. */
	readonly wait?: boolean;
}

export interface TakeSnapshotBody {
	readonly description?: string;
	/** Your own key-value pairs (at most 20, values up to 500 characters), such as `git.base` for the commit a checkout in it is at. Kantel keeps them as given. */
	readonly labels?: {
		readonly [key: string]: string;
	};
	/** Keep the running microVM's memory as well as its disk, so a sandbox made from the snapshot carries on where it left off instead of booting, on the same machine size only. Default false: the disk alone, which is several GB smaller and makes sandboxes of any size. */
	readonly memory?: boolean;
}

/** Where an account's telemetry goes: sandbox metrics (`kantel.sandbox.cpu`, `kantel.sandbox.memory_bytes` and `kantel.sandbox.running_seconds`) every 60 seconds, and each lifecycle event as an OTLP log record when it happens. */
export interface TelemetryExport {
	readonly accountId: string;
	/** An OTLP/HTTP collector's base URL; `/v1/metrics` and `/v1/logs` are added. */
	readonly endpoint: string;
	/** The headers sent with each export; values never shown. */
	readonly headerNames: readonly string[];
	readonly signals: readonly ("metrics" | "logs")[];
	readonly lastExport?: TelemetryLastExport;
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
}

export interface TelemetryLastExport {
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	readonly ok: boolean;
	readonly status?: number;
	readonly error?: string;
}

export interface TelemetryTest {
	/** Where an account's telemetry goes: sandbox metrics (`kantel.sandbox.cpu`, `kantel.sandbox.memory_bytes` and `kantel.sandbox.running_seconds`) every 60 seconds, and each lifecycle event as an OTLP log record when it happens. */
	readonly telemetry: TelemetryExport;
	/** What the collector answered to an empty export sent on save. */
	readonly test: TelemetryTestResult;
}

/** What the collector answered to an empty export sent on save. */
export interface TelemetryTestResult {
	readonly ok: boolean;
	readonly status?: number;
	readonly error?: string;
}

/** A microVM profile: image, base, resources, variables, setup and egress, versioned. */
export interface Template {
	/** The template's ID, such as `tpl_4kq9x2mt`. */
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly description?: string;
	/** Its current version; a new spec makes the next. */
	readonly version: number;
	/** A template version's definition, never changed once made. Answered with every default filled in. */
	readonly spec: TemplateSpec;
	readonly build: TemplateBuildStatus;
	/** How many sandboxes were made from it and still exist. */
	readonly sandboxCount: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly updatedAt: number;
	readonly createdBy: CreatedBy;
}

/** The Kantel base image it boots: a channel the deployment publishes (`/v1/template-bases`), or a digest one published. Default: `kantel/sandbox`'s `stable` channel; until that channel publishes a digest, each host's own sandbox image. */
export type TemplateBase = TemplateBaseChannelRef | TemplateBasePinned;

/** A base image's channel and the digests it has published. */
export interface TemplateBaseChannel {
	readonly image: string;
	readonly channel: string;
	/** The digest it publishes now. */
	readonly digest: string;
	/** Epoch milliseconds, UTC. */
	readonly publishedAt: number;
	/** Every digest it has published, newest first. */
	readonly history: readonly TemplateBaseRelease[];
}

/** Follow a channel: rebuilt when it publishes a new digest. */
export interface TemplateBaseChannelRef {
	/** The base image, such as `kantel/sandbox`. */
	readonly image: string;
	/** A channel, such as `stable`. */
	readonly channel: string;
}

export interface TemplateBaseList {
	readonly items: readonly TemplateBaseChannel[];
}

/** Pin an exact digest, one its channels published: never rebuilt for a new release. */
export interface TemplateBasePinned {
	/** The base image, such as `kantel/sandbox`. */
	readonly image: string;
	/** The digest pinned. */
	readonly digest: string;
}

export interface TemplateBaseRelease {
	readonly digest: string;
	/** Epoch milliseconds, UTC. */
	readonly publishedAt: number;
}

/** How far a pinned base is behind its channel. */
export interface TemplateBehind {
	/** How many digests the base's channel has published since the pinned one. */
	readonly releases: number;
	/** Epoch milliseconds, UTC. */
	readonly since: number;
	readonly latestDigest: string;
}

export interface TemplateBuildStatus {
	/** `none`: nothing built yet; sandboxes boot fresh. `stale`: what is built is for an older key, and used until its replacement is ready if it is of the template's current version. A `ready` snapshot of an older version starts no sandbox: they boot fresh until the current version's is ready. A template with a Dockerfile or image reference doesn't boot fresh before its current version's image is built: its sandboxes wait for that build (`unavailable` until then). */
	readonly state: "none" | "building" | "ready" | "stale" | "failed";
	/** A built template: its image booted once, its setup run, then snapshotted. A cache entry Kantel throws away and rebuilds at will, never one of the account's snapshots. */
	readonly ready?: TemplateSnapshot;
	/** A built template: its image booted once, its setup run, then snapshotted. A cache entry Kantel throws away and rebuilds at will, never one of the account's snapshots. */
	readonly building?: TemplateSnapshot;
	readonly error?: string;
	/** How far a pinned base is behind its channel. */
	readonly behind?: TemplateBehind;
}

/** What a template snapshot was built from. */
export interface TemplateBuiltFrom {
	readonly baseImage: string;
	/** The channel it followed; absent when pinned. */
	readonly channel?: string;
	/** Empty while the channel has no published digest. */
	readonly baseDigest: string;
	readonly pinned: boolean;
	/** The digest of the image its host booted, as the host reported it: for an `image`, the digest the reference resolved to; for a `dockerfile`, the built image's ID. */
	readonly imageDigest?: string;
	/** The template image's kind it was built from. Absent: `kantel-base`. */
	readonly source?: "kantel-base" | "dockerfile" | "image";
	/** For a `dockerfile`, the SHA-256 of the Dockerfile built, `sha256:…`. */
	readonly dockerfileDigest?: string;
	/** For an `image`, the reference pulled. */
	readonly imageRef?: string;
	readonly kernel: string;
	readonly firecracker: string;
}

/** What a template snapshot is for: a change to any part builds another. A create starts from it only when it gets the same vCPUs and memory. */
export interface TemplateCacheKey {
	/** `<templateId>@<version>`. */
	readonly templateVersion: string;
	readonly baseDigest: string;
	/** A custom image's source: `dockerfile:sha256:…` (the Dockerfile's digest) or `image:<ref>`. Absent for `kantel-base`. */
	readonly source?: string;
	/** A custom image's digest: the one an `image` pins from the start, else the one its build made or resolved, recorded once the build answers. Absent for `kantel-base`. */
	readonly imageDigest?: string;
	readonly kernel: string;
	readonly firecracker: string;
	readonly vcpus: number;
	/** With `vcpus`, the machine it was built as: the template's resources, which a fresh boot from it gets too. */
	readonly memoryMb: number;
	/** The pool it was built in (`Pool`), whose hosts share it: a template is built once in each pool it is used in. Absent for one built before pools. */
	readonly poolId?: string;
}

/** Built in an isolated build microVM whose only way out is the sandbox egress proxy: its pulls, `RUN` steps and remote `ADD`s reach the template's egress grants and the registries the host's operator allows, and never a host, private or metadata address. */
export interface TemplateDockerfileImage {
	readonly kind: "dockerfile";
	/** A Dockerfile, built with no build context. `ARG KANTEL_BASE` then `FROM $KANTEL_BASE` starts from the template's `base`; any other `FROM` image is pulled. */
	readonly dockerfile: string;
}

/** What a template's machines boot: `kantel-base`, Kantel's base image customised by the setup script; a `dockerfile`; or an `image` reference. Custom images are built only on hosts that build them in a build microVM. Default: `kantel-base`. */
export type TemplateImage = TemplateKantelBaseImage | TemplateDockerfileImage | TemplateImageRef;

/** Pulled in an isolated build microVM, as a Dockerfile's images are. The template's `base` isn't used. An image that isn't one of Kantel's boots through the guest agent the host injects. */
export interface TemplateImageRef {
	readonly kind: "image";
	/** An image reference, such as `python:3.13-slim` or `ghcr.io/acme/ci@sha256:…`. A tag is resolved when the template is built, and again on a rebuild. */
	readonly ref: string;
}

/** The template's `base` itself, as its deployment publishes it; the setup script adds the rest. */
export interface TemplateKantelBaseImage {
	readonly kind: "kantel-base";
}

export interface TemplateList {
	readonly items: readonly Template[];
}

/** Egress grants for its sandboxes and for its build's boot. */
export interface TemplateNetwork {
	readonly grants: readonly EgressGrantInput[];
}

/** Its sandboxes' and its builds' vCPUs and memory, exactly, unless a create names a size; a deployment must offer a size with at least them. Default 2 vCPUs and 4096 MB. */
export interface TemplateResources {
	readonly vcpus: number;
	readonly memoryMb: number;
}

/** A built template: its image booted once, its setup run, then snapshotted. A cache entry Kantel throws away and rebuilds at will, never one of the account's snapshots. */
export interface TemplateSnapshot {
	/** The template snapshot's ID, `tsn_…`. */
	readonly id: string;
	readonly templateId: string;
	readonly version: number;
	/** What a template snapshot is for: a change to any part builds another. A create starts from it only when it gets the same vCPUs and memory. */
	readonly key: TemplateCacheKey;
	/** The SHA-256 hex of the key's canonical JSON. */
	readonly keyHash: string;
	/** `stale`: built for a key no longer wanted, and used while its replacement builds only if it is of the template's current version. `failed`: not tried again until its key changes or the template is rebuilt. `discarded`: thrown away. */
	readonly state: TemplateSnapshotState;
	/** The host it was built on, which holds it. */
	readonly hostId?: string;
	/** What a template snapshot was built from. */
	readonly builtFrom: TemplateBuiltFrom;
	/** Epoch milliseconds, UTC. */
	readonly startedAt: number;
	/** Epoch milliseconds, UTC. */
	readonly readyAt?: number;
	/** Why the build failed. */
	readonly error?: string;
	readonly sizeBytes?: number;
}

export interface TemplateSnapshotList {
	/** Newest first. */
	readonly items: readonly TemplateSnapshot[];
}

/** `stale`: built for a key no longer wanted, and used while its replacement builds only if it is of the template's current version. `failed`: not tried again until its key changes or the template is rebuilt. `discarded`: thrown away. */
export type TemplateSnapshotState = "queued" | "building" | "ready" | "stale" | "failed" | "discarded";

/** A template version's definition, never changed once made. Answered with every default filled in. */
export interface TemplateSpec {
	/** What a template's machines boot: `kantel-base`, Kantel's base image customised by the setup script; a `dockerfile`; or an `image` reference. Custom images are built only on hosts that build them in a build microVM. Default: `kantel-base`. */
	readonly image?: TemplateImage;
	/** The Kantel base image it boots: a channel the deployment publishes (`/v1/template-bases`), or a digest one published. Default: `kantel/sandbox`'s `stable` channel; until that channel publishes a digest, each host's own sandbox image. */
	readonly base?: TemplateBase;
	/** Its sandboxes' and its builds' vCPUs and memory, exactly, unless a create names a size; a deployment must offer a size with at least them. Default 2 vCPUs and 4096 MB. */
	readonly resources?: TemplateResources;
	/** Plain variables, not secrets: under the environment's and the create's own. */
	readonly env?: {
		readonly [key: string]: string;
	};
	/** A shell script run once, as root, when the snapshot is built (or at a fresh boot). */
	readonly setup?: string;
	/** Egress grants for its sandboxes and for its build's boot. */
	readonly network?: TemplateNetwork;
}

export interface TemplateVersion {
	readonly version: number;
	/** A template version's definition, never changed once made. Answered with every default filled in. */
	readonly spec: TemplateSpec;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	readonly createdBy: CreatedBy;
}

export interface TemplateVersionList {
	/** Newest first. */
	readonly items: readonly TemplateVersion[];
}

export interface UpdateAccountBody {
	readonly name?: string;
	/** `private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member of its organisation may. A personal account's sandboxes are always `private`. */
	readonly defaultVisibility?: SandboxVisibility;
	/** Whether members' personal access tokens (`kpt_…`) may act in the organisation. `blocked`: a call made with one is `forbidden` there, and members use the console or one of the organisation's API keys. Always `allowed` in a personal account. Absent from a gateway before it: `allowed`. */
	readonly personalTokens?: PersonalTokenPolicy;
	/** Keep each saved snapshot on two hosts of its pool (`Account.snapshotCopies`). Off, no new copies are made; those there are stay until their snapshots are deleted. */
	readonly snapshotCopies?: boolean;
}

export interface UpdateEnvironmentBody {
	readonly name?: string;
	/** Empty clears it. */
	readonly description?: string;
}

export interface UpdateGithubRunnerKindBody {
	/** The account's pool to move it to, by ID or name. Absent: it stays in the pool it is in. */
	readonly pool?: string;
	/** The template each runner's microVM is made from, an ID or name in the account. Its image must have the GitHub Actions runner at `runnerCommand`'s path. */
	readonly template?: string;
	/** A microVM's shape, held to what a create takes (`SandboxShapeInput`): memory in its steps and per-vCPU range. */
	readonly resources?: GithubRunnerResources;
	readonly hostLabels?: {
		readonly [key: string]: string;
	} | null;
	readonly environments?: readonly string[] | null;
	readonly maxRunners?: number | null;
	readonly timeoutMinutes?: number | null;
	readonly stickyDisks?: readonly GithubRunnerStickyDisk[] | null;
	readonly runnerCommand?: string | null;
	readonly repositories?: readonly string[] | null;
}

export interface UpdateGithubRunnersBody {
	readonly name?: string;
	readonly appId?: number;
	readonly privateKey?: string;
	readonly owner?: string;
	/** Where runners are registered: on the GitHub organization (in `runnerGroupId`'s group), or on each job's repository. */
	readonly scope?: "organization" | "repository";
	readonly runnerGroupId?: number | null;
	readonly repositories?: readonly string[] | null;
	/** Its runner kinds, as runner pools, in place of those it has, in whichever pools they are. Empty: none. */
	readonly pools?: readonly GithubRunnerPool[];
	readonly enabled?: boolean;
}

export interface UpdateHostBody {
	readonly name?: string;
	readonly labels?: {
		readonly [key: string]: string;
	};
	/** Stop placing new sandboxes on it. */
	readonly draining?: boolean;
	/** Moves it to this pool, an ID or name among its owner's pools (its account's, or the deployment's for a shared host), on its own with no other change. Only a draining host with no sandboxes moves (`conflict` otherwise): drain it, let its sandboxes go, move it, then undrain it. */
	readonly pool?: string;
	/** The most bytes of saved snapshots each account may keep on this host (`Host.savedSnapshotBytesLimit`); `null` removes the limit. */
	readonly savedSnapshotBytesLimit?: number | null;
}

export interface UpdateMemberBody {
	/** `member`: uses the organisation's shared sandboxes and snapshots and makes their own. `admin`: also manages members, API keys, webhooks, telemetry and the proxy. `owner`: also renames or deletes the organisation. A personal account's person is its `owner`. */
	readonly role: MemberRole;
}

export interface UpdatePoolBody {
	readonly name?: string;
	/** Makes it its owner's default pool, in place of the one that was. Another pool is made the default to change it again. */
	readonly default?: true;
	/** Whether its hosts sync with each other: each that can joins the pool's mesh, a WireGuard network between the pool's hosts alone. Turned off, they leave it. */
	readonly sync?: boolean;
	/** The most vCPUs each of its hosts may book for each of its CPUs (threads), from 0.25 to 16: `1` books no more vCPUs than a host has threads. A microVM that would take a host past it goes on another, or waits for room. `null` removes the cap. */
	readonly vcpusPerCpu?: number | null;
	/** How placement chooses among its hosts: `warm` (the default) prefers a host that already holds what a create needs, its sticky disks' newest versions or its template's snapshot, until it is half full and a quarter fuller than the emptiest; `balanced` spreads sandboxes evenly, such a host winning only over hosts as full as it (within a twentieth of a host). For work whose time is set by the CPUs it shares more than by a warm cache. */
	readonly placement?: "warm" | "balanced";
	/** Its GitHub runner kinds, in place of those it has: an account's pool only. A kind whose integration has its label in another pool moves here; runners already made finish where they are. */
	readonly runners?: readonly GithubRunnerKind[];
}

export interface UpdateSandboxBody {
	readonly name?: string;
	readonly autoStopMinutes?: number | null;
	/** Its idle stop; `null` turns it off. A running sandbox's idle time counts from now. */
	readonly idleStopMinutes?: number | null;
	/** Move `stopsAt` to this long from now. */
	readonly extendMinutes?: number;
	/** `private`: only the person who made it (and API keys of theirs) may see or use it. `organisation`: every member of its organisation may. A personal account's sandboxes are always `private`. */
	readonly visibility?: SandboxVisibility;
	/** Replaces its labels. */
	readonly labels?: {
		readonly [key: string]: string;
	};
	/** Turns its `autoUpgrade` on or off: an isolate that becomes a microVM by itself when its runtime says a command needs one, and runs the whole command again there. Once on, any caller that may run commands in it may cause the upgrade. */
	readonly autoUpgrade?: boolean;
	/** Sets what its `autoUpgrade` makes the microVM from, as a create's `autoUpgradeFrom` takes it; `null` goes back to the deployment's default microVM. */
	readonly autoUpgradeFrom?: string | null;
	/** What becomes of a sandbox when its host stays disconnected past the deployment's deadline (`KANTEL_HOST_LOST_AFTER_MINUTES`). `lost` (the default): it moves to `lost`, with a `sandbox.lost` event, and can only be deleted. `recreate`: it is made again under the same ID on another connected host in its pool, from its newest saved snapshot, and comes back running if it was running or starting, and stopped otherwise, with a `sandbox.recreated` event naming the snapshot. What it did since that snapshot is gone with its host. It is lost instead (`sandbox.lost`, its `reason` saying why) when it has no saved snapshot another host in its pool holds or can fetch, when no other host in its pool can take it, or when it is an isolate or kept to its host (its create named one). Its old host deletes its copy if it comes back, before it is used. */
	readonly onHostLost?: SandboxOnHostLost;
}

/** A `spec` that differs from the current one makes a new version. */
export interface UpdateTemplateBody {
	readonly name?: string;
	/** Empty clears it. */
	readonly description?: string;
	/** A template version's definition, never changed once made. Answered with every default filled in. */
	readonly spec?: TemplateSpec;
}

export interface UpdateWebhookBody {
	readonly name?: string;
	readonly url?: string;
	readonly events?: readonly EventType[];
	readonly enabled?: boolean;
}

/** The microVM to make: `size` or `resources`, and `from`, as a create takes them. Every field is optional: `{}` makes the deployment's default microVM. */
export interface UpgradeSandboxBody {
	/** A microVM's named size; a deployment may offer fewer. Isolates have none. Superseded by `resources` on create: a named size is still taken for now, alone or with a disk of its own (`resources` with only `diskGb`). */
	readonly size?: SandboxSizeName;
	/** What a new sandbox gets. A microVM restores a template snapshot on its host: by default the one its host keeps for its vCPU count, whatever its memory and disk, so a shape off the presets is as fast as a preset once that count's template is made. A host with shared templates turned off keeps one per preset, and a shape off the presets boots from scratch. */
	readonly resources?: SandboxShapeInput;
	/** As a create's: chooses nothing, and any name but the host's own image's is refused. */
	readonly image?: string;
	/** Start the microVM from this snapshot of a microVM, a snapshot's ID or a saved snapshot's name in the account, as a create from it does: its disk, its memory where it holds it (and then its machine), on the host that holds it. The isolate's `/workspace` files are laid over what it has in `/home/user/workspace`: where both have a file the isolate's wins, and nothing of the snapshot's is deleted. It keeps the snapshot's disk, so not with `resources.diskGb`. Only a snapshot whose guest agent lays files into a real directory alone (saved from a sandbox on a current host) can be upgraded into; one older is refused, `not_supported`. Default: a new microVM on its host's own image. */
	readonly from?: string;
	/** Answer once the microVM runs with the isolate's files (the default), or `false` as soon as the upgrade has begun (`starting`). Either way a failed upgrade leaves the isolate as it was. */
	readonly wait?: boolean;
}

export interface UploadBundleQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** The digest the tar should have: an upload whose bytes don't match is refused (`invalid`). */
	readonly digest?: string;
}

export interface UploadUrlBody {
	/** An absolute path, or one relative to a microVM's `/home/user` or an isolate's `/workspace`. */
	readonly path: string;
	/** How long the URL may be used: default 900 (15 minutes), at most 3600. */
	readonly ttlSeconds?: number;
	/** The file's octal permissions, such as `0755` (default `0644`); not `0000`. */
	readonly mode?: string;
	/** The upload writes only where nothing is, as `createFile` does: one that finds something there is `conflict`, asked as it begins and again as the file is put in place. `not_supported` where the sandbox's host or image is too old. The answer says it was heeded. */
	readonly ifAbsent?: boolean;
}

export interface UsageQuery {
	/** From this time; default 24 hours ago. `series` then holds only the points after it, so a client polls with the last point's `at`. */
	readonly since?: number;
	/** Default 300. */
	readonly intervalSeconds?: number;
}

/** A host's recent CPU and memory, for sparklines. */
export interface UsageSparklines {
	/** CPU utilisation, 0 to 1, over the last 24 intervals of 5 minutes, oldest first. The last may be the interval under way. */
	readonly recentCpu: readonly number[];
	/** Memory in use, in bytes, over the same intervals as `recentCpu` (the same length), oldest first. */
	readonly recentMemory: readonly number[];
}

export interface UsageSummary {
	readonly runningSeconds: number;
	readonly cpuSeconds: number;
	/** CPU utilisation, 0 to 1, over the last 24 intervals of 5 minutes, oldest first: a sparkline. The last may be the interval under way. */
	readonly recentCpu: readonly number[];
	/** Memory in use, in bytes, over the same intervals as `recentCpu` (the same length), oldest first. */
	readonly recentMemory: readonly number[];
	/** A microVM's newest memory figures from inside its guest, as of `at`: each absent where its guest's agent doesn't send it (an image from before them) or its kernel has none. */
	readonly memory?: GuestMemory;
	/** The most memory it has used in one reading since it was made (5 s apart from a current host), kept after the readings themselves are gone and after it is deleted. Absent until a reading is kept. */
	readonly peakMemoryBytes?: number;
	/** Epoch milliseconds, UTC. */
	readonly peakMemoryAt?: number;
	/** Its highest CPU utilisation in one reading since it was made, 0 to 1 of its own vCPUs. */
	readonly peakCpu?: number;
}

export interface ViewAccessBody {
	/** Watch only: no keyboard or mouse. Default false. */
	readonly viewOnly?: boolean;
	/** How long the URLs can be opened for; a view or connection opened in time stays open. Default 10. */
	readonly ttlMinutes?: number;
}

export interface WatchEventsQuery {
	/** The account to act in: the caller's personal account (the default for a person) or an organisation they belong to. An API key always acts in its own account, and naming another is `forbidden`. */
	readonly account?: string;
	/** The last stream's, from its `end`: this one goes on from there where Kantel still holds every change since, a few seconds' worth, and its first `hello` then says `resumed`. */
	readonly position?: string;
}

/** An HTTPS endpoint that gets an account's events, signed as Standard Webhooks are: `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `id.timestamp.body`, keyed by the secret after its `whsec_`). Failed deliveries are retried with backoff, up to 8 attempts. */
export interface Webhook {
	/** The webhook's ID, such as `whk_3m4n5b`. */
	readonly id: string;
	readonly accountId: string;
	readonly name: string;
	readonly url: string;
	readonly events: readonly EventType[];
	readonly enabled: boolean;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	readonly lastDelivery?: WebhookLastDelivery;
}

export interface WebhookDelivery {
	/** The delivery's ID. */
	readonly id: string;
	readonly webhookId: string;
	readonly eventId: string;
	/** `sandbox.created`: made, before it runs. `sandbox.running`: it runs commands now, after a create, resume, fork or recovery. `sandbox.stopped`, `sandbox.paused`: it stopped (by a call, its auto-stop or its idle stop), or paused. `sandbox.error`: it entered `error`. `sandbox.degraded`, `sandbox.recovered`: its host lost and regained it; `sandbox.degraded` also when its environment's secret file or repository couldn't be set up (its reason says which), which leaves it running, and when its guest agent stops answering (its `health` `unresponsive`), with `sandbox.recovered` once it answers again. `sandbox.environments_changed`: an environment was attached to it or detached from it (`data.attached` or `data.detached`, and `data.environmentIds`, in order). `sandbox.git_signed`, `sandbox.git_sign_refused`: the host signed or refused a Git commit/tag object for the sandbox (`data.format`, `data.keyId`, `data.fingerprint`, `data.objectType`, `data.committer`, `data.object`, `data.reason`, and `data.occurredAt`, when it did). `sandbox.oom_kill`: a microVM ran out of memory and its kernel killed processes (`data.oomKills` of them since its last reading); it keeps running. `sandbox.upgraded`: an isolate became a microVM with the same ID (`upgradeSandbox`, or its `autoUpgrade`): `data.from` and `data.to` the types, `data.previousState`, `data.path` (`host` when its own host made the microVM, `control-plane` when its files were moved to another host), `data.files`, `data.bytes` and `data.durationMs`. `sandbox.lost`: its host stayed disconnected past the deployment's deadline, so it moved to `lost` (`data.previousState`, and `data.reason`); it can only be deleted now. `sandbox.recreated`: its host was lost, and it was made again on another host in its pool (its `onHostLost` `recreate`), from the saved snapshot `snapshotId` names (`data.previousState`, the state it was lost in). `sandbox.deleted`: erased. `snapshot.saved`, `snapshot.deleted`: a saved snapshot was made or deleted. */
	readonly eventType: EventType;
	readonly state: "pending" | "delivered" | "failed";
	readonly attempts: number;
	readonly lastStatus?: number;
	readonly lastError?: string;
	/** Epoch milliseconds, UTC. */
	readonly nextAttemptAt?: number;
	/** Epoch milliseconds, UTC. */
	readonly createdAt: number;
	/** Epoch milliseconds, UTC. */
	readonly deliveredAt?: number;
}

export interface WebhookDeliveryPage {
	readonly items: readonly WebhookDelivery[];
	/** Present when more items follow. */
	readonly nextCursor?: string;
}

export interface WebhookLastDelivery {
	/** Epoch milliseconds, UTC. */
	readonly at: number;
	readonly ok: boolean;
	readonly status?: number;
}

export interface WebhookList {
	readonly items: readonly Webhook[];
}

export interface WebhookWithSecret {
	/** An HTTPS endpoint that gets an account's events, signed as Standard Webhooks are: `webhook-id`, `webhook-timestamp` and `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `id.timestamp.body`, keyed by the secret after its `whsec_`). Failed deliveries are retried with backoff, up to 8 attempts. */
	readonly webhook: Webhook;
	/** The signing secret, `whsec_…`. Shown once. */
	readonly secret: string;
}

export interface WriteFileBody {
	readonly path: string;
	readonly content: string;
	readonly encoding?: FileEncoding;
	/** The file's octal permissions, such as `0755` (default `0644`); not `0000`. */
	readonly mode?: string;
}

export interface WriteFilePartQuery {
	/** The file's path: absolute, or relative to a microVM's `/home/user`. Not in or over a mount. */
	readonly path: string;
	/** Your name for this upload, 8 to 64 letters, digits, `-` or `_`, such as a UUID: the same on each of its parts and its completion. A new one for each upload. */
	readonly upload: string;
	/** The byte of the file this part starts at. */
	readonly offset: number;
}

// Runtime

// The SDK's runtime, copied into `generated/sdk.ts` as it is, so the SDK is one file with no imports. Keep it free of
// imports and of anything but `fetch`.

export interface KantelClientOptions {
	/** The API's base URL with its version, such as `https://kantel.example/v1`, or `/v1` on the same origin. */
	readonly baseUrl: string;
	/**
	 * The bearer for every call: a host app's API key (`ktk_…`), or a function that gives one per call. Absent when the
	 * browser is signed in another way, such as Cloudflare Access's cookie.
	 */
	readonly token?: string | (() => string | undefined | Promise<string | undefined>);
	/** More headers for every call. */
	readonly headers?: () => { readonly [name: string]: string } | Promise<{ readonly [name: string]: string }>;
	/** Default the global `fetch`. */
	readonly fetch?: typeof fetch;
	/**
	 * Opens a stream's WebSocket. Default the global `WebSocket`; with a bearer it passes `{ headers }`, which Node's
	 * (undici's) takes. A browser can't put a header on a socket, so in a browser the page must be signed in by cookie.
	 */
	readonly webSocket?: (url: string, headers: { readonly [name: string]: string }) => WebSocketLike;
	/**
	 * Makes the `Idempotency-Key` for each call to a route that takes one and wasn't given one (`options.idempotencyKey`),
	 * such as `() => crypto.randomUUID()`. It is made once per call, so a `fetch` that retries the request sends the
	 * same key and the call is done once.
	 */
	readonly idempotencyKey?: () => string;
}

/** The parts of a WHATWG WebSocket a stream uses. */
export interface WebSocketLike {
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { readonly data: unknown }) => void) | null;
	onclose: ((event: { readonly code: number; readonly reason: string }) => void) | null;
	onerror: ((event: unknown) => void) | null;
	close(code?: number, reason?: string): void;
}

/** What a stream calls as frames arrive. */
export interface StreamHandlers<Frame> {
	/** The frames of one message, in order: `hello`, then a snapshot or the deltas after `after`, then live deltas. */
	onFrames(frames: readonly Frame[]): void;
	onOpen?(): void;
	/**
	 * Something came over a server-sent events stream, a keep-alive between frames too. One silent for longer than its
	 * keep-alives take is dead, though nothing closed it.
	 */
	onHeard?(): void;
	/**
	 * The socket closed, by either side. Reconnect with `{ after: handle.cursor }` to resume. A server-sent events stream
	 * that Kantel refused closes with 4000 and the HTTP status (4401 for a sign-in that ended), one that ended with 1000,
	 * and one that failed with 1006.
	 */
	onClose?(event: { readonly code: number; readonly reason: string }): void;
}

/** An open stream. */
export interface StreamHandle {
	/** The latest cursor the stream has sent (a hello's, a snapshot's or a delta's), to resume from. */
	readonly cursor: string | undefined;
	close(): void;
}

/** Per call. */
export interface CallOptions {
	readonly signal?: AbortSignal;
	/** Sent as `kantel-request-id`, which correlates the call in Kantel's audit trail. */
	readonly requestId?: string;
	/**
	 * Sent as `Idempotency-Key` on the calls that take one (their docs say so): a retry with the same key gets the first
	 * call's answer and does nothing again. A `conflict` with `details.idempotencyKey` `"in_progress"` means the first call is
	 * still working (retry with the same key); `"held"` means it didn't finish and is never done again under the key (check,
	 * then use a new key). The same key with a different request is `refused`. Use a new key, such as a UUID, for each new
	 * call.
	 */
	readonly idempotencyKey?: string;
	readonly headers?: { readonly [name: string]: string };
}

/**
 * An error Kantel answered with: its KantelError code (or `unauthenticated`), message and HTTP status, and its details.
 * A sandbox that can't be placed has `reason` (`details.reason`), such as `insufficient_capacity`: retry later.
 */
export class KantelApiError extends Error {
	readonly status: number;
	readonly code: string;
	readonly details?: { readonly [key: string]: unknown };
	/**
	 * Why, where a program may want to know: a sandbox that couldn't be placed has a `PlacementReason` such as
	 * `no_host_for_type`, and a file to be made where one is (`createFile`) `file_exists`. Absent for most errors.
	 */
	readonly reason?: string;
	constructor(status: number, code: string, message: string, details?: { readonly [key: string]: unknown }) {
		super(message);
		this.name = "KantelApiError";
		this.status = status;
		this.code = code;
		if (details !== undefined) this.details = details;
		if (typeof details?.reason === "string") this.reason = details.reason;
	}
}

/** A raw request body: bytes, a `Blob` (such as a `File`), or a stream of bytes. */
export type RawBody = Blob | ArrayBuffer | Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>;

/** One call, as the generated methods describe it. */
export interface ApiCall {
	readonly method: string;
	/** Relative to the base URL, with path parameters already encoded. */
	readonly path: string;
	/** Query parameters; a record value, such as `label`, is sent as `label.<key>=<value>`. */
	readonly query?: object;
	readonly body?: unknown;
	/** A raw body, such as a tar, sent as it is with this media type rather than as JSON. */
	readonly raw?: { readonly body: RawBody; readonly type: string };
	readonly headers?: { readonly [name: string]: string | undefined };
	/** The answer is bytes, such as an image, not JSON: the call resolves with a `Blob`. */
	readonly binary?: boolean;
	/** A stream served as server-sent events only: read over `fetch`, never a WebSocket. */
	readonly events?: boolean;
	/** The route takes an `Idempotency-Key`. */
	readonly idempotent?: boolean;
}

const queryString = (query: object | undefined): string => {
	if (query === undefined) return "";
	const params = new URLSearchParams();
	for (const [name, value] of Object.entries(query)) {
		if (value === undefined || value === null) continue;
		if (typeof value === "object") {
			// A record, such as `label`: `label.<key>=<value>`.
			for (const [key, item] of Object.entries(value as { [key: string]: unknown })) {
				if (item !== undefined) params.append(`${name}.${key}`, String(item));
			}
		} else params.append(name, String(value));
	}
	const text = params.toString();
	return text === "" ? "" : `?${text}`;
};

async function errorOf(response: Response): Promise<KantelApiError> {
	let body: unknown;
	try {
		body = await response.json();
	} catch {
		body = undefined;
	}
	const error = (body as { error?: { code?: unknown; message?: unknown; details?: unknown } } | undefined)?.error;
	const code =
		typeof error?.code === "string" ? error.code : response.status === 401 ? "unauthenticated" : "unavailable";
	const message = typeof error?.message === "string" ? error.message : `Kantel answered ${response.status}`;
	const details =
		typeof error?.details === "object" && error.details !== null
			? (error.details as { [key: string]: unknown })
			: undefined;
	return new KantelApiError(response.status, code, message, details);
}

/**
 * How many times a call is sent again to a Kantel that answers it is restarting or busy (a 503 with `Retry-After`), and
 * the longest wait it may ask for, in seconds. A restart is over in a second or two; one overloaded is given no more.
 */
const BUSY_RETRIES = 2;
const LONGEST_RETRY_AFTER = 30;

/**
 * How long to wait for a Kantel that asked for `ms`: never less, and at random up to half as much again (a second at
 * least), so the clients a restart turned away together don't all come back in the same second.
 */
const spread = (ms: number): number => ms + Math.random() * Math.max(ms / 2, 1000);

/** Waits, or rejects with the signal's reason once it aborts, as `fetch` does. */
const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
	new Promise((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer);
			reject(signal?.reason);
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", abort);
			resolve();
		}, ms);
		if (signal?.aborted === true) abort();
		else signal?.addEventListener("abort", abort, { once: true });
	});

/**
 * Sends one call and reads its JSON answer, or its bytes as a `Blob` for a `binary` call; a 204 resolves undefined.
 * Rejects with a `KantelApiError`. A read, or a call with an `Idempotency-Key`, that Kantel answers it is too busy for is
 * sent again when it says to, or a little after, at most twice.
 */
export async function send<T>(options: KantelClientOptions, call: ApiCall, callOptions: CallOptions = {}): Promise<T> {
	const headers: { [name: string]: string } = { accept: call.binary === true ? "*/*" : "application/json" };
	Object.assign(headers, (await options.headers?.()) ?? {});
	const token = typeof options.token === "function" ? await options.token() : options.token;
	if (token !== undefined) headers.authorization = `Bearer ${token}`;
	if (call.body !== undefined) headers["content-type"] = "application/json";
	if (call.raw !== undefined) headers["content-type"] = call.raw.type;
	if (callOptions.requestId !== undefined) headers["kantel-request-id"] = callOptions.requestId;
	const idempotencyKey =
		callOptions.idempotencyKey ?? (call.idempotent === true ? options.idempotencyKey?.() : undefined);
	if (idempotencyKey !== undefined) headers["idempotency-key"] = idempotencyKey;
	for (const [name, value] of Object.entries(call.headers ?? {})) if (value !== undefined) headers[name] = value;
	Object.assign(headers, callOptions.headers ?? {});
	const doFetch = options.fetch ?? fetch;
	const url = `${options.baseUrl.replace(/\/+$/, "")}${call.path}${queryString(call.query)}`;
	const init: RequestInit = {
		method: call.method,
		headers,
		...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
		// A stream is sent as it comes (`duplex: "half"`, which fetch needs for one).
		...(call.raw === undefined
			? {}
			: call.raw.body instanceof ReadableStream
				? { body: call.raw.body, duplex: "half" }
				: { body: call.raw.body }),
		...(callOptions.signal === undefined ? {} : { signal: callOptions.signal }),
	};
	// A key only makes a call safe to send again on a route that takes one, and a stream's body is spent once sent.
	const repeatable =
		(call.method === "GET" || (call.idempotent === true && idempotencyKey !== undefined)) &&
		!(call.raw?.body instanceof ReadableStream);
	let response = await doFetch(url, init);
	for (let retries = 0; !response.ok; retries++) {
		const error = await errorOf(response);
		const wait = Number(response.headers.get("retry-after") ?? Number.NaN);
		const busy = response.status === 503 && error.code === "unavailable" && wait > 0 && wait <= LONGEST_RETRY_AFTER;
		if (!repeatable || !busy || retries === BUSY_RETRIES) throw error;
		await pause(spread(wait * 1000), callOptions.signal);
		response = await doFetch(url, init);
	}
	if (response.status === 204) return undefined as T;
	if (call.binary === true) return (await response.blob()) as T;
	return (await response.json()) as T;
}

const cursorOf = (frame: unknown): string | undefined => {
	const value = frame as {
		type?: string;
		cursor?: string;
		snapshot?: { cursor?: string };
		delta?: { cursor?: string };
	};
	if (value.type === "snapshot") return value.snapshot?.cursor;
	if (value.type === "delta") return value.delta?.cursor;
	if (value.type === "hello") return value.cursor;
	return undefined;
};

function defaultWebSocket(url: string, headers: { readonly [name: string]: string }): WebSocketLike {
	const Socket = (globalThis as { WebSocket?: unknown }).WebSocket as
		| (new (
				url: string,
				init?: { headers: { readonly [name: string]: string } },
		  ) => WebSocketLike)
		| undefined;
	if (Socket === undefined) throw new KantelApiError(0, "not_supported", "This platform has no WebSocket");
	return Object.keys(headers).length === 0 ? new Socket(url) : new Socket(url, { headers });
}

/**
 * The frame of one server-sent event (`data:` lines, joined), or undefined for a comment, a keep-alive or anything
 * that isn't JSON.
 */
function eventFrame(block: string): unknown {
	const data = block
		.split("\n")
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(line.startsWith("data: ") ? 6 : 5));
	if (data.length === 0) return undefined;
	try {
		return JSON.parse(data.join("\n"));
	} catch {
		return undefined;
	}
}

/**
 * Reads a stream route's server-sent events over `fetch`, with the client's headers as any call has them, and hands each
 * event's frame to `handlers`.
 */
function openEvents<Frame>(
	options: KantelClientOptions,
	call: ApiCall,
	handlers: StreamHandlers<Frame>,
	callOptions: CallOptions,
): StreamHandle {
	const aborter = new AbortController();
	let closed = false;
	const finish = (code: number, reason: string) => {
		if (closed) return;
		closed = true;
		aborter.abort();
		handlers.onClose?.({ code, reason });
	};
	const handle: StreamHandle = {
		cursor: undefined,
		close() {
			if (closed) return;
			closed = true;
			aborter.abort();
		},
	};
	callOptions.signal?.addEventListener("abort", () => handle.close(), { once: true });
	void (async () => {
		const headers: { [name: string]: string } = { accept: "text/event-stream" };
		Object.assign(headers, (await options.headers?.()) ?? {});
		const token = typeof options.token === "function" ? await options.token() : options.token;
		if (token !== undefined) headers.authorization = `Bearer ${token}`;
		if (callOptions.requestId !== undefined) headers["kantel-request-id"] = callOptions.requestId;
		Object.assign(headers, callOptions.headers ?? {});
		if (closed) return;
		const doFetch = options.fetch ?? fetch;
		const response = await doFetch(`${options.baseUrl.replace(/\/+$/, "")}${call.path}${queryString(call.query)}`, {
			method: call.method,
			headers,
			signal: aborter.signal,
		});
		if (!response.ok) {
			const error = await errorOf(response);
			return finish(4000 + response.status, error.message);
		}
		if (response.body === null) return finish(1006, "The stream had no body");
		handlers.onOpen?.();
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!closed) handlers.onHeard?.();
			buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
			for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
				const frame = eventFrame(buffer.slice(0, end));
				buffer = buffer.slice(end + 2);
				if (frame !== undefined && !closed) handlers.onFrames([frame as Frame]);
			}
		}
		finish(1000, "The server ended the stream");
	})().catch((error: unknown) => {
		finish(1006, error instanceof Error ? error.message : "The stream failed");
	});
	return handle;
}

/**
 * Opens a stream route and hands each message's frames to `handlers`: over a WebSocket, or a route served as
 * server-sent events only (`events`) over `fetch`.
 */
export function openStream<Frame>(
	options: KantelClientOptions,
	call: ApiCall,
	handlers: StreamHandlers<Frame>,
	callOptions: CallOptions = {},
): StreamHandle {
	if (call.events === true) return openEvents(options, call, handlers, callOptions);
	const base = options.baseUrl.replace(/\/+$/, "");
	const origin = (globalThis as { location?: { href?: string } }).location?.href;
	const url = new URL(`${base}${call.path}${queryString(call.query)}`, origin);
	url.protocol = url.protocol === "https:" ? "wss:" : url.protocol === "http:" ? "ws:" : url.protocol;
	let cursor: string | undefined;
	let socket: WebSocketLike | undefined;
	let closed = false;
	const handle: StreamHandle = {
		get cursor() {
			return cursor;
		},
		close() {
			closed = true;
			socket?.close(1000, "The client closed the stream");
		},
	};
	void (async () => {
		const headers: { [name: string]: string } = {};
		Object.assign(headers, (await options.headers?.()) ?? {});
		const token = typeof options.token === "function" ? await options.token() : options.token;
		if (token !== undefined) headers.authorization = `Bearer ${token}`;
		if (callOptions.requestId !== undefined) headers["kantel-request-id"] = callOptions.requestId;
		Object.assign(headers, callOptions.headers ?? {});
		if (closed) return;
		socket = (options.webSocket ?? defaultWebSocket)(url.href, headers);
		socket.onopen = () => handlers.onOpen?.();
		socket.onmessage = (event) => {
			if (typeof event.data !== "string") return;
			let frames: unknown;
			try {
				frames = JSON.parse(event.data);
			} catch {
				return;
			}
			if (!Array.isArray(frames) || frames.length === 0) return;
			for (const frame of frames) cursor = cursorOf(frame) ?? cursor;
			handlers.onFrames(frames as Frame[]);
		};
		socket.onerror = () => undefined;
		socket.onclose = (event) => {
			closed = true;
			handlers.onClose?.({ code: event.code, reason: event.reason });
		};
		callOptions.signal?.addEventListener("abort", () => handle.close(), { once: true });
	})().catch((error: unknown) => {
		closed = true;
		handlers.onClose?.({ code: 1006, reason: error instanceof Error ? error.message : "The stream failed to open" });
	});
	return handle;
}

// Client

/** Kantel's public API, one method per route. */
export interface KantelClient {
	/** Embed a session's browser. A link for an iframe: a watch-only live view of one of the session's open browsers, or a replay of one, open or closed. Needs viewer on the session; never an agent. The link carries a short-lived token scoped to that one view (never control), lasting `minutes`. A closed browser has no live view (`expired`); a deployment whose browsers keep no recordings has no replay (`unavailable`), and a recording past its retention is `expired`. Audited as `browser.session.embedded`, without the link. `POST /sessions/{sessionId}/browsers/{browserSessionId}/embed` */
	embedBrowserSession(
		sessionId: string,
		browserSessionId: string,
		body: EmbedBrowserBody,
		options?: CallOptions,
	): Promise<BrowserEmbed>;
	/** Create a project. Creates a project in the caller's organisation, which the `kantel-organisation` header names for a person in more than one. Needs an organisation-wide admin, or an organisation API key with the `create_projects` permission; a project key is refused, whatever its role. An organisation key holds its role on the new project at once. Audited as `identity.project.created`, with the caller as its actor. `POST /projects` */
	createProject(body: CreateProjectBody, options?: CallOptions): Promise<Project>;
	/** Who is calling. The person or key calling, the accounts they may act in (their personal account first), the deployment's mode, and whether it keeps protected variables and secret files (`protectedValues`), so a client can check before it makes an environment that needs them. Any key may call it. `GET /whoami` */
	getCaller(options?: CallOptions): Promise<Caller>;
	/** Delete your account. Deletes the calling person and their personal account: its hosts are removed, every API key that acts for them is revoked, they leave every organisation, and their sign-ins end. Their private sandboxes in an organisation stay, stopped, as when they leave it. `conflict` while their personal account has sandboxes, saved snapshots or bundles, or while they are an organisation's last owner. Once accepted, it carries on in the background until everything has gone. People only, and not a deployment super-admin. `DELETE /whoami` */
	deleteCaller(options?: CallOptions): Promise<void>;
	/** List accounts. The caller's personal account and every organisation they belong to; for a key, its own account. A key needs `account:read`. `GET /accounts` */
	listAccounts(options?: CallOptions): Promise<AccountList>;
	/** Create an organisation. Makes an organisation account with the caller as its owner. People only: a key is refused. Idempotent with `options.idempotencyKey`. `POST /accounts` */
	createOrganisation(body: CreateOrganisationBody, options?: CallOptions): Promise<Account>;
	/** Join an organisation. Joins the organisation an invite's code is for, with the invite's role. People only. An expired or used code is `expired`. `POST /accounts/join` */
	joinOrganisation(body: JoinOrganisationBody, options?: CallOptions): Promise<Account>;
	/** Get an account. A key needs `account:read`. `GET /accounts/{accountId}` */
	getAccount(accountId: string, options?: CallOptions): Promise<Account>;
	/** Change an account. Renames it or sets new sandboxes' default visibility; needs admin. A key needs `account:admin`. `PATCH /accounts/{accountId}` */
	updateAccount(accountId: string, body?: UpdateAccountBody, options?: CallOptions): Promise<Account>;
	/** Delete an organisation. Deletes an organisation with no sandboxes or saved snapshots left (`conflict` otherwise); needs its owner. A personal account can't be deleted here. People only. `DELETE /accounts/{accountId}` */
	deleteOrganisation(accountId: string, options?: CallOptions): Promise<void>;
	/** Get an account's usage. Running time and cost since `since`, and the account's limits. A key needs `account:read`. `GET /accounts/{accountId}/usage` */
	getAccountUsage(accountId: string, query?: UsageQuery, options?: CallOptions): Promise<AccountUsage>;
	/** List an organisation's members. A key needs `account:read`. `GET /accounts/{accountId}/members` */
	listMembers(accountId: string, options?: CallOptions): Promise<MemberList>;
	/** Change a member's role. Needs admin; only an owner makes or unmakes an owner, and the last owner stays. A key needs `account:admin`. `PATCH /accounts/{accountId}/members/{userId}` */
	updateMember(accountId: string, userId: string, body: UpdateMemberBody, options?: CallOptions): Promise<Member>;
	/** Remove a member. Removes a member, or lets a member leave. Their private sandboxes in the organisation stay, stopped, for an admin to delete or share. The last owner can't leave. A key needs `account:admin`. `DELETE /accounts/{accountId}/members/{userId}` */
	removeMember(accountId: string, userId: string, options?: CallOptions): Promise<void>;
	/** List an organisation's open invites. Codes are not shown again. A key needs `account:admin`. `GET /accounts/{accountId}/invites` */
	listInvites(accountId: string, options?: CallOptions): Promise<InviteList>;
	/** Invite someone to an organisation. Makes a join code, shown once, for one person or for anyone holding it; needs admin. A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /accounts/{accountId}/invites` */
	createInvite(accountId: string, body?: CreateInviteBody, options?: CallOptions): Promise<Invite>;
	/** Revoke an invite. A key needs `account:admin`. `DELETE /accounts/{accountId}/invites/{inviteId}` */
	revokeInvite(accountId: string, inviteId: string, options?: CallOptions): Promise<void>;
	/** List sandboxes. The account's sandboxes the caller may see, newest first: by default the ones starting, running or stopping; `all` adds stopped, paused and errored ones. Deleted ones are left out. A key needs `sandboxes:read`. `GET /sandboxes` */
	listSandboxes(query?: ListSandboxesQuery, options?: CallOptions): Promise<SandboxPage>;
	/** Get the shapes a sandbox may be. What a new sandbox in the account may be, from the hosts it may use: an isolate's memory, a microVM's vCPUs and memory, the hosts' presets and what an hour costs. With `host`, from that host alone. A key needs `sandboxes:read`. `GET /sandbox-shapes` */
	getSandboxShapes(query?: SandboxShapesQuery, options?: CallOptions): Promise<SandboxShapes>;
	/** Create a sandbox. Makes a sandbox and starts it: an isolate unless `type` says `microvm`, or `auto` for a microVM where a host offers one; from a snapshot when `from` names one. `resources` sets its vCPUs and memory, and a microVM's disk (`diskGb`), which may also go alone or beside `size` (`getSandboxShapes` says what may be asked); `size`, a named size, still works for now. Answers as soon as it is placed (`starting`), or once it runs with `wait`. A full deployment is `exhausted`; no host able to run the type is `unavailable`. `mounts` (experimental) are for microVMs only: an isolate's are refused (`not_supported`), because an isolate is a shell over files the host keeps, with no file system of its own to mount a drive or a bucket into. A mount whose bundle or bucket source isn't the account's is `not_found`; with the deployment's `KANTEL_MOUNTS` switch off, any `mounts` are `not_supported`. A key needs `sandboxes:write`. Idempotent with `options.idempotencyKey`. `POST /sandboxes` */
	createSandbox(body?: CreateSandboxBody, options?: CallOptions): Promise<Sandbox>;
	/** Get a sandbox. A key needs `sandboxes:read`. `GET /sandboxes/{sandboxId}` */
	getSandbox(sandboxId: string, options?: CallOptions): Promise<Sandbox>;
	/** Change a sandbox. Renames it, changes its auto-stop or idle stop or moves its stop time (`extendMinutes`), shares it with its organisation or makes it private again, or replaces its labels. A key needs `sandboxes:write`. Idempotent with `options.idempotencyKey`. `PATCH /sandboxes/{sandboxId}` */
	updateSandbox(sandboxId: string, body?: UpdateSandboxBody, options?: CallOptions): Promise<Sandbox>;
	/** Start a sandbox. Boots a stopped, paused or errored sandbox fresh from its newest disk snapshot: programs start again, and a paused sandbox's memory is let go, unless `dropMemory` is `false`, which refuses to. To carry on where a paused sandbox left off, `resume` it instead. A running sandbox is answered as it is. A key needs `sandboxes:write`. `POST /sandboxes/{sandboxId}/start` */
	startSandbox(sandboxId: string, body?: StartSandboxBody, options?: CallOptions): Promise<Sandbox>;
	/** Stop or pause a sandbox. Saves its disk as a snapshot and lets the machine go; running programs end. With `keepMemory`, pauses it instead, keeping its memory too (microVMs only; `not_supported` on an isolate). A stopped sandbox costs nothing to run. A key needs `sandboxes:write`. `POST /sandboxes/{sandboxId}/stop` */
	stopSandbox(sandboxId: string, body?: StopSandboxBody, options?: CallOptions): Promise<Sandbox>;
	/** Resume a sandbox. Carries on a paused sandbox from its memory, or starts a stopped one from its newest snapshot, on the same size or the one given. Same ID; a new machine. A key needs `sandboxes:write`. `POST /sandboxes/{sandboxId}/resume` */
	resumeSandbox(sandboxId: string, body?: ResumeSandboxBody, options?: CallOptions): Promise<Sandbox>;
	/** Fork a sandbox. Makes `count` new sandboxes, each a copy of this one: of `snapshotId`, else as it is now while it runs (a microVM with its memory), else of its newest snapshot. The source doesn't change. A microVM fork is its source's machine (its `resources` from the start) unless `size` names another, and gets the source's exposed ports, each public or gated as it was, at its own URLs once it runs (only for a caller with `access`, as they are exposed as the caller). A key needs `sandboxes:write`. Idempotent with `options.idempotencyKey`. `POST /sandboxes/{sandboxId}/fork` */
	forkSandbox(sandboxId: string, body?: ForkSandboxBody, options?: CallOptions): Promise<ForkedSandboxes>;
	/** Upgrade an isolate to a microVM. Turns a running or stopped isolate into a microVM with the same ID, name, labels, env, environments, egress grants and protected variables. Its `/workspace` files are put in the microVM at `/home/user/workspace`, and `/workspace` there is a link to them, so paths an agent used keep working. A stopped isolate comes back as a running microVM. Upgrade when a command answers `needsMicrovm`, or before work an isolate can't do (`git`, Node or Python packages, a build, Docker). Answers once the microVM runs (unless `wait` is `false`), and a microVM is answered as it is. If the microVM can't be made, the call fails and the isolate is left as it was. Commands and file calls made meanwhile wait for it. Its isolate time ends and its microVM time starts at the upgrade; a `sandbox.upgraded` event records it. A key needs `sandboxes:write`. Idempotent with `options.idempotencyKey`. `POST /sandboxes/{sandboxId}/upgrade` */
	upgradeSandbox(sandboxId: string, body?: UpgradeSandboxBody, options?: CallOptions): Promise<Sandbox>;
	/** Move a sandbox to another host. Moves a microVM to another host in its pool, with the same ID, name, settings and URLs: its disk and its sticky disks' copies (their uncommitted writes too) are copied to that host, it is started there, and only then is it placed there and its copy on the old host deleted. It never leaves its pool. A running or paused one keeps its memory (`keepMemory`, default true) where both hosts' CPU and runtime match: a running one is copied as it runs, then stopped keeping its memory, what it wrote since and its memory are copied, and it is restored there, its programs carrying on after a pause of about its memory's copy. Between hosts that don't match, or with `keepMemory` `false`, it restarts: it is copied as it runs, stopped (its processes end), what it wrote since is copied, and it boots on the new host, unavailable for seconds rather than for the whole copy; its `move` says why before anything is copied (`restartReason`), and its `moved` after; `GET /sandboxes/{sandboxId}/move` says beforehand, for each host it may move to, whether its memory is kept there and the pause expected. `hostId` picks the host; else the scheduler does, among the pool's hosts that can take it, one that keeps its memory first. While it moves its `state` is `moving`, and `move` says how far. Answers once it runs on the new host (unless `wait` is `false`). If it can't be moved, the call fails and it is left where it was: a running sandbox that was stopped for the move is started there again (from its memory, where the move kept it). Its automatic snapshots from before stay on the old host. A key needs `sandboxes:write`. Idempotent with `options.idempotencyKey`. `POST /sandboxes/{sandboxId}/move` */
	moveSandbox(sandboxId: string, body?: MoveSandboxBody, options?: CallOptions): Promise<Sandbox>;
	/** Plan a sandbox's move. A move's dry run: moves nothing, and answers each host in its pool a move may take it to now (as the scheduler would place it, room and all), whether a move there keeps its memory (both hosts' CPU and runtime match) or restarts it, and why, and the pause expected where it keeps it: its memory (a running sandbox's resident memory, a paused one's memory file) over the rate the hosts last measured their link at, else 1 Gbit/s. Refused as a move would be when it can't move. A key needs `sandboxes:write`. `GET /sandboxes/{sandboxId}/move` */
	planSandboxMove(sandboxId: string, options?: CallOptions): Promise<SandboxMovePlan>;
	/** Recover a sandbox. Restarts the machine of a sandbox that doesn't answer or is in `error`, on its disk as it is. Memory is lost. A key needs `sandboxes:write`. Idempotent with `options.idempotencyKey`. `POST /sandboxes/{sandboxId}/recover` */
	recoverSandbox(sandboxId: string, body?: RecoverSandboxBody, options?: CallOptions): Promise<Sandbox>;
	/** Restart a sandbox on the latest base. Restarts the machine on the newest base image, on its disk as it is: a running sandbox's disk is saved and it is stopped first (as `stop` does, without its memory), then it boots cold on the latest base. Memory is lost, and so are running programs. A running sandbox is never patched underneath: this is how an outdated one (`base.outdated`) moves on. Answers once it is starting. A sandbox starting, stopping or being deleted is `conflict`; one another call moves after this restart has stopped it is `aborted`. A key needs `sandboxes:write`. Experimental: `not_supported` unless the deployment has turned image patching on (`KANTEL_IMAGE_PATCHING`). Idempotent with `options.idempotencyKey`. `POST /sandboxes/{sandboxId}/restart-on-latest` */
	restartSandboxOnLatest(sandboxId: string, options?: CallOptions): Promise<Sandbox>;
	/** Delete a sandbox permanently. Erases it and its automatic snapshots for good; saved snapshots of it stay. It can't be undone. One on an account's own host is deleted there, even after the host has lost track of it (its earlier delete's answer lost): while that host is offline the delete is refused (`unavailable`) and the sandbox is kept, and once the host is revoked the sandbox is written off. A key needs `sandboxes:delete`. Idempotent with `options.idempotencyKey`. `DELETE /sandboxes/{sandboxId}` */
	deleteSandbox(sandboxId: string, options?: CallOptions): Promise<Sandbox>;
	/** Get a sandbox's usage. CPU, memory, running time and cost per interval, and in `series` its readings as they came (every 5 seconds over the last hour from a current host). Poll with `since` set to the last series point's `at` for only the newer points. A key needs `sandboxes:read`. `GET /sandboxes/{sandboxId}/usage` */
	getSandboxUsage(sandboxId: string, query?: UsageQuery, options?: CallOptions): Promise<SandboxUsage>;
	/** Get several sandboxes' readings. The `series` of `getSandboxUsage` for each sandbox named, in one call: for live graphs of a list. One the caller may not see, or that is gone, is left out. A key needs `sandboxes:read`. `GET /sandbox-usage` */
	listSandboxUsage(query: SandboxReadingsQuery, options?: CallOptions): Promise<SandboxReadingsList>;
	/** List a sandbox's busiest processes. A running microVM's busiest processes, as `top` would list them: each one's CPU over a short sample (about half a second, read when asked) and resident memory, by CPU, then memory. Read from the sandbox's guest agent and kept nowhere. A sandbox that isn't running is `conflict`. An isolate, which shares its runtime with the account's other isolates, is `not_supported`, as is a sandbox whose host or guest agent is from before they could be listed. Command lines are what the sandbox runs, arguments and all, so this needs the scope that running `ps` would. A key needs `exec`. `GET /sandboxes/{sandboxId}/processes` */
	listSandboxProcesses(
		sandboxId: string,
		query?: SandboxProcessesQuery,
		options?: CallOptions,
	): Promise<SandboxProcessList>;
	/** Run a command. Runs a command line in a running sandbox and answers when it ends, with its exit code and output, or at `timeoutMs` (`timed_out`, the command killed). `detached` answers at once and lets it run with no limit unless `timeoutMs` gives one. A call to a sandbox that is starting waits for it to run, up to 60 seconds, apart from `timeoutMs`. A stopped, paused or failed sandbox is `conflict`, with a `SandboxNotRunning` in `details`: resume it first. A key needs `exec`. Idempotent with `options.idempotencyKey`. `POST /sandboxes/{sandboxId}/commands` */
	runCommand(sandboxId: string, body: RunCommandBody, options?: CallOptions): Promise<Command>;
	/** List a sandbox's commands. Its commands, newest first, also while it is stopped or `lost`, each with the end of its output (`outputBytes`): one with more says so (`outputCut`). A page is about 4 MiB at most, so it may hold fewer than `limit`; `nextCursor` goes on. A key needs `exec`. `GET /sandboxes/{sandboxId}/commands` */
	listCommands(sandboxId: string, query?: ListCommandsQuery, options?: CallOptions): Promise<CommandPage>;
	/** Get a command. Its state, and once it has ended its exit code and output. While it runs, its output so far, where its sandbox reports it (a microVM on a current kantel-host), detached or not. A key needs `exec`. `GET /sandboxes/{sandboxId}/commands/{commandId}` */
	getCommand(sandboxId: string, commandId: string, options?: CallOptions): Promise<Command>;
	/** Read a command's output. Any part of a command's stdout or stderr, up to 1 MiB a read, by `offset` and `length`, while it runs and after it ends. A microVM keeps 64 MiB of each stream on its own disk until it is deleted, through stops and its machine failing; read it while the sandbox runs, as files are (a stopped one is `conflict`, with a `SandboxNotRunning`, unless the command exited and its own `stdout` and `stderr` hold all of it, as UTF-8). Elsewhere, and once it is `lost`, it reads what the command holds: its first 1 MiB. A key needs `exec`. `GET /sandboxes/{sandboxId}/commands/{commandId}/output` */
	readCommandOutput(
		sandboxId: string,
		commandId: string,
		query?: ReadCommandOutputQuery,
		options?: CallOptions,
	): Promise<CommandOutput>;
	/** Follow a command. A command's state and what is new of its output, in one answer that is held until there is something to say: more of a stream than the offset given, or the command's end, or `waitMs`. Call it again from each part's `offset` plus its length until the command is no longer `running`. With no offsets it waits for the end alone. Prefer it to calling `getCommand` on a timer. Output shows within about a second while it comes, and within about two after a quiet spell. Too many held at once, for a sandbox or a caller, is `exhausted`: call `getCommand` every few seconds instead. A key needs `exec`. `GET /sandboxes/{sandboxId}/commands/{commandId}/follow` */
	followCommand(
		sandboxId: string,
		commandId: string,
		query?: FollowCommandQuery,
		options?: CallOptions,
	): Promise<CommandFollow>;
	/** Kill a command. Ends a running command and the processes it started; one that has ended is answered as it is. Where its host's kantel-host is too old to stop it, it is marked killed all the same and its `stderr` says it may still be running. A key needs `exec`. `DELETE /sandboxes/{sandboxId}/commands/{commandId}` */
	killCommand(sandboxId: string, commandId: string, options?: CallOptions): Promise<Command>;
	/** Read a file. A file of up to 1 MiB, as UTF-8 text unless `encoding` asks for base64. A larger file is read in parts of up to 1 MiB with `offset` and `length`; `size` in the answer is the whole file's. Use base64 for a part of a binary file, or of a text file cut mid-character. A key needs `files`. `GET /sandboxes/{sandboxId}/files` */
	readFile(sandboxId: string, query: ReadFileQuery, options?: CallOptions): Promise<FileContent>;
	/** Write a file. Writes a file, making its directories, replacing what was there. `createFile` writes one only where nothing is. A key needs `files`. `PUT /sandboxes/{sandboxId}/files` */
	writeFile(sandboxId: string, body: WriteFileBody, options?: CallOptions): Promise<FileEntry>;
	/** Create a file. Writes a file only where nothing is, making its directories: decided in one step as the file is put in place, so of several at once one is made. What is there stays, and the call is `conflict`: with `details.reason` `file_exists` for a file or a symbolic link (wherever it leads), and without it for a directory. `not_supported`, with nothing written, where the sandbox's host or image is too old. A Kantel from before this call answers 405, with nothing written. A key needs `files`. `POST /sandboxes/{sandboxId}/files` */
	createFile(sandboxId: string, body: WriteFileBody, options?: CallOptions): Promise<FileEntry>;
	/** Delete a file. Deletes a file, or a directory and everything in it. A key needs `files`. `DELETE /sandboxes/{sandboxId}/files` */
	deleteFile(sandboxId: string, query: FilePathQuery, options?: CallOptions): Promise<void>;
	/** List a directory. A key needs `files`. `GET /sandboxes/{sandboxId}/files/list` */
	listFiles(sandboxId: string, query?: ListFilesQuery, options?: CallOptions): Promise<FileList>;
	/** Write a part of a file. A file goes up in parts, in any order and at once if you like, each the raw bytes from its `offset`, under an `upload` ID of yours; then one completion with its size and SHA-256. Nothing is at `path` until the completion has checked both, and then the file replaces what was there in one step. microVMs only. A part is the request's raw body, at most 64 MiB (67108864 bytes); the file is at most 64 GiB, and no more than the sandbox's disk has free (`exhausted`). Sending a part again writes it again. The parts are kept beside the file, on the sandbox's disk, until the upload is completed or aborted; an upload with no part for an hour, and every upload of a sandbox that stops without its memory, is discarded. A key needs `files`. `PUT /sandboxes/{sandboxId}/files/parts` */
	writeFilePart(sandboxId: string, body: RawBody, query: WriteFilePartQuery, options?: CallOptions): Promise<FilePart>;
	/** Complete a file written in parts. Checks that the parts written come to `size` bytes with the SHA-256 `sha256`, then moves the file into place with `mode` (default `0644`), owned by the sandbox's user, replacing what was at `path`. A check that fails is `invalid`, and the upload is discarded with nothing at `path`: send it again under a new `upload` ID. Completing again answers as the first time while `path` still has that size and SHA-256, so a lost answer can be asked for again; an upload that isn't known is `conflict`. A key needs `files`. `POST /sandboxes/{sandboxId}/files/parts/complete` */
	completeFileParts(sandboxId: string, body: CompleteFilePartsBody, options?: CallOptions): Promise<FileEntry>;
	/** Abort a file written in parts. Discards an upload's parts. What is at `path` is untouched. An upload that isn't known is fine too. A key needs `files`. `DELETE /sandboxes/{sandboxId}/files/parts` */
	abortFileParts(sandboxId: string, query: FilePartsQuery, options?: CallOptions): Promise<void>;
	/** Get an upload URL for a file. A short-lived URL on the API, streamed straight to the sandbox's host: `PUT` the file to it as the raw request body, of any size, with no `Authorization` header; the answer is `{ path, size }`, with the `mode` it was given if you asked for one. Missing directories are made, and a file already there is replaced only once the upload is complete, or with `ifAbsent` not at all. The URL is bound to this sandbox and path, and expires after `ttlSeconds`. A path in a read-only mount is refused (`conflict`). The sandbox must be running when the URL is used. Treat it as a secret. A proxy in front of Kantel may take less in one request than your file: send it in parts (`writeFilePart`) then. microVMs only: `not_supported` for an isolate, a stand-in sandbox, and one whose host is too old to stream files. A key needs `files`. `POST /sandboxes/{sandboxId}/files/upload-url` */
	createUploadUrl(sandboxId: string, body: UploadUrlBody, options?: CallOptions): Promise<FileUrl>;
	/** Get a download URL for a file. A short-lived URL on the API, streamed straight from the sandbox's host: `GET` it, with no `Authorization` header, for the file's bytes as they are when it is fetched, whatever its size (`HEAD` for its size alone). The URL is bound to this sandbox and path, and expires after `ttlSeconds`. The sandbox must be running when the URL is used. Treat it as a secret. microVMs only: `not_supported` for an isolate, a stand-in sandbox, and one whose host is too old to stream files. A key needs `files`. `POST /sandboxes/{sandboxId}/files/download-url` */
	createDownloadUrl(sandboxId: string, body: FileUrlBody, options?: CallOptions): Promise<FileUrl>;
	/** Extract an archive into a directory. Writes every file, directory and symbolic link of a tar (or a gzipped tar) into `path`, in one call. An entry whose name is absolute or climbs out of `path` (`..`), a link that points out of it, an entry under such a link, and hard links, devices and FIFOs are refused (`invalid`) before anything is written. A `path` in a read-only mount, or with one under it, is refused (`conflict`). Files are owned by the sandbox's user, with their modes from the tar. A key needs `files`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `PUT /sandboxes/{sandboxId}/files/archive` */
	extractArchive(
		sandboxId: string,
		body: RawBody,
		query: ExtractArchiveQuery,
		options?: CallOptions,
	): Promise<ExtractedArchive>;
	/** List a sandbox's public ports. A key needs `access`. `GET /sandboxes/{sandboxId}/ports` */
	listPorts(sandboxId: string, options?: CallOptions): Promise<ExposedPortList>;
	/** Expose a port. Gives a port in the sandbox an HTTPS URL through its host's tunnel. The app must listen on the port; on `0.0.0.0` or `localhost` both work. Exposing it again answers its URL. A key needs `access`. Idempotent with `options.idempotencyKey`. `POST /sandboxes/{sandboxId}/ports` */
	exposePort(sandboxId: string, body: ExposePortBody, options?: CallOptions): Promise<ExposedPort>;
	/** Hide a port. Its URL stops working at once. A key needs `access`. `DELETE /sandboxes/{sandboxId}/ports/{port}` */
	hidePort(sandboxId: string, port: string, options?: CallOptions): Promise<void>;
	/** Get SSH access. Lets a key in to the sandbox's SSH gateway for a while, and answers the command that connects. microVMs only. A key needs `access`. `POST /sandboxes/{sandboxId}/ssh` */
	openSsh(sandboxId: string, body?: SshAccessBody, options?: CallOptions): Promise<SshAccess>;
	/** Open the desktop. A short-lived URL that streams the sandbox's Linux desktop to a browser, to watch or drive. microVMs only. A key needs `access`. `POST /sandboxes/{sandboxId}/desktop` */
	openDesktop(sandboxId: string, body?: ViewAccessBody, options?: CallOptions): Promise<DesktopAccess>;
	/** Open the browser. Starts the sandbox's Chromium if it isn't running, and answers a live view URL and a CDP URL for Playwright or Puppeteer. microVMs only. A key needs `access`. `POST /sandboxes/{sandboxId}/browser` */
	openBrowser(sandboxId: string, body?: ViewAccessBody, options?: CallOptions): Promise<BrowserAccess>;
	/** List snapshots. The account's snapshots, newest first: saved ones, one sandbox's history (`sandboxId`), or both. A key needs `snapshots:read`. `GET /snapshots` */
	listSnapshots(query?: ListSnapshotsQuery, options?: CallOptions): Promise<SnapshotPage>;
	/** Take a snapshot now. Adds a snapshot of the sandbox's disk to its history now, without stopping it. Kantel also takes them by itself. A key needs `snapshots:write`. Idempotent with `options.idempotencyKey`. `POST /sandboxes/{sandboxId}/snapshots` */
	takeSnapshot(sandboxId: string, body?: TakeSnapshotBody, options?: CallOptions): Promise<Snapshot>;
	/** Save a snapshot. Keeps a sandbox's state now, or one snapshot of its history, under a name until it is deleted. New sandboxes start from it with `from: <name>`. A name in use is `conflict` unless `replace`. A key needs `snapshots:write`. Idempotent with `options.idempotencyKey`. `POST /snapshots` */
	saveSnapshot(body: SaveSnapshotBody, options?: CallOptions): Promise<Snapshot>;
	/** Get a snapshot. A key needs `snapshots:read`. `GET /snapshots/{snapshotId}` */
	getSnapshot(snapshotId: string, options?: CallOptions): Promise<Snapshot>;
	/** List a snapshot's files. One directory of the snapshot's disk, for a file browser. A key needs `snapshots:read`. `GET /snapshots/{snapshotId}/files` */
	listSnapshotFiles(snapshotId: string, query?: SnapshotFilesQuery, options?: CallOptions): Promise<FileList>;
	/** Read a file from a snapshot. A file of up to 1 MiB from the snapshot's disk. A key needs `snapshots:read`. `GET /snapshots/{snapshotId}/file` */
	readSnapshotFile(snapshotId: string, query: ReadSnapshotFileQuery, options?: CallOptions): Promise<FileContent>;
	/** Delete a snapshot. Deletes a saved snapshot, or one of a sandbox's history. A sandbox's newest snapshot, which a resume needs, is `conflict` while the sandbox is stopped. A key needs `snapshots:write`. `DELETE /snapshots/{snapshotId}` */
	deleteSnapshot(snapshotId: string, options?: CallOptions): Promise<void>;
	/** List API keys. The account's keys, revoked ones included. A key needs `account:read`. `GET /api-keys` */
	listApiKeys(query?: AccountScopedQuery, options?: CallOptions): Promise<ApiKeyList>;
	/** Create an API key. Makes a scoped key in the account. Its secret is answered once. A key can only make keys with scopes it holds itself. A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /api-keys` */
	createApiKey(body: CreateApiKeyBody, options?: CallOptions): Promise<IssuedApiKey>;
	/** Get an API key. A key needs `account:read`. `GET /api-keys/{apiKeyId}` */
	getApiKey(apiKeyId: string, options?: CallOptions): Promise<ApiKey>;
	/** Rotate an API key. Replaces its secret; the old one stops working at once. A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /api-keys/{apiKeyId}/rotate` */
	rotateApiKey(apiKeyId: string, options?: CallOptions): Promise<IssuedApiKey>;
	/** Revoke an API key. It stops working at once. A key needs `account:admin`. `DELETE /api-keys/{apiKeyId}` */
	revokeApiKey(apiKeyId: string, options?: CallOptions): Promise<ApiKey>;
	/** List your personal access tokens. The caller's own personal access tokens, newest first, revoked and expired ones included. A person or a personal token; not an API key. `GET /personal-tokens` */
	listPersonalTokens(options?: CallOptions): Promise<PersonalTokenList>;
	/** Create a personal access token. Makes a token that acts as the caller, in every account they belong to or the ones `accounts` names, with their role there, capped by its scopes. Its secret is answered once. It lasts 90 days unless `expiresInDays` says, at most 366. A person, or a personal token making one that does no more than it, in no more accounts, for no longer; not an API key. Idempotent with `options.idempotencyKey`. `POST /personal-tokens` */
	createPersonalToken(body: CreatePersonalTokenBody, options?: CallOptions): Promise<IssuedPersonalToken>;
	/** Revoke a personal access token. It stops working at once, and so does access given with it (tunnels, exposed ports). Your own tokens only; a token may revoke itself, as `kantel logout` does. `DELETE /personal-tokens/{tokenId}` */
	revokePersonalToken(tokenId: string, options?: CallOptions): Promise<PersonalToken>;
	/** Start a device sign-in. Answers a code to show the person and the console page to open, where a signed-in person approves it. Then poll `pollDeviceLogin` with the `deviceCode`. Takes no credential. A code lasts 15 minutes. `POST /auth/device` */
	startDeviceLogin(body?: StartDeviceLoginBody, options?: CallOptions): Promise<DeviceLogin>;
	/** Poll a device sign-in. Its state, and once approved the new key's secret, answered to the first poll that sees it. Takes no credential: the `deviceCode` is the secret. `POST /auth/device/token` */
	pollDeviceLogin(body: PollDeviceLoginBody, options?: CallOptions): Promise<DeviceLoginResult>;
	/** Get a device sign-in. What is asking to sign in with this code, for the approval page. A person only. `GET /auth/device/{userCode}` */
	getDeviceLogin(userCode: string, options?: CallOptions): Promise<DeviceLoginRequest>;
	/** Approve a device sign-in. Makes an API key for the person, named after the device, and hands it to the device's next poll. A person only, who needs admin or owner in the account (`account:admin`), as for `createApiKey`. `POST /auth/device/{userCode}/approve` */
	approveDeviceLogin(
		userCode: string,
		body?: ApproveDeviceLoginBody,
		options?: CallOptions,
	): Promise<DeviceLoginRequest>;
	/** Deny a device sign-in. The device's next poll is `denied`. A person only. `POST /auth/device/{userCode}/deny` */
	denyDeviceLogin(userCode: string, options?: CallOptions): Promise<DeviceLoginRequest>;
	/** Get the proxy settings. Where the account's sandboxes' outbound traffic may go. A key needs `account:read`. `GET /proxy` */
	getProxySettings(query?: AccountScopedQuery, options?: CallOptions): Promise<ProxySettings>;
	/** Set the proxy settings. Replaces them. Running sandboxes pick them up within a minute. An upstream's header values are kept encrypted and never shown again; leave `upstream.headers` out to keep the ones it has. With `expected`, the settings as you read them, a write made from an older read is refused with `conflict`. A key needs `account:admin`. `PUT /proxy` */
	putProxySettings(body: PutProxySettingsBody, options?: CallOptions): Promise<ProxySettings>;
	/** List environments. The account's environments, oldest first. A key needs `account:read`. `GET /environments` */
	listEnvironments(query?: AccountScopedQuery, options?: CallOptions): Promise<EnvironmentList>;
	/** Create an environment. An empty environment, named uniquely in the account. A sandbox starts with it when its create names it. A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /environments` */
	createEnvironment(body: CreateEnvironmentBody, options?: CallOptions): Promise<Environment>;
	/** Get an environment. Never a protected variable's value nor a secret file's contents. A key needs `account:read`. `GET /environments/{environmentId}` */
	getEnvironment(environmentId: string, options?: CallOptions): Promise<Environment>;
	/** Change an environment. Renames it or changes its description. A key needs `account:admin`. `PATCH /environments/{environmentId}` */
	updateEnvironment(environmentId: string, body?: UpdateEnvironmentBody, options?: CallOptions): Promise<Environment>;
	/** Delete an environment. Sandboxes made from it keep what they started with, but their protected variables stop resolving within seconds. A key needs `account:admin`. `DELETE /environments/{environmentId}` */
	deleteEnvironment(environmentId: string, options?: CallOptions): Promise<void>;
	/** Set an environment variable. Adds or changes a variable. A protected one needs at least one binding, and its value is kept encrypted and never shown again; leave `value` out to change only its bindings. A new value for a protected variable is a rotation: sandboxes keep their placeholders, and their next request carries the new value. Running sandboxes made from it pick the change up within seconds. Kantel's own names (`KANTEL_*`, `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, in any case) are refused. Protected values need the deployment's secrets key (`not_supported` without one). A key needs `account:admin`. `PUT /environments/{environmentId}/variables/{name}` */
	setEnvironmentVariable(
		environmentId: string,
		name: string,
		body?: SetEnvironmentVariableBody,
		options?: CallOptions,
	): Promise<Environment>;
	/** Delete an environment variable. A protected variable stops resolving in the sandboxes made from the environment within seconds. A key needs `account:admin`. `DELETE /environments/{environmentId}/variables/{name}` */
	deleteEnvironmentVariable(environmentId: string, name: string, options?: CallOptions): Promise<Environment>;
	/** Set a secret file. Adds or replaces a file new sandboxes start with, written once they are running. Its contents are kept encrypted and never shown again; leave `content` out to change only its mode. Needs the deployment's secrets key (`not_supported` without one). A key needs `account:admin`. `PUT /environments/{environmentId}/files` */
	setEnvironmentFile(environmentId: string, body: SetEnvironmentFileBody, options?: CallOptions): Promise<Environment>;
	/** Delete a secret file. Sandboxes made from the environment keep their copy. A key needs `account:admin`. `DELETE /environments/{environmentId}/files` */
	deleteEnvironmentFile(
		environmentId: string,
		query: EnvironmentFileQuery,
		options?: CallOptions,
	): Promise<Environment>;
	/** Set an environment's repositories. Replaces them. New sandboxes clone each once they are running (`git clone --depth 1`), through the egress proxy. A key needs `account:admin`. `PUT /environments/{environmentId}/repos` */
	putEnvironmentRepos(
		environmentId: string,
		body: PutEnvironmentReposBody,
		options?: CallOptions,
	): Promise<Environment>;
	/** Set an environment's egress grants. Replaces them. Running sandboxes made from it pick the change up within seconds. A key needs `account:admin`. `PUT /environments/{environmentId}/grants` */
	putEnvironmentGrants(environmentId: string, body: PutEgressGrantsBody, options?: CallOptions): Promise<Environment>;
	/** Set an environment's host-side Git signing key. Sets or rotates an OpenPGP or OpenSSH private key used to sign Git commits and annotated tags on the host. The private key and optional passphrase are sealed at rest, held in host memory only, and never exposed to sandboxes, snapshots or forks. Leave `privateKey` out to update `allowedEmails` while keeping the stored key. Needs the deployment's secrets key (`not_supported` without one). Running sandboxes made from it pick the change up within seconds. A key needs `account:admin`. `PUT /environments/{environmentId}/git-signing` */
	setEnvironmentGitSigning(
		environmentId: string,
		body?: SetEnvironmentGitSigningBody,
		options?: CallOptions,
	): Promise<Environment>;
	/** Remove an environment's host-side Git signing key. Removes the environment's Git signing key and clears it from running sandboxes within seconds. A key needs `account:admin`. `DELETE /environments/{environmentId}/git-signing` */
	deleteEnvironmentGitSigning(environmentId: string, options?: CallOptions): Promise<Environment>;
	/** List an account's egress log. What the hosts' proxies let through or refused, newest first, for every sandbox the account has now that the caller could read one by one. Kantel keeps each sandbox's newest 1000. A key needs `account:read`. `GET /egress` */
	listEgress(query?: ListEgressQuery, options?: CallOptions): Promise<EgressLog>;
	/** Get a sandbox's egress. Its environment, its protected variables (each placeholder's first 8 characters, never a value), its grants and the newest of its egress log: what its host's proxy let through or refused. A key needs `account:read`. `GET /sandboxes/{sandboxId}/egress` */
	getSandboxEgress(sandboxId: string, query?: SandboxEgressQuery, options?: CallOptions): Promise<SandboxEgress>;
	/** Set a sandbox's egress grants. Replaces its own grants, on top of its environment's. A running sandbox's next request goes by them: the answer waits for its host to have them. Where the host is slow or away it comes after about 2 seconds at most, with `pending`, and the host gets them once it can. A key needs `account:admin`. `PUT /sandboxes/{sandboxId}/grants` */
	putSandboxGrants(sandboxId: string, body: PutEgressGrantsBody, options?: CallOptions): Promise<SandboxEgress>;
	/** List a sandbox's environments. In order, each with what a later one (or the sandbox's own env) sets instead, and whether its secret files and repositories are still to be set up. A key needs `sandboxes:read`. `GET /sandboxes/{sandboxId}/environments` */
	listSandboxEnvironments(sandboxId: string, options?: CallOptions): Promise<SandboxEnvironments>;
	/** Attach an environment to a sandbox. Adds an environment to a sandbox that exists, last unless `position` says otherwise. Its variables are worked out again from all its environments as they are now, then its own env: new commands see them at once (and, on a host that supports it, services that read `/etc/kantel/env`). Its grants and protected variables apply by the time it answers, or soon after where its host is slow or away, with `rulesPending`. A running sandbox gets the environment's secret files and repositories now; a stopped one when it next runs. Running processes keep the environment they started with. Attaching one it has already moves it to `position`. At most 10. A key needs `exec`. `POST /sandboxes/{sandboxId}/environments` */
	attachSandboxEnvironment(
		sandboxId: string,
		body: AttachSandboxEnvironmentBody,
		options?: CallOptions,
	): Promise<SandboxEnvironments>;
	/** Detach an environment from a sandbox. Takes an environment off a sandbox: its variables are worked out again without it, its protected variables stop resolving and its grants go by the time it answers, or soon after where its host is slow or away, with `rulesPending`. Secret files it wrote and repositories it cloned stay. A key needs `exec`. `DELETE /sandboxes/{sandboxId}/environments/{environmentId}` */
	detachSandboxEnvironment(
		sandboxId: string,
		environmentId: string,
		options?: CallOptions,
	): Promise<SandboxEnvironments>;
	/** List templates. The account's templates, oldest first, each with its build. With `baseDigest`, only those built from or pinned to that base. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). `GET /templates` */
	listTemplates(query?: ListTemplatesQuery, options?: CallOptions): Promise<TemplateList>;
	/** Create a template. A template at version 1, named uniquely in the account. Its snapshot builds in the background on each kind of host the account may use; until one is ready, sandboxes made from it boot its image and run its setup themselves. A Dockerfile or image reference is built first, on a host that builds custom images: its sandboxes wait for that build (`unavailable` until then), as nothing else holds the image. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). Idempotent with `options.idempotencyKey`. `POST /templates` */
	createTemplate(body: CreateTemplateBody, options?: CallOptions): Promise<Template>;
	/** Get a template. With its build, and how far behind a pinned base is. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). `GET /templates/{templateId}` */
	getTemplate(templateId: string, options?: CallOptions): Promise<Template>;
	/** Change a template. Renames it or changes its description; a new `spec` makes the next version, which builds in the background. Sandboxes start only from a snapshot of the template's current version, so they boot fresh until it's ready; a Dockerfile's or image reference's wait for the new version's image to build. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). `PATCH /templates/{templateId}` */
	updateTemplate(templateId: string, body?: UpdateTemplateBody, options?: CallOptions): Promise<Template>;
	/** Delete a template. Deletes it, its versions and its built snapshots. Sandboxes made from it keep running. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). `DELETE /templates/{templateId}` */
	deleteTemplate(templateId: string, options?: CallOptions): Promise<void>;
	/** List a template's versions. Newest first. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). `GET /templates/{templateId}/versions` */
	listTemplateVersions(templateId: string, options?: CallOptions): Promise<TemplateVersionList>;
	/** List a template's snapshots. Its built snapshots and builds, newest first, discarded ones included: a cache, not the account's snapshots. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). `GET /templates/{templateId}/snapshots` */
	listTemplateSnapshots(templateId: string, options?: CallOptions): Promise<TemplateSnapshotList>;
	/** Rebuild a template. Builds its snapshots again, failed ones included. A ready one is kept, stale, and sandboxes go on starting from it until its replacement is ready, and after a rebuild that fails; with none, they boot fresh until the new ones are ready, or, for a Dockerfile or image reference, wait for its image to build. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). Idempotent with `options.idempotencyKey`. `POST /templates/{templateId}/rebuild` */
	rebuildTemplate(templateId: string, options?: CallOptions): Promise<Template>;
	/** List base images' channels. Every base channel templates may follow, with the digests it has published. Any signed-in caller. Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). `GET /template-bases` */
	listTemplateBases(options?: CallOptions): Promise<TemplateBaseList>;
	/** Publish a base image's digest. Makes `digest` the channel's current one, made if it is new. Every template following the channel rebuilds in the background; pinned ones don't, and say how far behind they are. A deployment super-admin only (a key needs `hosts:admin`). Experimental: `not_supported` unless the deployment has turned templates on (`KANTEL_TEMPLATES`). `POST /template-bases` */
	publishTemplateBase(body: PublishTemplateBaseBody, options?: CallOptions): Promise<TemplateBaseChannel>;
	/** List events. The account's events, newest first: what webhooks deliver, and a sandbox's history with `sandboxId`. A key needs `sandboxes:read`. `GET /events` */
	listEvents(query?: ListEventsQuery, options?: CallOptions): Promise<EventPage>;
	/** Watch sandboxes live. Server-sent events, one frame each, as the account's sandboxes change state: who changed one makes no difference (the console, the CLI, the API or an SDK, an auto-stop, a host). First a `hello`, then a `sandbox` frame as each sandbox the caller may see changes, and a `hello` again where some may have been missed. A comment line every 25 s keeps it open: when nothing has come for a minute, it is dead. The server ends it after 10 minutes, with an `end` frame, once the caller may no longer watch, or when the caller has stopped reading it: reconnect, with the `end`'s `position` if it had one, and read what you show again on each `hello` that isn't `resumed`. A key needs `sandboxes:read`. `GET /events/live` */
	watchEvents(handlers: StreamHandlers<LiveFrame>, query?: WatchEventsQuery, options?: CallOptions): StreamHandle;
	/** List webhooks. A key needs `account:admin`. `GET /webhooks` */
	listWebhooks(query?: AccountScopedQuery, options?: CallOptions): Promise<WebhookList>;
	/** Create a webhook. Its signing secret is answered once. A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /webhooks` */
	createWebhook(body: CreateWebhookBody, options?: CallOptions): Promise<WebhookWithSecret>;
	/** Get a webhook. A key needs `account:admin`. `GET /webhooks/{webhookId}` */
	getWebhook(webhookId: string, options?: CallOptions): Promise<Webhook>;
	/** Change a webhook. A key needs `account:admin`. `PATCH /webhooks/{webhookId}` */
	updateWebhook(webhookId: string, body?: UpdateWebhookBody, options?: CallOptions): Promise<Webhook>;
	/** Delete a webhook. Its queued deliveries are dropped. A key needs `account:admin`. `DELETE /webhooks/{webhookId}` */
	deleteWebhook(webhookId: string, options?: CallOptions): Promise<void>;
	/** Rotate a webhook's signing secret. Deliveries are signed with the new secret from now; one already under way may carry the old signature. A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /webhooks/{webhookId}/rotate` */
	rotateWebhookSecret(webhookId: string, options?: CallOptions): Promise<WebhookWithSecret>;
	/** Send a test delivery. Sends a signed `sandbox.created` event for a made-up sandbox now. A key needs `account:admin`. `POST /webhooks/{webhookId}/test` */
	testWebhook(webhookId: string, options?: CallOptions): Promise<WebhookDelivery>;
	/** List a webhook's deliveries. The last 30 days, newest first. A key needs `account:admin`. `GET /webhooks/{webhookId}/deliveries` */
	listWebhookDeliveries(
		webhookId: string,
		query?: ComputePageQuery,
		options?: CallOptions,
	): Promise<WebhookDeliveryPage>;
	/** List GitHub runner integrations. `not_supported` while GitHub runners are off (`KANTEL_GITHUB_RUNNERS=experimental`). A key needs `account:admin`. `GET /github-runners` */
	listGithubRunners(query?: ListGithubRunnersQuery, options?: CallOptions): Promise<GithubRunnersList>;
	/** Connect a GitHub App for runners. From then on, each `workflow_job` the App's webhook sends whose `runs-on` labels a pool's label matches gets a runner: a microVM made from the pool's template on the account's hosts, deleted once its job ends. Answers the webhook's URL and secret (shown once) to give the App. Its runners act through an API key it makes, named for it; revoking that key stops them. Needs protected values (`KANTEL_SECRETS_KEY`), as the App's key is kept sealed. `not_supported` while GitHub runners are off (`KANTEL_GITHUB_RUNNERS=experimental`). A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /github-runners` */
	createGithubRunners(body: CreateGithubRunnersBody, options?: CallOptions): Promise<GithubRunnersWithSecret>;
	/** Start making a GitHub App for runners. Answers the form that makes the App on GitHub, with its webhook, permissions and events filled in (GitHub's App manifest flow). GitHub then sends the browser to the console's Runners page with a `code` and the `state`, for `finishGithubApp` within the hour. Nothing is kept until then. `not_supported` while GitHub runners are off (`KANTEL_GITHUB_RUNNERS=experimental`). A key needs `account:admin`. `POST /github-runners/app` */
	startGithubApp(body?: StartGithubAppBody, options?: CallOptions): Promise<GithubAppForm>;
	/** Connect the GitHub App just made. Trades GitHub's `code` for the App's private key and webhook secret, which go from GitHub to Kantel, are kept sealed and are never answered. Only for the person who started it. The App still has to be installed (`checkGithubRunners` says where). `not_supported` while GitHub runners are off (`KANTEL_GITHUB_RUNNERS=experimental`). A key needs `account:admin`. `POST /github-runners/app/finish` */
	finishGithubApp(body: FinishGithubAppBody, options?: CallOptions): Promise<GithubRunners>;
	/** Get a GitHub runner integration. With each pool's queue and runners (`status`). A key needs `account:admin`. `GET /github-runners/{githubRunnersId}` */
	getGithubRunners(githubRunnersId: string, options?: CallOptions): Promise<GithubRunners>;
	/** Change a GitHub runner integration. Runners already made keep the pool they were made for; disabling it makes no more, and leaves its queue to wait. A key needs `account:admin`. `PATCH /github-runners/{githubRunnersId}` */
	updateGithubRunners(
		githubRunnersId: string,
		body?: UpdateGithubRunnersBody,
		options?: CallOptions,
	): Promise<GithubRunners>;
	/** Disconnect a GitHub App. Deletes its runners' sandboxes, whatever they are running, and revokes its API key. Jobs still queued on GitHub wait there for another runner. A key needs `account:admin`. `DELETE /github-runners/{githubRunnersId}` */
	deleteGithubRunners(githubRunnersId: string, options?: CallOptions): Promise<void>;
	/** List a GitHub runner integration's jobs. The jobs it knows of (those its webhook told it of, and those it found queued on GitHub when it compared queues), newest first, and why any still waits. A key needs `account:admin`. `GET /github-runners/{githubRunnersId}/jobs` */
	listGithubRunnerJobs(githubRunnersId: string, options?: CallOptions): Promise<GithubRunnerJobList>;
	/** Check a GitHub runner integration with GitHub. Asks GitHub whether the App is installed, sends its webhooks here, may register runners and had its last webhook taken. A key needs `account:admin`. `GET /github-runners/{githubRunnersId}/check` */
	checkGithubRunners(githubRunnersId: string, options?: CallOptions): Promise<GithubRunnersCheck>;
	/** Replace a GitHub runner integration's webhook secret. Answers a new webhook secret (shown once) to give the App. The old one is refused from now, so GitHub's webhooks are too until the App has the new one. Runners already made carry on. A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /github-runners/{githubRunnersId}/rotate` */
	rotateGithubRunnersSecret(githubRunnersId: string, options?: CallOptions): Promise<GithubRunnersWithSecret>;
	/** Add or change one runner kind. Sets the kind with this `runs-on` label, whole, and leaves the integration's others as they are. Runners already made finish as they were made. A key needs `account:admin`. `PUT /github-runners/{githubRunnersId}/kinds/{label}` */
	putGithubRunnerKind(
		githubRunnersId: string,
		label: string,
		body: PutGithubRunnerKindBody,
		options?: CallOptions,
	): Promise<GithubRunners>;
	/** Change some of a runner kind's settings. Changes the settings it names and leaves the kind's others as they are, whoever set them; `null` removes one. Runners already made finish as they were made. A key needs `account:admin`. `PATCH /github-runners/{githubRunnersId}/kinds/{label}` */
	updateGithubRunnerKind(
		githubRunnersId: string,
		label: string,
		body?: UpdateGithubRunnerKindBody,
		options?: CallOptions,
	): Promise<GithubRunners>;
	/** Remove one runner kind. Its runners finish the jobs they have; its queued jobs get none. A key needs `account:admin`. `DELETE /github-runners/{githubRunnersId}/kinds/{label}` */
	deleteGithubRunnerKind(githubRunnersId: string, label: string, options?: CallOptions): Promise<void>;
	/** List sticky disks. `not_supported` while sticky disks are off (`KANTEL_STICKY_DISKS=experimental`). A key needs `account:read`. `GET /sticky-disks` */
	listStickyDisks(query?: AccountScopedQuery, options?: CallOptions): Promise<StickyDiskList>;
	/** Create a sticky disk. An empty disk until its first commit. Attach it to a microVM with `stickyDisks` in a create. `not_supported` while sticky disks are off (`KANTEL_STICKY_DISKS=experimental`). A key needs `account:admin`. Idempotent with `options.idempotencyKey`. `POST /sticky-disks` */
	createStickyDisk(body: CreateStickyDiskBody, options?: CallOptions): Promise<StickyDisk>;
	/** Get a sticky disk. With its newest versions. A key needs `account:read`. `GET /sticky-disks/{stickyDiskId}` */
	getStickyDisk(stickyDiskId: string, options?: CallOptions): Promise<StickyDisk>;
	/** Delete a sticky disk. Its versions go from every host. Sandboxes with a copy keep it until they are deleted. A key needs `account:admin`. `DELETE /sticky-disks/{stickyDiskId}` */
	deleteStickyDisk(stickyDiskId: string, options?: CallOptions): Promise<void>;
	/** Commit a sandbox's copy of a sticky disk. Makes the sandbox's copy, as it is now, the disk's next version: later sandboxes on its host start from it. The sandbox must be running; its filesystem is frozen for the moment the copy takes. Commit only from sandboxes you trust: every later sandbox reads what this one wrote. A key needs `snapshots:write`. `POST /sandboxes/{sandboxId}/sticky-disks/{stickyDiskId}/commit` */
	commitStickyDisk(sandboxId: string, stickyDiskId: string, options?: CallOptions): Promise<StickyDiskVersion>;
	/** Get the OpenTelemetry export. Absent: `not_found`. A key needs `account:admin`. `GET /telemetry` */
	getTelemetry(query?: AccountScopedQuery, options?: CallOptions): Promise<TelemetryExport>;
	/** Set the OpenTelemetry export. Sets or replaces the account's one OTLP/HTTP endpoint, sends an empty export to test it, and answers what the collector said. Header values are kept encrypted and never shown again. A key needs `account:admin`. `PUT /telemetry` */
	putTelemetry(body: PutTelemetryBody, options?: CallOptions): Promise<TelemetryTest>;
	/** Remove the OpenTelemetry export. A key needs `account:admin`. `DELETE /telemetry` */
	deleteTelemetry(query?: AccountScopedQuery, options?: CallOptions): Promise<void>;
	/** List base images. Kantel's base images as the index its build publishes them: each image's latest version on the `stable` channel, its newest versions and what their CVE scans found, and the templates built on them. An index that can't be read is answered as `error`, with no images. A deployment super-admin only (a key needs `hosts:admin`). Experimental: `not_supported` unless the deployment has turned image patching on (`KANTEL_IMAGE_PATCHING`). `GET /admin/hosts/images` */
	listBaseImages(options?: CallOptions): Promise<BaseImageList>;
	/** List hosts. Every host that has joined, revoked ones included. A deployment super-admin only (a key needs `hosts:admin`). `GET /admin/hosts` */
	listHosts(options?: CallOptions): Promise<HostList>;
	/** Make a host join token. A one-use token, shown once, and the one-line command that installs the host agent on a Linux machine and joins it with the token. A deployment super-admin only (a key needs `hosts:admin`). Idempotent with `options.idempotencyKey`. `POST /admin/hosts/join-tokens` */
	createHostJoinToken(body?: CreateHostJoinTokenBody, options?: CallOptions): Promise<HostJoinToken>;
	/** Get a host. A deployment super-admin only (a key needs `hosts:admin`). `GET /admin/hosts/{hostId}` */
	getHost(hostId: string, options?: CallOptions): Promise<Host>;
	/** Get a host's usage. Its CPU, memory and disk as it reported them, every 5 seconds over the last hour. Poll with `since` set to the last point's `at` for only the newer points. A deployment super-admin only (a key needs `hosts:admin`). `GET /admin/hosts/{hostId}/usage` */
	getHostUsage(hostId: string, query?: HostUsageQuery, options?: CallOptions): Promise<HostUsage>;
	/** Change a host. Renames it, replaces its labels, drains it, moves it to another pool (a drained host with no sandboxes), or sets its limit on each account's saved snapshots. A deployment super-admin only (a key needs `hosts:admin`). `PATCH /admin/hosts/{hostId}` */
	updateHost(hostId: string, body?: UpdateHostBody, options?: CallOptions): Promise<Host>;
	/** Update a host's agent. Asks the host to update its host agent to `latestVersion`, which it does when `updateAvailable` says so: it fetches that release's `kantel-host`, checks it against the release's `SHA256SUMS` and restarts into it. Its sandboxes keep running, but connections to them through Kantel (SSH, terminals, ports) drop for the few seconds it takes to connect again. Answers once the host has the new binary, with `updating` set until it connects on it. `conflict` when it's revoked or already up to date, `unavailable` when it isn't connected or the latest release can't be read, and `not_supported` when the host refuses. A deployment super-admin only (a key needs `hosts:admin`). `POST /admin/hosts/{hostId}/update` */
	updateHostAgent(hostId: string, options?: CallOptions): Promise<Host>;
	/** Move every sandbox off a host. It drains the host first, where it isn't draining yet, then moves each running, stopped and paused sandbox on it to another host in its pool, two at a time, each as `POST /sandboxes/{sandboxId}/move` does by default: its memory kept where the hosts' CPU and runtime match, restarted otherwise. A stopped sandbox boots on its new host, as a moved one does. Those that can't move (an isolate, one kept to its host by its create, one in error, one no other host in its pool can take) are skipped with the reason; a move that fails leaves its sandbox where it was, with the reason. It carries on across a control plane restart. Undrain the host to stop it: a move under way finishes. Asked again while one is running, it answers that one; after one has ended, it begins again with the sandboxes still there. `conflict` when the host is revoked, `unavailable` while it isn't connected, `not_supported` where the deployment's hosts don't move sandboxes. A deployment super-admin only (a key needs `hosts:admin`). `POST /admin/hosts/{hostId}/evacuation` */
	startHostEvacuation(hostId: string, options?: CallOptions): Promise<HostEvacuation>;
	/** Get a host's evacuation. How far its last evacuation has got: each sandbox's state, where it went, and why one was skipped or failed. `not_found` when it has had none. A deployment super-admin only (a key needs `hosts:admin`). `GET /admin/hosts/{hostId}/evacuation` */
	getHostEvacuation(hostId: string, options?: CallOptions): Promise<HostEvacuation>;
	/** Fetch a sticky disk version onto a host. Has the host fetch a version of a sticky disk from the hosts in its pool that hold it, over the pool's mesh (its pool needs sync on). The host moves only the blocks that differ from the newest version of the disk it holds, and lists the version among its sticky disks once it has it. Answers once the fetch has started. `not_found` for a disk or version the catalogue doesn't have, or one the host may not hold (another account's, or a disk of another pool); `conflict` when no other host in its pool holds it, or the host is revoked; `not_supported` when the host doesn't fetch from its peers (an older kantel-host) or the deployment can't sign fetch grants; `unavailable` while it's away. Experimental. A deployment super-admin only (a key needs `hosts:admin`). `POST /admin/hosts/{hostId}/sticky-disk-fetches` */
	fetchHostStickyDisk(hostId: string, body: FetchHostStickyDiskBody, options?: CallOptions): Promise<void>;
	/** Fetch a saved snapshot onto a host. Has the host fetch a copy of a saved snapshot from the hosts in its pool that hold it, over the pool's mesh (its pool needs sync on). The host first makes sure it has the root image the snapshot's disk is a layer over (the host image version, downloaded from its release, or the template's root filesystem, fetched from a peer), then fetches the disk, and the memory too only when its CPU and runtime match the ones the snapshot was made on; otherwise its copy boots on its disk. It lists the snapshot among its holdings once it has it. Answers once the fetch has started. `not_found` for a snapshot that isn't a saved one, or one the host may not hold (another account's, or of another pool); `conflict` when no other host in its pool holds it, or the host is revoked; `exhausted` when the copy would take the snapshot's account past the host's `savedSnapshotBytesLimit`; `not_supported` when the host doesn't fetch snapshots from its peers (an older kantel-host) or the deployment can't sign fetch grants; `unavailable` while it's away. Experimental. A deployment super-admin only (a key needs `hosts:admin`). `POST /admin/hosts/{hostId}/snapshot-fetches` */
	fetchHostSnapshot(hostId: string, body: FetchHostSnapshotBody, options?: CallOptions): Promise<void>;
	/** Check for host updates. Reads Kantel's latest kantel-host release again now, rather than within the hour, so hosts behind a release just published show `updateAvailable` at once. It reads the release itself and names no version. At most one check every 30 seconds: within that, `checked` is false and nothing more is read. `not_supported` when the deployment sets the version hosts run (`KANTEL_HOST_VERSION`) or reads no release, `unavailable` when the release can't be read. A deployment super-admin only (a key needs `hosts:admin`). `POST /admin/hosts/check-for-updates` */
	checkHostUpdates(options?: CallOptions): Promise<HostReleaseCheck>;
	/** Revoke a host. Revokes its credential and closes its connection. Its sandboxes keep their disks but can't be reached until it joins again. `unavailable`, and not revoked, when its credential is kept by a part of the deployment that is off (an account's own host, with account hosts switched off). A deployment super-admin only (a key needs `hosts:admin`). `DELETE /admin/hosts/{hostId}` */
	revokeHost(hostId: string, options?: CallOptions): Promise<Host>;
	/** Get the public URL. Where hosts reach this control plane: the address join commands give them, and whether only a host on the same machine could use it. A deployment super-admin only (a key needs `hosts:admin`). `GET /admin/public-url` */
	getPublicUrl(options?: CallOptions): Promise<PublicUrl>;
	/** Set the public URL. Sets where hosts reach this control plane, for the join commands made from now on, ahead of the deployment's own `KANTEL_PUBLIC_URL`. `null` goes back to the deployment's own. Hosts that have joined keep the address they joined with. A deployment super-admin only (a key needs `hosts:admin`). `PUT /admin/public-url` */
	setPublicUrl(body: SetPublicUrlBody, options?: CallOptions): Promise<PublicUrl>;
	/** Get the grant keys. The Ed25519 key the control plane signs hosts' fetch grants with, made on first use; the key a rotation made, until it begins signing; and the keys rotated out that hosts still accept. Only public keys: private keys are kept sealed and never shown. `not_supported` when the deployment has no grant key: sticky disks are off, or there is no secrets key (`KANTEL_SECRETS_KEY`) to keep one. A deployment super-admin only (a key needs `hosts:admin`). `GET /admin/grant-key` */
	getGrantKeys(options?: CallOptions): Promise<GrantKeys>;
	/** Rotate the grant key. Makes a new grant key and sends connected hosts their welcome again with it (`next`). It signs grants from 3 minutes on, once every connected host has it, and the key it replaces is still accepted for 16 minutes after that, a grant's lifetime and a minute, so fetches under way finish. Hosts too old to hold more than one key take the new one when it begins signing, and fetch again with a new grant one the old key signed. Each call rotates again: a key published and not yet signing is replaced. `not_supported` when the deployment has no grant key: sticky disks are off, or there is no secrets key (`KANTEL_SECRETS_KEY`) to keep one. A deployment super-admin only (a key needs `hosts:admin`). `POST /admin/grant-key/rotate` */
	rotateGrantKey(options?: CallOptions): Promise<GrantKeys>;
	/** List the deployment's pools. The pools the deployment's shared hosts are in, the default first made if there is none yet. A deployment super-admin only (a key needs `hosts:admin`). `GET /admin/pools` */
	listPools(options?: CallOptions): Promise<PoolList>;
	/** Make a pool of shared hosts. An empty pool, for join tokens and moves to put shared hosts in. `conflict` when the name is taken. A host is moved between pools with `pool` on a host's change, once it is drained and has no sandboxes. A deployment super-admin only (a key needs `hosts:admin`). Idempotent with `options.idempotencyKey`. `POST /admin/pools` */
	createPool(body: CreatePoolBody, options?: CallOptions): Promise<Pool>;
	/** Change a pool of shared hosts. Renames it, or makes it the deployment's default pool. A deployment super-admin only (a key needs `hosts:admin`). `PATCH /admin/pools/{poolId}` */
	updatePool(poolId: string, body?: UpdatePoolBody, options?: CallOptions): Promise<Pool>;
	/** Delete a pool of shared hosts. Only an empty pool that isn't the default: `conflict` while a host is in it. A deployment super-admin only (a key needs `hosts:admin`). `DELETE /admin/pools/{poolId}` */
	deletePool(poolId: string, options?: CallOptions): Promise<void>;
	/** Make a join token for one of your own hosts. A one-use token, shown once, and the one-line command that installs the host agent on a Linux machine and joins it to the account (the caller's personal account unless `account` names an organisation). The host dials out to this deployment and keeps the connection open, so it needs no inbound port. Once it has joined, the account's new sandboxes go on its own hosts, and no other account's sandboxes ever do. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). Idempotent with `options.idempotencyKey`. `POST /hosts/join-tokens` */
	createAccountJoinToken(body?: CreateAccountJoinTokenBody, options?: CallOptions): Promise<AccountJoinToken>;
	/** List an account's hosts. The hosts joined to the account, revoked ones included. The deployment's shared hosts aren't listed. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `GET /hosts` */
	listAccountHosts(query?: AccountScopedQuery, options?: CallOptions): Promise<HostList>;
	/** Get one of an account's hosts. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `GET /hosts/{hostId}` */
	getAccountHost(hostId: string, options?: CallOptions): Promise<Host>;
	/** Get one of an account's hosts' usage. Its CPU, memory and disk as it reported them, every 5 seconds over the last hour. Poll with `since` set to the last point's `at` for only the newer points. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `GET /hosts/{hostId}/usage` */
	getAccountHostUsage(hostId: string, query?: HostUsageQuery, options?: CallOptions): Promise<HostUsage>;
	/** Get several hosts' usage. `getAccountHostUsage` for each host named, in one call; for a super-admin (scope `hosts:admin`), any host. One the caller may not see is left out. A key needs `account:read`. `GET /host-usage` */
	listHostUsage(query: HostReadingsQuery, options?: CallOptions): Promise<HostUsageList>;
	/** Change one of an account's hosts. Renames it, replaces its labels, drains it, moves it to another pool (a drained host with no sandboxes), or sets its limit on each account's saved snapshots. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `PATCH /hosts/{hostId}` */
	updateAccountHost(hostId: string, body?: UpdateHostBody, options?: CallOptions): Promise<Host>;
	/** Update the agent of one of an account's hosts. Asks the host to update its host agent to `latestVersion`, which it does when `updateAvailable` says so: it fetches that release's `kantel-host`, checks it against the release's `SHA256SUMS` and restarts into it. Its sandboxes keep running, but connections to them through Kantel (SSH, terminals, ports) drop for the few seconds it takes to connect again. Answers once the host has the new binary, with `updating` set until it connects on it. `conflict` when it's revoked or already up to date, `unavailable` when it isn't connected or the latest release can't be read, and `not_supported` when the host refuses. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `POST /hosts/{hostId}/update` */
	updateAccountHostAgent(hostId: string, options?: CallOptions): Promise<Host>;
	/** Move every sandbox off one of an account's hosts. It drains the host first, where it isn't draining yet, then moves each running, stopped and paused sandbox on it to another host in its pool, two at a time, each as `POST /sandboxes/{sandboxId}/move` does by default: its memory kept where the hosts' CPU and runtime match, restarted otherwise. A stopped sandbox boots on its new host, as a moved one does. Those that can't move (an isolate, one kept to its host by its create, one in error, one no other host in its pool can take) are skipped with the reason; a move that fails leaves its sandbox where it was, with the reason. It carries on across a control plane restart. Undrain the host to stop it: a move under way finishes. Asked again while one is running, it answers that one; after one has ended, it begins again with the sandboxes still there. `conflict` when the host is revoked, `unavailable` while it isn't connected, `not_supported` where the deployment's hosts don't move sandboxes. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `POST /hosts/{hostId}/evacuation` */
	startAccountHostEvacuation(hostId: string, options?: CallOptions): Promise<HostEvacuation>;
	/** Get the evacuation of one of an account's hosts. How far its last evacuation has got: each sandbox's state, where it went, and why one was skipped or failed. `not_found` when it has had none. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `GET /hosts/{hostId}/evacuation` */
	getAccountHostEvacuation(hostId: string, options?: CallOptions): Promise<HostEvacuation>;
	/** Remove one of an account's hosts. Revokes its credential and closes its connection. Its sandboxes keep their disks but can't be reached until it joins again. Run `sudo kantel-host uninstall` on the machine to take the agent off it. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `DELETE /hosts/{hostId}` */
	removeAccountHost(hostId: string, options?: CallOptions): Promise<Host>;
	/** List an account's pools. The pools the account's own hosts are in, the default first made if there is none yet. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `GET /pools` */
	listAccountPools(query?: AccountScopedQuery, options?: CallOptions): Promise<PoolList>;
	/** Make a pool of an account's hosts. An empty pool, for join tokens and moves to put the account's hosts in. `conflict` when the account has a pool of that name. A host is moved between pools with `pool` on a host's change, once it is drained and has no sandboxes. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). Idempotent with `options.idempotencyKey`. `POST /pools` */
	createAccountPool(body: CreateAccountPoolBody, options?: CallOptions): Promise<Pool>;
	/** Change one of an account's pools. Renames it, or makes it the account's default pool. A name is looked for in the caller's own account (its personal account, or an API key's). A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `PATCH /pools/{poolId}` */
	updateAccountPool(poolId: string, body?: UpdatePoolBody, options?: CallOptions): Promise<Pool>;
	/** Delete one of an account's pools. Only an empty pool that isn't the default: `conflict` while a host is in it. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned account hosts on (`KANTEL_ACCOUNT_HOSTS`). `DELETE /pools/{poolId}` */
	deleteAccountPool(poolId: string, options?: CallOptions): Promise<void>;
	/** Bring a sandbox's bucket mounts up to date. Lists each bucket mount's prefix again (just the one at `path` with it) and answers once the sandbox shows that listing: anything in the bucket before the call is there for the next file the sandbox opens, and anything deleted is gone. Call it after changing a bucket a sandbox mounts, such as publishing a new version of a skill, before the sandbox uses it. A file already open keeps reading the version it opened. Each `listedAt` is when the listing began. A listing that fails, or a sandbox that doesn't take it, is `unavailable`, naming the mount: the mount carries on with what it showed before. A bundle or manifest mount at `path` is `invalid` (it never changes: mount another digest or manifest), and a `path` with no mount `not_found`. A sandbox that is starting is waited for; one that is stopped or paused is `conflict`: resume it first. A sandbox with no bucket mounts answers no items. A key needs `sandboxes:write`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `POST /sandboxes/{sandboxId}/mounts/refresh` */
	refreshSandboxMounts(sandboxId: string, body?: RefreshMountsBody, options?: CallOptions): Promise<RefreshedMountList>;
	/** Upload a bundle. Stores a tar of files once in the account (the caller's personal account unless `account` names an organisation), named by its SHA-256, for sandboxes to mount read-only (`mounts` on create). Uploading a tar the account has already is answered with that bundle (200), and stores nothing again. With `digest`, bytes that don't match are refused. A key needs `sandboxes:write`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `POST /bundles` */
	uploadBundle(body: RawBody, query?: UploadBundleQuery, options?: CallOptions): Promise<Bundle>;
	/** List bundles. The account's bundles, newest first. A key needs `sandboxes:read`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `GET /bundles` */
	listBundles(query?: AccountScopedQuery, options?: CallOptions): Promise<BundleList>;
	/** Get a bundle. A key needs `sandboxes:read`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `GET /bundles/{digest}` */
	getBundle(digest: string, query?: AccountScopedQuery, options?: CallOptions): Promise<Bundle>;
	/** Delete a bundle. Removes it from the account. Refused (`conflict`) while a sandbox of the account that still exists mounts it, stopped ones included, since they mount it again when they start: delete those sandboxes first. A key needs `sandboxes:write`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `DELETE /bundles/{digest}` */
	deleteBundle(digest: string, query?: AccountScopedQuery, options?: CallOptions): Promise<void>;
	/** Create a bucket source. A bucket the account's sandboxes may mount prefixes or manifests of (`mounts` on create), with the credentials that read it. The credentials are kept encrypted and never shown again; only the host of a sandbox that mounts the bucket is given them, and never the sandbox. Credentials need the deployment's secrets key (`not_supported` without one). A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). Idempotent with `options.idempotencyKey`. `POST /bucket-sources` */
	createBucketSource(body: CreateBucketSourceBody, options?: CallOptions): Promise<BucketSource>;
	/** List bucket sources. The account's bucket sources, oldest first. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `GET /bucket-sources` */
	listBucketSources(query?: AccountScopedQuery, options?: CallOptions): Promise<BucketSourceList>;
	/** Get a bucket source. Never its credentials. A key needs `account:read`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `GET /bucket-sources/{bucketSourceId}` */
	getBucketSource(bucketSourceId: string, options?: CallOptions): Promise<BucketSource>;
	/** Replace a bucket source's credentials. Replaces the credentials that read the bucket, such as a short-lived token before it expires: hosts take the new ones the next time they ask for the source, which is within ten minutes, and from a minute before the old ones' `expiresAt`. Files already read stay in the host's cache. Credentials already past their `expiresAt` are `invalid`, and an access token is for a `gcs` source only. Needs the deployment's secrets key (`not_supported` without one). A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `PUT /bucket-sources/{bucketSourceId}/credentials` */
	setBucketSourceCredentials(
		bucketSourceId: string,
		body: SetBucketSourceCredentialsBody,
		options?: CallOptions,
	): Promise<BucketSource>;
	/** Delete a bucket source. Removes it and its credentials. Refused (`conflict`) while a sandbox of the account that still exists mounts it, stopped ones included: delete those sandboxes first. A key needs `account:admin`. Experimental: `not_supported` unless the deployment has turned mounts on (`KANTEL_MOUNTS=experimental`). `DELETE /bucket-sources/{bucketSourceId}` */
	deleteBucketSource(bucketSourceId: string, options?: CallOptions): Promise<void>;
}

/** A client for Kantel's public API over `fetch`. */
export function createKantelClient(options: KantelClientOptions): KantelClient {
	return {
		embedBrowserSession: (sessionId, browserSessionId, body, callOptions) =>
			send(
				options,
				{
					method: "POST",
					path: `/sessions/${encodeURIComponent(sessionId)}/browsers/${encodeURIComponent(browserSessionId)}/embed`,
					body,
				},
				callOptions,
			),
		createProject: (body, callOptions) => send(options, { method: "POST", path: "/projects", body }, callOptions),
		getCaller: (callOptions) => send(options, { method: "GET", path: "/whoami" }, callOptions),
		deleteCaller: (callOptions) => send(options, { method: "DELETE", path: "/whoami" }, callOptions),
		listAccounts: (callOptions) => send(options, { method: "GET", path: "/accounts" }, callOptions),
		createOrganisation: (body, callOptions) =>
			send(options, { method: "POST", path: "/accounts", body, idempotent: true }, callOptions),
		joinOrganisation: (body, callOptions) =>
			send(options, { method: "POST", path: "/accounts/join", body }, callOptions),
		getAccount: (accountId, callOptions) =>
			send(options, { method: "GET", path: `/accounts/${encodeURIComponent(accountId)}` }, callOptions),
		updateAccount: (accountId, body = {}, callOptions) =>
			send(options, { method: "PATCH", path: `/accounts/${encodeURIComponent(accountId)}`, body }, callOptions),
		deleteOrganisation: (accountId, callOptions) =>
			send(options, { method: "DELETE", path: `/accounts/${encodeURIComponent(accountId)}` }, callOptions),
		getAccountUsage: (accountId, query, callOptions) =>
			send(options, { method: "GET", path: `/accounts/${encodeURIComponent(accountId)}/usage`, query }, callOptions),
		listMembers: (accountId, callOptions) =>
			send(options, { method: "GET", path: `/accounts/${encodeURIComponent(accountId)}/members` }, callOptions),
		updateMember: (accountId, userId, body, callOptions) =>
			send(
				options,
				{
					method: "PATCH",
					path: `/accounts/${encodeURIComponent(accountId)}/members/${encodeURIComponent(userId)}`,
					body,
				},
				callOptions,
			),
		removeMember: (accountId, userId, callOptions) =>
			send(
				options,
				{ method: "DELETE", path: `/accounts/${encodeURIComponent(accountId)}/members/${encodeURIComponent(userId)}` },
				callOptions,
			),
		listInvites: (accountId, callOptions) =>
			send(options, { method: "GET", path: `/accounts/${encodeURIComponent(accountId)}/invites` }, callOptions),
		createInvite: (accountId, body = {}, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/accounts/${encodeURIComponent(accountId)}/invites`, body, idempotent: true },
				callOptions,
			),
		revokeInvite: (accountId, inviteId, callOptions) =>
			send(
				options,
				{
					method: "DELETE",
					path: `/accounts/${encodeURIComponent(accountId)}/invites/${encodeURIComponent(inviteId)}`,
				},
				callOptions,
			),
		listSandboxes: (query, callOptions) => send(options, { method: "GET", path: "/sandboxes", query }, callOptions),
		getSandboxShapes: (query, callOptions) =>
			send(options, { method: "GET", path: "/sandbox-shapes", query }, callOptions),
		createSandbox: (body = {}, callOptions) =>
			send(options, { method: "POST", path: "/sandboxes", body, idempotent: true }, callOptions),
		getSandbox: (sandboxId, callOptions) =>
			send(options, { method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}` }, callOptions),
		updateSandbox: (sandboxId, body = {}, callOptions) =>
			send(
				options,
				{ method: "PATCH", path: `/sandboxes/${encodeURIComponent(sandboxId)}`, body, idempotent: true },
				callOptions,
			),
		startSandbox: (sandboxId, body = {}, callOptions) =>
			send(options, { method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/start`, body }, callOptions),
		stopSandbox: (sandboxId, body = {}, callOptions) =>
			send(options, { method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/stop`, body }, callOptions),
		resumeSandbox: (sandboxId, body = {}, callOptions) =>
			send(options, { method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/resume`, body }, callOptions),
		forkSandbox: (sandboxId, body = {}, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/fork`, body, idempotent: true },
				callOptions,
			),
		upgradeSandbox: (sandboxId, body = {}, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/upgrade`, body, idempotent: true },
				callOptions,
			),
		moveSandbox: (sandboxId, body = {}, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/move`, body, idempotent: true },
				callOptions,
			),
		planSandboxMove: (sandboxId, callOptions) =>
			send(options, { method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/move` }, callOptions),
		recoverSandbox: (sandboxId, body = {}, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/recover`, body, idempotent: true },
				callOptions,
			),
		restartSandboxOnLatest: (sandboxId, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/restart-on-latest`, idempotent: true },
				callOptions,
			),
		deleteSandbox: (sandboxId, callOptions) =>
			send(
				options,
				{ method: "DELETE", path: `/sandboxes/${encodeURIComponent(sandboxId)}`, idempotent: true },
				callOptions,
			),
		getSandboxUsage: (sandboxId, query, callOptions) =>
			send(options, { method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/usage`, query }, callOptions),
		listSandboxUsage: (query, callOptions) =>
			send(options, { method: "GET", path: "/sandbox-usage", query }, callOptions),
		listSandboxProcesses: (sandboxId, query, callOptions) =>
			send(
				options,
				{ method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/processes`, query },
				callOptions,
			),
		runCommand: (sandboxId, body, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/commands`, body, idempotent: true },
				callOptions,
			),
		listCommands: (sandboxId, query, callOptions) =>
			send(
				options,
				{ method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/commands`, query },
				callOptions,
			),
		getCommand: (sandboxId, commandId, callOptions) =>
			send(
				options,
				{
					method: "GET",
					path: `/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}`,
				},
				callOptions,
			),
		readCommandOutput: (sandboxId, commandId, query, callOptions) =>
			send(
				options,
				{
					method: "GET",
					path: `/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}/output`,
					query,
				},
				callOptions,
			),
		followCommand: (sandboxId, commandId, query, callOptions) =>
			send(
				options,
				{
					method: "GET",
					path: `/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}/follow`,
					query,
				},
				callOptions,
			),
		killCommand: (sandboxId, commandId, callOptions) =>
			send(
				options,
				{
					method: "DELETE",
					path: `/sandboxes/${encodeURIComponent(sandboxId)}/commands/${encodeURIComponent(commandId)}`,
				},
				callOptions,
			),
		readFile: (sandboxId, query, callOptions) =>
			send(options, { method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files`, query }, callOptions),
		writeFile: (sandboxId, body, callOptions) =>
			send(options, { method: "PUT", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files`, body }, callOptions),
		createFile: (sandboxId, body, callOptions) =>
			send(options, { method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files`, body }, callOptions),
		deleteFile: (sandboxId, query, callOptions) =>
			send(
				options,
				{ method: "DELETE", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files`, query },
				callOptions,
			),
		listFiles: (sandboxId, query, callOptions) =>
			send(
				options,
				{ method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files/list`, query },
				callOptions,
			),
		writeFilePart: (sandboxId, body, query, callOptions) =>
			send(
				options,
				{
					method: "PUT",
					path: `/sandboxes/${encodeURIComponent(sandboxId)}/files/parts`,
					query,
					raw: { body, type: "application/octet-stream" },
				},
				callOptions,
			),
		completeFileParts: (sandboxId, body, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files/parts/complete`, body },
				callOptions,
			),
		abortFileParts: (sandboxId, query, callOptions) =>
			send(
				options,
				{ method: "DELETE", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files/parts`, query },
				callOptions,
			),
		createUploadUrl: (sandboxId, body, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files/upload-url`, body },
				callOptions,
			),
		createDownloadUrl: (sandboxId, body, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/files/download-url`, body },
				callOptions,
			),
		extractArchive: (sandboxId, body, query, callOptions) =>
			send(
				options,
				{
					method: "PUT",
					path: `/sandboxes/${encodeURIComponent(sandboxId)}/files/archive`,
					query,
					raw: { body, type: "application/x-tar" },
				},
				callOptions,
			),
		listPorts: (sandboxId, callOptions) =>
			send(options, { method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/ports` }, callOptions),
		exposePort: (sandboxId, body, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/ports`, body, idempotent: true },
				callOptions,
			),
		hidePort: (sandboxId, port, callOptions) =>
			send(
				options,
				{ method: "DELETE", path: `/sandboxes/${encodeURIComponent(sandboxId)}/ports/${encodeURIComponent(port)}` },
				callOptions,
			),
		openSsh: (sandboxId, body = {}, callOptions) =>
			send(options, { method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/ssh`, body }, callOptions),
		openDesktop: (sandboxId, body = {}, callOptions) =>
			send(options, { method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/desktop`, body }, callOptions),
		openBrowser: (sandboxId, body = {}, callOptions) =>
			send(options, { method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/browser`, body }, callOptions),
		listSnapshots: (query, callOptions) => send(options, { method: "GET", path: "/snapshots", query }, callOptions),
		takeSnapshot: (sandboxId, body = {}, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/snapshots`, body, idempotent: true },
				callOptions,
			),
		saveSnapshot: (body, callOptions) =>
			send(options, { method: "POST", path: "/snapshots", body, idempotent: true }, callOptions),
		getSnapshot: (snapshotId, callOptions) =>
			send(options, { method: "GET", path: `/snapshots/${encodeURIComponent(snapshotId)}` }, callOptions),
		listSnapshotFiles: (snapshotId, query, callOptions) =>
			send(options, { method: "GET", path: `/snapshots/${encodeURIComponent(snapshotId)}/files`, query }, callOptions),
		readSnapshotFile: (snapshotId, query, callOptions) =>
			send(options, { method: "GET", path: `/snapshots/${encodeURIComponent(snapshotId)}/file`, query }, callOptions),
		deleteSnapshot: (snapshotId, callOptions) =>
			send(options, { method: "DELETE", path: `/snapshots/${encodeURIComponent(snapshotId)}` }, callOptions),
		listApiKeys: (query, callOptions) => send(options, { method: "GET", path: "/api-keys", query }, callOptions),
		createApiKey: (body, callOptions) =>
			send(options, { method: "POST", path: "/api-keys", body, idempotent: true }, callOptions),
		getApiKey: (apiKeyId, callOptions) =>
			send(options, { method: "GET", path: `/api-keys/${encodeURIComponent(apiKeyId)}` }, callOptions),
		rotateApiKey: (apiKeyId, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/api-keys/${encodeURIComponent(apiKeyId)}/rotate`, idempotent: true },
				callOptions,
			),
		revokeApiKey: (apiKeyId, callOptions) =>
			send(options, { method: "DELETE", path: `/api-keys/${encodeURIComponent(apiKeyId)}` }, callOptions),
		listPersonalTokens: (callOptions) => send(options, { method: "GET", path: "/personal-tokens" }, callOptions),
		createPersonalToken: (body, callOptions) =>
			send(options, { method: "POST", path: "/personal-tokens", body, idempotent: true }, callOptions),
		revokePersonalToken: (tokenId, callOptions) =>
			send(options, { method: "DELETE", path: `/personal-tokens/${encodeURIComponent(tokenId)}` }, callOptions),
		startDeviceLogin: (body = {}, callOptions) =>
			send(options, { method: "POST", path: "/auth/device", body }, callOptions),
		pollDeviceLogin: (body, callOptions) =>
			send(options, { method: "POST", path: "/auth/device/token", body }, callOptions),
		getDeviceLogin: (userCode, callOptions) =>
			send(options, { method: "GET", path: `/auth/device/${encodeURIComponent(userCode)}` }, callOptions),
		approveDeviceLogin: (userCode, body = {}, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/auth/device/${encodeURIComponent(userCode)}/approve`, body },
				callOptions,
			),
		denyDeviceLogin: (userCode, callOptions) =>
			send(options, { method: "POST", path: `/auth/device/${encodeURIComponent(userCode)}/deny` }, callOptions),
		getProxySettings: (query, callOptions) => send(options, { method: "GET", path: "/proxy", query }, callOptions),
		putProxySettings: (body, callOptions) => send(options, { method: "PUT", path: "/proxy", body }, callOptions),
		listEnvironments: (query, callOptions) =>
			send(options, { method: "GET", path: "/environments", query }, callOptions),
		createEnvironment: (body, callOptions) =>
			send(options, { method: "POST", path: "/environments", body, idempotent: true }, callOptions),
		getEnvironment: (environmentId, callOptions) =>
			send(options, { method: "GET", path: `/environments/${encodeURIComponent(environmentId)}` }, callOptions),
		updateEnvironment: (environmentId, body = {}, callOptions) =>
			send(options, { method: "PATCH", path: `/environments/${encodeURIComponent(environmentId)}`, body }, callOptions),
		deleteEnvironment: (environmentId, callOptions) =>
			send(options, { method: "DELETE", path: `/environments/${encodeURIComponent(environmentId)}` }, callOptions),
		setEnvironmentVariable: (environmentId, name, body = {}, callOptions) =>
			send(
				options,
				{
					method: "PUT",
					path: `/environments/${encodeURIComponent(environmentId)}/variables/${encodeURIComponent(name)}`,
					body,
				},
				callOptions,
			),
		deleteEnvironmentVariable: (environmentId, name, callOptions) =>
			send(
				options,
				{
					method: "DELETE",
					path: `/environments/${encodeURIComponent(environmentId)}/variables/${encodeURIComponent(name)}`,
				},
				callOptions,
			),
		setEnvironmentFile: (environmentId, body, callOptions) =>
			send(
				options,
				{ method: "PUT", path: `/environments/${encodeURIComponent(environmentId)}/files`, body },
				callOptions,
			),
		deleteEnvironmentFile: (environmentId, query, callOptions) =>
			send(
				options,
				{ method: "DELETE", path: `/environments/${encodeURIComponent(environmentId)}/files`, query },
				callOptions,
			),
		putEnvironmentRepos: (environmentId, body, callOptions) =>
			send(
				options,
				{ method: "PUT", path: `/environments/${encodeURIComponent(environmentId)}/repos`, body },
				callOptions,
			),
		putEnvironmentGrants: (environmentId, body, callOptions) =>
			send(
				options,
				{ method: "PUT", path: `/environments/${encodeURIComponent(environmentId)}/grants`, body },
				callOptions,
			),
		setEnvironmentGitSigning: (environmentId, body = {}, callOptions) =>
			send(
				options,
				{ method: "PUT", path: `/environments/${encodeURIComponent(environmentId)}/git-signing`, body },
				callOptions,
			),
		deleteEnvironmentGitSigning: (environmentId, callOptions) =>
			send(
				options,
				{ method: "DELETE", path: `/environments/${encodeURIComponent(environmentId)}/git-signing` },
				callOptions,
			),
		listEgress: (query, callOptions) => send(options, { method: "GET", path: "/egress", query }, callOptions),
		getSandboxEgress: (sandboxId, query, callOptions) =>
			send(options, { method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/egress`, query }, callOptions),
		putSandboxGrants: (sandboxId, body, callOptions) =>
			send(options, { method: "PUT", path: `/sandboxes/${encodeURIComponent(sandboxId)}/grants`, body }, callOptions),
		listSandboxEnvironments: (sandboxId, callOptions) =>
			send(options, { method: "GET", path: `/sandboxes/${encodeURIComponent(sandboxId)}/environments` }, callOptions),
		attachSandboxEnvironment: (sandboxId, body, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/environments`, body },
				callOptions,
			),
		detachSandboxEnvironment: (sandboxId, environmentId, callOptions) =>
			send(
				options,
				{
					method: "DELETE",
					path: `/sandboxes/${encodeURIComponent(sandboxId)}/environments/${encodeURIComponent(environmentId)}`,
				},
				callOptions,
			),
		listTemplates: (query, callOptions) => send(options, { method: "GET", path: "/templates", query }, callOptions),
		createTemplate: (body, callOptions) =>
			send(options, { method: "POST", path: "/templates", body, idempotent: true }, callOptions),
		getTemplate: (templateId, callOptions) =>
			send(options, { method: "GET", path: `/templates/${encodeURIComponent(templateId)}` }, callOptions),
		updateTemplate: (templateId, body = {}, callOptions) =>
			send(options, { method: "PATCH", path: `/templates/${encodeURIComponent(templateId)}`, body }, callOptions),
		deleteTemplate: (templateId, callOptions) =>
			send(options, { method: "DELETE", path: `/templates/${encodeURIComponent(templateId)}` }, callOptions),
		listTemplateVersions: (templateId, callOptions) =>
			send(options, { method: "GET", path: `/templates/${encodeURIComponent(templateId)}/versions` }, callOptions),
		listTemplateSnapshots: (templateId, callOptions) =>
			send(options, { method: "GET", path: `/templates/${encodeURIComponent(templateId)}/snapshots` }, callOptions),
		rebuildTemplate: (templateId, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/templates/${encodeURIComponent(templateId)}/rebuild`, idempotent: true },
				callOptions,
			),
		listTemplateBases: (callOptions) => send(options, { method: "GET", path: "/template-bases" }, callOptions),
		publishTemplateBase: (body, callOptions) =>
			send(options, { method: "POST", path: "/template-bases", body }, callOptions),
		listEvents: (query, callOptions) => send(options, { method: "GET", path: "/events", query }, callOptions),
		watchEvents: (handlers, query, callOptions) =>
			openStream(options, { method: "GET", path: "/events/live", query, events: true }, handlers, callOptions),
		listWebhooks: (query, callOptions) => send(options, { method: "GET", path: "/webhooks", query }, callOptions),
		createWebhook: (body, callOptions) =>
			send(options, { method: "POST", path: "/webhooks", body, idempotent: true }, callOptions),
		getWebhook: (webhookId, callOptions) =>
			send(options, { method: "GET", path: `/webhooks/${encodeURIComponent(webhookId)}` }, callOptions),
		updateWebhook: (webhookId, body = {}, callOptions) =>
			send(options, { method: "PATCH", path: `/webhooks/${encodeURIComponent(webhookId)}`, body }, callOptions),
		deleteWebhook: (webhookId, callOptions) =>
			send(options, { method: "DELETE", path: `/webhooks/${encodeURIComponent(webhookId)}` }, callOptions),
		rotateWebhookSecret: (webhookId, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/webhooks/${encodeURIComponent(webhookId)}/rotate`, idempotent: true },
				callOptions,
			),
		testWebhook: (webhookId, callOptions) =>
			send(options, { method: "POST", path: `/webhooks/${encodeURIComponent(webhookId)}/test` }, callOptions),
		listWebhookDeliveries: (webhookId, query, callOptions) =>
			send(
				options,
				{ method: "GET", path: `/webhooks/${encodeURIComponent(webhookId)}/deliveries`, query },
				callOptions,
			),
		listGithubRunners: (query, callOptions) =>
			send(options, { method: "GET", path: "/github-runners", query }, callOptions),
		createGithubRunners: (body, callOptions) =>
			send(options, { method: "POST", path: "/github-runners", body, idempotent: true }, callOptions),
		startGithubApp: (body = {}, callOptions) =>
			send(options, { method: "POST", path: "/github-runners/app", body }, callOptions),
		finishGithubApp: (body, callOptions) =>
			send(options, { method: "POST", path: "/github-runners/app/finish", body }, callOptions),
		getGithubRunners: (githubRunnersId, callOptions) =>
			send(options, { method: "GET", path: `/github-runners/${encodeURIComponent(githubRunnersId)}` }, callOptions),
		updateGithubRunners: (githubRunnersId, body = {}, callOptions) =>
			send(
				options,
				{ method: "PATCH", path: `/github-runners/${encodeURIComponent(githubRunnersId)}`, body },
				callOptions,
			),
		deleteGithubRunners: (githubRunnersId, callOptions) =>
			send(options, { method: "DELETE", path: `/github-runners/${encodeURIComponent(githubRunnersId)}` }, callOptions),
		listGithubRunnerJobs: (githubRunnersId, callOptions) =>
			send(
				options,
				{ method: "GET", path: `/github-runners/${encodeURIComponent(githubRunnersId)}/jobs` },
				callOptions,
			),
		checkGithubRunners: (githubRunnersId, callOptions) =>
			send(
				options,
				{ method: "GET", path: `/github-runners/${encodeURIComponent(githubRunnersId)}/check` },
				callOptions,
			),
		rotateGithubRunnersSecret: (githubRunnersId, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/github-runners/${encodeURIComponent(githubRunnersId)}/rotate`, idempotent: true },
				callOptions,
			),
		putGithubRunnerKind: (githubRunnersId, label, body, callOptions) =>
			send(
				options,
				{
					method: "PUT",
					path: `/github-runners/${encodeURIComponent(githubRunnersId)}/kinds/${encodeURIComponent(label)}`,
					body,
				},
				callOptions,
			),
		updateGithubRunnerKind: (githubRunnersId, label, body = {}, callOptions) =>
			send(
				options,
				{
					method: "PATCH",
					path: `/github-runners/${encodeURIComponent(githubRunnersId)}/kinds/${encodeURIComponent(label)}`,
					body,
				},
				callOptions,
			),
		deleteGithubRunnerKind: (githubRunnersId, label, callOptions) =>
			send(
				options,
				{
					method: "DELETE",
					path: `/github-runners/${encodeURIComponent(githubRunnersId)}/kinds/${encodeURIComponent(label)}`,
				},
				callOptions,
			),
		listStickyDisks: (query, callOptions) =>
			send(options, { method: "GET", path: "/sticky-disks", query }, callOptions),
		createStickyDisk: (body, callOptions) =>
			send(options, { method: "POST", path: "/sticky-disks", body, idempotent: true }, callOptions),
		getStickyDisk: (stickyDiskId, callOptions) =>
			send(options, { method: "GET", path: `/sticky-disks/${encodeURIComponent(stickyDiskId)}` }, callOptions),
		deleteStickyDisk: (stickyDiskId, callOptions) =>
			send(options, { method: "DELETE", path: `/sticky-disks/${encodeURIComponent(stickyDiskId)}` }, callOptions),
		commitStickyDisk: (sandboxId, stickyDiskId, callOptions) =>
			send(
				options,
				{
					method: "POST",
					path: `/sandboxes/${encodeURIComponent(sandboxId)}/sticky-disks/${encodeURIComponent(stickyDiskId)}/commit`,
				},
				callOptions,
			),
		getTelemetry: (query, callOptions) => send(options, { method: "GET", path: "/telemetry", query }, callOptions),
		putTelemetry: (body, callOptions) => send(options, { method: "PUT", path: "/telemetry", body }, callOptions),
		deleteTelemetry: (query, callOptions) =>
			send(options, { method: "DELETE", path: "/telemetry", query }, callOptions),
		listBaseImages: (callOptions) => send(options, { method: "GET", path: "/admin/hosts/images" }, callOptions),
		listHosts: (callOptions) => send(options, { method: "GET", path: "/admin/hosts" }, callOptions),
		createHostJoinToken: (body = {}, callOptions) =>
			send(options, { method: "POST", path: "/admin/hosts/join-tokens", body, idempotent: true }, callOptions),
		getHost: (hostId, callOptions) =>
			send(options, { method: "GET", path: `/admin/hosts/${encodeURIComponent(hostId)}` }, callOptions),
		getHostUsage: (hostId, query, callOptions) =>
			send(options, { method: "GET", path: `/admin/hosts/${encodeURIComponent(hostId)}/usage`, query }, callOptions),
		updateHost: (hostId, body = {}, callOptions) =>
			send(options, { method: "PATCH", path: `/admin/hosts/${encodeURIComponent(hostId)}`, body }, callOptions),
		updateHostAgent: (hostId, callOptions) =>
			send(options, { method: "POST", path: `/admin/hosts/${encodeURIComponent(hostId)}/update` }, callOptions),
		startHostEvacuation: (hostId, callOptions) =>
			send(options, { method: "POST", path: `/admin/hosts/${encodeURIComponent(hostId)}/evacuation` }, callOptions),
		getHostEvacuation: (hostId, callOptions) =>
			send(options, { method: "GET", path: `/admin/hosts/${encodeURIComponent(hostId)}/evacuation` }, callOptions),
		fetchHostStickyDisk: (hostId, body, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/admin/hosts/${encodeURIComponent(hostId)}/sticky-disk-fetches`, body },
				callOptions,
			),
		fetchHostSnapshot: (hostId, body, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/admin/hosts/${encodeURIComponent(hostId)}/snapshot-fetches`, body },
				callOptions,
			),
		checkHostUpdates: (callOptions) =>
			send(options, { method: "POST", path: "/admin/hosts/check-for-updates" }, callOptions),
		revokeHost: (hostId, callOptions) =>
			send(options, { method: "DELETE", path: `/admin/hosts/${encodeURIComponent(hostId)}` }, callOptions),
		getPublicUrl: (callOptions) => send(options, { method: "GET", path: "/admin/public-url" }, callOptions),
		setPublicUrl: (body, callOptions) => send(options, { method: "PUT", path: "/admin/public-url", body }, callOptions),
		getGrantKeys: (callOptions) => send(options, { method: "GET", path: "/admin/grant-key" }, callOptions),
		rotateGrantKey: (callOptions) => send(options, { method: "POST", path: "/admin/grant-key/rotate" }, callOptions),
		listPools: (callOptions) => send(options, { method: "GET", path: "/admin/pools" }, callOptions),
		createPool: (body, callOptions) =>
			send(options, { method: "POST", path: "/admin/pools", body, idempotent: true }, callOptions),
		updatePool: (poolId, body = {}, callOptions) =>
			send(options, { method: "PATCH", path: `/admin/pools/${encodeURIComponent(poolId)}`, body }, callOptions),
		deletePool: (poolId, callOptions) =>
			send(options, { method: "DELETE", path: `/admin/pools/${encodeURIComponent(poolId)}` }, callOptions),
		createAccountJoinToken: (body = {}, callOptions) =>
			send(options, { method: "POST", path: "/hosts/join-tokens", body, idempotent: true }, callOptions),
		listAccountHosts: (query, callOptions) => send(options, { method: "GET", path: "/hosts", query }, callOptions),
		getAccountHost: (hostId, callOptions) =>
			send(options, { method: "GET", path: `/hosts/${encodeURIComponent(hostId)}` }, callOptions),
		getAccountHostUsage: (hostId, query, callOptions) =>
			send(options, { method: "GET", path: `/hosts/${encodeURIComponent(hostId)}/usage`, query }, callOptions),
		listHostUsage: (query, callOptions) => send(options, { method: "GET", path: "/host-usage", query }, callOptions),
		updateAccountHost: (hostId, body = {}, callOptions) =>
			send(options, { method: "PATCH", path: `/hosts/${encodeURIComponent(hostId)}`, body }, callOptions),
		updateAccountHostAgent: (hostId, callOptions) =>
			send(options, { method: "POST", path: `/hosts/${encodeURIComponent(hostId)}/update` }, callOptions),
		startAccountHostEvacuation: (hostId, callOptions) =>
			send(options, { method: "POST", path: `/hosts/${encodeURIComponent(hostId)}/evacuation` }, callOptions),
		getAccountHostEvacuation: (hostId, callOptions) =>
			send(options, { method: "GET", path: `/hosts/${encodeURIComponent(hostId)}/evacuation` }, callOptions),
		removeAccountHost: (hostId, callOptions) =>
			send(options, { method: "DELETE", path: `/hosts/${encodeURIComponent(hostId)}` }, callOptions),
		listAccountPools: (query, callOptions) => send(options, { method: "GET", path: "/pools", query }, callOptions),
		createAccountPool: (body, callOptions) =>
			send(options, { method: "POST", path: "/pools", body, idempotent: true }, callOptions),
		updateAccountPool: (poolId, body = {}, callOptions) =>
			send(options, { method: "PATCH", path: `/pools/${encodeURIComponent(poolId)}`, body }, callOptions),
		deleteAccountPool: (poolId, callOptions) =>
			send(options, { method: "DELETE", path: `/pools/${encodeURIComponent(poolId)}` }, callOptions),
		refreshSandboxMounts: (sandboxId, body = {}, callOptions) =>
			send(
				options,
				{ method: "POST", path: `/sandboxes/${encodeURIComponent(sandboxId)}/mounts/refresh`, body },
				callOptions,
			),
		uploadBundle: (body, query, callOptions) =>
			send(options, { method: "POST", path: "/bundles", query, raw: { body, type: "application/x-tar" } }, callOptions),
		listBundles: (query, callOptions) => send(options, { method: "GET", path: "/bundles", query }, callOptions),
		getBundle: (digest, query, callOptions) =>
			send(options, { method: "GET", path: `/bundles/${encodeURIComponent(digest)}`, query }, callOptions),
		deleteBundle: (digest, query, callOptions) =>
			send(options, { method: "DELETE", path: `/bundles/${encodeURIComponent(digest)}`, query }, callOptions),
		createBucketSource: (body, callOptions) =>
			send(options, { method: "POST", path: "/bucket-sources", body, idempotent: true }, callOptions),
		listBucketSources: (query, callOptions) =>
			send(options, { method: "GET", path: "/bucket-sources", query }, callOptions),
		getBucketSource: (bucketSourceId, callOptions) =>
			send(options, { method: "GET", path: `/bucket-sources/${encodeURIComponent(bucketSourceId)}` }, callOptions),
		setBucketSourceCredentials: (bucketSourceId, body, callOptions) =>
			send(
				options,
				{ method: "PUT", path: `/bucket-sources/${encodeURIComponent(bucketSourceId)}/credentials`, body },
				callOptions,
			),
		deleteBucketSource: (bucketSourceId, callOptions) =>
			send(options, { method: "DELETE", path: `/bucket-sources/${encodeURIComponent(bucketSourceId)}` }, callOptions),
	};
}
