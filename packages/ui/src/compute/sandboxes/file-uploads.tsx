// What is being put in a sandbox from its Files tab: each file with how far it has got, Cancel, what went wrong, and
// whether to replace one that is there. `uploads.ts` does the work.

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Button, IconButton } from "../../primitives/button.tsx";
import { fileTypeIcon } from "../../primitives/file-icons.ts";
import { CloseIcon, LucideFolderIcon } from "../../primitives/lucide.tsx";
import { CommandBlock } from "../../primitives/one-time-secret.tsx";
import { bytesText, cliCopyInCommand, type SandboxesSource } from "../compute-model.ts";
import { createUploads, type Upload, type Uploads, underWay } from "./uploads.ts";

export interface SandboxUploads extends Uploads {
	/** Moves on each time a folder may have another file in it. */
	readonly settled: number;
}

/**
 * The uploads into one sandbox, for as long as its page is open, whichever of its tabs shows: leaving the page lets go of
 * them. Undefined where there is no uploading.
 */
export function useUploads(files: SandboxesSource["files"], sandboxId: string): SandboxUploads | undefined {
	const [settled, setSettled] = useState(0);
	const uploads = useMemo(
		() =>
			files?.upload === undefined
				? undefined
				: createUploads(
						(...sent) => files.upload?.(sandboxId, ...sent) as Promise<void>,
						() => setSettled((count) => count + 1),
					),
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
	return useMemo(() => (uploads === undefined ? undefined : { ...uploads, settled }), [uploads, settled]);
}

const noChange = () => () => {};

/** "45% of 12 MB": how far one has got. All of it sent, its sandbox still has to put it in place. */
const sentText = (sent: number, size: number): string =>
	sent >= size ? "Finishing" : `${Math.floor((sent / size) * 100)}% of ${bytesText(size)}`;

/** What became of one, as it is said aloud: not each step of its way. */
const saidOf = ({ name, state }: Upload): string | undefined =>
	state.is === "done"
		? `Uploaded ${name}`
		: state.is === "asks"
			? `There's already a file called ${name}`
			: state.is === "failed"
				? `${name} wasn't uploaded. ${state.why}`
				: undefined;

export function FileUploads({ uploads, sandboxId }: { uploads: Uploads; sandboxId: string }) {
	const list = useSyncExternalStore(uploads.subscribe, uploads.list);
	const region = useRef<HTMLDivElement>(null);
	const said = list.map(saidOf).filter((text) => text !== undefined);
	/** Does `act` to a row, and keeps the focus that goes with its button among the rows. */
	const acting = (key: number, act: (key: number) => void) => () => {
		act(key);
		region.current?.focus();
	};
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
							<UploadRow
								key={upload.key}
								upload={upload}
								sandboxId={sandboxId}
								onReplace={acting(upload.key, uploads.replace)}
								onRetry={acting(upload.key, uploads.retry)}
								onRemove={acting(upload.key, uploads.remove)}
							/>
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

function UploadRow({
	upload: { name, folder, size, isFolder, state },
	sandboxId,
	onReplace,
	onRetry,
	onRemove,
}: {
	upload: Upload;
	sandboxId: string;
	onReplace: () => void;
	onRetry: () => void;
	onRemove: () => void;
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
						<Button size="xs" aria-label={`Replace ${name}`} onClick={onReplace}>
							Replace
						</Button>
					) : null}
					{wrong ? (
						<Button size="xs" aria-label={`Try ${name} again`} onClick={onRetry}>
							Try again
						</Button>
					) : null}
					{state.is === "waiting" ? <span className="text-muted">Waiting</span> : null}
					{state.is === "sending" ? (
						<span className="text-muted tabular-nums">{sentText(state.sent, size)}</span>
					) : null}
					{state.is === "done" ? <span className="text-muted">Uploaded</span> : null}
					<IconButton
						size="xs"
						variant="ghost"
						label={
							going ? `Cancel ${name}` : state.is === "asks" ? `Keep the ${name} that is there` : `Dismiss ${name}`
						}
						icon={<CloseIcon size="sm" />}
						onClick={onRemove}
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
			{wrong ? <p className="m-0 wrap-anywhere text-status-error">{state.why}</p> : null}
			{state.is === "by-cli" ? (
				<>
					<p className="m-0 text-muted">{state.why}</p>
					<CommandBlock command={cliCopyInCommand(sandboxId, name, folder, isFolder)} />
				</>
			) : null}
		</li>
	);
}
