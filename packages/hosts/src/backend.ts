/**
 * The compute API's `SandboxBackend` over the hosts that joined: each call is placed by the scheduler or relayed to the
 * sandbox's host over its WebSocket. The compute API keeps every record; this keeps only placements (the registry's).
 *
 * A snapshot's `ref` is `{hostId}/{snapshotId}`, or a saved snapshot's ID alone (`snapshot-refs.ts`). A sandbox made
 * from one goes on a host holding it with room (`SandboxSpec.snapshotCopies`), else on another eligible host that
 * fetches it first; a sandbox forked or upgraded from one goes on the host its ref names. A template snapshot's `ref`
 * is `{hostId}/{snapshotId}`, and a sandbox made from it goes on its host, or any other with a copy of it
 * (`SandboxTemplateBoot.snapshotHosts`), or boots the template fresh elsewhere when those are full. Desktops, browsers and SSH are reached through tunnel URLs
 * with tickets (`tunnel.ts`): the desktop's Selkies stream at a page on the gateway (`desktop.ts`), view-only enforced
 * there when the ticket says so, Chromium's DevTools WebSocket passed through for `connectOverCDP`, and sshd as raw TCP for an `ssh -o ProxyCommand=…`. Exposed ports
 * are offered when the gateway has a wildcard name for them (`ports.ts`), token-gated unless exposed `public`.
 *
 * Mounts go to a host with every create, start, resume, fork and recover, but only those its features say it can do
 * (`mountHandoff`); the others are answered `failed`. Large files stream over `sandbox.files.open` on a host that
 * reports `file-streams`; on one that doesn't, `not_supported` sends the compute service back to `readFile` and
 * `writeFile`.
 */
import {
	type BackendCapabilities,
	type BackendDiskUsage,
	type BackendEgress,
	type BackendFileEntry,
	type BackendGitSigning,
	type BackendHost,
	type BackendMount,
	type BackendMountRefresh,
	type BackendProcessList,
	type BackendSize,
	type BackendStickyDiskStatus,
	type BootOptions,
	type BuiltTemplate,
	bootDroppedMemory,
	type CommandProgress,
	type CreateOutcome,
	createOutcomeUnknown,
	DetachedWaitEnded,
	type ExecRequest,
	type ExecResult,
	type FileStream,
	hostNotConnected,
	isDetachedWaitEnded,
	type Placement,
	type SandboxBackend,
	type SandboxSpec,
	type SandboxTemplateBoot,
	type SnapshotCopies,
	type SnapshotMadeOn,
	type StartOutcome,
	startOutcomeUnknown,
	type TakenSnapshot,
	type TemplateRuntime,
	type UpgradedPlacement,
} from "@kantel/compute";
import { type ErrorCode, isKantelError, KantelError, placementError } from "@kantel/contracts";
import { DISK_COPY_TIMEOUT_MS } from "./checked-calls.ts";
import { BROWSER_STREAM_PORT, DESKTOP_PORT, desktopPath } from "./desktop.ts";
import {
	cpuFingerprint,
	isMapDigest,
	isolateRuntime,
	parseMountStatuses,
	parseMountsAt,
	parseStartPhases,
	withoutAdmission,
} from "./facts.ts";
import { hostWasAway, kantelErrorFromHost, memoryDroppedOnHost, suspendedOnHost, unanswered } from "./host-errors.ts";
import { type FileStreamHandle, HOST_DISCONNECTED, type PortSink } from "./hub.ts";
import { mountHandoff } from "./mount-handoff.ts";
import type { CreateSandboxInput, SandboxPlacement } from "./placing.ts";
import type { PortRouter } from "./ports.ts";
import {
	FILE_PART_CALL_MAX_BYTES,
	FILE_STREAM_ACK_BYTES,
	FILE_STREAM_FRAME_MAX_BYTES,
	FILE_STREAM_WINDOW_BYTES,
	HOST_EVENT_EXEC_MORE,
	HOST_EXEC_OUTPUT_MAX_READ,
	HOST_FEATURES,
	HOST_WRITE_FILE_MAX_BYTES,
	type HostDiskUsage,
	type HostEgress,
	type HostEnvParams,
	type HostEvent,
	type HostExecOutput,
	type HostExecOutputParams,
	type HostExecParams,
	type HostExecRef,
	type HostExecResult,
	type HostExecStatus,
	type HostFilePart,
	type HostGitSigning,
	type HostGuest,
	type HostIsolateRuntime,
	HostMethods,
	type HostMount,
	type HostMountStatus,
	type HostMountsRefresh,
	type HostProcessList,
	type HostSandbox,
	type HostSandboxMemory,
	type HostSigningParams,
	type HostSnapshotKeep,
	type HostStickyCommitResult,
	type HostStickyDiskStatus,
	type HostTemplateBoot,
	type SandboxTier,
	SNAPSHOT_VERSIONS,
} from "./protocol.ts";
import type { HostsService } from "./service.ts";
import { parseSnapshotRef, savedSnapshotId, snapshotRef } from "./snapshot-refs.ts";
import { type DesktopMode, HOSTS_TUNNEL_PATH, MAX_TUNNEL_MINUTES, type TunnelTickets } from "./tunnel.ts";

export { BROWSER_STREAM_PORT, DESKTOP_PORT } from "./desktop.ts";
/** Where the guest image's Chromium (CDP) and sshd listen; its desktop stream is `DESKTOP_PORT`. */
export const BROWSER_PORT = 9222;
export const SSH_PORT = 22;
/**
 * Printed before Chromium's DevTools version by `openBrowser`'s command when the machine runs Chromium on its own
 * display now, with that display up. The image's `kantel-browser` records where it started Chromium in its unit's
 * runtime directory (BROWSER_DISPLAY_RECORD): gone when the unit stops and on a cold boot, kept in memory. That one
 * record is the answer whatever made it so: the host's boot argument, `desktop.env`, a template's setup, a pause under
 * an older host; an image from before it has none, and its Chromium is on the desktop.
 */
export const BROWSER_SURFACE_MARK = "kantel-browser-surface\n";
export const BROWSER_DISPLAY_RECORD = "/run/kantel-browser/display";
const BROWSER_SURFACE_CHECK = `[ "$(cat ${BROWSER_DISPLAY_RECORD} 2>/dev/null)" = :2 ] && [ -S /tmp/.X11-unix/X2 ] && printf 'kantel-browser-surface\\n'; `;

const PUBLIC_KEY =
	/^(ssh-(ed25519|rsa|dss)|ecdsa-sha2-nistp(256|384|521)|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com) [A-Za-z0-9+/=]+( [^\r\n]*)?$/;
const FINGERPRINT_MARK = "--kantel-host-key--";

/** What a create whose answer was lost is failed with once its host reconnects without it (`settleCreate`). */
export const CREATE_LOST =
	"Its host's connection dropped before it answered the create, and on reconnecting the host didn't have it: start it to make it again";
/** What a create whose answer was lost is failed with when its host made it and it ended since (`settleCreate`). */
const CREATE_ENDED =
	"Its host's connection dropped before it answered the create, and the sandbox it made has ended since";
/** What a start whose gateway went quiet begins with when its host has it ended (`settleStart`). */
export const START_ENDED = "Its start was never seen through (its gateway went, or its host's answer was lost)";

/** How long each `sandbox.exec.get` of a detached command asks the host to hold its answer for the command to end. */
export const EXEC_WAIT_MS = 30_000;
/** How long a stop whose host is away waits for it to connect again before it fails (`whileHostAway`). */
export const STOP_RECONNECT_WAIT_MS = 120_000;
/** How many times a stop may reach its host (sent, and never answered) while the host comes and goes. */
const STOP_ATTEMPTS = 3;
/**
 * How long a stop that failed `unavailable`, with nothing saying its host was away, waits before asking whether the host
 * is connected: past a gateway cluster's heartbeat, so a replica's view of a host another one held is current.
 */
const HOST_SETTLE_MS = 3_000;
/** How long a stop waiting for its host waits between looks, and between sends. */
const HOST_RECONNECT_POLL_MS = 1_000;
/**
 * How long a create waits for the host it chose to fetch the snapshot it starts from: its disk's blocks over the pool's
 * mesh, and the root image it is over first where the host lacks it (a host images release, a template's root
 * filesystem from a peer).
 */
export const SNAPSHOT_FETCH_TIMEOUT_MS = 15 * 60_000;
/** How many hosts a create fetches its snapshot on at most, each one that had no room once it had it passed over. */
const SNAPSHOT_FETCH_TRIES = 3;
/** How often a create waiting for a snapshot's fetch reads whether its host has reported it. */
const SNAPSHOT_FETCH_POLL_MS = 1_000;
/** A detached command's host out of reach is asked again after this, doubling to `EXEC_RETRY_MAX_MS`. */
const EXEC_RETRY_MIN_MS = 1_000;
const EXEC_RETRY_MAX_MS = 30_000;

/** Added to a detached command's stderr when a host from before detached commands stopped it at its own limit. */
export const OLD_HOST_DETACHED =
	"Kantel: this sandbox's host runs a kantel-host from before detached commands, which stops one at its own time limit (2 minutes on a microVM); upgrade its kantel-host to run them with no limit\n";
/** A detached command whose start its sandbox never confirmed, and which its host then didn't know: it never ran. */
const UNCONFIRMED_START =
	"The sandbox didn't confirm this command's start, and its host doesn't know it, so it never ran: run it again";
/**
 * Added to the error a command ends with when its host's connection went while it ran (a reconnect, or a newer
 * connection taking over) on a host that can't keep it running past that: its command ended with the connection.
 */
export const OLD_HOST_RECONNECT =
	"this sandbox's host runs a kantel-host from before commands kept by ID, which ends a command when its connection to Kantel goes, so the command was stopped; upgrade its kantel-host to keep commands running across reconnects";
/**
 * How long past a foreground command's own limit Kantel waits for a host whose connection went while it ran to come
 * back and say how it ended.
 */
export const FOREGROUND_RECONNECT_GRACE_MS = 120_000;
/**
 * Why a foreground command's call ended early when its host said its sandbox was stopped keeping its memory as it ran
 * (`suspendedOnHost`): the command carries on in that memory, and is followed by its ID wherever the sandbox runs next.
 */
export const SUSPENDED_COMMAND =
	"The sandbox was paused or moved to another host keeping its memory as this command ran";
/** A command followed so, that the sandbox's guest then doesn't know: one from before carrying commands on ended it. */
export const SUSPENDED_COMMAND_LOST = `${SUSPENDED_COMMAND}, and its guest agent ended it then (its image is from before commands carried on across a pause or a move), so its result is lost`;
/** A foreground command's limit when it gave none: the guest's default. */
const GUEST_DEFAULT_LIMIT_MS = 120_000;
/** Why a kill can't reach the process on a host from before kills. */
export const OLD_HOST_KILL =
	"this sandbox's host runs a kantel-host from before kills, which can't stop a command; upgrade its kantel-host";

/** A host's `sandbox.exec` answer as the compute API takes it. */
function execResult(result: HostExecResult): ExecResult {
	const needs = result.needsMicrovm;
	const terminated = result.terminated;
	return {
		exitCode: result.exitCode,
		stdout: result.stdout,
		stderr: result.stderr,
		timedOut: result.timedOut === true,
		// The host's guest cut a stream: kept as cut, though what is left fits the compute API's own cap.
		...(result.truncated === true ? { truncated: true } : {}),
		// From an isolate, as its host said: what it needed a microVM for, and why its runtime stopped it. One the host only
		// inferred from the shell's answer stays inferred: a hint, which autoUpgrade never acts on.
		...(needs !== undefined && typeof needs.command === "string" && typeof needs.reason === "string"
			? {
					needsMicrovm: {
						command: needs.command,
						reason: needs.reason,
						...(needs.inferred === true ? { inferred: true as const } : {}),
					},
				}
			: {}),
		...(terminated === "cpu" || terminated === "memory" || terminated === "wall" ? { terminated } : {}),
	};
}

/** Waits `ms`, or until `signal` aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});
}

/** Lets a key in for `user` (making a pair when none is given), and prints the private key and the host key's SHA256. */
const SSH_ACCESS_SCRIPT = [
	"set -e",
	"umask 077",
	"mkdir -p ~/.ssh",
	'if [ -z "$KANTEL_PUBLIC_KEY" ]; then',
	"  d=$(mktemp -d)",
	'  ssh-keygen -q -t ed25519 -N "" -C kantel-access -f "$d/key"',
	'  cat "$d/key.pub" >> ~/.ssh/authorized_keys',
	'  cat "$d/key"',
	'  rm -rf "$d"',
	"else",
	// Once: a ProxyCommand asks again for each connection with the same key.
	'  grep -qxF "$KANTEL_PUBLIC_KEY" ~/.ssh/authorized_keys 2>/dev/null || printf "%s\\n" "$KANTEL_PUBLIC_KEY" >> ~/.ssh/authorized_keys',
	"fi",
	`echo ${FINGERPRINT_MARK}`,
	"ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | cut -d' ' -f2",
].join("\n");

/** Where Kantel's initramfs puts the guest agent in an image (apps/host/internal/guest.InjectedBin). */
const INJECTED_AGENT = "/.kantel/bin/kantel-guest";

const SIZE_NAMES = new Set(["small", "default", "large", "xlarge"]);

export interface HostBackendOptions {
	readonly hosts: HostsService;
	/** Where clients reach the gateway, for tunnel URLs: `https://kantel.example.com`. */
	readonly publicUrl: string;
	/** Issues tunnel tickets, kept where every gateway replica's upgrade handler checks them (`createTunnelTickets`). */
	readonly tickets: TunnelTickets;
	/**
	 * Signs the Kantel-Sandbox and Kantel-Account headers hosts add for an account whose proxy settings ask for
	 * attribution, so its upstream can trust them. Absent, they go unsigned.
	 */
	readonly attributionKey?: string;
	/** Serves exposed ports on the gateway's wildcard name; without it, microVMs expose none. */
	readonly ports?: PortRouter;
	readonly now?: () => number;
	/** Where it warns of what it works around (a host too old for a call); default `console.warn`. */
	readonly log?: (message: string) => void;
	/** How long a create waits for a snapshot's fetch (default `SNAPSHOT_FETCH_TIMEOUT_MS`). */
	readonly snapshotFetchTimeoutMs?: number;
}

/**
 * An account's proxy settings as a host's egress: its traffic goes through the host's proxy, which applies the rules,
 * then on to the upstream with the account's headers (held by the host, never the sandbox). Hosts pass traffic to the
 * upstream only with their data-path switch on (`--proxy-data-path`); the rules apply either way.
 */
export function hostEgress(egress: BackendEgress | undefined, attributionKey?: string): HostEgress | undefined {
	if (egress === undefined) return undefined;
	return {
		mode: "proxy",
		allow: [...egress.allow],
		deny: [...egress.deny],
		defaultDeny: egress.defaultAction === "deny",
		...(egress.upstream === undefined
			? {}
			: { upstream: egress.upstream.url, headers: { ...egress.upstream.headers } }),
		...(egress.attribution && attributionKey !== undefined ? { attributionKey } : {}),
		// The hosts to intercept and the version only: the host fetches the values itself (secrets.fetch), so they never
		// ride a create's params, which the host keeps on disk.
		...(egress.protected === undefined
			? {}
			: { protected: { version: egress.protected.version, intercept: [...egress.protected.intercept] } }),
		...(egress.grants === undefined || egress.grants.length === 0
			? {}
			: {
					grants: egress.grants.map((grant) => ({
						action: grant.action,
						host: grant.host,
						...(grant.methods === undefined ? {} : { methods: [...grant.methods] }),
						...(grant.paths === undefined ? {} : { paths: [...grant.paths] }),
						rule: grant.rule,
					})),
				}),
		...(egress.revision === undefined ? {} : { revision: egress.revision }),
	};
}

interface HostSnapshot {
	readonly id: string;
	readonly sizeBytes: number;
	/** Whether it holds the sandbox's memory: a live save does, as does a save of a paused sandbox. */
	readonly memory?: boolean;
	/** The host images version its root file system is (image patching); absent when unknown. */
	readonly base?: string;
	/** What of `sizeBytes` is its own, and the files it shares, by holder (`HOST_FEATURES.snapshotSizes`, a keep). */
	readonly uniqueBytes?: number;
	readonly shared?: readonly { readonly snapshots: readonly string[]; readonly bytes: number }[] | null;
	/** What it was made on (`HostSnapshot.cpu` and `runtime` in protocol.ts), checked before it is kept (`madeOn`). */
	readonly cpu?: unknown;
	readonly runtime?: unknown;
}

/** A snapshot as the compute service keeps it: its ref on its host, its size and its base when the host said. */
/** A host's disk measure as the compute service takes it (`BackendDiskUsage`): its split by snapshot named by ref. */
function diskByRef(hostId: string, usage: HostDiskUsage): BackendDiskUsage {
	const { snapshotOwnBytes, snapshotShared, ...rest } = usage;
	if (snapshotOwnBytes === undefined) return { ...rest };
	return {
		...rest,
		snapshotOwnBytes: Object.fromEntries(
			Object.entries(snapshotOwnBytes).map(([id, bytes]) => [snapshotRef(hostId, id), bytes]),
		),
		snapshotShared: (snapshotShared ?? []).map((group) => ({
			refs: group.snapshots.map((id) => snapshotRef(hostId, id)),
			bytes: group.bytes,
		})),
	};
}

/** The longest runtime fingerprint kept from a host's answer. */
const MAX_RUNTIME_FINGERPRINT = 512;

/** What a host says a snapshot or template snapshot was made on, where it says it as kantel-host does. */
const madeOn = (made: { readonly cpu?: unknown; readonly runtime?: unknown }): SnapshotMadeOn => {
	const cpu = cpuFingerprint(made.cpu);
	const runtime = made.runtime;
	return {
		...(cpu === undefined ? {} : { cpu }),
		...(typeof runtime === "string" && runtime !== "" && runtime.length <= MAX_RUNTIME_FINGERPRINT ? { runtime } : {}),
	};
};

const takenOn = (hostId: string, snap: HostSnapshot): TakenSnapshot => ({
	ref: snapshotRef(hostId, snap.id),
	hostId,
	sizeBytes: snap.sizeBytes,
	...(snap.base === undefined || snap.base === "" ? {} : { base: snap.base }),
	...madeOn(snap),
	...(snap.memory === true ? { memory: true } : {}),
	...(typeof snap.uniqueBytes === "number"
		? {
				uniqueBytes: snap.uniqueBytes,
				shared: (snap.shared ?? []).map((group) => ({
					refs: group.snapshots.map((id) => snapshotRef(hostId, id)),
					bytes: group.bytes,
				})),
			}
		: {}),
});

interface HostFileEntry {
	readonly name: string;
	readonly path: string;
	readonly type: string;
	readonly size: number;
	readonly modTimeMs?: number;
}

const snapshotId = () =>
	`snap_${[...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/**
 * A saved snapshot's ID on a host with `features`: one that syncs snapshots (`HOST_FEATURES.snapshotSync`) names it so
 * that its ref is the ID alone (`savedSnapshotId`), its holders the catalogue's; any other, as before, by its host.
 */
const savedIdOn = (features: readonly string[]): string =>
	features.includes(HOST_FEATURES.snapshotSync) ? savedSnapshotId() : snapshotId();

/** A ref's parts (`parseSnapshotRef`): its host absent for a saved snapshot's ID alone. `not_found` for any other. */
function parseRef(ref: string): { readonly hostId?: string; readonly snapshotId: string } {
	const parsed = parseSnapshotRef(ref);
	if (parsed === undefined) throw new KantelError("not_found", "No such snapshot");
	return parsed;
}

/**
 * A ref naming its host, for a call to that host (its files, its delete, a fork or upgrade from it): the compute plane
 * names a copy on a host so. `not_found` for a saved snapshot's ID alone.
 */
function onHostRef(ref: string): { readonly hostId: string; readonly snapshotId: string } {
	const { hostId, snapshotId } = parseRef(ref);
	if (hostId === undefined) throw new KantelError("not_found", "No such snapshot on a host");
	return { hostId, snapshotId };
}

/**
 * Whether a create from a snapshot restored its memory, as its host's timings say (kantel-host's create from a snapshot
 * times a `restore` of its memory, or a `boot` on its disk alone); undefined where they say neither.
 */
function restoredMemory(sandbox: HostSandbox): boolean | undefined {
	const timings = sandbox.timings;
	if (timings?.restore !== undefined) return true;
	if (timings?.boot !== undefined) return false;
	return undefined;
}

/** The ways to place among `hostIds`: all at once (the registry picks the one with most room), then each in turn. */
const inTurn = (hostIds: readonly string[]): (readonly string[])[] =>
	hostIds.length > 1 ? [hostIds, ...hostIds.map((hostId) => [hostId])] : [hostIds];

/** A template's base image as a host takes it: its name, and its digest unless there is none (the host's own image). */
function hostTemplateBase(baseImage: string, baseDigest: string): Pick<HostTemplateBoot, "baseImage" | "baseDigest"> {
	return {
		baseImage,
		...(baseDigest === "" ? {} : { baseDigest }),
	};
}

/**
 * A sandbox's template boot as the registry takes it, restoring `snapshotId` (on that host) when there is one, as the
 * create's size or shape.
 */
function hostTemplateBoot(
	template: SandboxTemplateBoot,
	snapshotId: string | undefined,
): NonNullable<CreateSandboxInput["template"]> {
	return {
		...hostTemplateBase(template.baseImage, template.baseDigest),
		...(template.setup === undefined ? {} : { setup: template.setup }),
		...(snapshotId === undefined ? {} : { snapshot: snapshotId }),
		// A custom image boots the root filesystem a build on the host made, which `rootfsKey` names.
		...(template.image === undefined ? {} : { image: { ...template.image } }),
		...(template.rootfsKey === undefined ? {} : { rootfsKey: template.rootfsKey }),
	};
}

const fromBase64 = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));

function toBase64(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(binary);
}

function fileEntry(entry: HostFileEntry): BackendFileEntry {
	return {
		name: entry.name,
		path: entry.path,
		kind: entry.type === "dir" ? "directory" : entry.type === "symlink" ? "symlink" : "file",
		size: entry.size,
		...(entry.modTimeMs === undefined ? {} : { modifiedAt: entry.modTimeMs }),
	};
}

/** A mount as a host is given it: its source by name only (a digest, a bucket source's ID), never a credential. */
export function hostMount(mount: BackendMount): HostMount {
	const { source } = mount;
	if (source.kind === "bundle") return { path: mount.path, kind: "bundle", digest: source.digest };
	if (source.kind === "manifest") {
		return {
			path: mount.path,
			kind: "manifest",
			bucketSourceId: source.bucketSourceId,
			manifestKey: source.manifestKey,
			digest: source.manifestDigest,
		};
	}
	if (source.kind === "bucket") {
		return {
			path: mount.path,
			kind: "bucket",
			bucketSourceId: source.bucketSourceId,
			prefix: source.prefix,
			...(source.refreshTtlSeconds === undefined ? {} : { refreshTtlSeconds: source.refreshTtlSeconds }),
		};
	}
	// A kind a later release stored, which this one can't hand on as it is: never as another kind.
	const unknown: { readonly kind: string } = source;
	throw new KantelError("not_supported", `This gateway can't mount ${unknown.kind} sources yet`);
}

/** A spec's or boot's mounts for the hosts service; absent when there are none. */
const mountsOf = (mounts: readonly BackendMount[] | undefined): HostMount[] | undefined =>
	mounts === undefined || mounts.length === 0 ? undefined : mounts.map(hostMount);

const ERROR_CODES: ReadonlySet<string> = new Set<ErrorCode>([
	"invalid",
	"not_found",
	"forbidden",
	"conflict",
	"expired",
	"refused",
	"exhausted",
	"unavailable",
	"aborted",
	"not_supported",
]);

/**
 * How a file stream ended, from the host's `stream.close` reason: `ok <size>`, the size; `error <code>: <message>`, the
 * error, with its code when it is one of Kantel's, else `unavailable`. Any other end (the host gone, the stream cut
 * short) is `unavailable`: the bytes didn't all arrive.
 */
export function fileStreamEnd(reason: string): { readonly size: number } | KantelError {
	const ok = /^ok (\d+)$/.exec(reason);
	if (ok?.[1] !== undefined) return { size: Number(ok[1]) };
	const failed = /^error ([^:\s]+): ?([\s\S]*)$/.exec(reason);
	if (failed?.[1] !== undefined) {
		const code = ERROR_CODES.has(failed[1]) ? (failed[1] as ErrorCode) : "unavailable";
		return new KantelError(code, failed[2] || "The sandbox's host couldn't stream the file");
	}
	return new KantelError("unavailable", `The file stream ended before it was done: ${reason}`);
}

/**
 * What a sandbox can do. A microVM's guest report, where its host sent one, says what its image has: an image without
 * a desktop, a browser or Docker can't offer them, and `/dev/kvm` must open inside for nesting. With no report (a host
 * from before the guest agent said), a microVM is Kantel's own image, which has them all. The browser alone
 * (`browserSurface`) only where the report says so: images from before it show the browser on the desktop. A microVM
 * runs JavaScript and Python (Node and Python are in Kantel's image, and any image can install them); an isolate only
 * where its runtime says its shell has `node` and `python` (`HostIsolateRuntime`), none from a host from before.
 */
export function capabilitiesOf(
	tier: SandboxTier,
	nested: boolean,
	ports: boolean,
	guest?: HostGuest,
	isolate?: HostIsolateRuntime,
) {
	const vm = tier === "microvm";
	const report = vm ? guest : undefined;
	const runtime = vm ? undefined : isolateRuntime(isolate);
	return {
		exec: true,
		files: true,
		javascript: vm || runtime?.javascript === true,
		python: vm || runtime?.python === true,
		ssh: vm,
		desktop: vm && (report?.desktop.available ?? true),
		browser: vm && (report?.browser.available ?? true),
		browserSurface: vm && report?.browserSurface?.available === true,
		ports: vm && ports,
		docker: vm && (report?.docker.available ?? true),
		kvm: vm && nested && (report?.docker.kvm ?? true),
		pause: vm,
		...(report === undefined ? {} : { guest: report }),
	};
}

export function createHostBackend(options: HostBackendOptions): SandboxBackend {
	const { hosts } = options;
	const now = options.now ?? Date.now;
	const httpBase = options.publicUrl.replace(/\/+$/, "");
	const wsBase = httpBase.replace(/^http/, "ws");

	const call = <T>(
		sandboxId: string,
		method: string,
		params: object = {},
		signal?: AbortSignal,
		timeoutMs?: number,
		onEvent?: (event: HostEvent) => void,
	) =>
		hosts.sandboxes.call<T>(sandboxId, method, params, {
			...(signal === undefined ? {} : { signal }),
			...(timeoutMs === undefined ? {} : { timeoutMs }),
			...(onEvent === undefined ? {} : { onEvent }),
		});

	async function tierOf(sandboxId: string): Promise<{ tier: SandboxTier; hostId: string }> {
		const placement = await hosts.sandboxes.placement(sandboxId);
		if (placement === undefined) throw new KantelError("not_found", "No such sandbox on any host");
		return { tier: placement.tier, hostId: placement.hostId };
	}

	/**
	 * `attempt`, sent again while it fails because its host isn't there (#737): not connected, or its connection gone
	 * while the call waited (a reconnect, a restart for an update). Each send's own failure decides, never the hub's view
	 * of the host alone: away is what the hub holding the host said (`hostWasAway`, carried across replicas), or, for a
	 * failure that doesn't say (an unreachable peer replica), the host not connected once `HOST_SETTLE_MS` has passed. Any
	 * other failure is final: the host's own refusal, or a timeout with it connected. While away it is sent again every
	 * `HOST_RECONNECT_POLL_MS` the host looks connected, so a view that lags (a replica's of a host another holds) only
	 * costs a send that fails again, until `STOP_RECONNECT_WAIT_MS` has passed since the host was last reached; then it
	 * fails as before. A send the host may have taken (`unanswered`) counts against `STOP_ATTEMPTS`; one that never left
	 * doesn't. A host that carried out the stop it never answered (kantel-host runs a stop on past its connection) has the
	 * sandbox stopped, and answers the next with a snapshot of its disk (`HOST_FEATURES.guestHealth`).
	 */
	async function whileHostAway<T>(hostId: string, attempt: () => Promise<T>): Promise<T> {
		let reached = 0;
		let until: number | undefined;
		for (;;) {
			try {
				return await attempt();
			} catch (error) {
				if (!isKantelError(error) || error.code !== "unavailable") throw error;
				if (unanswered(error)) {
					reached += 1;
					until = undefined;
				}
				if (reached >= STOP_ATTEMPTS) throw error;
				if (!hostWasAway(error)) {
					await pause(HOST_SETTLE_MS, undefined);
					if (hosts.hub.connected(hostId)) throw error;
				}
				until ??= now() + STOP_RECONNECT_WAIT_MS;
				do {
					if (now() >= until) throw error;
					await pause(HOST_RECONNECT_POLL_MS, undefined);
				} while (!hosts.hub.connected(hostId));
			}
		}
	}

	/**
	 * The placement the compute API records. What the registry answered with the sandbox (its placement as written, and
	 * whether the host nests virtualisation) is taken as it is, so neither is read back; what it didn't answer is read,
	 * both at once.
	 */
	async function placed(
		sandboxId: string,
		sandbox: HostSandbox,
		hostId: string,
		known: Omit<SandboxPlacement, "sandbox" | "hostId"> = {},
	): Promise<Placement> {
		const stamped =
			typeof sandbox.healthAt === "number" && Number.isSafeInteger(sandbox.healthAt) && sandbox.healthAt > 0;
		// The host is read for its nested virtualisation, when not known, and for whether it stamps exits.
		const readsHost = known.nestedVirtualisation === undefined || (sandbox.state === "running" && stamped);
		const [placement, host] = await Promise.all([
			known.placement ?? hosts.sandboxes.placement(sandboxId),
			readsHost ? hosts.get(hostId).catch(() => undefined) : undefined,
		]);
		const nested = known.nestedVirtualisation ?? host?.nestedVirtualisation;
		const tier = placement?.tier ?? (sandbox.tier as SandboxTier);
		const startup = parseStartPhases(sandbox.phases);
		return {
			hostId,
			...(placement === undefined || tier === "isolate"
				? {}
				: {
						resources: {
							vcpus: placement.vcpus,
							memoryMb: placement.memoryMiB,
							diskGb: placement.diskGiB,
						},
					}),
			capabilities: capabilitiesOf(tier, nested === true, options.ports !== undefined, sandbox.guest, sandbox.isolate),
			...(sandbox.base === undefined || sandbox.base === ""
				? {}
				: {
						base: sandbox.base,
						...(typeof sandbox.baseAt === "number" && sandbox.baseAt > 0 ? { baseAt: sandbox.baseAt } : {}),
					}),
			...(known.mounts === undefined ? {} : { mounts: known.mounts }),
			...(sandbox.stickyDisks === undefined ? {} : { stickyDisks: stickyStatuses(sandbox.stickyDisks) }),
			// A running machine's health stamp names it, from a host that stamps every exit too (`HOST_FEATURES.exitStamps`);
			// one that stamps only its health (`guestHealth`) doesn't stamp its exits, so its boots name no machine.
			...(sandbox.state === "running" && stamped && host?.features.includes(HOST_FEATURES.exitStamps) === true
				? { machineAt: sandbox.healthAt }
				: {}),
			...(known.mounts === undefined || parseMountsAt(sandbox.mountsAt) === undefined
				? {}
				: { mountsAt: parseMountsAt(sandbox.mountsAt) }),
			...(startup === undefined ? {} : { startup }),
			// The pool its host was in as it admitted it (a create's or fork's), which the sandbox is in.
			...(known.poolId === undefined ? {} : { poolId: known.poolId }),
		};
	}

	/**
	 * A machine its host reports running, which no boot's answer published (a create or start settled from what the host
	 * has): placed as a boot's answer is, with its mounts and its guest's health as the host has them. An unresponsive
	 * guest stays so, stamped, rather than taken for a fresh boot's.
	 */
	async function reportedRunning(
		sandboxId: string,
		sandbox: HostSandbox,
		placement: NonNullable<SandboxPlacement["placement"]>,
	): Promise<Placement> {
		const mounts = parseMountStatuses(sandbox.mounts);
		const healthAt =
			typeof sandbox.healthAt === "number" && Number.isSafeInteger(sandbox.healthAt) && sandbox.healthAt > 0
				? sandbox.healthAt
				: undefined;
		const reason =
			typeof sandbox.healthReason === "string" && sandbox.healthReason !== ""
				? sandbox.healthReason.slice(0, 1000)
				: undefined;
		return {
			...(await placed(sandboxId, sandbox, placement.hostId, {
				placement,
				...(mounts === undefined ? {} : { mounts }),
			})),
			reportedHealth: {
				unresponsive: sandbox.health === "unresponsive",
				...(reason === undefined ? {} : { reason }),
				...(healthAt === undefined ? {} : { healthAt }),
			},
		};
	}

	/**
	 * Whether a stopped sandbox's host holds the memory image it was paused with, there to resume, as the host checks it
	 * (`sandbox.memory`, `HOST_FEATURES.sandboxMoveMemory`): `unknown` where the host can't check it.
	 */
	async function memoryHeld(sandboxId: string, hostId: string): Promise<"held" | "gone" | "unknown"> {
		if (!(await featuresOf(hostId)).includes(HOST_FEATURES.sandboxMoveMemory)) return "unknown";
		try {
			const told = await call<HostSandboxMemory>(sandboxId, HostMethods.sandboxMemory, { sandboxId });
			return told.memory ? "held" : "gone";
		} catch (error) {
			// One configured not to move memory refuses it: it can't check.
			if (isKantelError(error, "not_supported")) return "unknown";
			throw error;
		}
	}

	/** A host's sticky disk statuses, those shaped as statuses. */
	const stickyStatuses = (statuses: readonly HostStickyDiskStatus[]): BackendStickyDiskStatus[] =>
		statuses
			.filter((status) => typeof status.diskId === "string" && typeof status.path === "string")
			.map((status) => ({
				diskId: status.diskId,
				path: status.path,
				...(typeof status.version === "string" && status.version !== "" ? { version: status.version } : {}),
				state: status.state === "mounted" ? "mounted" : "failed",
				...(typeof status.reason === "string" ? { reason: status.reason } : {}),
			}));

	/** What the host reports doing beyond protocol 1 (`HOST_FEATURES`). */
	const featuresOf = async (hostId: string): Promise<readonly string[]> => (await hosts.get(hostId)).features;
	const warn = options.log ?? ((message: string) => console.warn(message));

	/** The host the sandbox is placed on now, if any. */
	const placedOn = async (sandboxId: string): Promise<string | undefined> =>
		(await hosts.sandboxes.placement(sandboxId).catch(() => undefined))?.hostId;

	/**
	 * Asks the sandbox's host about one of its commands by its ID (`sandbox.exec.get`, `sandbox.exec.kill`). A host that
	 * doesn't know it answers `not_found`; one asked as the sandbox moved to another host (it read its placement, and
	 * the move switched it before the call came) is no longer its host, so that is `unavailable` instead, to ask again
	 * where it runs now: a sandbox that moved with its memory has its commands there.
	 */
	async function callForCommand<T>(
		sandboxId: string,
		method: string,
		params: HostExecRef | HostExecOutputParams,
		signal?: AbortSignal,
		timeoutMs?: number,
		onEvent?: (event: HostEvent) => void,
	): Promise<T> {
		const asked = await placedOn(sandboxId);
		try {
			return await call<T>(sandboxId, method, params, signal, timeoutMs, onEvent);
		} catch (error) {
			if (isKantelError(error) && error.code === "not_found" && (await placedOn(sandboxId)) !== asked) {
				throw new KantelError("unavailable", `${error.message}; the sandbox moved to another host meanwhile`);
			}
			throw error;
		}
	}

	/** Whether the sandbox's host runs commands by Kantel's ID (`execControl`): detached ones, and kills. */
	async function controlsCommands(sandboxId: string): Promise<boolean> {
		const { hostId } = await tierOf(sandboxId);
		return (await featuresOf(hostId)).includes(HOST_FEATURES.execControl);
	}

	/**
	 * A detached command's end, from its host (`sandbox.exec.get`, each held up to `EXEC_WAIT_MS` for it to end): not one
	 * call, so it survives the host's connection dropping and coming back, a gateway taking the host over, and however
	 * long the command runs, or the sandbox moving to another host with its memory (it is asked of the host the sandbox
	 * is on as it asks). A host out of reach is asked again, from 1 s doubling to 30 s apart; one that no longer
	 * knows the command (it, or the sandbox, restarted) ends it with that said, or, after a start that went unanswered
	 * (`unanswered`), with that start's error: it never started. `signal` ends the wait, not the command
	 * (`DetachedWaitEnded`).
	 */
	async function commandEnd(
		sandboxId: string,
		commandId: string,
		signal: AbortSignal | undefined,
		unanswered?: unknown,
		/** Told each time its host answers that the sandbox isn't running there (`conflict`: paused, stopping, starting). */
		notRunning?: () => void,
	): Promise<ExecResult> {
		let backoff = EXEC_RETRY_MIN_MS;
		for (;;) {
			if (signal?.aborted) throw new DetachedWaitEnded();
			let status: HostExecStatus | undefined;
			const asked = Date.now();
			try {
				status = await callForCommand<HostExecStatus>(
					sandboxId,
					HostMethods.execGet,
					{ commandId, waitMs: EXEC_WAIT_MS },
					signal,
					EXEC_WAIT_MS + 15_000,
				);
			} catch (error) {
				if (signal?.aborted) throw new DetachedWaitEnded();
				if (isKantelError(error) && error.code === "not_found") {
					if (unanswered !== undefined) throw unanswered;
					return {
						exitCode: 1,
						stdout: "",
						stderr:
							"The sandbox's host no longer knows this command (it or the sandbox restarted), so its result is lost\n",
						timedOut: false,
						unknown: true,
					};
				}
				// Asked again only while the host is out of reach (`unavailable`), or busy with the sandbox (`conflict`),
				// or for a peer replica's plain error: any other refusal (`not_supported`, `forbidden`,
				// `invalid`) is final, and ends the command with it rather than leave it running.
				if (isKantelError(error) && error.code !== "unavailable" && error.code !== "conflict") throw error;
				if (isKantelError(error) && error.code === "conflict") notRunning?.();
				await pause(backoff, signal);
				backoff = Math.min(backoff * 2, EXEC_RETRY_MAX_MS);
				continue;
			}
			backoff = EXEC_RETRY_MIN_MS;
			if (status.state === "exited" && status.result !== undefined) return execResult(status.result);
			// Still running: the host held the answer for its wait, so it is asked again at once, or an end in between would
			// be seen late; one that answered without holding is asked after a moment.
			if (Date.now() - asked < EXEC_RETRY_MIN_MS) await pause(EXEC_RETRY_MIN_MS, signal);
		}
	}

	/**
	 * A foreground command's end after its host's connection went while it ran, or its sandbox was stopped keeping its
	 * memory (`lost`, why its call ended): followed by its ID as a detached one is, until its own limit and
	 * `FOREGROUND_RECONNECT_GRACE_MS` more have passed since its host last said the sandbox isn't running (a pause, or
	 * a move, holds the command, and its limit, for as long as it lasts). A host that doesn't come back by then ends it
	 * with `lost`, said so; one that no longer knows the command (one from before keeping a foreground command past its
	 * connection, or a guest from before keeping it past a pause or move) with `forgotten`.
	 */
	async function foregroundEnd(
		sandboxId: string,
		commandId: string,
		request: ExecRequest,
		lost: KantelError,
		forgotten: KantelError = lost,
	): Promise<ExecResult> {
		const deadline = new AbortController();
		const waitMs = (request.timeoutMs ?? GUEST_DEFAULT_LIMIT_MS) + FOREGROUND_RECONNECT_GRACE_MS;
		let timer = setTimeout(() => deadline.abort(), waitMs);
		const held = () => {
			clearTimeout(timer);
			timer = setTimeout(() => deadline.abort(), waitMs);
		};
		const signal = request.signal === undefined ? deadline.signal : AbortSignal.any([request.signal, deadline.signal]);
		try {
			return await commandEnd(sandboxId, commandId, signal, forgotten, held);
		} catch (error) {
			// Stopped waiting by the caller (a kill, the gateway closing): as any aborted call.
			if (request.signal?.aborted) throw error;
			if (isDetachedWaitEnded(error)) {
				throw new KantelError(
					"unavailable",
					`${lost.message}, and didn't come back to say how the command ended before its time limit was up`,
				);
			}
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Refuses a file stream with `not_supported` unless the sandbox's host can stream files, so the compute service falls
	 * back to `readFile` and `writeFile`.
	 */
	async function streamingHost(sandboxId: string): Promise<void> {
		const { hostId } = await tierOf(sandboxId);
		if (!(await featuresOf(hostId)).includes(HOST_FEATURES.fileStreams)) {
			throw new KantelError("not_supported", "This sandbox's host can't stream files");
		}
	}

	/** Refuses a sandbox whose host doesn't take files in parts: an older kantel-host would answer an unknown method. */
	async function partsHost(sandboxId: string): Promise<void> {
		const { hostId } = await tierOf(sandboxId);
		if (!(await featuresOf(hostId)).includes(HOST_FEATURES.fileParts)) {
			throw new KantelError("not_supported", "This sandbox's host can't take files in parts; upgrade kantel-host");
		}
	}

	/** A read's bytes queued for its reader: kept at most `FILE_STREAM_WINDOW_BYTES` by the host's window. */
	interface ReadQueue {
		readonly chunks: Uint8Array[];
		end?: { readonly error?: Error };
		wake?: () => void;
	}

	const egressOf = (egress: BackendEgress | undefined) => {
		const out = hostEgress(egress, options.attributionKey);
		return out === undefined ? {} : { egress: out };
	};

	/**
	 * A disk is where it is: a sandbox runs again only on its own host, and a fork or upgrade from a snapshot only on the
	 * host its ref names, and only when that host is one the service named eligible (online or draining, the account's
	 * own or shared, the type and labels). A create from a snapshot goes on any host holding it, or fetching it
	 * (`createFromSnapshot`).
	 */
	const mayUse = (hostId: string, eligible: readonly string[]) => {
		if (!eligible.includes(hostId)) {
			throw placementError("unavailable", "host_unavailable", `The host its disk is on (${hostId}) can't take it now`);
		}
	};

	async function boot(
		sandboxId: string,
		method: "sandbox.start" | "sandbox.resume",
		how: BootOptions,
		reset = false,
	): Promise<Placement> {
		const { hostId, tier } = await tierOf(sandboxId);
		mayUse(hostId, how.eligibleHosts);
		// Its ports' exposures outlast its stop, so a request to one is told it is stopped (`PortRouter.fetch`). Those the
		// compute API still lists (`how.ports`) reach the new machine as they were, the same URL and token; the rest end as
		// it boots again, as a URL the API no longer lists, and can't hide, must not reach it.
		await options.ports?.forget(sandboxId, how.ports);
		const revision = how.egressRevision ?? how.egress?.revision;
		// Mounted again on the new machine, those its host can do; the host is read only when there are some.
		const wanted = mountsOf(how.mounts);
		const mounts = mountHandoff(wanted === undefined ? undefined : await featuresOf(hostId), wanted);
		// With a revision the host takes the boot's egress as stated, none being its default (a clear); an update read
		// before this boot, with an older revision, is refused after it.
		let sandbox: HostSandbox;
		try {
			sandbox = await call<HostSandbox>(sandboxId, method, {
				...egressOf(how.egress),
				...(tier !== "microvm"
					? {}
					: {
							...(how.gitSigning === undefined ? {} : { gitSigning: { ...how.gitSigning } }),
							...(how.clearGitSigning === true ? { clearGitSigning: true } : {}),
							...(how.signingVersion === undefined ? {} : { signingVersion: how.signingVersion }),
						}),
				...(revision === undefined ? {} : { revision }),
				// Only a cold boot rebases; a host without image patching ignores the fields. With `rebaseTo` the host refuses
				// to land anywhere else.
				...(method === "sandbox.start" && how.rebase === true
					? { rebase: true, ...(how.rebaseTo === undefined ? {} : { rebaseTo: how.rebaseTo }) }
					: {}),
				// A recovery: a machine the host has running is reset and booted cold from its disk
				// (`HOST_FEATURES.guestHealth`; a host without it ignores the field).
				...(reset ? { reset: true } : {}),
				...(mounts.send.length === 0 ? {} : { mounts: mounts.send }),
			});
		} catch (error) {
			// A start that failed after its host let go of the sandbox's memory, as a host with the feature says: its
			// commands end with it. A host without the feature never says, and its failed start kept the memory.
			if (
				method === "sandbox.start" &&
				isKantelError(error) &&
				memoryDroppedOnHost(error) &&
				(await featuresOf(hostId).catch((): readonly string[] => [])).includes(HOST_FEATURES.startMemoryDropped)
			) {
				throw bootDroppedMemory(error);
			}
			// Sent and never answered: its host may have booted it, or let its memory go, so it is settled from what the host
			// says (`settleStart`), never failed on a guess.
			if (isKantelError(error) && unanswered(error)) throw startOutcomeUnknown(error);
			throw error;
		}
		const statuses = mounts.status(sandbox);
		return placed(sandboxId, sandbox, hostId, statuses === undefined ? {} : { mounts: statuses });
	}

	async function ticketFor(
		sandboxId: string,
		port: number,
		ttlMinutes: number,
		grantee?: string,
		desktop?: DesktopMode,
	): Promise<string> {
		const { hostId } = await tierOf(sandboxId);
		// A ticket is used later, through the gateway, which reaches the machine only through its host: refused now rather
		// than handed out to fail when it's opened.
		if (!(await hosts.hub.reached(hostId))) throw hostNotConnected();
		return options.tickets.issue({
			sandboxId,
			port,
			expiresAt: now() + Math.max(1, Math.min(ttlMinutes, MAX_TUNNEL_MINUTES)) * 60_000,
			...(grantee === undefined ? {} : { grantee }),
			...(desktop === undefined ? {} : { desktop }),
		});
	}

	/**
	 * A Selkies page (desktop.ts): the desktop's, or with `port` the browser's alone. View-only is the ticket's, kept in
	 * its row, so the gateway enforces it; so is the stream it opens.
	 */
	async function desktopPage(
		sandboxId: string,
		ttlMinutes: number,
		viewOnly: boolean,
		grantee: string | undefined,
		port: number = DESKTOP_PORT,
	): Promise<string> {
		const mode: DesktopMode = viewOnly ? "view" : "control";
		return `${httpBase}${desktopPath(await ticketFor(sandboxId, port, ttlMinutes, grantee, mode), mode)}`;
	}

	async function tunnel(sandboxId: string, port: number, ttlMinutes: number, grantee: string | undefined) {
		return `${wsBase}${HOSTS_TUNNEL_PATH}/${await ticketFor(sandboxId, port, ttlMinutes, grantee)}`;
	}

	/**
	 * Places and makes one sandbox. From a snapshot, on a host that holds it, or one that fetches it first
	 * (`createFromSnapshot`). A template snapshot is on its host and the others with a copy of it (`snapshotHosts`): the
	 * sandbox goes on one of them. It only speeds a create up, so when they have no room (`exhausted`), or would be much
	 * fuller than another eligible host (`bootsFreshInstead`), the template boots fresh on another eligible host instead
	 * (`bootedFresh`).
	 */
	async function createOne(spec: SandboxSpec): Promise<Placement> {
		const from = spec.fromSnapshot === undefined ? undefined : parseRef(spec.fromSnapshot);
		const templateFrom = spec.template?.snapshot === undefined ? undefined : onHostRef(spec.template.snapshot);
		const hostSnapshotIds =
			spec.template?.hostSnapshots === undefined
				? undefined
				: Object.fromEntries(
						Object.entries(spec.template.hostSnapshots).map(([hostId, ref]) => [hostId, onHostRef(ref).snapshotId]),
					);
		// The hosts with a copy of the template's snapshot that restores there (its own host's, else the others'): the
		// registry places it on the one with the most room.
		const withSnapshot =
			templateFrom === undefined
				? []
				: (spec.template?.snapshotHosts ?? [templateFrom.hostId]).filter((hostId) =>
						spec.eligibleHosts.includes(hostId),
					);
		if (from === undefined && withSnapshot.length === 0 && templateFrom !== undefined) {
			mayUse(templateFrom.hostId, spec.eligibleHosts);
		}
		const mounts = mountsOf(spec.mounts);
		// The service sends the mounts the host it chooses can do, and answers each one's status.
		const input = (
			hostIds: readonly string[],
			templateSnapshot: string | undefined,
			freshHosts: readonly string[] = [],
		): CreateSandboxInput => {
			const resolvedSnapshot =
				templateSnapshot !== undefined && hostIds.length === 1 && hostSnapshotIds !== undefined
					? (hostSnapshotIds[hostIds[0] as string] ?? templateSnapshot)
					: templateSnapshot;
			return {
				sandboxId: spec.sandboxId,
				...(spec.attempt === undefined ? {} : { attempt: spec.attempt }),
				tier: spec.type,
				...(spec.type === "microvm" && spec.size !== undefined && spec.shape === undefined ? { size: spec.size } : {}),
				// A shape is placed as one: on a host with that named size (restored from its template snapshot), or as a
				// custom shape; a template's snapshot is restored only where it was built as that shape. A memory snapshot's
				// host makes it as the snapshot's own size wherever the shape is that machine's, whatever name it resolves to.
				...(spec.shape === undefined
					? {}
					: {
							shape: {
								vcpus: spec.shape.vcpus,
								memoryMiB: spec.shape.memoryMb,
								// A microVM's disk, where one was chosen or kept: else its host gives the shape's.
								...(spec.type === "microvm" && spec.shape.diskGb !== undefined ? { diskGiB: spec.shape.diskGb } : {}),
							},
						}),
				owner: spec.accountId,
				env: spec.env,
				hostIds,
				...(freshHosts.length === 0 ? {} : { freshHosts }),
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...(from === undefined ? {} : { from: from.snapshotId }),
				...(spec.template === undefined ? {} : { template: hostTemplateBoot(spec.template, resolvedSnapshot) }),
				...(resolvedSnapshot !== undefined && hostSnapshotIds !== undefined
					? {
							templateSnapshots: hostSnapshotIds,
							...(spec.template?.hostSnapshotImages === undefined
								? {}
								: { templateSnapshotImages: spec.template.hostSnapshotImages }),
						}
					: {}),
				...egressOf(spec.egress),
				...(spec.type !== "microvm"
					? {}
					: {
							...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
							...(spec.signingVersion === undefined ? {} : { signingVersion: spec.signingVersion }),
						}),
				...(mounts === undefined ? {} : { mounts }),
				...(spec.stickyDisks === undefined || spec.stickyDisks.length === 0
					? {}
					: { stickyDisks: spec.stickyDisks.map((disk) => ({ ...disk })) }),
				...(spec.replacesLost === undefined ? {} : { replacesLost: { hostId: spec.replacesLost.hostId } }),
			};
		};
		const create = (
			hostIds: readonly string[],
			templateSnapshot: string | undefined,
			freshHosts: readonly string[] = [],
		) => hosts.sandboxes.create(input(hostIds, templateSnapshot, freshHosts));
		if (from !== undefined) return createFromSnapshot(spec, from, (hostIds) => input(hostIds, undefined));
		if (templateFrom !== undefined) {
			const elsewhere = spec.eligibleHosts.filter((hostId) => !withSnapshot.includes(hostId));
			// All the hosts with it at once (the registry picks the one with most room), the others booting it fresh instead
			// should those be much fuller. Then, should the one it picked refuse for want of room itself (another replica's
			// work), each host with it in turn, restoring there: a refused fresh boot still leaves the restores to try.
			const tries = withSnapshot.length > 1 ? withSnapshot.map((hostId) => [hostId]) : [withSnapshot];
			let refused: unknown;
			for (const [index, hostIds] of [withSnapshot, ...tries].entries()) {
				try {
					const { sandbox, hostId, ...known } = await create(
						hostIds,
						templateFrom.snapshotId,
						index === 0 ? elsewhere : [],
					);
					const placement = await placed(spec.sandboxId, sandbox, hostId, known);
					// On a host without the snapshot, or its host couldn't restore it (gone, broken, made for another machine):
					// booted fresh, running the template's setup.
					if (sandbox.source === "boot" || !withSnapshot.includes(hostId)) {
						return { ...placement, bootedFresh: true };
					}
					const restoredSnapshotId = hostSnapshotIds?.[hostId];
					const restoredImage = spec.template?.hostSnapshotImages?.[hostId];
					return restoredSnapshotId !== undefined && restoredSnapshotId !== templateFrom.snapshotId
						? {
								...placement,
								templateSnapshotId: restoredSnapshotId,
								...(restoredImage === undefined ? {} : { templateImage: restoredImage }),
							}
						: placement;
				} catch (error) {
					if (!isKantelError(error, "exhausted")) throw error;
					refused = error;
				}
			}
			if (elsewhere.length === 0) throw refused;
			const { sandbox, hostId, ...known } = await create(elsewhere, undefined);
			return { ...(await placed(spec.sandboxId, sandbox, hostId, known)), bootedFresh: true };
		}
		const { sandbox, hostId, ...known } = await create(spec.eligibleHosts, undefined);
		return placed(spec.sandboxId, sandbox, hostId, known);
	}

	/**
	 * Places and makes a sandbox from a snapshot (docs/design/disk-store.md, "Phase 3 notes"): on a host holding it with
	 * room (`SandboxSpec.snapshotCopies`, else the host its ref names), those whose copy restores its memory first, each
	 * group all at once (the registry picks the one with most room) and then each in turn, should the one it picked refuse
	 * for want of room itself. With none, and the snapshot one that may be fetched, on another eligible host with room
	 * that fetches it first (`fetchSnapshot`), which its startup reports as `fetchMs`. A copy without the snapshot's memory
	 * boots on its disk, which its startup says (`restoredMemory`).
	 */
	async function createFromSnapshot(
		spec: SandboxSpec,
		from: { readonly hostId?: string; readonly snapshotId: string },
		input: (hostIds: readonly string[]) => CreateSandboxInput,
	): Promise<Placement> {
		const copies: SnapshotCopies | undefined =
			spec.snapshotCopies ??
			(from.hostId === undefined
				? undefined
				: { holders: [{ hostId: from.hostId, memory: false }], memory: false, fetch: false });
		if (copies === undefined || (copies.holders.length === 0 && !copies.fetch)) {
			throw placementError("unavailable", "host_unavailable", "No host holds the snapshot's disk now");
		}
		const holders = copies.holders.filter((holder) => spec.eligibleHosts.includes(holder.hostId));
		const restoring = holders.filter((holder) => holder.memory).map((holder) => holder.hostId);
		const diskOnly = holders.filter((holder) => !holder.memory).map((holder) => holder.hostId);
		const made = async (hostIds: readonly string[], fetchMs?: number): Promise<Placement> => {
			const { sandbox, hostId, ...known } = await hosts.sandboxes.create(input(hostIds));
			const placement = await placed(spec.sandboxId, sandbox, hostId, known);
			if (placement.startup === undefined) return placement;
			return {
				...placement,
				startup: {
					...placement.startup,
					...(fetchMs === undefined ? {} : { fetchMs }),
					// Only a snapshot with memory says: as its host's timings say it started (a restore of the memory, or a boot
					// on the disk), else as its copy there was, one with its memory restoring it.
					...(copies.memory ? { restoredMemory: restoredMemory(sandbox) ?? restoring.includes(hostId) } : {}),
				},
			};
		};
		let refused: unknown;
		for (const group of [restoring, diskOnly]) {
			if (group.length === 0) continue;
			for (const hostIds of inTurn(group)) {
				try {
					return await made(hostIds);
				} catch (error) {
					if (!isKantelError(error, "exhausted")) throw error;
					refused = error;
				}
			}
		}
		// Only a saved snapshot's ID alone is fetched: an older ref's host-local ID may name another snapshot elsewhere.
		const fetchers =
			copies.fetch && from.hostId === undefined
				? await fetchersAmong(spec.eligibleHosts, holders, copies.architectures)
				: [];
		if (fetchers.length === 0) {
			if (refused !== undefined) throw refused;
			const named = copies.holders.map((holder) => holder.hostId).join(", ");
			throw placementError(
				"unavailable",
				"host_unavailable",
				copies.holders.length === 1
					? `The host its disk is on (${named}) can't take it now`
					: `None of the hosts its disk is on (${named}) can take it now`,
			);
		}
		// The one the registry would place it on now, which fetches it; placed there once it has it. One whose fetch fails,
		// or that has no room by then (another create took it while it fetched), is passed over for the next, up to
		// `SNAPSHOT_FETCH_TRIES`; the last one's fetch failing fails the create with its host's error.
		const started = now();
		let left = fetchers;
		for (let tries = 1; ; tries++) {
			const hostId = await hosts.sandboxes.choose(input(left));
			left = left.filter((each) => each !== hostId);
			const last = tries >= SNAPSHOT_FETCH_TRIES || left.length === 0;
			const failed = await fetchSnapshot(hostId, from.snapshotId);
			if (failed !== undefined) {
				if (last) {
					throw new KantelError(
						"unavailable",
						`The host ${hostId} couldn't fetch the snapshot's disk (${failed}): try again, or start it on a host that holds it`,
					);
				}
				warn(`hosts: ${hostId} couldn't fetch snapshot ${from.snapshotId} (${failed}); fetching it on another host`);
				continue;
			}
			try {
				return await made([hostId], now() - started);
			} catch (error) {
				if (!isKantelError(error, "exhausted") || last) throw error;
			}
		}
	}

	/**
	 * The hosts among `eligible` that may fetch a snapshot for a create: those that don't hold it (`holders`), fetch
	 * saved snapshots from their peers (`HOST_FEATURES.snapshotSync`), and are of an architecture a holder serves
	 * (`architectures`, where said).
	 */
	async function fetchersAmong(
		eligible: readonly string[],
		holders: readonly { readonly hostId: string }[],
		architectures: SnapshotCopies["architectures"],
	): Promise<string[]> {
		const others = eligible.filter((hostId) => !holders.some((holder) => holder.hostId === hostId));
		if (others.length === 0) return [];
		const fetching = new Set(
			(await hosts.list({ allocations: false }))
				.filter(
					(host) =>
						host.features.includes(HOST_FEATURES.diskSync) &&
						host.features.includes(HOST_FEATURES.snapshotSync) &&
						(architectures === undefined || (host.arch !== undefined && architectures.includes(host.arch))),
				)
				.map((host) => host.id),
		);
		return others.filter((hostId) => fetching.has(hostId));
	}

	/**
	 * Has `hostId` fetch a saved snapshot's disk from the hosts in its pool that hold it (`disk.fetch`, which the host
	 * answers once it has started, asking `disk.locate` where it is), and waits until the host reports holding it
	 * (`HostCapacity.holdings`, each heartbeat), for `SNAPSHOT_FETCH_TIMEOUT_MS` at most. Answers the host's error instead
	 * once a report received after the host answered lists the fetch as `failed` (`HostCapacity.fetches`): one received
	 * before, however late it was kept, is of an earlier fetch, which this one goes on from. A host that doesn't report
	 * its fetches is waited for until the timeout. Its memory follows on its own where the host restores it; a create
	 * before then boots on the disk.
	 */
	async function fetchSnapshot(hostId: string, snapshotId: string): Promise<string | undefined> {
		const version = SNAPSHOT_VERSIONS.disk;
		const answered = await hosts
			.diskFetch(hostId, { kind: "snapshot", objectId: snapshotId, version })
			.catch((error: unknown) => {
				throw kantelErrorFromHost(error);
			});
		const timeout = options.snapshotFetchTimeoutMs ?? SNAPSHOT_FETCH_TIMEOUT_MS;
		const until = now() + timeout;
		for (;;) {
			const state = await hosts.objectFetch(hostId, "snapshot", snapshotId, version);
			if (state.held) return undefined;
			if (state.fetch?.state === "failed" && state.at !== undefined && state.at > answered) {
				return state.fetch.error ?? "its fetch failed";
			}
			if (now() >= until) {
				throw new KantelError(
					"unavailable",
					`The host ${hostId} didn't fetch the snapshot's disk within ${Math.round(timeout / 60_000)} minutes: try again, or start it on a host that holds it`,
				);
			}
			await pause(SNAPSHOT_FETCH_POLL_MS, undefined);
		}
	}

	return {
		async capabilities(): Promise<BackendCapabilities> {
			// What the hosts are, not what they hold: no placements are read.
			const views = (await hosts.list({ allocations: false })).filter((host) => host.state !== "revoked");
			const types = new Set<SandboxTier>();
			const sizes = new Map<string, BackendSize>();
			const backendHosts: BackendHost[] = [];
			for (const host of views) {
				for (const tier of host.tiers) types.add(tier);
				const own: BackendSize[] = [];
				for (const size of host.sizes ?? []) {
					if (!SIZE_NAMES.has(size.name)) continue;
					const named = {
						name: size.name as BackendSize["name"],
						vcpus: size.vcpus,
						memoryMb: size.memoryMiB,
						diskGb: size.diskGiB,
					};
					own.push(named);
					if (!sizes.has(size.name)) sizes.set(size.name, named);
				}
				backendHosts.push({
					id: host.id,
					name: host.name,
					...(host.version === undefined ? {} : { version: host.version }),
					...(host.latestVersion === undefined ? {} : { latestVersion: host.latestVersion }),
					...(host.updateAvailable === true ? { updateAvailable: true } : {}),
					...(host.updateFailed === undefined ? {} : { updateFailed: { ...host.updateFailed } }),
					...(host.os === undefined ? {} : { os: host.os }),
					...(host.arch === undefined ? {} : { arch: host.arch }),
					tiers: [...host.tiers],
					kvm: host.kvm,
					nestedVirtualisation: host.nestedVirtualisation,
					features: [...host.features],
					...(host.isolate === undefined
						? {}
						: {
								isolate: {
									javascript: host.isolate.javascript,
									python: host.isolate.python,
									memoryEnforced: host.isolate.memoryEnforced,
								},
							}),
					...(host.cpuFingerprint === undefined ? {} : { cpuFingerprint: host.cpuFingerprint }),
					...(host.runtimeFingerprints === undefined ? {} : { runtimeFingerprints: [...host.runtimeFingerprints] }),
					...(host.vmsConfined === undefined ? {} : { vmsConfined: host.vmsConfined }),
					capacity: { ...host.capacity },
					...(host.freeDiskGb === undefined ? {} : { freeDiskGb: host.freeDiskGb }),
					...(host.diskUsage === undefined ? {} : { diskUsage: diskByRef(host.id, host.diskUsage) }),
					// What it admits against is the scheduler's (`freeMemoryOn`), not the API's.
					...(host.memory === undefined ? {} : { memory: withoutAdmission(host.memory) }),
					...(host.mesh === undefined
						? {}
						: { mesh: { address: host.mesh.address, peers: host.mesh.peers.map((peer) => ({ ...peer })) } }),
					sizes: own,
					...(host.disk === undefined ? {} : { disk: { minGb: host.disk.minGiB, maxGb: host.disk.maxGiB } }),
					labels: { ...host.labels },
					connected: host.state === "online" || host.state === "draining",
					...(host.lastSeenAt === undefined ? {} : { lastSeenAt: host.lastSeenAt }),
					...(host.drainedAt === undefined ? {} : { drainedAt: host.drainedAt }),
					...(host.accountId === undefined ? {} : { accountId: host.accountId }),
					...(host.poolId === undefined ? {} : { poolId: host.poolId }),
					...(host.meshAddress === undefined ? {} : { meshAddress: host.meshAddress }),
				});
			}
			return { types: [...types], sizes: [...sizes.values()], hosts: backendHosts };
		},
		fenceHost(hostId, sandboxIds, seenAt) {
			return hosts.sandboxes.fence(hostId, sandboxIds, seenAt);
		},
		hostSandboxes(hostId) {
			return hosts.sandboxes.placedOnHost(hostId);
		},
		async fencedOn(sandboxId) {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// A late copy of a deleted sandbox, fenced only to be deleted (`orphan`), is no loss's fence.
			if (placement?.fenced === undefined || placement.orphan === true) return undefined;
			return {
				sandboxId,
				hostId: placement.hostId,
				...(placement.attempt === undefined ? {} : { attempt: placement.attempt }),
			};
		},
		async createAdmitted(sandboxId, attempt) {
			const placement = await hosts.sandboxes.placement(sandboxId);
			return placement !== undefined && placement.attempt === attempt && placement.fenced === undefined;
		},
		async hostConnected(hostId) {
			if (hosts.hub.connected(hostId)) return true;
			// Not connected, or not one of these hosts at all (a routed backend's other side): only a host there is to read
			// says which.
			return (await hosts.get(hostId).then(
				() => true,
				() => false,
			))
				? false
				: undefined;
		},
		hostReached: (hostId) => hosts.hub.reached(hostId),
		async create(spec) {
			try {
				return await createOne(spec);
			} catch (error) {
				// Sent and never answered: its host may have made it, so it is settled from what the host says (`settleCreate`).
				throw isKantelError(error) && unanswered(error) ? createOutcomeUnknown(error) : error;
			}
		},
		async settleCreate(sandboxId, attempt): Promise<CreateOutcome> {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// Word on this attempt only: its placement, admitted for it, once its host has said. Not placed yet, another
			// attempt's (a previous one, lost or ended), one that names none (from before attempts were kept), or one whose
			// host hasn't said: nothing to go by.
			if (placement === undefined || placement.attempt !== attempt || placement.state === "starting") {
				return { state: "pending" };
			}
			// Lost with its host (`fenceHost`): the loss settles it, never a retry or a fail here.
			if (placement.fenced !== undefined) return { state: "pending" };
			const reportedAt = placement.updatedAt;
			// Its host's hello didn't name it: never made there, or gone with its create.
			if (placement.state === "lost") return { state: "lost", reason: CREATE_LOST, reportedAt };
			// Made there: as the host has it now.
			const sandbox = await call<HostSandbox>(sandboxId, HostMethods.get);
			const templateOutcome =
				placement.templateBootedFresh === true ||
				(placement.templateSnapshotId !== undefined && sandbox.source === "boot")
					? { bootedFresh: true as const }
					: placement.templateSnapshotId !== undefined
						? {
								templateSnapshotId: placement.templateSnapshotId,
								...(placement.templateImage === undefined ? {} : { templateImage: placement.templateImage }),
							}
						: {};
			if (sandbox.state !== "running") {
				// Made, and ended since: kept there as the host has it, for a start to boot again.
				const error =
					typeof sandbox.error === "string" && sandbox.error !== "" ? `: ${sandbox.error.slice(0, 1000)}` : "";
				return {
					state: "ended",
					placement: { ...(await placed(sandboxId, sandbox, placement.hostId, { placement })), ...templateOutcome },
					reason: `${CREATE_ENDED} (${String(sandbox.state)}${error}): start it to boot it again`,
					reportedAt,
				};
			}
			const settled = await reportedRunning(sandboxId, sandbox, placement);
			return { state: "running", placement: { ...settled, ...templateOutcome }, reportedAt };
		},
		async settleStart(sandboxId): Promise<StartOutcome> {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// No host has it: nothing runs it, and nothing holds its memory.
			if (placement === undefined) {
				return { state: "ended", hostState: "error", memory: "gone", reason: `${START_ENDED}, and no host has it` };
			}
			// As its host has it now. A host still booting it answers once it is done (kantel-host holds the sandbox for the
			// whole boot); one away, or not answering, is asked again by a later sweep.
			let sandbox: HostSandbox;
			try {
				sandbox = await call<HostSandbox>(sandboxId, HostMethods.get);
			} catch (error) {
				if (!isKantelError(error, "not_found")) throw error;
				return {
					state: "ended",
					hostState: "error",
					memory: "gone",
					reason: `${START_ENDED}, and its host has it no more`,
				};
			}
			if (sandbox.state === "running") {
				return { state: "running", placement: await reportedRunning(sandboxId, sandbox, placement) };
			}
			if (sandbox.state !== "stopped" && sandbox.state !== "error" && sandbox.state !== "deleted") {
				return { state: "pending" };
			}
			const error =
				typeof sandbox.error === "string" && sandbox.error !== "" ? `: ${sandbox.error.slice(0, 1000)}` : "";
			const stopped = sandbox.state === "stopped";
			return {
				state: "ended",
				hostState: stopped ? "stopped" : "error",
				// A boot that let its memory go, or a machine that exited, cleared its flag (`HostSandbox.memory`). One still set
				// is only the record's word: its memory image may be gone since (a reboot empties the spool it is in).
				memory: sandbox.memory !== true ? "gone" : stopped ? await memoryHeld(sandboxId, placement.hostId) : "unknown",
				reason: `${START_ENDED}, and its host has it ${String(sandbox.state)}${error}`,
			};
		},
		start: (sandboxId, how) => boot(sandboxId, "sandbox.start", how),
		async prepareRebase(sandboxId, { eligibleHosts, rebaseTo }) {
			const { hostId } = await tierOf(sandboxId);
			mayUse(hostId, eligibleHosts);
			// A host's sandbox is on host images: without a version to land on (the index unread, or naming no stable host
			// release) a rebase would land on whatever the host has, so it's refused before the sandbox stops.
			if (rebaseTo === undefined) {
				throw new KantelError(
					"unavailable",
					"Kantel's base image index names no stable host images now, so there's no latest base to restart on: try again later",
				);
			}
			// Asked now rather than read from the hello's facts, which an update since has left behind, and for this sandbox:
			// its tier's images, which a host config naming its root filesystem by path can hold back.
			const images = await hosts.hub
				.call<{ version?: string; state?: string }>(hostId, HostMethods.hostImages, { sandboxId })
				.catch((error: unknown) => {
					const mapped = kantelErrorFromHost(error);
					throw isKantelError(mapped, "not_supported")
						? new KantelError(
								"not_supported",
								`The host its disk is on (${hostId}) doesn't patch its images: turn on imagePatching in its config, or update kantel-host`,
							)
						: mapped;
				});
			const have = images.version ?? "";
			if (have !== rebaseTo) {
				throw new KantelError(
					"unavailable",
					`The host its disk is on (${hostId}) has images ${have === "" ? "that aren't versioned" : have}, not ${rebaseTo}, yet: try again once it has taken the update`,
				);
			}
			// Unknown when the host doesn't say: its start then refuses a machine still running on other images.
			return images.state === undefined ? {} : { running: images.state === "running" };
		},
		resume: (sandboxId, how) => boot(sandboxId, "sandbox.resume", how),
		// Recovering clears the sandbox's recorded ports (the compute API), so their exposures end with them, as with every
		// boot (`boot`).
		recover: (sandboxId, how) => boot(sandboxId, "sandbox.start", how, true),
		async updateEgress(sandboxId, egress, revision) {
			await call(sandboxId, "sandbox.egress", {
				egress: hostEgress(egress, options.attributionKey) ?? null,
				// A null egress is ordered too: the host ignores one older than the egress it has.
				...(revision === undefined ? {} : { revision }),
			});
		},
		async updateSecrets(sandboxId, version) {
			// The host drops its copy; its next request that needs one fetches the new values.
			await call(sandboxId, HostMethods.secrets, { sandboxId, version });
		},
		async updateEnv(sandboxId, env) {
			// A host from before it could has the sandbox take its new env with its next boot, which sends it.
			const { hostId } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.sandboxEnv)) return;
			const params: HostEnvParams = { sandboxId, env: { ...env } };
			await call(sandboxId, HostMethods.env, params);
		},
		async updateSigning(sandboxId, signing: BackendGitSigning | null, version: number) {
			const { hostId, tier } = await tierOf(sandboxId);
			if (tier !== "microvm") return;
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.gitSigning)) {
				if (signing === null) return;
				throw new KantelError(
					"not_supported",
					"This sandbox's host doesn't support host-side Git signing; upgrade its kantel-host first",
				);
			}
			const hostSigning: HostGitSigning | null = signing === null ? null : { ...signing };
			const params: HostSigningParams = { sandboxId, signing: hostSigning, version };
			await call(sandboxId, HostMethods.signing, params);
		},
		async stop(sandboxId, { keepMemory, waitForHost }): Promise<TakenSnapshot> {
			const { tier, hostId } = await tierOf(sandboxId);
			if (keepMemory && tier !== "microvm") throw new KantelError("not_supported", "An isolate can't pause");
			// A stopped sandbox's ports stay exposed while it is stopped, so a request to one is told so and why (its idle
			// stop, say) rather than that nothing is there; nothing reaches a stopped machine. They end when it boots again.
			// As long as a disk copy: a stop's automatic snapshot copies the whole disk. Given up on at 120 s, the stop
			// failed here while the host went on and stopped it.
			const send = () =>
				call<HostSnapshot>(
					sandboxId,
					"sandbox.stop",
					{ snapshotId: snapshotId(), memory: keepMemory },
					undefined,
					DISK_COPY_TIMEOUT_MS,
				);
			const snap = await (waitForHost === true ? whileHostAway(hostId, send) : send());
			// Whether it kept the memory, said either way: a host that couldn't pause the machine stopped it cold.
			return { ...takenOn(hostId, snap), memory: snap.memory === true };
		},
		async fork(source, targets: readonly SandboxSpec[]): Promise<Placement[]> {
			const out: Placement[] = [];
			if (source.snapshot !== undefined) {
				for (const target of targets) out.push(await createOne({ ...target, fromSnapshot: source.snapshot }));
				return out;
			}
			// A live fork pauses the source for its snapshot only; forks stay on the source's host.
			const { hostId: sourceHost, tier: sourceTier } = await tierOf(source.sandboxId);
			for (const target of targets) mayUse(sourceHost, target.eligibleHosts);
			for (const target of targets) {
				const mounts = mountsOf(target.mounts);
				const microvmFork = sourceTier === "microvm" && target.type === "microvm";
				const { sandbox, hostId, ...known } = await hosts.sandboxes.fork(source.sandboxId, {
					newId: target.sandboxId,
					...egressOf(target.egress),
					...(!microvmFork
						? {}
						: {
								...(target.gitSigning === undefined ? {} : { gitSigning: { ...target.gitSigning } }),
								...(target.clearGitSigning === true ? { clearGitSigning: true } : {}),
								...(target.signingVersion === undefined ? {} : { signingVersion: target.signingVersion }),
							}),
					// Its own placeholders, not its source's: the host gives the guest this environment.
					env: target.env,
					...(mounts === undefined ? {} : { mounts }),
					// Admitted on its source's host only while that host is in the fork's pool.
					...(target.poolId === undefined ? {} : { poolId: target.poolId }),
				});
				out.push(await placed(target.sandboxId, sandbox, hostId, known));
			}
			return out;
		},
		// On its own host where it can (the files never leave it), else on another the files are moved to.
		async upgrade(sandboxId, spec, operationId): Promise<UpgradedPlacement> {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "isolate") throw new KantelError("conflict", "The sandbox is a microVM already");
			// From a snapshot, on its host only, as a create from it.
			const from = spec.intoSnapshot === undefined ? undefined : onHostRef(spec.intoSnapshot);
			if (from !== undefined) mayUse(from.hostId, spec.eligibleHosts);
			const { sandbox, hostId, path, files, bytes, ...known } = await hosts.sandboxes.upgrade(sandboxId, {
				...(spec.size !== undefined && spec.shape === undefined ? { size: spec.size } : {}),
				...(spec.shape === undefined
					? {}
					: {
							shape: {
								vcpus: spec.shape.vcpus,
								memoryMiB: spec.shape.memoryMb,
								...(spec.shape.diskGb === undefined ? {} : { diskGiB: spec.shape.diskGb }),
							},
						}),
				owner: spec.accountId,
				env: spec.env,
				hostIds: from === undefined ? spec.eligibleHosts : [from.hostId],
				...(from === undefined ? {} : { from: from.snapshotId }),
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...egressOf(spec.egress),
				...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
				...(spec.signingVersion === undefined ? {} : { signingVersion: spec.signingVersion }),
				operationId,
			});
			return { ...(await placed(sandboxId, sandbox, hostId, known)), path, files, bytes };
		},
		async settleUpgrade(sandboxId, operationId) {
			const outcome = await hosts.sandboxes.settleUpgrade(sandboxId, operationId);
			if (outcome.state === "failed") return outcome;
			const { sandbox, hostId, path, files, bytes, ...known } = outcome.upgraded;
			return { state: "done", placement: { ...(await placed(sandboxId, sandbox, hostId, known)), path, files, bytes } };
		},
		// Started on its new host as a boot starts it there: its egress, its revision, the mounts that host takes.
		async move(sandboxId, spec, operationId): Promise<Placement> {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("conflict", "Only a microVM moves to another host");
			// Its ports' exposures end as it boots again, as at any boot: a running sandbox's once it is stopped, as it
			// serves them until then.
			if (spec.running !== true) await options.ports?.forget(sandboxId);
			const revision = spec.egressRevision ?? spec.egress?.revision;
			const wanted = mountsOf(spec.mounts);
			const { sandbox, hostId, ...known } = await hosts.sandboxes.move(sandboxId, {
				operationId,
				owner: spec.accountId,
				hostIds: spec.eligibleHosts,
				...(spec.to === undefined ? {} : { to: spec.to }),
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...(spec.onStarting === undefined ? {} : { onStarting: spec.onStarting }),
				...(spec.running === true
					? {
							running: true,
							onStopping: async (target: string) => {
								await spec.onStopping?.(target);
								await options.ports?.forget(sandboxId);
							},
						}
					: {}),
				...(spec.onFinalCopy === undefined ? {} : { onFinalCopy: spec.onFinalCopy }),
				...(spec.keepMemory === true ? { keepMemory: true } : {}),
				...(spec.onPlanned === undefined ? {} : { onPlanned: spec.onPlanned }),
				...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
				start: (features) => {
					const mounts = mountHandoff(wanted === undefined ? undefined : features, wanted);
					return {
						params: {
							...egressOf(spec.egress),
							...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
							...(spec.clearGitSigning === true ? { clearGitSigning: true } : {}),
							...(spec.signingVersion === undefined ? {} : { signingVersion: spec.signingVersion }),
							...(revision === undefined ? {} : { revision }),
							...(mounts.send.length === 0 ? {} : { mounts: mounts.send }),
						},
						mounts: (started) => mounts.status(started),
					};
				},
			});
			return placed(sandboxId, sandbox, hostId, known);
		},
		async planMove(sandboxId, spec) {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("conflict", "Only a microVM moves to another host");
			return hosts.sandboxes.planMove(sandboxId, {
				owner: spec.accountId,
				hostIds: spec.eligibleHosts,
				...(spec.poolId === undefined ? {} : { poolId: spec.poolId }),
				...(spec.running === true ? { running: true } : {}),
				...(spec.gitSigning === undefined ? {} : { gitSigning: { ...spec.gitSigning } }),
			});
		},
		async settleMove(sandboxId, operationId) {
			const outcome = await hosts.sandboxes.settleMove(sandboxId, operationId);
			if (outcome.state === "failed") return outcome;
			const { sandbox, hostId, ...known } = outcome.moved;
			return { state: "done", placement: await placed(sandboxId, sandbox, hostId, known) };
		},
		async destroy(sandboxId, destroyOptions) {
			await options.ports?.forget(sandboxId);
			try {
				await hosts.sandboxes.delete(
					sandboxId,
					destroyOptions?.hostId === undefined ? undefined : { hostId: destroyOptions.hostId },
				);
			} catch (error) {
				if (!(error instanceof KantelError && error.code === "not_found")) throw error;
			}
		},
		async exec(sandboxId, request): Promise<ExecResult> {
			const controls = request.commandId !== undefined && (await controlsCommands(sandboxId));
			const params: HostExecParams = {
				command: request.command,
				...(request.cwd === undefined ? {} : { cwd: request.cwd }),
				...(request.env === undefined ? {} : { env: request.env }),
				...(request.stdin === undefined ? {} : { stdin: toBase64(new TextEncoder().encode(request.stdin)) }),
				...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
				// Only to a host that takes them: an older one would run a "detached" command as a foreground one anyway.
				...(controls ? { commandId: request.commandId } : {}),
				...(request.asRoot === true ? { user: "root" } : {}),
			};
			if (controls && request.detached === true && request.commandId !== undefined) {
				let started: HostExecStatus;
				try {
					started = await call<HostExecStatus>(
						sandboxId,
						HostMethods.exec,
						{ ...params, detached: true },
						request.signal,
					);
				} catch (error) {
					if (request.signal?.aborted) throw new DetachedWaitEnded();
					// Sent and never answered (`unanswered`: the connection dropped, or the call timed out), or a peer replica's
					// response cut off as a plain error: the host may have started it all the same, so it is followed by its
					// ID, and only a host that never heard of it makes this the command's end. The host's own refusals, and a
					// call never sent (its host not connected), are answers.
					if (isKantelError(error) && !unanswered(error)) throw error;
					return commandEnd(sandboxId, request.commandId, request.signal, error);
				}
				// The sandbox didn't confirm it started: followed as any, and a host that then doesn't know it says so.
				const unconfirmed =
					started?.unconfirmed === true ? new KantelError("unavailable", UNCONFIRMED_START) : undefined;
				return commandEnd(sandboxId, request.commandId, request.signal, unconfirmed);
			}
			let result: HostExecResult;
			try {
				result = await call<HostExecResult>(
					sandboxId,
					HostMethods.exec,
					params,
					request.signal,
					// The command's own limit, and some for the answer to come back; with none, an hour.
					request.timeoutMs === undefined ? 3_600_000 : request.timeoutMs + 10_000,
				);
			} catch (error) {
				// Only the wait ended (the gateway closing, or a kill already recorded): a host that runs commands by ID runs it on
				// past this call, and its end is fetched by its ID, as a detached one's is.
				if (request.signal?.aborted && controls && request.commandId !== undefined) throw new DetachedWaitEnded();
				// Its sandbox was stopped keeping its memory as it ran (a pause, or a move to another host that keeps it): the
				// command carries on in that memory, and is followed by its ID wherever the sandbox runs next.
				if (!request.signal?.aborted && controls && request.commandId !== undefined && suspendedOnHost(error)) {
					return foregroundEnd(
						sandboxId,
						request.commandId,
						request,
						new KantelError("unavailable", SUSPENDED_COMMAND),
						new KantelError("unavailable", SUSPENDED_COMMAND_LOST),
					);
				}
				if (request.signal?.aborted || !isKantelError(error) || !unanswered(error) || error.code !== "unavailable") {
					throw error;
				}
				// Its host's connection went while it ran (a reconnect, a newer connection taking over, the replica holding the
				// host losing it). A host that runs commands by ID keeps it running past that, and keeps its end: followed by
				// its ID until then, to its own limit and some. One from before ended it with the connection.
				if (!controls) throw new KantelError("unavailable", `${error.message}; ${OLD_HOST_RECONNECT}`);
				if (request.commandId === undefined) throw error;
				return foregroundEnd(sandboxId, request.commandId, request, error);
			}
			const ended = execResult(result);
			// A host from before detached commands ran this one as a foreground one, which its guest stops at its default.
			if (request.detached === true && !controls && ended.timedOut) {
				return { ...ended, stderr: `${ended.stderr}${OLD_HOST_DETACHED}` };
			}
			return ended;
		},
		async killCommand(sandboxId, commandId) {
			if (!(await controlsCommands(sandboxId))) throw new KantelError("not_supported", OLD_HOST_KILL);
			await callForCommand<{ killed: boolean }>(sandboxId, HostMethods.execKill, { commandId });
		},
		async commandResult(sandboxId, commandId, how) {
			if (!(await controlsCommands(sandboxId))) {
				throw new KantelError("not_supported", "This sandbox's host keeps no command results");
			}
			const waitMs = how?.waitMs;
			const onOutput = how?.onOutput;
			const status = await callForCommand<HostExecStatus>(
				sandboxId,
				HostMethods.execGet,
				{ commandId, ...(waitMs === undefined ? {} : { waitMs }), ...(onOutput === undefined ? {} : { tell: true }) },
				how?.signal,
				waitMs === undefined ? undefined : waitMs + 15_000,
				onOutput === undefined
					? undefined
					: ({ kind, stdoutBytes: stdout = 0, stderrBytes: stderr = 0 }) => {
							if (kind !== HOST_EVENT_EXEC_MORE || !Number.isSafeInteger(stdout) || !Number.isSafeInteger(stderr))
								return;
							onOutput({ stdout, stderr });
						},
			);
			if (status.state === "exited" && status.result !== undefined) return execResult(status.result);
			// A host that reports a running command's output so far (`HostExecStatus.stdout`): what attach shows.
			if (status.stdout === undefined && status.stderr === undefined) return undefined;
			return {
				running: true,
				stdout: status.stdout ?? "",
				stderr: status.stderr ?? "",
				...(status.truncated === true ? { truncated: true } : {}),
			} satisfies CommandProgress;
		},
		async commandOutput(sandboxId, commandId, stream, range, signal) {
			const { hostId } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.execOutput)) {
				throw new KantelError("not_supported", "This sandbox's host keeps no command output past its result");
			}
			const answer = await callForCommand<HostExecOutput>(
				sandboxId,
				HostMethods.execOutput,
				{ commandId, stream, offset: range.offset, length: Math.min(range.length, HOST_EXEC_OUTPUT_MAX_READ) },
				signal,
			);
			return {
				bytes: fromBase64(answer.data),
				offset: answer.offset,
				size: answer.size,
				ended: answer.ended === true,
				truncated: answer.truncated === true,
				limit: answer.limit,
			};
		},
		async readFile(sandboxId, path, range) {
			const answer = await call<{ data: string; fileSize?: number }>(
				sandboxId,
				"sandbox.files.read",
				range === undefined ? { path } : { path, offset: range.offset, length: range.length },
			);
			const bytes = fromBase64(answer.data);
			// A kantel-host from before ranged reads answers the whole file, without its fileSize.
			if (answer.fileSize === undefined) {
				const size = bytes.byteLength;
				if (range === undefined) return { bytes, size };
				const start = Math.min(range.offset, size);
				return { bytes: bytes.subarray(start, Math.min(start + range.length, size)), size };
			}
			return { bytes, size: answer.fileSize };
		},
		async writeFile(sandboxId, path, content, mode, options) {
			// Past the host's message limit the host would drop its whole link, every sandbox's calls and streams on it.
			if (content.length > HOST_WRITE_FILE_MAX_BYTES) {
				throw new KantelError(
					"invalid",
					`This sandbox's host takes files of at most ${HOST_WRITE_FILE_MAX_BYTES} bytes in one write; it can't stream larger ones`,
				);
			}
			const answer = await call<{ readonly fenced?: boolean } | null>(sandboxId, "sandbox.files.write", {
				path,
				data: toBase64(content),
				...(mode === undefined ? {} : { mode }),
				...(options?.fence === undefined ? {} : { fence: options.fence }),
			});
			return {
				name: path.split("/").pop() ?? path,
				path,
				kind: "file",
				size: content.length,
				modifiedAt: now(),
				...(answer?.fenced === true ? { fenced: true } : {}),
			};
		},
		async readFileStream(sandboxId, path): Promise<FileStream> {
			await streamingHost(sandboxId);
			// The sink is made before the stream is opened: the host may send a small file whole before `openFile`
			// resolves. What arrives waits here until the reader takes it, and the reader's takings go back to the host
			// (`stream.ack`), which sends no more than FILE_STREAM_WINDOW_BYTES past them: a slow client holds the host
			// back, not the gateway's memory. That isn't left to the host, an account's own machine: a frame it sends once
			// the window is full, or one larger than FILE_STREAM_FRAME_MAX_BYTES, ends the read and frees what it holds, so
			// at most the window and one frame are ever kept.
			const queue: ReadQueue = { chunks: [] };
			let handle: FileStreamHandle | undefined;
			let cancelled = false;
			let received = 0;
			let taken = 0;
			let acked = 0;
			const ack = () => {
				if (handle === undefined || taken - acked < FILE_STREAM_ACK_BYTES) return;
				acked = taken;
				handle.ack(taken);
			};
			const body = new ReadableStream<Uint8Array>(
				{
					async pull(controller) {
						while (queue.chunks.length === 0 && queue.end === undefined) {
							await new Promise<void>((resolve) => {
								queue.wake = resolve;
							});
						}
						const chunk = queue.chunks.shift();
						if (chunk !== undefined) {
							taken += chunk.byteLength;
							controller.enqueue(chunk);
							ack();
							return;
						}
						if (queue.end?.error !== undefined) controller.error(queue.end.error);
						else controller.close();
					},
					cancel() {
						cancelled = true;
						queue.chunks.length = 0;
						handle?.close();
					},
				},
				// Nothing pulled ahead of the reader, so what it has taken is what was handed to it.
				{ highWaterMark: 0 },
			);
			let overran = false;
			let size: number | undefined;
			/**
			 * The host's link dropped before the reader had any of the file: read again from its start on the host's next one,
			 * as long as it is the size its reader was told. Once some of it is taken it can't be, as it may have changed.
			 */
			const readAgain = async (reason: string) => {
				queue.chunks.length = 0;
				received = 0;
				// What comes of it reaches the reader only once its size is known to be the one the reader was told.
				let early: ((to: PortSink) => void)[] | undefined = [];
				const pass = (deliver: (to: PortSink) => void) => {
					if (early === undefined) deliver(sink);
					else early.push(deliver);
				};
				try {
					const again = await hosts.sandboxes.openFile(
						sandboxId,
						{ path, op: "read" },
						{ data: (bytes) => pass((to) => to.data(bytes)), end: (why) => pass((to) => to.end(why)) },
					);
					if (again.size === size && !cancelled) {
						handle = again.stream;
						const waiting = early;
						early = undefined;
						for (const deliver of waiting) deliver(sink);
						return;
					}
					early = [];
					again.stream.close();
				} catch {
					// The host isn't back: it ends as its link did.
				}
				queue.end ??= { error: fileStreamEnd(reason) as KantelError };
				queue.wake?.();
			};
			const sink: PortSink = {
				data(bytes) {
					if (cancelled || queue.end !== undefined) return;
					// The host sends a frame only while less than its window is unacked: `acked` is the most it can know of.
					if (received - acked >= FILE_STREAM_WINDOW_BYTES || bytes.byteLength > FILE_STREAM_FRAME_MAX_BYTES) {
						overran = true;
						queue.chunks.length = 0;
						queue.end = {
							error: new KantelError("unavailable", "The sandbox's host sent more of the file than it was asked for"),
						};
						handle?.close();
						queue.wake?.();
						return;
					}
					received += bytes.byteLength;
					queue.chunks.push(bytes);
					queue.wake?.();
				},
				end(reason) {
					if (cancelled || queue.end !== undefined) return;
					if (reason === HOST_DISCONNECTED && taken === 0 && handle !== undefined) {
						handle = undefined;
						void readAgain(reason);
						return;
					}
					const end = fileStreamEnd(reason);
					if (end instanceof KantelError) queue.end = { error: end };
					else if (end.size !== received) {
						queue.end = {
							error: new KantelError(
								"unavailable",
								`The host sent ${received} bytes of a file it says has ${end.size}`,
							),
						};
					} else queue.end = {};
					queue.wake?.();
				},
			};
			const opened = await hosts.sandboxes.openFile(sandboxId, { path, op: "read" }, sink);
			handle = opened.stream;
			size = opened.size;
			if (overran) handle.close();
			// What was taken before the handle came (nothing yet: no one had the body).
			ack();
			return { ...(size === undefined ? {} : { size }), body };
		},
		async extractArchive(sandboxId, archive, target) {
			const { hostId } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.filesExtract)) {
				throw new KantelError("not_supported", "This sandbox's host can't extract archives; upgrade kantel-host");
			}
			// As long as a large archive takes to write out.
			await call(sandboxId, HostMethods.fileExtract, { archive, target }, undefined, 30 * 60_000);
		},
		async placedOn(sandboxId) {
			const placement = await hosts.sandboxes.placement(sandboxId);
			// A lost one is an earlier attempt its host said it doesn't have: not where it is placed now.
			if (placement === undefined || placement.state === "deleted" || placement.state === "lost") return undefined;
			// A move starting it on its target (its files there, its rollback not begun): it boots there, so that host
			// fetches its mounts' sources, though it is placed on its source until it runs.
			const move = placement.move;
			if (move?.phase === "start" && move.rollingBack !== true && move.settling === undefined) return move.target;
			return placement.hostId;
		},
		async writeFileStream(sandboxId, path, body, mode) {
			await streamingHost(sandboxId);
			let settle: (reason: string) => void = () => undefined;
			const ended = new Promise<string>((resolve) => {
				settle = resolve;
			});
			let finished = false;
			// The host may end the stream first (an error): then the rest of the body isn't waited for. Its one end
			// handler cancels the body, which ends a read waiting on it, rather than each read racing the end: a race per
			// chunk would keep every chunk's reaction on `ended` until the transfer is over.
			let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
			let hostEnded = false;
			const { stream: handle } = await hosts.sandboxes.openFile(
				sandboxId,
				{ path, op: "write", ...(mode === undefined ? {} : { mode }) },
				{
					data: () => undefined,
					end: (reason) => {
						hostEnded = true;
						settle(reason);
						if (!finished) reader?.cancel().catch(() => undefined);
					},
				},
			);
			reader = body.getReader();
			try {
				for (;;) {
					const next = hostEnded ? undefined : await reader.read();
					// Ended by the host (its end cancelled the read): not the body's own end, so nothing is finished.
					if (next === undefined || hostEnded) {
						reader.cancel().catch(() => undefined);
						break;
					}
					if (next.done) {
						handle.finish();
						finished = true;
						break;
					}
					// Not more than the socket's buffer ahead of the host: a 500 MB body isn't held in memory.
					await handle.drained();
					handle.write(next.value);
				}
			} catch (error) {
				// The body failed (its client went away): nothing is moved into place.
				handle.close();
				throw error;
			}
			const end = fileStreamEnd(await ended);
			if (end instanceof KantelError) throw end;
			if (!finished)
				throw new KantelError("unavailable", "The sandbox's host ended the write before all of it arrived");
			return { size: end.size };
		},
		async writeFilePart(sandboxId, path, upload, offset, body) {
			await partsHost(sandboxId);
			// The body goes to the host in calls of at most FILE_PART_CALL_MAX_BYTES at their own offsets, one at a time:
			// each is relayed between replicas as any call is, and no more than one is held here.
			const buffer = new Uint8Array(FILE_PART_CALL_MAX_BYTES);
			let filled = 0;
			let written = 0;
			const flush = async () => {
				const params: HostFilePart = {
					sandboxId,
					path,
					upload,
					offset: offset + written,
					data: toBase64(buffer.subarray(0, filled)),
				};
				const answer = await call<{ readonly size: number }>(sandboxId, HostMethods.filePart, params);
				if (answer.size !== filled) {
					throw new KantelError(
						"unavailable",
						`The sandbox's host wrote ${answer.size} bytes of a ${filled}-byte part`,
					);
				}
				written += filled;
				filled = 0;
			};
			const reader = body.getReader();
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					let at = 0;
					while (at < value.byteLength) {
						const take = Math.min(value.byteLength - at, buffer.byteLength - filled);
						buffer.set(value.subarray(at, at + take), filled);
						filled += take;
						at += take;
						if (filled === buffer.byteLength) await flush();
					}
				}
				// An empty part still makes the upload (an empty file).
				if (filled > 0 || written === 0) await flush();
			} catch (error) {
				reader.cancel().catch(() => undefined);
				throw error;
			}
			return { size: written };
		},
		async completeFileParts(sandboxId, path, upload, size, sha256, mode) {
			await partsHost(sandboxId);
			const params: HostFilePart = { sandboxId, path, upload, size, sha256, ...(mode === undefined ? {} : { mode }) };
			// As long as reading a large file through for its SHA-256 takes.
			const answer = await call<{ readonly size: number }>(
				sandboxId,
				HostMethods.fileComplete,
				params,
				undefined,
				30 * 60_000,
			);
			return { name: path.split("/").pop() ?? path, path, kind: "file", size: answer.size, modifiedAt: now() };
		},
		async abortFileParts(sandboxId, path, upload) {
			await partsHost(sandboxId);
			const params: HostFilePart = { sandboxId, path, upload };
			await call(sandboxId, HostMethods.fileAbort, params);
		},
		async deleteFile(sandboxId, path) {
			await call(sandboxId, "sandbox.files.delete", { path, recursive: true });
		},
		async listFiles(sandboxId, path) {
			const { entries } = await call<{ entries: HostFileEntry[] | null }>(sandboxId, "sandbox.files.list", { path });
			return (entries ?? []).map(fileEntry);
		},
		// Asked of a host that says it lists them; one from before it could isn't asked. An isolate's, and a sandbox's
		// whose guest agent is older, are the host's `unsupported`, so `not_supported` here too.
		async processes(sandboxId, limit): Promise<BackendProcessList> {
			const { hostId } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.processes)) {
				throw new KantelError("not_supported", "This sandbox's host can't list its processes");
			}
			const list = await call<HostProcessList>(sandboxId, HostMethods.processes, { limit });
			return {
				processes: (list.processes ?? []).map(({ pid, command, cpuPercent, memoryBytes }) => ({
					pid,
					command,
					cpuPercent,
					memoryBytes,
				})),
				total: list.total,
			};
		},
		// Asked only of a host that promises a refresh is current when it answers (`mountsSync`): one with bucket mounts
		// from before it would answer with whatever listing it had from the last few seconds.
		async refreshMounts(sandboxId, path): Promise<BackendMountRefresh[]> {
			const { hostId } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.mountsSync)) {
				throw new KantelError("not_supported", "This sandbox's host can't refresh its mounts: update kantel-host");
			}
			const params: HostMountsRefresh = { sandboxId, ...(path === undefined ? {} : { path }), sync: true };
			const statuses = await call<HostMountStatus[] | null>(sandboxId, HostMethods.mountsRefresh, params);
			return (statuses ?? []).map(({ path, status, error, objects, listedAt }) => ({
				path,
				status,
				...(error === undefined || error === "" ? {} : { error }),
				...(typeof objects === "number" ? { objects } : {}),
				...(typeof listedAt === "number" && listedAt > 0 ? { listedAt } : {}),
			}));
		},
		async takeSnapshot(sandboxId, options): Promise<TakenSnapshot> {
			const { hostId } = await tierOf(sandboxId);
			const id = savedIdOn(await featuresOf(hostId));
			// As long as a fork: a live save writes the machine's memory and copies its whole disk. Given up on sooner, it
			// went on and saved a snapshot no one knew the ID of. The disk only unless memory is asked for: a host from before
			// `memory` keeps memory either way, and says so.
			const snap = await call<HostSnapshot>(
				sandboxId,
				"snapshot.save",
				{ snapshotId: id, ...(options?.memory === true ? { memory: true } : {}) },
				undefined,
				DISK_COPY_TIMEOUT_MS,
			);
			return takenOn(hostId, snap);
		},
		// A saved snapshot of a stopped sandbox, or of a history entry: the host links the automatic snapshot's files into
		// one of its own, which its pruning and the sandbox's delete leave. Asked of a host that says it keeps them; one from
		// before it could (hosts are updated apart from the control plane) is answered `undefined`, so the save shares the
		// automatic snapshot's ref as it did before, and the host may still prune it.
		async keepSnapshot(ref): Promise<TakenSnapshot | undefined> {
			const { hostId, snapshotId: from } = onHostRef(ref);
			const features = await featuresOf(hostId);
			if (!features.includes(HOST_FEATURES.snapshotKeep)) {
				warn(
					`hosts: ${hostId} can't keep snapshot ${from} as a copy of its own (no ${HOST_FEATURES.snapshotKeep}): the saved snapshot shares it, and goes when the host prunes it; update kantel-host`,
				);
				return undefined;
			}
			const params: HostSnapshotKeep = { snapshotId: savedIdOn(features), from };
			// The host's errors as Kantel's (a pruned source is `not_found`, a host away `unavailable`), an unanswered call
			// still marked as one: the host may have made the snapshot.
			const snap = await hosts.hub
				.call<HostSnapshot>(hostId, HostMethods.snapshotKeep, params)
				.catch((error: unknown) => {
					throw kantelErrorFromHost(error);
				});
			// The host's own word on memory: an older automatic snapshot may have lost its own to pruning.
			return { ...takenOn(hostId, snap), memory: snap.memory === true };
		},
		// Each snapshot's full size on the host now, as the refresh reads it; a host that doesn't measure them, none.
		async snapshotSizes(hostId) {
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.snapshotSizes)) return undefined;
			const listed = await hosts.hub
				.call<{ snapshots?: readonly { id?: unknown; sizeBytes?: unknown }[] | null }>(
					hostId,
					HostMethods.snapshotList,
					{ sandboxId: "" },
				)
				.catch((error: unknown) => {
					throw kantelErrorFromHost(error);
				});
			const sizes = new Map<string, number>();
			for (const snap of listed.snapshots ?? []) {
				const { id, sizeBytes } = snap;
				if (typeof id !== "string" || typeof sizeBytes !== "number") continue;
				if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0) continue;
				sizes.set(snapshotRef(hostId, id), sizeBytes);
			}
			return sizes;
		},
		async listSnapshotFiles(ref, path) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			const { entries } = await hosts.hub.call<{ entries: HostFileEntry[] | null }>(hostId, "snapshot.tree", {
				snapshotId: id,
				path,
			});
			return (entries ?? []).map(fileEntry);
		},
		async readSnapshotFile(ref, path) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			const { data } = await hosts.hub.call<{ data: string }>(hostId, "snapshot.read", { snapshotId: id, path });
			return fromBase64(data);
		},
		async deleteSnapshot(ref) {
			const { hostId, snapshotId: id } = onHostRef(ref);
			await hosts.hub.call(hostId, "snapshot.delete", { snapshotId: id });
		},
		async templateRuntimes(): Promise<TemplateRuntime[]> {
			return (await hosts.templates.runtimes()).map((runtime) => ({
				hostId: runtime.hostId,
				kernel: runtime.guestKernel ?? "unknown",
				firecracker: runtime.firecracker ?? "unknown",
				...(runtime.customImages === true ? { customImages: true } : {}),
			}));
		},
		async buildTemplate(spec): Promise<BuiltTemplate> {
			const built = await hosts.templates.build(spec.hostId, {
				snapshotId: spec.snapshotId,
				...hostTemplateBase(spec.baseImage, spec.baseDigest),
				...(spec.setup === undefined ? {} : { setup: spec.setup }),
				...(spec.image === undefined ? {} : { image: { ...spec.image } }),
				...(spec.copy === undefined ? {} : { copy: { ...spec.copy } }),
				env: { ...spec.env },
				vcpus: spec.shape.vcpus,
				memoryMiB: spec.shape.memoryMb,
				keyHash: spec.keyHash,
				owner: spec.accountId,
				...egressOf(spec.egress),
			});
			return {
				ref: `${spec.hostId}/${built.ref}`,
				hostId: spec.hostId,
				...(built.imageDigest === undefined ? {} : { imageDigest: built.imageDigest }),
				sizeBytes: built.sizeBytes,
				...(built.rootfsKey === undefined || spec.image === undefined ? {} : { rootfsKey: built.rootfsKey }),
				...madeOn(built),
			};
		},
		async deleteTemplateSnapshot(bytes) {
			// A host names a template snapshot's bytes by its ID, which its ref is too.
			const { hostId, snapshotId: id } =
				bytes.ref === undefined ? { hostId: bytes.hostId, snapshotId: bytes.snapshotId } : onHostRef(bytes.ref);
			await hosts.templates.delete(hostId, id);
		},
		async exposePort(sandboxId, port, { public: isPublic, subdomain, grantee, ifAbsent }) {
			const { tier } = await tierOf(sandboxId);
			if (options.ports === undefined || tier !== "microvm") {
				throw new KantelError("not_supported", "This control plane has no name for exposed ports");
			}
			return options.ports.expose(sandboxId, port, {
				public: isPublic,
				subdomain,
				...(grantee === undefined ? {} : { grantee }),
				...(ifAbsent === true ? { ifAbsent } : {}),
			});
		},
		async hidePort(sandboxId, port) {
			await options.ports?.hide(sandboxId, port);
		},
		async openSsh(sandboxId, { publicKey, ttlMinutes, grantee }) {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("not_supported", "An isolate has no SSH");
			const key = publicKey?.trim();
			if (key !== undefined && !PUBLIC_KEY.test(key))
				throw new KantelError("invalid", "publicKey is one OpenSSH public key");
			const env = { KANTEL_PUBLIC_KEY: key ?? "" };
			type Run = { exitCode: number; stdout: string; stderr: string };
			// An injected agent serves SSH itself, with its own host key, and needs neither a shell nor ssh-keygen: its
			// ssh-access step first. An image that ships its agent (and sshd) has no /.kantel, so the script runs.
			const injected = await call<Run>(sandboxId, "sandbox.exec", { argv: [INJECTED_AGENT, "ssh-access"], env }).catch(
				() => undefined,
			);
			const run =
				injected?.exitCode === 0
					? injected
					: await call<Run>(sandboxId, "sandbox.exec", { command: SSH_ACCESS_SCRIPT, env });
			if (run.exitCode !== 0)
				throw new KantelError("unavailable", `The sandbox could not let the key in: ${run.stderr}`);
			const [privateKey = "", fingerprint = ""] = run.stdout.split(`${FINGERPRINT_MARK}\n`);
			const url = await tunnel(sandboxId, SSH_PORT, ttlMinutes, grantee);
			const gateway = new URL(options.publicUrl);
			const port = Number(gateway.port || (gateway.protocol === "https:" ? 443 : 80));
			return {
				host: gateway.hostname,
				port,
				user: "user",
				// Any WebSocket client that pipes stdin and stdout as binary frames does; websocat is one.
				command: `ssh -o ProxyCommand='websocat --binary ${url}' user@${sandboxId}`,
				proxyUrl: url,
				...(key === undefined && privateKey.trim() !== "" ? { privateKey: `${privateKey.trim()}\n` } : {}),
				...(fingerprint.trim() === "" ? {} : { hostKeyFingerprint: fingerprint.trim() }),
			};
		},
		async openDesktop(sandboxId, { ttlMinutes, viewOnly, grantee }) {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("not_supported", "An isolate has no desktop");
			// Selkies' page (desktop.ts), whose stream goes through the gateway with the same ticket.
			const url = await desktopPage(sandboxId, ttlMinutes, viewOnly, grantee);
			return { url, embedUrl: url };
		},
		async openBrowser(sandboxId, { ttlMinutes, viewOnly, grantee }) {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("not_supported", "An isolate has no browser");
			// Chromium's browser-wide DevTools target, passed through the tunnel with its path. The same command says where
			// this machine's Chromium runs now (BROWSER_SURFACE_CHECK): the image's report is from one boot of it, and this
			// machine's display follows its own boot, its memory's and its setup.
			const version = await call<{ exitCode: number; stdout: string }>(sandboxId, "sandbox.exec", {
				command: `${BROWSER_SURFACE_CHECK}curl -fsS --max-time 5 http://127.0.0.1:9222/json/version`,
			});
			const ownDisplay = version.stdout.startsWith(BROWSER_SURFACE_MARK);
			let target: string | undefined;
			try {
				const json = ownDisplay ? version.stdout.slice(BROWSER_SURFACE_MARK.length) : version.stdout;
				const parsed = JSON.parse(json) as { webSocketDebuggerUrl?: unknown };
				if (typeof parsed.webSocketDebuggerUrl === "string") target = new URL(parsed.webSocketDebuggerUrl).pathname;
			} catch {
				target = undefined;
			}
			if (version.exitCode !== 0 || target === undefined || !target.startsWith("/devtools/browser/")) {
				throw new KantelError("unavailable", "The sandbox's browser isn't up yet");
			}
			const cdpUrl = `${await tunnel(sandboxId, BROWSER_PORT, ttlMinutes, grantee)}${target}`;
			// People watch and drive Chromium where it runs: on its own display, whose stream the guest starts for the first
			// viewer, or, in an image without one, on the desktop.
			if (ownDisplay) {
				const url = await desktopPage(sandboxId, ttlMinutes, viewOnly, grantee, BROWSER_STREAM_PORT);
				return { url, cdpUrl, surface: "browser" };
			}
			return { url: await desktopPage(sandboxId, ttlMinutes, viewOnly, grantee), cdpUrl, surface: "desktop" };
		},
		async commitStickyDisk(sandboxId, diskId, version) {
			const { hostId } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.stickyDisks)) {
				throw new KantelError("not_supported", "This sandbox's host has no sticky disks; upgrade kantel-host");
			}
			const result = await hosts.sandboxes.call<HostStickyCommitResult>(sandboxId, HostMethods.stickyCommit, {
				diskId,
				version,
			});
			return {
				hostId,
				sizeBytes: Number.isSafeInteger(result.sizeBytes) ? result.sizeBytes : 0,
				allocatedBytes: Number.isSafeInteger(result.allocatedBytes) ? result.allocatedBytes : 0,
				...(isMapDigest(result.mapDigest) ? { mapDigest: result.mapDigest } : {}),
			};
		},
		async deleteStickyDisk(diskId) {
			const left: string[] = [];
			const holding = (await hosts.list({ allocations: false })).filter(
				(host) => host.state !== "revoked" && host.features.includes(HOST_FEATURES.stickyDisks),
			);
			await Promise.all(
				holding.map(async (host) => {
					// Away: it keeps its copy until it deletes it itself (it keeps two), or is asked again once it is back.
					if (host.state === "unreachable") return void left.push(host.id);
					try {
						await hosts.stickyDelete(host.id, diskId);
					} catch (error) {
						left.push(host.id);
						warn(`[hosts] sticky disk ${diskId} not deleted from ${host.id}: ${String(error)}`);
					}
				}),
			);
			return left;
		},
		async stickyHoldings() {
			return (await hosts.stickyReports()).map((report) => ({
				hostId: report.hostId,
				reportedAt: report.at,
				...(report.stickyDisks === undefined
					? {}
					: {
							disks: report.stickyDisks.map((holding) => {
								const mapDigests = Object.fromEntries(
									holding.versions.flatMap((held) =>
										held.mapDigest === undefined ? [] : [[held.version, held.mapDigest] as const],
									),
								);
								return {
									diskId: holding.diskId,
									versions: holding.versions.map((held) => held.version),
									...(Object.keys(mapDigests).length === 0 ? {} : { mapDigests }),
								};
							}),
						}),
			}));
		},
		async revokeHost(hostId) {
			await hosts.revoke(hostId).catch((error: unknown) => {
				if (!(error instanceof KantelError && error.code === "not_found")) throw error;
			});
		},
		async updateHostAgent(hostId) {
			return hosts.updateAgent(hostId);
		},
		async fetchDisk(hostId, fetch) {
			const features = await featuresOf(hostId);
			if (!features.includes(HOST_FEATURES.diskSync)) {
				throw new KantelError(
					"not_supported",
					"This host doesn't fetch disk versions from its peers; upgrade kantel-host, and turn on sync in its pool",
				);
			}
			if (fetch.kind === "snapshot" && !features.includes(HOST_FEATURES.snapshotSync)) {
				throw new KantelError("not_supported", "This host doesn't fetch snapshots from its peers; upgrade kantel-host");
			}
			await hosts.diskFetch(hostId, {
				kind: fetch.kind,
				objectId: fetch.objectId,
				version: fetch.version,
				...(fetch.mapDigest === undefined ? {} : { mapDigest: fetch.mapDigest }),
				holders: fetch.holders,
				...(fetch.grant === undefined ? {} : { grant: fetch.grant }),
			});
		},
		async checkHostUpdates() {
			return hosts.checkForUpdates();
		},
		async hostHolds(hostId) {
			return hosts.holds(hostId);
		},
		async updatePool(poolId) {
			await hosts.poolChanged(poolId);
		},
		async grantKeysChanged() {
			await hosts.grantKeysChanged();
		},
		async updateHost(hostId, change) {
			await hosts.update(hostId, change).catch((error: unknown) => {
				if (!(error instanceof KantelError && error.code === "not_found")) throw error;
			});
		},
		async usage(sandboxId) {
			const { tier } = await tierOf(sandboxId);
			if (tier !== "microvm") throw new KantelError("not_supported", "An isolate reports no usage");
			const { stdout } = await call<{ stdout: string }>(sandboxId, "sandbox.exec", {
				command: "cat /proc/loadavg; nproc; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
			});
			const lines = stdout.trim().split("\n");
			const load = Number(lines[0]?.split(" ")[0] ?? 0);
			const cpus = Math.max(1, Number(lines[1] ?? 1));
			const kb = (name: string) => Number(/(\d+)/.exec(lines.find((line) => line.startsWith(name)) ?? "")?.[1] ?? 0);
			return {
				cpu: Math.min(1, Math.max(0, load / cpus)),
				memoryBytes: Math.max(0, kb("MemTotal") - kb("MemAvailable")) * 1024,
			};
		},
	};
}
