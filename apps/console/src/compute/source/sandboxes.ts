// Sandboxes: listing, making and changing them, and every way into one.

import { type CreateSandboxBody, KantelApiError, type KantelClient, type Sandbox } from "@kantel/api/sdk";
import { cliLoginCommand, type FilePart, type FileRange, type SandboxesSource, sshWithoutCliCommand } from "@kantel/ui";
import { inWords, RUN_REFUSALS } from "../create-keys.ts";
import { sandboxEnvironmentsOf } from "./environments.ts";
import { absolute, contentBytes, folderPages, refusing } from "./files.ts";
import { accountPools } from "./hosts.ts";
import { hostChoices, moveTargets } from "./sandbox-hosts.ts";
import {
	commandOf,
	endOf,
	learnNames,
	outputPartOf,
	portOf,
	processOf,
	sandboxOf,
	shapesOf,
} from "./sandbox-records.ts";
import { after, allPages, type Context, historyPage, isCode, LIST_PAGE, type UiSandbox } from "./shared.ts";
import { uploadFile } from "./upload.ts";

/** Every sandbox of the account, `show` getting the first page at once while any further pages load. */
async function listSandboxes(
	context: Context,
	accountId: string,
	show: Parameters<SandboxesSource["list"]>[1],
	signal: AbortSignal | undefined,
): Promise<UiSandbox[]> {
	const { api } = context;
	const view = (sandbox: Sandbox) => sandboxOf(sandbox, context);
	// The first page is shown at once so rows appear without waiting on the rest; later pages gather unmapped and map
	// once after names settle, avoiding double-mapping every page when environment or bucket names are fetched.
	const raw: Sandbox[] = [];
	let firstPage: UiSandbox[] | undefined;
	let mappedRest: UiSandbox[] | undefined;
	let firstShown = false;
	let asked = false;
	let names = Promise.resolve();
	const mappedSoFar = (items: readonly Sandbox[]): UiSandbox[] => {
		if (firstPage === undefined) return items.map(view);
		if (mappedRest === undefined) mappedRest = items.slice(firstPage.length).map(view);
		return [...firstPage, ...mappedRest];
	};
	const sandboxes = await allPages(
		(cursor) =>
			api.listSandboxes(
				{ account: accountId, all: true, limit: LIST_PAGE, ...after(cursor) },
				signal === undefined ? {} : { signal },
			),
		(page, more) => {
			raw.push(...page);
			if (more && !firstShown) {
				firstShown = true;
				firstPage = page.map(view);
				show?.([...firstPage]);
			}
			const waiting = () => {
				asked = true;
				if (!more) show?.(mappedSoFar(raw));
			};
			names = names.then(() => learnNames(context, accountId, page, waiting, signal));
		},
	);
	await names;
	signal?.throwIfAborted();
	return asked ? sandboxes.map(view) : mappedSoFar(sandboxes);
}

/** What a create asks the API for. */
function createBody(input: Parameters<SandboxesSource["create"]>[0]): CreateSandboxBody {
	return {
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
	};
}

/**
 * microVMs only. The browser is driven where it runs, on the desktop, so its page is a desktop page too, and while
 * Chromium is still starting, which the API refuses as `unavailable`, the desktop's stands in. One the gateway
 * refuses (`not_supported`: a deployment that doesn't serve this sandbox's screens) is said so.
 */
async function openScreen(
	api: KantelClient,
	id: string,
	view: Parameters<SandboxesSource["screen"]>[1],
): ReturnType<SandboxesSource["screen"]> {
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
}

/** A key for SSH without the CLI: one for `publicKey`, or one Kantel makes, to download. */
async function openSsh(
	context: Context,
	id: string,
	publicKey: string | undefined,
): ReturnType<NonNullable<SandboxesSource["sshKey"]>> {
	const grant = await context.api.openSsh(id, publicKey === undefined ? {} : { publicKey });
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
}

/**
 * A link to download a sandbox's file from, or undefined where there are none: its host can't stream files
 * (`not_supported`), or the gateway is from before the route, or before it answered with mounts off. Only its path, so
 * it's asked of the gateway this page is on: the URL's own origin is the deployment's public address, which this browser
 * may not reach. It's followed at once, so it needn't last. The page can't see a download fail, so whether the link
 * opens is asked first: one that doesn't has the file read in parts, which says why.
 */
async function fileLink(api: KantelClient, id: string, path: string): Promise<string | undefined> {
	try {
		const link = new URL((await api.createDownloadUrl(id, { path: absolute(path), ttlSeconds: 60 })).url).pathname;
		const { ok, status } = await fetch(link, { method: "HEAD" });
		if (status === 429) throw new Error("Too many files are being downloaded at once. Try again in a moment.");
		return ok ? link : undefined;
	} catch (error) {
		// Not there for another reason (the sandbox has gone): reading it in parts says so.
		if (isCode(error, "not_supported") || (error instanceof KantelApiError && error.status === 404)) return undefined;
		throw error;
	}
}

export function sandboxesSource(context: Context): SandboxesSource {
	const { api } = context;
	const view = (sandbox: Sandbox) => sandboxOf(sandbox, context);
	return {
		watch: (accountId, changed) => context.live.watch(accountId, changed),
		following: (accountId) => context.live.following(accountId),
		list: (accountId, show, signal) => listSandboxes(context, accountId, show, signal),
		shapes: async (accountId, hostId, poolId) =>
			shapesOf(
				await api.getSandboxShapes({
					account: accountId,
					...(hostId === undefined ? {} : { host: hostId }),
					...(poolId === undefined ? {} : { pool: poolId }),
				}),
			),
		hosts: (accountId) => hostChoices(context, accountId),
		pools: (accountId) => accountPools(context, accountId),
		create: async (input) => {
			const made = await api.createSandbox(createBody(input));
			// Its names come with the next read of it.
			void learnNames(context, made.accountId, [made]);
			return view(made);
		},
		stop: async (id) => view(await api.stopSandbox(id, {})),
		pause: async (id) => view(await api.stopSandbox(id, { keepMemory: true })),
		resume: async (id) => view(await api.resumeSandbox(id, {})),
		fork: async (id, snapshotId) => {
			const [fork] = (await api.forkSandbox(id, snapshotId === undefined ? {} : { snapshotId })).items;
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
		screen: (id, view) => openScreen(api, id, view),
		// The CLI signs in to the gateway that serves this page, under /v1 on its origin.
		...(globalThis.location?.origin === undefined ? {} : { cliLogin: cliLoginCommand(globalThis.location.origin) }),
		sshKey: (id, publicKey) => openSsh(context, id, publicKey),
		history: (id, newer) =>
			historyPage(
				(cursor) =>
					api.listCommands(id, {
						...after(cursor),
						...(newer === undefined
							? {}
							: {
									since: newer.since,
									...(newer.also.length === 0 ? {} : { also: newer.also.join(",") }),
									...(newer.except === undefined || newer.except.length === 0
										? {}
										: { except: newer.except.join(",") }),
								}),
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
		// Detached: it is no call of this page's, so it runs on once the page is closed.
		runCommand: async (id, line, idempotencyKey) => {
			try {
				return commandOf(await api.runCommand(id, { ...line, detached: true }, { idempotencyKey }));
			} catch (error) {
				throw inWords(error, RUN_REFUSALS);
			}
		},
		stopCommand: async (id, commandId) => endOf(await api.killCommand(id, commandId)),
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
			list: (id, path) => folderPages(path, (query) => api.listFiles(id, query)),
			read: (id, path, range) => refusing(() => readSandboxFile(context, id, path, range)),
			downloadLink: (id, path) => fileLink(api, id, path),
			upload: (id, path, file, how) => uploadFile(api, id, path, file, how),
		},
	};
}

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

/** Desktop and Browser where the gateway refuses them: this deployment doesn't serve the sandbox's screens yet. */
export const SCREENS_NOT_SERVED = "Not available here yet";

/** The API reads at most this much of a file at a time. */
const MAX_READ_BYTES = 1024 * 1024;
