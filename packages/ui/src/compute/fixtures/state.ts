// What the subjects' fakes share: the clock the samples are on, how a call is answered, and the records more than one of
// them reads or changes. `source.ts` makes it once for each source and hands it to each fake. What only one subject has
// (its keys, its webhooks) that subject keeps to itself. This file knows no subject, so that each may import it.

import type {
	ComputeAccount,
	EgressGrant,
	Environment,
	Host,
	HostingMode,
	Pool,
	Sandbox,
	SandboxSnapshot,
	SavedSnapshot,
} from "../compute-model.ts";
import type { ComputeFixtureOptions } from "./options.ts";
import { FIXTURE_NOW } from "./time.ts";

/** The samples' clock: still at `FIXTURE_NOW`, or running from the `now` a live console opened at. */
export interface FixtureClock {
	/** A sample's time, moved as far as the source's start is from `FIXTURE_NOW`. */
	readonly at: (time: number) => number;
	readonly now: () => number;
	/** A record with the times under `keys` moved by `at`. */
	readonly moved: <T extends object>(record: T, keys: readonly (keyof T)[]) => T;
}

/** How a call is answered: after a moment, or as the options that hang, fail, refuse or slow it say. */
export interface FixtureAnswers {
	/** Any call's answer. */
	readonly gate: <T>(make: () => T | Promise<T>) => Promise<T>;
	/** A create's, stop's, resume's or fork's answer: with `slow`, none to the first; with `refusesFirst`, a refusal. */
	readonly answer: <T>(call: string, make: () => T | Promise<T>) => Promise<T>;
}

export interface FixtureState extends FixtureClock, FixtureAnswers {
	readonly options: ComputeFixtureOptions;
	readonly hosting: HostingMode;
	readonly accounts: ComputeAccount[];
	/** Each account's plan, by the account's ID. */
	readonly planOf: Map<string, string>;
	readonly sandboxes: Map<string, Sandbox>;
	/** Each sandbox's own snapshots, newest first, by the sandbox's ID. */
	readonly history: Map<string, SandboxSnapshot[]>;
	readonly saved: Map<string, SavedSnapshot>;
	readonly environments: Map<string, Environment>;
	/** The environments whose files and repositories a stopped sandbox gets when it next starts, by the sandbox's ID. */
	readonly pendingEnvironments: Map<string, Set<string>>;
	/** Each sandbox's own egress grants, by the sandbox's ID. */
	readonly sandboxGrants: Map<string, readonly EgressGrant[]>;
	readonly hosts: Map<string, Host>;
	readonly pools: Map<string, Pool>;
}

export function createFixtureClock(options: ComputeFixtureOptions): FixtureClock {
	// Shift every time onto `now`, so a live console shows ages and countdowns from the moment it opened.
	const shift = (options.now ?? FIXTURE_NOW) - FIXTURE_NOW;
	const at = (time: number): number => time + shift;
	const now = (): number => (options.now === undefined ? FIXTURE_NOW : Date.now());
	const moved = <T extends object>(record: T, keys: readonly (keyof T)[]): T => {
		const copy = { ...record } as Record<string, unknown>;
		for (const key of keys) {
			const value = copy[key as string];
			if (typeof value === "number") copy[key as string] = at(value);
		}
		return copy as T;
	};
	return { at, now, moved };
}

export function createFixtureAnswers(options: ComputeFixtureOptions): FixtureAnswers {
	const gate = async <T>(make: () => T | Promise<T>): Promise<T> => {
		if (options.hang === true) return new Promise<T>(() => {});
		if (options.fail === true) throw new Error("Kantel can't be reached right now.");
		await new Promise((resolve) => setTimeout(resolve, 60));
		return make();
	};
	const asked = new Set<string>();
	const answer = <T>(call: string, make: () => T | Promise<T>): Promise<T> => {
		if (options.refusesFirst !== undefined && options.refusesFirst !== false && !asked.has(call)) {
			asked.add(call);
			return gate<T>(async () => {
				if (options.refusesFirst === "late") await new Promise((resolve) => setTimeout(resolve, 2_000));
				throw new Error("The host isn't answering. Try again.");
			});
		}
		if (options.slow !== true) return gate(make);
		if (asked.has(call)) return Promise.reject(new Error("Asked twice."));
		asked.add(call);
		return new Promise<T>(() => {});
	};
	return { gate, answer };
}

/** The record with this ID, or the refusal Kantel has for one that isn't there. */
export const find = <T>(map: Map<string, T>, id: string, what: string): T => {
	const found = map.get(id);
	if (found === undefined) throw new Error(`No ${what} ${id}.`);
	return found;
};

/** Keeps a record under its ID, and answers it. */
export const put = <T extends { readonly id: string }>(map: Map<string, T>, record: NoInfer<T>): T => {
	map.set(record.id, record);
	return record;
};
