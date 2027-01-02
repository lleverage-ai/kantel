/**
 * The control plane's half of a host's link held elsewhere (`held-link.ts`): a hub (`HostHub`) whose hosts are each
 * connected either here, over a socket handed to `accept`, or to a holder that took their link with `attach`. What the
 * holder's hub asks and says goes to the same `HostHubOptions` as a socket's would, so the service can't tell them apart.
 *
 * A host has one link: the newest, whichever way it came. A holder's lasts as long as its seat, and ends with the
 * session it was given over: calls in flight then fail as those of a dropped link do, to be asked again of its run.
 */
import type { BackendPlaced } from "@kantel/compute";
import { loggedAs } from "@kantel/contracts/failure-log";
import {
	type Answered,
	type Attached,
	createPump,
	fromLinkError,
	type HeldLink,
	keep,
	type LinkCall,
	type LinkOpen,
	type LinkStream,
	letGo,
	linkError,
	type Numbered,
	type Over,
	type Pump,
	type Seat,
	type SeatQuestion,
	type StreamDone,
	type StreamSaid,
} from "./held-link.ts";
import { HostCallError } from "./host-call-error.ts";
import { createHostHub, featuresSaid, type HostHub, type HostHubOptions } from "./hub.ts";
import type { CallOptions } from "./hub-calls.ts";
import { HOST_DISCONNECTED } from "./hub-connections.ts";
import type { FileStreamHandle, OpenOptions, PortSink } from "./hub-streams.ts";
import { shortId } from "./ids.ts";
import {
	HOST_CLOSE_PROTOCOL,
	HOST_CLOSE_REPLACED,
	HOST_CLOSE_SILENT,
	HOST_FEATURES,
	type HostDiskLocateParams,
	type HostHello,
} from "./protocol.ts";

/** Heartbeats a hub allows a host to miss by default (`HostHubOptions.heartbeatDeadlineMs`): a holder has one more. */
const HEARTBEATS_MISSED = 3;
/** How long a call that failed waits for word that its whole session did. */
const BROKEN_WORD_MS = 100;
/** What may wait to go to a stream's holder. */
const STREAM_WAITING_BYTES = 16 * 1024 * 1024;
const TAKEN_OVER: Over = { code: HOST_CLOSE_REPLACED, reason: "A newer connection for the host took over" };

export interface HeldHosts {
	readonly hub: HostHub;
	/** Takes the host's link from its holder, which checked nothing: the caller knows the host was let in. */
	attach(hostId: string, hello: HostHello, link: HeldLink): Promise<Attached>;
	/** Whether the host's link is with a holder now, connected or on its way to be. */
	held(hostId: string): boolean;
	/** How many seats have been welcomed here: taken before a placement is read, for `seat`. */
	moment(): number;
	/** The name of the host's seat, if it was welcomed by `moment`: what was read since then is no older than its hello. */
	seat(hostId: string, moment: number): string | undefined;
}

interface Held {
	readonly hostId: string;
	readonly name: string;
	readonly link: HeldLink;
	/** The run of the host it is of, from a host that keeps operations. */
	readonly run?: string;
	/** What its hello said its host can do. */
	readonly features: readonly string[];
	welcomed: boolean;
	/** How many had been, with it (`HeldHosts.moment`). */
	welcomedAt: number;
	over?: Over;
	/** Settles as the seat ends. */
	readonly ended: Promise<Over>;
	end(over: Over): void;
	heard(): void;
	/** Ends it once it has been silent for longer than `deadline`. */
	watch(deadline: number): void;
	/** Run as the seat ends: its calls' and streams'. A seat lasts for days, so each is taken off once it is done. */
	readonly atEnd: Set<() => void>;
}

export function createHeldHosts(hooks: HostHubOptions): HeldHosts {
	const seats = new Map<string, Held>();
	let welcomes = 0;
	const now = hooks.now ?? Date.now;
	const local = createHostHub({
		...hooks,
		// Its socket here gave way to a holder's link: a takeover isn't a disconnect.
		onDisconnected: (hostId) => {
			if (!seats.has(hostId)) hooks.onDisconnected?.(hostId);
		},
	});

	const seatOf = (hostId: string, hello: HostHello, given: HeldLink): Held => {
		const { kept: link, release } = keep(given);
		let settle: (over: Over) => void = () => undefined;
		const ended = new Promise<Over>((resolve) => {
			settle = resolve;
		});
		let heardAt = now();
		let silence: ReturnType<typeof setTimeout> | undefined;
		const features = featuresSaid(hello);
		const operations = features.includes(HOST_FEATURES.operations);
		const held: Held = {
			hostId,
			name: shortId("seat"),
			link,
			...(operations && typeof hello.run === "string" && hello.run !== "" ? { run: hello.run } : {}),
			features,
			welcomed: false,
			welcomedAt: 0,
			ended,
			atEnd: new Set(),
			watch: (deadline) => watch(deadline),
			heard() {
				heardAt = now();
			},
			end(over) {
				if (held.over !== undefined) return;
				held.over = over;
				if (silence !== undefined) clearTimeout(silence);
				settle(over);
				for (const end of [...held.atEnd]) end();
				release();
				if (seats.get(hostId) !== held) return;
				seats.delete(hostId);
				hooks.onDisconnected?.(hostId);
			},
		};
		const watch = (deadline: number) => {
			if (held.over !== undefined) return;
			silence = setTimeout(
				() => {
					const quiet = now() - heardAt;
					if (quiet < deadline) return watch(deadline);
					held.end({ code: HOST_CLOSE_SILENT, reason: `Nothing of the host for ${Math.round(quiet / 1000)} s` });
				},
				Math.max(1, deadline - (now() - heardAt)),
			);
		};
		link.over().then(
			(over) => held.end({ reason: over.reason }),
			() => held.end({ reason: "Whoever held the host's link is gone" }),
		);
		return held;
	};

	const lost = (held: Held, operation: boolean) =>
		new HostCallError(
			{
				code: "unavailable",
				message: `The host disconnected: ${held.over?.reason ?? "its link ended"}`,
				unanswered: true,
			},
			{ disconnected: true, ...(operation && held.run !== undefined ? { run: held.run } : {}) },
		);

	/** What `work`, sent to the holder, answers; it fails as a dropped link's call does if the seat ends first. */
	const answered = async <T>(held: Held, work: Promise<Answered<T>>, options: CallOptions): Promise<T> => {
		const { signal, operationId } = options;
		let stop: () => void = () => undefined;
		let ended: () => void = () => undefined;
		const without = new Promise<never>((_, reject) => {
			stop = () => reject(new HostCallError({ code: "timeout", message: "The call was aborted", unanswered: true }));
			ended = () => reject(lost(held, operationId !== undefined));
		});
		signal?.addEventListener("abort", stop, { once: true });
		held.atEnd.add(ended);
		if (held.over !== undefined) ended();
		const sent = work.catch(async (error: unknown): Promise<never> => {
			// Its session broke, which `over` is about to say too, or this call alone couldn't be carried.
			await new Promise((resolve) => setTimeout(resolve, BROKEN_WORD_MS));
			throw fromLinkError(linkError(error));
		});
		try {
			const answer = await Promise.race([sent, without]);
			if (!("error" in answer)) return answer.value;
			const { error } = answer;
			// Its host's link dropped there: the run it was sent to is this seat's.
			const again = error.disconnected === true && error.unanswered === true && operationId !== undefined;
			throw fromLinkError({ ...error, ...(again && held.run !== undefined ? { run: held.run } : {}) });
		} finally {
			signal?.removeEventListener("abort", stop);
			held.atEnd.delete(ended);
		}
	};

	const refuseAborted = (what: string, signal: AbortSignal | undefined) => {
		if (signal?.aborted) throw new HostCallError({ code: "timeout", message: `${what} was aborted` });
	};

	const callOver = async <T>(
		held: Held,
		send: LinkCall,
		method: string,
		params: unknown,
		options: CallOptions = {},
	) => {
		refuseAborted(method, options.signal);
		const { timeoutMs = hooks.callTimeoutMs, operationId, run, onEvent, onAnswer } = options;
		const sent = {
			...(timeoutMs === undefined ? {} : { timeoutMs }),
			...(operationId === undefined ? {} : { operationId }),
			...(run === undefined ? {} : { run }),
		};
		const work =
			onEvent === undefined
				? send(method, params, sent)
				: send(method, params, sent, (events) => {
						for (const event of events) onEvent(event);
					});
		const told = work.then((answer) => {
			if (answer.frame !== undefined) onAnswer?.(answer.frame);
			return answer;
		});
		return (await answered(held, told, options)) as T;
	};

	/** Opens a stream on the holder's link: what comes of it goes to `sink`, and the answer is this end of it. */
	const open = async (
		held: Held,
		what: LinkOpen,
		sink: PortSink,
		opening: OpenOptions = {},
	): Promise<{ readonly stream: FileStreamHandle; readonly size?: number }> => {
		refuseAborted("Opening the stream", opening.signal);
		let over = false;
		let out: Pump<StreamDone> | undefined;
		/** The holder's whole answer: letting go of that lets go of the functions in it. */
		let answer: Answered<LinkStream> | undefined;
		let givenUp = false;
		const release = () => {
			letGo(answer);
			answer = undefined;
		};
		const finish = () => {
			over = true;
			out?.stop();
			held.atEnd.delete(cut);
			// One given up on is closed first.
			if (!givenUp) release();
		};
		const cut = () => {
			if (over) return;
			finish();
			sink.end(HOST_DISCONNECTED);
		};
		held.atEnd.add(cut);
		const work = held.link.open(what, opening.timeoutMs ?? 0, (said: readonly StreamSaid[]) => {
			for (const each of said) {
				if (over) return;
				if ("data" in each) sink.data(each.data);
				else if ("taken" in each) sink.taken?.();
				else {
					finish();
					sink.end(each.end);
				}
			}
		});
		work.then(
			(given) => {
				answer = given;
				// All of it came, and its end, before this did.
				if (over && !givenUp) release();
			},
			() => undefined,
		);
		let stream: LinkStream;
		try {
			stream = await answered(held, work, opening);
		} catch (error) {
			givenUp = true;
			// It may open yet: closed then.
			work
				.then(async (late) => {
					if (!("error" in late)) await late.value.take([{ close: true }]);
				})
				.catch(() => undefined)
				.finally(release);
			finish();
			throw error;
		}
		out = createPump<StreamDone>({
			send: (done) => stream.take(done),
			size: (done) => ("data" in done ? done.data.byteLength : 0),
			most: STREAM_WAITING_BYTES,
			failed: cut,
		});
		const push = (done: StreamDone) => {
			if (!over) out?.push(done);
		};
		return {
			...(stream.size === undefined ? {} : { size: stream.size }),
			stream: {
				stream: stream.stream,
				write(data) {
					if (data.byteLength > 0) push({ data });
				},
				finish: () => push({ finish: true }),
				ack: (taken) => push({ ack: taken }),
				close() {
					if (over) return;
					push({ close: true });
					over = true;
					held.atEnd.delete(cut);
					void out?.flushed().finally(finish);
				},
				async drained() {
					if (over) return;
					await out?.flushed();
					if (over) return;
					await new Promise<void>((resolve) => {
						held.atEnd.add(resolve);
						stream
							.drained()
							.catch(() => undefined)
							.finally(() => {
								held.atEnd.delete(resolve);
								resolve();
							});
					});
				},
			},
		};
	};

	/** What the holder's hub asks: the same as a hub here would ask of its service. */
	const ask = (hostId: string, question: SeatQuestion, params: readonly unknown[]): Promise<unknown> | undefined => {
		const [first, second] = params as [string, string];
		switch (question) {
			case "welcomeNow":
				return hooks.welcomeNow?.(hostId);
			case "meshPeersNow":
				return hooks.meshPeersNow?.(hostId);
			case "secrets":
				return hooks.secrets?.(hostId, first, { upstream: (params[1] as { upstream?: boolean })?.upstream === true });
			case "env":
				return hooks.env?.(hostId, first);
			case "signing":
				return hooks.signing?.(hostId, first);
			case "bucketSource":
				return hooks.bucketSource?.(hostId, first, second);
			case "placedOn":
				return hooks.placedOn?.(hostId, first, params[1] as BackendPlaced | undefined);
			case "diskLocate":
				return hooks.diskLocate?.(hostId, params[0] as HostDiskLocateParams);
		}
	};

	const seat = (held: Held): Seat => {
		const { hostId } = held;
		const current = () => {
			if (held.over !== undefined) throw new Error(`The host's link was taken from here: ${held.over.reason}`);
			held.heard();
		};
		let taken: number[] = [];
		let dropped: number[] = [];
		/** A log that fails to keep is no reason to refuse the rest. */
		const quietly = (work: void | Promise<void> | undefined) => {
			if (work instanceof Promise) work.catch(loggedAs("keeping a host's report", hostId));
		};
		const take = ({ n, said }: Numbered) => {
			switch (said.kind) {
				case "heartbeat":
					hooks.onHeartbeat?.(hostId, said.capacity);
					break;
				case "event":
					hooks.onEvent?.(hostId, said.event, said.frame);
					break;
				case "usage": {
					const settling = hooks.onUsage?.(hostId, said.usage);
					if (settling === undefined) dropped.push(n);
					// One that couldn't be taken settles nothing: the holder keeps it, and says it to the next seat.
					else
						settling.then(
							() => taken.push(n),
							() => undefined,
						);
					break;
				}
				case "egress":
					quietly(hooks.onEgress?.(hostId, said.records));
					break;
				case "signing": {
					const storing = hooks.onSigning?.(hostId, said.records);
					// One that couldn't be stored is the host's to send again.
					if (!(storing instanceof Promise)) dropped.push(n);
					else
						storing.then(
							() => taken.push(n),
							() => dropped.push(n),
						);
					break;
				}
				case "mounts":
					quietly(hooks.onMounts?.(hostId, said.sandboxId, said.mounts, said.at));
					break;
				case "used":
					for (const sandboxId of said.sandboxIds) hooks.onUsed?.(sandboxId);
					break;
			}
		};
		return {
			async fence(call) {
				current();
				await hooks.onFence?.(hostId, (method, params, options) => callOver(held, call, method, params, options));
				current();
			},
			async welcomed() {
				current();
				held.welcomed = true;
				welcomes += 1;
				held.welcomedAt = welcomes;
				hooks.onWelcomed?.(hostId);
			},
			async say(items) {
				current();
				try {
					for (const item of items) take(item);
				} catch (error) {
					// As a frame a hub here can't handle: its host connects again, rather than be said it for ever.
					const why = error instanceof Error ? error.message : typeof error;
					held.end({ code: HOST_CLOSE_PROTOCOL, reason: `What the host said couldn't be handled: ${why}` });
				}
				// A tick or batch taken a turn from now is said with the next answer: another comes in seconds.
				await Promise.resolve();
				const settled = { taken, dropped };
				taken = [];
				dropped = [];
				return settled;
			},
			async ask(question, params) {
				current();
				try {
					return { value: await ask(hostId, question, params) };
				} catch (error) {
					const { code } = error as { code?: unknown };
					return {
						error: { ...linkError(error), ...(typeof code === "string" ? { code } : {}) },
					};
				}
			},
			over: () => held.ended,
		};
	};

	const welcomedSeat = (hostId: string): Held | undefined => {
		const held = seats.get(hostId);
		return held?.welcomed === true ? held : undefined;
	};

	return {
		held: (hostId) => seats.has(hostId),
		moment: () => welcomes,
		seat(hostId, moment) {
			const held = welcomedSeat(hostId);
			return held !== undefined && held.welcomedAt <= moment ? held.name : undefined;
		},
		async attach(hostId, hello, link) {
			const held = seatOf(hostId, hello, link);
			const older = seats.get(hostId);
			seats.set(hostId, held);
			older?.end(TAKEN_OVER);
			local.disconnect(hostId, HOST_CLOSE_REPLACED, TAKEN_OVER.reason);
			try {
				const welcome = await hooks.onHello(hostId, hello);
				if (held.over !== undefined) return { refused: held.over.reason };
				held.heard();
				const beatMs = (welcome.heartbeatSeconds || 15) * 1000;
				// The holder's own hub closes the host's link first: this is for a holder that says nothing at all.
				const allowed = hooks.heartbeatDeadlineMs ?? HEARTBEATS_MISSED * beatMs;
				if (allowed > 0) held.watch(allowed + beatMs);
				return { welcome, seat: seat(held), name: held.name };
			} catch (error) {
				const refused = error instanceof Error ? error.message : "The hello was refused";
				held.end({ reason: refused });
				return { refused };
			}
		},
		hub: {
			accept(hostId, socket) {
				// Taken off first: the host is on its way here, not gone.
				const older = seats.get(hostId);
				seats.delete(hostId);
				older?.end(TAKEN_OVER);
				return local.accept(hostId, socket);
			},
			connected: (hostId) => welcomedSeat(hostId) !== undefined || local.connected(hostId),
			connectedHosts: () => [
				...local.connectedHosts(),
				...[...seats.values()].filter((held) => held.welcomed).map((held) => held.hostId),
			],
			features: (hostId) => welcomedSeat(hostId)?.features ?? local.features(hostId),
			call(hostId, method, params, options) {
				const held = welcomedSeat(hostId);
				if (held === undefined) return local.call(hostId, method, params, options);
				return callOver(held, held.link.call, method, params, options);
			},
			async openPort(hostId, sandboxId, port, sink, opening) {
				const held = welcomedSeat(hostId);
				if (held === undefined) return local.openPort(hostId, sandboxId, port, sink, opening);
				const what = { sandboxId, port, ...(sink.acks === true ? { acks: true } : {}) };
				return (await open(held, what, sink, opening)).stream;
			},
			async openFile(hostId, params, sink, opening) {
				const held = welcomedSeat(hostId);
				if (held === undefined) return local.openFile(hostId, params, sink, opening);
				return open(held, { file: params, ...(sink.taken === undefined ? {} : { taken: true }) }, sink, opening);
			},
			rewelcome(hostId, welcome) {
				const held = seats.get(hostId);
				if (held === undefined) return local.rewelcome(hostId, welcome);
				// The holder's hub waits with it for a hello still being answered.
				held.link.rewelcome().catch(() => undefined);
			},
			remesh(hostId) {
				const held = seats.get(hostId);
				if (held === undefined) return local.remesh(hostId);
				held.link.remesh().catch(() => undefined);
			},
			disconnect(hostId, code, reason) {
				seats.get(hostId)?.end({ code, reason });
				local.disconnect(hostId, code, reason);
			},
			closeAll(code, reason) {
				for (const held of [...seats.values()]) held.end({ code, reason });
				local.closeAll(code, reason);
			},
		},
	};
}
