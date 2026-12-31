// Making an organisation and joining one, over whichever page is open. Loaded once one is asked for (page-chunks.ts).

import { useEffect, useState } from "react";
import { Button } from "../primitives/button.tsx";
import { TextField } from "../primitives/controls.tsx";
import { Dialog } from "../primitives/dialog.tsx";
import type { ComputeSource } from "./compute-model.ts";
import type { ConsoleAccounts } from "./console-account.ts";
import { useDialogChange } from "./dialog-change.ts";
import { creates } from "./one-change.ts";

/** An account's short name: lowercase letters, digits and dashes, starting and ending with a letter or digit. */
const SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/;

/** "Eval lab" to "eval-lab", "Café Ünïon" to "cafe-union": the slug a name suggests, up to 40 characters. */
export function slugFromName(name: string): string {
	return name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 40)
		.replace(/-+$/, "");
}

/** Makes an organisation: its name and the slug in its sandboxes' addresses, which follows the name until edited. */
export function CreateOrganisationDialog({
	open,
	onClose,
	onCreate,
}: {
	open: boolean;
	onClose: () => void;
	onCreate: (input: { name: string; slug: string }) => Promise<unknown>;
}) {
	const [name, setName] = useState("");
	// Undefined until the slug is edited: until then it follows the name.
	const [editedSlug, setEditedSlug] = useState<string>();
	const { busy, failure, setFailure, close, make } = useDialogChange({
		open,
		onClose: () => {
			setName("");
			setEditedSlug(undefined);
			onClose();
		},
		what: `create the organisation ${name.trim()}`,
		of: undefined,
	});
	const slug = editedSlug ?? slugFromName(name);
	const slugValid = SLUG_PATTERN.test(slug);
	const ready = name.trim() !== "" && slugValid;
	const submit = () => {
		if (ready) make(() => onCreate({ name: name.trim(), slug }));
	};
	return (
		<Dialog
			open={open}
			title="Create an organisation"
			onClose={close}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={!ready}>
						Create
					</Button>
				</>
			}
		>
			<p>
				An organisation's sandboxes, snapshots, keys and settings are shared with everyone in it. You'll be its owner,
				and can invite people once it's made.
			</p>
			<div className="flex w-(--kt-card-width) max-w-full flex-col gap-4 pt-2">
				<TextField
					label="Name"
					value={name}
					onChange={(event) => {
						setName(event.currentTarget.value);
						setFailure();
					}}
					placeholder="Acme research"
					autoComplete="organization"
				/>
				<TextField
					label="Slug"
					hint={`Lowercase letters, digits and dashes. Its sandboxes' addresses are <sandbox>.${slug === "" ? "<slug>" : slug}.`}
					value={slug}
					onChange={(event) => {
						setEditedSlug(event.currentTarget.value.toLowerCase());
						setFailure();
					}}
					placeholder="acme-research"
					mono
					{...(slug === "" || slugValid
						? {}
						: {
								error:
									"Use lowercase letters, digits and dashes, up to 40, starting and ending with a letter or digit.",
							})}
				/>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
		</Dialog>
	);
}

/**
 * Joins an organisation with the code from an invite. What goes wrong shows in the dialog; an invite made for another
 * email (refused as `forbidden`, naming both emails) offers Sign out, to sign in as the one it was made for.
 */
export function JoinOrganisationDialog({
	open,
	onClose,
	onJoin,
	onSignOut,
	initialCode,
}: {
	open: boolean;
	onClose: () => void;
	onJoin: (code: string) => Promise<unknown>;
	/** Signs the person out; offered when the invite is for someone else. */
	onSignOut?: () => void;
	/** The code it opens with: an invite email's link's. */
	initialCode?: string;
}) {
	const [code, setCode] = useState("");
	useEffect(() => {
		if (open && initialCode !== undefined) setCode(initialCode);
	}, [open, initialCode]);
	const { busy, failure, refusal, setFailure, close, make } = useDialogChange({
		open,
		onClose: () => {
			setCode("");
			onClose();
		},
		what: "join with that code",
		of: undefined,
	});
	const submit = () => {
		if (code.trim() !== "") make(() => onJoin(code.trim()));
	};
	return (
		<Dialog
			open={open}
			title="Join an organisation"
			onClose={close}
			onSubmit={submit}
			actions={
				<>
					<Button onClick={close}>Cancel</Button>
					<Button type="submit" variant="primary" busy={busy} disabled={code.trim() === ""}>
						Join
					</Button>
				</>
			}
		>
			<p>Paste the code from your invite. Once you join, you can use the organisation's sandboxes.</p>
			<div className="w-(--kt-card-width) max-w-full pt-2">
				<TextField
					label="Invite code"
					value={code}
					onChange={(event) => {
						setCode(event.currentTarget.value);
						setFailure();
					}}
					placeholder="kji_4f8a2c91"
					autoComplete="off"
					spellCheck={false}
					mono
				/>
			</div>
			{failure === undefined ? null : <p className="kt-dialog-error">{failure}</p>}
			{refusal === "forbidden" && onSignOut !== undefined ? (
				<div className="pt-2">
					<Button size="sm" onClick={onSignOut}>
						Sign out
					</Button>
				</div>
			) : null}
		</Dialog>
	);
}

/** The dialogs. The account made or joined is the one that's open next. */
export function AccountDialogs({
	source,
	accounts: { switchTo, reload },
	dialog,
	close,
	joinCode,
	onJoinCodeDone,
	onSignOut,
}: {
	source: ComputeSource | undefined;
	accounts: ConsoleAccounts;
	dialog: "create" | "join" | undefined;
	close: () => void;
	joinCode: string | undefined;
	onJoinCodeDone: (() => void) | undefined;
	onSignOut: (() => void) | undefined;
}) {
	const closeJoin = () => {
		close();
		onJoinCodeDone?.();
	};
	return (
		<>
			<CreateOrganisationDialog
				open={dialog === "create" && source !== undefined}
				onClose={close}
				onCreate={async (input) => {
					if (source === undefined) return;
					switchTo(await creates.run("organisation", () => source.accounts.createOrganisation(input)));
					reload();
				}}
			/>
			<JoinOrganisationDialog
				open={dialog === "join" && source !== undefined}
				onClose={closeJoin}
				{...(onSignOut === undefined ? {} : { onSignOut })}
				{...(joinCode === undefined ? {} : { initialCode: joinCode })}
				onJoin={async (code) => {
					if (source === undefined) return;
					switchTo(await source.accounts.join(code));
					reload();
				}}
			/>
		</>
	);
}
