/**
 * How much of its streams Kantel sends a host ahead of what their sandboxes have taken (the host's `stream.ack`s). The
 * host has one reader for its one link, and queues what a sandbox hasn't taken: sent more than it will queue, the reader
 * waits, and every call and other stream on the link with it. So Kantel keeps within what the host queues:
 *
 * - **Each stream** within its own window: `PORT_WINDOW_BYTES` for a port, all the host queues of one
 *   (`streamQueueBytes`), and `FILE_STREAM_WINDOW_BYTES` for a file.
 * - **A link's streams together** within `LINK_WINDOW_BYTES`, three quarters of what it queues in all
 *   (`connectionQueueBytes`): a stream may have no more on its way than is still free, so however many are stalled there
 *   is room for the next. What is left over is for each stream's `least`, which it may always send: a host acks only so
 *   often, and a stream held at less than it leaves unacked would never go on.
 *
 * What a port's client sends past that waits here (`createPortWriter`), as neither gateway can make a client's WebSocket
 * wait (Bun's `ws` and Workers have no way to), within `PORT_WAITING_BYTES` and `LINK_WAITING_BYTES`. Past the link's, the
 * stream with most waiting is ended for the next message's sake, so many stalled ones hold no more than a few do, and
 * can't keep out one that isn't.
 */
const LINK_WINDOW_BYTES = 48 * 1024 * 1024;
/** Enough that a single stream isn't held back: 200 MiB/s over a 40 ms round trip. */
export const PORT_WINDOW_BYTES = 8 * 1024 * 1024;
/** Past the 16 KiB of a port's a host leaves unacked (`portAckIdleBytes` in its streams.go). */
export const PORT_LEAST_BYTES = 32 * 1024;
/** Past the 512 KiB of a file's a host leaves unacked (its `FileStreamAckBytes`). */
export const FILE_LEAST_BYTES = 1024 * 1024;
/** The most of a port's bytes sent in one frame, so a big message holds up the link's others no longer than this takes. */
const PORT_FRAME_BYTES = 64 * 1024;
/** What may wait here for one port, and for all of a link's together, before the next message ends a stream. */
export const PORT_WAITING_BYTES = 16 * 1024 * 1024;
const LINK_WAITING_BYTES = 32 * 1024 * 1024;
/** What a waiting message counts beyond its bytes, so empty and tiny ones aren't free. */
const MESSAGE_OVERHEAD = 64;
/** How long a closed port's last bytes may go with none taken, as the host allows them (`streamDrainWait`). */
const PORT_DRAIN_MS = 10_000;

/** One stream's part of its link's window. */
export interface SendWindow {
	/** How much more may be sent now. */
	room(): number;
	sent(bytes: number): void;
	/** The host's `stream.ack`: its sandbox has taken `bytes` in all. Answers whether that is more than before. */
	taken(bytes: number): boolean;
	/** Whether all that was sent has been taken. */
	settled(): boolean;
	/** The stream is over: what was on its way counts no more. */
	end(): void;
}

/** A port with something waiting. */
interface Held {
	waiting(): number;
	/** Ends it, with what waits. */
	stop(): void;
}

export interface LinkWindow {
	/** A stream of at most `most` on its way, and always `least`. */
	open(least: number, most: number): SendWindow;
	/** `work` is run each time room may have come. */
	onRoom(work: () => void): () => void;
	/** What waits here for the link's ports. */
	waiting: number;
	/** The link's ports with anything waiting. */
	readonly held: Set<Held>;
}

export function createLinkWindow(): LinkWindow {
	let unacked = 0;
	const waiters = new Set<() => void>();
	const wake = () => {
		for (const work of [...waiters]) work();
	};
	return {
		waiting: 0,
		held: new Set(),
		onRoom(work) {
			waiters.add(work);
			return () => waiters.delete(work);
		},
		open(least, most) {
			let sent = 0;
			let taken = 0;
			const acked = (bytes: number) => {
				// A host is anyone's machine: it acks no more than it was sent, and never less than before.
				const now = Math.min(bytes, sent);
				if (now <= taken) return false;
				unacked -= now - taken;
				taken = now;
				wake();
				return true;
			};
			return {
				room: () => Math.min(most, Math.max(least, LINK_WINDOW_BYTES - unacked)) - (sent - taken),
				sent(bytes) {
					sent += bytes;
					unacked += bytes;
				},
				taken: acked,
				settled: () => taken === sent,
				end: () => void acked(sent),
			};
		},
	};
}

/** What a port's client sends, on its way to the host. */
export interface PortWriter {
	/** False when more waits already than may, and none of it is kept: the stream is to be ended. */
	write(bytes: Uint8Array): boolean;
	taken(bytes: number): void;
	/** The client is done: `tell` is run once what waits has been sent, or its sandbox takes none of it. */
	close(tell: () => void): void;
	/**
	 * Kantel ends it: what waits here goes no further. What the host has still counts until it is taken, as the host goes
	 * on giving that to the sandbox for a while.
	 */
	abandon(): void;
	/** The host's end is over, or the link: nothing more is sent. */
	end(): void;
}

/**
 * Sends a port's bytes with `send` as `link` has room. `ended` is run once nothing of it is left to count, and `full` when
 * another port's message needs the room it has here: the stream is to be ended, as when `write` answers false.
 */
export function createPortWriter(
	link: LinkWindow,
	send: (bytes: Uint8Array) => void,
	ended: () => void,
	full: () => void,
): PortWriter {
	const window = link.open(PORT_LEAST_BYTES, PORT_WINDOW_BYTES);
	/** What waits, from `head`, whose first `gone` bytes are sent: it counts whole until all of it is, as it is held whole. */
	let queue: (Uint8Array | undefined)[] = [];
	let head = 0;
	let gone = 0;
	let waiting = 0;
	let over = false;
	let closing = false;
	let tellClosed: (() => void) | undefined;
	let drain: ReturnType<typeof setTimeout> | undefined;
	let unhook: (() => void) | undefined;
	const wait = (by: number) => {
		waiting += by;
		link.waiting += by;
		if (waiting > 0) link.held.add(self);
		else link.held.delete(self);
	};
	const told = () => {
		const tell = tellClosed;
		tellClosed = undefined;
		tell?.();
	};
	const end = () => {
		if (over) return;
		over = true;
		if (drain !== undefined) clearTimeout(drain);
		unhook?.();
		queue = [];
		tellClosed = undefined;
		wait(-waiting);
		window.end();
		ended();
	};
	const self: Held = {
		waiting: () => waiting,
		// Its client gone, there is only its host to tell.
		stop: () => (closing ? abandon() : full()),
	};
	/** Ends the ports with more waiting than this one until there is room for `bytes`; false if it has most itself. */
	const makeRoom = (bytes: number): boolean => {
		while (link.waiting > 0 && link.waiting + bytes > LINK_WAITING_BYTES) {
			let most: Held = self;
			for (const port of link.held) if (port.waiting() > most.waiting()) most = port;
			if (most === self) return false;
			most.stop();
		}
		return true;
	};
	const abandon = () => {
		if (over) return;
		closing = true;
		queue = [];
		head = 0;
		gone = 0;
		wait(-waiting);
		if (drain === undefined) draining();
		pump();
	};
	const draining = () => {
		if (drain !== undefined) clearTimeout(drain);
		drain = setTimeout(() => {
			told();
			end();
		}, PORT_DRAIN_MS);
	};
	// All of its state is as after a part before that part is sent: the host's ack may come within `send`.
	const pump = () => {
		for (let next = queue[head]; next !== undefined; next = queue[head]) {
			const room = Math.min(window.room(), PORT_FRAME_BYTES);
			if (room <= 0) break;
			const part = next.subarray(gone, gone + room);
			gone += part.byteLength;
			if (gone === next.byteLength) {
				gone = 0;
				queue[head] = undefined;
				head += 1;
				wait(-next.byteLength - MESSAGE_OVERHEAD);
				if (head === queue.length || head >= 1024) {
					queue = queue.slice(head);
					head = 0;
				}
			}
			window.sent(part.byteLength);
			send(part);
		}
		if (over) return;
		if (queue.length > 0) {
			unhook ??= link.onRoom(pump);
			return;
		}
		unhook?.();
		unhook = undefined;
		told();
		if (closing && window.settled()) end();
	};
	return {
		write(bytes) {
			if (over || closing) return true;
			const size = bytes.byteLength + MESSAGE_OVERHEAD;
			// One that can go now needs no room here. One bigger than all there is waits alone.
			const goes = waiting === 0 && bytes.byteLength <= window.room();
			if (!goes && ((waiting > 0 && waiting + size > PORT_WAITING_BYTES) || !makeRoom(size))) return false;
			queue.push(bytes);
			wait(size);
			if (unhook === undefined) pump();
			return true;
		},
		taken(bytes) {
			if (closing) draining();
			window.taken(bytes);
			if (closing) pump();
		},
		close(tell) {
			if (over || closing) return;
			closing = true;
			tellClosed = tell;
			// Counted until it is taken, as the host still holds it; given up on once none of it has been for a while.
			draining();
			pump();
		},
		abandon,
		end,
	};
}
