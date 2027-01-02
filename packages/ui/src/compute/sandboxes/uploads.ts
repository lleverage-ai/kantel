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
	/** Lets go of one, whatever has become of it, and takes it off the list. */
	readonly remove: (key: number) => void;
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

/** Whether one goes on by itself. */
export const underWay = ({ state }: Upload): boolean => state.is === "waiting" || state.is === "sending";

/** `settled`: a folder may have another file in it than it had. */
export function createUploads(send: SendFile, settled: (folder: string) => void): Uploads {
	let list: readonly Upload[] = [];
	let next = 1;
	/** Each one's file, and whether what is there is to be replaced. */
	const files = new Map<number, { readonly file: File; replace: boolean }>();
	let sending: { readonly key: number; readonly letGo: AbortController } | undefined;
	const listeners = new Set<() => void>();
	const set = (to: readonly Upload[]) => {
		list = to;
		for (const listener of listeners) listener();
	};
	const become = (key: number, state: UploadState) =>
		set(list.map((upload) => (upload.key === key ? { ...upload, state } : upload)));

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
		// One let go of has left the list already, and may have arrived all the same.
		if (!letGo.signal.aborted) become(key, end);
		if (end.is === "done" || end.is === "failed") settled(folder);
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
			files.delete(key);
			set(list.filter((upload) => upload.key !== key));
			if (sending?.key === key) sending.letGo.abort();
		},
		stop: () => {
			files.clear();
			set([]);
			sending?.letGo.abort();
		},
	};
}
