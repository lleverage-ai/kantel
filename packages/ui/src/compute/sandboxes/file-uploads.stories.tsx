import { useState } from "react";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import { FileThereError, FileTooLargeError, type FileUpload } from "../compute-model.ts";
import { FileUploads } from "./file-uploads.tsx";
import { createUploads, type Dropped, type Uploads } from "./uploads.ts";

export default { title: "Compute/File uploads" } satisfies StoryDefault;

const MB = 1024 * 1024;
/** A file that says it is this big, and holds nothing. */
const sized = (name: string, size: number, isFolder = false): Dropped => ({
	file: Object.defineProperty(new File([], name), "size", { value: size }),
	isFolder,
});

type Send = (path: string, how: FileUpload) => Promise<void>;

function Scenario({
	files,
	send,
	folder = "home/user",
	then,
}: {
	files: readonly Dropped[];
	send: Send;
	folder?: string;
	then?: (uploads: Uploads) => void;
}) {
	const [uploads] = useState(() => {
		const made = createUploads((path, _file, how) => send(path, how));
		made.add(folder, files);
		then?.(made);
		return made;
	});
	return <FileUploads uploads={uploads} sandboxId="sbx_7f3k2m9qa1" />;
}

/** Each by what its name says becomes of it. */
const byName: Send = async (path, { replace, onSent }) => {
	if (path.endsWith("notes.md") && !replace) throw new FileThereError();
	if (path.endsWith(".iso")) throw new FileTooLargeError();
	if (path.endsWith("report.pdf")) throw new Error("The sandbox's disk is full. Free some space, then try again.");
	if (!path.endsWith("model.safetensors")) return;
	onSent(540 * MB);
	return new Promise<never>(() => {});
};

const ALL = [
	sized("logo.svg", 4_100),
	sized("notes.md", 412),
	sized("report.pdf", 3 * MB),
	sized("ubuntu-26.04-live-server-amd64.iso", 2_900 * MB),
	sized("site", 0, true),
	sized("model.safetensors", 1_200 * MB),
	sized("data.csv", 18 * MB),
];

/** One in, one that is there already, one that failed, one too big, a folder, one on its way and one waiting. */
export const Every: Story = () => <Scenario files={ALL} send={byName} />;

/** The same on a phone. */
export const EveryMobile: Story = () => <Scenario files={ALL} send={byName} />;
EveryMobile.meta = { width: 390 };

/** One on its way, with a name as long as one may be. */
export const LongName: Story = () => (
	<Scenario
		files={[sized(`${"quarterly-results-and-their-appendices-".repeat(6)}.safetensors`, 1_200 * MB)]}
		send={async (_path, { onSent }) => {
			onSent(540 * MB);
			return new Promise<never>(() => {});
		}}
	/>
);

/** All of it sent, and its sandbox still putting it in place. */
export const Finishing: Story = () => (
	<Scenario
		files={[sized("data.csv", 18 * MB)]}
		send={async (_path, { onSent }) => {
			onSent(18 * MB);
			return new Promise<never>(() => {});
		}}
	/>
);

/** Cancelled on their way, one of them in place of a file that was there: each may have arrived first. */
export const Cancelled: Story = () => (
	<Scenario
		files={[sized("notes.md", 412), sized("data.csv", 18 * MB)]}
		send={async (path, { replace, signal }) => {
			if (path.endsWith("notes.md") && !replace) throw new FileThereError();
			return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
		}}
		then={(uploads) => {
			const cancelled = new Set<number>();
			uploads.subscribe(() => {
				for (const { key, state } of uploads.list()) {
					if (state.is === "asks") uploads.replace(key);
					if (state.is !== "sending" || cancelled.has(key)) continue;
					cancelled.add(key);
					uploads.remove(key);
				}
			});
		}}
	/>
);

/** The same on a phone. */
export const CancelledMobile: Story = () => <Cancelled />;
CancelledMobile.meta = { width: 390 };
