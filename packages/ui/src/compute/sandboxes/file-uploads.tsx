// What is being put in a sandbox from its Files tab: each file with how far it has got, Cancel, what went wrong, and
// whether to replace one that is there. `uploads.ts` does the work.

import { memo, useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { Button, IconButton } from "../../primitives/button.tsx";
import { fileTypeIcon } from "../../primitives/file-icons.ts";
import { CloseIcon, LucideFolderIcon } from "../../primitives/lucide.tsx";
import { CommandBlock } from "../../primitives/one-time-secret.tsx";
import { bytesText, cliCopyInCommand, type SandboxesSource } from "../compute-model.ts";
import { createUploads, type Upload, type Uploads, underWay } from "./uploads.ts";

/**
 * The uploads into one sandbox, for as long as its page is open, whichever of its tabs shows: leaving the page lets go of
 * them. Undefined where there is no uploading.
 */
export function useUploads(files: SandboxesSource["files"], sandboxId: string): Uploads | undefined {
	const uploads = useMemo(
		() =>
			files?.upload === undefined
				? undefined
				: createUploads((...sent) => files.upload?.(sandboxId, ...sent) as Promise<void>),
		[files, sandboxId],
	);
	useEffect(() => () => uploads?.stop(), [uploads]);
	// Only whether: how far each has got draws its row again, not the page.
	const going = useSyncExternalStore(uploads?.subscribe ?? noChange, () => uploads?.list().some(underWay) === true);
	// Closing the tab would end what is on its way: the browser asks first.
	useEffect(() => {
		if (!going) return;
		const ask = (event: BeforeUnloadEvent) => event.preventDefault();
		window.addEventListener("beforeunload", ask);
		return () => window.removeEventListener("beforeunload", ask);
	}, [going]);
	return uploads;
}

const noChange = () => () => {};

/** `Uploads.changes`, as it moves on. */
export const useUploadChanges = (uploads: Uploads | undefined): number | undefined =>
	useSyncExternalStore(uploads?.subscribe ?? noChange, () => uploads?.changes());

/** "45% of 12 MB": how far one has got. All of it sent, its sandbox still has to put it in place. */
const sentText = (sent: number, size: number): string =>
	sent >= size ? "Finishing" : `${Math.floor((sent / size) * 100)}% of ${bytesText(size)}`;

/** What became of one, as it is said aloud: not each step of its way. */
const saidOf = ({ name, folder, state }: Upload): string | undefined =>
	state.is === "done"
		? `Uploaded ${name}`
		: state.is === "asks"
			? `There's already a file called ${name}`
			: state.is === "failed"
				? `${name} wasn't uploaded. ${state.why}`
				: state.is === "cancelled"
					? `Cancelled ${name}. ${mayBeThere(state.replacing, folder)}`
					: undefined;

/** What a cancel that may have come too late says. */
const mayBeThere = (replacing: boolean, folder: string): string =>
	`It may have ${replacing ? "replaced the file that was there" : "arrived"} before it was cancelled: look in /${folder}.`;

/** What a row's buttons do to it. */
type Act = "replace" | "retry" | "remove";

export function FileUploads({ uploads, sandboxId }: { uploads: Uploads; sandboxId: string }) {
	const list = useSyncExternalStore(uploads.subscribe, uploads.list);
	const region = useRef<HTMLDivElement>(null);
	const said = list.map(saidOf).filter((text) => text !== undefined);
	/** Does `act` to a row, and keeps the focus that goes with its button among the rows. */
	const onAct = useCallback(
		(act: Act, key: number) => {
			uploads[act](key);
			region.current?.focus();
		},
		[uploads],
	);
	return (
		// Out of the layout with nothing in it, yet there to keep the focus of the last one taken off.
		<div ref={region} tabIndex={-1} className={`outline-none ${list.length === 0 ? "absolute" : ""}`}>
			<p role="status" className="kt-sr-only">
				{said.at(-1)}
			</p>
			{list.length === 0 ? null : (
				<section aria-label="Uploads" className="flex min-w-0 flex-col rounded-panel border border-border bg-raised">
					<ul className="m-0 flex list-none flex-col divide-y divide-border p-0">
						{list.map((upload) => (
							<UploadRow key={upload.key} upload={upload} sandboxId={sandboxId} onAct={onAct} />
						))}
					</ul>
					{list.some(underWay) ? (
						<p className="m-0 border-t border-border px-3 py-2 text-sm text-muted">
							Keep this sandbox's page open until they are in.
						</p>
					) : null}
				</section>
			)}
		</div>
	);
}

/** Drawn again only as its own upload changes, so how far one has got draws one row, however long the list. */
const UploadRow = memo(function UploadRow({
	upload: { key, name, folder, size, isFolder, state },
	sandboxId,
	onAct,
}: {
	upload: Upload;
	sandboxId: string;
	onAct: (act: Act, key: number) => void;
}) {
	const Icon = isFolder ? LucideFolderIcon : fileTypeIcon({ name, type: "" });
	const wrong = state.is === "failed";
	const going = state.is === "waiting" || state.is === "sending";
	return (
		<li className="flex min-w-0 flex-col gap-1.5 px-3 py-2 text-sm" data-upload={state.is}>
			<div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
				<span className="flex min-w-0 flex-1 basis-40 items-center gap-2">
					<Icon size="sm" className="flex-none text-muted" />
					<span className="min-w-0 truncate text-fg" title={`/${folder === "" ? "" : `${folder}/`}${name}`}>
						{name}
					</span>
				</span>
				<span className="ml-auto flex flex-none items-center gap-2">
					{state.is === "asks" ? (
						<Button size="xs" aria-label={`Replace ${name}`} onClick={() => onAct("replace", key)}>
							Replace
						</Button>
					) : null}
					{wrong ? (
						<Button size="xs" aria-label={`Try ${name} again`} onClick={() => onAct("retry", key)}>
							Try again
						</Button>
					) : null}
					{state.is === "waiting" ? <span className="text-muted">Waiting</span> : null}
					{state.is === "sending" ? (
						<span className="text-muted tabular-nums">{sentText(state.sent, size)}</span>
					) : null}
					{state.is === "done" ? <span className="text-muted">Uploaded</span> : null}
					{state.is === "cancelled" ? <span className="text-muted">Cancelled</span> : null}
					<IconButton
						size="xs"
						variant="ghost"
						label={
							going ? `Cancel ${name}` : state.is === "asks" ? `Keep the ${name} that is there` : `Dismiss ${name}`
						}
						icon={<CloseIcon size="sm" />}
						onClick={() => onAct("remove", key)}
					/>
				</span>
			</div>
			{state.is === "sending" ? (
				<div
					role="progressbar"
					aria-label={name}
					aria-valuemin={0}
					aria-valuemax={100}
					aria-valuenow={size === 0 ? 100 : Math.floor((state.sent / size) * 100)}
					className="h-1 overflow-hidden rounded-mark bg-active"
				>
					<span
						className="block h-full origin-left rounded-mark bg-muted transition-transform"
						style={{ transform: `scaleX(${size === 0 ? 1 : state.sent / size})` }}
					/>
				</div>
			) : null}
			{state.is === "asks" ? (
				<p className="m-0 text-muted">There's already one in {folder === "" ? "/" : `/${folder}`}. Replace it?</p>
			) : null}
			{state.is === "cancelled" ? <p className="m-0 text-muted">{mayBeThere(state.replacing, folder)}</p> : null}
			{wrong ? <p className="m-0 wrap-anywhere text-status-error">{state.why}</p> : null}
			{state.is === "by-cli" ? (
				<>
					<p className="m-0 text-muted">{state.why}</p>
					<CommandBlock command={cliCopyInCommand(sandboxId, name, folder, isFolder)} />
				</>
			) : null}
		</li>
	);
});
