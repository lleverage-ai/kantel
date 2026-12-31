// Following sandboxes live: the list and a sandbox's page read again as soon as the source says a sandbox changed
// (`SandboxesSource.watch`), whoever changed it, rather than only after their own changes. The source says which sandbox
// moved, or none when it reconnects and anything may have; the page reads that sandbox again through the source as it
// always does, so what it shows is the source's answer, never the feed's.

import { useEffect, useRef } from "react";
import { keepRead, lastRead } from "../primitives/load.ts";
import type { Sandbox, SandboxesSource } from "./compute-model.ts";

/** How long a burst of changes (a bulk stop, starting then running) is gathered into one read. */
export const WATCH_SETTLE_MS = 150;

const listKey = (accountId: string): string => `sandboxes ${accountId}`;

/** A list as it last was: `partial` where someone left before all of it was read. */
export interface LastSandboxes {
	readonly sandboxes: readonly Sandbox[];
	readonly partial: boolean;
}

/** An account's sandboxes as the list last had them, to show at once when someone comes back to it. */
export const lastSandboxes = (source: SandboxesSource, accountId: string): LastSandboxes | undefined =>
	lastRead(source, listKey(accountId));

/** Keeps the list for the next visit, without those whose create hasn't answered. */
export function keepSandboxes(source: SandboxesSource, accountId: string, { sandboxes, partial }: LastSandboxes): void {
	const made = sandboxes.filter((box) => !box.id.startsWith("pending_"));
	keepRead(source, listKey(accountId), { sandboxes: made, partial });
}

/** Deleted on its own page: the list someone goes back to no longer has it. */
export function forgetSandbox(source: SandboxesSource, { id, accountId }: Pick<Sandbox, "id" | "accountId">): void {
	const last = lastSandboxes(source, accountId);
	if (last === undefined) return;
	keepSandboxes(source, accountId, { ...last, sandboxes: last.sandboxes.filter((box) => box.id !== id) });
}

/** The sandboxes that changed, by ID, each with whether it was deleted; none given, any may have. */
export type SandboxChanges = ReadonlyMap<string, boolean>;

export interface FollowOptions {
	/** Only this sandbox's changes, and every reconnection; absent, every change of the account's. */
	readonly sandboxId?: string;
	/** With `sandboxId`: called at once when that sandbox is deleted, which a read would only answer as not found. */
	readonly onDeleted?: () => void;
	readonly settleMs?: number;
}

/**
 * Watches `accountId`'s sandboxes through `source` and calls `changed` once per burst of changes it cares about, with
 * what changed.
 * Answers a function that stops. Nothing happens without `source.watch`.
 */
export function followSandboxes(
	source: Pick<SandboxesSource, "watch">,
	accountId: string,
	changed: (changes?: SandboxChanges) => void,
	options: FollowOptions = {},
): () => void {
	if (source.watch === undefined) return () => {};
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopped = false;
	let changes: Map<string, boolean> | undefined = new Map();
	const stopWatching = source.watch(accountId, (sandboxId, deleted) => {
		if (stopped) return;
		if (options.sandboxId !== undefined && sandboxId !== undefined && sandboxId !== options.sandboxId) return;
		if (deleted === true && options.sandboxId !== undefined && options.onDeleted !== undefined) {
			options.onDeleted();
			return;
		}
		if (sandboxId === undefined) changes = undefined;
		else changes?.set(sandboxId, deleted === true);
		if (timer !== undefined) return;
		timer = setTimeout(() => {
			timer = undefined;
			const burst = changes;
			changes = new Map();
			if (!stopped) changed(burst);
		}, options.settleMs ?? WATCH_SETTLE_MS);
	});
	return () => {
		stopped = true;
		if (timer !== undefined) clearTimeout(timer);
		stopWatching();
	};
}

/**
 * `followSandboxes` for a page: `reload` while it shows `accountId` (and `sandboxId`, on a sandbox's page, with
 * `onDeleted` once it is deleted).
 */
export function useFollowSandboxes(
	source: SandboxesSource,
	accountId: string | undefined,
	reload: (changes?: SandboxChanges) => void,
	sandbox?: { readonly id: string; readonly onDeleted: () => void },
): void {
	const latest = useRef({ reload, onDeleted: sandbox?.onDeleted });
	latest.current = { reload, onDeleted: sandbox?.onDeleted };
	const sandboxId = sandbox?.id;
	useEffect(() => {
		if (accountId === undefined) return;
		return followSandboxes(
			source,
			accountId,
			(changes) => latest.current.reload(changes),
			sandboxId === undefined ? {} : { sandboxId, onDeleted: () => latest.current.onDeleted?.() },
		);
	}, [source, accountId, sandboxId]);
}

/** The most changed sandboxes read one by one; more are read with the list. */
export const READ_EACH = 10;

/**
 * Keeps a list up with its account: what changes while something is being read waits for that to end, then has one read
 * of its own, of the sandboxes that changed or, where they are many or anything may have, of the list. However fast
 * they come, a read under way is never begun again, and one follows another.
 */
export class ListKeeper {
	readonly #calls: { readList(): void; read(sandboxId: string): Promise<void>; gone(sandboxId: string): void };
	/** What changed since the last read began; undefined, anything may have. */
	#owed: Map<string, boolean> | undefined = new Map();
	#listing = false;
	#reading = false;

	constructor(calls: { readList(): void; read(sandboxId: string): Promise<void>; gone(sandboxId: string): void }) {
		this.#calls = calls;
	}

	/** These changed; none given, any may have. */
	changed(changes?: SandboxChanges): void {
		if (changes === undefined) this.#owed = undefined;
		else for (const [id, deleted] of changes) this.#owed?.set(id, deleted);
		this.#next();
	}

	/** The list is being read, or no longer is. */
	reading(on: boolean): void {
		this.#listing = on;
		this.#next();
	}

	#next(): void {
		const owed = this.#owed;
		if (this.#listing || this.#reading || owed?.size === 0) return;
		this.#owed = new Map();
		if (owed === undefined || owed.size > READ_EACH) {
			this.#listing = true;
			this.#calls.readList();
			return;
		}
		this.#reading = true;
		const reads = [...owed].map(([id, deleted]) => (deleted ? this.#calls.gone(id) : this.#calls.read(id)));
		void Promise.allSettled(reads).then((ends) => {
			this.#reading = false;
			// One that couldn't be read may be gone: the list says.
			if (ends.some((end) => end.status === "rejected")) this.changed();
			else this.#next();
		});
	}
}
