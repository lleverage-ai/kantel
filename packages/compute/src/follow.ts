/**
 * Held follows of commands (`GET …/commands/{commandId}/follow`): one call that answers with a command's state and what
 * is new of its output once there is something to say, so following a quiet command costs a few calls a minute.
 *
 * - **Its end** wakes a held call at once: this gateway's own record of it (`wake`), or, for a command another gateway
 *   started or this one started before a restart, one `keptCommands.result` held by its host, shared by its followers here
 *   and kept between their calls. A record another gateway wrote (a kill, a stop) is seen within `RECHECK_MS`.
 * - **Its output** wakes it too where its host says how much there is on that shared wait (`onOutput`: sizes, never the
 *   output): its host is looked at then, and otherwise hardly at all. A host that says nothing is looked at while a call
 *   is held, about once a second while output comes and less and less often to once in `LOOK_MAX_MS` while none does. The
 *   pace is the command's (`Watch`), not the call's: a client that calls again at once, or many of them, don't quicken it.
 * - **A look** is one `keptCommands.result` while the output is small (both streams, and the end, in one call), and past
 *   `SMALL_OUTPUT` a `keptCommands.output` of each stream from the follower's own offset, so none already sent is read
 *   again.
 * - **Who is told:** whatever came of the wait is its caller's only if they may still see it, read after it came
 *   (`Held.checked`). A call with nothing new says no more than it could as it began, and reads nothing for it. A
 *   check reads the command without its output, which is read whole once, as it ends.
 * - **What it costs:** at most `FOLLOWS_PER_SANDBOX` and `FOLLOWS_PER_CALLER` held here at once. None waits past its
 *   client's disconnect, its `waitMs`, or this gateway's close, and what is under way at its `waitMs` (a look, the read of
 *   its caller's access) has `LAST_MS` more, whatever its host has yet to answer (`Lifetime`).
 */
import type { computeSchema } from "@kantel/api";
import { KantelError } from "@kantel/contracts";
import type { CommandOutputPart, CommandProgress, ExecResult, FileRange, SandboxBackend } from "./backend.ts";
import { isCommandProgress } from "./backend.ts";
import { outputUnkept, recordedSize, type SizedCommand } from "./commands/command-output.ts";
import type { StoredCommand, StoredSandbox } from "./store.ts";
import { recordHeld } from "./timing.ts";
import { bytesToBase64, notFound } from "./util.ts";

export const FOLLOWS_PER_SANDBOX = 32;
export const FOLLOWS_PER_CALLER = 256;

/** Before a command's first output, in its first second. */
const LOOK_FIRST_MS = 200;
/** After a look that found some: what comes in that time goes in one answer. */
const LOOK_AGAIN_MS = 1_000;
/** After one that found none, at first. */
const LOOK_MS = 500;
/** While none comes: a quarter of the time since the last, up to this. */
const LOOK_MAX_MS = 2_000;
/** While its host says when there is more: in case a word of it was lost, and how soon after a look the next may be. */
const LOOK_TOLD_MS = 30_000;
const LOOK_TOLD_AGAIN_MS = 200;
/** The most of a stream a look may leave: the start of a UTF-8 sequence whose rest hasn't come. */
const PARTIAL_BYTES = 3;
/** How long a call may last that waits for nothing (`waitMs` 0) and looks once. */
const LOOK_ONCE_MS = 5_000;
/** How long what is under way as a call's `waitMs` ends has to finish, so what it finds isn't left for the next call. */
const LAST_MS = 1_000;
/** How often a held call reads its caller's access and the command's record again. */
const RECHECK_MS = 5_000;
/** The most output, in bytes, a look reads whole rather than by range. */
const SMALL_OUTPUT = 32 * 1024;
/** How often, at most, output seen is written to the command's record: small output, and larger. */
const RECORD_MS = 5_000;
const RECORD_LARGE_MS = 15_000;
/** The most of a stream one answer carries. */
const MAX_PART = 1024 * 1024;
/** How long a host holds the shared wait for a command's end, and how soon it may be asked again. */
const END_WAIT_MS = 30_000;
const END_AGAIN_MS = 5_000;
/** How long a command no one follows is remembered, for its pace. */
const FORGET_MS = 60_000;

const recordEvery = (size: number): number => (size > SMALL_OUTPUT ? RECORD_LARGE_MS : RECORD_MS);

type Stream = "stdout" | "stderr";
const STREAMS: readonly Stream[] = ["stdout", "stderr"];

/** The bytes a follower has of each stream it asked for. */
export type FollowOffsets = { readonly [stream in Stream]?: number };

export interface FollowedCommand {
	/** Whole once it has ended. */
	readonly command: SizedCommand | StoredCommand;
	readonly stdout?: computeSchema.CommandOutput;
	readonly stderr?: computeSchema.CommandOutput;
}

export interface CommandFollowsOptions {
	readonly backend: SandboxBackend;
	/** Aborted as the gateway closes: held calls answer with what they have. */
	readonly closed: AbortSignal;
	/** Whether this gateway waits for the command's end itself, and will `wake` its followers. */
	readonly awaited: (commandId: string) => boolean;
	/**
	 * A running command as its backend has it now, its end recorded. Output so far is given to `progress`, which says
	 * whether to record it too; not called where the backend can't say.
	 */
	readonly fetched: (
		command: SizedCommand,
		progress: (progress: CommandProgress) => boolean,
		signal: AbortSignal,
	) => Promise<SizedCommand>;
	/** A command with its output, as its record holds it. */
	readonly whole: (commandId: string) => Promise<StoredCommand | undefined>;
	/** A part of a stream as a command's record holds it. */
	readonly recorded: (command: StoredCommand, stream: Stream, range: FileRange) => CommandOutputPart;
	readonly now: () => number;
}

export interface FollowRequest {
	readonly caller: string;
	/** The sandbox and command as the caller may see them now, checked again while it is held; it throws once they may not. */
	readonly read: () => Promise<{ readonly sandbox: StoredSandbox; readonly command: SizedCommand }>;
	/** The same check of the caller alone: it throws once they may not see them. */
	readonly check: () => Promise<unknown>;
	readonly offsets: FollowOffsets;
	/** Only its end is waited for: more output is no reason to answer before that. */
	readonly outputAtEnd?: boolean;
	readonly waitMs: number;
	/** The request's: the call is let go once its client has gone. */
	readonly signal: AbortSignal;
}

export interface CommandFollows {
	follow(request: FollowRequest): Promise<FollowedCommand>;
	/** Wakes a command's followers here: its record says it ended. */
	wake(commandId: string): void;
	/** How many calls are held now, for tests. */
	readonly held: number;
}

/** What this gateway knows of a followed command, across its followers' calls. */
interface Watch {
	followers: number;
	readonly wakes: Set<() => void>;
	usedAt: number;
	lookedAt: number;
	/** When a look last found more output; the command's start before that. */
	foundAt: number;
	/** The last look found some. */
	found: boolean;
	/** Each stream's bytes, as last seen. */
	size: { stdout: number; stderr: number };
	/** Each stream's bytes as its host last said on the wait for its end; absent, it says nothing. */
	told?: { readonly stdout: number; readonly stderr: number };
	/** Its host held a wait and said nothing. */
	mute: boolean;
	/** Its sandbox reads no output by range: the output its record holds is all there is. */
	unranged: boolean;
	/** Its backend didn't say its output so far when last asked (an isolate, a host out of reach). */
	silent: boolean;
	recordedAt: number;
	/** There is output its record doesn't have; and its record can hold no more. */
	unrecorded: boolean;
	full: boolean;
	/** The shared wait for its end, and when it may next be asked. */
	ending: boolean;
	endAgainAt: number;
	/** Its backend said it ended, or that it no longer knows it. */
	ended: boolean;
	/** How many times its record was said to have changed (`wake`): a follower that saw fewer reads it again. */
	changes: number;
}

/** What a held call came to. */
interface Held {
	readonly followed: FollowedCommand;
	/** Nothing to tell, or its caller's access was read after all of it came: it needn't be read again. */
	readonly checked: boolean;
}

type Parts = { [stream in Stream]?: CommandOutputPart };

/** How long a held call may last: `signal` is aborted once it is over, which ends its reads of the host too. */
interface Lifetime {
	readonly signal: AbortSignal;
	/** `work`'s answer, or `otherwise` if the call is over first. */
	within<T>(work: Promise<T>, otherwise: T): Promise<T>;
	end(): void;
}

/** Whether text stands for its stream's own bytes: U+FFFD may be bytes that weren't UTF-8, so offsets in it wouldn't be theirs. */
const exact = (output: { readonly stdout: string; readonly stderr: string; readonly truncated?: boolean }): boolean =>
	output.truncated !== true && !output.stdout.includes("\uFFFD") && !output.stderr.includes("\uFFFD");

export function createCommandFollows(options: CommandFollowsOptions): CommandFollows {
	const { backend, closed } = options;
	const watches = new Map<string, Watch>();
	const bySandbox = new Map<string, number>();
	const byCaller = new Map<string, number>();
	let held = 0;

	const count = (counts: Map<string, number>, key: string, by: 1 | -1) => {
		const next = (counts.get(key) ?? 0) + by;
		if (next === 0) counts.delete(key);
		else counts.set(key, next);
	};

	function watchOf(command: SizedCommand): Watch {
		const at = Date.now();
		for (const [id, watch] of watches) {
			if (watch.followers === 0 && at - watch.usedAt > FORGET_MS) watches.delete(id);
		}
		let watch = watches.get(command.id);
		if (watch === undefined) {
			const startedAt = at - Math.max(0, options.now() - command.startedAt);
			watch = {
				followers: 0,
				wakes: new Set(),
				usedAt: at,
				lookedAt: startedAt,
				foundAt: startedAt,
				found: false,
				size: { stdout: 0, stderr: 0 },
				mute: false,
				unranged: false,
				silent: false,
				recordedAt: at,
				unrecorded: false,
				full: false,
				ending: false,
				endAgainAt: 0,
				ended: false,
				changes: 0,
			};
			watches.set(command.id, watch);
		}
		return watch;
	}

	/** Over at the client's going, the gateway's close, or once `waitMs` and what is then under way have had their time. */
	function lifetimeOf(request: FollowRequest): Lifetime {
		const over = new AbortController();
		const stop = () => over.abort();
		const timer = setTimeout(stop, request.waitMs === 0 ? LOOK_ONCE_MS : request.waitMs + LAST_MS);
		const ended = new Promise<void>((resolve) =>
			over.signal.addEventListener("abort", () => resolve(), { once: true }),
		);
		for (const signal of [request.signal, closed]) {
			if (signal.aborted) stop();
			signal.addEventListener("abort", stop, { once: true });
		}
		return {
			signal: over.signal,
			within: (work, otherwise) => Promise.race([work, ended.then(() => otherwise)]),
			end() {
				clearTimeout(timer);
				for (const signal of [request.signal, closed]) signal.removeEventListener("abort", stop);
			},
		};
	}

	/** When the command is next looked at for a follower with these offsets. */
	function nextLook(watch: Watch, offsets: FollowOffsets): number {
		// More was seen than this follower has: read at once.
		const behind = STREAMS.some((stream) => (offsets[stream] ?? Number.POSITIVE_INFINITY) < watch.size[stream]);
		const { told } = watch;
		if (told !== undefined) {
			if (behind) return watch.lookedAt + LOOK_TOLD_AGAIN_MS;
			// The last look didn't find all its host had: it failed, or its host keeps more than can be read.
			const missed = STREAMS.some((stream) => watch.size[stream] + PARTIAL_BYTES < told[stream]);
			if (missed) return watch.lookedAt + LOOK_MAX_MS;
			// The last of a burst is still to be put in its record.
			const { stdout, stderr } = watch.size;
			const recordAt = watch.recordedAt + recordEvery(stdout + stderr);
			return watch.unrecorded ? Math.max(watch.lookedAt + LOOK_MAX_MS, recordAt) : watch.lookedAt + LOOK_TOLD_MS;
		}
		if (behind) return 0;
		const quiet = Date.now() - watch.foundAt;
		if (watch.silent) return watch.lookedAt + Math.min(Math.max(quiet, LOOK_MS), RECHECK_MS);
		if (watch.size.stdout + watch.size.stderr === 0 && quiet < 1_000) return watch.lookedAt + LOOK_FIRST_MS;
		if (watch.found) return watch.lookedAt + LOOK_AGAIN_MS;
		return watch.lookedAt + Math.min(Math.max(quiet / 4, LOOK_MS), LOOK_MAX_MS);
	}

	/** Takes in how much of a stream there is now, waking the followers that have less. */
	function seen(watch: Watch, sizes: { readonly [stream in Stream]?: number }): void {
		const grew = STREAMS.some((stream) => (sizes[stream] ?? 0) > watch.size[stream]);
		watch.size = { stdout: sizes.stdout ?? watch.size.stdout, stderr: sizes.stderr ?? watch.size.stderr };
		if (!grew) {
			watch.found = false;
			return;
		}
		watch.found = true;
		watch.foundAt = Date.now();
		watch.unrecorded = !watch.full;
		for (const wake of [...watch.wakes]) wake();
	}

	const answerOf = (commandId: string, stream: Stream, part: CommandOutputPart): computeSchema.CommandOutput => ({
		commandId,
		stream,
		encoding: "base64",
		content: part.base64 ?? bytesToBase64(part.bytes),
		offset: part.offset,
		size: part.size,
		ended: part.ended,
		truncated: part.truncated,
		limit: part.limit,
	});

	/** Each stream asked for, by range from its offset; a stream that can't be read now is left out, one never kept throws. */
	async function byRange(command: SizedCommand, offsets: FollowOffsets, signal: AbortSignal): Promise<Parts> {
		const parts: Parts = {};
		await Promise.all(
			STREAMS.map(async (stream) => {
				const offset = offsets[stream];
				if (offset === undefined) return;
				try {
					const range = { offset, length: MAX_PART };
					parts[stream] = await backend.keptCommands?.output(command.sandboxId, command.id, stream, range, signal);
				} catch (error) {
					if (outputUnkept(error)) throw error;
				}
			}),
		);
		return parts;
	}

	/**
	 * `byRange`, the sizes it saw taken in, or undefined where the sandbox keeps no output to read so. A stream that
	 * couldn't be read counts as empty: what was seen of it before is no reason to look again at once.
	 */
	async function rangesOf(
		command: SizedCommand,
		watch: Watch,
		offsets: FollowOffsets,
		signal: AbortSignal,
	): Promise<Parts | undefined> {
		if (backend.keptCommands === undefined || watch.unranged) return undefined;
		let parts: Parts;
		try {
			parts = await byRange(command, offsets, signal);
		} catch {
			watch.unranged = true;
			return undefined;
		}
		// Given up on: what it didn't read says nothing of the command, for its other followers.
		if (signal.aborted) return parts;
		const sizeOf = (stream: Stream) => (offsets[stream] === undefined ? undefined : (parts[stream]?.size ?? 0));
		seen(watch, { stdout: sizeOf("stdout"), stderr: sizeOf("stderr") });
		return parts;
	}

	/**
	 * Looks at a running command once: as it is then (ended, perhaps), and each stream there is more of, or, with `all`, each
	 * that could be read. Its record is brought up to date from what is read whole, each `RECORD_MS` or so while its output
	 * grows.
	 */
	async function look(
		sandbox: StoredSandbox,
		command: SizedCommand,
		watch: Watch,
		offsets: FollowOffsets,
		signal: AbortSignal,
		all: boolean,
	): Promise<FollowedCommand> {
		watch.lookedAt = Date.now();
		const ranged = sandbox.type !== "isolate";
		const large = watch.size.stdout + watch.size.stderr > SMALL_OUTPUT;
		const recordDue = (size: number) => Date.now() - watch.recordedAt >= recordEvery(size);
		if (ranged && large && !(watch.unrecorded && recordDue(watch.size.stdout + watch.size.stderr))) {
			const parts = await rangesOf(command, watch, offsets, signal);
			// Its sandbox says it ended: read whole below, which records its end.
			if (parts !== undefined && !STREAMS.some((stream) => parts[stream]?.ended === true)) {
				return { command, ...fresh(command.id, parts, offsets, all) };
			}
		}
		const told: { progress?: CommandProgress; recorded?: boolean; kept?: boolean } = {};
		const current = await options.fetched(
			command,
			(progress) => {
				const size = progress.stdout.length + progress.stderr.length;
				const more = size > recordedSize(command);
				told.progress = progress;
				told.recorded = more && recordDue(size);
				told.kept = !more;
				if (told.recorded) watch.recordedAt = Date.now();
				return told.recorded;
			},
			signal,
		);
		if (current.state !== "running" || signal.aborted) return { command: current };
		const { progress } = told;
		watch.silent = progress === undefined;
		if (progress === undefined) {
			watch.size = { stdout: 0, stderr: 0 };
			watch.found = false;
			return { command: current };
		}
		// Text that isn't its bytes gives no offsets in them: read by range, where its sandbox keeps them.
		let parts = ranged && !exact(progress) ? await rangesOf(current, watch, offsets, signal) : undefined;
		if (parts === undefined) {
			const so: StoredCommand = { ...current, ...progress, state: "running", truncated: progress.truncated === true };
			const read = (stream: Stream) => options.recorded(so, stream, { offset: offsets[stream] ?? 0, length: MAX_PART });
			parts = { stdout: read("stdout"), stderr: read("stderr") };
			seen(watch, { stdout: parts.stdout?.size, stderr: parts.stderr?.size });
		}
		if (told.recorded === true) {
			watch.unrecorded = false;
			watch.full = progress.truncated === true;
		} else if (told.kept === true) watch.unrecorded = false;
		return { command: current, ...fresh(current.id, parts, offsets, all) };
	}

	/** The streams asked for that have more than their offset, or with `all`, that were read. */
	function fresh(commandId: string, parts: Parts, offsets: FollowOffsets, all: boolean): Pick<FollowedCommand, Stream> {
		const more: { [stream in Stream]?: computeSchema.CommandOutput } = {};
		for (const stream of STREAMS) {
			const part = parts[stream];
			if (offsets[stream] === undefined || part === undefined) continue;
			const hasBytes = part.base64 !== undefined ? part.base64.length > 0 : part.bytes.byteLength > 0;
			if (hasBytes || all) more[stream] = answerOf(commandId, stream, part);
		}
		return more;
	}

	/** Whether an ended command's record doesn't hold all of its streams as they were, and its sandbox may. */
	const keptBySandbox = (sandbox: StoredSandbox, command: StoredCommand): boolean =>
		!((command.state === "exited" || command.state === "timed_out") && exact(command)) &&
		sandbox.type !== "isolate" &&
		backend.keptCommands !== undefined;

	/**
	 * An ended command's streams from their offsets: from its record, else from its sandbox while it runs
	 * (`keptBySandbox`), as `readCommandOutput` reads them. One that can't be read now is left out.
	 */
	async function atEnd(
		sandbox: StoredSandbox,
		{ id }: SizedCommand,
		offsets: FollowOffsets,
		signal: AbortSignal,
	): Promise<FollowedCommand> {
		const command = await options.whole(id);
		// Gone with its sandbox since it was read.
		if (command === undefined) throw notFound("command");
		const answer: { [stream in Stream]?: computeSchema.CommandOutput } = {};
		let parts: Parts | undefined;
		if (keptBySandbox(sandbox, command)) {
			parts = {};
			if (sandbox.state === "running") {
				try {
					parts = await byRange(command, offsets, signal);
				} catch {
					parts = undefined;
				}
			}
		}
		for (const stream of STREAMS) {
			const offset = offsets[stream];
			if (offset === undefined) continue;
			const part =
				parts === undefined ? options.recorded(command, stream, { offset, length: MAX_PART }) : parts[stream];
			if (part !== undefined) answer[stream] = answerOf(command.id, stream, part);
		}
		return { command, ...answer };
	}

	/**
	 * Has the command's host hold a call for its end, and say meanwhile how much output there is: one at a time however
	 * many follow it, and let run on between their calls, since a host isn't told when a wait for it is given up. Where
	 * this gateway waits for the end already, only for a follower that wants output, from a host that says.
	 */
	function awaitEnd(command: SizedCommand, watch: Watch, wanted: boolean): void {
		const { keptCommands } = backend;
		if (watch.ending || keptCommands === undefined) return;
		if (options.awaited(command.id) && (!wanted || watch.mute)) return;
		if (Date.now() < watch.endAgainAt) return;
		watch.ending = true;
		watch.endAgainAt = Date.now() + END_AGAIN_MS;
		let said = false;
		const onOutput = (sizes: { readonly stdout: number; readonly stderr: number }) => {
			said = true;
			watch.told = sizes;
			seen(watch, {
				stdout: Math.max(sizes.stdout, watch.size.stdout),
				stderr: Math.max(sizes.stderr, watch.size.stderr),
			});
		};
		const told = (result: ExecResult | CommandProgress | undefined) => {
			watch.ending = false;
			// One answered well before its time (its command was starting) says nothing of its host.
			watch.mute = !said && Date.now() >= watch.endAgainAt;
			if (result === undefined || isCommandProgress(result)) {
				// Asked again at once by a host that says, so nothing it has to say between two waits comes late.
				if (said && watch.followers > 0 && !closed.aborted) awaitEnd(command, watch, wanted);
				if (!watch.ending) watch.told = undefined;
				return;
			}
			watch.told = undefined;
			if (options.awaited(command.id)) return;
			watch.ended = true;
			for (const wake of [...watch.wakes]) wake();
		};
		keptCommands
			.result(command.sandboxId, command.id, { waitMs: END_WAIT_MS, signal: closed, onOutput })
			.then(told, (error: unknown) => {
				watch.ending = false;
				watch.told = undefined;
				// Its host no longer knows it: whether that is its end is `fetched`'s to say, as for `getCommand`.
				if (!(error instanceof KantelError && error.code === "not_found")) return;
				watch.ended = true;
				for (const wake of [...watch.wakes]) wake();
			});
	}

	/** Waits until `at`, or until the watch is woken or the call is over. */
	const pause = (watch: Watch, at: number, over: AbortSignal): Promise<void> =>
		new Promise<void>((resolve) => {
			if (over.aborted) return resolve();
			const done = () => {
				clearTimeout(timer);
				watch.wakes.delete(done);
				over.removeEventListener("abort", done);
				resolve();
			};
			const timer = setTimeout(done, Math.max(0, at - Date.now()));
			watch.wakes.add(done);
			over.addEventListener("abort", done, { once: true });
		});

	async function holding(
		request: FollowRequest,
		first: { sandbox: StoredSandbox; command: SizedCommand },
		watch: Watch,
		life: Lifetime,
	): Promise<Held> {
		const { offsets } = request;
		const wanted = request.outputAtEnd !== true && STREAMS.some((stream) => offsets[stream] !== undefined);
		const until = Date.now() + request.waitMs;
		const nothing: Held = { followed: { command: first.command }, checked: true };
		let { sandbox, command } = first;
		let readAt = Date.now();
		let changes = watch.changes;
		for (;;) {
			// Its record read again when it is said to have changed here, and now and then for what no one says: its caller's
			// access, and another gateway's kill or stop.
			let read = false;
			if (watch.changes !== changes || (Date.now() - readAt >= RECHECK_MS && Date.now() < until)) {
				changes = watch.changes;
				readAt = Date.now();
				const again = await life.within(request.read(), undefined);
				if (again === undefined) return nothing;
				({ sandbox, command } = again);
				read = true;
			}
			if (command.state !== "running") {
				const followed = await life.within(atEnd(sandbox, command, offsets, life.signal), { command });
				// Its record answered, just read with its caller's access; what its sandbox was waited for is checked after.
				const whole = "stdout" in followed.command ? followed.command : undefined;
				return { followed, checked: read && whole !== undefined && !keptBySandbox(sandbox, whole) };
			}
			if (life.signal.aborted) return nothing;
			if (watch.ended) {
				// Recorded now, or, where its end can't be yet (its sandbox moving, say), left for the next wait to say again.
				watch.ended = false;
				command = await life.within(
					options.fetched(command, () => false, life.signal),
					command,
				);
				// Another gateway may have recorded the end first (so `settleCommand` didn't wake this gateway's watch): wake
				// sibling followers waiting on the same command.
				if (command.state !== "running") {
					watch.changes++;
					for (const wake of [...watch.wakes]) wake();
				}
				continue;
			}
			if (wanted && (request.waitMs === 0 || Date.now() >= nextLook(watch, offsets))) {
				// One that waits for nothing is told of a stream with nothing new, as it can't tell that from one not read.
				const looked = await life.within(look(sandbox, command, watch, offsets, life.signal, request.waitMs === 0), {
					command,
				});
				command = looked.command;
				if (command.state !== "running") continue;
				if (looked.stdout !== undefined || looked.stderr !== undefined) return { followed: looked, checked: false };
			}
			if (Date.now() >= until || life.signal.aborted) return nothing;
			awaitEnd(command, watch, wanted);
			// Said while it was looked at.
			if (watch.ended || watch.changes !== changes) continue;
			const next = wanted ? nextLook(watch, offsets) : Number.POSITIVE_INFINITY;
			const heldAt = performance.now();
			await pause(watch, Math.min(until, readAt + RECHECK_MS, next), life.signal);
			recordHeld(performance.now() - heldAt);
		}
	}

	return {
		async follow(request) {
			const first = await request.read();
			if (first.command.state !== "running") {
				const { sandbox, command } = first;
				const life = lifetimeOf(request);
				const ended = life.within(atEnd(sandbox, command, request.offsets, life.signal), { command });
				return await ended.finally(() => life.end());
			}
			const { sandboxId } = first.command;
			if ((bySandbox.get(sandboxId) ?? 0) >= FOLLOWS_PER_SANDBOX) {
				throw new KantelError(
					"exhausted",
					`${FOLLOWS_PER_SANDBOX} calls already follow this sandbox's commands; get the command every few seconds instead`,
				);
			}
			if ((byCaller.get(request.caller) ?? 0) >= FOLLOWS_PER_CALLER) {
				throw new KantelError(
					"exhausted",
					`You already have ${FOLLOWS_PER_CALLER} calls following commands; get the command every few seconds instead`,
				);
			}
			const watch = watchOf(first.command);
			watch.followers++;
			held++;
			count(bySandbox, sandboxId, 1);
			count(byCaller, request.caller, 1);
			const life = lifetimeOf(request);
			try {
				const { followed, checked } = await holding(request, first, watch, life);
				if (checked) return followed;
				// Over before their access is known, the call says no more than it could as it began.
				return await life.within(
					request.check().then(() => followed),
					{ command: first.command },
				);
			} finally {
				life.end();
				watch.followers--;
				watch.usedAt = Date.now();
				held--;
				count(bySandbox, sandboxId, -1);
				count(byCaller, request.caller, -1);
			}
		},
		wake(commandId) {
			const watch = watches.get(commandId);
			if (watch === undefined) return;
			watch.changes++;
			for (const wake of [...watch.wakes]) wake();
		},
		get held() {
			return held;
		},
	};
}
