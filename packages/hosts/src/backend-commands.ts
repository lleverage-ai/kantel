/**
 * Commands in a sandbox: run, followed by their ID past a host's connection, a pause or a move, killed, and their output
 * read; and what else runs there. It needs calls to the sandbox's host, and keeps nothing.
 */
import {
	type BackendProcessList,
	type CommandProgress,
	DetachedWaitEnded,
	type ExecRequest,
	type ExecResult,
	goneFromHost,
	isDetachedWaitEnded,
	type SandboxBackend,
} from "@kantel/compute";
import { isKantelError, KantelError } from "@kantel/contracts";
import { type BackendCallOptions, type BackendCalls, fromBase64, pause, toBase64 } from "./backend-calls.ts";
import { suspendedOnHost, unanswered } from "./host-errors.ts";
import {
	HOST_EVENT_EXEC_MORE,
	HOST_EXEC_OUTPUT_MAX_READ,
	HOST_FEATURES,
	type HostExecOutput,
	type HostExecOutputParams,
	type HostExecParams,
	type HostExecRef,
	type HostExecResult,
	type HostExecStatus,
	HostMethods,
	type HostProcessList,
} from "./protocol.ts";

/** How long each `sandbox.exec.get` of a detached command asks the host to hold its answer for the command to end. */
export const EXEC_WAIT_MS = 30_000;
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

export type BackendCommands = Pick<
	Required<SandboxBackend>,
	"exec" | "keptCommands" | "killCommand" | "processes" | "usage"
>;

export function createBackendCommands({ calls }: { readonly calls: BackendCalls }): BackendCommands {
	const { call, featuresOf, placedOn, tierOf } = calls;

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
		options?: BackendCallOptions,
	): Promise<T> {
		const read = options?.hostId === undefined ? await placedOn(sandboxId) : undefined;
		if (read?.gone === true) throw goneFromHost();
		const asked = options?.hostId ?? read?.hostId;
		const placed = options?.placed ?? read?.placed;
		try {
			return await call<T>(sandboxId, method, params, { ...options, hostId: asked, placed });
		} catch (error) {
			if (isKantelError(error) && error.code === "not_found" && (await placedOn(sandboxId))?.hostId !== asked) {
				throw new KantelError("unavailable", `${error.message}; the sandbox moved to another host meanwhile`);
			}
			throw error;
		}
	}

	/**
	 * Where the sandbox is (`read`, where the caller has just read it) and whether its host runs commands by Kantel's ID
	 * (`execControl`): detached ones, and kills.
	 */
	async function commandHost(
		sandboxId: string,
		read: Pick<ExecRequest, "hostId" | "placed"> = {},
	): Promise<{ readonly at: Pick<BackendCallOptions, "hostId" | "placed">; readonly controls: boolean }> {
		const { hostId, placed } = read.hostId === undefined ? await tierOf(sandboxId) : { ...read, hostId: read.hostId };
		return { at: { hostId, placed }, controls: (await featuresOf(hostId)).includes(HOST_FEATURES.execControl) };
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
					{ signal, timeoutMs: EXEC_WAIT_MS + 15_000 },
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

	return {
		async exec(sandboxId, request): Promise<ExecResult> {
			const checked = request.commandId !== undefined ? await commandHost(sandboxId, request) : undefined;
			const controls = checked?.controls === true;
			const at = checked?.at ?? { hostId: request.hostId, placed: request.placed };
			const params: HostExecParams = {
				command: request.command,
				...(request.cwd === undefined ? {} : { cwd: request.cwd }),
				...(request.env === undefined ? {} : { env: request.env }),
				...(request.stdin === undefined ? {} : { stdin: toBase64(new TextEncoder().encode(request.stdin)) }),
				...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
				// Only to a host that takes them: an older one would run a "detached" command as a foreground one anyway.
				...(controls ? { commandId: request.commandId } : {}),
				...(request.asRoot === true ? { user: "root" } : {}),
				...(request.machineAt === undefined ? {} : { machineAt: request.machineAt }),
			};
			if (controls && request.detached === true && request.commandId !== undefined) {
				let started: HostExecStatus;
				try {
					started = await call<HostExecStatus>(
						sandboxId,
						HostMethods.exec,
						{ ...params, detached: true },
						{ signal: request.signal, ...at },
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
				result = await call<HostExecResult>(sandboxId, HostMethods.exec, params, {
					signal: request.signal,
					// The command's own limit, and some for the answer to come back; with none, an hour.
					timeoutMs: request.timeoutMs === undefined ? 3_600_000 : request.timeoutMs + 10_000,
					...at,
				});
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
			const { at, controls } = await commandHost(sandboxId);
			if (!controls) throw new KantelError("not_supported", OLD_HOST_KILL);
			await callForCommand<{ killed: boolean }>(sandboxId, HostMethods.execKill, { commandId }, at);
		},
		keptCommands: {
			async result(sandboxId, commandId, how) {
				const { at, controls } = await commandHost(sandboxId, how);
				if (!controls) {
					throw new KantelError("not_supported", "This sandbox's host keeps no command results");
				}
				const waitMs = how?.waitMs;
				const onOutput = how?.onOutput;
				const status = await callForCommand<HostExecStatus>(
					sandboxId,
					HostMethods.execGet,
					{ commandId, ...(waitMs === undefined ? {} : { waitMs }), ...(onOutput === undefined ? {} : { tell: true }) },
					{
						signal: how?.signal,
						timeoutMs: waitMs === undefined ? undefined : waitMs + 15_000,
						onEvent:
							onOutput === undefined
								? undefined
								: ({ kind, stdoutBytes: stdout = 0, stderrBytes: stderr = 0 }) => {
										if (kind !== HOST_EVENT_EXEC_MORE || !Number.isSafeInteger(stdout) || !Number.isSafeInteger(stderr))
											return;
										onOutput({ stdout, stderr });
									},
						...at,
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
			async output(sandboxId, commandId, stream, range, signal) {
				const { hostId, placed } = await tierOf(sandboxId);
				const features = await featuresOf(hostId);
				if (!features.includes(HOST_FEATURES.execOutput)) {
					throw new KantelError("not_supported", "This sandbox's host keeps no command output past its result");
				}
				const tail = range.last !== undefined && range.last > 0 && features.includes(HOST_FEATURES.execOutputTail);
				const answer = await callForCommand<HostExecOutput>(
					sandboxId,
					HostMethods.execOutput,
					tail
						? { commandId, stream, last: Math.min(range.last, HOST_EXEC_OUTPUT_MAX_READ) }
						: { commandId, stream, offset: range.offset, length: Math.min(range.length, HOST_EXEC_OUTPUT_MAX_READ) },
					{ signal, hostId, placed },
				);
				// Decode only if a caller reads `.bytes` (e.g. UTF-8); `encoding=base64` and `follow` pass `answer.data` through.
				let decoded: Uint8Array | undefined;
				return {
					get bytes() {
						if (decoded === undefined) decoded = fromBase64(answer.data);
						return decoded;
					},
					base64: answer.data,
					offset: answer.offset,
					size: answer.size,
					ended: answer.ended === true,
					truncated: answer.truncated === true,
					limit: answer.limit,
				};
			},
		},
		// Asked of a host that says it lists them; one from before it could isn't asked. An isolate's, and a sandbox's
		// whose guest agent is older, are the host's `unsupported`, so `not_supported` here too.
		async processes(sandboxId, limit): Promise<BackendProcessList> {
			const { hostId, placed } = await tierOf(sandboxId);
			if (!(await featuresOf(hostId)).includes(HOST_FEATURES.processes)) {
				throw new KantelError("not_supported", "This sandbox's host can't list its processes");
			}
			const list = await call<HostProcessList>(sandboxId, HostMethods.processes, { limit }, { placed });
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
		async usage(sandboxId, signal) {
			const { tier, placed } = await tierOf(sandboxId, signal);
			if (tier !== "microvm") throw new KantelError("not_supported", "An isolate reports no usage");
			if (signal?.aborted) throw new KantelError("aborted", "The usage reading was aborted");
			const { stdout } = await call<{ stdout: string }>(
				sandboxId,
				"sandbox.exec",
				{
					command: "cat /proc/loadavg; nproc; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo",
				},
				{ placed, signal },
			);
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
