/**
 * What passes between the control plane and whoever holds a host's link for it (`link-holder.ts` there, `held-hosts.ts`
 * here): two sets of functions, each handed to the other side as the link is taken. In process they are called as they
 * are; between Durable Objects they are Workers RPC stubs of one session, which breaks for both sides when either is
 * reset, so neither can go on believing in the other.
 *
 * Everything that carries more than one thing goes in batches, one at a time (`createPump`): what was handed over first
 * arrives first, and what waits is counted and bounded.
 */
import type { BackendPlaced } from "@kantel/compute";
import { HostCallError } from "./host-call-error.ts";
import type { FileOpenParams } from "./hub-streams.ts";
import type {
	HostCapacity,
	HostEgressRecord,
	HostError,
	HostEvent,
	HostHello,
	HostMountStatus,
	HostSigningRecord,
	HostWelcome,
} from "./protocol.ts";

/** An answer, or the error in its place: a class of error doesn't survive RPC. */
export type Answered<T> = { readonly value: T } | { readonly error: LinkError };

/**
 * What a call to the host answered, and as which of its frames (`CallOptions.onAnswer`): its events are said apart, so
 * one that came after the answer may be heard before it. Absent where the host didn't answer.
 */
export type HostAnswered = Answered<unknown> & { readonly frame?: number };

export interface LinkError extends HostError {
	readonly disconnected?: boolean;
	readonly run?: string;
}

/** `error` as it is sent: all a `HostCallError` says, or a plain failure. */
export function linkError(error: unknown): LinkError {
	if (!(error instanceof HostCallError)) {
		return { code: "internal", message: error instanceof Error ? error.message : String(error), unanswered: true };
	}
	const { code, message, unanswered, disconnected, memoryDropped, left, noSnapshot, run } = error;
	return {
		code,
		message,
		...(unanswered ? { unanswered } : {}),
		...(disconnected ? { disconnected } : {}),
		...(memoryDropped ? { memoryDropped } : {}),
		...(left === undefined ? {} : { left }),
		...(noSnapshot ? { noSnapshot } : {}),
		...(run === undefined ? {} : { run }),
	};
}

export function fromLinkError({ disconnected, run, ...error }: LinkError): HostCallError {
	return new HostCallError(error, { disconnected: disconnected === true, ...(run === undefined ? {} : { run }) });
}

/** `CallOptions`, but what can't be sent: whoever waits stops waiting on its own side. */
export interface LinkCallOptions {
	readonly timeoutMs?: number;
	readonly operationId?: string;
	readonly run?: string;
}

export type LinkCall = (
	method: string,
	params: unknown,
	options: LinkCallOptions,
	onEvents?: (events: readonly HostEvent[]) => Promise<void> | void,
) => Promise<HostAnswered>;

/** A stream to open: a sandbox's port, or a file. */
export type LinkOpen =
	| { readonly sandboxId: string; readonly port: number; readonly acks?: boolean }
	/** `taken`: say as the sandbox takes a write. Only then, as a control plane from before takes that for its end. */
	| { readonly file: FileOpenParams; readonly taken?: true };

/** What comes of an open stream, in order. */
export type StreamSaid = { readonly data: Uint8Array } | { readonly taken: true } | { readonly end: string };
/** What is done to it, in order. */
export type StreamDone =
	| { readonly data: Uint8Array }
	| { readonly ack: number }
	| { readonly finish: true }
	| { readonly close: true };

export interface LinkStream {
	/** Its number on the host's link (`PortStream.stream`). */
	readonly stream: number;
	readonly size?: number;
	readonly take: (done: readonly StreamDone[]) => Promise<void>;
	/** `FileStreamHandle.drained`; a port's resolves at once. */
	readonly drained: () => Promise<void>;
}

/** Why a side is over: with `code`, the host's link is to be closed with it. */
export interface Over {
	readonly code?: number;
	readonly reason: string;
}

/** The holder's side: what the control plane asks of the link. */
export type HeldLink = {
	readonly call: LinkCall;
	readonly open: (
		what: LinkOpen,
		timeoutMs: number,
		said: (said: readonly StreamSaid[]) => Promise<void> | void,
	) => Promise<Answered<LinkStream>>;
	/** Has the holder read the host's welcome (`Seat.ask`) and send it, and the same of its mesh peers. */
	readonly rewelcome: () => Promise<void>;
	readonly remesh: () => Promise<void>;
	/** Resolves once the host's link has ended and all it said is said. Rejects when the holder is gone. */
	readonly over: () => Promise<Over>;
};

/** What a host said of its own accord. */
export type HostSaid =
	| { readonly kind: "heartbeat"; readonly capacity: HostCapacity }
	| { readonly kind: "event"; readonly event: HostEvent; readonly frame?: number }
	| { readonly kind: "usage"; readonly usage: unknown }
	| { readonly kind: "egress"; readonly records: readonly HostEgressRecord[] }
	| { readonly kind: "signing"; readonly records: readonly HostSigningRecord[] }
	| {
			readonly kind: "mounts";
			readonly sandboxId: string;
			readonly mounts: readonly HostMountStatus[];
			readonly at?: number;
	  }
	/** Sandboxes whose ports the holder carried something for. */
	| { readonly kind: "used"; readonly sandboxIds: readonly string[] };

export interface Numbered {
	readonly n: number;
	readonly said: HostSaid;
}

/** What only the control plane knows, asked for the host or by it: `HostHubOptions`' functions of the same names. */
export type SeatQuestion =
	| "welcomeNow"
	| "meshPeersNow"
	| "secrets"
	| "env"
	| "signing"
	| "bucketSource"
	| "diskLocate"
	| "placedOn";

/** The control plane's side: what the holder tells it. Each is refused once the seat is over. */
export type Seat = {
	/** Has the lost sandboxes of the host deleted over `call`, before it is connected (`HostHubOptions.onFence`). */
	readonly fence: (call: LinkCall) => Promise<void>;
	/** The link takes calls from now on. */
	readonly welcomed: () => Promise<void>;
	/** Answers the usage ticks and signing batches settled by now: `taken` to acknowledge, `dropped` never to be. */
	readonly say: (
		items: readonly Numbered[],
	) => Promise<{ readonly taken: readonly number[]; readonly dropped: readonly number[] }>;
	readonly ask: (question: SeatQuestion, params: readonly unknown[]) => Promise<Answered<unknown>>;
	/** Resolves once the seat is over: revoked, taken over, the control plane closing. Rejects when it is gone. */
	readonly over: () => Promise<Over>;
};

/** What taking a host's link comes to. `name` names the seat in a `SentTo`; absent from a control plane from before that. */
export type Attached =
	| { readonly welcome: HostWelcome; readonly seat: Seat; readonly name?: string }
	| { readonly refused: string };

/**
 * By what the control plane sent a client to whoever holds the link of its sandbox's host: where the sandbox was placed,
 * and the seat the host's link had as that was read. Every hello of a host's takes a new seat. So while the link still
 * has that seat, the host has said nothing since of what it holds; without one, it may have.
 */
export interface SentTo {
	readonly placed: BackendPlaced;
	readonly seat?: string;
}

export type Attach = (hello: HostHello, link: HeldLink) => Promise<Attached>;

type Functions = { readonly [name: string]: unknown };

/**
 * `functions`, kept past the call that brought them, until `release`. An RPC stub lasts only as long as that call unless
 * it is kept (`dup`), and holds its session open until it is let go of; a plain function needs neither.
 */
export function keep<T extends Functions>(functions: T): { readonly kept: T; release(): void } {
	const stubs: Disposable[] = [];
	const kept = Object.fromEntries(
		Object.entries(functions).map(([name, value]) => {
			const dup = typeof value === "function" ? (value as { dup?: () => Disposable }).dup : undefined;
			if (typeof dup !== "function") return [name, value];
			const stub = (value as unknown as { dup(): Disposable }).dup();
			stubs.push(stub);
			return [name, stub];
		}),
	) as T;
	return {
		kept,
		release() {
			for (const stub of stubs.splice(0)) stub[Symbol.dispose]();
		},
	};
}

export interface Pump<T> {
	push(item: T): void;
	/** Resolves once all that was pushed before has been sent, or won't be. */
	flushed(): Promise<void>;
	/** Sends nothing more. */
	stop(): void;
}

/**
 * Sends what is pushed in batches, one on its way at a time, in order. Past `most` bytes waiting (as `size` counts them)
 * or when a send fails, it stops, lets go of what it holds and runs `failed`.
 */
export function createPump<T>(options: {
	readonly send: (items: readonly T[]) => Promise<void> | void;
	readonly size: (item: T) => number;
	readonly most: number;
	readonly failed: () => void;
}): Pump<T> {
	let queue: T[] = [];
	let bytes = 0;
	let stopped = false;
	let sending: Promise<void> | undefined;
	const stop = () => {
		stopped = true;
		queue = [];
	};
	const fail = () => {
		if (stopped) return;
		stop();
		options.failed();
	};
	const run = async () => {
		try {
			while (queue.length > 0) {
				const batch = queue;
				const size = bytes;
				queue = [];
				await options.send(batch);
				bytes -= size;
			}
		} catch {
			fail();
		} finally {
			// In the same turn as the queue was last looked at: what is pushed next starts it again.
			sending = undefined;
		}
	};
	return {
		push(item) {
			if (stopped) return;
			queue.push(item);
			bytes += options.size(item) + 64;
			if (bytes > options.most) return fail();
			sending ??= run();
		},
		flushed: () => sending ?? Promise.resolve(),
		stop,
	};
}

/** What `work` answers, or a refusal once `ms` have passed: nothing here waits for ever on the other side. */
export function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms);
		work.then(resolve, reject).finally(() => clearTimeout(timer));
	});
}

/** Lets go of the stubs an RPC answer brought. */
export function letGo(answer: unknown): void {
	(answer as Partial<Disposable> | undefined)?.[Symbol.dispose]?.();
}
