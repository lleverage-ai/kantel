// The two ways to give a folder files: a button that opens the browser's own chooser, and dropping them on it.

import { type DragEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { Button } from "../../primitives/button.tsx";
import { UploadIcon } from "../../primitives/lucide.tsx";
import type { Dropped } from "./uploads.ts";

/** Upload: one file or several. `onFiles` absent, there is nowhere to put them yet. */
export function UploadButton({ onFiles }: { onFiles: ((files: readonly Dropped[]) => void) | undefined }) {
	const input = useRef<HTMLInputElement>(null);
	return (
		<span className="ml-auto flex-none">
			<input
				ref={input}
				type="file"
				multiple
				hidden
				aria-label="Files to upload"
				onChange={(event) => {
					const chosen = [...(event.currentTarget.files ?? [])];
					// The same file chosen again is another go.
					event.currentTarget.value = "";
					if (chosen.length > 0) onFiles?.(chosen.map((file) => ({ file })));
				}}
			/>
			<Button
				size="sm"
				icon={<UploadIcon size="sm" />}
				disabled={onFiles === undefined}
				onClick={() => input.current?.click()}
			>
				Upload
			</Button>
		</span>
	);
}

/** Whether what is dragged is files, and not a link or some text from a page. */
const hasFiles = ({ dataTransfer }: Pick<DragEvent, "dataTransfer">): boolean => dataTransfer.types.includes("Files");

/** What was dropped, each with whether it is a folder, which only the drop itself can say. */
function droppedOf({ items, files }: DataTransfer): readonly Dropped[] {
	const entries = [...items].filter(({ kind }) => kind === "file").map((item) => item.webkitGetAsEntry?.());
	return [...files].map((file, at) => ({ file, isFolder: entries[at]?.isDirectory === true }));
}

/**
 * Takes files dropped on `children`, saying where they would go while they are over it. Without `onDrop` it takes none.
 * While it does, files dropped beside it do nothing, rather than have the browser leave the page to open one.
 */
export function DropFiles({
	folder,
	onDrop,
	className = "",
	children,
}: {
	folder: string;
	onDrop: ((files: readonly Dropped[]) => void) | undefined;
	className?: string;
	children: ReactNode;
}) {
	// Entering a child leaves its parent, and comes first, so it is over until it has left as often as it entered.
	const inside = useRef(0);
	const [over, setOver] = useState(false);
	const takes = onDrop !== undefined;
	useEffect(() => {
		if (!takes) return;
		const keep = (event: globalThis.DragEvent) => {
			if (event.dataTransfer?.types.includes("Files") !== true || event.defaultPrevented) return;
			event.preventDefault();
			event.dataTransfer.dropEffect = "none";
		};
		window.addEventListener("dragover", keep);
		window.addEventListener("drop", keep);
		return () => {
			window.removeEventListener("dragover", keep);
			window.removeEventListener("drop", keep);
			inside.current = 0;
			setOver(false);
		};
	}, [takes]);
	const out = () => {
		inside.current = 0;
		setOver(false);
	};
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: dropping is a pointer's way in; Upload is everyone's.
		<div
			className={`relative ${className}`}
			onDragEnter={(event) => {
				if (!takes || !hasFiles(event)) return;
				inside.current += 1;
				setOver(true);
			}}
			onDragLeave={(event) => {
				if (!takes || !hasFiles(event)) return;
				inside.current -= 1;
				if (inside.current <= 0) out();
			}}
			onDragOver={(event) => {
				if (!takes || !hasFiles(event)) return;
				event.preventDefault();
				event.dataTransfer.dropEffect = "copy";
			}}
			onDrop={(event) => {
				if (!takes || !hasFiles(event)) return;
				event.preventDefault();
				out();
				onDrop(droppedOf(event.dataTransfer));
			}}
		>
			{children}
			{over ? (
				<div className="pointer-events-none absolute inset-0 z-2 flex items-start justify-center border border-dashed border-drop-line bg-drop-fill p-pad-panel">
					<span className="max-w-full border border-border bg-raised px-3 py-2 text-sm text-fg wrap-anywhere">
						Drop to upload to /{folder}
					</span>
				</div>
			) : null}
		</div>
	);
}
