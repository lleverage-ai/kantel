// A host's link held apart from the control plane, for tests: both halves (held-hosts.ts, link-holder.ts) in one process,
// over a session that behaves as Workers RPC does. What crosses it is copied, what is in flight fails when it breaks, and
// nothing goes over it after.
import { createHeldHosts, type HeldHosts } from "../src/held-hosts.ts";
import type { Attach } from "../src/held-link.ts";
import type { HostHub, HostHubOptions } from "../src/hub.ts";
import { createLinkHolder, type LinkHolder, type LinkHolderOptions } from "../src/link-holder.ts";

type Anything = (...args: unknown[]) => unknown;

/** One RPC session: functions that cross it, either way, are called through it. */
export class Session {
	#broken = false;
	readonly #waiting = new Set<(error: Error) => void>();
	/** What is held up, for a side that doesn't answer. */
	stalled = false;

	break() {
		this.#broken = true;
		for (const fail of [...this.#waiting]) fail(new Error("The object was reset"));
	}

	/** `value` as it arrives: copied, its functions called over the session. */
	carry<T>(value: T): T {
		if (typeof value === "function") {
			const call = value as unknown as Anything;
			return ((...args: unknown[]) => this.#call(call, args)) as unknown as T;
		}
		if (value instanceof Uint8Array || typeof value !== "object" || value === null) return structuredClone(value);
		if (Array.isArray(value)) return value.map((each) => this.carry(each)) as unknown as T;
		return Object.fromEntries(Object.entries(value).map(([key, each]) => [key, this.carry(each)])) as T;
	}

	async #call(call: Anything, args: unknown[]) {
		if (this.#broken) throw new Error("The object was reset");
		const given = args.map((arg) => this.carry(arg));
		let fail: (error: Error) => void = () => undefined;
		const broken = new Promise<never>((_, reject) => {
			fail = reject;
		});
		this.#waiting.add(fail);
		try {
			await Promise.resolve();
			const stalled = this.stalled ? new Promise<never>(() => undefined) : undefined;
			return this.carry(await Promise.race([stalled ?? call(...given), broken]));
		} finally {
			this.#waiting.delete(fail);
		}
	}
}

/** The control plane as its hosts' holders reach it, reset and all. */
export class HeldPlane {
	/** The control plane there is now; undefined while it is down. */
	#hosts: HeldHosts | undefined;
	readonly sessions: Session[] = [];
	readonly #holders = new Map<string, LinkHolder>();
	/** Refuses a seat, as the switch turned off does. */
	refuses: string | undefined;
	constructor(readonly options: Partial<LinkHolderOptions> = {}) {}

	/** `HostsServiceOptions.hub`. */
	readonly hub = (hooks: HostHubOptions): HostHub => {
		this.#hosts = createHeldHosts(hooks);
		return this.#hosts.hub;
	};

	get hosts(): HeldHosts {
		if (this.#hosts === undefined) throw new Error("The control plane is down");
		return this.#hosts;
	}

	/** Its object is reset: every session breaks, and it can't be reached until a service is made over it again. */
	reset() {
		this.#hosts = undefined;
		for (const session of this.sessions.splice(0)) session.break();
	}

	readonly #attach =
		(hostId: string, holder: () => LinkHolder): Attach =>
		async (hello, link) => {
			// One reset is gone, and asks nothing any more.
			if (this.#holders.get(hostId) !== holder()) return new Promise(() => undefined);
			if (this.refuses !== undefined) return { refused: this.refuses };
			const session = new Session();
			this.sessions.push(session);
			const hosts = this.hosts;
			return session.carry(await session.carry(hosts.attach)(hostId, hello, link));
		};

	holder(hostId: string): LinkHolder {
		const known = this.#holders.get(hostId);
		if (known !== undefined) return known;
		return this.fresh(hostId);
	}

	/** The holder's object is reset: the next connection finds a new one. */
	fresh(hostId: string): LinkHolder {
		const holder: LinkHolder = createLinkHolder({
			hostId,
			attach: this.#attach(hostId, () => holder),
			log: () => undefined,
			...this.options,
		});
		this.#holders.set(hostId, holder);
		return holder;
	}

	/** What a `FakeHost` connects to in place of the service: its holder. */
	get front() {
		return {
			hub: {
				accept: (hostId: string, socket: Parameters<LinkHolder["accept"]>[0]) => this.holder(hostId).accept(socket),
			},
		};
	}
}
