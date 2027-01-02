import type { HostStore } from "../src/store.ts";

/** A step of a test held open until it is let go, so an order is made and never hoped for. */
export interface Barrier {
	/** Settles once the step is come to. */
	readonly entered: Promise<void>;
	/** What the step waits for. */
	pass(): Promise<void>;
	/** Lets the step go on. */
	open(): void;
}

export function barrier(): Barrier {
	let enter: () => void = () => undefined;
	let open: () => void = () => undefined;
	const entered = new Promise<void>((resolve) => {
		enter = resolve;
	});
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return {
		entered,
		pass() {
			enter();
			return opened;
		},
		open: () => open(),
	};
}

/** `store`, with its calls held open where a test says, and known to be done. */
export function heldStore(store: HostStore) {
	const held = new Map<keyof HostStore, { readonly at: Barrier; readonly which: (args: unknown[]) => boolean }>();
	const under = new Set<Promise<unknown>>();
	const through = new Proxy(store, {
		get(target, name: keyof HostStore) {
			const real = target[name] as (...args: unknown[]) => Promise<unknown>;
			return (...args: unknown[]) => {
				const next = held.get(name);
				const at = next?.which(args) === true ? next.at : undefined;
				if (at !== undefined) held.delete(name);
				const made = (at === undefined ? Promise.resolve() : at.pass()).then(() => real.apply(target, args));
				under.add(made);
				const over = () => void under.delete(made);
				made.then(over, over);
				return made;
			};
		},
	});
	return {
		store: through,
		/** The next call of `method`, of those `which` picks, waits at the barrier answered, then is made. */
		hold<M extends keyof HostStore>(
			method: M,
			which: (...args: Parameters<HostStore[M]>) => boolean = () => true,
		): Barrier {
			const at = barrier();
			held.set(method, { at, which: (args) => which(...(args as Parameters<HostStore[M]>)) });
			return at;
		},
		/** Once nothing is read or written, and nothing was for a few turns after: what was let go has done all it does. */
		async quiet(): Promise<void> {
			for (let turns = 0; turns < 3; turns++) {
				while (under.size > 0) {
					turns = 0;
					await Promise.allSettled([...under]);
				}
				await turn();
			}
		},
	};
}

/** What is ready to run has run. */
export const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
