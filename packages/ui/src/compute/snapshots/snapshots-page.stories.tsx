import { useState } from "react";
import type { Story, StoryDefault } from "../../workbench/ladle.ts";
import type { FileRange, HistoryPage, SnapshotEntry, SnapshotsSource } from "../compute-model.ts";
import {
	API_SERVER,
	type ComputeFixtureOptions,
	createComputeFixtures,
	DEBIAN_CI,
	FIXTURE_NOW,
	LLEVERAGE,
} from "../fixtures.ts";
import { computePage } from "../parts.tsx";
import { type FilesAt, SnapshotFiles } from "./snapshot-files.tsx";
import { SnapshotsPage, type SnapshotsView } from "./snapshots-page.tsx";

export default { title: "Compute/Snapshots page" } satisfies StoryDefault;

// Each story keeps its own source, so Delete takes a snapshot out of its list.
function Scenario({
	options,
	initialView,
	hostsOf,
	search,
	change = (saved) => saved,
	narrow = false,
}: {
	options?: ComputeFixtureOptions;
	initialView?: SnapshotsView;
	hostsOf?: string;
	search?: string;
	change?: (saved: SnapshotsSource["saved"]) => SnapshotsSource["saved"];
	narrow?: boolean;
}) {
	const [source] = useState(() => {
		const made = createComputeFixtures(options);
		return { ...made, snapshots: { ...made.snapshots, saved: change(made.snapshots.saved) } };
	});
	return (
		<SnapshotsPage
			source={source.snapshots}
			sandboxes={source.sandboxes}
			sandboxHref={(id) => `#${id}/overview`}
			account={LLEVERAGE}
			now={FIXTURE_NOW}
			{...(initialView === undefined ? {} : { initialView })}
			{...(hostsOf === undefined ? {} : { hostsOf })}
			{...(search === undefined ? {} : { initialSearch: search })}
			narrow={narrow}
			// The console opens New sandbox with the snapshot chosen; here the menu item is only shown.
			onStartFrom={() => {}}
		/>
	);
}

/** An organisation's saved snapshots: microVMs and an isolate, one whose sandbox has since gone. */
export const Saved: Story = () => <Scenario />;

/** The same on a phone. */
export const SavedMobile: Story = () => <Scenario narrow />;
SavedMobile.meta = { width: 390 };

/** What a CI job saves by name, two hundred of them, after the others: the page has them all once it has read each part. */
const many =
	(rest: "comes" | "hangs"): ((saved: SnapshotsSource["saved"]) => SnapshotsSource["saved"]) =>
	(saved) =>
	async (accountId, show) => {
		const first = await saved(accountId);
		show?.(first);
		if (rest === "hangs") return new Promise<never>(() => {});
		const [like] = first;
		const jobs = Array.from({ length: 200 }, (_, at) => ({
			...(like as (typeof first)[number]),
			id: `ssn_ci_${at}`,
			name: `ci-web-${1000 + at}`,
			description: "",
			sandboxName: "ci-runner",
			labels: { commit: `c0ffee${at.toString(16).padStart(2, "0")}`, job: "web" },
			createdAt: FIXTURE_NOW - (at + 30) * 86_400_000,
			uses: 0,
		}));
		return [...first, ...jobs];
	};

/** Two hundred in the console, whose page is as tall as its window: they scroll under the search, which stays in view. */
export const SavedMany: Story = () => (
	<main className="kt-fill flex h-screen flex-col overflow-y-auto">
		<Scenario change={many("comes")} />
	</main>
);

/** One found among two hundred by its label. */
export const Searched: Story = () => <Scenario change={many("comes")} search="commit=c0ffee2a" />;

/** The same on a phone. */
export const SearchedMobile: Story = () => <Scenario change={many("comes")} search="commit=c0ffee2a" narrow />;
SearchedMobile.meta = { width: 390 };

/** None has what is searched for. */
export const SearchedNone: Story = () => <Scenario search="no such snapshot" />;

/** None of those read so far does, with the rest on its way. */
export const SearchedNoneSoFar: Story = () => <Scenario change={many("hangs")} search="ci-web" />;

/** node22-base was saved on an outdated base: sandboxes started from it start on the old one, its badge says. */
export const BaseOutdated: Story = () => <Scenario />;

/** One sandbox's history, newest first: taken when it stopped, and when someone asked. */
export const BySandbox: Story = () => <Scenario initialView={{ name: "sandbox", sandboxId: API_SERVER.id }} />;

/** A running sandbox that never stopped, so with no snapshot yet. */
export const BySandboxNoneYet: Story = () => <Scenario initialView={{ name: "sandbox", sandboxId: DEBIAN_CI.id }} />;

/** A history that goes on past what was read: Show more reads its next part, which here can't be read the first time. */
export const HistoryGoesOn: Story = () => {
	const [source] = useState(() => {
		const { snapshots, sandboxes } = createComputeFixtures();
		let tries = 0;
		return {
			sandboxes,
			snapshots: {
				...snapshots,
				history: async (id: string) => {
					const { items } = await snapshots.history(id);
					const older = items.map((item) => ({
						...item,
						id: `${item.id}_older`,
						takenAt: item.takenAt - 3 * 86_400_000,
						...(item.expiresAt === undefined ? {} : { expiresAt: item.expiresAt - 3 * 86_400_000 }),
					}));
					const more = async () => {
						tries += 1;
						if (tries === 1) throw new Error("The gateway didn't answer.");
						return { items: older };
					};
					return { items, more };
				},
			},
		};
	});
	return (
		<SnapshotsPage
			source={source.snapshots}
			sandboxes={source.sandboxes}
			account={LLEVERAGE}
			now={FIXTURE_NOW}
			initialView={{ name: "sandbox", sandboxId: API_SERVER.id }}
		/>
	);
};

/** A saved snapshot's files, in its app's folder. */
export const Files: Story = () => (
	<Scenario
		initialView={{
			name: "files",
			snapshotId: "ssn_dev_stack_warm",
			label: "dev-stack-warm",
			path: "home/user/app",
			back: { name: "saved" },
		}}
	/>
);

/** An isolate's saved snapshot from a link that doesn't say its kind: asked, then its /workspace, its only files. */
export const IsolateFiles: Story = () => (
	<Scenario
		initialView={{ name: "files", snapshotId: "ssn_py_tools", label: "python-tools", back: { name: "saved" } }}
	/>
);

/** A microVM's snapshot with no folder in the address: it opens at /home/user, with Root above it. */
export const MicrovmFilesStart: Story = () => (
	<Scenario
		initialView={{
			name: "files",
			snapshotId: "ssn_dev_stack_warm",
			label: "dev-stack-warm",
			kind: "microvm",
			back: { name: "saved" },
		}}
	/>
);

/** A snapshot's files at `initial`, moving as the console's address would. */
function Browser({ initial, options }: { initial: FilesAt; options?: ComputeFixtureOptions }) {
	const [source] = useState(() => createComputeFixtures(options));
	const [at, setAt] = useState(initial);
	return (
		<div className={computePage}>
			<SnapshotFiles
				source={source.snapshots}
				snapshotId="ssn_dev_stack_warm"
				label="dev-stack-warm"
				at={at}
				now={FIXTURE_NOW}
				backLabel="Back to saved snapshots"
				onBack={() => {}}
				onNavigate={setAt}
			/>
		</div>
	);
}

/** A file open beside the folder, in syntax colours. */
export const FileOpen: Story = () => <Browser initial={{ path: "home/user/app", file: "package.json" }} />;

/** A file Kantel can't show here: an image, with its size and Download. */
export const FileBinary: Story = () => <Browser initial={{ path: "home/user/app", file: "screenshot.png" }} />;

/** A running sandbox's log, its next part unreadable the first time where it `refuses`. */
function Log({ refuses = false }: { refuses?: boolean }) {
	const [source] = useState(() => {
		const { files } = createComputeFixtures().sandboxes;
		if (files === undefined) throw new Error("No files");
		let refusing = refuses;
		return {
			...files,
			read: async (id: string, path: string, range: FileRange) => {
				if (range.offset > 0 && refusing) {
					refusing = false;
					throw new Error("The gateway didn't answer.");
				}
				return files.read(id, path, range);
			},
		};
	});
	const [at, setAt] = useState<FilesAt>({ path: "var/log", file: "syslog" });
	return (
		<div className={computePage}>
			<SnapshotFiles source={source} snapshotId={API_SERVER.id} at={at} now={FIXTURE_NOW} onNavigate={setAt} />
		</div>
	);
}

/** A large file: its first 256 KB, and Load more. */
export const FileLarge: Story = () => <Log />;

/** A large file whose next part can't be read: press Load more for why, and Try again. */
export const FileMoreFailed: Story = () => <Log refuses />;

/** A file whose download fails the first time: press Download for why, and Try again, which reads it, with no link. */
export const FileDownloadFailed: Story = () => {
	const [source] = useState(() => {
		const { snapshots } = createComputeFixtures();
		let refusing = true;
		return {
			...snapshots,
			downloadLink: async () => {
				if (!refusing) return undefined;
				refusing = false;
				throw new Error("The gateway didn't answer.");
			},
		};
	});
	const [at, setAt] = useState<FilesAt>({ path: "home/user/app", file: "package.json" });
	return (
		<div className={computePage}>
			<SnapshotFiles source={source} snapshotId="ssn_dev_stack_warm" at={at} now={FIXTURE_NOW} onNavigate={setAt} />
		</div>
	);
};

/** A file over what a snapshot gives: why there's no Download. */
export const FileTooBig: Story = () => <Browser initial={{ path: "var", file: "backup.tar.gz" }} />;

/** A file while it's read. */
export const FileLoading: Story = () => (
	<Browser initial={{ path: "home/user", file: "notes.md" }} options={{ hang: true }} />
);

/** An empty folder, in one line. */
export const FolderEmpty: Story = () => <Browser initial={{ path: "home/user/app/node_modules" }} />;

/**
 * A folder of thousands, read a part at a time by name: Show more reads the next, which here can't be read the first
 * time, and its folders go among the first ones without moving what's on screen.
 */
export const FolderGoesOn: Story = () => {
	const [source] = useState(() => {
		const { snapshots } = createComputeFixtures();
		const sample = (index: number): SnapshotEntry => {
			const folder = index % 25 === 0;
			const name = `${String(index).padStart(5, "0")}${folder ? "-batch" : "-reading.json"}`;
			return {
				name,
				path: `home/user/data/${name}`,
				kind: folder ? "folder" : "file",
				...(folder ? {} : { sizeBytes: 900 + ((index * 37) % 4000) }),
				modifiedAt: FIXTURE_NOW - index * 60_000,
			};
		};
		let tries = 0;
		const part = (from: number): HistoryPage<SnapshotEntry> => ({
			items: Array.from({ length: Math.min(500, 1_200 - from) }, (_, index) => sample(from + index)),
			...(from + 500 >= 1_200
				? {}
				: {
						more: async () => {
							tries += 1;
							await new Promise((resolve) => setTimeout(resolve, 200));
							if (tries === 1) throw new Error("The gateway didn't answer.");
							return part(from + 500);
						},
					}),
		});
		return {
			...snapshots,
			list: async (id: string, path: string) => (path === "home/user/data" ? part(0) : snapshots.list(id, path)),
			read: async () => {
				const bytes = new TextEncoder().encode('{\n  "celsius": 21.4\n}\n');
				return { bytes, size: bytes.byteLength };
			},
		};
	});
	const [at, setAt] = useState<FilesAt>({});
	return (
		<div className={computePage}>
			<SnapshotFiles
				source={source}
				snapshotId="ssn_dev_stack_warm"
				root={{ top: "", label: "Root", start: "home/user/data" }}
				at={at}
				now={FIXTURE_NOW}
				onNavigate={setAt}
			/>
		</div>
	);
};

/** No saved snapshots yet. */
export const Empty: Story = () => <Scenario options={{ empty: true }} />;

/** No sandboxes, so no history. */
export const EmptyHistory: Story = () => <Scenario options={{ empty: true }} initialView={{ name: "sandbox" }} />;

/** The list while it loads. */
export const Loading: Story = () => <Scenario options={{ hang: true }} />;

/** The list when Kantel can't be reached. */
export const Failed: Story = () => <Scenario options={{ fail: true }} />;

/** On a phone: the tables scroll sideways. */
export const Mobile: Story = () => <Scenario />;
Mobile.meta = { width: 420 };

/** A folder on a phone: one line a row, the size and time folded away. */
export const MobileFolder: Story = () => <Browser initial={{ path: "home/user/app" }} />;
MobileFolder.meta = { width: 390 };

/** A file open on a phone: it takes the folder's place, with Back to it. */
export const MobileFile: Story = () => <FileOpen />;
MobileFile.meta = { width: 390 };

/** A saved snapshot's hosts, from its menu: on two hosts, its second copy still on its way. */
export const Hosts: Story = () => <Scenario hostsOf="ssn_playwright" />;

/** Its hosts on a phone. */
export const MobileHosts: Story = () => <Scenario hostsOf="ssn_dev_stack_warm" />;
MobileHosts.meta = { width: 420 };
