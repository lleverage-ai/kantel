// Files on their way into a sandbox from its Files tab, one after another: what becomes of each, with no view. One that
// would take another's place waits to be told to, and holds none of the others up.

import { mayBeDone } from "../../primitives/load.ts";
import type { FileUpload } from "../compute-model.ts";
import { FileThereError, FileTooLargeError, messageOf } from "../compute-model.ts";

/** What becomes of a file, in the order it may. Only `waiting` and `sending` go on by themselves. */
export type UploadState =
	| { readonly is: "waiting" }
	| { readonly is: "sending"; readonly sent: number }
	/** One of its name is there: whether to replace it is being asked. */
	| { readonly is: "asks" }
	| { readonly is: "done" }
	| { readonly is: "failed"; readonly why: string }
	/**
	 * Let go of once it was on its way, so it may be there all the same: until its folder has been read since (`wasRead`).
	 * `replacing`: in place of a file that was there.
	 */
	| { readonly is: "cancelled"; readonly replacing: boolean }
	/** It can't go from here, and can by the CLI. */
	| { readonly is: "by-cli"; readonly why: string };

export interface Upload {
	readonly key: number;
	readonly name: string;
	/** The folder it goes to, from the root, with no leading slash. */
	readonly folder: string;
	readonly size: number;
	readonly isFolder: boolean;
	readonly state: UploadState;
}

/** A file to put in a folder; a folder is known only to be one, and can't be. */
export interface Dropped {
	readonly file: File;
	readonly isFolder?: boolean;
}

export type SendFile = (path: string, file: Blob, how: FileUpload) => Promise<void>;

export interface Uploads {
	/** The same array until something changes. */
	readonly list: () => readonly Upload[];
	readonly subscribe: (listener: () => void) => () => void;
	readonly add: (folder: string, files: readonly Dropped[]) => void;
	/** Sends one that asks, in place of what is there. */
	readonly replace: (key: number) => void;
	/** Sends one that failed again, asking again before it replaces anything. */
	readonly retry: (key: number) => void;
	/** Lets go of one, whatever has become of it, and takes it off the list, or has it say that it may be there. */
	readonly remove: (key: number) => void;
	/** Moves on each time a folder may have another file in it than it had. */
	readonly changes: () => number;
	/** `folder` was read, in a read begun when `changes` was `at`: what was cancelled before then shows there, or not. */
	readonly wasRead: (folder: string, at: number) => void;
	/** Lets go of them all. */
	readonly stop: () => void;
}

export const TOO_BIG = "It's too big to upload here. Copy it with the CLI:";
export const IS_FOLDER = "It's a folder, which can't be uploaded here. Copy it with the CLI:";

/** Why one wasn't put there, or may have been: trying again finds it, and asks. */
const uploadFailure = (error: unknown): string => {
	const why = messageOf(error, "Kantel couldn't upload it.");
	if (!mayBeDone(error)) return why;
	const said =
		error instanceof Object && "status" in error ? `${why.replace(/[.\s]+$/, "")}.` : "Kantel didn't answer.";
	return `${said} It may be there all the same: look before you try again.`;
};

/**
 * How long after a cancel its folder is read for what came of it: what its sandbox was already putting there is there by
 * then, and whoever cancelled has read that it may be.
 */
export const CANCEL_SETTLES_MS = 2_000;

/** Whether one goes on by itself. */
export const underWay = ({ state }: Upload): boolean => state.is === "waiting" || state.is === "sending";

export function createUploads(send: SendFile): Uploads {
	let list: readonly Upload[] = [];
	let next = 1;
	let changes = 0;
	/** The file of each that may still be sent, and whether what is there is to be replaced. */
	const files = new Map<number, { readonly file: File; replace: boolean }>();
	/** For each that was cancelled, the wait before its folder is read for it, then the `changes` that read is from. */
	const cancelled = new Map<number, { readonly wait: ReturnType<typeof setTimeout>; from?: number }>();
	let sending: { readonly key: number; readonly letGo: AbortController } | undefined;
	const listeners = new Set<() => void>();
	const set = (to: readonly Upload[]) => {
		list = to;
		for (const listener of listeners) listener();
	};
	const become = (key: number, state: UploadState) =>
		set(list.map((upload) => (upload.key === key ? { ...upload, state } : upload)));
	const forget = (gone: ReadonlySet<number>) => {
		for (const key of gone) {
			files.delete(key);
			clearTimeout(cancelled.get(key)?.wait);
			cancelled.delete(key);
		}
		set(list.filter(({ key }) => !gone.has(key)));
	};
	const changed = () => {
		changes += 1;
		for (const listener of listeners) listener();
	};

	const go = async () => {
		if (sending !== undefined) return;
		const upload = list.find(({ state }) => state.is === "waiting");
		const held = upload === undefined ? undefined : files.get(upload.key);
		if (upload === undefined || held === undefined) return;
		const { key, folder, name } = upload;
		const letGo = new AbortController();
		sending = { key, letGo };
		become(key, { is: "sending", sent: 0 });
		let end: UploadState = { is: "done" };
		try {
			await send(folder === "" ? name : `${folder}/${name}`, held.file, {
				replace: held.replace,
				onSent: (sent) => {
					if (!letGo.signal.aborted) become(key, { is: "sending", sent });
				},
				signal: letGo.signal,
			});
		} catch (error) {
			end =
				error instanceof FileThereError
					? { is: "asks" }
					: error instanceof FileTooLargeError
						? { is: "by-cli", why: TOO_BIG }
						: { is: "failed", why: uploadFailure(error) };
		}
		sending = undefined;
		// A file that won't be sent again isn't kept: the browser may hold all of it.
		if (end.is === "done" || end.is === "by-cli") files.delete(key);
		if (!letGo.signal.aborted) become(key, end);
		// Cancelled as its sandbox answered: that it is there, or was left for what is, is known after all.
		else if (cancelled.has(key) && end.is === "done") {
			clearTimeout(cancelled.get(key)?.wait);
			cancelled.delete(key);
			become(key, end);
		} else if (cancelled.has(key) && end.is !== "failed") forget(new Set([key]));
		if (end.is === "done" || end.is === "failed") changed();
		void go();
	};
	const again = (key: number, was: UploadState["is"], replace?: true) => {
		const held = files.get(key);
		if (held === undefined || list.find((upload) => upload.key === key)?.state.is !== was) return;
		// For this go alone: what is there by the next may be another's.
		held.replace = replace === true;
		become(key, { is: "waiting" });
		void go();
	};
	return {
		list: () => list,
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		add: (folder, dropped) => {
			const added = dropped.map(({ file, isFolder = false }): Upload => {
				const key = next++;
				if (!isFolder) files.set(key, { file, replace: false });
				const state: UploadState = isFolder ? { is: "by-cli", why: IS_FOLDER } : { is: "waiting" };
				return { key, name: file.name, folder, size: file.size, isFolder, state };
			});
			set([...list, ...added]);
			void go();
		},
		replace: (key) => again(key, "asks", true),
		retry: (key) => again(key, "failed"),
		remove: (key) => {
			if (sending?.key !== key || sending.letGo.signal.aborted) return forget(new Set([key]));
			const wait = setTimeout(() => {
				const held = cancelled.get(key);
				if (held === undefined) return;
				held.from = changes + 1;
				changed();
			}, CANCEL_SETTLES_MS);
			cancelled.set(key, { wait });
			become(key, { is: "cancelled", replacing: files.get(key)?.replace === true });
			files.delete(key);
			sending.letGo.abort();
		},
		changes: () => changes,
		wasRead: (folder, at) => {
			const told = list.filter(
				(upload) => upload.folder === folder && (cancelled.get(upload.key)?.from ?? at + 1) <= at,
			);
			if (told.length > 0) forget(new Set(told.map(({ key }) => key)));
		},
		stop: () => {
			forget(new Set(list.map(({ key }) => key)));
			sending?.letGo.abort();
		},
	};
}
