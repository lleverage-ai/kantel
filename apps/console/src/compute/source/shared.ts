// What the compute console's sources share: what each is given, and reading the API's lists and refusals.

import { type Caller, type CreatedBy, KantelApiError, type KantelClient } from "@kantel/api/sdk";
import type { HistoryPage, HostingMode, SandboxesSource } from "@kantel/ui";
import type { LiveSandboxes } from "../live-sandboxes.ts";

export type UiSandbox = Awaited<ReturnType<SandboxesSource["list"]>>[number];

/** What every source shares: the client, how the console runs, and the domain sandbox addresses are under. */
export interface Context {
	readonly api: KantelClient;
	readonly hosting: HostingMode;
	readonly domain: () => string;
	/** Records the SSH gateway's host name, the one hostname the API answers. */
	readonly learnHost: (host: string) => void;
	/** The person signed in, as the probe found them: whom `leave` removes. */
	readonly caller: Caller;
	/**
	 * Environments' names by ID, as last read: a sandbox names only its environment's ID, and the UI shows the name.
	 * Every environment the console reads goes in.
	 */
	readonly environmentNames: Map<string, string>;
	/**
	 * Hosts' names by ID, as last read: a sandbox's move names only the host it is moving to, and the UI shows its name.
	 * Every host the console lists for a move, and every sandbox's own host, goes in.
	 */
	readonly hostNames: Map<string, string>;
	/**
	 * Sandboxes' names by ID, as last read: saving a snapshot may answer without the sandbox's name, and the UI shows
	 * it on the saved snapshot row. Every sandbox the console reads goes in.
	 */
	readonly sandboxNames: Map<string, string>;
	/**
	 * Bucket sources' names and buckets by ID, as last read: a sandbox's bucket mount names only its source's ID, and the
	 * UI shows the name and the bucket where it knows them. Every bucket source the console reads goes in.
	 */
	readonly bucketSources: Map<string, { readonly name: string; readonly bucket: string }>;
	/** Environments and bucket sources that reading them didn't name (gone, or not this caller's to list), by ID. */
	readonly unnamed: Set<string>;
	/** The sandboxes' live changes, one stream per account (live-sandboxes.ts). */
	readonly live: LiveSandboxes;
}

/**
 * The most a sandbox list or a folder asks for at once, the API's longest page: each page is a request of its own, read
 * in turn, so an organisation with hundreds of sandboxes loads in one rather than one per 50.
 */
export const LIST_PAGE = 500;

/** Reads one page of a list: the one at `cursor`, or the first. */
type ReadPage<T> = (cursor?: string) => Promise<{ readonly items: readonly T[]; readonly nextCursor?: string }>;

/** Every page of a list, `onPage` getting each as it comes, with whether another follows. Stops once `signal` aborts. */
export async function allPages<T>(
	read: ReadPage<T>,
	onPage?: (page: readonly T[], more: boolean) => void,
	signal?: AbortSignal,
): Promise<T[]> {
	const items: T[] = [];
	let cursor: string | undefined;
	do {
		signal?.throwIfAborted();
		const page = await read(cursor);
		signal?.throwIfAborted();
		items.push(...page.items);
		cursor = page.nextCursor;
		onPage?.(page.items, cursor !== undefined);
	} while (cursor !== undefined);
	return items;
}

/**
 * Reads every page of a list, publishing intermediate mapped prefixes to `show` on doubling page boundaries
 * (1, 2, 4, 8, ...) so rows beyond page 1 appear promptly while intermediate copies stay O(n) and already-mapped rows
 * keep their object references across publishes. Stops as soon as `signal` aborts.
 */
export async function pagedList<T, U>({
	read,
	view,
	show,
	signal,
	onPage,
}: {
	readonly read: ReadPage<T>;
	readonly view: (item: T) => U;
	readonly show?: (soFar: readonly U[]) => void;
	readonly signal?: AbortSignal;
	readonly onPage?: (page: readonly T[], more: boolean, flush: () => void) => void;
}): Promise<{ readonly raw: readonly T[]; readonly mapped: () => U[]; readonly flush: () => void }> {
	const raw: T[] = [];
	const mapped: U[] = [];
	let pages = 0;
	let nextShow = 1;
	const mapUpTo = (): U[] => {
		while (mapped.length < raw.length) mapped.push(view(raw[mapped.length]!));
		return mapped;
	};
	const flush = () => {
		if (show !== undefined && signal?.aborted !== true) show([...mapUpTo()]);
	};
	await allPages(
		read,
		(page, more) => {
			raw.push(...page);
			pages += 1;
			if (show !== undefined && more && pages === nextShow) {
				nextShow *= 2;
				flush();
			}
			onPage?.(page, more, flush);
		},
		signal,
	);
	return { raw, mapped: mapUpTo, flush };
}

/** One page of a history or a folder, as the UI has it, with the next to read when it's asked for. */
export async function historyPage<T, U>(
	read: ReadPage<T>,
	view: (item: T) => U,
	cursor?: string,
): Promise<HistoryPage<U>> {
	const { items, nextCursor } = await read(cursor);
	return {
		items: items.map(view),
		...(nextCursor === undefined ? {} : { more: () => historyPage(read, view, nextCursor) }),
	};
}

/** A page query's cursor, when there is one. */
export const after = (cursor: string | undefined): { readonly cursor?: string } =>
	cursor === undefined ? {} : { cursor };

/** What the console says when it asks for something Kantel's API has no route for. */
export const notYet = (sentence: string): Error => new Error(sentence);

export const isCode = (error: unknown, code: string): boolean => error instanceof KantelApiError && error.code === code;

/** Who made something, by name where the API gives one. */
export const actorName = (createdBy: CreatedBy): string => createdBy.name ?? createdBy.id;

/** Answers `fallback` where the deployment has the feature off (`not_supported`) or the caller may not (`forbidden`). */
export async function unlessRefused<T>(read: () => Promise<T>, fallback: T): Promise<T> {
	try {
		return await read();
	} catch (caught) {
		if (caught instanceof KantelApiError && (caught.code === "not_supported" || caught.code === "forbidden")) {
			return fallback;
		}
		throw caught;
	}
}
