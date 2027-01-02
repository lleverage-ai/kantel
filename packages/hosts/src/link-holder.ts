/**
 * Whoever holds one host's link for the control plane (`held-link.ts`): the host's own hub, with what a hub asks of its
 * service asked of the control plane over the seat it gave. A client's stream to a sandbox's port opens on that hub
 * directly (`openPort`), so its bytes never pass the control plane.
 *
 * The link outlasts the seat. When the control plane is reset, the holder takes a new seat with a hello made afresh from
 * the host (`sandbox.list`), which the control plane reconciles as any other, and says what was left unsaid.
 */
import { KantelError } from "@kantel/contracts";
import { parseMountStatuses } from "./facts.ts";
import {
	type Attach,
	type Attached,
	createPump,
	type HeldLink,
	type HostSaid,
	keep,
	type LinkCall,
	type LinkOpen,
	letGo,
	linkError,
	type Numbered,
	type Over,
	type Pump,
	type Seat,
	type SeatQuestion,
	type SentTo,
	type StreamSaid,
	within,
} from "./held-link.ts";
import { holdingsOf } from "./holdings.ts";
import { HostCallError } from "./host-call-error.ts";
import { createReliableHub, type ReliableHub } from "./host-calls.ts";
import { type AcceptedHost, createHostHub } from "./hub.ts";
import { type CallOptions, DEFAULT_CALL_TIMEOUT_MS } from "./hub-calls.ts";
import type { HostSocket } from "./hub-connections.ts";
import type { FileStreamHandle, OpenOptions, PortSink, PortStream } from "./hub-streams.ts";
import { jsonSize } from "./json-size.ts";
import {
	type HostBucketSource,
	type HostCapacity,
	type HostDiskLocateResult,
	type HostEnvAnswer,
	type HostHello,
	type HostMeshPeer,
	HostMethods,
	type HostSandbox,
	type HostSecrets,
	type HostSigningKey,
	type HostWelcome,
} from "./protocol.ts";

/** What of the host's words is kept while the control plane can't take them; past it, the host's link is closed. */
export const UNSAID_BYTES = 8 * 1024 * 1024;
/** Usage ticks kept that were said and not taken yet, an hour's: past it the oldest is the host's alone to say again. */
const MAX_TICKS = 720;
/** The most batches of signing decisions not settled yet: more than the host itself keeps (1,000 decisions, in hundreds). */
const MAX_SIGNINGS = 100;
/** A command's output on its way to the control plane; past it, the call fails as a dropped link's does. */
const EVENTS_BYTES = 4 * 1024 * 1024;
/** What a port or file may have on its way to the control plane. */
const STREAM_BYTES = 16 * 1024 * 1024;
/** How long the control plane has to answer: a hello and a fence, which call the host, longer. */
const ANSWER_MS = 30_000;
const ATTACH_MS = 60_000;
/** Between tries at a new seat. */
const RETRY_MS = 250;
const MAX_RETRY_MS = 5_000;
/** How long what the host asks waits for a new seat. */
const SEAT_WAIT_MS = 5_000;
/** How often a port's use is said. */
const USED_MS = 5_000;
/** `close`'s code for a host that is to connect again. */
const CLOSE_AGAIN = 1011;

export interface LinkHolderOptions {
	readonly hostId: string;
	/** Takes a seat at the control plane; it rejects while that can't be reached. */
	readonly attach: Attach;
	readonly log?: (message: string) => void;
	/** `HostHubOptions.heartbeatDeadlineMs`. */
	readonly heartbeatDeadlineMs?: number;
	readonly unsaidBytes?: number;
	/** How long a stream waits for a host that is connecting again (`createReliableHub`). */
	readonly reconnectWaitMs?: number;
}

export interface LinkHolder {
	/** The host's socket, once the control plane has checked its credential. */
	accept(socket: HostSocket): AcceptedHost;
	/**
	 * `HostsService.sandboxes.openPort`, for a client of this process, sent here by `sent`. Absent from a control plane
	 * from before it said.
	 */
	openPort(sandboxId: string, port: number, sink: PortSink, sent?: SentTo): Promise<PortStream>;
}

/** One connection of the host's, from its hello, and the seats it has had. */
interface Link {
	readonly hello: HostHello;
	readonly pump: Pump<Numbered>;
	/** The seat it has now, and whether that has all an earlier one was told: only then is it told more. */
	seat?: { readonly calls: Seat; readonly name?: string; readonly release: () => void; ready: boolean };
	/** A new one is being taken: one at a time, as each ends the last. */
	seating: boolean;
	/** Run at each new seat, and at the link's end. */
	readonly waiting: Set<() => void>;
	/** The host's newest capacity, with all it holds. */
	capacity: HostCapacity;
	/** Usage ticks not taken yet, oldest first, and the last seat each was said to. */
	readonly ticks: Map<number, { readonly usage: unknown; readonly taken: () => void; saidTo?: Seat }>;
	/** What acknowledges each batch of signing decisions said and not settled yet. */
	readonly signings: Map<number, () => void>;
	/** What of sandboxes' states and heartbeats a later hello said over again. */
	covered: number;
	last: number;
	over?: Over;
	/** Ends it once its seat has all it said, or at once without one. */
	end(over: Over): void;
	/** Set while it ends: ends it now. */
	finish?: () => void;
	readonly ended: Promise<Over>;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createLinkHolder(options: LinkHolderOptions): LinkHolder {
	const { hostId } = options;
	const log = options.log ?? ((message: string) => console.error(message));
	let current: Link | undefined;

	const say = (said: HostSaid) => {
		const link = current;
		if (link === undefined || link.finish !== undefined) return;
		link.last += 1;
		link.pump.push({ n: link.last, said });
	};

	/** The link's seat, waiting `ms` for a new one while it has none. */
	const seated = async (link: Link, ms?: number): Promise<Seat | undefined> => {
		const until = ms === undefined ? Number.POSITIVE_INFINITY : Date.now() + ms;
		while (link.seat?.ready !== true && link.over === undefined && Date.now() < until) {
			await new Promise<void>((resolve) => {
				const done = () => {
					if (timer !== undefined) clearTimeout(timer);
					link.waiting.delete(done);
					resolve();
				};
				const timer = ms === undefined ? undefined : setTimeout(done, until - Date.now());
				link.waiting.add(done);
			});
		}
		return link.seat?.ready === true ? link.seat.calls : undefined;
	};

	const wake = (link: Link) => {
		for (const each of [...link.waiting]) each();
	};

	/** The seat is gone (`which`, unless a newer has its place): the next is taken while the host is still connected. */
	const unseat = (link: Link, which: Seat) => {
		if (link.seat?.calls !== which) return;
		link.seat.release();
		link.seat = undefined;
		if (link.finish !== undefined) link.finish();
		else if (hub.connected(hostId)) void takeSeat(link);
	};

	/** Says a batch, to as many seats as it takes. */
	const sayTo = async (link: Link, items: readonly Numbered[]) => {
		for (;;) {
			const seat = await seated(link);
			if (seat === undefined) return;
			const left = items.filter(({ n, said }) => {
				if (said.kind !== "usage") return n > link.covered || (said.kind !== "event" && said.kind !== "heartbeat");
				const tick = link.ticks.get(n);
				return tick !== undefined && tick.saidTo !== seat;
			});
			try {
				await sayNow(link, seat, left);
				return;
			} catch {
				unseat(link, seat);
			}
		}
	};

	const sayNow = async (link: Link, seat: Seat, items: readonly Numbered[]) => {
		if (items.length === 0) return;
		for (const { n } of items) {
			const tick = link.ticks.get(n);
			if (tick !== undefined) tick.saidTo = seat;
		}
		const { taken, dropped } = await within(seat.say(items), ANSWER_MS, "Saying what the host said");
		for (const n of taken) {
			link.ticks.get(n)?.taken();
			link.signings.get(n)?.();
		}
		for (const n of [...taken, ...dropped]) {
			link.ticks.delete(n);
			link.signings.delete(n);
		}
	};

	const ask = async <T>(question: SeatQuestion, ...params: readonly unknown[]): Promise<T> => {
		const link = current;
		const seat = link === undefined ? undefined : await seated(link, SEAT_WAIT_MS);
		if (seat === undefined) throw new Error("The control plane can't be reached now");
		const answer = await within(seat.ask(question, params), ANSWER_MS, question);
		if (!("error" in answer)) return answer.value as T;
		const { code, message } = answer.error;
		if (code === "not_found" || code === "not_supported" || code === "invalid") throw new KantelError(code, message);
		throw new Error(message);
	};

	const openHere = async (
		what: LinkOpen,
		sink: PortSink,
		opening: OpenOptions,
	): Promise<{ readonly stream: PortStream | FileStreamHandle; readonly size?: number }> => {
		if ("file" in what) return hub.openFile(hostId, what.file, sink, opening);
		const { sandboxId, port, acks } = what;
		return { stream: await hub.openPort(hostId, sandboxId, port, acks === true ? { ...sink, acks } : sink, opening) };
	};

	/** Refuses what is sent by what the host said on `link` once it has another: that may be another version's. */
	const requireLink = (link: Link) => {
		if (current === link) return;
		throw new HostCallError(
			{ code: "unavailable", message: `Host ${hostId} is not connected` },
			{ disconnected: true },
		);
	};

	/** The functions the control plane reaches the link by, for as long as `link` is the host's. */
	const functionsOf = (link: Link): HeldLink => ({
		call: callOver(
			async (method, params, callOptions) => {
				requireLink(link);
				return hub.call(hostId, method, params, callOptions);
			},
			// What the host said before its answer is said before it: a `deleted` event, before the delete's.
			() => link.pump.flushed(),
		),
		async open(what, timeoutMs, given) {
			const { kept, release } = keep({ given });
			let stream: PortStream | FileStreamHandle | undefined;
			let over = false;
			const finish = () => {
				if (over) return;
				over = true;
				link.waiting.delete(unseated);
				release();
			};
			let refuse: (error: Error) => void = () => undefined;
			const refused = new Promise<never>((_, reject) => {
				refuse = reject;
			});
			refused.catch(() => undefined);
			const cut = () => {
				finish();
				stream?.close();
				refuse(new HostCallError({ code: "unavailable", message: "The host sent too much before the stream opened" }));
			};
			const seat = link.seat?.calls;
			/** Its reader went with its seat. */
			const unseated = () => {
				if (link.seat?.calls !== seat) cut();
			};
			link.waiting.add(unseated);
			const out = createPump<StreamSaid>({
				send: (said) => kept.given(said),
				size: (said) => ("data" in said ? said.data.byteLength : 0),
				most: STREAM_BYTES,
				failed: cut,
			});
			const sink: PortSink = {
				data: (data) => out.push({ data }),
				...("file" in what && what.taken === true ? { taken: () => out.push({ taken: true }) } : {}),
				end(end) {
					out.push({ end });
					void out.flushed().finally(finish);
				},
			};
			try {
				requireLink(link);
				const opening = openHere(what, sink, timeoutMs > 0 ? { timeoutMs } : {});
				// Cut while it was opening: closed if it opens yet.
				opening.then(
					(late) => over && late.stream.close(),
					() => undefined,
				);
				const { stream: opened, size } = await Promise.race([opening, refused]);
				stream = opened;
				return {
					value: {
						stream: opened.stream,
						...(size === undefined ? {} : { size }),
						async take(done) {
							for (const each of done) {
								if ("data" in each) opened.write(each.data);
								else if ("ack" in each) opened.ack?.(each.ack);
								else if ("finish" in each) (opened as FileStreamHandle).finish();
								else cut();
							}
						},
						async drained() {
							if ("drained" in opened) await opened.drained();
						},
					},
				};
			} catch (error) {
				out.stop();
				finish();
				return { error: linkError(error) };
			}
		},
		async rewelcome() {
			// The hub reads it afresh, once a hello still being answered is (`welcomeNow`): this one is never sent.
			if (current === link) hub.rewelcome(hostId, { hostId, heartbeatSeconds: 0 });
		},
		async remesh() {
			if (current === link) hub.remesh(hostId);
		},
		over: () => link.ended,
	});

	/** Takes a seat with `hello`, `ready` or to be made so: undefined when the link ended, or another connection took its place, meanwhile. */
	const attach = async (link: Link, hello: HostHello, ready: boolean): Promise<HostWelcome | undefined> => {
		const attaching = options.attach(hello, functionsOf(link));
		const attached: Attached = await within(attaching, ATTACH_MS, "Taking the host's link").catch((error: unknown) => {
			attaching.then(letGo, () => undefined);
			throw error;
		});
		if ("refused" in attached) throw new Refused(attached.refused);
		if (link.finish !== undefined || current !== link) {
			letGo(attached);
			return undefined;
		}
		const calls = attached.seat;
		const { name } = attached;
		link.seat = { calls, ...(name === undefined ? {} : { name }), release: () => letGo(attached), ready };
		calls.over().then(
			(over) => {
				if (link.seat?.calls !== calls) return;
				// Ended there, not lost: revoked, taken over, closing. Without a code, the host is to try again.
				if (current === link) hub.disconnect(hostId, over.code ?? CLOSE_AGAIN, over.reason);
			},
			() => unseat(link, calls),
		);
		return attached.welcome;
	};

	/** Takes a new seat for a link whose host stayed connected, for as long as it does. */
	const takeSeat = async (link: Link) => {
		if (link.seating) return;
		link.seating = true;
		await seating(link).finally(() => {
			link.seating = false;
		});
	};

	const seating = async (link: Link) => {
		const gone = () => link.finish !== undefined || current !== link || !hub.connected(hostId);
		for (let pause = 0; ; pause = Math.min(Math.max(pause * 2, RETRY_MS), MAX_RETRY_MS)) {
			// Hosts whose control plane was reset together don't all come back in the same moment.
			if (pause > 0) await wait(pause * (0.5 + Math.random()));
			if (gone()) return;
			try {
				link.covered = link.last;
				const sandboxes = await hub.call<readonly HostSandbox[] | null>(
					hostId,
					HostMethods.list,
					{},
					{ timeoutMs: ANSWER_MS },
				);
				const welcome = await attach(
					link,
					{ ...link.hello, sandboxes: sandboxes ?? [], capacity: link.capacity },
					false,
				);
				const seat = link.seat?.calls;
				if (welcome === undefined || seat === undefined) return;
				// As once a hello is welcomed: the lost ones deleted first, then connected, then told of any change.
				await within(seat.fence(callOver((...call) => hub.call(hostId, ...call))), ATTACH_MS, "The host's fence");
				await within(seat.welcomed(), ANSWER_MS, "The host's welcome");
				// Ticks an earlier seat was told and didn't take come before any not said yet: they are taken in order.
				const again = [...link.ticks].filter(([, tick]) => tick.saidTo !== undefined);
				await sayNow(
					link,
					seat,
					again.map(([n, { usage }]) => ({ n, said: { kind: "usage", usage } })),
				);
				if (link.seat?.calls !== seat) continue;
				link.seat.ready = true;
				hub.rewelcome(hostId, welcome);
				// The host says these again only on a new connection: one the last seat took and lost would stay lost.
				for (const { id, mounts: held, mountsAt: at } of sandboxes ?? []) {
					const mounts = parseMountStatuses(held);
					if (mounts !== undefined) say({ kind: "mounts", sandboxId: id, mounts, ...(at === undefined ? {} : { at }) });
				}
				wake(link);
				return;
			} catch (error) {
				if (gone()) return;
				if (error instanceof Refused) return hub.disconnect(hostId, CLOSE_AGAIN, error.message);
				log(`[link] host ${hostId} has no seat yet: ${error instanceof Error ? error.message : String(error)}`);
				link.seat?.release();
				link.seat = undefined;
			}
		}
	};

	const linkOf = (hello: HostHello): Link => {
		let settle: (over: Over) => void = () => undefined;
		const ended = new Promise<Over>((resolve) => {
			settle = resolve;
		});
		const link: Link = {
			hello,
			pump: createPump<Numbered>({
				send: (items) => sayTo(link, items),
				size: ({ said }) => jsonSize(said),
				most: options.unsaidBytes ?? UNSAID_BYTES,
				// Everything is said again on its next connection.
				failed: () => {
					if (current === link) hub.disconnect(hostId, CLOSE_AGAIN, "Kantel couldn't take what the host said");
				},
			}),
			seating: false,
			waiting: new Set(),
			capacity: hello.capacity,
			ticks: new Map(),
			signings: new Map(),
			covered: 0,
			last: 0,
			ended,
			end(over) {
				if (link.finish !== undefined) return;
				link.finish = () => {
					if (link.over !== undefined) return;
					link.over = over;
					link.pump.stop();
					link.ticks.clear();
					link.signings.clear();
					settle(over);
					wake(link);
					// Once the control plane has heard that it ended.
					const seat = link.seat;
					if (seat !== undefined) setTimeout(seat.release, ANSWER_MS);
				};
				if (link.seat?.ready !== true) return link.finish();
				within(link.pump.flushed(), ANSWER_MS, "The last of it").then(link.finish, link.finish);
			},
		};
		return link;
	};

	const hub = createHostHub({
		...(options.log === undefined ? {} : { log: options.log }),
		...(options.heartbeatDeadlineMs === undefined ? {} : { heartbeatDeadlineMs: options.heartbeatDeadlineMs }),
		async onHello(_, hello) {
			current?.end({ reason: "A newer connection for the host took over" });
			const link = linkOf(hello);
			current = link;
			const welcome = await attach(link, hello, true);
			if (welcome === undefined) throw new Error("A newer connection for the host took over");
			wake(link);
			return welcome;
		},
		async onFence(_, call) {
			await within(seatNow().fence(callOver(call)), ATTACH_MS, "The host's fence");
		},
		onWelcomed() {
			reliable.welcomed(hostId);
			const link = current;
			if (link === undefined) return;
			const seat = link.seat?.calls;
			// Lost just now, after its fence.
			if (seat === undefined) return void takeSeat(link);
			within(seat.welcomed(), ANSWER_MS, "The host's welcome").catch(() => unseat(link, seat));
		},
		onDisconnected() {
			reliable.dropped(hostId);
			current?.end({ reason: "The host disconnected" });
		},
		onHeartbeat(_, capacity) {
			// A report that isn't one is the control plane's to refuse.
			if (current !== undefined && typeof capacity === "object" && capacity !== null) {
				current.capacity = { ...capacity, ...holdingsOf(capacity, current.capacity) };
			}
			say({ kind: "heartbeat", capacity });
		},
		onUsage(_, usage) {
			const link = current;
			if (link === undefined) return undefined;
			return new Promise<void>((taken) => {
				link.ticks.set(link.last + 1, { usage, taken });
				const [oldest] = link.ticks.keys();
				if (link.ticks.size > MAX_TICKS && oldest !== undefined) link.ticks.delete(oldest);
				say({ kind: "usage", usage });
			});
		},
		onEvent: (_, event, frame) => say({ kind: "event", event, ...(frame === undefined ? {} : { frame }) }),
		onEgress: (_, records) => say({ kind: "egress", records }),
		onSigning(_, records) {
			const link = current;
			if (link === undefined) return undefined;
			return new Promise<void>((stored) => {
				// A seat that went, or is from before it settled them, never does: the host sends those again, and the oldest go.
				const [oldest] = link.signings.keys();
				if (oldest !== undefined && link.signings.size >= MAX_SIGNINGS) link.signings.delete(oldest);
				link.signings.set(link.last + 1, stored);
				say({ kind: "signing", records });
			});
		},
		onMounts: (_, sandboxId, mounts, at) =>
			say({ kind: "mounts", sandboxId, mounts, ...(at === undefined ? {} : { at }) }),
		welcomeNow: () => ask<HostWelcome>("welcomeNow"),
		meshPeersNow: () => ask<readonly HostMeshPeer[] | undefined>("meshPeersNow"),
		secrets: (_, sandboxId, asked) => ask<HostSecrets | undefined>("secrets", sandboxId, asked),
		env: (_, sandboxId) => ask<HostEnvAnswer | undefined>("env", sandboxId),
		signing: (_, sandboxId) => ask<HostSigningKey | undefined>("signing", sandboxId),
		bucketSource: (_, sandboxId, id) => ask<HostBucketSource | undefined>("bucketSource", sandboxId, id),
		diskLocate: (_, params) => ask<HostDiskLocateResult>("diskLocate", params),
	});
	const reliable: { readonly hub: ReliableHub; dropped(hostId: string): void; welcomed(hostId: string): void } =
		createReliableHub(hub, {
			// A client is sent here only for a host that is connected or expected back.
			host: async () => ({ revoked: false, lastSeenAt: Date.now() }),
			now: Date.now,
			callTimeoutMs: DEFAULT_CALL_TIMEOUT_MS,
			closing: new AbortController().signal,
			...(options.reconnectWaitMs === undefined ? {} : { waitMs: options.reconnectWaitMs }),
		});

	const seatNow = (): Seat => {
		const seat = current?.seat?.calls;
		if (seat === undefined) throw new Error("The control plane can't be reached now");
		return seat;
	};

	/** The sandboxes used since it was last said. */
	const using = new Set<string>();
	const used = (sandboxId: string) => {
		if (using.size === 0) {
			setTimeout(() => {
				say({ kind: "used", sandboxIds: [...using] });
				using.clear();
			}, USED_MS);
		}
		using.add(sandboxId);
	};

	return {
		accept: (socket) => hub.accept(hostId, socket),
		async openPort(sandboxId, port, sink, sent) {
			const counted: PortSink = {
				...sink,
				data(bytes) {
					used(sandboxId);
					sink.data(bytes);
				},
				end: (reason) => sink.end(reason),
			};
			/** Whether the host may have said hello since its client was sent here. */
			const heardSince = () => sent !== undefined && (sent.seat === undefined || sent.seat !== current?.seat?.name);
			// Its client was sent here by where the sandbox was then. Where its host may have said hello since, the control
			// plane, which took that, says whether it still is, and is asked again should another come as it answers. A control
			// plane from before it could says nothing.
			const onSend = async (waited: boolean) => {
				if (!waited && !heardSince()) return;
				for (let seat: Seat | undefined; seat === undefined || seat !== current?.seat?.calls; ) {
					seat = current?.seat?.calls;
					const placed = await ask<boolean | undefined>("placedOn", sandboxId, sent?.placed);
					if (placed === false) throw new KantelError("not_found", "The sandbox's host no longer has it");
				}
			};
			const stream = await reliable.hub.openPort(hostId, sandboxId, port, counted, { onSend });
			used(sandboxId);
			return {
				...stream,
				write(bytes) {
					used(sandboxId);
					stream.write(bytes);
				},
			};
		},
	};
}

/** The control plane answered, and won't have the host: it isn't asked again on this link. */
class Refused extends Error {}

/** Calls the host with `send`, for the control plane: its events in batches, all of them before the answer. */
function callOver(
	send: (method: string, params: unknown, options: CallOptions) => Promise<unknown>,
	before: () => Promise<void> = () => Promise.resolve(),
): LinkCall {
	return async (method, params, callOptions, onEvents) => {
		const tooMuch = new AbortController();
		const events =
			onEvents === undefined
				? undefined
				: createPump<Parameters<NonNullable<CallOptions["onEvent"]>>[0]>({
						send: onEvents,
						size: jsonSize,
						most: EVENTS_BYTES,
						failed: () => tooMuch.abort(),
					});
		let answer: { readonly frame?: number } = {};
		try {
			const value = await send(method, params, {
				...callOptions,
				onAnswer(frame) {
					answer = { frame };
				},
				...(events === undefined ? {} : { onEvent: (event) => events.push(event), signal: tooMuch.signal }),
			});
			await Promise.all([events?.flushed(), before()]);
			return { value, ...answer };
		} catch (error) {
			await Promise.all([events?.flushed(), before()]);
			// Its output wasn't taken as fast as it came: failed as a dropped link's call is, to be asked again of its run.
			if (tooMuch.signal.aborted) {
				const message = "The command's output came faster than Kantel could take it";
				return { error: { code: "unavailable", message, unanswered: true, disconnected: true } };
			}
			return { error: linkError(error), ...answer };
		}
	};
}
