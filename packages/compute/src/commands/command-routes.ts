/** The commands' routes: run, listed, read, followed and killed. */
import { computeSchema, type RouteHandlers, type SignedInComputeRoutes } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { Activity } from "../activity.ts";
import { encodeGrantee, type Principal } from "../auth.ts";
import type { CommandOutputPart, CommandOutputRange, ExecResult, SandboxBackend } from "../backend.ts";
import type { CommandFollows } from "../follow.ts";
import { decodeUtf8, MAX_FILE_BYTES } from "../guest-calls.ts";
import type { Idempotency } from "../idempotency.ts";
import { delay } from "../not-running.ts";
import { encodeNewestCursor, parseNewestCursor } from "../paging.ts";
import type { SandboxAccess } from "../sandbox-access.ts";
import type { ComputeStore, StoredCommand, StoredSandbox } from "../store.ts";
import type { Upgrades } from "../upgrades.ts";
import { bytesToBase64, messageOf, notFound, randomId } from "../util.ts";
import { type CommandEnds, RERUN_CLAIM_MS } from "./command-ends.ts";
import type { CommandKills } from "./command-kills.ts";
import { listed, outputUnkept, recordedOutput } from "./command-output.ts";
import type { CommandResults } from "./command-results.ts";
import type { CommandRuns } from "./command-runs.ts";
import type { CommandViews } from "./command-views.ts";

type MemberRole = computeSchema.MemberRole;

/** The most a list of commands answers, in bytes of JSON, but for the command that takes it there. */
const LIST_MAX_BYTES = 4 * 1024 * 1024;

type CommandRoutes =
	| "runCommand"
	| "listCommands"
	| "getCommand"
	| "readCommandOutput"
	| "followCommand"
	| "killCommand";

export type CommandHandlers = Pick<RouteHandlers<SignedInComputeRoutes, Principal>, CommandRoutes>;

export interface CommandRoutesOptions {
	readonly store: ComputeStore;
	readonly backend: SandboxBackend;
	readonly now: () => number;
	/** How often a sandbox another gateway is changing is read again. */
	readonly startPollMs: number;
	readonly access: Pick<SandboxAccess, "recordedFor" | "requireRunning" | "sandboxFor" | "sandboxStillFor">;
	readonly activity: Pick<Activity, "noteActivity">;
	readonly once: Idempotency["once"];
	/** The commands this gateway is waiting for, and what ends each wait. */
	readonly running: Map<string, AbortController>;
	readonly follows: Pick<CommandFollows, "follow">;
	readonly views: CommandViews;
	readonly ends: Pick<CommandEnds, "endedWithMemory">;
	readonly results: Pick<CommandResults, "fetchedCommand" | "reconciledCommands">;
	readonly kills: Pick<CommandKills, "killStored">;
	readonly runs: CommandRuns;
}

/** The routes, given what upgrades an isolate whose command needed a microVM (`Commands.handlers`). */
export function createCommandHandlers(
	options: CommandRoutesOptions,
): (upgradeIsolate: Upgrades["upgradeIsolate"]) => CommandHandlers {
	const { store, backend, now, startPollMs, once, running: runningCommands, follows } = options;
	const { recordedFor, requireRunning, sandboxFor, sandboxStillFor } = options.access;
	const { noteActivity } = options.activity;
	const { statusView, commandView } = options.views;
	const { endedWithMemory } = options.ends;
	const { fetchedCommand, reconciledCommands } = options.results;
	const { killStored } = options.kills;
	const { runCommandOnce } = options.runs;

	/** A command and its sandbox for a call held on them (`follows`), read and answered as its caller may see them each time. */
	function followedBy(
		principal: Principal,
		sandboxId: string,
		commandId: string,
		/** Just started and authorised by `runCommand`: used for the immediate first read while it still runs here. */
		initial?: { readonly sandbox: StoredSandbox; readonly role: MemberRole; readonly command: StoredCommand },
	) {
		let reader:
			| { readonly principal: Principal; readonly role: MemberRole; readonly sandbox: StoredSandbox }
			| undefined;
		let seed = initial;
		const check = async (): Promise<StoredSandbox> => {
			// Read again while the call is held, it is for the caller as they are now, as `watchEvents` checks: one whose
			// key or token was revoked or has run out, or whose sign-in has ended, is told no more.
			const { sandbox, ...current } =
				reader === undefined
					? { principal, ...(await sandboxFor(principal, sandboxId, "exec")) }
					: await sandboxStillFor(principal, { id: sandboxId, accountId: reader.sandbox.accountId }, "exec");
			reader = { ...current, sandbox };
			return sandbox;
		};
		const read = async () => {
			const seeded = seed;
			seed = undefined;
			if (seeded !== undefined && runningCommands.has(commandId)) {
				reader = { principal, role: seeded.role, sandbox: seeded.sandbox };
				noteActivity(seeded.sandbox.id);
				return { sandbox: seeded.sandbox, command: seeded.command };
			}
			const [sandbox, stored] = await Promise.all([check(), store.commandHead(commandId)]);
			if (stored === undefined || stored.sandboxId !== sandbox.id) throw notFound("command");
			const command = (await endedWithMemory(stored, sandbox).catch(() => undefined)) ?? stored;
			// Followed, it is a use of its sandbox for as long as the call is held, written no more often than any.
			if (command.state === "running") noteActivity(sandbox.id);
			return { sandbox, command };
		};
		/** Its answer, for the caller as they were last read. */
		const view = <V>(as: (sandbox: StoredSandbox, principal: Principal, role: MemberRole) => V): V => {
			if (reader === undefined) throw notFound("command");
			return as(reader.sandbox, reader.principal, reader.role);
		};
		return { check, read, view };
	}

	return (upgradeIsolate: Upgrades["upgradeIsolate"]): CommandHandlers => ({
		runCommand: async (principal, { params, body, idempotencyKey }, request) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "exec");
			const long = body.detached === true && sandbox.type !== "isolate";
			if (!long && (body.timeoutMs ?? 0) > computeSchema.RUN_MAX_TIMEOUT_MS) {
				throw new KantelError(
					"invalid",
					sandbox.type === "isolate"
						? "An isolate runs a command for at most 10 minutes: give a timeoutMs of at most 600000, or upgrade it to a microVM"
						: "timeoutMs is at most 600000 (10 minutes) for a command that is waited for: start a longer one detached",
				);
			}
			let startedCommand: StoredCommand | undefined;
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
					// Nothing more is done for a caller who may no longer run commands there, which an upgrade gives time for: the
					// first command then ends as it did.
					const refuseUnlessStill = () => sandboxStillFor(principal, sandbox, "exec");
					// Another command's upgrade under way (on another gateway, whose queue this one doesn't see): its outcome is
					// waited for as a command's is, start hold after start hold, for up to half the time a reader holds this
					// command's end for it (`RERUN_CLAIM_MS`), by the clock, then read again.
					const waitOutUpgrade = async () => {
						let latest = await store.sandboxes.get(sandbox.id);
						const waited = latest?.upgrading !== undefined;
						const until = Date.now() + RERUN_CLAIM_MS / 2;
						while (latest?.upgrading !== undefined && Date.now() < until) {
							await requireRunning(principal, latest, "exec").catch(() => delay(startPollMs).done);
							latest = await store.sandboxes.get(sandbox.id);
						}
						// Whatever the waits above were refused for.
						if (waited) await refuseUnlessStill();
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
							"exec",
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
					await refuseUnlessStill();
					// Run again only if it wasn't killed while its sandbox upgraded (the upgrade stands either way): its run
					// again's ID is written first, while it still runs, so a kill from then on reaches that run too.
					const rerunId = randomId("cmd");
					const fenced = await store.commands.update(command.id, (stored) =>
						stored.state === "running" ? { ...stored, rerunStarting: rerunId } : undefined,
					);
					if (fenced?.rerunStarting !== rerunId) return undefined;
					let sent = false;
					try {
						rerun = await runCommandOnce(
							principal,
							// On its new machine's host, not the isolate's.
							(await store.sandboxes.get(sandbox.id)) ?? sandbox,
							{ ...body, cwd: command.cwd },
							{ rerunOf: command.id, id: rerunId, sending: () => (sent = true) },
						);
					} catch (error) {
						// It didn't run, which the first command's end says.
						if (!sent) {
							const why = error instanceof KantelError ? error.message : "Kantel failed before it could start it";
							return { note: `kantel: the command couldn't be run again in the microVM: ${why}\n` };
						}
					}
					return { rerunAs: rerunId };
				};
				const first = await runCommandOnce(principal, sandbox, body, { beforeEnd });
				startedCommand = rerun ?? first;
				return commandView(startedCommand, sandbox, principal, role);
			});
			if (started.state !== "running" || body.detached !== true || (body.waitMs ?? 0) === 0) return started;
			// Held only once its start is kept under its key, so a retry after a dropped connection waits for the same command.
			// Whatever keeps it from being held (too many are), it has started: its caller follows it.
			const following = followedBy(
				principal,
				sandbox.id,
				started.id,
				startedCommand === undefined ? undefined : { sandbox, role, command: startedCommand },
			);
			const held = await follows
				.follow({
					caller: encodeGrantee(principal),
					read: following.read,
					check: following.check,
					offsets: {},
					waitMs: body.waitMs ?? 0,
					signal: request.signal,
				})
				.catch(() => undefined);
			// Still running, nothing was asked for its output: it is as it was answered when it started.
			const whole = held !== undefined && "stdout" in held.command ? held.command : undefined;
			return whole === undefined ? started : following.view((...reader) => commandView(whole, ...reader));
		},

		listCommands: async (principal, { params, query }) => {
			const { sandbox, role } = await recordedFor(principal, params.sandboxId);
			const { size, after, offset } = await parseNewestCursor(query.limit, query.cursor, (id) =>
				store.seqOf("commands", id, { sandboxId: sandbox.id }),
			);
			const outputBytes = query.outputBytes ?? computeSchema.LIST_OUTPUT_DEFAULT_BYTES;
			const named = (ids: string | undefined) => ids?.split(",").filter((id) => id !== "") ?? [];
			const page = await store.listCommandsPage(sandbox.id, {
				limit: size,
				after,
				offset,
				since: query.since,
				also: named(query.also),
				except: named(query.except),
				outputBytes,
				maxBytes: LIST_MAX_BYTES,
			});
			// A running command is brought up to date from its backend first, as getCommand does, or for a list without output
			// only its end is.
			const fetched = await reconciledCommands(page.items, { sandbox, endOnly: outputBytes === 0 });
			const items = await Promise.all(
				fetched.map((command, at) => {
					const item = command === page.items[at] ? command : listed(command, outputBytes);
					return commandView(item, sandbox, principal, role);
				}),
			);
			const last = page.next === undefined ? undefined : page.items.at(-1);
			return {
				items,
				...(last === undefined ? {} : { nextCursor: encodeNewestCursor({ at: last.startedAt, id: last.id }) }),
			};
		},
		getCommand: async (principal, { params }) => {
			const { sandbox, role } = await recordedFor(principal, params.sandboxId);
			const command = await store.commands.get(params.commandId);
			if (command === undefined || command.sandboxId !== sandbox.id) throw notFound("command");
			const fetched = await fetchedCommand(command, { sandbox });
			// Following a command that still runs (`kantel exec --attach`, an MCP client's `command_get`) is a use.
			if (fetched.state === "running" && sandbox.state !== "lost") noteActivity(sandbox.id);
			return commandView(fetched, sandbox, principal, role);
		},

		readCommandOutput: async (principal, { params, query }) => {
			const [{ sandbox }, head] = await Promise.all([
				recordedFor(principal, params.sandboxId),
				store.commandHead(params.commandId),
			]);
			if (head === undefined || head.sandboxId !== sandbox.id) throw notFound("command");
			const stream = query.stream ?? "stdout";
			const encoding = query.encoding ?? "utf8";
			const range = { offset: query.offset ?? 0, length: Math.min(query.length ?? MAX_FILE_BYTES, MAX_FILE_BYTES) };
			const partOf = async (
				read: (range: CommandOutputRange) => CommandOutputPart | Promise<CommandOutputPart>,
			): Promise<CommandOutputPart> => {
				const { last } = query;
				if (last === undefined) return read(range);
				const clamped = Math.min(last, MAX_FILE_BYTES);
				// Ask for the tail directly; an older host or backend that ignores `last` answers from offset 0 (which is
				// already the whole stream when `size <= clamped`), and only then do we make a second read from the tail.
				const start = await read({ offset: 0, length: clamped, last: clamped });
				return start.size <= clamped || start.offset > 0
					? start
					: read({ offset: start.size - clamped, length: clamped });
			};
			// Its sandbox may keep it all (a microVM's guest agent, on its disk), read while it runs, as files are: from there
			// whenever it can, so one reader's offsets stay the sandbox's bytes. Undefined where it keeps none (an older
			// kantel-host or guest agent), or none of this command (it ran on one).
			const read = sandbox.type === "isolate" ? undefined : backend.keptCommands?.output;
			const kept = async (): Promise<CommandOutputPart | undefined> => {
				if (read === undefined) return undefined;
				await requireRunning(principal, sandbox, "exec");
				try {
					return await partOf((part) => read(sandbox.id, head.id, stream, part));
				} catch (error) {
					if (outputUnkept(error)) return undefined;
					throw error;
				}
			};
			const running = sandbox.state === "running";
			const lost = sandbox.state === "lost";
			let part = running ? await kept() : undefined;
			if (part === undefined) {
				const stored = await store.commands.get(head.id);
				if (stored === undefined) throw notFound("command");
				const command = await fetchedCommand(stored, { sandbox });
				if (command.state === "running" && !lost) noteActivity(sandbox.id);
				// Stopped, the record answers for a command that exited (its end its backend's own) with none of it cut;
				// anything else needs the sandbox running. A record with U+FFFD may stand for bytes that weren't UTF-8 (its
				// host's JSON replaced them), so its offsets wouldn't be the sandbox's: it doesn't answer for it.
				const whole =
					(command.state === "exited" || command.state === "timed_out") &&
					!command.truncated &&
					!command.stdout.includes("\uFFFD") &&
					!command.stderr.includes("\uFFFD");
				// A lost one's record answers whatever it holds.
				if (!running && !whole && !lost) part = await kept();
				part ??= await partOf((range) => recordedOutput(command, stream, range));
			}
			return {
				commandId: head.id,
				stream,
				encoding,
				content:
					encoding === "base64"
						? (part.base64 ?? bytesToBase64(part.bytes))
						: decodeUtf8(part.bytes, `${head.id}'s ${stream}`),
				offset: part.offset,
				size: part.size,
				ended: part.ended,
				truncated: part.truncated,
				limit: part.limit,
			};
		},

		followCommand: async (principal, { params, query }, request) => {
			const following = followedBy(principal, params.sandboxId, params.commandId);
			const followed = await follows.follow({
				caller: encodeGrantee(principal),
				read: following.read,
				check: following.check,
				offsets: { stdout: query.stdoutOffset, stderr: query.stderrOffset },
				outputAtEnd: query.outputAtEnd === true,
				waitMs: query.waitMs ?? computeSchema.FOLLOW_DEFAULT_WAIT_MS,
				signal: request.signal,
			});
			return {
				command: await following.view((...reader) => statusView(followed.command, ...reader)),
				...(followed.stdout === undefined ? {} : { stdout: followed.stdout }),
				...(followed.stderr === undefined ? {} : { stderr: followed.stderr }),
			};
		},

		killCommand: async (principal, { params }) => {
			const { sandbox, role } = await sandboxFor(principal, params.sandboxId, "exec");
			const stored = await store.commands.get(params.commandId);
			if (stored === undefined || stored.sandboxId !== sandbox.id) throw notFound("command");
			return commandView(await killStored(sandbox.id, stored), sandbox, principal, role);
		},
	});
}
