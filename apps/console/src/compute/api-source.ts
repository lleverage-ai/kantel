// The compute console's source over Kantel's public compute API (`@kantel/api`'s generated SDK, `/v1/whoami`,
// `/v1/sandboxes` and the rest), for when the console talks to a real compute plane rather than `@kantel/ui`'s
// fixtures. Same-origin under /v1, like the Environments page: behind Cloudflare Access the browser's cookie signs each
// call in; signed in another way, `headers` adds the bearer.
//
// A gateway that doesn't serve the routes (an older one, or one built without compute) answers 404 to the first call,
// and `apiCompute` throws. The UI's records are shaped for its pages, not the API, so each source maps the API's records
// field by field. Where the UI has a field the API lacks, a neutral value stands in, with a comment saying so; where
// the UI asks for something no route does, the call rejects with a sentence saying Kantel's API can't do it yet.
// Timestamps need no conversion: both sides use epoch milliseconds, except the base image fields (a sandbox's and a
// saved snapshot's `base`, and the admin images overview), whose times are ISO strings and are parsed here. The
// account goes in the query of a read and in the body of a write, as the contract's `account` field says.

import {
	type BucketSource as ApiBucketSource,
	type Bundle as ApiBundle,
	type MountSource as ApiMountSource,
	type SandboxMount as ApiSandboxMount,
	type SandboxProcess as ApiSandboxProcess,
	type SandboxShapes as ApiSandboxShapes,
	type StickyDisk as ApiStickyDisk,
	type Template as ApiTemplate,
	type TemplateSnapshot as ApiTemplateSnapshot,
	type TemplateSpec as ApiTemplateSpec,
	type Caller,
	type Command,
	type CommandOutput,
	type CommandStatus,
	createKantelClient,
	type ExposedPort,
	type FileEntry,
	type GithubRunnerJob,
	type GithubRunners,
	type Host,
	KantelApiError,
	type KantelClientOptions,
	type Pool,
	type Sandbox,
	type SandboxSizeName,
	type SandboxState,
	type Snapshot,
} from "@kantel/api/sdk";
import {
	type CommandEnd,
	type CommandOutputPart,
	type ComputeSource,
	cliLoginCommand,
	DEFAULT_SANDBOX_SHAPES,
	type EnvironmentRef,
	type FilePart,
	type FileRange,
	FilesRefusedError,
	FileTooLargeError,
	type HostChoice,
	type HostingMode,
	type RunnersSource,
	type SandboxesSource,
	type SnapshotsSource,
	sshWithoutCliCommand,
	type TemplatesSource,
	type SandboxImage as UiSandboxImage,
	type SandboxProcess as UiSandboxProcess,
	type SandboxShapes as UiSandboxShapes,
	type Template as UiTemplate,
	type TemplateSnapshot as UiTemplateSnapshot,
	type TemplateSpec as UiTemplateSpec,
} from "@kantel/ui";
import { withCreateKeys } from "./create-keys.ts";
import { liveSandboxes } from "./live-sandboxes.ts";
import { liveUsage, withUsage } from "./live-usage.ts";
import { accountsSource } from "./source/accounts.ts";
import { devicesSource } from "./source/devices.ts";
import { egressSource } from "./source/egress.ts";
import { environmentsSource, grantInput, grantOf, sandboxEnvironmentsOf, uiMethods } from "./source/environments.ts";
import { hostsSource, ownHostsSource, poolOf, UI_HOST_STATES, type UiPool } from "./source/hosts.ts";
import { baseFieldOf, imagesSource } from "./source/images.ts";
import { keysSource, personalTokensSource } from "./source/keys.ts";
import { proxySource } from "./source/proxy.ts";
import {
	actorName,
	after,
	allPages,
	type Context,
	firstPages,
	historyPage,
	isCode,
	LIST_PAGE,
	type UiSandbox,
	unlessRefused,
} from "./source/shared.ts";
import { telemetrySource } from "./source/telemetry.ts";
import { webhooksSource } from "./source/webhooks.ts";

export { KantelApiError };

type UiSandboxSize = UiSandbox["size"];
type UiSandboxState = UiSandbox["state"];
type UiSandboxMove = NonNullable<UiSandbox["move"]>;
type UiMoveTarget = Awaited<ReturnType<NonNullable<SandboxesSource["moveTargets"]>>>[number];
type UiCommand = Awaited<ReturnType<SandboxesSource["history"]>>["items"][number];
type UiPort = Awaited<ReturnType<NonNullable<SandboxesSource["ports"]>>>[number];
type UiSandboxSnapshot = Awaited<ReturnType<SnapshotsSource["history"]>>["items"][number];
type UiSnapshotReason = UiSandboxSnapshot["reason"];
type UiSavedSnapshot = Awaited<ReturnType<SnapshotsSource["saved"]>>[number];
type UiSnapshotEntry = Awaited<ReturnType<SnapshotsSource["list"]>>["entries"][number];
type UiMounts = NonNullable<ComputeSource["mounts"]>;
type UiBundle = Awaited<ReturnType<UiMounts["bundles"]>>[number];
type UiBucketSource = Awaited<ReturnType<UiMounts["bucketSources"]>>[number];
type UiSandboxMount = NonNullable<UiSandbox["mounts"]>[number];

export interface ComputeApiOptions {
	/** Default `/v1`, on this origin. */
	readonly baseUrl?: string;
	/** Credentials for every call, such as `Authorization`; none behind Access. */
	readonly headers?: KantelClientOptions["headers"];
	readonly fetch?: typeof fetch;
	/** Cancels the initial `/v1/whoami` (and any fallback probes) when a speculative boot is discarded. */
	readonly signal?: AbortSignal;
	/** A 401 from any call: the sign-in has ended. */
	readonly onUnauthenticated?: () => void;
	/** Default `self-hosted`. */
	readonly hosting?: HostingMode;
}

/** How many sandboxes are asked for their names at once: what a browser sends one server side by side. */
const NAMES_AT_ONCE = 6;

const UI_SIZES: Readonly<Record<SandboxSizeName, UiSandboxSize>> = {
	small: "small",
	default: "medium",
	large: "large",
	xlarge: "xlarge",
};

const UI_STATES: Readonly<Record<SandboxState, UiSandboxState>> = {
	starting: "starting",
	running: "running",
	stopping: "stopping",
	stopped: "stopped",
	paused: "paused",
	moving: "moving",
	error: "error",
	lost: "lost",
	// The UI has no deleting or deleted: one being erased is on its way out, and a deleted one is gone.
	deleting: "stopping",
	deleted: "stopped",
};

/** Kantel's reason, a clause ("its host stayed disconnected"), as a sentence of its own. */
const asSentence = (reason: string): string =>
	`${reason.charAt(0).toUpperCase()}${reason.slice(1)}${/[.!?]$/.test(reason) ? "" : "."}`;

/** A sandbox's environments' IDs, in order: `environmentIds`, or the one `environmentId` of a gateway from before. */
const environmentIdsOf = (sandbox: Sandbox): readonly string[] =>
	sandbox.environmentIds ?? (sandbox.environmentId === undefined ? [] : [sandbox.environmentId]);

/**
 * A sandbox's environments, in order, each by its name where the console knows it and by its ID where it doesn't (a
 * caller that can't list the account's environments).
 */
function environmentRefsOf(sandbox: Sandbox, context: Context): { readonly environments?: readonly EnvironmentRef[] } {
	const ids = environmentIdsOf(sandbox);
	if (ids.length === 0) return {};
	return { environments: ids.map((id) => ({ id, name: context.environmentNames.get(id) ?? id })) };
}

/**
 * Reads the names of the environments and bucket sources these sandboxes name, where the console hasn't. They are only
 * shown: a caller that can't list them (a key without `account:read`) still gets its sandboxes, with their IDs. Each is
 * asked about once, so one that has gone, or can't be listed, doesn't have them read again with every sandbox read.
 * `waiting` is called before any are read, to show the sandboxes meanwhile.
 */
async function learnNames(
	context: Context,
	accountId: string,
	sandboxes: readonly Sandbox[],
	waiting?: () => void,
): Promise<void> {
	const { api, environmentNames, bucketSources, unnamed } = context;
	const learn = async (ids: readonly string[], known: ReadonlyMap<string, unknown>, read: () => Promise<void>) => {
		const unknown = ids.filter((id) => !known.has(id) && !unnamed.has(id));
		if (unknown.length === 0) return;
		waiting?.();
		try {
			await read();
		} catch (caught) {
			// One that failed for now is asked again with the next read.
			if (!isCode(caught, "forbidden")) return;
		}
		for (const id of unknown) if (!known.has(id)) unnamed.add(id);
	};
	await Promise.all([
		learn(sandboxes.flatMap(environmentIdsOf), environmentNames, async () => {
			for (const { id, name } of (await api.listEnvironments({ account: accountId })).items)
				environmentNames.set(id, name);
		}),
		learn(
			sandboxes
				.flatMap((sandbox) => sandbox.mounts ?? [])
				.flatMap(({ source }) => (source.kind === "bundle" ? [] : [source.bucketSourceId])),
			bucketSources,
			async () => {
				for (const { id, name, bucket } of (await api.listBucketSources({ account: accountId })).items) {
					bucketSources.set(id, { name, bucket });
				}
			},
		),
	]);
}

/** What a mount's files come from; a bucket source's name and bucket where the console has read them. */
function mountSourceOf(source: ApiMountSource, context: Context): UiSandboxMount["source"] {
	if (source.kind === "bundle") return { kind: "bundle", digest: source.digest };
	const known = context.bucketSources.get(source.bucketSourceId);
	if (source.kind === "manifest") {
		return {
			kind: "manifest",
			bucketSourceId: source.bucketSourceId,
			manifestKey: source.manifestKey,
			...(known === undefined ? {} : { bucketSourceName: known.name, bucket: known.bucket }),
		};
	}
	return {
		kind: "bucket",
		bucketSourceId: source.bucketSourceId,
		prefix: source.prefix,
		...(source.refreshTtlSeconds === undefined ? {} : { refreshTtlSeconds: source.refreshTtlSeconds }),
		...(known === undefined ? {} : { bucketSourceName: known.name, bucket: known.bucket }),
	};
}

function mountOf(mount: ApiSandboxMount, context: Context): UiSandboxMount {
	return {
		path: mount.path,
		source: mountSourceOf(mount.source, context),
		status: mount.status,
		...(mount.error === undefined ? {} : { error: mount.error }),
	};
}

/** A sandbox's read-only mounts (experimental); none where it has none, or the deployment has mounts off. */
function mountsOf(sandbox: Sandbox, context: Context): { readonly mounts?: readonly UiSandboxMount[] } {
	if (sandbox.mounts === undefined || sandbox.mounts.length === 0) return {};
	return { mounts: sandbox.mounts.map((mount) => mountOf(mount, context)) };
}

/**
 * What New sandbox's sliders may choose, as the API says. With no host for microVMs, the sample's microVM ranges stand
 * in, marked unavailable, so the page offers no microVM; the API's rates are a currency's units an hour, the page's
 * US cents.
 */
export function shapesOf(shapes: ApiSandboxShapes): UiSandboxShapes {
	const microvm = shapes.microvm;
	return {
		isolate: { memoryMb: { ...shapes.isolate.memoryMb } },
		microvm:
			microvm === undefined
				? { ...DEFAULT_SANDBOX_SHAPES.microvm, available: false }
				: {
						vcpus: { ...microvm.vcpus },
						memoryMb: { ...microvm.memoryMb },
						memoryMbPerVcpu: { ...microvm.memoryMbPerVcpu },
						// Absent where no host takes a disk off its presets: then no disk may be chosen.
						...(microvm.diskGb === undefined ? {} : { diskGb: { ...microvm.diskGb } }),
						presets: microvm.presets.map((preset) => ({ ...preset })),
						// Older hosts only: then just the presets may be chosen.
						custom: microvm.custom,
					},
		...(shapes.rates === undefined
			? {}
			: {
					rates: {
						microvmCentsPerVcpuHour: shapes.rates.microvmPerVcpuHour * 100,
						microvmCentsPerGbHour: shapes.rates.microvmPerGbHour * 100,
						isolateCentsPerGbHour: shapes.rates.isolatePerGbHour * 100,
					},
				}),
	};
}

/** What the guest agent found in a microVM's image, where it has said (a newer host and agent). */
function imageOf(sandbox: Sandbox): { image?: UiSandboxImage } {
	const guest = sandbox.capabilities.guest;
	if (guest === undefined) return {};
	const feature = (found: { available: boolean; detail?: string; reason?: string }) => ({
		available: found.available,
		...(found.detail === undefined ? {} : { detail: found.detail }),
		...(found.reason === undefined ? {} : { reason: found.reason }),
	});
	return {
		image: {
			os: guest.os.name,
			osId: guest.os.id,
			arch: guest.arch,
			libc: guest.libc,
			...(guest.shell === undefined ? {} : { shell: guest.shell }),
			init: guest.init,
			injected: guest.agent.injected,
			agentVersion: guest.agent.version,
			desktop: feature(guest.desktop),
			browser: feature(guest.browser),
			docker: feature(guest.docker),
			// The sandbox's own `kvm` is the host's nesting and the image's /dev/kvm together.
			kvm: sandbox.capabilities.kvm && guest.docker.kvm,
		},
	};
}

/** A moving sandbox's `move`, its target named where the console has read that host. */
function moveOf(sandbox: Sandbox, context: Context): { readonly move?: UiSandboxMove } {
	if (sandbox.hostId !== undefined && sandbox.hostName !== undefined) {
		context.hostNames.set(sandbox.hostId, sandbox.hostName);
	}
	const { move } = sandbox;
	if (sandbox.state !== "moving" || move === undefined) return {};
	const hostName = move.hostId === undefined ? undefined : context.hostNames.get(move.hostId);
	return {
		move: {
			// Phases a later Kantel adds (a running sandbox's) pass through: the UI words any it doesn't know.
			phase: move.phase,
			...(move.hostId === undefined ? {} : { hostId: move.hostId }),
			...(hostName === undefined ? {} : { hostName }),
			keepMemory: move.keepMemory,
			...(move.restartReason === undefined ? {} : { restartReason: move.restartReason }),
			startedAt: move.startedAt,
		},
	};
}

function sandboxOf(sandbox: Sandbox, context: Context): UiSandbox {
	return {
		id: sandbox.id,
		name: sandbox.name,
		hostname: `${sandbox.subdomain}.${context.domain()}`,
		accountId: sandbox.accountId,
		kind: sandbox.type,
		// Isolates and shapes no size names have none: nothing stands in, since the page shows only the figures below.
		...(sandbox.size === undefined ? {} : { size: UI_SIZES[sandbox.size] }),
		// What it asked for, so one that is starting (a custom shape, or a fork) shows that rather than nothing.
		...(sandbox.shape === undefined
			? {}
			: { shape: { vcpus: sandbox.shape.vcpus, memoryGb: sandbox.shape.memoryMb / 1024 } }),
		// What the host gave it, which the backend decides: the page shows this first.
		...(sandbox.resources === undefined
			? {}
			: {
					resources: {
						vcpus: sandbox.resources.vcpus,
						// Unrounded: an isolate's 384 MB is 0.375 GB, which the page shows as MB.
						memoryGb: sandbox.resources.memoryMb / 1024,
						diskGb: sandbox.resources.diskGb,
					},
				}),
		state: UI_STATES[sandbox.state],
		...(sandbox.state === "deleted" ? { deleted: true } : {}),
		createdAt: sandbox.createdAt,
		createdBy: actorName(sandbox.createdBy),
		creator: { kind: sandbox.createdBy.kind, id: sandbox.createdBy.id },
		...(sandbox.stopsAt === undefined ? {} : { stopsAt: sandbox.stopsAt }),
		autoStopMinutes: sandbox.autoStopMinutes,
		...(sandbox.idleStopMinutes === undefined || sandbox.idleStopMinutes === null
			? {}
			: { idleStopMinutes: sandbox.idleStopMinutes }),
		...(sandbox.idleStopsAt === undefined ? {} : { idleStopsAt: sandbox.idleStopsAt }),
		...((sandbox.state === "stopped" || sandbox.state === "paused") && sandbox.reason !== undefined
			? { stopReason: sandbox.reason }
			: {}),
		...(sandbox.latestSnapshotId === undefined
			? {}
			: {
					snapshot: {
						id: sandbox.latestSnapshotId,
						// When the snapshot itself was taken, not a guess from its starts and stops (a running sandbox's can be new).
						...(sandbox.latestSnapshotAt === undefined ? {} : { takenAt: sandbox.latestSnapshotAt }),
					},
				}),
		// Hosted only: the API's cost is in its currency's units, the UI's in cents.
		...(context.hosting === "hosted" ? { costCents: Math.round(sandbox.cost.total * 100) } : {}),
		usage: sandbox.usage.recentCpu,
		...(sandbox.hostId === undefined ? {} : { hostId: sandbox.hostId }),
		...(sandbox.hostName === undefined ? {} : { hostName: sandbox.hostName }),
		...(sandbox.poolId === undefined ? {} : { poolId: sandbox.poolId }),
		...(Object.keys(sandbox.labels).length === 0 ? {} : { labels: sandbox.labels }),
		...moveOf(sandbox, context),
		...(sandbox.state === "error" && sandbox.reason !== undefined ? { error: sandbox.reason } : {}),
		...(sandbox.state === "lost" && sandbox.reason !== undefined ? { error: asSentence(sandbox.reason) } : {}),
		// Running, but its guest agent doesn't answer: why, for the page's notice and its Recover.
		...(sandbox.state === "running" && sandbox.health === "unresponsive"
			? { unresponsive: sandbox.reason ?? "Its guest agent isn't answering. Recover it: a restart that keeps its disk" }
			: {}),
		...(sandbox.usage.memory?.oomKills === undefined ? {} : { oomKills: sandbox.usage.memory.oomKills }),
		shared: sandbox.visibility === "organisation",
		...(sandbox.source?.sandboxId === undefined ? {} : { forkedFrom: sandbox.source.sandboxId }),
		...environmentRefsOf(sandbox, context),
		...(sandbox.grants.length === 0 ? {} : { grants: sandbox.grants.map(grantOf) }),
		// What its machine is and how it is reached: nothing of a lost one, whose machine is gone for certain.
		...(sandbox.state === "lost"
			? {}
			: {
					// Its host isn't connected: its state is only the last known, and nothing reaches its machine.
					...(sandbox.hostReachable === false ? { hostUnreachable: true } : {}),
					...(sandbox.capabilities.pause ? { pausable: true } : {}),
					...baseFieldOf(sandbox),
					...mountsOf(sandbox, context),
					...imageOf(sandbox),
				}),
		...(sandbox.template === undefined
			? {}
			: {
					template: {
						id: sandbox.template.id,
						name: sandbox.template.name,
						version: sandbox.template.version,
						start: sandbox.template.start,
					},
				}),
	};
}

const endOf = (command: CommandStatus): CommandEnd => ({
	state: command.state,
	...(command.durationMs === undefined ? {} : { durationMs: command.durationMs }),
	...(command.exitCode === undefined ? {} : { exitCode: command.exitCode }),
});

function commandOf(command: Command): UiCommand {
	return {
		id: command.id,
		command: command.command,
		startedAt: command.startedAt,
		...endOf(command),
		by: command.createdBy === undefined ? "" : actorName(command.createdBy),
		stdout: command.stdout,
		stderr: command.stderr,
		outputCut: command.outputCut === true,
	};
}

const outputPartOf = (part: CommandOutput): CommandOutputPart => ({
	bytes: contentBytes(part),
	offset: part.offset,
	size: part.size,
	truncated: part.truncated,
});

function portOf(port: ExposedPort): UiPort {
	return { port: port.port, url: port.url, public: port.public, createdAt: port.createdAt };
}

function sandboxesSource(context: Context): SandboxesSource {
	const { api } = context;
	const view = (sandbox: Sandbox) => sandboxOf(sandbox, context);
	return {
		watch: (accountId, changed) => context.live.watch(accountId, changed),
		following: (accountId) => context.live.following(accountId),
		list: async (accountId, show, signal) => {
			// Each page is shown as it comes, and its names are asked for while the next is read: only where some were is the
			// list mapped again, once they are known.
			const shown: UiSandbox[] = [];
			const showSoFar = () => show?.([...shown]);
			let asked = false;
			let names = Promise.resolve();
			const sandboxes = await allPages(
				(cursor) =>
					api.listSandboxes(
						{ account: accountId, all: true, limit: LIST_PAGE, ...after(cursor) },
						signal === undefined ? {} : { signal },
					),
				(page, more) => {
					shown.push(...page.map(view));
					if (more) showSoFar();
					const waiting = () => {
						asked = true;
						if (!more) showSoFar();
					};
					names = names.then(() => learnNames(context, accountId, page, waiting));
				},
			);
			await names;
			return asked ? sandboxes.map(view) : shown;
		},
		shapes: async (accountId, hostId, poolId) =>
			shapesOf(
				await api.getSandboxShapes({
					account: accountId,
					...(hostId === undefined ? {} : { host: hostId }),
					...(poolId === undefined ? {} : { pool: poolId }),
				}),
			),
		hosts: (accountId) => hostChoices(context, accountId),
		pools: (accountId) => sandboxPools(context, accountId),
		create: async (input) => {
			const made = await api.createSandbox({
				account: input.accountId,
				type: input.kind,
				// An isolate asks for memory alone: it shares its account's VM's CPU. A microVM asks for a disk only where one
				// was chosen, and never from a snapshot, which keeps its own.
				...(input.shape === undefined
					? {}
					: {
							resources:
								input.kind === "isolate"
									? { memoryMb: input.shape.memoryMb }
									: {
											vcpus: input.shape.vcpus,
											memoryMb: input.shape.memoryMb,
											...(input.shape.diskGb === undefined || input.fromSnapshot !== undefined
												? {}
												: { diskGb: input.shape.diskGb }),
										},
						}),
				...(input.name === undefined || input.name === "" ? {} : { name: input.name }),
				...(input.fromSnapshot === undefined ? {} : { from: input.fromSnapshot }),
				// The API takes an environment's ID or its name; the UI picks by ID. One goes as `environment`, which every
				// gateway takes; several as `environments`, in order.
				...(input.environmentIds === undefined || input.environmentIds.length === 0
					? {}
					: input.environmentIds.length === 1
						? { environment: input.environmentIds[0] }
						: { environments: [...input.environmentIds] }),
				// The API takes a template's ID or its name; the UI picks by ID.
				...(input.templateId === undefined || input.templateId === "" ? {} : { template: input.templateId }),
				// The UI's absent auto-stop is always on, the API's `null`.
				autoStopMinutes: input.autoStopMinutes ?? null,
				...(input.idleStopMinutes === undefined ? {} : { idleStopMinutes: input.idleStopMinutes }),
				...(input.hostId === undefined ? {} : { host: input.hostId }),
				...(input.poolId === undefined ? {} : { pool: input.poolId }),
			});
			// Its names come with the next read of it.
			void learnNames(context, made.accountId, [made]);
			return view(made);
		},
		stop: async (id) => view(await api.stopSandbox(id, {})),
		pause: async (id) => view(await api.stopSandbox(id, { keepMemory: true })),
		resume: async (id) => view(await api.resumeSandbox(id, {})),
		fork: async (id) => {
			const [fork] = (await api.forkSandbox(id, {})).items;
			if (fork === undefined) throw new Error("Kantel made no fork of that sandbox.");
			return view(fork);
		},
		recover: async (id) => view(await api.recoverSandbox(id)),
		// Answers once the microVM runs with the isolate's files; a failure leaves the isolate as it was.
		upgrade: async (id) => view(await api.upgradeSandbox(id, { wait: true })),
		moveTargets: (sandbox) => moveTargets(context, sandbox),
		// Answers once it runs on its new host, so a failure comes back with its reason; it is `moving` meanwhile, which
		// the live feed says, and the pages read it again while it is.
		move: async (id, choice) =>
			view(await api.moveSandbox(id, { hostId: choice.hostId, keepMemory: choice.keepMemory, wait: true })),
		restartOnLatest: async (id) => view(await api.restartSandboxOnLatest(id)),
		remove: async (id) => {
			await api.deleteSandbox(id);
		},
		// microVMs only. The browser is driven where it runs, on the desktop, so its page is a desktop page too, and while
		// Chromium is still starting, which the API refuses as `unavailable`, the desktop's stands in. One the gateway
		// refuses (`not_supported`: a deployment that doesn't serve this sandbox's screens) is said so.
		screen: async (id, view) => {
			const browser = () =>
				api.openBrowser(id).catch((error: unknown) => {
					if (isCode(error, "unavailable")) return api.openDesktop(id);
					throw error;
				});
			try {
				if (view === "browser") return { url: (await browser()).url };
				return { url: (await api.openDesktop(id, view === "watch" ? { viewOnly: true } : {})).embedUrl };
			} catch (error) {
				if (isCode(error, "not_supported")) return { unavailable: SCREENS_NOT_SERVED };
				throw error;
			}
		},
		// The CLI signs in to the gateway that serves this page, under /v1 on its origin.
		...(globalThis.location?.origin === undefined ? {} : { cliLogin: cliLoginCommand(globalThis.location.origin) }),
		sshKey: async (id, publicKey) => {
			const grant = await api.openSsh(id, publicKey === undefined ? {} : { publicKey });
			context.learnHost(grant.host);
			const target = { sandboxId: id, user: grant.user, host: grant.host, port: grant.port };
			const routed = grant.proxyUrl === undefined ? target : { ...target, proxyUrl: grant.proxyUrl };
			const privateKey = grant.privateKey?.trim();
			const shown = {
				...(grant.hostKeyFingerprint === undefined ? {} : { hostKeyFingerprint: grant.hostKeyFingerprint }),
				expiresAt: grant.expiresAt,
			};
			if (privateKey === undefined || privateKey === "") return { command: sshWithoutCliCommand(routed), ...shown };
			// The key Kantel made downloads under the sandbox's name, where a browser saves it by default.
			const keyFile = { name: `kantel-${id}`, path: `~/Downloads/kantel-${id}` };
			return {
				command: sshWithoutCliCommand(routed, keyFile.path),
				privateKey: `${privateKey}\n`,
				keyFile,
				...shown,
			};
		},
		history: (id, newer) =>
			historyPage(
				(cursor) =>
					api.listCommands(id, {
						...after(cursor),
						...(newer === undefined ? {} : { since: newer.since, also: newer.also.join(",") }),
					}),
				commandOf,
			),
		// A list defaults to the person's own account, so it names the sandbox's.
		events: (id, accountId) =>
			historyPage(
				(cursor) => api.listEvents({ account: accountId, sandboxId: id, ...after(cursor) }),
				({ id, type, createdAt, data: { reason } }) => ({
					id,
					type,
					at: createdAt,
					...(reason === undefined ? {} : { reason }),
				}),
			),
		commandOutput: {
			read: async (id, commandId, stream, range, signal) =>
				outputPartOf(await api.readCommandOutput(id, commandId, { stream, encoding: "base64", ...range }, { signal })),
			follow: async (id, commandId, from, signal) => {
				const { command, stdout, stderr } = await api.followCommand(
					id,
					commandId,
					{ stdoutOffset: from.stdout, stderrOffset: from.stderr },
					{ signal },
				);
				return {
					end: endOf(command),
					...(stdout === undefined ? {} : { stdout: outputPartOf(stdout) }),
					...(stderr === undefined ? {} : { stderr: outputPartOf(stderr) }),
				};
			},
		},
		environments: {
			list: async (sandboxId) => sandboxEnvironmentsOf(await api.listSandboxEnvironments(sandboxId), context),
			attach: async (sandboxId, environmentId, position) =>
				sandboxEnvironmentsOf(
					await api.attachSandboxEnvironment(sandboxId, {
						environment: environmentId,
						...(position === undefined ? {} : { position }),
					}),
					context,
				),
			detach: async (sandboxId, environmentId) =>
				sandboxEnvironmentsOf(await api.detachSandboxEnvironment(sandboxId, environmentId), context),
		},
		get: async (id) => {
			const sandbox = await api.getSandbox(id);
			await learnNames(context, sandbox.accountId, [sandbox]);
			return view(sandbox);
		},
		// The API's `null` is always on.
		setAutoStop: async (id, minutes) => view(await api.updateSandbox(id, { autoStopMinutes: minutes ?? null })),
		setIdleStop: async (id, minutes) => view(await api.updateSandbox(id, { idleStopMinutes: minutes ?? null })),
		// A microVM's busiest processes, which its guest agent reads when asked.
		processes: async (id) => {
			try {
				return (await api.listSandboxProcesses(id)).items.map(processOf);
			} catch (error) {
				if (unlistedProcesses(error)) return undefined;
				throw error;
			}
		},
		rename: async (id, name) => view(await api.updateSandbox(id, { name })),
		ports: async (id) => (await api.listPorts(id)).items.map(portOf),
		exposePort: async (id, port, isPublic) => portOf(await api.exposePort(id, { port, public: isPublic })),
		hidePort: (id, port) => api.hidePort(id, String(port)),
		// Read on demand, a folder or a part of a file at a time, and kept nowhere: not here, nor by the gateway. The
		// gateway's API reads them from the host.
		files: {
			list: (id, path) =>
				refusing(async () => {
					const { items, more } = await firstPages((cursor) =>
						api.listFiles(id, { path: absolute(path), ...after(cursor) }),
					);
					return { entries: items.map(entryOf).sort(foldersFirst), more };
				}),
			read: (id, path, range) => refusing(() => readSandboxFile(context, id, path, range)),
		},
	};
}

/** A process as the API answers it. */
const processOf = (process: ApiSandboxProcess): UiSandboxProcess => ({
	pid: process.pid,
	command: process.command,
	cpuPercent: process.cpuPercent,
	memoryBytes: process.memoryBytes,
});

/**
 * Whether a read of a sandbox's processes says they can't be listed, rather than failing: its host, guest agent or tier
 * can't (`not_supported`), or the gateway is from before the route (404). The dialog then says its host can't list
 * them yet.
 */
export const unlistedProcesses = (error: unknown): boolean =>
	error instanceof KantelApiError && (error.code === "not_supported" || error.status === 404);

/** A part of a running sandbox's file, through the API. */
async function readSandboxFile(context: Context, id: string, path: string, range: FileRange): Promise<FilePart> {
	// Base64, so a binary's first bytes come back as they are and the UI decides what it can show.
	const file = await context.api.readFile(id, {
		path: absolute(path),
		encoding: "base64",
		offset: range.offset,
		length: Math.min(range.length, MAX_READ_BYTES),
	});
	return { bytes: contentBytes(file), size: file.size };
}

/**
 * A read whose refusal (a path outside what the sandbox has, such as anything but an isolate's /workspace, or one that
 * isn't there) is the UI's refusal, which it shows as a line and never offers to try again. Anything else (the host
 * unreachable) is as it was, for Try again.
 */
async function refusing<T>(read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (error) {
		if (refusedPath(error)) throw new FilesRefusedError(error.message);
		throw error;
	}
}

/** The API's codes for a path a sandbox won't read: `invalid` outside it, `not_found` absent. */
const refusedPath = (error: unknown): error is KantelApiError =>
	error instanceof KantelApiError && (error.code === "invalid" || error.code === "not_found");

/** Desktop and Browser where the gateway refuses them: this deployment doesn't serve the sandbox's screens yet. */
export const SCREENS_NOT_SERVED = "Not available here yet";

/** The API reads at most this much of a file at a time. */
const MAX_READ_BYTES = 1024 * 1024;

/** Standard base64 (the API's `content`) as bytes. */
function fromBase64(text: string): Uint8Array {
	const binary = atob(text);
	const out = new Uint8Array(binary.length);
	for (let at = 0; at < binary.length; at++) out[at] = binary.charCodeAt(at);
	return out;
}

/** A file's content as the API answered it, as bytes. */
function contentBytes(file: { readonly encoding: "utf8" | "base64"; readonly content: string }): Uint8Array {
	return file.encoding === "base64" ? fromBase64(file.content) : new TextEncoder().encode(file.content);
}

// ---------------------------------------------------------------------------------------------------------------------
// Snapshots

/** Why a snapshot was taken: the API's manual and save triggers aren't the UI's, and it has no fork trigger. */
function reasonOf(trigger: Snapshot["trigger"]): UiSnapshotReason {
	return trigger === "stop" ? "stop" : "periodic";
}

function sandboxSnapshotOf(snapshot: Snapshot, sandboxId: string): UiSandboxSnapshot {
	return {
		id: snapshot.id,
		sandboxId: snapshot.sandboxId ?? sandboxId,
		takenAt: snapshot.createdAt,
		reason: reasonOf(snapshot.trigger),
		// The API leaves the size out while it is unknown.
		sizeBytes: snapshot.sizeBytes ?? 0,
		// An automatic snapshot always has an expiry; without one, it shows as due now.
		expiresAt: snapshot.expiresAt ?? snapshot.createdAt,
	};
}

function savedSnapshotOf(snapshot: Snapshot, sandboxName: string): UiSavedSnapshot {
	return {
		id: snapshot.id,
		// A saved snapshot always has a name; the ID stands in otherwise.
		name: snapshot.name ?? snapshot.id,
		accountId: snapshot.accountId,
		...(snapshot.sandboxId === undefined ? {} : { sandboxId: snapshot.sandboxId }),
		sandboxName,
		kind: snapshot.sandboxType,
		...(snapshot.description === undefined ? {} : { description: snapshot.description }),
		...(snapshot.labels === undefined ? {} : { labels: snapshot.labels }),
		createdAt: snapshot.createdAt,
		// One saved before the API kept who saved it doesn't say.
		...(snapshot.createdBy === undefined ? {} : { createdBy: actorName(snapshot.createdBy) }),
		// The API leaves the size out while it is unknown.
		sizeBytes: snapshot.sizeBytes ?? 0,
		// The sandboxes made from it; a gateway from before it counted them doesn't say.
		uses: snapshot.uses ?? 0,
		...baseFieldOf(snapshot),
		memory: snapshot.memory,
		...(snapshot.resources === undefined
			? {}
			: { machine: { vcpus: snapshot.resources.vcpus, memoryMb: snapshot.resources.memoryMb } }),
	};
}

function entryOf(entry: FileEntry): UiSnapshotEntry {
	return {
		name: entry.name,
		// The API's paths are absolute; the UI's start at the root with no slash.
		path: entry.path.replace(/^\/+/, ""),
		// The UI has no symlinks: one shows as a file.
		kind: entry.kind === "directory" ? "folder" : "file",
		...(entry.kind === "directory" ? {} : { sizeBytes: entry.size }),
		...(entry.modifiedAt === undefined ? {} : { modifiedAt: entry.modifiedAt }),
	};
}

/** Folders first, then files, by name. */
const foldersFirst = (a: UiSnapshotEntry, b: UiSnapshotEntry): number =>
	a.kind === b.kind ? a.name.localeCompare(b.name, "en-GB") : a.kind === "folder" ? -1 : 1;

/** A UI path (from the root, no leading slash) as the API's absolute one. */
const absolute = (path: string): string => `/${path.replace(/^\/+/, "")}`;

function snapshotsSource({ api }: Context): SnapshotsSource {
	return {
		saved: async (accountId, show) => {
			const names = new Map<string, string>();
			const view = (snapshot: Snapshot) =>
				savedSnapshotOf(snapshot, snapshot.sandboxId === undefined ? "" : (names.get(snapshot.sandboxId) ?? ""));
			const read: Snapshot[] = [];
			await allPages(
				(cursor) => api.listSnapshots({ account: accountId, kind: "saved", ...after(cursor) }),
				(page) => {
					read.push(...page);
					show?.(read.map(view));
				},
			);
			// The API names a snapshot's sandbox by ID: each is asked for its name, a few at a time, with the snapshots on
			// screen. One whose name can't be had does without.
			const unnamed = new Set(read.flatMap(({ sandboxId }) => (sandboxId === undefined ? [] : [sandboxId]))).values();
			const ask = async () => {
				for (const id of unnamed) {
					const sandbox = await api.getSandbox(id).catch(() => undefined);
					if (sandbox !== undefined) names.set(id, sandbox.name);
				}
			};
			await Promise.all(Array.from({ length: NAMES_AT_ONCE }, ask));
			return read.map(view);
		},
		history: async (sandboxId, accountId) => {
			// A list defaults to the person's own account, so it names the sandbox's.
			const account = accountId ?? (await api.getSandbox(sandboxId)).accountId;
			return historyPage(
				(cursor) => api.listSnapshots({ account, sandboxId, kind: "automatic", ...after(cursor) }),
				(snapshot) => sandboxSnapshotOf(snapshot, sandboxId),
			);
		},
		save: async (sandboxId, name, options) => {
			const [snapshot, sandbox] = await Promise.all([
				api.saveSnapshot({ name, sandboxId, ...(options?.memory === true ? { memory: true } : {}) }),
				// Only for its name: it is saved without.
				api.getSandbox(sandboxId).catch(() => undefined),
			]);
			return savedSnapshotOf(snapshot, sandbox?.name ?? "");
		},
		removeSaved: (id) => api.deleteSnapshot(id),
		removeSnapshot: (id) => api.deleteSnapshot(id),
		list: (snapshotId, path) =>
			refusing(async () => {
				const { items, more } = await firstPages((cursor) =>
					api.listSnapshotFiles(snapshotId, { path: absolute(path), ...after(cursor) }),
				);
				return { entries: items.map(entryOf).sort(foldersFirst), more };
			}),
		// A snapshot's file comes whole, up to the API's 1 MiB, however little the preview asks for; a larger one is
		// `invalid`, and shows with its name and size only. Nothing is kept: a second look reads it again.
		read: async (snapshotId, path) => {
			try {
				const file = await api.readSnapshotFile(snapshotId, { path: absolute(path), encoding: "base64" });
				return { bytes: contentBytes(file), size: file.size };
			} catch (error) {
				if (isCode(error, "invalid")) throw new FileTooLargeError();
				// One that isn't there (any more) is a refusal, not worth trying again.
				if (refusedPath(error)) throw new FilesRefusedError(error.message);
				throw error;
			}
		},
		// The API has no download route, and a link can't carry the bearer a read needs: no Download.
		downloadUrl: () => undefined,
		// Where a link to a snapshot's files doesn't say, the API does: an isolate's start at /workspace.
		kindOf: async (snapshotId) => (await api.getSnapshot(snapshotId)).sandboxType,
		// Only a saved snapshot's details list them; a gateway from before them doesn't.
		hosts: async (snapshotId) =>
			(await api.getSnapshot(snapshotId)).hosts?.map((host) => ({
				...(host.hostId === undefined ? {} : { hostId: host.hostId }),
				...(host.hostName === undefined ? {} : { hostName: host.hostName }),
				state: host.state,
				memory: host.memory,
			})),
	};
}

// ---------------------------------------------------------------------------------------------------------------------
// Hosts

/**
 * The hosts New sandbox may put an account's sandbox on: a super-admin's every host that is the account's own or shared,
 * anyone else's the account's own (none where the deployment has no account hosts, or they may not see them).
 */
async function hostChoices({ api, caller }: Context, accountId: string): Promise<readonly HostChoice[]> {
	let hosts: readonly Host[];
	try {
		hosts = caller.superAdmin
			? (await api.listHosts()).items.filter((host) => host.accountId === undefined || host.accountId === accountId)
			: (await api.listAccountHosts({ account: accountId })).items;
	} catch (caught) {
		if (caught instanceof KantelApiError && (caught.code === "not_supported" || caught.code === "forbidden")) return [];
		throw caught;
	}
	return hosts
		.filter((host) => host.state !== "revoked")
		.map((host) => ({
			id: host.id,
			name: host.name,
			state: UI_HOST_STATES[host.state],
			kinds: host.tiers,
			shared: host.accountId === undefined,
			...(host.poolId === undefined ? {} : { poolId: host.poolId }),
		}));
}

/**
 * The hosts a microVM may move to, as a move's dry run answers them (`planSandboxMove`): each with whether a move there keeps
 * its memory (and why not) and the pause Kantel expects, by name where the console has read the host. A Kantel that
 * can't say answers no `targets` (or, from before plans, no such route): then the hosts are as far as the console can tell, the other online hosts that
 * run microVMs in the pool its own host is in (a move never leaves its pool), with the same architecture where both
 * say, each with no estimate, and Kantel checks the rest as it moves it. None where its host isn't one the viewer may
 * see.
 */
async function moveTargets(context: Context, sandbox: UiSandbox): Promise<readonly UiMoveTarget[]> {
	// Read first: the host names, and nothing to ask for where the viewer may see none of them.
	const listed = await listedMoveTargets(context, sandbox);
	if (listed.length === 0) return listed;
	let plan: Awaited<ReturnType<typeof context.api.planSandboxMove>>;
	try {
		plan = await context.api.planSandboxMove(sandbox.id);
	} catch (caught) {
		// A Kantel from before moves were planned has no such route: the hosts as the console tells them.
		if (caught instanceof KantelApiError && (caught.status === 404 || caught.status === 405)) return listed;
		throw caught;
	}
	if (plan.targets === undefined) return listed;
	const name = (hostId: string) => context.hostNames.get(hostId) ?? hostId;
	return plan.targets
		.map((target) => ({
			hostId: target.hostId,
			hostName: name(target.hostId),
			memory: target.keepsMemory ? ("kept" as const) : ("restarts" as const),
			...(target.pauseMs === undefined ? {} : { pauseMs: target.pauseMs }),
			...(target.restartReason === undefined ? {} : { restartReason: target.restartReason }),
		}))
		.sort((a, b) => a.hostName.localeCompare(b.hostName));
}

/** The hosts a microVM may move to as far as the console can tell from the hosts it reads (`moveTargets`). */
async function listedMoveTargets(context: Context, sandbox: UiSandbox): Promise<readonly UiMoveTarget[]> {
	const { api, caller } = context;
	let hosts: readonly Host[];
	try {
		hosts = caller.superAdmin
			? (await api.listHosts()).items
			: (await api.listAccountHosts({ account: sandbox.accountId })).items;
	} catch (caught) {
		if (caught instanceof KantelApiError && (caught.code === "not_supported" || caught.code === "forbidden")) return [];
		throw caught;
	}
	for (const host of hosts) context.hostNames.set(host.id, host.name);
	const own = hosts.find((host) => host.id === sandbox.hostId);
	if (own === undefined) return [];
	return hosts
		.filter(
			(host) =>
				host.id !== own.id &&
				host.state === "online" &&
				host.tiers.includes("microvm") &&
				host.poolId === own.poolId &&
				(host.accountId === undefined || host.accountId === sandbox.accountId) &&
				(host.arch === undefined || own.arch === undefined || host.arch === own.arch),
		)
		.sort((a, b) => a.name.localeCompare(b.name))
		.map((host) => ({ hostId: host.id, hostName: host.name }));
}

/**
 * The account's pools, for New sandbox's pool picker: none where the deployment has account hosts off (`not_supported`)
 * or the caller may not read them (`forbidden`), so there is no picker, as with one pool.
 */
async function sandboxPools({ api }: Context, accountId: string): Promise<readonly UiPool[]> {
	try {
		return (await api.listAccountPools({ account: accountId })).items.map(poolOf);
	} catch (caught) {
		if (caught instanceof KantelApiError && (caught.code === "not_supported" || caught.code === "forbidden")) return [];
		throw caught;
	}
}

/** The API answers a spec with every default filled in; these stand in should one be missing. */
const DEFAULT_BASE = { image: "kantel/sandbox", channel: "stable" } as const;

const KANTEL_BASE = { kind: "kantel-base" } as const;

const templateSpecOf = (spec: ApiTemplateSpec): UiTemplateSpec => {
	const base = spec.base ?? DEFAULT_BASE;
	return {
		image: spec.image ?? KANTEL_BASE,
		base: "digest" in base ? { image: base.image, digest: base.digest } : { image: base.image, channel: base.channel },
		vcpus: spec.resources?.vcpus ?? 2,
		memoryMb: spec.resources?.memoryMb ?? 4096,
		env: spec.env ?? {},
		...(spec.setup === undefined || spec.setup === "" ? {} : { setup: spec.setup }),
		// A template's grants are inputs: one without an ID gets one of the page's making, which grantInput drops again.
		grants: (spec.network?.grants ?? []).map((grant, at) => ({
			id: grant.id ?? `grt_new_tpl_${at}`,
			action: grant.action,
			host: grant.host,
			methods: uiMethods(grant.methods),
			paths: grant.paths ?? [],
		})),
	};
};

const apiTemplateSpec = (spec: UiTemplateSpec): ApiTemplateSpec => ({
	image: spec.image,
	base:
		spec.base.digest !== undefined
			? { image: spec.base.image, digest: spec.base.digest }
			: { image: spec.base.image, channel: spec.base.channel },
	resources: { vcpus: spec.vcpus, memoryMb: spec.memoryMb },
	env: { ...spec.env },
	...(spec.setup === undefined ? {} : { setup: spec.setup }),
	network: { grants: spec.grants.map(grantInput) },
});

const templateSnapshotOf = (entry: ApiTemplateSnapshot): UiTemplateSnapshot => ({
	id: entry.id,
	version: entry.version,
	state: entry.state,
	key: entry.key,
	keyHash: entry.keyHash,
	...(entry.hostId === undefined ? {} : { hostId: entry.hostId }),
	builtFrom: {
		baseImage: entry.builtFrom.baseImage,
		...(entry.builtFrom.channel === undefined ? {} : { channel: entry.builtFrom.channel }),
		baseDigest: entry.builtFrom.baseDigest,
		pinned: entry.builtFrom.pinned,
		...(entry.builtFrom.imageDigest === undefined ? {} : { imageDigest: entry.builtFrom.imageDigest }),
		...(entry.builtFrom.source === undefined ? {} : { source: entry.builtFrom.source }),
		...(entry.builtFrom.dockerfileDigest === undefined ? {} : { dockerfileDigest: entry.builtFrom.dockerfileDigest }),
		...(entry.builtFrom.imageRef === undefined ? {} : { imageRef: entry.builtFrom.imageRef }),
	},
	startedAt: entry.startedAt,
	...(entry.readyAt === undefined ? {} : { readyAt: entry.readyAt }),
	...(entry.error === undefined ? {} : { error: entry.error }),
	...(entry.sizeBytes === undefined ? {} : { sizeBytes: entry.sizeBytes }),
});

const templateOf = (template: ApiTemplate): UiTemplate => ({
	id: template.id,
	accountId: template.accountId,
	name: template.name,
	...(template.description === undefined || template.description === "" ? {} : { description: template.description }),
	version: template.version,
	spec: templateSpecOf(template.spec),
	build: {
		state: template.build.state,
		...(template.build.ready === undefined ? {} : { ready: templateSnapshotOf(template.build.ready) }),
		...(template.build.building === undefined ? {} : { building: templateSnapshotOf(template.build.building) }),
		...(template.build.error === undefined ? {} : { error: template.build.error }),
		...(template.build.behind === undefined ? {} : { behind: template.build.behind }),
	},
	sandboxCount: template.sandboxCount,
	createdAt: template.createdAt,
	updatedAt: template.updatedAt,
});

function templatesSource({ api }: Context): TemplatesSource {
	return {
		list: async (accountId) => (await api.listTemplates({ account: accountId })).items.map(templateOf),
		get: async (id) => templateOf(await api.getTemplate(id)),
		create: async (input) =>
			templateOf(
				await api.createTemplate({
					account: input.accountId,
					name: input.name,
					...(input.description === undefined || input.description === "" ? {} : { description: input.description }),
					spec: apiTemplateSpec(input.spec),
				}),
			),
		// An empty description clears it, as the API's does; a spec that differs makes the next version.
		update: async (id, change) =>
			templateOf(
				await api.updateTemplate(id, {
					...(change.name === undefined ? {} : { name: change.name }),
					...(change.description === undefined ? {} : { description: change.description }),
					...(change.spec === undefined ? {} : { spec: apiTemplateSpec(change.spec) }),
				}),
			),
		remove: async (id) => {
			await api.deleteTemplate(id);
		},
		versions: async (id) =>
			(await api.listTemplateVersions(id)).items.map((entry) => ({
				version: entry.version,
				spec: templateSpecOf(entry.spec),
				createdAt: entry.createdAt,
				by: actorName(entry.createdBy),
			})),
		snapshots: async (id) => (await api.listTemplateSnapshots(id)).items.map(templateSnapshotOf),
		bases: async () =>
			(await api.listTemplateBases()).items.map((entry) => ({
				image: entry.image,
				channel: entry.channel,
				digest: entry.digest,
				publishedAt: entry.publishedAt,
				history: entry.history.map((release) => ({ digest: release.digest, publishedAt: release.publishedAt })),
			})),
		rebuild: async (id) => templateOf(await api.rebuildTemplate(id)),
	};
}

/** Whether the deployment has templates turned on (experimental): it answers `not_supported` when it hasn't. */
async function offersTemplates({ api }: Context): Promise<boolean> {
	try {
		await api.listTemplates({});
		return true;
	} catch (caught) {
		return !(caught instanceof KantelApiError && caught.code === "not_supported");
	}
}

/** Whether the deployment lets accounts add hosts of their own: it answers `not_supported` when it doesn't. */
/**
 * Whether the gateway has image patching on (KANTEL_IMAGE_PATCHING), so Admin > Images has something to show: off, its
 * overview answers `not_supported`. An index the gateway can't read still opens the page, which says so.
 */
async function offersImages({ api }: Context): Promise<boolean> {
	try {
		await api.listBaseImages();
		return true;
	} catch (caught) {
		return !(caught instanceof KantelApiError && caught.code === "not_supported");
	}
}

async function offersOwnHosts({ api }: Context): Promise<boolean> {
	try {
		await api.listAccountHosts({});
		return true;
	} catch (caught) {
		return !(caught instanceof KantelApiError && caught.code === "not_supported");
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Read-only mounts (experimental): bundles and bucket sources. Both are made with the API; the console lists and
// deletes them. A digest names a bundle only within its account, so a bundle's delete names the account too.

const bundleOf = (bundle: ApiBundle): UiBundle => ({
	digest: bundle.digest,
	accountId: bundle.accountId,
	sizeBytes: bundle.sizeBytes,
	mountedBy: bundle.mountedBy,
	createdAt: bundle.createdAt,
});

const bucketSourceOf = (source: ApiBucketSource): UiBucketSource => ({
	id: source.id,
	accountId: source.accountId,
	name: source.name,
	provider: source.provider,
	bucket: source.bucket,
	...(source.endpoint === undefined ? {} : { endpoint: source.endpoint }),
	...(source.region === undefined ? {} : { region: source.region }),
	// Whether it has credentials, never what they are: the API never answers them.
	hasCredentials: source.hasCredentials,
	mountedBy: source.mountedBy,
	createdAt: source.createdAt,
});

function mountsSource(context: Context): UiMounts {
	const { api } = context;
	return {
		bundles: async (accountId) => (await api.listBundles({ account: accountId })).items.map(bundleOf),
		removeBundle: (accountId, digest) => api.deleteBundle(digest, { account: accountId }),
		bucketSources: async (accountId) =>
			(await api.listBucketSources({ account: accountId })).items.map((source) => {
				context.bucketSources.set(source.id, { name: source.name, bucket: source.bucket });
				return bucketSourceOf(source);
			}),
		removeBucketSource: async (id) => {
			await api.deleteBucketSource(id);
			context.bucketSources.delete(id);
		},
	};
}

/**
 * Whether the deployment has turned mounts on: it answers `not_supported` when it hasn't, and a gateway from before
 * mounts answers 404. Any other answer (a key that can't read sandboxes) leaves them on, as with account hosts.
 */
async function offersMounts({ api }: Context): Promise<boolean> {
	try {
		await api.listBundles({});
		return true;
	} catch (caught) {
		return !(caught instanceof KantelApiError && (caught.code === "not_supported" || caught.status === 404));
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Sticky disks (experimental): an account's named, versioned disks. The list answers no versions, so each disk is read
// as well; versions name their host by ID, named here from the hosts the caller may see (a super-admin's every host,
// anyone else's their account's own). A shared host they can't see is left unnamed, as a saved snapshot's is.

type UiStickyDisks = NonNullable<ComputeSource["stickyDisks"]>;
type UiStickyDisk = Awaited<ReturnType<UiStickyDisks["list"]>>[number];
type UiStickyDiskPool = Awaited<ReturnType<UiStickyDisks["pools"]>>[number];

/** The names of the hosts the caller may see, by ID, kept in `hostNames` too. */
async function readHostNames(context: Context, accountId: string): Promise<ReadonlyMap<string, string>> {
	const { api, caller } = context;
	const hosts = await unlessRefused(
		async () => (caller.superAdmin ? await api.listHosts() : await api.listAccountHosts({ account: accountId })).items,
		[] as readonly Host[],
	);
	for (const host of hosts) context.hostNames.set(host.id, host.name);
	return new Map(hosts.map((host) => [host.id, host.name]));
}

const stickyDiskOf = (disk: ApiStickyDisk, names: ReadonlyMap<string, string>): UiStickyDisk => ({
	id: disk.id,
	accountId: disk.accountId,
	name: disk.name,
	...(disk.description === undefined || disk.description === "" ? {} : { description: disk.description }),
	sizeGb: disk.sizeGb,
	...(disk.head === undefined ? {} : { head: disk.head }),
	versions: (disk.versions ?? []).map((version) => {
		const hostName = names.get(version.hostId);
		return {
			id: version.id,
			hostId: version.hostId,
			...(hostName === undefined ? {} : { hostName }),
			sizeBytes: version.sizeBytes,
			allocatedBytes: version.allocatedBytes,
			createdAt: version.createdAt,
		};
	}),
	...(disk.poolId === undefined ? {} : { poolId: disk.poolId }),
	createdAt: disk.createdAt,
});

function stickyDisksSource(context: Context): UiStickyDisks {
	const { api, caller } = context;
	return {
		list: async (accountId) => {
			const [{ items }, names] = await Promise.all([
				api.listStickyDisks({ account: accountId }),
				readHostNames(context, accountId),
			]);
			// The list has each disk's versions, but from an older gateway, where each is read for them; one deleted between
			// the two is gone.
			const read = await Promise.all(
				items.map((disk) =>
					disk.versions !== undefined
						? disk
						: api.getStickyDisk(disk.id).catch((caught: unknown) => {
								if (caught instanceof KantelApiError && caught.code === "not_found") return undefined;
								throw caught;
							}),
				),
			);
			return read.flatMap((disk) => (disk === undefined ? [] : [stickyDiskOf(disk, names)]));
		},
		// The account's own pools, and a super-admin's the deployment's shared ones too: a create names either.
		pools: async (accountId) => {
			const [own, shared] = await Promise.all([
				unlessRefused(async () => (await api.listAccountPools({ account: accountId })).items, [] as readonly Pool[]),
				caller.superAdmin ? unlessRefused(async () => (await api.listPools()).items, [] as readonly Pool[]) : [],
			]);
			return [...own.map(poolOf), ...shared.map((pool): UiStickyDiskPool => ({ ...poolOf(pool), shared: true }))];
		},
		// A new disk has no versions, so no host to name.
		create: async (input) =>
			stickyDiskOf(
				await api.createStickyDisk({
					account: input.accountId,
					name: input.name,
					sizeGb: input.sizeGb,
					...(input.description === undefined ? {} : { description: input.description }),
					...(input.poolId === undefined ? {} : { pool: input.poolId }),
				}),
				context.hostNames,
			),
		remove: (id) => api.deleteStickyDisk(id),
	};
}

const DEFAULT_MAX_RUNNERS = 20;

function connectionOf(found: GithubRunners): Awaited<ReturnType<RunnersSource["finishApp"]>> {
	const { id, accountId, owner, enabled, webhookUrl, lastWebhookAt, lastError } = found;
	return {
		id,
		accountId,
		owner,
		enabled,
		webhookUrl,
		...(found.scope === "organization" && found.runnerGroupId !== undefined
			? { runnerGroupId: found.runnerGroupId }
			: {}),
		...(lastWebhookAt === undefined ? {} : { lastWebhookAt }),
		...(lastError === undefined ? {} : { lastError }),
		kinds: found.pools.map(({ label, template, resources, maxRunners }) => {
			const now = found.status?.find((each) => each.label === label);
			return {
				queued: 0,
				starting: 0,
				idle: 0,
				busy: 0,
				...now,
				label,
				template,
				...resources,
				maxRunners: maxRunners ?? DEFAULT_MAX_RUNNERS,
			};
		}),
	};
}

/** Posts GitHub's form from this page, as making an App from a manifest asks: the browser goes to GitHub. */
function postForm({ url, manifest }: { readonly url: string; readonly manifest: string }): void {
	const form = document.createElement("form");
	form.method = "post";
	form.action = url;
	const field = document.createElement("input");
	field.type = "hidden";
	field.name = "manifest";
	field.value = manifest;
	form.append(field);
	document.body.append(form);
	form.submit();
}

function runnerJobOf({ pool, ...job }: GithubRunnerJob) {
	return {
		...job,
		...(pool === undefined ? {} : { kind: pool }),
	};
}

function runnersSource({ api }: Context): RunnersSource {
	return {
		// One request for every connection with its queues and shown jobs; falls back to per-connection reads on older gateways.
		list: async (accountId) => {
			const { items } = await api.listGithubRunners({ account: accountId, status: true, jobs: true });
			return Promise.all(
				items.map(async (item) => {
					const full = item.status === undefined ? await api.getGithubRunners(item.id) : item;
					const connection = connectionOf(full);
					return item.jobs === undefined ? connection : { ...connection, jobs: item.jobs.map(runnerJobOf) };
				}),
			);
		},
		jobs: async (id) => (await api.listGithubRunnerJobs(id)).items.map(runnerJobOf),
		check: (id) => api.checkGithubRunners(id),
		makeApp: async ({ accountId, owner }) =>
			postForm(await api.startGithubApp({ account: accountId, ...(owner === undefined ? {} : { owner }) })),
		finishApp: async (back) => connectionOf(await api.finishGithubApp(back)),
		connect: async ({ accountId, privateKey, runnerGroupId, ...app }) => {
			const { githubRunners, webhookSecret } = await api.createGithubRunners({
				account: accountId,
				name: app.owner,
				...app,
				privateKey: await privateKey.text(),
				...(runnerGroupId === undefined ? { scope: "repository" } : { runnerGroupId }),
			});
			return { connection: connectionOf(githubRunners), webhookSecret };
		},
		update: async (id, change) => {
			await api.updateGithubRunners(id, change);
		},
		newSecret: async (id) => (await api.rotateGithubRunnersSecret(id)).webhookSecret,
		disconnect: (id) => api.deleteGithubRunners(id),
		addKind: async (id, label, { vcpus, memoryMb, diskGb, poolId, ...input }) => {
			await api.putGithubRunnerKind(id, label, {
				...input,
				resources: { vcpus, memoryMb, ...(diskGb === undefined ? {} : { diskGb }) },
				...(poolId === undefined ? {} : { pool: poolId }),
			});
		},
		changeKind: async (id, label, { size, poolId, ...change }) => {
			await api.updateGithubRunnerKind(id, label, {
				...change,
				...(size === undefined ? {} : { resources: size }),
				...(poolId === undefined ? {} : { pool: poolId }),
			});
		},
		removeKind: (id, label) => api.deleteGithubRunnerKind(id, label),
		pools: async (accountId) =>
			unlessRefused(async () => (await api.listAccountPools({ account: accountId })).items.map(poolOf), []),
		templates: async (accountId) => (await api.listTemplates({ account: accountId })).items.map(templateOf),
		shapes: async (accountId) => shapesOf(await api.getSandboxShapes({ account: accountId })),
	};
}

/**
 * Whether the deployment has turned sticky disks on: it answers `not_supported` when it hasn't, and a gateway from
 * before them answers 404. Any other answer leaves them on, as with mounts.
 */
async function offersStickyDisks({ api }: Context): Promise<boolean> {
	try {
		await api.listStickyDisks({});
		return true;
	} catch (caught) {
		return !(caught instanceof KantelApiError && (caught.code === "not_supported" || caught.status === 404));
	}
}

// ---------------------------------------------------------------------------------------------------------------------
// Everything

/** The page's own host, outside a browser none. */
const pageHost = (): string | undefined => {
	const host = (globalThis as { location?: { host?: string } }).location?.host;
	return host === undefined || host === "" ? undefined : host;
};

/**
 * The compute console on the gateway this console is served by. Asks who is calling first: a gateway that doesn't
 * serve the compute routes answers 404, this throws, and the console shows no compute pages. The
 * hosts and images sources are there only for a deployment super-admin; billing isn't, as the API has no plans.
 */
export async function apiCompute(options: ComputeApiOptions = {}): Promise<ComputeSource> {
	const doFetch = options.fetch ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
	let booting = true;
	const watched: typeof fetch = async (input, init) => {
		const bootSignal = booting ? options.signal : undefined;
		const signal =
			bootSignal === undefined
				? init?.signal
				: init?.signal == null
					? bootSignal
					: AbortSignal.any([bootSignal, init.signal]);
		const response = await doFetch(input, signal === undefined ? init : { ...init, signal });
		if (response.status === 401) options.onUnauthenticated?.();
		return response;
	};
	const clientOptions: KantelClientOptions = {
		baseUrl: options.baseUrl ?? "/v1",
		...(options.headers === undefined ? {} : { headers: options.headers }),
		fetch: watched,
	};
	const api = withCreateKeys(createKantelClient(clientOptions));
	let caller: Caller;
	let context: Context;
	let ownHostsOffered: boolean;
	let mountsOffered: boolean;
	let stickyDisksOffered: boolean;
	let templatesOffered: boolean;
	let imagesOffered: boolean;
	try {
		// The probe: the routes are served, and who is calling.
		caller = await api.getCaller();

		// The domain sandbox addresses are under. A deployment that has one names it on the caller (`sandboxDomain`): the
		// hosted service's is kantel.run, a domain apart from the console's, so the page's own host is never it. One that
		// names none answers only its subdomain. The one hostname it does answer is its SSH gateway's, `ssh.<domain>` as
		// the UI's `sshCommand` writes it, so once an access call has given one the domain comes from that. Until then the
		// page's own host is the nearest guess (a self-hosted install serves the console and its sandboxes under one name),
		// and outside a browser, as in tests, "localhost".
		const named = caller.sandboxDomain?.trim().toLowerCase() || undefined;
		let learned: string | undefined;
		const fallback = pageHost() ?? "localhost";
		context = {
			api,
			hosting: options.hosting ?? "self-hosted",
			domain: () => named ?? learned ?? fallback,
			learnHost: (host) => {
				learned = host.replace(/^ssh\./, "");
			},
			caller,
			environmentNames: new Map(),
			hostNames: new Map(),
			bucketSources: new Map(),
			unnamed: new Set(),
			live: liveSandboxes(api),
		};
		/** What the deployment offers beyond the core: read from `/v1/whoami` (`caller.features`) when present, with
		 * parallel probes kept as fallback for older gateways that predate `features`. */
		const features = caller.features;
		[ownHostsOffered, mountsOffered, stickyDisksOffered, templatesOffered, imagesOffered] = await Promise.all([
			caller.superAdmin ? false : (features?.accountHosts ?? offersOwnHosts(context)),
			features?.mounts ?? offersMounts(context),
			features?.stickyDisks ?? offersStickyDisks(context),
			features?.templates ?? offersTemplates(context),
			caller.superAdmin ? (features?.images ?? offersImages(context)) : false,
		]);
	} finally {
		booting = false;
	}
	// The live graphs' reads, all in live-usage.ts.
	const usage = liveUsage(api);

	return {
		hosting: context.hosting,
		get domain() {
			return context.domain();
		},
		accounts: accountsSource(context),
		sandboxes: { ...withUsage(sandboxesSource(context), "usageSeries", usage.sandbox), usageHistory: usage.history },
		snapshots: snapshotsSource(context),
		keys: keysSource(context),
		proxy: proxySource(context),
		environments: environmentsSource(context),
		...(templatesOffered ? { templates: templatesSource(context) } : {}),
		egress: egressSource(context),
		webhooks: webhooksSource(context),
		telemetry: telemetrySource(context),
		...(caller.superAdmin ? { hosts: withUsage(hostsSource(context), "usage", usage.host) } : {}),
		...(caller.superAdmin && imagesOffered ? { images: imagesSource(context) } : {}),
		// Anyone else manages their accounts' own hosts, where the deployment allows it.
		...(ownHostsOffered
			? {
					ownHosts: (accountId: string) => withUsage(ownHostsSource(context, accountId), "usage", usage.ownHost),
				}
			: {}),
		// Bundles and bucket sources, where the deployment has turned mounts on; absent, nothing about mounts is shown.
		...(mountsOffered ? { mounts: mountsSource(context) } : {}),
		// Sticky disks, where the deployment has turned them on; absent, there is no Disks page.
		...(stickyDisksOffered ? { stickyDisks: stickyDisksSource(context) } : {}),
		// GitHub runners, where a gateway that has the page's routes says it offers them.
		...(caller.features?.githubRunners === true ? { runners: runnersSource(context) } : {}),
		// Only a person approves a device; a console signed in with a key or a personal token has nothing to approve with.
		...(caller.apiKey === undefined && caller.personalToken === undefined ? { devices: devicesSource(context) } : {}),
		// A person's own tokens, which a key has none of.
		...(caller.apiKey === undefined ? { personalTokens: personalTokensSource(context) } : {}),
	};
}
