// Making a sandbox from the Sandboxes page: at once with the defaults, or as New sandbox is set.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CreateSandboxInput, Sandbox, SandboxesSource } from "../compute-model.ts";
import { placeholderId } from "../live-sandboxes.ts";
import { messageOf } from "../parts.tsx";
import { NewSandboxDialog } from "./new-sandbox.tsx";
import type { SandboxNotice } from "./sandbox-actions.tsx";
import type { SandboxesPageProps } from "./sandboxes-page.tsx";
import type { SandboxesRead } from "./sandboxes-read.ts";

/** What New makes without asking: a microVM, or an isolate where the hosts run none, that stops after an hour. */
export const quickSandbox = (accountId: string): CreateSandboxInput => ({
	accountId,
	kind: "auto",
	autoStopMinutes: 60,
});

/** The row a new sandbox has until its create answers. */
const placeholderFor = (input: CreateSandboxInput, viewerId: string | undefined): Sandbox => ({
	id: placeholderId(),
	name: input.name?.trim() || "new-sandbox",
	hostname: "",
	accountId: input.accountId,
	// Most likely, until Kantel answers with what it made.
	kind: input.kind === "auto" ? "microvm" : input.kind,
	...(input.shape === undefined
		? {}
		: {
				resources: {
					vcpus: input.shape.vcpus,
					memoryGb: input.shape.memoryMb / 1024,
					diskGb: input.shape.diskGb ?? 0,
				},
			}),
	state: "starting",
	createdAt: Date.now(),
	createdBy: "",
	...(viewerId === undefined ? {} : { creator: { kind: "user", id: viewerId } }),
	usage: [],
});

/** New sandbox: whether it's open, the sandbox a new one is to be like, and making one, whose row shows at once. */
export function useNewSandbox(
	source: SandboxesSource,
	{ listed, pending, change, replace }: SandboxesRead,
	{
		creating,
		likeId,
		viewerId,
		onCreate,
		onNotice,
	}: {
		/** Open at first. */
		readonly creating: boolean;
		/** Opens like this sandbox, by ID, once the list has it. */
		readonly likeId: string | undefined;
		readonly viewerId: string | undefined;
		/** One is being made. */
		readonly onCreate: () => void;
		readonly onNotice: (notice: SandboxNotice | undefined) => void;
	},
) {
	const [open, setOpen] = useState(creating && likeId === undefined);
	// The sandbox a new one is to be like (its row's New like this); absent, the defaults.
	const [like, setLike] = useState<Sandbox>();
	// Counts New like this, so each starts a form of its own, the same sandbox's again too.
	const [likes, setLikes] = useState(0);

	const openNew = useCallback((as?: Sandbox) => {
		setLike(as);
		if (as !== undefined) setLikes((count) => count + 1);
		setOpen(true);
	}, []);
	// The address's sandbox, once the list has it; one that has gone since leaves the defaults.
	const wantsLike = useRef(likeId);
	useEffect(() => {
		if (listed === undefined || wantsLike.current === undefined) return;
		const box = listed.find((each) => each.id === wantsLike.current);
		if (box === undefined && pending) return;
		wantsLike.current = undefined;
		setLike(box);
		setOpen(true);
	}, [listed, pending]);

	// Which New sandbox shows now, for a create's answer to tell whether it is still the one it came from, closed.
	const dialog = useRef({ open, like });
	dialog.current = { open, like };
	const close = useCallback(() => setOpen(false), []);
	const createLatest = useRef<(input: CreateSandboxInput, refused?: (why: string) => boolean) => Promise<void>>(
		async () => {},
	);
	createLatest.current = async (input: CreateSandboxInput, refused?: (why: string) => boolean) => {
		setOpen(false);
		onNotice(undefined);
		onCreate();
		// The row shows at once under a temporary id; the real one replaces it when the call answers.
		const placeholder = placeholderFor(input, viewerId);
		change(placeholder, placeholder.id);
		try {
			replace(placeholder.id, await source.create(input));
		} catch (caught) {
			change(null, placeholder.id);
			const text = messageOf(caught, "Kantel couldn't create the sandbox. Try again.");
			// Back to the choices it was refused with, unless the person has moved on to another.
			if (!dialog.current.open && dialog.current.like === like && refused?.(text) === true) setOpen(true);
			else onNotice({ level: "error", text });
		}
	};
	const create = useCallback(
		(input: CreateSandboxInput, refused?: (why: string) => boolean) => createLatest.current(input, refused),
		[],
	);
	return { open, like, likes, openNew, close, create };
}

/** The New sandbox dialog, offering what the page's account has. */
export function NewSandbox({
	making: { open: wantsOpen, like, likes, close, create },
	canMake = true,
	source,
	account,
	hosting,
	snapshots,
	environments,
	templates,
	template,
	pool,
	from,
	now,
}: {
	making: ReturnType<typeof useNewSandbox>;
	canMake?: boolean;
	now: number;
} & Pick<
	SandboxesPageProps,
	"source" | "account" | "hosting" | "snapshots" | "environments" | "templates" | "template" | "pool" | "from"
>) {
	const open = wantsOpen && canMake;
	const loaders = useMemo(
		() => ({
			shapes: source.shapes?.bind(source, account.id),
			hosts: source.hosts?.bind(source, account.id),
			pools: source.pools?.bind(source, account.id),
			savedSnapshots: snapshots?.saved.bind(snapshots, account.id),
			environments: environments?.bind(undefined, account.id),
			templates: templates?.bind(undefined, account.id),
		}),
		[source, snapshots, environments, templates, account.id],
	);
	const handleCreate = useCallback(
		(input: CreateSandboxInput, refused: (why: string) => boolean) => {
			void create(input, refused);
		},
		[create],
	);
	return (
		<NewSandboxDialog
			// A form of its own each time it starts like a sandbox, so it's set as that one is, whatever was made before.
			key={like === undefined ? "" : `${like.id} ${likes}`}
			open={open}
			like={like}
			account={account}
			hosting={hosting}
			shapes={loaders.shapes}
			hosts={loaders.hosts}
			pools={loaders.pools}
			pool={pool}
			from={from}
			savedSnapshots={loaders.savedSnapshots}
			environments={loaders.environments}
			templates={loaders.templates}
			template={template}
			// Do not pass the 1 s page clock while closed, so `memo(NewSandboxDialog)` skips every tick.
			now={open ? now : 0}
			onClose={close}
			onCreate={handleCreate}
		/>
	);
}
